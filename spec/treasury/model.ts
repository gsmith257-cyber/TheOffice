// Reference model of treasury authority. Pure functions, integer cents, no I/O.
// The normative text is docs/spec/05-treasury.md. When the two disagree, fix one of them in the same change.
// Production code does not import this file. It must reproduce spec/treasury/vectors.json instead.

export type Category = "tools" | "research" | "pilot" | "unallocated";
export const CATEGORIES: readonly Category[] = ["tools", "research", "pilot", "unallocated"];

// `standing` is a request the owner approved in advance through a standing authorization. It counts toward the velocity cap.
export type Approver = "gm" | "director" | "ceo" | "standing" | "owner";
export type AgentApprover = "gm" | "director" | "ceo";
export const APPROVAL_LADDER: readonly Approver[] = ["gm", "director", "ceo", "owner"];

export interface Policy {
	entity: string;
	reserve: { floor_cents: number; share_bps: number };
	free_cash_shares_bps: Record<Category, number>;
	single_action_limits: Record<AgentApprover, { share_of_free_cash_bps: number; max_cents: number }>;
	shrink_order: readonly Category[];
	bank_feed_max_age_hours: number;
	related_spend_window_hours: number;
	velocity_cap: { window_hours: number; max_cents: number };
	// Read by control when it opens recurring and holdback obligations. This model takes those obligations as events.
	forecast_horizon_months: number;
	holdbacks: { refund_window_share_bps: number; dispute_share_bps: number; dispute_days: number };
	// Read by the model gateway. Zero means an exhausted route queues its work and never spends cash.
	paid_inference_overage_cents_per_month: number;
}

export interface Reservation {
	category: Category;
	ceilings: string[];
	amount: number;
	approver: Approver;
	// Null for company hosting, which belongs to no venture: the reservation names only its entity, whose state this is.
	business: string | null;
	vendor: string;
	at: string;
}

export interface State {
	cleared: number;
	// The share-based part of the reserve. Receipts can raise it. Only a review lowers it.
	reserveShare: number;
	// Free cash at the last review. Agent approval limits come from it, so they do not shrink with each reservation.
	limitBasis: number;
	feedAsOf: string | null;
	obligations: Record<string, number>;
	// Open reconciliation differences on the operating account. Any open item stops new commitments.
	suspense: Record<string, number>;
	reservations: Record<string, Reservation>;
	envelopes: Record<Category, number>;
	// Authority removed by a shrink and owed back before any new split.
	cuts: Record<Category, number>;
	// Caps on top of envelopes: a venture tranche, an experiment loss cap, a vendor cap. Rebalancing never touches them.
	ceilings: Record<string, { limit: number; used: number }>;
	recentSpend: { reservation: string; business: string | null; vendor: string; approver: Approver; amount: number; at: string }[];
	seen: string[];
}

// `id` on every event is its idempotency key, such as a bank transaction id or a request digest.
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

export type Event =
	| { type: "feed.synced"; id: string; at: string }
	| { type: "treasury.reviewed"; id: string; at: string }
	| { type: "ceiling.set"; id: string; ceiling: string; limit: number; at: string }
	| { type: "deposit.cleared"; id: string; amount: number; at: string }
	| { type: "debit.unmatched"; id: string; amount: number; at: string }
	| { type: "obligation.opened"; id: string; obligation: string; amount: number; at: string }
	| { type: "obligation.paid"; id: string; obligation: string; amount: number; at: string }
	| { type: "obligation.cancelled"; id: string; obligation: string; at: string }
	| { type: "suspense.opened"; id: string; item: string; amount: number; at: string }
	| { type: "suspense.cleared"; id: string; item: string; at: string }
	// The CEO or the owner moves unspent authority between envelopes. Free cash does not change.
	| { type: "envelope.moved"; id: string; from: Category; to: Category; amount: number; approver: Approver; at: string }
	| {
			type: "reservation.requested";
			id: string;
			reservation: string;
			category: Category;
			ceilings: string[];
			amount: number;
			approver: Approver;
			business: string | null;
			vendor: string;
			at: string;
	  }
	| { type: "reservation.settled"; id: string; reservation: string; amount: number; at: string }
	| { type: "reservation.released"; id: string; reservation: string; at: string };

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

// The results `recheck` can return, for the coverage gate in vectors.ts.
export const RECHECK_RESULTS = ["ok", "unknown_reservation", "stale_feed", "open_suspense", "insufficient_cash"] as const;

export type Outcome = { kind: "applied" } | { kind: "duplicate" } | { kind: "rejected"; reason: Rejection };

export interface Derived {
	cleared: number;
	reserveTarget: number;
	obligations: number;
	freeCash: number;
	shortfall: number;
	envelopes: Record<Category, number>;
	ceilings: Record<string, { limit: number; used: number }>;
	limits: Record<Approver, number>;
}

const zero = (): Record<Category, number> => ({ tools: 0, research: 0, pilot: 0, unallocated: 0 });

export function emptyState(): State {
	return {
		cleared: 0,
		reserveShare: 0,
		limitBasis: 0,
		feedAsOf: null,
		obligations: {},
		suspense: {},
		reservations: {},
		envelopes: zero(),
		cuts: zero(),
		ceilings: {},
		recentSpend: [],
		seen: [],
	};
}

const ceilDiv = (a: number, b: number) => Math.floor((a + b - 1) / b);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const hoursBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 3_600_000;
const shareOf = (cleared: number, p: Policy) => ceilDiv(Math.max(cleared, 0) * p.reserve.share_bps, 10_000);
const isAmount = (n: number) => Number.isSafeInteger(n) && n > 0;

// R: the floor applies at once. The share part moves only as `reserveShare` allows.
export function reserveTarget(s: State, p: Policy): number {
	return Math.max(p.reserve.floor_cents, s.reserveShare);
}

// O: external obligations plus open reservations. Each cent of a commitment counts once.
export function committed(s: State): number {
	return sum(Object.values(s.obligations)) + sum(Object.values(s.reservations).map((r) => r.amount));
}

function freeCash(s: State, p: Policy): number {
	return Math.max(0, s.cleared - reserveTarget(s, p) - committed(s));
}

function roleLimits(s: State, p: Policy): Record<Approver, number> {
	const lim = (r: AgentApprover) => {
		const l = p.single_action_limits[r];
		return Math.min(Math.floor((s.limitBasis * l.share_of_free_cash_bps) / 10_000), l.max_cents);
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
		shortfall: Math.max(0, r + o - s.cleared),
		envelopes: { ...s.envelopes },
		ceilings: structuredClone(s.ceilings),
		limits: roleLimits(s, p),
	};
}

const within = (p: { at: string }, at: string, hours: number) => hoursBetween(p.at, at) <= hours;

// Related spend: same business and vendor inside the window, counted against the approver limit. A company reservation
// (business null) relates to the entity's other company reservations of the same vendor, never to a venture's.
function relatedSpend(s: State, p: Policy, business: string | null, vendor: string, at: string): number {
	return sum(
		s.recentSpend
			.filter((x) => x.business === business && x.vendor === vendor && within(x, at, p.related_spend_window_hours))
			.map((x) => x.amount),
	);
}

// Entity-wide spend approved by agents inside the velocity window. Owner approvals do not count.
function agentVelocity(s: State, p: Policy, at: string): number {
	return sum(s.recentSpend.filter((x) => x.approver !== "owner" && within(x, at, p.velocity_cap.window_hours)).map((x) => x.amount));
}

function feedIsFresh(s: State, p: Policy, at: string): boolean {
	return s.feedAsOf !== null && hoursBetween(s.feedAsOf, at) <= p.bank_feed_max_age_hours;
}

// The cheapest active approver, other than the requester, whose single-action limit covers the aggregate.
// The owner is always active and is never skipped. Null means nobody can approve it at this free cash.
export function routeApprover(
	s: State,
	p: Policy,
	req: { amount: number; business: string | null; vendor: string; at: string; requester?: Approver; active?: readonly Approver[] },
): Approver | null {
	const aggregate = req.amount + relatedSpend(s, p, req.business, req.vendor, req.at);
	const limits = roleLimits(s, p);
	const active = req.active ?? APPROVAL_LADDER;
	return (
		APPROVAL_LADDER.filter((r) => r === "owner" || (active.includes(r) && r !== req.requester)).find((r) => limits[r] >= aggregate) ?? null
	);
}

// Run immediately before the external call. An approval is judged once, under the policy version it was made under.
// The recheck asks only whether the money is still there to pay and the data is still trustworthy.
export function recheck(s: State, p: Policy, reservation: string, at: string): { ok: true } | { ok: false; reason: Rejection } {
	if (!s.reservations[reservation]) return { ok: false, reason: "unknown_reservation" };
	if (!feedIsFresh(s, p, at)) return { ok: false, reason: "stale_feed" };
	if (Object.keys(s.suspense).length > 0) return { ok: false, reason: "open_suspense" };
	if (s.cleared < committed(s)) return { ok: false, reason: "insufficient_cash" };
	return { ok: true };
}

// Keep the sum of envelopes equal to free cash.
// Shrink unspent authority in policy order and record each cut. Restore cuts, last cut first, before splitting new headroom by weight.
function rebalance(s: State, p: Policy): State {
	const env = { ...s.envelopes };
	const cuts = { ...s.cuts };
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
	return { ...s, envelopes: env, cuts };
}

function moveCeilings(c: State["ceilings"], ids: string[], delta: number): State["ceilings"] {
	const next = structuredClone(c);
	for (const id of ids) next[id].used += delta;
	return next;
}

export function apply(s0: State, p: Policy, e: Event): { state: State; outcome: Outcome } {
	if (s0.seen.includes(e.id)) return { state: s0, outcome: { kind: "duplicate" } };
	const reject = (reason: Rejection) => ({ state: { ...s0, seen: [...s0.seen, e.id] }, outcome: { kind: "rejected", reason } as Outcome });
	let s: State = { ...s0, seen: [...s0.seen, e.id] };

	switch (e.type) {
		case "feed.synced":
			s = { ...s, feedAsOf: e.at };
			break;
		case "treasury.reviewed": {
			// The scheduled review is the only event that lowers the reserve or moves agent limits. B is not
			// reconciled while an item is open in suspense, so the review waits until suspense is empty.
			if (Object.keys(s.suspense).length > 0) return reject("open_suspense");
			s = rebalance({ ...s, reserveShare: shareOf(s.cleared, p) }, p);
			return { state: { ...s, limitBasis: freeCash(s, p) }, outcome: { kind: "applied" } };
		}
		case "ceiling.set": {
			if (!Number.isSafeInteger(e.limit) || e.limit < 0) return reject("invalid_amount");
			// Lowering a limit below what is used blocks new reservations. It never undoes signed ones.
			const used = s.ceilings[e.ceiling]?.used ?? 0;
			s = { ...s, ceilings: { ...s.ceilings, [e.ceiling]: { limit: e.limit, used } } };
			break;
		}
		case "deposit.cleared": {
			if (!isAmount(e.amount)) return reject("invalid_amount");
			const cleared = s.cleared + e.amount;
			s = { ...s, cleared, reserveShare: Math.max(s.reserveShare, shareOf(cleared, p)) };
			break;
		}
		case "debit.unmatched":
			if (!isAmount(e.amount)) return reject("invalid_amount");
			s = { ...s, cleared: s.cleared - e.amount };
			break;
		case "obligation.opened":
			if (!isAmount(e.amount)) return reject("invalid_amount");
			s = { ...s, obligations: { ...s.obligations, [e.obligation]: e.amount } };
			break;
		case "obligation.paid":
		case "obligation.cancelled": {
			if (e.type === "obligation.paid" && !isAmount(e.amount)) return reject("invalid_amount");
			if (!(e.obligation in s.obligations)) return reject("unknown_obligation");
			const { [e.obligation]: _closed, ...rest } = s.obligations;
			s = { ...s, obligations: rest, cleared: s.cleared - (e.type === "obligation.paid" ? e.amount : 0) };
			break;
		}
		case "suspense.opened":
			if (!isAmount(e.amount)) return reject("invalid_amount");
			s = { ...s, suspense: { ...s.suspense, [e.item]: e.amount } };
			break;
		case "suspense.cleared": {
			if (!(e.item in s.suspense)) return reject("unknown_suspense");
			const { [e.item]: _cleared, ...rest } = s.suspense;
			s = { ...s, suspense: rest };
			break;
		}
		case "envelope.moved": {
			if (!isAmount(e.amount) || e.from === e.to) return reject("invalid_amount");
			if (e.approver !== "ceo" && e.approver !== "owner") return reject("invalid_allocator");
			if (s.envelopes[e.from] < e.amount) return reject("category_exhausted");
			s = { ...s, envelopes: { ...s.envelopes, [e.from]: s.envelopes[e.from] - e.amount, [e.to]: s.envelopes[e.to] + e.amount } };
			break;
		}
		case "reservation.requested": {
			if (!isAmount(e.amount)) return reject("invalid_amount");
			if (new Set(e.ceilings).size !== e.ceilings.length) return reject("duplicate_ceiling");
			if (e.reservation in s.reservations) return reject("duplicate_reservation");
			if (!feedIsFresh(s, p, e.at)) return reject("stale_feed");
			if (Object.keys(s.suspense).length > 0) return reject("open_suspense");
			if (s.envelopes[e.category] < e.amount) return reject("category_exhausted");
			if (e.ceilings.some((c) => !(c in s.ceilings))) return reject("unknown_ceiling");
			if (e.ceilings.some((c) => s.ceilings[c].limit - s.ceilings[c].used < e.amount)) return reject("ceiling_exhausted");
			const aggregate = e.amount + relatedSpend(s, p, e.business, e.vendor, e.at);
			if (roleLimits(s, p)[e.approver] < aggregate) return reject("exceeds_approver_limit");
			if (e.approver !== "owner" && agentVelocity(s, p, e.at) + e.amount > p.velocity_cap.max_cents) return reject("velocity_cap");
			const { id: _id, type: _type, reservation, ...r } = e;
			s = {
				...s,
				envelopes: { ...s.envelopes, [e.category]: s.envelopes[e.category] - e.amount },
				reservations: { ...s.reservations, [reservation]: r },
				ceilings: moveCeilings(s.ceilings, e.ceilings, e.amount),
				recentSpend: [
					...s.recentSpend,
					{ reservation, business: e.business, vendor: e.vendor, approver: e.approver, amount: e.amount, at: e.at },
				],
			};
			break;
		}
		case "reservation.settled":
		case "reservation.released": {
			if (e.type === "reservation.settled" && !isAmount(e.amount)) return reject("invalid_amount");
			const r = s.reservations[e.reservation];
			if (!r) return reject("unknown_reservation");
			const actual = e.type === "reservation.settled" ? e.amount : 0;
			const { [e.reservation]: _closed, ...open } = s.reservations;
			// An under-run returns to the category it came from. An overrun draws on it, and rebalance absorbs the rest.
			const back = Math.max(0, s.envelopes[r.category] + (r.amount - actual));
			s = {
				...s,
				cleared: s.cleared - actual,
				reservations: open,
				envelopes: { ...s.envelopes, [r.category]: back },
				ceilings: moveCeilings(s.ceilings, r.ceilings, actual - r.amount),
				recentSpend:
					e.type === "reservation.released"
						? s.recentSpend.filter((x) => x.reservation !== e.reservation)
						: s.recentSpend.map((x) => (x.reservation === e.reservation ? { ...x, amount: actual } : x)),
			};
			break;
		}
	}
	return { state: rebalance(s, p), outcome: { kind: "applied" } };
}

// Every key a policy defines. parsePolicy refuses any other, as control refuses a new version that holds one, so the
// owner never signs a rule that nothing enforces (docs/spec/05-treasury.md#owner-settings).
const limitKeys = { share_of_free_cash_bps: true, max_cents: true };
const POLICY_KEYS: Record<keyof Policy, unknown> = {
	entity: true,
	reserve: { floor_cents: true, share_bps: true },
	free_cash_shares_bps: Object.fromEntries(CATEGORIES.map((c) => [c, true])),
	single_action_limits: { gm: limitKeys, director: limitKeys, ceo: limitKeys },
	shrink_order: true,
	bank_feed_max_age_hours: true,
	related_spend_window_hours: true,
	velocity_cap: { window_hours: true, max_cents: true },
	forecast_horizon_months: true,
	holdbacks: { refund_window_share_bps: true, dispute_share_bps: true, dispute_days: true },
	paid_inference_overage_cents_per_month: true,
};
const unknownKeys = (r: unknown, known: unknown, at: string): string[] =>
	typeof r === "object" && r !== null && !Array.isArray(r)
		? Object.keys(r).flatMap((k) =>
				typeof known === "object" && known !== null && Object.hasOwn(known, k) ? unknownKeys((r as Record<string, unknown>)[k], (known as Record<string, unknown>)[k], `${at}${k}.`) : [`${at}${k}`],
			)
		: [];

// Parse an owner-signed policy at the boundary. Every rule here protects an invariant the vectors rely on.
export function parsePolicy(raw: unknown): { ok: true; policy: Policy } | { ok: false; errors: string[] } {
	const p = raw as Policy;
	const errors: string[] = unknownKeys(raw, POLICY_KEYS, "").map((k) => `${k} is not a policy key`);
	const nat = (path: string, v: unknown) => {
		if (!Number.isInteger(v) || (v as number) < 0) errors.push(`${path} must be a nonnegative integer`);
	};
	const bps = (path: string, v: unknown) => {
		nat(path, v);
		if ((v as number) > 10_000) errors.push(`${path} must be at most 10000 basis points`);
	};
	const positive = (path: string, v: unknown) => {
		if (!Number.isInteger(v) || (v as number) <= 0) errors.push(`${path} must be a positive integer`);
	};
	if (typeof p?.entity !== "string" || p.entity === "") errors.push("entity must name the legal entity");
	nat("reserve.floor_cents", p?.reserve?.floor_cents);
	bps("reserve.share_bps", p?.reserve?.share_bps);
	for (const c of CATEGORIES) bps(`free_cash_shares_bps.${c}`, p?.free_cash_shares_bps?.[c]);
	if (sum(CATEGORIES.map((c) => p?.free_cash_shares_bps?.[c] ?? 0)) !== 10_000) errors.push("free_cash_shares_bps must sum to 10000");
	const order = p?.shrink_order ?? [];
	if (order.length !== CATEGORIES.length || !CATEGORIES.every((c) => order.includes(c)))
		errors.push("shrink_order must list each category exactly once");
	const roles: AgentApprover[] = ["gm", "director", "ceo"];
	for (const r of roles) {
		bps(`single_action_limits.${r}.share_of_free_cash_bps`, p?.single_action_limits?.[r]?.share_of_free_cash_bps);
		nat(`single_action_limits.${r}.max_cents`, p?.single_action_limits?.[r]?.max_cents);
	}
	for (let i = 1; i < roles.length; i++) {
		const lo = p?.single_action_limits?.[roles[i - 1]];
		const hi = p?.single_action_limits?.[roles[i]];
		if (lo && hi && (lo.share_of_free_cash_bps > hi.share_of_free_cash_bps || lo.max_cents > hi.max_cents))
			errors.push(`single_action_limits.${roles[i - 1]} must not exceed single_action_limits.${roles[i]}`);
	}
	positive("bank_feed_max_age_hours", p?.bank_feed_max_age_hours);
	positive("related_spend_window_hours", p?.related_spend_window_hours);
	positive("velocity_cap.window_hours", p?.velocity_cap?.window_hours);
	nat("velocity_cap.max_cents", p?.velocity_cap?.max_cents);
	positive("forecast_horizon_months", p?.forecast_horizon_months);
	bps("holdbacks.refund_window_share_bps", p?.holdbacks?.refund_window_share_bps);
	bps("holdbacks.dispute_share_bps", p?.holdbacks?.dispute_share_bps);
	positive("holdbacks.dispute_days", p?.holdbacks?.dispute_days);
	nat("paid_inference_overage_cents_per_month", p?.paid_inference_overage_cents_per_month);
	return errors.length ? { ok: false, errors } : { ok: true, policy: p };
}

// Invariants every implementation must hold after every event.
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
