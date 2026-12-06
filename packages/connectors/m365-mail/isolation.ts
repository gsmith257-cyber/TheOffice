// The mailbox isolation test and the scan for tenant-wide grants that read mail (docs/runbooks/m365-bootstrap.md,
// gate G-27). The operator runs it in the real tenant; builders run it against the fakes in isolation.unit.test.ts.
//
//   M365_TOKEN_APP=<business A's app token> \
//   M365_TOKEN_SCAN=<a token of an app with only Application.Read.All, RoleManagement.Read.Directory, Group.ReadBasic.All
//   and Member.Read.Hidden> \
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
// The business's app's Test-ServicePrincipalAuthorization rows, keyed by the -Resource mailbox, as exchangeRowsFrom reads
// them from step 2's file. A mailbox outside the tenant, such as the owner's, has the cmdlet's error in place of rows.
type Row = { RoleName?: string; GrantedPermissions?: string; AllowedResourceScope?: string; ScopeType?: string; InScope?: unknown };
export type ExchangeRows = Record<string, Row[] | { error: string }>;

// MailboxSettings.ReadWrite counts: it creates Inbox rules (mailfolder-post-messagerules), and a rule can forward every
// message the mailbox receives.
const READS_MAIL = /^((Mail|Mail-Advanced|MailboxItem)\..+|MailboxSettings\.ReadWrite|EWS\.AccessAsApp|full_access_as_app)$/;
// Whether a permission, or a list of them as Exchange reports GrantedPermissions (comma-separated, or an array when a
// file was written without joining it), reads mail.
export const readsMail = (p: unknown): boolean => (Array.isArray(p) ? p : [p]).some((x) => typeof x === "string" && x.split(",").some((y) => READS_MAIL.test(y.trim())));
// Application roles that let an app give itself, or act as, an app that reads mail, per resource, by Learn's name and
// id. A role counts when either matches, so a renamed role or a reused name still fails the scan.
//   Microsoft Graph (https://learn.microsoft.com/graph/permissions-reference, read 5 and 6 December 2026): every
//   application permission that adds credentials to an app, assigns roles or app roles, or grants consent. The ones
//   that "allow granting authorization" (AppRoleAssignment.ReadWrite.All, RoleManagement.ReadWrite.Directory, which adds
//   members to Entra roles, and EntitlementManagement.ReadWrite.All, whose access packages carry Entra roles and app
//   roles), the PIM schedules and requests for directory roles, app roles and the groups that can hold roles, and
//   RoleManagement-Authorization.ReadWrite.All's role assignments. The ones that "allow managing credentials" and so
//   "act as other entities" (Application.ReadWrite.All, Application.ReadWrite.OwnedBy on the apps it owns, and the
//   agent identity blueprint credentials, agentidentityblueprint-addpassword), and Directory.ReadWrite.All, which
//   writes the directory as a whole. The consent ones: DelegatedPermissionGrant.ReadWrite.All, which grants delegated
//   permissions to any API, ConsentRequest.ReadWrite.All, which approves consent requests, and
//   Policy.ReadWrite.PermissionGrant, which sets who may consent to what. And RoleManagement.ReadWrite.Exchange, which
//   creates Exchange role assignments and management scopes.
//   Read 6 December 2026, same page: DelegatedAdminRelationship.ReadWrite.All, which manages delegated admin
//   relationships and their role assignments; RoleManagementPolicy.ReadWrite.*, which rewrites the PIM policies that
//   guard activation of directory roles, groups and app roles; User-PasswordProfile.ReadWrite.All, which "reset[s]
//   passwords for all users", and UserAuthenticationMethod.ReadWrite.All and every UserAuthMethod-*.ReadWrite.All, which
//   write a user's sign-in methods, so an app with one can take over an admin's account; and the TeamsAppInstallation
//   permissions that "manage permission grants", which grant resource-specific consent to apps. Learn's list of RSC
//   permissions holds none that reads mail today, so those count because they grant consent.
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
		"Directory.ReadWrite.All": "19dbc75e-c2e2-444c-a770-ec69d8559fc7",
		"EntitlementManagement.ReadWrite.All": "9acd699f-1e81-4958-b001-93b1d2506e19",
		"PrivilegedAccess.ReadWrite.AzureAD": "854d9ab1-6657-4ec8-be45-823027bcd009", // gitleaks:allow, a public permission id
		"PrivilegedAccess.ReadWrite.AzureADGroup": "2f6817f8-7b12-4f0f-bc18-eeaf60705a9e", // gitleaks:allow, a public permission id
		"PrivilegedAssignmentSchedule.ReadWrite.AzureADGroup": "41202f2c-f7ab-45be-b001-85c9728b9d69",
		"PrivilegedEligibilitySchedule.ReadWrite.AzureADGroup": "618b6020-bca8-4de6-99f6-ef445fa4d857",
		"RoleManagement-Authorization.ReadWrite.All": "7c4d6288-8d2f-40e0-82ce-efa72265e9fb",
		"AgentIdentityBlueprint.AddRemoveCreds.All": "0510736e-bdfb-4b37-9a1f-89b4a074763a", // gitleaks:allow, a public permission id
		"AgentIdentityBlueprint.ReadWrite.All": "7fddd33b-d884-4ec0-8696-72cff90ff825",
		"ConsentRequest.ReadWrite.All": "9f1b81a7-0223-4428-bfa4-0bcb5535f27d",
		"Policy.ReadWrite.PermissionGrant": "a402ca1c-2696-4531-972d-6e5ee4aa11ea",
		"DelegatedAdminRelationship.ReadWrite.All": "cc13eba4-8cd8-44c6-b4d4-f93237adce58",
		"RoleManagementPolicy.ReadWrite.AzureADGroup": "b38dcc4d-a239-4ed6-aa84-6c65b284f97c",
		"RoleManagementPolicy.ReadWrite.Directory": "31e08e0a-d3f7-4ca2-ac39-7343fb83e8ad",
		"RoleManagementPolicy.ReadWrite.EntraAppRole": "ec563bdb-80dc-47c0-81d3-bff47cc6ac06",
		"TeamsAppInstallation.ManageSelectedForChat.All": "22b74aab-d9e4-46f7-9424-f24b42307227",
		"TeamsAppInstallation.ManageSelectedForTeam.All": "b448d252-1f26-4227-b6ff-21ab510975a2",
		"TeamsAppInstallation.ManageSelectedForUser.All": "e97a9235-5b3c-43c4-b37d-6786a173fae4",
		"TeamsAppInstallation.ReadWriteAndConsentForChat.All": "6e74eff9-4a21-45d6-bc03-3a20f61f8281",
		"TeamsAppInstallation.ReadWriteAndConsentForTeam.All": "b0c13be0-8e20-4bc5-8c55-963c23a39ce9",
		"TeamsAppInstallation.ReadWriteAndConsentForUser.All": "32ca478f-f89e-41d0-aaf8-101deb7da510",
		"TeamsAppInstallation.ReadWriteAndConsentSelfForChat.All": "ba1ba90b-2d8f-487e-9f16-80728d85bb5c",
		"TeamsAppInstallation.ReadWriteAndConsentSelfForTeam.All": "1e4be56c-312e-42b8-a2c9-009600d732c0",
		"TeamsAppInstallation.ReadWriteAndConsentSelfForUser.All": "a87076cf-6abd-4e56-8559-4dbdf41bef96",
		"User-PasswordProfile.ReadWrite.All": "cc117bb9-00cf-4eb8-b580-ea2a878fe8f7",
		"UserAuthenticationMethod.ReadWrite.All": "50483e42-d915-4231-9639-7fdb7fd190e5",
		"UserAuthMethod-Email.ReadWrite.All": "e8ecb853-1435-4a49-95ba-ec5b31b11672",
		"UserAuthMethod-External.ReadWrite.All": "c7a22c2e-5b01-4129-8159-6c8be2c78f16",
		"UserAuthMethod-HardwareOATH.ReadWrite.All": "7e9ebcc1-90aa-4471-8051-e68d6b4e9c89",
		"UserAuthMethod-MicrosoftAuthApp.ReadWrite.All": "c833c349-a1ab-4b6d-94a2-fa9a8674420c", // gitleaks:allow, a public permission id
		"UserAuthMethod-Passkey.ReadWrite.All": "0400e371-7db1-4338-a269-96069eb65227", // gitleaks:allow, a public permission id
		"UserAuthMethod-Password.ReadWrite.All": "f6d38dfd-ec08-4995-8f07-23e929df0936", // gitleaks:allow, a public permission id
		"UserAuthMethod-Phone.ReadWrite.All": "6e85d483-7092-4375-babe-0a94a8213a58",
		"UserAuthMethod-PlatformCred.ReadWrite.All": "1a87acf4-a9ca-4576-a974-452ea265d5f6",
		"UserAuthMethod-QR.ReadWrite.All": "4869299f-18c3-40c8-98f2-222657e67db1",
		"UserAuthMethod-ResourceKey.ReadWrite.All": "1bf7461f-222a-4525-9760-f7739228d0f4", // gitleaks:allow, a public permission id
		"UserAuthMethod-SoftwareOATH.ReadWrite.All": "787442d4-3c6e-4e99-aa95-8ccca20a48ff",
		"UserAuthMethod-TAP.ReadWrite.All": "627169a8-8c15-451c-861a-5b80e383de5c",
		"UserAuthMethod-WindowsHello.ReadWrite.All": "f14eee8a-713e-45aa-8223-2ab74632db1a",
	},
	[EXCHANGE_APP_ID]: { "Exchange.ManageAsApp": "dc50a0fb-09a3-484d-be87-e023b12c6440" },
};
// Group.ReadWrite.All and GroupMember.ReadWrite.All write any group's members. Learn says managing a role-assignable
// group's members also needs RoleManagement.ReadWrite.Directory, which the list above holds, but a group's owners can
// manage it (https://learn.microsoft.com/entra/identity/role-based-access-control/groups-concept, read 6 December 2026),
// so in a tenant that has a role-assignable group the scan fails closed on both.
const GRANTS_MAIL_WITH_ROLE_GROUPS: Readonly<Record<string, string>> = {
	"Group.ReadWrite.All": "62a82d76-70ea-41e2-9197-370581804d09",
	"GroupMember.ReadWrite.All": "dbaae8cf-10b5-4b86-a4a1-f871c94c6695",
};
const matches = (known: Readonly<Record<string, string>>, r: { id: string; value?: string }): boolean => Object.hasOwn(known, r.value ?? "") || Object.values(known).includes(r.id);
const grantsMail = (resource: string, r: { id: string; value?: string }, roleGroups: boolean): boolean => matches(GRANTS_MAIL[resource] ?? {}, r) || (roleGroups && resource === GRAPH_APP_ID && matches(GRANTS_MAIL_WITH_ROLE_GROUPS, r));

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
// never sent there. `roleGroups` says whether the tenant has a role-assignable group.
export async function tenantWideMail(get: Get, base: string, token: string, roleGroups: boolean): Promise<{ ok: true; apps: string[] } | { ok: false; status: number | string }> {
	const apps: string[] = [];
	for (const appId of [GRAPH_APP_ID, EXCHANGE_APP_ID]) {
		const sp = await get(`${base}/v1.0/servicePrincipals?$filter=${encodeURIComponent(`appId eq '${appId}'`)}&$select=id,appRoles`, token);
		if (sp.status !== 200) return { ok: false, status: sp.status };
		const resource = (sp.json as { value?: { id: string; appRoles?: { id: string; value?: string }[] }[] }).value?.[0];
		if (!resource) {
			if (appId === GRAPH_APP_ID) return { ok: false, status: 404 };
			continue;
		}
		const failed = await assignedMail(get, base, token, appId, resource, apps, roleGroups);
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

// Adds to `apps` each app assigned one of the resource's roles that reads mail or can grant it. Null, or why the
// listing failed.
async function assignedMail(get: Get, base: string, token: string, appId: string, resource: { id: string; appRoles?: { id: string; value?: string }[] }, apps: string[], roleGroups: boolean): Promise<number | string | null> {
	const mailRoles = new Set((resource.appRoles ?? []).filter((r) => readsMail(r.value) || grantsMail(appId, r, roleGroups)).map((r) => r.id));
	const assigned = await list(get, base, token, `${base}/v1.0/servicePrincipals/${resource.id}/appRoleAssignedTo`);
	if (!assigned.ok) return assigned.status;
	for (const a of assigned.items as { appRoleId?: string; principalDisplayName?: string; principalId?: string }[]) if (a?.appRoleId && mailRoles.has(a.appRoleId)) apps.push(a.principalDisplayName ?? a.principalId ?? "unnamed app");
	return null;
}

// Entra roles with which a service principal reads mail or gives itself access, by Learn's name and template id
// (https://learn.microsoft.com/entra/identity/role-based-access-control/permissions-reference, read 6 December 2026).
// Exchange Administrator administers Exchange, and Exchange Recipient Administrator writes the CustomAttribute1 that
// puts a mailbox in a scope. The others hold an action that adds credentials to an app (applications/,
// servicePrincipals/ or agentIdentityBlueprints/credentials/update), assigns roles (roleAssignments/allProperties/
// allTasks) or app roles (servicePrincipals/appRoleAssignedTo/update), grants consent (oAuth2PermissionGrants/
// allProperties/allTasks, servicePrincipals/managePermissionGrantsForAll), or resets any admin's sign-in (Privileged
// Authentication Administrator). A role counts when its name or its id matches, and so does every custom role, which
// the scan cannot judge.
const ROLES_THAT_GRANT_MAIL: Readonly<Record<string, string>> = {
	"Global Administrator": "62e90394-69f5-4237-9190-012177145e10",
	"Privileged Role Administrator": "e8611ab8-c189-46e8-94e1-60213ab1f814",
	"Privileged Authentication Administrator": "7be44c8a-adaf-4e2a-84d6-ab2649e08a13",
	"Application Administrator": "9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3",
	"Cloud Application Administrator": "158c047a-c907-4556-b7ef-446551a6b5f7",
	"Application Developer": "cf1c38e5-3621-4004-a7cb-879624dced7c",
	"Exchange Administrator": "29232cdf-9323-42fd-ade2-1d097af3e4de",
	"Exchange Recipient Administrator": "31392ffb-586c-42d1-9346-e59415a2cc4e",
	"Agent ID Administrator": "db506228-d27e-4b7d-95e5-295956d6615f",
	"AI Administrator": "d2562ede-74db-457e-a7b6-544e236ebb61",
	"Directory Writers": "9360feb5-f418-4baa-8175-e2a00bac4301",
	"Hybrid Identity Administrator": "8ac3fc64-6eca-42ea-9e69-59f4c7b60eb2",
	"Identity Governance Administrator": "45d8d3c5-c802-45c6-b32a-1d70b5e1e86e",
	"User Administrator": "fe930be7-5e62-47db-91af-98c3a49a38b1",
	"Partner Tier1 Support": "4ba39ca4-527c-499a-b93d-d9b492c50246",
	"Partner Tier2 Support": "e00e864a-17c5-4a4b-9c06-f5b95a8d5bd8",
};
const ROLE_IDS = new Map(Object.entries(ROLES_THAT_GRANT_MAIL).map(([name, id]) => [id, name]));

// The tenant's role-assignable groups by id, with their names: List groups with $filter=isAssignableToRole eq true
// (group-list; Group.ReadBasic.All is the least privileged read permission it lists, read 6 December 2026). Only these
// groups can hold an Entra role (entra/identity/role-based-access-control/groups-concept).
export async function roleAssignableGroups(get: Get, base: string, token: string): Promise<{ ok: true; groups: Map<string, string> } | { ok: false; status: number | string }> {
	const r = await list(get, base, token, `${base}/v1.0/groups?$filter=${encodeURIComponent("isAssignableToRole eq true")}&$select=id,displayName`);
	if (!r.ok) return r;
	const groups = new Map<string, string>();
	for (const g of r.items as { id?: string; displayName?: string }[]) if (g?.id) groups.set(g.id, g.displayName ?? g.id);
	return { ok: true, groups };
}

// Every service principal that holds one of those Entra roles, assigned or eligible in PIM, directly or through a
// role-assignable group, as "<app>: <role>". It lists the directory's role definitions, role assignments and role
// eligibility schedules (rbacapplication-list-roledefinitions, -roleassignments and -roleeligibilityschedules, all
// readable with RoleManagement.Read.Directory, read 6 December 2026). An assignee that is a role-assignable group has
// its members listed (group-list-members, Group.ReadBasic.All, and Member.Read.Hidden for a group with hidden
// membership); groups cannot be nested in one. Any other assignee is read as a service principal (serviceprincipal-get,
// Application.Read.All), and a 404 there is a user, which this scan leaves to the owner.
export async function directoryRoles(get: Get, base: string, token: string, groups: ReadonlyMap<string, string>): Promise<{ ok: true; apps: string[] } | { ok: false; status: number | string }> {
	const defs = await list(get, base, token, `${base}/v1.0/roleManagement/directory/roleDefinitions?$select=id,templateId,displayName,isBuiltIn`);
	if (!defs.ok) return defs;
	const risky = new Map(ROLE_IDS);
	for (const d of defs.items as { id?: string; templateId?: string; displayName?: string; isBuiltIn?: boolean }[]) {
		const named = Object.hasOwn(ROLES_THAT_GRANT_MAIL, d?.displayName ?? "") ? d.displayName : undefined;
		const name = ROLE_IDS.get(d?.id ?? "") ?? ROLE_IDS.get(d?.templateId ?? "") ?? named ?? (d?.isBuiltIn === false ? `custom role ${d.displayName ?? d.id}` : undefined);
		if (name && d?.id) risky.set(d.id, name);
	}
	const apps: string[] = [];
	// A group's members, read once however many roles it holds.
	const members = new Map<string, unknown[]>();
	for (const [kind, how] of [["roleAssignments", ""], ["roleEligibilitySchedules", " (eligible)"]] as const) {
		const held = await list(get, base, token, `${base}/v1.0/roleManagement/directory/${kind}?$select=principalId,roleDefinitionId`);
		if (!held.ok) return held;
		for (const a of held.items as { principalId?: string; roleDefinitionId?: string }[]) {
			const role = risky.get(a?.roleDefinitionId ?? "");
			if (!role || !a.principalId) continue;
			const group = groups.get(a.principalId);
			if (group !== undefined) {
				if (!members.has(a.principalId)) {
					const listed = await list(get, base, token, `${base}/v1.0/groups/${encodeURIComponent(a.principalId)}/members`);
					if (!listed.ok) return listed;
					members.set(a.principalId, listed.items);
				}
				for (const m of members.get(a.principalId) as { "@odata.type"?: string; id?: string; displayName?: string }[]) if (m?.["@odata.type"] === "#microsoft.graph.servicePrincipal") apps.push(`${m.displayName ?? m.id}: ${role}${how} through ${group}`);
				continue;
			}
			const sp = await get(`${base}/v1.0/servicePrincipals/${encodeURIComponent(a.principalId)}?$select=id,displayName`, token);
			if (sp.status === 404) continue;
			if (sp.status !== 200) return { ok: false, status: sp.status };
			apps.push(`${(sp.json as { displayName?: string } | null)?.displayName ?? a.principalId}: ${role}${how}`);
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

const inScope = (v: unknown): boolean => v === true || v === "True";
// The scope types that limit a grant. Any other, Organization or one the file did not spell, counts as every mailbox.
const SCOPED = new Set(["CustomRecipientScope", "AdministrativeUnit"]);
const array = <T>(v: unknown): T[] | null => (Array.isArray(v) ? (v as T[]) : null);

// Four checks on the RBAC inventory: every app that holds a role assignment was tested, and holds only application
// roles (an Exchange management role lets it manage RBAC); no other app can read the business's mailbox or holds a mail
// role organization-wide; the business's own app reads mail only through its own scope; and that scope's filter is the
// runbook's and holds the business's mailbox alone. A PowerShell 5.1 file, whose arrays ConvertTo-Json wraps in an
// object, fails every check.
export function rbacChecks(r: Rbac, own: { app: string; scope: string; mailbox: string }): Check[] {
	const principals = array<Principal>(r?.principals);
	const assignments = array<Rbac["assignments"][number]>(r?.assignments);
	const ids = (p: Principal) => [p.AppId, p.ObjectId, p.DisplayName].filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase());
	const tested = new Set((principals ?? []).flatMap(ids));
	const untested = (assignments ?? []).filter((a) => !tested.has(String(a.RoleAssigneeName ?? "").toLowerCase()) || !String(a.Role ?? "").startsWith("Application "));
	const errored = (principals ?? []).filter((p) => typeof p.Error === "string" && p.Error.trim() !== "");
	const mailRows = (p: Principal) => (array<Row>(p.Rows) ?? []).filter((x) => readsMail(x.GrantedPermissions));
	const app = own.app.toLowerCase();
	const isOwn = (p: Principal) => String(p.AppId ?? "").toLowerCase() === app;
	const others = (principals ?? []).filter((p) => !isOwn(p)).flatMap((p) => mailRows(p).filter((x) => inScope(x.InScope) || !SCOPED.has(String(x.ScopeType))).map((x) => [p.DisplayName ?? p.AppId, x.RoleName, x.AllowedResourceScope]));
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
const rowsOf = (t: Test): Row[] | { error: string } => (text(t.Error).trim() ? { error: text(t.Error) } : ((array<Record<string, unknown>>(t.Rows) ?? []).map(rowOf)));

// The business's app's tests, keyed by mailbox, for exchangeChecks.
export function exchangeRowsFrom(inv: Inventory, app: string): ExchangeRows {
	return Object.fromEntries((array<Test>(inv?.tests) ?? []).filter((t) => same(t?.AppId, app)).map((t) => [text(t.Resource), rowsOf(t)]));
}

// The RBAC inventory rbacChecks reads. A role assignment counts when its assignee is a service principal or its role is
// an application role, in any case Exchange spells it. Each service principal carries its test against the business's
// mailbox; one with none is unknown. Anything not an array, as PowerShell 5.1 writes one, passes through and fails.
export function rbacFrom(inv: Inventory, mailbox: string): Rbac {
	const tests = array<Test>(inv?.tests);
	const objects = (v: unknown) => array<Record<string, unknown>>(v)?.filter((x) => typeof x === "object" && x !== null);
	const assignments = objects(inv?.assignments)
		?.filter((a) => same(a.RoleAssigneeType, "ServicePrincipal") || text(a.Role).toLowerCase().startsWith("application "))
		.map((a) => ({ Name: text(a.Name), Role: text(a.Role), RoleAssigneeName: text(a.RoleAssigneeName), RoleAssigneeType: text(a.RoleAssigneeType) }));
	const principals = objects(inv?.principals)?.map((p) => {
		const t = (tests ?? []).filter((x) => same(x?.AppId, text(p.AppId)) && same(x?.Resource, mailbox));
		const rows = t.length === 1 ? rowsOf(t[0] as Test) : { error: t.length ? "more than one Test-ServicePrincipalAuthorization result" : "no Test-ServicePrincipalAuthorization result" };
		return { AppId: text(p.AppId), ObjectId: text(p.ObjectId), DisplayName: text(p.DisplayName), Rows: Array.isArray(rows) ? rows : [], Error: Array.isArray(rows) ? null : rows.error };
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
	const groups = await roleAssignableGroups(get, i.base, i.scanToken);
	const scan = groups.ok ? await tenantWideMail(get, i.base, i.scanToken, groups.groups.size > 0) : groups;
	const roles = groups.ok ? await directoryRoles(get, i.base, i.scanToken, groups.groups) : groups;
	for (const [check, r] of [
		["graph: no app holds a tenant-wide grant that reads mail, or one that can grant it", scan],
		["graph: no app holds an Entra role that reads mail or can grant it", roles],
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
