// The general chain's purge path (build plan PR-09c, "Purge path" and "Verification after a purge"): only
// purge_general_events() gets past event_append_only, only for general events at or below the checkpoint it stores, and
// verify_chains(), which the unfreeze runs, starts from that checkpoint.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/audit/purge.db.test.ts
import assert from "node:assert/strict";
import { canonical } from "../../spec/audit/chain.ts";
import { auditOpen } from "../control/loop/store.ts";
import { type LegalEntityId, newId } from "../core/ids.ts";
import { after, before, test } from "../db/db-test.ts";
import { refusal, type Scratch, scratch } from "./fixture.ts";
import { anchoredCheckpoint, checkpointName, purgeGeneral, verifyAll, writeSegments } from "./trail.ts";

let s: Scratch;
before(async () => {
	s = await scratch("purge");
	await s.events(6);
	await s.events(3, "treasury.reviewed");
	await writeSegments(s.ctx);
	await s.events(4);
	await writeSegments(s.ctx);
	await s.events(2);
});
after(async () => s.drop());

const OWNER = "set local role office_owner";
const asOwner = async (sql: string, args: unknown[] = []) => {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query(OWNER);
		return await c.query(sql, args);
	} finally {
		await c.query("rollback");
		c.release();
	}
};
const segmentEnds = async () => (await s.audit.query("select (payload ->> 'to_seq')::int as to_seq, payload ->> 'head_hash' as hash from event where type = 'audit.segment_written' and payload ->> 'chain' = 'general' order by seq")).rows as { to_seq: number; hash: string }[];
const freeze = (on: boolean) => s.audit.query(`update write_freeze set frozen = ${on}`);

test("the table's owner, outside purge_general_events(), cannot delete, update or truncate an event", async () => {
	for (const sql of ["delete from event where chain = 'general' and seq = 1", "update event set actor = 'x' where seq = 1", "truncate event cascade", "do $$ begin delete from event where chain = 'general' and seq = 1; end $$"]) {
		const r = await refusal(asOwner(sql));
		assert.equal(r.code, "55000", sql);
		assert.match(r.message, /event is append-only: (DELETE|UPDATE|TRUNCATE) refused/, sql);
	}
	for (const role of ["office_control", "office_executor", "office_runner", "office_console", "office_owner"]) {
		const r = await refusal(asOwner(`set local role ${role}; select purge_general_events(1, repeat('0', 64))`));
		assert.equal(r.code, "42501", role);
		assert.match(r.message, role === "office_owner" ? /postgres may not purge events/ : /permission denied for function purge_general_events/, role);
	}
});

test("the table's owner cannot store a checkpoint outside purge_general_events(), and the unfreeze names the checkpoint unpurged events sit under", async () => {
	const insert = "insert into chain_checkpoint values ('general', 5, repeat('c', 64), now())";
	const r = await refusal(asOwner(insert));
	assert.equal(r.code, "55000");
	assert.match(r.message, /only purge_general_events\(\) stores a checkpoint/);
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session_replication_role = replica");
		await c.query(insert);
		await c.query("set local session_replication_role = origin");
		await c.query("set local session authorization office_audit");
		await c.query("update write_freeze set frozen = true");
		const u = await refusal(c.query("update write_freeze set frozen = false"));
		assert.equal(u.code, "XX001");
		assert.match(u.message, /the general chain still holds seq 1 at or below its checkpoint at seq 5/);
	} finally {
		await c.query("rollback");
		c.release();
	}
});

test("the function refuses a cut that is not a written segment's end, and cannot delete an accounting event or a general event above its checkpoint", async () => {
	const [first] = await segmentEnds();
	assert.ok(first);
	const inside = (await s.audit.query("select hash from event where chain = 'general' and seq = $1", [first.to_seq - 1])).rows[0].hash as string;
	for (const [seq, hash] of [[first.to_seq - 1, first.hash], [first.to_seq - 1, inside], [first.to_seq, "f".repeat(64)], [10_000, first.hash]] as const)
		assert.equal((await refusal(s.audit.query("select purge_general_events($1, $2)", [seq, hash]))).code, "22023", `seq ${seq}`);
	// A body that deletes more than the checkpoint allows, as the owner could install, still meets the bounds trigger.
	const original = (await s.admin.query("select pg_get_functiondef('purge_general_events'::regproc) as def")).rows[0].def as string;
	try {
		for (const extra of ["delete from public.event where chain = 'accounting' and seq = 1;", "delete from public.event where chain = 'general' and seq = p_seq + 1;"]) {
			await s.admin.query(`set role office_owner; ${original.replace("get diagnostics n = row_count;", `${extra}\n\tget diagnostics n = row_count;`)}; reset role`);
			const r = await refusal(s.audit.query("select purge_general_events($1, $2)", [first.to_seq, first.hash]));
			assert.equal(r.code, "55000", extra);
			assert.match(r.message, /is not a general event at or below a checkpoint stored in this transaction/, extra);
		}
	} finally {
		await s.admin.query(`set role office_owner; ${original}; reset role`);
	}
	assert.equal(Number((await s.audit.query("select count(*) as n from chain_checkpoint")).rows[0].n), 0, "the refused purges stored no checkpoint");
});

// Run `sql` as the audit job inside a transaction that is rolled back, after `setup` statements run as the superuser.
const asAudit = async (setup: string[], sql: string, args: unknown[]) => {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		for (const q of setup) await c.query(q);
		await c.query("set local session authorization office_audit");
		return await c.query(sql, args);
	} finally {
		await c.query("rollback");
		c.release();
	}
};

test("the function refuses a cut whose event no longer has the anchored hash, refuses while writes are frozen, and waits for an append in flight", async () => {
	const [first] = await segmentEnds();
	assert.ok(first);
	const purge = "select purge_general_events($1, $2)";
	const changed = await refusal(asAudit(["set local session_replication_role = replica", `update event set hash = repeat('b', 64) where chain = 'general' and seq = ${first.to_seq}`, "set local session_replication_role = origin"], purge, [first.to_seq, first.hash]));
	assert.equal(changed.code, "22023");
	assert.match(changed.message, /does not have the anchored hash/);
	const frozen = await refusal(asAudit(["update write_freeze set frozen = true"], purge, [first.to_seq, first.hash]));
	assert.equal(frozen.code, "55000");
	assert.match(frozen.message, /writes are frozen/);
	const inFlight = await s.control.connect();
	try {
		await inFlight.query("begin");
		await inFlight.query("select append_event($1, 'task.created', $2, null, (select id from policy_version where entity = $2), '{}')", [newId("event"), s.entity]);
		const waited = await refusal(asAudit(["set local lock_timeout = '1s'"], purge, [first.to_seq, first.hash]));
		assert.equal(waited.code, "55P03", "the purge waits for the general head an append holds");
	} finally {
		await inFlight.query("rollback");
		inFlight.release();
	}
	assert.equal(Number((await s.audit.query("select count(*) as n from chain_checkpoint")).rows[0].n), 0, "no refused purge stored a checkpoint");
});

test("an anchored checkpoint whose seq the database holds with another hash is a checkpoint_mismatch, not a pending purge", async () => {
	const t = await scratch("pending");
	try {
		await t.events(10);
		await writeSegments(t.ctx);
		await t.store.create("accounting", checkpointName(5), Buffer.from(canonical({ chain: "general", seq: 5, hash: "c".repeat(64) })));
		const [, general] = await verifyAll(t.ctx);
		assert.deepEqual(general?.break, { seq: 5, reason: "checkpoint_mismatch" });
	} finally {
		await t.drop();
	}
});

test("a purge that would delete an event a foreign key cites fails whole, and verification reads the pending purge as no break", async () => {
	await s.admin.query("create table purge_fk_probe (event text references event)");
	await s.admin.query("insert into purge_fk_probe select id from event where chain = 'general' and seq = 1");
	try {
		s.clock.now = new Date(Date.now() + 400 * 86_400_000);
		const r = await refusal(purgeGeneral(s.ctx, 365, s.clock.now));
		assert.equal(r.code, "23503", r.message);
		assert.equal(Number((await s.audit.query("select count(*) as n from chain_checkpoint")).rows[0].n), 0, "the failed purge stored no checkpoint");
		assert.ok((await anchoredCheckpoint(s.store)).seq > 0, "the checkpoint blob went first, as the purge writes it");
		assert.equal(Number((await s.audit.query("select min(seq) as m from event where chain = 'general'")).rows[0].m), 1, "the cited event stays");
		const verdicts = await verifyAll(s.ctx);
		assert.deepEqual(verdicts.map((v) => [v.chain, v.break]), [["accounting", null], ["general", null]], "a purge the database has not finished is not a break");
	} finally {
		await s.admin.query("drop table purge_fk_probe");
	}
});

test("a purge cuts at a segment boundary, then freeze and unfreeze pass and the job verifies from the checkpoint", async () => {
	s.clock.now = new Date(Date.now() + 400 * 86_400_000);
	const purged = await purgeGeneral(s.ctx, 365, s.clock.now);
	const ends = await segmentEnds();
	assert.ok(purged && "deleted" in purged && ends.length === 1, "the first segment's event went with the purge, the second's stays");
	assert.equal(purged.seq, (await anchoredCheckpoint(s.store)).seq);
	assert.equal(Number((await s.audit.query("select min(seq) as m from event where chain = 'general'")).rows[0].m), purged.seq + 1);
	assert.equal(Number((await s.audit.query("select count(*) as n from event where chain = 'accounting'")).rows[0].n), 3, "no accounting event was purged");
	await freeze(true);
	await freeze(false);
	const verdicts = await verifyAll(s.ctx);
	assert.deepEqual(verdicts.map((v) => [v.chain, v.break, v.checkpoint_seq]), [["accounting", null, 0], ["general", null, purged.seq]]);
});

test("the purge refuses to delete a break the last verification found at or below its cut, and goes on once the chain verifies", async () => {
	const t = await scratch("break");
	try {
		await t.events(10);
		await writeSegments(t.ctx);
		const rewrite = async (payload: string) => {
			const c = await t.admin.connect();
			try {
				await c.query("begin");
				await c.query("set local session_replication_role = replica");
				await c.query("update event set payload = $1 where chain = 'general' and seq = 3", [payload]);
				await c.query("commit");
			} finally {
				c.release();
			}
		};
		const original = JSON.stringify((await t.admin.query("select payload from event where chain = 'general' and seq = 3")).rows[0].payload);
		await rewrite('{"amount_cents": 1, "digest": "tampered"}');
		assert.deepEqual((await verifyAll(t.ctx)).map((v) => [v.chain, v.break]), [["accounting", null], ["general", { seq: 3, reason: "hash_mismatch" }]]);
		t.clock.now = new Date(Date.now() + 366 * 86_400_000);
		assert.deepEqual(await purgeGeneral(t.ctx, 365, t.clock.now), { refused: "open_break", cut: 10, break: { seq: 3, reason: "hash_mismatch" } });
		assert.equal(Number((await t.admin.query("select count(*) as n from event where chain = 'general' and seq <= 10")).rows[0].n), 10, "no event went");
		assert.equal((await anchoredCheckpoint(t.store)).seq, 0, "no checkpoint was written");
		assert.deepEqual((await auditOpen(t.admin, t.entity as LegalEntityId)).broken.map((b) => [b.chain, b.seq, b.reason]), [["general", 3, "hash_mismatch"]], "the break stays open");
		await rewrite(original);
		assert.deepEqual((await verifyAll(t.ctx)).map((v) => v.break), [null, null]);
		assert.deepEqual(await purgeGeneral(t.ctx, 365, t.clock.now), { seq: 10, deleted: 10 }, "once the chain verifies, the purge goes on");
	} finally {
		await t.drop();
	}
});

test("a changed stored checkpoint makes the unfreeze fail and the job report checkpoint_mismatch", async () => {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("alter table chain_checkpoint disable trigger chain_checkpoint_append_only");
		await c.query("update chain_checkpoint set hash = repeat('a', 64)");
		await c.query("alter table chain_checkpoint enable trigger chain_checkpoint_append_only");
		await c.query("set local session authorization office_audit");
		await c.query("update write_freeze set frozen = true");
		const r = await refusal(c.query("update write_freeze set frozen = false"));
		assert.equal(r.code, "XX001");
		assert.match(r.message, /the general chain breaks at seq \d+/);
	} finally {
		await c.query("rollback");
		c.release();
	}
	await s.admin.query("alter table chain_checkpoint disable trigger chain_checkpoint_append_only");
	await s.admin.query("update chain_checkpoint set hash = repeat('a', 64)");
	await s.admin.query("alter table chain_checkpoint enable trigger chain_checkpoint_append_only");
	const [, general] = await verifyAll(s.ctx);
	assert.equal(general?.break?.reason, "checkpoint_mismatch");
});
