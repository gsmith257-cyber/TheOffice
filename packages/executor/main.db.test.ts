// The executor process (build plan PR-17) against Postgres, with a file vault and fakes: it starts, answers Graph's
// validation request on the public host, serves control's port with its key, and stops cleanly. A development
// executor whose credential is tagged for another environment, or is a live-mode key, does not start (G-26). Each call
// to the company's own tools commits its provider.called row before it is sent, for the operations tool_operation
// lists (G-70, migration 0047).
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/executor/main.db.test.ts
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "../db/db-test.ts";
import { type ActionRequestId, type BusinessId, type CapabilityId, type LegalEntityId, newId } from "../core/ids.ts";
import type { ActionOf } from "../core/authority/action.ts";
import { signCapability } from "../core/authority/capability.ts";
import { digestOf } from "../core/authority/digest.ts";
import { FakeGitLab } from "../connectors/gitlab/fake.ts";
import { GitLabError, LIBRARY_SECRET, projectPath, SANDBOX_TOKEN_DAYS } from "../connectors/gitlab/gitlab.ts";
import { type Scratch, scratch, vectors } from "../control/treasury/fixture.ts";
import { FakeStripe } from "../connectors/processor/fake.ts";
import { checkoutCall, MANIFEST as STRIPE, Stripe } from "../connectors/processor/stripe.ts";
import { MANIFEST as M365, m365Mail } from "../connectors/m365-mail/mail.ts";
import { FakeMercury } from "../connectors/mercury/fake.ts";
import { BANK_FEED_TOKEN, MERCURY_SANDBOX_HOST } from "../connectors/mercury/feed.ts";
import { approvedBody } from "../connectors/m365-mail/store.ts";
import { withInboundWrites } from "./entry.ts";
import { run as auditRun } from "../audit/job.ts";
import { runnerJob } from "../core/infra/runner-job.ts";
import pg from "pg";
import { type Request, requestDigest, type Transport } from "./connector.ts";
import { BLOB_CALLS } from "./deploy/image.ts";
import { SITES, type WebCall } from "../core/web/sites.ts";
import type { Got } from "./web/get.ts";
import { WEB, WEB_CALLS } from "./web/reader.ts";
import { type ExecutorEnv, executorPorts, type MainClock, previewConnector, StartRefused, startExecutor } from "./main.ts";
import { MAC_HEADER, macOf } from "../core/mac.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { CONTROL_KEY, GITLAB_AUTOMATION, INTERNAL_KEY, PAYER_KEY, UNSUBSCRIBE_KEY } from "./main.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { toolCalled, toolsStopped } from "./infra/record.ts";
import { COMPUTE, direct } from "./infra/send.ts";
import { FakeAzure } from "./infra/fake.ts";
import { virtualClock } from "./fake.ts";
import { type FileEntry, fileVault, PROCESS_SCOPE } from "./vault.ts";
import type { ConnectorId } from "../core/ids.ts";
import { FakeGraph } from "../connectors/m365-mail/fake.ts";
import { GRAPH_APP_ID } from "../connectors/m365-mail/isolation.ts";
import { NoResponse } from "./connector.ts";
import { mailApps } from "./mail/apps.ts";
import { fakeFetch } from "../../rehearsal/fetch.ts";

const control = generateKeyPairSync("ed25519");
const PUBLIC = control.publicKey.export({ type: "spki", format: "pem" }).toString();
const T0 = Date.parse("2026-12-17T09:00:00.000Z");

let s: Scratch;
let execUrl: string;
before(async () => {
	s = await scratch("main");
	const u = new URL(s.url);
	u.username = "office_executor";
	execUrl = u.toString();
});
after(async () => {
	await s.drop();
});

// A clock that never fires its timers in a test, so the run is decided by the calls the test makes.
const clock = (): MainClock & { timers: number } => {
	const c = { timers: 0, now: () => T0, sleep: async () => {}, every: () => (c.timers++, () => void c.timers--) };
	return c;
};

const PAYER = "payer-key-fixture-a";
const vaults = mkdtempSync(join(tmpdir(), "executor-vault-"));
after(() => rmSync(vaults, { recursive: true, force: true }));
let made = 0;
function vaultFile(entries: Partial<Record<string, Partial<FileEntry>>> = {}): string {
	const own = (ref: string, secret: string): FileEntry => ({ connector: PROCESS_SCOPE, ref, environment: "development", secret, ...entries[ref] });
	const path = join(vaults, `${++made}.json`);
	writeFileSync(path, JSON.stringify([own(INTERNAL_KEY, "internal-key-a"), own(CONTROL_KEY, PUBLIC), own(UNSUBSCRIBE_KEY, "unsubscribe-key-a"), own(PAYER_KEY, PAYER)]));
	return path;
}

async function entity(): Promise<LegalEntityId> {
	const id = newId("legal_entity") as LegalEntityId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [id]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), id, vectors.policy]);
	return id;
}

// The owner's word that they can recover the company's Stripe login. Without it the executor holds every live connector
// there (G-24).
async function recoverable(ent: LegalEntityId): Promise<void> {
	const owner = newId("role");
	await s.admin.query("insert into role (id, business, name) values ($1, null, 'owner')", [owner]);
	await s.admin.query(
		"insert into account_directory (entity, provider, business, recoverable, owner_login, recovery_email, machine_identity, vault_refs, confirmed_by, confirmed_at) values ($1, 'stripe', null, true, 'owner', 'owner', 'a key', '{}', $2, now() - interval '1 day')",
		[ent, owner],
	);
}

// Stripe's committed manifest is for live mode. These executors run in development, so theirs is for its test mode.
const sandbox = Object.assign(Object.create(new Stripe()) as Stripe, { manifest: { ...STRIPE, environment: "development" } });

const envOf = (ENTITY: LegalEntityId, VAULT: string): ExecutorEnv => ({ OFFICE_ENV: "development", DATABASE_URL: execUrl, ENTITY, VAULT, HOST_PORT: 0, INTERNAL_PORT: 0, PUBLIC_BASE: "https://hooks.example.com" });

test("the executor process starts, answers Graph's validation, serves control's port with its key, and stops", async () => {
	const c = clock();
	const x = await startExecutor(envOf(await entity(), vaultFile()), { clock: c });
	try {
		assert.deepEqual([x.refused, x.failed], [[], []]);
		assert.equal(c.timers, 1, "the daily effects read is scheduled");
		const v = await fetch(`${x.url}/graph/notify?validationToken=${encodeURIComponent("token a+b")}`, { method: "POST" });
		assert.equal(v.status, 200);
		assert.equal(await v.text(), "token a+b");
		const ports = executorPorts(x.internal, async () => "internal-key-a");
		assert.deepEqual(await ports.effects(new Date(T0 - 86_400_000).toISOString() as never, new Date(T0).toISOString() as never), []);
		assert.deepEqual(await ports.dispatch({ fixes: [], merges: [], exceptions: [], archives: [], sandboxed: false }), { started: [], running: false });
		assert.deepEqual(await ports.versions(), []);
		const anyone = await fetch(`${x.internal}/effects`, { method: "POST", body: "{}" });
		assert.equal(anyone.status, 401);
	} finally {
		await x.stop();
	}
	assert.equal(c.timers, 0, "stop clears every timer");
	await assert.rejects(fetch(x.url), "the public host is closed");
});

test("L121: the bank feed's port reads the checking account with the vault's feed token, records each read first, sends nothing under an owner stop, and answers no_token without one", async () => {
	const ent = await entity();
	const TOKEN = "secret-token:mercury_sandbox_fixture";
	const bank = new FakeMercury(TOKEN);
	bank.add("txn-1", 500_00, "2026-12-01T15:00:00Z", "Example Owner");
	bank.add("txn-2", -4_20, null, "Pending Vendor");
	const path = vaultFile();
	const x = await startExecutor(envOf(ent, path), { clock: clock(), transports: { [MERCURY_SANDBOX_HOST]: bank } });
	const put = (secret: string) => {
		const rest = (JSON.parse(readFileSync(path, "utf8")) as FileEntry[]).filter((e) => e.ref !== BANK_FEED_TOKEN);
		writeFileSync(path, JSON.stringify([...rest, { connector: PROCESS_SCOPE, ref: BANK_FEED_TOKEN, environment: "development", secret }]));
	};
	const egress = async () => (await fetch(`${x.internal}/egress`, { method: "POST", headers: { authorization: "Bearer internal-key-a" }, body: "{}" })).json();
	const called = async () => (await s.admin.query("select payload ->> 'tool' as tool, payload ->> 'operation' as operation, business, connector from event e left join lateral (select e.payload ->> 'connector' as connector) c on true where entity = $1 and type = 'provider.called' order by seq", [ent])).rows;
	try {
		const ports = executorPorts(x.internal, async () => "internal-key-a");
		assert.deepEqual(await ports.bankFeed(), { ok: false, reason: "no_token" });
		assert.deepEqual([bank.received.length, await egress()], [0, SITES.map((x) => x.host)], "without a token nothing is sent and the bank's host is not on the egress list");
		put(TOKEN);
		assert.deepEqual(await ports.bankFeed(), { ok: true, bank: "mercury", balance_cents: 500_00, transactions: [{ id: "txn-1", posted_at: "2026-12-01T15:00:00.000Z", amount_cents: 500_00, description: "Example Owner" }] });
		assert.deepEqual(await egress(), [MERCURY_SANDBOX_HOST, ...SITES.map((x) => x.host)]);
		const read = (operation: string) => ({ tool: "mercury", operation, business: null, connector: null });
		assert.deepEqual(await called(), [read("accounts.list"), read("transactions.list"), read("accounts.list")], "each read is a provider.called row of the entity");
		// A live token never leaves a development vault, and an owner stop sends nothing.
		put("secret-token:mercury_production_fixture");
		await assert.rejects(ports.bankFeed(), (e: Error) => /treasury\/bank-feed-token is a live-mode key/.test(e.message) && !e.message.includes("mercury_production_fixture"));
		put(TOKEN);
		const [hold, owner] = [newId("hold"), newId("role")];
		await s.admin.query("insert into role (id, name) values ($1, 'owner')", [owner]);
		await s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by) values ($1, 'entity', $2, 'stop', $3)", [hold, ent, owner]);
		const before = bank.received.length;
		await assert.rejects(ports.bankFeed(), /an owner stop is in force/);
		assert.equal(bank.received.length, before);
		assert.equal((await called()).length, 3);
	} finally {
		await x.stop();
	}
});

test("a development executor whose own credential is tagged for production, or is a live-mode key, does not start (G-26)", async () => {
	const ent = await entity();
	const tagged = startExecutor(envOf(ent, vaultFile({ [INTERNAL_KEY]: { environment: "production" } })), { clock: clock() });
	await assert.rejects(tagged, (e: unknown) => e instanceof StartRefused && e.message.includes(INTERNAL_KEY) && !e.message.includes("internal-key-a"));
	const live = startExecutor(envOf(ent, vaultFile({ [UNSUBSCRIBE_KEY]: { secret: "sk_live_fixture" } })), { clock: clock() });
	await assert.rejects(live, (e: unknown) => e instanceof StartRefused && /live-mode key/.test(e.message) && !e.message.includes("sk_live_fixture"));
	await assert.rejects(startExecutor({ ...envOf(ent, vaultFile()), OFFICE_ENV: "staging" as never }, { clock: clock() }), StartRefused);
	// L141: the ventures' apps need the registry their images are built in and the identity that pulls them, each well formed.
	const ventures = (more: Partial<ExecutorEnv>) => startExecutor({ ...envOf(ent, vaultFile()), VENTURE_APPS: "00000000-0000-4000-8000-000000000001/rg-ventures", ...more }, { clock: clock() });
	const VENTURE_REGISTRY = "00000000-0000-4000-8000-000000000001/rg-ventures/officeventures";
	const VENTURE_PULL_IDENTITY = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/rg-ventures/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-ventures-pull";
	const refused = (why: RegExp) => (e: unknown) => e instanceof StartRefused && why.test(e.message);
	for (const half of [{}, { VENTURE_REGISTRY }, { VENTURE_PULL_IDENTITY }]) await assert.rejects(ventures(half), refused(/VENTURE_APPS needs VENTURE_REGISTRY and VENTURE_PULL_IDENTITY/));
	await assert.rejects(ventures({ VENTURE_REGISTRY: "officeventures.azurecr.io", VENTURE_PULL_IDENTITY }), refused(/VENTURE_REGISTRY is/));
	await assert.rejects(ventures({ VENTURE_REGISTRY, VENTURE_PULL_IDENTITY: "id-ventures-pull" }), refused(/VENTURE_PULL_IDENTITY is/));
});

test("a live connector whose credential is tagged for another environment stops the start (G-26)", async () => {
	const ent = await entity();
	const business = newId("business");
	const connector = newId("connector");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, ent]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector, business]);
	const path = vaultFile();
	const entries = JSON.parse((await import("node:fs")).readFileSync(path, "utf8")) as FileEntry[];
	for (const ref of ["stripe-restricted-key", "stripe-webhook-secret"]) entries.push({ connector, ref, environment: "production", secret: `fixture-${ref}` });
	writeFileSync(path, JSON.stringify(entries));
	await recoverable(ent);
	const adapters = () => new Map([["stripe", sandbox]]);
	await assert.rejects(startExecutor(envOf(ent, path), { clock: clock(), adapters }), (e: unknown) => e instanceof StartRefused && /stripe-restricted-key is tagged for production/.test(e.message));
	for (const e of entries) if (e.connector === connector) e.environment = "development";
	writeFileSync(path, JSON.stringify(entries));
	const x = await startExecutor(envOf(ent, path), { clock: clock(), adapters });
	await x.stop();
	assert.deepEqual(x.refused, [], "with its credentials tagged for development, the connector loads");
});

test("PR-17: the executor's public host takes a live Stripe connector's signed webhook, stores it once, and refuses a bad signature, a stale one and another connector", async () => {
	const ent = await entity();
	const business = newId("business");
	const connector = newId("connector");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, ent]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector, business]);
	// A second venture's Stripe connector, with its own webhook secret: each endpoint verifies with its own connector's.
	const [business2, connector2] = [newId("business"), newId("connector")];
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture B')", [business2, ent]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector2, business2]);
	const path = vaultFile();
	const secret = "webhook-signing-fixture-a";
	const secret2 = "webhook-signing-fixture-b";
	const entries = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
	entries.push({ connector, ref: "stripe-restricted-key", environment: "development", secret: "rk-fixture-a" }, { connector, ref: "stripe-webhook-secret", environment: "development", secret });
	entries.push({ connector: connector2, ref: "stripe-restricted-key", environment: "development", secret: "rk-fixture-b" }, { connector: connector2, ref: "stripe-webhook-secret", environment: "development", secret: secret2 });
	writeFileSync(path, JSON.stringify(entries));
	await recoverable(ent);
	const x = await startExecutor(envOf(ent, path), { clock: clock(), adapters: () => new Map([["stripe", sandbox]]) });
	const post = (d: { header: string; body: string }, to = connector) => fetch(`${x.url}/stripe/${to}`, { method: "POST", headers: { "stripe-signature": d.header, "content-type": "application/json" }, body: d.body }).then(async (r) => [r.status, r.headers.get("content-type") === "application/json" ? (((await r.json()) as { reason?: string }).reason ?? null) : await r.text()]);
	const stored = async () => Number((await s.admin.query("select count(*) as n from processor_event where connector = $1", [connector])).rows[0].n);
	try {
		const sale = new FakeStripe(secret, () => T0).pay(2900, "US", "ord_a");
		assert.deepEqual(await post(sale), [200, null], "a valid signature is stored");
		assert.equal(await stored(), 1);
		assert.deepEqual(await post(sale), [200, null], "a replayed delivery is answered");
		assert.equal(await stored(), 1, "and stores nothing twice");
		assert.deepEqual(await post(new FakeStripe("another-secret-a", () => T0).pay(2900, "US", "ord_b")), [400, "bad_signature"]);
		assert.deepEqual(await post(new FakeStripe(secret, () => T0 - 3_600_000).pay(2900, "US", "ord_c")), [400, "stale"], "a delivery past the signature's tolerance is refused");
		assert.deepEqual(await post(sale, newId("connector")), [404, "no_connector"]);
		assert.equal(await stored(), 1);
		// The second connector's endpoint takes a delivery signed with its own secret, and refuses one signed with the first's.
		assert.deepEqual(await post(new FakeStripe(secret2, () => T0).pay(2900, "US", "ord_d"), connector2), [200, null], "the second connector verifies with its own secret");
		assert.deepEqual(await post(new FakeStripe(secret, () => T0).pay(2900, "US", "ord_e"), connector2), [400, "bad_signature"]);
		assert.equal(Number((await s.admin.query("select count(*) as n from processor_event where connector = $1", [connector2])).rows[0].n), 1);
		// A live connector of another provider has no Stripe endpoint.
		const mail = newId("connector");
		await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [mail, business]);
		assert.deepEqual(await post(sale, mail), [404, "no_connector"], "a live connector that is not Stripe's");
		await s.admin.query("update connector set state = 'revoked' where id = $1", [mail]);
	} finally {
		await x.stop();
	}
});

// A13 (docs/spec/03-domain-model.md#connector-lifecycle): before it is live, a venture's Stripe connector serves only its
// launch tests, so the executor takes its webhook while the venture incubates. A preview names the venture's Container
// Apps connector from the moment its app step writes it approved.
test("A13: an incubating venture's approved or tested Stripe connector takes its signed webhook and an operating venture's does not, and a preview names an approved, tested or live Container Apps connector", async () => {
	const ent = await entity();
	const [incubating, operating] = [newId("business"), newId("business")];
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture C')", [incubating, ent]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture D', 'operating')", [operating, ent]);
	const [testing, done] = [newId("connector"), newId("connector")];
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'approved'), ($3, $4, 'stripe', 'tested')", [testing, incubating, done, operating]);
	const secret = "webhook-signing-fixture-c";
	const path = vaultFile();
	const entries = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
	for (const c of [testing, done]) entries.push({ connector: c, ref: "stripe-restricted-key", environment: "development", secret: "rk-fixture-c" }, { connector: c, ref: "stripe-webhook-secret", environment: "development", secret });
	writeFileSync(path, JSON.stringify(entries));
	await recoverable(ent);
	const x = await startExecutor(envOf(ent, path), { clock: clock(), adapters: () => new Map([["stripe", sandbox]]) });
	const post = (order: string, to: string) => {
		const d = new FakeStripe(secret, () => T0).pay(2900, "US", order);
		return fetch(`${x.url}/stripe/${to}`, { method: "POST", headers: { "stripe-signature": d.header, "content-type": "application/json" }, body: d.body }).then((r) => r.status);
	};
	const pool = new pg.Pool({ connectionString: execUrl, max: 1 });
	try {
		assert.equal(await post("ord_f", testing), 200, "an incubating venture's approved connector takes its launch test's sale");
		await s.admin.query("update connector set state = 'tested' where id = $1", [testing]);
		assert.equal(await post("ord_g", testing), 200, "and so does its tested one");
		assert.equal(await post("ord_h", done), 404, "an operating venture's connector that is not live serves nothing");
		await s.admin.query("update connector set state = 'proposed' where id = $1", [testing]);
		assert.equal(await post("ord_i", testing), 404, "nor does a proposed one");
		assert.equal(Number((await s.admin.query("select count(*) as n from processor_event where connector = any($1)", [[testing, done]])).rows[0].n), 2);
		const apps = previewConnector(pool, ent);
		const named: Record<string, string | null> = {};
		for (const state of ["proposed", "approved", "tested", "live", "revoked"]) {
			const [b, c] = [newId("business") as BusinessId, newId("connector")];
			await s.admin.query("insert into business (id, entity, name) values ($1, $2, $3)", [b, ent, `Apps ${state}`]);
			await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'azure-containerapps', $3)", [c, b, state]);
			named[state] = (await apps(b)) === c ? c : null;
		}
		assert.deepEqual(Object.keys(named).filter((k) => named[k] !== null), ["approved", "tested", "live"]);
	} finally {
		await pool.end();
		await x.stop();
	}
});

// B1 (docs/spec/10-research-and-ventures.md#capital-review): a sale's payer is the HMAC of its billing address under the
// entity's payer key, which the executor reads from its own vault scope. Without the key no sale would name a payer and no
// market test could count a customer, so the executor does not start (L165).
test("B1: the executor stores a sale's payer as the HMAC of its billing address under the payer key in its vault, and does not start without the key", async () => {
	const ent = await entity();
	const [business, connector] = [newId("business"), newId("connector")];
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture E')", [business, ent]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector, business]);
	const secret = "webhook-signing-fixture-e";
	const path = vaultFile();
	const held = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
	const entries = [...held, { connector, ref: "stripe-restricted-key", environment: "development", secret: "rk-fixture-e" }, { connector, ref: "stripe-webhook-secret", environment: "development", secret }] as FileEntry[];
	writeFileSync(path, JSON.stringify(entries));
	await recoverable(ent);
	const start = () => startExecutor(envOf(ent, path), { clock: clock(), adapters: () => new Map([["stripe", sandbox]]) });
	const x = await start();
	try {
		const d = new FakeStripe(secret, () => T0).pay(2900, "US", "ord_j", { email: " Buyer@Example.com " });
		const r = await fetch(`${x.url}/stripe/${connector}`, { method: "POST", headers: { "stripe-signature": d.header, "content-type": "application/json" }, body: d.body });
		assert.equal(r.status, 200);
	} finally {
		await x.stop();
	}
	const { rows } = await s.admin.query("select payer from processor_event where connector = $1 and type = 'charge.succeeded'", [connector]);
	assert.deepEqual(rows, [{ payer: createHmac("sha256", Buffer.from(PAYER, "utf8")).update("buyer@example.com", "utf8").digest("hex") }]);
	writeFileSync(path, JSON.stringify(entries.filter((e) => e.ref !== PAYER_KEY)));
	const started = await start().then(
		(y) => y.stop().then(() => "it started"),
		(e: unknown) => (e instanceof Error ? e.message : String(e)),
	);
	assert.match(started, /^executor: executor\/payer-key is not in executor's scope$/);
});

// The tool's provider.called row of the request that is leaving, read as the owner, or null when none committed.
const toolRow = async (r: Request) =>
	(await s.admin.query("select business, payload from event where type = 'provider.called' and payload ->> 'request_sha256' = $1", [requestDigest(r)])).rows[0] ?? null;

test("G-70: a company tool's call records its provider.called row only for a tool and operation that tool_operation lists, with no connector and no business", async () => {
	const ent = await entity();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Tool fixture')", [business, ent]);
	const pool = new pg.Pool({ connectionString: execUrl });
	try {
		const sent: { tool: unknown; operation: unknown }[] = [];
		const azure: Transport = { send: async (r) => void sent.push((await toolRow(r))?.payload) };
		const start = { operation: "vm.start", params: { subscription: "00000000-0000-4000-8000-00000000000a", group: "rg-office-tools", vm: "vm-gitlab" }, query: {}, body: null, key: null };
		const send = (tool: string) => direct(COMPUTE, azure, { credential: () => "arm-token-a", stopped: () => false, record: toolCalled({ pool, entity: ent, tool }) });
		await send("azure-compute")(start);
		assert.deepEqual(sent.map((p) => [p.tool, p.operation]), [["azure-compute", "vm.start"]], "a listed tool's call is recorded, then sent");
		await assert.rejects(send("azure-other")(start), (e: { code?: string }) => e.code === "22023", "a tool that tool_operation does not list is refused");
		assert.equal(sent.length, 1, "and its call is not sent");
		const append = (b: string | null, payload: object) =>
			pool.query("select (append_event($1, 'provider.called', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)).chain", [newId("event"), ent, b, { request_sha256: "0".repeat(64), ...payload }]);
		assert.equal((await append(null, { tool: "gitlab-releases", operation: "releases.list" })).rows[0].chain, "general");
		const refused: [string | null, object, string][] = [
			[business, { tool: "azure-compute", operation: "vm.start" }, "a tool row with a business"],
			[null, { tool: "azure-compute", operation: "vm.resize" }, "an operation the tool's list does not name"],
			[null, { tool: "azure-compute", operation: "VM.START" }, "another spelling of a listed operation"],
			[null, { tool: "gitlab", operation: "runners.create" }, "a GitLab write, which needs its capability"],
			[null, { tool: "azure-compute", operation: "vm.start", connector: newId("connector") }, "a tool row that also names an unknown connector"],
			[null, { operation: "vm.start" }, "a row that names neither a tool nor a connector"],
		];
		for (const [b, payload, why] of refused) await assert.rejects(append(b, payload), (e: { code?: string }) => e.code === "22023", why);
	} finally {
		await pool.end();
	}
	// Every listed operation is one its manifest names, and none is a write only a capability may make.
	const manifests: Record<string, string> = { azure: "./infra/subscription.json", "azure-compute": "./infra/compute.json", "azure-deployments": "./infra/deployments.json", "gitlab-releases": "./infra/releases.json", gitlab: "../connectors/gitlab/manifest.json", mercury: "../connectors/mercury/manifest.json", "azure-container-registry": "./deploy/registry.json" };
	// The web reader asks sites, not one provider, so its three calls are its own list (L143).
	const ops = async (provider: string) => [...Object.keys(JSON.parse((await import("node:fs")).readFileSync(new URL(manifests[provider] ?? "./missing.json", import.meta.url), "utf8")).operations), ...(provider === "azure-container-registry" ? BLOB_CALLS : [])];
	const listed = (await s.admin.query("select provider, operation from tool_operation")).rows as { provider: string; operation: string }[];
	for (const { provider, operation } of listed) assert.ok((provider === WEB ? [...WEB_CALLS] : await ops(provider)).includes(operation as never), `${provider} ${operation} is in its manifest`);
	assert.deepEqual(listed.filter((x) => x.provider === WEB).map((x) => x.operation).sort(), [...WEB_CALLS].sort());
	assert.equal((await s.admin.query("select from tool_operation t join capability_operation c on c.provider = t.provider and lower(c.operation) = lower(t.operation)")).rowCount, 0);
});

test("L143: control's /web/read keeps a research run's read, each request recorded first as the executor's own, counts it when it starts, and never changes it after", async () => {
	const [ent, role, task, run] = [await entity(), newId("role"), newId("task"), newId("agent_run")];
	await s.admin.query("insert into role (id, name) values ($1, 'worker')", [role]);
	await s.admin.query("insert into task_type (id, name, automation_level) values ($1, 'research.web_fixture', 'per_business') on conflict (name) do nothing", [newId("task_type")]);
	await s.admin.query("insert into task (id, task_type, owner_role, deadline) select $1, id, $2, now() + interval '1 day' from task_type where name = 'research.web_fixture'", [task, role]);
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{query}')", [run, task, role, ent, "a".repeat(64)]);
	const sent: string[] = [];
	const got = (type: string, body: string, status = 200): Got => ({ status, type, charset: "utf-8", location: null, body: Buffer.from(body), cut: false });
	const c = clock();
	const x = await startExecutor(envOf(ent, vaultFile()), { clock: c, webGet: async (url) => (sent.push(url.href), url.pathname === "/robots.txt" ? got("text/plain", "User-agent: *\nContent-Signal: ai-input=yes") : url.pathname === "/none" ? got("text/html", "", 404) : got("text/html", "<title>Fees</title><main>It costs $5.<a href=/b></a></main>")) });
	const called = async () => (await s.admin.query("select payload, business from event where entity = $1 and type = 'provider.called' order by seq", [ent])).rows.map((r) => [r.payload.tool, r.payload.operation, r.business]);
	const held = async (id: string) => (await s.admin.query("select * from web_read where id = $1", [id])).rows[0];
	try {
		const port = executorPorts(x.internal, async () => "internal-key-a");
		const ask = (over: Partial<WebCall> & object = {}) => port.web({ url: "https://docs.stripe.com/fees", task, run, access: { hosts: ["docs.stripe.com"], searches: [], reads: 2 }, ...over } as WebCall);
		const a = await ask();
		assert.ok(a.ok);
		const row = await held(a.read);
		assert.deepEqual([row.entity, row.task, row.run, row.host, row.url, row.source, row.final_url, row.title, row.body, row.links, row.truncated, row.refusal, row.at.getTime(), row.ended_at.getTime() >= T0], [ent, task, run, "docs.stripe.com", "https://docs.stripe.com/fees", null, "https://docs.stripe.com/fees", "Fees", "It costs $5.", ["https://docs.stripe.com/b"], false, null, T0, true]);
		assert.deepEqual([await called(), sent.length], [[["web", "robots.get", null], ["web", "page.get", null]], 2]);
		// The row stands before the site is asked and after it failed, and both count.
		const failed = await ask({ url: "https://docs.stripe.com/none" });
		assert.ok(failed.ok);
		assert.deepEqual([(await held(failed.read)).refusal, (await held(failed.read)).body], ["http_error", null]);
		const spent = await ask();
		assert.deepEqual([!spent.ok && spent.reason, sent.length], ["budget", 3]);
		await assert.rejects(s.admin.query("update web_read set body = 'other' where id = $1", [a.read]), /a read that ended never changes/);
		// A read is of an open run of the task it names.
		const other = newId("task");
		await s.admin.query("insert into task (id, task_type, owner_role, deadline) select $1, id, $2, now() + interval '1 day' from task_type where name = 'research.web_fixture'", [other, role]);
		await assert.rejects(ask({ task: other }), /is no open run of task/);
		await s.admin.query("update agent_run set finished_at = now() where id = $1", [run]);
		await assert.rejects(ask({ access: { hosts: ["docs.stripe.com"], searches: [], reads: 9 } }), /is no open run of task/);
		assert.equal(sent.length, 3, "and nothing left for either");
		// The site's own daily limit counts every task's reads of the last day.
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{query}')", [newId("agent_run"), other, role, ent, "b".repeat(64)]);
		const live = (await s.admin.query("select id from agent_run where task = $1", [other])).rows[0].id;
		await s.admin.query("insert into web_read (id, entity, task, run, at, host, url) select 'web_' || lpad(n::text, 26, '0'), $1, $2, $3, $4, 'docs.stripe.com', 'https://docs.stripe.com/' from generate_series(1, 198) n", [ent, other, live, new Date(T0 - 3_600_000)]);
		const over = await ask({ task: other, run: live, access: { hosts: ["docs.stripe.com"], searches: [], reads: 999 } });
		assert.equal(!over.ok && over.reason, "site_limit");
		await s.admin.query("delete from web_read where id like 'web_0000000%'");
		const [hold, owner] = [newId("hold"), newId("role")];
		await s.admin.query("insert into role (id, name) values ($1, 'owner')", [owner]);
		await s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by) values ($1, 'entity', $2, 'stop', $3)", [hold, ent, owner]);
		const stopped = await ask({ task: other, run: live });
		assert.deepEqual([!stopped.ok && stopped.reason, sent.length], ["stopped", 3]);
	} finally {
		await x.stop();
	}
});

test("L82 D1 a: control's /verify/account reads the company subscription under the executor's managed identity, each read recorded first as the executor's own call, and names the account only once one is enabled", async () => {
	const ent = await entity();
	const virtual = virtualClock(new Date().toISOString());
	const azure = new FakeAzure(virtual, "arm-token-a");
	const identity: typeof fetch = async () => new Response(JSON.stringify({ access_token: "arm-token-a", expires_on: String(Math.floor(Date.now() / 1000) + 3600) }), { status: 200, headers: { "content-type": "application/json" } });
	process.env.AZURE_CLIENT_ID = "00000000-0000-4000-8000-0000000000c1";
	process.env.IDENTITY_ENDPOINT = "http://identity.local/msi/token";
	const x = await startExecutor(envOf(ent, vaultFile()), { clock: { ...virtual, every: () => () => {} }, fetchFn: identity, transports: { "management.azure.com": azure } });
	try {
		const verify = () => executorPorts(x.internal, async () => "internal-key-a").verifyAccount({ provider: "azure", business: null, packet: {} });
		assert.deepEqual(await verify(), { ok: false, reason: "not_found" }, "a subscription list with none enabled names no account");
		azure.addSubscription("00000000-0000-4000-8000-0000000000a1", "Office company");
		assert.deepEqual(await verify(), { ok: true, account: { provider: "azure", id: "00000000-0000-4000-8000-0000000000a1", merchant: "Microsoft Azure" } });
		const rows = (await s.admin.query("select payload from event where entity = $1 and type = 'provider.called' order by seq", [ent])).rows;
		assert.deepEqual(rows.map((r) => [r.payload.tool, r.payload.operation, r.payload.connector ?? null]), [["azure", "account.read", null], ["azure", "account.read", null]]);
		assert.equal(azure.received.filter((r) => r.method === "GET" && r.path === "/subscriptions").length, 2, "each read is sent once, after its row");
	} finally {
		await x.stop();
		delete process.env.AZURE_CLIENT_ID;
		delete process.env.IDENTITY_ENDPOINT;
	}
});

test("G-70: the executor with the company GitLab records each tool call's provider.called row before it sends it", async () => {
	const ent = await entity();
	const path = vaultFile();
	const entries = JSON.parse((await import("node:fs")).readFileSync(path, "utf8")) as FileEntry[];
	entries.push({ connector: PROCESS_SCOPE, ref: GITLAB_AUTOMATION, environment: "development", secret: "glpat-automation-a" });
	writeFileSync(path, JSON.stringify(entries));
	// Each fake reads, as the request arrives, the row its call committed.
	const seen: { host: string; operation: unknown; tool: unknown; business: unknown }[] = [];
	const fake = (answer: (r: Request) => unknown): Transport => ({
		send: async (r) => {
			const row = await toolRow(r);
			seen.push({ host: r.host, operation: row?.payload.operation, tool: row?.payload.tool, business: row?.business });
			return answer(r);
		},
	});
	const transports = {
		"management.azure.com": fake(() => ({ statuses: [{ code: "ProvisioningState/succeeded" }, { code: "PowerState/running" }] })),
		"gitlab.office.internal": fake(() => ({ version: "17.6.0" })),
		"gitlab.com": fake(() => [{ tag_name: "v17.6.0", released_at: "2026-12-10T00:00:00.000Z" }]),
	};
	const identity: typeof fetch = async () => new Response(JSON.stringify({ access_token: "arm-token-a", expires_on: String(T0 / 1000 + 3600) }), { status: 200, headers: { "content-type": "application/json" } });
	process.env.AZURE_CLIENT_ID = "00000000-0000-4000-8000-0000000000c1";
	process.env.IDENTITY_ENDPOINT = "http://identity.local/msi/token";
	const vm = "/subscriptions/00000000-0000-4000-8000-00000000000a/resourceGroups/rg-office-tools/providers/Microsoft.Compute/virtualMachines/vm-gitlab";
	const x = await startExecutor({ ...envOf(ent, path), GITLAB_VM: vm, GITLAB_LOCATION: "eastus2" }, { clock: clock(), fetchFn: identity, transports });
	try {
		assert.deepEqual([x.refused, x.failed], [[], []]);
		assert.deepEqual(await executorPorts(x.internal, async () => "internal-key-a").versions(), []);
	} finally {
		await x.stop();
		delete process.env.AZURE_CLIENT_ID;
		delete process.env.IDENTITY_ENDPOINT;
	}
	assert.deepEqual(seen, [
		{ host: "gitlab.com", operation: "releases.list", tool: "gitlab-releases", business: null },
		{ host: "management.azure.com", operation: "vm.instance_view", tool: "azure-compute", business: null },
		{ host: "gitlab.office.internal", operation: "version.get", tool: "gitlab", business: null },
	]);
});

test("PR-17: the company's tools stop under an owner stop of their entity or of the portfolio, and not under a released stop or another entity's", async () => {
	const [ent, other] = [await entity(), await entity()];
	const owner = newId("role");
	await s.admin.query("insert into role values ($1, null, 'ceo')", [owner]);
	const pool = new pg.Pool({ connectionString: execUrl });
	const placed: string[] = [];
	const stop = async (scope: "entity" | "portfolio", ref: string | null, released: boolean) => {
		const id = newId("hold");
		placed.push(id);
		await s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by, released_at, released_by) values ($1, $2, $3, 'stop', 'owner', $4, $5)", [id, scope, ref, released ? new Date() : null, released ? owner : null]);
	};
	try {
		const stopped = toolsStopped({ pool, entity: ent });
		assert.equal(await stopped(), false, "no stop");
		await stop("entity", other, false);
		await stop("entity", ent, true);
		await stop("portfolio", null, true);
		assert.equal(await stopped(), false, "another entity's stop, and released stops of its own entity and of the portfolio");
		await stop("entity", ent, false);
		assert.equal(await stopped(), true, "its entity's stop");
		await stop("portfolio", null, false);
		assert.equal(await toolsStopped({ pool, entity: await entity() })(), true, "the portfolio's stop stops every entity's tools");
	} finally {
		// A portfolio stop would stop every later test's tools in this database.
		await s.admin.query("delete from hold where id = any($1)", [placed]);
		await pool.end();
	}
});

test("PR-17: the runner poll reads its ventures from the database: a business with a live runner connector is polled, and one without is not", async () => {
	const ent = await entity();
	const [polled, quiet] = [newId("business"), newId("business")];
	for (const b of [polled, quiet]) await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture R')", [b, ent]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'gitlab-runner', 'live')", [newId("connector"), polled]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'gitlab-runner', 'revoked')", [newId("connector"), quiet]);
	const path = vaultFile();
	const entries = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
	entries.push({ connector: PROCESS_SCOPE, ref: GITLAB_AUTOMATION, environment: "development", secret: "glpat-automation-a" });
	writeFileSync(path, JSON.stringify(entries));
	const sent: string[] = [];
	const transports = {
		"management.azure.com": { send: async (r: Request) => (sent.push(`${r.method} ${r.path}`), r.path.includes("/jobs/") ? { value: [] } : { statuses: [{ code: "ProvisioningState/succeeded" }, { code: "PowerState/running" }] }) },
		"gitlab.office.internal": { send: async (r: Request) => (sent.push(`${r.method} ${r.path}`), r.path.endsWith("/jobs") ? [] : r.path.includes("/projects/") ? { id: 77, visibility: "private" } : { version: "17.6.0" }) },
		"gitlab.com": { send: async () => [{ tag_name: "v17.6.0", released_at: "2026-12-10T00:00:00.000Z" }] },
	};
	const identity: typeof fetch = async () => new Response(JSON.stringify({ access_token: "arm-token-a", expires_on: String(T0 / 1000 + 3600) }), { status: 200, headers: { "content-type": "application/json" } });
	process.env.AZURE_CLIENT_ID = "00000000-0000-4000-8000-0000000000c1";
	process.env.IDENTITY_ENDPOINT = "http://identity.local/msi/token";
	const vm = "/subscriptions/00000000-0000-4000-8000-00000000000a/resourceGroups/rg-office-tools/providers/Microsoft.Compute/virtualMachines/vm-gitlab";
	const x = await startExecutor({ ...envOf(ent, path), GITLAB_VM: vm, GITLAB_LOCATION: "eastus2" }, { clock: clock(), fetchFn: identity, transports });
	try {
		const ports = executorPorts(x.internal, async () => "internal-key-a");
		await ports.versions();
		assert.deepEqual(await ports.dispatch({ fixes: [], merges: [], exceptions: [], archives: [], sandboxed: false }), { started: [], running: true });
	} finally {
		await x.stop();
		delete process.env.AZURE_CLIENT_ID;
		delete process.env.IDENTITY_ENDPOINT;
	}
	const of = (b: string) => sent.filter((l) => l.toLowerCase().includes(b.toLowerCase()) || l.includes(`/jobs/${runnerJob(b as BusinessId)}/`));
	assert.deepEqual(of(quiet), [], "a business whose runner connector is not live is not polled");
	// Its project, read once by its path; its pending and running CI jobs; its runner job's executions, beside the VM.
	const project = `GET /api/v4/projects/ventures%2F${polled.toLowerCase()}`;
	assert.deepEqual(of(polled).sort(), [project, `${project}/jobs`, `${project}/jobs`, `GET /subscriptions/00000000-0000-4000-8000-00000000000a/resourceGroups/rg-office-tools/providers/Microsoft.App/jobs/${runnerJob(polled as BusinessId)}/executions`].sort());
});

test("PR-17: a confirmation or unsubscribe link the executor serves reaches control's port with the key and returns control's page, and an answer control did not sign is refused", async () => {
	// Control's port: each forward it is asked, and its page, signed with the internal key while `sign` holds.
	const asked: { path: string; auth: string; body: { method: string; url: string } }[] = [];
	let sign = true;
	const control = createServer((req, res) => {
		void (async () => {
			let body = "";
			for await (const chunk of req) body += String(chunk);
			const path = req.url ?? "";
			asked.push({ path, auth: req.headers.authorization ?? "", body: JSON.parse(body) });
			const text = JSON.stringify({ status: 200, contentType: "text/html; charset=utf-8", body: `control's page for ${path}` });
			res.writeHead(200, { "content-type": "application/json", ...(sign ? { [MAC_HEADER]: macOf("internal-key-a", path, text) } : {}) }).end(text);
		})();
	});
	await new Promise<void>((resolve) => control.listen(0, resolve));
	const id = await entity();
	const x = await startExecutor({ ...envOf(id, vaultFile()), CONTROL_URL: `http://127.0.0.1:${(control.address() as AddressInfo).port}` }, { clock: clock() });
	const closed = await startExecutor(envOf(id, vaultFile()), { clock: clock() });
	try {
		const confirm = await fetch(`${x.url}/confirm/token-a`);
		assert.equal(confirm.status, 200);
		assert.equal(confirm.headers.get("content-type"), "text/html; charset=utf-8");
		assert.equal(await confirm.text(), "control's page for /confirm");
		const unsubscribe = await fetch(`${x.url}/unsubscribe/token-b`, { method: "POST" });
		assert.equal(await unsubscribe.text(), "control's page for /unsubscribe");
		assert.deepEqual(
			asked.map((a) => [a.path, a.auth, a.body.method, new URL(a.body.url, "https://hooks.invalid").pathname]),
			[
				["/confirm", "Bearer internal-key-a", "GET", "/confirm/token-a"],
				["/unsubscribe", "Bearer internal-key-a", "POST", "/unsubscribe/token-b"],
			],
		);
		sign = false;
		const refused = await fetch(`${x.url}/confirm/token-a`);
		assert.equal(refused.status, 500, "an answer control did not sign is not served");
		assert.doesNotMatch(await refused.text(), /control's page/);
		assert.equal((await fetch(`${closed.url}/confirm/token-a`)).status, 503, "without control's address the route stays closed");
	} finally {
		await Promise.all([x.stop(), closed.stop()]);
		await new Promise<void>((resolve) => control.close(() => resolve()));
	}
});

// lane M's signupEndpoint (packages/connectors/sendgrid/contact.ts) as frozen for batch 6: control's port runs it on
// what the host forwards. It is not on this branch's base yet, so control's side here is a double with its signature.
type SignupEndpoint = (pool: pg.Pool, req: { method: string; url: string; body: string }, at: Instant) => Promise<{ status: number; contentType: string; body: string }>;

test("A1: a venture's signup form the executor serves reaches control's signupEndpoint with its method, url and body and the key, and only a signed answer is served", async () => {
	const got: { auth: string; req: { method: string; url: string; body: string } }[] = [];
	const signupEndpoint: SignupEndpoint = async (_pool, req) => {
		const address = new URLSearchParams(req.body).get("email");
		return address ? { status: 200, contentType: "text/html; charset=utf-8", body: "you are signed up" } : { status: 400, contentType: "text/plain; charset=utf-8", body: "no address" };
	};
	let sign = true;
	const control = createServer((req, res) => {
		void (async () => {
			let text = "";
			for await (const chunk of req) text += String(chunk);
			const forwarded = JSON.parse(text) as { method: string; url: string; body: string };
			got.push({ auth: req.headers.authorization ?? "", req: forwarded });
			const page = req.url === "/signup" ? await signupEndpoint(s.control as unknown as pg.Pool, forwarded, "2026-12-17T09:00:00.000Z" as Instant) : { status: 404, contentType: "text/plain", body: "" };
			const answer = JSON.stringify(page);
			res.writeHead(200, { "content-type": "application/json", ...(sign ? { [MAC_HEADER]: macOf("internal-key-a", req.url ?? "", answer) } : {}) }).end(answer);
		})();
	});
	await new Promise<void>((resolve) => control.listen(0, resolve));
	const id = await entity();
	const x = await startExecutor({ ...envOf(id, vaultFile()), CONTROL_URL: `http://127.0.0.1:${(control.address() as AddressInfo).port}` }, { clock: clock() });
	const closed = await startExecutor(envOf(id, vaultFile()), { clock: clock() });
	const form = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "email=ada%40customers.example.com" };
	try {
		const r = await fetch(`${x.url}/signup/biz_01jaaaaaaaaaaaaaaaaaaaaaaa`, form);
		assert.deepEqual([r.status, r.headers.get("content-type"), await r.text()], [200, "text/html; charset=utf-8", "you are signed up"]);
		const bad = await fetch(`${x.url}/signup/biz_01jaaaaaaaaaaaaaaaaaaaaaaa`, { ...form, body: "name=ada" });
		assert.deepEqual([bad.status, await bad.text()], [400, "no address"], "control's page is served as control answered it");
		assert.deepEqual(
			got.map((g) => [g.auth, g.req.method, g.req.url, g.req.body]),
			[
				["Bearer internal-key-a", "POST", "/signup/biz_01jaaaaaaaaaaaaaaaaaaaaaaa", "email=ada%40customers.example.com"],
				["Bearer internal-key-a", "POST", "/signup/biz_01jaaaaaaaaaaaaaaaaaaaaaaa", "name=ada"],
			],
		);
		sign = false;
		const refused = await fetch(`${x.url}/signup/biz_01jaaaaaaaaaaaaaaaaaaaaaaa`, form);
		assert.equal(refused.status, 500, "an answer control did not sign is not served");
		assert.doesNotMatch(await refused.text(), /signed up/);
		assert.equal((await fetch(`${closed.url}/signup/biz_01jaaaaaaaaaaaaaaaaaaaaaaa`, form)).status, 503, "without control's address the route stays closed");
	} finally {
		await Promise.all([x.stop(), closed.stop()]);
		await new Promise<void>((resolve) => control.close(() => resolve()));
	}
});

// L61 B (docs/spec/08-connectors.md#launch-connectors): a customer's checkout posts to the executor's public host, which
// forwards it to control's /checkout with the URL the customer used, so control can name the processor's return pages.
// Control runs the gate and asks the internal /checkout to open the session, which opens a checkout and nothing else.
test("L61 B: a customer's checkout the executor serves reaches control's /checkout with its absolute url and the key, a signed 303 sends the customer to the processor's page, and the internal /checkout opens only a checkout", async () => {
	const ent = await entity();
	const business = newId("business");
	const connector = newId("connector");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture K')", [business, ent]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector, business]);
	const path = vaultFile();
	const entries = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
	entries.push({ connector, ref: "stripe-restricted-key", environment: "development", secret: "rk-fixture-k" }, { connector, ref: "stripe-webhook-secret", environment: "development", secret: "webhook-signing-fixture-k" });
	writeFileSync(path, JSON.stringify(entries));
	await recoverable(ent);
	const stripe = new FakeStripe("webhook-signing-fixture-k", () => T0);
	const sent: Request[] = [];
	const stripeApi: Transport = { send: (r) => (sent.push(r), stripe.send(r)) };
	const hosted = "https://checkout.stripe.com/c/pay/cs_test_k";
	const got: { path: string; auth: string; req: { method: string; url: string; body: string } }[] = [];
	let sign = true;
	const control = createServer((req, res) => {
		void (async () => {
			let text = "";
			for await (const chunk of req) text += String(chunk);
			got.push({ path: req.url ?? "", auth: req.headers.authorization ?? "", req: JSON.parse(text) });
			const answer = JSON.stringify({ status: 303, contentType: "text/plain; charset=utf-8", body: hosted, location: hosted });
			res.writeHead(200, { "content-type": "application/json", ...(sign ? { [MAC_HEADER]: macOf("internal-key-a", req.url ?? "", answer) } : {}) }).end(answer);
		})();
	});
	await new Promise<void>((resolve) => control.listen(0, resolve));
	const deps = { clock: clock(), adapters: () => new Map([["stripe", sandbox]]), transports: { "api.stripe.com": stripeApi } };
	const x = await startExecutor({ ...envOf(ent, path), CONTROL_URL: `http://127.0.0.1:${(control.address() as AddressInfo).port}` }, deps);
	const closed = await startExecutor(envOf(ent, path), { ...deps, clock: clock() });
	const form = { method: "POST", redirect: "manual" as const, headers: { "content-type": "application/x-www-form-urlencoded" }, body: "email=ada%40customers.example.com" };
	const called = async () => Number((await s.admin.query("select count(*) as n from event where type = 'provider.called' and payload ->> 'connector' = $1", [connector])).rows[0].n);
	try {
		const r = await fetch(`${x.url}/checkout/${business}`, form);
		assert.deepEqual([r.status, r.headers.get("location"), await r.text()], [303, hosted, hosted], "control's 303 is served with its Location");
		assert.deepEqual(
			got.map((g) => [g.path, g.auth, g.req.method, g.req.url, g.req.body]),
			[["/checkout", "Bearer internal-key-a", "POST", `https://hooks.example.com/checkout/${business}`, "email=ada%40customers.example.com"]],
			"the forward carries the URL on the public base, so control can name the return pages",
		);
		sign = false;
		const refused = await fetch(`${x.url}/checkout/${business}`, form);
		assert.equal(refused.status, 500, "an answer control did not sign is not served");
		assert.equal(refused.headers.get("location"), null);
		assert.equal((await fetch(`${closed.url}/checkout/${business}`, form)).status, 503, "without control's address the route stays closed");
		// The internal /checkout opens a hosted checkout through the connector and refuses every other operation of the
		// manifest unsent. Each call is well-formed for its operation, so the reads among them are calls the executor's
		// `call` sends: only the operation pin refuses them.
		const ports = executorPorts(x.internal, async () => "internal-key-a");
		const others = Object.entries(STRIPE.operations as Record<string, { effect: string; path: string }>).filter(([op]) => op !== "checkout");
		assert.ok(others.some(([, o]) => o.effect === "read"), "the manifest has reads the executor's call sends");
		for (const [operation, o] of others) {
			const params = Object.fromEntries([...o.path.matchAll(/\{(\w+)\}/g)].map(([, k]) => [k, `${k}_k`]));
			const call = { operation, params, query: {}, body: o.effect === "write" ? {} : null, key: o.effect === "write" ? `${operation}/k` : null };
			assert.deepEqual(await ports.checkout({ connector, call }), { ok: false, reason: "disallowed" }, `${operation} is not a checkout`);
		}
		assert.deepEqual([sent.length, await called()], [0, 0], "a refused operation reaches neither the trail nor the provider");
		const opened = await ports.checkout({ connector, call: checkoutCall({ order: "ord_k", name: "Fixture guide", amount_cents: 2900, success_url: "https://hooks.example.com/checkout/k/paid", cancel_url: "https://hooks.example.com/checkout/k/cancelled" }, "checkout/ord_k") });
		assert.equal(opened.ok, true, JSON.stringify(opened));
		assert.match(String((opened as { answer: { url: string } }).answer.url), /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
		assert.deepEqual([sent.map((q) => [q.method, q.path]), await called()], [[["POST", "/v1/checkout/sessions"]], 1]);
		const anyone = await fetch(`${x.internal}/checkout`, { method: "POST", body: JSON.stringify({ connector, call: { operation: "refunds", params: {}, query: {}, body: null, key: null } }) });
		assert.equal(anyone.status, 401, "the internal port needs the key");
	} finally {
		await Promise.all([x.stop(), closed.stop()]);
		await new Promise<void>((resolve) => control.close(() => resolve()));
	}
});

test("PR-17: with M365_TENANT the executor reads a business's mailbox's effects through Graph, its token minted from the client id and secret in its connector's vault scope, and without it Graph has no transport", async () => {
	const ent = await entity();
	const business = newId("business");
	const connector = newId("connector");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture M')", [business, ent]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [connector, business]);
	const path = vaultFile();
	const entries = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
	entries.push(...appEntries(connector, "a", "support@m.example.com"));
	writeFileSync(path, JSON.stringify(entries));
	// The fake Entra and Graph: every request sent, a token for any client secret, and an empty Sent Items page.
	const seen: { method: string; url: URL; auth: string; body: string }[] = [];
	const fetchFn = (async (input: string | URL | globalThis.Request, init?: RequestInit) => {
		const url = new URL(String(input));
		seen.push({ method: init?.method ?? "GET", url, auth: new Headers(init?.headers).get("authorization") ?? "", body: typeof init?.body === "string" ? init.body : "" });
		const answer = url.host === "login.microsoftonline.com" ? { token_type: "Bearer", expires_in: 3599, access_token: "tok-a" } : { value: [] };
		return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	// The repository manifest is for production; this one is for development, with the owner's recovery check done.
	const manifest = { environment: "development", account: { ...(M365.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } };
	const adapters: NonNullable<Parameters<typeof startExecutor>[1]["adapters"]> = (b) =>
		new Map([["m365-mail", withInboundWrites(m365Mail({ body: approvedBody(b.pool), footer: () => null, unsubscribe: b.unsubscribe, manifest, mailboxOf: b.mailboxOf }))]]);
	const env = envOf(ent, path);
	const x = await startExecutor({ ...env, M365_TENANT: "tenant-a" }, { clock: clock(), fetchFn, adapters });
	const bare = await startExecutor(env, { clock: clock(), fetchFn, adapters });
	const since = new Date(T0 - 86_400_000).toISOString() as never;
	const until = new Date(T0).toISOString() as never;
	try {
		assert.deepEqual(await executorPorts(x.internal, async () => "internal-key-a").effects(since, until), [{ connector, ok: true, effects: 0 }]);
		const [token, graph, ...rest] = seen;
		assert.deepEqual(rest, [], "one token and one Sent Items page");
		assert.equal(`${token?.method} ${token?.url.host}${token?.url.pathname}`, "POST login.microsoftonline.com/tenant-a/oauth2/v2.0/token");
		const form = new URLSearchParams(token?.body);
		assert.deepEqual([form.get("client_id"), form.get("client_secret"), form.get("grant_type")], ["client-a", "client-secret-a", "client_credentials"]);
		assert.equal(`${graph?.method} ${graph?.url.host}`, "GET graph.microsoft.com");
		assert.match(decodeURIComponent(graph?.url.pathname ?? ""), /support@m\.example\.com.*sentitems/i);
		assert.equal(graph?.auth, "Bearer tok-a");
		seen.length = 0;
		// routeByHost refuses a host with no transport as Disallowed.
		assert.deepEqual(await executorPorts(bare.internal, async () => "internal-key-a").effects(since, until), [{ connector, ok: false, reason: "disallowed" }]);
		assert.deepEqual(seen, [], "without the tenant and app id nothing is sent");
	} finally {
		await Promise.all([x.stop(), bare.stop()]);
	}
});

test("G-71: two scheduled effects reads a day apart, then a reconcile, list and judge a mail sent in the seconds between the two reads' last days", async () => {
	const ent = await entity();
	const business = newId("business");
	const connector = newId("connector");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture G')", [business, ent]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [connector, business]);
	const path = vaultFile();
	const entries = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
	entries.push(...appEntries(connector, "a", "support@m.example.com"));
	writeFileSync(path, JSON.stringify(entries));
	// Sent two seconds after the first read: before the start of a second read of only its last day.
	const sentAt = new Date(T0 + 2_000).toISOString();
	const fetchFn = (async (input: string | URL | globalThis.Request) => {
		const url = new URL(String(input));
		const f = /^sentDateTime ge (\S+) and sentDateTime lt (\S+)$/.exec(url.searchParams.get("$filter") ?? "");
		const value = f && Date.parse(String(f[1])) <= Date.parse(sentAt) && Date.parse(sentAt) < Date.parse(String(f[2])) ? [{ id: "msg-g", sentDateTime: sentAt }] : [];
		const answer = url.host === "login.microsoftonline.com" ? { token_type: "Bearer", expires_in: 3599, access_token: "tok-a" } : { value };
		return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	const manifest = { environment: "development", account: { ...(M365.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } };
	const adapters: NonNullable<Parameters<typeof startExecutor>[1]["adapters"]> = (b) =>
		new Map([["m365-mail", withInboundWrites(m365Mail({ body: approvedBody(b.pool), footer: () => null, unsubscribe: b.unsubscribe, manifest, mailboxOf: b.mailboxOf }))]]);
	let t = T0;
	const timers: { ms: number; f: () => void }[] = [];
	const c: MainClock = { now: () => t, sleep: async () => {}, every: (ms: number, f: () => void) => (timers.push({ ms, f }), () => undefined) };
	const x = await startExecutor({ ...envOf(ent, path), M365_TENANT: "tenant-a" }, { clock: c, fetchFn, adapters });
	const reads = async () => Number((await s.admin.query("select count(*) as n from event where entity = $1 and type = 'effects.read'", [ent])).rows[0].n);
	const fire = async (at: number, n: number) => {
		t = at;
		for (const k of timers) if (k.ms === 86_400_000) k.f();
		for (let i = 0; i < 200 && (await reads()) < n; i++) await new Promise((r) => setTimeout(r, 25));
		assert.equal(await reads(), n, `scheduled read ${n} was stored`);
	};
	try {
		assert.equal(timers.filter((k) => k.ms === 86_400_000).length, 1, "the read is scheduled once every audit.reconcile_interval_hours");
		await fire(T0, 1);
		// A day and five seconds on: each scheduled read starts when its timer fires.
		await fire(T0 + 86_400_000 + 5_000, 2);
	} finally {
		await x.stop();
	}
	const u = new URL(s.url);
	u.username = "office_audit";
	const audit = new pg.Pool({ connectionString: u.toString() });
	try {
		const out = (await auditRun("reconcile", { db: audit, store: {} as never, entity: ent, policy: { reconcile_interval_hours: 24 } as never, now: new Date(T0 + 86_400_000 + 60_000) })) as { type: string; connector?: string; ref?: string }[];
		assert.deepEqual(
			out.filter((e) => e.connector === connector).map((e) => [e.type, e.ref]),
			[["effect.unexplained", "message:msg-g"]],
			`the reconcile lists the mail and judges it, with no gap:\n${JSON.stringify(out)}`,
		);
	} finally {
		await audit.end();
	}
});

test("PR-17: control's rollback, mail subscriptions and isolation ports reach the executor's deployer and Graph, and each answers only what it ran", async () => {
	const ent = await entity();
	const business = newId("business");
	const connector = newId("connector");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture R')", [business, ent]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [connector, business]);
	// A subscription due within its renewal day, and one a week out.
	const due = newId("event");
	await s.admin.query("insert into mail_subscription values ($1, $2, 'support@r.example.com', 'inbox', $3, $4), ($5, $2, 'support@r.example.com', 'sentitems', $6, $4)", [due, connector, new Date(T0 + 3_600_000), "a".repeat(64), newId("event"), new Date(T0 + 6 * 86_400_000)]);
	const path = vaultFile();
	const entries = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
	entries.push(...appEntries(connector, "a", "support@r.example.com"), { connector: PROCESS_SCOPE, ref: "m365/scan-client-secret", environment: "development", secret: "scan-secret-a" });
	writeFileSync(path, JSON.stringify(entries));
	// Entra mints a token per client; Graph renews a subscription, lets the business's app read only its own mailbox, and
	// lists no application permission, group or role.
	const seen: { method: string; url: URL; auth: string; body: string }[] = [];
	const fetchFn = (async (input: string | URL | globalThis.Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const body = typeof init?.body === "string" ? init.body : "";
		seen.push({ method: init?.method ?? "GET", url, auth: new Headers(init?.headers).get("authorization") ?? "", body });
		const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
		if (url.host === "login.microsoftonline.com") return json(200, { token_type: "Bearer", expires_in: 3599, access_token: `tok-${new URLSearchParams(body).get("client_id")}` });
		if (url.pathname.includes("/subscriptions/")) return json(200, { id: due, expirationDateTime: new Date(T0 + 4 * 86_400_000).toISOString() });
		if (url.pathname.includes("/users/") && !decodeURIComponent(url.pathname).includes("support@r.example.com")) return json(403, { error: { code: "ErrorAccessDenied" } });
		return json(200, { value: [] });
	}) as typeof fetch;
	const manifest = { environment: "development", account: { ...(M365.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } };
	const adapters: NonNullable<Parameters<typeof startExecutor>[1]["adapters"]> = (b) =>
		new Map([["m365-mail", withInboundWrites(m365Mail({ body: approvedBody(b.pool), footer: () => null, unsubscribe: b.unsubscribe, manifest, mailboxOf: b.mailboxOf }))]]);
	const mail = { M365_TENANT: "tenant-a", M365_SCAN_CLIENT_ID: "scan-a", M365_DENY: ["support@other.example.com"], M365_OUTSIDE: ["owner@example.com"], M365_SCOPE_CHANGED_AT: new Date(T0 - 3 * 3_600_000).toISOString() };
	const x = await startExecutor({ ...envOf(ent, path), ...mail, CONTROL_URL: "http://127.0.0.1:9", VENTURE_APPS: "00000000-0000-4000-8000-000000000001/rg-ventures", VENTURE_REGISTRY: "00000000-0000-4000-8000-000000000001/rg-ventures/officeventures", VENTURE_PULL_IDENTITY: "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/rg-ventures/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-ventures-pull" }, { clock: clock(), fetchFn, adapters });
	const bare = await startExecutor(envOf(ent, path), { clock: clock(), fetchFn, adapters });
	const ports = executorPorts(x.internal, async () => "internal-key-a");
	const bares = executorPorts(bare.internal, async () => "internal-key-a");
	const at = new Date(T0).toISOString() as never;
	try {
		// The deployer looks the release up before it sends anything: one it never deployed is refused by name.
		await assert.rejects(ports.rollback({ business, release: "req_unknown", check: "checkout", at }), /no release req_unknown/);
		await assert.rejects(bares.rollback({ business, release: "req_unknown", check: "checkout", at }), /no deployer runs here/);
		assert.equal(seen.length, 0, "no rollback sent anything");
		assert.deepEqual(await ports.mailSubscriptions(at), { renewed: 1, created: 0 });
		assert.deepEqual(
			seen.filter((q) => q.url.host === "graph.microsoft.com").map((q) => `${q.method} ${q.url.pathname}`),
			[`PATCH /v1.0/subscriptions/${due}`],
			"only the subscription due was renewed",
		);
		assert.equal((await s.admin.query("select expires_at from mail_subscription where id = $1", [due])).rows[0].expires_at.getTime(), T0 + 4 * 86_400_000);
		seen.length = 0;
		const iso = await ports.mailIsolation(at);
		assert.equal(iso.mailbox, "support@r.example.com");
		const pass = Object.fromEntries(iso.checks.map((c) => [c.check, c.pass]));
		assert.equal(pass[`${connector}: graph: app reads support@r.example.com`], true);
		assert.equal(pass[`${connector}: graph: app is denied support@other.example.com`], true);
		assert.equal(pass[`${connector}: graph: app is denied owner@example.com`], true);
		assert.equal(iso.ok, iso.code === 0);
		const tokens = seen.filter((q) => q.url.host === "login.microsoftonline.com").map((q) => new URLSearchParams(q.body).get("client_secret"));
		assert.deepEqual(tokens, ["scan-secret-a", "client-secret-a"], "each app's token from its own vault secret");
		assert.ok(seen.filter((q) => q.url.pathname.includes("/users/")).every((q) => q.auth === "Bearer tok-client-a"), "the mailbox reads carry the business app's token");
		await assert.rejects(bares.mailIsolation(at), /the isolation test needs M365_TENANT/);
	} finally {
		await Promise.all([x.stop(), bare.stop()]);
	}
});

// A business's own mail app in its connector's vault scope (L61 D): its client secret and id, and its shared mailbox.
// The executor serves the apps in connector-id order, and two ids made in one millisecond have no fixed order, so these
// tests compare by connector, never by position (L69).
const byConnector = <T extends { connector: string }>(xs: readonly T[]): T[] => [...xs].sort((p, q) => (p.connector < q.connector ? -1 : p.connector > q.connector ? 1 : 0));

function appEntries(connector: string, app: string, mailbox: string): FileEntry[] {
	const e = (ref: string, secret: string): FileEntry => ({ connector, ref, environment: "development", secret });
	return [e("m365-mail/client-secret", `client-secret-${app}`), e("m365-mail/client-id", `client-${app}`), e("m365-mail/mailbox", mailbox)];
}

// Businesses of `ent`, each with its live m365-mail connector, and its own app and mailbox in the vault unless `bare`
// names it; the vault also holds the isolation test's scan app.
async function mailWorld(ent: LegalEntityId, names: readonly string[], bare: readonly string[] = []) {
	const path = vaultFile();
	const entries = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
	const apps: { business: BusinessId; connector: ConnectorId; mailbox: string; secret: string }[] = [];
	for (const n of names) {
		const business = newId("business") as BusinessId;
		const connector = newId("connector") as ConnectorId;
		await s.admin.query("insert into business (id, entity, name) values ($1, $2, $3)", [business, ent, `Fixture ${n}`]);
		await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [connector, business]);
		if (!bare.includes(n)) entries.push(...appEntries(connector, n, `support@${n}.example.com`));
		apps.push({ business, connector, mailbox: `support@${n}.example.com`, secret: `client-secret-${n}` });
	}
	entries.push({ connector: PROCESS_SCOPE, ref: "m365/scan-client-secret", environment: "development", secret: "scan-secret-a" });
	writeFileSync(path, JSON.stringify(entries));
	return { path, apps };
}

// The fake tenant: Entra mints `tok-<client id>` only for a client id with its own secret, and Graph serves each app's
// token only its own mailbox. An inbox page read answers empty, and the directory the scan reads holds Graph's own
// service principal with no permission, group or role. `scopes` overrides an app's mailboxes.
function tenant(scopes: Record<string, readonly string[]> = {}) {
	const tokens: string[] = [];
	const scope = new Map(["a", "b", "c"].map((n) => [`tok-client-${n}`, scopes[n] ?? [`support@${n}.example.com`]]));
	const graph = new FakeGraph(scope, () => T0);
	const entra: Transport = {
		send: async (r: Request) => {
			const id = String(r.body?.client_id);
			const own = id === "scan-a" ? "scan-secret-a" : id.replace(/^client-/, "client-secret-");
			if (r.body?.client_secret !== own) throw Object.assign(new Error("invalid_client"), { status: 401 });
			tokens.push(id);
			return { token_type: "Bearer", expires_in: 3599, access_token: `tok-${id}` };
		},
	};
	const inbox = /^\/v1\.0\/users\/([^/]+)\/mailFolders\/inbox\/messages$/;
	const host: Transport = {
		send: async (r: Request) => {
			const box = inbox.exec(r.path)?.[1];
			if (box !== undefined) {
				if ((scope.get(r.credential) ?? []).includes(decodeURIComponent(box))) return { value: [] };
				throw Object.assign(new Error("ErrorAccessDenied"), { status: 403, code: "ErrorAccessDenied" });
			}
			if (/^\/v1\.0\/(users|subscriptions)(\/|$)/.test(r.path)) return graph.send(r);
			return r.path === "/v1.0/servicePrincipals" && r.query.$filter === `appId eq '${GRAPH_APP_ID}'` ? { value: [{ id: "sp-graph", appRoles: [] }] } : { value: [] };
		},
	};
	return { tokens, graph, fetchFn: fakeFetch({ "login.microsoftonline.com": entra, "graph.microsoft.com": host }) };
}

const m365Adapters: NonNullable<Parameters<typeof startExecutor>[1]["adapters"]> = (b) =>
	new Map([["m365-mail", withInboundWrites(m365Mail({ body: approvedBody(b.pool), footer: () => null, unsubscribe: b.unsubscribe, manifest: { environment: "development", account: { ...(M365.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } }, mailboxOf: b.mailboxOf }))]]);

test("L61 D: each business's app comes from its own connector's vault scope: a request goes through the app whose secret it carries, a credential no app holds sends nothing, and a connector without its app is refused while the others load and serve", async () => {
	const ent = await entity();
	const { path, apps } = await mailWorld(ent, ["a", "b", "c"], ["c"]);
	const [a, b, c] = apps as [(typeof apps)[0], (typeof apps)[0], (typeof apps)[0]];
	const t = tenant();
	const pool = new pg.Pool({ connectionString: execUrl, max: 2 });
	const x = await startExecutor({ ...envOf(ent, path), M365_TENANT: "tenant-a" }, { clock: clock(), fetchFn: t.fetchFn, adapters: m365Adapters });
	try {
		const mail = mailApps({ pool, entity: ent, vault: fileVault(path, "development") });
		const loaded = await mail.load();
		assert.deepEqual(
			loaded.apps.map((p) => [p.connector, p.business, p.mailbox, p.clientId]),
			[
				[a.connector, a.business, a.mailbox, "client-a"],
				[b.connector, b.business, b.mailbox, "client-b"],
			],
		);
		assert.deepEqual(loaded.refused.map((r) => r.connector), [c.connector]);
		assert.match(loaded.refused[0]?.problems.join("; ") ?? "", /m365-mail\/client-secret/);
		// The executor's own load refuses the same connector, by reference and never by secret, and starts with the others.
		assert.deepEqual(x.refused.map((r) => r.connector), [c.connector]);
		assert.doesNotMatch(JSON.stringify(x.refused), /client-secret-[ab]/);
		const graph = mail.transport({ tenant: "tenant-a", now: () => T0, fetchFn: t.fetchFn });
		const read = (secret: string, box: string) => graph.send({ method: "GET", host: "graph.microsoft.com", path: `/v1.0/users/${box}/mailFolders/inbox/messages`, query: {}, body: null, key: null, credential: secret });
		assert.deepEqual(await read(b.secret, b.mailbox), { value: [] });
		assert.deepEqual(await read(a.secret, a.mailbox), { value: [] });
		assert.deepEqual(t.tokens, ["client-b", "client-a"], "each request minted only its own app's token");
		// Business A's credential naming B's mailbox goes through A's app, which B's scope denies.
		await assert.rejects(read(a.secret, b.mailbox), (e: unknown) => (e as { status?: unknown }).status === 403);
		await assert.rejects(read(c.secret, c.mailbox), NoResponse);
		assert.deepEqual(t.tokens, ["client-b", "client-a"], "a credential no served app holds mints nothing");
		// Each served connector's effects read goes through its own app, and the refused one is not served.
		const since = new Date(T0 - 86_400_000).toISOString() as never;
		const effects = await executorPorts(x.internal, async () => "internal-key-a").effects(since, new Date(T0).toISOString() as never);
		assert.deepEqual(
			byConnector(effects),
			byConnector([
				{ connector: a.connector, ok: true, effects: 0 },
				{ connector: b.connector, ok: true, effects: 0 },
				{ connector: c.connector, ok: false, reason: "no_connector" },
			]),
		);
		const sent = t.graph.calls.filter((r) => r.path.includes("sentitems")).map((r) => `${r.credential} ${decodeURIComponent(r.path.split("/")[3] ?? "")}`);
		assert.deepEqual(sent.sort(), [`tok-client-a ${a.mailbox}`, `tok-client-b ${b.mailbox}`]);
	} finally {
		await x.stop();
		await pool.end();
	}
});

test("L61 D: the executor subscribes to and receives each business's mail through its own app and mailbox, stored under that business's connector", async () => {
	const ent = await entity();
	const { path, apps } = await mailWorld(ent, ["a", "b"]);
	const [a, b] = apps as [(typeof apps)[0], (typeof apps)[0]];
	const t = tenant();
	const x = await startExecutor({ ...envOf(ent, path), M365_TENANT: "tenant-a" }, { clock: clock(), fetchFn: t.fetchFn, adapters: m365Adapters });
	try {
		assert.deepEqual(await executorPorts(x.internal, async () => "internal-key-a").mailSubscriptions(new Date(T0).toISOString() as never), { renewed: 0, created: 2 });
		const subs = t.graph.calls.filter((r) => r.method === "POST" && r.path === "/v1.0/subscriptions").map((r) => `${r.credential} ${String(r.body?.resource)}`);
		assert.deepEqual(subs.sort(), [`tok-client-a users/${a.mailbox}/mailFolders/inbox/messages`, `tok-client-b users/${b.mailbox}/mailFolders/inbox/messages`]);
		for (const [w, n] of [[a, 1], [b, 2]] as const) {
			t.graph.deliver(w.mailbox, { id: `msg-${n}`, internetMessageId: `<${n}@sender.example.net>`, from: `pat${n}@sender.example.net`, subject: "Where is my order?", body: "Hello", receivedDateTime: new Date(T0).toISOString() });
			for (const [subscriptionId, sub] of [...t.graph.subscriptions].filter(([, sub]) => sub.resource.includes(w.mailbox))) {
				const r = await fetch(`${x.url}/graph/notify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: [{ subscriptionId, clientState: sub.clientState, changeType: "created", resource: sub.resource }] }) });
				assert.equal(r.status, 202);
			}
		}
		const stored = async () => (await s.admin.query("select m.business, m.connector, m.mailbox, m.graph_id from mail_message m join business b on b.id = m.business where b.entity = $1 order by m.graph_id", [ent])).rows;
		for (let i = 0; i < 200 && (await stored()).length < 2; i++) await new Promise((r) => setTimeout(r, 25));
		assert.deepEqual(
			(await stored()).map((r) => [r.business, r.connector, r.mailbox, r.graph_id]),
			[
				[a.business, a.connector, a.mailbox, "msg-1"],
				[b.business, b.connector, b.mailbox, "msg-2"],
			],
		);
		const rounds = t.graph.calls.filter((r) => r.path.endsWith("/messages/delta")).map((r) => `${r.credential} ${decodeURIComponent(r.path.split("/")[3] ?? "")}`);
		assert.deepEqual([...new Set(rounds)].sort(), [`tok-client-a ${a.mailbox}`, `tok-client-b ${b.mailbox}`], "each delta round read its own mailbox with its own app");
	} finally {
		await x.stop();
	}
});

test("L61 D: the weekly isolation test runs once per business app, each denied every other business's mailbox, and one app that reads another's fails it", async () => {
	const ent = await entity();
	const { path, apps } = await mailWorld(ent, ["a", "b"]);
	const [a, b] = apps as [(typeof apps)[0], (typeof apps)[0]];
	const env = { ...envOf(ent, path), M365_TENANT: "tenant-a", M365_SCAN_CLIENT_ID: "scan-a", M365_OUTSIDE: ["owner@example.com"], M365_SCOPE_CHANGED_AT: new Date(T0 - 3 * 3_600_000).toISOString() };
	const at = new Date(T0).toISOString() as never;
	const good = tenant();
	const x = await startExecutor(env, { clock: clock(), fetchFn: good.fetchFn, adapters: m365Adapters });
	// Business B's app also reads A's mailbox, as a scope written wrong would let it.
	const leaky = tenant({ b: [b.mailbox, a.mailbox] });
	const y = await startExecutor(env, { clock: clock(), fetchFn: leaky.fetchFn, adapters: m365Adapters });
	try {
		const iso = await executorPorts(x.internal, async () => "internal-key-a").mailIsolation(at);
		assert.deepEqual(
			byConnector(iso.apps),
			byConnector([
				{ connector: a.connector, mailbox: a.mailbox, code: 0 },
				{ connector: b.connector, mailbox: b.mailbox, code: 0 },
			]),
		);
		assert.equal(iso.code, 0);
		const pass = Object.fromEntries(iso.checks.map((c) => [c.check, c.pass]));
		for (const [w, other] of [[a, b], [b, a]] as const) {
			assert.equal(pass[`${w.connector}: graph: app reads ${w.mailbox}`], true);
			assert.equal(pass[`${w.connector}: graph: app is denied ${other.mailbox}`], true, `${w.mailbox}'s app is tested against ${other.mailbox}`);
			assert.equal(pass[`${w.connector}: graph: app is denied owner@example.com`], true);
		}
		assert.deepEqual([good.tokens[0], ...good.tokens.slice(1).sort()], ["scan-a", "client-a", "client-b"], "one token per business app, each from its own client id and secret");
		const bad = await executorPorts(y.internal, async () => "internal-key-a").mailIsolation(at);
		assert.equal(bad.code, 1);
		assert.deepEqual(byConnector(bad.apps).map((p) => [p.connector, p.code]), byConnector([{ connector: a.connector, code: 0 }, { connector: b.connector, code: 1 }]).map((p) => [p.connector, p.code]));
		assert.deepEqual(bad.checks.filter((c) => c.pass === false).map((c) => c.check), [`${b.connector}: graph: app is denied ${a.mailbox}`]);
	} finally {
		await Promise.all([x.stop(), y.stop()]);
	}
});

test("L61 D: two connectors that name one app or one mailbox are both refused, and so is a mailbox that is not one address, while the others serve", async () => {
	const ent = await entity();
	const { path, apps } = await mailWorld(ent, ["a", "b", "c", "d"]);
	const [a, b, c, d] = apps as [(typeof apps)[0], (typeof apps)[0], (typeof apps)[0], (typeof apps)[0]];
	const entries = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
	const set = (connector: string, ref: string, secret: string) => Object.assign(entries.find((e) => e.connector === connector && e.ref === ref) as FileEntry, { secret });
	set(b.connector, "m365-mail/mailbox", a.mailbox);
	set(d.connector, "m365-mail/mailbox", "support@d.example.com, sales@d.example.com");
	writeFileSync(path, JSON.stringify(entries));
	const pool = new pg.Pool({ connectionString: execUrl, max: 2 });
	try {
		const mail = mailApps({ pool, entity: ent, vault: fileVault(path, "development") });
		let loaded = await mail.load();
		assert.deepEqual(loaded.apps.map((p) => p.connector), [c.connector]);
		const why = Object.fromEntries(loaded.refused.map((r) => [r.connector, r.problems.join("; ")]));
		assert.equal(why[a.connector], `its mailbox is also ${b.connector}'s`);
		assert.equal(why[b.connector], `its mailbox is also ${a.connector}'s`);
		assert.match(why[d.connector] ?? "", /m365-mail\/mailbox is not one mail address/);
		set(b.connector, "m365-mail/mailbox", b.mailbox);
		set(b.connector, "m365-mail/client-id", "client-c");
		writeFileSync(path, JSON.stringify(entries));
		loaded = await mail.load();
		assert.deepEqual(loaded.apps.map((p) => p.connector), [a.connector]);
		assert.deepEqual(loaded.refused.map((r) => [r.connector, r.problems.join("; ")]).filter(([x]) => x !== d.connector).sort(), [
			[b.connector, `its app is also ${c.connector}'s`],
			[c.connector, `its app is also ${b.connector}'s`],
		].sort());
		assert.doesNotMatch(JSON.stringify(loaded.refused), /client-secret-/);
		assert.equal(mail.mailboxOf(b.connector), null, "a refused connector's mailbox is not held");
	} finally {
		await pool.end();
	}
});

// The vault with the company GitLab's automation and library tokens, and a business of `ent` with its GM's task.
async function gitlabWorld(ent: LegalEntityId) {
	const path = vaultFile();
	const entries = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
	entries.push({ connector: PROCESS_SCOPE, ref: GITLAB_AUTOMATION, environment: "development", secret: "glpat-automation-a" });
	entries.push({ connector: PROCESS_SCOPE, ref: LIBRARY_SECRET, environment: "development", secret: "glpat-library-a" });
	writeFileSync(path, JSON.stringify(entries));
	const business = newId("business") as BusinessId;
	const gm = newId("role");
	const taskType = newId("task_type");
	const task = newId("task");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, ent]);
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [taskType]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, taskType, gm]);
	// control's ready request for an action and its capability, signed over the action's digest.
	const approved = async (a: ActionOf<"gitlab.create_project"> | ActionOf<"library.publish">) => {
		const request = newId("action_request") as ActionRequestId;
		const capability = newId("capability") as CapabilityId;
		await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'ready')", [request, task, gm, digestOf(a), a]);
		const issued = Date.now();
		const payload = { capability, request, digest: digestOf(a), kind: a.kind, entity: ent, business, reservation: null, nonce: randomBytes(16).toString("hex"), idempotency_key: request, issued_at: new Date(issued).toISOString() as Instant, expires_at: new Date(issued + 9 * 60_000).toISOString() as Instant };
		const signed = signCapability(payload, control.privateKey);
		await s.admin.query("insert into capability (id, action_request, nonce, issued_at, expires_at, payload, signature) values ($1, $2, $3, $4, $5, $6, $7)", [capability, request, payload.nonce, payload.issued_at, payload.expires_at, payload, signed.signature]);
		return { request, signed };
	};
	const events = async (request: string) => (await s.admin.query("select type, payload from event where payload ->> 'action_request' = $1 order by chain, seq", [request])).rows as { type: string; payload: Record<string, unknown> }[];
	return { path, business, approved, events };
}
// The wall clock, since a capability's claim is checked against the database's.
const wall: MainClock = { now: Date.now, sleep: async () => {}, every: () => () => {} };
const in1d = () => new Date(Date.now() + 86_400_000).toISOString() as Instant;

test("A14: control's /execute port runs an approved gitlab.create_project in GITLAB_VENTURES_GROUP and keeps its runner's token, and an executor without the group runs none", async () => {
	const ent = await entity();
	const { path, business, approved } = await gitlabWorld(ent);
	const gl = new FakeGitLab({ automationToken: "glpat-automation-a" });
	const a: ActionOf<"gitlab.create_project"> = { kind: "gitlab.create_project", entity: ent, business, expires_at: in1d(), project: business.toLowerCase(), exceptions: ["left-pad@1.3.0"] };
	const { request, signed } = await approved(a);
	const kept: [string, string][] = [];
	const x = await startExecutor(
		{ ...envOf(ent, path), GITLAB_VENTURES_GROUP: gl.group.id },
		{ clock: wall, transports: { "gitlab.office.internal": gl }, runnerTokens: async (b, t) => void kept.push([b, t]), runnerTokenHeld: async (b) => kept.some(([x]) => x === b) },
	);
	const bare = await startExecutor(envOf(ent, path), { clock: wall, transports: { "gitlab.office.internal": gl } });
	try {
		await assert.rejects(executorPorts(bare.internal, async () => "internal-key-a").execute(signed), /GITLAB_VENTURES_GROUP is unset/);
		const port = executorPorts(x.internal, async () => "internal-key-a");
		const made = (await port.execute(signed)) as unknown as { ok: boolean; project?: number };
		assert.ok(made.ok, JSON.stringify(made));
		const [project] = [...gl.projects.values()];
		assert.deepEqual([gl.projects.size, project?.id, project?.path, project?.visibility, project?.namespace], [1, made.project, business.toLowerCase(), "private", gl.group.id]);
		assert.deepEqual(kept, [[business, gl.runners[0]?.token]]);
		assert.equal(project?.variables?.get("OFFICE_LICENSE_EXCEPTIONS"), JSON.stringify(["left-pad@1.3.0"]));
		assert.equal((await s.admin.query("select count(*)::int as n from event where type = 'action.executed' and payload ->> 'action_request' = $1", [request])).rows[0].n, 1);
		// A replay through the port sends nothing.
		const sent = gl.received.length;
		assert.deepEqual(await port.execute(signed), { ok: false, reason: "already_claimed" });
		assert.equal(gl.received.length, sent);
		// L49: a second approved request converges on the same project, and the keeper's token stands for its runner.
		const again = await approved(a);
		assert.deepEqual(await port.execute(again.signed), { ok: true, project: made.project, runner: null });
		assert.deepEqual([gl.projects.size, gl.runners.length, kept.length], [1, 1, 1]);
	} finally {
		await Promise.all([x.stop(), bare.stop()]);
	}
});

test("L17: with KEY_VAULT_URL the executor keeps a new runner's token in Key Vault under its business's scope, with its managed identity, and no event or receipt holds it, and without it or any keeper a create_project is refused no_token_store", async () => {
	const ent = await entity();
	const { path, business, approved } = await gitlabWorld(ent);
	const gl = new FakeGitLab({ automationToken: "glpat-automation-a" });
	const a: ActionOf<"gitlab.create_project"> = { kind: "gitlab.create_project", entity: ent, business, expires_at: in1d(), project: business.toLowerCase(), exceptions: [] };
	// The fake Key Vault's Set Secret and Get Secret, behind the fake identity endpoint's token.
	const kv = new Map<string, { value: string; tags?: unknown }>();
	const asked: string[] = [];
	const fetchFn: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
		if (url.host === "identity.local") return json(200, { access_token: `kv-token-${url.searchParams.get("resource") === "https://vault.azure.net" ? "a" : "x"}`, expires_on: String(Math.floor(Date.now() / 1000) + 3600) });
		const name = /^\/secrets\/([^/]+)$/.exec(url.pathname)?.[1] ?? "";
		asked.push(`${init?.method ?? "GET"} ${url.host}${url.pathname}?${url.searchParams}`);
		if (new Headers(init?.headers).get("authorization") !== "Bearer kv-token-a") return json(401, { error: { code: "Unauthorized" } });
		if (init?.method === "PUT") kv.set(name, JSON.parse(String(init.body)));
		const s = kv.get(name);
		return s ? json(200, { ...s, id: `https://kv-a.vault.azure.net/secrets/${name}/1` }) : json(404, { error: { code: "SecretNotFound" } });
	};
	process.env.AZURE_CLIENT_ID = "00000000-0000-4000-8000-0000000000c1";
	process.env.IDENTITY_ENDPOINT = "http://identity.local/msi/token";
	const x = await startExecutor({ ...envOf(ent, path), GITLAB_VENTURES_GROUP: gl.group.id, KEY_VAULT_URL: "https://kv-a.vault.azure.net/" }, { clock: wall, fetchFn, transports: { "gitlab.office.internal": gl } });
	const bare = await startExecutor({ ...envOf(ent, path), GITLAB_VENTURES_GROUP: gl.group.id }, { clock: wall, fetchFn, transports: { "gitlab.office.internal": gl } });
	try {
		const first = await approved(a);
		assert.deepEqual(await executorPorts(bare.internal, async () => "internal-key-a").execute(first.signed), { ok: false, reason: "no_token_store" });
		assert.equal(gl.projects.size, 0, "an executor with no keeper sends nothing");
		const port = executorPorts(x.internal, async () => "internal-key-a");
		const second = await approved(a);
		const made = (await port.execute(second.signed)) as unknown as { ok: boolean; project?: number };
		assert.ok(made.ok, JSON.stringify(made));
		const token = gl.runners[0]?.token ?? "";
		const name = `${business.replace(/_/g, "-")}--gitlab-runner-token`;
		assert.deepEqual([...kv], [[name, { value: token, tags: { environment: "development" } }]]);
		const at = `kv-a.vault.azure.net/secrets/${name}?api-version=2025-07-01`;
		assert.deepEqual(asked, [`GET ${at}`, `PUT ${at}`]);
		const held = (await s.admin.query("select (select count(*)::int from event where payload::text like '%' || $1 || '%') + (select count(*)::int from receipt where result::text like '%' || $1 || '%') as n", [token])).rows[0].n;
		assert.equal(held, 0, "no event or receipt holds the runner's token");
		// L49: under a new approval Key Vault's token stands for the runner, so no second runner is made.
		const third = await approved(a);
		assert.deepEqual(await port.execute(third.signed), { ok: true, project: made.project, runner: null });
		assert.deepEqual([gl.runners.length, kv.size], [1, 1]);
	} finally {
		await Promise.all([x.stop(), bare.stop()]);
		delete process.env.AZURE_CLIENT_ID;
		delete process.env.IDENTITY_ENDPOINT;
	}
});

test("L67: control's /vault/absent port names each secret a connector's vault scope lacks, or holds only for another environment, and answers no value", async () => {
	const path = vaultFile();
	const x = await startExecutor(envOf(await entity(), path), { clock: clock() });
	try {
		const shop = "con_vault_a" as ConnectorId;
		const kept = JSON.parse(readFileSync(path, "utf8")) as FileEntry[];
		const held = { connector: shop, ref: "sendgrid/api-key", environment: "development", secret: "SG.fixture-held-a" };
		writeFileSync(path, JSON.stringify([...kept, held, { ...held, ref: "sendgrid/webhook-key", environment: "production" }, { ...held, connector: "con_other_a", ref: "sendgrid/sender" }]));
		const port = executorPorts(x.internal, async () => "internal-key-a");
		const names = ["sendgrid/api-key", "sendgrid/webhook-key", "sendgrid/sender"];
		assert.deepEqual(await port.vaultAbsent({ connector: shop, names }), { absent: ["sendgrid/webhook-key", "sendgrid/sender"] });
		assert.deepEqual(await port.vaultAbsent({ connector: shop, names: [] }), { absent: [] });
	} finally {
		await x.stop();
	}
});

test("L30: control's /sandbox/token port mints a project token on the venture's own project with the automation token, recorded before it is sent, and refuses another entity's business", async () => {
	const ent = await entity();
	const { path, business, approved } = await gitlabWorld(ent);
	const gl = new FakeGitLab({ automationToken: "glpat-automation-a" });
	const { signed } = await approved({ kind: "gitlab.create_project", entity: ent, business, expires_at: in1d(), project: business.toLowerCase(), exceptions: [] });
	const x = await startExecutor({ ...envOf(ent, path), GITLAB_VENTURES_GROUP: gl.group.id }, { clock: wall, transports: { "gitlab.office.internal": gl }, runnerTokens: async () => undefined });
	try {
		const port = executorPorts(x.internal, async () => "internal-key-a");
		assert.ok(((await port.execute(signed)) as unknown as { ok: boolean }).ok);
		const t = await port.sandboxToken({ business, task: "task_sandbox_a" });
		assert.ok(!("ok" in t), JSON.stringify(t));
		assert.equal(t.project, projectPath(business));
		const days = (Date.parse(`${t.expires_at}T00:00:00Z`) - Date.now()) / 86_400_000;
		assert.ok(days > 0 && days <= SANDBOX_TOKEN_DAYS, t.expires_at);
		// The token reaches the venture's project, and is the fake's own Developer token named for the task.
		assert.ok(gl.clone(t.value, projectPath(business)).get("main"));
		const called = (await s.admin.query("select payload from event where type = 'provider.called' and entity = $1 and payload ->> 'operation' = 'tokens.create'", [ent])).rows;
		assert.deepEqual(called.map((r) => r.payload.tool), ["gitlab"]);
		assert.ok(!JSON.stringify(called).includes(t.value), "the record names no token");
		await assert.rejects(port.sandboxToken({ business: newId("business") as BusinessId, task: "task_sandbox_b" }), /is no venture of/);
	} finally {
		await x.stop();
	}
});

test("L79: the mint for a venture with no GitLab project answers 409 no_project, and every other GitLab failure still answers 500", async () => {
	const ent = await entity();
	const { path, business } = await gitlabWorld(ent);
	const gl = new FakeGitLab({ automationToken: "glpat-automation-a" });
	const x = await startExecutor({ ...envOf(ent, path), GITLAB_VENTURES_GROUP: gl.group.id }, { clock: wall, transports: { "gitlab.office.internal": gl }, runnerTokens: async () => undefined });
	try {
		const port = executorPorts(x.internal, async () => "internal-key-a");
		// No gitlab.create_project ran for the business, so GitLab answers the mint 404.
		assert.deepEqual(await port.sandboxToken({ business, task: "task_sandbox_a" }), { ok: false, reason: "no_project" });
		const body = JSON.stringify({ business, task: "task_sandbox_a" });
		const raw = await fetch(`${x.internal}/sandbox/token`, { method: "POST", headers: { authorization: "Bearer internal-key-a", "content-type": "application/json" }, body });
		const text = await raw.text();
		assert.deepEqual([raw.status, JSON.parse(text)], [409, { code: "no_project" }]);
		assert.equal(raw.headers.get(MAC_HEADER), macOf("internal-key-a", "/sandbox/token", text), "the refusal is signed as every answer is");
		// GitLab not answering is no missing project.
		gl.reachable = () => false;
		await assert.rejects(port.sandboxToken({ business, task: "task_sandbox_b" }), /answered \/sandbox\/token with 500/);
	} finally {
		await x.stop();
	}
});

test("L45: with the company GitLab's VM deallocated, an approved gitlab.create_project and an approved library.publish each start it before their first GitLab call", async () => {
	const ent = await entity();
	const { path, business, approved } = await gitlabWorld(ent);
	const virtual = virtualClock(new Date().toISOString());
	const azure = new FakeAzure(virtual, "arm-token-a");
	const gl = new FakeGitLab({ automationToken: "glpat-automation-a", libraryToken: "glpat-library-a" });
	// GitLab answers only while its VM runs, and every GitLab call is logged beside the VM's power at that moment.
	const seen: string[] = [];
	gl.reachable = () => azure.runningSince("vm-gitlab") !== null;
	const gitlabSeen: Transport = { send: async (r) => (seen.push(`gitlab ${azure.power("vm-gitlab")}`), gl.send(r)) };
	const armSeen: Transport = { send: async (r) => (r.method === "POST" && seen.push(`arm ${r.path.split("/").pop()}`), azure.send(r)) };
	const starter = gl.libraryProject("site-starter", { "index.html": "<h1>{{business_name}}</h1>\n" });
	const project = await approved({ kind: "gitlab.create_project", entity: ent, business, expires_at: in1d(), project: business.toLowerCase(), exceptions: [] });
	const tag = await approved({ kind: "library.publish", entity: ent, business, expires_at: in1d(), item: newId("library_item"), version: "1.0.0", slug: "site-starter", commit: starter.commit } as ActionOf<"library.publish">);
	const identity: typeof fetch = async () => new Response(JSON.stringify({ access_token: "arm-token-a", expires_on: String(Math.floor(Date.now() / 1000) + 3600) }), { status: 200, headers: { "content-type": "application/json" } });
	process.env.AZURE_CLIENT_ID = "00000000-0000-4000-8000-0000000000c1";
	process.env.IDENTITY_ENDPOINT = "http://identity.local/msi/token";
	const vm = "/subscriptions/00000000-0000-4000-8000-00000000000a/resourceGroups/rg-office-tools/providers/Microsoft.Compute/virtualMachines/vm-gitlab";
	// A fresh executor for each act, with the VM deallocated at its start.
	const act = async <T>(body: (port: ReturnType<typeof executorPorts>) => Promise<T>): Promise<T> => {
		azure.addVm("vm-gitlab", "deallocated");
		const x = await startExecutor(
			{ ...envOf(ent, path), GITLAB_VM: vm, GITLAB_LOCATION: "eastus2", GITLAB_VENTURES_GROUP: gl.group.id },
			{ clock: { ...virtual, every: () => () => {} }, fetchFn: identity, transports: { "management.azure.com": armSeen, "gitlab.office.internal": gitlabSeen }, runnerTokens: async () => undefined },
		);
		try {
			return await body(executorPorts(x.internal, async () => "internal-key-a"));
		} finally {
			await x.stop();
		}
	};
	try {
		const made = (await act((port) => port.execute(project.signed))) as unknown as { ok: boolean };
		assert.ok(made.ok, JSON.stringify(made));
		assert.deepEqual([seen[0], seen.slice(1).every((l) => l === "gitlab running")], ["arm start", true], seen.join("; "));
		seen.length = 0;
		const out = await act((port) => port.libraryPublish(tag.signed));
		assert.ok(out.ok, JSON.stringify(out));
		assert.deepEqual([seen[0], seen.slice(1).every((l) => l === "gitlab running")], ["arm start", true], seen.join("; "));
	} finally {
		delete process.env.AZURE_CLIENT_ID;
		delete process.env.IDENTITY_ENDPOINT;
	}
});

test("L139: control's read of a library version starts the deallocated VM, reads at the version's commit, and a running sandboxed session keeps the VM past its idle minutes, with none it stops", async () => {
	const ent = await entity();
	const { path } = await gitlabWorld(ent);
	const virtual = virtualClock(new Date().toISOString());
	const azure = new FakeAzure(virtual, "arm-token-a");
	const gl = new FakeGitLab({ automationToken: "glpat-automation-a", libraryToken: "glpat-library-a" });
	gl.reachable = () => azure.runningSince("vm-gitlab") !== null;
	const files = { "index.html": "<h1>Hello</h1>\n", "package.json": '{ "name": "starter" }\n' };
	const starter = gl.libraryProject("site-starter", files);
	const identity: typeof fetch = async () => new Response(JSON.stringify({ access_token: "arm-token-a", expires_on: String(Math.floor(Date.now() / 1000) + 3600) }), { status: 200, headers: { "content-type": "application/json" } });
	process.env.AZURE_CLIENT_ID = "00000000-0000-4000-8000-0000000000c1";
	process.env.IDENTITY_ENDPOINT = "http://identity.local/msi/token";
	azure.addVm("vm-gitlab", "deallocated");
	// Only the VM's own minute is driven: it is the one tick that calls Azure here.
	const minutes: (() => unknown)[] = [];
	const vm = "/subscriptions/00000000-0000-4000-8000-00000000000a/resourceGroups/rg-office-tools/providers/Microsoft.Compute/virtualMachines/vm-gitlab";
	const x = await startExecutor(
		{ ...envOf(ent, path), GITLAB_VM: vm, GITLAB_LOCATION: "eastus2" },
		{ clock: { ...virtual, every: (ms: number, fn: () => unknown) => (ms === 60_000 && minutes.push(fn), () => {}) } as MainClock, fetchFn: identity, transports: { "management.azure.com": azure, "gitlab.office.internal": gl }, runnerTokens: async () => undefined },
	);
	const minute = async () => {
		virtual.advance(31 * 60_000);
		// The tick's own promise: a VM read before the stop is done would look held.
		await Promise.all(minutes.map((tick) => tick()));
		return azure.power("vm-gitlab");
	};
	try {
		const port = executorPorts(x.internal, async () => "internal-key-a");
		assert.equal(azure.power("vm-gitlab"), "deallocated");
		assert.deepEqual(await port.libraryFiles({ slug: "site-starter", commit: starter.commit, path: "*" }), { ok: true, files });
		assert.deepEqual(await port.libraryFiles({ slug: "site-starter", commit: starter.commit }), { ok: true, files: { "index.html": null, "package.json": null } });
		assert.deepEqual(await port.libraryFiles({ slug: "site-starter", commit: starter.commit, path: "none.txt" }), { ok: false, reason: "not_in_library" });
		await port.dispatch({ fixes: [], merges: [], exceptions: [], archives: [], sandboxed: true });
		assert.equal(await minute(), "running", "a session clones and pushes while it runs");
		await port.dispatch({ fixes: [], merges: [], exceptions: [], archives: [], sandboxed: false });
		assert.equal(await minute(), "deallocated", "with no session, idle means idle");
		// L140: an approved fix starts the VM for its merge and holds it until the merge has its outcome.
		const waiting = { fixes: [], merges: [{ business: newId("business"), review: "1" }], exceptions: [], archives: [], sandboxed: false };
		assert.equal((await port.dispatch(waiting)).running, false);
		for (let i = 0; i < 100 && azure.power("vm-gitlab") !== "running"; i++) await new Promise((r) => setTimeout(r, 50));
		assert.equal(await minute(), "running", "a merge waits");
		assert.equal((await port.dispatch(waiting)).running, true);
		await port.dispatch({ ...waiting, merges: [] });
		assert.equal(await minute(), "deallocated");
		// L147: and so does a closing venture's repository. The executor asks the database itself, which knows no such venture.
		const closing = { ...waiting, merges: [], archives: [newId("business")] };
		assert.equal((await port.dispatch(closing)).running, false);
		for (let i = 0; i < 100 && azure.power("vm-gitlab") !== "running"; i++) await new Promise((r) => setTimeout(r, 50));
		assert.equal(await minute(), "running", "an archive waits");
		await port.dispatch({ ...closing, archives: [] });
		assert.equal(await minute(), "deallocated");
	} finally {
		await x.stop();
		delete process.env.AZURE_CLIENT_ID;
		delete process.env.IDENTITY_ENDPOINT;
	}
});

test("B3: control's /library/publish port runs an approved library.publish once, its tag at the resolved commit and protected, each call recorded under the request, and refuses an action its capability did not sign", async () => {
	const ent = await entity();
	const { path, business, approved, events } = await gitlabWorld(ent);
	const gl = new FakeGitLab({ automationToken: "glpat-automation-a", libraryToken: "glpat-library-a" });
	const starter = gl.libraryProject("site-starter", { "index.html": "<h1>{{business_name}}</h1>\n" });
	const repo = gl.repos.get(starter.id)!;
	const a = { kind: "library.publish", entity: ent, business, expires_at: in1d(), item: newId("library_item"), version: "1.2.0", slug: "site-starter", commit: starter.commit } as ActionOf<"library.publish">;
	const { request, signed } = await approved(a);
	const forged = await approved({ ...a, version: "1.3.0" });
	await s.admin.query("update action_request set action = jsonb_set(action, '{commit}', to_jsonb($2::text)) where id = $1", [forged.request, "0".repeat(40)]);
	const x = await startExecutor(envOf(ent, path), { clock: wall, transports: { "gitlab.office.internal": gl } });
	try {
		const port = executorPorts(x.internal, async () => "internal-key-a");
		await assert.rejects(port.libraryPublish({ ...signed, payload: { ...signed.payload, kind: "deploy.release" } }), /no handler runs a deploy.release capability/);
		const before = gl.received.length;
		// A run of the forged action would reach GitLab, whose refusal comes back as the port's error.
		assert.deepEqual(await port.libraryPublish(forged.signed).catch((e: Error) => e.message), { ok: false, reason: "not_this_action" });
		assert.equal(gl.received.length, before, "an action its capability did not sign sends nothing");
		const out = await port.libraryPublish(signed);
		assert.ok(out.ok, JSON.stringify(out));
		assert.deepEqual([repo.tags.get("v1.2.0"), repo.protectedTags.get("v1.2.0"), repo.tags.has("v1.3.0")], [starter.commit, 0, false]);
		// Every call has its provider.called row under the request, the first with the claim, then the outcome.
		const ev = await events(request);
		const calls = ev.filter((e) => e.type === "provider.called");
		assert.equal(calls.length, gl.received.length - before);
		assert.deepEqual([calls[0]?.payload.capability, calls.slice(1).some((e) => "nonce" in e.payload)], [signed.payload.capability, false]);
		assert.deepEqual(ev.map((e) => e.type).slice(-1), ["action.executed"]);
		// A replay is refused at its claim and sends nothing.
		const sent = gl.received.length;
		assert.deepEqual(await port.libraryPublish(signed), { ok: false, reason: "already_claimed" });
		assert.equal(gl.received.length, sent);
	} finally {
		await x.stop();
	}
});

test("L49: a library.publish cut off by GitLab's 503 on its protection after its tag was made ends failed with its receipt, and a second approved request protects that tag with no second one", async () => {
	const ent = await entity();
	const { path, business, approved, events } = await gitlabWorld(ent);
	const gl = new FakeGitLab({ automationToken: "glpat-automation-a", libraryToken: "glpat-library-a" });
	const starter = gl.libraryProject("site-starter", { "index.html": "<h1>{{business_name}}</h1>\n" });
	const repo = gl.repos.get(starter.id)!;
	// GitLab answers the first protection 503, as an instance under load does.
	let outage = 1;
	const flaky: Transport = {
		send: async (r: Request) => {
			if (r.method === "POST" && r.path.endsWith("/protected_tags") && outage-- > 0) throw new GitLabError(503, "503 Service Unavailable");
			return gl.send(r);
		},
	};
	const a = { kind: "library.publish", entity: ent, business, expires_at: in1d(), item: newId("library_item"), version: "1.2.0", slug: "site-starter", commit: starter.commit } as ActionOf<"library.publish">;
	const first = await approved(a);
	const x = await startExecutor(envOf(ent, path), { clock: wall, transports: { "gitlab.office.internal": flaky } });
	try {
		const port = executorPorts(x.internal, async () => "internal-key-a");
		assert.deepEqual(await port.libraryPublish(first.signed), { ok: false, reason: "failed", detail: "gitlab: 503 503 Service Unavailable" });
		assert.deepEqual([repo.tags.get("v1.2.0"), repo.protectedTags.has("v1.2.0")], [starter.commit, false]);
		// The run ends with its receipt, so control's tick moves the request to failed.
		const ev = await events(first.request);
		assert.deepEqual([ev.at(-1)?.type, ev.at(-1)?.payload.trigger], ["action.executed", "no_effect_confirmed"]);
		const receipt = (await s.admin.query("select result from receipt where action_request = $1", [first.request])).rows.map((r) => r.result);
		assert.deepEqual(receipt.map((r) => [r.operation, r.answer, r.status, r.trigger]), [["library.publish", "refused", 503, "no_effect_confirmed"]]);
		// A replay of the same capability is still refused at its claim and sends nothing.
		const sent = gl.received.length;
		assert.deepEqual(await port.libraryPublish(first.signed), { ok: false, reason: "already_claimed" });
		assert.equal(gl.received.length, sent);
		// A new approval of the same version reads the tag the first run made, and protects it.
		const second = await approved(a);
		const out = await port.libraryPublish(second.signed);
		assert.ok(out.ok, JSON.stringify(out));
		assert.deepEqual([repo.tags.get("v1.2.0"), repo.protectedTags.get("v1.2.0"), repo.tags.size], [starter.commit, 0, 1]);
		const ops = (await events(second.request)).filter((e) => e.type === "provider.called").map((e) => e.payload.operation);
		assert.deepEqual(ops, ["library.tags.get", "library.protected_tags.get", "library.protected_tags.create"]);
	} finally {
		await x.stop();
	}
});
