// Treasury on Postgres (build plan PR-05). Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/treasury/treasury.db.test.ts
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { newId, type BusinessId, type CeilingId, type ExperimentId, type ReservationId, type SubscriptionId } from "../../core/ids.ts";
import type { Parsed } from "../../core/parse.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import { parsePolicy, type Approver, type Category } from "../../core/treasury/policy.ts";
import { checkInvariants, derive, parseEvent, parseRouteRequest, type Event } from "../../core/treasury/treasury.ts";
import { at, fund, hoursAfter, scratch, vectors, world, type Scratch, type World } from "./fixture.ts";
import { live } from "./live.ts";
import { commitmentCents, type CeilingLinks, type Outcome, type Terms } from "./treasury.ts";

type Step = { event: Record<string, unknown>; outcome: string; derived: unknown } | { recheck: string; at: string; result: string } | { route: Record<string, unknown>; approver: string | null };
const scenarios = vectors.scenarios as { scenario: string; steps: Step[] }[];
const ok = <T>(r: Parsed<T>): T => (r.ok ? r.value : assert.fail(r.errors.join("; ")));
const policy = ok(parsePolicy(vectors.policy));
const label = (o: Outcome) => (o.kind === "rejected" ? o.reason : o.kind);
const once = (unit_cents: number) => ({ period: "once" as const, unit_cents, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 });
const vendor = (v: string) => v as VendorKey;

let s: Scratch;
before(async () => (s = await scratch("t")));
after(async () => s.drop());

// Fund a fresh entity from the opening-funding vector, then deposit the rest.
const T0 = at("2026-12-01T00:00:00.000Z");
const T1 = hoursAfter(T0, 1);
async function funded(cents = 50_000) {
	const w = await world(s);
	const biz = await w.business();
	await fund(w, cents, T0);
	let n = 0;
	type Buy = { amount: number; approver: Approver; category?: Category; ceilings?: CeilingId[]; key?: string; business?: BusinessId; experiment?: ExperimentId };
	// Insert the request's rows first, so that racing calls reach reserve() together.
	const prepare = async (o: Buy) => {
		const reservation = newId("reservation") as ReservationId;
		const business = o.business ?? biz;
		const request = {
			key: o.key ?? `${w.entity}/buy-${n++}`,
			reservation,
			actionRequest: await w.actionRequest(business),
			business,
			vendor: vendor(`v-${n}`),
			category: o.category ?? "tools",
			ceilings: o.ceilings ?? [],
			terms: once(o.amount),
			approver: o.approver,
			at: T1,
			...(o.experiment ? { experiment: o.experiment } : {}),
		};
		return async () => ({ reservation, outcome: label(await w.t.reserve(request)) });
	};
	const buy = async (o: Buy) => (await prepare(o))();
	const ceiling = async (limit: number, links: CeilingLinks) => {
		const id = newId("ceiling") as CeilingId;
		assert.equal(label(await w.t.post({ type: "ceiling.set", id: `${id}/set` as never, ceiling: id as never, limit, at: T0, links })), "applied");
		return id;
	};
	const freeCash = async (t: Instant) => derive((await w.t.snapshot(t)).state, policy).freeCash;
	return { w, biz, prepare, buy, ceiling, freeCash };
}

// The core's bank-feed, obligation and ceiling inputs go on the accounting chain once, unless the core refuses the amount
// before it reads any state.
const FEED_INPUTS: ReadonlySet<string> = new Set(["feed.synced", "deposit.cleared", "debit.unmatched", "obligation.opened", "obligation.paid", "obligation.cancelled", "ceiling.set"]);
const chained = async (w: World, id: string) => (await s.admin.query("select chain from event where entity = $1 and payload ->> 'id' = $2", [w.entity, id])).rows.map((r) => r.chain);

test("Result: the vectors replay against the database and match the core on every step", async () => {
	let steps = 0;
	for (const sc of scenarios) {
		const w: World = await world(s);
		const biz = await w.business();
		const ids = new Map<string, string>();
		const id = (kind: Parameters<typeof newId>[0], k: string) => ids.get(`${kind}:${k}`) ?? (ids.set(`${kind}:${k}`, newId(kind)), ids.get(`${kind}:${k}`) as string);
		const back = (v: string) => [...ids].find(([, x]) => x === v)?.[0].split(":").slice(1).join(":") ?? v;
		for (const [i, step] of sc.steps.entries()) {
			const where = `${sc.scenario} step ${i + 1}`;
			if ("event" in step) {
				const e = ok(parseEvent(step.event)) as Event;
				let outcome: Outcome;
				if (e.type === "reservation.requested") {
					outcome = await w.t.reserve({
						key: e.id,
						reservation: id("reservation", e.reservation) as ReservationId,
						actionRequest: await w.actionRequest(biz),
						business: biz,
						vendor: e.vendor,
						category: e.category,
						ceilings: e.ceilings.map((c) => id("ceiling", c) as CeilingId),
						terms: once(e.amount),
						approver: e.approver,
						at: e.at,
					});
				} else if (e.type === "ceiling.set") {
					const links = { business: biz, kind: "experiment_loss" as const, experiment: await w.experiment(biz) };
					outcome = await w.t.post({ ...e, ceiling: id("ceiling", e.ceiling) as never, links });
				} else if (e.type === "obligation.opened") outcome = await w.t.post({ ...e, obligation: id("obligation", e.obligation) as never, kind: "bill" });
				else if (e.type === "obligation.paid" || e.type === "obligation.cancelled") outcome = await w.t.post({ ...e, obligation: id("obligation", e.obligation) as never });
				else if (e.type === "reservation.settled") outcome = await w.t.settle({ key: e.id, reservation: id("reservation", e.reservation) as ReservationId, amount: e.amount, at: e.at });
				else if (e.type === "reservation.released") outcome = await w.t.release({ key: e.id, reservation: id("reservation", e.reservation) as ReservationId, at: e.at });
				else outcome = await w.t.post(e);
				assert.equal(label(outcome), step.outcome, where);
				if (FEED_INPUTS.has(e.type)) assert.deepEqual(await chained(w, e.id), step.outcome === "invalid_amount" ? [] : ["accounting"], `${where}: chain events`);
				const { state } = await w.t.snapshot(e.at);
				const d = derive(state, policy);
				assert.deepEqual({ ...d, ceilings: Object.fromEntries(Object.entries(d.ceilings).map(([k, v]) => [back(k), v])) }, step.derived, where);
				assert.deepEqual(checkInvariants(state, policy), [], where);
			} else if ("recheck" in step) {
				assert.equal(await w.t.recheck(id("reservation", step.recheck) as ReservationId, at(step.at)), step.result, where);
			} else {
				const r = ok(parseRouteRequest(step.route));
				assert.equal(await w.t.route({ ...r, business: biz as never }), step.approver, where);
			}
			steps++;
		}
	}
	assert.equal(steps, 304);
});

test("Unit: a replayed bank-feed input returns duplicate and stays one accounting event", async () => {
	const { w } = await funded();
	const sync = () => w.t.post({ type: "feed.synced", id: "feed-replayed" as never, at: T1 });
	assert.equal(label(await sync()), "applied");
	assert.equal(label(await sync()), "duplicate");
	assert.deepEqual(await chained(w, "feed-replayed"), ["accounting"]);
});

test("Unit: in 50 runs of two connections racing $10 each for the last $15, exactly one commits", async () => {
	const { w, prepare, buy } = await funded();
	assert.equal((await buy({ amount: 4_500, approver: "owner" })).outcome, "applied");
	assert.equal((await w.t.snapshot(T1)).state.envelopes.tools, 1_500);
	for (let run = 1; run <= 50; run++) {
		const racers = await Promise.all([prepare({ amount: 1_000, approver: "gm" }), prepare({ amount: 1_000, approver: "gm" })]);
		const results = await Promise.all(racers.map((go) => go()));
		assert.deepEqual(results.map((r) => r.outcome).sort(), ["applied", "category_exhausted"], `run ${run}`);
		const won = results.find((r) => r.outcome === "applied") as { reservation: ReservationId };
		assert.equal(label(await w.t.release({ key: `race-${run}/release`, reservation: won.reservation, at: T1 })), "applied");
	}
	assert.equal((await w.t.snapshot(T1)).state.envelopes.tools, 1_500);
});

test("Unit: a replayed settlement returns duplicate and leaves free cash unchanged", async () => {
	const { w, buy, freeCash } = await funded();
	const { reservation } = await buy({ amount: 2_000, approver: "owner" });
	const settle = () => w.t.settle({ key: "bank-txn-42", reservation, amount: 1_800, at: T1 });
	assert.equal(label(await settle()), "applied");
	const before = { free: await freeCash(T1), cleared: (await w.t.snapshot(T1)).state.cleared };
	assert.equal(label(await settle()), "duplicate");
	assert.deepEqual({ free: await freeCash(T1), cleared: (await w.t.snapshot(T1)).state.cleared }, before);
	const posted = await s.admin.query("select count(*)::int as n from event where entity = $1 and type = 'reservation.settled'", [w.entity]);
	assert.equal(posted.rows[0].n, 1);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("Lock order: two transactions that take their rows in opposite orders get no 40P01", async () => {
	const { w, biz, buy, ceiling } = await funded();
	const c1 = await ceiling(10_000, { business: biz, kind: "experiment_loss", experiment: await w.experiment(biz) });
	const c2 = await ceiling(10_000, { business: biz, kind: "experiment_loss", experiment: await w.experiment(biz) });
	// Another writer, as the ledger import will be: the chain heads first, then ceilings, the envelope and the treasury row.
	const other = await s.control.connect();
	try {
		await other.query("begin");
		await other.query("select append_event($1, 'treasury.reviewed', $2, null, $3, '{}')", [newId("event"), w.entity, w.policyId]);
		const reservation = sleep(100).then(() => buy({ amount: 500, approver: "owner", ceilings: [c1, c2] }));
		await sleep(500);
		for (const id of [c2, c1]) await other.query("select from ceiling where id = $1 for update", [id]);
		await other.query("select from envelope where entity = $1 and category = 'tools' for update", [w.entity]);
		await other.query("select from treasury where entity = $1 for update", [w.entity]);
		await other.query("commit");
		assert.equal((await reservation).outcome, "applied");
	} finally {
		other.release();
	}
});

const monthly = (unit_cents: number, min_term_months = 0): Terms & { period: "month" } => ({ period: "month", unit_cents, min_term_months, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 });
const months = async (sub: string) =>
	(await s.admin.query("select month, amount_cents, state from reservation where subscription = $1 order by month", [sub])).rows.map((r) => `${r.month}:${r.amount_cents}:${r.state}`);

test("G-14: a $25 monthly service reserves the horizon, and a posted charge settles one month and reserves the next", async () => {
	const { w, biz } = await funded(500_000);
	const sub = newId("subscription") as SubscriptionId;
	const horizon = policy.forecast_horizon_months;
	const subscribe = { key: "sub-hosting", subscription: sub, owner: w.role, actionRequest: await w.actionRequest(biz), business: biz, vendor: vendor("hosting"), category: "tools" as const, ceilings: [], terms: monthly(2_500), approver: "director" as const, at: T1 };
	assert.equal(label(await w.t.subscribe(subscribe)), "applied");
	assert.deepEqual(await months(sub), Array.from({ length: horizon }, (_, i) => `${i + 1}:2500:open`));
	assert.equal(derive((await w.t.snapshot(T1)).state, policy).obligations, horizon * 2_500);
	const T30 = hoursAfter(T0, 30 * 24);
	assert.equal(label(await w.t.post({ type: "feed.synced", id: "feed-day-30" as never, at: T30 })), "applied");
	const cleared = (await w.t.snapshot(T30)).state.cleared;
	const charge = () => w.t.charge({ key: "bank-txn-hosting-1", subscription: sub, amount: 2_500, at: T30 });
	assert.deepEqual(await charge(), { outcome: { kind: "applied" }, renewal: { kind: "applied" } });
	assert.deepEqual(await months(sub), ["1:2500:settled", ...Array.from({ length: horizon }, (_, i) => `${i + 2}:2500:open`)]);
	const now = derive((await w.t.snapshot(T30)).state, policy);
	assert.deepEqual([now.cleared, now.obligations], [cleared - 2_500, horizon * 2_500]);
	assert.deepEqual(await charge(), { outcome: { kind: "duplicate" }, renewal: null });
	assert.equal((await months(sub)).length, horizon + 1);
});

test("G-13: a $28 a month plan with a 12-month term reserves 33,600 cents and routes to the owner", async () => {
	const { w, biz } = await funded(500_000);
	const terms = monthly(2_800, 12);
	const amount = commitmentCents(terms, policy.forecast_horizon_months);
	assert.equal(amount, 33_600);
	assert.equal(await w.t.route({ amount: amount as never, business: biz as never, vendor: vendor("plan"), at: T1 }), "owner");
	const request = async (key: string, approver: Approver) => {
		const subscription = newId("subscription") as SubscriptionId;
		const o = await w.t.subscribe({ key, subscription, owner: w.role, actionRequest: await w.actionRequest(biz), business: biz, vendor: vendor("plan"), category: "pilot", ceilings: [], terms, approver, at: T1 });
		return { outcome: label(o), subscription };
	};
	// The CEO's limit is checked against the whole 33,600 cents, not one $28 month, so nothing is reserved.
	const ceo = await request("plan-by-ceo", "ceo");
	assert.equal(ceo.outcome, "exceeds_approver_limit");
	assert.deepEqual(await months(ceo.subscription), []);
	assert.equal((await s.admin.query("select from reservation where business = $1 and vendor = 'plan'", [biz])).rowCount, 0);
	const owner = await request("plan-by-owner", "owner");
	assert.equal(owner.outcome, "applied");
	const rows = await months(owner.subscription);
	assert.equal(rows.length, 12);
	assert.equal(rows.reduce((a, r) => a + Number(r.split(":")[1]), 0), 33_600);
});

test("G-12: a request must name its experiment's loss cap, its venture's tranche and its vendor's cap", async () => {
	const { w, biz, buy, ceiling } = await funded();
	const experiment = await w.experiment(biz);
	const cap = await ceiling(3_000, { business: biz, kind: "experiment_loss", experiment });
	assert.equal((await buy({ amount: 1_000, approver: "owner", experiment, key: "exp-none" })).outcome, "missing_ceiling");
	assert.equal((await buy({ amount: 1_000, approver: "owner", experiment, key: "exp-none" })).outcome, "duplicate");
	assert.equal((await buy({ amount: 1_000, approver: "owner", experiment, ceilings: [cap] })).outcome, "applied");
	assert.equal((await w.t.snapshot(T1)).state.ceilings.get(cap as never)?.used, 1_000);
	assert.equal((await buy({ amount: 1_000, approver: "owner", experiment: await w.experiment(biz) })).outcome, "missing_ceiling");
	const venture = await w.business();
	const tranche = await ceiling(5_000, { business: venture, kind: "tranche" });
	assert.equal((await buy({ amount: 1_000, approver: "owner", business: venture })).outcome, "missing_ceiling");
	assert.equal((await buy({ amount: 1_000, approver: "owner", business: venture, ceilings: [tranche] })).outcome, "applied");
	assert.equal((await buy({ amount: 1_000, approver: "owner" })).outcome, "applied");
});

test("G-10: an open suspense event stops new commitments and rechecks until it is cleared", async () => {
	const { w, buy } = await funded();
	const { reservation } = await buy({ amount: 1_000, approver: "owner" });
	// The ledger's import (PR-06) opens and clears a difference with these events and payloads.
	const suspense = (type: string, payload: object) => s.control.query("select append_event($1, $2, $3, null, $4, $5)", [newId("event"), type, w.entity, w.policyId, payload]);
	await suspense("suspense.opened", { item: "bank-line-7", amount: 4_200, owner: w.role, deadline: hoursAfter(T0, 48) });
	assert.equal((await buy({ amount: 1_000, approver: "owner" })).outcome, "open_suspense");
	assert.equal(await w.t.recheck(reservation, T1), "open_suspense");
	await suspense("suspense.cleared", { item: "bank-line-7" });
	assert.equal(await w.t.recheck(reservation, T1), "ok");
	assert.equal((await buy({ amount: 1_000, approver: "owner" })).outcome, "applied");
});

test("Live: killing control between reserve and settle leaves the reservation released or settled after a restart", async () => {
	const log = await live();
	assert.equal(log.length, 3, log.join("\n"));
});
