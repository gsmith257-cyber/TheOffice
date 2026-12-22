// What control does with each call of a trial (trial.ts, L157), over one plain table: the call's work and its earlier
// writes' done again, then all of it rolled back. The whole path, through control's port, is in
// packages/control/loop/main.db.test.ts.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/trial.db.test.ts
import assert from "node:assert/strict";
import type pg from "pg";
import { newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { type Scratch, scratch } from "../treasury/fixture.ts";
import type { OnRollback } from "./server.ts";
import { trials } from "./trial.ts";

let s: Scratch;
before(async () => {
	s = await scratch("trial");
	await s.admin.query("create table noted (id text primary key, name text unique, at timestamptz, after text references noted (name) deferrable initially deferred)");
});
after(async () => {
	await s.drop();
});

type Input = { view?: string; search?: string; name?: string; after?: string };
type Call = { tool: string; input: unknown; at: Instant };
type Answer = { ok: true; id: string | null; names: string[] } | { ok: false };
const T = (n: number) => `2026-12-09T15:00:0${n}.000Z` as Instant;
const ids = async (db: pg.PoolClient | pg.Pool) => (await db.query("select id, name, at from noted order by at, name")).rows.map((r) => [r.id, r.name, r.at.toISOString()]);

// A session whose `add` writes a row and whose `query` lists them. `undone` is each undo that ran, in order.
function session(all = trials(), run = "run_a") {
	const undone: [string, boolean][] = [];
	const does = async (db: pg.PoolClient, c: Call, onRollback: OnRollback): Promise<Answer> => {
		const { name, after = null } = c.input as Input;
		if (c.tool === "add") onRollback(async (inDoubt) => void undone.push([name!, inDoubt]));
		if (name === "no") return { ok: false };
		const id = c.tool === "query" ? null : newId("task");
		assert.notEqual(newId("task"), id, "a call's next id is another");
		if (id) await db.query("insert into noted values ($1, $2, $3, $4)", [id, name, c.at, after]);
		return { ok: true, id, names: (await db.query("select name from noted order by at, name")).rows.map((r) => r.name) };
	};
	const call = async (tool: string, input: Input, at: Instant) => {
		const db = await s.admin.connect();
		try {
			await db.query("begin");
			const c = { tool, input, at };
			const { answer, kept } = await all.discard({ db, run, call: c, again: (m, u) => does(db, m, u), does: (u) => does(db, c, u), keep: async (_, wrote) => ({ wrote, rows: await ids(db) }) });
			assert.deepEqual(await ids(db), await ids(s.admin), "rolled back before its transaction goes on");
			await db.query("commit");
			return { answer, ...kept };
		} catch (e) {
			await db.query("rollback");
			throw e;
		} finally {
			db.release();
		}
	};
	return { call, undone };
}

test("L157: each call finds what the trial's earlier writes left, at their own times and under the ids they first drew, and leaves nothing itself", async () => {
	const { call, undone } = session();
	const one = await call("add", { name: "one" }, T(1));
	const two = await call("add", { name: "two" }, T(2));
	const seen = await call("query", { view: "task" }, T(3));
	assert.ok(one.answer.ok && two.answer.ok && seen.answer.ok);
	assert.deepEqual([one.answer.names, two.answer.names, seen.answer.names], [["one"], ["one", "two"], ["one", "two"]]);
	assert.deepEqual(seen.rows, [[one.answer.id, "one", T(1)], [two.answer.id, "two", T(2)]]);
	assert.notEqual(one.answer.id, two.answer.id);
	assert.deepEqual([one.wrote, seen.wrote], [true, false]);
	assert.deepEqual(await ids(s.admin), []);
	// What it wrote outside the database is put back newest first, after the call that did it again.
	assert.deepEqual(undone, [["one", false], ["two", false], ["one", false], ["two", false], ["one", false]]);
	assert.match(newId("task"), new RegExp(`^task_(?!${one.answer.id!.slice(5, 15)})`), "outside a trial's call an id has the clock's time");
});

test("L157: a refused write and a read are not done again, and a library search is, since a new item needs its record", async () => {
	const { call, undone } = session();
	assert.deepEqual(await call("add", { name: "no" }, T(1)), { answer: { ok: false }, wrote: false, rows: [] });
	await call("query", {}, T(2));
	assert.deepEqual(undone, [["no", false]]);
	const all = trials();
	const made: string[] = [];
	const db = await s.admin.connect();
	try {
		await db.query("begin");
		for (const input of [{ view: "library" }, { view: "claims", search: "refund" }, { view: "library", search: "refund" }, { view: "task" }])
			await all.discard({ db, run: "run_b", call: { tool: "query", input, at: T(1) }, again: async (m) => (made.push(JSON.stringify(m.input)), { ok: true }), does: async () => ({ ok: true }), keep: async () => null });
		assert.deepEqual(made, ['{"view":"library","search":"refund"}']);
		await db.query("rollback");
	} finally {
		db.release();
	}
});

test("L157: an earlier write the records no longer allow leaves nothing and stops no later call, and a call that fails is thrown with everything put back", async () => {
	const { call, undone } = session();
	await call("add", { name: "one" }, T(1));
	await call("add", { name: "two" }, T(2));
	// Someone else's row takes the first name for good meanwhile.
	await s.admin.query("insert into noted values ('theirs', 'one', $1)", [T(0)]);
	try {
		const seen = await call("query", {}, T(3));
		assert.deepEqual(seen.rows.map(([, name, at]) => [name, at]), [["one", T(0)], ["two", T(2)]]);
		undone.length = 0;
		await assert.rejects(call("add", { name: "one" }, T(4)), /duplicate key/);
		assert.deepEqual(undone, [["one", false], ["two", false], ["one", false]]);
		// A row that names one nobody wrote breaks a constraint checked at commit, which the trial never reaches.
		await assert.rejects(call("add", { name: "three", after: "nobody" }, T(5)), /violates foreign key/);
		const later = await call("query", {}, T(6));
		assert.deepEqual(later.rows.map(([, name]) => name), ["one", "two"], "a call that failed is not done again");
	} finally {
		await s.admin.query("delete from noted");
	}
});

test("L157: each trial has writes of its own, and control forgets those of the oldest", async () => {
	const all = trials();
	const names = async (run: string) => {
		const r = (await session(all, run).call("query", {}, T(9))).answer;
		return r.ok ? r.names : [];
	};
	for (let n = 0; n < 9; n++) await session(all, `run_${n}`).call("add", { name: `of ${n}` }, T(1));
	assert.deepEqual([await names("run_0"), await names("run_1"), await names("run_8")], [[], ["of 1"], ["of 8"]]);
	// A trial that goes on writing is not the oldest.
	await session(all, "run_1").call("add", { name: "more" }, T(2));
	await session(all, "run_9").call("add", { name: "of 9" }, T(1));
	assert.deepEqual([await names("run_1"), await names("run_2")], [["of 1", "more"], []]);
});
