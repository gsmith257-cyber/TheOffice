// Build plan PR-12's schedule of the processor backfill: every feed cycle backfills each live processor connector from
// its last backfill, and once after each owner.resume from the stop's start. Against the fake Stripe.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/runner/feed.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, afterEach, before } from "node:test";
import pg from "pg";
import type { Instant } from "../core/treasury/keys.ts";
import { FakeStripe } from "../connectors/processor/fake.ts";
import { processorWorld } from "../connectors/processor/world.ts";
import { loop } from "../control/loop/store.ts";
import { limitsOf } from "../control/loop/watchdog.ts";
import { close, hoursAfter, type Scratch, scratch } from "../control/treasury/fixture.ts";
import { test } from "../db/db-test.ts";
import { processorBackfill } from "../executor/entry.ts";
import { virtualClock } from "../executor/fake.ts";
import { due, feedCycle } from "./feed.ts";

const operating = JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8"));

const SECRET = "whsec_fixture";
const KEY = ["rk", "_test_", "fixture0000000000000000"].join("");
const DAY = 86_400_000;
const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + DAY).toISOString() as Instant;
const T1 = hoursAfter(T0, 1);
const iso = (ms: number) => new Date(ms).toISOString() as Instant;

let s: Scratch;
let execPool: pg.Pool;
const clients: pg.PoolClient[] = [];
before(async () => {
	s = await scratch("feed");
	const u = new URL(s.url);
	u.username = "office_executor";
	execPool = new pg.Pool({ connectionString: u.toString(), max: 4 });
});
afterEach(() => {
	for (const c of clients.splice(0)) c.release();
});
after(async () => {
	await close(execPool);
	await s.drop();
});

test("the feed cycle backfills each live processor connector from its last backfill, and once after each owner.resume from the stop's start", async () => {
	const salesClock = { t: Math.floor((Date.now() - 6 * DAY) / 1000) * 1000 };
	const fake = new FakeStripe(SECRET, () => salesClock.t);
	const clock = virtualClock(new Date(Date.parse(T1) + 1000).toISOString());
	const w = await processorWorld({ s, execPool, transport: fake, credential: KEY, webhookSecret: SECRET, now: () => Math.floor(salesClock.t / 1000), clock, at: T1, fundedAt: iso(salesClock.t - DAY), expires: hoursAfter(T0, 168) });
	clients.push(w.db);
	const nowS = () => Math.floor(salesClock.t / 1000);
	const cycle = () => feedCycle({ pool: execPool, entity: w.entity, receiver: () => w.receiver, nowS });
	const stored = async () => Number((await s.admin.query("select count(*) from processor_event where connector = $1", [w.connector])).rows[0].count);

	// A sale whose webhook never came: the first cycle reads Stripe's last 30 days and stores it.
	fake.pay(4900);
	salesClock.t += DAY;
	const first = await cycle();
	assert.deepEqual(first.map((r) => [r.connector, r.stop, r.since, r.stored, r.refused]), [[w.connector, null, nowS() - 30 * 86_400, 1, null]]);
	assert.equal(await stored(), 1);
	// The next cycle starts a day before the last one finished.
	salesClock.t += DAY;
	assert.deepEqual((await due(execPool, w.entity, nowS())).map((d) => [d.stop, d.since]), [[null, nowS() - 2 * 86_400]]);

	// Under an owner stop the backfill reads nothing and leaves no row, so it runs again later.
	const stop = await w.a.stop({ scope: { scope: "business", business: w.business, except: [] }, owner: w.role.owner, at: T1 });
	assert.ok(stop.ok);
	const sale = fake.pay(2500);
	salesClock.t += DAY;
	assert.deepEqual((await cycle()).map((r) => r.refused), ["blocked"]);
	const placed = Number((await s.admin.query("select extract(epoch from placed_at)::bigint as t from hold where id = $1", [stop.value])).rows[0].t);

	// owner.resume: the next cycle backfills from the stop's start, once, besides its own run.
	const released = await w.a.releaseHold({ hold: stop.value, by: w.role.owner, at: T1 });
	assert.ok(released.ok, JSON.stringify(released));
	salesClock.t = Math.max(salesClock.t, Date.parse(T1) + 60_000);
	const after = await cycle();
	assert.deepEqual(after.map((r) => [r.stop, r.refused]), [[null, null], [stop.value, null]]);
	assert.equal(after[1]!.since, Math.max(placed, nowS() - 30 * 86_400));
	assert.ok((await s.admin.query("select from processor_event where charge = $1", [sale.charge])).rowCount === 1, "the sale made during the stop is stored once");
	assert.deepEqual((await cycle()).map((r) => r.stop), [null], "the resume's backfill runs once");
	assert.deepEqual((await s.admin.query("select stop from backfill_run where stop is not null")).rows, [{ stop: stop.value }]);
});

// The loop's processor.backfill cycle on one live Stripe connector, run on 7 January 2027 in UTC: planned at 00:00 and
// due at 07:00. The loop records its runs as office_control; the executor entry's port runs feedCycle as office_executor.
const PLANNED = "2027-01-07T00:00:00.000Z" as Instant;
const minutesAfter = (m: number) => new Date(Date.parse(PLANNED) + m * 60_000).toISOString() as Instant;
async function backfillWorld() {
	const salesClock = { t: Math.floor((Date.now() - 6 * DAY) / 1000) * 1000 };
	const fake = new FakeStripe(SECRET, () => salesClock.t);
	const clock = virtualClock(new Date(Date.parse(T1) + 1000).toISOString());
	const w = await processorWorld({ s, execPool, transport: fake, credential: KEY, webhookSecret: SECRET, now: () => Math.floor(salesClock.t / 1000), clock, at: T1, fundedAt: iso(salesClock.t - DAY), expires: hoursAfter(T0, 168) });
	clients.push(w.db);
	const nowS = () => Math.floor(salesClock.t / 1000);
	const l = loop({ pool: s.control, entity: w.entity, tz: "UTC", live: { "processor.backfill": PLANNED }, limits: limitsOf(operating, { bank_feed_max_age_hours: 48 }), treasuryHold: async () => {}, beat: async () => {} });
	const count = async (sql: string) => Number((await s.admin.query(sql, [w.connector])).rows[0].count);
	const runs = async () => (await s.admin.query("select state, reason, output from cycle_run where entity = $1 and loop = 'processor.backfill'", [w.entity])).rows;
	return { w, fake, salesClock, nowS, l, runs, backfills: () => count("select count(*) from backfill_run where connector = $1"), stored: () => count("select count(*) from processor_event where connector = $1") };
}

test("processor.backfill: a planned run calls feedCycle once through the executor entry's port and records it completed; a second run of its day does nothing", async () => {
	const { w, fake, salesClock, nowS, l, runs, backfills, stored } = await backfillWorld();
	const port = processorBackfill({ pool: execPool, entity: w.entity, receiver: () => w.receiver, nowS });
	fake.pay(4900);
	salesClock.t += DAY;
	const r = await l.backfillProcessors(PLANNED, minutesAfter(5), port);
	assert.equal(r.ok && r.state, "completed");
	assert.deepEqual([await backfills(), await stored()], [1, 1]);
	assert.deepEqual(await runs(), [{ state: "completed", reason: null, output: { backfilled: [{ connector: w.connector, stop: null, since: nowS() - 30 * 86_400, stored: 1, refused: null }] } }]);
	// A sale after the first run: a second run of the same planned time reads nothing from Stripe and records nothing.
	fake.pay(2500);
	salesClock.t += 3_600_000;
	assert.deepEqual(await l.backfillProcessors(PLANNED, minutesAfter(65), port), { ok: false, reason: "already_recorded" });
	assert.deepEqual([await backfills(), await stored(), (await runs()).length], [1, 1, 1]);
	assert.equal((await s.admin.query("select count(*) from event where entity = $1 and type = 'cycle.started'", [w.entity])).rows[0].count, "1");
});

test("processor.backfill: a feedCycle that throws records no run, and at 07:00 the watchdog records it missed and alerts the Platform lead", async () => {
	const { w, nowS, l, runs, backfills } = await backfillWorld();
	const down = processorBackfill({ pool: execPool, entity: w.entity, receiver: () => assert.fail("Stripe unreachable"), nowS });
	await assert.rejects(l.backfillProcessors(PLANNED, minutesAfter(5), down), /Stripe unreachable/);
	assert.deepEqual([await runs(), await backfills()], [[], 0]);
	const cycles = async (m: number) => (await l.watch(minutesAfter(m))).raised.filter((a) => a.check === "cycles").map((a) => [a.to.map((r) => r.title), a.subject]);
	assert.deepEqual(await cycles(7 * 60 - 1), [], "before its deadline");
	assert.deepEqual(await runs(), []);
	assert.deepEqual(await cycles(7 * 60), [[["platform_lead"], "processor.backfill missed its deadline at 2027-01-07 07:00 UTC"]]);
	assert.deepEqual(await runs(), [{ state: "missed", reason: "deadline passed", output: null }]);
});
