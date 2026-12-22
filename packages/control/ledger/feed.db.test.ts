// The automatic bank feed and the Controller's suspense task, against Postgres (docs/spec/05-treasury.md#bank-feed, lead
// decision L121). The bank is packages/connectors/mercury/fake.ts, read by the feed the executor runs. Each run creates
// its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/ledger/feed.db.test.ts
import assert from "node:assert/strict";
import { after, before, test } from "../../db/db-test.ts";
import { FakeMercury } from "../../connectors/mercury/fake.ts";
import { mercuryFeed, mercuryManifest } from "../../connectors/mercury/feed.ts";
import { direct } from "../../executor/infra/send.ts";
import { type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Cents } from "../../core/cents.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { openTreasury } from "../treasury/treasury.ts";
import { type Deposit, depositPort, deposits } from "./deposit.ts";
import { bankFeed } from "./feed.ts";
import { clearSuspense, openSuspense, recordFinancing } from "./ledger.ts";
import type { IsoDate } from "./statement.ts";
import { openSuspenseTask } from "./suspense.ts";

let s: Scratch;
before(async () => {
	s = await scratch("bankfeed");
});
after(async () => {
	await s.drop();
});

const DAY = 86_400_000;
const day = (back: number) => new Date(Date.now() - back * DAY).toISOString();
async function world() {
	const [entity, policy, controller] = [newId("legal_entity") as LegalEntityId, newId("policy_version"), newId("role") as RoleId];
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [policy, entity, vectors.policy]);
	await s.admin.query("insert into role values ($1, null, 'controller')", [controller]);
	await openTreasury(s.control, entity);
	const bank = new FakeMercury("feed-token-a");
	const m = mercuryManifest("development");
	const read = mercuryFeed({ send: direct(m, bank, { credential: () => "feed-token-a", stopped: () => false }), now: Date.now });
	const run = bankFeed({ pool: s.control, entity, controller, policyVersion: async () => policy, read });
	const rows = async (sql: string) => (await s.admin.query(sql, [entity])).rows;
	return {
		entity,
		policy,
		controller,
		bank,
		run,
		rows,
		ctx: { entity, policyVersion: policy, role: controller },
		lines: () => rows("select to_char(posted_on, 'YYYY-MM-DD') as day, amount_cents::int as amount, description from statement_line where entity = $1 order by posted_on, amount_cents"),
		imported: () => rows("select split_part(actor, '@', 1) as by, payload from event where entity = $1 and type = 'statement.imported' order by seq"),
		treasury: async () => (await rows("select cleared_cents::int as cleared, feed_as_of from treasury where entity = $1"))[0] as { cleared: number; feed_as_of: Date | null },
	};
}

test("L121: the feed imports each settled bank line once as the Controller, matches the recorded deposit, puts an unknown line in suspense, and a second read imports nothing and keeps the feed fresh", async () => {
	const w = await world();
	const c = await s.control.connect();
	try {
		await recordFinancing(c, w.ctx, "equity", 500_00 as Cents, "EXAMPLE OWNER", day(3).slice(0, 10) as IsoDate);
	} finally {
		c.release();
	}
	w.bank.add("txn-1", 500_00, day(2), "Example Owner");
	w.bank.add("txn-2", -12_34, day(1), "Unknown Shop");
	w.bank.add("txn-3", -9_99, null, "Pending Shop");
	assert.deepEqual(await w.run(), { read: true, lines: 2, matched: 1, suspense: 1, balance_cents: 487_66 });
	assert.deepEqual(await w.lines(), [
		{ day: day(2).slice(0, 10), amount: 500_00, description: "Example Owner" },
		{ day: day(1).slice(0, 10), amount: -12_34, description: "Unknown Shop" },
	]);
	const first = await w.treasury();
	assert.equal(first.cleared, 500_00, "the matched deposit is cleared cash, and the unknown debit is not decided yet");
	assert.ok(first.feed_as_of && Date.now() - first.feed_as_of.getTime() < 60_000);
	const [one] = await w.imported();
	assert.deepEqual([one.by, one.payload.source, one.payload.bank, one.payload.balance_cents, one.payload.lines, one.payload.matched, one.payload.suspense], [w.controller, "feed", "mercury", 487_66, 2, 1, 1]);
	// The pending charge settles, and is the one new line.
	Object.assign(w.bank.transactions[2]!, { postedAt: day(0), status: "sent" });
	assert.deepEqual(await w.run(), { read: true, lines: 1, matched: 0, suspense: 1, balance_cents: 477_67 });
	assert.deepEqual(await w.run(), { read: true, lines: 0, matched: 0, suspense: 0, balance_cents: 477_67 });
	assert.equal((await w.imported()).length, 2, "a read with nothing new records no import");
	assert.ok((await w.treasury()).feed_as_of! > first.feed_as_of!, "and still moves the feed's time");
});

test("L121: lines that do not add up to the bank's balance post nothing and leave the feed's time alone, whether one is missing, changed or signed the other way", async () => {
	const w = await world();
	w.bank.add("txn-1", 100_00, day(2), "Payer");
	assert.equal((await w.run()).lines, 1);
	const kept = async () => [await w.lines(), (await w.treasury()).feed_as_of, (await w.imported()).length];
	const before = await kept();
	const refused = async (difference: number, why: string) => {
		const r = await w.run();
		assert.deepEqual([r.matched, r.suspense, r.difference_cents], [0, 0, difference], why);
		assert.deepEqual(await kept(), before, why);
	};
	w.bank.add("txn-2", -5_00, day(1), "Shop");
	w.bank.drift = -1;
	await refused(-1, "a balance a cent below the lines");
	w.bank.drift = 0;
	Object.assign(w.bank.transactions[0]!, { amount: 101 });
	await refused(1_00, "a line on file whose amount the bank changed");
	Object.assign(w.bank.transactions[0]!, { amount: 100 });
	const [gone] = w.bank.transactions.splice(0, 1);
	await refused(-100_00, "a line on file the bank no longer lists");
	w.bank.transactions.unshift(gone!);
	assert.deepEqual(await w.run(), { read: true, lines: 1, matched: 0, suspense: 1, balance_cents: 95_00 }, "once the bank adds up again, the line posts");
	// Another entity's lines are not this one's.
	const other = await world();
	other.bank.add("txn-1", -7_00, day(1), "Shop");
	assert.equal((await other.run()).lines, 1);
});

test("L135: a deposit the owner recorded posts by itself when its line arrives, one that would leave its line ambiguous is refused, a corrected one is not, and one no line came for shows as expired", async () => {
	const w = await world();
	const owner = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, 'owner')", [owner]);
	const port = depositPort({ pool: s.control, entity: w.entity, policyVersion: async () => w.policy });
	const at = new Date().toISOString() as Instant;
	const give = (x: Partial<Deposit> & { owner?: RoleId; at?: Instant } = {}) => port.record({ form: "loan", amount_cents: 250_00, reference: " Example Owner ", on: day(1).slice(0, 10), owner, at, session: { id: "s", oid: "o", signed_in_at: at }, ...x });
	const no = async (x: Parameters<typeof give>[0], reason: string) => assert.deepEqual(await give(x), { ok: false, reason });
	await no({ owner: w.controller }, "not_owner");
	await no({ form: "gift" as never }, "bad_form");
	for (const amount_cents of [0, -1, 0.5, Number.NaN]) await no({ amount_cents }, "bad_amount");
	for (const on of ["2026-02-30", "tomorrow", ""]) await no({ on }, "bad_date");
	for (const on of [day(61), day(-61)]) await no({ on: on.slice(0, 10) }, "far_date");
	for (const reference of ["Jo", "x".repeat(81)]) await no({ reference }, "bad_reference");
	assert.deepEqual(await deposits(s.control, w.entity, at), []);

	// The first names another bank's spelling, so no line will carry it, and the second corrects it.
	assert.ok((await give({ reference: "Exmaple Owner" })).ok);
	const good = await give();
	assert.ok(good.ok);
	await no({ on: day(-3).slice(0, 10) }, "already_recorded");
	await no({ reference: "Example Owner LLC" }, "already_recorded");
	assert.ok((await give({ amount_cents: 251_00 })).ok, "another amount is another deposit");
	assert.deepEqual((await deposits(s.control, w.entity, at)).map((d) => d.state), ["waiting", "waiting", "waiting"]);

	w.bank.add("txn-1", 250_00, day(0), "Example Owner");
	assert.deepEqual(await w.run(), { read: true, lines: 1, matched: 1, suspense: 0, balance_cents: 250_00 });
	const [posted] = await w.rows("select payload from event where entity = $1 and type = 'journal.posted'");
	assert.deepEqual(posted.payload.postings.map((p: { account: string; amount: number }) => [p.account, p.amount]), [["1000", 250_00], ["3000", -250_00]]);
	const later = new Date(Date.now() + 7 * DAY).toISOString() as Instant;
	const by = Object.fromEntries((await deposits(s.control, w.entity, later)).map((d) => [`${d.reference} ${d.amount_cents}`, d.state]));
	assert.deepEqual(by, { "Exmaple Owner 25000": "expired", "Example Owner 25000": "matched", "Example Owner 25100": "expired" });
	assert.ok((await give()).ok, "a deposit after the one that came is a new one");
});

test("L121: with no token in the vault the run says so, posts nothing and moves no feed time", async () => {
	const w = await world();
	const run = bankFeed({ pool: s.control, entity: w.entity, controller: w.controller, policyVersion: async () => w.policy, read: async () => ({ ok: false, reason: "no_token" }) });
	assert.deepEqual(await run(), { read: false, lines: 0, matched: 0, suspense: 0, reason: "no_token" });
	assert.deepEqual([await w.lines(), (await w.treasury()).feed_as_of], [[], null]);
});

test("L121: a line in suspense opens one controller.suspense task, another only for a new line or on the next day, and none once the lines are cleared", async () => {
	const w = await world();
	const type = (await s.admin.query("insert into task_type values ($1, 'controller.suspense', 'reviewer') on conflict (name) do update set name = excluded.name returning id", [newId("task_type")])).rows[0].id;
	const asked: Record<string, unknown>[] = [];
	const tasks = {
		open: async (t: { owner: string; input: Record<string, unknown>; deadline: string }) => {
			const id = newId("task");
			asked.push(t);
			await s.admin.query("insert into task (id, task_type, owner_role, deadline, input) values ($1, $2, $3, $4, $5)", [id, type, t.owner, t.deadline, t.input]);
			return { ok: true, task: id };
		},
	} as never;
	const at = Date.now();
	const open = async (ms: number) => (await openSuspenseTask(s.control, tasks, { entity: w.entity, controller: w.controller, hours: 2, at: new Date(ms).toISOString() as Instant })).opened;
	const finish = () => s.admin.query("update task set state = 'failed' where owner_role = $1", [w.controller]);
	assert.equal(await open(at), null, "with nothing in suspense no task opens");
	w.bank.add("txn-1", -1_00, day(2), "Shop A");
	w.bank.add("txn-2", -2_00, day(1), "Shop B");
	await w.run();
	const items = async () => {
		const c = await s.control.connect();
		return openSuspense(c, w.entity).finally(() => c.release());
	};
	const [a, b] = await items();
	assert.ok(await open(at));
	assert.deepEqual([asked[0]!.type, asked[0]!.owner, asked[0]!.input, asked[0]!.deadline], ["controller.suspense", w.controller, { newest: b!.item, day: new Date(at).toISOString().slice(0, 10), lines: 2 }, new Date(at + 2 * 3_600_000).toISOString()]);
	w.bank.add("txn-3", -3_00, day(1), "Shop C");
	await w.run();
	assert.equal(await open(at), null, "one task at a time, whatever arrives");
	await finish();
	assert.ok(await open(at), "the line that arrived meanwhile opens the next");
	await finish();
	assert.equal(await open(at), null, "a finished task is not opened again for the same lines the same day");
	assert.ok(await open(at + DAY), "a line still there the next day opens one more");
	await finish();
	const c = await s.control.connect();
	try {
		for (const i of await items()) await clearSuspense(c, w.ctx, i.item, "5400", day(0).slice(0, 10) as IsoDate);
	} finally {
		c.release();
	}
	assert.equal(await open(at + 2 * DAY), null);
	assert.ok(a && asked.length === 3);
});
