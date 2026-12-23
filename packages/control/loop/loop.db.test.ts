// The loop on Postgres: missed cycles and their alerts, the daily money check and its hold (G-15), the GM gate of
// G-33, the weekly isolation test (G-27), the console's read, and the watchdog pass at 10,000 open tasks.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/loop/loop.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadavg } from "node:os";
import pg from "pg";
import { after, before, test } from "../../db/db-test.ts";
import { type ActionRequestId, type CeilingId, type ConnectorId, type LegalEntityId, newId, type OwnerExceptionId, type ReservationId, type RoleId } from "../../core/ids.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import { type FeedSource, reconcile } from "../../audit/reconcile.ts";
import { append as auditAppend } from "../../audit/trail.ts";
import { isolationReport } from "../../connectors/m365-mail/isolation.ts";
import { capabilityCalls } from "../../executor/infra/claim.ts";
import { backupRecord, latestBackup } from "../../executor/infra/record.ts";
import { accountability } from "../accountability/accountability.ts";
import { authority } from "../authority/authority.ts";
import { loadTaskTypes } from "../tasks/load.ts";
import { taskControl } from "../tasks/tasks.ts";
import { close, fund, type Scratch, scratch, vectors, world as treasuryWorld } from "../treasury/fixture.ts";
import { dayOf, zoned } from "./cycles.ts";
import type { Heartbeat } from "./heartbeat.ts";
import { isolationTest } from "./mail.ts";
import { moneyProblems } from "./money.ts";
import { type Clock, loop, type LoopConfig, loopStatus, noProjects, recordNoProject, reviewMissed, UNEXPLAINED_TASK_TYPE, type UpgradeDue, watchEvery } from "./store.ts";
import { LANDING_SECONDS, limitsOf } from "./watchdog.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const TZ = "America/Denver";
const H = 3_600_000;
const at = (t: number) => new Date(t).toISOString() as Instant;
// A time as alert subjects and run reasons show it: to the minute, in UTC.
const minute = (t: number) => `${at(t).slice(0, 16).replace("T", " ")} UTC`;
// Wednesday 9 December 2026, 15:00 in Denver.
const NOW = zoned("2026-12-09", "15:00", TZ);
const LIMITS = limitsOf(operating, { bank_feed_max_age_hours: 48 });

let s: Scratch;
let consolePool: pg.Pool;
// The audit job's role, which records verdicts and unexplained effects.
let auditPool: pg.Pool;
before(async () => {
	s = await scratch("loop");
	const u = new URL(s.url);
	u.username = "office_console";
	consolePool = new pg.Pool({ connectionString: u.toString(), max: 2 });
	u.username = "office_audit";
	auditPool = new pg.Pool({ connectionString: u.toString(), max: 2 });
});
after(async () => {
	await close(consolePool);
	await close(auditPool);
	await s.drop();
});

async function world(live: Record<string, Instant> = {}, funded = true, pool: pg.Pool = s.control, tz = TZ) {
	const w = await treasuryWorld(s);
	if (funded) await fund(w, 500_000, at(NOW - 2 * H));
	const business = await w.business();
	// The fixture's own task is closed, so only what a test adds is open. It is cancelled, not done, since done needs an
	// acceptance of one of its runs (G-34).
	await s.admin.query("update task set state = 'cancelled' where business = $1", [business]);
	const role: Record<string, RoleId> = {};
	for (const t of ["owner", "ceo", "controller", "compliance", "platform_lead"]) {
		role[t] = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, null, $2)", [role[t], t]);
	}
	const a = authority({ pool, entity: w.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	// The heartbeat store: each write, in order.
	const beats: [Heartbeat, Instant][] = [];
	const l = loop({
		pool,
		entity: w.entity,
		tz,
		live,
		limits: LIMITS,
		treasuryHold: async (t, c) => a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "treasury", by: role.controller as RoleId, at: t }, c),
		beat: async (b, t) => void beats.push([b, t]),
	});
	return { ...w, biz: business, role, a, l, beats };
}

const events = async (entity: LegalEntityId, type: string) => (await s.admin.query("select payload from event where entity = $1 and type = $2 order by seq", [entity, type])).rows.map((r) => r.payload);
const holds = async (entity: LegalEntityId) => (await s.admin.query("select scope, scope_ref, class from hold where released_at is null and scope_ref = $1", [entity])).rows;

test("Unit: a cycle past its deadline records cycle.missed and alerts the cycle owner's supervisor, once", async () => {
	const w = await world({ "reconcile.daily": at(NOW - 30 * H) });
	const first = await w.l.watch(at(NOW));
	// Wednesday's reconciliation was due at 07:00 and nothing recorded it.
	const runs = (await s.admin.query("select loop, state, reason, planned_at from cycle_run where entity = $1 order by planned_at", [w.entity])).rows;
	assert.deepEqual(runs.map((r) => [r.loop, r.state, r.reason, r.planned_at.toISOString()]), [
		["reconcile.daily", "missed", "deadline passed", new Date(zoned("2026-12-09", "00:00", TZ)).toISOString()],
	]);
	assert.equal((await events(w.entity, "cycle.missed")).length, 1);
	assert.deepEqual(first.raised.map((x) => x.to.map((r) => r.title)), [["ceo"]], "the Controller's supervisor");
	assert.deepEqual(await events(w.entity, "watchdog.alert").then((e) => e.map((p) => [p.check, p.state])), [["cycles", "open"]]);
	const again = await w.l.watch(at(NOW + 60_000));
	assert.deepEqual([again.raised, again.cleared], [[], []], "a later pass raises nothing new");
	// The run's late output is refused as its output: the run stays missed, and a second cycle.missed keeps the output.
	assert.deepEqual(await w.l.complete("reconcile.daily", null, at(zoned("2026-12-09", "00:00", TZ)), { matched: 1, suspense: [] }, at(NOW + 2 * 60_000)).then((r) => r.ok && r.state), "missed");
	assert.deepEqual((await s.admin.query("select state, reason from cycle_run where entity = $1", [w.entity])).rows, [{ state: "missed", reason: "deadline passed" }]);
	assert.deepEqual((await events(w.entity, "cycle.missed")).map((p) => [p.reason, p.output]), [["deadline_passed", undefined], ["output_late", { matched: 1, suspense: [] }]]);
	// The next day's run completes on time, and the alert clears.
	const next = at(zoned("2026-12-10", "00:00", TZ));
	assert.deepEqual((await w.l.complete("reconcile.daily", null, next, { matched: 3, suspense: [] }, at(zoned("2026-12-10", "06:00", TZ)))).ok, true);
	// A run recorded completed takes no later output.
	assert.deepEqual(await w.l.complete("reconcile.daily", null, next, { matched: 4, suspense: [] }, at(zoned("2026-12-10", "07:30", TZ))), { ok: false, reason: "already_recorded" });
	const later = await w.l.watch(at(zoned("2026-12-10", "08:00", TZ)));
	assert.equal(later.cleared.length, 1);
	assert.deepEqual((await loopStatus(consolePool, w.entity)).alerts, []);
});

test("Unit: output that arrives after its deadline, before the watchdog's pass, records cycle.missed; output by the deadline completes", async () => {
	const w = await world({ "reconcile.daily": at(NOW - 30 * H) });
	// Wednesday's run is due at 07:00 and its output comes at 07:10.
	const late = await w.l.complete("reconcile.daily", null, at(zoned("2026-12-09", "00:00", TZ)), { matched: 1, suspense: [] }, at(zoned("2026-12-09", "07:10", TZ)));
	assert.deepEqual(late.ok && late.state, "missed");
	assert.equal((await events(w.entity, "cycle.completed")).length, 0);
	assert.deepEqual((await events(w.entity, "cycle.missed")).map((p) => p.reason), ["output_late"]);
	const row = (await s.admin.query("select state, output, reason from cycle_run where entity = $1", [w.entity])).rows;
	assert.deepEqual(row, [{ state: "missed", output: null, reason: `output after its deadline ${minute(zoned("2026-12-09", "07:00", TZ))}` }]);
	// Thursday's output comes at 07:00 sharp, which is by the deadline.
	const onTime = await w.l.complete("reconcile.daily", null, at(zoned("2026-12-10", "00:00", TZ)), { matched: 1, suspense: [] }, at(zoned("2026-12-10", "07:00", TZ)));
	assert.deepEqual(onTime.ok && onTime.state, "completed");
});

test("Unit: the tick runs a pass every watchdog interval, each pass writes the watchdog heartbeat, and a completed daily review writes the daily-report one", async () => {
	const w = await world({ "reconcile.daily": at(NOW - 30 * H), "venture.daily_review": at(NOW - 30 * H) });
	let now = NOW;
	const ticks: { ms: number; tick: () => void }[] = [];
	const clock: Clock = { now: () => at(now), every: (ms, tick) => (ticks.push({ ms, tick }), () => ticks.splice(0)) };
	const failed: unknown[] = [];
	const stop = watchEvery(w.l, operating.loop.watchdog_interval_minutes, clock, (e) => failed.push(e));
	assert.deepEqual(ticks.map((t) => t.ms), [15 * 60_000], "every loop.watchdog_interval_minutes");
	const tick = async () => {
		const n = w.beats.length;
		ticks[0]?.tick();
		for (let i = 0; i < 200 && w.beats.length === n && !failed.length; i++) await new Promise((r) => setTimeout(r, 25));
	};
	await tick();
	now += 15 * 60_000;
	await tick();
	assert.deepEqual(failed, []);
	assert.deepEqual(w.beats, [["watchdog", at(NOW)], ["watchdog", at(NOW + 15 * 60_000)]]);
	assert.deepEqual((await events(w.entity, "cycle.missed")).map((p) => p.cycle).sort(), ["reconcile.daily", "venture.daily_review"], "the first tick's pass recorded the misses");
	// Thursday's daily review: an output that fails its schema writes no heartbeat; one that parses does.
	const planned = at(zoned("2026-12-10", "00:00", TZ));
	const report = { state: "operating", metric_changes: [], exceptions: [], tasks: [], staffing_requests: [], decisions: [] };
	const other = await w.business();
	assert.deepEqual(await w.l.complete("venture.daily_review", other, planned, { ...report, tasks: "none" }, at(zoned("2026-12-10", "08:00", TZ))).then((r) => r.ok && r.state), "missed");
	assert.equal(w.beats.length, 2);
	assert.deepEqual(await w.l.complete("venture.daily_review", w.biz, planned, report, at(zoned("2026-12-10", "08:30", TZ))).then((r) => r.ok && r.state), "completed");
	assert.deepEqual(w.beats.at(-1), ["daily-report", at(zoned("2026-12-10", "08:30", TZ))]);
	// Other cycles write none.
	assert.deepEqual(await w.l.complete("reconcile.daily", null, planned, { matched: 1, suspense: [] }, at(zoned("2026-12-10", "06:00", TZ))).then((r) => r.ok && r.state), "completed");
	assert.equal(w.beats.length, 3);
	stop();
	assert.equal(ticks.length, 0, "stop ends the schedule");
});

test("Unit: a tick whose pass throws reports it, and the next tick runs a pass", async () => {
	const beats: Instant[] = [];
	let fail = true;
	const fake = { watch: async (t: Instant) => (fail ? Promise.reject(new Error("database down")) : void beats.push(t)) };
	let tick = () => {};
	const failed: unknown[] = [];
	watchEvery(fake as never, 15, { now: () => at(NOW), every: (_ms, t) => ((tick = t), () => {}) }, (e) => failed.push(e));
	tick();
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(failed.length, 1);
	fail = false;
	tick();
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(beats, [at(NOW)]);
});

test("Unit: a second miss of a cycle in a week alerts the owner", async () => {
	const w = await world({ "reconcile.daily": at(NOW - 4 * 24 * H) });
	const r = await w.l.watch(at(NOW));
	assert.deepEqual(r.raised.flatMap((x) => x.to.map((t) => t.title)).sort(), ["ceo", "owner"]);
	assert.equal((await events(w.entity, "cycle.missed")).length, 4, "each day's run is recorded missed");
});

test("G-33: a daily report that fails its schema records cycle.missed, and the GM's next P2 task is refused while a P0 still runs", async () => {
	const w = await world({ "venture.daily_review": at(NOW - 2 * H) });
	const planned = at(zoned("2026-12-09", "00:00", TZ));
	const by = at(zoned("2026-12-09", "08:00", TZ));
	const bad = await w.l.complete("venture.daily_review", w.biz, planned, { state: "operating", metric_changes: [], exceptions: [], tasks: "none", staffing_requests: [], decisions: [] }, by);
	assert.deepEqual(bad.ok && bad.state, "missed");
	const missed = await events(w.entity, "cycle.missed");
	assert.deepEqual([missed[0]?.reason, missed[0]?.problems], ["output_invalid", ["venture.daily_report.tasks is string, not array"]]);
	assert.equal((await events(w.entity, "cycle.completed")).length, 0);
	// taskControl's open asks this before it takes a GM's P1 to P3 task (G-33).
	const missedFor = (business: string, when: number) => reviewMissed(s.control, { entity: w.entity, business, tz: TZ, at: when });
	assert.equal(await missedFor(w.biz, NOW), true);
	// Another business, whose review completed, dispatches as usual; so does this one the next day.
	const other = await w.business();
	assert.deepEqual((await w.l.complete("venture.daily_review", other, planned, { state: "operating", metric_changes: [], exceptions: [], tasks: [], staffing_requests: [], decisions: [] }, by)).ok, true);
	assert.equal(await missedFor(other, NOW), false);
	assert.equal(await missedFor(w.biz, zoned("2026-12-10", "00:30", TZ)), false);
});

test("The research business is no venture: no business cycle is planned or missed for it (03)", async () => {
	const w = await world({ "venture.daily_review": at(NOW - 30 * H) });
	const research = newId("business");
	await s.admin.query("insert into business (id, entity, name, state, research) values ($1, $2, 'Research', 'incubating', true)", [research, w.entity]);
	assert.deepEqual([...new Set((await w.l.snapshot(at(NOW))).runs.map((r) => r.business))], [w.biz]);
	await w.l.watch(at(NOW));
	assert.deepEqual((await s.admin.query("select distinct business from event where entity = $1 and type = 'cycle.missed'", [w.entity])).rows.map((r) => r.business), [w.biz]);
});

test("Unit and G-15: a planted invariant break places a treasury hold, and moving $10 between envelopes passes checkInvariants but fails the diff", async () => {
	const w = await world({ "money.invariants": at(NOW - 2 * H) });
	const planned = at(zoned("2026-12-09", "07:00", TZ));
	const clean = await w.l.moneyCheck(planned, at(zoned("2026-12-09", "07:30", TZ)));
	assert.deepEqual(clean.problems, [], "the rows equal the replayed events");
	assert.deepEqual(await holds(w.entity), []);
	await s.admin.query("update envelope set remaining_cents = remaining_cents - 1000 where entity = $1 and category = 'research'", [w.entity]);
	await s.admin.query("update envelope set remaining_cents = remaining_cents + 1000 where entity = $1 and category = 'pilot'", [w.entity]);
	const moved = await w.l.moneyCheck(at(zoned("2026-12-10", "07:00", TZ)), at(zoned("2026-12-10", "07:30", TZ)));
	assert.ok(moved.problems.length === 2 && moved.problems.every((p) => p.startsWith("envelope ")), moved.problems.join("; "));
	assert.deepEqual(await holds(w.entity), [{ scope: "entity", scope_ref: w.entity, class: "treasury" }]);
	assert.deepEqual(moved.alerts.map((x) => [x.check, x.to.map((t) => t.title)]), [["money", ["owner"]]]);
	// A break that fails the invariants themselves: cleared cash below what the envelopes hold.
	await s.admin.query("update treasury set cleared_cents = 0 where entity = $1", [w.entity]);
	const broken = await w.l.moneyCheck(at(zoned("2026-12-11", "07:00", TZ)), at(zoned("2026-12-11", "07:30", TZ)));
	assert.ok(broken.problems.some((p) => p.startsWith("invariant: ")), broken.problems.join("; "));
	assert.equal((await holds(w.entity)).length, 2, "each failed day's alert places its hold");
});

test("G-15: a money check that finishes after its deadline and finds problems is recorded missed and still places the treasury hold", async () => {
	const w = await world({ "money.invariants": at(zoned("2026-12-09", "06:00", TZ)) });
	await s.admin.query("update envelope set remaining_cents = remaining_cents - 1000 where entity = $1 and category = 'research'", [w.entity]);
	await s.admin.query("update envelope set remaining_cents = remaining_cents + 1000 where entity = $1 and category = 'pilot'", [w.entity]);
	// Due at 08:00, done at 08:30: the miss alerts the Platform lead, and the problems the owner.
	const planned = at(zoned("2026-12-09", "07:00", TZ));
	const late = await w.l.moneyCheck(planned, at(zoned("2026-12-09", "08:30", TZ)));
	assert.equal(late.problems.length, 2, late.problems.join("; "));
	const run = (await s.admin.query("select state, reason from cycle_run where entity = $1 and loop = 'money.invariants'", [w.entity])).rows;
	assert.deepEqual(run, [{ state: "missed", reason: `output after its deadline ${minute(zoned("2026-12-09", "08:00", TZ))}` }]);
	assert.deepEqual(await holds(w.entity), [{ scope: "entity", scope_ref: w.entity, class: "treasury" }]);
	assert.deepEqual(late.alerts.map((x) => x.check).sort(), ["cycles", "money"]);
	// The money alert stays open on the next pass, and the next day's clean check on time clears it.
	assert.deepEqual((await w.l.watch(at(zoned("2026-12-09", "08:45", TZ)))).cleared, []);
	await s.admin.query("update envelope set remaining_cents = remaining_cents + 1000 where entity = $1 and category = 'research'", [w.entity]);
	await s.admin.query("update envelope set remaining_cents = remaining_cents - 1000 where entity = $1 and category = 'pilot'", [w.entity]);
	const clean = await w.l.moneyCheck(at(zoned("2026-12-10", "07:00", TZ)), at(zoned("2026-12-10", "07:30", TZ)));
	assert.deepEqual(clean.problems, []);
	assert.deepEqual((await loopStatus(consolePool, w.entity)).alerts.filter((a) => a.check === "money"), []);
	assert.equal((await holds(w.entity)).length, 1, "the hold stays until the owner releases it");
});

test("G-15: a money check that finishes after a watchdog pass has recorded its run missed still places the treasury hold, once", async () => {
	const w = await world({ "money.invariants": at(zoned("2026-12-09", "06:00", TZ)) });
	await s.admin.query("update envelope set remaining_cents = remaining_cents - 1000 where entity = $1 and category = 'research'", [w.entity]);
	await s.admin.query("update envelope set remaining_cents = remaining_cents + 1000 where entity = $1 and category = 'pilot'", [w.entity]);
	// Due at 08:00. The 08:15 pass records the run missed, and the check reports two problems at 08:30.
	const planned = at(zoned("2026-12-09", "07:00", TZ));
	assert.deepEqual((await w.l.watch(at(zoned("2026-12-09", "08:15", TZ)))).raised.map((x) => x.check), ["cycles"]);
	const late = await w.l.moneyCheck(planned, at(zoned("2026-12-09", "08:30", TZ)));
	assert.equal(late.problems.length, 2, late.problems.join("; "));
	assert.deepEqual(await holds(w.entity), [{ scope: "entity", scope_ref: w.entity, class: "treasury" }]);
	assert.deepEqual(late.alerts.map((x) => [x.check, x.to.map((t) => t.title)]), [["money", ["owner"]]]);
	// The run stays as the pass recorded it, and a second cycle.missed for it keeps the late output.
	const runs = (await s.admin.query("select id, state, reason from cycle_run where entity = $1", [w.entity])).rows;
	assert.deepEqual(runs.map((r) => [r.state, r.reason]), [["missed", "deadline passed"]]);
	assert.deepEqual((await events(w.entity, "cycle.missed")).map((p) => [p.cycle_run, p.reason, p.output?.problems.length]), [[runs[0].id, "deadline_passed", undefined], [runs[0].id, "output_late", 2]]);
	// One late output counts: another for the same run is refused, and the money alert stays open.
	assert.deepEqual(await w.l.complete("money.invariants", null, planned, { problems: [] }, at(zoned("2026-12-09", "08:40", TZ))), { ok: false, reason: "already_recorded" });
	assert.deepEqual((await w.l.watch(at(zoned("2026-12-09", "08:45", TZ)))).cleared, []);
	assert.equal((await holds(w.entity)).length, 1);
});

test("G-15: a late money output that fails its schema is recorded output_invalid and is no check: it clears no alert, places no hold, and later passes run", async () => {
	const w = await world({ "money.invariants": at(zoned("2026-12-09", "06:00", TZ)) });
	const day = (d: string, hm: string) => at(zoned(d, hm, TZ));
	const open = async () => (await loopStatus(consolePool, w.entity)).alerts.filter((a) => a.check === "money").map((a) => a.key);
	// Wednesday's check, on time, finds a problem: the money alert opens and the hold is placed.
	await w.l.complete("money.invariants", null, day("2026-12-09", "07:00"), { problems: ["planted"] }, day("2026-12-09", "07:30"));
	assert.deepEqual((await w.l.watch(day("2026-12-09", "07:45"))).raised.map((x) => x.check), ["money"]);
	const wednesday = await open();
	assert.equal(wednesday.length, 1);
	// Thursday's output comes late, before any pass, with problems that are not a list.
	assert.deepEqual(await w.l.complete("money.invariants", null, day("2026-12-10", "07:00"), { problems: "broken" }, day("2026-12-10", "08:30")).then((r) => r.ok && r.state), "missed");
	await w.l.watch(day("2026-12-10", "08:31"));
	// Friday's run is recorded missed by a pass first, and then its output comes late as an empty object.
	await w.l.watch(day("2026-12-11", "08:15"));
	assert.deepEqual(await w.l.complete("money.invariants", null, day("2026-12-11", "07:00"), {}, day("2026-12-11", "08:30")).then((r) => r.ok && r.state), "missed");
	await w.l.watch(day("2026-12-11", "08:31"));
	assert.deepEqual(
		(await events(w.entity, "cycle.missed")).map((p) => [p.planned_at, p.reason, p.problems]),
		[
			[day("2026-12-10", "07:00"), "output_invalid", ["money.checked.problems is string, not array"]],
			[day("2026-12-11", "07:00"), "deadline_passed", undefined],
			[day("2026-12-11", "07:00"), "output_invalid", ["money.checked.problems is missing, not array"]],
		],
	);
	// Neither counts as a check: Wednesday's alert stays open, no other hold is placed, and every pass wrote its heartbeat.
	assert.deepEqual(await open(), wednesday);
	assert.equal((await holds(w.entity)).length, 1);
	assert.deepEqual(w.beats.map(([b]) => b), ["watchdog", "watchdog", "watchdog", "watchdog"]);
});

test("Unit: two watchdog passes at once take turns, so each alert is recorded once and the treasury hold placed once", async () => {
	const w = await world({ "reconcile.daily": at(NOW - 30 * H), "money.invariants": at(NOW - 30 * H) });
	const tty = (await s.admin.query("select task_type from task where business = $1", [w.biz])).rows[0]?.task_type;
	await s.admin.query(
		`insert into task (id, business, task_type, owner_role, deadline) select 'task_' || lpad((20000 + i)::text, 26, '0'), $1, $2, $3, $4::timestamptz - make_interval(mins => i) from generate_series(1, 200) i`,
		[w.biz, tty, w.role.ceo, at(NOW)],
	);
	await w.l.complete("money.invariants", null, at(zoned("2026-12-09", "07:00", TZ)), { problems: ["planted"] }, at(zoned("2026-12-09", "07:30", TZ)));
	// 200 overdue tasks, the CEO holding them past its open-task cap, the missed reconciliation and the money problem: 203
	// alerts, all raised by whichever pass goes first.
	const passes = await Promise.all([w.l.watch(at(NOW)), w.l.watch(at(NOW))]);
	assert.deepEqual(passes.map((p) => p.raised.length).sort((a, b) => a - b), [0, 203]);
	const alerts = await events(w.entity, "watchdog.alert");
	assert.deepEqual([alerts.length, new Set(alerts.map((p) => p.key)).size], [203, 203], "one event per key");
	assert.equal((await holds(w.entity)).length, 1);
	assert.deepEqual(w.beats.map(([b]) => b), ["watchdog", "watchdog"]);
});

test("Unit: a pass that throws records nothing and writes no heartbeat, and the next pass places the hold and records its alerts", async () => {
	const w = await world();
	const live = { "reconcile.daily": at(NOW - 30 * H), "money.invariants": at(NOW - 30 * H) };
	let down = true;
	const beats: [Heartbeat, Instant][] = [];
	const l = loop({
		pool: s.control,
		entity: w.entity,
		tz: TZ,
		live,
		limits: LIMITS,
		treasuryHold: async (t, c) => {
			if (down) throw new Error("authority unreachable");
			return w.a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "treasury", by: w.role.controller as RoleId, at: t }, c);
		},
		beat: async (b, t) => void beats.push([b, t]),
	});
	await l.complete("money.invariants", null, at(zoned("2026-12-09", "07:00", TZ)), { problems: ["planted"] }, at(zoned("2026-12-09", "07:30", TZ)));
	await assert.rejects(l.watch(at(NOW)), /authority unreachable/);
	assert.deepEqual([beats, await events(w.entity, "cycle.missed"), await events(w.entity, "watchdog.alert"), await holds(w.entity)], [[], [], [], []]);
	down = false;
	const next = await l.watch(at(NOW + 15 * 60_000));
	assert.deepEqual(next.raised.map((x) => x.check).sort(), ["cycles", "money"]);
	assert.equal((await holds(w.entity)).length, 1);
	assert.deepEqual(beats, [["watchdog", at(NOW + 15 * 60_000)]]);
});

// What a promise gives within `ms`, or "timeout", so a call that would wait forever fails its test instead.
const within = <T>(ms: number, p: Promise<T>): Promise<T | "timeout"> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([p, new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)))]).finally(() => clearTimeout(timer));
};
// The advisory locks in this test's database, granted or waited for.
const ADVISORY = "from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())";
const advisoryLocks = async (granted: boolean) => (await s.admin.query(`select count(*)::int as n ${ADVISORY} and granted = $1`, [granted])).rows[0].n;
const controlUrl = () => Object.assign(new URL(s.url), { username: "office_control" }).toString();

test("Unit: a pass places its treasury hold on its own connection, so a pool of one connection, or of two for two passes at once, never waits forever", async () => {
	for (const [max, passes] of [
		[1, 1],
		[2, 2],
	] as const) {
		const pool = new pg.Pool({ connectionString: controlUrl(), max });
		pool.on("error", () => undefined);
		try {
			const w = await world({ "money.invariants": at(NOW - 30 * H) }, true, pool);
			await w.l.complete("money.invariants", null, at(zoned("2026-12-09", "07:00", TZ)), { problems: ["planted"] }, at(zoned("2026-12-09", "07:30", TZ)));
			const all = Promise.all(Array.from({ length: passes }, () => w.l.watch(at(NOW))));
			all.catch(() => undefined);
			const ran = await within(10_000, all);
			// A pass stuck on the pool holds the watchdog lock: end it, so the pool can close.
			if (ran === "timeout") await s.admin.query(`select pg_terminate_backend(pid) ${ADVISORY} and pid is not null`);
			assert.notEqual(ran, "timeout", `a pool of ${max} and ${passes} pass(es) at once`);
			assert.equal((await holds(w.entity)).length, 1);
		} finally {
			await close(pool);
		}
	}
});

test("Unit: the watchdog lock is the entity's alone and lasts one pass: another entity's pass runs while it is held, and no lock outlives a pass that commits or throws", async () => {
	const a = await world({ "reconcile.daily": at(NOW - 30 * H) });
	const b = await world({ "reconcile.daily": at(NOW - 30 * H) });
	const admin = new pg.Client({ connectionString: s.url });
	await admin.connect();
	try {
		// Another session holds A's watchdog lock: A's pass waits for it, and B's pass runs meanwhile.
		await admin.query("begin");
		await admin.query("select pg_advisory_xact_lock(hashtext('theoffice watchdog'), hashtext($1))", [a.entity]);
		let done = false;
		const pa = a.l.watch(at(NOW)).then(() => void (done = true));
		pa.catch(() => undefined);
		assert.equal(await within(10_000, b.l.watch(at(NOW)).then(() => "ran")), "ran", "B's pass does not wait for A's lock");
		let waiting = 0;
		for (let i = 0; i < 100 && waiting === 0; i++) {
			waiting = await advisoryLocks(false);
			if (!waiting) await new Promise((r) => setTimeout(r, 50));
		}
		assert.deepEqual([waiting, done], [1, false], "A's pass waits for its lock");
		await admin.query("commit");
		await pa;
		assert.equal(await advisoryLocks(true), 0, "no lock outlives a pass that commits");

		// The migrator's one-key lock, and a one-key lock on the same 64 bits as A's two keys, do not stop A's pass.
		await admin.query("select pg_advisory_lock(hashtext('theoffice migrate'))");
		await admin.query("select pg_advisory_lock((hashtext('theoffice watchdog')::bigint << 32) | (hashtext($1)::bigint & 4294967295))", [a.entity]);
		assert.equal(await within(10_000, a.l.watch(at(NOW + 60_000)).then(() => "ran")), "ran");
		await admin.query("select pg_advisory_unlock_all()");

		// A pass that throws keeps no lock either.
		const l = loop({ pool: s.control, entity: a.entity, tz: TZ, live: { "money.invariants": at(NOW - 30 * H) }, limits: LIMITS, treasuryHold: async () => Promise.reject(new Error("authority unreachable")), beat: async () => undefined });
		await a.l.complete("money.invariants", null, at(zoned("2026-12-09", "07:00", TZ)), { problems: ["planted"] }, at(zoned("2026-12-09", "07:30", TZ)));
		await assert.rejects(l.watch(at(NOW + 120_000)), /authority unreachable/);
		assert.equal(await advisoryLocks(true), 0, "no lock outlives a pass that throws");
	} finally {
		await admin.end();
	}
});

// run() claims its planned run before the body, so two calls for one planned time take turns and exactly one body
// runs (feedCycle never backfills twice); the other answers already_recorded. A body that throws records nothing and
// keeps no claim, so the next call runs the body again.
test("Unit: two concurrent runs of one planned time run the body once and the other answers already_recorded, and a body that throws lets the next call run it", async () => {
	const w = await world();
	const pool = new pg.Pool({ connectionString: controlUrl(), max: 6, options: "-c lock_timeout=10000" });
	try {
		const l = loop({ pool, entity: w.entity, tz: TZ, live: {}, limits: LIMITS, treasuryHold: async () => Promise.reject(new Error("no pass here")), beat: async () => undefined });
		const planned = at(zoned("2026-12-09", "00:00", TZ));
		const clock = at(zoned("2026-12-09", "01:00", TZ));
		let bodies = 0;
		let open!: () => void;
		const gate = new Promise<void>((r) => (open = r));
		const backfill = async () => {
			bodies++;
			await gate;
			return [];
		};
		const until = async (done: () => boolean | Promise<boolean>) => {
			for (let i = 0; i < 100 && !(await done()); i++) await new Promise((r) => setTimeout(r, 50));
		};
		const first = l.backfillProcessors(planned, clock, backfill);
		await until(() => bodies === 1);
		const second = l.backfillProcessors(planned, clock, backfill);
		// The second call either waits for the first's claim or, without one, runs its own body.
		await until(async () => bodies > 1 || (await advisoryLocks(false)) > 0);
		const seen = bodies;
		open();
		const results = await Promise.all([first, second]);
		assert.equal(seen, 1, "one body runs while the first holds the planned run");
		assert.deepEqual(
			results.map((r) => (r.ok ? r.state : r.reason)),
			["completed", "already_recorded"],
		);
		assert.equal(bodies, 1);
		const runs = await s.admin.query("select state from cycle_run where entity = $1 and loop = 'processor.backfill'", [w.entity]);
		assert.deepEqual(runs.rows, [{ state: "completed" }]);
		assert.equal((await events(w.entity, "cycle.started")).length, 1);
		// A body that throws records nothing and releases the claim: the next call for that planned time runs.
		const next = at(zoned("2026-12-10", "00:00", TZ));
		const later = at(zoned("2026-12-10", "01:00", TZ));
		await assert.rejects(l.backfillProcessors(next, later, async () => Promise.reject(new Error("stripe unreachable"))), /stripe unreachable/);
		const retried = await l.backfillProcessors(next, later, async () => []);
		assert.deepEqual(retried.ok && retried.state, "completed");
		assert.equal(await advisoryLocks(true), 0, "no claim outlives its run");
	} finally {
		await close(pool);
	}
});

// A run holds its claim on a connection of its own, outside the pool, so started, the body and the output keep the
// whole pool.
test("Unit: a run holds its claim outside the pool, so a pool of one connection, or of two for two runs at once, never waits forever", async () => {
	for (const [max, runs] of [
		[1, 1],
		[2, 2],
	] as const) {
		const pool = new pg.Pool({ connectionString: controlUrl(), max, options: "-c lock_timeout=10000" });
		pool.on("error", () => undefined);
		pool.on("connect", (c) => c.on("error", () => undefined));
		try {
			const w = await world({}, false, pool);
			// Each run plans its own day, and each body asks the loop's pool for a connection, as a job built on it would.
			const all = Promise.all(
				Array.from({ length: runs }, (_, i) =>
					w.l.backfillProcessors(at(zoned(`2026-12-0${i + 1}`, "00:00", TZ)), at(zoned(`2026-12-0${i + 1}`, "01:00", TZ)), async () => (await pool.query("select 1 as n")).rows),
				),
			);
			all.catch(() => undefined);
			const ran = await within(10_000, all);
			if (ran === "timeout") {
				// A run stuck on the pool holds its claim: end it, so the pool can close.
				await s.admin.query(`select pg_terminate_backend(pid) ${ADVISORY} and pid is not null`);
				assert.fail(`a pool of ${max} and ${runs} run(s) at once waits forever`);
			}
			assert.deepEqual(
				ran.map((r) => r.ok && r.state),
				Array(runs).fill("completed"),
			);
			assert.equal(await advisoryLocks(true), 0, "no claim outlives its run");
		} finally {
			// A pool that a stuck run still waits on never ends.
			await within(5_000, close(pool));
		}
	}
});

test("Unit: late output finds its run by loop, business and planned time, counts once after invalid output, and the money alert keys its planned time in ISO form", async () => {
	const day = (d: string, hm: string) => at(zoned(d, hm, TZ));
	const w = await world({ "money.invariants": day("2026-12-08", "06:00"), "reconcile.daily": day("2026-12-08", "00:00"), "self_hosted.version_check": day("2026-12-08", "00:00") });
	const runOf = async (cycle: string, planned: Instant) => (await s.admin.query("select id from cycle_run where entity = $1 and loop = $2 and planned_at = $3 and business is null", [w.entity, cycle, planned])).rows[0]?.id;
	// One pass records Tuesday's and Wednesday's money checks missed; each late output names its own day's run.
	await w.l.watch(day("2026-12-09", "10:30"));
	const wed = await w.l.complete("money.invariants", null, day("2026-12-09", "07:00"), { problems: ["wednesday"] }, day("2026-12-09", "10:31"));
	assert.equal(wed.ok && wed.run, await runOf("money.invariants", day("2026-12-09", "07:00")));
	const tue = await w.l.complete("money.invariants", null, day("2026-12-08", "07:00"), { problems: [] }, day("2026-12-09", "10:32"));
	assert.equal(tue.ok && tue.run, await runOf("money.invariants", day("2026-12-08", "07:00")));
	// A reconciliation completed on time takes no second output, though another cycle's run that day was recorded missed.
	await w.l.complete("reconcile.daily", null, day("2026-12-10", "00:00"), { matched: 1, suspense: [] }, day("2026-12-10", "06:00"));
	await w.l.watch(day("2026-12-10", "10:30"));
	assert.deepEqual(await w.l.complete("reconcile.daily", null, day("2026-12-10", "00:00"), { matched: 2, suspense: [] }, day("2026-12-10", "10:31")), { ok: false, reason: "already_recorded" });
	// A business's review completed on time takes no second output, though another business's run was recorded missed.
	const v = await world({ "venture.daily_review": day("2026-12-08", "06:00") });
	await v.business();
	const report = { state: "operating", metric_changes: [], exceptions: [], tasks: [], staffing_requests: [], decisions: [] };
	await v.l.complete("venture.daily_review", v.biz, day("2026-12-09", "00:00"), report, day("2026-12-09", "08:00"));
	await v.l.watch(day("2026-12-09", "10:00"));
	assert.deepEqual(await v.l.complete("venture.daily_review", v.biz, day("2026-12-09", "00:00"), report, day("2026-12-09", "10:01")), { ok: false, reason: "already_recorded" });
	// Late output counts once per run: after an invalid one, a valid one is refused.
	await w.l.watch(day("2026-12-11", "08:15"));
	const invalid = await w.l.complete("money.invariants", null, day("2026-12-11", "07:00"), { problems: "broken" }, day("2026-12-11", "08:30"));
	assert.equal(invalid.ok && invalid.state, "missed");
	assert.deepEqual(await w.l.complete("money.invariants", null, day("2026-12-11", "07:00"), { problems: ["late"] }, day("2026-12-11", "08:31")), { ok: false, reason: "already_recorded" });
	// The money alert's key names the check's planned time in ISO form, as before the reason text moved to UTC minutes.
	const m = await world({ "money.invariants": day("2026-12-09", "06:00") });
	await m.l.complete("money.invariants", null, day("2026-12-09", "07:00"), { problems: ["planted"] }, day("2026-12-09", "07:30"));
	assert.deepEqual((await m.l.watch(day("2026-12-09", "07:31"))).raised.map((x) => x.key), [`money/${day("2026-12-09", "07:00")}`]);
});

test("G-15: on a world with a reservation, a ceiling, an obligation and suspense, the check finds nothing and holds nothing; a hand change to each, and an event that no longer replays, are each found", async () => {
	const w = await world({ "money.invariants": at(NOW - 2 * H) });
	const T = at(NOW - H);
	const ceiling = newId("ceiling") as CeilingId;
	const reservation = newId("reservation") as ReservationId;
	const obligation = newId("obligation");
	const applied = async (o: Promise<{ kind: string }>) => assert.equal((await o).kind, "applied");
	await applied(w.t.post({ type: "ceiling.set", id: `${ceiling}/set`, ceiling, limit: 50_000, at: T, links: { business: w.biz, kind: "tranche" } } as never));
	await applied(w.t.reserve({ key: `${reservation}/req`, reservation, actionRequest: await w.actionRequest(w.biz), business: w.biz, vendor: "vendor-a" as VendorKey, category: "tools", ceilings: [ceiling], terms: { period: "once", unit_cents: 1_000, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 }, approver: "gm", at: T }));
	await applied(w.t.post({ type: "obligation.opened", id: `${obligation}/open`, obligation, kind: "bill", amount: 4_000, at: T } as never));
	await applied(w.t.post({ type: "suspense.opened", id: "open-line-1", item: "bank-line-1", amount: 900, owner: w.role.controller, deadline: at(NOW + 47 * H), at: T } as never));
	const day = at(zoned("2026-12-10", "07:00", TZ));
	const clean = await w.l.moneyCheck(day, at(zoned("2026-12-10", "07:30", TZ)));
	assert.deepEqual(clean.problems, [], "the rows equal the replayed events");
	assert.deepEqual([clean.alerts, await holds(w.entity)], [[], []], "no treasury hold on a consistent world");
	const problems = async () => {
		const c = await s.control.connect();
		try {
			return await moneyProblems(c, w.entity, at(NOW));
		} finally {
			c.release();
		}
	};
	const row = async (table: string, id: string, delta: number, column: string) => s.admin.query(`update ${table} set ${column} = ${column} + $2 where id = $1`, [id, delta]);
	// Each hand change, one at a time and then undone, is found by its own map.
	for (const [what, table, id, column, expected] of [
		["ceiling", "ceiling", ceiling, "used_cents", `ceiling ${ceiling}: 1100/50000 in the rows, 1000/50000 replayed`],
		["obligation", "obligation", obligation, "amount_cents", `obligation ${obligation}: 4100 in the rows, 4000 replayed`],
		["reservation", "reservation", reservation, "amount_cents", `reservation ${reservation}: 1100 in the rows, 1000 replayed`],
	] as const) {
		await row(table, id, 100, column);
		assert.deepEqual((await problems()).filter((p) => p.startsWith(`${what} `)), [expected], what);
		await row(table, id, -100, column);
		assert.deepEqual(await problems(), [], `${what} undone`);
	}
	const append = (type: string, payload: object) => s.control.query("select append_event($1, $2, $3, null, $4, $5)", [newId("event"), type, w.entity, w.policyId, payload]);
	// An event on the chain that no longer applies: a clearing of an item no suspense holds.
	await append("suspense.cleared", { id: "clear-line-9", item: "bank-line-9", at: T });
	assert.deepEqual(await problems(), ["suspense.cleared clear-line-9 replays as unknown_suspense"]);
	// Suspense the rows hold and the replay does not: an opening of no amount, which the loader reads and apply refuses.
	await append("suspense.opened", { id: "open-line-0", item: "bank-line-0", amount: 0, owner: w.role.controller, deadline: at(NOW + 47 * H), at: T });
	assert.deepEqual((await problems()).filter((p) => p.startsWith("suspense ")), ["suspense bank-line-0: 0 in the rows, none replayed"]);
});

// The owner clears the exception that asks for the card's limit, entering it.
const enterLimit = async (w: Awaited<ReturnType<typeof world>>, exception: string, card_limit_cents: number | undefined, on: number) =>
	w.a.clearException({ exception: exception as OwnerExceptionId, owner: w.role.owner as RoleId, minutes: 3, at: at(on), ...(card_limit_cents === undefined ? {} : { card_limit_cents }) });

test("G-17: once a vendor holds the owner's payment method, the treasury review asks for the card's monthly limit, and with free cash at $0 and $100 recorded it keeps one owner exception open to lower it", async () => {
	const w = await world({}, false);
	const review = (day: string) => w.l.review(at(zoned(day, "06:00", TZ)), at(zoned(day, "06:10", TZ)));
	assert.equal((await review("2026-12-07")).card, null, "no vendor holds a payment method yet, so there is no card to ask about");
	assert.deepEqual(await w.a.registerVendor({ vendor: "example-hosting" as never, merchant: "Example Hosting", checkout_domain: "billing.example.com", payment_ref: "card-on-file-1", at: at(NOW) }), { ok: true, value: null });
	const first = await review("2026-12-14");
	const open = async () => (await s.admin.query("select x.id, x.act from owner_exception x join event e on e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id where x.cleared_at is null and e.entity = $1", [w.entity])).rows;
	assert.deepEqual(await open(), [{ id: first.card, act: "set the card's monthly limit at its issuer to at most $0.00, the tools, research, pilot envelopes, and enter it here" }]);
	const on = zoned("2026-12-14", "09:00", TZ);
	assert.deepEqual(await enterLimit(w, first.card as string, undefined, on), { ok: false, reason: "card_limit_required" });
	assert.deepEqual(await enterLimit(w, first.card as string, -1, on), { ok: false, reason: "invalid_card_limit" });
	assert.equal((await open()).length, 1, "a refused clear leaves it open");
	assert.deepEqual(await enterLimit(w, first.card as string, 10_000, on), { ok: true, value: null });
	assert.deepEqual((await events(w.entity, "card.limit_recorded")).at(-1), { owner_exception: first.card, limit_cents: 10_000 });
	const second = await review("2026-12-21");
	assert.deepEqual(await open(), [{ id: second.card, act: "lower the card's monthly limit at its issuer from $100.00 to at most $0.00, the tools, research, pilot envelopes, and enter it here" }]);
	assert.deepEqual((await events(w.entity, "owner.exception_opened")).at(-1), { owner_exception: second.card, act: (await open())[0]?.act, card_backstop_cents: 0 });
	// While it is open, the next review opens no other. The owner lowers the card to $0, and the review after finds nothing.
	assert.equal((await review("2026-12-28")).card, null);
	assert.deepEqual(await enterLimit(w, second.card as string, 0, zoned("2026-12-28", "09:00", TZ)), { ok: true, value: null });
	assert.equal((await review("2027-01-04")).card, null);
	assert.deepEqual(await open(), []);
	// A figure on an exception that asks for none is refused, and clears nothing.
	const other = newId("owner_exception");
	await s.admin.query("insert into owner_exception (id, deadline, act) values ($1, $2, 'sign the packet')", [other, at(NOW + 7 * 24 * H)]);
	assert.deepEqual(await enterLimit(w, other, 5_000, zoned("2026-12-28", "09:00", TZ)), { ok: false, reason: "not_the_card" });
});

test("G-17: a recorded limit at or below the envelopes opens nothing", async () => {
	const w = await world();
	const sum = Number((await s.admin.query("select sum(remaining_cents) as c from envelope where entity = $1 and category in ('tools', 'research', 'pilot')", [w.entity])).rows[0].c);
	assert.ok(sum > 0);
	await s.control.query("select append_event($1, 'card.limit_recorded', $2, null, $3, $4)", [newId("event"), w.entity, w.policyId, { owner_exception: newId("owner_exception"), limit_cents: sum }]);
	const r = await w.l.review(at(zoned("2026-12-07", "06:00", TZ)), at(zoned("2026-12-07", "06:10", TZ)));
	assert.deepEqual([r.card, r.recorded.ok && r.recorded.state], [null, "completed"]);
});

test("G-27: a fixture app with tenant-wide Mail.Read fails the weekly isolation test and holds mail; a run that cannot tell records nothing", async () => {
	const w = await world({ "mail.isolation_test": at(NOW - 4 * 24 * H) });
	const connector = newId("connector") as ConnectorId;
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [connector, w.biz]);
	const A = "support@a.example.com";
	const get = async (url: string) => {
		if (url.includes("/users/")) return { status: url.includes(encodeURIComponent(A)) ? 200 : 403, json: {} };
		if (url.includes("appRoleAssignedTo")) return { status: 200, json: { value: [{ appRoleId: "role-mail-read", principalDisplayName: "fixture app" }] } };
		return { status: 200, json: { value: [{ id: "graph-sp", appRoles: [{ id: "role-mail-read", value: "Mail.Read" }] }] } };
	};
	const inputs = { base: "https://graph.microsoft.com", appToken: "a", scanToken: "s", mailbox: A, deny: ["support@b.example.com"], lastScopeChange: at(NOW - 72 * H), now: new Date(NOW), exchange: null };
	const hold = (c: ConnectorId) => w.a.placeHold({ scope: { scope: "connector", connector: c }, class: "compliance", by: w.role.compliance as RoleId, at: at(NOW) });
	const planned = at(zoned("2026-12-06", "03:00", TZ));
	const r = await w.l.run("mail.isolation_test", null, planned, () => isolationTest(() => isolationReport(get, inputs), hold, [connector]), () => at(zoned("2026-12-06", "03:30", TZ)));
	assert.deepEqual(r.ok && r.state, "completed");
	assert.deepEqual((await s.admin.query("select class from hold where scope = 'connector' and scope_ref = $1", [connector])).rows, [{ class: "compliance" }]);
	// Graph throttled: the result is unknown, nothing is recorded, and the watchdog records the run missed.
	const unknown = async () => ({ status: 429, json: {} });
	const next = at(zoned("2026-12-13", "03:00", TZ));
	await assert.rejects(w.l.run("mail.isolation_test", null, next, () => isolationTest(() => isolationReport(unknown, inputs), hold, [connector]), () => at(NOW + 4 * 24 * H)));
	await w.l.watch(at(zoned("2026-12-14", "04:00", TZ)));
	assert.deepEqual((await s.admin.query("select state from cycle_run where entity = $1 and loop = 'mail.isolation_test' order by planned_at", [w.entity])).rows.map((x) => x.state), ["completed", "missed"]);
});

test("Result: the console reads each cycle's last run and the open alerts", async () => {
	const w = await world({ "reconcile.daily": at(NOW - 20 * H), "subscription.daily_review": at(NOW - 20 * H) });
	assert.deepEqual((await w.l.complete("subscription.daily_review", null, at(zoned("2026-12-09", "00:00", TZ)), { renewal_due: [], cancel: [] }, at(NOW - 8 * H))).ok, true);
	await w.l.watch(at(NOW));
	const st = await loopStatus(consolePool, w.entity);
	assert.deepEqual(st.runs.map((r) => [r.cycle, r.state, r.reason, r.owner]), [["reconcile.daily", "missed", "deadline passed", "controller"], ["subscription.daily_review", "completed", null, "control"]]);
	assert.deepEqual(st.alerts.map((x) => x.check), ["cycles"]);
	assert.match(st.alerts[0]?.subject ?? "", /reconcile\.daily missed its deadline/);
});

test("cycle_run: a completed run holds its output and no reason, and a missed run a reason and no output", async () => {
	const w = await world();
	const run = (state: string, output: string | null, reason: string | null) =>
		s.admin.query("insert into cycle_run (id, loop, planned_at, entity, deadline, state, output, reason, recorded_at) values ($1, 'reconcile.daily', now(), $2, now(), $3, $4, $5, now())", [newId("cycle_run"), w.entity, state, output, reason]);
	for (const [state, output, reason] of [["completed", null, null], ["completed", '{}', "late"], ["missed", null, null], ["missed", '{}', "late"]] as const)
		await assert.rejects(run(state, output, reason), (e: { code?: string }) => e.code === "23514", `${state} with output ${output} and reason ${reason}`);
	await run("completed", '{}', null);
	await run("missed", null, "late");
});

// The watchdog finds a venture's director through staffing's pool, as control's open() does: a director is a role
// over no business (docs/spec/06-agents-and-models.md#staffing-allowances).
test("a GM's late task alerts the director whose staffing pool holds the venture, and the CEO while no director's pool holds it, in the CEO pool too", async () => {
	const w = await world();
	const [gm, director] = [newId("role"), newId("role")];
	await s.admin.query("insert into role values ($1, $2, 'gm'), ($3, null, 'director')", [gm, w.biz, director]);
	const tty = (await s.admin.query("select task_type from task where business = $1", [w.biz])).rows[0]?.task_type;
	const late = async (t: number) => {
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, $5)", [newId("task"), w.biz, tty, gm, at(t - H)]);
		return (await w.l.watch(at(t))).raised.filter((a) => a.check === "tasks").map((a) => a.to);
	};
	assert.deepEqual(await late(NOW), [[{ title: "ceo", business: w.biz }]]);
	const route = `pool-${director.slice(-8).toLowerCase()}`;
	await s.admin.query("insert into plan_account (id, tool, route_order) select $1, 'codex', coalesce(max(route_order), 0) + 1 from plan_account", [route]);
	try {
		await s.admin.query("insert into staffing_allowance (entity, route, holder, director, amount_bps, set_by, set_at) values ($1, $2, 'director', $3, 0, $4, now())", [w.entity, route, director, w.role.ceo]);
		assert.deepEqual([...(await w.l.snapshot(at(NOW))).directors], [], "a director with no venture in its pool supervises nothing");
		// A venture in the CEO pool, whose staffing row names no pool, has no director: its GM's late task goes to the CEO.
		await s.admin.query("insert into staffing_allowance (entity, route, holder, business, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, 0, $4, now())", [w.entity, route, w.biz, w.role.ceo]);
		assert.deepEqual(await late(NOW + 30_000), [[{ title: "ceo", business: w.biz }]]);
		await s.admin.query("delete from staffing_allowance where route = $1 and holder = 'venture'", [route]);
		await s.admin.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, $4, 0, $5, now())", [w.entity, route, w.biz, director, w.role.ceo]);
		assert.deepEqual(await late(NOW + 60_000), [[{ title: "director", business: w.biz }]]);
	} finally {
		// Plan accounts serve every entity, so the route leaves with the test: the routes check counts every account.
		await s.admin.query("delete from staffing_allowance where route = $1", [route]);
		await s.admin.query("delete from plan_account where id = $1", [route]);
	}
});

test("Unit: the snapshot dates each task from its task.created event and names its task type", async () => {
	const w = await world();
	const tty = (await s.admin.query("select task_type from task where business = $1", [w.biz])).rows[0]?.task_type;
	const task = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, $5)", [task, w.biz, tty, w.role.ceo, at(NOW + 24 * H)]);
	const e = await s.control.query("select (append_event($1, 'task.created', $2, $3, $4, $5)).at", [newId("event"), w.entity, w.biz, w.policyId, { task, task_type: tty }]);
	const snap = await w.l.snapshot(at(NOW));
	const type = (await s.admin.query("select name from task_type where id = $1", [tty])).rows[0]?.name;
	assert.deepEqual(snap.tasks.map((t) => [t.id, t.type, t.created, t.deadline]), [[task, type, e.rows[0].at.getTime(), NOW + 24 * H]]);
});

// The pass reads every plan account as office_control, counted by the runner's usedBps.
test("Unit: the routes alert fires once every live plan account passed its threshold, and a removed one is not counted", async () => {
	const w = await world();
	const ids = ["wd-claude-a", "wd-claude-b", "wd-chatgpt"];
	const resets = NOW + 2 * 24 * H;
	const routes = (r: { raised: { key: string; to: readonly { title: string }[] }[] }) => r.raised.filter((a) => a.key.startsWith("routes/")).map((a) => [a.key, a.to.map((x) => x.title)]);
	try {
		await s.admin.query(
			`insert into plan_account (id, tool, route_order, used_bps, week_resets_at, removed, reported_at) values
			($1, 'claude-code', 901, 8500, $4, null, $5), ($2, 'claude-code', 902, 7990, $4, null, $5), ($3, 'codex', 903, 100, $4, 'suspended', $5)`,
			[...ids, at(resets), at(NOW - H)],
		);
		const snap = await w.l.snapshot(at(NOW), s.control);
		assert.deepEqual(
			snap.accounts.filter((a) => ids.includes(a.id)),
			[
				{ id: "wd-claude-a", used_bps: 8500, week_start: resets - 7 * 24 * H, warning: false, suspended: false },
				{ id: "wd-claude-b", used_bps: 7990, week_start: resets - 7 * 24 * H, warning: false, suspended: false },
				{ id: "wd-chatgpt", used_bps: 100, week_start: resets - 7 * 24 * H, warning: false, suspended: true },
			],
		);
		// claude-b is under its threshold: only the suspended account's own alert.
		assert.deepEqual(routes(await w.l.watch(at(NOW))), [["routes/suspended/wd-chatgpt", ["ceo", "owner"]]]);
		// claude-b reports 80%: every live account has passed it, though the suspended one is far under.
		await s.admin.query("update plan_account set used_bps = 8000 where id = $1", [ids[1]]);
		assert.deepEqual(routes(await w.l.watch(at(NOW + 15 * 60_000))), [[`routes/all/${at(resets - 7 * 24 * H)}`, ["ceo"]]]);
	} finally {
		await s.admin.query("delete from plan_account where id = any($1)", [ids]);
	}
});

test("Unit: the pass reads what API keys cost this month and why a provider turns one away, and alerts on both", async () => {
	const w = await world();
	try {
		assert.equal((await w.l.snapshot(at(NOW), s.control)).spend, null);
		await s.admin.query("insert into plan_account (id, tool, route_order, billing, trouble) values ('wd-key', 'claude-code', 906, 'api_key', 'no_credit')");
		assert.equal((await w.l.snapshot(at(NOW), s.control)).spend, null, "control has not set the month's cap yet");
		await s.admin.query("insert into inference_budget (entity, month, cap_cents, signed_cents, updated_at) values ($1, $2, 1000, 2000, now())", [w.entity, at(NOW).slice(0, 7)]);
		const run = newId("agent_run");
		await s.admin.query("insert into agent_run (id, role, entity) select $1, id, $2 from role where name = 'controller' limit 1", [run, w.entity]);
		await s.admin.query("insert into plan_usage (run, account, priority, estimate_bps, ceiling_micros, reserved_at) values ($1, 'wd-key', 'P1', 10, 8000001, $2)", [run, at(NOW)]);
		const snap = await w.l.snapshot(at(NOW), s.control);
		assert.deepEqual(snap.spend, { month: at(NOW).slice(0, 7), used_cents: 801, cap_cents: 1000, signed_cents: 2000 });
		assert.deepEqual(snap.accounts.filter((a) => a.id === "wd-key").map((a) => a.trouble), ["no_credit"]);
		const keys = (await w.l.watch(at(NOW))).raised.map((a) => a.key).filter((k) => k.startsWith("routes/"));
		assert.deepEqual(keys.sort(), ["routes/no_credit/wd-key", `routes/spend/short/${at(NOW).slice(0, 7)}`, `routes/spend/used/${at(NOW).slice(0, 7)}`]);
	} finally {
		await s.admin.query("truncate plan_usage");
		await s.admin.query("delete from plan_account where id = 'wd-key'");
	}
});

// A report whose week has ended is no current report, so the account has no known week and its old report no longer
// counts, as the runner counts it.
test("Unit: a report from a week that has ended gives the account no week, and only what the ledger holds counts", async () => {
	const w = await world();
	try {
		await s.admin.query("insert into plan_account (id, tool, route_order, used_bps, week_resets_at, removed, reported_at) values ('wd-stale', 'claude-code', 904, 9900, $1, null, $2)", [at(NOW - H), at(NOW - 8 * 24 * H)]);
		const snap = await w.l.snapshot(at(NOW), s.control);
		assert.deepEqual(
			snap.accounts.filter((a) => a.id === "wd-stale"),
			[{ id: "wd-stale", used_bps: 0, week_start: null, warning: false, suspended: false }],
		);
	} finally {
		await s.admin.query("delete from plan_account where id = 'wd-stale'");
	}
});

// A reset more than seven days ahead names no week, so the account has none and leaves the early check, whose week
// would otherwise start in the future; what it reported still counts.
test("Unit: a report whose reset is more than seven days ahead gives the account no week, and its usage still counts", async () => {
	const w = await world();
	try {
		await s.admin.query("insert into plan_account (id, tool, route_order, used_bps, week_resets_at, removed, reported_at) values ('wd-far', 'claude-code', 905, 9900, $1, null, $2)", [at(NOW + 8 * 24 * H), at(NOW - H)]);
		const snap = await w.l.snapshot(at(NOW), s.control);
		assert.deepEqual(
			snap.accounts.filter((a) => a.id === "wd-far"),
			[{ id: "wd-far", used_bps: 9900, week_start: null, warning: false, suspended: false }],
		);
		const r = await w.l.watch(at(NOW));
		assert.deepEqual(r.raised.filter((x) => x.key.startsWith("routes/early/wd-far/")), []);
	} finally {
		await s.admin.query("delete from plan_account where id = 'wd-far'");
	}
});

// The mail connector opens its tasks with no class, as packages/connectors/m365-mail/store.ts does. Customer mail is
// a customer obligation, so the database classes mail.inbound P0, and the P0 check sees it; a left draft is the
// mailbox's daily upkeep, P1.
test("Unit: a mail task opened with no class is P0 for inbound mail and P1 for a left draft, so the P0 alert fires for customer mail (S4)", async () => {
	const w = await world();
	const gm = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, w.biz]);
	const opened: Record<string, string> = {};
	for (const type of ["mail.inbound", "mail.draft_left"]) {
		const tty = (await s.admin.query("insert into task_type (id, name, automation_level) values ($1, $2, 'manual') on conflict (name) do update set name = excluded.name returning id", [newId("task_type"), type])).rows[0].id;
		const task = newId("task");
		await s.control.query("select append_event($1, 'task.created', $2, $3, $4, $5)", [newId("event"), w.entity, w.biz, w.policyId, { task, task_type: type }]);
		await s.control.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, $5)", [task, w.biz, tty, gm, at(Date.now() + 48 * H)]);
		opened[type] = task;
	}
	assert.deepEqual((await s.admin.query("select id, priority from task where id = any($1) order by priority", [Object.values(opened)])).rows, [{ id: opened["mail.inbound"], priority: "P0" }, { id: opened["mail.draft_left"], priority: "P1" }]);
	const p0 = (await w.l.watch(at(Date.now() + 3 * H))).raised.filter((a) => a.key.startsWith("p0/"));
	assert.deepEqual(p0.map((a) => [a.key, a.to.map((x) => x.title)]), [[`p0/${opened["mail.inbound"]}/ceo`, ["ceo"]]]);
	await s.admin.query("update task set state = 'cancelled' where id = any($1)", [Object.values(opened)]);
});

// The mail connector opens its tasks without control, so control records no task.capped for them. The pass counts
// each role's open tasks itself, and a role holding more than the cap has the caps alert for the day.
test("Unit: a role past its open-task cap by mail the connector opened has the caps alert, once a day", async () => {
	const w = await world();
	const gm = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, w.biz]);
	const tty = (await s.admin.query("insert into task_type (id, name, automation_level) values ($1, 'mail.inbound', 'manual') on conflict (name) do update set name = excluded.name returning id", [newId("task_type")])).rows[0].id;
	// 20:00 in Denver is the next day in UTC, so the alert's day is the control plane's.
	const now = zoned(dayOf(Date.now(), TZ), "20:00", TZ);
	assert.notEqual(dayOf(now, TZ), dayOf(now, "UTC"));
	const caps = async (t: number) => (await w.l.watch(at(t))).raised.filter((a) => a.check === "caps").map((a) => [a.key, a.to.map((x) => x.title)]);
	const tasks: string[] = [];
	const mail = async () => {
		const task = newId("task");
		await s.control.query("select append_event($1, 'task.created', $2, $3, $4, $5)", [newId("event"), w.entity, w.biz, w.policyId, { task, task_type: "mail.inbound" }]);
		await s.control.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, $5)", [task, w.biz, tty, gm, at(now + 48 * H)]);
		tasks.push(task);
	};
	try {
		for (let i = 0; i < operating.loop.wip.open_tasks_per_role; i++) await mail();
		assert.deepEqual(await caps(now), [], "at the cap");
		await mail();
		assert.deepEqual(await caps(now + 60_000), [[`caps/open_tasks_per_role/${gm}/${dayOf(now, TZ)}`, ["platform_lead"]]]);
		assert.deepEqual(await caps(now + 120_000), [], "raised once");
	} finally {
		await s.admin.query("update task set state = 'cancelled' where id = any($1)", [tasks]);
	}
});

// A task outside any business is its entity's by its task.created event, so one entity's pass neither sees nor counts
// another entity's.
test("Unit: a pass counts only its own entity's tasks outside any business, so another entity's role raises no caps alert there", async () => {
	const [a, b] = [await world(), await world()];
	const tty = (await s.admin.query("select task_type from task where business = $1", [b.biz])).rows[0]?.task_type;
	const now = Date.now();
	const tasks: string[] = [];
	try {
		for (let i = 0; i <= operating.loop.wip.open_tasks_per_role; i++) {
			const task = newId("task");
			await s.control.query("select append_event($1, 'task.created', $2, null, $3, $4)", [newId("event"), b.entity, b.policyId, { task, task_type: "x" }]);
			await s.control.query("insert into task (id, business, task_type, owner_role, deadline, priority) values ($1, null, $2, $3, $4, 'P2')", [task, tty, b.role.ceo, at(now + 48 * H)]);
			tasks.push(task);
		}
		const caps = async (w: typeof a) => (await w.l.watch(at(now))).raised.filter((x) => x.check === "caps").map((x) => x.key);
		assert.deepEqual((await a.l.snapshot(at(now))).tasks.filter((t) => tasks.includes(t.id)), []);
		assert.deepEqual(await caps(a), []);
		assert.deepEqual(await caps(b), [`caps/open_tasks_per_role/${b.role.ceo}/${dayOf(now, TZ)}`]);
	} finally {
		await s.admin.query("update task set state = 'cancelled' where id = any($1)", [tasks]);
	}
});

// The pass dates a task.capped by the control plane's day, so one role and day make one alert whichever side of a UTC
// midnight the event falls.
test("Unit: the pass keys a task.capped alert by the control plane's day, not the UTC one", async () => {
	// A zone whose date differs from UTC's now: at any instant UTC-12 or UTC+14 has another date.
	const now = Date.now();
	const tz = ["Etc/GMT+12", "Etc/GMT-14"].find((z) => dayOf(now, z) !== dayOf(now, "UTC"))!;
	const w = await world({}, true, s.control, tz);
	const role = newId("role") as RoleId;
	const e = await s.control.query("select (append_event($1, 'task.capped', $2, null, $3, $4)).at", [newId("event"), w.entity, w.policyId, { cap: "tasks_per_role_per_day", role, task_type: "support.note", to: { title: "gm", business: null } }]);
	const day = dayOf(e.rows[0].at.getTime(), tz);
	assert.notEqual(day, dayOf(e.rows[0].at.getTime(), "UTC"));
	assert.deepEqual((await w.l.snapshot(at(now))).caps.filter((c) => c.role === role), [{ cap: "tasks_per_role_per_day", role, day }]);
	assert.deepEqual((await w.l.watch(at(now))).raised.filter((a) => a.check === "caps").map((a) => a.key), [`caps/tasks_per_role_per_day/${role}/${day}`]);
});

test("Perf: a watchdog pass finishes in under 10 seconds with 10,000 open tasks, all overdue", async () => {
	const w = await world(Object.fromEntries(["reconcile.daily", "venture.daily_review", "audit.segment", "money.invariants"].map((c) => [c, at(NOW - 7 * 24 * H)])));
	const tty = (await s.admin.query("select task_type from task where business = $1", [w.biz])).rows[0]?.task_type;
	// The first pass after an outage raises every alert at once: each task's deadline has passed.
	await s.admin.query(
		`insert into task (id, business, task_type, owner_role, deadline) select 'task_' || lpad(i::text, 26, '0'), $1, $2, $3, $4::timestamptz - make_interval(mins => i) from generate_series(1, 10000) i`,
		[w.biz, tty, w.role.ceo, at(NOW)],
	);
	const t0 = performance.now();
	const r = await w.l.watch(at(NOW));
	const ms = performance.now() - t0;
	console.log(`watchdog pass: ${ms.toFixed(0)} ms, ${r.raised.length} alerts raised`);
	assert.equal(r.raised.filter((x) => x.check === "tasks").length, 10_000, "every task's deadline passed");
	assert.equal((await events(w.entity, "watchdog.alert")).length, r.raised.length, "each raised alert is recorded");
	assert.ok(ms < 10_000, `${ms} ms`);
	const t1 = performance.now();
	await w.l.watch(at(NOW + 60_000));
	console.log(`watchdog pass, nothing new: ${(performance.now() - t1).toFixed(0)} ms`);
});

// The pass with every part production wires into it: accountability's detection hook, the improvement backlog's
// filing of each raised alert and its weekly review's cycle, GitLab's backups check and coalescing dispatch cycle, the
// hourly synthetic checks' cycle, and the audit's open findings. The first pass raises the test above's 10,000 alerts and opens accountability's 10,000 follow-ups at once, and a later one
// escalates them all. Detection runs inside the pass, so the pass keeps the watchdog's bound: under 10 seconds with 10,000
// open tasks. Each test gets 30 s, so the seeding and the timed passes are tests of their own on one world.
let full: { entity: LegalEntityId; ceo: RoleId; t0: number; timed: (t: number) => Promise<{ ms: number; raised: { check: string }[] }> };
const load = () => loadavg().map((x) => x.toFixed(2)).join(" ");
test("Perf: every hook set: 10,000 open tasks of one venture, each with its task.created event, and a failed GitLab backup", async () => {
	const t0 = Date.now();
	const live = Object.fromEntries(["reconcile.daily", "venture.daily_review", "audit.segment", "money.invariants", "improvement.weekly_review", "self_hosted.version_check", "runners.dispatch", "synthetic.hourly"].map((c) => [c, at(t0 - 7 * 24 * H)]));
	const w = await world(live);
	const gm = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, w.biz]);
	const { tasks } = await upgradeTasks(w);
	const acc = accountability({ pool: s.control, entity: w.entity, roles: { ceo: w.role.ceo!, owner: w.role.owner!, leads: {} }, tz: TZ, policy: operating.accountability, open_tasks_per_role: operating.loop.wip.open_tasks_per_role, tasks });
	const l = loop({
		pool: s.control,
		entity: w.entity,
		tz: TZ,
		live,
		limits: LIMITS,
		treasuryHold: async (t, c) => w.a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "treasury", by: w.role.controller as RoleId, at: t }, c),
		beat: async () => {},
		accountability: acc.pass,
	});
	const u = new URL(s.url);
	u.username = "office_executor";
	const executor = new pg.Pool({ connectionString: u.toString(), max: 1 });
	try {
		await backupRecord({ pool: executor, entity: w.entity, tool: "gitlab", vm: "vm-gitlab" })({ at: t0 - H, ok: false, command: "office-backup-a", trigger: "forced" });
	} finally {
		await close(executor);
	}
	// Due a day after they open, so the first pass, a day and an hour on, finds each one past its deadline and unclaimed.
	const tty = (await s.admin.query("select task_type from task where business = $1", [w.biz])).rows[0]?.task_type;
	const ids = Array.from({ length: 10_000 }, () => newId("task"));
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline, priority) select unnest($1::text[]), $2, $3, $4, $5, 'P2'", [ids, w.biz, tty, gm, at(t0 + 24 * H)]);
	await s.control.query("select count(*) from append_events($1, $2, $3, $4, $5, $6::jsonb[])", [w.entity, w.policyId, ids.map(() => newId("event")), ids.map(() => "task.created"), ids.map(() => w.biz), ids.map((task) => JSON.stringify({ task }))]);
	const timed = async (t: number) => {
		const start = performance.now();
		const r = await l.watch(at(t));
		return { ms: Math.round(performance.now() - start), raised: r.raised };
	};
	full = { entity: w.entity, ceo: w.role.ceo!, t0, timed };
});

test("Perf: every hook set: a watchdog pass finishes in under 10 seconds raising 10,000 task alerts and opening 10,000 follow-ups at once", async () => {
	const { entity, t0, timed } = full;
	const first = await timed(t0 + 25 * H);
	const quiet = await timed(t0 + 26 * H);
	console.log(`every hook: first pass ${first.ms} ms, ${first.raised.length} alerts raised; quiet pass ${quiet.ms} ms; load average ${load()}`);
	const count = async (sql: string) => (await s.admin.query(sql, [entity])).rows[0].n;
	// Each part did its work in the timed pass.
	assert.equal(first.raised.filter((a) => a.check === "tasks").length, 10_000, "every task's deadline passed");
	assert.equal(first.raised.filter((a) => a.check === "backups").length, 1, "the failed backup's alert");
	assert.equal(await count("select count(*)::int as n from followup where entity = $1 and closed_at is null"), 10_001, "a follow-up for each unclaimed task, and the capacity one");
	assert.ok((await count("select count(*)::int as n from improvement_signal where entity = $1")) >= 10_000, "each raised alert filed");
	assert.ok((await count("select count(*)::int as n from cycle_run where entity = $1 and loop = 'improvement.weekly_review' and state = 'missed'")) > 0, "the weekly review's cycle is watched");
	for (const ms of [first.ms, quiet.ms]) assert.ok(ms < 10_000, `${ms} ms`);
});

test("Perf: every hook set: a watchdog pass finishes in under 10 seconds escalating 10,000 follow-ups at once", async () => {
	const { entity, ceo, t0, timed } = full;
	const climbing = await timed(t0 + 74 * H);
	console.log(`every hook: escalating pass ${climbing.ms} ms; load average ${load()}`);
	assert.equal((await s.admin.query("select count(*)::int as n from followup where entity = $1 and closed_at is null and acting_role = $2", [entity, ceo])).rows[0].n, 10_001);
	assert.ok(climbing.ms < 10_000, `${climbing.ms} ms`);
});

test("G-79: a failed GitLab backup the executor records raises the Platform lead's backups alert, and the next good backup clears it", async () => {
	const w = await world();
	const u = new URL(s.url);
	u.username = "office_executor";
	const executor = new pg.Pool({ connectionString: u.toString(), max: 1 });
	try {
		const record = backupRecord({ pool: executor, entity: w.entity, tool: "gitlab", vm: "vm-gitlab" });
		const last = () => latestBackup({ pool: executor, entity: w.entity, tool: "gitlab" });
		assert.equal(await last(), null, "a restarted executor with no backup on record");
		await record({ at: NOW - 2 * H, ok: true, command: "office-backup-a", trigger: "stop" });
		assert.deepEqual((await w.l.watch(at(NOW - H))).raised, [], "a good backup raises nothing");
		await record({ at: NOW - H, ok: false, command: "office-backup-b", trigger: "forced" });
		const raised = (await w.l.watch(at(NOW))).raised.filter((a) => a.check === "backups");
		assert.deepEqual(
			raised.map((a) => [a.key, a.to, a.subject]),
			[[`backups/gitlab/${at(NOW - H)}`, [{ title: "platform_lead", business: null }], `the gitlab backup office-backup-b failed at ${minute(NOW - H)}`]],
		);
		assert.deepEqual((await events(w.entity, "backup.finished")).map((p) => [p.vm, p.trigger, p.ok]), [["vm-gitlab", "stop", true], ["vm-gitlab", "forced", false]]);
		// Another tool's backup is not this tool's: a restart of the executor reads the gitlab one it recorded last.
		await backupRecord({ pool: executor, entity: w.entity, tool: "wiki", vm: "vm-wiki" })({ at: NOW - H / 2, ok: true, command: "office-backup-w", trigger: "stop" });
		assert.deepEqual(await last(), { at: NOW - H, ok: false });
		// A second failure in a row keeps the one alert open under the first failure's key: no new key, nothing
		// cleared.
		await record({ at: NOW - H / 4, ok: false, command: "office-backup-b2", trigger: "forced" });
		const again = await w.l.watch(at(NOW + H / 4));
		assert.deepEqual([again.raised.filter((a) => a.check === "backups"), again.cleared], [[], []]);
		await record({ at: NOW + H, ok: true, command: "office-backup-c", trigger: "stop" });
		const good = await w.l.watch(at(NOW + 2 * H));
		assert.deepEqual([good.raised.filter((a) => a.check === "backups"), good.cleared], [[], [`backups/gitlab/${at(NOW - H)}`]], "the good backup clears the alert and raises none");
		// A failure after that good backup starts a new run of failures, keyed by itself.
		await record({ at: NOW + 3 * H, ok: false, command: "office-backup-d", trigger: "stop" });
		assert.deepEqual((await w.l.watch(at(NOW + 4 * H))).raised.filter((a) => a.check === "backups").map((a) => a.key), [`backups/gitlab/${at(NOW + 3 * H)}`]);
	} finally {
		await close(executor);
	}
});

test("G-79: the backups check counts the minutes the runner dispatch found the GitLab VM running since its last good backup, and alerts the Platform lead past 26 hours", async () => {
	const w = await world();
	const u = new URL(s.url);
	u.username = "office_executor";
	const executor = new pg.Pool({ connectionString: u.toString(), max: 1 });
	try {
		const record = backupRecord({ pool: executor, entity: w.entity, tool: "gitlab", vm: "vm-gitlab" });
		const good = NOW - 40 * H;
		await record({ at: good, ok: true, command: "office-backup-a", trigger: "stop" });
		// Dispatch runs a minute apart, as the executor records them, each saying whether the VM ran.
		const runs = (from: number, n: number, running: boolean) =>
			s.admin.query(
				`insert into cycle_run (id, loop, planned_at, entity, business, deadline, started_at, state, output, reason, recorded_at)
				select id, 'runners.dispatch', p, $1, null, p + interval '5 minutes', p, 'completed', $4::jsonb, null, p from unnest($2::text[], $3::timestamptz[]) as x(id, p)`,
				[w.entity, Array.from({ length: n }, () => newId("cycle_run")), Array.from({ length: n }, (_, i) => at(from + i * 60_000)), JSON.stringify({ started: [], running })],
			);
		await runs(NOW - 42 * H, 120, true);
		await runs(NOW - 30 * H, 26 * 60, true);
		await runs(NOW - 4 * H, 60, false);
		const stale = async (t: number) => (await w.l.watch(at(t))).raised.filter((a) => a.check === "backups").map((a) => [a.key, a.to]);
		assert.deepEqual(await stale(NOW), [], "26 hours of running since the good backup, and the minutes before it do not count");
		await runs(NOW - 2 * H, 1, true);
		assert.deepEqual(await stale(NOW), [[`backups/gitlab/stale/${at(good)}`, [{ title: "platform_lead", business: null }]]]);
		await record({ at: NOW - H, ok: true, command: "office-backup-b", trigger: "idle" });
		assert.deepEqual((await w.l.watch(at(NOW + H))).cleared, [`backups/gitlab/stale/${at(good)}`]);
	} finally {
		await close(executor);
	}
});

// A gitlab.create_project control left ready, with a capability that expires a few minutes from the database's own
// clock, which the executor's claim reads; and the executor's calls for it, through claim.ts as office_executor.
async function claimedProject(w: Awaited<ReturnType<typeof world>>, executor: pg.Pool) {
	const gm = newId("role");
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, w.biz]);
	const task = (await s.admin.query("select id from task where business = $1 limit 1", [w.biz])).rows[0].id as string;
	const request = newId("action_request") as ActionRequestId;
	const capability = newId("capability");
	const nonce = newId("event");
	const expires = Date.now() + 5 * 60_000;
	const action = { kind: "gitlab.create_project", entity: w.entity, business: w.biz, expires_at: at(expires), project: w.biz.toLowerCase(), exceptions: [] };
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'ready')", [request, task, gm, "a".repeat(64), action]);
	await s.admin.query("insert into capability (id, action_request, nonce, issued_at, expires_at, payload, signature) values ($1, $2, $3, now(), $4, '{}', 'fixture')", [capability, request, nonce, at(expires)]);
	const run = capabilityCalls({ pool: executor, entity: w.entity, now: Date.now });
	return {
		request,
		expires,
		// The run's first call: its provider.called row, which claims the capability.
		claim: () => run.called({ kind: "gitlab.create_project", business: w.biz, request, operation: "projects.create", call_sha256: "b".repeat(64), claim: { capability, nonce } }),
		// The receipt a run cut off after its claim records.
		cutOff: () => run.executed({ business: w.biz, request, capability, result: { operation: "gitlab.create_project", answer: "refused", status: 503, effect: null, trigger: "no_effect_confirmed", left: { project: null, runner: null } } }),
		// The receipt of a run that made the project, as infra/project.ts records it.
		made: () => run.executed({ business: w.biz, request, capability, result: { operation: "projects.create", answer: "effect", effect: null, trigger: "effect_confirmed", project: 7, runner: 9, reused: false, exceptions: [] } }),
	};
}

test("a mail subscription the latest run skipped alerts the Platform lead once per connector, unless a revoke or an open hold explains it", async () => {
	const w = await world();
	const [lost, revoked, held] = [newId("connector"), newId("connector"), newId("connector")] as ConnectorId[];
	for (const [k, state] of [[lost, "live"], [revoked, "revoked"], [held, "live"]] as const) await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', $3)", [k, w.biz, state]);
	await s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by) values ($1, 'connector', $2, 'compliance', 'fixture')", [newId("hold"), held]);
	const skipped = [lost, revoked, held].map((connector) => ({ connector, business: w.biz }));
	const subs = async (t: number) => {
		const r = await w.l.watch(at(t));
		return { raised: r.raised.filter((a) => a.check === "subscriptions").map((a) => [a.key, a.to]), cleared: r.cleared.filter((k) => k.startsWith("subscriptions/")) };
	};
	const key = `subscriptions/skipped/${lost}`;
	assert.equal((await w.l.complete("mail.subscriptions", null, at(NOW - H), { renewed: 0, created: 0, skipped }, at(NOW - H + 60_000))).ok, true);
	assert.deepEqual(await subs(NOW), { raised: [[key, [{ title: "platform_lead", business: null }]]], cleared: [] });
	assert.equal((await w.l.complete("mail.subscriptions", null, at(NOW), { renewed: 0, created: 0, skipped }, at(NOW + 60_000))).ok, true);
	assert.deepEqual(await subs(NOW + 2 * 60_000), { raised: [], cleared: [] }, "a later run that skips it again raises nothing new");
	assert.equal((await w.l.complete("mail.subscriptions", null, at(NOW + H), { renewed: 1, created: 0 }, at(NOW + H + 60_000))).ok, true);
	assert.deepEqual(await subs(NOW + H + 2 * 60_000), { raised: [], cleared: [key] }, "a run that serves it again clears it");
});

test("the watchdog's sandbox check keeps a venture's no_project record open, raising nothing new, until a gitlab.create_project for it executes with its effect confirmed, then clears it", async () => {
	const w = await world();
	const executor = new pg.Pool({ connectionString: Object.assign(new URL(s.url), { username: "office_executor" }).toString(), max: 1 });
	const sandbox = async (t: number) => {
		const r = await w.l.watch(at(t));
		return { raised: r.raised.filter((a) => a.check === "sandbox").map((a) => a.key), cleared: r.cleared.filter((k) => k.startsWith("sandbox/")) };
	};
	try {
		const key = `sandbox/no_project/${w.biz}`;
		assert.equal(await recordNoProject(s.control, w.entity, w.biz), true);
		assert.equal(await recordNoProject(s.control, w.entity, w.biz), false, "recorded once");
		assert.deepEqual(await sandbox(NOW), { raised: [], cleared: [] });
		// A run that confirmed no effect made no project: the record stands.
		const failed = await claimedProject(w, executor);
		await failed.claim();
		await failed.cutOff();
		assert.deepEqual(await sandbox(NOW + 60_000), { raised: [], cleared: [] });
		assert.deepEqual(await noProjects(s.control, w.entity), [w.biz]);
		const made = await claimedProject(w, executor);
		await made.claim();
		await made.made();
		assert.deepEqual(await sandbox(NOW + 120_000), { raised: [], cleared: [key] });
		assert.deepEqual(await noProjects(s.control, w.entity), []);
		assert.deepEqual((await events(w.entity, "watchdog.alert")).filter((p) => p.key === key).map((p) => p.state), ["open", "cleared"]);
	} finally {
		await close(executor);
	}
});
const stuck = async (w: Awaited<ReturnType<typeof world>>, t: number) => {
	const r = await w.l.watch(at(t));
	return { raised: r.raised.filter((a) => a.check === "actions").map((a) => [a.key, a.to, a.subject]), cleared: r.cleared.filter((k) => k.startsWith("actions/")) };
};
const executorPool = () => new pg.Pool({ connectionString: Object.assign(new URL(s.url), { username: "office_executor" }).toString(), max: 1 });

test("a gitlab.create_project cut off after its claim, whose outcome control has not applied, alerts the Platform lead once its capability's expiry and the landing bound pass, not again while it stays executing, and clears once it ends", async () => {
	const w = await world();
	const executor = executorPool();
	try {
		const p = await claimedProject(w, executor);
		await p.claim();
		await p.cutOff();
		// control's tick moved the claimed request to executing, and has not yet applied the receipt's outcome.
		assert.equal((await w.a.claimed({ request: p.request })).ok, true);
		const bound = p.expires + LANDING_SECONDS * 1000;
		assert.deepEqual(await stuck(w, bound - 60_000), { raised: [], cleared: [] }, "a call may still land until the bound passes");
		const key = `actions/gitlab.create_project/${p.request}`;
		assert.deepEqual(await stuck(w, bound + 60_000), {
			raised: [[key, [{ title: "platform_lead", business: null }], `gitlab.create_project request ${p.request} has an outcome but is still executing since its capability expired at ${minute(p.expires)}`]],
			cleared: [],
		});
		assert.deepEqual(await stuck(w, bound + 20 * 60_000), { raised: [], cleared: [] }, "the alert is raised once while the request stays executing");
		assert.equal((await w.a.finish({ request: p.request, at: at(bound) })).ok, true);
		assert.deepEqual(await stuck(w, bound + 40 * 60_000), { raised: [], cleared: [key] }, "the request ended failed, which clears the alert");
	} finally {
		await close(executor);
	}
});

test("a gitlab.create_project whose run records its outcome, and which control's tick ends, never raises a stuck-action alert", async () => {
	const w = await world();
	const executor = executorPool();
	try {
		const p = await claimedProject(w, executor);
		await p.claim();
		await p.cutOff();
		await w.a.advance(at(Date.now()));
		assert.equal((await s.admin.query("select state from action_request where id = $1", [p.request])).rows[0].state, "failed");
		assert.deepEqual(await stuck(w, p.expires + 2 * LANDING_SECONDS * 1000), { raised: [], cleared: [] });
	} finally {
		await close(executor);
	}
});

test("a run a crash cut off after its claim, with no receipt, alerts the Platform lead that its request has no outcome, whether control's tick moved it to executing or not", async () => {
	const w = await world();
	const executor = executorPool();
	try {
		const ready = await claimedProject(w, executor);
		await ready.claim();
		const moved = await claimedProject(w, executor);
		await moved.claim();
		assert.equal((await w.a.claimed({ request: moved.request })).ok, true);
		const t = Math.max(ready.expires, moved.expires) + LANDING_SECONDS * 1000 + 60_000;
		const { raised } = await stuck(w, t);
		assert.deepEqual(
			raised.map(([key, , subject]) => [key, subject]),
			[ready, moved].map((p) => [`actions/gitlab.create_project/${p.request}`, `gitlab.create_project request ${p.request} has no outcome since its capability expired at ${minute(p.expires)}`]),
		);
	} finally {
		await close(executor);
	}
});

// The cycles on the internal GitLab, each through its executor port, as processor.backfill runs: here with ports
// that return what the executor's would (packages/executor/infra/runners.ts dispatchPort, version.ts versionCheck).
const runsOf = async (entity: LegalEntityId, cycle: string) => (await s.admin.query("select planned_at, state, output from cycle_run where entity = $1 and loop = $2 order by planned_at", [entity, cycle])).rows.map((r) => [at(r.planned_at.getTime()), r.state, r.output]);

test("the runner dispatch runs each minute through its port and records what it started once; a minute whose port threw is recorded missed 5 minutes on, to the Platform lead", async () => {
	const first = zoned("2026-12-10", "09:00", TZ);
	const w = await world({ "runners.dispatch": at(first) });
	const started = [{ ok: true, business: w.biz, ci_job: 7, execution: "job-a-exec-a" }];
	let calls = 0;
	const dispatch = async () => {
		calls++;
		return { started, running: true };
	};
	const r = await w.l.dispatchRunners(at(first), at(first + 20_000), dispatch);
	assert.equal(r.ok && r.state, "completed");
	assert.deepEqual(await w.l.dispatchRunners(at(first), at(first + 40_000), dispatch), { ok: false, reason: "already_recorded" });
	assert.equal(calls, 1, "a second call for a recorded minute runs no dispatch");
	await assert.rejects(
		w.l.dispatchRunners(at(first + 60_000), at(first + 80_000), async () => Promise.reject(new Error("gitlab unreachable"))),
		/gitlab unreachable/,
	);
	assert.deepEqual((await w.l.watch(at(first + 5 * 60_000))).raised.filter((a) => a.check === "cycles"), [], "the 09:01 run is not due until 09:06");
	assert.deepEqual((await w.l.watch(at(first + 6 * 60_000))).raised.filter((a) => a.check === "cycles"), [], "a 5-minute outage alerts no one");
	assert.deepEqual(await runsOf(w.entity, "runners.dispatch"), [
		[at(first), "completed", { started, running: true }],
		[at(first + 60_000), "missed", null],
	]);
	assert.deepEqual((await events(w.entity, "cycle.missed")).map((p) => [p.planned_at, p.missed]), [[at(first + 60_000), 1]]);
	const raised = (await w.l.watch(at(first + 16 * 60_000))).raised.filter((a) => a.check === "cycles");
	assert.deepEqual(
		raised.map((a) => [a.key, a.to]),
		[[`cycles/runners.dispatch/-/outage/${at(first + 60_000)}`, [{ title: "platform_lead", business: null }]]],
		"no run has completed for 15 minutes",
	);
	assert.deepEqual((await events(w.entity, "cycle.missed")).map((p) => [p.planned_at, p.missed]), [[at(first + 60_000), 1], [at(first + 11 * 60_000), 11]], "one row per pass for the latest run, with the runs it stands for");
	// The executor is back: the next run completes and the outage's alert clears.
	await w.l.dispatchRunners(at(first + 17 * 60_000), at(first + 17 * 60_000 + 20_000), dispatch);
	assert.deepEqual((await w.l.watch(at(first + 23 * 60_000))).cleared, [`cycles/runners.dispatch/-/outage/${at(first + 60_000)}`]);
});

test("a pass records every run it finds missed in one statement: two days without the hourly checks are 48 rows and 48 events from one insert", async () => {
	// office_control's pool, counting each statement that inserts cycle runs.
	let inserts = 0;
	const counted = new pg.Pool({ ...s.control.options, max: 4 });
	counted.on("connect", (client) => {
		const query = client.query.bind(client) as (...a: unknown[]) => unknown;
		(client as unknown as { query: typeof query }).query = (...a: unknown[]) => {
			const text = typeof a[0] === "string" ? a[0] : (a[0] as { text?: string } | undefined)?.text;
			if (text?.includes("insert into cycle_run")) inserts++;
			return query(...a);
		};
	});
	try {
		const w = await world({ "synthetic.hourly": at(NOW - 48 * H) }, true, counted);
		inserts = 0;
		await w.l.watch(at(NOW));
		const missed = await runsOf(w.entity, "synthetic.hourly");
		assert.equal(missed.length, 48);
		assert.ok(missed.every(([, state]) => state === "missed"));
		assert.equal((await events(w.entity, "cycle.missed")).length, 48, "one event a run");
		assert.equal(inserts, 1, "one insert for the pass's 48 runs");
		inserts = 0;
		await w.l.watch(at(NOW + 1_000));
		assert.equal((await runsOf(w.entity, "synthetic.hourly")).length, 48, "a second pass records none again");
		assert.equal((await events(w.entity, "cycle.missed")).length, 48);
	} finally {
		await close(counted);
	}
});

test("the hourly synthetic checks run as their cycle through delivery's port, at the run's time, and record what failed, rolled back and filed once", async () => {
	const first = zoned("2026-12-10", "09:00", TZ);
	const w = await world({ "synthetic.hourly": at(first) });
	const found = { failed: [`${w.biz}/checkout`], rolled_back: [], tickets: [newId("ticket")] };
	const ran: Instant[] = [];
	const check = async (x: Instant) => {
		ran.push(x);
		return ran.length === 1 ? found : { failed: [], rolled_back: [], tickets: [] };
	};
	const r = await w.l.checkSites(at(first), at(first + 20_000), check);
	assert.equal(r.ok && r.state, "completed");
	assert.deepEqual(await w.l.checkSites(at(first), at(first + 40_000), check), { ok: false, reason: "already_recorded" });
	assert.deepEqual(ran, [at(first + 20_000)], "a second call for a recorded hour runs no checks");
	await w.l.checkSites(at(first + H), at(first + H + 20_000), check);
	assert.deepEqual(await runsOf(w.entity, "synthetic.hourly"), [
		[at(first), "completed", found],
		[at(first + H), "completed", { failed: [], rolled_back: [], tickets: [] }],
	]);
});

test("an executor outage of the every-minute runner dispatch raises one alert, keyed by its start: the Platform lead after 15 minutes, the owner too after 2 hours, and an 8-day outage records one row a pass", async () => {
	const start = NOW - 20 * 60_000;
	const short = await world({ "runners.dispatch": at(start) });
	const cyc = async (w: typeof short, t: number) => (await w.l.watch(at(t))).raised.filter((a) => a.check === "cycles").map((a) => [a.key, a.to.map((x) => x.title)]);
	assert.deepEqual(await cyc(short, NOW), [[`cycles/runners.dispatch/-/outage/${at(start)}`, ["platform_lead"]]], "20 minutes down reaches the Platform lead only");
	assert.deepEqual(await cyc(short, NOW + 15 * 60_000), [], "a later pass raises no new key");
	assert.equal((await events(short.entity, "cycle.missed")).length, 2, "one row a pass");
	const long = await world({ "runners.dispatch": at(NOW - 8 * 86_400_000) });
	const t0 = performance.now();
	assert.deepEqual(await cyc(long, NOW), [[`cycles/runners.dispatch/-/outage/${at(NOW - 8 * 86_400_000)}/owner`, ["platform_lead", "owner"]]]);
	const took = performance.now() - t0;
	assert.deepEqual((await events(long.entity, "cycle.missed")).map((p) => p.missed), [8 * 1440 - 4], "one row for the 8 days");
	assert.deepEqual(await cyc(long, NOW + 15 * 60_000), [], "a later pass raises no new key");
	assert.ok(took < 10_000, `${took.toFixed(0)} ms`);
});

// control's task opener over the registry in task-types/, for the version check's upgrade tasks, held by the world's
// Platform lead.
async function upgradeTasks(w: Awaited<ReturnType<typeof world>>) {
	return { tasks: await opener(w), lead: w.role.platform_lead! };
}

async function opener(w: Awaited<ReturnType<typeof world>>) {
	const tasks = taskControl({
		pool: s.control,
		registry: loadTaskTypes(),
		policy: operating.loop.ladder,
		briefingCap: operating.loop.briefing_max_tokens,
		review: async () => ({ reviewer: w.role.ceo!, accepted: true, reason: null }),
		tz: TZ,
		caps: { tasks_per_role_per_day: operating.loop.fan_out.tasks_per_role_per_day, open_tasks_per_role: operating.loop.wip.open_tasks_per_role },
	});
	await tasks.sync();
	return tasks;
}

test("the version check runs daily through its port and records the upgrades due once; a day whose port threw is recorded missed at 10:00, to the Platform lead", async () => {
	const tue = zoned("2026-12-08", "00:00", TZ);
	const wed = zoned("2026-12-09", "00:00", TZ);
	const w = await world({ "self_hosted.version_check": at(tue) });
	const up = await upgradeTasks(w);
	const upgrades = [{ tool: "gitlab", current: "17.3.1", latest: "17.5.2", behind: 2, security: null, due_by: at(tue + 7 * 24 * H) }];
	let calls = 0;
	const check = async () => {
		calls++;
		return upgrades;
	};
	assert.equal(await w.l.checkVersions(at(tue), at(tue + 5 * 60_000), check, up).then((r) => r.ok && r.state), "completed");
	assert.deepEqual(await w.l.checkVersions(at(tue), at(tue + H), check, up), { ok: false, reason: "already_recorded" });
	assert.equal(calls, 1);
	await assert.rejects(w.l.checkVersions(at(wed), at(wed + 5 * 60_000), async () => Promise.reject(new Error("releases unreachable")), up), /releases unreachable/);
	const raised = (await w.l.watch(at(zoned("2026-12-09", "10:00", TZ)))).raised.filter((a) => a.check === "cycles");
	assert.deepEqual(
		raised.map((a) => [a.key, a.to, a.subject]),
		[[`cycles/self_hosted.version_check/-/${at(wed)}`, [{ title: "platform_lead", business: null }], `self_hosted.version_check missed its deadline at ${minute(zoned("2026-12-09", "10:00", TZ))}`]],
	);
	const [task] = (await s.admin.query("select id from task where owner_role = $1", [up.lead])).rows.map((r) => String(r.id));
	assert.deepEqual(await runsOf(w.entity, "self_hosted.version_check"), [
		[at(tue), "completed", { upgrades, tasks: [task] }],
		[at(wed), "missed", null],
	]);
	await s.admin.query("update task set state = 'cancelled' where owner_role = $1", [up.lead]);
});

// G-79's upgrade task. The check's upgrades open a platform.self_hosted_upgrade task for the Platform lead, one open
// task per tool and version, due when the upgrade is.
test("G-79: an upgrade due opens one upgrade task for the Platform lead per version, kept while it is open, and opened again once it closes", async () => {
	const day = (d: number) => zoned(`2026-12-${String(8 + d).padStart(2, "0")}`, "00:00", TZ);
	const w = await world({ "self_hosted.version_check": at(day(0)) });
	const up = await upgradeTasks(w);
	const upgrade = (latest: string, due: string) => ({ tool: "gitlab", current: "18.4.3", latest, behind: 2, security: { tag: "v18.5.1-ee", released_at: "2026-11-12T00:00:00.000Z", due_by: due }, due_by: due });
	const v186 = upgrade("18.6.0", "2026-11-19T00:00:00.000Z");
	const v187 = { ...upgrade("18.7.0", "2026-12-25T00:00:00.000Z"), security: null };
	const open = async () =>
		(
			await s.admin.query(
				"select t.id, tt.name as type, t.owner_role, t.input, t.deadline, t.priority from task t join task_type tt on tt.id = t.task_type where t.owner_role = $1 and t.state in ('open', 'claimed', 'waiting') order by t.input ->> 'latest'",
				[w.role.platform_lead],
			)
		).rows.map((t) => [t.type, t.owner_role, t.input, at(t.deadline.getTime()), t.priority]);
	const checkOn = (d: number, found: UpgradeDue[]) => w.l.checkVersions(at(day(d)), at(day(d) + 5 * 60_000), async () => found, up);
	assert.equal((await checkOn(0, [v186])).ok, true);
	const first = [["platform.self_hosted_upgrade", w.role.platform_lead, { tool: "gitlab", current: "18.4.3", latest: "18.6.0", behind: 2, security: "v18.5.1-ee" }, "2026-11-19T00:00:00.000Z", "P1"]];
	assert.deepEqual(await open(), first);
	assert.equal((await checkOn(1, [v186])).ok, true);
	assert.deepEqual(await open(), first, "the next day's check keeps the open task for 18.6.0 and opens no second one");
	await checkOn(2, [v187]);
	assert.deepEqual(await open(), [...first, ["platform.self_hosted_upgrade", w.role.platform_lead, { tool: "gitlab", current: "18.4.3", latest: "18.7.0", behind: 2 }, "2026-12-25T00:00:00.000Z", "P1"]]);
	await s.admin.query("update task set state = 'cancelled' where owner_role = $1", [w.role.platform_lead]);
	await checkOn(3, [v187]);
	assert.equal((await open()).length, 1, "a version whose task closed while it is still due opens a new one");
	await checkOn(4, []);
	assert.equal((await open()).length, 1);
	const outputs = (await runsOf(w.entity, "self_hosted.version_check")).map(([, state, output]) => [state, (output as { tasks: string[] }).tasks.length]);
	assert.deepEqual(outputs, [["completed", 1], ["completed", 1], ["completed", 1], ["completed", 1], ["completed", 0]]);
	await s.admin.query("update task set state = 'cancelled' where owner_role = $1", [w.role.platform_lead]);
});

// The executor refuses every provider call of the entity under the owner stop, and every external write under an
// audit hold, so a cycle's port that calls a provider throws. These ports throw while `held` says so, with the
// executor's own messages.
const ok = <T>(r: { ok: true; value: T } | { ok: false }): T => {
	if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`);
	return r.value;
};
const cyclesMissed = async (entity: LegalEntityId) => (await events(entity, "cycle.missed")).map((p) => [p.cycle, p.planned_at, p.reason]);

test("a mail.subscriptions run refused by the owner stop completes with its refusal and is not missed, the version check too, and the next run after the release does the work", async () => {
	const day = zoned("2026-12-10", "00:00", TZ);
	const ten = zoned("2026-12-10", "10:00", TZ);
	const w = await world({ "mail.subscriptions": at(ten), "self_hosted.version_check": at(day) });
	const up = await upgradeTasks(w);
	let held = true;
	let calls = 0;
	const kept = async () => {
		calls++;
		if (held) throw new Error('the executor answered /mail/subscriptions with 500: {"error":"blocked"}');
		return { renewed: 1, created: 0 };
	};
	const stop = ok(await w.a.stop({ scope: { scope: "entity", entity: w.entity }, owner: w.role.owner as RoleId, at: at(day - H) }));
	const sub = (h: number) => w.l.run("mail.subscriptions", null, at(ten + h * H), kept, () => at(ten + h * H + 60_000));
	assert.deepEqual(await sub(0).then((r) => r.ok && r.state), "completed");
	const versions = await w.l.checkVersions(at(day), at(day + 5 * 60_000), async () => Promise.reject(new Error("releases.list was not sent: an owner stop is in force")), up);
	assert.equal(versions.ok && versions.state, "completed");
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner as RoleId, at: at(ten + 30 * 60_000) }));
	held = false;
	assert.equal(await sub(1).then((r) => r.ok && r.state), "completed");
	assert.equal(calls, 2, "the refused run called its port once, and the run after the release called it again");
	assert.deepEqual(await runsOf(w.entity, "mail.subscriptions"), [
		[at(ten), "completed", { renewed: 0, created: 0, refused: ["stop"] }],
		[at(ten + H), "completed", { renewed: 1, created: 0 }],
	]);
	assert.deepEqual(await runsOf(w.entity, "self_hosted.version_check"), [[at(day), "completed", { upgrades: [], tasks: [], refused: ["stop"] }]]);
	const raised = (await w.l.watch(at(ten + 2 * H + 30 * 60_000))).raised.filter((a) => a.check === "cycles");
	assert.deepEqual([raised, await cyclesMissed(w.entity)], [[], []], "the watchdog counts neither refused run missed");
});

test("the same under an audit hold: a refused mail.subscriptions run completes with its refusal, is not missed, and the next run after the owner's release does the work", async () => {
	const ten = zoned("2026-12-10", "10:00", TZ);
	const w = await world({ "mail.subscriptions": at(ten) });
	let held = true;
	const kept = async () => {
		if (held) throw new Error('the executor answered /mail/subscriptions with 500: {"error":"blocked"}');
		return { renewed: 0, created: 1 };
	};
	const hold = ok(await w.a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "audit", by: w.role.controller as RoleId, at: at(ten - H) }));
	const sub = (h: number) => w.l.run("mail.subscriptions", null, at(ten + h * H), kept, () => at(ten + h * H + 60_000));
	assert.equal(await sub(0).then((r) => r.ok && r.state), "completed");
	ok(await w.a.releaseHold({ hold, by: w.role.owner as RoleId, at: at(ten + 30 * 60_000) }));
	held = false;
	assert.equal(await sub(1).then((r) => r.ok && r.state), "completed");
	assert.deepEqual(await runsOf(w.entity, "mail.subscriptions"), [
		[at(ten), "completed", { renewed: 0, created: 0, refused: ["audit"] }],
		[at(ten + H), "completed", { renewed: 0, created: 1 }],
	]);
	const raised = (await w.l.watch(at(ten + 2 * H + 30 * 60_000))).raised.filter((a) => a.check === "cycles");
	assert.deepEqual([raised, await cyclesMissed(w.entity)], [[], []]);
});

test("a run that fails for any other reason is still missed: with no hold, under a treasury hold, under another entity's stop, and after the stop's release", async () => {
	const ten = zoned("2026-12-10", "10:00", TZ);
	const w = await world({ "mail.subscriptions": at(ten) });
	const other = await world();
	const failing = async () => Promise.reject(new Error("Graph unreachable"));
	const sub = (h: number) => w.l.run("mail.subscriptions", null, at(ten + h * H), failing, () => at(ten + h * H + 60_000));
	await assert.rejects(sub(0), /Graph unreachable/, "no hold");
	ok(await w.a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "treasury", by: w.role.controller as RoleId, at: at(ten + 30 * 60_000) }));
	await assert.rejects(sub(1), /Graph unreachable/, "a treasury hold refuses no read, and is no hold of this rule");
	ok(await other.a.stop({ scope: { scope: "entity", entity: other.entity }, owner: other.role.owner as RoleId, at: at(ten + 90 * 60_000) }));
	await assert.rejects(sub(2), /Graph unreachable/, "another entity's stop");
	const stop = ok(await w.a.stop({ scope: { scope: "entity", entity: w.entity }, owner: w.role.owner as RoleId, at: at(ten + 2 * H + 40 * 60_000) }));
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner as RoleId, at: at(ten + 2 * H + 50 * 60_000) }));
	await assert.rejects(sub(3), /Graph unreachable/, "a stop released before the run");
	await w.l.watch(at(ten + 4 * H + 30 * 60_000));
	assert.deepEqual(
		await cyclesMissed(w.entity),
		[0, 1, 2, 3].map((h) => ["mail.subscriptions", at(ten + h * H), "deadline_passed"]),
		"each run is the watchdog's to record missed at its deadline",
	);
});

// G-69 and G-71: a world whose watchdog places the audit hold through authority and opens the Controller's P0 task
// through control's task opener, as the control main wires them. `without` leaves one port out.
async function auditWorld(without?: "auditHold" | "controllerTasks") {
	const w = await world();
	const ports: Pick<LoopConfig, "auditHold" | "controllerTasks"> = {
		auditHold: async (t, c) => w.a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "audit", by: w.role.controller as RoleId, at: t }, c),
		controllerTasks: { tasks: await opener(w), controller: w.role.controller as RoleId },
	};
	if (without) delete ports[without];
	const l = loop({ pool: s.control, entity: w.entity, tz: TZ, live: {}, limits: LIMITS, treasuryHold: async (t, c) => w.a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "treasury", by: w.role.controller as RoleId, at: t }, c), beat: async () => {}, ...ports });
	return { ...w, l };
}
const auditHolds = async (entity: LegalEntityId) => (await s.admin.query("select scope, scope_ref, class, released_at from hold where scope_ref = $1 and class = 'audit' order by placed_at", [entity])).rows;

test("G-69: a chain_broken verdict alerts the owner and places the audit hold on the entity once, which only the owner releases", async () => {
	const w = await auditWorld();
	await auditAppend(auditPool, w.entity, "audit.chain_broken", { chain: "general", seq: 7, reason: "hash_mismatch" });
	const first = await w.l.watch(at(NOW));
	assert.deepEqual(first.raised.map((a) => [a.key, a.to.map((r) => r.title)]), [["audit/broken/general/7/hash_mismatch", ["owner"]]]);
	assert.deepEqual(await auditHolds(w.entity), [{ scope: "entity", scope_ref: w.entity, class: "audit", released_at: null }]);
	assert.deepEqual(await holds(w.entity), [{ scope: "entity", scope_ref: w.entity, class: "audit" }], "the audit hold, and no treasury hold");
	const again = await w.l.watch(at(NOW + 60_000));
	assert.deepEqual([again.raised, (await auditHolds(w.entity)).length], [[], 1], "a later pass places no second hold");
	const [hold] = (await s.admin.query("select id from hold where scope_ref = $1 and class = 'audit'", [w.entity])).rows.map((r) => r.id);
	assert.deepEqual(await w.a.releaseHold({ hold, by: w.role.controller as RoleId, at: at(NOW + 2 * 60_000) }), { ok: false, reason: "not_a_releaser" }, "the Controller may not release it");
	assert.deepEqual(await w.a.releaseHold({ hold, by: w.role.owner as RoleId, at: at(NOW + 3 * 60_000) }), { ok: true, value: null });
	// A later break of another seq is a new finding, and holds the entity again.
	await auditAppend(auditPool, w.entity, "audit.chain_broken", { chain: "general", seq: 9, reason: "hash_mismatch" });
	await w.l.watch(at(NOW + 4 * 60_000));
	assert.deepEqual((await auditHolds(w.entity)).map((h) => h.released_at === null), [false, true]);
});

test("G-69: a pass that must place the audit hold and has no port for it records nothing, so the break is not alerted without its hold", async () => {
	const w = await auditWorld("auditHold");
	await auditAppend(auditPool, w.entity, "audit.chain_broken", { chain: "accounting", seq: 3, reason: "segment_mismatch" });
	await assert.rejects(w.l.watch(at(NOW)), /no auditHold port/);
	assert.deepEqual([await events(w.entity, "watchdog.alert"), await auditHolds(w.entity)], [[], []]);
});

test("G-71: an effect.unexplained from reconciliation alerts the Controller and the owner, places a treasury hold and opens the Controller's P0 task once", async () => {
	const w = await auditWorld();
	const ref = `stripe:ch_dash_${w.entity.slice(-6).toLowerCase()}`;
	const feed: FeedSource = { connector: "processor", read: async () => ({ connector: "processor", effects: [{ connector: "processor", provider: "stripe", kind: "charge", ref: ref.slice(7), at: new Date().toISOString(), amount_cents: 900 }] }) };
	const r = await reconcile({ db: auditPool, entity: w.entity }, [feed], new Date(Date.now() - 86_400_000), new Date());
	assert.equal(r.unexplained.length, 1);
	const first = await w.l.watch(at(NOW));
	assert.deepEqual(first.raised.map((a) => [a.key, a.to.map((x) => x.title)]), [[`audit/unexplained/${ref}`, ["controller", "owner"]]]);
	assert.deepEqual(await holds(w.entity), [{ scope: "entity", scope_ref: w.entity, class: "treasury" }]);
	const tasks = async () =>
		(await s.admin.query("select t.id, tt.name as type, t.owner_role, t.priority, t.state, t.input, t.deadline, t.business from task t join task_type tt on tt.id = t.task_type where tt.name = $1 and t.owner_role = $2", [UNEXPLAINED_TASK_TYPE, w.role.controller])).rows;
	const opened = await tasks();
	// The task names the treasury hold the same pass placed, which the playbook's last step releases with `decide`.
	const hold = (await s.admin.query("select id from hold where scope = 'entity' and scope_ref = $1 and class = 'treasury'", [w.entity])).rows[0].id;
	assert.deepEqual(
		opened.map((t) => [t.type, t.owner_role, t.priority, t.state, t.input, at(t.deadline.getTime()), t.business]),
		[[UNEXPLAINED_TASK_TYPE, w.role.controller, "P0", "open", { ref, connector: "processor", kind: "charge", hold }, at(NOW + LIMITS.p0_ceo_hours * H), null]],
	);
	const created = await events(w.entity, "task.created");
	assert.deepEqual(created.map((p) => [p.task, p.task_type, p.priority]), [[opened[0].id, UNEXPLAINED_TASK_TYPE, "P0"]], "the task is the entity's, by its task.created event");
	const again = await w.l.watch(at(NOW + 60_000));
	assert.deepEqual([again.raised, (await tasks()).length, (await holds(w.entity)).length], [[], 1, 1], "a later pass opens no second task and places no second hold");
	await s.admin.query("update task set state = 'cancelled' where owner_role = $1", [w.role.controller]);
});

test("G-71: a pass that must open the Controller's task and has no port for it records nothing: no alert, no hold, no task", async () => {
	const w = await auditWorld("controllerTasks");
	await auditAppend(auditPool, w.entity, "effect.unexplained", { connector: "processor", provider: "stripe", kind: "refund", ref: "re_noport", at: new Date().toISOString(), amount_cents: 500 }, `stripe:re_noport_${w.entity}`);
	await assert.rejects(w.l.watch(at(NOW)), /no controllerTasks port/);
	assert.deepEqual([await events(w.entity, "watchdog.alert"), await holds(w.entity)], [[], []]);
});

void vectors;
