// The loop on Postgres (build plan PR-09a): missed cycles and their alerts, the daily money check and its hold (G-15),
// the GM gate of G-33, the weekly isolation test (G-27), the console's read, and the watchdog pass at 10,000 open tasks.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/loop/loop.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before } from "node:test";
import pg from "pg";
import { test } from "../../db/db-test.ts";
import { type ConnectorId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { isolationReport } from "../../connectors/m365-mail/isolation.ts";
import { authority } from "../authority/authority.ts";
import { close, fund, type Scratch, scratch, vectors, world as treasuryWorld } from "../treasury/fixture.ts";
import { zoned } from "./cycles.ts";
import { isolationTest } from "./mail.ts";
import { loop, loopStatus } from "./store.ts";
import { limitsOf } from "./watchdog.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const TZ = "America/Denver";
const H = 3_600_000;
const at = (t: number) => new Date(t).toISOString() as Instant;
// Wednesday 9 December 2026, 15:00 in Denver.
const NOW = zoned("2026-12-09", "15:00", TZ);
const LIMITS = limitsOf(operating, { bank_feed_max_age_hours: 48 });

let s: Scratch;
let consolePool: pg.Pool;
before(async () => {
	s = await scratch("loop");
	const u = new URL(s.url);
	u.username = "office_console";
	consolePool = new pg.Pool({ connectionString: u.toString(), max: 2 });
});
after(async () => {
	await close(consolePool);
	await s.drop();
});

async function world(live: Record<string, Instant> = {}) {
	const w = await treasuryWorld(s);
	await fund(w, 500_000, at(NOW - 2 * H));
	const business = await w.business();
	// The fixture's own task is done, so only what a test adds is open.
	await s.admin.query("update task set state = 'done' where business = $1", [business]);
	const role: Record<string, RoleId> = {};
	for (const t of ["owner", "ceo", "controller", "compliance", "platform_lead"]) {
		role[t] = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, null, $2)", [role[t], t]);
	}
	const a = authority({ pool: s.control, entity: w.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	const l = loop({
		pool: s.control,
		entity: w.entity,
		tz: TZ,
		live,
		limits: LIMITS,
		treasuryHold: async (t) => a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "treasury", by: role.controller as RoleId, at: t }),
	});
	return { ...w, biz: business, role, a, l };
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
	// The run's late output is refused: it stays missed.
	assert.deepEqual(await w.l.complete("reconcile.daily", null, at(zoned("2026-12-09", "00:00", TZ)), { matched: 1, suspense: [] }, at(NOW + 2 * 60_000)), { ok: false, reason: "already_recorded" });
	// The next day's run completes on time, and the alert clears.
	const next = at(zoned("2026-12-10", "00:00", TZ));
	assert.deepEqual((await w.l.complete("reconcile.daily", null, next, { matched: 3, suspense: [] }, at(zoned("2026-12-10", "06:00", TZ)))).ok, true);
	const later = await w.l.watch(at(zoned("2026-12-10", "08:00", TZ)));
	assert.equal(later.cleared.length, 1);
	assert.deepEqual((await loopStatus(consolePool, w.entity)).alerts, []);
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
	const bad = await w.l.complete("venture.daily_review", w.biz, planned, { state: "operating", metric_changes: [], exceptions: [], tasks: "none", staffing_requests: [], decisions: [] }, at(NOW - H));
	assert.deepEqual(bad.ok && bad.state, "missed");
	const missed = await events(w.entity, "cycle.missed");
	assert.deepEqual([missed[0]?.reason, missed[0]?.problems], ["output_invalid", ["venture.daily_report.tasks is string, not array"]]);
	assert.equal((await events(w.entity, "cycle.completed")).length, 0);
	assert.equal(await w.l.mayCreateTask(w.biz, "P2", at(NOW)), false);
	assert.equal(await w.l.mayCreateTask(w.biz, "P0", at(NOW)), true, "customer obligations still run");
	// Another business, whose review completed, dispatches as usual; so does this one the next day.
	const other = await w.business();
	assert.deepEqual((await w.l.complete("venture.daily_review", other, planned, { state: "operating", metric_changes: [], exceptions: [], tasks: [], staffing_requests: [], decisions: [] }, at(NOW - H))).ok, true);
	assert.equal(await w.l.mayCreateTask(other, "P2", at(NOW)), true);
	assert.equal(await w.l.mayCreateTask(w.biz, "P2", at(zoned("2026-12-10", "00:30", TZ))), true);
});

test("Unit and G-15: a planted invariant break places a treasury hold, and moving $10 between envelopes passes checkInvariants but fails the diff", async () => {
	const w = await world({ "money.invariants": at(NOW - 2 * H) });
	const planned = at(zoned("2026-12-09", "07:00", TZ));
	const clean = await w.l.moneyCheck(planned, at(NOW));
	assert.deepEqual(clean.problems, [], "the rows equal the replayed events");
	assert.deepEqual(await holds(w.entity), []);
	await s.admin.query("update envelope set remaining_cents = remaining_cents - 1000 where entity = $1 and category = 'research'", [w.entity]);
	await s.admin.query("update envelope set remaining_cents = remaining_cents + 1000 where entity = $1 and category = 'pilot'", [w.entity]);
	const moved = await w.l.moneyCheck(at(zoned("2026-12-10", "07:00", TZ)), at(NOW + 24 * H));
	assert.ok(moved.problems.length === 2 && moved.problems.every((p) => p.startsWith("envelope ")), moved.problems.join("; "));
	assert.deepEqual(await holds(w.entity), [{ scope: "entity", scope_ref: w.entity, class: "treasury" }]);
	assert.deepEqual(moved.alerts.map((x) => [x.check, x.to.map((t) => t.title)]), [["money", ["owner"]]]);
	// A break that fails the invariants themselves: cleared cash below what the envelopes hold.
	await s.admin.query("update treasury set cleared_cents = 0 where entity = $1", [w.entity]);
	const broken = await w.l.moneyCheck(at(zoned("2026-12-11", "07:00", TZ)), at(NOW + 48 * H));
	assert.ok(broken.problems.some((p) => p.startsWith("invariant: ")), broken.problems.join("; "));
	assert.equal((await holds(w.entity)).length, 2, "each failed day's alert places its hold");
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
	const r = await w.l.run("mail.isolation_test", null, planned, () => isolationTest(() => isolationReport(get, inputs), hold, [connector]), () => at(NOW));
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
	assert.deepEqual(st.runs.map((r) => [r.cycle, r.state]), [["reconcile.daily", "missed"], ["subscription.daily_review", "completed"]]);
	assert.deepEqual(st.alerts.map((x) => x.check), ["cycles"]);
	assert.match(st.alerts[0]?.subject ?? "", /reconcile\.daily missed its deadline/);
});

test("Perf: a watchdog pass finishes in under 10 seconds with 10,000 open tasks", async () => {
	const w = await world(Object.fromEntries(["reconcile.daily", "venture.daily_review", "audit.segment", "money.invariants"].map((c) => [c, at(NOW - 7 * 24 * H)])));
	const tty = (await s.admin.query("select task_type from task where business = $1", [w.biz])).rows[0]?.task_type;
	await s.admin.query(
		`insert into task (id, business, task_type, owner_role, deadline) select 'task_' || lpad(i::text, 26, '0'), $1, $2, $3, $4::timestamptz + make_interval(mins => i - 5000) from generate_series(1, 10000) i`,
		[w.biz, tty, w.role.ceo, at(NOW)],
	);
	const t0 = performance.now();
	const r = await w.l.watch(at(NOW));
	const ms = performance.now() - t0;
	console.log(`watchdog pass: ${ms.toFixed(0)} ms, ${r.raised.length} alerts raised`);
	assert.equal(r.raised.filter((x) => x.check === "tasks").length, 4999, "the tasks whose deadline passed");
	assert.ok(ms < 10_000, `${ms} ms`);
	const t1 = performance.now();
	await w.l.watch(at(NOW + 60_000));
	console.log(`watchdog pass, nothing new: ${(performance.now() - t1).toFixed(0)} ms`);
});

void vectors;
