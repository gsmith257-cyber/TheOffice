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

const A = "support@a.example.com";
const B = "support@b.example.com";
const OWNER = "owner@owner.example.org";
const RECOVERY = "recovery@owner.example.org";
const MAIL_READ = "810c84a8-4a9e-49e6-bf7d-12d183f40d01";

// The tenant: which mailboxes each token's app can read, and the Graph application grants.
const tenant = { reads: new Map<string, string[]>([["fixture-app-a", [A]]]), grants: [{ appRoleId: "df021288-bdef-4463-88db-98f22de89214", principalDisplayName: "directory reader" }] as { appRoleId: string; principalDisplayName: string }[], status: 200 };

let server: Server;
let base: string;
before(async () => {
	server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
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
			return json(200, { value: [{ id: "graph-sp", appRoles: [{ id: MAIL_READ, value: "Mail.Read" }, { id: "df021288-bdef-4463-88db-98f22de89214", value: "User.Read.All" }] }] });
		if (url.pathname === "/v1.0/servicePrincipals/graph-sp/appRoleAssignedTo") {
			const page = Number(url.searchParams.get("page") ?? 0);
			const rest = tenant.grants.slice(page, page + 1);
			return json(200, { value: rest, ...(page + 1 < tenant.grants.length ? { "@odata.nextLink": `${base}/v1.0/servicePrincipals/graph-sp/appRoleAssignedTo?page=${page + 1}` } : {}) });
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
	const args = [SCRIPT, "--graph-base", base, "--mailbox", A, "--deny", B, "--deny", OWNER, "--deny", RECOVERY, "--last-scope-change", HOURS_AGO(3), ...extra];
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
const GOOD: ExchangeRows = { [A]: [row(true)], [B]: [row(false)], [OWNER]: { error: "The operation couldn't be performed because object couldn't be found" }, [RECOVERY]: [row(false)] };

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
		assert.deepEqual(failed(r), ["graph: no app holds a tenant-wide Mail.* grant"]);
	} finally {
		tenant.grants.pop();
	}
});

test("Exchange output: B in scope, or a Mail.* role organization-wide, fails", () => {
	const bad = (rows: ExchangeRows) => exchangeChecks(rows, A, [B, OWNER, RECOVERY]).filter((c) => !c.pass).map((c) => c.check);
	assert.deepEqual(bad(GOOD), []);
	assert.deepEqual(bad({ ...GOOD, [B]: [row(true)] }), [`exchange: Mail.* out of scope for ${B}`]);
	assert.deepEqual(bad({ ...GOOD, [A]: [row(true, "Organization")] }), ["exchange: no Mail.* role assigned organization-wide"]);
	assert.deepEqual(bad({ ...GOOD, [OWNER]: [] }), [`exchange: Mail.* out of scope for ${OWNER}`], "a mailbox with no rows fails");
	const { [RECOVERY]: _, ...untested } = GOOD;
	assert.deepEqual(bad(untested), [`exchange: Mail.* out of scope for ${RECOVERY}`], "a mailbox the operator did not test fails");
	assert.deepEqual(bad({ ...GOOD, [A]: { error: "not found" } }), [`exchange: Mail.* in scope for ${A}`]);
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
