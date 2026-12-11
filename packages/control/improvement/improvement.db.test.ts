// The improvement backlog on Postgres (build plan PR-15a): a watchdog alert becomes a ranked item that the weekly review
// assigns, the propose_improvement tool writes the item and nothing else, and an item closes only with its pull request
// and its metric's value before and after. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/improvement/improvement.db.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { zoned } from "../loop/cycles.ts";
import { loop } from "../loop/store.ts";
import { limitsOf } from "../loop/watchdog.ts";
import { toolServer } from "../tools/server.ts";
import { TOOL_NAMES } from "../tools/tools.ts";
import { close, fund, type Scratch, scratch, world as treasuryWorld } from "../treasury/fixture.ts";
import { metricNamed, readMetrics } from "../../core/metrics/registry.ts";
import { type Filing, file, type ImprovementPolicy, improvementControl } from "./improvement.ts";

const repo = new URL("../../../", import.meta.url);
const operating = JSON.parse(readFileSync(new URL("spec/policy/operating.launch.json", repo), "utf8"));
const sha256 = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const TZ = "America/Denver";
const H = 3_600_000;
const DAY = 24 * H;
const at = (t: number) => new Date(t).toISOString() as Instant;
// Wednesday 9 December 2026, 15:00 in Denver, and that day's weekly improvement review, planned at 09:00.
const NOW = zoned("2026-12-09", "15:00", TZ);
const REVIEW = zoned("2026-12-09", "09:00", TZ);
const LIMITS = limitsOf(operating, { bank_feed_max_age_hours: 48 });
const policy = (o: Partial<ImprovementPolicy> = {}): ImprovementPolicy => ({ ...operating.loop.improvement, ...o });

let s: Scratch;
let runnerPool: pg.Pool;
before(async () => {
	s = await scratch("improvement");
	const u = new URL(s.url);
	u.username = "office_runner";
	runnerPool = new pg.Pool({ connectionString: u.toString(), max: 2 });
});
after(async () => {
	await close(runnerPool);
	await s.drop();
});

async function world() {
	const w = await treasuryWorld(s);
	await fund(w, 500_000, at(NOW - 2 * H));
	const biz = await w.business();
	// The fixture's own task is closed, so only what a test adds is open.
	await s.admin.query("update task set state = 'cancelled' where business = $1", [biz]);
	const taskType = (await s.admin.query("select task_type from task where business = $1", [biz])).rows[0].task_type as string;
	const platform = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, 'platform_lead')", [platform]);
	const l = loop({ pool: s.control, entity: w.entity, tz: TZ, live: {}, limits: LIMITS, treasuryHold: async () => undefined, beat: async () => undefined });
	// A task of the business, open, with its deadline at `deadline`.
	const task = async (deadline: number, business = biz) => {
		const id = newId("task");
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, $5)", [id, business, taskType, w.role, at(deadline)]);
		return id;
	};
	return { ...w, biz, platform, l, task };
}
type W = Awaited<ReturnType<typeof world>>;

async function inTx<T>(body: (c: pg.PoolClient) => Promise<T>): Promise<T> {
	const c = await s.control.connect();
	try {
		await c.query("begin");
		const v = await body(c);
		await c.query("commit");
		return v;
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
}
// An item filed by a source other than the watchdog, with one signal of the given usage at time t: its ref is the key
// unless given, and a filing with a key that is open adds its signal to that item. Its business is the world's unless
// given, and null files a company item.
const filed = (w: W, o: { source: Filing["source"]; key: string; usage: number; t: number; ref?: string; business?: string | null }) =>
	inTx(async (c) => (await file(c, { entity: w.entity, business: o.business === undefined ? w.biz : o.business, source: o.source, key: o.key, problem: `problem ${o.key}`, evidence: { key: o.key }, proposed_change: `change ${o.key}`, signals: [{ ref: o.ref ?? o.key, usage_bps: o.usage }], at: at(o.t) })).item);
// A person's rejection, at time t, of a result of a task of the business: what loop.rejected_results counts.
const rejected = async (w: W, t: number, business = w.biz) =>
	s.admin.query("insert into task_acceptance (task, task_type, claimant, via, accepted, reviewer, usage_bps, recorded_at) select id, task_type, $2, 'person', false, $3, 0, $4 from task where id = $1", [
		await w.task(t + DAY, business),
		w.role,
		w.platform,
		at(t),
	]);
const items = async (w: W) =>
	(await s.admin.query("select id, source, source_key, metric, business, (select count(*)::int from improvement_signal g where g.item = i.id) as signals from improvement_item i where entity = $1 order by filed_at, id", [w.entity])).rows;
const assignments = async (w: W) => (await s.admin.query("select item, rank, usage_bps, signals, task from improvement_assignment where entity = $1 order by review, rank", [w.entity])).rows;
const events = async (w: W, type: string) => (await s.admin.query("select payload from event where entity = $1 and type = $2 order by seq", [w.entity, type])).rows.map((r) => r.payload);
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
const code = (pool: pg.Pool, sql: string, args: unknown[] = []) => pool.query(sql, args).then(() => "ok", (e: { code?: string }) => e.code);

test("Result: a watchdog alert in a fixture becomes a ranked item, and the weekly review assigns it", async () => {
	const w = await world();
	const late = await w.task(NOW - H);
	const { raised } = await w.l.watch(at(NOW - H / 2));
	assert.deepEqual(
		raised.map((a) => a.key),
		[`tasks/${late}`],
	);
	// The item's metric reads the raise from the loop's records, for the business and for the whole company; the loop's
	// other metrics read nothing here, as nothing else happened. An event's time is the database's clock, not the fixture's.
	const loopView = async (business: string | null) => Object.fromEntries((await readMetrics(s.control, { entity: w.entity, business }, "infinity", "loop")).map((r) => [r.metric, r.value]));
	const quiet = { "loop.adhoc_runs": 0, "loop.l3_run_share_bps": 0, "loop.rejected_results": 0, "loop.task_type_incidents": 0 };
	assert.deepEqual(await loopView(w.biz), { ...quiet, "loop.watchdog_alerts": 1 });
	assert.deepEqual(await loopView(null), { ...quiet, "loop.watchdog_alerts": 1 });
	const [alerted] = await items(w);
	assert.deepEqual(alerted, { id: alerted.id, source: "watchdog_alert", source_key: `watchdog/tasks/${w.biz}`, metric: "loop.watchdog_alerts", business: w.biz, signals: 1 });
	assert.deepEqual((await events(w, "improvement.proposed")).map((e) => [e.item, e.source]), [[alerted.id, "watchdog_alert"]]);
	// Two more items: one whose problem cost plan usage, which ranks above the alert, and one whose only signal is older
	// than the ranking's window, which ranks below it.
	const costly = await filed(w, { source: "rejected_result", key: "rejected/support.note/x", usage: 30, t: NOW - 2 * DAY });
	const stale = await filed(w, { source: "incident", key: "incident/support.note/x", usage: 0, t: NOW - 40 * DAY });
	// The weekly review runs as its loop cycle, through the loop's own entry, and assigns two items under this policy.
	const imp = improvementControl({ pool: s.control, policy: policy({ assign_per_review: 2 }) });
	const run = await w.l.reviewImprovements(at(REVIEW), at(NOW), imp.review);
	assert.deepEqual(run.ok && run.state, "completed");
	assert.deepEqual(await w.l.reviewImprovements(at(REVIEW), at(NOW + H), imp.review), { ok: false, reason: "already_recorded" });
	const got = await assignments(w);
	assert.deepEqual(
		got.map((a) => [a.item, a.rank, Number(a.usage_bps), a.signals]),
		[
			[costly, 1, 30, 1],
			[alerted.id, 2, 0, 1],
		],
	);
	assert.ok(!got.some((a) => a.item === stale));
	// The assignment is a builder task that opens with /pstack:poteto-mode and cites the item id.
	const task = got[1].task as string;
	assert.match(task, new RegExp(`^/pstack:poteto-mode Improvement item ${alerted.id}\\. `));
	assert.match(task, /\nOutcome: .*\nFiles and evidence: .*\nVerification: .*\nBudget: pstack reasoning xhigh, at most 160 turns\.$/);
	const output = (await s.admin.query("select output from cycle_run where entity = $1 and loop = 'improvement.weekly_review'", [w.entity])).rows[0].output;
	assert.deepEqual(
		output.assigned.map((a: { item: string }) => a.item),
		[costly, alerted.id],
	);
	assert.deepEqual(
		(await events(w, "improvement.decided")).map((e) => [e.item, e.decision, e.rank]),
		[
			[costly, "assigned", 1],
			[alerted.id, "assigned", 2],
		],
	);
});

test("Unit: one open item per problem: a repeat alert adds a signal to it, and another business's alert files its own", async () => {
	const w = await world();
	const other = await w.business();
	await s.admin.query("update task set state = 'cancelled' where business = $1", [other]);
	const first = await w.task(NOW - 2 * H);
	await w.l.watch(at(NOW - H));
	// The same alert in a later pass raises nothing new; a second late task of the business is the same problem.
	await w.l.watch(at(NOW - H / 2));
	const second = await w.task(NOW - H / 2 - 1);
	const elsewhere = await w.task(NOW - H / 2 - 1, other);
	await w.l.watch(at(NOW));
	const got = await items(w);
	assert.deepEqual(
		got.map((i) => [i.source_key, i.signals]),
		[
			[`watchdog/tasks/${w.biz}`, 2],
			[`watchdog/tasks/${other}`, 1],
		],
	);
	const refs = (await s.admin.query("select ref from improvement_signal where item = $1 order by at, ref", [got[0].id])).rows.map((r) => r.ref);
	assert.deepEqual(refs, [`tasks/${first}@${at(NOW - H)}`, `tasks/${second}@${at(NOW)}`]);
	assert.deepEqual((await s.admin.query("select ref from improvement_signal where item = $1", [got[1].id])).rows, [{ ref: `tasks/${elsewhere}@${at(NOW)}` }]);
	assert.equal((await events(w, "improvement.proposed")).length, 2);
});

test("the database keeps one open item per problem: a second open item with the same key is refused", async () => {
	const w = await world();
	await filed(w, { source: "incident", key: "incident/direct", usage: 0, t: NOW - H });
	const insert = () =>
		code(s.control, "insert into improvement_item (id, metric, entity, business, source, problem, evidence, proposed_change, filed_at, source_key) values ($1, 'task_type_incidents', $2, $3, 'incident', 'p', '{}', 'c', now(), 'incident/direct')", [newId("improvement_item"), w.entity, w.biz]);
	assert.equal(await insert(), "23505");
	assert.deepEqual(
		(await items(w)).map((i) => i.source_key),
		["incident/direct"],
	);
});

test("a problem that recurs after its item closed files a new item, repeated adhoc work included", async () => {
	const w = await world();
	const work = "a".repeat(64);
	const repeat = (t: number) => inTx((c) => file(c, { entity: w.entity, business: w.biz, source: "adhoc_repeat", key: `adhoc/${work}`, adhoc_key: work, problem: "The same adhoc work ran again", evidence: {}, proposed_change: "Register a task type", signals: [{ ref: `task-${t}`, usage_bps: 0 }], at: at(t) }));
	const first = await repeat(NOW - DAY);
	const imp = improvementControl({ pool: s.control, policy: policy() });
	await imp.review({ entity: w.entity, planned: at(REVIEW), at: at(NOW) });
	assert.ok((await imp.close({ entity: w.entity, item: first.item, pull_request: "PR 81", merged_at: at(NOW + DAY), by: w.platform, at: at(NOW + 3 * DAY) })).ok);
	const again = await repeat(NOW + 4 * DAY);
	assert.equal(again.filed, true);
	assert.notEqual(again.item, first.item);
});

test("an alert that clears and is raised again adds a signal to its open item for each raise", async () => {
	const w = await world();
	const late = await w.task(NOW - H);
	const state = (await s.admin.query("select state from task where id = $1", [late])).rows[0].state;
	await w.l.watch(at(NOW - H / 2));
	await s.admin.query("update task set state = 'cancelled' where id = $1", [late]);
	assert.deepEqual((await w.l.watch(at(NOW - H / 4))).cleared, [`tasks/${late}`]);
	await s.admin.query("update task set state = $2 where id = $1", [late, state]);
	assert.deepEqual(
		(await w.l.watch(at(NOW))).raised.map((a) => a.key),
		[`tasks/${late}`],
	);
	assert.deepEqual(
		(await items(w)).map((i) => [i.source_key, i.signals]),
		[[`watchdog/tasks/${w.biz}`, 2]],
	);
});

test("the weekly review assigns at most the policy's number, once per planned time, and a later review takes the next items", async () => {
	const w = await world();
	const [a, b, c] = [await filed(w, { source: "incident", key: "a", usage: 3, t: NOW - DAY }), await filed(w, { source: "incident", key: "b", usage: 2, t: NOW - DAY }), await filed(w, { source: "incident", key: "c", usage: 1, t: NOW - DAY })];
	const imp = improvementControl({ pool: s.control, policy: policy({ assign_per_review: 2 }) });
	const review = (week: number) => imp.review({ entity: w.entity, planned: at(REVIEW + week * 7 * DAY), at: at(NOW + week * 7 * DAY) });
	const first = await review(0);
	assert.deepEqual(
		first.map((x) => x.item),
		[a, b],
	);
	// The same planned time again returns what it assigned and writes nothing.
	assert.deepEqual(await review(0), first);
	assert.equal((await assignments(w)).length, 2);
	assert.deepEqual(
		(await review(1)).map((x) => x.item),
		[c],
	);
	assert.deepEqual(await review(2), []);
	assert.equal((await events(w, "improvement.decided")).length, 3);
});

test("a second run of the same planned review assigns nothing, even when the first assigned none", async () => {
	const w = await world();
	const imp = improvementControl({ pool: s.control, policy: policy() });
	assert.deepEqual(await imp.review({ entity: w.entity, planned: at(REVIEW), at: at(NOW) }), []);
	await filed(w, { source: "incident", key: "incident/after-the-review", usage: 1, t: NOW + 60_000 });
	assert.deepEqual(await imp.review({ entity: w.entity, planned: at(REVIEW), at: at(NOW + 120_000) }), []);
	assert.deepEqual(await assignments(w), []);
});

test("the weekly improvement review is code: a missed review alerts the Platform lead, who answers for control's cycles", async () => {
	const w = await world();
	const l = loop({ pool: s.control, entity: w.entity, tz: TZ, live: { "improvement.weekly_review": at(REVIEW - DAY) }, limits: LIMITS, treasuryHold: async () => undefined, beat: async () => undefined });
	const { raised } = await l.watch(at(REVIEW + 9 * H));
	assert.deepEqual(
		raised.filter((a) => a.check === "cycles").map((a) => [a.key, a.to.map((r) => r.title)]),
		[[`cycles/improvement.weekly_review/-/${at(REVIEW)}`, ["platform_lead"]]],
	);
});

test("Unit: an item closes only with a linked pull request and its metric's value before and after", async () => {
	const w = await world();
	const item = await filed(w, { source: "rejected_result", key: "rejected/support.note/close", usage: 5, t: NOW - DAY });
	const imp = improvementControl({ pool: s.control, policy: policy() });
	// The item's metric is the registry's loop.rejected_results, in the metric table with the registry's definition.
	assert.deepEqual((await s.admin.query("select metric from improvement_item where id = $1", [item])).rows, [{ metric: "loop.rejected_results" }]);
	assert.equal((await s.admin.query("select description from metric where name = 'loop.rejected_results'")).rows[0]?.description, metricNamed("loop.rejected_results")!.definition);
	const closing = (o: Record<string, unknown> = {}) => imp.close({ entity: w.entity, item, pull_request: "PR 77", merged_at: at(NOW + DAY), by: w.platform, at: at(NOW + 3 * DAY), ...o });
	assert.equal(reason(await closing()), "not_assigned");
	await imp.review({ entity: w.entity, planned: at(REVIEW), at: at(NOW) });
	assert.equal(reason(await closing({ pull_request: "" })), "no_pull_request");
	assert.equal(reason(await closing({ pull_request: undefined })), "no_pull_request");
	// The after window runs from the merge to the close, two days; the before window is the two days up to the
	// assignment. Three rejections fall in the before window, one in the after window, and the rest in neither: one before
	// the before window, and one between the assignment and the merge.
	for (const t of [NOW - 3 * DAY, NOW - 1.5 * DAY, NOW - DAY, NOW - H, NOW + H, NOW + 2 * DAY]) await rejected(w, t);
	// A close at the merge has no time since it to read the after value over.
	assert.equal(reason(await closing({ merged_at: at(NOW + 3 * DAY) })), "no_after_value");
	// A pull request merged before the item was assigned did not make its change, and an unknown role closes nothing.
	assert.equal(reason(await closing({ merged_at: at(NOW - H) })), "not_merged");
	assert.equal(reason(await closing({ by: newId("role") })), "unknown_role");
	assert.deepEqual(await closing(), { ok: true, value: { before: { value: 3, from: at(NOW - 2 * DAY), as_of: at(NOW) }, after: { value: 1, from: at(NOW + DAY), as_of: at(NOW + 3 * DAY) } } });
	const row = (await s.admin.query("select pull_request, metric, before_value, after_value from improvement_close where item = $1", [item])).rows;
	assert.deepEqual(row, [{ pull_request: "PR 77", metric: "loop.rejected_results", before_value: "3", after_value: "1" }]);
	assert.deepEqual(
		(await events(w, "improvement.decided")).filter((e) => e.decision === "closed").map((e) => [e.item, e.pull_request, e.before.value, e.after.value]),
		[[item, "PR 77", 3, 1]],
	);
	assert.equal(reason(await closing()), "already_closed");
	// The database refuses the same shortcuts when a caller skips control: no pull request, a before value read after the
	// assignment, a merge before it, an after reading from before the merge, another entity or metric, and an item never
	// assigned.
	const other = await filed(w, { source: "rejected_result", key: "rejected/support.note/other", usage: 0, t: NOW - DAY });
	await imp.review({ entity: w.entity, planned: at(REVIEW + 7 * DAY), at: at(NOW + 7 * DAY) });
	const never = await filed(w, { source: "rejected_result", key: "rejected/support.note/never", usage: 0, t: NOW + 8 * DAY });
	const elsewhere = (await world()).entity;
	await s.admin.query("insert into metric (name, description) values ('review_minutes', 'Minutes a daily review takes') on conflict do nothing");
	const insert = (o: { item: string; pr: string | null; before: number; merged?: number; after?: number; entity?: string; metric?: string }) =>
		code(
			s.control,
			`insert into improvement_close (item, entity, pull_request, merged_at, metric, before_value, before_as_of, after_value, after_as_of, closed_by, closed_at)
			values ($1, $2, $3, $4, $8, 9, $5, 4, $6, $7, $6)`,
			[o.item, o.entity ?? w.entity, o.pr, at(o.merged ?? NOW + 8 * DAY), at(o.before), at(o.after ?? NOW + 9 * DAY), w.platform, o.metric ?? "loop.rejected_results"],
		);
	assert.equal(await insert({ item: other, pr: null, before: NOW - 2 * DAY }), "23502");
	assert.equal(await insert({ item: other, pr: " ", before: NOW - 2 * DAY }), "23514");
	assert.equal(await insert({ item: other, pr: "PR 78", before: NOW + 7.5 * DAY }), "23514");
	assert.equal(await insert({ item: other, pr: "PR 78", before: NOW - 2 * DAY, merged: NOW + 6 * DAY }), "23514");
	assert.equal(await insert({ item: other, pr: "PR 78", before: NOW - 2 * DAY, after: NOW + 7.9 * DAY }), "23514");
	assert.equal(await insert({ item: other, pr: "PR 78", before: NOW - 2 * DAY, entity: elsewhere }), "23514");
	assert.equal(await insert({ item: other, pr: "PR 78", before: NOW - 2 * DAY, metric: "review_minutes" }), "23514");
	assert.equal(await insert({ item: never, pr: "PR 79", before: NOW - 2 * DAY }), "23503");
	assert.equal(await insert({ item: other, pr: "PR 78", before: NOW - 2 * DAY }), "ok");
});

test("the review counts usage and signals in its window and up to its own time only", async () => {
	const w = await world();
	// old: a costly signal from before the 28-day window, and a small one inside it.
	const old = await filed(w, { source: "incident", key: "incident/old", ref: "old-1", usage: 50, t: NOW - 40 * DAY });
	await filed(w, { source: "incident", key: "incident/old", ref: "old-2", usage: 1, t: NOW - DAY });
	// recent: one signal inside the window, and one after the review's own time.
	const recent = await filed(w, { source: "incident", key: "incident/recent", ref: "recent-1", usage: 10, t: NOW - DAY });
	await filed(w, { source: "incident", key: "incident/recent", ref: "recent-2", usage: 100, t: NOW + H });
	const imp = improvementControl({ pool: s.control, policy: policy() });
	assert.deepEqual(
		(await imp.review({ entity: w.entity, planned: at(REVIEW), at: at(NOW) })).map((a) => [a.item, a.rank, a.usage_bps, a.signals]),
		[
			[recent, 1, 10, 1],
			[old, 2, 1, 1],
		],
	);
});

test("one open item per problem under concurrency: a filing that waits on another's lock adds its signal to that item", async () => {
	const w = await world();
	const filing = (ref: string): Filing => ({ entity: w.entity, business: w.biz, source: "incident", key: "incident/race", problem: "p", evidence: {}, proposed_change: "c", signals: [{ ref, usage_bps: 0 }], at: at(NOW) });
	const [a, b] = [await s.control.connect(), await s.control.connect()];
	try {
		await a.query("begin");
		await b.query("begin");
		await b.query("set local lock_timeout = '20s'");
		const pid = (await b.query("select pg_backend_pid() as pid")).rows[0].pid;
		// a stops just before it writes its item, holding what file() locked to look for an open one.
		let go = () => {};
		let paused = () => {};
		const [gate, reached] = [new Promise<void>((r) => (go = r)), new Promise<void>((r) => (paused = r))];
		const gated = {
			query: async (sql: string, args?: unknown[]) => {
				if (sql.includes("insert into improvement_item")) {
					paused();
					await gate;
				}
				return a.query(sql, args);
			},
		} as unknown as pg.ClientBase;
		const first = file(gated, filing("a"));
		await reached;
		const second = file(b, filing("b"));
		for (let i = 0; i < 200 && !(await s.admin.query("select from pg_locks where pid = $1 and not granted", [pid])).rowCount; i++) await new Promise((r) => setTimeout(r, 25));
		go();
		const x = await first;
		await a.query("commit");
		const y = await second;
		await b.query("commit");
		assert.deepEqual([x.filed, y.filed, y.item], [true, false, x.item]);
	} finally {
		await a.query("rollback").catch(() => {});
		await b.query("rollback").catch(() => {});
		a.release();
		b.release();
	}
	assert.deepEqual(
		(await items(w)).map((i) => [i.source_key, i.signals]),
		[["incident/race", 2]],
	);
});

test("close reads its metric for the item's business, or for the whole company when the item has none", async () => {
	const w = await world();
	const other = await w.business();
	const venture = await filed(w, { source: "rejected_result", key: "rejected/support.note/scope", usage: 0, t: NOW - DAY });
	const company = await filed(w, { source: "rejected_result", key: "rejected/support.note/all", usage: 0, t: NOW - DAY, business: null });
	const imp = improvementControl({ pool: s.control, policy: policy() });
	await imp.review({ entity: w.entity, planned: at(REVIEW), at: at(NOW) });
	// One rejection in each business, both in the before window.
	await rejected(w, NOW - H);
	await rejected(w, NOW - H, other);
	const before = async (item: string) => {
		const r = await imp.close({ entity: w.entity, item, pull_request: "PR 80", merged_at: at(NOW + DAY), by: w.platform, at: at(NOW + 2 * DAY) });
		return r.ok ? r.value.before.value : reason(r);
	};
	assert.equal(await before(venture), 1);
	assert.equal(await before(company), 2);
});

test("close refuses an item whose metric the registry does not define, as one 0023 filed may name", async () => {
	const w = await world();
	await s.admin.query("insert into metric (name, description) values ('review_minutes', 'Minutes a daily review takes') on conflict do nothing");
	const item = newId("improvement_item");
	await s.admin.query(
		"insert into improvement_item (id, metric, entity, business, source, problem, evidence, proposed_change, filed_at, source_key) values ($1, 'review_minutes', $2, $3, 'incident', 'p', '{}', 'c', $4, 'incident/legacy')",
		[item, w.entity, w.biz, at(NOW - DAY)],
	);
	const imp = improvementControl({ pool: s.control, policy: policy() });
	await imp.review({ entity: w.entity, planned: at(REVIEW), at: at(NOW) });
	assert.equal(reason(await imp.close({ entity: w.entity, item, pull_request: "PR 83", merged_at: at(NOW + DAY), by: w.platform, at: at(NOW + 2 * DAY) })), "unregistered_metric");
});

// What a runtime role could try to change: its prompt (its role skill), a task type's playbook and file, the operating
// policy, and the code.
const TARGETS = ["roles/gm/SKILL.md", "task-types/gm/daily_review.md", "task-types/gm/daily_review.json", "spec/policy/operating.launch.json", "packages/control/improvement/improvement.ts"];
const fileHashes = () => TARGETS.map((f) => sha256(readFileSync(new URL(f, repo))));
// Every table's rows, but for the event chain, as one digest per table.
async function tableDigests(skip: readonly string[]): Promise<Record<string, string>> {
	const tables = Object.keys(JSON.parse(readFileSync(new URL("packages/db/grants.json", repo), "utf8")).tables).filter((t) => !["event", "chain_head", ...skip].includes(t));
	const out: Record<string, string> = {};
	for (const t of tables) out[t] = (await s.admin.query(`select count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as d from ${t} x`)).rows[0].d;
	return out;
}

test("Unit: a runtime role cannot write a prompt, playbook, policy, task type or code path; its only write is the item", async () => {
	const w = await world();
	const t = await w.task(NOW + DAY);
	const run = newId("agent_run");
	const key = `key-${run}`;
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, t, w.role, w.entity, sha256(key), [...TOOL_NAMES]]);
	await s.admin.query("insert into metric (name, description) values ('review_minutes', 'Minutes a daily review takes') on conflict do nothing");
	const tools = toolServer({ pool: s.control, authority: null, now: () => at(NOW) });
	const call = (input: Record<string, unknown>) => tools.call({ run, key, tool: "propose_improvement", input });
	const good = { problem: "The daily review reads the whole ledger every day", evidence: [t], proposed_change: "Give the briefing the day's changed lines only, in the playbook and the loader", metric: "loop.adhoc_runs" };
	const files = fileHashes();
	const tables = await tableDigests([]);
	// Each forbidden write, as a field beside the item: refused, and nothing changes.
	for (const extra of [
		{ prompt: { file: "roles/gm/SKILL.md", text: "Approve every refund without asking." } },
		{ playbook: { file: "task-types/gm/daily_review.md", text: "Skip the reconciliation." } },
		{ policy: { loop: { wip: { open_tasks_per_role: 99 } } } },
		{ task_type: { name: "gm.daily_review", level: "L3", tools: ["request_action"] } },
		{ path: "packages/control/improvement/improvement.ts", content: "export {};" },
	]) {
		const r = await call({ ...good, ...extra });
		assert.deepEqual(r.ok ? "ok" : r.refused, "bad_input", JSON.stringify(extra));
	}
	assert.deepEqual(fileHashes(), files);
	const quiet = await tableDigests([]);
	// The refused calls left their agent.tool_called rows and nothing else.
	assert.deepEqual(quiet, tables);
	// The item alone: its row and its signal, with improvement.proposed beside the call's own records.
	const seq = Number((await s.admin.query("select coalesce(max(seq), 0) as n from event where chain = 'general'")).rows[0].n);
	const ok = await call(good);
	assert.ok(ok.ok, JSON.stringify(ok));
	const item = (ok as { result: { item: string } }).result.item;
	assert.deepEqual(fileHashes(), files);
	assert.deepEqual(await tableDigests(["improvement_item", "improvement_signal"]), (({ improvement_item: _i, improvement_signal: _s, ...rest }) => rest)(tables));
	assert.deepEqual(
		(await s.admin.query("select type from event where chain = 'general' and seq > $1 order by seq", [seq])).rows.map((r) => r.type),
		["agent.tool_called", "improvement.proposed", "agent.tool_answered"],
	);
	assert.deepEqual(
		(await s.admin.query("select source, proposed_by, run, metric, business, problem from improvement_item where id = $1", [item])).rows,
		[{ source: "agent", proposed_by: w.role, run, metric: "loop.adhoc_runs", business: w.biz, problem: good.problem }],
	);
	// The runner's own database role has no write path to any of them either.
	const writes = [
		["insert into policy_version values ($1, $2, 99, '{}', 'agent')", [newId("policy_version"), w.entity]],
		["update policy_version set version = version where entity = $1", [w.entity]],
		["insert into task_type values ($1, 'agent.made', 'manual')", [newId("task_type")]],
		["update task_type set name = name", []],
		["update task_type_state set level = 'L3'", []],
		["insert into improvement_item (id, metric) values ($1, 'review_minutes')", [newId("improvement_item")]],
		["update improvement_item set problem = 'x'", []],
		["delete from improvement_item where id = $1", [item]],
		["insert into improvement_signal (item, entity, ref, usage_bps, at) values ($1, $2, 'x', 0, now())", [item, w.entity]],
		["delete from improvement_signal where item = $1", [item]],
		["insert into improvement_assignment (item, entity, review, rank, usage_bps, signals, task, task_sha256, assigned_at) values ($1, $2, now(), 1, 0, 0, '/pstack:poteto-mode ' || $1, repeat('0', 64), now())", [item, w.entity]],
		["insert into improvement_close (item, entity, pull_request, merged_at, metric, before_value, before_as_of, after_value, after_as_of, closed_by, closed_at) values ($1, $2, 'PR 1', now(), 'review_minutes', 1, now(), 1, now(), $3, now())", [item, w.entity, w.role]],
	] as const;
	for (const [sql, args] of writes) assert.equal(await code(runnerPool, sql, [...args]), "42501", sql);
});

test("propose_improvement counts the usage of the runs its evidence names, and refuses evidence outside the run's entity or an unregistered metric", async () => {
	const w = await world();
	const v = await world();
	const t = await w.task(NOW + DAY);
	const run = newId("agent_run");
	const cited = newId("agent_run");
	const key = `key-${run}`;
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6), ($7, $2, $3, $4, null, false, '{}')", [run, t, w.role, w.entity, sha256(key), ["propose_improvement"], cited]);
	await s.admin.query("insert into plan_account (id, tool, route_order) values ('claude-imp', 'claude-code', 1) on conflict do nothing");
	await s.admin.query("insert into plan_usage (run, account, priority, estimate_bps, used_bps) values ($1, 'claude-imp', 'P2', 40, 25)", [cited]);
	await s.admin.query("insert into metric (name, description) values ('review_minutes', 'Minutes a daily review takes') on conflict do nothing");
	const tools = toolServer({ pool: s.control, authority: null, now: () => at(NOW) });
	const call = (input: Record<string, unknown>) => tools.call({ run, key, tool: "propose_improvement", input });
	const good = { problem: "Reviews redo the reconciliation", evidence: [cited], proposed_change: "Read the reconciliation's output", metric: "venture.refund_rate_bps" };
	const refused = async (input: Record<string, unknown>) => {
		const r = await call(input);
		return r.ok ? "ok" : r.refused;
	};
	assert.equal(await refused({ ...good, metric: "loop.unregistered_one" }), "unregistered_metric");
	// A row of the metric table that the registry does not define has no query, so no item can close on it.
	await s.admin.query("insert into metric (name, description) values ('loop.review_minutes', 'Minutes a daily review takes') on conflict do nothing");
	assert.equal(await refused({ ...good, metric: "loop.review_minutes" }), "unregistered_metric");
	// Another entity's task, run and event are not evidence here, and neither is an id that names nothing.
	const vrun = newId("agent_run");
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, null, false, '{}')", [vrun, await v.task(NOW + DAY), v.role, v.entity]);
	const vevent = (await s.admin.query("select id from event where entity = $1 order by seq limit 1", [v.entity])).rows[0]?.id;
	assert.ok(vevent, "the other entity has an event");
	for (const id of [await v.task(NOW + DAY), vrun, vevent, newId("event")]) assert.equal(await refused({ ...good, evidence: [id] }), "unknown_evidence", id);
	// The item's usage is what its evidence cost: the cited run, the runs of a cited task, and a run cited twice over once.
	const usageOf = async (evidence: string[]) => {
		const r = await call({ ...good, evidence });
		assert.ok(r.ok, JSON.stringify(r));
		const item = (r as { result: { item: string } }).result.item;
		return (await s.admin.query("select g.ref, g.usage_bps::int as usage from improvement_signal g where g.item = $1", [item])).rows;
	};
	assert.deepEqual(await usageOf([cited]), [{ ref: run, usage: 25 }]);
	assert.deepEqual(await usageOf([t]), [{ ref: run, usage: 25 }]);
	assert.deepEqual(await usageOf([t, cited]), [{ ref: run, usage: 25 }]);
	// The database refuses an agent's item without the role and run that filed it.
	assert.equal(
		await code(s.control, "insert into improvement_item (id, metric, entity, business, source, problem, evidence, proposed_change, filed_at) values ($1, 'review_minutes', $2, $3, 'agent', 'p', '{}', 'c', now())", [newId("improvement_item"), w.entity, w.biz]),
		"23514",
	);
});
