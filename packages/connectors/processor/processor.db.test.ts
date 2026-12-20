// The processor connector against Postgres, the executor and the fake Stripe (build plan PR-10). Each run creates its
// own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/connectors/processor/processor.db.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { after, afterEach, before, test } from "../../db/db-test.ts";
import { promisify } from "node:util";
import type { Action } from "@theoffice/core/authority/action.ts";
import { digestOf } from "@theoffice/core/authority/digest.ts";
import { parseManifest } from "@theoffice/core/connector/manifest.ts";
import { type ActionRequestId, type ConnectorId, type HoldId, newId, type TaskId } from "@theoffice/core/ids.ts";
import type { Instant } from "@theoffice/core/treasury/keys.ts";
import { type Call, NoResponse, requestFor, type Transport } from "@theoffice/executor/connector.ts";
import { virtualClock } from "@theoffice/executor/fake.ts";
import pg from "pg";
import { importStatement } from "../../control/ledger/ledger.ts";
import { type OfferOf, postProcessorEvents, releaseHoldbacks } from "../../control/ledger/processor.ts";
import type { IsoDate, LineKey } from "../../control/ledger/statement.ts";
import { close, hoursAfter, type Scratch, scratch } from "../../control/treasury/fixture.ts";
import { FakeStripe, fee } from "./fake.ts";
import { backfill, CheckoutRefused, openCheckout, receive } from "./receive.ts";
import { MANIFEST, PARSED, Stripe } from "./stripe.ts";
import { fileURLToPath } from "node:url";
import { MAIL_FREE_WRITES } from "../../executor/entry.ts";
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
// The ledger runs its transactions on one connection, as control does. Each test's worlds give theirs back when it
// ends, so the control pool never runs out however many tests there are.
const clients: pg.PoolClient[] = [];
afterEach(() => {
	for (const c of clients.splice(0)) c.release();
});
after(async () => {
	await close(execPool);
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
// The manifest's dispute window, which G-14 holds the policy's dispute_days to.
const WINDOW = PARSED.disputes!.window_days;
const iso = (ms: number) => new Date(ms).toISOString() as Instant;

// The shared world on the fake Stripe, whose sales happen in the past. A test may put a transport in front of it.
async function world(wrap: (fake: FakeStripe) => Transport = (fake) => fake) {
	const salesClock = { t: SALE_AT };
	const fake = new FakeStripe(SECRET, () => salesClock.t);
	const clock = virtualClock(new Date(Date.parse(T1) + 1000).toISOString());
	const w = await processorWorld({ s, execPool, transport: wrap(fake), credential: TEST_KEY, webhookSecret: SECRET, now: () => Math.floor(salesClock.t / 1000), clock, at: T1, fundedAt: iso(SALE_AT - DAY), expires: WEEK });
	clients.push(w.db);
	return { ...w, fake, salesClock, clock };
}

const line = (amount: number, postedOn: string, description = "STRIPE TRANSFER") => ({ key: randomBytes(32).toString("hex") as LineKey, postedOn: postedOn as IsoDate, amount: amount as never, description });

test("Result: a test-mode sale, a refund and a payout reach the ledger and reconcile at the bank, and each webhook posts once", async () => {
	const w = await world();
	const sale = w.fake.pay(4900, "US", "ord_1");
	assert.deepEqual(await w.deliver(sale), { status: 200, stored: true });
	assert.deepEqual(await w.deliver(sale), { status: 200, stored: false }, "a duplicated delivery stores nothing");
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW), { posted: 1 });
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW), { posted: 0 }, "a second run posts nothing");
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
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW), { posted: 1 });

	// Stripe pays out the sale less its fee and the refund.
	w.salesClock.t += DAY;
	const p = w.fake.payout(2);
	assert.equal(p.amount, 4900 - fee(4900) - 1000);
	await w.deliver(p);
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW), { posted: 1 });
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
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW), { posted: 3 });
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
	await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW);
	const refundCloses = iso(SALE_AT + REFUND_WINDOW_DAYS * DAY);
	// Expected amounts from the launch policy and the manifest's fee: 100% of 4,900, then 10% of 4,900 plus 1,500.
	const refundHold = (4900 * launch.holdbacks.refund_window_share_bps) / 10_000;
	const disputeHold = (4900 * launch.holdbacks.dispute_share_bps) / 10_000 + (MANIFEST.disputes as { fee_cents: number }).fee_cents;
	assert.deepEqual([refundHold, disputeHold], [4900, 3490]);
	const held = async () => [...(await w.t.snapshot(T0)).state.obligations.values()].reduce((x, y) => x + y, 0);
	assert.deepEqual((await w.obligations()).map((o) => [o.kind, o.amount, o.releases_at.toISOString(), o.closed_at]), [["refund", refundHold, refundCloses, null]]);
	assert.equal(await held(), refundHold);
	assert.deepEqual(await releaseHoldbacks(w.db, w.ctx, iso(Date.parse(refundCloses) - 1000), offerOf, WINDOW), { released: 0 }, "nothing releases a second early");
	assert.deepEqual(await releaseHoldbacks(w.db, w.ctx, refundCloses, offerOf, WINDOW), { released: 1 });
	assert.deepEqual(await releaseHoldbacks(w.db, w.ctx, refundCloses, offerOf, WINDOW), { released: 0 });
	// The dispute window runs dispute_days from the sale; it opens when the refund window closes, so the two never stack.
	const dispute = iso(SALE_AT + launch.holdbacks.dispute_days * DAY);
	assert.deepEqual((await w.obligations()).map((o) => [o.kind, o.amount, o.releases_at.toISOString(), o.closed_at?.toISOString() ?? null]), [
		["refund", refundHold, refundCloses, refundCloses],
		["dispute", disputeHold, dispute, null],
	]);
	assert.equal(await held(), disputeHold);
	assert.deepEqual(await releaseHoldbacks(w.db, w.ctx, dispute, offerOf, WINDOW), { released: 1 });
	assert.equal(await held(), 0);
});

test("G-51: a sale billed outside the checkout countries opens a case, and its refund goes to the original charge", async () => {
	const w = await world();
	const sale = w.fake.pay(4900, "CA");
	await w.deliver(sale);
	await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW);
	const cases = (await s.admin.query("select e.payload from event e where e.entity = $1 and e.type = 'case.opened'", [w.entity])).rows.map((r) => r.payload);
	assert.equal(cases.length, 1);
	assert.deepEqual([cases[0].charge, cases[0].country, cases[0].refund], [sale.charge, "CA", "original_charge"]);
	assert.equal((await s.admin.query("select state from compliance_case where id = $1", [cases[0].case])).rows[0]?.state, "open");
	ok(await w.ex.execute(ok(await w.refundRequest(sale.charge, 4900)).cap));
	assert.deepEqual(w.fake.refunds.map((r) => [r.charge, r.amount]), [[sale.charge, 4900]]);
	const us = w.fake.pay(4900, "US");
	await w.deliver(us);
	await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW);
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
	await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW);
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
	await postProcessorEvents(v.db, v.ctx, offerOf, WINDOW);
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


// Billing pause (docs/spec/07-security.md#the-owner-stop): the calls the fake received, the triggers the executor
// recorded, and whether every call had its provider.called row.
async function pauseTrail(w: Awaited<ReturnType<typeof world>>, request: ActionRequestId) {
	const triggers = (await s.admin.query("select payload ->> 'trigger' as t from event where type in ('action.executed', 'action.ambiguous') and payload ->> 'action_request' = $1 order by seq", [request])).rows.map((r) => r.t);
	const called = Number((await s.admin.query("select count(*) from event where type = 'provider.called' and payload ->> 'action_request' = $1", [request])).rows[0].count);
	const sent = (await s.admin.query("select result ->> 'answer' as answer, result ->> 'call' as call, (result ->> 'sent_at')::timestamptz as at from receipt where action_request = $1", [request])).rows.map((r) => ({ answer: String(r.answer), call: r.call as string | null, at: (r.at as Date).getTime() }));
	return { triggers, called, sent, posts: w.fake.received.filter((r) => r.method === "POST").map((r) => r.path) };
}
const LANDING_MS = (MANIFEST.retry as { max_landing_seconds: number }).max_landing_seconds * 1000;
// G-16: after a lost answer, no call is sent until that call can no longer land.
const waitedOut = (sent: { answer: string; at: number }[]) =>
	sent.filter((r) => r.answer === "no_response").every((lost) => sent.every((r) => r.at <= lost.at || r.at >= lost.at + LANDING_MS)) && sent.some((r) => r.answer === "no_response");
const subscriptionsOf = (w: Awaited<ReturnType<typeof world>>) => Object.fromEntries([...w.fake.subscriptions].map(([id, x]) => [id, x.paused]));

test("Change: the stop runbook's billing pause pauses every active subscription and voids the open invoices, under the owner stop, and a lost answer is never sent again", async () => {
	const w = await world();
	for (const id of ["sub_a1", "sub_a2", "sub_a3"]) w.fake.subscriptions.set(id, { status: "active", paused: null });
	w.fake.subscriptions.set("sub_gone", { status: "canceled", paused: null });
	w.fake.invoices.set("in_open1", "open");
	w.fake.invoices.set("in_paid1", "paid");
	w.fake.pageSize = 2;
	// The answer to sub_a2's pause is lost after the pause took effect.
	w.fake.lose.push(/^POST \/v1\/subscriptions\/sub_a2$/);
	const r = ok(await w.pauseRequest(true));
	assert.deepEqual(r.approvers, ["owner"]);
	ok(await w.a.stop({ scope: { scope: "business", business: w.business, except: [] }, owner: w.role.owner, at: T1 }));
	const out = ok(await w.ex.execute(r.cap));
	assert.equal(out.state, "applied");
	assert.deepEqual(subscriptionsOf(w), { sub_a1: "void", sub_a2: "void", sub_a3: "void", sub_gone: null });
	assert.deepEqual(Object.fromEntries(w.fake.invoices), { in_open1: "void", in_paid1: "paid" });
	const trail = await pauseTrail(w, r.request);
	assert.deepEqual(trail.posts.sort(), ["/v1/invoices/in_open1/void", "/v1/subscriptions/sub_a1", "/v1/subscriptions/sub_a2", "/v1/subscriptions/sub_a3"], "each write is sent once, the lost one included");
	assert.deepEqual(trail.triggers, ["result_unknown", "effect_found"]);
	assert.ok(waitedOut(trail.sent), "the round after the lost answer waits out the landing bound");
	assert.equal(trail.called, w.fake.received.length, "every read and write has its provider.called row");
	assert.equal(reason(await w.ex.execute(r.cap)), "already_claimed");
});

// Stripe's subscription statuses (its Subscription object reference and Pause payment collection page, read
// 5 December 2026). trialing, active and past_due still charge and take a pause. An incomplete one takes no update but
// metadata and default_source, and its one charge is its open first invoice, which the pause voids with the other open
// invoices. An unpaid one closes each new invoice at once, a paused one generates none, and canceled and
// incomplete_expired are ended: none of them charges, so none is written.
const CHARGING = ["active", "trialing", "past_due"];
const NOT_CHARGING = ["unpaid", "incomplete", "paused", "canceled", "incomplete_expired"];

test("Billing pause: it pauses each subscription that can still charge and takes an update, and leaves the rest alone", async () => {
	const w = await world();
	for (const status of [...CHARGING, ...NOT_CHARGING]) w.fake.subscriptions.set(`sub_${status.replace("_", "")}`, { status, paused: null });
	w.fake.invoices.set("in_first1", "open");
	const r = ok(await w.pauseRequest(true));
	const done = ok(await w.ex.execute(r.cap));
	assert.equal(done.state, "applied");
	assert.ok(!("left" in done), "every subscription it tried took the pause");
	const paused = subscriptionsOf(w);
	for (const status of CHARGING) assert.equal(paused[`sub_${status.replace("_", "")}`], "void", status);
	for (const status of NOT_CHARGING) assert.equal(paused[`sub_${status.replace("_", "")}`], null, status);
	assert.equal(w.fake.invoices.get("in_first1"), "void");
	assert.deepEqual((await pauseTrail(w, r.request)).triggers, ["effect_confirmed"]);
});

// The restore each pause write recorded, from the provider.called rows of the request's calls.
const restoresOf = async (request: ActionRequestId) =>
	(await s.admin.query("select payload -> 'restore' as r from event where type = 'provider.called' and payload ->> 'action_request' = $1 and payload ? 'restore' order by seq", [request])).rows.map(
		(x) => x.r as Call,
	);

test("Billing pause: a pause that resumes on its own is made indefinite with its behavior, one the merchant made for good is left, and each pause records the pause_collection a resume restores", async () => {
	const w = await world();
	const soon = Math.floor(Date.now() / 1000) + 86_400;
	const before = {
		sub_none1: { status: "active", paused: null },
		sub_soon1: { status: "active", paused: "void", resumes_at: soon },
		sub_unc1: { status: "active", paused: "mark_uncollectible", resumes_at: null },
		sub_unc2: { status: "past_due", paused: "mark_uncollectible", resumes_at: soon },
		sub_draft1: { status: "trialing", paused: "keep_as_draft", resumes_at: null },
	};
	for (const [id, x] of Object.entries(before)) w.fake.subscriptions.set(id, { ...x });
	const sent = w.fake.received.length;
	const r = ok(await w.pauseRequest(true));
	assert.equal(ok(await w.ex.execute(r.cap)).state, "applied");
	const state = () => Object.fromEntries([...w.fake.subscriptions].map(([id, x]) => [id, { paused: x.paused, resumes_at: x.resumes_at ?? null }]));
	assert.deepEqual(state(), {
		sub_none1: { paused: "void", resumes_at: null },
		sub_soon1: { paused: "void", resumes_at: null },
		sub_unc1: { paused: "mark_uncollectible", resumes_at: null },
		sub_unc2: { paused: "mark_uncollectible", resumes_at: null },
		sub_draft1: { paused: "keep_as_draft", resumes_at: null },
	});
	for (const id of ["sub_unc1", "sub_draft1"]) assert.ok(!w.fake.received.slice(sent).some((x) => x.path === `/v1/subscriptions/${id}` && x.method === "POST"), `${id}: an indefinite pause is not written`);
	// What a resume sends: each recorded restore, which puts back exactly the pause_collection the stop found.
	const restores = await restoresOf(r.request);
	assert.deepEqual(restores.map((x) => x.params.subscription).sort(), ["sub_none1", "sub_soon1", "sub_unc2"]);
	for (const x of restores) await w.fake.send(requestFor(PARSED, { ...x, key: `restore/${x.params.subscription}` }, TEST_KEY));
	assert.deepEqual(state(), Object.fromEntries(Object.entries(before).map(([id, x]) => [id, { paused: x.paused, resumes_at: "resumes_at" in x ? x.resumes_at : null }])));
});

test("Billing pause: once a pause has landed, a subscription that cannot be paused is reported, and the action does not fail", async () => {
	const w = await world();
	for (const id of ["sub_ok1", "sub_no1"]) w.fake.subscriptions.set(id, { status: "active", paused: null });
	w.fake.refusing.add("sub_no1");
	const r = ok(await w.pauseRequest(true));
	const out = ok(await w.ex.execute(r.cap));
	assert.deepEqual(subscriptionsOf(w), { sub_ok1: "void", sub_no1: null });
	assert.equal(out.state, "applied");
	assert.deepEqual(out.state === "applied" ? out.left?.map((c) => c.params.subscription) : null, ["sub_no1"]);
	assert.deepEqual((await pauseTrail(w, r.request)).triggers, ["effect_confirmed"]);
	const last = (await s.admin.query("select result from receipt where action_request = $1 and result ->> 'trigger' = 'effect_confirmed'", [r.request])).rows[0]?.result;
	assert.deepEqual(last?.left?.map((c: Call) => c.params.subscription), ["sub_no1"], "the receipt names what is still unpaused");
});

// Each write's receipt, in order: its operation, its target and whether the provider answered that it landed.
const writesOf = async (request: ActionRequestId) =>
	(
		await s.admin.query(
			`select r.result, e.payload -> 'restore' as restore from receipt r left join event e on e.id = r.result ->> 'call'
			where r.action_request = $1 and r.result ->> 'trigger' is null and r.result ->> 'answer' <> 'answered' order by r.recorded_at, r.id`,
			[request],
		)
	).rows.map(({ result: r, restore }) => `${r.operation} ${Object.values(restore?.params ?? {}).join() || "-"} ${r.answer}`);

test("Billing pause: a write the provider refused is not landed when its target drops out of the plan, and a failed run's receipt names what is left", async () => {
	// The invoice is paid between the read and its void: Stripe refuses the void, and the next read no longer lists it.
	const w = await world((fake) => ({
		async send(req) {
			if (req.method !== "POST" || req.path !== "/v1/invoices/in_paid1/void") return fake.send(req);
			fake.received.push(req);
			fake.invoices.set("in_paid1", "paid");
			return { error: { type: "invalid_request_error", message: "the invoice is paid" } };
		},
	}));
	w.fake.subscriptions.set("sub_ok1", { status: "active", paused: null });
	w.fake.subscriptions.set("sub_no1", { status: "active", paused: null });
	w.fake.refusing.add("sub_no1");
	w.fake.invoices.set("in_paid1", "open");
	const landed = ok(await w.pauseRequest(true));
	assert.equal(ok(await w.ex.execute(landed.cap)).state, "applied");
	assert.deepEqual((await writesOf(landed.request)).slice(0, 3), ["pause sub_ok1 effect", "pause sub_no1 no_effect", "void_invoice - no_effect"], "each write's receipt says whether it landed");
	w.fake.subscriptions.delete("sub_ok1");
	w.fake.invoices.set("in_paid1", "open");
	const refused = ok(await w.pauseRequest(true));
	assert.equal(ok(await w.ex.execute(refused.cap)).state, "failed", "the refused void is not a landed write");
	const last = (await s.admin.query("select result from receipt where action_request = $1 and result ->> 'trigger' = 'no_effect_confirmed'", [refused.request])).rows[0]?.result;
	assert.deepEqual(last?.left?.map((c: Call) => c.params.subscription), ["sub_no1"], "the failed run's receipt names what is still unpaused");
});

test("Billing pause: a write answered as landed counts while a lagging read still plans it, and an answer without the state the write set has not landed", async () => {
	// Stripe answers sub_lag's pause, but its listing still shows it unpaused every round. It answers sub_ign with the
	// subscription as it was, unpaused, and in_keep's void with the invoice still open.
	const w = await world((fake) => ({
		async send(req) {
			if (req.method === "POST" && req.path === "/v1/subscriptions/sub_ign") {
				fake.received.push(req);
				return { id: "sub_ign", object: "subscription", status: "active", pause_collection: null };
			}
			if (req.method === "POST" && req.path === "/v1/invoices/in_keep/void") {
				fake.received.push(req);
				return { id: "in_keep", object: "invoice", status: "open" };
			}
			const answer = await fake.send(req);
			if (req.method === "POST" && req.path === "/v1/subscriptions/sub_lag") fake.subscriptions.set("sub_lag", { status: "active", paused: null });
			return answer;
		},
	}));
	w.fake.subscriptions.set("sub_lag", { status: "active", paused: null });
	w.fake.subscriptions.set("sub_ign", { status: "active", paused: null });
	w.fake.invoices.set("in_keep", "open");
	const lagging = ok(await w.pauseRequest(true));
	assert.equal(ok(await w.ex.execute(lagging.cap)).state, "applied", "the landed answer counts though the plan still holds its target");
	assert.deepEqual((await writesOf(lagging.request)).sort(), [...Array(3).fill("pause sub_ign no_effect"), ...Array(3).fill("pause sub_lag effect"), ...Array(3).fill("void_invoice - no_effect")]);

	// A pause whose answer was lost landed when a later plan no longer holds it, though no answer said so.
	w.fake.subscriptions.delete("sub_lag");
	w.fake.invoices.delete("in_keep");
	w.fake.subscriptions.set("sub_lost", { status: "active", paused: null });
	w.fake.lose.push(/^POST \/v1\/subscriptions\/sub_lost$/);
	const lost = ok(await w.pauseRequest(false));
	assert.equal(ok(await w.ex.execute(lost.cap)).state, "applied", "the lost pause landed");
	assert.equal(w.fake.subscriptions.get("sub_lost")?.paused, "keep_as_draft");
});

test("Change: a billing pause that keeps invoices as drafts voids none, one on another business's connector is refused, a provider that stops answering leaves it ambiguous, and recover() finishes a crashed one without resending", async () => {
	class Crash extends Error {}
	const crash = { on: null as RegExp | null };
	const w = await world((fake) => ({
		async send(r) {
			const answer = await fake.send(r);
			if (crash.on?.test(`${r.method} ${r.path}`)) {
				crash.on = null;
				throw new Crash("the executor process died");
			}
			return answer;
		},
	}));
	for (const id of ["sub_b1", "sub_b2"]) w.fake.subscriptions.set(id, { status: "active", paused: null });
	w.fake.invoices.set("in_open2", "open");
	const keep = ok(await w.pauseRequest(false));
	assert.equal(ok(await w.ex.execute(keep.cap)).state, "applied");
	assert.deepEqual(subscriptionsOf(w), { sub_b1: "keep_as_draft", sub_b2: "keep_as_draft" });
	assert.equal(w.fake.invoices.get("in_open2"), "open");
	assert.ok(!w.fake.received.some((x) => x.path === "/v1/invoices"), "no invoice is read when none is voided");

	// A pause the provider keeps refusing is sent once a round for three rounds, then fails.
	w.fake.subscriptions.set("sub_stuck", { status: "active", paused: null });
	w.fake.refusing.add("sub_stuck");
	const stuck = ok(await w.pauseRequest(false));
	assert.equal(ok(await w.ex.execute(stuck.cap)).state, "failed");
	assert.deepEqual((await pauseTrail(w, stuck.request)).triggers, ["no_effect_confirmed"]);
	assert.equal(w.fake.received.filter((x) => x.path === "/v1/subscriptions/sub_stuck").length, 3);
	w.fake.subscriptions.delete("sub_stuck");

	// A live connector of a sibling business in the same entity, and one of another entity.
	const sibling = newId("business");
	const theirs = newId("connector") as ConnectorId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Sibling')", [sibling, w.entity]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [theirs, sibling]);
	assert.equal(reason(await w.pauseRequest(true, theirs)), "unknown_connector");
	const other = await world();
	assert.equal(reason(await w.pauseRequest(true, other.connector)), "unknown_connector");

	// The process dies after the first pause landed, and a second pause finds the provider silent: three rounds whose
	// answers are lost, then ambiguous. recover() waits out the landing bound from each capability's expiry and finishes
	// both from fresh reads, sending nothing twice.
	w.fake.invoices.set("in_open3", "open");
	for (const id of ["sub_b1", "sub_b2"]) Object.assign(w.fake.subscriptions.get(id) as object, { paused: null });
	const crashed = ok(await w.pauseRequest(true));
	const silent = ok(await w.pauseRequest(true));
	const before = w.fake.received.length;
	crash.on = /^POST \/v1\/subscriptions\/sub_b1$/;
	await assert.rejects(w.ex.execute(crashed.cap), Crash);
	w.fake.lose.push(/^GET /, /^GET /, /^GET /);
	assert.deepEqual(ok(await w.ex.execute(silent.cap)), { state: "ambiguous", why: "no_answer" });
	assert.deepEqual((await pauseTrail(w, silent.request)).triggers, ["result_unknown"]);
	assert.deepEqual(
		(await w.ex.recover()).map((o) => [o.capability, o.outcome.state]),
		[crashed, silent].map((x) => [x.cap.payload.capability, "applied"]),
	);
	const posts = w.fake.received.slice(before).filter((x) => x.method === "POST").map((x) => x.path);
	assert.deepEqual(posts.sort(), ["/v1/invoices/in_open2/void", "/v1/invoices/in_open3/void", "/v1/subscriptions/sub_b1", "/v1/subscriptions/sub_b2"]);
	assert.deepEqual(subscriptionsOf(w), { sub_b1: "void", sub_b2: "void" });
	for (const x of [crashed, silent]) assert.deepEqual((await pauseTrail(w, x.request)).triggers, ["result_unknown", "effect_found"]);
	const resumed = (await pauseTrail(w, crashed.request)).sent.filter((r) => r.call !== null && r.answer !== "no_response").map((r) => r.at);
	assert.ok(Math.max(...resumed) >= Date.parse(crashed.cap.payload.expires_at) + LANDING_MS, "recover() waits out the bound from the capability's expiry");
});

// Billing resume (docs/spec/07-security.md#the-owner-stop): each subscription's pause_collection, and the POSTs sent
// since `from`.
const collections = (w: Awaited<ReturnType<typeof world>>) => Object.fromEntries([...w.fake.subscriptions].map(([id, x]) => [id, [x.paused, x.resumes_at ?? null]]));
const postsSince = (w: Awaited<ReturnType<typeof world>>, from: number) => w.fake.received.slice(from).filter((r) => r.method === "POST").map((r) => r.path).sort();
const businessStop = (w: Awaited<ReturnType<typeof world>>) => w.a.stop({ scope: { scope: "business", business: w.business, except: [] }, owner: w.role.owner, at: T1 });

test("Billing resume: owner.resume opens a billing.resume for the owner that lists each pause that landed, and its run restores those and nothing else", async () => {
	const w = await world();
	const t1 = Math.floor(Date.parse(T1) / 1000);
	const later = t1 + 30 * 86_400;
	const soon = t1 + 3_600;
	const before = {
		sub_none1: { status: "active", paused: null },
		sub_later1: { status: "active", paused: "keep_as_draft", resumes_at: later },
		sub_soon1: { status: "past_due", paused: "void", resumes_at: soon },
		sub_unc1: { status: "active", paused: "mark_uncollectible", resumes_at: null },
		sub_no1: { status: "active", paused: null },
		sub_end1: { status: "canceled", paused: null },
	};
	for (const [id, x] of Object.entries(before)) w.fake.subscriptions.set(id, { ...x });
	w.fake.refusing.add("sub_no1");
	w.fake.invoices.set("in_open1", "open");
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	assert.equal(ok(await w.ex.execute(pause.cap)).state, "applied");
	assert.deepEqual(await w.resumeOf(pause.request), [], "nothing restarts while the stop is in force");
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const opened = await w.resumeOf(pause.request);
	assert.equal(opened.length, 1);
	const resume = opened[0] as (typeof opened)[number];
	assert.equal(resume.state, "pending_approval");
	assert.deepEqual((await s.admin.query("select approvers from approval_hop where action_request = $1", [resume.id])).rows.map((r) => r.approvers), [["owner"]]);
	// The owner sees exactly which subscriptions restart: each one whose pause landed, none Stripe refused.
	assert.deepEqual((resume.action.restores as Call[]).map((c) => c.params.subscription).sort(), ["sub_later1", "sub_none1", "sub_soon1"]);
	// Two hours on, sub_soon1's own resume date has passed, so its restore resumes collection.
	w.clock.advance(2 * 3_600_000);
	const cap = ok(await w.approveResume(resume.id, iso(w.clock.now())));
	const sent = w.fake.received.length;
	const out = ok(await w.ex.execute(cap));
	assert.equal(out.state, "applied");
	assert.ok(!("left" in out), "every restore landed");
	assert.deepEqual(postsSince(w, sent), ["/v1/subscriptions/sub_later1", "/v1/subscriptions/sub_none1", "/v1/subscriptions/sub_soon1"]);
	assert.deepEqual(collections(w), { sub_none1: [null, null], sub_later1: ["keep_as_draft", later], sub_soon1: [null, null], sub_unc1: ["mark_uncollectible", null], sub_no1: [null, null], sub_end1: [null, null] });
	assert.equal(w.fake.invoices.get("in_open1"), "void", "a voided invoice stays void");
});

test("Billing resume: a subscription changed or canceled during the stop is left as it is, and the receipt names it", async () => {
	const w = await world();
	for (const id of ["sub_keep1", "sub_chg1", "sub_can1"]) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	assert.equal(ok(await w.ex.execute(pause.cap)).state, "applied");
	Object.assign(w.fake.subscriptions.get("sub_chg1") as object, { paused: "keep_as_draft" });
	Object.assign(w.fake.subscriptions.get("sub_can1") as object, { status: "canceled" });
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	const sent = w.fake.received.length;
	const out = ok(await w.ex.execute(ok(await w.approveResume(String(resume?.id), T1))));
	assert.equal(out.state, "applied");
	assert.deepEqual(out.state === "applied" ? out.left?.map((c) => c.params.subscription).sort() : null, ["sub_can1", "sub_chg1"]);
	assert.deepEqual(postsSince(w, sent), ["/v1/subscriptions/sub_keep1"]);
	assert.deepEqual(collections(w), { sub_keep1: [null, null], sub_chg1: ["keep_as_draft", null], sub_can1: ["void", null] });
	const last = (await s.admin.query("select result from receipt where action_request = $1 and result ->> 'trigger' = 'effect_confirmed'", [resume?.id])).rows[0]?.result;
	assert.deepEqual(last?.left?.map((c: Call) => c.params.subscription).sort(), ["sub_can1", "sub_chg1"]);
});

test("Billing resume: a subscription re-priced, unpaid or with its items changed during the stop stays paused, and the receipt names it", async () => {
	const w = await world();
	const items = [{ price: "price_a", quantity: 1 }];
	for (const id of ["sub_same1", "sub_price1", "sub_qty1", "sub_unpaid1"]) w.fake.subscriptions.set(id, { status: "active", paused: null, items });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	Object.assign(w.fake.subscriptions.get("sub_price1") as object, { items: [{ price: "price_b", quantity: 1 }] });
	Object.assign(w.fake.subscriptions.get("sub_qty1") as object, { items: [{ price: "price_a", quantity: 4 }] });
	Object.assign(w.fake.subscriptions.get("sub_unpaid1") as object, { status: "unpaid" });
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	const sent = w.fake.received.length;
	const out = ok(await w.ex.execute(ok(await w.approveResume(String(resume?.id), T1))));
	assert.deepEqual(out.state === "applied" ? out.left?.map((c) => c.params.subscription).sort() : null, ["sub_price1", "sub_qty1", "sub_unpaid1"]);
	assert.deepEqual(postsSince(w, sent), ["/v1/subscriptions/sub_same1"]);
});

test("Billing resume: no restore opens while any stop in force covers the pause, and one resume opens once none does", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const business = ok(await businessStop(w));
	const entity = ok(await w.a.stop({ scope: { scope: "entity", entity: w.entity }, owner: w.role.owner, at: T1 }));
	const pause = ok(await w.pauseRequest(true));
	assert.equal(ok(await w.ex.execute(pause.cap)).state, "applied");
	ok(await w.a.releaseHold({ hold: business, by: w.role.owner, at: T1 }));
	assert.deepEqual(await w.resumeOf(pause.request), [], "the entity stop still covers the pause");
	const task = (await s.admin.query("select id from task where business = $1 limit 1", [w.business])).rows[0].id;
	const direct = () => w.a.submit({ requester: w.role.compliance, task, draft: { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause: pause.request, expires_at: WEEK }, at: T1 });
	assert.equal(reason(await direct()), "stop_in_force", "nor does a direct submit");
	ok(await w.a.releaseHold({ hold: entity, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	assert.deepEqual(restored(resume), ["sub_a1"]);
	assert.equal(reason(await direct()), "resume_open", "a direct submit while one may still run opens none");
	assert.equal(ok(await w.ex.execute(ok(await w.approveResume(String(resume?.id), T1)))).state, "applied");
	assert.deepEqual(collections(w), { sub_a1: [null, null] });
	// Its run ended with nothing left, so a later resume past its window neither expires it nor opens another, even
	// before control records the claim, and a direct submit finds nothing to restore.
	ok(await w.a.releaseHold({ hold: ok(await businessStop(w)), by: w.role.owner, at: hoursAfter(T1, 8 * 24) }));
	assert.deepEqual((await w.resumeOf(pause.request)).map((r) => [r.id, r.state]), [[resume?.id, "ready"]]);
	assert.equal(reason(await direct()), "nothing_to_resume");
});

// The owner approves a request at `at`, with an approval that lasts a day from then, and control issues its capability.
const approveAt = async (w: Awaited<ReturnType<typeof world>>, request: string, at: Instant) => {
	ok(await w.a.decide({ request: request as never, approver: w.role.owner, outcome: { outcome: "approved", expires_at: hoursAfter(at, 24) }, at }));
	ok(await w.a.reserve({ request: request as never, at }));
	return w.a.issue({ request: request as never, at });
};
const stateOf = (w: Awaited<ReturnType<typeof world>>) => Object.fromEntries([...w.fake.subscriptions].map(([id, x]) => [id, [x.status, x.paused, x.resumes_at ?? null]]));
const restored = (r: { action: Record<string, unknown> } | undefined) => ((r?.action.restores ?? []) as Call[]).map((c) => c.params.subscription).sort();

test("Billing resume: one the owner approves after its window ends expired, and a fresh one opens for the same pauses, which restores billing", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [first] = await w.resumeOf(pause.request);
	const late = hoursAfter(T1, 8 * 24);
	const refused = await approveAt(w, String(first?.id), late);
	assert.deepEqual(refused.ok ? null : [refused.reason, refused.blockers], ["blocked", [{ blocker: "action_expired" }]]);
	const after = await w.resumeOf(pause.request);
	assert.deepEqual(after.map((r) => r.state), ["expired", "pending_approval"]);
	assert.deepEqual(restored(after[1]), restored(first));
	assert.equal(ok(await w.ex.execute(ok(await approveAt(w, String(after[1]?.id), late)))).state, "applied");
	assert.deepEqual(stateOf(w), { sub_a1: ["active", null, null] });
});

test("Billing resume: one whose approval expires before treasury reserves it expires, and a fresh one opens", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [first] = await w.resumeOf(pause.request);
	ok(await w.a.decide({ request: first?.id as never, approver: w.role.owner, outcome: { outcome: "approved", expires_at: hoursAfter(T1, 24) }, at: T1 }));
	assert.equal(reason(await w.a.reserve({ request: first?.id as never, at: hoursAfter(T1, 25) })), "approval_expired");
	const after = await w.resumeOf(pause.request);
	assert.deepEqual(after.map((r) => r.state), ["expired", "pending_approval"]);
	assert.equal(ok(await w.ex.execute(ok(await approveAt(w, String(after[1]?.id), hoursAfter(T1, 25))))).state, "applied");
	assert.deepEqual(stateOf(w), { sub_a1: ["active", null, null] });
});

test("Billing resume: one a second stop holds past its window and its approval expires, and the second stop's resume opens a fresh one", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const s1 = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: s1, by: w.role.owner, at: T1 }));
	const [first] = await w.resumeOf(pause.request);
	const s2 = ok(await businessStop(w));
	assert.equal(reason(await approveAt(w, String(first?.id), T1)), "blocked");
	const late = hoursAfter(T1, 8 * 24);
	ok(await w.a.releaseHold({ hold: s2, by: w.role.owner, at: late }));
	const after = await w.resumeOf(pause.request);
	assert.deepEqual(after.map((r) => r.state), ["expired", "pending_approval"]);
	assert.equal(ok(await w.ex.execute(ok(await approveAt(w, String(after[1]?.id), late)))).state, "applied");
	assert.deepEqual(stateOf(w), { sub_a1: ["active", null, null] });
});

test("Billing resume: owner.resume while the stop's pause is still running stops the pause, and the restore covers every write it sent", async () => {
	const hook: { on: (() => Promise<void>) | null } = { on: null };
	const w = await world((fake) => ({
		async send(req) {
			if (req.method === "POST" && req.path === "/v1/subscriptions/sub_b1" && hook.on) {
				const f = hook.on;
				hook.on = null;
				await f();
			}
			return fake.send(req);
		},
	}));
	for (const id of ["sub_a1", "sub_b1", "sub_c1"]) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	hook.on = async () => void ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const sent = w.fake.received.length;
	const out = ok(await w.ex.execute(pause.cap));
	assert.deepEqual(postsSince(w, sent), ["/v1/subscriptions/sub_a1", "/v1/subscriptions/sub_b1"], "no pause leaves once the stop is lifted");
	assert.deepEqual([out.state, ((out as { left?: Call[] }).left ?? []).map((c) => c.params.subscription)], ["applied", ["sub_c1"]], "the pause it never sent is named left");
	const [resume] = await w.resumeOf(pause.request);
	assert.deepEqual(restored(resume), ["sub_a1", "sub_b1"]);
	ok(await w.ex.execute(ok(await w.approveResume(String(resume?.id), T1))));
	assert.deepEqual(stateOf(w), { sub_a1: ["active", null, null], sub_b1: ["active", null, null], sub_c1: ["active", null, null] });
});

test("Billing resume: a pause made outside any stop gets none, and after the owner rejects a resume only the owner's next owner.resume opens a fresh one", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const own = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(own.cap));
	ok(await w.a.releaseHold({ hold: ok(await businessStop(w)), by: w.role.owner, at: T1 }));
	assert.deepEqual(await w.resumeOf(own.request), [], "a pause no stop made");
	const task = (await s.admin.query("select id from task where business = $1 limit 1", [w.business])).rows[0].id;
	const direct = await w.a.submit({ requester: w.role.compliance, task, draft: { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause: own.request, expires_at: WEEK }, at: T1 });
	assert.equal(reason(direct), "nothing_to_resume", "nor by a direct submit");
	w.fake.subscriptions.set("sub_b1", { status: "active", paused: null });
	const s1 = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: s1, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	assert.deepEqual(restored(resume), ["sub_b1"], "only what this stop paused");
	ok(await w.a.decide({ request: resume?.id as never, approver: w.role.owner, outcome: { outcome: "rejected", reason: "keep paused" }, at: T1 }));
	ok(await w.a.releaseHold({ hold: ok(await businessStop(w)), by: w.role.owner, at: hoursAfter(T1, 8 * 24) }));
	assert.deepEqual((await w.resumeOf(pause.request)).map((r) => r.state), ["rejected", "pending_approval"]);
	assert.deepEqual(await w.resumeOf(own.request), []);
});

test("Billing resume: a pause write that landed with its answer lost is restored, and one Stripe refused is not", async () => {
	const w = await world();
	for (const id of ["sub_ok1", "sub_lost1", "sub_no1"]) w.fake.subscriptions.set(id, { status: "active", paused: null });
	w.fake.refusing.add("sub_no1");
	w.fake.lose.push(/^POST \/v1\/subscriptions\/sub_lost1$/);
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	assert.deepEqual(restored(resume), ["sub_lost1", "sub_ok1"]);
	ok(await w.ex.execute(ok(await w.approveResume(String(resume?.id), T1))));
	assert.deepEqual(stateOf(w), { sub_ok1: ["active", null, null], sub_lost1: ["active", null, null], sub_no1: ["active", null, null] });
});

test("Billing resume: a stop placed while the restore runs keeps every later restore from leaving", async () => {
	const hook: { on: (() => Promise<void>) | null } = { on: null };
	const w = await world((fake) => ({
		async send(req) {
			if (req.method === "GET" && req.path === "/v1/subscriptions" && hook.on) {
				const f = hook.on;
				hook.on = null;
				await f();
			}
			return fake.send(req);
		},
	}));
	for (const id of ["sub_a1", "sub_b1"]) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	const cap = ok(await w.approveResume(String(resume?.id), T1));
	hook.on = async () => void ok(await businessStop(w));
	const sent = w.fake.received.length;
	await w.ex.execute(cap);
	assert.deepEqual(postsSince(w, sent), [], "no restore after the stop");
	assert.deepEqual(stateOf(w), { sub_a1: ["active", "void", null], sub_b1: ["active", "void", null] });
});

test("Billing resume: a stop placed after its capability is issued refuses the claim, before any Stripe call", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const first = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: first, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	const cap = ok(await w.approveResume(String(resume?.id), T1));
	const second = ok(await businessStop(w));
	const sent = w.fake.received.length;
	const out = await w.ex.execute(cap);
	assert.deepEqual(out.ok ? out.value.state : [out.reason, (out as { blockers?: unknown }).blockers], ["blocked", [{ blocker: "owner_stop", hold: second }]]);
	assert.equal(w.fake.received.length, sent, "no call, not even the subscriptions read");
	assert.deepEqual(stateOf(w), { sub_a1: ["active", "void", null] });
});

// A transport that runs `then` once, when the POST to `path` is sent: before it reaches the fake, after it landed,
// after it landed with its answer lost, or instead of sending it, with its answer lost.
function onPost(path: string, mode: "before" | "after" | "lost" | "dropped" = "before") {
	const hook: { then: (() => Promise<unknown>) | null } = { then: null };
	const wrap =
		(fake: FakeStripe): Transport => ({
			async send(req) {
				const then = req.method === "POST" && req.path === path ? hook.then : null;
				if (!then) return fake.send(req);
				hook.then = null;
				if (mode === "dropped") {
					await then();
					throw new NoResponse("the call never arrived");
				}
				if (mode === "before") await then();
				const got = await fake.send(req);
				if (mode === "before") return got;
				await then();
				if (mode === "lost") throw new NoResponse("the answer was lost");
				return got;
			},
		});
	return { hook, wrap };
}
const ABC = ["sub_a1", "sub_b1", "sub_c1"];
const taskOf = async (w: Awaited<ReturnType<typeof world>>): Promise<TaskId> => (await s.admin.query("select id from task where business = $1 limit 1", [w.business])).rows[0].id;
const directResume = async (w: Awaited<ReturnType<typeof world>>, pause: string, task?: TaskId) =>
	w.a.submit({ requester: w.role.compliance, task: task ?? (await taskOf(w)), draft: { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause: pause as ActionRequestId, expires_at: WEEK }, at: T1 });
const named = (o: unknown, field: "left" | "unknown") => (((o as Record<string, Call[] | undefined>)[field] ?? []) as Call[]).map((c) => c.params.subscription).sort();

test("Billing resume: a direct billing.resume submitted while the stop's pause still runs is refused, and the one owner.resume opens restores every pause", async () => {
	const h = onPost("/v1/subscriptions/sub_b1");
	const w = await world(h.wrap);
	for (const id of ABC) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	let mid = "";
	h.hook.then = async () => void (mid = String(reason(await directResume(w, pause.request))));
	assert.equal(ok(await w.ex.execute(pause.cap)).state, "applied");
	assert.equal(mid, "stop_in_force");
	assert.deepEqual(await w.resumeOf(pause.request), []);
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [resume, extra] = await w.resumeOf(pause.request);
	assert.equal(extra, undefined);
	assert.deepEqual(restored(resume), ABC);
	ok(await w.ex.execute(ok(await w.approveResume(String(resume?.id), T1))));
	assert.deepEqual(stateOf(w), { sub_a1: ["active", null, null], sub_b1: ["active", null, null], sub_c1: ["active", null, null] });
});

test("Billing pause: a pause runs on while a later stop covers it after its own is lifted, and nothing restores it until that one is lifted too", async () => {
	const h = onPost("/v1/subscriptions/sub_b1");
	const w = await world(h.wrap);
	for (const id of ABC) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const own = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	let portfolio = "" as HoldId;
	h.hook.then = async () => {
		portfolio = ok(await w.a.stop({ scope: { scope: "portfolio" }, owner: w.role.owner, at: T1 }));
		ok(await w.a.releaseHold({ hold: own, by: w.role.owner, at: T1 }));
	};
	const out = ok(await w.ex.execute(pause.cap));
	// 07-security's exit test: nothing charges while a stop is in force.
	assert.deepEqual([out.state, named(out, "left")], ["applied", []]);
	assert.deepEqual(stateOf(w), { sub_a1: ["active", "void", null], sub_b1: ["active", "void", null], sub_c1: ["active", "void", null] });
	assert.deepEqual(await w.resumeOf(pause.request), [], "no restore opens while the portfolio stop covers the pause");
	assert.equal(reason(await directResume(w, pause.request)), "stop_in_force");
	ok(await w.a.releaseHold({ hold: portfolio, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	assert.deepEqual(restored(resume), ABC);
	ok(await w.ex.execute(ok(await w.approveResume(String(resume?.id), T1))));
	assert.deepEqual(stateOf(w), { sub_a1: ["active", null, null], sub_b1: ["active", null, null], sub_c1: ["active", null, null] });
});

test("Billing resume: a stop placed while the restore runs leaves what it did not restore to a fresh resume at the next owner.resume, and nothing stays paused", async () => {
	const h = onPost("/v1/subscriptions/sub_b1");
	const w = await world(h.wrap);
	for (const id of ABC) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const first = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: first, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	const cap = ok(await w.approveResume(String(resume?.id), T1));
	let second = "" as HoldId;
	h.hook.then = async () => void (second = ok(await businessStop(w)));
	const out = ok(await w.ex.execute(cap));
	assert.deepEqual([out.state, named(out, "left")], ["applied", ["sub_c1"]]);
	assert.deepEqual(stateOf(w).sub_c1, ["active", "void", null]);
	ok(await w.a.releaseHold({ hold: second, by: w.role.owner, at: T1 }));
	const after = await w.resumeOf(pause.request);
	assert.deepEqual(after.map((r) => [r.state, restored(r)]), [["ready", ABC], ["pending_approval", ["sub_c1"]]], "a fresh resume for what is still paused");
	assert.equal(reason(await directResume(w, pause.request)), "resume_open");
	ok(await w.ex.execute(ok(await w.approveResume(String(after[1]?.id), T1))));
	assert.deepEqual(stateOf(w), { sub_a1: ["active", null, null], sub_b1: ["active", null, null], sub_c1: ["active", null, null] });
	assert.equal(reason(await directResume(w, pause.request)), "nothing_to_resume");
});

test("Billing resume: a restore whose answer was lost when a stop halted the run is named unknown, and the fresh resume restores it", async () => {
	const h = onPost("/v1/subscriptions/sub_b1", "dropped");
	const w = await world(h.wrap);
	for (const id of ABC) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const first = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: first, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	const cap = ok(await w.approveResume(String(resume?.id), T1));
	let second = "" as HoldId;
	h.hook.then = async () => void (second = ok(await businessStop(w)));
	const out = ok(await w.ex.execute(cap));
	assert.deepEqual([out.state, named(out, "left"), named(out, "unknown")], ["applied", ["sub_c1"], ["sub_b1"]]);
	ok(await w.a.releaseHold({ hold: second, by: w.role.owner, at: T1 }));
	const fresh = (await w.resumeOf(pause.request)).filter((r) => r.state === "pending_approval");
	assert.deepEqual(fresh.map(restored), [["sub_b1", "sub_c1"]]);
	ok(await w.ex.execute(ok(await w.approveResume(String(fresh[0]?.id), T1))));
	assert.deepEqual(stateOf(w), { sub_a1: ["active", null, null], sub_b1: ["active", null, null], sub_c1: ["active", null, null] });
});

test("Billing resume: two direct submits at once for a pause with none live open one", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [first] = await w.resumeOf(pause.request);
	// Its window passes unapproved, so neither submit finds a live one before it records its own.
	const late = hoursAfter(T1, 8 * 24);
	assert.equal(reason(await approveAt(w, String(first?.id), late)), "blocked");
	const [fresh] = (await w.resumeOf(pause.request)).filter((r) => r.state === "pending_approval");
	ok(await w.a.decide({ request: fresh?.id as never, approver: w.role.owner, outcome: { outcome: "returned", fields: ["expires_at"] }, at: late }));
	// Holding the chain heads holds back every authority transaction, so both submits resolve before either records.
	// Only the second resolve, in the transaction that records, decides which one opens.
	const task = await taskOf(w);
	const gate = new pg.Client({ connectionString: s.url });
	await gate.connect();
	try {
		await gate.query("begin");
		await gate.query("select lock_chain_heads()");
		// Both resubmit the returned one as its requester, the only submit a returned resume lets through.
		const resubmit = () => w.a.submit({ requester: w.role.compliance, task, draft: { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause: pause.request, expires_at: WEEK }, at: T1, resubmits: fresh?.id as ActionRequestId });
		const both = Promise.all([resubmit(), resubmit()]);
		const waiting = "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'";
		// Read outside the gate's transaction, which would keep its first snapshot of pg_stat_activity.
		for (let i = 0; (await s.admin.query(waiting)).rows[0].n < 2; i++) {
			assert.ok(i < 200, "both submits wait on a lock");
			await new Promise((r) => setTimeout(r, 25));
		}
		await gate.query("commit");
		assert.deepEqual((await both).map(reason).sort(), ["ok", "resume_open"]);
	} finally {
		await gate.end();
	}
});

test("Billing resume: one still in its window outlives a later owner.resume, and one a crashed run claimed is never replaced", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [first] = await w.resumeOf(pause.request);
	ok(await w.a.releaseHold({ hold: ok(await businessStop(w)), by: w.role.owner, at: hoursAfter(T1, 1) }));
	assert.deepEqual((await w.resumeOf(pause.request)).map((r) => [r.id, r.state]), [[first?.id, "pending_approval"]], "still in its window");
	// Its run claims the capability and crashes before it ends, so it may have restored something.
	const crash = { on: false };
	const v = await world((fake) => ({
		async send(req) {
			if (crash.on && req.method === "GET") throw new Error("the executor crashed");
			return fake.send(req);
		},
	}));
	v.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const held = ok(await businessStop(v));
	const paused = ok(await v.pauseRequest(true));
	ok(await v.ex.execute(paused.cap));
	ok(await v.a.releaseHold({ hold: held, by: v.role.owner, at: T1 }));
	const [claimed] = await v.resumeOf(paused.request);
	const cap = ok(await v.approveResume(String(claimed?.id), T1));
	crash.on = true;
	await assert.rejects(v.ex.execute(cap));
	crash.on = false;
	ok(await v.a.releaseHold({ hold: ok(await businessStop(v)), by: v.role.owner, at: hoursAfter(T1, 8 * 24) }));
	assert.deepEqual((await v.resumeOf(paused.request)).map((r) => r.id), [claimed?.id], "no fresh one beside a claimed one");
});

test("Billing resume: issue refuses one that ran out of time while a stop also blocks it, and a pause names the earliest stop", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const portfolio = ok(await w.a.stop({ scope: { scope: "portfolio" }, owner: w.role.owner, at: hoursAfter(T1, -1) }));
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	assert.equal((await s.admin.query("select action ->> 'stop' as stop from action_request where id = $1", [pause.request])).rows[0].stop, portfolio);
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	ok(await w.a.releaseHold({ hold: portfolio, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	ok(await w.a.decide({ request: resume?.id as never, approver: w.role.owner, outcome: { outcome: "approved", expires_at: hoursAfter(T1, 30 * 24) }, at: T1 }));
	ok(await w.a.reserve({ request: resume?.id as never, at: T1 }));
	ok(await businessStop(w));
	assert.equal(reason(await w.a.issue({ request: resume?.id as never, at: hoursAfter(T1, 8 * 24) })), "blocked");
	assert.deepEqual((await w.resumeOf(pause.request)).map((r) => [r.id, r.state]), [[resume?.id, "ready"]]);
});

test("Billing resume: a pause write that never arrived is sent again, and the resume lists its restore once", async () => {
	const h = onPost("/v1/subscriptions/sub_b1", "dropped");
	const w = await world(h.wrap);
	for (const id of ABC) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	h.hook.then = async () => {};
	assert.equal(ok(await w.ex.execute(pause.cap)).state, "applied");
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	assert.deepEqual(restored(resume), ABC);
});

test("Billing pause: a write whose answer was lost is named unknown and never left, and a write that landed is never named left", async () => {
	for (const mode of ["lost", "after"] as const) {
		const h = onPost("/v1/subscriptions/sub_b1", mode);
		const w = await world(h.wrap);
		for (const id of ABC) w.fake.subscriptions.set(id, { status: "active", paused: null });
		const stop = ok(await businessStop(w));
		const pause = ok(await w.pauseRequest(true));
		// Lifted once the write to sub_b1 landed, so the next call, a write or the next round's read, is refused.
		h.hook.then = () => w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 });
		const out = ok(await w.ex.execute(pause.cap));
		assert.deepEqual([out.state, named(out, "left"), named(out, "unknown")], mode === "lost" ? ["applied", ["sub_c1"], ["sub_b1"]] : ["applied", ["sub_c1"], []], mode);
		const last = (await s.admin.query("select result from receipt where action_request = $1 and result ->> 'trigger' like 'effect_%'", [pause.request])).rows[0]?.result;
		assert.deepEqual([named(last, "left"), named(last, "unknown")], [named(out, "left"), named(out, "unknown")], mode);
	}
	// A round whose writes all landed, then a stop lifted before the next round's read: nothing is left.
	const h = onPost("/v1/subscriptions/sub_c1", "after");
	const w = await world(h.wrap);
	for (const id of ABC) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	h.hook.then = () => w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 });
	const out = ok(await w.ex.execute(pause.cap));
	assert.deepEqual([out.state, named(out, "left"), named(out, "unknown")], ["applied", [], []]);
});

test("Billing resume: owner.resume replaces an approved resume whose approval ran out as approval_expired, and one whose window ran out as window_passed", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const s1 = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: s1, by: w.role.owner, at: T1 }));
	const decide = async (id: string, at: Instant, until: Instant) => ok(await w.a.decide({ request: id as never, approver: w.role.owner, outcome: { outcome: "approved", expires_at: until }, at }));
	const transitions = async (id: string) => (await s.admin.query("select payload ->> 'from' as f, payload ->> 'to' as t, payload ->> 'trigger' as x from event where type = 'action.transitioned' and payload ->> 'action_request' = $1 order by seq", [id])).rows.map((r) => `${r.f} -> ${r.t}: ${r.x}`);
	const [first] = await w.resumeOf(pause.request);
	await decide(String(first?.id), T1, hoursAfter(T1, 24));
	const day2 = hoursAfter(T1, 25);
	ok(await w.a.releaseHold({ hold: ok(await businessStop(w)), by: w.role.owner, at: day2 }));
	const [, second] = await w.resumeOf(pause.request);
	assert.deepEqual(await transitions(String(first?.id)), ["approved -> expired: approval_expired"]);
	assert.equal(second?.state, "pending_approval");
	await decide(String(second?.id), day2, hoursAfter(day2, 60 * 24));
	const late = hoursAfter(day2, 8 * 24);
	ok(await w.a.releaseHold({ hold: ok(await businessStop(w)), by: w.role.owner, at: late }));
	assert.deepEqual(await transitions(String(second?.id)), ["approved -> ready: reserved", "ready -> expired: window_passed"]);
	const third = (await w.resumeOf(pause.request)).filter((r) => r.state === "pending_approval");
	assert.equal(third.length, 1);
	assert.equal(ok(await w.ex.execute(ok(await approveAt(w, String(third[0]?.id), late)))).state, "applied");
	assert.deepEqual(stateOf(w), { sub_a1: ["active", null, null] });
});

test("Billing resume: lifting a stop that does not cover a pause leaves its resume alone", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const refunds = ok(await w.a.stop({ scope: { scope: "action_class", business: w.business, kind: "refund" }, owner: w.role.owner, at: T1 }));
	ok(await w.a.releaseHold({ hold: refunds, by: w.role.owner, at: hoursAfter(T1, 8 * 24) }));
	assert.deepEqual((await w.resumeOf(pause.request)).map((r) => r.state), ["pending_approval"]);
});

test("Billing resume: the owner approves it and may not request it, and a second return of the same field rejects it, which blocks the pause's later submits", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [first] = await w.resumeOf(pause.request);
	const returned = { outcome: "returned", fields: ["expires_at"] } as const;
	assert.equal(ok(await w.a.decide({ request: first?.id as never, approver: w.role.owner, outcome: returned, at: T1 })).state, "returned");
	const draft = { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause: pause.request, expires_at: WEEK };
	const task = await taskOf(w);
	assert.equal(reason(await w.a.submit({ requester: w.role.owner, task, draft, at: T1 })), "requester_is_fixed_approver");
	const again = ok(await w.a.submit({ requester: w.role.compliance, task, draft, at: T1, resubmits: first?.id as never }));
	assert.deepEqual(again.approvers, ["owner"]);
	assert.equal(ok(await w.a.decide({ request: again.request, approver: w.role.owner, outcome: returned, at: T1 })).state, "rejected");
	// A rejection by a second return blocks the pause's submits like any other, the rejected one's requester's included.
	assert.equal(reason(await w.a.submit({ requester: w.role.compliance, task, draft, at: T1 })), "resume_rejected");
	assert.equal(reason(await w.a.submit({ requester: w.role.worker, task, draft, at: T1 })), "resume_rejected");
});

test("Billing resume: after the owner returns a resume, the owner's next owner.resume opens a fresh one that supersedes it, so the return no longer blocks a submit", async () => {
	const w = await world();
	for (const id of ["sub_a1", "sub_b1"]) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [first] = await w.resumeOf(pause.request);
	ok(await w.a.decide({ request: first?.id as never, approver: w.role.owner, outcome: { outcome: "returned", fields: ["expires_at"] }, at: T1 }));
	const task = await taskOf(w);
	const draft = { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause: pause.request, expires_at: WEEK };
	assert.equal(reason(await w.a.submit({ requester: w.role.worker, task, draft, at: T1 })), "resume_returned", "the return stands until the owner acts");
	ok(await w.a.releaseHold({ hold: ok(await businessStop(w)), by: w.role.owner, at: T1 }));
	const [, fresh] = await w.resumeOf(pause.request);
	assert.deepEqual((await w.resumeOf(pause.request)).map((r) => r.state), ["returned", "pending_approval"], "the owner's owner.resume opens a fresh one");
	const requested = (await s.admin.query("select payload from event where type = 'action.requested' and payload ->> 'action_request' = $1", [fresh?.id])).rows[0]?.payload;
	assert.deepEqual([requested?.supersedes, requested?.reason], [[first?.id], "owner_resume"], "it records the returned one it supersedes, and why");
	// One resume of a pause may still run: while the fresh one waits, nobody submits another, the returned one's requester included.
	assert.equal(reason(await w.a.submit({ requester: w.role.worker, task, draft, at: T1 })), "resume_open");
	assert.equal(reason(await w.a.submit({ requester: w.role.compliance, task, draft, at: T1, resubmits: first?.id as ActionRequestId })), "resume_open");
	// sub_b1 falls past due, so the fresh one's run leaves it, and asking for it again is no longer refused as resume_returned.
	Object.assign(w.fake.subscriptions.get("sub_b1") as object, { status: "past_due" });
	assert.deepEqual(named(ok(await w.ex.execute(ok(await w.approveResume(String(fresh?.id), T1)))), "left"), ["sub_b1"]);
	Object.assign(w.fake.subscriptions.get("sub_b1") as object, { status: "active" });
	assert.equal(ok(await w.a.submit({ requester: w.role.gm, task, draft, at: T1 })).state, "pending_approval");
});

test("Billing resume: a returned resume blocks fresh submits only for its own pause, and only until its requester resubmits it", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const p1 = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(p1.cap));
	w.fake.subscriptions.set("sub_b1", { status: "active", paused: null });
	const p2 = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(p2.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [[r1], [timedOut]] = [await w.resumeOf(p1.request), await w.resumeOf(p2.request)];
	ok(await w.a.decide({ request: r1?.id as never, approver: w.role.owner, outcome: { outcome: "returned", fields: ["expires_at"] }, at: T1 }));
	const task = await taskOf(w);
	const draft = (pause: string) => ({ kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause, expires_at: WEEK });
	// p2's resume runs out at its reserve, and the fresh one control opens for p2 supersedes nothing of p1.
	ok(await w.a.decide({ request: timedOut?.id as never, approver: w.role.owner, outcome: { outcome: "approved", expires_at: hoursAfter(T1, 24) }, at: T1 }));
	assert.equal(reason(await w.a.reserve({ request: timedOut?.id as never, at: hoursAfter(T1, 25) })), "approval_expired");
	const [, r2] = await w.resumeOf(p2.request);
	assert.equal(reason(await w.a.submit({ requester: w.role.worker, task, draft: draft(p1.request), at: T1 })), "resume_returned", "p1's return still stands");
	// p2's resume runs and leaves sub_b1, which fell past due. p1's return does not stop anyone asking for it again.
	Object.assign(w.fake.subscriptions.get("sub_b1") as object, { status: "past_due" });
	assert.deepEqual(named(ok(await w.ex.execute(ok(await w.approveResume(String(r2?.id), T1)))), "left"), ["sub_b1"]);
	Object.assign(w.fake.subscriptions.get("sub_b1") as object, { status: "active" });
	assert.equal(reason(await w.a.submit({ requester: w.role.gm, task, draft: draft(p2.request), at: T1 })), "ok", "another pause's return");
	// p1's requester resubmits the returned one, and its run leaves sub_a1. The return is answered, so it blocks nothing more.
	Object.assign(w.fake.subscriptions.get("sub_a1") as object, { status: "past_due" });
	const back = ok(await w.a.submit({ requester: w.role.compliance, task, draft: draft(p1.request), at: T1, resubmits: r1?.id as ActionRequestId }));
	assert.deepEqual(named(ok(await w.ex.execute(ok(await w.approveResume(back.request, T1)))), "left"), ["sub_a1"]);
	Object.assign(w.fake.subscriptions.get("sub_a1") as object, { status: "active" });
	assert.equal(reason(await w.a.submit({ requester: w.role.gm, task, draft: draft(p1.request), at: T1 })), "ok", "a return its requester resubmitted");
});

test("Billing resume: once the owner rejects a pause's resume, no direct submit opens another, whoever asks", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	ok(await w.a.decide({ request: resume?.id as never, approver: w.role.owner, outcome: { outcome: "rejected", reason: "keep paused" }, at: T1 }));
	const task = await taskOf(w);
	for (const title of ["worker", "gm", "compliance"] as const) {
		const d = await w.a.submit({ requester: w.role[title], task, draft: { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause: pause.request, expires_at: WEEK }, at: T1 });
		assert.equal(reason(d), "resume_rejected", title);
	}
	assert.deepEqual((await w.resumeOf(pause.request)).map((r) => r.state), ["rejected"]);
	assert.deepEqual(stateOf(w), { sub_a1: ["active", "void", null] });
});

test("Billing resume: a rejection blocks every later submit for its pause, also when someone other than the pause's requester asked for the rejected one, until the owner's next owner.resume opens a fresh one", async () => {
	const w = await world();
	for (const id of ["sub_a1", "sub_b1"]) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	// sub_b1 falls past due during the stop, so the first resume leaves it, and the GM asks again for it alone.
	Object.assign(w.fake.subscriptions.get("sub_b1") as object, { status: "past_due" });
	const [first] = await w.resumeOf(pause.request);
	assert.deepEqual(named(ok(await w.ex.execute(ok(await w.approveResume(String(first?.id), T1)))), "left"), ["sub_b1"]);
	const task = await taskOf(w);
	const draft = { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause: pause.request, expires_at: WEEK };
	const gm = ok(await w.a.submit({ requester: w.role.gm, task, draft, at: T1 }));
	ok(await w.a.decide({ request: gm.request, approver: w.role.owner, outcome: { outcome: "rejected", reason: "keep it paused" }, at: T1 }));
	assert.equal(reason(await directResume(w, pause.request, task)), "resume_rejected");
	ok(await w.a.releaseHold({ hold: ok(await businessStop(w)), by: w.role.owner, at: T1 }));
	const resumes = await w.resumeOf(pause.request);
	assert.deepEqual(resumes.map((r) => r.state), ["ready", "rejected", "pending_approval"], "the owner's owner.resume opens a fresh one");
	assert.deepEqual(resumes[2]?.action.restores, resumes[1]?.action.restores, "for what the first run left");
	assert.equal(reason(await directResume(w, pause.request, task)), "resume_open");
});

test("Billing resume: while a returned resume waits, a submit for its pause is refused unless the returned one's requester resubmits it", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [first] = await w.resumeOf(pause.request);
	ok(await w.a.decide({ request: first?.id as never, approver: w.role.owner, outcome: { outcome: "returned", fields: ["expires_at"] }, at: T1 }));
	const task = await taskOf(w);
	const draft = { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause: pause.request, expires_at: WEEK };
	const submit = (title: "worker" | "gm" | "compliance", resubmits?: string) => w.a.submit({ requester: w.role[title], task, draft, at: T1, ...(resubmits ? { resubmits: resubmits as ActionRequestId } : {}) });
	for (const title of ["worker", "gm", "compliance"] as const) assert.equal(reason(await submit(title)), "resume_returned", `${title}: a fresh submit`);
	for (const title of ["worker", "gm"] as const) assert.equal(reason(await submit(title, first?.id)), "resume_returned", `${title}: not the returned one's requester`);
	assert.deepEqual((await w.resumeOf(pause.request)).map((r) => r.state), ["returned"]);
	assert.deepEqual(ok(await submit("compliance", first?.id)).approvers, ["owner"]);
	assert.deepEqual((await w.resumeOf(pause.request)).map((r) => r.state), ["returned", "pending_approval"]);
});

// Only a billing.resume of the same pause from the returned one's requester answers a return. resubmits is a field any
// submitter sets, so a request of another kind, or for another pause, that names the return leaves it standing.
for (const [who, title] of [["its requester", "compliance"], ["a role that never asked for it", "worker"]] as const) {
	test(`Billing resume: a billing.pause from ${who} whose resubmits names a returned resume leaves the return standing`, async () => {
		const w = await world();
		w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
		const stop = ok(await businessStop(w));
		const pause = ok(await w.pauseRequest(true));
		ok(await w.ex.execute(pause.cap));
		ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
		const [first] = await w.resumeOf(pause.request);
		ok(await w.a.decide({ request: first?.id as never, approver: w.role.owner, outcome: { outcome: "returned", fields: ["expires_at"] }, at: T1 }));
		const task = await taskOf(w);
		const pauseDraft = { kind: "billing.pause", entity: w.entity, business: w.business, connector: w.connector, void_open_invoices: false, expires_at: WEEK };
		ok(await w.a.submit({ requester: w.role[title], task, draft: pauseDraft, at: T1, resubmits: first?.id as ActionRequestId }));
		const draft = { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause: pause.request, expires_at: WEEK };
		assert.equal(reason(await w.a.submit({ requester: w.role.worker, task, draft, at: T1 })), "resume_returned");
	});
}

test("Billing resume: a billing.resume for another pause whose resubmits names a returned resume leaves that return standing", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const p1 = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(p1.cap));
	w.fake.subscriptions.set("sub_b1", { status: "active", paused: null });
	const p2 = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(p2.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [[r1], [r2]] = [await w.resumeOf(p1.request), await w.resumeOf(p2.request)];
	ok(await w.a.decide({ request: r1?.id as never, approver: w.role.owner, outcome: { outcome: "returned", fields: ["expires_at"] }, at: T1 }));
	// p2's resume runs and leaves sub_b1, which fell past due, so a fresh submit for p2 resolves.
	Object.assign(w.fake.subscriptions.get("sub_b1") as object, { status: "past_due" });
	ok(await w.ex.execute(ok(await w.approveResume(String(r2?.id), T1))));
	Object.assign(w.fake.subscriptions.get("sub_b1") as object, { status: "active" });
	const task = await taskOf(w);
	const draft = (pause: string) => ({ kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause, expires_at: WEEK });
	ok(await w.a.submit({ requester: w.role.compliance, task, draft: draft(p2.request), at: T1, resubmits: r1?.id as ActionRequestId }));
	assert.equal(reason(await w.a.submit({ requester: w.role.worker, task, draft: draft(p1.request), at: T1 })), "resume_returned");
});

test("Billing resume: a submit records only the fields a submitter may set, so a supersedes, reason or other field it carries records nothing and a return still blocks a fresh submit", async () => {
	const w = await world();
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [first] = await w.resumeOf(pause.request);
	ok(await w.a.decide({ request: first?.id as never, approver: w.role.owner, outcome: { outcome: "returned", fields: ["expires_at"] }, at: T1 }));
	const task = await taskOf(w);
	// A runner that forwards an agent's JSON hands submit whatever fields the agent wrote.
	const draft = { kind: "billing.pause", entity: w.entity, business: w.business, connector: w.connector, void_open_invoices: false, expires_at: WEEK };
	const forged = { requester: w.role.compliance, task, draft, at: T1, supersedes: [first?.id], reason: "owner_resume", note: "forged" };
	const sub = ok(await w.a.submit(forged as unknown as Parameters<typeof w.a.submit>[0]));
	const requested = (await s.admin.query("select payload from event where type = 'action.requested' and payload ->> 'action_request' = $1", [sub.request])).rows[0]?.payload;
	assert.deepEqual(Object.keys(requested).sort(), ["action_request", "digest", "kind", "requester"]);
	assert.equal(reason(await w.a.submit({ requester: w.role.worker, task, draft: { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause: pause.request, expires_at: WEEK }, at: T1 })), "resume_returned");
});

// A pause whose first resume the owner rejected, and the fresh one the owner's next owner.resume opened.
async function rejectedThenFresh(w: Awaited<ReturnType<typeof world>>, subs: string[]) {
	for (const id of subs) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [first] = await w.resumeOf(pause.request);
	ok(await w.a.decide({ request: first?.id as never, approver: w.role.owner, outcome: { outcome: "rejected", reason: "keep paused" }, at: T1 }));
	ok(await w.a.releaseHold({ hold: ok(await businessStop(w)), by: w.role.owner, at: T1 }));
	const [, fresh] = await w.resumeOf(pause.request);
	return { pause: pause.request, fresh: String(fresh?.id) };
}

test("Billing resume: after a rejection, a resubmit is refused too, also of the owner's fresh one that the owner then returned", async () => {
	const w = await world();
	const { pause, fresh } = await rejectedThenFresh(w, ["sub_a1"]);
	ok(await w.a.decide({ request: fresh as never, approver: w.role.owner, outcome: { outcome: "returned", fields: ["expires_at"] }, at: T1 }));
	const draft = { kind: "billing.resume", entity: w.entity, business: w.business, connector: w.connector, pause, expires_at: WEEK };
	assert.equal(reason(await w.a.submit({ requester: w.role.compliance, task: await taskOf(w), draft, at: T1, resubmits: fresh as ActionRequestId })), "resume_rejected");
});

test("Billing resume: a rejection keeps blocking submits after the owner's fresh one ran and left a subscription", async () => {
	const w = await world();
	const { pause, fresh } = await rejectedThenFresh(w, ["sub_a1", "sub_b1"]);
	Object.assign(w.fake.subscriptions.get("sub_b1") as object, { status: "past_due" });
	assert.deepEqual(named(ok(await w.ex.execute(ok(await w.approveResume(fresh, T1)))), "left"), ["sub_b1"]);
	Object.assign(w.fake.subscriptions.get("sub_b1") as object, { status: "active" });
	assert.equal(reason(await directResume(w, pause)), "resume_rejected");
});

// Main's pause (79dda82) recorded each restore with no `expect`: the pause_collection the subscription had, here none.
async function withMainRestores<T>(run: () => Promise<T>): Promise<T> {
	const runbook = Stripe.prototype.runbook;
	Stripe.prototype.runbook = async function (this: Stripe, action, key, read, now) {
		const steps = await runbook.call(this, action, key, read, now);
		return steps.map((x) => (x.restore ? { ...x, restore: { operation: "pause", params: x.restore.params, query: {}, body: { pause_collection: "" }, key: null } as never } : x));
	};
	try {
		return await run();
	} finally {
		Stripe.prototype.runbook = runbook;
	}
}

test("Billing resume: a restore main's pause stored with no expect is left as it is, and the next owner.resume opens a fresh resume for it", async () => {
	const w = await world();
	for (const id of ABC) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	await withMainRestores(() => w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	assert.deepEqual((resume?.action.restores as object[]).map((r) => Object.keys(r).sort().join()), ABC.map(() => "body,key,operation,params,query"));
	const out = ok(await w.ex.execute(ok(await w.approveResume(String(resume?.id), T1))));
	assert.deepEqual([out.state, named(out, "left")], ["applied", ABC]);
	assert.deepEqual(stateOf(w), Object.fromEntries(ABC.map((id) => [id, ["active", "void", null]])));
	ok(await w.a.releaseHold({ hold: ok(await businessStop(w)), by: w.role.owner, at: T1 }));
	const resumes = await w.resumeOf(pause.request);
	assert.deepEqual(resumes.map((r) => r.state), ["ready", "pending_approval"]);
	assert.deepEqual(restored(resumes[1]), ABC);
});

// A transport whose process dies right after the call `crash.on` matches reaches the fake.
class Crash extends Error {}
function crashing() {
	const crash = { on: null as RegExp | null };
	const wrap = (fake: FakeStripe): Transport => ({
		async send(r) {
			const answer = await fake.send(r);
			if (crash.on?.test(`${r.method} ${r.path}`)) {
				crash.on = null;
				throw new Crash("the executor process died");
			}
			return answer;
		},
	});
	return { crash, wrap };
}

test("Billing resume: recover() finishes a crashed resume whose restores main's pause stored with no expect, and the refund crashed after it", async () => {
	const { crash, wrap } = crashing();
	const w = await world(wrap);
	for (const id of ABC) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	await withMainRestores(() => w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	const cap = ok(await w.approveResume(String(resume?.id), T1));
	crash.on = /^GET \/v1\/subscriptions$/;
	await assert.rejects(w.ex.execute(cap), Crash);
	// A refund claimed after it crashes too: recover() must reach it after the resume.
	const sale = w.fake.pay(4900);
	await w.deliver(sale);
	const refund = ok(await w.refundRequest(sale.charge, 1000));
	crash.on = /^POST \/v1\/refunds$/;
	await assert.rejects(w.ex.execute(refund.cap), Crash);
	const outcomes = Object.fromEntries((await w.ex.recover()).map((o) => [o.capability, o.outcome]));
	assert.deepEqual(Object.keys(outcomes).sort(), [cap.payload.capability, refund.cap.payload.capability].sort());
	const done = outcomes[cap.payload.capability];
	assert.deepEqual([done?.state, named(done, "left")], ["applied", ABC]);
	assert.equal(outcomes[refund.cap.payload.capability]?.state, "succeeded");
});

test("Executor: recover() recovers every claimed capability of the entity when one of them throws, then reports the one that threw", async () => {
	const { crash, wrap } = crashing();
	const w = await world(wrap);
	w.fake.subscriptions.set("sub_a1", { status: "active", paused: null });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	ok(await w.ex.execute(pause.cap));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	const bad = { request: resume?.id as ActionRequestId, cap: ok(await w.approveResume(String(resume?.id), T1)) };
	crash.on = /^GET \/v1\/subscriptions$/;
	await assert.rejects(w.ex.execute(bad.cap), Crash);
	const sale = w.fake.pay(4900);
	await w.deliver(sale);
	const refund = ok(await w.refundRequest(sale.charge, 1000));
	crash.on = /^POST \/v1\/refunds$/;
	await assert.rejects(w.ex.execute(refund.cap), Crash);
	const runbook = Stripe.prototype.runbook;
	Stripe.prototype.runbook = async () => {
		throw new Error("a stored action this adapter cannot read");
	};
	try {
		await assert.rejects(w.ex.recover(), (e: unknown) => e instanceof AggregateError && e.errors.length === 1 && e.message.includes(bad.cap.payload.capability));
	} finally {
		Stripe.prototype.runbook = runbook;
	}
	const final = async (request: ActionRequestId) => (await pauseTrail(w, request)).triggers;
	assert.deepEqual(await final(refund.request), ["result_unknown", "effect_found"]);
	assert.deepEqual(await final(bad.request), ["result_unknown"], "the one that threw is still open for the next recover()");
});

test("Billing resume: a subscription the merchant paused on a timer after a pause write that never arrived is restored to that timer", async () => {
	const h = onPost("/v1/subscriptions/sub_b1", "dropped");
	const w = await world(h.wrap);
	for (const id of ABC) w.fake.subscriptions.set(id, { status: "active", paused: null });
	const timer = Math.floor(Date.parse(WEEK) / 1000) + 30 * 86_400;
	h.hook.then = async () => void w.fake.subscriptions.set("sub_b1", { status: "active", paused: "mark_uncollectible", resumes_at: timer });
	const stop = ok(await businessStop(w));
	const pause = ok(await w.pauseRequest(true));
	assert.equal(ok(await w.ex.execute(pause.cap)).state, "applied");
	assert.deepEqual(stateOf(w).sub_b1, ["active", "mark_uncollectible", null], "the resend made the merchant's pause indefinite");
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	const [resume] = await w.resumeOf(pause.request);
	assert.deepEqual(restored(resume), ABC);
	const out = ok(await w.ex.execute(ok(await w.approveResume(String(resume?.id), T1))));
	assert.deepEqual(named(out, "left"), []);
	assert.deepEqual(stateOf(w), { sub_a1: ["active", null, null], sub_b1: ["active", "mark_uncollectible", timer], sub_c1: ["active", null, null] });
});

for (const voidOpen of [false, true]) {
	test(`Billing pause and resume, void_open_invoices ${voidOpen}: a subscription the merchant paused stays exactly as it was, and the resume puts every other back`, async () => {
		const w = await world();
		const t1 = Math.floor(Date.parse(T1) / 1000);
		const before = {
			sub_plain1: { status: "active", paused: null, resumes_at: null },
			sub_trial1: { status: "trialing", paused: null, resumes_at: null },
			sub_mkd1: { status: "active", paused: "keep_as_draft", resumes_at: null },
			sub_mvd1: { status: "active", paused: "void", resumes_at: null },
			sub_mvdT1: { status: "active", paused: "void", resumes_at: t1 + 40 * 86_400 },
			sub_munc1: { status: "active", paused: "mark_uncollectible", resumes_at: null },
		};
		for (const [id, x] of Object.entries(before)) w.fake.subscriptions.set(id, { ...x });
		const start = stateOf(w);
		const stop = ok(await businessStop(w));
		const pause = ok(await w.pauseRequest(voidOpen));
		ok(await w.ex.execute(pause.cap));
		const during = stateOf(w);
		for (const id of ["sub_mkd1", "sub_mvd1", "sub_munc1"]) assert.deepEqual(during[id], start[id], `${id} during the stop`);
		assert.deepEqual(during.sub_mvdT1, ["active", "void", null]);
		assert.deepEqual(during.sub_plain1, ["active", voidOpen ? "void" : "keep_as_draft", null]);
		ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
		const [resume] = await w.resumeOf(pause.request);
		assert.deepEqual(restored(resume), ["sub_mvdT1", "sub_plain1", "sub_trial1"]);
		ok(await w.ex.execute(ok(await w.approveResume(String(resume?.id), T1))));
		assert.deepEqual(stateOf(w), start);
	});
}

const OFFER = { order: "ord_chk1", name: "Fixture", amount_cents: 4900, success_url: "https://shop.example.com/ok", cancel_url: "https://shop.example.com/no" };

test("G-43: a venture winding down or closed opens no checkout, refused by name before Stripe is called, and an operating one still opens", async () => {
	const w = await world();
	assert.match(await openCheckout(w.receiver, { ...OFFER, order: "ord_open_a" }), /^https:\/\/checkout\.stripe\.com\//, "an operating venture opens one");
	const sent = w.fake.received.length;
	// The state alone, past the transition trigger, which this test is not about.
	const moveTo = async (state: string) => {
		const c = await s.admin.connect();
		try {
			await c.query("begin");
			await c.query("set local session_replication_role = replica");
			await c.query("update business set state = $1 where id = $2", [state, w.business]);
			await c.query("commit");
		} finally {
			c.release();
		}
	};
	for (const [state, reason] of [["winding_down", "venture_winding_down"], ["commercially_closed", "venture_closed"], ["financially_closed", "venture_closed"]] as const) {
		await moveTo(state);
		await assert.rejects(openCheckout(w.receiver, { ...OFFER, order: `ord_${state}` }), (e: unknown) => e instanceof CheckoutRefused && e.reason === reason, state);
	}
	assert.equal(w.fake.received.length, sent, "no refused checkout reached Stripe");
});
// Every provider.called row of the connector, the capability-free ones included.
const calledRows = async (w: Awaited<ReturnType<typeof world>>) => Number((await s.admin.query("select count(*) from event where type = 'provider.called' and payload ->> 'connector' = $1", [w.connector])).rows[0].count);

test("G-70: every Stripe call, a payout's item reads and checkout included, has its provider.called row first, and none leaves after the owner stop", async () => {
	const w = await world();
	await w.deliver(w.fake.pay(4900));
	w.salesClock.t += DAY;
	assert.deepEqual(await w.deliver(w.fake.payout(2)), { status: 200, stored: true });
	assert.match(await openCheckout(w.receiver, OFFER), /^https:\/\/checkout\.stripe\.com\//);
	assert.ok(w.fake.received.length >= 2);
	assert.equal(await calledRows(w), w.fake.received.length, "one provider.called row per call");
	// A write a capability covers never leaves without one.
	const refund = { operation: "refund", params: {}, query: {}, body: { charge: "ch_x1", amount: 100 }, key: "k1" };
	assert.deepEqual(await w.ex.call(w.connector, refund), { ok: false, reason: "disallowed" });
	assert.equal(await calledRows(w), w.fake.received.length);
	// A stop on another business, or on one action class, leaves these calls alone.
	const other = await world();
	ok(await other.a.stop({ scope: { scope: "business", business: other.business, except: [] }, owner: other.role.owner, at: T1 }));
	ok(await w.a.stop({ scope: { scope: "action_class", business: w.business, kind: "refund" }, owner: w.role.owner, at: T1 }));
	assert.match(await openCheckout(w.receiver, { ...OFFER, order: "ord_chk3" }), /^https:/);
	// After the owner stops the business, nothing reaches Stripe: the payout waits for Stripe's next delivery.
	await w.deliver(w.fake.pay(2000));
	ok(await w.a.stop({ scope: { scope: "business", business: w.business, except: [] }, owner: w.role.owner, at: T1 }));
	const sent = w.fake.received.length;
	const p = w.fake.payout(2);
	assert.deepEqual(await w.deliver(p), { status: 503, stored: false, reason: "blocked" });
	await assert.rejects(openCheckout(w.receiver, { ...OFFER, order: "ord_chk2" }), /blocked/);
	assert.equal(w.fake.received.length, sent, "no call after owner.stop");
	assert.equal(await calledRows(w), sent);
	assert.equal((await s.admin.query("select from processor_event where payout = $1", [p.payout])).rowCount, 0);
});

test("Backfill: after a stop longer than Stripe's webhook retries, the sales and payouts no webhook brought are read from Stripe's events and stored once", async () => {
	const w = await world();
	const first = w.fake.pay(4900);
	await w.deliver(first);
	// A sale before the stop whose webhook never came is older than the backfill's start, and stays out of it.
	w.fake.pay(1200);
	w.salesClock.t += DAY;
	const since = Math.floor(w.salesClock.t / 1000);
	const stop = ok(await businessStop(w));
	const sale = w.fake.pay(2500);
	w.salesClock.t += DAY;
	const payout = w.fake.payout(2);
	assert.deepEqual(await w.deliver(payout), { status: 503, stored: false, reason: "blocked" });
	const sent = w.fake.received.length;
	assert.deepEqual(await backfill(w.receiver, since), { stored: 0, refused: "blocked", truncated: [], items: [] }, "nothing is read under the stop");
	assert.equal(w.fake.received.length, sent);
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
	// Stripe gave up on both webhooks during the stop. The backfill finds them.
	assert.deepEqual(await backfill(w.receiver, since), { stored: 2, refused: null, truncated: [], items: [] });
	const rows = async () => (await s.admin.query("select type, charge, payout from processor_event where connector = $1 order by type", [w.connector])).rows.map((x) => `${x.type} ${x.charge ?? x.payout}`);
	assert.deepEqual(await rows(), [`charge.succeeded ${first.charge}`, `charge.succeeded ${sale.charge}`, `payout.paid ${payout.payout}`].sort());
	// A late webhook, which Stripe signs anew, and a second backfill, store nothing more.
	const late = (d: { body: string }) => {
		const e = JSON.parse(d.body);
		return w.fake.delivery(e.type, e.data.object, e.id);
	};
	assert.deepEqual(await w.deliver(late(sale)), { status: 200, stored: false });
	assert.deepEqual(await w.deliver(late(payout)), { status: 200, stored: false });
	assert.deepEqual(await backfill(w.receiver, since), { stored: 0, refused: null, truncated: [], items: [] });
	assert.equal(await calledRows(w), w.fake.received.length, "every read has its provider.called row");
});

test("Backfill: each event type is read on its own, payouts first, and stored as read; a type past maxPages keeps what it read and records backfill.truncated, and the others still run", async () => {
	const w = await world();
	const since = Math.floor(w.salesClock.t / 1000);
	w.salesClock.t += 1000;
	w.fake.pay(500);
	const payout = w.fake.payout(2);
	for (let i = 0; i < 250; i++) w.fake.pay(100);
	const reads = w.fake.received.length;
	assert.deepEqual(await backfill({ ...w.receiver, maxPages: 2 }, since), { stored: 201, refused: null, truncated: ["charge.succeeded"], items: [] });
	const listed = w.fake.received.slice(reads).filter((r) => r.path === "/v1/events");
	assert.deepEqual([...new Set(listed.map((r) => r.query.type))], ["payout.paid", "payout.reconciliation_completed", "charge.succeeded", "charge.refunded", "charge.dispute.created"]);
	assert.ok(listed.length > 4 && listed.every((r) => r.query["created[gte]"] === String(since)), "every page, a continuation too, reads from `since`");
	assert.equal((await s.admin.query("select count(*)::int as n from processor_event where connector = $1 and type = 'charge.succeeded'", [w.connector])).rows[0].n, 200);
	assert.equal((await s.admin.query("select count(*)::int as n from processor_event where connector = $1 and payout = $2", [w.connector, payout.payout])).rows[0].n, 1);
	const gaps = (await s.admin.query("select business, payload from event where type = 'backfill.truncated'")).rows;
	assert.deepEqual(gaps, [{ business: w.business, payload: { connector: w.connector, list: "events", type: "charge.succeeded", since: new Date(since * 1000).toISOString(), pages: 2 } }]);
});

test("Backfill: with no since it reads the last 30 days, and a payout whose reconciliation only payout.reconciliation_completed reports is stored", async () => {
	const w = await world();
	w.fake.pay(700);
	w.salesClock.t += 20 * DAY;
	const recent = w.fake.pay(800);
	const payout = w.fake.payout(2, false);
	w.fake.reconcile(payout.payout);
	w.salesClock.t += 11 * DAY;
	assert.deepEqual(await backfill(w.receiver), { stored: 2, refused: null, truncated: [], items: [] });
	const rows = (await s.admin.query("select type, charge, payout from processor_event where connector = $1 order by type", [w.connector])).rows.map((x) => `${x.type} ${x.charge ?? x.payout}`);
	assert.deepEqual(rows, [`charge.succeeded ${recent.charge}`, `payout.reconciliation_completed ${payout.payout}`]);
});

test("Backfill: an events list out of newest-first order is read to its end, so no event after an older one is missed", async () => {
	const w = await world();
	const since = Math.floor(w.salesClock.t / 1000);
	// The sales are 20 days after `since`, so the event listed among them is weeks older than its page.
	w.salesClock.t += 20 * DAY;
	for (let i = 0; i < 150; i++) w.fake.pay(100);
	const oldest = w.fake.events[w.fake.events.length - 1] as { id: string; type: string; created: number };
	// Listed after newer ones, and still inside the created[gte] window, so only reading to the end stores it.
	w.fake.events.splice(40, 0, { ...oldest, id: "evt_older00000001", created: since + 1 });
	assert.deepEqual(await backfill(w.receiver, since), { stored: 151, refused: null, truncated: [], items: [] });
});

test("Backfill: a payout whose items run past maxPages is recorded as cut, not stored, and names its event and list; the rest of its type is kept", async () => {
	const w = await world(pairs);
	const since = Math.floor(w.salesClock.t / 1000);
	w.salesClock.t += 1000;
	w.fake.pay(500);
	const small = w.fake.payout(2);
	for (let i = 0; i < 5; i++) w.fake.pay(100);
	const big = w.fake.payout(2);
	assert.deepEqual(await backfill({ ...w.receiver, maxPages: 2 }, since), { stored: 7, refused: null, truncated: [], items: [big.payout] });
	const payouts = (await s.admin.query("select payout from processor_event where connector = $1 and payout is not null", [w.connector])).rows.map((r) => r.payout);
	assert.deepEqual(payouts, [small.payout]);
	const cut = (await s.admin.query("select business, payload from event where type = 'backfill.truncated' and business = $1", [w.business])).rows;
	assert.deepEqual(cut, [{ business: w.business, payload: { connector: w.connector, list: "balance_transactions", type: "payout.paid", event: JSON.parse(big.body).id, payout: big.payout, pages: 2 } }]);
});

test("Backfill: only events created at or after `since` are read, so older ones cost no read and report no gap", async () => {
	const w = await world();
	for (let i = 0; i < 250; i++) w.fake.pay(100);
	w.salesClock.t += 3_600_000;
	const since = Math.floor(w.salesClock.t / 1000);
	for (let i = 0; i < 3; i++) w.fake.pay(100);
	const reads = w.fake.received.length;
	assert.deepEqual(await backfill({ ...w.receiver, maxPages: 2 }, since), { stored: 3, refused: null, truncated: [], items: [] });
	const events = w.fake.received.slice(reads).filter((r) => r.path === "/v1/events");
	assert.deepEqual(
		events.map((r) => [r.query.type, r.query["created[gte]"]]),
		["payout.paid", "payout.reconciliation_completed", "charge.succeeded", "charge.refunded", "charge.dispute.created"].map((type) => [type, String(since)]),
	);
	assert.equal((await s.admin.query("select from event where type = 'backfill.truncated' and entity = $1", [w.entity])).rowCount, 0);
});

// Balance transactions answer two to a page, so a payout of five sales and itself takes three pages.
const pairs = (fake: FakeStripe): Transport => ({
	send(req) {
		fake.pageSize = req.path === "/v1/balance_transactions" ? 2 : 100;
		return fake.send(req);
	},
});
const cutsOf = async (w: Awaited<ReturnType<typeof world>>) => (await s.admin.query("select policy_version, payload from event where type = 'backfill.truncated' and entity = $1 order by seq", [w.entity])).rows;

test("Receive: a payout webhook whose items run past maxPages answers 200, stores nothing and records its cut once, under the latest policy; a backfill with room stores it once", async () => {
	const w = await world(pairs);
	const latest = newId("policy_version");
	await s.admin.query("insert into policy_version (id, entity, version, document, signature) select $1, entity, 2, document, signature from policy_version where entity = $2 and version = 1", [latest, w.entity]);
	const since = Math.floor(w.salesClock.t / 1000);
	w.salesClock.t += 1000;
	for (let i = 0; i < 5; i++) w.fake.pay(100);
	const big = w.fake.payout(2);
	const tight = { ...w.receiver, maxPages: 2 };
	for (let i = 0; i < 3; i++) assert.deepEqual(await receive(tight, big.header, big.body), { status: 200, stored: false, reason: "items_truncated" }, `delivery ${i + 1}`);
	for (let i = 0; i < 2; i++) assert.deepEqual(await backfill(tight, since), { stored: i ? 0 : 5, refused: null, truncated: [], items: [big.payout] });
	const cut = { connector: w.connector, list: "balance_transactions", type: "payout.paid", event: JSON.parse(big.body).id, payout: big.payout, pages: 2 };
	assert.deepEqual(await cutsOf(w), [{ policy_version: latest, payload: cut }], "one cut for the payout, however often it is met");
	assert.equal((await s.admin.query("select from processor_event where payout = $1", [big.payout])).rowCount, 0);
	// The payout stays out, so its bank line matches nothing and goes to suspense, for the Controller to explain.
	const arrival = new Date(SALE_AT + 3 * DAY).toISOString().slice(0, 10);
	assert.deepEqual(await importStatement(w.db, w.ctx, [line(big.amount, arrival)], new Date().toISOString() as Instant, { owner: w.role.controller, deadline: WEEK }), { matched: 0, suspense: 1, duplicates: 0 });
	// A backfill whose maxPages fits its items, within Stripe's 30 days, stores it once.
	assert.deepEqual(await backfill(w.receiver, since), { stored: 1, refused: null, truncated: [], items: [] });
	const stored = (await s.admin.query("select items from processor_event where payout = $1", [big.payout])).rows;
	assert.deepEqual(stored.map((r) => r.items.length), [5]);
});

test("Receive: deliveries of one cut payout and a backfill at the same moment record its cut once", async () => {
	const w = await world(pairs);
	const tight = { ...w.receiver, maxPages: 2 };
	for (let round = 1; round <= 4; round++) {
		w.salesClock.t += 1000;
		for (let i = 0; i < 5; i++) w.fake.pay(100);
		const big = w.fake.payout(2);
		await Promise.all([receive(tight, big.header, big.body), receive(tight, big.header, big.body), backfill(tight)]);
		const cuts = (await cutsOf(w)).filter((r) => r.payload.payout === big.payout);
		assert.equal(cuts.length, 1, `round ${round}`);
	}
});

test("Backfill: a payout whose items only payout.reconciliation_completed lets it read, and that run past maxPages, is an items cut of that event, not a gap in its type", async () => {
	const w = await world(pairs);
	const since = Math.floor(w.salesClock.t / 1000);
	w.salesClock.t += 1000;
	for (let i = 0; i < 5; i++) w.fake.pay(100);
	const big = w.fake.payout(2, false);
	const done = w.fake.reconcile(big.payout);
	assert.deepEqual(await backfill({ ...w.receiver, maxPages: 2 }, since), { stored: 5, refused: null, truncated: [], items: [big.payout] });
	assert.deepEqual(
		(await cutsOf(w)).map((r) => r.payload),
		[{ connector: w.connector, list: "balance_transactions", type: "payout.reconciliation_completed", event: JSON.parse(done.body).id, payout: big.payout, pages: 2 }],
	);
});

// Which guards stop a call no capability covers (G-20): a payout's item read and a hosted checkout, at 4fca6c3 and now.
// Stops are unchanged. Holds stopped nothing before; now the executor's call() runs core's blockedBy(), so a hold
// freezes what docs/spec/03-domain-model.md#holds says: a connector or portfolio hold every call, a business or
// entity hold every external write, so checkout but not a read, and an action-class hold only its own kind.
type W = Awaited<ReturnType<typeof world>>;
// A guard on the other entity is placed, and lifted, by that entity's own owner or compliance role.
type Guard = { name: string; place: (w: W, other: W) => Promise<{ hold: string; by: W }>; read: [before: boolean, after: boolean]; checkout: [before: boolean, after: boolean] };
const stopOn =
	(scope: (w: W, other: W) => object, theirs = false) =>
	async (w: W, other: W) => {
		const by = theirs ? other : w;
		return { hold: ok(await by.a.stop({ scope: scope(w, other) as never, owner: by.role.owner, at: T1 })), by };
	};
const holdOn =
	(scope: (w: W, other: W) => object, theirs = false) =>
	async (w: W, other: W) => {
		const by = theirs ? other : w;
		return { hold: ok(await by.a.placeHold({ scope: scope(w, other) as never, class: "compliance", by: by.role.compliance, at: T1 })), by };
	};
// [before, after]: true when the guard blocks the call.
const GUARDS: Guard[] = [
	{ name: "portfolio stop", place: stopOn(() => ({ scope: "portfolio" })), read: [true, true], checkout: [true, true] },
	{ name: "entity stop", place: stopOn((w) => ({ scope: "entity", entity: w.entity })), read: [true, true], checkout: [true, true] },
	{ name: "entity stop on another entity", place: stopOn((_, o) => ({ scope: "entity", entity: o.entity }), true), read: [false, false], checkout: [false, false] },
	{ name: "business stop", place: stopOn((w) => ({ scope: "business", business: w.business, except: ["refund", "billing.pause"] })), read: [true, true], checkout: [true, true] },
	{ name: "business stop on another business", place: stopOn((_, o) => ({ scope: "business", business: o.business, except: [] }), true), read: [false, false], checkout: [false, false] },
	{ name: "action-class stop", place: stopOn((w) => ({ scope: "action_class", business: w.business, kind: "refund" })), read: [false, false], checkout: [false, false] },
	{ name: "portfolio hold", place: holdOn(() => ({ scope: "portfolio" })), read: [false, true], checkout: [false, true] },
	{ name: "entity hold", place: holdOn((w) => ({ scope: "entity", entity: w.entity })), read: [false, false], checkout: [false, true] },
	{ name: "business compliance hold", place: holdOn((w) => ({ scope: "business", business: w.business, except: [] })), read: [false, false], checkout: [false, true] },
	{ name: "business hold that lets refunds through", place: holdOn((w) => ({ scope: "business", business: w.business, except: ["refund"] })), read: [false, false], checkout: [false, true] },
	{ name: "connector hold", place: holdOn((w) => ({ scope: "connector", connector: w.connector })), read: [false, true], checkout: [false, true] },
	{ name: "hold on another connector", place: holdOn((_, o) => ({ scope: "connector", connector: o.connector }), true), read: [false, false], checkout: [false, false] },
	{ name: "action-class hold", place: holdOn((w) => ({ scope: "action_class", business: w.business, kind: "refund" })), read: [false, false], checkout: [false, false] },
];

test("G-20: every hold and stop scope blocks a call no capability covers as blockedBy() decides, and only in its scope", async () => {
	const got: Record<string, { read: boolean; checkout: boolean }> = {};
	const w = await world();
	const other = await world();
	for (const g of GUARDS) {
		await w.deliver(w.fake.pay(4900));
		w.salesClock.t += DAY;
		const { hold, by } = await g.place(w, other);
		const sent = w.fake.received.length;
		const read = (await w.deliver(w.fake.payout(2))).status === 503;
		const afterRead = w.fake.received.length;
		const checkout = await openCheckout(w.receiver, { ...OFFER, order: `ord_g${Object.keys(got).length}` }).then(() => false, (e: Error) => /blocked/.test(e.message));
		got[g.name] = { read, checkout };
		assert.equal(afterRead === sent, read, `${g.name}: a blocked read sends nothing`);
		assert.equal(w.fake.received.length === afterRead, checkout, `${g.name}: a blocked checkout sends nothing`);
		// Lift it, so the next guard and a later test start with none.
		ok(await by.a.releaseHold({ hold: hold as never, by: by.role.owner, at: T1 }));
	}
	assert.deepEqual(got, Object.fromEntries(GUARDS.map((g) => [g.name, { read: g.read[1], checkout: g.checkout[1] }])));
});

// The Live script against the fake Stripe, as the operator runs it against the sandbox, on this suite's cluster.
async function live(...args: string[]): Promise<{ code: number; out: string; left: number }> {
	const admin = Object.assign(new URL(s.url), { pathname: "/postgres" }).toString();
	const scratch = async () => Number((await s.admin.query("select count(*) from pg_database where datname like 'office_treasury_live_%'")).rows[0].count);
	const before = await scratch();
	const r = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("./live.ts", import.meta.url)), "--fake", ...args], { env: { ...process.env, DATABASE_URL: admin } }).then(
		(x) => ({ code: 0, out: x.stdout + x.stderr }),
		(e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }),
	);
	return { ...r, left: (await scratch()) - before };
}

test("Live: the fake run passes, and with a balance transaction no payout carried it stops at once, leaving no scratch database", async () => {
	const pass = await live();
	assert.equal(pass.code, 0, pass.out);
	assert.match(pass.out, /live: PASS/);
	const early = await live("--fake-earlier");
	assert.equal(early.code, 1);
	assert.match(early.out, /live: FAIL the sandbox holds 1 balance transactions no payout has carried yet/);
	assert.doesNotMatch(early.out, /checkout/, "it stops before the checkout opens");
	assert.equal(early.left, 0, "a failed run drops its scratch database");
});

// The writes each adapter sends without a capability. A connector missing here has none, so each of its writes needs a
// row, and a row the database lacks fails this test rather than letting the write record without its action request.
// 0055 (L30): the executor mints a sandboxed task's project token as a GitLab tool operation, with no capability.
const FREE_WRITES: Record<string, readonly string[]> = { stripe: new Stripe().writesWithoutCapability, "m365-mail": MAIL_FREE_WRITES, gitlab: ["tokens.create"] };

test("17-audit: the database's capability_operation rows are every connector manifest's writes its adapter does not send without a capability", async () => {
	const connectors = new URL("../", import.meta.url);
	const writes: string[] = [];
	for (const dir of readdirSync(connectors)) {
		const file = new URL(`${dir}/manifest.json`, connectors);
		if (!existsSync(file)) continue;
		const m = parseManifest(JSON.parse(readFileSync(file, "utf8")));
		if (!m.ok) assert.fail(`${dir}/manifest.json: ${m.errors.join("; ")}`);
		const free = FREE_WRITES[m.value.provider] ?? [];
		for (const [op, o] of Object.entries(m.value.operations)) if (o.effect === "write" && !free.includes(op)) writes.push(`${m.value.provider} ${op}`);
	}
	assert.ok(writes.includes("stripe refund"));
	const rows = (await s.admin.query("select provider || ' ' || operation as k from capability_operation")).rows.map((r) => r.k as string);
	assert.deepEqual(rows.sort(), writes.sort());
});

test("Should-fix 5: a payout's items are read only once Stripe has reconciled it, so a partial list is never stored", async () => {
	const w = await world();
	await w.deliver(w.fake.pay(4900));
	await w.deliver(w.fake.pay(2000));
	w.salesClock.t += DAY;
	const p = w.fake.payout(2, false);
	assert.deepEqual(await w.deliver(p), { status: 200, stored: false, reason: "not_reconciled" });
	assert.ok(!w.fake.received.some((r) => r.path === "/v1/balance_transactions"), "nothing is read before reconciliation");
	assert.deepEqual(await w.deliver(w.fake.reconcile(p.payout)), { status: 200, stored: true });
	await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW);
	const arrival = new Date(SALE_AT + 3 * DAY).toISOString().slice(0, 10);
	assert.deepEqual(await importStatement(w.db, w.ctx, [line(p.amount, arrival)], new Date().toISOString() as Instant, { owner: w.role.controller, deadline: WEEK }), { matched: 1, suspense: 0, duplicates: 0 });
	assert.deepEqual(await w.balances(), { "1000": p.amount, "1100": 0, "4000": -6900, "5100": fee(4900) + fee(2000) });
});

test("Blocker 4: a payout whose refund the ledger never posted goes to suspense, and matches once it did", async () => {
	const arrival = new Date(SALE_AT + 3 * DAY).toISOString().slice(0, 10);
	const bank = (v: Awaited<ReturnType<typeof world>>, amount: number) => importStatement(v.db, v.ctx, [line(amount, arrival)], new Date().toISOString() as Instant, { owner: v.role.controller, deadline: WEEK });
	for (const webhook of [false, true]) {
		const w = await world();
		const sale = w.fake.pay(4900);
		await w.deliver(sale);
		ok(await w.ex.execute(ok(await w.refundRequest(sale.charge, 1000)).cap));
		// Without the webhook, the refund never reaches the ledger.
		if (webhook) await w.deliver(w.fake.refundedDelivery(sale.charge));
		w.salesClock.t += DAY;
		const p = w.fake.payout(2);
		await w.deliver(p);
		await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW);
		assert.deepEqual(await bank(w, p.amount), webhook ? { matched: 1, suspense: 0, duplicates: 0 } : { matched: 0, suspense: 1, duplicates: 0 }, `refund webhook ${webhook}`);
	}
});

test("Blocker 4: a later payout's refund counts with the charge's earlier ones, so a lost second refund still goes to suspense", async () => {
	const w = await world();
	const sale = w.fake.pay(4900);
	await w.deliver(sale);
	ok(await w.ex.execute(ok(await w.refundRequest(sale.charge, 1000)).cap));
	await w.deliver(w.fake.refundedDelivery(sale.charge));
	w.salesClock.t += DAY;
	const first = w.fake.payout(2);
	await w.deliver(first);
	// A second refund on the same charge, whose webhook never arrives, paid out in the next payout.
	ok(await w.ex.execute(ok(await w.refundRequest(sale.charge, 500)).cap));
	await w.deliver(w.fake.pay(2000));
	w.salesClock.t += DAY;
	const second = w.fake.payout(2);
	await w.deliver(second);
	await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW);
	const on = (days: number) => new Date(SALE_AT + days * DAY).toISOString().slice(0, 10);
	const bank = (amount: number, day: string) => importStatement(w.db, w.ctx, [line(amount, day)], new Date().toISOString() as Instant, { owner: w.role.controller, deadline: WEEK });
	assert.deepEqual(await bank(first.amount, on(3)), { matched: 1, suspense: 0, duplicates: 0 });
	assert.deepEqual(await bank(second.amount, on(4)), { matched: 0, suspense: 1, duplicates: 0 });
});

test("Should-fix 7: a refund shrinks the sale's refund holdback, the dispute holdback holds only what is left, and a sale refunded in full holds the dispute fee", async () => {
	const FEE = (MANIFEST.disputes as { fee_cents: number }).fee_cents;
	const w = await world();
	const held = async (v: Awaited<ReturnType<typeof world>>) => [...(await v.t.snapshot(T0)).state.obligations.values()].reduce((x, y) => x + y, 0);
	const refundCloses = iso(SALE_AT + REFUND_WINDOW_DAYS * DAY);
	const full = w.fake.pay(4900);
	const part = w.fake.pay(4900);
	await w.deliver(full);
	await w.deliver(part);
	await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW);
	assert.equal(await held(w), 9800);
	ok(await w.ex.execute(ok(await w.refundRequest(full.charge, 4900)).cap));
	ok(await w.ex.execute(ok(await w.refundRequest(part.charge, 1000)).cap));
	await w.deliver(w.fake.refundedDelivery(full.charge));
	await w.deliver(w.fake.refundedDelivery(part.charge));
	await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW);
	// A refunded payment can still be disputed, and Stripe keeps its dispute fee (05-treasury, receipts and holdbacks).
	assert.equal(await held(w), 3900 + FEE, "the fully refunded sale holds the dispute fee from its refund on, the other what it has left");
	await releaseHoldbacks(w.db, w.ctx, refundCloses, offerOf, WINDOW);
	// 10% of the 3,900 cents left plus the fee, and the fee for the sale refunded in full.
	assert.equal(await held(w), 390 + FEE + FEE);
	// A refund posted before its sale sizes the sale's holdback when the sale posts.
	const v = await world();
	const late = v.fake.pay(4900);
	await v.deliver(late);
	ok(await v.ex.execute(ok(await v.refundRequest(late.charge, 4000)).cap));
	await v.deliver(v.fake.refundedDelivery(late.charge));
	await s.admin.query("update processor_event set received_at = received_at + interval '1 hour' where connector = $1 and type = 'charge.succeeded'", [v.connector]);
	await postProcessorEvents(v.db, v.ctx, offerOf, WINDOW);
	assert.equal(await held(v), 900);
	// A sale whose refund in full posted first holds the dispute fee alone.
	const u = await world();
	const gone = u.fake.pay(4900);
	await u.deliver(gone);
	ok(await u.ex.execute(ok(await u.refundRequest(gone.charge, 4900)).cap));
	await u.deliver(u.fake.refundedDelivery(gone.charge));
	await s.admin.query("update processor_event set received_at = received_at + interval '1 hour' where connector = $1 and type = 'charge.succeeded'", [u.connector]);
	await postProcessorEvents(u.db, u.ctx, offerOf, WINDOW);
	assert.deepEqual((await u.obligations()).map((o) => [o.kind, o.amount, o.closed_at]), [["dispute", FEE, null]]);
});

test("Holdback: a delivery after payment moves each dispute holdback's release to dispute_days after the delivery", async () => {
	const delivered = iso(SALE_AT + 10 * DAY);
	const deliveredOf: OfferOf = () => ({ refund_window_days: REFUND_WINDOW_DAYS, delivered_at: delivered });
	const releases = iso(Date.parse(delivered) + launch.holdbacks.dispute_days * DAY);
	const disputes = async (v: Awaited<ReturnType<typeof world>>) => (await v.obligations()).filter((o) => o.kind === "dispute").map((o) => o.releases_at.toISOString());
	// The dispute holdback that replaces the refund holdback when the refund window closes.
	const w = await world();
	await w.deliver(w.fake.pay(4900));
	await postProcessorEvents(w.db, w.ctx, deliveredOf, WINDOW);
	await releaseHoldbacks(w.db, w.ctx, iso(SALE_AT + REFUND_WINDOW_DAYS * DAY), deliveredOf, WINDOW);
	assert.deepEqual(await disputes(w), [releases]);
	// The dispute fee a sale refunded in full holds from its refund on.
	const u = await world();
	const gone = u.fake.pay(4900);
	await u.deliver(gone);
	await postProcessorEvents(u.db, u.ctx, deliveredOf, WINDOW);
	ok(await u.ex.execute(ok(await u.refundRequest(gone.charge, 4900)).cap));
	await u.deliver(u.fake.refundedDelivery(gone.charge));
	await postProcessorEvents(u.db, u.ctx, deliveredOf, WINDOW);
	assert.deepEqual(await disputes(u), [releases]);
});

test("Blocker 2, G-14: a policy whose dispute_days is shorter than the processor's dispute window is refused where the connector and the holdbacks load it", async () => {
	const w = await world();
	await w.deliver(w.fake.pay(4900));
	const policy = (await s.admin.query("select document from policy_version where id = $1", [w.ctx.policyVersion])).rows[0].document;
	for (const days of [120, 30]) {
		await s.admin.query("insert into policy_version select $1, entity, version + 1, $2, signature from policy_version where entity = $3 order by version desc limit 1", [
			newId("policy_version"),
			{ ...policy, holdbacks: { ...policy.holdbacks, dispute_days: days } },
			w.entity,
		]);
		const loaded = await w.ex.load();
		if (days === 120) {
			assert.deepEqual(loaded.refused, [], "a policy as long as the window loads");
			continue;
		}
		assert.deepEqual(loaded.refused, [{ connector: w.connector, problems: ["holdbacks.dispute_days is 30, shorter than stripe's 120-day dispute window"] }]);
		await assert.rejects(postProcessorEvents(w.db, w.ctx, offerOf, WINDOW), /holdbacks\.dispute_days is 30, shorter than stripe's 120-day dispute window/);
		assert.deepEqual(await w.obligations(), [], "no holdback opens under the short policy");
	}
});

test("Should-fix 9: a payout whose sales never reached the ledger, or that carries an item nobody explains, goes to suspense", async () => {
	const arrival = new Date(SALE_AT + 3 * DAY).toISOString().slice(0, 10);
	const bank = (v: Awaited<ReturnType<typeof world>>, amount: number) => importStatement(v.db, v.ctx, [line(amount, arrival)], new Date().toISOString() as Instant, { owner: v.role.controller, deadline: WEEK });
	// The sale's webhook never arrives, so the payout pays out a sale the ledger never posted.
	const w = await world();
	w.fake.pay(4900);
	w.salesClock.t += DAY;
	const p = w.fake.payout(2);
	await w.deliver(p);
	await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW);
	assert.deepEqual(await bank(w, p.amount), { matched: 0, suspense: 1, duplicates: 0 });
	// Two adjustments that cancel out: the amount adds up, and the items still explain nothing.
	const v = await world();
	await v.deliver(v.fake.pay(4900));
	for (const [id, amount] of [["txn_adjust2", 50], ["txn_adjust3", -50]] as const) v.fake.txns.push({ id, object: "balance_transaction", type: "adjustment", amount, fee: 0, net: amount, source: `adj_${id.slice(-1)}`, payout: null });
	v.salesClock.t += DAY;
	const q = v.fake.payout(2);
	assert.equal(q.amount, 4900 - fee(4900));
	await v.deliver(q);
	await postProcessorEvents(v.db, v.ctx, offerOf, WINDOW);
	assert.deepEqual(await bank(v, q.amount), { matched: 0, suspense: 1, duplicates: 0 });
	// A refund-typed item that adds money is no refund.
	const u = await world();
	const sale = u.fake.pay(4900);
	await u.deliver(sale);
	ok(await u.ex.execute(ok(await u.refundRequest(sale.charge, 1000)).cap));
	const re = u.fake.refunds[0]?.id ?? "";
	u.fake.txns.push({ id: "txn_odd1", object: "balance_transaction", type: "refund", amount: 1000, fee: 0, net: 1000, source: re, payout: null });
	// And a refund Stripe has no record of is no refund either.
	u.fake.txns.push({ id: "txn_odd2", object: "balance_transaction", type: "refund", amount: -300, fee: 0, net: -300, source: "re_unknown1", payout: null });
	u.salesClock.t += DAY;
	const r = u.fake.payout(2);
	await u.deliver(r);
	const items = (await s.admin.query("select items from processor_event where payout = $1", [r.payout])).rows[0].items as { source: string; type: string }[];
	assert.deepEqual(items.filter((i) => i.source === re).map((i) => i.type).sort(), ["other", "refund"]);
	assert.deepEqual(items.filter((i) => i.source === "re_unknown1").map((i) => i.type), ["other"]);
});

test("Should-fix 9: a refund routes on the approval ladder by its amount, and resolves only against a sale", async () => {
	const w = await world();
	const sale = w.fake.pay(20_000);
	await w.deliver(sale);
	const approvers = async (amount: number) => {
		const r = await w.a.submit({ requester: w.role.compliance, task: (await s.admin.query("select id from task where business = $1 limit 1", [w.business])).rows[0].id, draft: { kind: "refund", entity: w.entity, business: w.business, charge: sale.charge, amount_cents: amount, expires_at: WEEK }, at: T1 });
		return ok(r).approvers;
	};
	assert.deepEqual(await approvers(1000), ["gm"]);
	assert.deepEqual(await approvers(10_000), ["director"]);
	// A charge the ledger knows only from its refund webhook, its sale's never stored, is no charge to refund.
	const v = await world();
	const lost = v.fake.pay(4900);
	(v.fake.charges.find((c) => c.id === lost.charge) as { refunded: number }).refunded = 1000;
	await v.deliver(v.fake.refundedDelivery(lost.charge));
	assert.equal((await s.admin.query("select from processor_event where charge = $1 and type = 'charge.refunded'", [lost.charge])).rowCount, 1);
	assert.equal(reason(await v.refundRequest(lost.charge, 100)), "unknown_charge");
});

test("Nits: two refunds approved on one charge before its webhook arrives may not refund more than the charge", async () => {
	const w = await world();
	const sale = w.fake.pay(4900);
	await w.deliver(sale);
	ok(await w.refundRequest(sale.charge, 4900));
	assert.equal(reason(await w.refundRequest(sale.charge, 4900)), "refund_above_charge");
	assert.equal(reason(await w.refundRequest(sale.charge, 1)), "refund_above_charge");
});

test("Should-fix 9: two posters of the same events post each once, and a sale with no billing country opens a case", async () => {
	const w = await world();
	await w.deliver(w.fake.pay(4900, ""));
	await w.deliver(w.fake.pay(2000, "US"));
	const second = await s.control.connect();
	clients.push(second);
	await Promise.all([postProcessorEvents(w.db, w.ctx, offerOf, WINDOW), postProcessorEvents(second, w.ctx, offerOf, WINDOW)]);
	assert.deepEqual(await w.balances(), { "1100": 6900, "4000": -6900 });
	const cases = (await s.admin.query("select payload from event where entity = $1 and type = 'case.opened'", [w.entity])).rows;
	assert.deepEqual(cases.map((c) => c.payload.country), [null]);
});

test("Should-fix 9: a refund runs on its own business's processor connector, never a sibling's", async () => {
	const w = await world();
	const sale = w.fake.pay(4900);
	await w.deliver(sale);
	// A sibling business in the same entity whose live Stripe connector the executor loads first.
	const sibling = newId("business");
	const theirs = "con_00000000000000000000000001" as ConnectorId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Sibling')", [sibling, w.entity]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [theirs, sibling]);
	assert.deepEqual((await w.ex.load()).loaded, [theirs, w.connector]);
	const r = ok(await w.refundRequest(sale.charge, 1000));
	assert.equal(ok(await w.ex.execute(r.cap)).state, "succeeded");
	const on = (await s.admin.query("select distinct payload ->> 'connector' as c from event where type = 'provider.called' and payload ->> 'action_request' = $1", [r.request])).rows.map((x) => x.c);
	assert.deepEqual(on, [w.connector]);
});

test("A9: a verified dispute is stored once, and its posting opens one case for the Controller naming the charge, and the dispute's holdback in place of the sale's", async () => {
	const w = await world();
	const sale = w.fake.pay(4900);
	await w.deliver(sale);
	await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW);
	const disputed = w.fake.dispute(sale.charge, 4900);
	assert.deepEqual(await w.deliver(disputed), { status: 200, stored: true });
	assert.deepEqual(await w.deliver(disputed), { status: 200, stored: false }, "a second delivery stores nothing");
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW), { posted: 1 });
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf, WINDOW), { posted: 0 }, "a second post opens nothing");
	const cases = (await s.admin.query("select payload from event where entity = $1 and type = 'case.opened'", [w.entity])).rows.map((r) => r.payload);
	assert.deepEqual(
		cases.map((c) => [c.reason, c.charge, c.amount_cents, c.answered_by]),
		[["dispute", sale.charge, 4900, "controller"]],
	);
	assert.equal((await s.admin.query("select state from compliance_case where id = $1", [cases[0].case])).rows[0]?.state, "open");
	assert.deepEqual(await w.balances(), { "1100": 4900, "4000": -4900 }, "a dispute posts no entry");
	// The refund holdback closes at the dispute, and the disputed amount plus Stripe's fee is held for dispute_days.
	const fee = PARSED.disputes!.fee_cents;
	assert.deepEqual((await w.obligations()).map((o) => [o.kind, o.amount, o.releases_at.toISOString(), o.closed_at?.toISOString() ?? null]), [
		["refund", 4900, iso(SALE_AT + REFUND_WINDOW_DAYS * DAY), iso(SALE_AT)],
		["dispute", 4900 + fee, iso(SALE_AT + launch.holdbacks.dispute_days * DAY), null],
	]);
	assert.deepEqual(await releaseHoldbacks(w.db, w.ctx, iso(SALE_AT + REFUND_WINDOW_DAYS * DAY), offerOf, WINDOW), { released: 0 }, "the closed refund holdback opens no second dispute holdback");
	assert.deepEqual(await releaseHoldbacks(w.db, w.ctx, iso(SALE_AT + launch.holdbacks.dispute_days * DAY), offerOf, WINDOW), { released: 1 });
});

test("A2, B1: a sale stores the offer, the customer and a keyed payer its checkout named, never the billing email, and a malformed value stores null without losing the sale", async () => {
	const w = await world();
	const key = Buffer.alloc(32, 7);
	const keyed = { ...w.receiver, payerKey: key };
	const digest = "a".repeat(64);
	const customer = newId("customer");
	const good = w.fake.pay(2900, "US", "ord_k1", { offer: digest, customer, email: " Pay.Er@Example.com " });
	const bad = w.fake.pay(2900, "US", "ord_k2", { offer: "not-a-digest", customer: "cus_123", email: "pay.er@example.com" });
	const other = w.fake.pay(2900, "US", "ord_k3", { email: "other@example.com" });
	for (const d of [good, bad, other]) assert.deepEqual(await receive(keyed, d.header, d.body), { status: 200, stored: true });
	const unkeyed = w.fake.pay(2900, "US", "ord_k4", { email: "pay.er@example.com" });
	assert.deepEqual(await w.deliver(unkeyed), { status: 200, stored: true });
	const rows = new Map((await s.admin.query("select charge, offer, customer, payer from processor_event where entity = $1 and type = 'charge.succeeded'", [w.entity])).rows.map((r) => [r.charge, [r.offer, r.customer, r.payer]]));
	const payer = (email: string) => createHmac("sha256", key).update(email).digest("hex");
	assert.deepEqual(
		[good, bad, other, unkeyed].map((d) => rows.get(d.charge)),
		[
			[digest, customer, payer("pay.er@example.com")],
			[null, null, payer("pay.er@example.com")],
			[null, null, payer("other@example.com")],
			[null, null, null],
		],
	);
	const stored = JSON.stringify((await s.admin.query("select * from processor_event where entity = $1", [w.entity])).rows);
	assert.doesNotMatch(stored, /example\.com/i, "no billing email is stored");
});

test("A2: a sale's refund holdback releases on the window offerOf answers for the offer its checkout named", async () => {
	const w = await world();
	const digest = "b".repeat(64);
	const byOffer: OfferOf = (sale) => ({ refund_window_days: sale.offer === digest ? 7 : 14, delivered_at: null });
	await w.deliver(w.fake.pay(2900, "US", "ord_w1", { offer: digest }));
	await w.deliver(w.fake.pay(2900, "US", "ord_w2"));
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, byOffer, WINDOW), { posted: 2 });
	assert.deepEqual((await w.obligations()).map((o) => o.releases_at.toISOString()).sort(), [iso(SALE_AT + 7 * DAY), iso(SALE_AT + 14 * DAY)]);
});

test("G-14: postProcessorEvents and releaseHoldbacks hold the policy's dispute_days to the connector's window they are given", async () => {
	const w = await world();
	await w.deliver(w.fake.pay(4900));
	await assert.rejects(postProcessorEvents(w.db, w.ctx, offerOf, launch.holdbacks.dispute_days + 1), /shorter than/);
	assert.deepEqual(await w.obligations(), [], "no holdback opens");
	assert.deepEqual(await postProcessorEvents(w.db, w.ctx, offerOf, launch.holdbacks.dispute_days), { posted: 1 });
	const refundCloses = iso(SALE_AT + REFUND_WINDOW_DAYS * DAY);
	await assert.rejects(releaseHoldbacks(w.db, w.ctx, refundCloses, offerOf, launch.holdbacks.dispute_days + 1), /shorter than/);
	assert.deepEqual((await w.obligations()).map((o) => [o.kind, o.closed_at]), [["refund", null]], "nothing releases and no dispute holdback opens");
	assert.deepEqual(await releaseHoldbacks(w.db, w.ctx, refundCloses, offerOf, launch.holdbacks.dispute_days), { released: 1 });
});
