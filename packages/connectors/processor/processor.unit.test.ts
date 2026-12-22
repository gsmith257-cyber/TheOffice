// The processor connector without a database: its manifest, the refund rule, list paging, webhook verification and
// the holdback amounts (build plan PR-10, gates G-14, G-51 and G-57).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import type { Action, Restore } from "@theoffice/core/authority/action.ts";
import { disputeWindowProblem, liveProblems, type Manifest, parseManifest } from "@theoffice/core/connector/manifest.ts";
import { parsePolicy, type Policy } from "@theoffice/core/treasury/policy.ts";
import { type Call, Disallowed, guard, NoResponse, requestFor, urlOf } from "@theoffice/executor/connector.ts";
import { FakeStripe, fee } from "./fake.ts";
import { daysAfter, disputeHoldback, refundHoldback } from "./holdback.ts";
import { list, type Receiver, receive } from "./receive.ts";
import { checkoutCall, idsOf, KEY_FIELD, MANIFEST, nextPage, pauseCalls, resumeCalls, Stripe } from "./stripe.ts";
import { form, STRIPE_VERSION, stripeTransport } from "./transport.ts";
import { signature, verify } from "./webhook.ts";

const parsed = (raw: unknown): Manifest => {
	const p = parseManifest(raw);
	return p.ok ? p.value : assert.fail(p.errors.join("\n"));
};
const m = parsed({ ...MANIFEST, environment: "development" });
const launch = JSON.parse(readFileSync(new URL("../../../spec/treasury/policy.launch.json", import.meta.url), "utf8"));
const policyOf = (raw: unknown): Policy => {
	const p = parsePolicy(raw);
	return p.ok ? p.value : assert.fail(p.errors.join("\n"));
};
const policy = policyOf(launch);
const stripe = new Stripe();
const refund = (over: Record<string, unknown> = {}) =>
	({ kind: "refund", entity: "ent_x", business: "biz_x", charge: "ch_1", amount_cents: 4900, expires_at: "2026-12-02T00:00:00.000Z", original_charge: "ch_1", currency: "USD", ...over }) as unknown as Action;

test("the manifest is valid, waits for the owner's recovery check, and declares no route that moves money (G-24, G-57)", () => {
	assert.deepEqual(liveProblems(m, "development"), ["the owner has not verified that the account is owner-recoverable"]);
	assert.equal(m.rail, "processor_refund");
	const writes = Object.entries(m.operations).filter(([, o]) => o.method !== "GET");
	assert.deepEqual(writes.map(([n]) => n).sort(), ["checkout", "pause", "refund", "void_invoice"]);
	// Payouts are readable for reconciliation and never written: Stripe pays out on its own schedule to the account the
	// owner connected, and a payout route is a send-money route.
	assert.deepEqual(Object.entries(m.operations).filter(([, o]) => o.path.includes("payout")).map(([, o]) => o.method), ["GET"]);
	for (const path of ["/v1/payouts", "/v1/payouts/{payout}/cancel", "/v1/transfers", "/v1/treasury/outbound_payments"]) {
		const raw = { ...MANIFEST, operations: { ...(MANIFEST.operations as object), x: { effect: "write", method: "POST", host: "api.stripe.com", path } } };
		assert.ok(!parseManifest(raw).ok, `the schema refuses POST ${path}`);
		assert.throws(() => guard({ ...m, operations: { ...m.operations, x: { effect: "write", method: "POST", host: "api.stripe.com", path, query: {} } } }, { method: "POST", host: "api.stripe.com", path, query: {}, body: null, key: null, credential: "" }), Disallowed, path);
	}
});

test("a refund goes only to its original charge, and anything else is refused before a request exists", () => {
	const call = stripe.write(refund(), "req_1");
	assert.deepEqual(call, { operation: "refund", params: {}, query: {}, body: { charge: "ch_1", amount: 4900, metadata: { [KEY_FIELD]: "req_1" } }, key: "req_1" });
	assert.equal(urlOf(requestFor(m, call, "k")), "https://api.stripe.com/v1/refunds");
	const refused = [
		refund({ charge: "ch_2" }),
		refund({ original_charge: "ch_2" }),
		refund({ charge: "ba_1", original_charge: "ba_1" }),
		refund({ charge: "cus_1", original_charge: "cus_1" }),
		refund({ destination: "acct_1" }),
		refund({ origin: "customer_balance" }),
		refund({ instructions_email: "someone@example.com" }),
		refund({ amount_cents: 0 }),
		refund({ currency: "EUR" }),
	];
	for (const a of refused) assert.throws(() => stripe.write(a, "req_1"), Disallowed, JSON.stringify(a));
	assert.throws(() => stripe.write({ ...refund(), kind: "purchase" } as unknown as Action, "k"), Disallowed);
});

test("a lost refund is found by its key among the recent refunds, and an error or a failed refund is no effect", () => {
	const call = stripe.lookup("req_1");
	assert.equal(urlOf(requestFor(m, call, "k")), "https://api.stripe.com/v1/refunds?limit=100");
	const found = { object: "refund", id: "re_1", amount: 4900, status: "pending", metadata: { [KEY_FIELD]: "req_1" } };
	assert.deepEqual(stripe.read(call, { object: "list", data: [{ ...found, id: "re_0", metadata: { [KEY_FIELD]: "other" } }, found] }), { provider_ref: "re_1", amount_cents: 4900 });
	assert.equal(stripe.read(call, { object: "list", data: [{ ...found, status: "failed" }] }), null);
	assert.equal(stripe.read(stripe.write(refund(), "req_1"), { error: { type: "invalid_request_error" } }), null);
});

test("a list continues from its last item until Stripe says it has no more, and never through a URL Stripe sent", async () => {
	const first: Call = { operation: "balance_transactions", params: {}, query: { payout: "po_1" }, body: null, key: null };
	assert.deepEqual(nextPage(m, first, { object: "list", url: "https://evil.example/v1/x", has_more: true, data: [{ id: "txn_1" }, { id: "txn_2" }] })?.query, { payout: "po_1", starting_after: "txn_2" });
	assert.equal(nextPage(m, first, { object: "list", has_more: false, data: [{ id: "txn_2" }] }), null);
	assert.equal(nextPage(m, first, { object: "list", has_more: true, data: [{ id: "txn_2&limit=1" }] }), null);
	const fake = new FakeStripe("whsec_test", () => Date.parse("2026-12-01T00:00:00Z"));
	fake.pageSize = 2;
	for (const amount of [1000, 2000, 3000, 4000, 5000]) fake.pay(amount);
	const through = (maxPages?: number) => ({ call: async (c: Call) => ({ ok: true as const, answer: await fake.send(requestFor(m, c, "k")) }), maxPages }) as never;
	const all = await list(through(), { ...first, query: {} });
	assert.equal(all.length, 5);
	assert.deepEqual(
		fake.received.map((r) => urlOf(r)),
		["", `&starting_after=${fake.txns[1]?.id}`, `&starting_after=${fake.txns[3]?.id}`].map((q) => `https://api.stripe.com/v1/balance_transactions?limit=100${q}`),
	);
	await assert.rejects(list(through(2), { ...first, query: {} }), /more than 2 pages/);
});

test("G-71: the effects feed reads the window's balance transactions to the last page, as charges, refunds and payouts named by their source", async () => {
	let now = Date.parse("2026-12-16T08:00:00Z");
	const fake = new FakeStripe("whsec_test", () => now);
	fake.pageSize = 2;
	const hour = (h: number) => Date.parse("2026-12-16T00:00:00Z") + h * 3_600_000;
	now = hour(8);
	fake.pay(1000);
	now = hour(9);
	const sale = fake.pay(2000, "US", "ord_sale").charge;
	now = hour(10);
	const dashboard = fake.pay(3000, "US", null).charge;
	now = hour(11);
	const refund = (await fake.send(requestFor(m, { operation: "refund", params: {}, query: {}, body: { charge: sale, amount: 500, metadata: { [KEY_FIELD]: "req_a" } }, key: "req_a" }, "k"))) as { id: string };
	now = hour(12);
	const payout = fake.payout().payout;
	now = hour(14);
	const later = fake.pay(4000, "US", "ord_later").charge;
	const feed = new Stripe().effects;
	const effects: unknown[] = [];
	const calls: Call[] = [];
	for (let c: Call | null = feed.window(new Date(hour(9)).toISOString(), new Date(hour(13)).toISOString()); c; ) {
		calls.push(c);
		const page = feed.read(c, await fake.send(requestFor(m, c, "k")));
		effects.push(...page.effects);
		c = page.next;
	}
	const iso = (h: number) => new Date(hour(h)).toISOString();
	assert.deepEqual(effects, [
		{ kind: "charge", ref: sale, at: iso(9), amount_cents: 2000, order: "ord_sale" },
		// A charge made in Stripe's dashboard carries no order.
		{ kind: "charge", ref: dashboard, at: iso(10), amount_cents: 3000 },
		{ kind: "refund", ref: refund.id, at: iso(11), amount_cents: 500 },
		{ kind: "payout", ref: payout, at: iso(12), amount_cents: 6000 - fee(1000) - fee(2000) - fee(3000) - 500 },
		// Stripe's list takes no upper bound the manifest allows, so the read runs to the newest; readEffects cuts at until.
		{ kind: "charge", ref: later, at: iso(14), amount_cents: 4000, order: "ord_later" },
	]);
	assert.equal(calls.length, 3, "five transactions at two a page, read to the last page");
	assert.deepEqual(calls[0]?.query, { "created[gte]": String(hour(9) / 1000), "expand[]": "data.source" }, "the read starts at the window's start and expands each source");
	assert.deepEqual(calls[2]?.query, { "created[gte]": String(hour(9) / 1000), "expand[]": "data.source", starting_after: fake.txns[4]?.id }, "every page expands its sources");
	assert.throws(() => feed.read(calls[0] as Call, { error: { type: "api_error" } }), /did not answer with a list/, "an error answer is never read as an empty window");
	assert.throws(() => feed.window("last tuesday", iso(13)), /is not a time/);
});

test("checkout is hosted, card-only and collects the billing address; billing pause pauses each subscription", () => {
	const c = checkoutCall({ order: "ord_1", name: "Digest", amount_cents: 4900, success_url: "https://shop.example.com/ok", cancel_url: "https://shop.example.com/no" }, "checkout/ord_1");
	const r = requestFor(m, c, "k");
	assert.equal(urlOf(r), "https://api.stripe.com/v1/checkout/sessions");
	assert.ok(form(r.body).includes("payment_method_types%5B0%5D=card"));
	assert.ok(form(r.body).includes("billing_address_collection=required"));
	const subs = [
		{ id: "sub_1", status: "active", pause_collection: null },
		{ id: "sub_2", status: "past_due", pause_collection: { behavior: "void", resumes_at: 1_800_000_000 } },
		{ id: "sub_3", status: "unpaid", pause_collection: null },
	];
	const calls = pauseCalls(subs, ["in_1"], true, "req_9");
	assert.deepEqual(calls.map((x) => urlOf(requestFor(m, x, "k"))), ["https://api.stripe.com/v1/subscriptions/sub_1", "https://api.stripe.com/v1/subscriptions/sub_2", "https://api.stripe.com/v1/invoices/in_1/void"]);
	assert.deepEqual(calls[0]?.body, { pause_collection: { behavior: "void" } });
	assert.deepEqual(calls.map((x) => x.restore?.body), [{ pause_collection: "" }, { pause_collection: { behavior: "void", resumes_at: 1_800_000_000 } }, undefined]);
	// Stripe unsets a key sent with an empty value: resumes_at here, and pause_collection itself on a restore.
	assert.deepEqual(form(calls[1]?.body), ["pause_collection%5Bbehavior%5D=void", "pause_collection%5Bresumes_at%5D="]);
	assert.deepEqual(form(calls[0]?.restore?.body), ["pause_collection="]);
	assert.deepEqual(pauseCalls(subs.slice(0, 1), ["in_1"], false, "req_9").map((x) => x.body), [{ pause_collection: { behavior: "keep_as_draft" } }]);
	// Only a subscription that can still charge and takes the update is paused: incomplete takes only metadata and
	// default_source, unpaid closes its invoices, and the rest generate none.
	const idle = ["incomplete", "incomplete_expired", "unpaid", "paused", "canceled"].map((status, i) => ({ id: `sub_n${i}`, status, pause_collection: null }));
	assert.deepEqual(pauseCalls(idle, [], true, "req_9"), []);
	assert.deepEqual(idsOf({ object: "list", data: [{ id: "sub_1" }, { id: "../x" }] }), ["sub_1"]);
	assert.throws(() => requestFor(m, { operation: "pause", params: { subscription: "sub_1/../../payouts" }, query: {}, body: null, key: null }, "k"), Disallowed);
});

const SECRET = "whsec_fixture";
const NOW = Date.parse("2026-12-01T12:00:00Z");
const sign = (body: string, t = NOW / 1000) => `t=${t},v1=${signature(SECRET, t, body)}`;

test("a webhook is verified before anything is read from it, and only typed fields leave it", () => {
	const fake = new FakeStripe(SECRET, () => NOW);
	const paid = fake.pay(4900, "US", "ord_1");
	const v = verify(SECRET, paid.header, paid.body, NOW / 1000, "development");
	assert.deepEqual(v, { ok: true, event: { id: JSON.parse(paid.body).id, type: "charge.succeeded", at: "2026-12-01T12:00:00.000Z", charge: paid.charge, amount_cents: 4900, country: "US", order: "ord_1", offer: null, customer: null, payer: null } });
	const withPii = JSON.parse(paid.body);
	withPii.data.object.billing_details.email = "customer@example.com";
	const body = JSON.stringify(withPii);
	assert.ok(!JSON.stringify(verify(SECRET, sign(body), body, NOW / 1000, "development")).includes("customer@example.com"));
	assert.deepEqual(verify(SECRET, paid.header, paid.body.replace("4900", "490"), NOW / 1000, "development"), { ok: false, reason: "bad_signature" });
	assert.deepEqual(verify("whsec_other", paid.header, paid.body, NOW / 1000, "development"), { ok: false, reason: "bad_signature" });
	assert.deepEqual(verify(SECRET, paid.header, paid.body, NOW / 1000 + 301, "development"), { ok: false, reason: "stale" });
	assert.deepEqual(verify(SECRET, paid.header, paid.body, NOW / 1000, "production"), { ok: false, reason: "live_mode" });
	const other = fake.delivery("customer.created", { id: "cus_1" });
	assert.deepEqual(verify(SECRET, other.header, other.body, NOW / 1000, "development"), { ok: false, reason: "ignored" });
	const broken = JSON.stringify({ ...JSON.parse(paid.body), data: { object: { id: "ch_1", amount: -1, currency: "usd" } } });
	assert.deepEqual(verify(SECRET, sign(broken), broken, NOW / 1000, "development"), { ok: false, reason: "malformed" });
	const p = fake.payout(2);
	assert.deepEqual(verify(SECRET, p.header, p.body, NOW / 1000, "development"), { ok: true, event: { id: JSON.parse(p.body).id, type: "payout.paid", at: "2026-12-01T12:00:00.000Z", payout: p.payout, amount_cents: p.amount, arrival_on: "2026-12-03", reconciled: true } });
	// Only `completed` says a payout's balance transactions are all there: a manual payout's `not_applicable` never does
	// (Stripe's Payout object reference, read 5 December 2026).
	for (const status of ["in_progress", "not_applicable"]) {
		const q = JSON.parse(p.body);
		q.data.object.reconciliation_status = status;
		const b = JSON.stringify(q);
		const got = verify(SECRET, sign(b), b, NOW / 1000, "development");
		assert.equal(got.ok && "reconciled" in got.event ? got.event.reconciled : null, false, status);
	}
});

test("G-71: a webhook sale keeps its order only in the shape a hosted checkout writes it, and any other order reads as none", () => {
	const fake = new FakeStripe(SECRET, () => NOW);
	const order = (o: string) => {
		const paid = fake.pay(4900, "US", o);
		const v = verify(SECRET, paid.header, paid.body, NOW / 1000, "development");
		return v.ok && v.event.type === "charge.succeeded" ? v.event.order : "refused";
	};
	for (const o of ["ord_1", "a-b_C9", "x".repeat(64)]) assert.equal(order(o), o);
	for (const o of ["ord 1", "ord/1", "ord.1", "x".repeat(65), ""]) assert.equal(order(o), null, JSON.stringify(o));
});

// Expected amounts come from the launch policy and the build plan's G-14 example, not from holdback.ts.
test("G-14: a $49 sale holds 4,900 cents, then 490 cents plus the dispute fee once the refund window closes", () => {
	assert.deepEqual([launch.holdbacks.refund_window_share_bps, launch.holdbacks.dispute_share_bps, launch.holdbacks.dispute_days], [10_000, 1_000, 120]);
	const paid = "2026-12-01T12:00:00.000Z";
	assert.deepEqual(refundHoldback(4900, paid, 30, policy), { kind: "refund", amount_cents: 4900, releases_at: "2026-12-31T12:00:00.000Z" });
	assert.deepEqual(disputeHoldback(4900, paid, null, 1500, policy), { kind: "dispute", amount_cents: 490 + 1500, releases_at: "2027-03-31T12:00:00.000Z" });
	// The later of payment and delivery starts the dispute window.
	assert.equal(disputeHoldback(4900, paid, "2026-12-11T12:00:00.000Z", 1500, policy).releases_at, "2027-04-10T12:00:00.000Z");
	// A holdback rounds up: 10% of 4,999 cents is 499.9, held as 500. Half a refund share of 4,901 is 2,450.5, held as 2,451.
	assert.equal(disputeHoldback(4999, paid, null, 0, policy).amount_cents, 500);
	assert.equal(refundHoldback(4901, paid, 30, policyOf({ ...launch, holdbacks: { ...launch.holdbacks, refund_window_share_bps: 5_000 } })).amount_cents, 2451);
});

test("G-14: the policy may not release a dispute holdback before the processor's dispute window closes", () => {
	assert.equal(m.disputes?.window_days, 120);
	assert.equal(disputeWindowProblem(policy.holdbacks.dispute_days, m), null);
	assert.equal(disputeWindowProblem(policyOf({ ...launch, holdbacks: { ...launch.holdbacks, dispute_days: 119 } }).holdbacks.dispute_days, m), "holdbacks.dispute_days is 119, shorter than stripe's 120-day dispute window");
	assert.equal(disputeWindowProblem(120, { provider: "x", disputes: null }), "x records no dispute window");
});

test("Should-fix 9: a v0 signature, a signature from the future and any v1 but a good one are refused, and every v1 is tried", () => {
	const fake = new FakeStripe(SECRET, () => NOW);
	const { body } = fake.pay(4900, "US", "ord_1");
	const t = NOW / 1000;
	const good = signature(SECRET, t, body);
	const bad = signature("whsec_other", t, body);
	const check = (header: string, now = t) => {
		const v = verify(SECRET, header, body, now, "development");
		return v.ok ? "ok" : v.reason;
	};
	assert.equal(check(`t=${t},v0=${good}`), "bad_signature", "only the v1 scheme counts");
	assert.equal(check(`t=${t},v1=${bad},v1=${good}`), "ok", "a rolled secret's second signature is checked");
	assert.equal(check(`t=${t},v1=${bad},v0=${good}`), "bad_signature");
	assert.equal(check(`t=${t + 301},v1=${signature(SECRET, t + 301, body)}`), "stale", "a timestamp more than five minutes ahead is stale too");
	assert.equal(check(`t=${t + 300},v1=${signature(SECRET, t + 300, body)}`), "ok");
});

test("Should-fix 9: the signature comparison is constant-time", async () => {
	const crypto = (await import("node:crypto")).default;
	const { syncBuiltinESMExports } = await import("node:module");
	const fake = new FakeStripe(SECRET, () => NOW);
	const { header, body } = fake.pay(4900);
	const spy = mock.method(crypto, "timingSafeEqual");
	syncBuiltinESMExports();
	try {
		assert.equal(verify(SECRET, header, body, NOW / 1000, "development").ok, true);
		assert.ok(spy.mock.callCount() >= 1, "verify compares through timingSafeEqual");
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});

test("Nits: an event from a connected account is refused, and a sale in another currency is acknowledged and not stored", async () => {
	const fake = new FakeStripe(SECRET, () => NOW);
	const paid = JSON.parse(fake.pay(4900).body);
	const connect = JSON.stringify({ ...paid, account: "acct_1" });
	assert.deepEqual(verify(SECRET, sign(connect), connect, NOW / 1000, "development"), { ok: false, reason: "malformed" });
	const euro = JSON.stringify({ ...paid, data: { object: { ...paid.data.object, currency: "eur" } } });
	assert.deepEqual(verify(SECRET, sign(euro), euro, NOW / 1000, "development"), { ok: false, reason: "not_usd" });
	// Answered 200, so Stripe stops retrying it, before anything reaches the database or the provider.
	const r = { pool: null, connector: "con_x", webhookSecret: SECRET, call: () => assert.fail("no call"), environment: "development", now: () => NOW / 1000 } as unknown as Receiver;
	assert.deepEqual(await receive(r, sign(euro), euro), { status: 200, stored: false, reason: "not_usd" });
	assert.deepEqual(await receive(r, sign(connect), connect), { status: 400, stored: false, reason: "malformed" });
});

test("Should-fix 9: the transport sends the key, the pinned version and a POST's idempotency key, form-encodes the body, and reads a 5xx as no answer", async () => {
	const sent: { url: string; init: RequestInit }[] = [];
	let status = 200;
	const fetchFn = (async (url: string, init: RequestInit) => {
		sent.push({ url, init });
		return new Response(JSON.stringify({ object: "refund" }), { status });
	}) as unknown as typeof fetch;
	const t = stripeTransport(fetchFn);
	const post = requestFor(m, stripe.write(refund(), "req_1"), "rk_test_x");
	assert.deepEqual(await t.send(post), { object: "refund" });
	const headers = sent[0]?.init.headers as Record<string, string>;
	assert.deepEqual(headers, { authorization: "Bearer rk_test_x", "stripe-version": STRIPE_VERSION, "content-type": "application/x-www-form-urlencoded", "idempotency-key": "req_1" });
	assert.equal(sent[0]?.init.body, "charge=ch_1&amount=4900&metadata%5Boffice_key%5D=req_1");
	assert.equal(sent[0]?.url, "https://api.stripe.com/v1/refunds");
	await t.send(requestFor(m, stripe.lookup("req_1"), "rk_test_x"));
	assert.deepEqual(sent[1]?.init.headers, { authorization: "Bearer rk_test_x", "stripe-version": STRIPE_VERSION }, "a GET carries no idempotency key");
	status = 400;
	assert.deepEqual(await t.send(post), { object: "refund" }, "a 4xx is an answer the adapter reads");
	for (status of [500, 503]) await assert.rejects(t.send(post), NoResponse);
	const lost = stripeTransport((async () => {
		throw new TypeError("fetch failed");
	}) as unknown as typeof fetch);
	await assert.rejects(lost.send(post), NoResponse);
});

test("Should-fix 9: a canceled or failed refund is no effect", () => {
	const call = stripe.write(refund(), "req_1");
	for (const status of ["canceled", "failed"]) assert.equal(stripe.read(call, { object: "refund", id: "re_1", amount: 4900, status }), null, status);
	assert.deepEqual(stripe.read(call, { object: "refund", id: "re_1", amount: 4900, status: "succeeded" }), { provider_ref: "re_1", amount_cents: 4900 });
});

test("Nits: a delivery time with a UTC offset starts the dispute window at its real instant", () => {
	const paid = "2026-03-01T01:00:00.000Z";
	assert.equal(disputeHoldback(4900, paid, "2026-03-01T04:00:00+03:00", 1500, policy).releases_at, daysAfter(paid, 120), "04:00+03:00 is before the payment");
	assert.equal(disputeHoldback(4900, paid, "2026-03-01T00:00:00-04:00", 1500, policy).releases_at, daysAfter("2026-03-01T04:00:00.000Z", 120));
});

test("Billing pause: a subscription the merchant already paused for good is left exactly as it is, whatever the owner chose, and one that would resume on its own keeps its behavior", () => {
	const merchant = [
		{ id: "sub_v1", status: "active", pause_collection: { behavior: "void", resumes_at: null } },
		{ id: "sub_d1", status: "active", pause_collection: { behavior: "keep_as_draft", resumes_at: null } },
		{ id: "sub_u1", status: "active", pause_collection: { behavior: "mark_uncollectible", resumes_at: null } },
	];
	for (const voidOpen of [false, true]) assert.deepEqual(pauseCalls(merchant, [], voidOpen, "req_9"), [], `voidOpen=${voidOpen}`);
	const timed = [{ id: "sub_t1", status: "active", pause_collection: { behavior: "void", resumes_at: 1_800_000_000 } }];
	for (const voidOpen of [false, true]) {
		const [call] = pauseCalls(timed, [], voidOpen, "req_9");
		assert.deepEqual(call?.body, { pause_collection: { behavior: "void", resumes_at: "" } }, `voidOpen=${voidOpen}`);
		assert.deepEqual(call?.restore?.body, { pause_collection: { behavior: "void", resumes_at: 1_800_000_000 } });
	}
});

test("Billing resume: a subscription re-priced, with its items changed, unpaid or set to cancel since the pause is left, and one as the pause left it is restored", () => {
	const item = (price: string, quantity = 1) => ({ id: `si_${price}`, price: { id: price }, quantity });
	const sub = { id: "sub_r1", object: "subscription", status: "active", cancel_at: null, items: { object: "list", data: [item("price_a"), item("price_b", 2)], has_more: false } };
	const [pause] = pauseCalls([{ ...sub, pause_collection: null }], [], true, "req_9");
	const restore = pause?.restore as Restore;
	const paused = { ...sub, pause_collection: { behavior: "void", resumes_at: null } };
	const run = (listed: Record<string, unknown>) => resumeCalls([listed], [restore], true, "k", Date.now()).map((x) => (x.left ? "left" : "sent"));
	assert.deepEqual(run(paused), ["sent"], "as the pause left it");
	assert.deepEqual(run({ ...paused, items: { ...sub.items, data: [item("price_b", 2), item("price_a")] } }), ["sent"], "the same items listed in another order");
	assert.deepEqual(run({ ...paused, status: "unpaid" }), ["left"], "unpaid");
	assert.deepEqual(run({ ...paused, items: { ...sub.items, data: [item("price_c"), item("price_b", 2)] } }), ["left"], "re-priced");
	assert.deepEqual(run({ ...paused, items: { ...sub.items, data: [item("price_a"), item("price_b", 3)] } }), ["left"], "quantity changed");
	assert.deepEqual(run({ ...paused, items: { ...sub.items, data: [item("price_a")] } }), ["left"], "an item removed");
	assert.deepEqual(run({ ...paused, cancel_at: 1_900_000_000 }), ["left"], "set to cancel");
});
