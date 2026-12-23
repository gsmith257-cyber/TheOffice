// The plan-usage ledger per account and the rule that places new work on an account, per docs/spec/06-agents-and-
// models.md#how-runs-are-paid-for and gate G-56. Pure: the runner loads the accounts from plan_account and
// plan_usage (ledger.ts) and writes what this decides.
//
// Usage is in basis points of an account's weekly limit. Two numbers count:
//   used   the account's whole week: the larger of what the tool last reported for the account, which includes the
//          owner's builder sessions, plus the agent runs that report may not cover (since_report: those running when
//          it came or started since), and what the ledger holds for agent runs (recorded, or estimated while running).
//   agent  the agents' own share: what the ledger holds for agent runs alone.
// A placement checks both: used + estimate against the priority class's threshold, and agent + estimate against the
// agents' share, which is the limit minus plan_usage.builder_reserve_bps, minus p0_reserved_bps for all but P0. P0 and
// P1 work stops at plan_usage.p0_p1_only_at_bps, short of the limit, since an estimate can fall short of what a run
// uses.
//
// P3 work runs late in each account's week, as docs/spec/14-operating-loop.md#scheduling-and-usage says: only once
// plan_usage.p3_after_week_bps of the week has passed. The week is the provider's: it ends at the week_resets_at the
// tool last reported, an instant, and starts seven days before. An account with no current report, or whose report
// names a reset more than seven days ahead, has no known week, so P3 work waits on it.
//
// An account an API key pays for has no provider's week. Its limit is money: the owner's cap for the month, of which one
// calendar week may use 12/52, so every share above keeps its meaning. A run counts there with its ceiling, the most it
// may cost, until its cost is known. Such a run also needs its whole ceiling left in the month's cap. Nobody else uses
// the key, so no builder reserve is kept on it (docs/spec/05-treasury.md#paid-inference).

export type Tool = "claude-code" | "codex";
export type Priority = "P0" | "P1" | "P2" | "P3";
export type AccountId = string & { readonly __account: true };
export type PlanUsagePolicy = { switch_at_bps: number; p0_p1_only_at_bps: number; builder_reserve_bps: number; p3_after_week_bps: number; p0_reserved_bps: number };

export type AccountState =
	| { kind: "active" }
	// A limit-reached signal: no work until the reset the tool named.
	| { kind: "paused"; until: number }
	// A warning or a suspension from the provider: out of routing until the owner acts (ADR 0004).
	| { kind: "removed"; reason: "warned" | "suspended" };
// Why the provider turned a session away: its account has no credit, or it refused the login or the key.
export type Trouble = "no_credit" | "sign_in_refused";

export type Account = {
	id: AccountId;
	tool: Tool;
	// Routing order: new work stays on the first account with room, so each account is "current" until it passes the
	// switch threshold.
	order: number;
	state: AccountState;
	reported: { used_bps: number; week_resets_at: number } | null;
	// What the ledger holds for agent runs that were still running when the tool reported, or started since: the report
	// may not include them yet.
	since_report_bps: number;
	agent_bps: number;
	// Only on an account an API key pays for, in millionths of a dollar: what one week may cost, and what the month's cap
	// has left once every run that started this month counts.
	cash?: { week: number; left: number };
	trouble?: Trouble;
};

// `ceiling` is the most the run may cost on this tool, in millionths of a dollar, where an API key would pay for it.
export type Work = { priority: Priority; estimate_bps: number; tool: Tool; ceiling?: number };
export type Placement = { kind: "run"; account: AccountId } | { kind: "queue"; reason: "no_account" | "past_switch" | "no_room" | "off_peak" | "no_budget" };

// What a tool reports about an account, parsed from its stream by the CLI adapters (launch.ts).
export type Signal =
	| { kind: "usage"; used_bps: number; week_resets_at: number }
	| { kind: "limit_reached"; resets_at: number }
	| { kind: "warned" }
	| { kind: "suspended" }
	| { kind: "refused"; why: Trouble };

const LIMIT = 10_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
// How long an account the provider turned away rests before the next run tries it.
const RETRY_MS = 3_600_000;

// What a cost is of a week's money, in basis points, rounded up. More than the week holds is the whole week.
export const shareOf = (micros: number, week: number): number => (micros < week ? Math.ceil((micros * LIMIT) / week) : LIMIT);
// What a run takes of the account's week: its estimate on a plan, and its ceiling where a key pays.
export const takes = (a: Account, w: Pick<Work, "estimate_bps" | "ceiling">): number => (a.cash ? shareOf(w.ceiling ?? Infinity, a.cash.week) : w.estimate_bps);

// When the account's current week began: seven days before the reset its last report names, or null while no report
// says when that week ends. A reset more than seven days ahead names no week a provider has, so it is no week either:
// the ledger counts the account's runs of the last seven days, as with no report (ledger.ts), and the reported usage
// still counts (usedBps).
export function weekStart(a: Account, now: number): number | null {
	// A key's week is the calendar's, from Monday 00:00 UTC. The epoch's first day was a Thursday.
	if (a.cash) return now - ((now + 3 * DAY_MS) % WEEK_MS);
	const resets = a.reported?.week_resets_at;
	return resets !== undefined && resets > now && resets <= now + WEEK_MS ? resets - WEEK_MS : null;
}

// When that week ends, or null with no known week.
export const weekEnds = (a: Account, now: number): number | null => {
	const start = weekStart(a, now);
	return start === null ? null : start + WEEK_MS;
};

// When P3 work may start on the account: the late part of its current week, or never while it has no known week.
export function offPeakFrom(a: Account, p: Pick<PlanUsagePolicy, "p3_after_week_bps">, now: number): number | null {
	const start = weekStart(a, now);
	return start === null ? null : start + Math.ceil((p.p3_after_week_bps * WEEK_MS) / LIMIT);
}

export function usedBps(a: Account, now: number): number {
	const reported = a.reported && a.reported.week_resets_at > now ? a.reported.used_bps + a.since_report_bps : 0;
	return Math.max(reported, a.agent_bps);
}

// What new work may still take of the account's week before it passes `at`, and of its month's cap where a key pays.
export const roomBps = (a: Account, at: number, now: number): number =>
	Math.max(0, Math.min(at - usedBps(a, now), a.cash ? (a.cash.week ? Math.floor((a.cash.left * LIMIT) / a.cash.week) : 0) : LIMIT));

const routable = (a: Account, now: number) => a.state.kind === "active" || (a.state.kind === "paused" && a.state.until <= now);

export function place(accounts: readonly Account[], w: Work, p: PlanUsagePolicy, now: number): Placement {
	const routed = accounts.filter((a) => a.tool === w.tool && routable(a, now)).sort((x, y) => x.order - y.order);
	if (!routed.length) return { kind: "queue", reason: "no_account" };
	const funded = routed.filter((a) => a.cash?.week !== 0);
	if (!funded.length) return { kind: "queue", reason: "no_budget" };
	const eligible = w.priority === "P3" ? funded.filter((a) => (offPeakFrom(a, p, now) ?? Infinity) <= now) : funded;
	if (!eligible.length) return { kind: "queue", reason: "off_peak" };
	const share = (a: Account) => LIMIT - (a.cash ? 0 : p.builder_reserve_bps) - (w.priority === "P0" ? 0 : p.p0_reserved_bps);
	const fits = (a: Account, cap: number) =>
		usedBps(a, now) + takes(a, w) <= cap && a.agent_bps + takes(a, w) <= share(a) && (!a.cash || (w.ceiling ?? Infinity) <= a.cash.left);
	const current = eligible.find((a) => fits(a, p.switch_at_bps));
	if (current) return { kind: "run", account: current.id };
	if (w.priority === "P2" || w.priority === "P3") return { kind: "queue", reason: "past_switch" };
	const roomiest = eligible.filter((a) => fits(a, p.p0_p1_only_at_bps)).sort((x, y) => usedBps(x, now) - usedBps(y, now))[0];
	return roomiest ? { kind: "run", account: roomiest.id } : { kind: "queue", reason: "no_room" };
}

export function applySignal(a: Account, s: Signal, now: number): Account {
	if (a.state.kind === "removed") return a;
	switch (s.kind) {
		case "usage":
			return { ...a, reported: { used_bps: s.used_bps, week_resets_at: s.week_resets_at } };
		case "limit_reached":
			return { ...a, state: { kind: "paused", until: Math.max(s.resets_at, a.state.kind === "paused" ? a.state.until : 0) } };
		case "warned":
		case "suspended":
			return { ...a, state: { kind: "removed", reason: s.kind } };
		case "refused":
			return { ...a, trouble: s.why, state: { kind: "paused", until: Math.max(now + RETRY_MS, a.state.kind === "paused" ? a.state.until : 0) } };
	}
}
