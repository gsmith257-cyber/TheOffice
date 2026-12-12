// The plan-usage ledger per account and the rule that places new work on an account, per docs/spec/06-agents-and-
// models.md#runtime-runs-on-plan-usage and gate G-56. Pure: the runner loads the accounts from plan_account and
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
};

export type Work = { priority: Priority; estimate_bps: number; tool: Tool };
export type Placement = { kind: "run"; account: AccountId } | { kind: "queue"; reason: "no_account" | "past_switch" | "no_room" | "off_peak" };

// What a tool reports about an account, parsed from its stream by the CLI adapters (launch.ts).
export type Signal =
	| { kind: "usage"; used_bps: number; week_resets_at: number }
	| { kind: "limit_reached"; resets_at: number }
	| { kind: "warned" }
	| { kind: "suspended" };

const LIMIT = 10_000;
const WEEK_MS = 7 * 86_400_000;

// When the account's current week began: seven days before the reset its last report names, or null while no report
// says when that week ends. A reset more than seven days ahead names no week a provider has, so it is no week either:
// the ledger counts the account's runs of the last seven days, as with no report (ledger.ts), and the reported usage
// still counts (usedBps).
export function weekStart(a: Account, now: number): number | null {
	const resets = a.reported?.week_resets_at;
	return resets !== undefined && resets > now && resets <= now + WEEK_MS ? resets - WEEK_MS : null;
}

// When P3 work may start on the account: the late part of its current week, or never while it has no known week.
export function offPeakFrom(a: Account, p: Pick<PlanUsagePolicy, "p3_after_week_bps">, now: number): number | null {
	const start = weekStart(a, now);
	return start === null ? null : start + Math.ceil((p.p3_after_week_bps * WEEK_MS) / LIMIT);
}

export function usedBps(a: Account, now: number): number {
	const reported = a.reported && a.reported.week_resets_at > now ? a.reported.used_bps + a.since_report_bps : 0;
	return Math.max(reported, a.agent_bps);
}

const routable = (a: Account, now: number) => a.state.kind === "active" || (a.state.kind === "paused" && a.state.until <= now);

export function place(accounts: readonly Account[], w: Work, p: PlanUsagePolicy, now: number): Placement {
	const routed = accounts.filter((a) => a.tool === w.tool && routable(a, now)).sort((x, y) => x.order - y.order);
	if (!routed.length) return { kind: "queue", reason: "no_account" };
	const eligible = w.priority === "P3" ? routed.filter((a) => (offPeakFrom(a, p, now) ?? Infinity) <= now) : routed;
	if (!eligible.length) return { kind: "queue", reason: "off_peak" };
	const share = LIMIT - p.builder_reserve_bps - (w.priority === "P0" ? 0 : p.p0_reserved_bps);
	const fits = (a: Account, cap: number) => usedBps(a, now) + w.estimate_bps <= cap && a.agent_bps + w.estimate_bps <= share;
	const current = eligible.find((a) => fits(a, p.switch_at_bps));
	if (current) return { kind: "run", account: current.id };
	if (w.priority === "P2" || w.priority === "P3") return { kind: "queue", reason: "past_switch" };
	const roomiest = eligible.filter((a) => fits(a, p.p0_p1_only_at_bps)).sort((x, y) => usedBps(x, now) - usedBps(y, now))[0];
	return roomiest ? { kind: "run", account: roomiest.id } : { kind: "queue", reason: "no_room" };
}

export function applySignal(a: Account, s: Signal): Account {
	if (a.state.kind === "removed") return a;
	switch (s.kind) {
		case "usage":
			return { ...a, reported: { used_bps: s.used_bps, week_resets_at: s.week_resets_at } };
		case "limit_reached":
			return { ...a, state: { kind: "paused", until: Math.max(s.resets_at, a.state.kind === "paused" ? a.state.until : 0) } };
		case "warned":
		case "suspended":
			return { ...a, state: { kind: "removed", reason: s.kind } };
	}
}
