// The audit job's entry against Postgres (build plan PR-09c): each task run through `run()` on the pool the entry
// builds, as the scheduled job runs it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/audit/job.db.test.ts
import assert from "node:assert/strict";
import pg from "pg";
import { after, before, test } from "../db/db-test.ts";
import { type Scratch, scratch } from "./fixture.ts";
import { type AuditPolicy, poolOptions, run, type Task } from "./job.ts";

const POLICY: AuditPolicy = { segment_minutes: 15, verify_interval_hours: 24, reconcile_interval_hours: 24, general_retention_days: 365, transcript_retention_days: 30 };

let s: Scratch;
let db: pg.Pool;
before(async () => {
	s = await scratch("entry");
	db = new pg.Pool(poolOptions(s.url("office_audit")));
	db.on("error", () => {});
});
after(async () => s.drop());

// Run a task as the entry does, or say it is still waiting after `ms`. A run still waiting keeps its connections, so
// the pool is left to the scratch database's forced drop.
async function within(task: Task, now: Date, ms = 10_000): Promise<unknown[] | string> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<string>((r) => (timer = setTimeout(() => r(`${task} still waiting after ${ms} ms`), ms)));
	try {
		return await Promise.race([run(task, { db, store: s.store, entity: s.entity, policy: POLICY, now }), late]);
	} finally {
		clearTimeout(timer);
	}
}

test("the segments task finishes on the entry's pool when there are new events to anchor", async () => {
	await s.events(5);
	const out = await within("segments", new Date());
	assert.ok(Array.isArray(out), String(out));
	assert.deepEqual(out, [{ type: "audit.segment_written", chain: "general", from_seq: 1, to_seq: 5 }]);
	assert.deepEqual(await within("segments", new Date()), [{ type: "audit.segment_written", chain: "general", from_seq: 6, to_seq: 6 }], "the next run anchors the job's own record");
	await db.end();
});
