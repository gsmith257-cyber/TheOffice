// The audit job's entry against Postgres (build plan PR-09c): each task run through `run()` on the pool the entry
// builds, as the scheduled job runs it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/audit/job.db.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { NO_EFFECTS_FEED, RUNNER_PROVIDER } from "../core/connector/manifest.ts";
import { newId } from "../core/ids.ts";
import { after, before, test } from "../db/db-test.ts";
import { fakeBlobService } from "./blob-service.fake.ts";
import { type Scratch, scratch } from "./fixture.ts";
import { type AuditPolicy, poolOptions, run, type Task } from "./job.ts";
import { storedFeed } from "./reconcile.ts";
import { type BlobStore, fileStore } from "./store.ts";
import { segmentName } from "./trail.ts";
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

test("a segments run that stopped after its blob and before its record leaves a blob the next run records as it is", async () => {
	await s.events(3);
	const listed = async () => (await s.store.list("general", "segments/general/")).map((b) => b.name);
	const before = new Set(await listed());
	// The run's pool fails every query it sends outside its own connections, as a run stopped before its append would.
	const stopped = { connect: () => db.connect(), query: async () => Promise.reject(new Error("the run stopped")) } as unknown as pg.Pool;
	await assert.rejects(run("segments", { db: stopped, store: s.store, entity: s.entity, policy: POLICY, now: new Date() }), /the run stopped/);
	const left = (await listed()).filter((n) => !before.has(n));
	assert.equal(left.length, 1, "the stopped run left its blob");
	await s.events(2);
	const out = (await within("segments", new Date())) as { chain: string; from_seq: number; to_seq: number }[];
	assert.deepEqual(out.map((o) => segmentName("general", o.from_seq, o.to_seq)), left, "the next run records the blob it finds, not a new one to the head");
	assert.deepEqual((await listed()).filter((n) => !before.has(n)), left);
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

test("reconcile reads the executor's last window up to its end, and reports a gap only once that end is a reconcile interval old", async () => {
	const exec = new pg.Pool({ connectionString: s.url("office_executor"), max: 1 });
	exec.on("error", () => {});
	try {
		const T = Date.parse("2026-12-11T06:00:00.000Z");
		const at = (h: number) => new Date(T + h * 3_600_000).toISOString();
		await exec.query("select append_event($1, 'effects.read', $2, null, (select id from policy_version where entity = $2), $3)", [
			newId("event"),
			s.entity,
			{ connector: "con_probe", provider: "probe", since: at(-72), until: at(0), effects: [{ kind: "charge", ref: "stray_b", at: at(-2), amount_cents: 500 }] },
		]);
		const probe = async (lagHours: number) => ((await within("reconcile", new Date(T + lagHours * 3_600_000))) as { type: string; connector?: string; ref?: string; gap?: string }[]).filter((o) => o.connector === "con_probe");
		assert.deepEqual((await probe(1 / 60)).map((o) => [o.type, o.ref]), [["effect.unexplained", "stray_b"]], "a minute after the read, its window is reconciled to its end");
		assert.deepEqual((await probe(23)).map((o) => [o.type, o.ref]), [["effect.unexplained", "stray_b"]], "23 hours on, the read is still fresh");
		const late = await probe(25);
		assert.deepEqual(late.map((o) => o.type), ["audit.feed_gap"], "25 hours on, the executor has stopped reading");
		assert.match(late[0]!.gap!, /has not read con_probe's effects feed since 2026-12-11T06:00:00.000Z/);
		assert.equal(await count("effect.unexplained"), 1, "the stray is recorded once");
		const early = await storedFeed(s.audit, "con_probe", 24).read(new Date(Date.parse(at(-73))), new Date(Date.parse(at(-1))));
		assert.ok("gap" in early && /from 2026-12-08T05:00:00.000Z/.test(early.gap), "a window that starts before every read is a gap");
	} finally {
		await exec.end();
	}
});

test("a connector the executor read and that is no longer live reports a gap only while its last read is inside the reconcile window", async () => {
	const exec = new pg.Pool({ connectionString: s.url("office_executor"), max: 1 });
	exec.on("error", () => {});
	try {
		const T = Date.parse("2026-12-20T06:00:00.000Z");
		const at = (h: number) => new Date(T + h * 3_600_000).toISOString();
		await exec.query("select append_event($1, 'effects.read', $2, null, (select id from policy_version where entity = $2), $3)", [
			newId("event"),
			s.entity,
			{ connector: "con_retired", provider: "probe", since: at(-72), until: at(0), effects: [] },
		]);
		const lines = async (hours: number) => ((await within("reconcile", new Date(T + hours * 3_600_000))) as { type: string; connector?: string }[]).filter((o) => o.connector === "con_retired").map((o) => o.type);
		assert.deepEqual(await lines(47), ["audit.feed_gap"], "its reads stopped while the window still holds the last one");
		assert.deepEqual(await lines(49), [], "two reconcile intervals after its last read, it is no longer reconciled");
	} finally {
		await exec.end();
	}
});

test("reconcile reports a gap for a live connector the executor has never read, and none for one not live", async () => {
	const business = newId("business");
	const [live, proposed, elsewhere] = [newId("connector"), newId("connector"), newId("connector")];
	const other = newId("legal_entity");
	const otherBusiness = newId("business");
	await s.admin.query("insert into entity values ($1, 'Other LLC')", [other]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture'), ($3, $4, 'Other')", [business, s.entity, otherBusiness, other]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'probe', 'live'), ($3, $2, 'probe', 'proposed'), ($4, $5, 'probe', 'live')", [live, business, proposed, elsewhere, otherBusiness]);
	const out = (await within("reconcile", new Date())) as { type: string; connector?: string; gap?: string }[];
	const mine = out.filter((o) => ([live, proposed, elsewhere] as string[]).includes(o.connector ?? ""));
	assert.deepEqual(mine.map((o) => [o.type, o.connector]), [["audit.feed_gap", live]], JSON.stringify(out));
	assert.match(mine[0]!.gap!, new RegExp(`has not read ${live}'s effects feed from `));
});

test("PR-17: reconcile leaves out a live connector whose provider has no effects feed, such as a venture's runner connector", async () => {
	const business = newId("business");
	const [runner, probe] = [newId("connector"), newId("connector")];
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Runner fixture')", [business, s.entity]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, $3, 'live'), ($4, $2, 'probe', 'live')", [runner, business, RUNNER_PROVIDER, probe]);
	const out = (await within("reconcile", new Date())) as { type: string; connector?: string }[];
	const mine = out.filter((o) => ([runner, probe] as string[]).includes(o.connector ?? ""));
	assert.deepEqual(mine.map((o) => [o.type, o.connector]), [["audit.feed_gap", probe]], JSON.stringify(out));
	assert.ok(NO_EFFECTS_FEED[RUNNER_PROVIDER], "the shared list names the runner provider");
});

const purgedOf = async (run: string) => (await s.admin.query("select payload from event where type = 'transcript.purged' and payload ->> 'run' = $1", [run])).rows.map((r) => r.payload);

test("the transcript purge deletes before it records, so an append made while the store deletes does not wait", async () => {
	const run1 = newId("agent_run");
	s.clock.now = new Date();
	await (await blobTranscripts(s.store).open(run1)).finish();
	s.clock.now = new Date(Date.now() + 31 * 86_400_000);
	const during: string[] = [];
	const spy: BlobStore = {
		...s.store,
		async remove(c, name) {
			const w = await s.control.connect();
			try {
				await w.query("set lock_timeout = '2s'");
				await w.query("select append_event($1, 'task.created', $2, null, (select id from policy_version where entity = $2), '{}')", [newId("event"), s.entity]);
				during.push("appended");
			} catch (e) {
				during.push((e as { code: string }).code);
			} finally {
				w.release();
			}
			await s.store.remove(c, name);
		},
	};
	const out = (await within("purge", s.clock.now, spy)) as { type: string; run?: string }[];
	assert.deepEqual(during, ["appended"], "control's append went through while the blob was being deleted");
	assert.ok(out.some((o) => o.type === "transcript.purged" && o.run === run1), JSON.stringify(out));
	assert.equal(await s.store.get("runs", transcriptName(run1)), null);
	assert.deepEqual((await purgedOf(run1)).map((p) => p.age_days), [31]);
});

test("a finished run whose transcript was deleted without its record is recorded by the next purge, once", async () => {
	const run2 = newId("agent_run");
	s.clock.now = new Date();
	await (await blobTranscripts(s.store).open(run2)).finish();
	// finished_at comes from the test's clock, not now(): now() has microseconds, so a millisecond clock set after it can
	// fall inside the same millisecond and put the purge under 31 days past it.
	await s.admin.query("insert into agent_run (id, role, entity, finished_at, transcript_sha256) values ($1, $2, $3, $4, $5)", [run2, s.role, s.entity, s.clock.now.toISOString(), "a".repeat(64)]);
	s.clock.now = new Date(s.clock.now.getTime() + 31 * 86_400_000);
	// A purge that stopped after this delete and before its record.
	await s.store.remove("runs", transcriptName(run2));
	const out = (await within("purge", s.clock.now)) as { type: string; run?: string }[];
	assert.ok(out.some((o) => o.type === "transcript.purged" && o.run === run2), JSON.stringify(out));
	assert.deepEqual(await purgedOf(run2), [{ run: run2, blob: transcriptName(run2), age_days: 31, found_gone: true }]);
	await within("purge", s.clock.now);
	assert.equal((await purgedOf(run2)).length, 1, "a second purge records nothing more");
});

test("the sweep records only a run past its retention whose transcript is not stored, so a listed one is recorded once and a young one not at all", async () => {
	const [listed, young] = [newId("agent_run"), newId("agent_run")];
	const now = new Date();
	s.clock.now = new Date(now.getTime() - 40 * 86_400_000);
	await (await blobTranscripts(s.store).open(listed)).finish();
	await s.admin.query("insert into agent_run (id, role, entity, finished_at, transcript_sha256) values ($1, $2, $3, $4, $5), ($6, $2, $3, $7, $5)", [
		listed,
		s.role,
		s.entity,
		s.clock.now.toISOString(),
		"a".repeat(64),
		young,
		new Date(now.getTime() - 5 * 86_400_000).toISOString(),
	]);
	s.clock.now = now;
	await within("purge", now);
	assert.deepEqual(await purgedOf(listed), [{ run: listed, blob: transcriptName(listed), age_days: 40 }]);
	assert.deepEqual(await purgedOf(young), [], "a run inside its retention is not swept, stored or not");
});

test("a purge that stopped between a versioned transcript's two deletes is finished by the next purge, which records it once and not as found gone", async () => {
	const svc = fakeBlobService({ stallVersionDelete: true });
	const run3 = newId("agent_run");
	const name = transcriptName(run3);
	await (await blobTranscripts(svc.store).open(run3)).finish();
	// The fake service creates every blob on 2 November 2026.
	await s.admin.query("insert into agent_run (id, role, entity, finished_at, transcript_sha256) values ($1, $2, $3, '2026-11-02T00:00:00Z', $4)", [run3, s.role, s.entity, "a".repeat(64)]);
	const now = new Date("2026-12-12T00:00:00Z");
	await assert.rejects(within("purge", now, svc.store), /timeout/);
	assert.equal(svc.versions("runs", name).length, 1, "the stalled purge left the transcript's previous version");
	assert.deepEqual(await purgedOf(run3), []);
	const out = (await within("purge", now, svc.store)) as { type: string; run?: string }[];
	assert.ok(out.some((o) => o.type === "transcript.purged" && o.run === run3), JSON.stringify(out));
	assert.deepEqual(svc.versions("runs", name), [], "no version of the transcript is left");
	assert.deepEqual(await purgedOf(run3), [{ run: run3, blob: name, age_days: 40 }]);
	await within("purge", now, svc.store);
	assert.equal((await purgedOf(run3)).length, 1, "a third purge records nothing more");
});
