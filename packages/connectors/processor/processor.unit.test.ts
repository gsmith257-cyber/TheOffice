// The processor connector without a database: its manifest, the refund rule, list paging, webhook verification and
// the holdback amounts (build plan PR-10, gates G-14, G-51 and G-57).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Action } from "@theoffice/core/authority/action.ts";
import { disputeWindowProblem, liveProblems, type Manifest, parseManifest } from "@theoffice/core/connector/manifest.ts";
import { parsePolicy, type Policy } from "@theoffice/core/treasury/policy.ts";
import { type Call, Disallowed, guard, requestFor, urlOf } from "@theoffice/executor/connector.ts";
import { FakeStripe } from "./fake.ts";
import { disputeHoldback, refundHoldback } from "./holdback.ts";
import { list } from "./receive.ts";
import { checkoutCall, idsOf, KEY_FIELD, MANIFEST, nextPage, pauseCalls, Stripe } from "./stripe.ts";
import { form } from "./transport.ts";
import { signature, verify } from "./webhook.ts";

const parsed = (raw: unknown): Manifest => {
	const p = parseManifest(raw);
	return p.ok ? p.value : assert.fail(p.errors.join("\n"));
};
const m = parsed(MANIFEST);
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

test("checkout is hosted, card-only and collects the billing address; billing pause pauses each subscription", () => {
	const c = checkoutCall({ order: "ord_1", name: "Digest", amount_cents: 4900, success_url: "https://shop.example.com/ok", cancel_url: "https://shop.example.com/no" }, "checkout/ord_1");
	const r = requestFor(m, c, "k");
	assert.equal(urlOf(r), "https://api.stripe.com/v1/checkout/sessions");
	assert.ok(form(r.body).includes("payment_method_types%5B0%5D=card"));
	assert.ok(form(r.body).includes("billing_address_collection=required"));
	const calls = pauseCalls(["sub_1", "sub_2"], ["in_1"], true, "req_9");
	assert.deepEqual(calls.map((x) => urlOf(requestFor(m, x, "k"))), ["https://api.stripe.com/v1/subscriptions/sub_1", "https://api.stripe.com/v1/subscriptions/sub_2", "https://api.stripe.com/v1/invoices/in_1/void"]);
	assert.deepEqual(calls[0]?.body, { pause_collection: { behavior: "void" } });
	assert.deepEqual(pauseCalls(["sub_1"], ["in_1"], false, "req_9").map((x) => x.body), [{ pause_collection: { behavior: "keep_as_draft" } }]);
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
	assert.deepEqual(v, { ok: true, event: { id: JSON.parse(paid.body).id, type: "charge.succeeded", at: "2026-12-01T12:00:00.000Z", charge: paid.charge, amount_cents: 4900, country: "US", order: "ord_1" } });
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
	const broken = JSON.stringify({ ...JSON.parse(paid.body), data: { object: { id: "ch_1", amount: 4900, currency: "eur" } } });
	assert.deepEqual(verify(SECRET, sign(broken), broken, NOW / 1000, "development"), { ok: false, reason: "malformed" });
	const p = fake.payout(2);
	assert.deepEqual(verify(SECRET, p.header, p.body, NOW / 1000, "development"), { ok: true, event: { id: JSON.parse(p.body).id, type: "payout.paid", at: "2026-12-01T12:00:00.000Z", payout: p.payout, amount_cents: p.amount, arrival_on: "2026-12-03", reconciled: true } });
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
