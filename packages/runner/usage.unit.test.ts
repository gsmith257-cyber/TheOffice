// Build plan PR-12's Unit items on plan usage, and the test of gate G-56: the routing rule in usage.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Account, type AccountId, applySignal, offPeakFrom, place, type PlanUsagePolicy, type Priority, usedBps, weekStart } from "./usage.ts";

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
	// P3 waits for the late part of the week first (PR-12b), and then past the threshold as P2 does.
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
	const paused = applySignal(account("claude-a", 1, 4000), { kind: "limit_reached", resets_at: reset });
	assert.deepEqual(paused.state, { kind: "paused", until: reset });
	const accounts = [paused, account("claude-b", 2, 1000)];
	assert.deepEqual(place(accounts, work("P0"), policy, NOW), { kind: "run", account: "claude-b" });
	assert.deepEqual(place([paused], work("P0"), policy, NOW), { kind: "queue", reason: "no_account" });
	assert.deepEqual(place([paused], work("P2"), policy, reset), { kind: "run", account: "claude-a" });
});

test("a warned or suspended account leaves routing for good, and a usage report past its week's reset counts as zero", () => {
	for (const kind of ["warned", "suspended"] as const) {
		const gone = applySignal(account("claude-a", 1, 0), { kind });
		assert.deepEqual(gone.state, { kind: "removed", reason: kind });
		assert.deepEqual(place([gone], work("P0"), policy, NOW + 30 * 86_400_000), { kind: "queue", reason: "no_account" });
		// A later limit signal does not bring it back.
		assert.deepEqual(applySignal(gone, { kind: "limit_reached", resets_at: NOW }).state, gone.state);
	}
	const reported = applySignal(account("claude-a", 1, 0), { kind: "usage", used_bps: 8100, week_resets_at: WEEK });
	assert.equal(usedBps(reported, NOW), 8100);
	assert.equal(usedBps(reported, WEEK), 0);
	// The ledger's own count wins when the tool reports less than the runs it has recorded.
	assert.equal(usedBps({ ...reported, agent_bps: 9000 }, NOW), 9000);
});

// PR-12b fix round 2, nit N3: no provider week is longer than seven days, so a report whose reset is further ahead
// names no week the scheduler knows. P3 work waits on the account as on one with no report; its usage still counts.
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
