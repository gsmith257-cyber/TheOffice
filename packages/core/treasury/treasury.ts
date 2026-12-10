import { parseCents, type Cents } from "../cents.ts";
import type { Parsed } from "../parse.ts";
import {
	field,
	listOf,
	oneOf,
	parseInstant,
	parseKey,
	type BusinessKey,
	type CeilingKey,
	type EventKey,
	type Instant,
	type ObligationKey,
	type Parser,
	type ReservationKey,
	type SuspenseKey,
	type VendorKey,
} from "./keys.ts";
import { APPROVAL_LADDER, APPROVERS, CATEGORIES, type AgentApprover, type Approver, type Category, type Policy } from "./policy.ts";

export const EVENT_TYPES = [
	"feed.synced",
	"treasury.reviewed",
	"ceiling.set",
	"deposit.cleared",
	"debit.unmatched",
	"obligation.opened",
	"obligation.paid",
	"obligation.cancelled",
	"suspense.opened",
	"suspense.cleared",
	"envelope.moved",
	"reservation.requested",
	"reservation.settled",
	"reservation.released",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const REJECTIONS = [
	"stale_feed",
	"open_suspense",
	"invalid_amount",
	"unknown_reservation",
	"unknown_obligation",
	"unknown_suspense",
	"invalid_allocator",
	"duplicate_reservation",
	"duplicate_ceiling",
	"category_exhausted",
	"unknown_ceiling",
	"ceiling_exhausted",
	"exceeds_approver_limit",
	"velocity_cap",
	"insufficient_cash",
] as const;
export type Rejection = (typeof REJECTIONS)[number];

export const RECHECK_RESULTS = ["ok", "unknown_reservation", "stale_feed", "open_suspense", "insufficient_cash"] as const;
export type RecheckResult = (typeof RECHECK_RESULTS)[number];

export type Event =
	| { type: "feed.synced"; id: EventKey; at: Instant }
	| { type: "treasury.reviewed"; id: EventKey; at: Instant }
	| { type: "ceiling.set"; id: EventKey; ceiling: CeilingKey; limit: number; at: Instant }
	| { type: "deposit.cleared"; id: EventKey; amount: number; at: Instant }
	| { type: "debit.unmatched"; id: EventKey; amount: number; at: Instant }
	| { type: "obligation.opened"; id: EventKey; obligation: ObligationKey; amount: number; at: Instant }
	| { type: "obligation.paid"; id: EventKey; obligation: ObligationKey; amount: number; at: Instant }
	| { type: "obligation.cancelled"; id: EventKey; obligation: ObligationKey; at: Instant }
	| { type: "suspense.opened"; id: EventKey; item: SuspenseKey; amount: number; at: Instant }
	| { type: "suspense.cleared"; id: EventKey; item: SuspenseKey; at: Instant }
	| { type: "envelope.moved"; id: EventKey; from: Category; to: Category; amount: number; approver: Approver; at: Instant }
	| {
			type: "reservation.requested";
			id: EventKey;
			reservation: ReservationKey;
			category: Category;
			ceilings: readonly CeilingKey[];
			amount: number;
			approver: Approver;
			business: BusinessKey | null;
			vendor: VendorKey;
			at: Instant;
	  }
	| { type: "reservation.settled"; id: EventKey; reservation: ReservationKey; amount: number; at: Instant }
	| { type: "reservation.released"; id: EventKey; reservation: ReservationKey; at: Instant };

export type Outcome = { kind: "applied" } | { kind: "duplicate" } | { kind: "rejected"; reason: Rejection };

export interface Reservation {
	category: Category;
	ceilings: readonly CeilingKey[];
	amount: Cents;
	approver: Approver;
	business: BusinessKey | null;
	vendor: VendorKey;
	at: Instant;
}

export interface Ceiling {
	limit: Cents;
	used: Cents;
}

interface Spend {
	reservation: ReservationKey;
	business: BusinessKey | null;
	vendor: VendorKey;
	approver: Approver;
	amount: Cents;
	at: Instant;
}

type Envelopes = Readonly<Record<Category, Cents>>;

export interface State {
	cleared: Cents;
	reserveShare: Cents;
	limitBasis: Cents;
	feedAsOf: Instant | null;
	obligations: ReadonlyMap<ObligationKey, Cents>;
	suspense: ReadonlyMap<SuspenseKey, Cents>;
	reservations: ReadonlyMap<ReservationKey, Reservation>;
	envelopes: Envelopes;
	cuts: Envelopes;
	ceilings: ReadonlyMap<CeilingKey, Ceiling>;
	recentSpend: readonly Spend[];
	seen: ReadonlySet<EventKey>;
}

export interface Derived {
	cleared: Cents;
	reserveTarget: Cents;
	obligations: Cents;
	freeCash: Cents;
	shortfall: Cents;
	envelopes: Record<Category, Cents>;
	ceilings: Record<string, Ceiling>;
	limits: Record<Approver, Cents>;
}

export interface RouteRequest {
	amount: Cents;
	business: BusinessKey | null;
	vendor: VendorKey;
	at: Instant;
	requester?: Approver;
	active?: readonly Approver[];
}

const cents = (n: number) => n as Cents;
const whole = (n: number): n is Cents => Number.isSafeInteger(n);
const isAmount = (n: number): n is Cents => whole(n) && n > 0;
const zero = (): Envelopes => ({ tools: cents(0), research: cents(0), pilot: cents(0), unallocated: cents(0) });

export function emptyState(): State {
	return {
		cleared: cents(0),
		reserveShare: cents(0),
		limitBasis: cents(0),
		feedAsOf: null,
		obligations: new Map(),
		suspense: new Map(),
		reservations: new Map(),
		envelopes: zero(),
		cuts: zero(),
		ceilings: new Map(),
		recentSpend: [],
		seen: new Set(),
	};
}

const ceilDiv = (a: number, b: number) => Math.floor((a + b - 1) / b);
const sum = (xs: Iterable<number>) => [...xs].reduce((a, b) => a + b, 0);
const hoursBetween = (from: Instant, to: Instant) => (Date.parse(to) - Date.parse(from)) / 3_600_000;
const shareOf = (cleared: number, p: Policy) => cents(ceilDiv(Math.max(cleared, 0) * p.reserve.share_bps, 10_000));

function without<K, V>(m: ReadonlyMap<K, V>, k: K): ReadonlyMap<K, V> {
	const next = new Map(m);
	next.delete(k);
	return next;
}

export function reserveTarget(s: State, p: Policy): Cents {
	return cents(Math.max(p.reserve.floor_cents, s.reserveShare));
}

export function committed(s: State): Cents {
	return cents(sum(s.obligations.values()) + sum([...s.reservations.values()].map((r) => r.amount)));
}

function freeCash(s: State, p: Policy): Cents {
	return cents(Math.max(0, s.cleared - reserveTarget(s, p) - committed(s)));
}

function roleLimits(s: State, p: Policy): Record<Approver, Cents> {
	const lim = (r: AgentApprover) => {
		const l = p.single_action_limits[r];
		return cents(Math.min(Math.floor((s.limitBasis * l.share_of_free_cash_bps) / 10_000), l.max_cents));
	};
	const f = freeCash(s, p);
	return { gm: lim("gm"), director: lim("director"), ceo: lim("ceo"), standing: f, owner: f };
}

export function derive(s: State, p: Policy): Derived {
	const r = reserveTarget(s, p);
	const o = committed(s);
	return {
		cleared: s.cleared,
		reserveTarget: r,
		obligations: o,
		freeCash: freeCash(s, p),
		shortfall: cents(Math.max(0, r + o - s.cleared)),
		envelopes: { ...s.envelopes },
		ceilings: Object.fromEntries([...s.ceilings].map(([k, c]) => [k, { ...c }])),
		limits: roleLimits(s, p),
	};
}

const within = (x: { at: Instant }, at: Instant, hours: number) => hoursBetween(x.at, at) <= hours;

// Same business and vendor in the window. A company reservation relates only to the entity's other company reservations.
function relatedSpend(s: State, p: Policy, business: BusinessKey | null, vendor: VendorKey, at: Instant): number {
	return sum(
		s.recentSpend
			.filter((x) => x.business === business && x.vendor === vendor && within(x, at, p.related_spend_window_hours))
			.map((x) => x.amount),
	);
}

function agentVelocity(s: State, p: Policy, at: Instant): number {
	return sum(s.recentSpend.filter((x) => x.approver !== "owner" && within(x, at, p.velocity_cap.window_hours)).map((x) => x.amount));
}

function feedIsFresh(s: State, p: Policy, at: Instant): boolean {
	return s.feedAsOf !== null && hoursBetween(s.feedAsOf, at) <= p.bank_feed_max_age_hours;
}

const headroom = (s: State, c: CeilingKey) => {
	const x = s.ceilings.get(c);
	return x ? x.limit - x.used : 0;
};

export function routeApprover(s: State, p: Policy, req: RouteRequest): Approver | null {
	const aggregate = req.amount + relatedSpend(s, p, req.business, req.vendor, req.at);
	const limits = roleLimits(s, p);
	const active = req.active ?? APPROVAL_LADDER;
	return (
		APPROVAL_LADDER.filter((r) => r === "owner" || (active.includes(r) && r !== req.requester)).find((r) => limits[r] >= aggregate) ?? null
	);
}

export function recheck(s: State, p: Policy, reservation: ReservationKey, at: Instant): RecheckResult {
	if (!s.reservations.has(reservation)) return "unknown_reservation";
	if (!feedIsFresh(s, p, at)) return "stale_feed";
	if (s.suspense.size > 0) return "open_suspense";
	if (s.cleared < committed(s)) return "insufficient_cash";
	return "ok";
}

function rebalance(s: State, p: Policy): State {
	const env: Record<Category, number> = { ...s.envelopes };
	const cuts: Record<Category, number> = { ...s.cuts };
	let gap = freeCash(s, p) - sum(CATEGORIES.map((c) => env[c]));
	if (gap < 0) {
		for (const c of p.shrink_order) {
			const cut = Math.min(env[c], -gap);
			env[c] -= cut;
			cuts[c] += cut;
			gap += cut;
		}
	} else if (gap > 0) {
		for (const c of [...p.shrink_order].reverse()) {
			const back = Math.min(cuts[c], gap);
			env[c] += back;
			cuts[c] -= back;
			gap -= back;
		}
		let given = 0;
		for (const c of CATEGORIES) {
			const share = Math.floor((gap * p.free_cash_shares_bps[c]) / 10_000);
			env[c] += share;
			given += share;
		}
		env.unallocated += gap - given;
	}
	return { ...s, envelopes: env as Envelopes, cuts: cuts as Envelopes };
}

function moveCeilings(c: State["ceilings"], ids: readonly CeilingKey[], delta: number): State["ceilings"] {
	const next = new Map(c);
	for (const id of ids) {
		const x = next.get(id);
		if (x) next.set(id, { limit: x.limit, used: cents(x.used + delta) });
	}
	return next;
}

export function apply(s0: State, p: Policy, e: Event): { state: State; outcome: Outcome } {
	if (s0.seen.has(e.id)) return { state: s0, outcome: { kind: "duplicate" } };
	const seen = new Set(s0.seen).add(e.id);
	const reject = (reason: Rejection): { state: State; outcome: Outcome } => ({ state: { ...s0, seen }, outcome: { kind: "rejected", reason } });
	let s: State = { ...s0, seen };

	switch (e.type) {
		case "feed.synced":
			s = { ...s, feedAsOf: e.at };
			break;
		case "treasury.reviewed": {
			// B is not reconciled while an item is open in suspense, so the review waits until suspense is empty.
			if (s.suspense.size > 0) return reject("open_suspense");
			s = rebalance({ ...s, reserveShare: shareOf(s.cleared, p) }, p);
			return { state: { ...s, limitBasis: freeCash(s, p) }, outcome: { kind: "applied" } };
		}
		case "ceiling.set": {
			if (!whole(e.limit) || e.limit < 0) return reject("invalid_amount");
			const used = s.ceilings.get(e.ceiling)?.used ?? cents(0);
			s = { ...s, ceilings: new Map(s.ceilings).set(e.ceiling, { limit: e.limit, used }) };
			break;
		}
		case "deposit.cleared": {
			if (!isAmount(e.amount)) return reject("invalid_amount");
			const cleared = cents(s.cleared + e.amount);
			s = { ...s, cleared, reserveShare: cents(Math.max(s.reserveShare, shareOf(cleared, p))) };
			break;
		}
		case "debit.unmatched":
			if (!isAmount(e.amount)) return reject("invalid_amount");
			s = { ...s, cleared: cents(s.cleared - e.amount) };
			break;
		case "obligation.opened":
			if (!isAmount(e.amount)) return reject("invalid_amount");
			s = { ...s, obligations: new Map(s.obligations).set(e.obligation, e.amount) };
			break;
		case "obligation.paid":
		case "obligation.cancelled": {
			if (e.type === "obligation.paid" && !isAmount(e.amount)) return reject("invalid_amount");
			if (!s.obligations.has(e.obligation)) return reject("unknown_obligation");
			s = { ...s, obligations: without(s.obligations, e.obligation), cleared: cents(s.cleared - (e.type === "obligation.paid" ? e.amount : 0)) };
			break;
		}
		case "suspense.opened":
			if (!isAmount(e.amount)) return reject("invalid_amount");
			s = { ...s, suspense: new Map(s.suspense).set(e.item, e.amount) };
			break;
		case "suspense.cleared": {
			if (!s.suspense.has(e.item)) return reject("unknown_suspense");
			s = { ...s, suspense: without(s.suspense, e.item) };
			break;
		}
		case "envelope.moved": {
			if (!isAmount(e.amount) || e.from === e.to) return reject("invalid_amount");
			if (e.approver !== "ceo" && e.approver !== "owner") return reject("invalid_allocator");
			if (s.envelopes[e.from] < e.amount) return reject("category_exhausted");
			s = { ...s, envelopes: { ...s.envelopes, [e.from]: cents(s.envelopes[e.from] - e.amount), [e.to]: cents(s.envelopes[e.to] + e.amount) } };
			break;
		}
		case "reservation.requested": {
			if (!isAmount(e.amount)) return reject("invalid_amount");
			if (new Set(e.ceilings).size !== e.ceilings.length) return reject("duplicate_ceiling");
			if (s.reservations.has(e.reservation)) return reject("duplicate_reservation");
			if (!feedIsFresh(s, p, e.at)) return reject("stale_feed");
			if (s.suspense.size > 0) return reject("open_suspense");
			if (s.envelopes[e.category] < e.amount) return reject("category_exhausted");
			if (e.ceilings.some((c) => !s.ceilings.has(c))) return reject("unknown_ceiling");
			if (e.ceilings.some((c) => headroom(s, c) < e.amount)) return reject("ceiling_exhausted");
			const aggregate = e.amount + relatedSpend(s, p, e.business, e.vendor, e.at);
			if (roleLimits(s, p)[e.approver] < aggregate) return reject("exceeds_approver_limit");
			if (e.approver !== "owner" && agentVelocity(s, p, e.at) + e.amount > p.velocity_cap.max_cents) return reject("velocity_cap");
			const r: Reservation = { category: e.category, ceilings: e.ceilings, amount: e.amount, approver: e.approver, business: e.business, vendor: e.vendor, at: e.at };
			s = {
				...s,
				envelopes: { ...s.envelopes, [e.category]: cents(s.envelopes[e.category] - e.amount) },
				reservations: new Map(s.reservations).set(e.reservation, r),
				ceilings: moveCeilings(s.ceilings, e.ceilings, e.amount),
				recentSpend: [...s.recentSpend, { reservation: e.reservation, business: e.business, vendor: e.vendor, approver: e.approver, amount: e.amount, at: e.at }],
			};
			break;
		}
		case "reservation.settled":
		case "reservation.released": {
			if (e.type === "reservation.settled" && !isAmount(e.amount)) return reject("invalid_amount");
			const r = s.reservations.get(e.reservation);
			if (!r) return reject("unknown_reservation");
			const actual = e.type === "reservation.settled" ? e.amount : 0;
			const back = cents(Math.max(0, s.envelopes[r.category] + (r.amount - actual)));
			s = {
				...s,
				cleared: cents(s.cleared - actual),
				reservations: without(s.reservations, e.reservation),
				envelopes: { ...s.envelopes, [r.category]: back },
				ceilings: moveCeilings(s.ceilings, r.ceilings, actual - r.amount),
				recentSpend:
					e.type === "reservation.released"
						? s.recentSpend.filter((x) => x.reservation !== e.reservation)
						: s.recentSpend.map((x) => (x.reservation === e.reservation ? { ...x, amount: cents(actual) } : x)),
			};
			break;
		}
	}
	return { state: rebalance(s, p), outcome: { kind: "applied" } };
}

export function checkInvariants(s: State, p: Policy): string[] {
	const d = derive(s, p);
	const env = sum(CATEGORIES.map((c) => s.envelopes[c]));
	const errors: string[] = [];
	if (CATEGORIES.some((c) => s.envelopes[c] < 0 || s.cuts[c] < 0)) errors.push("an envelope or a cut is negative");
	if (env !== d.freeCash) errors.push(`envelopes ${env} != free cash ${d.freeCash}`);
	if (d.cleared + d.shortfall !== d.reserveTarget + d.obligations + d.freeCash)
		errors.push("conservation: cleared + shortfall != reserve + obligations + free cash");
	return errors;
}

const claimed: Parser<number> = (raw, path) => (typeof raw === "number" ? { ok: true, value: raw } : { ok: false, errors: [`${path} must be a number`] });
const key: Parser<string> = parseKey;
const category = oneOf(CATEGORIES);
const approver = oneOf(APPROVERS);
const base = { id: key, at: parseInstant };
// A business key, or null for company hosting, which names only the entity (docs/spec/05-treasury.md#approval-limits).
const company: Parser<string | null> = (raw, path) => (raw === null ? { ok: true, value: null } : key(raw, path));

const EVENT_FIELDS = {
	"feed.synced": base,
	"treasury.reviewed": base,
	"ceiling.set": { ...base, ceiling: key, limit: claimed },
	"deposit.cleared": { ...base, amount: claimed },
	"debit.unmatched": { ...base, amount: claimed },
	"obligation.opened": { ...base, obligation: key, amount: claimed },
	"obligation.paid": { ...base, obligation: key, amount: claimed },
	"obligation.cancelled": { ...base, obligation: key },
	"suspense.opened": { ...base, item: key, amount: claimed },
	"suspense.cleared": { ...base, item: key },
	"envelope.moved": { ...base, from: category, to: category, amount: claimed, approver },
	"reservation.requested": { ...base, reservation: key, category, ceilings: listOf(key), amount: claimed, approver, business: company, vendor: key },
	"reservation.settled": { ...base, reservation: key, amount: claimed },
	"reservation.released": { ...base, reservation: key },
} satisfies Record<EventType, Record<string, Parser<unknown>>>;

type Fields = Record<string, Parser<unknown>>;

function parseFields(raw: unknown, required: Fields, optional: Fields = {}): Parsed<Record<string, unknown>> {
	const present = Object.entries(optional).filter(([name]) => field(raw, name) !== undefined);
	const out: Record<string, unknown> = {};
	const errors: string[] = [];
	for (const [name, parse] of [...Object.entries(required), ...present]) {
		const r = parse(field(raw, name), name);
		if (r.ok) out[name] = r.value;
		else errors.push(...r.errors);
	}
	return errors.length ? { ok: false, errors } : { ok: true, value: out };
}

export function parseEvent(raw: unknown): Parsed<Event> {
	const type = oneOf(EVENT_TYPES)(field(raw, "type"), "type");
	if (!type.ok) return type;
	const r = parseFields(raw, EVENT_FIELDS[type.value]);
	return r.ok ? { ok: true, value: { type: type.value, ...r.value } as Event } : r;
}

export function parseRouteRequest(raw: unknown): Parsed<RouteRequest> {
	return parseFields(
		raw,
		{ amount: parseCents, business: company, vendor: key, at: parseInstant },
		{ requester: approver, active: listOf(approver) },
	) as Parsed<RouteRequest>;
}
