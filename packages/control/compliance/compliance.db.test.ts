// Compliance against Postgres, the authority, the executor and the fake Stripe (build plan PR-14). Each run creates its
// own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/compliance/compliance.db.test.ts
import assert from "node:assert/strict";
import { after, afterEach, before } from "node:test";
import pg from "pg";
import { FakeStripe } from "../../connectors/processor/fake.ts";
import { processorWorld } from "../../connectors/processor/world.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import type { TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { virtualClock } from "../../executor/fake.ts";
import { test } from "../../db/db-test.ts";
import { type OfferOf, postProcessorEvents } from "../ledger/processor.ts";
import { close, hoursAfter, type Scratch, scratch } from "../treasury/fixture.ts";
import { caseState, decideCase, openCase, referCase, reopenDue, tx } from "./cases.ts";
import { refundCountryCases } from "./country.ts";
import { launchBlockers, openCheckout, runLaunchGate } from "./gate.ts";
import { loadPlaybooks, mergePatch } from "./playbook.ts";
import type { Venture } from "./venture.ts";

const SECRET = "whsec_fixture";
const TEST_KEY = ["rk", "_test_", "fixture0000000000000000"].join("");
const DAY = 86_400_000;
const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + DAY).toISOString() as Instant;
const T1 = hoursAfter(T0, 1);
const WEEK = hoursAfter(T0, 24 * 7);
const SALE_AT = Math.floor((Date.now() - 6 * DAY) / 1000) * 1000;
const offerOf: OfferOf = () => ({ refund_window_days: 30, delivered_at: null });
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));
const BASES = loadPlaybooks().bases;

let s: Scratch;
let execPool: pg.Pool;
before(async () => {
	s = await scratch("compliance");
	const u = new URL(s.url);
	u.username = "office_executor";
	execPool = new pg.Pool({ connectionString: u.toString(), max: 4 });
});
const clients: pg.PoolClient[] = [];
afterEach(() => {
	for (const c of clients.splice(0)) c.release();
});
after(async () => {
	await close(execPool);
	await s.drop();
});

async function world() {
	const salesClock = { t: SALE_AT };
	const fake = new FakeStripe(SECRET, () => salesClock.t);
	const clock = virtualClock(new Date(Date.parse(T1) + 1000).toISOString());
	const w = await processorWorld({ s, execPool, transport: fake, credential: TEST_KEY, webhookSecret: SECRET, now: () => Math.floor(salesClock.t / 1000), clock, at: T1, fundedAt: new Date(SALE_AT - DAY).toISOString() as Instant, expires: WEEK });
	clients.push(w.db);
	// Compliance acts as itself: policy's automatic case work runs under the compliance role.
	const cx = { entity: w.entity, policyVersion: w.ctx.policyVersion, role: w.role.compliance };
	const task = (await s.admin.query("select id from task where business = $1", [w.business])).rows[0]?.id as TaskId;
	return { ...w, fake, cx, task };
}
type W = Awaited<ReturnType<typeof world>>;

const ventureOf = (w: W, patch: unknown = {}): Venture => mergePatch(BASES.digital, mergePatch({ offer: { business: w.business } }, patch)) as Venture;
const checkouts = (w: W) => w.fake.received.filter((r) => r.path === "/v1/checkout/sessions").length;
const order = (n: string) => ({ order: n, success_url: "https://example.com/thanks", cancel_url: "https://example.com/cart" });
const events = async (w: W, type: string, c: string) => (await s.admin.query("select payload from event where entity = $1 and type = $2 and payload ->> 'case' = $3 order by seq", [w.entity, type, c])).rows.map((r) => r.payload);
const activeHolds = async (c: string) =>
	(await s.admin.query("select h.id, h.kind from hold h join event e on e.type = 'hold.placed' and e.payload ->> 'hold' = h.id where e.payload ->> 'case' = $1 and h.released_at is null", [c])).rows;

test("Result: checkout stays blocked until every launch gate check passes, and a changed refund window blocks it again (G-49)", async () => {
	const w = await world();
	const broken = ventureOf(w, { checkout: { consent: "terms_link_only" } });
	assert.ok((await launchBlockers(s.control, broken.offer, "development")).includes("no_pass:automatic_renewal"));
	assert.deepEqual(await openCheckout(s.control, w.receiver, broken.offer, order("ord_1"), "development"), { ok: false, reason: "launch_gate", blockers: await launchBlockers(s.control, broken.offer, "development") });
	assert.equal(checkouts(w), 0, "nothing reached Stripe");

	const first = await runLaunchGate(s.control, w.cx, broken, "rehearsal_1", T1);
	assert.deepEqual([first.passed, first.failures.map((f) => `${f.check}:${f.reason}`)], [false, ["automatic_renewal:no_express_consent"]]);
	assert.equal((await openCheckout(s.control, w.receiver, broken.offer, order("ord_2"), "development")).ok, false, "a failed run is no pass");

	const fixed = ventureOf(w);
	const second = await runLaunchGate(s.control, w.cx, fixed, "rehearsal_2", T1);
	assert.deepEqual([second.passed, second.case, second.digest], [true, first.case, first.digest], "consent is not in the digest, so the same launch case passes");
	assert.deepEqual((await events(w, "case.decided", second.case)).map((d) => [d.outcome, d.launch.rehearsal]), [["block", "rehearsal_1"], ["allow", "rehearsal_2"]]);
	assert.equal((await events(w, "case.reopened", second.case)).length, 1);
	assert.deepEqual(await launchBlockers(s.control, fixed.offer, "development"), []);
	const opened = await openCheckout(s.control, w.receiver, fixed.offer, order("ord_3"), "development");
	assert.ok(opened.ok && opened.url.startsWith("https://checkout.stripe.com/"), JSON.stringify(opened));
	assert.equal(checkouts(w), 1);
	const body = w.fake.received.find((r) => r.path === "/v1/checkout/sessions")?.body as Record<string, unknown> | undefined;
	assert.equal(JSON.stringify(body?.line_items).includes('"unit_amount":1900'), true, "Stripe charges the price that was checked");

	// Production also needs counsel's confirmation of every source and template the passing playbooks rest on.
	const live = await launchBlockers(s.control, fixed.offer, "production");
	assert.ok(live.includes("unconfirmed_source:cfr-16-316.2p") && live.includes("unconfirmed_template:refund-policy"), live.join());
	assert.ok(!live.some((b) => b.startsWith("no_pass")));

	// G-49: a changed refund window is a new digest, which has no pass until the gate runs on it.
	const shorter = ventureOf(w, { offer: { refund_window_days: 14, documents: { refund_policy: { vars: { refund_window_days: "14" } } } }, processor: { refund_window_days: 14 }, holdback: { refund_window_days: 14 } });
	const refused = await openCheckout(s.control, w.receiver, shorter.offer, order("ord_4"), "development");
	assert.ok(!refused.ok && refused.blockers.includes("no_pass:refund_policy"), JSON.stringify(refused));
	assert.equal(checkouts(w), 1);
	const third = await runLaunchGate(s.control, w.cx, shorter, "rehearsal_3", T1);
	assert.ok(third.passed && third.digest !== second.digest && third.case !== second.case);
	assert.equal((await openCheckout(s.control, w.receiver, shorter.offer, order("ord_5"), "development")).ok, true);
	assert.equal((await openCheckout(s.control, w.receiver, fixed.offer, order("ord_6"), "development")).ok, true, "the earlier offer keeps its own pass");
});

test("G-48: opening a case holds its action class in the same transaction, a capability for it is refused while the case is referred, and allow releases the hold with its conditions", async () => {
	const w = await world();
	const sale = w.fake.pay(4900);
	await w.deliver(sale);
	const facts = { reason: "refund_policy_question", activity: "refund", authorities: [], affected: "refund" as const, review_on: "2027-01-07" };
	const opened = await tx(s.control, (c) => openCase(c, w.cx, w.business, facts, T1));
	assert.ok(opened.hold);
	assert.deepEqual((await activeHolds(opened.case)).map((h) => h.kind), ["refund"]);
	assert.equal((await s.admin.query("select from event where type = 'hold.placed' and payload ->> 'case' = $1", [opened.case])).rowCount, 1);
	await tx(s.control, (c) => referCase(c, w.cx, opened.case, { to: "counsel", reason: "no playbook covers it" }, T1));
	assert.equal(await caseState(s.control, opened.case), "referred");
	assert.equal((await s.admin.query("select from event where type = 'owner.exception_opened' and payload ->> 'case' = $1", [opened.case])).rowCount, 1);

	const sub = ok(await w.a.submit({ requester: w.role.gm, task: w.task, draft: { kind: "refund", entity: w.entity, business: w.business, charge: sale.charge, amount_cents: 100, expires_at: WEEK }, at: T1 }));
	const approver = w.role[(sub.approvers[0] ?? "director") as RoleTitle];
	ok(await w.a.decide({ request: sub.request, approver, outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
	ok(await w.a.reserve({ request: sub.request, at: T1 }));
	const held = await w.a.issue({ request: sub.request, at: T1 });
	assert.ok(!held.ok && held.reason === "blocked" && held.blockers?.some((b) => b.blocker === "hold" && b.class === "compliance"), JSON.stringify(held));

	await tx(s.control, (c) => decideCase(c, w.cx, opened.case, { outcome: "allow_with_conditions", playbook: null, conditions: ["refunds name the original charge"], review_on: "2027-01-07" }, T1));
	assert.deepEqual(await activeHolds(opened.case), []);
	assert.deepEqual((await s.admin.query("select payload -> 'conditions' as c from event where type = 'hold.released' and payload ->> 'case' = $1", [opened.case])).rows[0]?.c, ["refunds name the original charge"]);
	assert.equal((await w.a.issue({ request: sub.request, at: T1 })).ok, true);

	// Block keeps the hold.
	const blocked = await tx(s.control, (c) => openCase(c, w.cx, w.business, { ...facts, affected: "mail.send" as const }, T1));
	await tx(s.control, (c) => decideCase(c, w.cx, blocked.case, { outcome: "block", playbook: null, conditions: [], review_on: "2027-01-07" }, T1));
	assert.deepEqual((await activeHolds(blocked.case)).map((h) => h.kind), ["mail.send"]);
	await assert.rejects(tx(s.control, (c) => decideCase(c, w.cx, blocked.case, { outcome: "allow", playbook: null, conditions: [], review_on: "2027-01-07" }, T1)), /wrong_state/, "a decided case is decided again only after it reopens");
});

test("G-48: a decided case reopens at its review date and when a source it cites changes, and its action is held again", async () => {
	const w = await world();
	const dated = await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "terms_change", activity: "campaign", authorities: [], affected: "mail.send" as const, review_on: "2027-01-07" }, T1));
	await tx(s.control, (c) => decideCase(c, w.cx, dated.case, { outcome: "allow", playbook: null, conditions: [], review_on: "2027-01-07" }, T1));
	const citing = await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "email_footer", activity: "campaign", authorities: ["cfr-16-316.5"], affected: null, review_on: "2027-06-01" }, T1));
	await tx(s.control, (c) => decideCase(c, w.cx, citing.case, { outcome: "allow", playbook: null, conditions: [], review_on: "2027-06-01" }, T1));
	assert.deepEqual(await reopenDue(s.control, w.cx, "2027-01-06T23:59:59.000Z" as Instant, []), []);
	assert.deepEqual(await reopenDue(s.control, w.cx, "2027-01-07T00:00:00.000Z" as Instant, []), [dated.case]);
	assert.equal(await caseState(s.control, dated.case), "open");
	assert.deepEqual((await activeHolds(dated.case)).map((h) => h.kind), ["mail.send"], "the reopened case holds its action again");
	assert.deepEqual(await reopenDue(s.control, w.cx, "2027-01-07T00:00:00.000Z" as Instant, ["cfr-16-316.2p"]), [], "a source it does not cite");
	assert.deepEqual(await reopenDue(s.control, w.cx, "2027-01-07T00:00:00.000Z" as Instant, ["cfr-16-316.5"]), [citing.case]);
	assert.deepEqual((await events(w, "case.reopened", citing.case)).map((e) => e.reason), ["source_changed"]);
});

test("Unit, G-51: the case PR-10 opens for a sale billed outside the checkout countries submits, with no person filing it, a refund of what the charge has left through the ordinary approval path", async () => {
	const w = await world();
	const sale = w.fake.pay(4900, "CA");
	await w.deliver(sale);
	await postProcessorEvents(w.db, w.ctx, offerOf);
	const [opened] = (await s.admin.query("select payload from event where entity = $1 and type = 'case.opened'", [w.entity])).rows.map((r) => r.payload);
	assert.equal(opened?.reason, "billing_country_outside_checkout_countries");
	// A partial refund already went out, so the case refunds what is left.
	ok(await w.ex.execute(ok(await w.refundRequest(sale.charge, 1000)).cap));
	await w.deliver(w.fake.refundedDelivery(sale.charge));
	await postProcessorEvents(w.db, w.ctx, offerOf);

	const run = await refundCountryCases(s.control, w.cx, w.a, { task: () => w.task, at: T1, expires_at: WEEK });
	assert.deepEqual(run.submitted.map((x) => [x.case, x.amount_cents]), [[opened.case, 3900]]);
	assert.deepEqual(run.refused, []);
	const q = (await s.admin.query("select requester, state, action from action_request where id = $1", [run.submitted[0]?.request])).rows[0];
	assert.deepEqual([q.requester, q.state, q.action.kind, q.action.original_charge, Number(q.action.amount_cents)], [w.role.compliance, "pending_approval", "refund", sale.charge, 3900]);
	assert.equal(await caseState(s.control, opened.case), "decided");
	const [decided] = await events(w, "case.decided", opened.case);
	assert.deepEqual([decided.outcome, decided.playbook], ["block", "case.billing_country@1"]);
	assert.deepEqual(await refundCountryCases(s.control, w.cx, w.a, { task: () => w.task, at: T1, expires_at: WEEK }), { submitted: [], decided: [], refused: [] }, "a second run submits nothing");

	// The routed approver approves it as any refund, and the refund reaches the original charge.
	const hop = (await s.admin.query("select approvers from approval_hop where action_request = $1", [run.submitted[0]?.request])).rows[0]?.approvers as RoleTitle[];
	assert.ok(hop.length > 0 && !hop.includes("compliance"));
	ok(await w.a.decide({ request: run.submitted[0]!.request, approver: w.role[hop[0]!], outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
	ok(await w.a.reserve({ request: run.submitted[0]!.request, at: T1 }));
	ok(await w.ex.execute(ok(await w.a.issue({ request: run.submitted[0]!.request, at: T1 }))));
	assert.deepEqual(w.fake.refunds.map((r) => [r.charge, r.amount]).sort((x, y) => Number(x[1]) - Number(y[1])), [[sale.charge, 1000], [sale.charge, 3900]]);
});
