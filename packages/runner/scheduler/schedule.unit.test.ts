// The scheduler's queue in priority classes, P0 work while every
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
	const accounts = [account("claude-a", 1, 1000, MON + WEEK)];
	const queue = [item("p3", "P3", MON + 1 * H), item("p2-late", "P2", MON + 9 * H), item("p1", "P1", MON + 8 * H), item("p2-early", "P2", MON + 2 * H), item("p0", "P0", MON + 30 * H)];
	const now = MON + 6 * DAY;
	assert.deepEqual(
		schedule(queue, accounts, policy, now).map((d) => d.task),
		["p0", "p1", "p2-early", "p2-late", "p3"],
	);
});

test("P0 work runs while every account is past its switch threshold, and takes the room ahead of P1 (G-56)", () => {
	// Both accounts past 80%. claude-b has room for one more run of 50 under 95%, claude-a none.
	const accounts = [account("claude-a", 1, 9480, MON + WEEK), account("claude-b", 2, 9420, MON + WEEK)];
	const queue = [item("p2", "P2", MON + H), item("p1", "P1", MON + 2 * H), item("p3", "P3", MON + H), item("p0", "P0", MON + 3 * H)];
	const d = schedule(queue, accounts, policy, MON + 6 * DAY);
	assert.deepEqual(d, [
		{ task: "p0", priority: "P0", kind: "run", account: "claude-b", tool: "claude-code" },
		{ task: "p1", priority: "P1", kind: "hold", reason: "no_room" },
		{ task: "p2", priority: "P2", kind: "hold", reason: "past_switch" },
		{ task: "p3", priority: "P3", kind: "hold", reason: "past_switch" },
	]);
});

test("two runs placed in one round both count, so the round never takes an account past its threshold", () => {
	const accounts = [account("claude-a", 1, 7900, MON + WEEK), account("claude-b", 2, 1000, MON + WEEK)];
	const d = schedule([item("a", "P2", MON + H, 60), item("b", "P2", MON + 2 * H, 60), item("c", "P2", MON + 3 * H, 60)], accounts, policy, MON + DAY);
	assert.deepEqual(
		d.map((x) => (x.kind === "run" ? x.account : x.reason)),
		["claude-a", "claude-b", "claude-b"],
	);
});

test("P3 work waits for the late part of each account's own week, and for an account whose week is known", () => {
	// claude-a's week runs Monday to Monday, claude-b's Thursday noon to Thursday noon.
	const thu = Date.parse("2026-12-10T12:00:00Z");
	const accounts = [account("claude-a", 1, 1000, MON + WEEK), account("claude-b", 2, 1000, thu)];
	const p3 = [item("research", "P3", MON + WEEK)];
	const lateOn = (a: Account) => a.reported!.week_resets_at - WEEK + (policy.p3_after_week_bps * WEEK) / 10_000;
	// Tuesday noon: early in claude-a's week, and late in claude-b's.
	const tue = MON + 36 * H;
	assert.ok(tue >= lateOn(accounts[1]!) && tue < lateOn(accounts[0]!));
	assert.deepEqual(schedule(p3, accounts, policy, tue)[0], { task: "research", priority: "P3", kind: "run", account: "claude-b", tool: "claude-code" });
	assert.deepEqual(schedule(p3, [accounts[0]!], policy, tue)[0], { task: "research", priority: "P3", kind: "hold", reason: "off_peak" });
	assert.deepEqual(schedule(p3, [accounts[0]!], policy, lateOn(accounts[0]!) - 1)[0]!.kind, "hold");
	assert.deepEqual(schedule(p3, [accounts[0]!], policy, lateOn(accounts[0]!))[0]!.kind, "run");
	// No report, or a report from a week that has ended: the week is unknown, so P3 holds while P2 runs.
	for (const a of [account("claude-a", 1, 0, 0, { reported: null }), account("claude-a", 1, 1000, MON)]) {
		assert.deepEqual(schedule(p3, [a], policy, MON + 6 * DAY)[0], { task: "research", priority: "P3", kind: "hold", reason: "off_peak" });
		assert.equal(schedule([item("exp", "P2", MON + WEEK)], [a], policy, MON + 6 * DAY)[0]!.kind, "run");
	}
});

// The Result: a fixture week of work, ticked every 15 minutes from Monday to the next Monday's first tick. claude-a and
// claude-b share a week that resets on Monday; claude-c's resets on Thursday at noon. Each run adds its estimate to its
// account's report, and the owner's builder sessions add 700 basis points a day to claude-a. P3 work arrives twice a
// day all week. On Sunday at 21:00 the builder sessions take every account near its limit, so at 22:00 a P0, a P1, a P2
// and a P3 item arrive in one round with room for one run: P0 takes it. The Monday reset frees claude-a and claude-b.
test("a fixture week of work runs with P0 first and its P3 work late in each account's week", () => {
	const thu = Date.parse("2026-12-10T12:00:00Z");
	const NEXT = MON + WEEK;
	const accounts = [account("claude-a", 1, 1500, NEXT), account("claude-b", 2, 3000, NEXT), account("claude-c", 3, 5200, thu)];
	type Arrival = Item & { at: number };
	const arrivals: Arrival[] = [];
	for (let d = 0; d < 7; d++) {
		const day = MON + d * DAY;
		arrivals.push({ ...item(`gm-${d}`, "P1", day + 9 * H, 20), at: day + 6 * H });
		for (let i = 0; i < 4; i++) arrivals.push({ ...item(`exp-${d}-${i}`, "P2", day + 2 * DAY, 120), at: day + (8 + i) * H });
		// A customer obligation at an odd minute each day.
		arrivals.push({ ...item(`refund-${d}`, "P0", day + 10 * H, 40), at: day + 13 * H + d * 7 * 60_000 });
		for (const [i, hour] of [7 + d, 19].entries()) arrivals.push({ ...item(`research-${d}-${i}`, "P3", NEXT + WEEK, 150), at: day + hour * H });
	}
	const SQUEEZE = MON + 6 * DAY + 22 * H;
	for (const p of ["P0", "P1", "P2", "P3"] as const) arrivals.push({ ...item(`squeeze-${p}`, p, SQUEEZE + H, 50), at: SQUEEZE });
	let queue: Arrival[] = [];
	const started: { task: string; priority: Priority; at: number; account: string; resets: number }[] = [];
	let squeezed: Decision[] = [];
	for (let t = MON; t <= NEXT; t += 15 * 60_000) {
		if (t === NEXT) for (const a of accounts.slice(0, 2)) a.reported = { used_bps: 0, week_resets_at: NEXT + WEEK };
		else if (t % DAY === 0 && t > MON) accounts[0]!.reported!.used_bps += 700;
		if (t === thu) accounts[2]!.reported = { used_bps: 0, week_resets_at: thu + WEEK };
		if (t === SQUEEZE - H) for (const [a, used] of accounts.map((a, i) => [a, [9460, 9440, 9460][i]!] as const)) a.reported!.used_bps = used;
		queue.push(...arrivals.filter((a) => a.at === t || (a.at > t - 15 * 60_000 && a.at < t)));
		const decisions = schedule(queue, accounts, policy, t);
		const classes = decisions.map((d) => d.priority);
		assert.deepEqual(classes, [...classes].sort(), `decisions out of class order at ${new Date(t).toISOString()}`);
		if (t === SQUEEZE) squeezed = decisions;
		for (const d of decisions) {
			if (d.kind !== "run") continue;
			const a = accounts.find((x) => x.id === d.account)!;
			started.push({ task: d.task, priority: d.priority, at: t, account: a.id, resets: a.reported!.week_resets_at });
			a.reported!.used_bps += queue.find((q) => q.task === d.task)!.estimate_bps;
		}
		queue = queue.filter((q) => !runs(decisions).includes(q.task));
	}
	const arrived = new Map(arrivals.map((a) => [a.task, a.at]));
	// P0 first: each customer obligation starts at the first tick after it arrives, the squeezed one included.
	const p0 = started.filter((s) => s.priority === "P0");
	assert.equal(p0.length, 8);
	for (const s of p0) assert.ok(s.at - arrived.get(s.task)! < 15 * 60_000, `${s.task} waited`);
	// The squeezed round: P0 takes the last room under p0_p1_only_at_bps, P1 finds none, and P2 and P3 wait for an
	// account under its switch threshold.
	assert.deepEqual(squeezed, [
		{ task: "squeeze-P0", priority: "P0", kind: "run", account: "claude-b", tool: "claude-code" },
		{ task: "squeeze-P1", priority: "P1", kind: "hold", reason: "no_room" },
		{ task: "squeeze-P2", priority: "P2", kind: "hold", reason: "past_switch" },
		{ task: "squeeze-P3", priority: "P3", kind: "hold", reason: "past_switch" },
	]);
	// P3 late: every research item starts in the last 30% of the week of the account it runs on. They run on all three
	// accounts, those that share a reset included, and on every day of the calendar week but Monday.
	const p3 = started.filter((s) => s.priority === "P3");
	assert.equal(p3.length, 14);
	for (const s of p3) assert.ok(s.at >= s.resets - WEEK + (policy.p3_after_week_bps * WEEK) / 10_000, `${s.task} started early in ${s.account}'s week at ${new Date(s.at).toISOString()}`);
	assert.deepEqual([...new Set(p3.map((s) => s.account))].sort(), ["claude-a", "claude-b", "claude-c"]);
	assert.deepEqual([...new Set(p3.map((s) => new Date(s.at).getUTCDay()))].sort(), [0, 2, 3, 4, 5, 6]);
	// The week's P1 and P2 work all ran, the squeezed items on Monday once claude-a and claude-b reset. The squeezed P3
	// item waits for the late part of the new week.
	assert.equal(started.filter((s) => s.priority === "P1").length, 8);
	assert.equal(started.filter((s) => s.priority === "P2").length, 29);
	assert.deepEqual(started.filter((s) => s.task === "squeeze-P1" || s.task === "squeeze-P2").map((s) => [s.task, s.at, s.account]), [["squeeze-P1", NEXT, "claude-a"], ["squeeze-P2", NEXT, "claude-a"]]);
	assert.deepEqual(queue.map((q) => q.task), ["squeeze-P3"]);
	assert.deepEqual(schedule(queue, accounts, policy, NEXT)[0], { task: "squeeze-P3", priority: "P3", kind: "hold", reason: "off_peak" });
});

test("runs placed in one pass add up on an API key: on its week's money, and on the month's cap every key draws on", () => {
	const key = (id: string, order: number, tool: Account["tool"], left: number): Account => ({ ...account(id, order, 0, MON + WEEK, { tool }), reported: null, cash: { week: 10_000_000, left } });
	const costs = (task: string, tools: Item["tools"]): Item => ({ ...item(task, "P2", MON + DAY), tools, ceilings: { "claude-code": 4_000_000, codex: 4_000_000 } });
	const now = MON + DAY;
	// Two runs of $4 are 80% of a $10 week, and a third passes the switch threshold.
	assert.deepEqual(runs(schedule([costs("a", ["claude-code"]), costs("b", ["claude-code"]), costs("c", ["claude-code"])], [key("key-a", 1, "claude-code", 40_000_000)], policy, now)), ["a", "b"]);
	// $4 of the month's cap is left: the second tool's key has it no more once the first run holds it.
	const both = [key("key-a", 1, "claude-code", 4_000_000), key("key-b", 2, "codex", 4_000_000)];
	assert.deepEqual(runs(schedule([costs("a", ["claude-code"]), costs("b", ["codex"])], both, policy, now)), ["a"]);
	// A run on a plan login takes none of it.
	const mixed = [account("claude-a", 1, 0, MON + WEEK), key("key-b", 2, "codex", 4_000_000)];
	assert.deepEqual(runs(schedule([costs("a", ["claude-code"]), costs("b", ["codex"])], mixed, policy, now)), ["a", "b"]);
});
