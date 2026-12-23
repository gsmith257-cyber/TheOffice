import assert from "node:assert/strict";
import { after, before, test } from "../../db/db-test.ts";
import { type Scratch, scratch } from "../treasury/fixture.ts";
import { joinable } from "./joined.ts";

// What a tool call's operations share with the call, against Postgres. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/joined.db.test.ts
let s: Scratch;
before(async () => {
	s = await scratch("joinedtool");
	await s.admin.query("create table joined_note (n int primary key)");
});
after(() => s.drop());
const notes = async () => (await s.admin.query("select n from joined_note order by n")).rows.map((r) => r.n);
// An operation as control's modules write them: its own transaction on a pool, undone when its body throws.
const op = (pool: typeof s.admin, n: number, fail = false) =>
	(async () => {
		const c = await pool.connect();
		try {
			await c.query("begin isolation level read committed");
			await c.query("insert into joined_note values ($1)", [n]);
			if (fail) throw new Error("refused");
			await c.query("commit");
			return true;
		} catch (e) {
			await c.query("rollback");
			if ((e as Error).message !== "refused") throw e;
			return false;
		} finally {
			c.release();
		}
	})();

test("an operation inside a call commits or rolls back with the call, and outside one alone (L126)", async () => {
	const j = joinable(s.admin);
	assert.equal(await op(j.pool, 1), true);
	assert.deepEqual(await notes(), [1], "outside a call the pool opens its own connection");
	for (const keep of [false, true]) {
		const db = await s.admin.connect();
		await db.query("begin");
		await db.query("insert into joined_note values (2)");
		assert.deepEqual(await j.within(db, async () => [await op(j.pool, 3), await op(j.pool, 4, true), await op(j.pool, 5)]), [true, false, true], "a refused operation leaves the call and the operations around it");
		assert.deepEqual((await j.within(db, () => j.pool.query("select n from joined_note order by n"))).rows.map((r) => r.n), [1, 2, 3, 5], "a read inside the call sees what the call wrote");
		assert.deepEqual(await notes(), [1], "nothing lands before the call commits");
		await db.query(keep ? "commit" : "rollback");
		db.release();
		assert.deepEqual(await notes(), keep ? [1, 2, 3, 5] : [1]);
	}
});

test("a database error inside an operation leaves the call able to record it, and work left running after the call is refused (L126)", async () => {
	const j = joinable(s.admin);
	const db = await s.admin.connect();
	await db.query("begin");
	await assert.rejects(j.within(db, () => op(j.pool, 1)), /duplicate key/);
	await db.query("insert into joined_note values (9)");
	let late: Promise<unknown> = Promise.resolve();
	await j.within(db, async () => {
		const c = await j.pool.connect();
		late = new Promise((r) => setTimeout(r, 20)).then(() => c.query("insert into joined_note values (10)"));
		late.catch(() => {});
		await assert.rejects(async () => c.query("commit"), /did not begin/);
	});
	await assert.rejects(late, /has ended/);
	await db.query("commit");
	db.release();
	assert.deepEqual(await notes(), [1, 2, 3, 5, 9]);
});
