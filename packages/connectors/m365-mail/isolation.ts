// The mailbox isolation test and the tenant-wide Mail.* scan (docs/runbooks/m365-bootstrap.md, gate G-27). The
// operator runs it in the real tenant; builders run it against the fakes in isolation.unit.test.ts.
//
//   M365_TOKEN_APP=<business A's app token> M365_TOKEN_SCAN=<directory reader token> \
//   node packages/connectors/m365-mail/isolation.ts --mailbox <A> --deny <B> --outside <owner> --outside <recovery> \
//     --last-scope-change <ISO time> [--exchange <Test-ServicePrincipalAuthorization results.json>]
//
// --deny names a mailbox in the tenant, which Exchange must report out of scope; --outside names one outside the tenant,
// such as the owner's or the recovery mailbox, for which Exchange's test must fail. Graph must deny both.
//
// It prints one JSON report and exits 0 only when every check passes: 1 on a failed check, 2 on a refused run, 3 when
// Graph throttled or failed so the result is unknown. Behavior relied on, read on Microsoft Learn on 1 December 2026:
//   - app permission changes take 30 minutes to 2 hours to apply, and Test-ServicePrincipalAuthorization bypasses
//     that cache (https://learn.microsoft.com/exchange/permissions-exo/application-rbac#limitations)
//   - Entra grants and RBAC grants are a union, so a tenant-wide grant that reads mail defeats the scope (same page,
//     FAQ). The permissions that read mail in every mailbox are those of the supported application roles that read
//     mail: Mail.*, Mail-Advanced.*, MailboxItem.* and EWS.AccessAsApp (same page, Supported Application Roles), and
//     EWS's legacy full_access_as_app.
//   - the Microsoft Graph service principal's appRoleAssignedTo lists every app granted Graph application permissions
//     (https://learn.microsoft.com/graph/api/serviceprincipal-list-approleassignedto?view=graph-rest-1.0)
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

export const GRAPH_APP_ID = "00000003-0000-0000-c000-000000000000";
export const SETTLE_HOURS = 2;

export type Get = (url: string, token: string) => Promise<{ status: number; json: unknown }>;
export type Check = { check: string; pass: boolean | null; detail: string };
// Test-ServicePrincipalAuthorization rows, as `ConvertTo-Json` writes them, keyed by the -Resource mailbox. A mailbox
// outside the tenant, such as the owner's, has the cmdlet's error in place of rows, as the runbook's loop records it.
type Row = { RoleName?: string; GrantedPermissions?: string; ScopeType?: string; InScope?: unknown };
export type ExchangeRows = Record<string, Row[] | { error: string }>;

const READS_MAIL = /^((Mail|Mail-Advanced|MailboxItem)\..+|EWS\.AccessAsApp|full_access_as_app)$/;
// Whether a permission, or a comma-separated list of them as Exchange reports GrantedPermissions, reads mail.
export const readsMail = (p: unknown): boolean => typeof p === "string" && p.split(",").some((x) => READS_MAIL.test(x.trim()));

// One mailbox read with the business app's token: 2xx is access, 401, 403 and 404 are denial, and anything else
// (429, 5xx) leaves the result unknown.
async function read(get: Get, base: string, token: string, mailbox: string): Promise<"allowed" | "denied" | "unknown"> {
	const { status } = await get(`${base}/v1.0/users/${encodeURIComponent(mailbox)}/mailFolders/inbox/messages?$top=1&$select=id`, token);
	if (status >= 200 && status < 300) return "allowed";
	return [401, 403, 404].includes(status) ? "denied" : "unknown";
}

// Every app with an application permission on Microsoft Graph that reads mail. Pages follow @odata.nextLink only on the
// base's own host: a link to any other host leaves the scan unknown, and the scan token is never sent there.
export async function tenantWideMail(get: Get, base: string, token: string): Promise<{ ok: true; apps: string[] } | { ok: false; status: number | string }> {
	const sp = await get(`${base}/v1.0/servicePrincipals?$filter=${encodeURIComponent(`appId eq '${GRAPH_APP_ID}'`)}&$select=id,appRoles`, token);
	if (sp.status !== 200) return { ok: false, status: sp.status };
	const graph = (sp.json as { value?: { id: string; appRoles?: { id: string; value?: string }[] }[] }).value?.[0];
	if (!graph) return { ok: false, status: 404 };
	const mailRoles = new Set((graph.appRoles ?? []).filter((r) => readsMail(r.value)).map((r) => r.id));
	const apps: string[] = [];
	let url: string | undefined = `${base}/v1.0/servicePrincipals/${graph.id}/appRoleAssignedTo`;
	while (url) {
		const page = await get(url, token);
		if (page.status !== 200) return { ok: false, status: page.status };
		const body = page.json as { value?: { appRoleId?: string; principalDisplayName?: string; principalId?: string }[]; "@odata.nextLink"?: string };
		for (const a of body.value ?? []) if (a.appRoleId && mailRoles.has(a.appRoleId)) apps.push(a.principalDisplayName ?? a.principalId ?? "unnamed app");
		const next = body["@odata.nextLink"];
		if (next !== undefined && (typeof next !== "string" || !URL.canParse(next) || new URL(next).origin !== new URL(base).origin)) return { ok: false, status: "a nextLink to another host" };
		url = next;
	}
	return { ok: true, apps: [...new Set(apps)].sort() };
}

// What Exchange's own test says: every role that reads mail in scope for the business's mailbox, out of scope for each
// denied one in the tenant, an error for each mailbox outside it, and none assigned organization-wide.
export function exchangeChecks(rows: ExchangeRows, mailbox: string, deny: readonly string[], outside: readonly string[] = []): Check[] {
	const out: Check[] = [];
	const list = (box: string): Row[] | null => {
		const r = rows[box];
		return Array.isArray(r) ? r : null;
	};
	const mail = (box: string) => (list(box) ?? []).filter((r) => readsMail(r.GrantedPermissions));
	const own = mail(mailbox);
	out.push({ check: `exchange: mail roles in scope for ${mailbox}`, pass: own.length > 0 && own.every((r) => r.InScope === true || r.InScope === "True"), detail: JSON.stringify(own.map((r) => [r.RoleName, r.InScope])) });
	for (const box of deny) {
		const rs = mail(box);
		out.push({ check: `exchange: mail roles out of scope for ${box}`, pass: rs.length > 0 && rs.every((r) => r.InScope === false || r.InScope === "False"), detail: JSON.stringify(rs.map((r) => [r.RoleName, r.InScope])) });
	}
	for (const box of outside) {
		const r = rows[box];
		const error = r && !Array.isArray(r) && typeof r.error === "string" ? r.error.trim() : "";
		out.push({ check: `exchange: ${box} is outside the tenant`, pass: error !== "", detail: error || JSON.stringify(r ?? null) });
	}
	const org = Object.values(rows).flatMap((r) => (Array.isArray(r) ? r : [])).filter((r) => readsMail(r.GrantedPermissions) && r.ScopeType === "Organization");
	out.push({ check: "exchange: no mail role assigned organization-wide", pass: org.length === 0, detail: JSON.stringify(org.map((r) => r.RoleName)) });
	return out;
}

export type Inputs = { base: string; appToken: string; scanToken: string; mailbox: string; deny: readonly string[]; outside?: readonly string[]; lastScopeChange: string; now: Date; exchange: ExchangeRows | null };

export async function isolationReport(get: Get, i: Inputs): Promise<{ code: 0 | 1 | 2 | 3; checks: Check[] }> {
	const changed = Date.parse(i.lastScopeChange);
	if (Number.isNaN(changed)) return { code: 2, checks: [{ check: "last scope change", pass: false, detail: "not an ISO time" }] };
	const hours = (i.now.getTime() - changed) / 3_600_000;
	if (hours < SETTLE_HOURS) return { code: 2, checks: [{ check: "settle time", pass: false, detail: `${hours.toFixed(2)} hours since the last scope change; Graph checks wait ${SETTLE_HOURS}` }] };
	const checks: Check[] = [{ check: "settle time", pass: true, detail: `${hours.toFixed(2)} hours since the last scope change` }];
	const own = await read(get, i.base, i.appToken, i.mailbox);
	checks.push({ check: `graph: app reads ${i.mailbox}`, pass: own === "unknown" ? null : own === "allowed", detail: own });
	for (const box of [...i.deny, ...(i.outside ?? [])]) {
		const r = await read(get, i.base, i.appToken, box);
		checks.push({ check: `graph: app is denied ${box}`, pass: r === "unknown" ? null : r === "denied", detail: r });
	}
	const scan = await tenantWideMail(get, i.base, i.scanToken);
	const SCAN = "graph: no app holds a tenant-wide grant that reads mail";
	checks.push(scan.ok ? { check: SCAN, pass: scan.apps.length === 0, detail: scan.apps.join(", ") || "none" } : { check: SCAN, pass: null, detail: typeof scan.status === "number" ? `HTTP ${scan.status}` : scan.status });
	if (i.exchange) checks.push(...exchangeChecks(i.exchange, i.mailbox, i.deny, i.outside));
	const code = checks.some((c) => c.pass === false) ? 1 : checks.some((c) => c.pass === null) ? 3 : 0;
	return { code, checks };
}

const fetchGet: Get = async (url, token) => {
	const r = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
	return { status: r.status, json: await r.json().catch(() => null) };
};

async function main(): Promise<number> {
	const { values } = parseArgs({ options: { mailbox: { type: "string" }, deny: { type: "string", multiple: true }, outside: { type: "string", multiple: true }, "last-scope-change": { type: "string" }, exchange: { type: "string" }, "graph-base": { type: "string" } } });
	const base = values["graph-base"] ?? "https://graph.microsoft.com";
	const u = new URL(base);
	// Only Graph, or a fake on this machine.
	if (!(u.protocol === "https:" && u.host === "graph.microsoft.com") && !(u.protocol === "http:" && u.hostname === "127.0.0.1")) {
		console.error("--graph-base must be https://graph.microsoft.com or a fake on 127.0.0.1");
		return 2;
	}
	const appToken = process.env.M365_TOKEN_APP;
	const scanToken = process.env.M365_TOKEN_SCAN;
	if (!values.mailbox || !values.deny?.length || !values["last-scope-change"] || !appToken || !scanToken) {
		console.error("usage: M365_TOKEN_APP=... M365_TOKEN_SCAN=... isolation.ts --mailbox <A> --deny <B> --outside <owner> --outside <recovery> --last-scope-change <ISO> [--exchange <file>]");
		return 2;
	}
	const exchange = values.exchange ? (JSON.parse(readFileSync(values.exchange, "utf8")) as ExchangeRows) : null;
	const outside = values.outside ?? [];
	const report = await isolationReport(fetchGet, { base, appToken, scanToken, mailbox: values.mailbox, deny: values.deny, outside, lastScopeChange: values["last-scope-change"], now: new Date(), exchange });
	console.log(JSON.stringify({ ran_at: new Date().toISOString(), mailbox: values.mailbox, deny: values.deny, outside, code: report.code, checks: report.checks }, null, 2));
	return report.code;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main();
