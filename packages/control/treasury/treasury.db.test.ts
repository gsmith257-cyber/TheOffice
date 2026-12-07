// Treasury on Postgres (build plan PR-05). Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/treasury/treasury.db.test.ts
import assert from "node:assert/strict";
import { after, before } from "node:test";
import { test } from "../../db/db-test.ts";
import pg from "pg";
import { newId, type BusinessId, type CeilingId, type ExperimentId, type ReservationId, type SubscriptionId } from "../../core/ids.ts";
import type { Parsed } from "../../core/parse.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import { parsePolicy, type Approver, type Category } from "../../core/treasury/policy.ts";
import { apply, checkInvariants, derive, EVENT_TYPES, parseEvent, parseRouteRequest, type Event } from "../../core/treasury/treasury.ts";
import { at, fund, hoursAfter, scratch, vectors, world, type Scratch, type World } from "./fixture.ts";
import { live } from "./live.ts";
import { commitmentCents, persist, type CeilingLinks, type Input, type Outcome, type Terms } from "./treasury.ts";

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

// The events on the chain under an input's id, as "chain type".
type Chained = { chain: string; type: string; payload: Record<string, unknown> };
const events = async (w: World, id: string) => (await s.admin.query("select chain, type, payload from event where entity = $1 and payload ->> 'id' = $2 order by seq", [w.entity, id])).rows as Chained[];
const chained = async (w: World, id: string) => (await events(w, id)).map((r) => `${r.chain} ${r.type}`);

test("Result: the vectors replay against the database and match the core on every step", async () => {
	let steps = 0;
	const applied = new Set<string>();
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
				const earlier = await chained(w, e.id);
				let outcome: Outcome;
				if (e.type === "reservation.requested") {
					outcome = await w.t.reserve({
						key: e.id,
						reservation: id("reservation", e.reservation) as ReservationId,
						actionRequest: await w.actionRequest(e.business === null ? null : biz),
						business: e.business === null ? null : biz,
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
				// The vectors pin the core's rules, which read no suspense owner or deadline, so the replay posts each item
				// as the vector states it rather than invent either. This cast is the one caller that skips them.
				else if (e.type === "suspense.opened") outcome = await w.t.post(e as Input);
				else outcome = await w.t.post(e);
				assert.equal(label(outcome), step.outcome, where);
				// Each input adds exactly one accounting event: its own type when applied, treasury.rejected naming its type
				// and the reason when rejected, and none when it is a duplicate, whose id is already on the chain.
				const added = (await events(w, e.id)).slice(earlier.length);
				const expected = step.outcome === "duplicate" ? [] : [`accounting ${step.outcome === "applied" ? e.type : "treasury.rejected"}`];
				assert.deepEqual(added.map((r) => `${r.chain} ${r.type}`), expected, `${where}: chain events`);
				if (added[0]?.type === "treasury.rejected") assert.deepEqual([added[0].payload.input, added[0].payload.reason], [e.type, step.outcome], `${where}: rejection`);
				if (step.outcome === "applied") applied.add(e.type);
				const { state } = await w.t.snapshot(e.at);
				const d = derive(state, policy);
				assert.deepEqual({ ...d, ceilings: Object.fromEntries(Object.entries(d.ceilings).map(([k, v]) => [back(k), v])) }, step.derived, where);
				assert.deepEqual(checkInvariants(state, policy), [], where);
			} else if ("recheck" in step) {
				assert.equal(await w.t.recheck(id("reservation", step.recheck) as ReservationId, at(step.at)), step.result, where);
			} else {
				const r = ok(parseRouteRequest(step.route));
				assert.equal(await w.t.route({ ...r, business: r.business === null ? null : (biz as never) }), step.approver, where);
			}
			steps++;
		}
	}
	assert.equal(steps, 324);
	assert.deepEqual([...applied].sort(), [...EVENT_TYPES].sort(), "every input type the core accepts is applied at least once");
});

test("Unit: a rejected input goes on the accounting chain once, as treasury.rejected, and never as its own type", async () => {
	const { w, biz } = await funded(500_000);
	const actionRequest = await w.actionRequest(biz);
	const subscription = newId("subscription") as SubscriptionId;
	const plan = { key: "plan-by-ceo", subscription, owner: w.role, actionRequest, business: biz, vendor: vendor("plan"), category: "pilot" as const, ceilings: [], terms: monthly(2_800, 12), approver: "ceo" as const, at: T1 };
	assert.equal(label(await w.t.subscribe(plan)), "exceeds_approver_limit");
	const fields = { subscription, owner: w.role, monthly_cents: 2_800, min_term_months: 12, commitment_cents: 33_600, at: T1, action_request: actionRequest };
	assert.deepEqual(await events(w, "plan-by-ceo"), [{ chain: "accounting", type: "treasury.rejected", payload: { id: "plan-by-ceo", input: "subscription.started", reason: "exceeds_approver_limit", fields } }]);
	const started = await s.admin.query("select from event where type = 'subscription.started' and payload ->> 'subscription' = $1", [subscription]);
	assert.equal(started.rowCount, 0);
	// A settlement for no open reservation, then one whose amount canonical JSON cannot hold as a number, which goes
	// on the chain as the string JavaScript writes for it.
	const reservation = newId("reservation") as ReservationId;
	assert.equal(label(await w.t.settle({ key: "settle-unknown", reservation, amount: 1_000, at: T1 })), "unknown_reservation");
	assert.equal(label(await w.t.settle({ key: "settle-huge", reservation, amount: 2 ** 60, at: T1 })), "invalid_amount");
	const rejected = (id: string, reason: string, amount: number | string) => [{ chain: "accounting", type: "treasury.rejected", payload: { id, input: "reservation.settled", reason, fields: { reservation, amount, at: T1 } } }];
	assert.deepEqual(await events(w, "settle-unknown"), rejected("settle-unknown", "unknown_reservation", 1_000));
	assert.deepEqual(await events(w, "settle-huge"), rejected("settle-huge", "invalid_amount", String(2 ** 60)));
	assert.equal((await s.admin.query("select from event where entity = $1 and type = 'reservation.settled'", [w.entity])).rowCount, 0);
	// A request whose action request belongs to another business.
	const elsewhere = { key: "elsewhere", reservation: newId("reservation") as ReservationId, actionRequest: await w.actionRequest(await w.business()), business: biz, vendor: vendor("x"), category: "tools" as const, ceilings: [], terms: once(1_000), approver: "owner" as const, at: T1 };
	assert.equal(label(await w.t.reserve(elsewhere)), "action_request_mismatch");
	assert.deepEqual(await chained(w, "elsewhere"), ["accounting treasury.rejected"]);
});

test("Unit: a rejected request naming another entity's business goes on the chain with no business", async () => {
	const { w } = await funded();
	const other = await world(s);
	const business = await other.business();
	const request = { key: "foreign", reservation: newId("reservation") as ReservationId, actionRequest: await other.actionRequest(business), business, vendor: vendor("x"), category: "tools" as const, ceilings: [], terms: once(1_000), approver: "owner" as const, at: T1 };
	assert.equal(label(await w.t.reserve(request)), "action_request_mismatch");
	const rows = await s.admin.query("select entity, business, payload -> 'fields' ->> 'business' as claimed from event where payload ->> 'id' = 'foreign'");
	assert.deepEqual(rows.rows, [{ entity: w.entity, business: null, claimed: business }]);
});

test("Unit: a replayed bank-feed input returns duplicate and stays one accounting event", async () => {
	const { w } = await funded();
	const sync = () => w.t.post({ type: "feed.synced", id: "feed-replayed" as never, at: T1 });
	assert.equal(label(await sync()), "applied");
	assert.equal(label(await sync()), "duplicate");
	assert.deepEqual(await chained(w, "feed-replayed"), ["accounting feed.synced"]);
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
// A subscription's accounting events, with the month each names.
const subscriptionChain = async (sub: string) =>
	(await s.admin.query("select type, payload ->> 'month' as month from event where chain = 'accounting' and payload ->> 'subscription' = $1 order by seq", [sub])).rows.map((r) => (r.month ? `${r.type} ${r.month}` : r.type));
const subscriber = (w: World, biz: BusinessId) => async (key: string, unit_cents: number) => {
	const subscription = newId("subscription") as SubscriptionId;
	const request = { key, subscription, owner: w.role, actionRequest: await w.actionRequest(biz), business: biz, vendor: vendor("hosting"), category: "tools" as const, ceilings: [], terms: monthly(unit_cents), approver: "owner" as const, at: T1 };
	return { subscription, go: async () => label(await w.t.subscribe(request)) };
};

test("Lock order: in 30 runs, two subscribe() calls racing a reserve() on one entity get no 40P01", async () => {
	const { w, biz, prepare } = await funded(500_000);
	const subscription = subscriber(w, biz);
	for (let run = 1; run <= 30; run++) {
		const racers = [(await subscription(`race-sub-a-${run}`, 100)).go, async () => (await (await prepare({ amount: 100, approver: "owner" }))()).outcome, (await subscription(`race-sub-b-${run}`, 100)).go];
		assert.deepEqual(await Promise.all(racers.map((go) => go())), ["applied", "applied", "applied"], `run ${run}`);
	}
});

test("Lock order: lock_chain_heads() queued behind a held general head, then an append_event(), get no 40P01", async () => {
	const { w } = await funded();
	const [holder, heads, appender] = [await s.admin.connect(), await s.control.connect(), await s.control.connect()];
	// Resolve once the backend waits for a lock.
	const queued = async (c: typeof heads) => {
		const pid = (await c.query("select pg_backend_pid() as pid")).rows[0].pid;
		return async () => {
			for (let i = 0; i < 500 && !(await s.admin.query("select from pg_locks where pid = $1 and not granted", [pid])).rowCount; i++) await sleep(10);
		};
	};
	try {
		const [headsQueued, appenderQueued] = [await queued(heads), await queued(appender)];
		await holder.query("begin");
		await holder.query("select from chain_head where chain = 'general' for update");
		await heads.query("begin");
		const locked = heads.query("select lock_chain_heads()").then(() => heads.query("commit"));
		await headsQueued();
		await appender.query("begin");
		const appended = appender.query("select append_event($1, 'treasury.reviewed', $2, null, $3, '{}')", [newId("event"), w.entity, w.policyId]).then(() => appender.query("commit"));
		await appenderQueued();
		await holder.query("commit");
		await Promise.all([locked, appended]);
	} finally {
		for (const c of [holder, heads, appender]) {
			await c.query("rollback").catch(() => {});
			c.release();
		}
	}
});

test("Unit: a second reservation under one action request is rejected as duplicate_reservation and spends its key", async () => {
	const { w, biz } = await funded();
	const actionRequest = await w.actionRequest(biz);
	const buy = async (key: string, ar = actionRequest) => label(await w.t.reserve({ key, reservation: newId("reservation") as ReservationId, actionRequest: ar, business: biz, vendor: vendor("once"), category: "tools", ceilings: [], terms: once(1_000), approver: "owner", at: T1 }));
	assert.equal(await buy("once-1"), "applied");
	assert.equal(await buy("once-2"), "duplicate_reservation");
	assert.equal(await buy("once-2"), "duplicate");
	const sub = { key: "once-sub", subscription: newId("subscription") as SubscriptionId, owner: w.role, actionRequest, business: biz, vendor: vendor("once"), category: "tools" as const, ceilings: [], terms: monthly(1_000), approver: "owner" as const, at: T1 };
	assert.equal(label(await w.t.subscribe(sub)), "duplicate_reservation");
	assert.equal((await s.admin.query("select from reservation where action_request = $1", [actionRequest])).rowCount, 1);
	// A subscription's months are that action request's reservation too.
	const shared = await w.actionRequest(biz);
	const subscribe = async (key: string) => label(await w.t.subscribe({ ...sub, key, subscription: newId("subscription") as SubscriptionId, actionRequest: shared }));
	assert.equal(await subscribe("twice-1"), "applied");
	assert.equal(await subscribe("twice-2"), "duplicate_reservation");
	assert.equal(await buy("twice-3", shared), "duplicate_reservation");
	assert.equal((await s.admin.query("select distinct subscription from reservation where action_request = $1", [shared])).rowCount, 1);
});

test("Guard: a write from a state another writer made stale cannot overdraw an envelope or a ceiling", async () => {
	// The chain-head lock serializes treasury's own transactions, so through its functions a state is never stale.
	// A writer outside treasury, such as the ledger import, can still move these rows, so the write step is driven here.
	const { w, biz, ceiling } = await funded();
	const cap = await ceiling(3_000, { business: biz, kind: "tranche" });
	const before = (await w.t.snapshot(T1)).state;
	const draw = async () => {
		const e = { type: "reservation.requested", id: newId("event"), reservation: newId("reservation"), category: "tools", ceilings: [cap], amount: 1_000, approver: "owner", business: biz, vendor: vendor("stale"), at: T1 } as unknown as Event;
		const { state, outcome } = apply(before, policy, e);
		assert.equal(outcome.kind, "applied");
		const actionRequest = await w.actionRequest(biz);
		const c = await s.control.connect();
		try {
			await c.query("begin");
			return await persist(c, w.entity, before, state, [{ event: e, meta: { actionRequest } }]).then(
				() => "written",
				(err: { reason?: string; code?: string }) => err.reason ?? err.code,
			);
		} finally {
			await c.query("rollback");
			c.release();
		}
	};
	const rows = async () => (await s.admin.query("select (select remaining_cents from envelope where entity = $1 and category = 'tools') as envelope, (select used_cents from ceiling where id = $2) as used", [w.entity, cap])).rows[0];
	await s.admin.query("update envelope set remaining_cents = 100 where entity = $1 and category = 'tools'", [w.entity]);
	assert.equal(await draw(), "category_exhausted");
	await s.admin.query("update envelope set remaining_cents = $2 where entity = $1 and category = 'tools'", [w.entity, before.envelopes.tools]);
	await s.admin.query("update ceiling set used_cents = 2500 where id = $1", [cap]);
	assert.equal(await draw(), "ceiling_exhausted");
	assert.deepEqual(await rows(), { envelope: String(before.envelopes.tools), used: "2500" });
});

test("G-14: a $25 monthly service reserves the horizon, and a posted charge settles one month and reserves the next", async () => {
	const { w, biz } = await funded(500_000);
	const sub = newId("subscription") as SubscriptionId;
	const horizon = policy.forecast_horizon_months;
	const subscribe = { key: "sub-hosting", subscription: sub, owner: w.role, actionRequest: await w.actionRequest(biz), business: biz, vendor: vendor("hosting"), category: "tools" as const, ceilings: [], terms: monthly(2_500), approver: "director" as const, at: T1 };
	assert.equal(label(await w.t.subscribe(subscribe)), "applied");
	assert.deepEqual(await months(sub), Array.from({ length: horizon }, (_, i) => `${i + 1}:2500:open`));
	const started = await s.admin.query("select payload ->> 'action_request' as ar from event where type = 'subscription.started' and payload ->> 'subscription' = $1", [sub]);
	assert.deepEqual(started.rows, [{ ar: subscribe.actionRequest }]);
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
	const reserved = (m: number) => `reservation.requested ${m}`;
	assert.deepEqual(await subscriptionChain(sub), [
		"subscription.started",
		...Array.from({ length: horizon }, (_, i) => reserved(i + 1)),
		"subscription.renewed",
		"reservation.settled 1",
		reserved(horizon + 1),
	]);
});

test("G-14: in 5 runs, two charges posted together for one subscription settle its first two months", async () => {
	const { w, biz } = await funded(500_000);
	const subscription = subscriber(w, biz);
	const horizon = policy.forecast_horizon_months;
	for (let run = 1; run <= 5; run++) {
		const { subscription: sub, go } = await subscription(`pair-sub-${run}`, 1_000);
		assert.equal(await go(), "applied");
		const charges = await Promise.all([1, 2].map((k) => w.t.charge({ key: `pair-${run}-${k}`, subscription: sub, amount: 1_000, at: T1 })));
		assert.deepEqual(charges.map((c) => label(c.outcome)), ["applied", "applied"], `run ${run}`);
		assert.deepEqual(await months(sub), ["1:1000:settled", "2:1000:settled", ...Array.from({ length: horizon }, (_, i) => `${i + 3}:1000:open`)], `run ${run}`);
	}
});

test("Recover: a restart leaves a subscription's months open", async () => {
	const { w, biz } = await funded(500_000);
	const { subscription: sub, go } = await subscriber(w, biz)("recover-sub", 1_000);
	assert.equal(await go(), "applied");
	assert.deepEqual(await w.t.recover(T1), []);
	assert.deepEqual(await months(sub), Array.from({ length: policy.forecast_horizon_months }, (_, i) => `${i + 1}:1000:open`));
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
	// Posted through treasury, an item carries its owner and deadline onto the chain.
	const deadline = hoursAfter(T0, 72);
	assert.equal(label(await w.t.post({ type: "suspense.opened", id: "open-line-8" as never, item: "bank-line-8" as never, amount: 900, owner: w.role, deadline, at: T1 })), "applied");
	const opened = await s.admin.query("select payload from event where entity = $1 and payload ->> 'id' = 'open-line-8'", [w.entity]);
	assert.deepEqual([opened.rows[0].payload.owner, opened.rows[0].payload.deadline], [w.role, deadline]);
});

// drop() connects to drop the database only after each pooled connection has closed, or the forced drop terminates
// a backend that is still open and its client throws an uncaught 57P01. Checking the order at the connect, rather
// than waiting for a 57P01 that a loaded machine may never raise, catches the defect on every run.
test("Fixture: dropping a scratch database waits until its 40 pooled connections have closed", async () => {
	const t = await scratch("drop");
	const open = new Set<pg.Client>();
	for (const pool of [t.admin, t.control]) {
		pool.on("connect", (c) => open.add(c));
		pool.on("remove", (c) => open.delete(c));
	}
	await Promise.all([t.admin.query("select 1"), ...Array.from({ length: 40 }, () => t.control.query("select pg_sleep(0.01)"))]);
	assert.equal(open.size, 41);
	const connect = pg.Client.prototype.connect;
	const openAtConnect: number[] = [];
	pg.Client.prototype.connect = function (this: pg.Client, ...args: unknown[]) {
		openAtConnect.push(open.size);
		return connect.apply(this, args as never);
	} as typeof connect;
	try {
		await t.drop();
	} finally {
		pg.Client.prototype.connect = connect;
	}
	assert.deepEqual(openAtConnect, [0]);
});

test("Live: killing control between reserve and settle leaves the reservation released or settled after a restart", async () => {
	const log = await live();
	assert.equal(log.length, 3, log.join("\n"));
});
