// Compliance against Postgres, the authority, the executor and the fake Stripe (build plan PR-14). Each run creates its
// own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/compliance/compliance.db.test.ts
import assert from "node:assert/strict";
import pg from "pg";
import { FakeStripe } from "../../connectors/processor/fake.ts";
import { checkoutCall, PARSED } from "../../connectors/processor/stripe.ts";
import { processorWorld } from "../../connectors/processor/world.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { type BusinessId, newId, type TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { virtualClock } from "../../executor/fake.ts";
import { after, afterEach, before, test } from "../../db/db-test.ts";
import { type OfferOf, postProcessorEvents } from "../ledger/processor.ts";
import { refundLeft } from "../authority/authority.ts";
import { loop } from "../loop/store.ts";
import { close, hoursAfter, type Scratch, scratch } from "../treasury/fixture.ts";
import { append, CaseRefused, caseState, decideCase, openCase, referCase, reopenCase, reopenDue, tx } from "./cases.ts";
import { CHECKS } from "./checks.ts";
import { loadLibrary, sourceConfirmed, templateConfirmed } from "./library.ts";
import { type CountryRun, refundCountryCases } from "./country.ts";
import { signupEndpoint } from "../../connectors/sendgrid/contact.ts";
import { type CheckoutPort, checkoutEndpoint } from "./checkout.ts";
import { launchBlockers, launchOf, openCheckout, runLaunchGate } from "./gate.ts";
import { offerOf as offerOf_ } from "./offers.ts";
import { evaluate, LAUNCH, loadPlaybooks, mergePatch, ref } from "./playbook.ts";
import { offerDigest, type Venture } from "./venture.ts";

const SECRET = "whsec_fixture";
const TEST_KEY = ["rk", "_test_", "fixture0000000000000000"].join("");
const DAY = 86_400_000;
const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + DAY).toISOString() as Instant;
const T1 = hoursAfter(T0, 1);
const WEEK = hoursAfter(T0, 24 * 7);
const SALE_AT = Math.floor((Date.now() - 6 * DAY) / 1000) * 1000;
const offerOf: OfferOf = () => ({ refund_window_days: 30, delivered_at: null });
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));
const PLAYBOOKS = loadPlaybooks();
const LIB = loadLibrary();
const BASES = PLAYBOOKS.bases;
// The UTC day `days` after T1, counted here rather than with the code's own helper.
const daysAfterT1 = (days: number) => new Date(Date.parse(T1) + days * DAY).toISOString().slice(0, 10);
// What counsel decided on a referred case, as the owner records it: on the day of T1, when the tests refer and decide.
const counsel = { by: "counsel", name: "Counsel Fixture", decided_on: daysAfterT1(0) } as const;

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

async function world(tz = "UTC") {
	const salesClock = { t: SALE_AT };
	const fake = new FakeStripe(SECRET, () => salesClock.t);
	const clock = virtualClock(new Date(Date.parse(T1) + 1000).toISOString());
	const w = await processorWorld({ s, execPool, transport: fake, credential: TEST_KEY, webhookSecret: SECRET, now: () => Math.floor(salesClock.t / 1000), clock, at: T1, fundedAt: new Date(SALE_AT - DAY).toISOString() as Instant, expires: WEEK });
	clients.push(w.db);
	// Compliance acts as itself: policy's automatic case work runs under the compliance role. The owner records the
	// human decision on a referred case.
	const cx = { entity: w.entity, policyVersion: w.ctx.policyVersion, role: w.role.compliance, tz };
	const ox = { ...cx, role: w.role.owner };
	const task = (await s.admin.query("select id from task where business = $1", [w.business])).rows[0]?.id as TaskId;
	return { ...w, fake, cx, ox, task };
}
type W = Awaited<ReturnType<typeof world>>;

const ventureOf = (w: W, patch: unknown = {}): Venture => mergePatch(BASES.digital, mergePatch({ offer: { business: w.business } }, patch)) as Venture;
// The digital offer sold once, with no renewal.
const onceOf = (w: W, patch: unknown = {}): Venture => mergePatch(mergePatch(ventureOf(w), { offer: { renewal: null, documents: { renewal_terms: null } } }), patch) as Venture;
const checkouts = (w: W) => w.fake.received.filter((r) => r.path === "/v1/checkout/sessions").length;
const order = (n: string) => ({ order: n, success_url: "https://example.com/thanks", cancel_url: "https://example.com/cart" });
const events = async (w: W, type: string, c: string) => (await s.admin.query("select payload from event where entity = $1 and type = $2 and payload ->> 'case' = $3 order by seq", [w.entity, type, c])).rows.map((r) => r.payload);
const activeHolds = async (c: string) =>
	(await s.admin.query("select h.id, h.kind from hold h join event e on e.type = 'hold.placed' and e.payload ->> 'hold' = h.id where e.payload ->> 'case' = $1 and h.released_at is null", [c])).rows;
// A case no playbook covers goes to counsel, and the owner records counsel's decision.
const decideByCounsel = async (w: W, id: string, outcome: "allow" | "allow_with_conditions" | "block", conditions: string[], review_on: string) => {
	await tx(s.control, (c) => referCase(c, w.cx, id, { to: "counsel", reason: "no playbook covers it" }, T1));
	await tx(s.control, (c) => decideCase(c, w.ox, id, { outcome, human: counsel, conditions, review_on }, T1));
};

test("Result: checkout stays blocked until every launch gate check passes, and a changed refund window blocks it again (G-49)", async () => {
	const w = await world();
	const broken = ventureOf(w, { checkout: { consent: "terms_link_only" } });
	assert.ok((await launchBlockers(s.control, broken.offer, "development")).includes("no_pass:automatic_renewal"));
	assert.deepEqual(await openCheckout(s.control, w.receiver, broken.offer, order("ord_1")), { ok: false, reason: "launch_gate", blockers: await launchBlockers(s.control, broken.offer, "development") });
	assert.equal(checkouts(w), 0, "nothing reached Stripe");

	const first = await runLaunchGate(s.control, w.cx, w.receiver, broken, "rehearsal_1", T1);
	assert.deepEqual([first.passed, first.failures.map((f) => `${f.check}:${f.reason}`)], [false, ["automatic_renewal:no_express_consent"]]);
	assert.equal((await openCheckout(s.control, w.receiver, broken.offer, order("ord_2"))).ok, false, "a failed run is no pass");

	const fixed = ventureOf(w);
	const second = await runLaunchGate(s.control, w.cx, w.receiver, fixed, "rehearsal_2", T1);
	assert.deepEqual([second.passed, second.case, second.digest], [true, first.case, first.digest], "consent is not in the digest, so the same launch case passes");
	assert.deepEqual((await events(w, "case.decided", second.case)).map((d) => [d.outcome, d.launch.rehearsal]), [["block", "rehearsal_1"], ["allow", "rehearsal_2"]]);
	assert.equal((await events(w, "case.reopened", second.case)).length, 1);
	assert.deepEqual(await launchBlockers(s.control, fixed.offer, "development"), []);
	// Stripe's one-time checkout cannot take a renewal's consent or bill it again, so a renewal offer opens none.
	assert.deepEqual(await openCheckout(s.control, w.receiver, fixed.offer, order("ord_3")), { ok: false, reason: "no_subscription_checkout" });
	assert.equal(checkouts(w), 0);

	const once = onceOf(w);
	assert.equal((await openCheckout(s.control, w.receiver, once.offer, order("ord_4"))).ok, false, "an offer without renewal is a new digest with no pass yet");
	const onceRun = await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_3", T1);
	assert.ok(onceRun.passed && onceRun.case !== second.case);
	const opened = await openCheckout(s.control, w.receiver, once.offer, order("ord_5"));
	assert.ok(opened.ok && opened.url.startsWith("https://checkout.stripe.com/"), JSON.stringify(opened));
	assert.equal(checkouts(w), 1);
	const body = w.fake.received.find((r) => r.path === "/v1/checkout/sessions")?.body as Record<string, unknown> | undefined;
	assert.equal(JSON.stringify(body?.line_items).includes('"unit_amount":1900'), true, "Stripe charges the price that was checked");

	// G-49: a changed refund window is a new digest, which has no pass until the gate runs on it.
	const shorter = onceOf(w, { offer: { refund_window_days: 14, documents: { refund_policy: { vars: { refund_window_days: "14" } } } }, processor: { refund_window_days: 14 }, holdback: { refund_window_days: 14 } });
	const refused = await openCheckout(s.control, w.receiver, shorter.offer, order("ord_7"));
	assert.ok(!refused.ok && refused.reason === "launch_gate" && refused.blockers.includes("no_pass:refund_policy"), JSON.stringify(refused));
	assert.equal(checkouts(w), 1);
	const third = await runLaunchGate(s.control, w.cx, w.receiver, shorter, "rehearsal_4", T1);
	assert.ok(third.passed && third.digest !== onceRun.digest && third.case !== onceRun.case);
	assert.equal((await openCheckout(s.control, w.receiver, shorter.offer, order("ord_8"))).ok, true);
	assert.equal((await openCheckout(s.control, w.receiver, once.offer, order("ord_9"))).ok, true, "the earlier offer keeps its own pass");
});

test("L41: the launch source a campaign asks is launchBlockers on the business's latest registered offer, rebuilt whole from its row: no_offer before a pass, and the gate's own answer after one", async () => {
	const w = await world();
	const launch = launchOf(s.control, "development");
	assert.deepEqual(await launch(w.business), ["no_offer"], "a business whose offer never passed has nothing to send under");
	const broken = ventureOf(w, { checkout: { consent: "terms_link_only" } });
	assert.equal((await runLaunchGate(s.control, w.cx, w.receiver, broken, "rehearsal_L41a", T1)).passed, false);
	assert.deepEqual(await launch(w.business), ["no_offer"], "a failed run registers nothing");
	const once = onceOf(w);
	const run = await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_L41b", T1);
	assert.ok(run.passed);
	const row = (await s.admin.query("select digest, terms from offer where business = $1", [w.business])).rows;
	// The merge patch that made this offer left out its renewal, so its terms name none.
	assert.deepEqual(row, [{ digest: run.digest, terms: { documents: once.offer.documents } }], "the row keeps each document's template and variables");
	assert.deepEqual(await launch(w.business), [], "the rebuilt offer has the registered digest, whose pass stands");
	assert.deepEqual(await launch(newId("business")), ["no_offer"]);
	// A later offer registers after it, and a later run on that offer's digest blocks it: the source answers for the
	// latest offer, though the first one's pass still stands.
	const later = ventureOf(w, { offer: { refund_window_days: 14, documents: { refund_policy: { vars: { refund_window_days: "14" } } } }, processor: { refund_window_days: 14 }, holdback: { refund_window_days: 14 } });
	assert.ok((await runLaunchGate(s.control, w.cx, w.receiver, later, "rehearsal_L41c", T1)).passed);
	assert.deepEqual(await launch(w.business), []);
	assert.deepEqual(await launchOf(s.control, "production")(w.business), await launchBlockers(s.control, later.offer, "production"), "in production it is the gate's own answer on that offer");
	assert.equal((await runLaunchGate(s.control, w.cx, w.receiver, mergePatch(later, { checkout: { consent: "terms_link_only" } }) as Venture, "rehearsal_L41d", T1)).passed, false);
	const blocked = await launch(w.business);
	assert.ok(blocked.includes("no_pass:automatic_renewal"), JSON.stringify(blocked));
	assert.deepEqual(blocked, await launchBlockers(s.control, later.offer, "development"));
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development"), [], "the first offer's pass still stands");
});

test("SF6: an open S1 that breaks checkout refuses the hosted checkout with a typed answer, from the gate's read and from the executor's (G-20)", async () => {
	const w = await world();
	const once = onceOf(w);
	assert.ok((await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_h", T1)).passed);
	const s1 = newId("ticket");
	const file = () => s.admin.query("insert into ticket (id, business, owner_role, severity, breaks) select $1, $2, (select id from role where business = $2 order by id limit 1), 'S1', '{checkout}'", [s1, w.business]);
	const rows = async () => Number((await s.admin.query("select count(*)::int as n from event where business = $1 and type = 'provider.called' and payload -> 'checkout' = 'true'::jsonb", [w.business])).rows[0].n);
	// An S1 filed after the gate read the hold: the trigger refuses the executor's row, nothing leaves, and the gate
	// maps the executor's blocked answer.
	const late = { ...w.receiver, call: async (c: Parameters<typeof w.receiver.call>[0]) => (await file(), w.receiver.call(c)) };
	assert.deepEqual(await openCheckout(s.control, late, once.offer, order("ord_h1")), { ok: false, reason: "checkout_held" });
	assert.equal(checkouts(w), 0);
	assert.equal(await rows(), 0);
	// The gate's own read refuses before any call.
	assert.deepEqual(await openCheckout(s.control, w.receiver, once.offer, order("ord_h2")), { ok: false, reason: "checkout_held" });
	// The executor's answer, for a caller that did not read the hold, names the blocker.
	const call = checkoutCall({ order: "ord_h3", name: once.offer.name, amount_cents: once.offer.price_cents, success_url: "https://example.com/thanks", cancel_url: "https://example.com/cart" }, "checkout/ord_h3");
	assert.deepEqual(await w.receiver.call(call), { ok: false, reason: "blocked", blockers: [{ blocker: "checkout_held", business: w.business }] });
	assert.equal(checkouts(w), 0);
	assert.equal(await rows(), 0);
	// The fix ships: the ticket reaches verifying, and checkout opens with its row flagged from the manifest.
	await s.admin.query(`begin; set local session_replication_role = replica; update ticket set state = 'verifying', due_at = now(), claimed_by = owner_role, pull_request = 'PR 1', released_in = 'rel_1' where id = '${s1}'; commit`);
	assert.equal((await openCheckout(s.control, w.receiver, once.offer, order("ord_h4"))).ok, true);
	assert.equal(checkouts(w), 1);
	assert.equal(await rows(), 1);
});

test("L61 B: a customer's checkout at control's endpoint opens a session only when the gate and the hold let the offer sell, through the business's own connector, and a malformed or unknown path writes nothing", async () => {
	const w = await world();
	const opened: { connector: string; operation: string }[] = [];
	const open: CheckoutPort = async (x) => (opened.push({ connector: x.connector, operation: x.call.operation }), w.receiver.call(x.call));
	const endpoint = (environment: "development" | "production" = "development") => checkoutEndpoint(s.control, { entity: w.entity, environment, open, now: () => T1 });
	const base = "https://hooks.rehearsal.example.com";
	const post = (path: string, body = "", environment?: "development" | "production") => endpoint(environment)({ method: "POST", url: `${base}${path}`, body });
	const writes = async () => Number((await s.admin.query("select count(*)::int as n from event where entity = $1", [w.entity])).rows[0].n);
	const calls = async () => Number((await s.admin.query("select count(*)::int as n from event where business = $1 and type = 'provider.called'", [w.business])).rows[0].n);
	const quiet = async (why: string, page: Promise<{ status: number }>, status: number) => {
		const [n, c] = [await writes(), checkouts(w)];
		assert.equal((await page).status, status, why);
		assert.deepEqual([await writes(), checkouts(w), opened.length], [n, c, 0], `${why}: nothing is written and no session opens`);
	};
	const malformed = ["/checkout/not-a-business", `/checkout/${newId("business")}`, "/checkout/", `/checkout/${w.business}/later`, `/checkout/${w.business}%`, `/checkouts/${w.business}`, `/x/checkout/${w.business}`];
	for (const path of malformed) await quiet(path, post(path), 404);
	await quiet("before any gate run there is nothing to sell", post(`/checkout/${w.business}`), 404);
	assert.equal((await runLaunchGate(s.control, w.cx, w.receiver, ventureOf(w, { checkout: { consent: "terms_link_only" } }), "rehearsal_L61a", T1)).passed, false);
	await quiet("a failed gate run registers nothing to sell", post(`/checkout/${w.business}`), 404);

	const once = onceOf(w);
	const run = await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_L61b", T1);
	assert.ok(run.passed);
	// A blocked offer: in production the sources and templates counsel has not confirmed stand as launch blockers.
	const blocked = await post(`/checkout/${w.business}`, "", "production");
	assert.deepEqual([blocked.status, blocked.body], [409, "checkout is closed (launch_gate)"]);
	assert.deepEqual([checkouts(w), opened.length, await calls()], [0, 0, 0], "a blocked offer opens no session and calls no provider");
	// A held checkout: an open S1 that breaks checkout.
	const s1 = newId("ticket");
	await s.admin.query("insert into ticket (id, business, owner_role, severity, breaks) select $1, $2, (select id from role where business = $2 order by id limit 1), 'S1', '{checkout}'", [s1, w.business]);
	const held = await post(`/checkout/${w.business}`);
	assert.deepEqual([held.status, held.body], [409, "checkout is closed (checkout_held)"]);
	assert.deepEqual([checkouts(w), opened.length, await calls()], [0, 0, 0], "a held checkout opens no session and calls no provider");
	await s.admin.query(`begin; set local session_replication_role = replica; update ticket set state = 'verifying', due_at = now(), claimed_by = owner_role, pull_request = 'PR 1', released_in = 'rel_1' where id = '${s1}'; commit`);

	// The offer sells: one session, through the business's own Stripe connector, at the registered price, naming the offer,
	// a new order and the customer the business recorded for the address, with the return pages on the public host.
	const signup = await signupEndpoint(s.control, { method: "POST", url: `/signup/${w.business}`, body: "email=ada%40customers.example.com" }, T1);
	assert.equal(signup.status, 200);
	const customer = (await s.admin.query("select customer from customer_contact where business = $1", [w.business])).rows[0].customer as string;
	const sold = await post(`/checkout/${w.business}`, "email=Ada%40Customers.example.com");
	assert.equal(sold.status, 303);
	assert.ok(sold.location?.startsWith("https://checkout.stripe.com/") && sold.body === sold.location, JSON.stringify(sold));
	assert.deepEqual(opened, [{ connector: w.connector, operation: "checkout" }]);
	const session = w.fake.received.filter((r) => r.path === "/v1/checkout/sessions").at(-1)?.body as { metadata: Record<string, string>; success_url: string; cancel_url: string; line_items: { price_data: { unit_amount: number } }[] };
	assert.match(session.metadata.order ?? "", /^ord_[0-9A-HJKMNP-TV-Z]{26}$/);
	assert.deepEqual({ ...session.metadata, order: "" }, { order: "", offer: run.digest, customer });
	assert.deepEqual([session.success_url, session.cancel_url, session.line_items[0]!.price_data.unit_amount], [`${base}/checkout/${w.business}/paid`, `${base}/checkout/${w.business}/cancelled`, once.offer.price_cents]);
	assert.equal(await calls(), 1, "the executor's call recorded the session first");
	// An address the business never recorded names no customer.
	assert.equal((await post(`/checkout/${w.business}`, "email=bob%40customers.example.com")).status, 303);
	const second = w.fake.received.filter((r) => r.path === "/v1/checkout/sessions").at(-1)?.body as { metadata: Record<string, string> };
	assert.deepEqual(Object.keys(second.metadata).sort(), ["offer", "order"]);
	assert.notEqual(second.metadata.order, session.metadata.order, "each checkout is a new order");
	// The return pages answer and write nothing; any other method on them, or a GET of the checkout, does neither.
	const get = (path: string) => endpoint()({ method: "GET", url: `${base}${path}`, body: "" });
	assert.deepEqual([(await get(`/checkout/${w.business}/paid`)).status, (await get(`/checkout/${w.business}/cancelled`)).status], [200, 200]);
	opened.length = 0;
	await quiet("a POST to a return page", post(`/checkout/${w.business}/paid`), 405);
	await quiet("a GET of the checkout", get(`/checkout/${w.business}`), 405);
	await quiet("a return page of an unknown business", get(`/checkout/${newId("business")}/paid`), 404);
	// While the offer sells, a malformed or unknown path still opens nothing.
	for (const path of malformed) await quiet(`${path} while the offer sells`, post(path), 404);
	// A renewal offer registered later is the one the site sells, and Stripe's one-time checkout cannot bill it.
	assert.ok((await runLaunchGate(s.control, w.cx, w.receiver, ventureOf(w), "rehearsal_L61c", T1)).passed);
	const renewal = await post(`/checkout/${w.business}`);
	assert.deepEqual([renewal.status, renewal.body, opened.length], [409, "checkout is closed (no_subscription_checkout)", 0]);
	// Without the executor's port nothing opens.
	assert.equal((await checkoutEndpoint(s.control, { entity: w.entity, environment: "development", open: null, now: () => T1 })({ method: "POST", url: `${base}/checkout/${w.business}`, body: "" })).status, 503);
});

test("Result in production: checkout also needs counsel's confirmation of every source and template, and the environment is the processor connector's own", async () => {
	const w = await world();
	const once = onceOf(w);
	assert.ok((await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_1", T1)).passed);
	// Counsel's records land one by one, so the blockers are whichever sources and templates lack one today.
	const cites = [...new Set(PLAYBOOKS.launch.filter((p) => CHECKS[p.check].applies(once.offer)).flatMap((p) => p.cites))].sort();
	const templates = [...new Set(Object.values(once.offer.documents).map((d) => d.template))].sort();
	const unconfirmed = [
		...cites.filter((id) => !sourceConfirmed(LIB.sources.get(id)!)).map((id) => `unconfirmed_source:${id}`),
		...templates.filter((id) => !templateConfirmed(LIB.templates.get(id)!)).map((id) => `unconfirmed_template:${id}`),
	];
	assert.ok(cites.length > 0 && templates.length > 0);
	const live = await launchBlockers(s.control, once.offer, "production");
	assert.deepEqual(live, unconfirmed);
	const opened = await openCheckout(s.control, { ...w.receiver, environment: "production" }, once.offer, order("ord_1"));
	assert.deepEqual(opened, live.length ? { ok: false, reason: "launch_gate", blockers: live } : { ok: true, url: (opened as { url?: string }).url });
	assert.equal(checkouts(w), live.length ? 0 : 1, "Stripe sees a production checkout only once counsel confirmed everything");
	assert.equal((await openCheckout(s.control, w.receiver, once.offer, order("ord_2"))).ok, true, "a development connector needs no counsel record");
	const decisions = (await events(w, "case.decided", (await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_2", T1)).case)).length;
	await assert.rejects(runLaunchGate(s.control, w.cx, { ...w.receiver, environment: "production" }, once, "rehearsal_3", T1), /not_rehearsal/, "a gate run passes only in rehearsal");
	assert.equal(decisions, 2);
	assert.equal((await events(w, "case.decided", (await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_4", T1)).case)).length, 3, "the refused run decided nothing");
});

// A review date is a local day in the loop's time zone, which reopenDue reads as a local day too. Each run is on 1
// January local: 2 January in UTC in New York and Los Angeles, 31 December in UTC in Tokyo.
for (const [tz, hm, at] of [
	["America/New_York", "22:30", "2027-01-02T03:30:00.000Z"],
	["America/Los_Angeles", "20:00", "2027-01-02T04:00:00.000Z"],
	["Asia/Tokyo", "08:00", "2026-12-31T23:00:00.000Z"],
] as const)
	test(`G-49: a gate run at ${hm} on 1 January in ${tz} sets the launch case's review date 30 local days on, 31 January`, async () => {
		const w = await world(tz);
		const run = await runLaunchGate(s.control, w.cx, w.receiver, onceOf(w), "rehearsal_1", at as Instant);
		const [decided] = await events(w, "case.decided", run.case);
		assert.equal(decided.review_on, "2027-01-31");
		assert.equal((await s.admin.query("select review_on::text as d from compliance_case where id = $1", [run.case])).rows[0].d, "2027-01-31");
	});

test("G-49: a pass stands for the playbook versions it ran under, and until the launch case reopens at its review date", async () => {
	const w = await world();
	const once = onceOf(w);
	const run = await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_1", T1);
	assert.ok(run.passed);
	const [decided] = await events(w, "case.decided", run.case);
	assert.equal(decided.review_on, daysAfterT1(30), "the launch case's review date is 30 days after the run");
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development", PLAYBOOKS), []);
	const newer = { ...PLAYBOOKS, launch: PLAYBOOKS.launch.map((p) => (p.check === "refund_policy" ? { ...p, version: p.version + 1 } : p)) };
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development", newer), ["no_pass:refund_policy"], "a newer playbook version has no pass yet");

	assert.deepEqual(await reopenDue(s.control, w.cx, `${daysAfterT1(30)}T00:00:00.000Z` as Instant, daysAfterT1(30), []), [run.case]);
	const due = PLAYBOOKS.launch.filter((p) => !["automatic_renewal", "shipping", "product_safety", "sales_tax", "service_terms"].includes(p.check)).map((p) => `no_pass:${p.check}`);
	assert.deepEqual((await launchBlockers(s.control, once.offer, "development")).sort(), due.sort(), "a reopened launch case is no pass");
	assert.equal((await openCheckout(s.control, w.receiver, once.offer, order("ord_1"))).ok, false);
	assert.ok((await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_2", T1)).passed);
	assert.equal((await openCheckout(s.control, w.receiver, once.offer, order("ord_2"))).ok, true);
});

test("Lifecycle: an open case is decided only under a reviewed playbook that matches it, and a referred case only by the human decision the owner records", async () => {
	const w = await world();
	const facts = { reason: "refund_policy_question", activity: "refund", authorities: [], affected: "refund" as const, review_on: "2027-01-07" };
	const opened = await tx(s.control, (c) => openCase(c, w.cx, w.business, facts, T1));
	const decide = (ctx: typeof w.cx, d: Record<string, unknown>) => tx(s.control, (c) => decideCase(c, ctx, opened.case, { outcome: "allow", conditions: [], review_on: "2027-01-07", ...d } as never, T1));
	await assert.rejects(decide(w.cx, { playbooks: [] }), /no_matching_playbook/);
	await assert.rejects(decide(w.cx, { playbooks: ["case.billing_country@1"] }), /no_matching_playbook/, "a playbook whose trigger is another reason");
	await assert.rejects(decide(w.ox, { human: counsel }), /no_matching_playbook/, "an open case goes to a human only by referral");
	assert.equal(await caseState(s.control, w.entity, opened.case), "open");

	await tx(s.control, (c) => referCase(c, w.cx, opened.case, { to: "counsel", reason: "no playbook covers it" }, T1));
	await assert.rejects(decide(w.cx, { human: counsel }), /no_human_decision/, "Compliance cannot record the human decision");
	await assert.rejects(decide(w.ox, {}), /no_human_decision/);
	await assert.rejects(decide(w.ox, { playbooks: ["case.billing_country@1"] }), /no_human_decision/);
	assert.equal(await caseState(s.control, w.entity, opened.case), "referred");
	assert.deepEqual((await activeHolds(opened.case)).map((h) => h.kind), ["refund"], "nothing refused released the hold");

	await decide(w.ox, { human: counsel });
	assert.equal(await caseState(s.control, w.entity, opened.case), "decided");
	assert.deepEqual(await activeHolds(opened.case), []);
	assert.deepEqual((await events(w, "case.decided", opened.case)).map((d) => d.human), [counsel]);
});

const refusedFor = (reason: string) => (e: unknown) => e instanceof CaseRefused && e.reason === reason;

test("Lifecycle: a playbook decides with the outcome it states at its version, and a referred case takes only a human decision from whom it went to, named, on a real day no later than today", async () => {
	const w = await world();
	const billing = { reason: "billing_country_outside_checkout_countries", activity: "sale", authorities: [], affected: null, review_on: "2027-01-07" };
	const open = async () => (await tx(s.control, (c) => openCase(c, w.cx, w.business, billing, T1))).case;
	const decide = (ctx: typeof w.cx, id: string, d: Record<string, unknown>) => tx(s.control, (c) => decideCase(c, ctx, id, { outcome: "block", conditions: [], review_on: "2027-01-07", ...d } as never, T1));
	const id = await open();
	await assert.rejects(decide(w.cx, id, { outcome: "allow", playbooks: ["case.billing_country@1"] }), refusedFor("no_matching_playbook"), "its playbook states block");
	await assert.rejects(decide(w.cx, id, { playbooks: ["case.billing_country@2"] }), refusedFor("no_matching_playbook"), "a version not in force");
	await decide(w.cx, id, { playbooks: ["case.billing_country@1"] });

	// A referred case takes no playbook decision, even from the playbook whose trigger is its reason.
	const referred = await open();
	await tx(s.control, (c) => referCase(c, w.cx, referred, { to: "counsel", reason: "the playbook leaves this one open" }, T1));
	for (const ctx of [w.cx, w.ox]) await assert.rejects(decide(ctx, referred, { playbooks: ["case.billing_country@1"] }), refusedFor("no_human_decision"));
	// The latest day a decision may carry is the day the decision is recorded, anywhere on Earth (UTC+14).
	const latest = new Date(Date.parse(T1) + 14 * 3_600_000).toISOString().slice(0, 10);
	const dayAfterLatest = new Date(Date.parse(`${latest}T00:00:00.000Z`) + DAY).toISOString().slice(0, 10);
	for (const human of [
		{ ...counsel, by: "accountant" },
		{ ...counsel, name: 42 },
		{ ...counsel, name: " " },
		{ ...counsel, decided_on: "2026-12-8" },
		{ ...counsel, decided_on: "8 December 2026" },
		{ ...counsel, decided_on: "2026-02-30" },
		{ ...counsel, decided_on: "2026-11" },
		{ ...counsel, decided_on: "2026-99-99" },
		{ ...counsel, decided_on: "2099-01-01" },
		{ ...counsel, decided_on: dayAfterLatest },
	])
		await assert.rejects(decide(w.ox, referred, { human }), refusedFor("no_human_decision"), JSON.stringify(human));
	assert.equal(await caseState(s.control, w.entity, referred), "referred");
	await decide(w.ox, referred, { human: { ...counsel, decided_on: latest } });

	// A referral goes only to counsel, the accountant or the owner.
	const elsewhere = await open();
	await assert.rejects(tx(s.control, (c) => referCase(c, w.cx, elsewhere, { to: "ceo" as never, reason: "a referral to no one who decides" }, T1)), refusedFor("wrong_referral"));
	assert.equal(await caseState(s.control, w.entity, elsewhere), "open");
});

// The bounds are days anywhere on Earth, so these run on a fixed clock at each boundary.
test("Lifecycle: a human decision's day falls between the referral's day in UTC-12 and the record's day in UTC+14, and it comes from the person of the latest referral", async () => {
	const w = await world();
	const open = async () => (await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "refund_policy_question", activity: "refund", authorities: [], affected: null, review_on: "2027-01-07" }, T1))).case;
	const refer = (id: string, to: "counsel" | "accountant", at: string) => tx(s.control, (c) => referCase(c, w.cx, id, { to, reason: "a person decides it" }, at as Instant));
	const decide = (id: string, human: object, at: string) => tx(s.control, (c) => decideCase(c, w.ox, id, { outcome: "allow", human, conditions: [], review_on: "2027-01-07" } as never, at as Instant));

	// 2026-12-11 begins in UTC+14 at 10:00 UTC on 2026-12-10.
	const late = await open();
	await refer(late, "counsel", "2026-12-10T09:00:00.000Z");
	await assert.rejects(decide(late, { ...counsel, decided_on: "2026-12-11" }, "2026-12-10T09:59:59.999Z"), refusedFor("no_human_decision"));
	await decide(late, { ...counsel, decided_on: "2026-12-11" }, "2026-12-10T10:00:00.000Z");

	// 2026-12-10 begins in UTC-12 at 12:00 UTC on 2026-12-10, so a case referred then takes no decision dated before it.
	const early = await open();
	await refer(early, "counsel", "2026-12-10T12:00:00.000Z");
	for (const decided_on of ["0000-01-01", "2026-12-09"]) await assert.rejects(decide(early, { ...counsel, decided_on }, "2026-12-10T12:00:00.000Z"), refusedFor("no_human_decision"), decided_on);
	await decide(early, { ...counsel, decided_on: "2026-12-10" }, "2026-12-10T12:00:00.000Z");
	const earlier = await open();
	await refer(earlier, "counsel", "2026-12-10T11:59:59.999Z");
	await decide(earlier, { ...counsel, decided_on: "2026-12-09" }, "2026-12-10T12:00:00.000Z");

	// A day that does not exist is refused inside the bounds too: these run from 2026-11-30 to 2026-12-01.
	const unreal = await open();
	await refer(unreal, "counsel", "2026-11-30T12:00:00.000Z");
	await assert.rejects(decide(unreal, { ...counsel, decided_on: "2026-11-31" }, "2026-11-30T12:00:00.000Z"), refusedFor("no_human_decision"));
	await decide(unreal, { ...counsel, decided_on: "2026-12-01" }, "2026-11-30T12:00:00.000Z");

	// Referred twice: only the person of the latest referral decides it.
	const twice = await open();
	await refer(twice, "counsel", T1);
	await decide(twice, counsel, T1);
	await tx(s.control, (c) => reopenCase(c, w.cx, twice, "source_changed", T1));
	await refer(twice, "accountant", T1);
	await assert.rejects(decide(twice, counsel, T1), refusedFor("no_human_decision"), "counsel no longer has the case");
	await decide(twice, { ...counsel, by: "accountant", name: "Accountant Fixture" }, T1);
	assert.deepEqual((await events(w, "case.decided", twice)).map((d) => d.human.by), ["counsel", "accountant"]);
});

test("Lifecycle: a referral with no instant, or a decision at no valid instant, takes no human decision: the call is refused, not thrown", async () => {
	const w = await world();
	const open = async () => (await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "refund_policy_question", activity: "refund", authorities: [], affected: null, review_on: "2027-01-07" }, T1))).case;
	const decide = (id: string, at: string) => tx(s.control, (c) => decideCase(c, w.ox, id, { outcome: "allow", human: counsel, conditions: [], review_on: "2027-01-07" }, at as Instant));

	// A referral recorded with no `at`, as referCase wrote one before it recorded the instant, and one with `at` null.
	for (const at of [undefined, null]) {
		const id = await open();
		await tx(s.control, async (c) => {
			await c.query("update compliance_case set state = 'referred' where id = $1", [id]);
			await append(c, w.cx, "case.referred", w.business, { case: id, to: "counsel", reason: "a person decides it", ...(at === undefined ? {} : { at }) });
		});
		await assert.rejects(decide(id, T1), refusedFor("no_human_decision"), `referral at ${at}`);
		assert.equal(await caseState(s.control, w.entity, id), "referred");
	}

	// A decision recorded at no instant, or at the last instant a Date holds, whose day in UTC+14 is none.
	const id = await open();
	await tx(s.control, (c) => referCase(c, w.cx, id, { to: "counsel", reason: "a person decides it" }, T1));
	for (const at of ["not an instant", "+275760-09-13T00:00:00.000Z"]) await assert.rejects(decide(id, at), refusedFor("no_human_decision"), at);
	await decide(id, T1);
	assert.equal(await caseState(s.control, w.entity, id), "decided");
});

test("Lifecycle: no caller decides, refers or reopens a case of another entity, that entity's compliance role and owner included", async () => {
	const a = await world();
	const b = await world();
	const billing = await tx(s.control, (c) => openCase(c, a.cx, a.business, { reason: "billing_country_outside_checkout_countries", activity: "sale", authorities: [], affected: null, review_on: "2027-01-07" }, T1));
	const held = await tx(s.control, (c) => openCase(c, a.cx, a.business, { reason: "refund_policy_question", activity: "refund", authorities: [], affected: "refund" as const, review_on: "2027-01-07" }, T1));
	await assert.rejects(tx(s.control, (c) => decideCase(c, b.cx, billing.case, { outcome: "block", playbooks: ["case.billing_country@1"], conditions: [], review_on: "2027-01-07" }, T1)), refusedFor("unknown_case"));
	await assert.rejects(tx(s.control, (c) => referCase(c, b.cx, held.case, { to: "counsel", reason: "no playbook covers it" }, T1)), refusedFor("unknown_case"));
	await tx(s.control, (c) => referCase(c, a.cx, held.case, { to: "counsel", reason: "no playbook covers it" }, T1));
	await assert.rejects(tx(s.control, (c) => decideCase(c, b.ox, held.case, { outcome: "allow", human: counsel, conditions: [], review_on: "2027-01-07" }, T1)), refusedFor("unknown_case"));
	assert.equal((await s.admin.query("select from event where type = 'case.decided' and payload ->> 'case' = any($1)", [[billing.case, held.case]])).rowCount, 0);
	assert.deepEqual((await activeHolds(held.case)).map((h) => h.kind), ["refund"]);
	await assert.rejects(caseState(s.control, b.entity, held.case), refusedFor("unknown_case"));

	await tx(s.control, (c) => decideCase(c, a.ox, held.case, { outcome: "allow", human: counsel, conditions: [], review_on: "2027-01-07" }, T1));
	await assert.rejects(tx(s.control, (c) => reopenCase(c, b.cx, held.case, "source_changed", T1)), refusedFor("unknown_case"));
	assert.deepEqual(await activeHolds(held.case), [], "B's refused reopen held nothing again");
	assert.deepEqual(await reopenDue(s.control, b.cx, "2027-01-07T00:00:00.000Z" as Instant, "2027-01-07", []), [], "B's daily job reopens none of A's cases");
});

test("Lifecycle: no entity opens a case on another entity's business or runs the launch gate for its offer, so it can neither pass nor lock out that offer", async () => {
	const a = await world();
	const b = await world();
	const count = async (sql: string) => (await s.admin.query(sql, [a.business])).rowCount;
	const held = "select from hold where scope_ref = $1 and class = 'compliance'";
	const opened = "select from event where type = 'case.opened' and business = $1";
	const before = [await count(held), await count(opened)];
	await assert.rejects(tx(s.control, (c) => openCase(c, b.cx, a.business, { reason: "refund_policy_question", activity: "refund", authorities: [], affected: "refund" as const, review_on: "2027-01-07" }, T1)), refusedFor("unknown_business"));
	assert.deepEqual([await count(held), await count(opened)], before, "the refused case placed no hold and opened nothing");

	const once = onceOf(a);
	const due = PLAYBOOKS.launch.filter((p) => CHECKS[p.check].applies(once.offer)).map((p) => `no_pass:${p.check}`);
	await assert.rejects(runLaunchGate(s.control, b.cx, b.receiver, once, "rehearsal_b1", T1), refusedFor("unknown_business"));
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development"), due);
	assert.equal((await openCheckout(s.control, a.receiver, once.offer, order("ord_1"))).ok, false);
	const run = await runLaunchGate(s.control, a.cx, a.receiver, once, "rehearsal_a1", T1);
	assert.ok(run.passed);
	// Once A's launch case exists, B's run for that digest is refused as well, failing venture or passing.
	for (const v of [onceOf(a, { email: { footer: { postal_address: "" } } }), once])
		await assert.rejects(runLaunchGate(s.control, b.cx, b.receiver, v, "rehearsal_b2", T1), refusedFor("unknown_case"));
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development"), []);
	// And while A's case stands open after its review date, B's run cannot decide it.
	assert.deepEqual(await reopenDue(s.control, a.cx, `${daysAfterT1(30)}T00:00:00.000Z` as Instant, daysAfterT1(30), []), [run.case]);
	await assert.rejects(runLaunchGate(s.control, b.cx, b.receiver, once, "rehearsal_b3", T1), refusedFor("unknown_case"));
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development"), due);
	assert.equal((await runLaunchGate(s.control, a.cx, a.receiver, once, "rehearsal_a2", T1)).case, run.case, "A's own run works again");
	assert.deepEqual((await events(a, "case.decided", run.case)).map((d) => d.launch.rehearsal), ["rehearsal_a1", "rehearsal_a2"]);
	assert.equal((await s.admin.query("select from event where type = 'case.decided' and payload ->> 'case' = $1", [run.case])).rowCount, 2, "no decision on another chain");
	assert.equal((await openCheckout(s.control, a.receiver, once.offer, order("ord_2"))).ok, true);
});

test("G-49: only a gate run decides a launch case, so neither a record made by hand, a copied record, a referral nor a human decision opens checkout", async () => {
	const w = await world();
	const failing = onceOf(w, { offer: { refund_window_days: 3 } });
	const blocked = await runLaunchGate(s.control, w.cx, w.receiver, failing, "rehearsal_1", T1);
	assert.equal(blocked.passed, false);
	const once = onceOf(w);
	const passing = await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_2", T1);
	assert.ok(passing.passed);
	const [passed] = await events(w, "case.decided", passing.case);
	const due = PLAYBOOKS.launch.filter((p) => CHECKS[p.check].applies(once.offer));
	const noPass = due.map((p) => `no_pass:${p.check}`);
	const bumped = { ...PLAYBOOKS, launch: PLAYBOOKS.launch.map((p) => ({ ...p, version: p.version + 1 })) };
	const decide = (ctx: typeof w.cx, id: string, d: Record<string, unknown>) => tx(s.control, (c) => decideCase(c, ctx, id, { outcome: "allow", conditions: [], review_on: "2027-01-07", ...d } as never, T1));

	// (a) A record made by hand for the failing offer, by Compliance.
	await tx(s.control, (c) => reopenCase(c, w.cx, blocked.case, "decided by hand", T1));
	await assert.rejects(decide(w.cx, blocked.case, { launch: { offer_digest: blocked.digest, failures: [] } }), refusedFor("launch_case"));
	await assert.rejects(decide(w.cx, blocked.case, { playbooks: due.map(ref), launch: { ...passed.launch, offer_digest: blocked.digest } }), refusedFor("launch_case"));
	assert.deepEqual(await openCheckout(s.control, w.receiver, failing.offer, order("ord_1")), { ok: false, reason: "launch_gate", blockers: noPass });

	// (b) The passing offer's case reopens at its review date, and its earlier record decides it with no new gate run.
	assert.deepEqual(await reopenDue(s.control, w.cx, `${daysAfterT1(30)}T00:00:00.000Z` as Instant, daysAfterT1(30), []), [passing.case]);
	await assert.rejects(decide(w.cx, passing.case, { playbooks: due.map(ref), launch: passed.launch }), refusedFor("launch_case"));
	assert.deepEqual(await openCheckout(s.control, w.receiver, once.offer, order("ord_2")), { ok: false, reason: "launch_gate", blockers: noPass });

	// (c) A launch case is never referred, and the owner cannot record counsel's allow on it, under newer versions either.
	await assert.rejects(tx(s.control, (c) => referCase(c, w.cx, passing.case, { to: "counsel", reason: "asked to pass it by hand" }, T1)), refusedFor("launch_case"));
	await assert.rejects(decide(w.ox, passing.case, { human: counsel, playbooks: bumped.launch.filter((p) => CHECKS[p.check].applies(once.offer)).map(ref), launch: passed.launch }), refusedFor("launch_case"));
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development", bumped), noPass);
	assert.equal(await caseState(s.control, w.entity, passing.case), "open");

	// (d) A gate run passes it again, under the versions its record's checks name, which newer versions do not match.
	assert.ok((await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_3", T1)).passed);
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development"), []);
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development", bumped), noPass);
	assert.equal(checkouts(w), 0);
});

// What code that holds control's database role could write without the case calls: a case and its decision, appended
// as events. The gate still finds only a case of the offer's own entity, and checkout still reads the gate record.
const writeOpened = (ctx: { entity: string; policyVersion: string; role: string }, id: string, business: string, facts: object) =>
	tx(s.control, async (c) => {
		await c.query("insert into compliance_case (id, business, review_on) values ($1, $2, '2027-01-07')", [id, business]);
		await c.query("select append_event($1, 'case.opened', $2, $3, $4, $5::jsonb, $6)", [newId("event"), ctx.entity, business, ctx.policyVersion, JSON.stringify({ case: id, ...facts }), ctx.role]);
	});
const writeDecided = (ctx: { entity: string; policyVersion: string; role: string }, id: string, business: string, decision: object) =>
	tx(s.control, async (c) => {
		await c.query("update compliance_case set state = 'decided' where id = $1", [id]);
		await c.query("select append_event($1, 'case.decided', $2, $3, $4, $5::jsonb, $6)", [newId("event"), ctx.entity, business, ctx.policyVersion, JSON.stringify({ case: id, ...decision }), ctx.role]);
	});

test("G-49: a decision written outside a gate run passes checkout only on a case of the offer's own entity, with a gate record of the digest checkout opens, no failure and the versions in force", async () => {
	const a = await world();
	const b = await world();
	const once = onceOf(a);
	const digest = offerDigest(LIB, once.offer);
	const due = PLAYBOOKS.launch.filter((p) => CHECKS[p.check].applies(once.offer));
	const noPass = due.map((p) => `no_pass:${p.check}`);
	const record = { offer_digest: digest, rehearsal: "rehearsal_0", checks: evaluate(once, LIB, PLAYBOOKS).applied, failures: [] };
	const allow = { outcome: "allow", conditions: [], review_on: "2027-01-07" };

	// A launch case on B's chain for A's offer, opened before any of A's and decided with a whole record.
	const foreign = newId("compliance_case");
	await writeOpened(b.cx, foreign, a.business, { reason: LAUNCH, activity: "launch", offer_digest: digest, authorities: [], affected: null, review_on: "2027-01-07" });
	await writeDecided(b.cx, foreign, a.business, { ...allow, playbooks: due.map(ref), launch: record });
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development"), noPass, "a case of another entity is no case of the offer's");
	// The address is not in the digest, so this run fails on A's launch case for the same digest.
	const run = await runLaunchGate(s.control, a.cx, a.receiver, onceOf(a, { email: { footer: { postal_address: "" } } }), "rehearsal_1", T1);
	assert.deepEqual([run.passed, run.digest, run.case === foreign], [false, digest, false], "B's case does not lock A out");
	const [blocked] = await events(a, "case.decided", run.case);

	const other = await runLaunchGate(s.control, a.cx, a.receiver, onceOf(a, { offer: { price_cents: 2900 } }), "rehearsal_2", T1);
	assert.ok(other.passed && other.digest !== digest);
	const [otherPassed] = await events(a, "case.decided", other.case);
	await writeDecided(a.cx, run.case, a.business, { ...allow, launch: otherPassed.launch });
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development"), noPass, "a record of another digest");
	await writeDecided(a.cx, run.case, a.business, { ...allow, launch: { ...blocked.launch, failures: "none" } });
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development"), noPass, "failures that are no list");
	const newer = { ...PLAYBOOKS, launch: PLAYBOOKS.launch.map((p) => (p.check === "refund_policy" ? { ...p, version: p.version + 1 } : p)) };
	await writeDecided(a.cx, run.case, a.business, { ...allow, playbooks: newer.launch.filter((p) => CHECKS[p.check].applies(once.offer)).map(ref), launch: { ...blocked.launch, failures: [] } });
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development", newer), ["no_pass:refund_policy"], "the record's checks name the version it ran under, whatever the decision lists");

	// Known limit (docs/spec/11-legal-compliance.md, "How the gate runs"): a whole record of the digest, written outside a
	// gate run by code that holds control's database role, passes. No case call and no tool takes one.
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development"), []);
});

test("G-49: a second launch case opened by hand for a digest changes nothing, because checkout and the gate keep to the first", async () => {
	const w = await world();
	const once = onceOf(w);
	const run = await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_1", T1);
	assert.ok(run.passed);
	const hand = await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: LAUNCH, activity: "launch", offer_digest: run.digest, authorities: [], affected: null, review_on: "2027-01-07" }, T1));
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development"), []);
	assert.equal((await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_2", T1)).case, run.case);
	assert.equal(await caseState(s.control, w.entity, hand.case), "open");
});

test("G-49: a `case` key in a case call's facts or decision names no other case, so it neither passes an offer nor revokes a pass", async () => {
	const w = await world();
	const failing = onceOf(w, { offer: { refund_window_days: 3 } });
	const blocked = await runLaunchGate(s.control, w.cx, w.receiver, failing, "rehearsal_1", T1);
	const once = onceOf(w);
	const passing = await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_2", T1);
	assert.deepEqual([blocked.passed, passing.passed], [false, true]);
	const [passed] = await events(w, "case.decided", passing.case);
	const blockers = await launchBlockers(s.control, failing.offer, "development");
	assert.notDeepEqual(blockers, []);
	const plain = async () => (await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "refund_policy_question", activity: "refund", authorities: [], affected: null, review_on: "2027-01-07" }, T1))).case;

	// The owner records counsel's allow on an ordinary referred case, with a decision whose `case` names the failing
	// offer's launch case and whose record is the passing one's under the failing digest (rv3 probe B1).
	const y = await plain();
	await tx(s.control, (c) => referCase(c, w.cx, y, { to: "counsel", reason: "a person decides it" }, T1));
	await tx(s.control, (c) => decideCase(c, w.ox, y, { outcome: "allow", human: counsel, conditions: [], review_on: "2027-01-07", case: blocked.case, launch: { ...passed.launch, offer_digest: blocked.digest } }, T1));
	assert.deepEqual((await events(w, "case.decided", y)).map((d) => d.outcome), ["allow"]);
	assert.deepEqual((await events(w, "case.decided", blocked.case)).map((d) => d.outcome), ["block"]);
	assert.deepEqual(await launchBlockers(s.control, failing.offer, "development"), blockers);
	assert.equal((await openCheckout(s.control, w.receiver, failing.offer, order("ord_1"))).ok, false);

	// Compliance decides a G-51 case block under its playbook, with a decision whose `case` names the passing launch case.
	const k = (await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "billing_country_outside_checkout_countries", activity: "sale", authorities: [], affected: null, review_on: "2027-01-07", charge: "ch_fixture" }, T1))).case;
	await tx(s.control, (c) => decideCase(c, w.cx, k, { outcome: "block", playbooks: ["case.billing_country@1"], conditions: [], review_on: "2027-01-07", case: passing.case }, T1));
	assert.deepEqual((await events(w, "case.decided", passing.case)).map((d) => d.outcome), ["allow"]);
	assert.deepEqual(await launchBlockers(s.control, once.offer, "development"), []);

	// A launch case opened by hand whose facts' `case` names a decided case holding a pass record for a digest never
	// gated (rv3 probe B2).
	const z = await plain();
	await tx(s.control, (c) => referCase(c, w.cx, z, { to: "counsel", reason: "a person decides it" }, T1));
	const fresh = onceOf(w, { offer: { refund_window_days: 1 } });
	const digest = offerDigest(LIB, fresh.offer);
	await tx(s.control, (c) => decideCase(c, w.ox, z, { outcome: "allow", human: counsel, conditions: [], review_on: "2027-01-07", launch: { ...passed.launch, offer_digest: digest } }, T1));
	const hand = await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: LAUNCH, activity: "launch", offer_digest: digest, authorities: [], affected: null, review_on: "2027-01-07", case: z }, T1));
	assert.notEqual(hand.case, z);
	assert.deepEqual((await events(w, "case.opened", z)).map((f) => f.reason), ["refund_policy_question"]);
	assert.deepEqual(
		await launchBlockers(s.control, fresh.offer, "development"),
		PLAYBOOKS.launch.filter((p) => CHECKS[p.check].applies(fresh.offer)).map((p) => `no_pass:${p.check}`),
	);
	assert.equal(checkouts(w), 0);
});

test("Lifecycle: a case another entity opens with a `case` key naming this entity's case is a case of its own, and still reaches nothing of this entity's", async () => {
	const a = await world();
	const b = await world();
	const facts = { reason: "refund_policy_question", activity: "refund", authorities: [], affected: "refund" as const, review_on: "2027-01-07" };
	const ka = (await tx(s.control, (c) => openCase(c, a.cx, a.business, facts, T1))).case;
	// rv3 probe C7.
	const kb = (await tx(s.control, (c) => openCase(c, b.cx, b.business, { ...facts, affected: null, case: ka }, T1))).case;
	assert.notEqual(kb, ka);
	assert.equal(await caseState(s.control, b.entity, kb), "open");
	await assert.rejects(caseState(s.control, b.entity, ka), refusedFor("unknown_case"));
	await assert.rejects(tx(s.control, (c) => referCase(c, b.cx, ka, { to: "counsel", reason: "a person decides it" }, T1)), refusedFor("unknown_case"));
	await assert.rejects(tx(s.control, (c) => decideCase(c, b.ox, ka, { outcome: "allow", human: counsel, conditions: [], review_on: "2027-01-07" }, T1)), refusedFor("unknown_case"));
	assert.equal(await caseState(s.control, a.entity, ka), "open");
	assert.deepEqual((await activeHolds(ka)).map((h) => h.kind), ["refund"]);
	const crossed = await s.admin.query("select from event e join business z on z.id = e.business where e.payload ->> 'case' = any($1) and z.entity <> e.entity", [[ka, kb]]);
	assert.equal(crossed.rowCount, 0, "no case event on a chain other than its business's entity");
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
	assert.equal(await caseState(s.control, w.entity, opened.case), "referred");
	assert.equal((await s.admin.query("select from event where type = 'owner.exception_opened' and payload ->> 'case' = $1", [opened.case])).rowCount, 1);

	const sub = ok(await w.a.submit({ requester: w.role.gm, task: w.task, draft: { kind: "refund", entity: w.entity, business: w.business, charge: sale.charge, amount_cents: 100, expires_at: WEEK }, at: T1 }));
	const approver = w.role[(sub.approvers[0] ?? "director") as RoleTitle];
	ok(await w.a.decide({ request: sub.request, approver, outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
	ok(await w.a.reserve({ request: sub.request, at: T1 }));
	const held = await w.a.issue({ request: sub.request, at: T1 });
	assert.ok(!held.ok && held.reason === "blocked" && held.blockers?.some((b) => b.blocker === "hold" && b.class === "compliance"), JSON.stringify(held));

	await tx(s.control, (c) => decideCase(c, w.ox, opened.case, { outcome: "allow_with_conditions", human: counsel, conditions: ["refunds name the original charge"], review_on: "2027-01-07" }, T1));
	assert.deepEqual(await activeHolds(opened.case), []);
	assert.deepEqual((await s.admin.query("select payload -> 'conditions' as c from event where type = 'hold.released' and payload ->> 'case' = $1", [opened.case])).rows[0]?.c, ["refunds name the original charge"]);
	assert.equal((await w.a.issue({ request: sub.request, at: T1 })).ok, true);

	// Block keeps the hold.
	const blocked = await tx(s.control, (c) => openCase(c, w.cx, w.business, { ...facts, affected: "mail.send" as const }, T1));
	await decideByCounsel(w, blocked.case, "block", [], "2027-01-07");
	assert.deepEqual((await activeHolds(blocked.case)).map((h) => h.kind), ["mail.send"]);
	await assert.rejects(tx(s.control, (c) => decideCase(c, w.ox, blocked.case, { outcome: "allow", human: counsel, conditions: [], review_on: "2027-01-07" }, T1)), /wrong_state/, "a decided case is decided again only after it reopens");
});

test("G-48: a decided case reopens at its review date and when a source it cites changes, and its action is held again", async () => {
	const w = await world();
	const dated = await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "terms_change", activity: "campaign", authorities: [], affected: "mail.send" as const, review_on: "2027-01-07" }, T1));
	await decideByCounsel(w, dated.case, "allow", [], "2027-01-07");
	const citing = await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "email_footer", activity: "campaign", authorities: ["cfr-16-316.5"], affected: null, review_on: "2027-06-01" }, T1));
	await decideByCounsel(w, citing.case, "allow", [], "2027-06-01");
	assert.deepEqual(await reopenDue(s.control, w.cx, "2027-01-06T23:59:59.000Z" as Instant, "2027-01-06", []), []);
	assert.deepEqual(await reopenDue(s.control, w.cx, "2027-01-07T00:00:00.000Z" as Instant, "2027-01-07", []), [dated.case]);
	assert.deepEqual((await events(w, "case.reopened", dated.case)).map((e) => e.reason), ["review_date"], "reopened on its review date");
	assert.equal(await caseState(s.control, w.entity, dated.case), "open");
	assert.deepEqual((await activeHolds(dated.case)).map((h) => h.kind), ["mail.send"], "the reopened case holds its action again");
	assert.deepEqual(await reopenDue(s.control, w.cx, "2027-01-07T00:00:00.000Z" as Instant, "2027-01-07", ["cfr-16-316.2p"]), [], "a source it does not cite");
	assert.deepEqual(await reopenDue(s.control, w.cx, "2027-01-07T00:00:00.000Z" as Instant, "2027-01-07", ["cfr-16-316.5"]), [citing.case]);
	assert.deepEqual((await events(w, "case.reopened", citing.case)).map((e) => e.reason), ["source_changed"]);
});

test("G-48: the loop's daily compliance.case_review cycle runs reopenDue and records the cases it reopened, once", async () => {
	const w = await world();
	const dated = await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "terms_change", activity: "campaign", authorities: [], affected: "mail.send" as const, review_on: "2027-01-07" }, T1));
	await decideByCounsel(w, dated.case, "allow", [], "2027-01-07");
	const l = loop({ pool: s.control, entity: w.entity, tz: "UTC", live: {}, limits: {} as never, treasuryHold: async () => {}, beat: async () => {} });
	// Planned the day before the review date and run on it: the job reads the time it runs, not the planned time.
	const day = "2027-01-06T23:00:00.000Z" as Instant;
	const reopen = (at: Instant, day: string) => reopenDue(s.control, w.cx, at, day, []);
	const r = await l.reviewCases(day, "2027-01-07T00:05:00.000Z" as Instant, reopen);
	assert.equal(r.ok && r.state, "completed");
	assert.equal(await caseState(s.control, w.entity, dated.case), "open");
	assert.deepEqual((await activeHolds(dated.case)).map((h) => h.kind), ["mail.send"]);
	const runs = async () => (await s.admin.query("select state, output from cycle_run where entity = $1 and loop = 'compliance.case_review'", [w.entity])).rows;
	assert.deepEqual(await runs(), [{ state: "completed", output: { reopened: [dated.case] } }]);
	assert.deepEqual(await l.reviewCases(day, "2027-01-07T00:06:00.000Z" as Instant, reopen), { ok: false, reason: "already_recorded" });
	assert.equal((await runs()).length, 1);
});

// The case review runs at 00:00 in the loop's time zone and is due by 08:00 there, so its day is the loop's local day.
// In Tokyo that whole window is the day before in UTC. At 07:59 in Los Angeles it is already the next day in Tokyo, so
// no one fixed zone passes every row. Each row runs 6 January's review, then 7 January's, at the same local time.
for (const [tz, hm, sixth, seventh] of [
	["Asia/Tokyo", "00:05", ["2027-01-05T15:00:00.000Z", "2027-01-05T15:05:00.000Z"], ["2027-01-06T15:00:00.000Z", "2027-01-06T15:05:00.000Z"]],
	["Asia/Tokyo", "07:59", ["2027-01-05T15:00:00.000Z", "2027-01-05T22:59:00.000Z"], ["2027-01-06T15:00:00.000Z", "2027-01-06T22:59:00.000Z"]],
	["America/New_York", "00:05", ["2027-01-06T05:00:00.000Z", "2027-01-06T05:05:00.000Z"], ["2027-01-07T05:00:00.000Z", "2027-01-07T05:05:00.000Z"]],
	["America/Los_Angeles", "07:59", ["2027-01-06T08:00:00.000Z", "2027-01-06T15:59:00.000Z"], ["2027-01-07T08:00:00.000Z", "2027-01-07T15:59:00.000Z"]],
] as const)
	test(`G-48: the case review at ${hm} in ${tz} reopens a case on its review date there, not the day before`, async () => {
		const w = await world();
		const dated = await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "terms_change", activity: "campaign", authorities: [], affected: "mail.send" as const, review_on: "2027-01-07" }, T1));
		await decideByCounsel(w, dated.case, "allow", [], "2027-01-07");
		const l = loop({ pool: s.control, entity: w.entity, tz, live: {}, limits: {} as never, treasuryHold: async () => {}, beat: async () => {} });
		const reopen = (at: Instant, day: string) => reopenDue(s.control, w.cx, at, day, []);
		const before = await l.reviewCases(sixth[0] as Instant, sixth[1] as Instant, reopen);
		assert.equal(before.ok && before.state, "completed");
		assert.equal(await caseState(s.control, w.entity, dated.case), "decided", `at ${hm} on 6 January in ${tz}`);
		const on = await l.reviewCases(seventh[0] as Instant, seventh[1] as Instant, reopen);
		assert.equal(on.ok && on.state, "completed");
		assert.equal(await caseState(s.control, w.entity, dated.case), "open", `at ${hm} on 7 January in ${tz}`);
		const runs = (await s.admin.query("select output from cycle_run where entity = $1 and loop = 'compliance.case_review' order by planned_at", [w.entity])).rows;
		assert.deepEqual(runs.map((r) => r.output), [{ reopened: [] }, { reopened: [dated.case] }]);
	});

const caseReviews = async (w: W) => (await s.admin.query("select state, reason, output from cycle_run where entity = $1 and loop = 'compliance.case_review' order by planned_at", [w.entity])).rows;

test("G-48: a case review whose reopen throws records no run, and the watchdog records it missed at 08:00", async () => {
	const w = await world();
	const planned = "2027-01-07T00:00:00.000Z" as Instant;
	const l = loop({ pool: s.control, entity: w.entity, tz: "UTC", live: { "compliance.case_review": planned }, limits: {} as never, treasuryHold: async () => {}, beat: async () => {} });
	const down = async (): Promise<string[]> => Promise.reject(new Error("compliance unreachable"));
	await assert.rejects(l.reviewCases(planned, "2027-01-07T00:05:00.000Z" as Instant, down), /compliance unreachable/);
	assert.deepEqual(await caseReviews(w), []);
	await l.watch("2027-01-07T07:59:00.000Z" as Instant);
	assert.deepEqual(await caseReviews(w), [], "before its deadline");
	await l.watch("2027-01-07T08:00:00.000Z" as Instant);
	assert.deepEqual(await caseReviews(w), [{ state: "missed", reason: "deadline passed", output: null }]);
});

test("G-48: a case review run after its 08:00 deadline still reopens the case, and its run is missed with the output kept as late", async () => {
	const w = await world();
	const dated = await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "terms_change", activity: "campaign", authorities: [], affected: "mail.send" as const, review_on: "2027-01-07" }, T1));
	await decideByCounsel(w, dated.case, "allow", [], "2027-01-07");
	const l = loop({ pool: s.control, entity: w.entity, tz: "UTC", live: {}, limits: {} as never, treasuryHold: async () => {}, beat: async () => {} });
	const r = await l.reviewCases("2027-01-07T00:00:00.000Z" as Instant, "2027-01-07T08:01:00.000Z" as Instant, (at, day) => reopenDue(s.control, w.cx, at, day, []));
	assert.equal(r.ok && r.state, "missed");
	assert.equal(await caseState(s.control, w.entity, dated.case), "open");
	assert.deepEqual(await caseReviews(w), [{ state: "missed", reason: "output after its deadline 2027-01-07 08:00 UTC", output: null }]);
	const missed = (await s.admin.query("select payload from event where entity = $1 and type = 'cycle.missed'", [w.entity])).rows.map((x) => [x.payload.reason, x.payload.output]);
	assert.deepEqual(missed, [["output_late", { reopened: [dated.case] }]]);
});

// The sale PR-10's processor posting opens a G-51 case for, and that case.
const caSale = async (w: W) => {
	const sale = w.fake.pay(4900, "CA");
	await w.deliver(sale);
	await postProcessorEvents(w.db, w.ctx, offerOf, PARSED.disputes!.window_days);
	const [opened] = (await s.admin.query("select payload from event where entity = $1 and type = 'case.opened' and payload ->> 'charge' = $2", [w.entity, sale.charge])).rows.map((r) => r.payload);
	assert.equal(opened?.reason, "billing_country_outside_checkout_countries");
	return { sale, id: String(opened.case) };
};

test("Unit, G-51: the case PR-10 opens for a sale billed outside the checkout countries submits, with no person filing it, a refund of what the charge has left through the ordinary approval path", async () => {
	const w = await world();
	const { sale, id } = await caSale(w);
	// A case of another reason is not the run's to decide.
	const other = await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "refund_policy_question", activity: "refund", authorities: [], affected: null, review_on: "2027-01-07", charge: sale.charge }, T1));
	// A partial refund already went out, so the case refunds what is left.
	ok(await w.ex.execute(ok(await w.refundRequest(sale.charge, 1000)).cap));
	await w.deliver(w.fake.refundedDelivery(sale.charge));
	await postProcessorEvents(w.db, w.ctx, offerOf, PARSED.disputes!.window_days);

	// A refund the authority refuses leaves the case open for the next run.
	const refused = await refundCountryCases(s.control, w.cx, w.a, { task: () => "task_00000000000000000000000000" as TaskId, at: T1, expires_at: WEEK });
	assert.deepEqual(refused, { submitted: [], decided: [], refused: [{ case: id, reason: "wrong_business" }] });
	assert.equal(await caseState(s.control, w.entity, id), "open");
	assert.deepEqual(await events(w, "case.decided", id), []);

	assert.deepEqual(await refundCountryCases(s.control, w.cx, w.a, { task: () => w.task, business: newId("business") as BusinessId, at: T1, expires_at: WEEK }), { submitted: [], decided: [], refused: [] }, "another venture's run takes none of its cases");
	const run = await refundCountryCases(s.control, w.cx, w.a, { task: () => w.task, business: w.business, at: T1, expires_at: WEEK });
	assert.deepEqual(run.submitted.map((x) => [x.case, x.amount_cents]), [[id, 3900]]);
	assert.deepEqual([run.decided, run.refused], [[id], []]);
	assert.equal(await caseState(s.control, w.entity, other.case), "open", "the run leaves a case of another reason alone");
	const q = (await s.admin.query("select requester, state, action from action_request where id = $1", [run.submitted[0]?.request])).rows[0];
	assert.deepEqual([q.requester, q.state, q.action.kind, q.action.original_charge, Number(q.action.amount_cents)], [w.role.compliance, "pending_approval", "refund", sale.charge, 3900]);
	assert.equal(await caseState(s.control, w.entity, id), "decided");
	const [decided] = await events(w, "case.decided", id);
	assert.deepEqual([decided.outcome, decided.playbooks, decided.review_on], ["block", ["case.billing_country@1"], daysAfterT1(7)]);
	assert.deepEqual(await refundCountryCases(s.control, w.cx, w.a, { task: () => w.task, at: T1, expires_at: WEEK }), { submitted: [], decided: [], refused: [] }, "a second run submits nothing");

	// The routed approver approves it as any refund, and the refund reaches the original charge.
	const hop = (await s.admin.query("select approvers from approval_hop where action_request = $1", [run.submitted[0]?.request])).rows[0]?.approvers as RoleTitle[];
	assert.ok(hop.length > 0 && !hop.includes("compliance"));
	ok(await w.a.decide({ request: run.submitted[0]!.request, approver: w.role[hop[0]!], outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
	ok(await w.a.reserve({ request: run.submitted[0]!.request, at: T1 }));
	ok(await w.ex.execute(ok(await w.a.issue({ request: run.submitted[0]!.request, at: T1 }))));
	assert.deepEqual(w.fake.refunds.map((r) => [r.charge, r.amount]).sort((x, y) => Number(x[1]) - Number(y[1])), [[sale.charge, 1000], [sale.charge, 3900]]);
});

test("G-51: two runs at once submit one refund of what the charge has left, decide the case once, and neither fails", async () => {
	const w = await world();
	const { sale, id } = await caSale(w);
	const runs = await Promise.allSettled([0, 1].map(() => refundCountryCases(s.control, w.cx, w.a, { task: () => w.task, at: T1, expires_at: WEEK })));
	assert.deepEqual(runs.map((r) => r.status), ["fulfilled", "fulfilled"], JSON.stringify(runs.map((r) => (r.status === "rejected" ? String(r.reason) : null))));
	assert.deepEqual(runs.map((r) => (r.status === "fulfilled" ? r.value.refused : null)), [[], []], "the refund that covers the charge is no refusal of the case");
	const requested = (await s.admin.query("select (action ->> 'amount_cents')::int as amount from action_request where action ->> 'original_charge' = $1", [sale.charge])).rows.map((r) => r.amount);
	assert.deepEqual(requested, [4900]);
	assert.equal((await events(w, "case.decided", id)).length, 1);
});

// The interleaving that test may not hit, made certain: a second run starts and finishes after the first run's refund
// is recorded and before it decides the case.
test("G-51: a case another run decided meanwhile stays as that run decided it, and the first run does not fail", async () => {
	const w = await world();
	const { sale, id } = await caSale(w);
	const o = { task: () => w.task, at: T1, expires_at: WEEK };
	let second: CountryRun | undefined;
	const first = await refundCountryCases(s.control, w.cx, { ...w.a, submit: async (r) => {
		const out = await w.a.submit(r);
		second ??= await refundCountryCases(s.control, w.cx, w.a, o);
		return out;
	} }, o);
	assert.deepEqual(second, { submitted: [], decided: [id], refused: [] }, "the second run sees the first's refund and nothing left");
	assert.deepEqual([first.submitted.map((x) => x.amount_cents), first.decided, first.refused], [[4900], [], []]);
	const decisions = await events(w, "case.decided", id);
	assert.deepEqual(decisions.map((d) => d.conditions), [[`${sale.charge} has nothing left to refund: ${first.submitted[0]?.request} covers it`]], "the decision names the refund that covers the charge");
	assert.deepEqual((await s.admin.query("select (action ->> 'amount_cents')::int as amount from action_request where action ->> 'original_charge' = $1", [sale.charge])).rows.map((r) => r.amount), [4900]);
});

// The other order: a second run starts and finishes after the first run read what is left and before its refund is
// recorded, so the authority refuses the first run's refund as more than the charge has left.
test("G-51: a run whose refund another run's refund made too large reports no refusal, and the one decision names the refund that covers the charge", async () => {
	const w = await world();
	const { sale, id } = await caSale(w);
	const o = { task: () => w.task, at: T1, expires_at: WEEK };
	let second: CountryRun | undefined;
	const first = await refundCountryCases(s.control, w.cx, { ...w.a, submit: async (r) => {
		second ??= await refundCountryCases(s.control, w.cx, w.a, o);
		return w.a.submit(r);
	} }, o);
	assert.deepEqual([second?.submitted.map((x) => x.amount_cents), second?.decided, second?.refused], [[4900], [id], []]);
	assert.deepEqual(first, { submitted: [], decided: [], refused: [] }, "the case is handled, so nothing is refused");
	const decisions = await events(w, "case.decided", id);
	assert.deepEqual(decisions.map((d) => d.refund?.request), [second?.submitted[0]?.request]);
});

// Known limit (docs/spec/11-legal-compliance.md, "What is not wired yet"): Stripe reports a charge's refunds as one
// running total with no refund ids, so what is left cannot tell whether that total already holds a refund the
// executor sent. It takes the larger of the two, which reads high while a refund made outside the system is reported
// and a sent one is not yet. Stripe refuses the excess when the refund executes, so no money moves beyond the charge.
test("Known limit, G-51: after an outside refund is reported, a sent refund not yet reported counts only in the larger of the two, so G-51 asks for more than is left and Stripe refuses the excess", async () => {
	const w = await world();
	const { sale, id } = await caSale(w);
	const charge = w.fake.charges.find((c) => c.id === sale.charge)!;
	charge.refunded = 2000; // a refund made from Stripe's dashboard, outside the system
	await w.deliver(w.fake.refundedDelivery(sale.charge));
	assert.equal(ok(await w.ex.execute(ok(await w.refundRequest(sale.charge, 1000)).cap)).state, "succeeded");
	ok(await w.a.submit({ requester: w.role.gm, task: w.task, draft: { kind: "refund", entity: w.entity, business: w.business, charge: sale.charge, amount_cents: 500, expires_at: WEEK }, at: T1 }));
	assert.equal(charge.amount - charge.refunded - 500, 1400, "what is really left");
	assert.equal(await refundLeft(s.control, w.entity, w.business, sale.charge), 2400, "4,900 less the larger of 2,000 reported and 1,000 sent, less 500 not yet sent");

	const run = await refundCountryCases(s.control, w.cx, w.a, { task: () => w.task, at: T1, expires_at: WEEK });
	assert.deepEqual([run.submitted.map((x) => [x.case, x.amount_cents]), run.decided], [[[id, 2400]], [id]]);
	const request = run.submitted[0]!.request;
	const hop = (await s.admin.query("select approvers from approval_hop where action_request = $1", [request])).rows[0]?.approvers as RoleTitle[];
	ok(await w.a.decide({ request, approver: w.role[hop[0]!], outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
	ok(await w.a.reserve({ request, at: T1 }));
	assert.equal(ok(await w.ex.execute(ok(await w.a.issue({ request, at: T1 })))).state, "failed");
	assert.equal(charge.refunded, 3000, "Stripe refused the excess, so no money moved for it");
});

test("G-51: a case whose charge the processor never reported stays open with the reason, and a refund request that failed covers nothing", async () => {
	const w = await world();
	const o = { task: () => w.task, at: T1, expires_at: WEEK };
	const unreported = await tx(s.control, (c) => openCase(c, w.cx, w.business, { reason: "billing_country_outside_checkout_countries", activity: "sale", authorities: [], affected: null, review_on: "2027-01-07", charge: "ch_unreported" }, T1));
	assert.deepEqual(await refundCountryCases(s.control, w.cx, w.a, o), { submitted: [], decided: [], refused: [{ case: unreported.case, reason: "unknown_charge" }] });
	assert.equal(await caseState(s.control, w.entity, unreported.case), "open");
	assert.deepEqual(await events(w, "case.decided", unreported.case), []);

	// A refund request that Stripe refused, because the whole charge was refunded outside the system meanwhile.
	const { sale, id } = await caSale(w);
	const charge = w.fake.charges.find((c) => c.id === sale.charge)!;
	const request = ok(await w.refundRequest(sale.charge, 1000));
	charge.refunded = 4900;
	await w.deliver(w.fake.refundedDelivery(sale.charge));
	await postProcessorEvents(w.db, w.ctx, offerOf, PARSED.disputes!.window_days);
	assert.equal(ok(await w.ex.execute(request.cap)).state, "failed");
	ok(await w.a.claimed({ request: request.request }));
	assert.deepEqual(ok(await w.a.finish({ request: request.request, at: T1 })), { state: "failed" });
	const run = await refundCountryCases(s.control, w.cx, w.a, o);
	assert.deepEqual([run.submitted, run.decided, run.refused.map((r) => r.case)], [[], [id], [unreported.case]]);
	assert.deepEqual((await events(w, "case.decided", id)).map((d) => d.conditions), [[`${sale.charge} has nothing left to refund`]], "the failed request is not named as covering it");
});

test("G-49, A2: a gate pass registers its offer once, the checkout names its digest, and a sale posts its refund holdback from that offer's window, or O-10's 14 days when it names none", async () => {
	const w = await world();
	assert.equal((await runLaunchGate(s.control, w.cx, w.receiver, onceOf(w, { offer: { refund_window_days: 3 } }), "rehearsal_f", T1)).passed, false);
	const once = onceOf(w);
	const run = await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_r1", T1);
	assert.ok(run.passed);
	assert.ok((await runLaunchGate(s.control, w.cx, w.receiver, once, "rehearsal_r2", T1)).passed);
	const registered = (await s.admin.query("select payload from event where entity = $1 and type = 'offer.registered'", [w.entity])).rows.map((r) => r.payload);
	assert.deepEqual(
		registered.map((p) => [p.digest, p.case, p.refund_window_days, p.price_cents]),
		[[run.digest, run.case, 30, once.offer.price_cents]],
		"a failed run registers nothing, and a second pass of the digest nothing more",
	);
	assert.deepEqual((await s.admin.query("select digest, refund_window_days from offer where business = $1", [w.business])).rows, [{ digest: run.digest, refund_window_days: 30 }]);
	assert.ok((await openCheckout(s.control, w.receiver, once.offer, order("ord_r1"))).ok);
	const body = w.fake.received.find((r) => r.path === "/v1/checkout/sessions")?.body as { metadata?: Record<string, string> } | undefined;
	assert.equal(body?.metadata?.offer, run.digest, "the checkout names the offer it sells");
	// A sale naming the offer, one naming a digest nobody registered, and a dashboard charge naming nothing.
	const named = w.fake.pay(1900, "US", "ord_r1", { offer: run.digest });
	const unknown = w.fake.pay(1900, "US", "ord_r2", { offer: "b".repeat(64) });
	const bare = w.fake.pay(1900, "US", null);
	for (const d of [named, unknown, bare]) await w.deliver(d);
	await postProcessorEvents(w.db, w.ctx, offerOf_(s.control), PARSED.disputes!.window_days);
	const releases = new Map(
		(await s.admin.query("select s.charge, h.releases_at from holdback h join processor_event s on s.connector = h.connector and s.id = h.sale where s.entity = $1 and h.kind = 'refund'", [w.entity])).rows.map((r) => [r.charge, r.releases_at.toISOString()]),
	);
	const after = (days: number) => new Date(SALE_AT + days * DAY).toISOString();
	assert.deepEqual([named, unknown, bare].map((d) => releases.get(d.charge)), [after(30), after(14), after(14)]);
});
