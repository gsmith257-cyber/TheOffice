// G-36's stage records in production (evaluations.ts, lead decision L124): control records the committed replay results
// of the content it serves, a first launch's shadow, and each key's canary from the verdicts on its runs, which it has
// reviewed whatever rung their task type holds.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tasks/evaluations.db.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "../../core/ids.ts";
import type { Registry } from "../../core/tasks/registry.ts";
import { after, before, test } from "../../db/db-test.ts";
import { type Scratch, scratch } from "../treasury/fixture.ts";
import { recordCanaries, recordReplays, recordShadows } from "./evaluations.ts";
import { loadTaskTypes, REPO } from "./load.ts";
import { writeReplayResult } from "./replay.ts";
import { taskControl } from "./tasks.ts";

const operating = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8"));
const sha256 = (x: string) => createHash("sha256").update(x).digest("hex");
let s: Scratch;
let repo: string;
let registry: Registry;
let tc: ReturnType<typeof taskControl>;
let accept = true;
let reviews = 0;
const w = { entity: newId("legal_entity"), business: newId("business"), worker: newId("role"), reviewer: newId("role"), counsel: newId("role") };

// Four copies of one note: its result reviewed, and for signoff accepted by a person.
const NAMES = ["note", "edited", "bare", "signoff"] as const;
before(async () => {
	s = await scratch("evaluations");
	repo = mkdtempSync(join(tmpdir(), "evaluations-"));
	cpSync(join(REPO, "roles"), join(repo, "roles"), { recursive: true });
	mkdirSync(join(repo, "task-types", "support"), { recursive: true });
	for (const f of ["adhoc.json", "adhoc.md"]) cpSync(join(REPO, "task-types", f), join(repo, "task-types", f));
	const text = { type: "string", "x-data-class": "business_internal", "x-money": false };
	const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
	for (const n of NAMES) {
		const at = join(repo, "task-types", "support", n);
		writeFileSync(
			`${at}.json`,
			JSON.stringify({
				name: `support.${n}`, role: "worker", skill: "support", opens_with: null, sandbox: false, reusable_kind: null, tier: "fast", priority: "P1",
				budget: { calls: 10, tokens: 20000, usage_bps: 10 }, tools: ["query", "report"], input: object({ business: text }),
				output: { kind: "note.result", schema: object({ summary: text }) },
				acceptance: n === "signoff" ? { kind: "person", role: "counsel" } : { kind: "reviewer", tier: "strong" }, eval_set: `support/${n}.eval.json`, playbook: `support/${n}.md`,
			}),
		);
		writeFileSync(`${at}.md`, `# ${n} fixture\n`);
		const c = { name: "one", input: { business: "x" }, output: { summary: "ok" }, accepted: true };
		writeFileSync(`${at}.eval.json`, JSON.stringify({ pass_bps: 10000, cases: [n === "bare" ? c : { ...c, replay: { expect: { summary: "ok" } } }] }));
	}
	registry = loadTaskTypes(join(repo, "task-types"), join(repo, "roles"));
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [w.entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), w.entity, operating]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Quiet Hours Audio', 'operating')", [w.business, w.entity]);
	await s.admin.query("insert into role values ($1, $2, 'worker'), ($3, null, 'independent_reviewer'), ($4, null, 'counsel')", [w.worker, w.business, w.reviewer, w.counsel]);
	tc = taskControl({
		pool: s.control,
		registry,
		policy: operating.loop.ladder,
		briefingCap: operating.loop.briefing_max_tokens,
		review: async () => (reviews++, { reviewer: w.reviewer, accepted: accept, reason: accept ? null : "not what the task asked" }),
		// Never sampled at L2 or L3.
		draw: () => 9_999,
		tz: "UTC",
		caps: { tasks_per_role_per_day: Number.MAX_SAFE_INTEGER, open_tasks_per_role: Number.MAX_SAFE_INTEGER },
	});
	await tc.sync();
});
after(async () => {
	await s.drop();
	rmSync(repo, { recursive: true, force: true });
});

const commit = (name: string, key: string) => {
	const t = registry.types.get(name)!;
	return writeReplayResult(repo, t, { key, stage: "replay", passed: true, cases: [{}] }, new Date());
};
const records = async (key: string) => (await s.admin.query("select subject, stage, passed, cases from evaluation where key_sha256 = $1 order by recorded_at, stage", [key])).rows.map((r) => [r.subject, r.stage, r.passed, r.cases]);
const told = async (key: string) => (await s.admin.query("select payload from event where type = 'evaluation.recorded' and payload ->> 'evaluation_key' = $1 order by seq", [key])).rows.map((r) => [r.payload.task_type, r.payload.stage, r.payload.passed, r.payload.cases]);
const replays = () => recordReplays(s.control, { entity: w.entity, repo, registry });
async function task(type: string): Promise<string> {
	const o = await tc.open({ creator: null, type, entity: w.entity, business: w.business, owner: w.worker, input: { business: w.business }, deadline: new Date(Date.now() + 86_400_000).toISOString() });
	assert.ok(o.ok, JSON.stringify(o));
	return o.task;
}
// A finished run under the key, as the runner writes it, with or without its result.
async function ran(key: string | null, x: { task?: string; type?: string; outcome?: "succeeded" | "failed"; result?: boolean } = {}): Promise<string> {
	const run = newId("agent_run");
	const t = x.task ?? (await task(x.type ?? "support.note"));
	await s.admin.query("insert into agent_run (id, task, role, entity, evaluation_key) values ($1, $2, $3, $4, $5)", [run, t, w.worker, w.entity, key]);
	if (x.result !== false) await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'note.result', '{\"summary\":\"ok\"}', $3)", [run, t, sha256('{"summary":"ok"}')]);
	await s.admin.query("update agent_run set finished_at = now(), outcome = $2 where id = $1", [run, x.outcome ?? "succeeded"]);
	return run;
}
async function verdict(run: string, ok: boolean) {
	accept = ok;
	const j = await tc.judgeRun(run);
	assert.ok(j.ok, JSON.stringify(j));
	return j.verdict;
}

test("control records a committed passing replay and its first launch's shadow, each once with its event, and names each type that has none (G-36, L124)", async () => {
	const key = "a".repeat(64);
	const none = await replays();
	assert.deepEqual([none.recorded, none.missing.length], [[], NAMES.length]);
	commit("support.note", key);
	const first = await replays();
	assert.deepEqual(first.recorded.map((r) => [r.subject, r.key, r.stage]), [["support.note", key, "replay"], ["support.note", key, "shadow"]]);
	assert.ok(!first.missing.some((m) => m.startsWith("support.note:")) && first.missing.some((m) => m.startsWith("support.edited:")));
	assert.deepEqual(await records(key), [["support.note", "replay", true, 1], ["support.note", "shadow", true, 0]]);
	assert.deepEqual(await told(key), await records(key));
	assert.deepEqual((await replays()).recorded, [], "a restart records nothing again");
	// A result with no case a session can replay proves nothing.
	commit("support.bare", "b".repeat(64));
	assert.ok((await replays()).missing.some((m) => m.startsWith("support.bare:")));
	assert.deepEqual(await records("b".repeat(64)), []);
});

test("a changed key of a task type with a live version gets its replay alone, and its shadow from its trials: enough accepted passes it, too many rejected fails it (G-36, L157)", async () => {
	const [live, good, bad] = ["c".repeat(64), "d".repeat(64), "e".repeat(64)];
	await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'support.edited', $2, 'canary', true, now())", [newId("evaluation"), live]);
	commit("support.edited", good);
	await replays();
	assert.deepEqual(await records(good), [["support.edited", "replay", true, 1]]);
	await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'support.edited', $2, 'replay', true, now())", [newId("evaluation"), bad]);
	const shadows = async () => (await recordShadows(s.control, { entity: w.entity, policy: { runs: 2, max_runs: 3 } })).map((r) => [r.key, r.stage, r.passed, r.cases]);
	const canaries = async () => (await recordCanaries(s.control, { entity: w.entity, policy: { runs: 1, min_accepted_bps: 10_000 } })).map((r) => r.key);
	const t = await task("support.edited");
	// A trial leaves no report, only what each result it attached came to, of which the last counts.
	const trial = async (key: string, results: boolean[], outcome: "succeeded" | "failed" = "succeeded") => {
		const run = newId("agent_run");
		await s.admin.query("insert into agent_run (id, task, role, entity, evaluation_key, trial) values ($1, $2, $3, $4, $5, true)", [run, t, w.worker, w.entity, key]);
		for (const [n, ok] of results.entries()) await s.control.query("insert into trial_result (run, n, accepted, reason, recorded_at) values ($1, $2, $3, $4, now())", [run, n + 1, ok, ok ? null : "not yet"]);
		await s.admin.query("update agent_run set finished_at = now(), outcome = $2 where id = $1", [run, outcome]);
	};
	await trial(good, [false, true]);
	await trial(good, [false]);
	await trial(good, [], "failed");
	assert.deepEqual(await shadows(), [], "one accepted, one rejected, and a session that failed says nothing");
	await trial(good, [false, true]);
	assert.deepEqual(await shadows(), [[good, "shadow", true, 3]]);
	assert.deepEqual([(await records(good)).at(-1), (await told(good)).at(-1)], [["support.edited", "shadow", true, 3], ["support.edited", "shadow", true, 3]]);
	assert.deepEqual(await shadows(), [], "a decided shadow is recorded once");
	assert.deepEqual(await canaries(), [], "a trial is no run of the canary");
	// A trial that ended with no result, and one whose result was turned down, leave no room for two accepted of three.
	await trial(bad, []);
	assert.deepEqual(await shadows(), []);
	await trial(bad, [true, false]);
	assert.deepEqual(await shadows(), [[bad, "shadow", false, 2]]);
});

test("a changed developer's type, or the simulation report's, gets its shadow with its replay, and a QA session's runs trials (L157)", async () => {
	const types = loadTaskTypes(join(REPO, "task-types"), join(REPO, "roles"));
	const names = ["developer.fix_ticket", "qa.verify_ticket", "research.simulation_report"];
	const folder = mkdtempSync(join(tmpdir(), "evaluations-"));
	cpSync(join(REPO, "roles"), join(folder, "roles"), { recursive: true });
	try {
		for (const [i, n] of names.entries()) {
			await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, $2, $3, 'canary', true, now())", [newId("evaluation"), n, `${"abd"[i]}0`.repeat(32)]);
			await writeReplayResult(folder, types.types.get(n)!, { key: `${"abd"[i]}1`.repeat(32), stage: "replay", passed: true, cases: [{}] }, new Date());
		}
		const r = await recordReplays(s.control, { entity: w.entity, repo: folder, registry: types });
		assert.deepEqual(r.recorded.map((x) => [x.subject, x.stage]), [["developer.fix_ticket", "replay"], ["developer.fix_ticket", "shadow"], ["qa.verify_ticket", "replay"], ["research.simulation_report", "replay"], ["research.simulation_report", "shadow"]]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

test("a key's canary passes once its runs have their verdicts and enough were accepted, and fails as soon as it cannot", async () => {
	const [good, bad] = ["1".repeat(64), "2".repeat(64)];
	for (const key of [good, bad]) await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'support.note', $2, 'replay', true, now())", [newId("evaluation"), key]);
	const pass = () => recordCanaries(s.control, { entity: w.entity, policy: { runs: 3, min_accepted_bps: 6000 } });
	await verdict(await ran(good), true);
	await verdict(await ran(good), false);
	// Neither a session that failed with nothing to judge nor a result that waits counts as a verdict.
	await ran(good, { outcome: "failed", result: false });
	const waits = await ran(good);
	assert.deepEqual(await pass(), []);
	await verdict(waits, true);
	assert.deepEqual((await pass()).map((r) => [r.key, r.passed, r.cases]), [[good, true, 3]]);
	assert.deepEqual([(await records(good)).at(-1), (await told(good)).at(-1)], [["support.note", "canary", true, 3], ["support.note", "canary", true, 3]]);
	assert.deepEqual(await pass(), [], "a decided canary is recorded once");
	// Two of three rejected can never reach 60%, so the third run is not waited for. One is a run that succeeded with no
	// result, which nobody will judge.
	await verdict(await ran(bad), false);
	assert.deepEqual(await pass(), []);
	// A run that asked a question and reported its task waits is no rejection.
	const asked = await ran(bad, { result: false });
	await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) select id, 1, task, 'task.blocked', '{}', $2 from agent_run where id = $1", [asked, sha256("{}")]);
	assert.deepEqual(await pass(), []);
	await ran(bad, { result: false });
	assert.deepEqual((await pass()).map((r) => [r.key, r.passed, r.cases]), [[bad, false, 2]]);
});

test("a person's verdict counts for the run it covers, and a result whose task closed unjudged counts for nothing", async () => {
	const key = "3".repeat(64);
	await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'support.signoff', $2, 'replay', true, now())", [newId("evaluation"), key]);
	const pass = (runs: number) => recordCanaries(s.control, { entity: w.entity, policy: { runs, min_accepted_bps: 5000 } });
	const t = await task("support.signoff");
	const says = async (accepted: boolean) => assert.deepEqual(await tc.acceptByPerson({ task: t, by: w.counsel, accepted, reason: "read" }), { ok: true });
	// The verdict is on the newest result, and says nothing of the session before it that failed.
	await ran(key, { task: t, outcome: "failed", result: false });
	await ran(key, { task: t });
	await says(false);
	await ran(key, { task: t });
	assert.deepEqual(await pass(2), [], "the first run's rejection is not the second's");
	await says(true);
	const closed = await task("support.signoff");
	await ran(key, { task: closed });
	await s.admin.query("update task set state = 'cancelled' where id = $1", [closed]);
	assert.deepEqual(await pass(3), []);
	assert.deepEqual((await pass(2)).map((r) => [r.passed, r.cases]), [[true, 2]]);
});

test("a canary run is reviewed at any rung, and once its key passed, the rung's sample decides again (G-36)", async () => {
	const key = "4".repeat(64);
	await verdict(await ran(null), true);
	await s.admin.query("update task_type_state set level = 'L2', level_runs = 0, level_accepted = 0 where task_type = (select id from task_type where name = 'support.note')");
	assert.equal((await verdict(await ran(null), true)).via, "sample", "a run from before the keys were recorded");
	const before = reviews;
	assert.equal((await verdict(await ran(key), true)).via, "reviewer");
	assert.equal(reviews, before + 1);
	await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'support.note', $2, 'canary', true, now())", [newId("evaluation"), key]);
	assert.equal((await verdict(await ran(key), true)).via, "sample");
});
