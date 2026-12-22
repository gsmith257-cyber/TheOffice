// Treasury on Postgres. packages/core/treasury decides every outcome. This module loads its State from the
// database, runs its apply(), and writes the difference back in the same transaction.
//
// Lock order (docs/spec/17-audit-and-transcripts.md): every transaction calls lock_chain_heads() first, which locks
// both chain heads, and only then locks the entity's treasury row and writes envelopes, ceilings and reservations.
// So it never waits for a chain head while it holds one of those rows.
//
// Each input that is not a duplicate puts exactly one event on the accounting chain once the core has decided: its
// own type when applied, and treasury.rejected when rejected. So an event of any other type always happened.
import type pg from "pg";
import { newId, type ActionRequestId, type BusinessId, type CeilingId, type ExperimentId, type LegalEntityId, type ReservationId, type RoleId, type SubscriptionId } from "../../core/ids.ts";
import type { CeilingKey, Instant, ObligationKey, ReservationKey, SuspenseKey, VendorKey } from "../../core/treasury/keys.ts";
import { APPROVAL_LADDER, CATEGORIES, parsePolicy, type Approver, type Category, type Policy } from "../../core/treasury/policy.ts";
import { apply, emptyState, recheck as recheckState, routeApprover, type Ceiling, type Event, type Outcome as CoreOutcome, type RecheckResult, type Rejection, type Reservation, type RouteRequest, type State } from "../../core/treasury/treasury.ts";

export type Outcome = CoreOutcome | { kind: "rejected"; reason: "missing_ceiling" | "action_request_mismatch" };

// G-13: a purchase carries its terms, and the amount it reserves is computed from them.
export type Terms = { period: "once" | "month"; unit_cents: number; min_term_months: number; fees_cents: number; tax_cents: number; usage_cap_cents: number };
export const monthlyCents = (t: Terms) => t.unit_cents + t.tax_cents + t.usage_cap_cents;
export const termMonths = (t: Terms, horizon: number) => (t.period === "once" ? 1 : Math.max(horizon, t.min_term_months));
export const commitmentCents = (t: Terms, horizon: number) => t.fees_cents + monthlyCents(t) * termMonths(t, horizon);

// G-12: a request's links decide which ceilings it must name.
// A null business is company hosting, which names only the entity (docs/spec/05-treasury.md#approval-limits).
export type Links = { business: BusinessId | null; vendor: VendorKey; experiment?: ExperimentId };
export type CeilingLinks = { business: BusinessId } & ({ kind: "tranche" } | { kind: "experiment_loss"; experiment: ExperimentId } | { kind: "vendor"; vendor: VendorKey });

type Request = Links & { key: string; actionRequest: ActionRequestId; category: Category; ceilings: readonly CeilingId[]; approver: Approver; at: Instant };
export type Purchase = Request & { reservation: ReservationId; terms: Terms & { period: "once" } };
export type Subscribe = Request & { subscription: SubscriptionId; owner: RoleId; terms: Terms & { period: "month" } };
export type Charge = { key: string; subscription: SubscriptionId; amount: number; at: Instant };
export type Settle = { key: string; reservation: ReservationId; amount: number; at: Instant };

// Every other treasury input. A reservation is requested only through reserve() or subscribe(), so its amount is
// always computed. Opening an obligation names its kind, a ceiling.set that creates a ceiling names its links, and
// an unmatched item goes to suspense with an owner and a deadline (docs/spec/05-treasury.md).
type Of<T extends Event["type"]> = Extract<Event, { type: T }>;
export type Input =
	| Exclude<Event, { type: "reservation.requested" | "obligation.opened" | "ceiling.set" | "suspense.opened" }>
	| (Of<"obligation.opened"> & { kind: string })
	| (Of<"ceiling.set"> & { links?: CeilingLinks })
	| (Of<"suspense.opened"> & { owner: RoleId; deadline: Instant });

type Meta = { actionRequest: ActionRequestId; subscription?: SubscriptionId; month?: number };
export type Step = { event: Event | Input; meta?: Meta };
type Head = { type: string; id: string; at: Instant } & Record<string, unknown>;

class Refused extends Error {
	readonly reason: Rejection;
	constructor(reason: Rejection) {
		super(reason);
		this.reason = reason;
	}
}
class Duplicate extends Error {}
// Why a release leaves a reservation open.
export type Kept = "capability_claimed" | "change_attempted" | "subscription_month" | "not_flagged";
class KeptOpen extends Error {
	readonly reason: Kept;
	constructor(reason: Kept) {
		super(reason);
		this.reason = reason;
	}
}

const n = (v: unknown) => Number(v);
const iso = (d: Date) => d.toISOString() as Instant;
const key = <K>(id: string) => id as unknown as K;

// A rejected input's event names the input's type, id and fields, and the reason. Canonical JSON holds safe integers
// only, so a number that is not one, such as an amount past 2^53 that the core rejected, is kept as its JavaScript
// string, String(n).
function rejection(input: Head, extra: Record<string, unknown>, reason: string): Chained[0] {
	const { type, id, ...fields } = input;
	const safe = (_: string, v: unknown) => (typeof v === "number" && !Number.isSafeInteger(v) ? String(v) : v);
	return { type: "treasury.rejected", id, input: type, reason, fields: JSON.parse(JSON.stringify({ ...fields, ...extra }, safe)) };
}

type Chained = [event: { type: string; id: string } & Record<string, unknown>, business: string | null, tags: Record<string, unknown>];

// One treasury transaction for one entity.
class Tx {
	readonly applied: Step[] = [];
	// The events an applied input appends after its own, such as a subscription's months.
	readonly then: Chained[] = [];
	before: State = emptyState();
	state: State = emptyState();
	readonly c: pg.ClientBase;
	readonly entity: LegalEntityId;
	readonly policy: Policy;
	readonly policyId: string;
	// The role each event names as its actor, or null for control itself.
	readonly actor: RoleId | null;
	constructor(c: pg.ClientBase, entity: LegalEntityId, policy: Policy, policyId: string, actor: RoleId | null) {
		this.c = c;
		this.entity = entity;
		this.policy = policy;
		this.policyId = policyId;
		this.actor = actor;
	}

	async append([e, business, extra]: Chained): Promise<string> {
		const { type, ...payload } = e;
		const r = await this.c.query("select (append_event($1, $2, $3, $4, $5, $6, $7)).id", [newId("event"), type, this.entity, business, this.policyId, { ...payload, ...extra }, this.actor]);
		return r.rows[0].id;
	}

	async lock(id: string, at: Instant): Promise<void> {
		const t = await this.c.query("select * from treasury where entity = $1 for update", [this.entity]);
		if (t.rowCount !== 1) throw new Error(`entity ${this.entity} has no treasury: run openTreasury first`);
		if ((await this.c.query("select from treasury_key where entity = $1 and id = $2", [this.entity, id])).rowCount) throw new Duplicate();
		this.before = this.state = await loadState(this.c, this.entity, this.policy, at, t.rows[0]);
	}

	step(s: Step): CoreOutcome {
		const r = apply(this.state, this.policy, s.event as Event);
		if (r.outcome.kind === "applied") {
			this.state = r.state;
			this.applied.push(s);
		}
		return r.outcome;
	}

	// Write the outcome: the input's own event and the events it brings when applied, one treasury.rejected when
	// rejected, then the spent key.
	async finish(input: Chained, outcome: Outcome): Promise<string> {
		if (outcome.kind === "duplicate") throw new Duplicate();
		let event: string;
		if (outcome.kind === "applied") {
			await persist(this.c, this.entity, this.before, this.state, this.applied);
			event = await this.append(input);
			for (const e of this.then) await this.append(e);
		} else {
			// A business the caller named that is not this entity's stays in the fields and off the event's business.
			const [head, business, extra] = input;
			const own = business === null || (await this.c.query("select from business where id = $1 and entity = $2", [business, this.entity])).rowCount === 1;
			event = await this.append([rejection(head as Head, own ? extra : { ...extra, business }, outcome.reason), own ? business : null, {}]);
		}
		await this.c.query("insert into treasury_key (entity, id, event) values ($1, $2, $3)", [this.entity, input[0].id, event]);
		return event;
	}
}

type Loaded = { policy: Policy; policyId: string };

async function loadPolicy(q: pg.Pool | pg.ClientBase, entity: LegalEntityId): Promise<Loaded> {
	const r = await q.query("select id, document from policy_version where entity = $1 order by version desc limit 1", [entity]);
	if (!r.rowCount) throw new Error(`entity ${entity} has no policy version`);
	const p = parsePolicy(r.rows[0].document);
	if (!p.ok) throw new Error(`policy version ${r.rows[0].id} is invalid: ${p.errors.join("; ")}`);
	return { policy: p.value, policyId: r.rows[0].id };
}

// One treasury input on c: the chain heads, the entity lock and the key check, then the body decides, and then the
// outcome goes on the chain. The input is the event it appends when applied, with its business and extra fields.
// The scope is a transaction of its own or a savepoint in the caller's. A savepoint opens after the chain heads, so a
// rollback to it leaves them held until the caller's transaction ends. event records the outcome, null for a duplicate.
type Scope = readonly [open: string, close: string, undo: string];
const OWN: Scope = ["begin", "commit", "rollback"];
const NESTED: Scope = ["select lock_chain_heads(); savepoint treasury", "release savepoint treasury", "rollback to savepoint treasury"];
type Recorded = { outcome: Outcome; event: string | null };
type Body = (tx: Tx) => Promise<Outcome>;
async function transact(c: pg.ClientBase, [open, close, undo]: Scope, entity: LegalEntityId, p: Loaded, input: Head | Event, business: string | null, extra: Record<string, unknown>, body: Body, actor: RoleId | null = null): Promise<Recorded> {
	try {
		await c.query(open);
		await c.query("select lock_chain_heads()");
		const tx = new Tx(c, entity, p.policy, p.policyId, actor);
		await tx.lock(input.id, input.at);
		const outcome = await body(tx);
		const event = await tx.finish([input, business, extra], outcome);
		await c.query(close);
		return { outcome, event };
	} catch (err) {
		await c.query(undo);
		if (err instanceof Duplicate) return { outcome: { kind: "duplicate" }, event: null };
		if (err instanceof Refused) return { outcome: { kind: "rejected", reason: err.reason }, event: null };
		throw err;
	}
}

// One input in its scope, as transact takes it after the scope. Query is where an input reads before the lock.
type Run = (input: Head | Event, business: string | null, extra: Record<string, unknown>, body: Body) => Promise<Recorded>;
type Query = pg.Pool | pg.ClientBase;

const requested = (r: Pick<Request, "category" | "ceilings" | "approver" | "business" | "vendor" | "at">, reservation: string, amount: number, id: string): Of<"reservation.requested"> => ({
	type: "reservation.requested",
	id: key(id),
	reservation: key(reservation),
	category: r.category,
	ceilings: r.ceilings.map((c) => key<CeilingKey>(c)),
	amount,
	approver: r.approver,
	business: r.business as Reservation["business"],
	vendor: r.vendor,
	at: r.at,
});
const settled = (id: string, reservation: string, amount: number, at: Instant): Of<"reservation.settled"> => ({ type: "reservation.settled", id: key(id), reservation: key(reservation), amount, at });
const businessOf = async (q: Query, reservation: string): Promise<string | null> => (await q.query("select business from reservation where id = $1", [reservation])).rows[0]?.business ?? null;
const openMonth = async (c: Query, subscription: string) => (await c.query("select * from reservation where subscription = $1 and state = 'open' order by month limit 1", [subscription])).rows[0];
// A subscription month's day, in SQL: its first reservation's day plus a month for each later month. A month on or past
// a cancelled subscription's end (`ends_on`, docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses) is not
// owed: treasury reserves none, and provisioning's daily review releases any held from before the cancellation.
export const monthDay = (subscription: string, month: string) => `(select min(o.requested_at) from reservation o where o.subscription = ${subscription})::date + make_interval(months => ${month} - 1)`;
// The last month subscription `s` owes, in SQL: the count of months whose day falls before its end, which is a cancelled
// subscription's `ends_on` and otherwise its current term's renewal date, or its minimum term while it has neither.
const TERM_END = `coalesce((select (extract(year from a) * 12 + extract(month from a))::int + (extract(day from a) > 0)::int
	from age(coalesce(s.ends_on, s.renews_on), ${monthDay("s.id", "1")}) a), s.min_term_months)`;
// The last month treasury keeps reserved for subscription `s` (docs/spec/05-treasury.md#recurring-costs): its last settled
// month plus the horizon, or the end of its current term, whichever is later, and a cancelled one's end, no further.
const reservesThrough = (settled: string, horizon: string) => `case when s.ends_on is null then greatest(${settled} + ${horizon}, ${TERM_END}) else ${TERM_END} end`;

async function settleWith(q: Query, run: Run, r: Settle): Promise<Recorded> {
	const e = settled(r.key, r.reservation, r.amount, r.at);
	return run(e, await businessOf(q, r.reservation), {}, async (tx) => tx.step({ event: e }));
}

// A posted charge settles the subscription's first open month and reserves forward through reservesThrough. Its head,
// subscription.renewed, names the subscription and not a month, so the month is picked under the lock and two charges
// posted together settle two months. A forward month the core rejects leaves the settlement in place, records
// treasury.rejected, ends the renewal and comes back as `renewal`. renewWith reserves it once the blocker clears.
async function chargeWith(q: Query, run: Run, r: Charge): Promise<Recorded & { renewal: Outcome | null }> {
	const sub = (await q.query("select * from subscription where id = $1", [r.subscription])).rows[0];
	const head: Head = { type: "subscription.renewed", id: r.key, subscription: r.subscription, amount: r.amount, at: r.at };
	let renewal: Outcome | null = null;
	const recorded = await run(head, sub?.business ?? null, {}, async (tx) => {
		const month = await openMonth(tx.c, r.subscription);
		// A subscription id is never an open reservation, so the core rejects a charge with no open month.
		const e = settled(`${r.key}/settled`, month?.id ?? r.subscription, r.amount, r.at);
		const o = tx.step({ event: e });
		if (o.kind !== "applied" || !month) return o;
		const tags = (m: number) => ({ action_request: month.action_request, subscription: r.subscription, month: m });
		tx.then.push([e, month.business, tags(month.month)]);
		const last = n((await tx.c.query("select max(month) from reservation where subscription = $1", [r.subscription])).rows[0].max);
		const through = n((await tx.c.query(`select ${reservesThrough("$2::int", "$3::int")} as through from subscription s where s.id = $1`, [r.subscription, month.month, tx.policy.forecast_horizon_months])).rows[0].through);
		const base = { ...toReservation(month), business: month.business, ceilings: month.ceilings, at: r.at };
		for (let m = last + 1; m <= through && !renewal; m++) {
			const next = { event: requested(base, newId("reservation"), n(sub.monthly_cents), `${r.key}/${m}`), meta: { actionRequest: month.action_request, subscription: r.subscription, month: m } };
			const ro = tx.step(next);
			if (ro.kind === "applied") tx.then.push([next.event, month.business, tags(m)]);
			else renewal = ro;
			if (ro.kind === "rejected") tx.then.push([rejection(next.event as unknown as Head, tags(m), ro.reason), month.business, {}]);
		}
		renewal ??= { kind: "applied" };
		return o;
	});
	return { ...recorded, renewal };
}

// The forward months a charge could not reserve, and a new term's months. Each subscription of the entity, or only
// `only`, reserves through reservesThrough, one input per missing month, keyed by the trigger, the subscription and
// the month, so a trigger reserves a month once. A month the core rejects records treasury.rejected. A subscription
// whose latest month was released is stopped and gets no month. It takes the chain heads first, so what it reads holds
// until the caller's transaction commits.
async function renewWith(c: pg.ClientBase, run: Run, entity: LegalEntityId, trigger: string, at: Instant, only: SubscriptionId | null = null): Promise<void> {
	await c.query("select lock_chain_heads()");
	const { policy } = await loadPolicy(c, entity);
	// Each short subscription with its latest month, which the missing months copy.
	const short = await c.query(
		`select l.*, s.monthly_cents, m.through from subscription s left join business b on b.id = s.business
		cross join lateral (select ${reservesThrough("coalesce(max(r.month) filter (where r.state = 'settled'), 0)", "$2")} as through
			from reservation r where r.subscription = s.id) m
		cross join lateral (select * from reservation r where r.subscription = s.id order by r.month desc limit 1) l
		where coalesce(s.entity, b.entity) = $1 and ($3::text is null or s.id = $3) and l.state <> 'released' and l.month < m.through order by s.id collate "C"`,
		[entity, policy.forecast_horizon_months, only],
	);
	for (const latest of short.rows) {
		const base = { ...toReservation(latest), business: latest.business, ceilings: latest.ceilings, at };
		for (let m = latest.month + 1; m <= n(latest.through); m++) {
			const e = requested(base, newId("reservation"), n(latest.monthly_cents), `${trigger}/${latest.subscription}/${m}`);
			const meta = { actionRequest: latest.action_request, subscription: latest.subscription, month: m };
			await run(e, latest.business, { action_request: meta.actionRequest, subscription: meta.subscription, month: m }, async (tx) => tx.step({ event: e, meta }));
		}
	}
}

// Bank-feed, suspense and settlement inputs inside the caller's open transaction on c, so they commit or roll back
// with the caller's own writes, and their events name actor, or control itself when it is null. Each takes the chain
// heads first, as every treasury transaction does, so the caller must not hold a row it locked before the heads.
export function within(c: pg.ClientBase, entity: LegalEntityId, actor: RoleId | null) {
	const run: Run = async (input, business, extra, body) => transact(c, NESTED, entity, await loadPolicy(c, entity), input, business, extra, body, actor);
	return {
		post: (e: Input) => run(e as Event, null, {}, async (tx) => tx.step({ event: e })),
		// A move between envelopes, whose event keeps the mover's reason (docs/spec/05-treasury.md#moving-authority-between-envelopes).
		move: (e: Of<"envelope.moved">, reason: string) => run(e, null, { reason }, async (tx) => tx.step({ event: e })),
		settle: (r: Settle) => settleWith(c, run, r),
		charge: (r: Charge) => chargeWith(c, run, r),
		renew: (trigger: string, at: Instant, only: SubscriptionId | null = null) => renewWith(c, run, entity, trigger, at, only),
	};
}

async function loadState(c: pg.ClientBase, entity: string, p: Policy, at: Instant, t: Record<string, unknown>): Promise<State> {
	const hours = Math.max(p.related_spend_window_hours, p.velocity_cap.window_hours);
	const q = (text: string, values: unknown[] = [entity]) => c.query(text, values).then((r) => r.rows);
	const env = await q("select category, remaining_cents, cut_cents from envelope where entity = $1");
	const ceilings = await q("select c.id, c.limit_cents, c.used_cents from ceiling c join business b on b.id = c.business where b.entity = $1");
	const obligations = await q("select id, amount_cents from obligation where entity = $1 and closed_at is null");
	// G-10: an item is open while its latest suspense event is suspense.opened.
	const suspense = await q(
		`select item, amount from (
			select distinct on (payload ->> 'item') payload ->> 'item' as item, type, payload ->> 'amount' as amount
			from event where entity = $1 and type in ('suspense.opened', 'suspense.cleared') order by payload ->> 'item', seq desc
		) latest where type = 'suspense.opened'`,
	);
	const reservations = await q(
		`select r.* from reservation r left join business b on b.id = r.business
		where coalesce(r.entity, b.entity) = $1 and (r.state = 'open' or (r.state = 'settled' and r.requested_at >= $2::timestamptz - make_interval(hours => $3)))`,
		[entity, at, hours],
	);
	const envelope = (col: string) => Object.fromEntries(CATEGORIES.map((k) => [k, n(env.find((r) => r.category === k)?.[col] ?? 0)])) as State["envelopes"];
	const since = Date.parse(at) - hours * 3_600_000;
	return {
		...emptyState(),
		cleared: n(t.cleared_cents) as State["cleared"],
		reserveShare: n(t.reserve_share_cents) as State["cleared"],
		limitBasis: n(t.limit_basis_cents) as State["cleared"],
		feedAsOf: t.feed_as_of ? iso(t.feed_as_of as Date) : null,
		envelopes: envelope("remaining_cents"),
		cuts: envelope("cut_cents"),
		ceilings: new Map(ceilings.map((r) => [key<CeilingKey>(r.id), { limit: n(r.limit_cents), used: n(r.used_cents) } as Ceiling])),
		obligations: new Map(obligations.map((r) => [key<ObligationKey>(r.id), n(r.amount_cents) as State["cleared"]])),
		suspense: new Map(suspense.map((r) => [key<SuspenseKey>(r.item), n(r.amount) as State["cleared"]])),
		reservations: new Map(reservations.filter((r) => r.state === "open").map((r) => [key<ReservationKey>(r.id), toReservation(r)])),
		recentSpend: reservations
			.filter((r) => (r.requested_at as Date).getTime() >= since)
			.map((r) => ({ ...toReservation(r), reservation: key<ReservationKey>(r.id), amount: n(r.state === "settled" ? r.settled_cents : r.amount_cents) as State["cleared"] })),
	};
}

function toReservation(r: Record<string, unknown>): Reservation {
	return {
		category: r.category as Category,
		ceilings: r.ceilings as CeilingKey[],
		amount: n(r.amount_cents) as Reservation["amount"],
		approver: r.approver as Approver,
		business: r.business as Reservation["business"],
		vendor: r.vendor as VendorKey,
		at: iso(r.requested_at as Date),
	};
}

// Write the difference between b and s, the state before and after the applied steps. Envelopes and ceilings move
// by deltas, each in one conditional UPDATE that must affect exactly one row, so a state that another writer made
// stale cannot overdraw them. Exported so a test can write from a stale state, which the chain lock otherwise prevents.
export async function persist(c: pg.ClientBase, entity: LegalEntityId, b: State, s: State, applied: readonly Step[]): Promise<void> {
	if (b.cleared !== s.cleared || b.reserveShare !== s.reserveShare || b.limitBasis !== s.limitBasis || b.feedAsOf !== s.feedAsOf)
		await c.query("update treasury set cleared_cents = $2, reserve_share_cents = $3, limit_basis_cents = $4, feed_as_of = $5 where entity = $1", [entity, s.cleared, s.reserveShare, s.limitBasis, s.feedAsOf]);
	for (const k of CATEGORIES) {
		const d = s.envelopes[k] - b.envelopes[k];
		const cut = s.cuts[k] - b.cuts[k];
		if (!d && !cut) continue;
		const r = await c.query("update envelope set remaining_cents = remaining_cents + $3, cut_cents = cut_cents + $4 where entity = $1 and category = $2 and remaining_cents + $3 >= 0", [entity, k, d, cut]);
		if (r.rowCount !== 1) throw new Refused("category_exhausted");
	}
	for (const { event: e } of applied) {
		if (e.type !== "ceiling.set") continue;
		if (b.ceilings.has(e.ceiling)) {
			await c.query("update ceiling set limit_cents = $2 where id = $1", [e.ceiling, e.limit]);
			continue;
		}
		const l = (e as { links?: CeilingLinks }).links;
		if (!l) throw new Error(`ceiling.set ${e.id} creates ceiling ${e.ceiling} and names no links`);
		await c.query("insert into ceiling (id, business, kind, experiment, vendor, limit_cents) values ($1, $2, $3, $4, $5, $6)", [
			e.ceiling,
			l.business,
			l.kind,
			l.kind === "experiment_loss" ? l.experiment : null,
			l.kind === "vendor" ? l.vendor : null,
			e.limit,
		]);
	}
	// A reservation draws on a ceiling only while it has room. A settlement adjusts used_cents to the actual amount.
	const draws = applied.some((x) => x.event.type === "reservation.requested");
	for (const [id, x] of s.ceilings) {
		const d = x.used - (b.ceilings.get(id)?.used ?? 0);
		if (!d) continue;
		const r = await c.query(`update ceiling set used_cents = used_cents + $2 where id = $1${draws && d > 0 ? " and used_cents + $2 <= limit_cents" : ""}`, [id, d]);
		if (r.rowCount !== 1) throw new Refused("ceiling_exhausted");
	}
	for (const { event: e, meta } of applied) {
		if (e.type === "reservation.requested") {
			const m = meta as Meta;
			await c.query(
				`insert into reservation (id, action_request, amount_cents, business, entity, vendor, category, approver, ceilings, requested_at, subscription, month)
				values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
				[e.reservation, m.actionRequest, e.amount, e.business, e.business === null ? entity : null, e.vendor, e.category, e.approver, e.ceilings, e.at, m.subscription ?? null, m.month ?? null],
			);
		} else if (e.type === "reservation.settled" || e.type === "reservation.released") {
			const settled = e.type === "reservation.settled";
			await c.query("update reservation set state = $2, settled_cents = $3 where id = $1", [e.reservation, settled ? "settled" : "released", settled ? e.amount : null]);
		} else if (e.type === "obligation.opened") {
			await c.query("insert into obligation (id, entity, kind, amount_cents) values ($1, $2, $3, $4)", [e.obligation, entity, (e as { kind: string }).kind, e.amount]);
		} else if (e.type === "obligation.paid" || e.type === "obligation.cancelled") {
			await c.query("update obligation set closed_at = $2 where id = $1", [e.obligation, e.at]);
		}
	}
}

// An open reservation whose approver could not approve it under policy p, and the approver it would need, or null
// when nobody's limit covers it (docs/spec/05-treasury.md#recheck-before-execution). Each is routed again as if it were
// requested now without itself: its approver's limit must still cover it with the related spend of its window.
export type Unapproved = Reservation & { reservation: ReservationKey; needs: Approver | null };
// A standing authorization approves up to the owner's limit, so it ranks with the owner.
const rank = (a: Approver | null) => (a === null ? APPROVAL_LADDER.length : APPROVAL_LADDER.indexOf(a === "standing" ? "owner" : a));
export function unapproved(state: State, p: Policy, at: Instant): Unapproved[] {
	return [...state.reservations].flatMap(([k, r]) => {
		const without = apply(state, p, { type: "reservation.released", id: key(`flag/${k}`), reservation: k, at }).state;
		const needs = routeApprover(without, p, { amount: r.amount, business: r.business, vendor: r.vendor, at: r.at });
		return rank(needs) > rank(r.approver) ? [{ ...r, reservation: k, needs }] : [];
	});
}

// The treasury state and its policy, read on c inside the caller's transaction. A transaction that holds the chain heads
// reads here, never through a second pool connection, which could wait on a pool its own commit would free.
export async function stateOn(c: pg.ClientBase, entity: LegalEntityId, at: Instant): Promise<{ state: State; policy: Policy }> {
	const { policy: p } = await loadPolicy(c, entity);
	const t = await c.query("select * from treasury where entity = $1", [entity]);
	return { state: await loadState(c, entity, p, at, t.rows[0]), policy: p };
}

export async function openTreasury(pool: pg.Pool, entity: LegalEntityId): Promise<void> {
	await pool.query(
		`with t as (insert into treasury (entity) values ($1) on conflict do nothing returning entity)
		insert into envelope (entity, category) select t.entity, k from t, unnest($2::text[]) k`,
		[entity, CATEGORIES],
	);
}

export type Treasury = ReturnType<typeof treasury>;

export function treasury(pool: pg.Pool, entity: LegalEntityId) {
	const policy = () => loadPolicy(pool, entity);

	// One input in a transaction of its own.
	async function run(input: Head | Event, business: string | null, extra: Record<string, unknown>, body: Body, loaded?: Loaded): Promise<Recorded> {
		const p = loaded ?? (await policy());
		const c = await pool.connect();
		try {
			return await transact(c, OWN, entity, p, input, business, extra, body);
		} finally {
			c.release();
		}
	}
	const own = async (...args: Parameters<typeof run>): Promise<Outcome> => (await run(...args)).outcome;

	// G-12: the tranche of the request's business, its vendor's cap and its experiment's loss cap. An experiment
	// with no loss cap is missing one too.
	async function missingCeiling(tx: Tx, l: Links, named: readonly CeilingId[]): Promise<boolean> {
		const required = await tx.c.query(
			`select c.id, c.kind from ceiling c join business b on b.id = c.business
			where b.entity = $1 and ((c.kind = 'tranche' and c.business = $2) or (c.kind = 'vendor' and c.business = $2 and c.vendor = $3) or (c.kind = 'experiment_loss' and c.experiment = $4))`,
			[entity, l.business, l.vendor, l.experiment ?? null],
		);
		const capped = !l.experiment || required.rows.some((r) => r.kind === "experiment_loss");
		return !capped || required.rows.some((r) => !named.includes(r.id));
	}

	// The checks a request passes before the core's: its action request belongs to its business, which the chain
	// checks on append, an action request reserves once (docs/spec/03-domain-model.md), and the request names every
	// ceiling it must (G-12).
	async function precheck(tx: Tx, r: Request): Promise<Outcome | null> {
		const q = await tx.c.query(
			`select exists (select from action_request q join task t on t.id = q.task left join business b on b.id = t.business
				where q.id = $1 and t.business is not distinct from $2 and coalesce(b.entity, $3) = $3) as owned,
			exists (select from reservation where action_request = $1) as reserved`,
			[r.actionRequest, r.business, entity],
		);
		if (!q.rows[0].owned) return { kind: "rejected", reason: "action_request_mismatch" };
		if (q.rows[0].reserved) return { kind: "rejected", reason: "duplicate_reservation" };
		if (await missingCeiling(tx, r, r.ceilings)) return { kind: "rejected", reason: "missing_ceiling" };
		return null;
	}

	async function reserve(r: Purchase): Promise<Outcome> {
		const p = await policy();
		const e = requested(r, r.reservation, commitmentCents(r.terms, p.policy.forecast_horizon_months), r.key);
		return own(e, r.business, { action_request: r.actionRequest }, async (tx) => (await precheck(tx, r)) ?? tx.step({ event: e, meta: { actionRequest: r.actionRequest } }), p);
	}

	// G-14: a monthly service reserves one row per month of max(horizon, minimum term), all or none.
	// G-13: the core first decides the whole commitment as one request, so the approver limit covers all of it, not
	// one month. The month rows sum to that request, so once it passes every month passes.
	async function subscribe(r: Subscribe): Promise<Outcome> {
		const p = await policy();
		const monthly = monthlyCents(r.terms);
		const horizon = p.policy.forecast_horizon_months;
		const whole = requested(r, newId("reservation"), commitmentCents(r.terms, horizon), r.key);
		const head: Head = { type: "subscription.started", id: r.key, subscription: r.subscription, owner: r.owner, monthly_cents: monthly, min_term_months: r.terms.min_term_months, commitment_cents: whole.amount, at: r.at };
		return own(
			head,
			r.business,
			{ action_request: r.actionRequest },
			async (tx) => {
				const o = (await precheck(tx, r)) ?? apply(tx.state, tx.policy, whole).outcome;
				if (o.kind !== "applied") return o;
				const months = Array.from({ length: termMonths(r.terms, horizon) }, (_, i) => ({
					event: requested(r, newId("reservation"), monthly + (i === 0 ? r.terms.fees_cents : 0), `${r.key}/${i + 1}`),
					meta: { actionRequest: r.actionRequest, subscription: r.subscription, month: i + 1 },
				}));
				for (const m of months) {
					const mo = tx.step(m);
					if (mo.kind !== "applied") throw new Error(`subscription ${r.subscription} month ${m.meta.month} was ${JSON.stringify(mo)} after its whole commitment passed`);
				}
				await tx.c.query("insert into subscription (id, business, entity, owner_role, monthly_cents, min_term_months) values ($1, $2, $3, $4, $5, $6)", [r.subscription, r.business, r.business === null ? entity : null, r.owner, monthly, r.terms.min_term_months]);
				for (const m of months) tx.then.push([m.event, r.business, { action_request: r.actionRequest, subscription: r.subscription, month: m.meta.month }]);
				return { kind: "applied" };
			},
			p,
		);
	}

	async function charge(r: Charge): Promise<{ outcome: Outcome; renewal: Outcome | null }> {
		const { outcome, renewal } = await chargeWith(pool, run, r);
		return { outcome, renewal };
	}

	const settle = async (r: Settle): Promise<Outcome> => (await settleWith(pool, run, r)).outcome;

	async function release(r: { key: string; reservation: ReservationId; at: Instant }): Promise<Outcome> {
		const e: Of<"reservation.released"> = { type: "reservation.released", id: key(r.key), reservation: key(r.reservation), at: r.at };
		return own(e, await businessOf(pool, r.reservation), {}, async (tx) => tx.step({ event: e }));
	}

	// A release that leaves the reservation open for the reason `keep` gives. keep runs under the chain heads, on the
	// state and policy this transaction loaded. `extra` goes on the event, such as the owner's session.
	type Release = { key: string; reservation: ReservationId; at: Instant; extra?: Record<string, unknown> };
	async function releaseUnless(r: Release, keep: (tx: Tx) => Promise<Kept | null>): Promise<Outcome | { kept: Kept }> {
		const e: Of<"reservation.released"> = { type: "reservation.released", id: key(r.key), reservation: key(r.reservation), at: r.at };
		return own(e, await businessOf(pool, r.reservation), r.extra ?? {}, async (tx) => {
			const why = await keep(tx);
			if (why) throw new KeptOpen(why);
			return tx.step({ event: e });
		}).catch((err) => {
			if (err instanceof KeptOpen) return { kept: err.reason };
			throw err;
		});
	}

	// A capability an executor claimed keeps its reservation, since that provider call may still land (G-16). So does an
	// infra change's once its plan has a change attempt: that call may still land, or its resource changed. The
	// executor's claim and infra's attempt take the chain heads first too. An attempt the check at the call withdrew never
	// went (PR-12h), so it keeps nothing.
	async function claimedIn(tx: Tx, reservation: string): Promise<Kept | null> {
		if ((await tx.c.query("select from capability k join reservation r on r.action_request = k.action_request where r.id = $1 and k.claimed_at is not null", [reservation])).rowCount) return "capability_claimed";
		const attempted = await tx.c.query(
			"select from reservation r join action_request q on q.id = r.action_request join change_attempt a on a.plan = q.action ->> 'plan' where r.id = $1 and q.action ->> 'kind' = 'infra.change' and a.withdrawn_at is null",
			[reservation],
		);
		return attempted.rowCount ? "change_attempted" : null;
	}

	// The owner's release by hand (docs/spec/05-treasury.md#recheck-before-execution): an open one-off reservation that
	// the policy in force would not approve, flagged again here. A subscription's month stays reserved: the plan's
	// capability names no reservation for the executor to recheck, so only cancelling the subscription ends it. A
	// reservation that is not open goes to the core, which rejects it.
	async function releaseByHand(r: Release): Promise<Outcome | { kept: Kept }> {
		return releaseUnless(r, async (tx) => {
			const why = await claimedIn(tx, r.reservation);
			if (why || !tx.state.reservations.has(key(r.reservation))) return why;
			if ((await tx.c.query("select from reservation where id = $1 and subscription is not null", [r.reservation])).rowCount) return "subscription_month";
			return unapproved(tx.state, tx.policy, r.at).some((u) => u.reservation === key<ReservationKey>(r.reservation)) ? null : "not_flagged";
		});
	}

	// Any other treasury input: the bank feed's deposits, debits and obligations, suspense, moves and ceilings.
	async function post(e: Input): Promise<Outcome> {
		return own(e as Event, null, {}, async (tx) => tx.step({ event: e }));
	}

	async function snapshot(at: Instant): Promise<{ state: State; policy: Policy }> {
		const c = await pool.connect();
		try {
			await c.query("begin isolation level repeatable read read only");
			const read = await stateOn(c, entity, at);
			await c.query("commit");
			return read;
		} finally {
			c.release();
		}
	}

	return {
		reserve,
		subscribe,
		charge,
		settle,
		release,
		releaseByHand,
		review: (r: { key: string; at: Instant }) => post({ type: "treasury.reviewed", id: key(r.key), at: r.at }),
		post,
		snapshot,
		recheck: async (reservation: ReservationId, at: Instant): Promise<RecheckResult> => {
			const { state, policy: p } = await snapshot(at);
			return recheckState(state, p, key(reservation), at);
		},
		route: async (r: RouteRequest): Promise<Approver | null> => {
			const { state, policy: p } = await snapshot(r.at);
			return routeApprover(state, p, r);
		},

		// Run when control starts. A one-off reservation whose capability no executor has claimed has no task left
		// to finish it. Settle it when the bank shows the charge, keyed by the bank transaction, and otherwise release
		// it. A claimed capability belongs to the executor, which waits out the provider's landing bound (G-16).
		// The read takes no lock, so an executor can claim a capability after it, and the release checks again.
		// An infra change takes no capability: its change plan holds its reservation, and frees it when the plan fails
		// or expires (packages/control/infra), so a restart leaves it alone.
		async recover(at: Instant): Promise<{ reservation: string; as: "settled" | "released"; outcome: Outcome }[]> {
			const orphans = await pool.query(
				`select r.id, t.id as txn, abs(t.amount_cents) as amount from reservation r
				left join business b on b.id = r.business
				left join external_transaction t on t.entity = $1 and t.provider_ref = r.id
				join action_request q on q.id = r.action_request
				where coalesce(r.entity, b.entity) = $1 and r.state = 'open' and r.subscription is null and q.action ->> 'kind' is distinct from 'infra.change'
				and not exists (select from capability k where k.action_request = r.action_request and k.claimed_at is not null)`,
				[entity],
			);
			const out = [];
			for (const o of orphans.rows) {
				if (o.txn) {
					out.push({ reservation: o.id, as: "settled" as const, outcome: await settle({ key: o.txn, reservation: o.id, amount: n(o.amount), at }) });
					continue;
				}
				const outcome = await releaseUnless({ key: `recover/${o.id}`, reservation: o.id, at }, (tx) => claimedIn(tx, o.id));
				if (!("kept" in outcome)) out.push({ reservation: o.id, as: "released" as const, outcome });
			}
			return out;
		},
	};
}
