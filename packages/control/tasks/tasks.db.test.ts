// Build plan PR-12a's Result and its Unit items against Postgres: the GM daily review runs as a registered task type
// through the PR-12 runner and a fake claude, its result is judged, and its acceptance rate shows in the console's
// task-type view. Also G-34 and G-35. No real CLI or account is used.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tasks/tasks.db.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before } from "node:test";
import pg from "pg";
import { newId } from "../../core/ids.ts";
import type { Reviewer } from "../../core/tasks/accept.ts";
import type { Registry } from "../../core/tasks/registry.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { reads } from "../../console/read.ts";
import { taskTypesPage } from "../../console/tasktypes.ts";
import { test } from "../../db/db-test.ts";
import { dbLedger } from "../../runner/ledger.ts";
import { parseRegistry } from "../../runner/registry.ts";
import { type Deps, runAgent } from "../../runner/run.ts";
import { localStore } from "../../runner/transcript.ts";
import { toolServer } from "../tools/server.ts";
import { close, type Scratch, scratch } from "../treasury/fixture.ts";
import { BadRegistry, loadTaskTypes, REPO } from "./load.ts";
import { taskControl } from "./tasks.ts";

const operating = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8"));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const day = "2026-12-07";

let s: Scratch;
let tmp: string;
let server: http.Server;
let runnerPool: pg.Pool;
let consolePool: pg.Pool;
let registry: Registry;
const w = { entity: "", a: "", b: "", gm: "", gmB: "", worker: "", reviewer: "" };
const reviews: unknown[] = [];
let verdictOf: (x: unknown) => { accepted: boolean; reviewer?: string } = () => ({ accepted: true });
const review: Reviewer = async (x) => {
	reviews.push(x);
	const v = verdictOf(x);
	return { reviewer: v.reviewer ?? w.reviewer, accepted: v.accepted, reason: v.accepted ? null : "not what the task asked" };
};
let tc: ReturnType<typeof taskControl>;

// The real task-types/ plus a fixture refund type that touches money and customer data.
function fixtureTypes(dir: string) {
	cpSync(join(REPO, "task-types"), dir, { recursive: true });
	mkdirSync(join(dir, "support"));
	const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
	const input = object({ business: { type: "string" }, customer_email: { type: "string", "x-data-class": "customer_personal" } });
	writeFileSync(
		join(dir, "support", "refund.json"),
		JSON.stringify({
			name: "support.refund", role: "worker", skill: "support", opens_with: null, sandbox: false, reusable_kind: null, tier: "fast",
			budget: { calls: 10, tokens: 20000, usage_bps: 10 }, tools: ["query", "report", "request_action"], input,
			output: { kind: "refund.draft", schema: object({ amount_cents: { type: "integer", minimum: 1, "x-money": true } }) },
			acceptance: { kind: "reviewer", tier: "strong" }, eval_set: "support/refund.eval.json", playbook: "support/refund.md",
		}),
	);
	writeFileSync(join(dir, "support", "refund.md"), "# Refund fixture\n");
	writeFileSync(join(dir, "support", "refund.eval.json"), JSON.stringify({ pass_bps: 10000, cases: [{ name: "one", input: { business: "x", customer_email: "a@example.com" }, output: { amount_cents: 500 }, accepted: true }] }));
}

before(async () => {
	s = await scratch("tasks");
	const as = (user: string) => {
		const u = new URL(s.url);
		u.username = user;
		return u.toString();
	};
	runnerPool = new pg.Pool({ connectionString: as("office_runner"), max: 4 });
	consolePool = new pg.Pool({ connectionString: as("office_console"), max: 2 });
	tmp = mkdtempSync(join(tmpdir(), "tasks-"));
	fixtureTypes(join(tmp, "task-types"));
	registry = loadTaskTypes(join(tmp, "task-types"));
	for (const k of ["entity", "a", "b", "gm", "gmB", "worker", "reviewer"] as const) w[k] = newId(k === "entity" ? "legal_entity" : k === "a" || k === "b" ? "business" : "role");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [w.entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), w.entity, operating]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Quiet Hours Audio', 'operating'), ($2, $3, 'Ledger Lane', 'watch')", [w.a, w.b, w.entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm'), ($3, $4, 'gm'), ($5, $2, 'worker'), ($6, null, 'independent-reviewer')", [w.gm, w.a, w.gmB, w.b, w.worker, w.reviewer]);
	tc = taskControl({ pool: s.control, registry, policy: operating.loop.ladder, review });
	await tc.sync();
	server = await toolServer({ pool: s.control, authority: null, now: () => new Date().toISOString() as Instant }).listen(0);
	mkdirSync(join(tmp, "bin"));
	cpSync(join(REPO, "packages/runner/fake-cli.ts"), join(tmp, "bin", "fake-cli.ts"));
	for (const b of ["claude", "codex"]) {
		writeFileSync(join(tmp, "bin", b), `#!/bin/sh\nexec "${process.execPath}" "${join(tmp, "bin", "fake-cli.ts")}" "$@"\n`);
		chmodSync(join(tmp, "bin", b), 0o755);
	}
	mkdirSync(join(tmp, "accounts", "claude-1"), { recursive: true });
});
after(async () => {
	server?.close();
	await close(runnerPool);
	await close(consolePool);
	await s.drop();
	rmSync(tmp, { recursive: true, force: true });
});

const report = (state = "operating") => ({ state, feed_as_of: `${day}T06:40:00Z`, metric_changes: [], exceptions: [], tasks_planned: [], hires: [], retirements: [], staffing_requests: [], decisions_requested: [], key_results: [] });
const deadline = () => new Date(Date.now() + 86_400_000).toISOString();
const events = async (type: string) => (await s.admin.query("select payload from event where type = $1 order by seq", [type])).rows.map((r) => r.payload);
const state = async (type: string, business: string | null) =>
	(await s.admin.query("select s.level, s.runs, s.accepted, s.held, s.level_runs from task_type_state s join task_type t on t.id = s.task_type where t.name = $1 and coalesce(s.business, '') = coalesce($2, '')", [type, business])).rows[0];

// A finished run of a task that attached `body`, written as the runner and the report tool would, without a session.
async function ran(task: string, role: string, kind: string, body: unknown): Promise<string> {
	const run = newId("agent_run");
	await s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [run, task, role, w.entity]);
	if (body !== undefined) await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, $3, $4, $5)", [run, task, kind, JSON.stringify(body), sha256(JSON.stringify(body))]);
	return run;
}
async function gmTask(business: string, st: string) {
	const o = await tc.open({ type: "gm.daily_review", entity: w.entity, business, owner: business === w.a ? w.gm : w.gmB, input: { business, day, state: st }, deadline: deadline() });
	assert.ok(o.ok, JSON.stringify(o));
	return o.task;
}
async function judged(run: string) {
	const j = await tc.judgeRun(run);
	assert.ok(j.ok, JSON.stringify(j));
	return j;
}

test("Result: the GM daily review runs as a registered task type, is judged, and its acceptance rate shows in the console", async () => {
	const task = await gmTask(w.a, "operating");
	const req = await tc.request(task, { entity: w.entity, priority: "P1", briefing: `FAKE:${JSON.stringify([{ tool: "query", input: { view: "task" } }, { tool: "report", input: { kind: "venture.daily_report", body: report() } }])}` });
	assert.ok(!("ok" in req), JSON.stringify(req));
	const t = registry.types.get("gm.daily_review")!;
	assert.deepEqual([req.task_type, req.skill, req.identity, req.tier, req.tools, req.maxTurns, req.estimate_bps, req.data_classes], ["gm.daily_review", "gm", "gm", "strong", ["query", "report", "propose_improvement"], 20, 20, ["business_internal"]]);
	assert.ok(req.prompt.startsWith(t.playbook.text));
	const binding = (tier: string) => ({ tier, tool: "claude-code", model: `fake-${tier}`, agent_model: `fake-${tier}`, effort: "high", prices: { input_per_mtok_cents: 0, output_per_mtok_cents: 0, checked_on: day }, context_tokens: 200_000, data_classes: ["public", "business_internal"] });
	const accounts = [{ id: "claude-1", tool: "claude-code" as const, order: 1, home: join(tmp, "accounts", "claude-1") }];
	const deps: Deps = {
		rolesDir: join(REPO, "roles"),
		thirdPartyRoot: join(tmp, "third"),
		scratch: join(tmp, "work"),
		registry: parseRegistry({ api_key_route: { enabled: false }, bindings: ["small", "fast", "strong", "frontier"].map(binding) }),
		accounts,
		policy: { ...operating.plan_usage, p0_reserved_bps: operating.p0_reserved_bps },
		bins: { "claude-code": join(tmp, "bin", "claude"), codex: join(tmp, "bin", "codex") },
		host: { PATH: process.env.PATH, LANG: "C.UTF-8" },
		ledger: await dbLedger(runnerPool, accounts),
		store: localStore(join(tmp, "transcripts")),
		passedEvaluation: async () => true,
		mcp: (run, key) => ({ command: process.execPath, args: [join(REPO, "packages/control/tools/mcp.ts")], env: { OFFICE_CONTROL_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, OFFICE_RUN: run, OFFICE_RUN_KEY: key } }),
		now: () => Date.now(),
		timeoutMs: 20_000,
	};
	mkdirSync(join(tmp, "transcripts"), { recursive: true });
	const o = await runAgent(req, deps);
	assert.equal(o.kind, "finished", JSON.stringify(o));
	assert.equal((o as { outcome: string }).outcome, "succeeded");
	const run = (o as { run: string }).run;
	const before = reviews.length;
	const j = await judged(run);
	assert.deepEqual(j.verdict, { via: "check", accepted: true, reason: null });
	assert.equal(reviews.length, before, "a deterministic check asks no reviewer");
	assert.deepEqual(await state("gm.daily_review", w.a), { level: "L1", runs: 1, accepted: 1, held: false, level_runs: 1 });
	assert.deepEqual((await events("task.judged")).at(-1), { run, task, task_type: "gm.daily_review", via: "check", accepted: true, level: "L1" });
	// Judging again changes nothing.
	assert.deepEqual((await judged(run)).verdict, j.verdict);
	assert.equal((await state("gm.daily_review", w.a)).runs, 1);
	// A second day's report states the wrong state and is rejected by the check.
	const t2 = await gmTask(w.a, "operating");
	assert.deepEqual((await judged(await ran(t2, w.gm, "venture.daily_report", report("watch")))).verdict, { via: "check", accepted: false, reason: "the report's state is watch, and the business is operating" });
	// The console reads the stats as office_console and shows the rate.
	const rows = await reads(consolePool, w.entity as never).taskTypes();
	const row = rows.find((r) => r.taskType === "gm.daily_review" && r.businessName === "Quiet Hours Audio")!;
	assert.deepEqual([row.level, row.runs, row.accepted], ["L1", 2, 1]);
	const html = taskTypesPage(rows).html;
	assert.match(html, /<td[^>]*>gm\.daily_review<\/td>/);
	assert.match(html, /data-field="acceptance"[^>]*>50%</);
});

test("Unit: a result that fails its output schema is rejected without a reviewer call", async () => {
	const a = await tc.openAdhoc({ entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description: "Answer the reseller's question about bulk pricing", deadline: deadline() });
	assert.ok(a.ok);
	const before = reviews.length;
	const j = await judged(await ran(a.task, w.worker, "adhoc.result", { summary: 42 }));
	assert.deepEqual(j.verdict, { via: "schema", accepted: false, reason: "$.summary is not a string" });
	// A run that attached nothing is rejected the same way.
	const b = await tc.openAdhoc({ entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description: "Check one order's shipping label", deadline: deadline() });
	assert.ok(b.ok);
	assert.equal((await judged(await ran(b.task, w.worker, "adhoc.result", undefined))).verdict.via, "schema");
	assert.equal(reviews.length, before);
	const row = (await s.admin.query("select via, accepted, reviewer from task_acceptance where task = $1", [a.task])).rows[0];
	assert.deepEqual(row, { via: "schema", accepted: false, reviewer: null });
	// A conforming adhoc result goes to the reviewer model.
	assert.equal((await judged(await ran(b.task, w.worker, "adhoc.result", { summary: "Label reprinted" }))).verdict.via, "reviewer");
	assert.equal(reviews.length, before + 1);
});

test("Unit: the third repeat of the same adhoc work files an improvement item, once", async () => {
	const open = (description: string) => tc.openAdhoc({ entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description, deadline: deadline() });
	const got = [];
	for (const d of ["Refund order 1041 after a double charge", "refund order 2210 after a double charge.", "Look up a customer's address", "Refund order 3307 after a double charge", "Refund order 4410 after a double charge"]) got.push(await open(d));
	assert.deepEqual(got.map((g) => g.ok && [g.nth, g.improvement !== null]), [[1, false], [2, false], [1, false], [3, true], [4, false]]);
	const items = (await s.admin.query("select id, source, entity, business, evidence, metric from improvement_item where source = 'adhoc_repeat'")).rows;
	assert.equal(items.length, 1);
	const tasks = got.map((g) => (g.ok ? g.task : ""));
	assert.deepEqual(items[0].evidence.tasks, [tasks[0], tasks[1], tasks[3]]);
	assert.deepEqual((await events("improvement.proposed")).filter((e) => e.source === "adhoc_repeat").map((e) => e.item), [items[0].id]);
});

test("Unit: a task type reaches L2 only after 20 runs at 95% accepted with no incident, and an incident moves it back one level", async () => {
	const runs = async (n: number, st = "operating") => {
		for (let i = 0; i < n; i++) await judged(await ran(await gmTask(w.a, "operating"), w.gm, "venture.daily_report", report(st)));
	};
	// The Result test left 1 accepted and 1 rejected run at L1.
	await runs(17);
	assert.deepEqual(await state("gm.daily_review", w.a), { level: "L1", runs: 19, accepted: 18, held: false, level_runs: 19 });
	// The 20th run makes 19 of 20 accepted, which is 95%.
	await runs(1);
	assert.deepEqual(await state("gm.daily_review", w.a), { level: "L2", runs: 20, accepted: 19, held: false, level_runs: 0 });
	assert.deepEqual((await events("task_type.promoted")).at(-1), { task_type: "gm.daily_review", business: w.a, from: "L1", to: "L2" });
	const item = (await s.admin.query("select source, business, metric from improvement_item where source = 'ladder_l2'")).rows;
	assert.deepEqual(item, [{ source: "ladder_l2", business: w.a, metric: "share of runs at L3" }]);
	// An incident moves it back one level and holds it there until the incident review decides.
	const down = await tc.ladder({ task_type: "gm.daily_review", entity: w.entity, business: w.a }, { kind: "incident", class: "data", ref: "incident-7" }, null);
	assert.deepEqual(down.ok && down.level, "L1");
	assert.deepEqual((await events("task_type.demoted")).at(-1), { task_type: "gm.daily_review", business: w.a, from: "L2", to: "L1", incident: "incident-7", held: true });
	await runs(25);
	assert.deepEqual(await state("gm.daily_review", w.a), { level: "L1", runs: 45, accepted: 44, held: true, level_runs: 25 });
	await tc.ladder({ task_type: "gm.daily_review", entity: w.entity, business: w.a }, { kind: "incident_reviewed", ref: "incident-7" }, w.reviewer);
	assert.equal((await events("task_type.incident_reviewed")).length, 1);
	await runs(20);
	assert.equal((await state("gm.daily_review", w.a)).level, "L2");
});

test("Unit: a task type that touches money starts at L1 in a new business, whatever its level elsewhere (G-35)", async () => {
	// gm.daily_review touches neither, so in business B it starts where it stands in A.
	assert.equal((await judged(await ran(await gmTask(w.b, "watch"), w.gmB, "venture.daily_report", report("watch")))).level, "L2");
	// support.refund reaches L2 in business A, then runs at L1 in business B, where every result goes to the reviewer.
	const refund = async (business: string) => {
		const o = await tc.open({ type: "support.refund", entity: w.entity, business, owner: w.worker, input: { business, customer_email: "a@example.com" }, deadline: deadline() });
		assert.ok(o.ok, JSON.stringify(o));
		return judged(await ran(o.task, w.worker, "refund.draft", { amount_cents: 500 }));
	};
	for (let i = 0; i < 20; i++) await refund(w.a);
	assert.equal((await state("support.refund", w.a)).level, "L2");
	const before = reviews.length;
	const j = await refund(w.b);
	assert.equal(j.level, "L1");
	assert.equal(j.verdict.via, "reviewer");
	assert.equal(reviews.length, before + 1);
	assert.equal((await state("support.refund", w.b)).level, "L1");
});

test("a claimant accepting its own result is refused, and a task is done only on a recorded acceptance (G-34)", async () => {
	const a = await tc.openAdhoc({ entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description: "Tidy the FAQ page", deadline: deadline() });
	assert.ok(a.ok);
	const run = await ran(a.task, w.worker, "adhoc.result", { summary: "Done" });
	verdictOf = () => ({ accepted: true, reviewer: w.worker });
	try {
		const j = await tc.judgeRun(run);
		assert.deepEqual(j.ok ? null : j.reason, "self_review");
	} finally {
		verdictOf = () => ({ accepted: true });
	}
	assert.equal((await s.admin.query("select from task_acceptance where run = $1", [run])).rowCount, 0);
	await assert.rejects(s.control.query("update task set state = 'done' where id = $1", [a.task]), /done needs an accepted result/);
	await assert.rejects(s.control.query("insert into task_acceptance (run, task, task_type, claimant, via, accepted, reviewer, level, usage_bps) select $1, $2, task_type, $3, 'reviewer', true, $3, 'L1', 0 from task where id = $2", [run, a.task, w.worker]), /task_acceptance_check/);
	await judged(run);
	await s.control.query("update task set state = 'done' where id = $1", [a.task]);
});

test("registry load at control: task-types/ loads, and a developer task type without /pstack:poteto-mode does not", () => {
	assert.deepEqual([...loadTaskTypes().types.keys()], ["gm.daily_review"]);
	const dir = join(tmp, "bad-types");
	cpSync(join(REPO, "task-types"), dir, { recursive: true });
	mkdirSync(join(dir, "developer"));
	writeFileSync(join(dir, "developer", "fix.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "gm", "daily_review.json"), "utf8")), name: "developer.fix", role: "worker", skill: "developer", sandbox: true, opens_with: null, eval_set: "gm/daily_review.eval.json", playbook: "gm/daily_review.md" }));
	assert.throws(() => loadTaskTypes(dir), (e: Error) => e instanceof BadRegistry && /developer\.fix: a development task type opens with \/pstack:poteto-mode/.test(e.message));
});
