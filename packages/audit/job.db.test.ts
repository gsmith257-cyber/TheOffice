// The audit job's entry against Postgres (build plan PR-09c): each task run through `run()` on the pool the entry
// builds, as the scheduled job runs it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/audit/job.db.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { newId } from "../core/ids.ts";
import { after, before, test } from "../db/db-test.ts";
import { type Scratch, scratch } from "./fixture.ts";
import { type AuditPolicy, poolOptions, run, type Task } from "./job.ts";
import { type BlobStore, fileStore } from "./store.ts";
import { blobTranscripts, transcriptName } from "./transcripts.ts";

const POLICY: AuditPolicy = { segment_minutes: 15, verify_interval_hours: 24, reconcile_interval_hours: 24, general_retention_days: 365, transcript_retention_days: 30 };

let s: Scratch;
let db: pg.Pool;
before(async () => {
	s = await scratch("entry");
	db = new pg.Pool(poolOptions(s.url("office_audit")));
	db.on("error", () => {});
});
after(async () => {
	await db.end();
	await s.drop();
});

// Run a task as the entry does, or say it is still waiting after `ms`. A run still waiting keeps its connections, so
// the pool is left to the scratch database's forced drop.
async function within(task: Task, now: Date, store: BlobStore = s.store, ms = 10_000): Promise<unknown[] | string> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<string>((r) => (timer = setTimeout(() => r(`${task} still waiting after ${ms} ms`), ms)));
	try {
		return await Promise.race([run(task, { db, store, entity: s.entity, policy: POLICY, now }), late]);
	} finally {
		clearTimeout(timer);
	}
}
const count = async (type: string) => Number((await s.admin.query("select count(*) as n from event where type = $1", [type])).rows[0].n);

test("the segments task finishes on the entry's pool when there are new events to anchor", async () => {
	await s.events(5);
	const out = await within("segments", new Date());
	assert.ok(Array.isArray(out), String(out));
	assert.deepEqual(out, [{ type: "audit.segment_written", chain: "general", from_seq: 1, to_seq: 5 }]);
	assert.deepEqual(await within("segments", new Date()), [{ type: "audit.segment_written", chain: "general", from_seq: 6, to_seq: 6 }], "the next run anchors the job's own record");
});

test("a transcript delete the store refuses is printed, one line each, and recorded as nothing", async () => {
	// The container keeps transcripts 60 days, longer than the policy's 30: each delete on day 31 is refused.
	const clock = { now: new Date() };
	const dir = mkdtempSync(join(tmpdir(), "audit-entry-"));
	const longer = fileStore(dir, { accounting: 2557, general: 365, "insights-activity-logs": 365, runs: 60 }, () => clock.now);
	try {
		const runs = [newId("agent_run"), newId("agent_run")];
		for (const r of runs) await (await blobTranscripts(longer).open(r)).finish();
		clock.now = new Date(Date.now() + 31 * 86_400_000);
		const out = (await within("purge", clock.now, longer)) as { type: string; run?: string; code?: string }[];
		assert.deepEqual(
			out.filter((o) => o.type !== "audit.general_purged").map((o) => [o.type, o.run, o.code]).sort(),
			runs.map((r) => ["transcript.purge_refused", r, "retained"]).sort(),
		);
		assert.equal(await count("transcript.purged"), 0);
		assert.ok(await longer.get("runs", transcriptName(runs[0]!)));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
