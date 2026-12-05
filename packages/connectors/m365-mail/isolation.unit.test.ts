// The isolation script against a fake Graph on 127.0.0.1 and fake Exchange output: a correctly scoped tenant passes,
// and each way isolation can break fails (G-27).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { type ExchangeRows, exchangeChecks, GRAPH_APP_ID } from "./isolation.ts";

// The Office 365 Exchange Online resource, whose application roles include EWS's full_access_as_app, with its
// application id and role id as Learn gives them (Authenticate an EWS application by using OAuth).
const EXCHANGE_APP_ID = "00000002-0000-0ff1-ce00-000000000000";
const EWS_ROLE = "dc890d15-9560-4a4c-9b7f-a736ec74ec40";
const MANAGE_AS_APP = "dc50a0fb-09a3-484d-be87-e023b12c6440";
// Graph's AppRoleAssignment.ReadWrite.All, with its id from the Microsoft Graph permissions reference.
const GRANT_ROLES = "06b708a9-e830-4db3-a914-8e69da51d44f";

const A = "support@a.example.com";
const B = "support@b.example.com";
const OWNER = "owner@owner.example.org";
const RECOVERY = "recovery@owner.example.org";
const MAIL_READ = "810c84a8-4a9e-49e6-bf7d-12d183f40d01";
// Graph application roles that read every mailbox without a Mail. prefix, with fixture ids.
const OTHER_READERS = ["MailboxItem.Read.All", "Mail-Advanced.ReadWrite.All", "MailboxItem.Export.All", "MailboxItem.ImportExport.All"];

// The tenant: which mailboxes each token's app can read, and the Graph application grants.
const tenant = { reads: new Map<string, string[]>([["fixture-app-a", [A]]]), grants: [{ appRoleId: "df021288-bdef-4463-88db-98f22de89214", principalDisplayName: "directory reader" }] as { appRoleId: string; principalDisplayName: string }[], exchangeGrants: [] as { appRoleId: string; principalDisplayName: string }[], status: 200, exchangeStatus: 200, graphMissing: false, foreignNext: false, hosts: [] as string[] };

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
			return json(200, { value: tenant.graphMissing ? [] : [{ id: "graph-sp", appRoles: [{ id: MAIL_READ, value: "Mail.Read" }, { id: "df021288-bdef-4463-88db-98f22de89214", value: "User.Read.All" }, { id: GRANT_ROLES, value: "AppRoleAssignment.ReadWrite.All" }, ...OTHER_READERS.map((value) => ({ id: `role-${value}`, value }))] }] });
		if (url.pathname === "/v1.0/servicePrincipals" && url.searchParams.get("$filter") === `appId eq '${EXCHANGE_APP_ID}'`)
			return json(200, { value: [{ id: "exo-sp", appRoles: [{ id: EWS_ROLE, value: "full_access_as_app" }, { id: MANAGE_AS_APP, value: "Exchange.ManageAsApp" }] }] });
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
	const args = [SCRIPT, "--graph-base", base, "--mailbox", A, "--deny", B, "--outside", OWNER, "--outside", RECOVERY, "--last-scope-change", HOURS_AGO(3), ...extra];
	return new Promise((resolve) => {
		execFile(process.execPath, args, { env: { ...process.env, M365_TOKEN_APP: "fixture-app-a", M365_TOKEN_SCAN: "fixture-scan", ...env } }, (err, stdout, stderr) => {
			const code = err ? ((err as { code?: number }).code ?? 1) : 0;
			resolve({ code, report: stdout.trim() ? JSON.parse(stdout) : null, stderr });
		});
	});
}

const failed = (r: Awaited<ReturnType<typeof run>>) => (r.report?.checks ?? []).filter((c) => c.pass === false).map((c) => c.check);

function exchangeFile(rows: ExchangeRows): string {
	const f = join(mkdtempSync(join(tmpdir(), "m365-")), "exchange.json");
	writeFileSync(f, JSON.stringify(rows));
	return f;
}
const row = (inScope: boolean, scopeType = "CustomRecipientScope") => ({ RoleName: "Application Mail.Read", GrantedPermissions: "Mail.Read", ScopeType: scopeType, InScope: inScope ? "True" : "False" });
// As the runbook's step 2 writes it: rows for each mailbox in the tenant, and the cmdlet's error for each outside it.
const NOT_FOUND = { error: "The operation couldn't be performed because object couldn't be found" };
const GOOD: ExchangeRows = { [A]: [row(true)], [B]: [row(false)], [OWNER]: NOT_FOUND, [RECOVERY]: NOT_FOUND };
const SCAN = "graph: no app holds a tenant-wide grant that reads mail, or one that can grant it";

test("a correctly scoped tenant passes: A's app reads A and is denied B, the owner and the recovery mailbox", async () => {
	const r = await run(["--exchange", exchangeFile(GOOD)]);
	assert.equal(r.code, 0, JSON.stringify(r.report));
	assert.equal(r.report?.checks.length, 1 + 1 + 3 + 1 + 5);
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
	// Roles that read mail without a Mail. prefix (Exchange RBAC for Applications, Supported Application Roles).
	for (const [role, perms] of [
		["Application MailboxItem.Read", "MailboxItem.Read.All"],
		["Application Mail-Advanced.ReadWrite.All", "Mail-Advanced.ReadWrite.All"],
		["Application Mail Full Access", "Mail.ReadWrite, Mail.Send"],
		["Application EWS.AccessAsApp", "EWS.AccessAsApp"],
		["a role whose list names a reader after another permission", "Calendars.Read, MailboxItem.Read.All"],
	] as const) {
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

test("G-27: an app with Exchange.ManageAsApp or Graph's AppRoleAssignment.ReadWrite.All fails the scan, since either can grant itself mail", async () => {
	for (const [list, appRoleId, name] of [
		[tenant.exchangeGrants, MANAGE_AS_APP, "fixture Exchange admin app"],
		[tenant.grants, GRANT_ROLES, "fixture role-granting app"],
	] as const) {
		list.push({ appRoleId, principalDisplayName: name });
		try {
			const r = await run();
			assert.equal(r.code, 1, name);
			assert.deepEqual(failed(r), [SCAN], name);
			assert.match(JSON.stringify(r.report), new RegExp(name), name);
		} finally {
			list.pop();
		}
	}
});
