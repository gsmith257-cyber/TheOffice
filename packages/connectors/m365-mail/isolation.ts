// The mailbox isolation test and the scan for tenant-wide grants that read mail (docs/runbooks/m365-bootstrap.md,
// gate G-27). The operator runs it in the real tenant; builders run it against the fakes in isolation.unit.test.ts.
//
//   M365_TOKEN_APP=<business A's app token> \
//   M365_TOKEN_SCAN=<a token of an app with only Application.Read.All, RoleManagement.Read.Directory, Member.Read.Hidden,
//   GroupMember.Read.All, PrivilegedEligibilitySchedule.Read.AzureADGroup and LicenseAssignment.Read.All> \
//   node packages/connectors/m365-mail/isolation.ts --mailbox <A> --deny <B> --outside <owner> --outside <recovery> \
//     --last-scope-change <ISO time> --exchange <step 2's exchange.json> --app <A's application id> --scope <A's scope>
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
//   - a service principal's appRoleAssignedTo lists every app granted its application permissions
//     (https://learn.microsoft.com/graph/api/serviceprincipal-list-approleassignedto?view=graph-rest-1.0)
//   - Azure AD Graph (graph.windows.net) was fully retired on 31 August 2025, so no app can use a grant on it
//     (https://learn.microsoft.com/graph/migrate-azure-ad-graph-overview, read 6 December 2026); the scan skips it.
//
// The scan denies by default. The tenant is dedicated to the portfolio, and the owner and recovery mailboxes live
// outside it, so no app has a reason to change anything in it. An application permission on Microsoft Graph or Office
// 365 Exchange Online passes only when it is a read that does not read mail, and no service principal may hold or be
// eligible for any Entra role. Three rounds of blocklists each missed a permission or role that could move a mailbox
// into another business's scope, the last being Lifecycle Workflows, whose "Update user attributes" task writes
// extensionAttribute1, Exchange's CustomAttribute1 (lifecycle-workflow-tasks, read 6 December 2026).
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

export const GRAPH_APP_ID = "00000003-0000-0000-c000-000000000000";
export const EXCHANGE_APP_ID = "00000002-0000-0ff1-ce00-000000000000";
export const SETTLE_HOURS = 2;

export type Get = (url: string, token: string) => Promise<{ status: number; json: unknown }>;
export type Check = { check: string; pass: boolean | null; detail: string };
// The business's app's Test-ServicePrincipalAuthorization rows, keyed by the -Resource mailbox, as exchangeRowsFrom reads
// them from step 2's file. A mailbox outside the tenant, such as the owner's, has the cmdlet's error in place of rows,
// and `conflicting` when another test of it answered with rows.
type Row = { RoleName?: string; GrantedPermissions?: string; AllowedResourceScope?: string; ScopeType?: string; InScope?: unknown };
export type ExchangeRows = Record<string, Row[] | { error: string; conflicting?: true }>;

// MailboxSettings.ReadWrite counts: it creates Inbox rules (mailfolder-post-messagerules), and a rule can forward every
// message the mailbox receives.
const READS_MAIL = /^((Mail|Mail-Advanced|MailboxItem)\..+|MailboxSettings\.ReadWrite|EWS\.AccessAsApp|full_access_as_app)$/;
// The permissions Exchange reports as GrantedPermissions (comma-separated, or an array when a file was written without
// joining it), or null when it is anything but a list of permission names, such as a .NET type name: unknown.
const PERMISSION = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/;
export function permissionsOf(p: unknown): string[] | null {
	const items = Array.isArray(p) ? p : [p];
	if (!items.every((x) => typeof x === "string")) return null;
	const names = items.flatMap((x: string) => x.split(",")).map((x) => x.trim());
	return names.length && names.every((x) => PERMISSION.test(x)) ? names : null;
}
// Whether a permission, or a list of them as GrantedPermissions holds it, reads mail. An unreadable one reads none:
// unreadable() makes its check unknown.
export const readsMail = (p: unknown): boolean => (permissionsOf(p) ?? []).some((x) => READS_MAIL.test(x));
const unreadable = (rows: readonly Row[]): boolean => rows.some((r) => permissionsOf(r.GrantedPermissions) === null);
// A check's result: false when it failed, else null when a row it needed could not be read.
const verdict = (pass: boolean, unknown: boolean): boolean | null => (!pass ? false : unknown ? null : true);
// Test-ServicePrincipalAuthorization's InScope, documented as True or False: ConvertTo-Json writes the boolean, and a
// string is taken only in that spelling. Anything else is neither.
const scopeOf = (v: unknown): boolean | null => (v === true || v === "True" ? true : v === false || v === "False" ? false : null);

// One mailbox read with the business app's token: 2xx is access, 401, 403 and 404 are denial, and anything else
// (429, 5xx) leaves the result unknown.
async function read(get: Get, base: string, token: string, mailbox: string): Promise<"allowed" | "denied" | "unknown"> {
	const { status } = await get(`${base}/v1.0/users/${encodeURIComponent(mailbox)}/mailFolders/inbox/messages?$top=1&$select=id`, token);
	if (status >= 200 && status < 300) return "allowed";
	return [401, 403, 404].includes(status) ? "denied" : "unknown";
}

// A read permission: `<name>.Read` or `<name>.ReadBasic`, with at most one qualifier such as `.All`, `.Directory` or
// `.Hidden`. Every other shape, ReadWrite, ReadUpdate, Write, Manage, Activate, Send, Create, AsApp and
// full_access_as_app among them, may change something, and fails.
const READ_ONLY = /^[A-Za-z][A-Za-z0-9-]*\.(Read|ReadBasic)(\.[A-Za-z0-9]+)?$/;
const allowed = (value: string | undefined): boolean => READ_ONLY.test(value ?? "") && !readsMail(value);

// Every app with an application permission on Microsoft Graph or on Office 365 Exchange Online that is not a read
// that does not read mail, as "<app>: <permission>". A tenant always has Graph's service principal; one without
// Exchange Online's has no grant on it. Pages follow @odata.nextLink only on the base's own host: a link to any other
// host leaves the scan unknown, and the scan token is never sent there.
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
		const failed = await assigned(get, base, token, resource, apps);
		if (failed !== null) return { ok: false, status: failed };
	}
	return { ok: true, apps: [...new Set(apps)].sort() };
}

// Every item of a Graph listing, following @odata.nextLink only on the base's own host, or why the listing failed.
async function list(get: Get, base: string, token: string, url: string): Promise<{ ok: true; items: unknown[] } | { ok: false; status: number | string }> {
	const items: unknown[] = [];
	for (let next: unknown = url; next !== undefined; ) {
		if (typeof next !== "string" || !URL.canParse(next) || new URL(next).origin !== new URL(base).origin) return { ok: false, status: "a nextLink to another host" };
		const page = await get(next, token);
		if (page.status !== 200) return { ok: false, status: page.status };
		const body = page.json as { value?: unknown[]; "@odata.nextLink"?: unknown } | null;
		items.push(...(body?.value ?? []));
		next = body?.["@odata.nextLink"];
	}
	return { ok: true, items };
}

// Adds to `apps` each app assigned one of the resource's roles that `allowed` refuses. Each assignment is judged by the
// role its id names in the resource's own appRoles, so a renamed role counts by what the resource calls it now. An id
// the resource does not list cannot be judged: null, or why the scan is unknown.
async function assigned(get: Get, base: string, token: string, resource: { id: string; appRoles?: { id: string; value?: string }[] }, apps: string[]): Promise<number | string | null> {
	const roles = new Map((resource.appRoles ?? []).map((r) => [r.id, r.value]));
	const listed = await list(get, base, token, `${base}/v1.0/servicePrincipals/${resource.id}/appRoleAssignedTo`);
	if (!listed.ok) return listed.status;
	for (const a of listed.items as { appRoleId?: string; principalDisplayName?: string; principalId?: string }[]) {
		if (!roles.has(a?.appRoleId ?? "")) return `an app role assignment whose id ${a?.appRoleId} its resource does not list`;
		const value = roles.get(a.appRoleId as string);
		if (!allowed(value)) apps.push(`${a.principalDisplayName ?? a.principalId ?? "unnamed app"}: ${value}`);
	}
	return null;
}

// The tenant's role-assignable groups by id, with their names: List groups with $filter=isAssignableToRole eq true
// (group-list, which GroupMember.Read.All may call, read 6 December 2026). Only these
// groups can hold an Entra role (entra/identity/role-based-access-control/groups-concept).
export async function roleAssignableGroups(get: Get, base: string, token: string): Promise<{ ok: true; groups: Map<string, string> } | { ok: false; status: number | string }> {
	const r = await list(get, base, token, `${base}/v1.0/groups?$filter=${encodeURIComponent("isAssignableToRole eq true")}&$select=id,displayName`);
	if (!r.ok) return r;
	const groups = new Map<string, string>();
	for (const g of r.items as { id?: string; displayName?: string }[]) if (g?.id) groups.set(g.id, g.displayName ?? g.id);
	return { ok: true, groups };
}

// Microsoft Entra ID P2 and Microsoft Entra ID Governance, the service plans that carry PIM
// (entra/identity/users/licensing-service-plan-reference, read 6 December 2026).
const PIM_PLANS = new Set(["eec0eb4f-6444-4f95-aba0-50c24d67f998", "e866a266-3cff-43a3-acca-0c90a7e00c8b"]);

// Whether the tenant may have PIM: true when a subscription in any capabilityStatus but LockedOut, which "indicates that
// the customer canceled their subscription", includes either plan (subscribedsku-list, LicenseAssignment.Read.All, and
// the subscribedSku resource, read 6 December 2026); null when the read failed or a subscription's plans cannot be read.
async function pimLicensed(get: Get, base: string, token: string): Promise<boolean | null> {
	const r = await list(get, base, token, `${base}/v1.0/subscribedSkus?$select=capabilityStatus,servicePlans`);
	if (!r.ok) return null;
	const skus = r.items as { capabilityStatus?: unknown; servicePlans?: unknown }[];
	if (!skus.every((s) => Array.isArray(s?.servicePlans))) return null;
	return skus.some((s) => s.capabilityStatus !== "LockedOut" && (s.servicePlans as { servicePlanId?: string }[]).some((p) => PIM_PLANS.has(p?.servicePlanId ?? "")));
}

// Every service principal that holds or is eligible in PIM for any Entra role, built-in or custom, at any scope, directly
// or through a role-assignable group, as "<app>: <role>". It lists the directory's role definitions, role assignments and role
// eligibility schedules (rbacapplication-list-roledefinitions, -roleassignments and -roleeligibilityschedules, all
// readable with RoleManagement.Read.Directory, read 6 December 2026). An assignee that is a role-assignable group has
// its members listed (group-list-members, GroupMember.Read.All, and Member.Read.Hidden for a group with hidden
// membership); groups cannot be nested in one. A member that is not a user is an app: agentIdentity and
// agentIdentityBlueprintPrincipal are servicePrincipal types of their own (agentidentity), and a type the scan does not
// know, or none, counts too. Any other assignee is read as a service principal (serviceprincipal-get,
// Application.Read.All), and only a 404 there is not an app; a 403 or any other answer leaves the scan unknown.
//
// An app that owns a role-assignable group can add itself as a member, and one eligible in PIM for Groups can activate
// membership or ownership, so either fails the scan for every role-assignable group, which can be given a role at any
// time. The group's owners (group-list-owners, GroupMember.Read.All) and its PIM for Groups eligibility
// (privilegedaccessgroup-list-eligibilityschedules, which needs a groupId filter, PrivilegedEligibilitySchedule.Read.AzureADGroup)
// are read for each, read 6 December 2026. The owners page says "service principals are not listed as group owners"
// on v1.0 yet, so each service principal's owned objects are read too (serviceprincipal-list-ownedobjects,
// Application.Read.All).
export async function directoryRoles(get: Get, base: string, token: string, groups: ReadonlyMap<string, string>): Promise<{ ok: true; apps: string[] } | { ok: false; status: number | string }> {
	const defs = await list(get, base, token, `${base}/v1.0/roleManagement/directory/roleDefinitions?$select=id,displayName`);
	if (!defs.ok) return defs;
	// Role names, for the report only: every role counts, named or not.
	const names = new Map((defs.items as { id?: string; displayName?: string }[]).map((d) => [d?.id, d?.displayName]));
	const apps: string[] = [];
	type Listed = { "@odata.type"?: string; id?: string; displayName?: string };
	const notUsers = (items: unknown[]) => (items as Listed[]).filter((m) => m?.["@odata.type"] !== "#microsoft.graph.user").map((m) => m?.displayName ?? m?.id ?? "an unnamed member");
	// A principal by id: its name when it is a service principal, null when Graph says it is none.
	const principal = async (id: string): Promise<{ ok: true; app: string | null } | { ok: false; status: number }> => {
		const sp = await get(`${base}/v1.0/servicePrincipals/${encodeURIComponent(id)}?$select=id,displayName`, token);
		if (sp.status === 404) return { ok: true, app: null };
		if (sp.status !== 200) return { ok: false, status: sp.status };
		return { ok: true, app: (sp.json as { displayName?: string } | null)?.displayName ?? id };
	};
	// When P2 or Governance lapses, eligible assignments are removed and PIM's API is no longer available
	// (entra/id-governance/licensing-fundamentals, read 6 December 2026), so a 403 on an eligibility listing in a tenant
	// whose subscriptions hold neither plan means no eligibilities: null. Otherwise, or when the licence read fails, the
	// 403 leaves the scan unknown and says why. Any other failure stays as it is.
	let licensed: Promise<boolean | null> | undefined;
	const pim = async (r: { ok: false; status: number | string }) => {
		if (r.status !== 403) return r;
		if ((await (licensed ??= pimLicensed(get, base, token))) === false) return null;
		return { ok: false, status: "HTTP 403 on a PIM eligibility listing in a tenant whose subscriptions include Microsoft Entra ID P2 or Microsoft Entra ID Governance, or whose licence read failed: see docs/runbooks/m365-bootstrap.md" } as const;
	};
	// A group's members, read once however many roles it holds.
	const members = new Map<string, string[]>();
	for (const [kind, how] of [["roleAssignments", ""], ["roleEligibilitySchedules", " (eligible)"]] as const) {
		const held = await list(get, base, token, `${base}/v1.0/roleManagement/directory/${kind}?$select=principalId,roleDefinitionId`);
		if (!held.ok) {
			const why = kind === "roleEligibilitySchedules" ? await pim(held) : held;
			if (why) return why;
			continue;
		}
		for (const a of held.items as { principalId?: string; roleDefinitionId?: string }[]) {
			if (!a?.principalId) continue;
			const role = names.get(a.roleDefinitionId) ?? `role ${a.roleDefinitionId}`;
			const group = groups.get(a.principalId);
			if (group !== undefined) {
				if (!members.has(a.principalId)) {
					const listed = await list(get, base, token, `${base}/v1.0/groups/${encodeURIComponent(a.principalId)}/members`);
					if (!listed.ok) return listed;
					members.set(a.principalId, notUsers(listed.items));
				}
				for (const m of members.get(a.principalId) ?? []) apps.push(`${m}: ${role}${how} through ${group}`);
				continue;
			}
			const p = await principal(a.principalId);
			if (!p.ok) return p;
			if (p.app !== null) apps.push(`${p.app}: ${role}${how}`);
		}
	}
	for (const [id, group] of groups) {
		const owners = await list(get, base, token, `${base}/v1.0/groups/${encodeURIComponent(id)}/owners`);
		if (!owners.ok) return owners;
		for (const o of notUsers(owners.items)) apps.push(`${o}: owner of ${group}`);
		const eligible = await list(get, base, token, `${base}/v1.0/identityGovernance/privilegedAccess/group/eligibilitySchedules?$filter=${encodeURIComponent(`groupId eq '${id}'`)}`);
		const why = eligible.ok ? null : await pim(eligible);
		if (why) return why;
		for (const e of (eligible.ok ? eligible.items : []) as { principalId?: string; accessId?: string }[]) {
			const p = e?.principalId ? await principal(e.principalId) : ({ ok: false, status: "an eligibility with no principal" } as const);
			if (!p.ok) return p;
			if (p.app !== null) apps.push(`${p.app}: eligible ${e.accessId ?? "member"} of ${group}`);
		}
	}
	if (groups.size) {
		const sps = await list(get, base, token, `${base}/v1.0/servicePrincipals?$select=id,displayName`);
		if (!sps.ok) return sps;
		for (const sp of sps.items as { id?: string; displayName?: string }[]) {
			if (!sp?.id) continue;
			const owned = await list(get, base, token, `${base}/v1.0/servicePrincipals/${encodeURIComponent(sp.id)}/ownedObjects?$select=id`);
			if (!owned.ok) return owned;
			for (const o of owned.items as { id?: string }[]) {
				const group = groups.get(o?.id ?? "");
				if (group !== undefined) apps.push(`${sp.displayName ?? sp.id}: owner of ${group}`);
			}
		}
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
	// Every mail role of a mailbox in the tenant has this InScope; a row the checker cannot read leaves it unknown.
	const scoped = (box: string, want: boolean) => {
		const rs = mail(box);
		const unknown = unreadable(list(box) ?? []);
		return { pass: verdict((rs.length > 0 || unknown) && rs.every((r) => scopeOf(r.InScope) === want), unknown), detail: JSON.stringify(rs.map((r) => [r.RoleName, r.InScope])) };
	};
	out.push({ check: `exchange: mail roles in scope for ${mailbox}`, ...scoped(mailbox, true) });
	for (const box of deny) out.push({ check: `exchange: mail roles out of scope for ${box}`, ...scoped(box, false) });
	for (const box of outside) {
		const r = rows[box];
		const error = r && !Array.isArray(r) && typeof r.error === "string" && !r.conflicting ? r.error.trim() : "";
		out.push({ check: `exchange: ${box} is outside the tenant`, pass: error !== "", detail: error || JSON.stringify(r ?? null) });
	}
	const orgRows = Object.values(rows).flatMap((r) => (Array.isArray(r) ? r : [])).filter((r) => r.ScopeType === "Organization");
	const org = orgRows.filter((r) => readsMail(r.GrantedPermissions));
	out.push({ check: "exchange: no mail role assigned organization-wide", pass: verdict(org.length === 0, unreadable(orgRows)), detail: JSON.stringify(org.map((r) => r.RoleName)) });
	return out;
}

// Exchange RBAC for Applications, as rbacFrom reads it from step 2's file: every management role assignment to a service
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
type Principal = Rbac["principals"][number];

const array = <T>(v: unknown): T[] | null => (Array.isArray(v) ? (v as T[]) : null);
// A management scope's filter that the checker can judge: CustomAttribute1 alone, which only the owner and the writers
// the Graph scan fails on can set. Any other property may have a writer the scan does not know.
const JUDGED_FILTER = /^CustomAttribute1 -eq '[^']*'$/;

// Four checks on the RBAC inventory: every app that holds a role assignment was tested, and holds only application
// roles (an Exchange management role lets it manage RBAC); no other app can read the business's mailbox or holds a mail
// role organization-wide; the business's own app reads mail only through its own scope; and that scope's filter is the
// runbook's and holds the business's mailbox alone. Another app's mail role passes only when Exchange says it is out of
// scope for the mailbox, through a CustomRecipientScope the file lists once with a judged filter: an administrative
// unit, which an admin can give the mailbox, or a scope the checker cannot judge, fails. A file whose arrays are
// wrapped in an object fails every check.
export function rbacChecks(r: Rbac, own: { app: string; scope: string; mailbox: string }): Check[] {
	const principals = array<Principal>(r?.principals);
	const assignments = array<Rbac["assignments"][number]>(r?.assignments);
	const scopes = array<Rbac["scopes"][number]>(r?.scopes) ?? [];
	const ids = (p: Principal) => [p.AppId, p.ObjectId, p.DisplayName].filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase());
	const tested = new Set((principals ?? []).flatMap(ids));
	const untested = (assignments ?? []).filter((a) => !tested.has(String(a.RoleAssigneeName ?? "").toLowerCase()) || !String(a.Role ?? "").startsWith("Application "));
	const rowsOf = (p: Principal) => array<Row>(p.Rows) ?? [];
	const errored = (principals ?? []).filter((p) => (typeof p.Error === "string" && p.Error.trim() !== "") || unreadable(rowsOf(p)));
	const mailRows = (p: Principal) => rowsOf(p).filter((x) => readsMail(x.GrantedPermissions));
	const app = own.app.toLowerCase();
	const isOwn = (p: Principal) => String(p.AppId ?? "").toLowerCase() === app;
	const judged = (name: unknown) => {
		const s = scopes.filter((x) => x.Name === name);
		return s.length === 1 && JUDGED_FILTER.test(String(s[0]?.RecipientFilter));
	};
	const fenced = (x: Row) => scopeOf(x.InScope) === false && x.ScopeType === "CustomRecipientScope" && judged(x.AllowedResourceScope);
	const others = (principals ?? []).filter((p) => !isOwn(p)).flatMap((p) => mailRows(p).filter((x) => !fenced(x)).map((x) => [p.DisplayName ?? p.AppId, x.RoleName, x.AllowedResourceScope, x.ScopeType, x.InScope]));
	const mine = (principals ?? []).filter(isOwn).flatMap(mailRows);
	const scope = scopes.filter((x) => x.Name === own.scope);
	const boxes = (array<string>(r?.in_scope) ?? []).map((x) => String(x).toLowerCase());
	return [
		{
			check: "exchange rbac: every app with a role assignment was tested",
			pass: !principals || !assignments || untested.length ? false : errored.length ? null : true,
			detail: JSON.stringify({ untested: untested.map((a) => [a.RoleAssigneeName, a.Role]), errored: errored.map((p) => [p.DisplayName ?? p.AppId, p.Error || "a GrantedPermissions the checker cannot read"]) }),
		},
		{ check: `exchange rbac: only ${own.app} can read ${own.mailbox}, and no app reads every mailbox`, pass: principals !== null && others.length === 0, detail: JSON.stringify(others) },
		{
			check: `exchange rbac: ${own.app} reads mail only through ${own.scope}`,
			pass: mine.length > 0 && mine.every((x) => x.ScopeType === "CustomRecipientScope" && x.AllowedResourceScope === own.scope && scopeOf(x.InScope) === true),
			detail: JSON.stringify(mine.map((x) => [x.RoleName, x.AllowedResourceScope, x.ScopeType, x.InScope])),
		},
		{
			check: `exchange rbac: ${own.scope} holds only ${own.mailbox}`,
			pass: scope.length === 1 && scope[0]?.RecipientFilter === `CustomAttribute1 -eq '${own.scope}'` && boxes.length === 1 && boxes[0] === own.mailbox.toLowerCase(),
			detail: JSON.stringify({ filter: scope.map((x) => x.RecipientFilter), in_scope: boxes }),
		},
	];
}

// Step 2's file: the raw cmdlet objects, as `ConvertTo-Json -Depth 6 -EnumsAsStrings` writes them
// (https://learn.microsoft.com/powershell/module/microsoft.powershell.utility/convertto-json?view=powershell-7.6, read
// 6 December 2026). The PowerShell decides nothing; this file's readers make every choice, so each is tested. The
// property names are those Learn's RBAC for Applications examples and the Get-ManagementRoleAssignment,
// Get-ServicePrincipal, Get-ManagementScope, Get-Recipient and Test-ServicePrincipalAuthorization pages show (all read
// 6 December 2026); Learn shows them in tables, not as JSON, so the live run is the first to see the serialized shape.
export type Inventory = { assignments?: unknown; principals?: unknown; scopes?: unknown; recipients?: unknown; tests?: unknown };
type Test = { AppId?: unknown; Resource?: unknown; Rows?: unknown; Error?: unknown };

// A cmdlet property as text: a string as written, an object such as a role identity by its Name, and an SMTP address
// object by its Address. Anything else, an enum written as a number among them, is empty and matches nothing.
const text = (v: unknown): string => {
	if (typeof v === "string") return v;
	const o = (typeof v === "object" && v !== null ? v : {}) as { Name?: unknown; Address?: unknown };
	return typeof o.Name === "string" ? o.Name : typeof o.Address === "string" ? o.Address : "";
};
const same = (a: unknown, b: string) => text(a).toLowerCase() === b.toLowerCase();
const rowOf = (x: Record<string, unknown>): Row => ({ RoleName: text(x?.RoleName), GrantedPermissions: x?.GrantedPermissions as string, AllowedResourceScope: text(x?.AllowedResourceScope), ScopeType: text(x?.ScopeType), InScope: x?.InScope });
// Every test of one app against one mailbox, as one result no better than the worst of them: the rows of those that
// answered, and the errors of those that failed.
function merged(ts: readonly Test[]): { rows: Row[]; errors: string[] } {
	const rows: Row[] = [];
	const errors: string[] = [];
	for (const t of ts) {
		if (text(t.Error).trim()) errors.push(text(t.Error));
		else rows.push(...(array<Record<string, unknown>>(t.Rows) ?? []).map(rowOf));
	}
	return { rows, errors };
}

// The business's app's tests, keyed by mailbox, for exchangeChecks. Two tests of one mailbox merge: rows when none
// failed, the error when all did, and the error marked conflicting when some did, which fails every check.
export function exchangeRowsFrom(inv: Inventory, app: string): ExchangeRows {
	const byBox = new Map<string, Test[]>();
	for (const t of (array<Test>(inv?.tests) ?? []).filter((x) => same(x?.AppId, app))) byBox.set(text(t.Resource), [...(byBox.get(text(t.Resource)) ?? []), t]);
	return Object.fromEntries(
		[...byBox].map(([box, ts]) => {
			const { rows, errors } = merged(ts);
			return [box, !errors.length ? rows : errors.length < ts.length ? { error: errors.join("; "), conflicting: true as const } : { error: errors.join("; ") }];
		}),
	);
}

// The RBAC inventory rbacChecks reads. A role assignment counts when its assignee is a service principal, its role is
// an application role, in any case Exchange spells them, or its assignee names a listed service principal. Each service
// principal carries its tests against the business's mailbox, merged: every row they hold, and an error when one
// failed or there is none. Anything not an array passes through and fails.
export function rbacFrom(inv: Inventory, mailbox: string): Rbac {
	const tests = array<Test>(inv?.tests);
	const objects = (v: unknown) => array<Record<string, unknown>>(v)?.filter((x) => typeof x === "object" && x !== null);
	const listed = new Set((objects(inv?.principals) ?? []).flatMap((p) => [p.AppId, p.ObjectId, p.DisplayName].map((x) => text(x).toLowerCase()).filter(Boolean)));
	const assignments = objects(inv?.assignments)
		?.filter((a) => same(a.RoleAssigneeType, "ServicePrincipal") || text(a.Role).toLowerCase().startsWith("application ") || listed.has(text(a.RoleAssigneeName).toLowerCase()))
		.map((a) => ({ Name: text(a.Name), Role: text(a.Role), RoleAssigneeName: text(a.RoleAssigneeName), RoleAssigneeType: text(a.RoleAssigneeType) }));
	const principals = objects(inv?.principals)?.map((p) => {
		const t = (tests ?? []).filter((x) => same(x?.AppId, text(p.AppId)) && same(x?.Resource, mailbox));
		const { rows, errors } = merged(t);
		return { AppId: text(p.AppId), ObjectId: text(p.ObjectId), DisplayName: text(p.DisplayName), Rows: rows, Error: t.length ? errors.join("; ") || null : "no Test-ServicePrincipalAuthorization result" };
	});
	const scopes = objects(inv?.scopes)?.map((x) => ({ Name: text(x.Name), RecipientFilter: text(x.RecipientFilter) }));
	const inScopeBoxes = objects(inv?.recipients)?.map((x) => text(x.PrimarySmtpAddress));
	return { assignments: assignments ?? (inv?.assignments as never), principals: principals ?? (inv?.principals as never), scopes: scopes ?? (inv?.scopes as never), in_scope: inScopeBoxes ?? (inv?.recipients as never) };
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
	const groups = await roleAssignableGroups(get, i.base, i.scanToken);
	const roles = groups.ok ? await directoryRoles(get, i.base, i.scanToken, groups.groups) : groups;
	for (const [check, r] of [
		["graph: no app holds an application permission but a read that does not read mail", scan],
		["graph: no service principal holds or is eligible for an Entra role", roles],
	] as const)
		checks.push(r.ok ? { check, pass: r.apps.length === 0, detail: r.apps.join(", ") || "none" } : { check, pass: null, detail: typeof r.status === "number" ? `HTTP ${r.status}` : r.status });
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
	const { values } = parseArgs({ options: { mailbox: { type: "string" }, deny: { type: "string", multiple: true }, outside: { type: "string", multiple: true }, "last-scope-change": { type: "string" }, exchange: { type: "string" }, app: { type: "string" }, scope: { type: "string" }, "graph-base": { type: "string" } } });
	const base = values["graph-base"] ?? "https://graph.microsoft.com";
	const u = new URL(base);
	// Only Graph, or a fake on this machine.
	if (!(u.protocol === "https:" && u.host === "graph.microsoft.com") && !(u.protocol === "http:" && u.hostname === "127.0.0.1")) {
		console.error("--graph-base must be https://graph.microsoft.com or a fake on 127.0.0.1");
		return 2;
	}
	const appToken = process.env.M365_TOKEN_APP;
	const scanToken = process.env.M365_TOKEN_SCAN;
	if (!values.mailbox || !values.deny?.length || !values["last-scope-change"] || !values.exchange || !values.app || !values.scope || !appToken || !scanToken) {
		console.error("usage: M365_TOKEN_APP=... M365_TOKEN_SCAN=... isolation.ts --mailbox <A> --deny <B> --outside <owner> --outside <recovery> --last-scope-change <ISO> --exchange <step 2's exchange.json> --app <A application id> --scope <A management scope>");
		return 2;
	}
	const inv = JSON.parse(readFileSync(values.exchange, "utf8")) as Inventory;
	const exchange = exchangeRowsFrom(inv, values.app);
	const rbac = { inventory: rbacFrom(inv, values.mailbox), app: values.app, scope: values.scope };
	const outside = values.outside ?? [];
	const report = await isolationReport(fetchGet, { base, appToken, scanToken, mailbox: values.mailbox, deny: values.deny, outside, lastScopeChange: values["last-scope-change"], now: new Date(), exchange, rbac });
	console.log(JSON.stringify({ ran_at: new Date().toISOString(), mailbox: values.mailbox, deny: values.deny, outside, code: report.code, checks: report.checks }, null, 2));
	return report.code;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main();
