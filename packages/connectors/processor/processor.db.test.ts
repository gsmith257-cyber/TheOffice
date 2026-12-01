// The processor connector against Postgres, the executor and the fake Stripe (build plan PR-10). Each run creates its
// own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/connectors/processor/processor.db.test.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import type { Action } from "@theoffice/core/authority/action.ts";
import { digestOf } from "@theoffice/core/authority/digest.ts";
import { type ActionRequestId, newId, type TaskId } from "@theoffice/core/ids.ts";
import type { Instant } from "@theoffice/core/treasury/keys.ts";
import { virtualClock } from "@theoffice/executor/fake.ts";
import pg from "pg";
import { importStatement } from "../../control/ledger/ledger.ts";
import { type OfferOf, postProcessorEvents, releaseHoldbacks } from "../../control/ledger/processor.ts";
import type { IsoDate, LineKey } from "../../control/ledger/statement.ts";
import { hoursAfter, type Scratch, scratch } from "../../control/treasury/fixture.ts";
import { FakeStripe, fee } from "./fake.ts";
import { MANIFEST } from "./stripe.ts";
import { processorWorld } from "./world.ts";

const launch = JSON.parse(readFileSync(new URL("../../../spec/treasury/policy.launch.json", import.meta.url), "utf8"));
const SECRET = "whsec_fixture";
const j = (...parts: string[]) => parts.join("");
const TEST_KEY = j("rk", "_test_", "fixture0000000000000000");
const DAY = 86_400_000;

let s: Scratch;
let execPool: pg.Pool;
before(async () => {
	s = await scratch("processor");
	const u = new URL(s.url);
	u.username = "office_executor";
	execPool = new pg.Pool({ connectionString: u.toString(), max: 4 });
});
// The ledger runs its transactions on one connection, as control does.
const clients: pg.PoolClient[] = [];
after(async () => {
	for (const c of clients) c.release();
	await execPool.end();
	await s.drop();
});

// Capabilities live a day ahead of the database clock, so clock_timestamp() never expires them. Sales and payouts
// happen in the past, so the bank statement that pays them out is no later than the database clock.
const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + DAY).toISOString() as Instant;
const T1 = hoursAfter(T0, 1);
const WEEK = hoursAfter(T0, 24 * 7);
const SALE_AT = Math.floor((Date.now() - 6 * DAY) / 1000) * 1000;
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
const REFUND_WINDOW_DAYS = 30;
const offerOf: OfferOf = () => ({ refund_window_days: REFUND_WINDOW_DAYS, delivered_at: null });
const iso = (ms: number) => new Date(ms).toISOString() as Instant;

// The shared world on the fake Stripe, whose sales happen in the past.
async function world() {
	const salesClock = { t: SALE_AT };
	const fake = new FakeStripe(SECRET, () => salesClock.t);
	const w = await processorWorld({ s, execPool, transport: fake, credential: TEST_KEY, webhookSecret: SECRET, now: () => Math.floor(salesClock.t / 1000), clock: virtualClock(new Date(Date.parse(T1) + 1000).toISOString()), at: T1, fundedAt: iso(SALE_AT - DAY), expires: WEEK });
	clients.push(w.db);
	return { ...w, fake, salesClock };
}

const line = (amount: number, postedOn: string, description = "STRIPE TRANSFER") => ({ key: randomBytes(32).toString("hex") as LineKey, postedOn: postedOn as IsoDate, amount: amount as never, description });

test("Result: a test-mode sale, a refund and a payout reach the ledger and reconcile at the bank, and each webhook posts once", async () => {
	const w = await world();
	const sale = w.fake.pay(4900, "US", "ord_1");
	assert.deepEqual(await w.deliver(sale), { status: 200, stored: true });
	assert.deepEqual(await w.deliver(sale), { status: 200, stored: false }, "a duplicated delivery stores nothing");
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf), { posted: 1 });
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf), { posted: 0 }, "a second run posts nothing");
	assert.deepEqual(await w.balances(), { "1100": 4900, "4000": -4900 });

	// A partial refund, to the original charge, through authority and the executor.
	const r = ok(await w.refundRequest(sale.charge, 1000));
	const out = ok(await w.ex.execute(r.cap));
	assert.equal(out.state, "succeeded");
	assert.deepEqual(w.fake.refunds.map((x) => [x.charge, x.amount, x.metadata.office_key]), [[sale.charge, 1000, r.request]]);
	const txn = (await s.admin.query("select provider, amount_cents::int as amount from external_transaction where provider_ref = $1", [w.fake.refunds[0]?.id])).rows;
	assert.deepEqual(txn, [{ provider: "stripe", amount: -1000 }]);
	const refunded = w.fake.refundedDelivery(sale.charge);
	await w.deliver(refunded);
	await w.deliver(refunded);
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf), { posted: 1 });

	// Stripe pays out the sale less its fee and the refund.
	w.salesClock.t += DAY;
	const p = w.fake.payout(2);
	assert.equal(p.amount, 4900 - fee(4900) - 1000);
	await w.deliver(p);
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf), { posted: 1 });
	const arrival = new Date(SALE_AT + 3 * DAY).toISOString().slice(0, 10);
	const before = (await w.t.snapshot(T0)).state.cleared;
	const imported = await importStatement(w.db, w.ctx, [line(p.amount, arrival)], new Date().toISOString() as Instant, { owner: w.role.controller, deadline: WEEK });
	assert.deepEqual(imported, { matched: 1, suspense: 0, duplicates: 0 });
	assert.deepEqual(await w.balances(), { "1000": p.amount, "1100": 0, "4000": -4900, "4900": 1000, "5100": fee(4900) }, "processor clearing holds nothing once the payout reaches the bank");
	assert.equal((await w.t.snapshot(T0)).state.cleared - before, p.amount, "the payout raised cleared cash");
	const entries = (await s.admin.query("select payload ->> 'processor_event' as e from event where entity = $1 and type = 'journal.posted' and payload ? 'processor_event'", [w.entity])).rows;
	assert.equal(entries.length, 3, "the sale, the refund and the payout's fees each posted once");
	assert.equal(new Set(entries.map((e) => e.e)).size, 3);
	assert.equal((await s.admin.query("select from statement_line where entity = $1 and payout = $2", [w.entity, p.payout])).rowCount, 1, "the bank line names the payout it matched");
	// A second line for the same payout finds it taken.
	assert.deepEqual(await importStatement(w.db, w.ctx, [line(p.amount, arrival, "STRIPE TRANSFER 2")], new Date().toISOString() as Instant, { owner: w.role.controller, deadline: WEEK }), { matched: 0, suspense: 1, duplicates: 0 });
});

test("Unit: a refund total delivered out of order posts what it adds once, and a refund above what is left is refused", async () => {
	const w = await world();
	const sale = w.fake.pay(4900);
	await w.deliver(sale);
	ok(await w.ex.execute(ok(await w.refundRequest(sale.charge, 500)).cap));
	const first = w.fake.refundedDelivery(sale.charge);
	ok(await w.ex.execute(ok(await w.refundRequest(sale.charge, 500)).cap));
	const second = w.fake.refundedDelivery(sale.charge);
	await w.deliver(second);
	await w.deliver(first);
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf), { posted: 3 });
	assert.deepEqual(await w.balances(), { "1100": 3900, "4000": -4900, "4900": 1000 });
	assert.equal(reason(await w.refundRequest(sale.charge, 3901)), "refund_above_charge");
	assert.equal(w.fake.refunds.length, 2);
});

test("Unit: a refund naming any destination but the original charge is refused before the provider call", async () => {
	const w = await world();
	const sale = w.fake.pay(4900);
	await w.deliver(sale);
	const other = await world();
	const elsewhere = other.fake.pay(4900);
	await other.deliver(elsewhere);
	assert.equal(reason(await w.refundRequest("ch_unknown1", 100)), "unknown_charge");
	assert.equal(reason(await w.refundRequest(elsewhere.charge, 100)), "unknown_charge", "another business's charge is no charge of this one");
	assert.equal(reason(await w.a.submit({ requester: w.role.compliance, task: newId("task") as TaskId, draft: { kind: "refund", entity: w.entity, business: w.business, charge: sale.charge, amount_cents: 100, destination: "acct_1", expires_at: WEEK }, at: T1 })), "invalid_draft");
	// A stored action whose destination is not the charge it names, approved and with a capability: the adapter refuses
	// it, so no provider.called row is written and no request reaches Stripe.
	const good = ok(await w.refundRequest(sale.charge, 100));
	const stored = (await s.admin.query("select q.task, q.requester, q.action from action_request q where q.id = $1", [good.request])).rows[0];
	for (const tamper of [{ original_charge: elsewhere.charge }, { origin: "customer_balance" }]) {
		const action = { ...stored.action, ...tamper } as Action;
		const id = newId("action_request") as ActionRequestId;
		await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'ready')", [id, stored.task, stored.requester, digestOf(action), action]);
		await s.admin.query("insert into approval_hop (action_request, hop, approvers, reason) select $1, hop, approvers, reason from approval_hop where action_request = $2", [id, good.request]);
		await s.admin.query("insert into decision (id, action_request, requester, digest, approver, outcome, decided_at, expires_at, policy_version) values ($1, $2, $3, $4, $5, 'approved', $6, $7, $8)", [newId("decision"), id, stored.requester, digestOf(action), good.approver, T1, WEEK, w.ctx.policyVersion]);
		const cap = ok(await w.a.issue({ request: id, at: T1 }));
		const sent = w.fake.received.length;
		assert.equal(reason(await w.ex.execute(cap)), "disallowed", JSON.stringify(tamper));
		assert.equal(w.fake.received.length, sent);
		assert.equal((await s.admin.query("select from event where type = 'provider.called' and payload ->> 'action_request' = $1", [id])).rowCount, 0);
	}
	assert.equal(w.fake.refunds.length, 0);
});

test("Unit: a sale opens a refund holdback at refund_window_share_bps, then a dispute holdback at dispute_share_bps plus the fee, each released on its date", async () => {
	const w = await world();
	const sale = w.fake.pay(4900);
	await w.deliver(sale);
	await postProcessorEvents(w.db, w.ctx, offerOf);
	const refundCloses = iso(SALE_AT + REFUND_WINDOW_DAYS * DAY);
	// Expected amounts from the launch policy and the manifest's fee: 100% of 4,900, then 10% of 4,900 plus 1,500.
	const refundHold = (4900 * launch.holdbacks.refund_window_share_bps) / 10_000;
	const disputeHold = (4900 * launch.holdbacks.dispute_share_bps) / 10_000 + (MANIFEST.disputes as { fee_cents: number }).fee_cents;
	assert.deepEqual([refundHold, disputeHold], [4900, 1990]);
	const held = async () => [...(await w.t.snapshot(T0)).state.obligations.values()].reduce((x, y) => x + y, 0);
	assert.deepEqual((await w.obligations()).map((o) => [o.kind, o.amount, o.releases_at.toISOString(), o.closed_at]), [["refund", refundHold, refundCloses, null]]);
	assert.equal(await held(), refundHold);
	assert.deepEqual(await releaseHoldbacks(w.db, w.ctx, iso(Date.parse(refundCloses) - 1000), offerOf), { released: 0 }, "nothing releases a second early");
	assert.deepEqual(await releaseHoldbacks(w.db, w.ctx, refundCloses, offerOf), { released: 1 });
	assert.deepEqual(await releaseHoldbacks(w.db, w.ctx, refundCloses, offerOf), { released: 0 });
	// The dispute window runs dispute_days from the sale; it opens when the refund window closes, so the two never stack.
	const dispute = iso(SALE_AT + launch.holdbacks.dispute_days * DAY);
	assert.deepEqual((await w.obligations()).map((o) => [o.kind, o.amount, o.releases_at.toISOString(), o.closed_at?.toISOString() ?? null]), [
		["refund", refundHold, refundCloses, refundCloses],
		["dispute", disputeHold, dispute, null],
	]);
	assert.equal(await held(), disputeHold);
	assert.deepEqual(await releaseHoldbacks(w.db, w.ctx, dispute, offerOf), { released: 1 });
	assert.equal(await held(), 0);
});

test("G-51: a sale billed outside the checkout countries opens a case, and its refund goes to the original charge", async () => {
	const w = await world();
	const sale = w.fake.pay(4900, "CA");
	await w.deliver(sale);
	await postProcessorEvents(w.db, w.ctx, offerOf);
	const cases = (await s.admin.query("select e.payload from event e where e.entity = $1 and e.type = 'case.opened'", [w.entity])).rows.map((r) => r.payload);
	assert.equal(cases.length, 1);
	assert.deepEqual([cases[0].charge, cases[0].country, cases[0].refund], [sale.charge, "CA", "original_charge"]);
	assert.equal((await s.admin.query("select state from compliance_case where id = $1", [cases[0].case])).rows[0]?.state, "open");
	ok(await w.ex.execute(ok(await w.refundRequest(sale.charge, 4900)).cap));
	assert.deepEqual(w.fake.refunds.map((r) => [r.charge, r.amount]), [[sale.charge, 4900]]);
	const us = w.fake.pay(4900, "US");
	await w.deliver(us);
	await postProcessorEvents(w.db, w.ctx, offerOf);
	assert.equal((await s.admin.query("select from event where entity = $1 and type = 'case.opened'", [w.entity])).rowCount, 1, "a US sale opens no case");
});

test("Unit: a payout whose sales the ledger never posted, or that carries an unexplained item, goes to suspense", async () => {
	const w = await world();
	const sale = w.fake.pay(4900);
	w.fake.txns.push({ id: "txn_adjust1", object: "balance_transaction", type: "adjustment", amount: -50, fee: 0, net: -50, source: "adj_1", payout: null });
	w.salesClock.t += DAY;
	const p = w.fake.payout(2);
	await w.deliver(sale);
	await w.deliver(p);
	await postProcessorEvents(w.db, w.ctx, offerOf);
	const arrival = new Date(SALE_AT + 3 * DAY).toISOString().slice(0, 10);
	assert.deepEqual(await importStatement(w.db, w.ctx, [line(p.amount, arrival)], new Date().toISOString() as Instant, { owner: w.role.controller, deadline: WEEK }), { matched: 0, suspense: 1, duplicates: 0 });
	// A payout whose amount is not its sales less their fees and refunds explains nothing either.
	const v = await world();
	const sold = v.fake.pay(4900);
	await v.deliver(sold);
	v.salesClock.t += DAY;
	const q = v.fake.payout(2);
	const body = JSON.parse(q.body);
	await v.deliver(v.fake.delivery("payout.paid", { ...body.data.object, amount: q.amount + 100 }));
	await postProcessorEvents(v.db, v.ctx, offerOf);
	assert.deepEqual(await importStatement(v.db, v.ctx, [line(q.amount + 100, arrival)], new Date().toISOString() as Instant, { owner: v.role.controller, deadline: WEEK }), { matched: 0, suspense: 1, duplicates: 0 });
});

test("Unit: a webhook with a bad signature, a stale one and a live-mode one store nothing", async () => {
	const w = await world();
	const sale = w.fake.pay(4900);
	assert.deepEqual(await w.deliver({ header: sale.header, body: sale.body.replace("4900", "9900") }), { status: 400, stored: false, reason: "bad_signature" });
	w.salesClock.t += 301_000;
	assert.deepEqual(await w.deliver(sale), { status: 400, stored: false, reason: "stale" });
	const live = w.fake.delivery("charge.succeeded", { id: "ch_live1", amount: 4900, currency: "usd" });
	const flipped = live.body.replace('"livemode":false', '"livemode":true');
	assert.deepEqual(await w.deliver({ header: `t=${Math.floor(w.salesClock.t / 1000)},v1=${(await import("./webhook.ts")).signature(SECRET, Math.floor(w.salesClock.t / 1000), flipped)}`, body: flipped }), { status: 400, stored: false, reason: "live_mode" });
	assert.equal((await s.admin.query("select from processor_event where connector = $1", [w.connector])).rowCount, 0);
});
