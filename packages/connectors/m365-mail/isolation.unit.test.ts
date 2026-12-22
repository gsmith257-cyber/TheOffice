// The isolation script against a fake Graph on 127.0.0.1 and fake Exchange output: a correctly scoped tenant passes,
// and each way isolation can break fails (G-27).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { type ExchangeRows, exchangeChecks, GRAPH_APP_ID, type Rbac, rbacChecks } from "./isolation.ts";

// The Office 365 Exchange Online resource, whose application roles include EWS's full_access_as_app, with its
// application id and role id as Learn gives them (Authenticate an EWS application by using OAuth).
const EXCHANGE_APP_ID = "00000002-0000-0ff1-ce00-000000000000";
const EWS_ROLE = "dc890d15-9560-4a4c-9b7f-a736ec74ec40";
const MANAGE_AS_APP = "dc50a0fb-09a3-484d-be87-e023b12c6440";
// Graph's AppRoleAssignment.ReadWrite.All, with its id from the Microsoft Graph permissions reference.
const GRANT_ROLES = "06b708a9-e830-4db3-a914-8e69da51d44f";
// Graph application roles that let an app grant itself, or act as, an app that reads mail, with their ids from the
// Microsoft Graph permissions reference (https://learn.microsoft.com/graph/permissions-reference, read 5 and
// 6 December 2026).
const ESCALATING: [string, string][] = [
	["AppRoleAssignment.ReadWrite.All", GRANT_ROLES],
	["Directory.ReadWrite.All", "19dbc75e-c2e2-444c-a770-ec69d8559fc7"],
	["EntitlementManagement.ReadWrite.All", "9acd699f-1e81-4958-b001-93b1d2506e19"],
	["PrivilegedAccess.ReadWrite.AzureAD", "854d9ab1-6657-4ec8-be45-823027bcd009"], // gitleaks:allow, a public permission id
	["PrivilegedAccess.ReadWrite.AzureADGroup", "2f6817f8-7b12-4f0f-bc18-eeaf60705a9e"], // gitleaks:allow, a public permission id
	["PrivilegedAssignmentSchedule.ReadWrite.AzureADGroup", "41202f2c-f7ab-45be-b001-85c9728b9d69"],
	["PrivilegedEligibilitySchedule.ReadWrite.AzureADGroup", "618b6020-bca8-4de6-99f6-ef445fa4d857"],
	["RoleManagement-Authorization.ReadWrite.All", "7c4d6288-8d2f-40e0-82ce-efa72265e9fb"],
	["AgentIdentityBlueprint.AddRemoveCreds.All", "0510736e-bdfb-4b37-9a1f-89b4a074763a"], // gitleaks:allow, a public permission id
	["AgentIdentityBlueprint.ReadWrite.All", "7fddd33b-d884-4ec0-8696-72cff90ff825"],
	["ConsentRequest.ReadWrite.All", "9f1b81a7-0223-4428-bfa4-0bcb5535f27d"],
	["Policy.ReadWrite.PermissionGrant", "a402ca1c-2696-4531-972d-6e5ee4aa11ea"],
	["RoleManagement.ReadWrite.Directory", "9e3f62cf-ca93-4989-b6ce-bf83c28f9fe8"],
	["RoleManagement.ReadWrite.Exchange", "025d3225-3f02-4882-b4c0-cd5b541a4e80"],
	["Application.ReadWrite.All", "1bfefb4e-e0b5-418b-a88f-73c46d2cc8e9"],
	["Application.ReadWrite.OwnedBy", "18a4783c-866b-4cc7-a460-3d5e5662c884"],
	["DelegatedPermissionGrant.ReadWrite.All", "8e8e4742-1d95-4f68-9d56-6ee75648c72a"],
	["RoleAssignmentSchedule.ReadWrite.Directory", "dd199f4a-f148-40a4-a2ec-f0069cc799ec"],
	["RoleEligibilitySchedule.ReadWrite.Directory", "fee28b28-e1f3-4841-818e-2704dc62245f"],
	["PrivilegedAssignmentSchedule.ReadWrite.EntraAppRole", "81adad77-a25a-489d-ac43-321115620139"],
	["PrivilegedEligibilitySchedule.ReadWrite.EntraAppRole", "7f4c39f1-1aa7-44b7-ab05-38df2609c37a"],
	// Delegated admin relationships, PIM policy writes, password and authentication-method writes, and the Teams
	// permissions that grant resource-specific consent (read 6 December 2026).
	["DelegatedAdminRelationship.ReadWrite.All", "cc13eba4-8cd8-44c6-b4d4-f93237adce58"],
	["RoleManagementPolicy.ReadWrite.AzureADGroup", "b38dcc4d-a239-4ed6-aa84-6c65b284f97c"],
	["RoleManagementPolicy.ReadWrite.Directory", "31e08e0a-d3f7-4ca2-ac39-7343fb83e8ad"],
	["RoleManagementPolicy.ReadWrite.EntraAppRole", "ec563bdb-80dc-47c0-81d3-bff47cc6ac06"],
	["TeamsAppInstallation.ManageSelectedForChat.All", "22b74aab-d9e4-46f7-9424-f24b42307227"],
	["TeamsAppInstallation.ManageSelectedForTeam.All", "b448d252-1f26-4227-b6ff-21ab510975a2"],
	["TeamsAppInstallation.ManageSelectedForUser.All", "e97a9235-5b3c-43c4-b37d-6786a173fae4"],
	["TeamsAppInstallation.ReadWriteAndConsentForChat.All", "6e74eff9-4a21-45d6-bc03-3a20f61f8281"],
	["TeamsAppInstallation.ReadWriteAndConsentForTeam.All", "b0c13be0-8e20-4bc5-8c55-963c23a39ce9"],
	["TeamsAppInstallation.ReadWriteAndConsentForUser.All", "32ca478f-f89e-41d0-aaf8-101deb7da510"],
	["TeamsAppInstallation.ReadWriteAndConsentSelfForChat.All", "ba1ba90b-2d8f-487e-9f16-80728d85bb5c"],
	["TeamsAppInstallation.ReadWriteAndConsentSelfForTeam.All", "1e4be56c-312e-42b8-a2c9-009600d732c0"],
	["TeamsAppInstallation.ReadWriteAndConsentSelfForUser.All", "a87076cf-6abd-4e56-8559-4dbdf41bef96"],
	["User-PasswordProfile.ReadWrite.All", "cc117bb9-00cf-4eb8-b580-ea2a878fe8f7"],
	["UserAuthenticationMethod.ReadWrite.All", "50483e42-d915-4231-9639-7fdb7fd190e5"],
	["UserAuthMethod-Email.ReadWrite.All", "e8ecb853-1435-4a49-95ba-ec5b31b11672"],
	["UserAuthMethod-External.ReadWrite.All", "c7a22c2e-5b01-4129-8159-6c8be2c78f16"],
	["UserAuthMethod-HardwareOATH.ReadWrite.All", "7e9ebcc1-90aa-4471-8051-e68d6b4e9c89"],
	["UserAuthMethod-MicrosoftAuthApp.ReadWrite.All", "c833c349-a1ab-4b6d-94a2-fa9a8674420c"], // gitleaks:allow, a public permission id
	["UserAuthMethod-Passkey.ReadWrite.All", "0400e371-7db1-4338-a269-96069eb65227"], // gitleaks:allow, a public permission id
	["UserAuthMethod-Password.ReadWrite.All", "f6d38dfd-ec08-4995-8f07-23e929df0936"], // gitleaks:allow, a public permission id
	["UserAuthMethod-Phone.ReadWrite.All", "6e85d483-7092-4375-babe-0a94a8213a58"],
	["UserAuthMethod-PlatformCred.ReadWrite.All", "1a87acf4-a9ca-4576-a974-452ea265d5f6"],
	["UserAuthMethod-QR.ReadWrite.All", "4869299f-18c3-40c8-98f2-222657e67db1"],
	["UserAuthMethod-ResourceKey.ReadWrite.All", "1bf7461f-222a-4525-9760-f7739228d0f4"], // gitleaks:allow, a public permission id
	["UserAuthMethod-SoftwareOATH.ReadWrite.All", "787442d4-3c6e-4e99-aa95-8ccca20a48ff"],
	["UserAuthMethod-TAP.ReadWrite.All", "627169a8-8c15-451c-861a-5b80e383de5c"],
	["UserAuthMethod-WindowsHello.ReadWrite.All", "f14eee8a-713e-45aa-8223-2ab74632db1a"],
	// Read 6 December 2026: user writes, which set extensionAttribute1, the CustomAttribute1 a business's scope filters
	// on; domain and identity provider writes, which federate a domain or change how it signs in; and administrative
	// unit writes, which move a mailbox under a grant or role scoped to a unit.
	["User.ReadWrite.All", "741f803b-c850-494e-b5df-cde7c675a1ca"],
	["User.ReadUpdate.All", "5639c449-cfd9-4088-bc48-3e16da108bf8"],
	["User.ManageIdentities.All", "c529cfca-c91b-489c-af2b-d92990b66ce6"],
	["Domain.ReadWrite.All", "7e05723c-0bb0-42da-be95-ae9f08a6e53c"],
	["Domain-InternalFederation.ReadWrite.All", "64d40371-8d58-4270-bc8a-b4a66de36b9a"],
	["Policy.ReadWrite.FedTokenValidation", "90bbca0b-227c-4cdc-8083-1c6cfb95bac6"], // gitleaks:allow, a public permission id
	["IdentityProvider.ReadWrite.All", "90db2b9a-d928-4d33-a4dd-8442ae3d41e4"],
	["AdministrativeUnit.ReadWrite.All", "5eb59dd3-1da2-4329-8733-9dabdc435916"],
	["AdministrativeUnit.ReadWriteBasic.All", "bfe74bc6-06ed-4349-9ba5-6596149bf69a"],
	["AdministrativeUnitMember.ReadWrite.All", "9205f977-63a7-4c23-9d0c-8051235b0e4c"],
];
// Graph's Group.ReadWrite.All and GroupMember.ReadWrite.All, which count only in a tenant that has role-assignable groups.
const GROUP_WRITERS: [string, string][] = [
	["Group.ReadWrite.All", "62a82d76-70ea-41e2-9197-370581804d09"],
	["GroupMember.ReadWrite.All", "dbaae8cf-10b5-4b86-a4a1-f871c94c6695"],
];

// Exchange RBAC for Applications' Supported Application Roles, each with its permissions list, every one "in all
// mailboxes" when unscoped (https://learn.microsoft.com/exchange/permissions-exo/application-rbac, read 6 December 2026).
const LEARN_ROLES: [string, string][] = [
	["Application Mail.Read", "Mail.Read"],
	["Application Mail.ReadBasic", "Mail.ReadBasic"],
	["Application Mail.ReadWrite", "Mail.ReadWrite"],
	["Application Mail.Send", "Mail.Send"],
	["Application MailboxSettings.Read", "MailboxSettings.Read"],
	["Application MailboxSettings.ReadWrite", "MailboxSettings.ReadWrite"],
	["Application Calendars.Read", "Calendars.Read"],
	["Application Calendars.ReadWrite", "Calendars.ReadWrite"],
	["Application Contacts.Read", "Contacts.Read"],
	["Application Contacts.ReadWrite", "Contacts.ReadWrite"],
	["Application MailboxFolder.Read", "MailboxFolder.Read.All"],
	["Application MailboxFolder.ReadWrite", "MailboxFolder.ReadWrite.All"],
	["Application MailboxItem.Read", "MailboxItem.Read.All"],
	["Application MailboxItem.ReadWrite", "MailboxItem.ReadWrite.All"],
	["Application MailboxItem.Export", "MailboxItem.Export.All"],
	["Application MailboxItem.ImportExport", "MailboxItem.ImportExport.All"],
	["Application Mail Full Access", "Mail.ReadWrite, Mail.Send"],
	["Application Exchange Full Access", "Mail.ReadWrite, Mail.Send, MailboxSettings.ReadWrite, Calendars.ReadWrite, Contacts.ReadWrite"],
	["Application EWS.AccessAsApp", "EWS.AccessAsApp"],
	["Application SMTP.SendAsApp", "SMTP.SendAsApp"],
	["Application MailboxConfigItem.Read", "MailboxConfigItem.Read"],
	["Application MailboxConfigItem.ReadWrite", "MailboxConfigItem.ReadWrite"],
	["Application MailTips.ReadBasic.All", "MailTips.ReadBasic.All"],
	["Application Mail-Advanced.ReadWrite.All", "Mail-Advanced.ReadWrite.All"],
];

const A = "support@a.example.com";
const B = "support@b.example.com";
const OWNER = "owner@owner.example.org";
const RECOVERY = "recovery@owner.example.org";
const MAIL_READ = "810c84a8-4a9e-49e6-bf7d-12d183f40d01";
// Graph application roles that read every mailbox without a Mail. prefix, with fixture ids.
const OTHER_READERS = ["MailboxItem.Read.All", "Mail-Advanced.ReadWrite.All", "MailboxItem.Export.All", "MailboxItem.ImportExport.All"];

// The scan app's own application permissions, as the runbook lists them, ids from the Graph permissions reference.
const SCAN_APP: [string, string][] = [
	["Application.Read.All", "9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30"],
	["RoleManagement.Read.Directory", "483bed4a-2ad3-4361-a73b-c83ccdbdc53c"],
	["Member.Read.Hidden", "658aa5d8-239f-45c4-aa12-864f4fc7e490"],
	["GroupMember.Read.All", "98830695-27a2-44f7-8c18-0c3ebc9698f6"],
	["PrivilegedEligibilitySchedule.Read.AzureADGroup", "edb419d6-7edc-42a3-9345-509bfdf5d87c"],
	["LicenseAssignment.Read.All", "e2f98668-2877-4f38-a2f4-8202e0717aa1"],
];
// The tenant: which mailboxes each token's app can read, and the Graph application grants.
const tenant = { graphRoles: [] as { id: string; value: string }[], exoRoles: [] as { id: string; value: string }[], roleDefs: [] as { id: string; templateId?: string; displayName: string; isBuiltIn: boolean }[], roleAssignments: [{ principalId: "user-owner", roleDefinitionId: "62e90394-69f5-4237-9190-012177145e10" }] as { principalId: string; roleDefinitionId: string }[], sps: new Map<string, string>([["sp-reader", "directory reader"]]), spStatus: new Map<string, number>(), roleStatus: 200, reads: new Map<string, string[]>([["fixture-app-a", [A]]]), grants: SCAN_APP.map(([, appRoleId]) => ({ appRoleId, principalDisplayName: "theoffice-scan" })) as { appRoleId: string; principalDisplayName: string }[], exchangeGrants: [] as { appRoleId: string; principalDisplayName: string }[], status: 200, exchangeStatus: 200, graphMissing: false, foreignNext: false, hosts: [] as string[], roleGroups: [] as { id: string; displayName: string }[], members: new Map<string, { "@odata.type"?: string; id: string; displayName?: string }[]>(), eligible: [] as { principalId: string; roleDefinitionId: string }[], groupsStatus: 200, eligibleStatus: 200, membersStatus: 200, owners: new Map<string, { "@odata.type"?: string; id: string; displayName?: string }[]>(), ownersStatus: 200, groupEligible: [] as { groupId: string; principalId?: string; accessId: string }[], groupEligibleStatus: 200, owned: new Map<string, { "@odata.type": string; id: string }[]>(), ownedStatus: 200, skus: [{ capabilityStatus: "Enabled", servicePlans: [{ servicePlanId: "eec0eb4f-6444-4f95-aba0-50c24d67f998" }] }] as { capabilityStatus: string; servicePlans: { servicePlanId: string }[] }[], skusStatus: 200 };

let server: Server;
let base: string;
before(async () => {
	server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
		tenant.hosts.push(String(req.headers.host));
		const json = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (tenant.status !== 200) return json(tenant.status, { error: { code: "TooManyRequests" } });
		const box = /^\/v1\.0\/users\/([^/]+)\/mailFolders\/inbox\/messages$/.exec(url.pathname)?.[1];
		if (box) {
			const mailbox = decodeURIComponent(box);
			if (![A, B].includes(mailbox)) return json(404, { error: { code: "ErrorInvalidUser" } });
			return tenant.reads.get(token)?.includes(mailbox) ? json(200, { value: [{ id: "m1" }] }) : json(403, { error: { code: "ErrorAccessDenied" } });
		}
		if (token !== "fixture-scan") return json(401, { error: { code: "InvalidAuthenticationToken" } });
		if (url.pathname === "/v1.0/servicePrincipals" && url.searchParams.get("$filter") === `appId eq '${GRAPH_APP_ID}'`)
			return json(200, { value: tenant.graphMissing ? [] : [{ id: "graph-sp", appRoles: [{ id: MAIL_READ, value: "Mail.Read" }, { id: "df021288-bdef-4463-88db-98f22de89214", value: "User.Read.All" }, ...OTHER_READERS.map((value) => ({ id: `role-${value}`, value })), ...SCAN_APP.map(([value, id]) => ({ id, value })), ...tenant.graphRoles] }] });
		if (url.pathname === "/v1.0/servicePrincipals" && url.searchParams.get("$filter") === `appId eq '${EXCHANGE_APP_ID}'`)
			return json(200, { value: [{ id: "exo-sp", appRoles: [{ id: EWS_ROLE, value: "full_access_as_app" }, ...tenant.exoRoles] }] });
		if (url.pathname === "/v1.0/roleManagement/directory/roleDefinitions")
			return tenant.roleStatus === 200
				? json(200, { value: [...Object.entries(BUILT_IN).map(([displayName, id]) => ({ id, templateId: id, displayName, isBuiltIn: true })), { id: "88d8e3e3-8f55-4a1e-953a-9b9898b8876b", templateId: "88d8e3e3-8f55-4a1e-953a-9b9898b8876b", displayName: "Directory Readers", isBuiltIn: true }, ...tenant.roleDefs] })
				: json(tenant.roleStatus, { error: { code: "serviceUnavailable" } });
		// The tenant's subscriptions (subscribedsku-list), by default one that includes Microsoft Entra ID P2.
		if (url.pathname === "/v1.0/subscribedSkus") return tenant.skusStatus === 200 ? json(200, { value: tenant.skus }) : json(tenant.skusStatus, { error: { code: "Authorization_RequestDenied" } });
		if (url.pathname === "/v1.0/roleManagement/directory/roleAssignments") return json(200, { value: tenant.roleAssignments });
		if (url.pathname === "/v1.0/roleManagement/directory/roleEligibilitySchedules") return tenant.eligibleStatus === 200 ? json(200, { value: tenant.eligible }) : json(tenant.eligibleStatus, { error: { code: "serviceUnavailable" } });
		if (url.pathname === "/v1.0/groups" && url.searchParams.get("$filter") === "isAssignableToRole eq true") return tenant.groupsStatus === 200 ? json(200, { value: tenant.roleGroups }) : json(tenant.groupsStatus, { error: { code: "serviceUnavailable" } });
		// A group's members and owners, one per page, as Graph pages a long listing.
		const rel = /^\/v1\.0\/groups\/([^/]+)\/(members|owners)$/.exec(url.pathname);
		if (rel) {
			const status = rel[2] === "members" ? tenant.membersStatus : tenant.ownersStatus;
			if (status !== 200) return json(status, { error: { code: "serviceUnavailable" } });
			const all = (rel[2] === "members" ? tenant.members : tenant.owners).get(decodeURIComponent(rel[1] as string)) ?? (rel[2] === "owners" ? [] : null);
			if (!all) return json(404, { error: { code: "Request_ResourceNotFound" } });
			const page = Number(url.searchParams.get("page") ?? 0);
			return json(200, { value: all.slice(page, page + 1), ...(page + 1 < all.length ? { "@odata.nextLink": `${base}${url.pathname}?page=${page + 1}` } : {}) });
		}
		// PIM for Groups eligibility, which Graph lists only by group or by principal.
		if (url.pathname === "/v1.0/identityGovernance/privilegedAccess/group/eligibilitySchedules") {
			const g = /^groupId eq '([^']+)'$/.exec(url.searchParams.get("$filter") ?? "")?.[1];
			if (!g) return json(400, { error: { code: "BadRequest" } });
			if (tenant.groupEligibleStatus !== 200) return json(tenant.groupEligibleStatus, { error: { code: "serviceUnavailable" } });
			return json(200, { value: tenant.groupEligible.filter((e) => e.groupId === g) });
		}
		// Every service principal, and what each owns, one per page.
		const onePage = (all: unknown[]) => {
			const page = Number(url.searchParams.get("page") ?? 0);
			return json(200, { value: all.slice(page, page + 1), ...(page + 1 < all.length ? { "@odata.nextLink": `${base}${url.pathname}?page=${page + 1}` } : {}) });
		};
		if (url.pathname === "/v1.0/servicePrincipals" && !url.searchParams.has("$filter")) return onePage([...tenant.sps].map(([id, displayName]) => ({ id, displayName })));
		const owner = /^\/v1\.0\/servicePrincipals\/([^/]+)\/ownedObjects$/.exec(url.pathname)?.[1];
		if (owner) return tenant.ownedStatus === 200 ? onePage(tenant.owned.get(decodeURIComponent(owner)) ?? []) : json(tenant.ownedStatus, { error: { code: "Authorization_RequestDenied" } });
		const sp = /^\/v1\.0\/servicePrincipals\/([^/]+)$/.exec(url.pathname)?.[1];
		if (sp) {
			const status = tenant.spStatus.get(decodeURIComponent(sp));
			if (status) return json(status, { error: { code: status === 403 ? "Authorization_RequestDenied" : "serviceUnavailable" } });
			const name = tenant.sps.get(decodeURIComponent(sp));
			return name ? json(200, { id: sp, displayName: name }) : json(404, { error: { code: "Request_ResourceNotFound" } });
		}
		if (url.pathname === "/v1.0/servicePrincipals/exo-sp/appRoleAssignedTo") return tenant.exchangeStatus === 200 ? json(200, { value: tenant.exchangeGrants }) : json(tenant.exchangeStatus, { error: { code: "serviceUnavailable" } });
		if (url.pathname === "/v1.0/servicePrincipals/graph-sp/appRoleAssignedTo") {
			const page = Number(url.searchParams.get("page") ?? 0);
			const rest = tenant.grants.slice(page, page + 1);
			const host = tenant.foreignNext ? base.replace("127.0.0.1", "localhost") : base;
			return json(200, { value: rest, ...(page + 1 < tenant.grants.length ? { "@odata.nextLink": `${host}/v1.0/servicePrincipals/graph-sp/appRoleAssignedTo?page=${page + 1}` } : {}) });
		}
		json(404, {});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const HOURS_AGO = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const SCRIPT = new URL("./isolation.ts", import.meta.url).pathname;

function run(extra: string[] = [], env: Record<string, string> = {}): Promise<{ code: number; report: { checks: { check: string; pass: boolean | null }[] } | null; stderr: string }> {
	const files = extra.includes("--exchange") ? [] : ["--exchange", inventoryFile(inventory())];
	const args = [SCRIPT, "--graph-base", base, "--mailbox", A, "--deny", B, "--outside", OWNER, "--outside", RECOVERY, "--last-scope-change", HOURS_AGO(3), "--app", APP_A, "--scope", SCOPE_A, ...files, ...extra];
	return new Promise((resolve) => {
		execFile(process.execPath, args, { env: { ...process.env, M365_TOKEN_APP: "fixture-app-a", M365_TOKEN_SCAN: "fixture-scan", ...env } }, (err, stdout, stderr) => {
			const code = err ? ((err as { code?: number }).code ?? 1) : 0;
			resolve({ code, report: stdout.trim() ? JSON.parse(stdout) : null, stderr });
		});
	});
}

const failed = (r: Awaited<ReturnType<typeof run>>) => (r.report?.checks ?? []).filter((c) => c.pass === false).map((c) => c.check);

// This file's inputs are thousands, so they share one folder, which goes when the tests end.
const inputs = mkdtempSync(join(tmpdir(), "m365-"));
after(() => rmSync(inputs, { recursive: true, force: true }));
let made = 0;
function jsonFile(name: string, v: unknown): string {
	const f = join(inputs, `${++made}-${name}`);
	writeFileSync(f, JSON.stringify(v));
	return f;
}
const inventoryFile = (i: Inventory) => jsonFile("exchange.json", i);
const row = (inScope: boolean, scopeType = "CustomRecipientScope") => ({ RoleName: "Application Mail.Read", GrantedPermissions: "Mail.Read", ScopeType: scopeType, InScope: inScope ? "True" : "False" });
// As exchangeRowsFrom reads step 2's file: rows for each mailbox in the tenant, and the cmdlet's error for each outside it.
const NOT_FOUND = { error: "The operation couldn't be performed because object couldn't be found" };
const GOOD: ExchangeRows = { [A]: [row(true)], [B]: [row(false)], [OWNER]: NOT_FOUND, [RECOVERY]: NOT_FOUND };
const SCAN = "graph: no app holds an application permission but the scan app's six reads";
const ROLES = "graph: no service principal holds or is eligible for an Entra role";
// Entra built-in roles that read mail or can grant it, with their template ids from Learn's built-in roles page
// (https://learn.microsoft.com/entra/identity/role-based-access-control/permissions-reference, read 6 December 2026).
const BUILT_IN: Record<string, string> = {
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
	// users/basic/update, which may write the attribute a scope filters on, and domain federation (read 6 December 2026).
	"Authentication Administrator": "c4e39bd9-1100-46d3-8c65-fb160da0071f",
	"Intune Administrator": "3a2c62db-5318-420d-8d74-23affee5d9d5",
	"Domain Name Administrator": "8329153b-31d0-4727-b945-745eb3bc5f31",
	"External Identity Provider Administrator": "be2f45a1-457d-42af-a067-6ec1fa63bc45",
	"Security Administrator": "194ae4cb-b126-40b2-bd5b-6091b380977d",
	// users/password/update, which resets the password of a person who owns an app or holds a role (read 6 December 2026).
	"Helpdesk Administrator": "729827e3-9c14-49f7-bb1b-9608f156bbb8",
	"Password Administrator": "966707d0-3269-4727-9be2-8c3a10f19b9d", // gitleaks:allow, a public role template id
	"Security Operator": "5f2222b1-57c3-48ba-8ad5-d4759f1fde6f",
	"Entra SOC Identity Responder": "58f930cc-fcf4-4152-852c-1d7dbf502139",
};

// Exchange RBAC for Applications as rbacFrom reads it from step 2's file: every role assignment to a service principal,
// each service principal's Test-ServicePrincipalAuthorization rows against A's mailbox, the management scopes, and the
// mailboxes A's scope holds. Business B's app is scoped to B.
const APP_A = "11111111-1111-4111-8111-111111111111";
const APP_B = "22222222-2222-4222-8222-222222222222";
const SCOPE_A = "theoffice-biz_a";
const grant = (role: string, perms: string, scope: string, inScope: boolean | string, scopeType = "CustomRecipientScope") => ({ RoleName: role, GrantedPermissions: perms, AllowedResourceScope: scope, ScopeType: scopeType, InScope: inScope });
const GOOD_RBAC: Rbac = {
	assignments: [
		{ Name: "theoffice-biz_a-readwrite", Role: "Application Mail.ReadWrite", RoleAssigneeName: "sp-a", RoleAssigneeType: "ServicePrincipal" },
		{ Name: "theoffice-biz_a-send", Role: "Application Mail.Send", RoleAssigneeName: "sp-a", RoleAssigneeType: "ServicePrincipal" },
		{ Name: "theoffice-biz_b-readwrite", Role: "Application Mail.ReadWrite", RoleAssigneeName: APP_B, RoleAssigneeType: "ServicePrincipal" },
	],
	principals: [
		{ AppId: APP_A, ObjectId: "sp-a", DisplayName: SCOPE_A, Rows: [grant("Application Mail.ReadWrite", "Mail.ReadWrite", SCOPE_A, true), grant("Application Mail.Send", "Mail.Send", SCOPE_A, "True")], Error: null },
		{ AppId: APP_B, ObjectId: "sp-b", DisplayName: "theoffice-biz_b", Rows: [grant("Application Mail.ReadWrite", "Mail.ReadWrite", "theoffice-biz_b", false)], Error: null },
	],
	scopes: [
		{ Name: SCOPE_A, RecipientFilter: "CustomAttribute1 -eq 'theoffice-biz_a'" },
		{ Name: "theoffice-biz_b", RecipientFilter: "CustomAttribute1 -eq 'theoffice-biz_b'" },
	],
	in_scope: [A.toUpperCase()],
};

// Step 2's file: the raw cmdlet objects as `ConvertTo-Json -Depth 6 -EnumsAsStrings` writes them, with the properties
// Learn's RBAC for Applications examples and cmdlet pages show. Every role assignment (Get-ManagementRoleAssignment),
// a role group's among them; every service principal (Get-ServicePrincipal); every scope (Get-ManagementScope); the
// recipients A's scope selects (Get-Recipient); and each service principal's Test-ServicePrincipalAuthorization rows
// against each mailbox, or the cmdlet's error as text. Business A's app is in scope for A and out of scope for B, and the
// owner and recovery mailboxes are outside the tenant.
type Inventory = { assignments: unknown; principals: unknown; scopes: unknown; recipients: unknown; tests: unknown };
function inventory(r: Rbac = GOOD_RBAC): Inventory {
	const tests = r.principals.flatMap((p) =>
		[A, B, OWNER, RECOVERY].map((box) => {
			const error = box === A ? (p.Error ?? "") : [OWNER, RECOVERY].includes(box) ? NOT_FOUND.error : "";
			const rows = box === A ? (p.Rows ?? []) : p.AppId === APP_A ? [grant("Application Mail.ReadWrite", "Mail.ReadWrite", SCOPE_A, "False")] : [];
			return { AppId: p.AppId, Resource: box, Rows: error ? [] : rows, Error: error };
		}),
	);
	return {
		assignments: [...r.assignments.map((a) => ({ ...a, AssignmentMethod: "Direct" })), { Name: "MailRecipients-Organization Management", Role: "Mail Recipients", RoleAssigneeName: "Organization Management", RoleAssigneeType: "RoleGroup", AssignmentMethod: "Direct" }],
		principals: r.principals.map(({ AppId, ObjectId, DisplayName }) => ({ AppId, ObjectId, DisplayName, Identity: ObjectId })),
		scopes: r.scopes.map((x) => ({ ...x, ScopeRestrictionType: "RecipientScope", Exclusive: false, RecipientRoot: null })),
		recipients: r.in_scope.map((PrimarySmtpAddress) => ({ Name: PrimarySmtpAddress.split("@")[0], RecipientType: "UserMailbox", PrimarySmtpAddress })),
		tests,
	};
}

test("a correctly scoped tenant passes: A's app reads A and is denied B, the owner and the recovery mailbox", async () => {
	const r = await run();
	assert.equal(r.code, 0, JSON.stringify(r.report));
	assert.equal(r.report?.checks.length, 1 + 1 + 3 + 2 + 5 + 4);
});

test("an app that can read business B's mailbox fails", async () => {
	tenant.reads.set("fixture-app-a", [A, B]);
	try {
		const r = await run();
		assert.equal(r.code, 1);
		assert.deepEqual(failed(r), [`graph: app is denied ${B}`]);
	} finally {
		tenant.reads.set("fixture-app-a", [A]);
	}
});

test("G-27: a fixture app with tenant-wide Mail.Read fails the scan, also when it is on a later page", async () => {
	tenant.grants.push({ appRoleId: MAIL_READ, principalDisplayName: "fixture app with tenant-wide Mail.Read" });
	try {
		const r = await run();
		assert.equal(r.code, 1);
		assert.deepEqual(failed(r), [SCAN]);
	} finally {
		tenant.grants.pop();
	}
});

test("Exchange output: B in scope, a mailbox in the tenant that errors, an empty error, or a mail role organization-wide fails", () => {
	const bad = (rows: ExchangeRows) => exchangeChecks(rows, A, [B], [OWNER, RECOVERY]).filter((c) => !c.pass).map((c) => c.check);
	assert.deepEqual(bad(GOOD), []);
	assert.deepEqual(bad({ ...GOOD, [B]: [row(true)] }), [`exchange: mail roles out of scope for ${B}`]);
	assert.deepEqual(bad({ ...GOOD, [B]: NOT_FOUND }), [`exchange: mail roles out of scope for ${B}`], "a mistyped tenant mailbox is not outside the tenant");
	assert.deepEqual(bad({ ...GOOD, [A]: [row(true, "Organization")] }), ["exchange: no mail role assigned organization-wide"]);
	assert.deepEqual(bad({ ...GOOD, [OWNER]: [] }), [`exchange: ${OWNER} is outside the tenant`], "an outside mailbox with no error fails");
	assert.deepEqual(bad({ ...GOOD, [OWNER]: { error: " " } }), [`exchange: ${OWNER} is outside the tenant`], "an empty error is not one");
	assert.deepEqual(bad({ ...GOOD, [OWNER]: [row(false)] }), [`exchange: ${OWNER} is outside the tenant`], "an outside mailbox Exchange knows is in the tenant");
	const { [RECOVERY]: _, ...untested } = GOOD;
	assert.deepEqual(bad(untested), [`exchange: ${RECOVERY} is outside the tenant`], "a mailbox the operator did not test fails");
	assert.deepEqual(bad({ ...GOOD, [A]: { error: "not found" } }), [`exchange: mail roles in scope for ${A}`]);
	// Every role of Exchange RBAC for Applications reaches mailbox content, mail or not (Supported Application Roles).
	for (const [role, perms] of [...LEARN_ROLES, ["a role whose list names a reader after another permission", "Calendars.Read, MailboxItem.Read.All"]] as const) {
		const org = { RoleName: role, GrantedPermissions: perms, ScopeType: "Organization", InScope: "True" };
		assert.deepEqual(bad({ ...GOOD, [A]: [row(true), org], [B]: [row(false), org] }), [`exchange: mail roles out of scope for ${B}`, "exchange: no mail role assigned organization-wide"], role);
	}
});

test("G-27: an app that holds any tenant-wide grant that reads mail fails the scan, not only Mail.*", async () => {
	for (const value of OTHER_READERS) {
		tenant.grants.push({ appRoleId: `role-${value}`, principalDisplayName: `fixture app with ${value}` });
		try {
			const r = await run();
			assert.equal(r.code, 1, value);
			assert.deepEqual(failed(r), [SCAN], value);
		} finally {
			tenant.grants.pop();
		}
	}
});

test("an app that cannot read its own mailbox fails", async () => {
	tenant.reads.set("fixture-app-a", []);
	try {
		const r = await run();
		assert.equal(r.code, 1);
		assert.deepEqual(failed(r), [`graph: app reads ${A}`]);
	} finally {
		tenant.reads.set("fixture-app-a", [A]);
	}
});

test("a scan page whose nextLink names another host leaves the scan unknown, and the scan token never goes there", async () => {
	tenant.grants.push({ appRoleId: MAIL_READ, principalDisplayName: "fixture app on page two" });
	tenant.foreignNext = true;
	tenant.hosts.length = 0;
	try {
		const r = await run();
		assert.equal(r.code, 3);
		assert.deepEqual(r.report?.checks.filter((c) => c.pass === null).map((c) => c.check), [SCAN]);
		assert.ok(tenant.hosts.length > 0 && tenant.hosts.every((h) => h.startsWith("127.0.0.1:")), JSON.stringify(tenant.hosts));
	} finally {
		tenant.grants.pop();
		tenant.foreignNext = false;
	}
});

test("a failed Exchange Online listing, or a tenant without Graph's service principal, leaves the scan unknown and fails the run", async () => {
	for (const [name, set, reset] of [
		["exchange listing failed", () => (tenant.exchangeStatus = 503), () => (tenant.exchangeStatus = 200)],
		["no Graph service principal", () => (tenant.graphMissing = true), () => (tenant.graphMissing = false)],
	] as const) {
		set();
		try {
			const r = await run();
			assert.equal(r.code, 3, name);
			assert.deepEqual(r.report?.checks.filter((c) => c.pass !== true).map((c) => c.check), [SCAN], name);
		} finally {
			reset();
		}
	}
});

test("the Graph checks refuse to run within 2 hours of a scope change, and throttling is reported as unknown", async () => {
	const early = await run(["--last-scope-change", HOURS_AGO(1)]);
	assert.equal(early.code, 2);
	tenant.status = 429;
	try {
		assert.equal((await run()).code, 3);
	} finally {
		tenant.status = 200;
	}
	const elsewhere = await run(["--graph-base", "http://graph.evil.example"]);
	assert.equal(elsewhere.code, 2);
});

test("G-27: an app with EWS's full_access_as_app on the Office 365 Exchange Online resource fails the scan", async () => {
	tenant.exchangeGrants.push({ appRoleId: EWS_ROLE, principalDisplayName: "fixture EWS app" });
	try {
		const r = await run();
		assert.equal(r.code, 1);
		assert.deepEqual(failed(r), [SCAN]);
		assert.match(JSON.stringify(r.report), /fixture EWS app/);
	} finally {
		tenant.exchangeGrants.pop();
	}
});

test("G-27: an app with any application role that can grant or take over mail fails the scan, matched by Learn's name or id", async () => {
	const resources = [...ESCALATING.map(([value, id]) => [value, id, tenant.graphRoles, tenant.grants] as const), ["Exchange.ManageAsApp", MANAGE_AS_APP, tenant.exoRoles, tenant.exchangeGrants] as const];
	for (const [value, id, roles, grants] of resources) {
		for (const role of [{ id, value }, { id, value: `renamed ${value}` }, { id: `fixture-${value}`, value }]) {
			roles.push(role);
			grants.push({ appRoleId: role.id, principalDisplayName: `fixture app with ${role.value}` });
			try {
				const r = await run();
				assert.equal(r.code, 1, JSON.stringify(role));
				assert.deepEqual(failed(r), [SCAN], JSON.stringify(role));
			} finally {
				roles.pop();
				grants.pop();
			}
		}
	}
});

test("G-27: an app with a tenant-wide MailboxSettings.ReadWrite fails the scan, since an Inbox rule can forward the mail", async () => {
	tenant.graphRoles.push({ id: "6931bccd-447a-43d1-b442-00a195474933", value: "MailboxSettings.ReadWrite" });
	tenant.grants.push({ appRoleId: "6931bccd-447a-43d1-b442-00a195474933", principalDisplayName: "fixture app with MailboxSettings.ReadWrite" });
	try {
		const r = await run();
		assert.equal(r.code, 1);
		assert.deepEqual(failed(r), [SCAN]);
	} finally {
		tenant.graphRoles.pop();
		tenant.grants.pop();
	}
});

test("G-27: a service principal that holds an Entra role that reads mail or can grant it fails, matched by name or id, and so does any custom role", async () => {
	tenant.sps.set("sp-rogue", "fixture rogue app");
	const cases: [string, { id: string; templateId?: string; displayName: string; isBuiltIn: boolean } | null, string][] = [
		...Object.entries(BUILT_IN).map(([name, id]) => [name, null, id] as [string, null, string]),
		...Object.entries(BUILT_IN).map(([name, id]) => [`${name} by name`, { id: `fixture-${id}`, displayName: name, isBuiltIn: true }, `fixture-${id}`] as [string, { id: string; displayName: string; isBuiltIn: boolean }, string]),
		...Object.entries(BUILT_IN).map(([name, id]) => [`${name} renamed`, { id: `copy-${id}`, templateId: id, displayName: `renamed ${name}`, isBuiltIn: true }, `copy-${id}`] as [string, { id: string; templateId: string; displayName: string; isBuiltIn: boolean }, string]),
		["a custom role", { id: "custom-1", displayName: "Mail helper", isBuiltIn: false }, "custom-1"],
	];
	try {
		for (const [label, def, roleDefinitionId] of cases) {
			if (def) tenant.roleDefs.push(def);
			tenant.roleAssignments.push({ principalId: "sp-rogue", roleDefinitionId });
			try {
				const r = await run();
				assert.equal(r.code, 1, label);
				assert.deepEqual(failed(r), [ROLES], label);
				assert.match(JSON.stringify(r.report), /fixture rogue app/, label);
			} finally {
				tenant.roleAssignments.pop();
				if (def) tenant.roleDefs.pop();
			}
		}
		// A user that holds Global Administrator passes; an app that holds Directory Readers, a read-only role, fails too.
		tenant.roleAssignments.push({ principalId: "sp-reader", roleDefinitionId: "88d8e3e3-8f55-4a1e-953a-9b9898b8876b" });
		assert.equal((await run()).code, 1);
	} finally {
		tenant.roleAssignments.splice(1);
		tenant.sps.delete("sp-rogue");
	}
});

test("a failed Entra role listing, or a failed read of a role's assignee, leaves the role check unknown", async () => {
	tenant.roleStatus = 503;
	try {
		const r = await run();
		assert.equal(r.code, 3);
		assert.deepEqual(r.report?.checks.filter((c) => c.pass !== true).map((c) => c.check), [ROLES]);
	} finally {
		tenant.roleStatus = 200;
	}
	// The assignee could be an app, so an answer other than 404 is not taken as a user or a group.
	tenant.roleAssignments.push({ principalId: "sp-flaky", roleDefinitionId: "62e90394-69f5-4237-9190-012177145e10" });
	tenant.spStatus.set("sp-flaky", 503);
	try {
		const r = await run();
		assert.equal(r.code, 3);
		assert.deepEqual(r.report?.checks.filter((c) => c.pass !== true).map((c) => c.check), [ROLES]);
		assert.match(JSON.stringify(r.report), /HTTP 503/);
	} finally {
		tenant.roleAssignments.splice(1);
		tenant.spStatus.clear();
	}
});

test("GrantedPermissions written as an array, not joined, still counts", () => {
	for (const perms of [["Mail.Read"], ["Calendars.Read", "Mail.ReadWrite, Mail.Send"], ["Calendars.Read"]])
		assert.deepEqual(exchangeChecks({ ...GOOD, [B]: [{ ...row(true), GrantedPermissions: perms as unknown as string }] }, A, [B], [OWNER, RECOVERY]).filter((c) => !c.pass).map((c) => c.check), [`exchange: mail roles out of scope for ${B}`], JSON.stringify(perms));
	assert.deepEqual(exchangeChecks({ ...GOOD, [B]: [{ ...row(true), GrantedPermissions: ["Mail.Read"] as unknown as string }] }, A, [B], [OWNER, RECOVERY]).filter((c) => !c.pass).map((c) => c.check), [`exchange: mail roles out of scope for ${B}`]);
});

const RBAC_OTHERS = `exchange rbac: only ${APP_A} can read ${A}, and no app reads every mailbox`;
const RBAC_OWN = `exchange rbac: ${APP_A} reads mail only through ${SCOPE_A}`;
const RBAC_SCOPE = `exchange rbac: ${SCOPE_A} holds only ${A}`;
const RBAC_TESTED = "exchange rbac: every app with a role assignment was tested";

test("G-27: Exchange RBAC for Applications: another app that can read A's mailbox or every mailbox, or A's app beyond its own, fails", () => {
	const bad = (r: Rbac) => rbacChecks(r, { app: APP_A, scope: SCOPE_A, mailbox: A }).filter((c) => c.pass !== true).map((c) => `${c.check}=${c.pass}`);
	const principals = GOOD_RBAC.principals;
	const withOther = (Rows: ReturnType<typeof grant>[]) => ({ ...GOOD_RBAC, principals: [...principals, { AppId: "44444444-4444-4444-8444-444444444444", ObjectId: "sp-x", DisplayName: "rogue", Rows, Error: null }] });
	const own = (Rows: ReturnType<typeof grant>[]) => ({ ...GOOD_RBAC, principals: [{ ...principals[0], Rows }, ...principals.slice(1)] });
	assert.deepEqual(bad(GOOD_RBAC), []);
	assert.deepEqual(bad(withOther([grant("Application Mail.Read", "Mail.Read", "Organization", "True", "Organization")])), [`${RBAC_OTHERS}=false`], "an unscoped Application Mail.Read");
	assert.deepEqual(bad(withOther([grant("Application Mail.Read", "Mail.Read", "Organization", "Not Run", "Organization")])), [`${RBAC_OTHERS}=false`], "organization-wide, whatever InScope says");
	assert.deepEqual(bad(withOther([grant("Application MailboxItem.Read", "MailboxItem.Read.All", "everyone in sales", true)])), [`${RBAC_OTHERS}=false`], "a scope that holds A");
	assert.deepEqual(bad(withOther([grant("Application EWS.AccessAsApp", "EWS.AccessAsApp", "4d819ce9", true, "AdministrativeUnit")])), [`${RBAC_OTHERS}=false`], "an administrative unit that holds A");
	const scopeC = [...GOOD_RBAC.scopes, { Name: "theoffice-biz_c", RecipientFilter: "CustomAttribute1 -eq 'theoffice-biz_c'" }];
	assert.deepEqual(bad({ ...withOther([grant("Application Mail.Read", "Mail.Read", "theoffice-biz_c", false)]), scopes: scopeC }), [], "an app scoped to another business");
	assert.deepEqual(bad(withOther([grant("Application MailboxSettings.ReadWrite", "MailboxSettings.ReadWrite", "Organization", "True", "Organization")])), [`${RBAC_OTHERS}=false`], "another app's organization-wide MailboxSettings.ReadWrite");
	// Mailbox content that is not mail counts like mail: every Learn role, organization-wide or in scope for A, fails.
	for (const [role, perms] of LEARN_ROLES) {
		assert.deepEqual(bad(withOther([grant(role, perms, "Organization", "True", "Organization")])), [`${RBAC_OTHERS}=false`], `another app's organization-wide ${role}`);
		assert.deepEqual(bad(withOther([grant(role, perms, "everyone in sales", true)])), [`${RBAC_OTHERS}=false`], `another app's ${role} in scope for A`);
		assert.deepEqual(bad(own([...((principals[0]?.Rows ?? []) as ReturnType<typeof grant>[]), grant(role, perms, "Organization", "True", "Organization")])), [`${RBAC_OWN}=false`], `A's own organization-wide ${role}`);
		assert.deepEqual(bad(own([...((principals[0]?.Rows ?? []) as ReturnType<typeof grant>[]), grant(role, perms, SCOPE_A, true)])), [], `A's own ${role} through its scope`);
	}
	assert.deepEqual(bad(own([grant("Application Mail.ReadWrite", "Mail.ReadWrite", SCOPE_A, true), grant("Application MailboxSettings.ReadWrite", "MailboxSettings.ReadWrite", "Organization", "True", "Organization")])), [`${RBAC_OWN}=false`], "A's own organization-wide MailboxSettings.ReadWrite");
	const upper = { ...GOOD_RBAC, assignments: GOOD_RBAC.assignments.map((a) => ({ ...a, RoleAssigneeName: String(a.RoleAssigneeName).toUpperCase() })) };
	assert.deepEqual(bad(upper), [], "Exchange spells an assignee in another case");
	assert.deepEqual(bad(own([grant("Application Mail.ReadWrite", "Mail.ReadWrite", "theoffice-biz_b", true)])), [`${RBAC_OWN}=false`], "A's app through another scope");
	assert.deepEqual(bad(own([grant("Application Mail.Read", "Mail.Read", "Organization", true, "Organization")])), [`${RBAC_OWN}=false`], "A's app organization-wide");
	assert.deepEqual(bad(own([grant("Application Mail.ReadWrite", "Mail.ReadWrite", SCOPE_A, false)])), [`${RBAC_OWN}=false`], "A's app not in scope for A");
	assert.deepEqual(bad({ ...GOOD_RBAC, principals: principals.slice(1) }), [`${RBAC_TESTED}=false`, `${RBAC_OWN}=false`], "A's app missing, with its assignments");
	assert.deepEqual(bad({ ...GOOD_RBAC, in_scope: [A, B] }), [`${RBAC_SCOPE}=false`], "A's scope also holds B");
	assert.deepEqual(bad({ ...GOOD_RBAC, in_scope: [] }), [`${RBAC_SCOPE}=false`], "A's scope holds nothing");
	const scopeB = GOOD_RBAC.scopes.slice(1);
	assert.deepEqual(bad({ ...GOOD_RBAC, scopes: [{ Name: SCOPE_A, RecipientFilter: "CustomAttribute1 -like 'theoffice-*'" }, ...scopeB] }), [`${RBAC_SCOPE}=false`], "another filter");
	assert.deepEqual(bad({ ...GOOD_RBAC, scopes: scopeB }), [`${RBAC_SCOPE}=false`], "no such scope");
	const untested = { ...GOOD_RBAC, assignments: [...GOOD_RBAC.assignments, { Name: "rogue", Role: "Application Mail.Read", RoleAssigneeName: "sp-untested", RoleAssigneeType: "ServicePrincipal" }] };
	assert.deepEqual(bad(untested), [`${RBAC_TESTED}=false`], "an assignee the inventory did not test");
	const admin = { ...GOOD_RBAC, assignments: [...GOOD_RBAC.assignments, { Name: "app admin", Role: "Role Management", RoleAssigneeName: APP_B, RoleAssigneeType: "ServicePrincipal" }] };
	assert.deepEqual(bad(admin), [`${RBAC_TESTED}=false`], "an Exchange management role assigned to an app");
	assert.deepEqual(bad({ ...GOOD_RBAC, principals: [...principals, { AppId: "x", ObjectId: "y", DisplayName: "z", Rows: [], Error: "The operation couldn't be performed" }] }), [`${RBAC_TESTED}=null`], "a test that errored is unknown");
	assert.deepEqual(bad({ value: GOOD_RBAC.principals, Count: 3 } as unknown as Rbac), [`${RBAC_TESTED}=false`, `${RBAC_OTHERS}=false`, `${RBAC_OWN}=false`, `${RBAC_SCOPE}=false`], "PowerShell 5.1's wrapped arrays");
});

test("G-27: the script fails a tenant whose Exchange RBAC lets another app read A's mailbox, and refuses to run without step 2's file", async () => {
	const rogue = { ...GOOD_RBAC, principals: [...GOOD_RBAC.principals, { AppId: "44444444-4444-4444-8444-444444444444", ObjectId: "sp-x", DisplayName: "rogue", Rows: [grant("Application Mail.Read", "Mail.Read", "Organization", true, "Organization")], Error: null }] };
	const r = await run(["--exchange", inventoryFile(inventory(rogue))]);
	assert.equal(r.code, 1);
	assert.deepEqual(failed(r), [RBAC_OTHERS]);
	const args = [SCRIPT, "--graph-base", base, "--mailbox", A, "--deny", B, "--last-scope-change", HOURS_AGO(3), "--app", APP_A, "--scope", SCOPE_A];
	const code = await new Promise<number>((resolve) => execFile(process.execPath, args, { env: { ...process.env, M365_TOKEN_APP: "fixture-app-a", M365_TOKEN_SCAN: "fixture-scan" } }, (err) => resolve(err ? ((err as { code?: number }).code ?? 1) : 0)));
	assert.equal(code, 2);
});

test("G-27: Group.ReadWrite.All or GroupMember.ReadWrite.All fails the scan, with or without a role-assignable group, by name or id", async () => {
	for (const [value, id] of GROUP_WRITERS) {
		for (const role of [{ id, value }, { id, value: `renamed ${value}` }, { id: `fixture-${value}`, value }]) {
			tenant.graphRoles.push(role);
			tenant.grants.push({ appRoleId: role.id, principalDisplayName: `fixture app with ${role.value}` });
			try {
				assert.equal((await run()).code, 1, `no role-assignable group: ${JSON.stringify(role)}`);
				tenant.roleGroups.push({ id: "rag-1", displayName: "helpdesk admins" });
				const r = await run();
				assert.equal(r.code, 1, JSON.stringify(role));
				assert.deepEqual(failed(r), [SCAN], JSON.stringify(role));
			} finally {
				tenant.roleGroups.length = 0;
				tenant.graphRoles.pop();
				tenant.grants.pop();
			}
		}
	}
});

test("G-27: a service principal eligible in PIM for any role fails, Directory Readers included", async () => {
	tenant.sps.set("sp-rogue", "fixture rogue app");
	try {
		tenant.eligible.push({ principalId: "sp-rogue", roleDefinitionId: "88d8e3e3-8f55-4a1e-953a-9b9898b8876b" });
		assert.equal((await run()).code, 1, "Directory Readers");
		tenant.eligible.push({ principalId: "sp-rogue", roleDefinitionId: BUILT_IN["Exchange Administrator"] as string });
		const r = await run();
		assert.equal(r.code, 1);
		assert.deepEqual(failed(r), [ROLES]);
		assert.match(JSON.stringify(r.report), /fixture rogue app: Exchange Administrator \(eligible\)/);
	} finally {
		tenant.eligible.length = 0;
		tenant.sps.delete("sp-rogue");
	}
});

test("G-27: a service principal that holds a role through a role-assignable group fails, assigned or eligible, and a group of users passes", async () => {
	tenant.roleGroups.push({ id: "rag-1", displayName: "helpdesk admins" });
	tenant.members.set("rag-1", [{ "@odata.type": "#microsoft.graph.user", id: "user-1", displayName: "a person" }]);
	try {
		for (const list of [tenant.roleAssignments, tenant.eligible]) {
			list.push({ principalId: "rag-1", roleDefinitionId: BUILT_IN["Privileged Role Administrator"] as string });
			try {
				assert.equal((await run()).code, 0, "only users in the group");
				tenant.members.get("rag-1")?.push({ "@odata.type": "#microsoft.graph.servicePrincipal", id: "sp-in-group", displayName: "fixture app in the group" });
				const r = await run();
				assert.equal(r.code, 1);
				assert.deepEqual(failed(r), [ROLES]);
				assert.match(JSON.stringify(r.report), /fixture app in the group: Privileged Role Administrator.* through helpdesk admins/);
			} finally {
				list.pop();
				tenant.members.get("rag-1")?.splice(1);
			}
		}
	} finally {
		tenant.roleGroups.length = 0;
		tenant.members.clear();
	}
});

test("a failed listing of role-assignable groups, PIM eligibility or a group's members leaves the scan unknown", async () => {
	tenant.roleGroups.push({ id: "rag-1", displayName: "helpdesk admins" });
	tenant.members.set("rag-1", []);
	tenant.roleAssignments.push({ principalId: "rag-1", roleDefinitionId: BUILT_IN["Global Administrator"] as string });
	try {
		for (const [name, set, reset, unknown] of [
			["groups", () => (tenant.groupsStatus = 503), () => (tenant.groupsStatus = 200), [ROLES]],
			["eligibility", () => (tenant.eligibleStatus = 503), () => (tenant.eligibleStatus = 200), [ROLES]],
			["members", () => (tenant.membersStatus = 503), () => (tenant.membersStatus = 200), [ROLES]],
		] as const) {
			set();
			try {
				const r = await run();
				assert.equal(r.code, 3, name);
				assert.deepEqual(r.report?.checks.filter((c) => c.pass !== true).map((c) => c.check), unknown, name);
			} finally {
				reset();
			}
		}
	} finally {
		tenant.roleAssignments.splice(1);
		tenant.roleGroups.length = 0;
		tenant.members.clear();
	}
});

test("G-27: the script reads step 2's raw cmdlet output and makes each decision the runbook's PowerShell used to make", async () => {
	const inv = inventory();
	const runWith = (i: Inventory) => run(["--exchange", inventoryFile(i)]);
	const list = (v: unknown) => v as Record<string, unknown>[];
	const ROGUE = "44444444-4444-4444-8444-444444444444";
	const withRogue = (tests: Record<string, unknown>[]) => ({ ...inv, principals: [...list(inv.principals), { AppId: ROGUE, ObjectId: "sp-x", DisplayName: "rogue" }], tests: [...list(inv.tests), ...tests] });
	assert.equal((await runWith(inv)).code, 0, "a role group's management role assignment is not an app's");

	// A management role assigned to an app fails, with the Role serialized as an object and the type in another case.
	const admin = { ...inv, assignments: [...list(inv.assignments), { Name: "app admin", Role: { Name: "Role Management", DistinguishedName: "CN=Role Management,CN=Roles" }, RoleAssigneeName: APP_B, RoleAssigneeType: "servicePrincipal", AssignmentMethod: "Direct" }] };
	let r = await runWith(admin);
	assert.deepEqual([r.code, failed(r)], [1, [RBAC_TESTED]], "an Exchange management role held by an app");
	// An app Get-ServicePrincipal did not list counts by its type alone, in whatever case Exchange spells it.
	const unlisted = { ...inv, assignments: [...list(inv.assignments), { Name: "hidden admin", Role: "Role Management", RoleAssigneeName: "unlisted app", RoleAssigneeType: "servicePrincipal", AssignmentMethod: "Direct" }] };
	r = await runWith(unlisted);
	assert.deepEqual([r.code, failed(r)], [1, [RBAC_TESTED]], "a management role held by an unlisted app");
	r = await runWith({ ...inv, assignments: list(inv.assignments).map((a) => ({ ...a, Role: { Name: a.Role, DistinguishedName: `CN=${a.Role},CN=Roles` } })) });
	assert.equal(r.code, 0, "application roles serialized as objects read by their Name");

	// Another app's organization-wide Mail.Read, its GrantedPermissions an array and its InScope a boolean, fails.
	r = await runWith(withRogue([{ AppId: ROGUE, Resource: A, Rows: [{ RoleName: "Application Mail.Read", GrantedPermissions: ["Calendars.Read", "Mail.Read"], AllowedResourceScope: "Organization", ScopeType: "Organization", InScope: true }], Error: "" }]));
	assert.deepEqual([r.code, failed(r)], [1, [RBAC_OTHERS]], "another app reads every mailbox");

	// An app whose test against A errored, or that has no test against A, leaves the run unknown.
	r = await runWith(withRogue([{ AppId: ROGUE, Resource: A, Rows: [], Error: "The operation couldn't be performed because object couldn't be found" }]));
	assert.deepEqual([r.code, r.report?.checks.filter((c) => c.pass === null).map((c) => c.check)], [3, [RBAC_TESTED]], "a test that errored");
	r = await runWith(withRogue([{ AppId: ROGUE, Resource: B, Rows: [], Error: "" }]));
	assert.deepEqual([r.code, r.report?.checks.filter((c) => c.pass === null).map((c) => c.check)], [3, [RBAC_TESTED]], "an app never tested against A");

	// A's scope selecting a second recipient fails; so does a group mailbox Get-Recipient lists on its second run.
	r = await runWith({ ...inv, recipients: [...list(inv.recipients), { Name: "team", RecipientType: "MailUniversalDistributionGroup", RecipientTypeDetails: "GroupMailbox", PrimarySmtpAddress: "team@a.example.com" }] });
	assert.deepEqual([r.code, failed(r)], [1, [RBAC_SCOPE]], "the scope holds a group mailbox too");

	// An address written as an SmtpAddress object reads by its Address; an enum written as a number matches nothing.
	r = await runWith({ ...inv, recipients: [{ Name: "a", RecipientType: "UserMailbox", PrimarySmtpAddress: { Local: "a", Domain: "a.example.com", Address: A } }] });
	assert.equal(r.code, 0, "an SmtpAddress object");
	const numeric = { ...inv, tests: list(inv.tests).map((t) => (t.AppId === APP_A && t.Resource === A ? { ...t, Rows: list(t.Rows).map((x) => ({ ...x, ScopeType: 2 })) } : t)) };
	r = await runWith(numeric);
	assert.deepEqual([r.code, failed(r)], [1, [RBAC_OWN]], "ScopeType written without -EnumsAsStrings");
	r = await runWith(withRogue([{ AppId: ROGUE, Resource: A, Rows: [{ RoleName: "Application Mail.Read", GrantedPermissions: "Mail.Read", AllowedResourceScope: "Organization", ScopeType: 0, InScope: "Not Run" }], Error: "" }]));
	assert.deepEqual([r.code, failed(r)], [1, [RBAC_OTHERS]], "another app's grant whose scope type the file did not spell");

	// A's app tested against B in scope fails the Exchange check, read from the same file.
	const inB = { ...inv, tests: list(inv.tests).map((t) => (t.AppId === APP_A && t.Resource === B ? { ...t, Rows: [grant("Application Mail.ReadWrite", "Mail.ReadWrite", SCOPE_A, true)] } : t)) };
	r = await runWith(inB);
	assert.deepEqual([r.code, failed(r)], [1, [`exchange: mail roles out of scope for ${B}`]], "A's app reaches B");

	// Windows PowerShell 5.1 wraps arrays in an object: A's own test and every RBAC check fail.
	r = await runWith(Object.fromEntries(Object.entries(inv).map(([k, v]) => [k, { value: v, Count: list(v).length }])) as Inventory);
	assert.equal(r.code, 1);
	assert.deepEqual(failed(r).filter((c) => c.startsWith("exchange rbac") || c === `exchange: mail roles in scope for ${A}`), [`exchange: mail roles in scope for ${A}`, RBAC_TESTED, RBAC_OTHERS, RBAC_OWN, RBAC_SCOPE], "PowerShell 5.1's wrapped arrays");
});

const unknown = (r: Awaited<ReturnType<typeof run>>) => (r.report?.checks ?? []).filter((c) => c.pass === null).map((c) => c.check);

// A role-assignable group that holds a role that can grant mail, with the members given.
async function withRoleGroup(members: { "@odata.type"?: string; id: string; displayName?: string }[], body: () => Promise<void>) {
	tenant.roleGroups.push({ id: "rag-1", displayName: "helpdesk admins" });
	tenant.members.set("rag-1", members);
	tenant.roleAssignments.push({ principalId: "rag-1", roleDefinitionId: BUILT_IN["Global Administrator"] as string });
	try {
		await body();
	} finally {
		tenant.roleAssignments.splice(1);
		tenant.roleGroups.length = 0;
		tenant.members.clear();
		tenant.owners.clear();
		tenant.groupEligible.length = 0;
		tenant.owned.clear();
	}
}

test("G-27: a member of a role-holding group that is not a user is an app, whatever its type, and on any page", async () => {
	const person = { "@odata.type": "#microsoft.graph.user", id: "user-1", displayName: "a person" };
	for (const member of [
		{ "@odata.type": "#microsoft.graph.agentIdentity", id: "agent-1", displayName: "fixture agent identity" },
		{ "@odata.type": "#microsoft.graph.agentIdentityBlueprintPrincipal", id: "bp-1", displayName: "fixture blueprint principal" },
		{ "@odata.type": "#microsoft.graph.someFutureServicePrincipal", id: "fut-1", displayName: "fixture future principal" },
		{ id: "untyped-1", displayName: "fixture untyped member" },
	])
		await withRoleGroup([person, person, member], async () => {
			const r = await run();
			assert.deepEqual([r.code, failed(r)], [1, [ROLES]], JSON.stringify(member));
			assert.match(JSON.stringify(r.report), new RegExp(`${member.displayName}: Global Administrator through helpdesk admins`));
		});
	await withRoleGroup([person, person], async () => assert.equal((await run()).code, 0, "a group of users passes"));
});

test("G-27: an app that owns a role-assignable group fails, read from the group's owners or from the app's owned objects", async () => {
	const person = { "@odata.type": "#microsoft.graph.user", id: "user-1", displayName: "a person" };
	await withRoleGroup([person], async () => {
		tenant.owners.set("rag-1", [person]);
		assert.equal((await run()).code, 0, "a person owns it");
		tenant.owners.set("rag-1", [person, { "@odata.type": "#microsoft.graph.servicePrincipal", id: "sp-owner", displayName: "fixture owner app" }]);
		let r = await run();
		assert.deepEqual([r.code, failed(r)], [1, [ROLES]], "listed among the owners");
		assert.match(JSON.stringify(r.report), /fixture owner app: owner of helpdesk admins/);
		// Learn: v1.0 does not list service principals among a group's owners yet, so the scan also reads what each owns.
		tenant.owners.set("rag-1", [person]);
		tenant.sps.set("sp-owner", "fixture hidden owner app");
		tenant.owned.set("sp-owner", [{ "@odata.type": "#microsoft.graph.group", id: "rag-1" }]);
		r = await run();
		assert.deepEqual([r.code, failed(r)], [1, [ROLES]], "found through its owned objects");
		assert.match(JSON.stringify(r.report), /fixture hidden owner app: owner of helpdesk admins/);
		tenant.owned.clear();
		tenant.ownersStatus = 503;
		r = await run();
		assert.deepEqual([r.code, unknown(r)], [3, [ROLES]], "a failed owner listing");
	});
	tenant.ownersStatus = 200;
	tenant.sps.delete("sp-owner");
	// A role-assignable group that holds no role yet can be given one, so an app owner of it fails too.
	tenant.roleGroups.push({ id: "rag-2", displayName: "spare admins" });
	tenant.owners.set("rag-2", [{ "@odata.type": "#microsoft.graph.servicePrincipal", id: "sp-owner", displayName: "fixture owner app" }]);
	try {
		const r = await run();
		assert.deepEqual([r.code, failed(r)], [1, [ROLES]], "a group that holds no role");
	} finally {
		tenant.roleGroups.length = 0;
		tenant.owners.clear();
	}
});

test("G-27: an app eligible in PIM for Groups to be a member or owner of a role-assignable group fails", async () => {
	await withRoleGroup([], async () => {
		tenant.sps.set("sp-pim", "fixture eligible app");
		try {
			tenant.groupEligible.push({ groupId: "rag-1", principalId: "user-owner", accessId: "member" });
			assert.equal((await run()).code, 0, "a person eligible to join passes");
			for (const accessId of ["member", "owner"]) {
				tenant.groupEligible.push({ groupId: "rag-1", principalId: "sp-pim", accessId });
				const r = await run();
				assert.deepEqual([r.code, failed(r)], [1, [ROLES]], accessId);
				assert.match(JSON.stringify(r.report), new RegExp(`fixture eligible app: eligible ${accessId} of helpdesk admins`));
				tenant.groupEligible.pop();
			}
			tenant.groupEligibleStatus = 503;
			const r = await run();
			assert.deepEqual([r.code, unknown(r)], [3, [ROLES]], "a failed eligibility listing");
		} finally {
			tenant.groupEligibleStatus = 200;
			tenant.sps.delete("sp-pim");
		}
	});
});

test("G-27: a 403 on reading a role holder or an eligible principal is unknown, never a user", async () => {
	tenant.roleAssignments.push({ principalId: "sp-hidden", roleDefinitionId: BUILT_IN["Global Administrator"] as string });
	tenant.spStatus.set("sp-hidden", 403);
	try {
		const r = await run();
		assert.deepEqual([r.code, unknown(r)], [3, [ROLES]]);
		assert.match(JSON.stringify(r.report), /HTTP 403/);
	} finally {
		tenant.roleAssignments.splice(1);
	}
	await withRoleGroup([], async () => {
		tenant.groupEligible.push({ groupId: "rag-1", principalId: "sp-hidden", accessId: "member" });
		const r = await run();
		assert.deepEqual([r.code, unknown(r)], [3, [ROLES]], "an eligible principal");
	});
	tenant.spStatus.clear();
});

test("G-27: an app that owns a role-assignable group is found on any page of the service principals and of what it owns", async () => {
	await withRoleGroup([], async () => {
		for (const n of [1, 2, 3]) tenant.sps.set(`sp-first-party-${n}`, `fixture first-party app ${n}`);
		tenant.sps.set("sp-late-owner", "fixture late owner app");
		tenant.owned.set("sp-late-owner", [
			{ "@odata.type": "#microsoft.graph.group", id: "a-group-of-people" },
			{ "@odata.type": "#microsoft.graph.group", id: "rag-1" },
		]);
		try {
			const r = await run();
			assert.deepEqual([r.code, failed(r)], [1, [ROLES]]);
			assert.match(JSON.stringify(r.report), /fixture late owner app: owner of helpdesk admins/);
		} finally {
			tenant.owned.clear();
			for (const id of ["sp-first-party-1", "sp-first-party-2", "sp-first-party-3", "sp-late-owner"]) tenant.sps.delete(id);
		}
	});
});

test("G-27: a failed listing of what an app owns, or an eligibility that names no principal, leaves the role check unknown", async () => {
	await withRoleGroup([], async () => {
		tenant.ownedStatus = 403;
		try {
			const r = await run();
			assert.deepEqual([r.code, unknown(r)], [3, [ROLES]], "a refused ownedObjects listing");
			assert.match(JSON.stringify(r.report), /HTTP 403/);
		} finally {
			tenant.ownedStatus = 200;
		}
		tenant.groupEligible.push({ groupId: "rag-1", accessId: "owner" });
		try {
			const r = await run();
			assert.deepEqual([r.code, unknown(r)], [3, [ROLES]], "an eligibility with no principal");
		} finally {
			tenant.groupEligible.length = 0;
		}
	});
});

test("G-27: a PIM listing refused with 403, as a tenant without the PIM licence may answer, leaves the role check unknown and says how to confirm the licence", async () => {
	for (const [name, set, reset] of [
		["directory role eligibility", () => (tenant.eligibleStatus = 403), () => (tenant.eligibleStatus = 200)],
		["PIM for Groups eligibility", () => (tenant.groupEligibleStatus = 403), () => (tenant.groupEligibleStatus = 200)],
	] as const) {
		await withRoleGroup([], async () => {
			set();
			try {
				const r = await run();
				assert.deepEqual([r.code, unknown(r)], [3, [ROLES]], name);
				const detail = r.report?.checks.find((c) => c.check === ROLES) as { detail?: string } | undefined;
				assert.match(detail?.detail ?? "", /HTTP 403.*Microsoft Entra ID P2 or Microsoft Entra ID Governance.*m365-bootstrap/, name);
			} finally {
				reset();
			}
		});
	}
});

test("G-27: a role an app holds over an administrative unit fails like one over the directory", async () => {
	tenant.sps.set("sp-au", "fixture unit admin app");
	tenant.roleAssignments.push({ principalId: "sp-au", roleDefinitionId: BUILT_IN["User Administrator"] as string, directoryScopeId: "/administrativeUnits/au-1" } as { principalId: string; roleDefinitionId: string });
	try {
		const r = await run();
		assert.deepEqual([r.code, failed(r)], [1, [ROLES]]);
	} finally {
		tenant.roleAssignments.splice(1);
		tenant.sps.delete("sp-au");
	}
});

test("G-27: another app's Exchange grant fails unless its InScope is a documented false and its scope is a listed CustomAttribute1 scope", () => {
	const bad = (r: Rbac) => rbacChecks(r, { app: APP_A, scope: SCOPE_A, mailbox: A }).filter((c) => c.pass !== true).map((c) => `${c.check}=${c.pass}`);
	const withOther = (Rows: ReturnType<typeof grant>[], scopes = GOOD_RBAC.scopes) => ({ ...GOOD_RBAC, scopes, principals: [...GOOD_RBAC.principals, { AppId: "44444444-4444-4444-8444-444444444444", ObjectId: "sp-x", DisplayName: "rogue", Rows, Error: null }] });
	for (const v of ["true", "TRUE", 1, null, "Yes", "false", 0, undefined])
		assert.deepEqual(bad(withOther([grant("Application Mail.Read", "Mail.Read", "theoffice-biz_b", v as string)])), [`${RBAC_OTHERS}=false`], `InScope ${JSON.stringify(v)}`);
	for (const v of [false, "False"]) assert.deepEqual(bad(withOther([grant("Application Mail.Read", "Mail.Read", "theoffice-biz_b", v)])), [], `InScope ${JSON.stringify(v)}`);
	// A's own app with an InScope that is not documented is not in scope.
	assert.deepEqual(bad({ ...GOOD_RBAC, principals: [{ ...GOOD_RBAC.principals[0], Rows: [grant("Application Mail.ReadWrite", "Mail.ReadWrite", SCOPE_A, "true")] }, ...GOOD_RBAC.principals.slice(1)] }), [`${RBAC_OWN}=false`]);
	// An administrative unit can be given A's mailbox, so another app's unit-scoped grant fails even out of scope.
	assert.deepEqual(bad(withOther([grant("Application Mail.Read", "Mail.Read", "au-b", false, "AdministrativeUnit")])), [`${RBAC_OTHERS}=false`], "a unit-scoped grant");
	// Only a custom recipient scope fences: any other scope type fails even when its row names a judged scope.
	for (const type of ["AdministrativeUnit", "Organization", "customrecipientscope", ""])
		assert.deepEqual(bad(withOther([grant("Application Mail.Read", "Mail.Read", "theoffice-biz_b", false, type)])), [`${RBAC_OTHERS}=false`], `scope type ${JSON.stringify(type)}`);
	// A scope the file does not list, or one that filters on anything but CustomAttribute1, cannot be judged.
	assert.deepEqual(bad(withOther([grant("Application Mail.Read", "Mail.Read", "theoffice-biz_x", false)])), [`${RBAC_OTHERS}=false`], "an unlisted scope");
	for (const RecipientFilter of ["Department -eq 'Sales'", "CustomAttribute2 -eq 'x'", "CustomAttribute1 -like 'theoffice-*'", "CustomAttribute1 -eq 'a' -or Department -eq 'Sales'"])
		assert.deepEqual(bad(withOther([grant("Application Mail.Read", "Mail.Read", "sales", false)], [...GOOD_RBAC.scopes, { Name: "sales", RecipientFilter }])), [`${RBAC_OTHERS}=false`], RecipientFilter);
	// A scope the file lists twice cannot be judged, even when both copies carry a judged filter.
	const twice = GOOD_RBAC.scopes.filter((s) => s.Name === "theoffice-biz_b");
	assert.equal(twice.length, 1);
	assert.deepEqual(bad(withOther([grant("Application Mail.Read", "Mail.Read", "theoffice-biz_b", false)], [...GOOD_RBAC.scopes, ...twice])), [`${RBAC_OTHERS}=false`], "a scope listed twice");
});

test("G-27: a GrantedPermissions the checker cannot read leaves the result unknown", () => {
	const typeName = "Microsoft.Exchange.Data.MultiValuedProperty`1[System.String]";
	const rogue = (row: ReturnType<typeof grant>) => ({ ...GOOD_RBAC, principals: [...GOOD_RBAC.principals, { AppId: "44444444-4444-4444-8444-444444444444", ObjectId: "sp-x", DisplayName: "rogue", Rows: [row], Error: null }] });
	const notTrue = (rbac: Rbac) => rbacChecks(rbac, { app: APP_A, scope: SCOPE_A, mailbox: A }).filter((c) => c.pass !== true).map((c) => `${c.check}=${c.pass}`);
	assert.deepEqual(notTrue(rogue(grant("Application Mail.Read", typeName, "theoffice-biz_b", "False"))), [`${RBAC_TESTED}=null`]);
	// Every role reaches mailbox content, so one held organization-wide fails whatever its permissions say.
	assert.deepEqual(notTrue(rogue(grant("Application Mail.Read", typeName, "Organization", true, "Organization"))), [`${RBAC_TESTED}=null`, `${RBAC_OTHERS}=false`]);
	for (const perms of [typeName, "", 7, null, { Count: 1 }, ["Mail.Read", 3]]) {
		const rows: ExchangeRows = { ...GOOD, [B]: [row(false), { ...row(false), GrantedPermissions: perms as string }] };
		assert.deepEqual(exchangeChecks(rows, A, [B], [OWNER, RECOVERY]).filter((c) => c.pass !== true).map((c) => `${c.check}=${c.pass}`), [`exchange: mail roles out of scope for ${B}=null`], JSON.stringify(perms));
	}
});

test("G-27: an assignment counts by its assignee as well as its type: an application role to a role group, or a management role to a tested app", async () => {
	const inv = inventory();
	const list = (v: unknown) => v as Record<string, unknown>[];
	let r = await run(["--exchange", inventoryFile({ ...inv, assignments: [...list(inv.assignments), { Name: "rg mail", Role: "Application Mail.Read", RoleAssigneeName: "Organization Management", RoleAssigneeType: "RoleGroup", AssignmentMethod: "Direct" }] })]);
	assert.deepEqual([r.code, failed(r)], [1, [RBAC_TESTED]], "an application role assigned to a role group");
	r = await run(["--exchange", inventoryFile({ ...inv, assignments: [...list(inv.assignments), { Name: "b admin", Role: "Role Management", RoleAssigneeName: APP_B, RoleAssigneeType: 7, AssignmentMethod: "Direct" }] })]);
	assert.deepEqual([r.code, failed(r)], [1, [RBAC_TESTED]], "a management role to a tested app, its assignee type unspelled");
});

test("G-27: two tests of one app against one mailbox resolve to the worse of the two, in either order", async () => {
	const inv = inventory();
	const list = (v: unknown) => v as Record<string, unknown>[];
	const ROGUE = "55555555-5555-4555-8555-555555555555";
	const runWith = (tests: Record<string, unknown>[]) => run(["--exchange", inventoryFile({ ...inv, principals: [...list(inv.principals), { AppId: ROGUE, ObjectId: "sp-r", DisplayName: "rogue" }], tests: [...list(inv.tests), ...tests] })]);
	const out = { AppId: ROGUE, Resource: A, Rows: [{ RoleName: "Application Mail.Read", GrantedPermissions: "Mail.Read", AllowedResourceScope: "theoffice-biz_b", ScopeType: "CustomRecipientScope", InScope: false }], Error: "" };
	const inA = { ...out, Rows: [{ ...out.Rows[0], InScope: true }] };
	const errored = { ...out, Rows: [], Error: "The operation couldn't be performed" };
	for (const pair of [[out, inA], [inA, out]]) {
		const r = await runWith(pair);
		assert.deepEqual([r.code, failed(r)], [1, [RBAC_OTHERS]], "one test in scope");
	}
	for (const pair of [[out, errored], [errored, out]]) {
		const r = await runWith(pair);
		assert.deepEqual([r.code, unknown(r)], [3, [RBAC_TESTED]], "one test errored");
	}
	assert.equal((await runWith([out])).code, 0, "one test out of scope");

	// A's own tests: in scope for B in either of two tests fails, and an outside mailbox with rows in one test fails.
	const mine = list(inv.tests).filter((t) => t.AppId === APP_A);
	const inB = { AppId: APP_A, Resource: B, Rows: [grant("Application Mail.ReadWrite", "Mail.ReadWrite", SCOPE_A, true)], Error: "" };
	const ownerRows = { AppId: APP_A, Resource: OWNER, Rows: [grant("Application Mail.ReadWrite", "Mail.ReadWrite", SCOPE_A, false)], Error: "" };
	for (const [extra, check] of [[inB, `exchange: mail roles out of scope for ${B}`], [ownerRows, `exchange: ${OWNER} is outside the tenant`]] as const)
		for (const tests of [[...list(inv.tests), extra], [extra, ...list(inv.tests)]]) {
			const r = await run(["--exchange", inventoryFile({ ...inv, tests })]);
			assert.deepEqual([r.code, failed(r)], [1, [check]], `${check}, ${mine.length} tests`);
		}
});

// Deny by default: the tenant is dedicated to the portfolio, so no app holds any Graph or Exchange Online application
// permission but a read that does not read mail, and no service principal holds or is eligible for any Entra role.
// Lifecycle Workflows' "Update user attributes" task writes extensionAttribute1, Exchange's CustomAttribute1, so its
// role and permissions can move a mailbox into another business's scope (lifecycle-workflow-tasks,
// how-to-lifecycle-workflow-update-user-attributes; ids from the Graph permissions reference and Entra built-in roles,
// read 6 December 2026).
const LIFECYCLE: [string, string][] = [
	["LifecycleWorkflows.ReadWrite.All", "5c505cf4-8424-4b8e-aa14-ee06e3bb23e3"],
	["LifecycleWorkflows-Workflow.ReadWrite.All", "94c88098-1d9d-4c42-a356-4d5a95312554"],
	["LifecycleWorkflows-Workflow.Activate", "3a87a643-13d2-47aa-8d6a-b0a8377cb03b"],
];
const LIFECYCLE_ADMIN = "59d46f88-662b-457b-bceb-5c3809e5908f";
async function withGrants(roles: { id: string; value: string }[], grants: { appRoleId: string; principalDisplayName: string }[], body: () => Promise<void>) {
	tenant.graphRoles.push(...roles);
	tenant.grants.push(...grants);
	try {
		await body();
	} finally {
		tenant.graphRoles.splice(tenant.graphRoles.length - roles.length);
		tenant.grants.splice(tenant.grants.length - grants.length);
	}
}

test("G-27: deny by default: the Lifecycle Workflows permissions and role fail, assigned or eligible", async () => {
	for (const [value, id] of LIFECYCLE)
		await withGrants([{ id, value }], [{ appRoleId: id, principalDisplayName: `fixture app with ${value}` }], async () => {
			const r = await run();
			assert.deepEqual([r.code, failed(r)], [1, [SCAN]], value);
		});
	tenant.sps.set("sp-lcw", "fixture lifecycle app");
	tenant.roleDefs.push({ id: LIFECYCLE_ADMIN, templateId: LIFECYCLE_ADMIN, displayName: "Lifecycle Workflows Administrator", isBuiltIn: true });
	try {
		for (const list of [tenant.roleAssignments, tenant.eligible]) {
			list.push({ principalId: "sp-lcw", roleDefinitionId: LIFECYCLE_ADMIN });
			try {
				const r = await run();
				assert.deepEqual([r.code, failed(r)], [1, [ROLES]]);
				assert.match(JSON.stringify(r.report), /fixture lifecycle app: Lifecycle Workflows Administrator/);
			} finally {
				list.pop();
			}
		}
	} finally {
		tenant.roleDefs.pop();
		tenant.sps.delete("sp-lcw");
	}
});

test("G-27: deny by default: an unknown write permission, an unknown or read-only directory role and a custom role fail; the scan app's own permissions pass", async () => {
	for (const value of ["Widgets.Rewrite.All", "Widgets.ReadWrite.All", "Widgets.ReadUpdate.All", "Widgets.Write", "Widgets.Manage.All", "Widgets.Send", "Widgets.Create", "Widgets.Read.AsApp.Write", "Widgets.Export.All", "full_access_as_app"])
		await withGrants([{ id: `fixture-${value}`, value }], [{ appRoleId: `fixture-${value}`, principalDisplayName: `fixture app with ${value}` }], async () => {
			const r = await run();
			assert.deepEqual([r.code, failed(r)], [1, [SCAN]], value);
		});
	// The fixture tenant's only grants are the scan app's six, and it passes.
	assert.deepEqual(tenant.grants.map((g) => g.appRoleId), SCAN_APP.map(([, id]) => id));
	assert.equal((await run()).code, 0);
	tenant.sps.set("sp-role", "fixture app with a role");
	tenant.roleDefs.push({ id: "fixture-custom", displayName: "Fixture custom reader", isBuiltIn: false });
	try {
		// A template id no list names, Directory Readers, and a custom role.
		for (const roleDefinitionId of ["0f0f0f0f-0000-4000-8000-000000000000", "88d8e3e3-8f55-4a1e-953a-9b9898b8876b", "fixture-custom"]) {
			tenant.roleAssignments.push({ principalId: "sp-role", roleDefinitionId });
			try {
				const r = await run();
				assert.deepEqual([r.code, failed(r)], [1, [ROLES]], roleDefinitionId);
			} finally {
				tenant.roleAssignments.pop();
			}
		}
	} finally {
		tenant.roleDefs.pop();
		tenant.sps.delete("sp-role");
	}
});

test("G-27: an app role assignment whose id the resource does not list fails the scan, as every id off the allowlist does", async () => {
	await withGrants([], [{ appRoleId: "fixture-unlisted-role", principalDisplayName: "fixture app with an unlisted role" }], async () => {
		const r = await run();
		assert.deepEqual([r.code, failed(r)], [1, [SCAN]]);
		assert.match(JSON.stringify(r.report), /fixture-unlisted-role/);
	});
	for (const appRoleId of [undefined, null, ""]) {
		await withGrants([], [{ appRoleId, principalDisplayName: "fixture app with no role id" } as never], async () => {
			const r = await run();
			assert.deepEqual([r.code, failed(r)], [1, [SCAN]], `appRoleId ${appRoleId}`);
		});
	}
});

// Reads that pass a name rule but expose another business's mailbox: message metadata (message trace, analyzed
// messages, threat hunting, Exchange audit logs) and mailbox content (calendars, contacts, mailbox settings, folders,
// configuration items). Ids from the Graph permissions reference (https://learn.microsoft.com/graph/permissions-reference,
// read 6 December 2026). Directory reads no business needs fail too: only the scan app's six are on the allowlist.
const OTHER_READS: [string, string][] = [
	["ExchangeMessageTrace.Read.All", "89b20d8a-76e2-4057-867b-9961f800b9a4"],
	["SecurityAnalyzedMessage.Read.All", "b48f7ac2-044d-4281-b02f-75db744d6f5f"],
	["ThreatHunting.Read.All", "dd98c7f5-2d42-42d3-a0e4-633161547251"],
	["AuditLogsQuery-Exchange.Read.All", "6b0d2622-d34e-4470-935b-b96550e5ca8d"],
	["Calendars.Read", "798ee544-9d2d-430c-a058-570e29e34338"],
	["Calendars.ReadBasic.All", "8ba4a692-bc31-4128-9094-475872af8a53"],
	["Contacts.Read", "089fe4d0-434a-44c5-8827-41ba8a0b17f5"],
	["MailboxSettings.Read", "40f97065-369a-49f4-947c-6a255697ae91"],
	["MailboxFolder.Read.All", "99280d24-a782-4793-93cc-0888549957f6"],
	["MailboxConfigItem.Read", "27d9d776-f4d2-426d-80ad-5f22f2b01b0a"],
	["Files.Read.All", "01d4889c-1287-42c6-ac1f-5d1e02578ef6"],
	["User.ReadBasic.All", "97235f07-e226-4f63-ace3-39588e11d3a1"],
	["User.Read.All", "df021288-bdef-4463-88db-98f22de89214"],
];

test("G-27: an allowlist: every Graph application permission but the scan app's six fails, read or write, judged by its id", async () => {
	for (const [value, id] of OTHER_READS)
		await withGrants([{ id, value }], [{ appRoleId: id, principalDisplayName: `fixture app with ${value}` }], async () => {
			const r = await run();
			assert.deepEqual([r.code, failed(r)], [1, [SCAN]], value);
		});
	// The name the resource gives an id decides nothing: the case of a mail read's name, an id listed twice in either
	// order, and a write's id under a read's name all fail, and the scan app's ids pass under any name.
	for (const roles of [
		[{ id: "fixture-MAIL.Read", value: "MAIL.Read" }],
		[{ id: "fixture-dup", value: "Mail.Read" }, { id: "fixture-dup", value: "User.Read.All" }],
		[{ id: "fixture-dup", value: "User.Read.All" }, { id: "fixture-dup", value: "Mail.Read" }],
		[{ id: "741f803b-c850-494e-b5df-cde7c675a1ca", value: "User.Read.All" }],
		// An id off the list under a scan permission's name, in its case or another, fails too.
		...SCAN_APP.flatMap(([name]) => [[{ id: `fixture-${name}`, value: name }], [{ id: `fixture-lower-${name}`, value: name.toLowerCase() }]]),
	])
		await withGrants(roles, [{ appRoleId: roles[0]?.id as string, principalDisplayName: "fixture app" }], async () => {
			const r = await run();
			assert.deepEqual([r.code, failed(r)], [1, [SCAN]], JSON.stringify(roles));
		});
	const renamed = SCAN_APP.map(([, id]) => ({ id, value: "Mail.ReadWrite" }));
	await withGrants(renamed, [], async () => assert.equal((await run()).code, 0, "the scan app's ids, whatever their names"));
});

test("G-27: an allowlist: every Office 365 Exchange Online application permission fails, a read included, and so does a Graph id on it", async () => {
	for (const [value, id] of [...["Calendars.Read", "Contacts.Read", "MailboxSettings.Read", "User.Read.All", "Organization.Read.All"].map((v) => [v, `exo-fixture-${v}`]), ["Application.Read.All", "9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30"]] as [string, string][]) {
		tenant.exoRoles.push({ id, value });
		tenant.exchangeGrants.push({ appRoleId: id, principalDisplayName: `fixture exo app with ${value}` });
		try {
			const r = await run();
			assert.deepEqual([r.code, failed(r)], [1, [SCAN]], value);
		} finally {
			tenant.exoRoles.pop();
			tenant.exchangeGrants.pop();
		}
	}
});

// The licence read: a tenant whose subscriptions include neither Microsoft Entra ID P2 nor Microsoft Entra ID Governance,
// except in a LockedOut subscription, has no PIM, so a 403 on a PIM eligibility listing counts as no eligibilities
// (subscribedsku-list, licensing-service-plan-reference, read 6 December 2026).
test("G-27: a PIM 403 counts as no eligibilities only when subscribedSkus shows neither PIM plan", async () => {
	const GOVERNANCE = "e866a266-3cff-43a3-acca-0c90a7e00c8b";
	const P2 = "eec0eb4f-6444-4f95-aba0-50c24d67f998";
	const E3 = { capabilityStatus: "Enabled", servicePlans: [{ servicePlanId: "efb87545-963c-4e0d-99df-69c6916d9eb0" }] };
	const saved = tenant.skus;
	const cases: [string, typeof tenant.skus, number, number][] = [
		["no PIM plan", [E3], 200, 0],
		["P2 only in a LockedOut subscription", [E3, { capabilityStatus: "LockedOut", servicePlans: [{ servicePlanId: P2 }] }], 200, 0],
		["P2 enabled", [E3, { capabilityStatus: "Enabled", servicePlans: [{ servicePlanId: P2 }] }], 200, 3],
		["Governance in a Warning subscription", [{ capabilityStatus: "Warning", servicePlans: [{ servicePlanId: GOVERNANCE }] }], 200, 3],
		["Governance in a Suspended subscription", [{ capabilityStatus: "Suspended", servicePlans: [{ servicePlanId: GOVERNANCE }] }], 200, 3],
		// Graph writes GUIDs in lower case, but an id in another case is the same plan (N-2), and a subscription whose
		// plans cannot be read may hold one (N-4).
		["P2 enabled, its id in upper case", [E3, { capabilityStatus: "Enabled", servicePlans: [{ servicePlanId: P2.toUpperCase() }] }], 200, 3],
		["Governance enabled, its id in mixed case", [{ capabilityStatus: "Enabled", servicePlans: [{ servicePlanId: "E866A266-3cff-43a3-ACCA-0c90a7e00c8b" }] }], 200, 3],
		["a subscription with no servicePlans", [E3, { capabilityStatus: "Enabled" } as unknown as typeof E3], 200, 3],
		["a subscription whose servicePlans is null", [E3, { capabilityStatus: "Enabled", servicePlans: null } as unknown as typeof E3], 200, 3],
		["the licence read refused", [E3], 403, 3],
		["the licence read failed", [E3], 503, 3],
	];
	try {
		for (const [name, skus, status, code] of cases)
			for (const [where, set, reset] of [
				["directory role eligibility", () => (tenant.eligibleStatus = 403), () => (tenant.eligibleStatus = 200)],
				["PIM for Groups eligibility", () => (tenant.groupEligibleStatus = 403), () => (tenant.groupEligibleStatus = 200)],
			] as const)
				await withRoleGroup([], async () => {
					tenant.skus = skus;
					tenant.skusStatus = status;
					set();
					try {
						const r = await run();
						assert.equal(r.code, code, `${name}, ${where}: ${JSON.stringify(r.report)}`);
						if (code === 3) assert.match((r.report?.checks.find((c) => c.check === ROLES) as { detail?: string } | undefined)?.detail ?? "", /HTTP 403 on a PIM eligibility listing/, name);
					} finally {
						reset();
						tenant.skusStatus = 200;
					}
				});
		// An unlicensed tenant's 403 hides nothing else: a role an app holds still fails.
		tenant.skus = [E3];
		tenant.eligibleStatus = 403;
		tenant.sps.set("sp-rogue", "fixture rogue app");
		tenant.roleAssignments.push({ principalId: "sp-rogue", roleDefinitionId: BUILT_IN["Exchange Administrator"] as string });
		const r = await run();
		assert.deepEqual([r.code, failed(r)], [1, [ROLES]]);
	} finally {
		tenant.skus = saved;
		tenant.eligibleStatus = 200;
		tenant.roleAssignments.splice(1);
		tenant.sps.delete("sp-rogue");
	}
});

test("G-27: a PIM eligibility listing that fails with anything but 403 is unknown with its status, never the licence detail", async () => {
	for (const status of [401, 404, 500, 503]) {
		tenant.eligibleStatus = status;
		try {
			const r = await run();
			const detail = (r.report?.checks.find((c) => c.check === ROLES) as { detail?: string } | undefined)?.detail;
			assert.deepEqual([r.code, detail], [3, `HTTP ${status}`], String(status));
		} finally {
			tenant.eligibleStatus = 200;
		}
	}
});
