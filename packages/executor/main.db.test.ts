// The executor process (build plan PR-17) against Postgres, with a file vault and fakes: it starts, answers Graph's
// validation request on the public host, serves control's port with its key, and stops cleanly. A development
// executor whose credential is tagged for another environment, or is a live-mode key, does not start (G-26).
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/executor/main.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "../db/db-test.ts";
import { type LegalEntityId, newId } from "../core/ids.ts";
import { type Scratch, scratch, vectors } from "../control/treasury/fixture.ts";
import { MANIFEST as STRIPE, Stripe } from "../connectors/processor/stripe.ts";
import { type ExecutorEnv, executorPorts, type MainClock, StartRefused, startExecutor } from "./main.ts";
import { CONTROL_KEY, INTERNAL_KEY, UNSUBSCRIBE_KEY } from "./main.ts";
import { type FileEntry, PROCESS_SCOPE } from "./vault.ts";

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

function vaultFile(entries: Partial<Record<string, Partial<FileEntry>>> = {}): string {
	const own = (ref: string, secret: string): FileEntry => ({ connector: PROCESS_SCOPE, ref, environment: "development", secret, ...entries[ref] });
	const path = join(mkdtempSync(join(tmpdir(), "executor-vault-")), "vault.json");
	writeFileSync(path, JSON.stringify([own(INTERNAL_KEY, "internal-key-a"), own(CONTROL_KEY, PUBLIC), own(UNSUBSCRIBE_KEY, "unsubscribe-key-a")]));
	return path;
}

async function entity(): Promise<LegalEntityId> {
	const id = newId("legal_entity") as LegalEntityId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [id]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), id, vectors.policy]);
	return id;
}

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
		assert.deepEqual(await ports.dispatch(), { started: [], running: false });
		assert.deepEqual(await ports.versions(), []);
		const anyone = await fetch(`${x.internal}/effects`, { method: "POST", body: "{}" });
		assert.equal(anyone.status, 401);
	} finally {
		await x.stop();
	}
	assert.equal(c.timers, 0, "stop clears every timer");
	await assert.rejects(fetch(x.url), "the public host is closed");
});

test("a development executor whose own credential is tagged for production, or is a live-mode key, does not start (G-26)", async () => {
	const ent = await entity();
	const tagged = startExecutor(envOf(ent, vaultFile({ [INTERNAL_KEY]: { environment: "production" } })), { clock: clock() });
	await assert.rejects(tagged, (e: unknown) => e instanceof StartRefused && e.message.includes(INTERNAL_KEY) && !e.message.includes("internal-key-a"));
	const live = startExecutor(envOf(ent, vaultFile({ [UNSUBSCRIBE_KEY]: { secret: "sk_live_fixture" } })), { clock: clock() });
	await assert.rejects(live, (e: unknown) => e instanceof StartRefused && /live-mode key/.test(e.message) && !e.message.includes("sk_live_fixture"));
	await assert.rejects(startExecutor({ ...envOf(ent, vaultFile()), OFFICE_ENV: "staging" as never }, { clock: clock() }), StartRefused);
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
	// The processor's adapter with the owner's recovery check done, so the executor reads its secrets.
	const verified = Object.assign(Object.create(new Stripe()) as Stripe, { manifest: { ...STRIPE, account: { ...(STRIPE.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } } });
	const adapters = () => new Map([["stripe", verified]]);
	await assert.rejects(startExecutor(envOf(ent, path), { clock: clock(), adapters }), (e: unknown) => e instanceof StartRefused && /stripe-restricted-key is tagged for production/.test(e.message));
	for (const e of entries) if (e.connector === connector) e.environment = "development";
	writeFileSync(path, JSON.stringify(entries));
	const x = await startExecutor(envOf(ent, path), { clock: clock(), adapters });
	await x.stop();
	assert.deepEqual(x.refused, [], "with its credentials tagged for development, the connector loads");
});
