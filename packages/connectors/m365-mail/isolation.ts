// The mailbox isolation test and the scan for tenant-wide grants that read mail (docs/runbooks/m365-bootstrap.md,
// gate G-27). The operator runs it in the real tenant; builders run it against the fakes in isolation.unit.test.ts.
//
//   M365_TOKEN_APP=<business A's app token> M365_TOKEN_SCAN=<a token of an app with only Application.Read.All> \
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
//     mail: Mail.*, Mail-Advanced.*, MailboxItem.* and EWS.AccessAsApp (same page, Supported Application Roles).
//   - EWS's full_access_as_app is an application role of the Office 365 Exchange Online resource, application id
//     00000002-0000-0ff1-ce00-000000000000, not of Microsoft Graph
//     (https://learn.microsoft.com/exchange/client-developer/exchange-web-services/how-to-authenticate-an-ews-application-by-using-oauth,
//     https://learn.microsoft.com/exchange/permissions-exo/application-access-policies, read 5 December 2026). EWS in
//     Exchange Online retires completely in April 2027, after which that grant reads nothing.
//   - Exchange.ManageAsApp is an application role of Office 365 Exchange Online that manages Exchange as the app
//     (https://learn.microsoft.com/powershell/exchange/app-only-auth-powershell-v2), and AppRoleAssignment.ReadWrite.All
//     lets an app grant itself any app role (https://learn.microsoft.com/graph/permissions-reference, both read
//     5 December 2026), so either can give its app a role that reads mail
//   - a service principal's appRoleAssignedTo lists every app granted its application permissions
//     (https://learn.microsoft.com/graph/api/serviceprincipal-list-approleassignedto?view=graph-rest-1.0)
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

export const GRAPH_APP_ID = "00000003-0000-0000-c000-000000000000";
export const EXCHANGE_APP_ID = "00000002-0000-0ff1-ce00-000000000000";
export const SETTLE_HOURS = 2;

export type Get = (url: string, token: string) => Promise<{ status: number; json: unknown }>;
export type Check = { check: string; pass: boolean | null; detail: string };
// Test-ServicePrincipalAuthorization rows, as `ConvertTo-Json` writes them, keyed by the -Resource mailbox. A mailbox
// outside the tenant, such as the owner's, has the cmdlet's error in place of rows, as the runbook's loop records it.
type Row = { RoleName?: string; GrantedPermissions?: string; AllowedResourceScope?: string; ScopeType?: string; InScope?: unknown };
export type ExchangeRows = Record<string, Row[] | { error: string }>;

const READS_MAIL = /^((Mail|Mail-Advanced|MailboxItem)\..+|EWS\.AccessAsApp|full_access_as_app)$/;
// Whether a permission, or a comma-separated list of them as Exchange reports GrantedPermissions, reads mail.
export const readsMail = (p: unknown): boolean => typeof p === "string" && p.split(",").some((x) => READS_MAIL.test(x.trim()));
// Application roles that let an app give itself, or act as, an app that reads mail, per resource, by Learn's name and
// id. A role counts when either matches, so a renamed role or a reused name still fails the scan.
//   Microsoft Graph (https://learn.microsoft.com/graph/permissions-reference, read 5 December 2026): the permissions
//   that "allow granting authorization" (AppRoleAssignment.ReadWrite.All, RoleManagement.ReadWrite.Directory, which
//   adds members to Entra roles, and the PIM schedules for directory roles and app role assignments), the ones that
//   "allow managing credentials" and so "act as other entities" (Application.ReadWrite.All, and
//   Application.ReadWrite.OwnedBy on the apps it owns), DelegatedPermissionGrant.ReadWrite.All, which grants delegated
//   permissions to any API, and RoleManagement.ReadWrite.Exchange, which creates Exchange role assignments and
//   management scopes.
//   Office 365 Exchange Online: Exchange.ManageAsApp, with which an app holding an Exchange admin role runs Exchange's
//   admin cmdlets, RBAC for Applications included
//   (https://learn.microsoft.com/powershell/exchange/connect-exo-powershell-managed-identity gives its id).
const GRANTS_MAIL: Record<string, Readonly<Record<string, string>>> = {
	[GRAPH_APP_ID]: {
		"AppRoleAssignment.ReadWrite.All": "06b708a9-e830-4db3-a914-8e69da51d44f",
		"RoleManagement.ReadWrite.Directory": "9e3f62cf-ca93-4989-b6ce-bf83c28f9fe8",
		"RoleManagement.ReadWrite.Exchange": "025d3225-3f02-4882-b4c0-cd5b541a4e80",
		"Application.ReadWrite.All": "1bfefb4e-e0b5-418b-a88f-73c46d2cc8e9",
		"Application.ReadWrite.OwnedBy": "18a4783c-866b-4cc7-a460-3d5e5662c884",
		"DelegatedPermissionGrant.ReadWrite.All": "8e8e4742-1d95-4f68-9d56-6ee75648c72a",
		"RoleAssignmentSchedule.ReadWrite.Directory": "dd199f4a-f148-40a4-a2ec-f0069cc799ec",
		"RoleEligibilitySchedule.ReadWrite.Directory": "fee28b28-e1f3-4841-818e-2704dc62245f",
		"PrivilegedAssignmentSchedule.ReadWrite.EntraAppRole": "81adad77-a25a-489d-ac43-321115620139",
		"PrivilegedEligibilitySchedule.ReadWrite.EntraAppRole": "7f4c39f1-1aa7-44b7-ab05-38df2609c37a",
	},
	[EXCHANGE_APP_ID]: { "Exchange.ManageAsApp": "dc50a0fb-09a3-484d-be87-e023b12c6440" },
};
const grantsMail = (resource: string, r: { id: string; value?: string }): boolean => {
	const known = GRANTS_MAIL[resource] ?? {};
	return Object.hasOwn(known, r.value ?? "") || Object.values(known).includes(r.id);
};

// One mailbox read with the business app's token: 2xx is access, 401, 403 and 404 are denial, and anything else
// (429, 5xx) leaves the result unknown.
async function read(get: Get, base: string, token: string, mailbox: string): Promise<"allowed" | "denied" | "unknown"> {
	const { status } = await get(`${base}/v1.0/users/${encodeURIComponent(mailbox)}/mailFolders/inbox/messages?$top=1&$select=id`, token);
	if (status >= 200 && status < 300) return "allowed";
	return [401, 403, 404].includes(status) ? "denied" : "unknown";
}

// Every app with an application permission that reads mail, on Microsoft Graph or on Office 365 Exchange Online. A
// tenant always has Graph's service principal; one without Exchange Online's has no grant on it. Pages follow
// @odata.nextLink only on the base's own host: a link to any other host leaves the scan unknown, and the scan token is
// never sent there.
export async function tenantWideMail(get: Get, base: string, token: string): Promise<{ ok: true; apps: string[] } | { ok: false; status: number | string }> {
	const apps: string[] = [];
	for (const appId of [GRAPH_APP_ID, EXCHANGE_APP_ID]) {
		const sp = await get(`${base}/v1.0/servicePrincipals?$filter=${encodeURIComponent(`appId eq '${appId}'`)}&$select=id,appRoles`, token);
		if (sp.status !== 200) return { ok: false, status: sp.status };
		const resource = (sp.json as { value?: { id: string; appRoles?: { id: string; value?: string }[] }[] }).value?.[0];
		if (!resource) {
			if (appId === GRAPH_APP_ID) return { ok: false, status: 404 };
			continue;
		}
		const failed = await assignedMail(get, base, token, appId, resource, apps);
		if (failed !== null) return { ok: false, status: failed };
	}
	return { ok: true, apps: [...new Set(apps)].sort() };
}

// Adds to `apps` each app assigned one of the resource's roles that reads mail or can grant it. Null, or why the
// listing failed.
async function assignedMail(get: Get, base: string, token: string, appId: string, resource: { id: string; appRoles?: { id: string; value?: string }[] }, apps: string[]): Promise<number | string | null> {
	const mailRoles = new Set((resource.appRoles ?? []).filter((r) => readsMail(r.value) || grantsMail(appId, r)).map((r) => r.id));
	let url: string | undefined = `${base}/v1.0/servicePrincipals/${resource.id}/appRoleAssignedTo`;
	while (url) {
		const page = await get(url, token);
		if (page.status !== 200) return page.status;
		const body = page.json as { value?: { appRoleId?: string; principalDisplayName?: string; principalId?: string }[]; "@odata.nextLink"?: string };
		for (const a of body.value ?? []) if (a.appRoleId && mailRoles.has(a.appRoleId)) apps.push(a.principalDisplayName ?? a.principalId ?? "unnamed app");
		const next = body["@odata.nextLink"];
		if (next !== undefined && (typeof next !== "string" || !URL.canParse(next) || new URL(next).origin !== new URL(base).origin)) return "a nextLink to another host";
		url = next;
	}
	return null;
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

// Exchange RBAC for Applications, as the runbook's step 2 writes it: every management role assignment to a service
// principal (Get-ManagementRoleAssignment), each service principal (Get-ServicePrincipal) with its
// Test-ServicePrincipalAuthorization rows against the business's mailbox or the cmdlet's error, the management scopes
// (Get-ManagementScope), and the mailboxes the business's scope holds (Get-Recipient -RecipientPreviewFilter). Those
// grants are independent of Entra's, so an app with an unscoped Application Mail.Read reads every mailbox and the Graph
// scan never sees it (https://learn.microsoft.com/exchange/permissions-exo/application-rbac, read 5 December 2026).
export type Rbac = {
	assignments: { Name?: string; Role?: string; RoleAssigneeName?: string; RoleAssigneeType?: string }[];
	principals: { AppId?: string; ObjectId?: string; DisplayName?: string; Rows?: Row[]; Error?: string | null }[];
	scopes: { Name?: string; RecipientFilter?: string }[];
	in_scope: string[];
};

const inScope = (v: unknown): boolean => v === true || v === "True";
const array = <T>(v: unknown): T[] | null => (Array.isArray(v) ? (v as T[]) : null);

// Four checks on the RBAC inventory: every app that holds a role assignment was tested, and holds only application
// roles (an Exchange management role lets it manage RBAC); no other app can read the business's mailbox or holds a mail
// role organization-wide; the business's own app reads mail only through its own scope; and that scope's filter is the
// runbook's and holds the business's mailbox alone. A PowerShell 5.1 file, whose arrays ConvertTo-Json wraps in an
// object, fails every check.
export function rbacChecks(r: Rbac, own: { app: string; scope: string; mailbox: string }): Check[] {
	const principals = array<Rbac["principals"][number]>(r?.principals);
	const assignments = array<Rbac["assignments"][number]>(r?.assignments);
	const ids = (p: Rbac["principals"][number]) => [p.AppId, p.ObjectId, p.DisplayName].filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase());
	const tested = new Set((principals ?? []).flatMap(ids));
	const untested = (assignments ?? []).filter((a) => !tested.has(String(a.RoleAssigneeName ?? "").toLowerCase()) || !String(a.Role ?? "").startsWith("Application "));
	const errored = (principals ?? []).filter((p) => typeof p.Error === "string" && p.Error.trim() !== "");
	const mailRows = (p: Rbac["principals"][number]) => (array<Row>(p.Rows) ?? []).filter((x) => readsMail(x.GrantedPermissions));
	const isOwn = (p: Rbac["principals"][number]) => String(p.AppId ?? "").toLowerCase() === own.app.toLowerCase();
	const others = (principals ?? []).filter((p) => !isOwn(p)).flatMap((p) => mailRows(p).filter((x) => inScope(x.InScope) || x.ScopeType === "Organization").map((x) => [p.DisplayName ?? p.AppId, x.RoleName, x.AllowedResourceScope]));
	const mine = (principals ?? []).filter(isOwn).flatMap(mailRows);
	const scope = (array<Rbac["scopes"][number]>(r?.scopes) ?? []).filter((x) => x.Name === own.scope);
	const boxes = (array<string>(r?.in_scope) ?? []).map((x) => String(x).toLowerCase());
	return [
		{
			check: "exchange rbac: every app with a role assignment was tested",
			pass: !principals || !assignments || untested.length ? false : errored.length ? null : true,
			detail: JSON.stringify({ untested: untested.map((a) => [a.RoleAssigneeName, a.Role]), errored: errored.map((p) => [p.DisplayName ?? p.AppId, p.Error]) }),
		},
		{ check: `exchange rbac: only ${own.app} can read ${own.mailbox}, and no app reads every mailbox`, pass: principals !== null && others.length === 0, detail: JSON.stringify(others) },
		{
			check: `exchange rbac: ${own.app} reads mail only through ${own.scope}`,
			pass: mine.length > 0 && mine.every((x) => x.ScopeType === "CustomRecipientScope" && x.AllowedResourceScope === own.scope && inScope(x.InScope)),
			detail: JSON.stringify(mine.map((x) => [x.RoleName, x.AllowedResourceScope, x.ScopeType, x.InScope])),
		},
		{
			check: `exchange rbac: ${own.scope} holds only ${own.mailbox}`,
			pass: scope.length === 1 && scope[0]?.RecipientFilter === `CustomAttribute1 -eq '${own.scope}'` && boxes.length === 1 && boxes[0] === own.mailbox.toLowerCase(),
			detail: JSON.stringify({ filter: scope.map((x) => x.RecipientFilter), in_scope: boxes }),
		},
	];
}

export type Inputs = { base: string; appToken: string; scanToken: string; mailbox: string; deny: readonly string[]; outside?: readonly string[]; lastScopeChange: string; now: Date; exchange: ExchangeRows | null; rbac?: { inventory: Rbac; app: string; scope: string } };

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
	const SCAN = "graph: no app holds a tenant-wide grant that reads mail, or one that can grant it";
	checks.push(scan.ok ? { check: SCAN, pass: scan.apps.length === 0, detail: scan.apps.join(", ") || "none" } : { check: SCAN, pass: null, detail: typeof scan.status === "number" ? `HTTP ${scan.status}` : scan.status });
	if (i.exchange) checks.push(...exchangeChecks(i.exchange, i.mailbox, i.deny, i.outside));
	if (i.rbac) checks.push(...rbacChecks(i.rbac.inventory, { app: i.rbac.app, scope: i.rbac.scope, mailbox: i.mailbox }));
	const code = checks.some((c) => c.pass === false) ? 1 : checks.some((c) => c.pass === null) ? 3 : 0;
	return { code, checks };
}

const fetchGet: Get = async (url, token) => {
	const r = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
	return { status: r.status, json: await r.json().catch(() => null) };
};

async function main(): Promise<number> {
	const { values } = parseArgs({ options: { mailbox: { type: "string" }, deny: { type: "string", multiple: true }, outside: { type: "string", multiple: true }, "last-scope-change": { type: "string" }, exchange: { type: "string" }, rbac: { type: "string" }, app: { type: "string" }, scope: { type: "string" }, "graph-base": { type: "string" } } });
	const base = values["graph-base"] ?? "https://graph.microsoft.com";
	const u = new URL(base);
	// Only Graph, or a fake on this machine.
	if (!(u.protocol === "https:" && u.host === "graph.microsoft.com") && !(u.protocol === "http:" && u.hostname === "127.0.0.1")) {
		console.error("--graph-base must be https://graph.microsoft.com or a fake on 127.0.0.1");
		return 2;
	}
	const appToken = process.env.M365_TOKEN_APP;
	const scanToken = process.env.M365_TOKEN_SCAN;
	if (!values.mailbox || !values.deny?.length || !values["last-scope-change"] || !values.exchange || !values.rbac || !values.app || !values.scope || !appToken || !scanToken) {
		console.error("usage: M365_TOKEN_APP=... M365_TOKEN_SCAN=... isolation.ts --mailbox <A> --deny <B> --outside <owner> --outside <recovery> --last-scope-change <ISO> --exchange <file> --rbac <file> --app <A application id> --scope <A management scope>");
		return 2;
	}
	const exchange = JSON.parse(readFileSync(values.exchange, "utf8")) as ExchangeRows;
	const rbac = { inventory: JSON.parse(readFileSync(values.rbac, "utf8")) as Rbac, app: values.app, scope: values.scope };
	const outside = values.outside ?? [];
	const report = await isolationReport(fetchGet, { base, appToken, scanToken, mailbox: values.mailbox, deny: values.deny, outside, lastScopeChange: values["last-scope-change"], now: new Date(), exchange, rbac });
	console.log(JSON.stringify({ ran_at: new Date().toISOString(), mailbox: values.mailbox, deny: values.deny, outside, code: report.code, checks: report.checks }, null, 2));
	return report.code;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main();
