// Build plan PR-12's schedule of the processor backfill: every feed cycle backfills each live processor connector from
// its last backfill, and once after each owner.resume from the stop's start. Against the fake Stripe.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/runner/feed.db.test.ts
import assert from "node:assert/strict";
import { after, afterEach, before } from "node:test";
import pg from "pg";
import type { Instant } from "../core/treasury/keys.ts";
import { FakeStripe } from "../connectors/processor/fake.ts";
import { processorWorld } from "../connectors/processor/world.ts";
import { close, hoursAfter, type Scratch, scratch } from "../control/treasury/fixture.ts";
import { test } from "../db/db-test.ts";
import { virtualClock } from "../executor/fake.ts";
import { due, feedCycle } from "./feed.ts";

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
	const cycle = () => feedCycle({ pool: execPool, receiver: () => w.receiver, nowS });
	const stored = async () => Number((await s.admin.query("select count(*) from processor_event where connector = $1", [w.connector])).rows[0].count);

	// A sale whose webhook never came: the first cycle reads Stripe's last 30 days and stores it.
	fake.pay(4900);
	salesClock.t += DAY;
	const first = await cycle();
	assert.deepEqual(first.map((r) => [r.connector, r.stop, r.since, r.stored, r.refused]), [[w.connector, null, nowS() - 30 * 86_400, 1, null]]);
	assert.equal(await stored(), 1);
	// The next cycle starts a day before the last one finished.
	salesClock.t += DAY;
	assert.deepEqual((await due(execPool, nowS())).map((d) => [d.stop, d.since]), [[null, nowS() - 2 * 86_400]]);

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
