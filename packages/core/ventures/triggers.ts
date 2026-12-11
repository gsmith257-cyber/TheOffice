// The automatic `watch` trigger, gate G-42 (docs/spec/10-research-and-ventures.md#sufficiently-sampled-windows). Pure:
// control reads the orders, the ledger and the payment feed's last sync, and records each verdict.

// The operating policy's `ventures` section (spec/policy/operating.launch.json).
export type VenturePolicy = {
	payment_feed_max_age_hours: number;
	window: { min_days: number; max_days: number; min_orders: number };
	watch_after_windows: number;
	refund_trigger_min_orders: number;
	refund_rate_max_bps: number;
	contribution_target_cents: number;
	// G-18's downside and concentration limits are the owner's values, and no policy holds them yet. Without them, and
	// with them until records give what they bound, mayProposeOwnerCapital refuses every proposal (capital.ts).
	owner_capital: { min_customers: number; min_days: number; min_orders: number; downside_limit_cents?: number; concentration_limit_bps?: number };
};

const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

// The payment feed as of its last completed sync. Only a fresh one lets a trigger be judged: a stale or missing feed
// is a data incident, not a drop in sales. A feed exactly the maximum age old is still fresh.
export type Feed = { kind: "fresh"; as_of: string } | { kind: "stale"; as_of: string; age_hours: number } | { kind: "missing" };
export function parseFeed(lastSync: string | null, now: string, maxAgeHours: number): Feed {
	if (lastSync === null) return { kind: "missing" };
	const age = Date.parse(now) - Date.parse(lastSync);
	return age <= maxAgeHours * HOUR_MS ? { kind: "fresh", as_of: lastSync } : { kind: "stale", as_of: lastSync, age_hours: Math.floor(age / HOUR_MS) };
}

// A window's bounds: [start, end). A window closes at the later of its minimum days and its minimum-th order, and at
// its maximum days whatever it holds. The last one is open until then.
export type Bounds = { start: string; end: string; closed: boolean };
export function cutWindows(orderTimes: readonly string[], from: string, now: string, p: VenturePolicy["window"]): Bounds[] {
	const orders = orderTimes.map(Date.parse).sort((a, b) => a - b);
	const end = Date.parse(now);
	const out: Bounds[] = [];
	let start = Date.parse(from);
	for (;;) {
		const inside = orders.filter((t) => t >= start);
		const nth = inside.length >= p.min_orders ? inside[p.min_orders - 1]! + 1 : Number.POSITIVE_INFINITY;
		const close = Math.min(Math.max(start + p.min_days * DAY_MS, nth), start + p.max_days * DAY_MS);
		if (close > end) {
			out.push({ start: iso(start), end: iso(end), closed: false });
			return out;
		}
		out.push({ start: iso(start), end: iso(close), closed: true });
		start = close;
	}
}

// A window with what control counted in it: paid orders, those refunded, the ledger's contribution and the material
// operational misses.
export type Window = Bounds & { orders: number; refunded_orders: number; contribution_cents: number; misses: number };

export type Verdict =
	| { verdict: "data_incident"; reason: "stale_feed" | "missing_feed" }
	| { verdict: "watch"; reason: "operational_miss" | "refund_rate" | "contribution" }
	| { verdict: "low_volume"; reason: "unsampled_window" }
	| { verdict: "none"; reason: null };

const sampled = (w: Window, p: VenturePolicy) => w.orders >= p.window.min_orders;
const refundRateHigh = (w: Window, p: VenturePolicy) => w.orders >= p.refund_trigger_min_orders && w.refunded_orders * 10_000 > p.refund_rate_max_bps * w.orders;
const belowTarget = (w: Window, p: VenturePolicy) => w.contribution_cents < p.contribution_target_cents;

// A closed, sufficiently sampled window at or above the contribution target, under the refund threshold, with no miss.
export const inBand = (w: Window, p: VenturePolicy): boolean => w.closed && sampled(w, p) && !belowTarget(w, p) && !refundRateHigh(w, p) && w.misses === 0;

export function evaluateVentureTriggers(windows: readonly Window[], feed: Feed, p: VenturePolicy): Verdict {
	if (feed.kind !== "fresh") return { verdict: "data_incident", reason: feed.kind === "stale" ? "stale_feed" : "missing_feed" };
	const closed = windows.filter((w) => w.closed);
	const last = closed.at(-1);
	const open = windows.find((w) => !w.closed);
	if ((last?.misses ?? 0) > 0 || (open?.misses ?? 0) > 0) return { verdict: "watch", reason: "operational_miss" };
	if (last && refundRateHigh(last, p)) return { verdict: "watch", reason: "refund_rate" };
	const run = closed.slice(-p.watch_after_windows);
	if (run.length === p.watch_after_windows && run.every((w) => sampled(w, p) && belowTarget(w, p))) return { verdict: "watch", reason: "contribution" };
	if (last && !sampled(last, p)) return { verdict: "low_volume", reason: "unsampled_window" };
	return { verdict: "none", reason: null };
}
