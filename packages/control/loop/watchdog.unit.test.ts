// The watchdog's checks and the cycle registry, on fixtures (gate G-33). Each check fires on a fixture that trips it
// and stays silent on one that does not.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CYCLES, cron, cycleNamed, deadlineOf, outputProblems, plan, supervisor, zoned } from "./cycles.ts";
import { type Alert, CHECKS, LANDING_SECONDS, type Limits, limitsOf, pass, type Run, type Snapshot } from "./watchdog.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const L: Limits = limitsOf(operating, { bank_feed_max_age_hours: 48 });
const H = 3_600_000;
const DAY = 24 * H;
const NOW = Date.parse("2026-12-09T15:00:00.000Z");
const TZ = "America/Denver";

const empty: Snapshot = { now: NOW, day: "2026-12-09", runs: [], directors: new Set(), tasks: [], accounts: [], feed: { as_of: NOW - H }, exceptions: [], caps: [], requests: [], workers: [], money: null, backups: [], ran: [] };
const fire = (check: keyof typeof CHECKS, s: Partial<Snapshot>): Alert[] => CHECKS[check]({ ...empty, ...s }, L);
const to = (a: readonly Alert[]) => a.flatMap((x) => x.to.map((r) => r.title)).sort();
const run = (over: Partial<Run> = {}): Run => ({ cycle: "reconcile.daily", business: null, planned: NOW - 10 * H, deadline: NOW - 3 * H, owner: "controller", state: null, ...over });

test("the limits come from the operating policy", () => {
	assert.equal(L.p0_ceo_hours, operating.loop.watchdog.p0_ceo_hours);
	assert.equal(L.idle_worker_days, operating.staffing.idle_days_before_retirement);
	assert.equal(L.route_switch_bps, operating.plan_usage.switch_at_bps);
});

test("Unit: a cycle past its deadline records cycle.missed and alerts the cycle owner's supervisor", () => {
	const a = fire("cycles", { runs: [run()] });
	assert.deepEqual(to(a), ["ceo"], "the Controller's supervisor is the CEO");
	assert.deepEqual(a[0]?.acts, [{ act: "record_missed", run: { cycle: "reconcile.daily", business: null, planned: NOW - 10 * H, deadline: NOW - 3 * H } }]);
	// A GM's review goes to the business's director when it has one, and to the CEO while it has none.
	const gm = run({ cycle: "venture.daily_review", business: "biz_a", owner: "gm" });
	assert.deepEqual(to(fire("cycles", { runs: [gm] })), ["ceo"]);
	assert.deepEqual(to(fire("cycles", { runs: [gm], directors: new Set(["biz_a"]) })), ["director"]);
	assert.deepEqual(to(fire("cycles", { runs: [run({ owner: "control", cycle: "money.invariants" })] })), ["platform_lead"]);
	// Silent: the run completed, or its deadline has not passed.
	assert.deepEqual(fire("cycles", { runs: [run({ state: "completed" })] }), []);
	assert.deepEqual(fire("cycles", { runs: [run({ deadline: NOW + H })] }), []);
	// An earlier miss stays recorded, but once the next run completes the alert clears.
	assert.deepEqual(fire("cycles", { runs: [run({ planned: NOW - 34 * H, deadline: NOW - 27 * H, state: "missed" }), run({ state: "completed" })] }), []);
});

test("Unit: a second miss of a cycle in a week alerts the owner", () => {
	const first = run({ planned: NOW - 6 * DAY - 10 * H, deadline: NOW - 6 * DAY - 3 * H, state: "missed" });
	assert.deepEqual(to(fire("cycles", { runs: [first, run()] })), ["ceo", "owner"]);
	const old = run({ planned: NOW - 8 * DAY - 10 * H, deadline: NOW - 8 * DAY - 3 * H, state: "missed" });
	assert.deepEqual(to(fire("cycles", { runs: [old, run()] })), ["ceo"], "a miss more than a week before does not count");
	const other = run({ cycle: "subscription.daily_review", owner: "control", planned: NOW - 2 * DAY, deadline: NOW - 2 * DAY + H, state: "missed" });
	assert.deepEqual(to(fire("cycles", { runs: [other, run()] })).filter((t) => t === "owner"), [], "another cycle's miss does not count");
});

const task = (over: Partial<Snapshot["tasks"][number]> = {}): Snapshot["tasks"][number] => ({ id: "task_1", type: "support.reply", business: "biz_a", owner: "worker", role: "role_w", priority: "P2", state: "open", created: NOW - H, deadline: NOW + H, ...over });

test("Unit: the P0 queue check goes to the CEO after 2 hours and the owner after 8", () => {
	assert.deepEqual(to(fire("p0", { tasks: [task({ priority: "P0", created: NOW - 3 * H })] })), ["ceo"]);
	assert.deepEqual(to(fire("p0", { tasks: [task({ priority: "P0", created: NOW - 9 * H })] })), ["ceo", "owner"]);
	assert.deepEqual(fire("p0", { tasks: [task({ priority: "P0", created: NOW - H }), task({ priority: "P1", created: NOW - 9 * H }), task({ priority: "P0", created: NOW - 9 * H, state: "done" })] }), []);
});

test("Unit: the tasks check alerts the task owner's supervisor when a task passes its deadline", () => {
	assert.deepEqual(to(fire("tasks", { tasks: [task({ deadline: NOW - 1 })] })), ["gm"]);
	assert.deepEqual(fire("tasks", { tasks: [task(), task({ deadline: NOW - 1, state: "cancelled" })] }), []);
});

test("Unit: alert subjects read plainly, with UTC times to the minute and the task's type, and keys keep their exact times", () => {
	const at = Date.parse("2026-12-07T02:57:30.404Z");
	const [overdue] = fire("tasks", { tasks: [task({ id: "task_01M", type: "mail.draft_left", deadline: at })] });
	assert.deepEqual([overdue?.key, overdue?.subject], ["tasks/task_01M", "mail.draft_left task task_01M passed its deadline at 2026-12-07 02:57 UTC"]);
	const [missed] = fire("cycles", { runs: [run({ deadline: at })] });
	assert.deepEqual([missed?.key, missed?.subject], [`cycles/reconcile.daily/-/${new Date(NOW - 10 * H).toISOString()}`, "reconcile.daily missed its deadline at 2026-12-07 02:57 UTC"]);
	const [stale] = fire("feed", { feed: { as_of: at } });
	assert.deepEqual([stale?.key, stale?.subject], ["feed/2026-12-07T02:57:30.404Z", "the bank feed is stale since 2026-12-07 02:57 UTC"]);
	const subjects = [
		...fire("owner_queue", { exceptions: [{ id: "ox_1", opened: at - 8 * DAY }] }),
		...fire("staffing", { workers: [{ role: "role_1", business: null, last_task: at - 15 * DAY }] }),
	].map((a) => a.subject);
	assert.deepEqual(subjects, ["owner exception ox_1 has waited since 2026-11-29 02:57 UTC", "worker role_1 has had no task since 2026-11-22 02:57 UTC"]);
});

const account = (over: Partial<Snapshot["accounts"][number]> = {}): Snapshot["accounts"][number] => ({ id: "acct_1", used_bps: 1000, week_start: NOW - 5 * DAY, warning: false, suspended: false, ...over });

test("Unit: the plan routes check fires when every account passed its threshold, one burns 80% early, or one is warned", () => {
	assert.deepEqual(to(fire("routes", { accounts: [account({ used_bps: 8500 }), account({ id: "acct_2", used_bps: 9000 })] })), ["ceo"]);
	assert.deepEqual(to(fire("routes", { accounts: [account({ used_bps: 8100, week_start: NOW - 2 * DAY }), account({ id: "acct_2" })] })), ["ceo"]);
	const warned = fire("routes", { accounts: [account({ warning: true }), account({ id: "acct_2" })] });
	assert.deepEqual(to(warned), ["ceo", "owner"]);
	assert.deepEqual(warned[0]?.acts, [{ act: "leave_routing", account: "acct_1" }]);
	assert.deepEqual(fire("routes", { accounts: [account({ used_bps: 8500 }), account({ id: "acct_2", used_bps: 7000 })] }), []);
	assert.deepEqual(fire("routes", { accounts: [] }), []);
});

test("Unit: an account its provider turns away alerts the CEO and the owner by its reason, until a session gets an answer", () => {
	const said = (trouble: "no_credit" | "sign_in_refused") => fire("routes", { accounts: [account({ trouble }), account({ id: "acct_2" })] });
	for (const why of ["no_credit", "sign_in_refused"] as const) {
		assert.deepEqual(said(why).map((a) => [a.key, a.acts]), [[`routes/${why}/acct_1`, []]]);
		assert.deepEqual(to(said(why)), ["ceo", "owner"]);
	}
	assert.match(said("no_credit")[0]!.subject, /^account acct_1 has no credit left at its provider/);
});

test("Unit: what agents may spend on API keys alerts the CEO and the owner when none is signed, when treasury holds less, and at 80% of it", () => {
	const keys = (used_cents: number, cap_cents: number, signed_cents: number) => fire("routes", { spend: { month: "2026-12", used_cents, cap_cents, signed_cents } }).map((a) => [a.key, a.to.map((r) => r.title)]);
	const both = ["ceo", "owner"];
	assert.deepEqual(keys(0, 10_000, 10_000), []);
	assert.deepEqual(keys(7_999, 10_000, 10_000), []);
	assert.deepEqual(keys(8_000, 10_000, 10_000), [["routes/spend/used/2026-12", both]]);
	assert.deepEqual(keys(0, 0, 0), [["routes/spend/unset", both]]);
	assert.deepEqual(keys(100, 5_000, 10_000), [["routes/spend/short/2026-12", both]]);
	assert.deepEqual(keys(0, 0, 10_000), [["routes/spend/short/2026-12", both]]);
	assert.deepEqual(keys(4_000, 5_000, 10_000).map(([k]) => k), ["routes/spend/short/2026-12", "routes/spend/used/2026-12"]);
	assert.deepEqual(fire("routes", { spend: null }), []);
});

// The snapshot carries every plan account with the runner's usedBps, so the routes alert can fire.
test("Unit: a removed account leaves the every-account check, and an unreported one the early-week check", () => {
	const all = (accounts: Snapshot["accounts"]) => fire("routes", { accounts }).filter((a) => a.key.startsWith("routes/all/"));
	// Every live account past its threshold fires, though a removed one is far under it.
	assert.deepEqual(to(all([account({ used_bps: 8500 }), account({ id: "acct_2", used_bps: 8000 }), account({ id: "acct_3", used_bps: 100, suspended: true })])), ["ceo"]);
	// One live account under its threshold: no alert, though a removed one is past it.
	assert.deepEqual(all([account({ used_bps: 8500 }), account({ id: "acct_2", used_bps: 7999 }), account({ id: "acct_3", used_bps: 9900, warning: true })]), []);
	// Only removed accounts: none is live, so no alert of that kind.
	assert.deepEqual(all([account({ used_bps: 9000, warning: true })]), []);
	// The key names the earliest week start among the live accounts, or that none has reported.
	assert.equal(all([account({ used_bps: 8500 }), account({ id: "acct_2", used_bps: 8500, week_start: null })])[0]?.key, `routes/all/${new Date(NOW - 5 * DAY).toISOString()}`);
	assert.equal(all([account({ used_bps: 8500, week_start: null })])[0]?.key, "routes/all/unreported");
	// With no report there is no week, so no early-week alert, however much the ledger holds.
	const early = (a: Snapshot["accounts"][number]) => fire("routes", { accounts: [a, account({ id: "acct_2" })] }).filter((x) => x.key.startsWith("routes/early/"));
	assert.deepEqual(early(account({ used_bps: 8100, week_start: null })), []);
	assert.equal(early(account({ used_bps: 8100, week_start: NOW - 2 * DAY })).length, 1);
	assert.deepEqual(early(account({ used_bps: 8100, week_start: NOW - 2 * DAY, suspended: true })), []);
});

test("Unit: the bank feed check goes to the Controller and the owner once the feed is stale", () => {
	assert.deepEqual(to(fire("feed", { feed: { as_of: NOW - 49 * H } })), ["controller", "owner"]);
	assert.deepEqual(to(fire("feed", { feed: { as_of: null } })), ["controller", "owner"]);
	assert.deepEqual(fire("feed", { feed: { as_of: NOW - 47 * H } }), []);
});

test("a bank read that did not add up alerts once while it lasts, with how far off it was, and so does a bank line in suspense past the feed's age", () => {
	const as_of = NOW - H;
	const [off] = fire("feed", { feed: { as_of, difference: -12_05 } });
	assert.deepEqual([off?.key, off?.subject, to([off!])], [`feed/difference/${new Date(as_of).toISOString()}`, "the bank's balance is $12.05 below what its transactions add up to with the lines on file, so the feed posted nothing", ["controller", "owner"]]);
	assert.equal(fire("feed", { feed: { as_of: null, difference: 100 } }).length, 2, "a feed that never synced alerts for that too");
	const since = NOW - 49 * H;
	const [waits] = fire("feed", { feed: { as_of, suspense: { since, lines: 2 } } });
	assert.deepEqual([waits?.key, to([waits!])], [`feed/suspense/${new Date(since).toISOString()}`, ["controller", "owner"]]);
	assert.match(waits!.subject, /^2 bank lines have waited in suspense since .* UTC, and nothing can be committed until the Controller clears them$/);
	assert.deepEqual(fire("feed", { feed: { as_of, difference: 0, suspense: { since: NOW - 47 * H, lines: 1 } } }), []);
});

test("Unit: an owner exception older than 7 days goes to the top of the owner's weekly batch", () => {
	assert.deepEqual(to(fire("owner_queue", { exceptions: [{ id: "ox_1", opened: NOW - 8 * DAY }] })), ["owner_batch"]);
	assert.deepEqual(fire("owner_queue", { exceptions: [{ id: "ox_1", opened: NOW - 6 * DAY }] }), []);
});

test("Unit: a cap hit goes to the Platform lead", () => {
	assert.deepEqual(to(fire("caps", { caps: [{ cap: "children_per_task", role: "role_1", day: "2026-12-09" }] })), ["platform_lead"]);
	assert.deepEqual(fire("caps", { caps: [] }), []);
	// Hits of one cap by one role on one day are one alert, so P0 work and work no role creates, which open past a cap
	// each time, do not flood it.
	const hit = (cap: string, role: string, day: string) => ({ cap, role, day });
	const hits = [hit("open_tasks_per_role", "role_1", "2026-12-09"), hit("open_tasks_per_role", "role_1", "2026-12-09"), hit("open_tasks_per_role", "role_1", "2026-12-10"), hit("open_tasks_per_role", "role_2", "2026-12-09"), hit("tasks_per_role_per_day", "role_1", "2026-12-09")];
	assert.deepEqual(
		fire("caps", { caps: hits }).map((a) => a.key),
		["caps/open_tasks_per_role/role_1/2026-12-09", "caps/open_tasks_per_role/role_1/2026-12-10", "caps/open_tasks_per_role/role_2/2026-12-09", "caps/tasks_per_role_per_day/role_1/2026-12-09"],
	);
});

// The mail connector opens its tasks without control, so no task.capped names them. The pass counts each role's open
// tasks itself.
test("Unit: a role holding more open tasks than its cap has the open-task cap's alert for the day, as a task.capped of that day would", () => {
	const held = (n: number, role = "role_w") => Array.from({ length: n }, (_, i) => task({ id: `task_${role}_${i}`, role }));
	const keys = (s: Partial<Snapshot>) => fire("caps", s).map((a) => a.key);
	const cap = L.open_tasks_per_role;
	assert.deepEqual(keys({ tasks: held(cap) }), [], "a role at its cap holds what the cap allows");
	assert.deepEqual(to(fire("caps", { tasks: held(cap + 1) })), ["platform_lead"]);
	assert.deepEqual(keys({ tasks: held(cap + 1) }), ["caps/open_tasks_per_role/role_w/2026-12-09"]);
	assert.deepEqual(keys({ tasks: [...held(cap), task({ id: "task_done", role: "role_w", state: "done" })] }), [], "a done task is not held");
	assert.deepEqual(keys({ tasks: [...held(cap, "role_a"), ...held(cap, "role_b")] }), [], "each role counts its own");
	// The count and a task.capped of the same role, cap and day are one alert.
	assert.deepEqual(keys({ tasks: held(cap + 1), caps: [{ cap: "open_tasks_per_role", role: "role_w", day: "2026-12-09" }] }), ["caps/open_tasks_per_role/role_w/2026-12-09"]);
	assert.deepEqual(keys({ tasks: held(cap + 1), day: "2026-12-10" }), ["caps/open_tasks_per_role/role_w/2026-12-10"]);
});

test("Unit: a staffing request waiting a business day, or a worker idle 14 days, goes to the CEO, and the idle worker is retired", () => {
	// 2026-12-09 is a Wednesday: a request opened Monday at 15:00 has waited two business days.
	assert.deepEqual(to(fire("staffing", { requests: [{ id: "stf_1", opened: NOW - 2 * DAY, answered: false }] })), ["ceo"]);
	const idle = fire("staffing", { workers: [{ role: "role_w", business: "biz_a", last_task: NOW - 15 * DAY }] });
	assert.deepEqual(to(idle), ["ceo"]);
	assert.deepEqual(idle[0]?.acts, [{ act: "retire", role: "role_w" }]);
	// A request opened Friday 15:00 has waited no business day by Monday 09:00.
	const monday = Date.parse("2026-12-14T09:00:00.000Z");
	assert.deepEqual(CHECKS.staffing({ ...empty, now: monday, requests: [{ id: "stf_2", opened: Date.parse("2026-12-11T15:00:00.000Z"), answered: false }] }, L), []);
	assert.deepEqual(fire("staffing", { requests: [{ id: "stf_1", opened: NOW - 2 * DAY, answered: true }], workers: [{ role: "role_w", business: null, last_task: NOW - 13 * DAY }] }), []);
});

test("Unit: a failed money invariant check places a treasury hold and goes to the owner at once", () => {
	const a = fire("money", { money: { planned: NOW - 8 * H, problems: ["envelopes differ: research 100 in the rows, 1100 replayed"] } });
	assert.deepEqual(to(a), ["owner"]);
	assert.deepEqual(a[0]?.acts, [{ act: "treasury_hold" }]);
	assert.deepEqual(fire("money", { money: { planned: NOW - 8 * H, problems: [] } }), []);
	assert.deepEqual(fire("money", { money: null }), []);
});

test("a watchdog pass runs every check, and each alert's key names what it is about once", () => {
	const s: Snapshot = { ...empty, runs: [run()], tasks: [task({ deadline: NOW - 1 })], feed: { as_of: null } };
	const keys = pass(s, L).map((a) => a.key);
	assert.deepEqual(new Set(keys).size, keys.length);
	assert.deepEqual(pass(s, L).map((a) => a.check).sort(), ["cycles", "feed", "tasks"]);
});

test("G-33: the registry plans each cycle's runs with deadlines in the entity's time zone, and generates the cron entries", () => {
	const from = zoned("2026-12-07", "00:00", TZ);
	const week = plan(cycleNamed("reconcile.daily") as never, TZ, from, from + 7 * DAY);
	assert.equal(week.length, 7);
	assert.equal(new Date(week[0]?.deadline ?? 0).toISOString(), "2026-12-07T14:00:00.000Z", "07:00 in Denver is 14:00 UTC");
	const gm = plan(cycleNamed("venture.daily_review") as never, TZ, from, from + DAY, ["biz_a", "biz_b"]);
	assert.deepEqual(gm.map((r) => r.business), ["biz_a", "biz_b"]);
	assert.deepEqual(plan(cycleNamed("treasury.weekly_review") as never, TZ, from, from + 7 * DAY).map((r) => new Date(r.planned).toISOString()), ["2026-12-07T13:00:00.000Z"]);
	const close = plan(cycleNamed("close.monthly") as never, TZ, zoned("2026-11-28", "00:00", TZ), zoned("2027-01-05", "00:00", TZ));
	assert.deepEqual(close.map((r) => new Date(r.planned).toISOString()), ["2026-12-01T07:00:00.000Z", "2027-01-01T07:00:00.000Z"]);
	assert.equal(new Date(deadlineOf(cycleNamed("close.monthly") as never, close[0]?.planned ?? 0, TZ)).toISOString(), "2026-12-08T06:59:00.000Z", "the end of the fifth business day");
	const lines = cron(CYCLES, TZ);
	assert.equal(lines[0], `CRON_TZ=${TZ}`);
	assert.equal(lines.length, CYCLES.length + 1);
	assert.ok(lines.includes("0 6 * * 1 treasury.weekly_review"));
	assert.ok(lines.includes("*/15 * * * * audit.segment"));
	assert.ok(lines.includes("0 0 1-5 * * close.monthly"), "a monthly run picks its business day itself");
});

test("G-33: the case review and plan expiry run daily at 00:00 local, are due at 08:00 and are owned by control, as 14's cycle table says", () => {
	for (const name of ["compliance.case_review", "infra.plan_expiry"]) {
		const c = cycleNamed(name);
		assert.ok(c, name);
		assert.deepEqual([c.scope, c.owner], ["entity", "control"], name);
		// Denver is UTC-7 in December: 00:00 there is 07:00 UTC, and 08:00 is 15:00 UTC.
		const runs = plan(c, TZ, Date.parse("2026-12-07T07:00:00.000Z"), Date.parse("2026-12-09T07:00:00.000Z"));
		assert.deepEqual(
			runs.map((r) => [new Date(r.planned).toISOString(), new Date(r.deadline).toISOString()]),
			[["2026-12-07T07:00:00.000Z", "2026-12-07T15:00:00.000Z"], ["2026-12-08T07:00:00.000Z", "2026-12-08T15:00:00.000Z"]],
			name,
		);
		assert.ok(cron(CYCLES, TZ).includes(`0 0 * * * ${name}`), name);
	}
});

test("G-33: the internal GitLab's runner dispatch runs every minute, due 5 minutes after, and its version check daily at 00:00 local, due at 10:00, both owned by control, as 14's cycle table says", () => {
	const dispatch = cycleNamed("runners.dispatch");
	const version = cycleNamed("self_hosted.version_check");
	assert.ok(dispatch && version);
	assert.deepEqual([dispatch.scope, dispatch.owner, version.scope, version.owner], ["entity", "control", "entity", "control"]);
	const from = Date.parse("2026-12-07T09:00:00.000Z");
	assert.deepEqual(
		plan(dispatch, TZ, from, from + 3 * 60_000).map((r) => [new Date(r.planned).toISOString(), new Date(r.deadline).toISOString()]),
		[["2026-12-07T09:00:00.000Z", "2026-12-07T09:05:00.000Z"], ["2026-12-07T09:01:00.000Z", "2026-12-07T09:06:00.000Z"], ["2026-12-07T09:02:00.000Z", "2026-12-07T09:07:00.000Z"]],
	);
	// Denver is UTC-7 in December: 00:00 there is 07:00 UTC, and 10:00 is 17:00 UTC.
	assert.deepEqual(
		plan(version, TZ, Date.parse("2026-12-07T07:00:00.000Z"), Date.parse("2026-12-09T07:00:00.000Z")).map((r) => [new Date(r.planned).toISOString(), new Date(r.deadline).toISOString()]),
		[["2026-12-07T07:00:00.000Z", "2026-12-07T17:00:00.000Z"], ["2026-12-08T07:00:00.000Z", "2026-12-08T17:00:00.000Z"]],
	);
	assert.ok(cron(CYCLES, TZ).includes("*/1 * * * * runners.dispatch"));
	assert.ok(cron(CYCLES, TZ).includes("0 0 * * * self_hosted.version_check"));
	assert.equal(CYCLES.indexOf(dispatch) + 1, CYCLES.findIndex((c) => c.name === "synthetic.hourly"), "added after every earlier cycle, before the synthetic checks");
});

test("G-33: the hourly synthetic checks run every hour on the hour, due an hour after, owned by control, as 14's cycle table says", () => {
	const hourly = cycleNamed("synthetic.hourly");
	assert.ok(hourly);
	assert.deepEqual([hourly.scope, hourly.owner, hourly.coalesce], ["entity", "control", undefined]);
	const from = Date.parse("2026-12-07T09:00:00.000Z");
	assert.deepEqual(
		plan(hourly, TZ, from, from + 2 * 3_600_000).map((r) => [new Date(r.planned).toISOString(), new Date(r.deadline).toISOString()]),
		[["2026-12-07T09:00:00.000Z", "2026-12-07T10:00:00.000Z"], ["2026-12-07T10:00:00.000Z", "2026-12-07T11:00:00.000Z"]],
	);
	assert.equal(CYCLES.indexOf(hourly) + 1, CYCLES.findIndex((c) => c.name === "library.updates"), "added after every earlier cycle, before the library's");
});

test("control's jobs are cycles after every earlier one, owned by control: the library updates, the venture evaluation and the objectives after the backfill, and the brain's four", () => {
	const names = ["library.updates", "venture.evaluation", "objectives.daily_review", "brain.reverify", "brain.bundle", "brain.rebuild", "brain.sweep"];
	assert.deepEqual(CYCLES.slice(-7).map((c) => [c.name, c.scope, c.owner]), names.map((n) => [n, "entity", "control"]));
	const evaluation = cycleNamed("venture.evaluation")!;
	const backfill = cycleNamed("processor.backfill")!;
	const day = Date.parse("2026-12-07T07:00:00.000Z");
	const [b] = plan(backfill, TZ, day, day + 86_400_000);
	const [v] = plan(evaluation, TZ, day, day + 86_400_000);
	assert.ok(b && v && v.planned >= b.deadline, "the evaluation runs once the day's backfill is due");
	const [o] = plan(cycleNamed("objectives.daily_review")!, TZ, day, day + 86_400_000);
	assert.ok(o && o.planned >= b.deadline, "so do the readings");
	for (const [name, days, runs] of [["brain.reverify", 7, 1], ["brain.rebuild", 7, 7], ["brain.sweep", 31, 1]] as const) assert.equal(plan(cycleNamed(name)!, TZ, day, day + days * 86_400_000).length, runs, name);
});

const utc = (t: number) => new Date(t).toISOString();

test("G-33: a skipped local midnight is the first instant of its day, so a daily 00:00 cycle runs on the DST day itself", () => {
	// Santiago skips 5 September 2027 00:00 to 01:00 (UTC-4 to UTC-3); Havana skips 14 March 2027 00:00 to 01:00
	// (UTC-5 to UTC-4). New York skips 02:00 to 03:00 on 14 March 2027, so 02:30 is 03:30.
	assert.equal(utc(zoned("2027-09-05", "00:00", "America/Santiago")), "2027-09-05T04:00:00.000Z");
	assert.equal(utc(zoned("2027-03-14", "00:00", "America/Havana")), "2027-03-14T05:00:00.000Z");
	assert.equal(utc(zoned("2027-03-14", "02:30", "America/New_York")), "2027-03-14T07:30:00.000Z");
	// Lord Howe's gap is 30 minutes, 02:00 to 02:30 on 3 October 2027 (UTC+10:30 to UTC+11): 02:15 is 02:45.
	assert.equal(utc(zoned("2027-10-03", "02:15", "Australia/Lord_Howe")), "2027-10-02T15:45:00.000Z");
	// West of UTC the first guess lands before the change, so the gap is added: Caracas skipped 02:30 to 03:00 on
	// 1 May 2016 (UTC-04:30 to UTC-04:00), so 02:45 is 03:15.
	assert.equal(utc(zoned("2016-05-01", "02:45", "America/Caracas")), "2016-05-01T07:15:00.000Z");
	const review = cycleNamed("compliance.case_review");
	assert.ok(review);
	for (const [tz, from, planned, deadline] of [
		["America/Santiago", "2027-09-04T12:00:00.000Z", "2027-09-05T04:00:00.000Z", "2027-09-05T11:00:00.000Z"],
		["America/Havana", "2027-03-13T12:00:00.000Z", "2027-03-14T05:00:00.000Z", "2027-03-14T12:00:00.000Z"],
	] as const)
		assert.deepEqual(
			plan(review, tz, Date.parse(from), Date.parse(from) + DAY).map((r) => [utc(r.planned), utc(r.deadline)]),
			[[planned, deadline]],
			tz,
		);
});

test("G-33: a daily cycle is due at its local time on DST days: 08:00 in New York and London on the spring-forward and fall-back days", () => {
	const review = cycleNamed("compliance.case_review");
	assert.ok(review);
	for (const [tz, planned, deadline] of [
		["America/New_York", "2027-03-14T05:00:00.000Z", "2027-03-14T12:00:00.000Z"],
		["America/New_York", "2027-11-07T04:00:00.000Z", "2027-11-07T13:00:00.000Z"],
		["Europe/London", "2027-03-28T00:00:00.000Z", "2027-03-28T07:00:00.000Z"],
		["Europe/London", "2027-10-30T23:00:00.000Z", "2027-10-31T08:00:00.000Z"],
	] as const)
		assert.deepEqual(
			plan(review, tz, Date.parse(planned), Date.parse(planned) + 1).map((r) => [utc(r.planned), utc(r.deadline)]),
			[[planned, deadline]],
			`${tz} ${planned}`,
		);
	// Every daily cycle keeps its ordinary day's local deadline on New York's two DST days.
	const hm = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).format(t);
	const deadlines = (c: (typeof CYCLES)[number], day: string) => plan(c, "America/New_York", zoned(day, "00:00", "America/New_York"), zoned(day, "23:59", "America/New_York") + 1).map((r) => hm(r.deadline));
	for (const c of CYCLES.filter((x) => x.period.every === "day")) for (const day of ["2027-03-14", "2027-11-07"]) assert.deepEqual(deadlines(c, day), deadlines(c, "2027-03-16"), `${c.name} on ${day}`);
});

test("G-33: an output parses only with every field of its schema, and a daily report that does not parse is refused", () => {
	const c = cycleNamed("venture.daily_review");
	assert.ok(c);
	assert.deepEqual(outputProblems(c, { state: "live", metric_changes: [], exceptions: [], tasks: [], staffing_requests: [], decisions: [] }), []);
	assert.deepEqual(outputProblems(c, { state: "live", metric_changes: [], exceptions: [], tasks: "none", staffing_requests: [], decisions: [] }), ["venture.daily_report.tasks is string, not array"]);
	assert.deepEqual(outputProblems(c, null), ["venture.daily_report is not an object"]);
	assert.ok(outputProblems(c, {}).length === 6);
});

test("the three cycles a hold can refuse record their held output with or without its refusal, and a refusal of another kind does not parse", () => {
	const held = CYCLES.filter((c) => c.held).map((c) => c.name);
	assert.deepEqual(held, ["self_hosted.version_check", "mail.subscriptions", "bank.feed"]);
	for (const name of held) {
		const c = cycleNamed(name)!;
		const output = c.held!.output;
		assert.deepEqual([outputProblems(c, output), outputProblems(c, { ...output, refused: ["stop", "audit"] })], [[], []], name);
		assert.deepEqual(outputProblems(c, { ...output, refused: "stop" }), [`${c.produces}.refused is string, not array`], name);
	}
	assert.deepEqual(CYCLES.filter((c) => c.held).map((c) => [c.name, c.held!.by]), [["self_hosted.version_check", ["stop"]], ["mail.subscriptions", ["stop", "audit"]], ["bank.feed", ["stop"]]], "the version check and the bank feed only read, so only the stop refuses them");
	assert.deepEqual(outputProblems(cycleNamed("mail.subscriptions")!, { renewed: 1 }), ["mail.subscriptions_kept.created is missing, not number"], "only refused may be absent");
});

test("Unit: an open chain break alerts the owner and holds the entity, and an unexplained effect alerts the Controller and the owner, holds treasury and opens the Controller's task", () => {
	assert.deepEqual(fire("audit", {}), [], "no findings, no alert");
	const a = fire("audit", { audit: { broken: [{ chain: "accounting", seq: 18, reason: "segment_mismatch", at: NOW }], unexplained: [{ ref: "processor:ch_a", connector: "processor", kind: "charge", at: NOW }] } });
	assert.deepEqual(a.map((x) => [x.key, x.to.map((r) => r.title), x.acts]), [
		["audit/broken/accounting/18/segment_mismatch", ["owner"], [{ act: "audit_hold" }]],
		["audit/unexplained/processor:ch_a", ["controller", "owner"], [{ act: "treasury_hold" }, { act: "controller_task", effect: { ref: "processor:ch_a", connector: "processor", kind: "charge" } }]],
	]);
	assert.equal(pass({ ...empty, audit: { broken: [], unexplained: [] } }, L).length, pass(empty, L).length, "the check is one more call at the end of the pass");
});

test("supervisor follows the chain: worker to GM, GM to director or CEO, agents to the CEO, the CEO to the owner", () => {
	assert.deepEqual(["worker", "qa", "gm", "controller", "ceo", "owner", "audit"].map((t) => supervisor(t as never)), ["gm", "gm", "ceo", "ceo", "owner", "owner", "platform_lead"]);
	assert.equal(supervisor("gm", true), "director");
});

test("G-79: a self-hosted tool whose latest backup failed alerts the Platform lead, keyed by that backup, until one succeeds", () => {
	const failed = { tool: "gitlab", at: NOW - H, ok: false, command: "office-backup-a", since: NOW - H };
	const a = fire("backups", { backups: [failed] });
	assert.deepEqual(to(a), ["platform_lead"]);
	assert.equal(a[0]?.key, `backups/gitlab/${new Date(NOW - H).toISOString()}`);
	assert.match(String(a[0]?.subject), /the gitlab backup office-backup-a failed at 2026-12-09 14:00 UTC/);
	assert.deepEqual(fire("backups", { backups: [{ ...failed, ok: true }] }), []);
	assert.deepEqual(fire("backups", { backups: [] }), []);
	assert.equal(pass({ ...empty, backups: [failed] }, L).filter((x) => x.check === "backups").length, 1, "the pass runs the check");
});

test("G-79: a self-hosted tool whose VM has run more than 26 hours since its last good backup alerts the Platform lead, keyed by that backup", () => {
	const good = NOW - 30 * H;
	const ran = (minutes: number, since: number | null = good) => fire("backups", { backups: [{ tool: "gitlab", at: good, ok: true, command: "office-backup-a", since: good }], ran: [{ tool: "gitlab", since, minutes }] });
	assert.deepEqual(ran(26 * 60), [], "26 hours of running is within the executor's ceiling");
	const a = ran(26 * 60 + 1);
	assert.deepEqual(to(a), ["platform_lead"]);
	assert.equal(a[0]?.key, `backups/gitlab/stale/${new Date(good).toISOString()}`);
	assert.match(String(a[0]?.subject), /the gitlab VM has run 26 hours with no good backup since 2026-12-08 09:00 UTC/);
	assert.equal(ran(27 * 60, null)[0]?.key, "backups/gitlab/stale/-", "with no good backup on record");
});

test("a claimed action with no outcome alerts the Platform lead once its capability's expiry and the landing bound have passed, keyed by its request", () => {
	const stuck = { request: "areq_1", kind: "gitlab.create_project", state: "executing", expires: NOW - LANDING_SECONDS * 1000 - 60_000, outcome: false };
	const a = fire("actions", { actions: [stuck] });
	assert.deepEqual(to(a), ["platform_lead"]);
	assert.deepEqual([a[0]?.key, a[0]?.acts], ["actions/gitlab.create_project/areq_1", []]);
	assert.match(String(a[0]?.subject), /gitlab.create_project request areq_1 has no outcome since its capability expired at 2026-12-09 13:59 UTC/);
	assert.match(String(fire("actions", { actions: [{ ...stuck, state: "ready", outcome: true }] })[0]?.subject), /has an outcome but is still ready since/);
	assert.deepEqual(fire("actions", { actions: [{ ...stuck, expires: NOW - LANDING_SECONDS * 1000 }] }), [], "a call may still land until the bound has passed");
	assert.deepEqual(fire("actions", { actions: [{ ...stuck, expires: NOW - 60_000 }] }), []);
	assert.deepEqual(fire("actions", {}), []);
	assert.equal(pass({ ...empty, now: NOW + DAY, actions: [stuck] }, L).filter((x) => x.check === "actions")[0]?.key, a[0]?.key, "a later pass keys it the same, so it raises nothing new");
});

test("the landing bound is at least every connector manifest's max_landing_seconds", () => {
	const root = fileURLToPath(new URL("../../..", import.meta.url));
	const bounds: [string, number][] = [];
	const walk = (dir: string): void => {
		for (const d of readdirSync(join(root, dir), { withFileTypes: true })) {
			const path = join(dir, d.name);
			if (d.isDirectory() && d.name !== "node_modules") walk(path);
			else if (d.name.endsWith(".json")) {
				const seconds = (JSON.parse(readFileSync(join(root, path), "utf8")) as { retry?: { max_landing_seconds?: number } }).retry?.max_landing_seconds;
				if (typeof seconds === "number") bounds.push([path, seconds]);
			}
		}
	};
	for (const dir of ["packages/connectors", "packages/executor"]) walk(dir);
	assert.ok(bounds.length >= 8, `found ${bounds.length} manifests`);
	assert.deepEqual(bounds.filter(([, n]) => n > LANDING_SECONDS), []);
	assert.equal(LANDING_SECONDS, Math.max(...bounds.map(([, n]) => n)), "the bound is the longest, not more");
});

test("G-54: an open ticket at its due time alerts its venture's GM, an S1 the CEO too, one alert per ticket per due time", () => {
	const due = NOW - H;
	const tickets = [
		{ id: "tkt_a", business: "biz_a", severity: "S2", due },
		{ id: "tkt_b", business: "biz_a", severity: "S1", due },
		{ id: "tkt_c", business: "biz_b", severity: "S1", due: NOW + H },
	];
	const raised = (now: number) => fire("tickets", { now, tickets }).map((a) => [a.key, a.to.map((r) => `${r.title} ${r.business}`)]);
	const at = new Date(due).toISOString();
	assert.deepEqual(raised(NOW), [
		[`tickets/biz_a/tkt_a/${at}`, ["gm biz_a"]],
		[`tickets/biz_a/tkt_b/${at}`, ["gm biz_a", "ceo null"]],
	]);
	// A later pass finds the same two keys, so it raises nothing new. tkt_c's due time has come by then, and only its own.
	assert.deepEqual(raised(NOW + 2 * H).slice(0, 2), raised(NOW));
	assert.deepEqual(raised(NOW + 2 * H).map(([k]) => k), [`tickets/biz_a/tkt_a/${at}`, `tickets/biz_a/tkt_b/${at}`, `tickets/biz_b/tkt_c/${new Date(NOW + H).toISOString()}`]);
	// A reopening restarts the due time: the ticket's new due time is a new alert.
	assert.deepEqual(fire("tickets", { tickets: [{ ...tickets[0]!, due: NOW - 1 }] }).map((a) => a.key), [`tickets/biz_a/tkt_a/${new Date(NOW - 1).toISOString()}`]);
	assert.ok(pass({ ...empty, tickets }, L).some((a) => a.check === "tickets"), "the pass runs the check");
});

test("G-47: a rebuild over an hour, or a scope past its flat index's size or search time, alerts the Platform lead", () => {
	const scope = (over: object = {}) => ({ scope: "portfolio", chunks: 100_000, seconds: 1_800, p95_ms: 200, ...over });
	// Silent: at every limit, with an hour spread over two scopes, and with no search timed.
	assert.deepEqual(fire("brain", { brain: [scope(), scope({ scope: "ventures/a", p95_ms: null })] }), []);
	assert.deepEqual(fire("brain", {}), []);
	const keys = (b: object[]) => fire("brain", { brain: b.map(scope) }).map((a) => a.key);
	assert.deepEqual(keys([{}, { scope: "ventures/a", seconds: 1_860 }]), ["brain/rebuild"], "the scopes' build times add up to 61 minutes");
	assert.deepEqual(keys([{ chunks: 100_001 }, { scope: "ventures/a", p95_ms: 200.1 }]), ["brain/scope/portfolio", "brain/scope/ventures/a"]);
	const [a] = fire("brain", { brain: [scope({ seconds: 3_660 })] });
	assert.deepEqual([a?.subject, to([a!])], ["the brain's nightly rebuild took 61 minutes (ADR 0002)", ["platform_lead"]]);
	assert.ok(pass({ ...empty, brain: [scope({ seconds: 3_660 })] }, L).some((x) => x.check === "brain"), "the pass runs the check");
});

test("G-36: a task type whose newest version failed its trials or its canary alerts the Platform lead and the owner", () => {
	const key = "ab".repeat(32);
	const stopped = [
		{ type: "gm.daily_review", key, stage: "shadow", at: NOW },
		{ type: "mail.inbound", key, stage: "canary", at: NOW },
	];
	assert.deepEqual(fire("evaluations", {}), []);
	const raised = fire("evaluations", { stopped });
	assert.deepEqual(raised.map((a) => [a.key, to([a])]), [
		["evaluations/gm.daily_review/shadow/abababababab", ["owner", "platform_lead"]],
		["evaluations/mail.inbound/canary/abababababab", ["owner", "platform_lead"]],
	]);
	assert.match(raised[0]!.subject, /^the changed gm\.daily_review failed its trials at .* UTC, so its tasks wait until its files or its model binding change$/);
	assert.match(raised[1]!.subject, /failed its first live runs/);
	assert.ok(pass({ ...empty, stopped }, L).some((a) => a.check === "evaluations"), "the pass runs the check");
});
