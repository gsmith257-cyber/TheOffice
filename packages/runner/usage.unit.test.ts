// Plan usage, and the test of gate G-56: the routing rule in usage.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Account, type AccountId, applySignal, offPeakFrom, place, type PlanUsagePolicy, type Priority, roomBps, shareOf, takes, usedBps, weekEnds, weekStart } from "./usage.ts";

const policy: PlanUsagePolicy = (() => {
	const p = JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
	return { ...p.plan_usage, p0_reserved_bps: p.p0_reserved_bps };
})();
const NOW = Date.parse("2026-12-07T12:00:00Z");
const WEEK = NOW + 3 * 86_400_000;

const account = (id: string, order: number, used: number, extra: Partial<Account> = {}): Account => ({
	id: id as AccountId,
	tool: "claude-code",
	order,
	state: { kind: "active" },
	reported: { used_bps: used, week_resets_at: WEEK },
	since_report_bps: 0,
	agent_bps: 0,
	...extra,
});
const work = (priority: Priority, estimate_bps = 50) => ({ priority, estimate_bps, tool: "claude-code" as const });

test("new work stays on the current account below the switch threshold, and moves to the next once it passes 80%", () => {
	assert.equal(policy.switch_at_bps, 8000);
	const below = [account("claude-a", 1, 7900), account("claude-b", 2, 1000)];
	assert.deepEqual(place(below, work("P2"), policy, NOW), { kind: "run", account: "claude-a" });
	const past = [account("claude-a", 1, 8001), account("claude-b", 2, 1000)];
	assert.deepEqual(place(past, work("P2"), policy, NOW), { kind: "run", account: "claude-b" });
	// Work never pushes the current account past the threshold either: an estimate that would cross it moves on.
	const edge = [account("claude-a", 1, 7990), account("claude-b", 2, 1000)];
	assert.deepEqual(place(edge, work("P1", 20), policy, NOW), { kind: "run", account: "claude-b" });
});

test("with every account past the switch threshold, P2 and P3 work queues, and P0 and P1 work runs (G-56)", () => {
	const all = [account("claude-a", 1, 8500), account("claude-b", 2, 8200), account("chatgpt", 3, 9000, { tool: "codex" })];
	assert.deepEqual(place(all, work("P2"), policy, NOW), { kind: "queue", reason: "past_switch" });
	// P3 waits for the late part of the week first, and then past the threshold as P2 does.
	assert.deepEqual(place(all, work("P3"), policy, NOW), { kind: "queue", reason: "off_peak" });
	assert.deepEqual(place(all, work("P3"), policy, WEEK - 3_600_000), { kind: "queue", reason: "past_switch" });
	// P0 and P1 run on the account with the most room.
	assert.deepEqual(place(all, work("P0"), policy, NOW), { kind: "run", account: "claude-b" });
	assert.deepEqual(place(all, work("P1"), policy, NOW), { kind: "run", account: "claude-b" });
	// P0 and P1 both stop at plan_usage.p0_p1_only_at_bps, 95%, so no estimate takes an account to its limit.
	assert.equal(policy.p0_p1_only_at_bps, 9500);
	const late = [account("claude-a", 1, 9600), account("claude-b", 2, 9950)];
	for (const p of ["P0", "P1"] as const) assert.deepEqual(place(late, work(p), policy, NOW), { kind: "queue", reason: "no_room" }, p);
	const near = [account("claude-a", 1, 9440)];
	assert.deepEqual(place(near, work("P0", 60), policy, NOW), { kind: "run", account: "claude-a" });
	assert.deepEqual(place(near, work("P0", 61), policy, NOW), { kind: "queue", reason: "no_room" });
});

test("runs the tool's last report may not cover count on top of it, so placements between two reports add up (G-56)", () => {
	const reported = account("claude-a", 1, 7950, { since_report_bps: 40 });
	assert.equal(usedBps(reported, NOW), 7990);
	assert.deepEqual(place([reported, account("claude-b", 2, 1000)], work("P2", 20), policy, NOW), { kind: "run", account: "claude-b" });
	// A report from a week that has ended counts as nothing, its runs included; the ledger's own count stands.
	assert.equal(usedBps({ ...reported, agent_bps: 120 }, WEEK), 120);
});

test("agents keep off the builder reserve, and only P0 uses p0_reserved_bps of the agents' share", () => {
	const share = 10_000 - policy.builder_reserve_bps;
	const a = [account("claude-a", 1, 0, { agent_bps: share - policy.p0_reserved_bps - 10 })];
	assert.deepEqual(place(a, work("P1", 50), policy, NOW), { kind: "queue", reason: "no_room" });
	assert.deepEqual(place(a, work("P0", 50), policy, NOW), { kind: "run", account: "claude-a" });
	const full = [account("claude-a", 1, 0, { agent_bps: share - 10 })];
	assert.deepEqual(place(full, work("P0", 50), policy, NOW), { kind: "queue", reason: "no_room" });
});

test("a limit-reached signal pauses the account until its reset, then it routes again", () => {
	const reset = NOW + 5 * 3_600_000;
	const paused = applySignal(account("claude-a", 1, 4000), { kind: "limit_reached", resets_at: reset }, NOW);
	assert.deepEqual(paused.state, { kind: "paused", until: reset });
	const accounts = [paused, account("claude-b", 2, 1000)];
	assert.deepEqual(place(accounts, work("P0"), policy, NOW), { kind: "run", account: "claude-b" });
	assert.deepEqual(place([paused], work("P0"), policy, NOW), { kind: "queue", reason: "no_account" });
	assert.deepEqual(place([paused], work("P2"), policy, reset), { kind: "run", account: "claude-a" });
});

test("a warned or suspended account leaves routing for good, and a usage report past its week's reset counts as zero", () => {
	for (const kind of ["warned", "suspended"] as const) {
		const gone = applySignal(account("claude-a", 1, 0), { kind }, NOW);
		assert.deepEqual(gone.state, { kind: "removed", reason: kind });
		assert.deepEqual(place([gone], work("P0"), policy, NOW + 30 * 86_400_000), { kind: "queue", reason: "no_account" });
		// A later limit signal does not bring it back.
		assert.deepEqual(applySignal(gone, { kind: "limit_reached", resets_at: NOW }, NOW).state, gone.state);
	}
	const reported = applySignal(account("claude-a", 1, 0), { kind: "usage", used_bps: 8100, week_resets_at: WEEK }, NOW);
	assert.equal(usedBps(reported, NOW), 8100);
	assert.equal(usedBps(reported, WEEK), 0);
	// The ledger's own count wins when the tool reports less than the runs it has recorded.
	assert.equal(usedBps({ ...reported, agent_bps: 9000 }, NOW), 9000);
});

// No provider week is longer than seven days, so a report whose reset is further ahead names no week the scheduler
// knows. P3 work waits on the account as on one with no report; its usage still counts.
test("a report whose reset is more than seven days ahead gives the account no week, so P3 work waits on it", () => {
	const DAY = 86_400_000;
	const at = (resets: number) => account("claude-a", 1, 1000, { reported: { used_bps: 1000, week_resets_at: resets } });
	// A reset a whole week ahead is a week that starts now; P3 work waits for its late part, as on any account.
	assert.equal(weekStart(at(NOW + 7 * DAY), NOW), NOW);
	assert.equal(policy.p3_after_week_bps, 7000);
	assert.equal(offPeakFrom(at(NOW + 7 * DAY), policy, NOW), NOW + (7 * 7 * DAY) / 10);
	// One millisecond further, the account has no week. P3 work waits on it, as it would on the week that reset implies,
	// which starts after now; what the week rule changes is the watchdog's early check (control/loop).
	const far = at(NOW + 7 * DAY + 1);
	assert.equal(weekStart(far, NOW), null);
	assert.equal(offPeakFrom(far, policy, NOW), null);
	assert.deepEqual(place([far], work("P3"), policy, NOW), { kind: "queue", reason: "off_peak" });
	assert.equal(usedBps(far, NOW), 1000);
	assert.deepEqual(place([far], work("P2"), policy, NOW), { kind: "run", account: "claude-a" });
});

test("work for one tool never lands on an account of the other", () => {
	const accounts = [account("chatgpt", 1, 0, { tool: "codex" }), account("claude-a", 2, 0)];
	assert.deepEqual(place(accounts, work("P2"), policy, NOW), { kind: "run", account: "claude-a" });
	assert.deepEqual(place(accounts, { ...work("P2"), tool: "codex" }, policy, NOW), { kind: "run", account: "chatgpt" });
});

// An account an API key pays for: `week` and `left` in dollars.
// What a planner reads: room before the switch, which on a key ends with the month's cap too.
test("Unit: an account's room is what its week has before the switch, and on a key no more than its month's cap has left", () => {
	assert.equal(roomBps(account("claude-a", 1, 3_000), 8_000, NOW), 5_000);
	assert.equal(roomBps(account("claude-a", 1, 9_000), 8_000, NOW), 0);
	assert.equal(roomBps(key(100, 400), 8_000, NOW), 8_000);
	assert.equal(roomBps(key(100, 25), 8_000, NOW), 2_500);
	assert.equal(roomBps(key(100, -5), 8_000, NOW), 0);
	assert.equal(roomBps(key(0, 0), 8_000, NOW), 0);
	assert.equal(new Date(weekEnds(key(100, 100), NOW)!).getUTCDay(), 1);
});
const key = (week: number, left: number, extra: Partial<Account> = {}): Account => ({ ...account("key-a", 1, 0), reported: null, cash: { week: week * 1_000_000, left: left * 1_000_000 }, ...extra });
const costs = (priority: Priority, dollars: number) => ({ ...work(priority), ceiling: dollars * 1_000_000 });

test("a run on an API key takes its ceiling's share of the week's money, and none starts past the week's shares or the month's cap", () => {
	// $100 a week: a run that may cost $1 takes 1% of it, whatever it was estimated to take of a plan.
	assert.equal(takes(key(100, 400), costs("P2", 1)), 100);
	assert.equal(takes(account("claude-a", 1, 0), costs("P2", 1)), 50);
	assert.equal(shareOf(1, 100_000_000), 1, "a share rounds up");
	const at = (agent_bps: number, left = 400) => [key(100, left, { agent_bps })];
	assert.deepEqual(place(at(0), costs("P2", 1), policy, NOW), { kind: "run", account: "key-a" });
	// The switch threshold and P0's share hold as on a plan. Nobody else uses the key, so no builder reserve is kept.
	assert.deepEqual(place(at(7900), costs("P2", 1), policy, NOW), { kind: "run", account: "key-a" });
	assert.deepEqual(place(at(7901), costs("P2", 1), policy, NOW), { kind: "queue", reason: "past_switch" });
	const p1 = 10_000 - policy.p0_reserved_bps;
	assert.deepEqual(place(at(Math.min(p1, policy.p0_p1_only_at_bps) - 99), costs("P1", 1), policy, NOW), { kind: "queue", reason: "no_room" });
	assert.deepEqual(place(at(policy.p0_p1_only_at_bps - 100), costs("P0", 1), policy, NOW), { kind: "run", account: "key-a" });
	// The month's cap has less left than the run may cost.
	assert.deepEqual(place(at(0, 1), costs("P0", 1), policy, NOW), { kind: "run", account: "key-a" });
	assert.deepEqual(place(at(0, 0.99), costs("P0", 1), policy, NOW), { kind: "queue", reason: "no_room" });
	// A run whose ceiling nobody worked out starts on no key.
	assert.deepEqual(place(at(0), work("P0"), policy, NOW), { kind: "queue", reason: "no_room" });
});

test("with no money held for it, an API key takes no run, and a plan login beside it still does", () => {
	assert.deepEqual(place([key(0, 0)], costs("P0", 1), policy, NOW), { kind: "queue", reason: "no_budget" });
	assert.deepEqual(place([key(0, 0), account("claude-b", 2, 1000)], costs("P2", 1), policy, NOW), { kind: "run", account: "claude-b" });
});

test("an API key's week is the calendar's, from Monday in UTC, so P3 work runs late in it", () => {
	const monday = Date.parse("2026-12-07T00:00:00Z");
	for (const at of [monday, NOW, monday + 7 * 86_400_000 - 1]) assert.equal(weekStart(key(100, 400), at), monday);
	const from = offPeakFrom(key(100, 400), policy, NOW)!;
	assert.equal(from, monday + (policy.p3_after_week_bps * 7 * 86_400_000) / 10_000);
	assert.deepEqual(place([key(100, 400)], costs("P3", 1), policy, from - 1), { kind: "queue", reason: "off_peak" });
	assert.deepEqual(place([key(100, 400)], costs("P3", 1), policy, from), { kind: "run", account: "key-a" });
});

test("an account the provider turned away rests an hour and says why, and never longer than a limit it already had", () => {
	const broke = applySignal(key(100, 400), { kind: "refused", why: "no_credit" }, NOW);
	assert.deepEqual([broke.trouble, broke.state], ["no_credit", { kind: "paused", until: NOW + 3_600_000 }]);
	assert.deepEqual(place([broke], costs("P0", 1), policy, NOW + 3_599_999), { kind: "queue", reason: "no_account" });
	assert.deepEqual(place([broke], costs("P0", 1), policy, NOW + 3_600_000), { kind: "run", account: "key-a" });
	const limited = applySignal(account("claude-a", 1, 0), { kind: "limit_reached", resets_at: NOW + 5 * 3_600_000 }, NOW);
	assert.deepEqual(applySignal(limited, { kind: "refused", why: "sign_in_refused" }, NOW).state, limited.state);
});
