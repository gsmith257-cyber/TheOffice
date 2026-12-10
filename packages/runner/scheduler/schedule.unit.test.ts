// Build plan PR-12b's Result and its first Unit item: the scheduler's queue in priority classes, P0 work while every
// account is past its switch threshold (G-56), and P3 work late in each account's week.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Account, type AccountId, type PlanUsagePolicy, type Priority } from "../usage.ts";
import { type Decision, type Item, schedule } from "./schedule.ts";

const policy: PlanUsagePolicy = (() => {
	const p = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
	return { ...p.plan_usage, p0_reserved_bps: p.p0_reserved_bps };
})();
const H = 3_600_000;
const DAY = 24 * H;
const WEEK = 7 * DAY;
const MON = Date.parse("2026-12-07T00:00:00Z");

const account = (id: string, order: number, used: number, resets: number, extra: Partial<Account> = {}): Account => ({
	id: id as AccountId,
	tool: "claude-code",
	order,
	state: { kind: "active" },
	reported: { used_bps: used, week_resets_at: resets },
	since_report_bps: 0,
	agent_bps: 0,
	...extra,
});
const item = (task: string, priority: Priority, deadline: number, estimate_bps = 50): Item => ({ task, priority, deadline, estimate_bps, tools: ["claude-code"] });
const runs = (ds: readonly Decision[]) => ds.filter((d) => d.kind === "run").map((d) => d.task);

test("the queue runs by class, then by earliest deadline, whatever order it arrives in", () => {
	const accounts = [account("claude-1", 1, 1000, MON + WEEK)];
	const queue = [item("p3", "P3", MON + 1 * H), item("p2-late", "P2", MON + 9 * H), item("p1", "P1", MON + 8 * H), item("p2-early", "P2", MON + 2 * H), item("p0", "P0", MON + 30 * H)];
	const now = MON + 6 * DAY;
	assert.deepEqual(
		schedule(queue, accounts, policy, now).map((d) => d.task),
		["p0", "p1", "p2-early", "p2-late", "p3"],
	);
});

test("P0 work runs while every account is past its switch threshold, and takes the room ahead of P1 (G-56)", () => {
	// Both accounts past 80%. claude-2 has room for one more run of 50 under 95%, claude-1 none.
	const accounts = [account("claude-1", 1, 9480, MON + WEEK), account("claude-2", 2, 9420, MON + WEEK)];
	const queue = [item("p2", "P2", MON + H), item("p1", "P1", MON + 2 * H), item("p3", "P3", MON + H), item("p0", "P0", MON + 3 * H)];
	const d = schedule(queue, accounts, policy, MON + 6 * DAY);
	assert.deepEqual(d, [
		{ task: "p0", priority: "P0", kind: "run", account: "claude-2", tool: "claude-code" },
		{ task: "p1", priority: "P1", kind: "hold", reason: "no_room" },
		{ task: "p2", priority: "P2", kind: "hold", reason: "past_switch" },
		{ task: "p3", priority: "P3", kind: "hold", reason: "past_switch" },
	]);
});

test("two runs placed in one round both count, so the round never takes an account past its threshold", () => {
	const accounts = [account("claude-1", 1, 7900, MON + WEEK), account("claude-2", 2, 1000, MON + WEEK)];
	const d = schedule([item("a", "P2", MON + H, 60), item("b", "P2", MON + 2 * H, 60), item("c", "P2", MON + 3 * H, 60)], accounts, policy, MON + DAY);
	assert.deepEqual(
		d.map((x) => (x.kind === "run" ? x.account : x.reason)),
		["claude-1", "claude-2", "claude-2"],
	);
});

test("P3 work waits for the late part of each account's own week, and for an account whose week is known", () => {
	// claude-1's week runs Monday to Monday, claude-2's Thursday noon to Thursday noon.
	const thu = Date.parse("2026-12-10T12:00:00Z");
	const accounts = [account("claude-1", 1, 1000, MON + WEEK), account("claude-2", 2, 1000, thu)];
	const p3 = [item("research", "P3", MON + WEEK)];
	const lateOn = (a: Account) => a.reported!.week_resets_at - WEEK + (policy.p3_after_week_bps * WEEK) / 10_000;
	// Tuesday noon: early in claude-1's week, and late in claude-2's.
	const tue = MON + 36 * H;
	assert.ok(tue >= lateOn(accounts[1]!) && tue < lateOn(accounts[0]!));
	assert.deepEqual(schedule(p3, accounts, policy, tue)[0], { task: "research", priority: "P3", kind: "run", account: "claude-2", tool: "claude-code" });
	assert.deepEqual(schedule(p3, [accounts[0]!], policy, tue)[0], { task: "research", priority: "P3", kind: "hold", reason: "off_peak" });
	assert.deepEqual(schedule(p3, [accounts[0]!], policy, lateOn(accounts[0]!) - 1)[0]!.kind, "hold");
	assert.deepEqual(schedule(p3, [accounts[0]!], policy, lateOn(accounts[0]!))[0]!.kind, "run");
	// No report, or a report from a week that has ended: the week is unknown, so P3 holds while P2 runs.
	for (const a of [account("claude-1", 1, 0, 0, { reported: null }), account("claude-1", 1, 1000, MON)]) {
		assert.deepEqual(schedule(p3, [a], policy, MON + 6 * DAY)[0], { task: "research", priority: "P3", kind: "hold", reason: "off_peak" });
		assert.equal(schedule([item("exp", "P2", MON + WEEK)], [a], policy, MON + 6 * DAY)[0]!.kind, "run");
	}
});

// The Result: a fixture week of work, ticked every 15 minutes. The two accounts have different weeks; each run adds its
// estimate to its account's report, the owner's builder sessions add 900 basis points a day to claude-1, and
// claude-2's week resets on Thursday at noon.
test("a fixture week of work runs with P0 first and its P3 work late in each account's week (PR-12b Result)", () => {
	const thu = Date.parse("2026-12-10T12:00:00Z");
	const accounts = [account("claude-1", 1, 1500, MON + WEEK), account("claude-2", 2, 5200, thu)];
	type Arrival = Item & { at: number };
	const arrivals: Arrival[] = [];
	for (let d = 0; d < 7; d++) {
		const day = MON + d * DAY;
		arrivals.push({ ...item(`gm-${d}`, "P1", day + 9 * H, 20), at: day + 6 * H });
		for (let i = 0; i < 4; i++) arrivals.push({ ...item(`exp-${d}-${i}`, "P2", day + 2 * DAY, 120), at: day + (8 + i) * H });
		// A customer obligation at an odd minute each day.
		arrivals.push({ ...item(`refund-${d}`, "P0", day + 10 * H, 40), at: day + 13 * H + d * 7 * 60_000 });
	}
	for (let i = 0; i < 12; i++) arrivals.push({ ...item(`research-${i}`, "P3", MON + WEEK, 150), at: MON + i * H });
	let queue: Arrival[] = [];
	const started: { task: string; priority: Priority; at: number; account: string; resets: number }[] = [];
	for (let t = MON; t < MON + WEEK; t += 15 * 60_000) {
		if (t % DAY === 0 && t > MON) accounts[0]!.reported!.used_bps += 900;
		if (t === thu) accounts[1]!.reported = { used_bps: 0, week_resets_at: thu + WEEK };
		queue.push(...arrivals.filter((a) => a.at === t || (a.at > t - 15 * 60_000 && a.at < t)));
		const decisions = schedule(queue, accounts, policy, t);
		const classes = decisions.map((d) => d.priority);
		assert.deepEqual(classes, [...classes].sort(), `decisions out of class order at ${new Date(t).toISOString()}`);
		for (const d of decisions) {
			if (d.kind !== "run") continue;
			const a = accounts.find((x) => x.id === d.account)!;
			started.push({ task: d.task, priority: d.priority, at: t, account: a.id, resets: a.reported!.week_resets_at });
			a.reported!.used_bps += queue.find((q) => q.task === d.task)!.estimate_bps;
		}
		queue = queue.filter((q) => !runs(decisions).includes(q.task));
	}
	const arrived = new Map(arrivals.map((a) => [a.task, a.at]));
	const p0 = started.filter((s) => s.priority === "P0");
	assert.equal(p0.length, 7);
	// P0 first: each customer obligation starts at the first tick after it arrives.
	for (const s of p0) assert.ok(s.at - arrived.get(s.task)! < 15 * 60_000, `${s.task} waited`);
	// P3 late: every research item starts in the last 30% of the week of the account it runs on, and all of them run.
	const p3 = started.filter((s) => s.priority === "P3");
	assert.equal(p3.length, 12);
	for (const s of p3) assert.ok(s.at >= s.resets - WEEK + (policy.p3_after_week_bps * WEEK) / 10_000, `${s.task} started early in ${s.account}'s week at ${new Date(s.at).toISOString()}`);
	// The week's P1 and P2 work all ran.
	assert.equal(started.filter((s) => s.priority === "P1").length, 7);
	assert.equal(started.filter((s) => s.priority === "P2").length, 28);
	assert.deepEqual(queue, []);
});
