// L42: control's minute dispatch sends an approved refund to the executor process's /execute, which runs it through the
// executor's core, against Postgres and the fake Stripe. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/connectors/processor/dispatch.db.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { virtualClock } from "@theoffice/executor/fake.ts";
import type { Instant } from "@theoffice/core/treasury/keys.ts";
import pg from "pg";
import { releaseDispatch } from "../../control/delivery/release.ts";
import { postProcessorEvents } from "../../control/ledger/processor.ts";
import { close, hoursAfter, type Scratch, scratch } from "../../control/treasury/fixture.ts";
import { after, before, test } from "../../db/db-test.ts";
import { CONTROL_KEY, executorPorts, INTERNAL_KEY, type MainClock, PAYER_KEY, startExecutor, UNSUBSCRIBE_KEY } from "../../executor/main.ts";
import { type FileEntry, PROCESS_SCOPE } from "../../executor/vault.ts";
import { FakeStripe } from "./fake.ts";
import { MANIFEST, PARSED, Stripe } from "./stripe.ts";
import { processorWorld } from "./world.ts";

const SECRET = "whsec_fixture";
const j = (...parts: string[]) => parts.join("");
const TEST_KEY = j("rk", "_test_", "fixture0000000000000000");
const DAY = 86_400_000;

let s: Scratch;
let execPool: pg.Pool;
let execUrl: string;
before(async () => {
	s = await scratch("dispatch");
	const u = new URL(s.url);
	u.username = "office_executor";
	execUrl = u.toString();
	execPool = new pg.Pool({ connectionString: execUrl, max: 4 });
});
after(async () => {
	await close(execPool);
	await s.drop();
});

// Capabilities live a day ahead of the database clock, so clock_timestamp() never expires them.
const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + DAY).toISOString() as Instant;
const T1 = hoursAfter(T0, 1);
const WEEK = hoursAfter(T0, 24 * 7);
const SALE_AT = Math.floor((Date.now() - 6 * DAY) / 1000) * 1000;
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));

test("L42: control's dispatch takes an approved refund through reserve, which holds no treasury money since the sale's holdback earmarks it, and the executor's /execute refunds the original charge through its core once", async () => {
	const salesClock = { t: SALE_AT };
	const fake = new FakeStripe(SECRET, () => salesClock.t);
	const w = await processorWorld({ s, execPool, transport: fake, credential: TEST_KEY, webhookSecret: SECRET, now: () => Math.floor(salesClock.t / 1000), clock: virtualClock(new Date(Date.parse(T1) + 1000).toISOString()), at: T1, fundedAt: new Date(SALE_AT - DAY).toISOString() as Instant, expires: WEEK });
	try {
		const sale = fake.pay(4900, "US", "ord_1");
		await w.deliver(sale);
		assert.deepEqual(await postProcessorEvents(w.db, w.ctx, () => ({ refund_window_days: 30, delivered_at: null }), PARSED.disputes!.window_days), { posted: 1 });
		const holdback = async () => (await s.admin.query("select o.amount_cents::int as amount from holdback h join obligation o on o.id = h.obligation where o.entity = $1 and h.kind = 'refund' and o.closed_at is null", [w.entity])).rows;
		assert.deepEqual(await holdback(), [{ amount: 4900 }], "the sale's refund holdback earmarks the money a refund pays");

		// Submitted by compliance and approved by the routed approver; nothing reserves or issues it but the dispatch.
		const sub = ok(await w.a.submit({ requester: w.role.compliance, task: w.task, draft: { kind: "refund", entity: w.entity, business: w.business, charge: sale.charge, amount_cents: 1000, expires_at: WEEK }, at: T1 }));
		ok(await w.a.decide({ request: sub.request, approver: w.role[sub.approvers[0] ?? "gm"], outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));

		// The executor process, with its own keys and the connector's key in its vault.
		const vault = join(mkdtempSync(join(tmpdir(), "dispatch-vault-")), "vault.json");
		const entry = (connector: string, ref: string, secret: string): FileEntry => ({ connector, ref, environment: "development", secret });
		const pem = w.controlKey.export({ type: "spki", format: "pem" }).toString();
		writeFileSync(vault, JSON.stringify([entry(PROCESS_SCOPE, INTERNAL_KEY, "internal-key-a"), entry(PROCESS_SCOPE, CONTROL_KEY, pem), entry(PROCESS_SCOPE, UNSUBSCRIBE_KEY, "unsubscribe-key-a"), entry(PROCESS_SCOPE, PAYER_KEY, "payer-key-a"), entry(w.connector, "stripe-restricted-key", TEST_KEY), entry(w.connector, "stripe-webhook-secret", SECRET)]));
		const verified = { ...MANIFEST, environment: "development", account: { ...(MANIFEST.account as object), owner_recoverable_verified_at: "2026-11-30T00:00:00.000Z" } };
		const clock: MainClock = { now: () => Date.parse(T1) + 1000, sleep: async () => {}, every: () => () => {} };
		const x = await startExecutor(
			{ OFFICE_ENV: "development", DATABASE_URL: execUrl, ENTITY: w.entity, VAULT: vault, HOST_PORT: 0, INTERNAL_PORT: 0, PUBLIC_BASE: "https://hooks.example.com" },
			{ clock, transports: { "api.stripe.com": fake }, adapters: () => new Map([["stripe", Object.assign(new Stripe(), { manifest: verified })]]) },
		);
		try {
			const port = executorPorts(x.internal, async () => "internal-key-a");
			const dispatch = releaseDispatch({ pool: s.control, entity: w.entity, authority: w.a, execute: (c) => port.execute(c), publish: async () => assert.fail("no library version is approved here") });
			const before = (await w.t.snapshot(T1)).state;
			const sent = await dispatch(T1);
			assert.deepEqual(
				sent.map((d) => [d.request, d.kind, (d.outcome as { ok: boolean; value?: { state: string } }).value?.state]),
				[[sub.request, "refund", "succeeded"]],
				JSON.stringify(sent),
			);
			assert.deepEqual(fake.refunds.map((r) => [r.charge, r.amount, r.metadata.office_key]), [[sale.charge, 1000, sub.request]], "the executor refunded the original charge, keyed by the request");
			assert.equal((await s.admin.query("select from reservation where action_request = $1", [sub.request])).rowCount, 0, "a refund reserves no treasury money");
			assert.deepEqual((await w.t.snapshot(T1)).state, before, "treasury's state is as it was before the dispatch");
			const events = (await s.admin.query("select type, payload ->> 'trigger' as trigger from event where payload ->> 'action_request' = $1 order by chain, seq", [sub.request])).rows.map((e) => (e.trigger ? `${e.type} ${e.trigger}` : e.type));
			const at = (t: string) => events.indexOf(t);
			assert.ok(at("action.transitioned reserved") >= 0 && at("action.transitioned reserved") < at("capability.issued") && at("capability.issued") < at("provider.called") && at("provider.called") < at("action.executed effect_confirmed"), events.join(", "));
			assert.deepEqual(await dispatch(T1), [], "a second minute finds nothing left to send");
			assert.equal(fake.refunds.length, 1);
		} finally {
			await x.stop();
		}
	} finally {
		w.db.release();
	}
});
