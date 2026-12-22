// Build plan PR-12a's Result and its Unit items against Postgres: the GM daily review runs as a registered task type
// through the PR-12 runner and a fake claude, its result is judged, and its acceptance rate shows in the console's
// task-type view. Also G-34 and G-35. No real CLI or account is used.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tasks/tasks.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { signDocument } from "../../core/authority/signed.ts";
import { newId } from "../../core/ids.ts";
import type { Reviewer } from "../../core/tasks/accept.ts";
import type { Registry } from "../../core/tasks/registry.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { reads } from "../../console/read.ts";
import { ladderOf, taskTypesPage } from "../../console/tasktypes.ts";
import { after, before, test } from "../../db/db-test.ts";
import { evaluate } from "../../runner/eval.ts";
import { dbLedger, evaluated as byRecords } from "../../runner/ledger.ts";
import { parseRegistry } from "../../runner/registry.ts";
import { type Deps, evaluationKey, runAgent } from "../../runner/run.ts";
import { localStore } from "../../runner/transcript.ts";
import { authority } from "../authority/authority.ts";
import type { Reads } from "../briefings/claims.ts";
import { type BriefingSources, projections } from "../briefings/load.ts";
import { addDays, cycleNamed, dayOf, plan, zoned } from "../loop/cycles.ts";
import { toolServer } from "../tools/server.ts";
import { close, type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { closeMonth } from "./close.ts";
import { BadRegistry, loadTaskTypes, REPO } from "./load.ts";
import { dueRuns, MAX_RUNS, taskControl } from "./tasks.ts";

const operating = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8"));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const day = "2026-12-07";

let s: Scratch;
let tmp: string;
let server: http.Server;
let runnerPool: pg.Pool;
let consolePool: pg.Pool;
let registry: Registry;
const w = { entity: "", a: "", b: "", gm: "", gmB: "", worker: "", workerB: "", reviewer: "", owner: "" };
// A business's worker: a role over a business owns only that business's tasks.
const workerOf = (business: string) => (business === w.b ? w.workerB : w.worker);
const reviews: unknown[] = [];
let verdictOf: (x: unknown) => { accepted: boolean; reviewer?: string } = () => ({ accepted: true });
// How long the reviewer takes, so two judgments of one run can both reach it before either records.
let pause = 0;
const review: Reviewer = async (x) => {
	if (pause) await new Promise((r) => setTimeout(r, pause));
	reviews.push(x);
	const v = verdictOf(x);
	return { reviewer: v.reviewer ?? w.reviewer, accepted: v.accepted, reason: v.accepted ? null : "not what the task asked" };
};
let tc: ReturnType<typeof taskControl>;
// control's task configuration as production builds it from the operating policy.
// The shared fixture's roles hold many open tasks across tests, so its per-role caps are out of reach; the per-role caps
// test sets its own.
const tcConfig = () => ({
	pool: s.control,
	registry,
	policy: operating.loop.ladder,
	briefingCap: operating.loop.briefing_max_tokens,
	review,
	tz: "UTC",
	caps: { tasks_per_role_per_day: Number.MAX_SAFE_INTEGER, open_tasks_per_role: Number.MAX_SAFE_INTEGER },
	now: () => Date.now(),
});
// The scratch database's URL as one of the process roles.
const as = (user: string) => {
	const u = new URL(s.url);
	u.username = user;
	return u.toString();
};

// The real task-types/ plus a fixture refund type that touches money and customer data.
function fixtureTypes(dir: string) {
	cpSync(join(REPO, "task-types"), dir, { recursive: true });
	mkdirSync(join(dir, "support"));
	const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
	const text = { type: "string", "x-data-class": "business_internal", "x-money": false };
	const input = object({ business: text, customer_email: { ...text, "x-data-class": "customer_personal" } });
	writeFileSync(
		join(dir, "support", "refund.json"),
		JSON.stringify({
			name: "support.refund", role: "worker", skill: "support", opens_with: null, sandbox: false, reusable_kind: null, tier: "fast",
			budget: { calls: 10, tokens: 20000, usage_bps: 10 }, tools: ["query", "report", "request_action"], input,
			output: { kind: "refund.draft", schema: object({ amount_cents: { type: "integer", minimum: 1, "x-data-class": "payment_reference", "x-money": true } }) },
			acceptance: { kind: "reviewer", tier: "strong" }, eval_set: "support/refund.eval.json", playbook: "support/refund.md",
		}),
	);
	writeFileSync(join(dir, "support", "refund.md"), "# Refund fixture\n");
	writeFileSync(join(dir, "support", "refund.eval.json"), JSON.stringify({ pass_bps: 10000, cases: [{ name: "one", input: { business: "x", customer_email: "a@example.com" }, output: { amount_cents: 500 }, accepted: true }] }));
	// A reviewer-accepted P1 note that touches neither money nor customer data, for the ladder's races.
	writeFileSync(
		join(dir, "support", "note.json"),
		JSON.stringify({
			name: "support.note", role: "worker", skill: "support", opens_with: null, sandbox: false, reusable_kind: null, tier: "fast", priority: "P1",
			budget: { calls: 10, tokens: 20000, usage_bps: 10 }, tools: ["query", "report"], input: object({ business: text }),
			output: { kind: "note.result", schema: object({ summary: text }) },
			acceptance: { kind: "reviewer", tier: "strong" }, eval_set: "support/note.eval.json", playbook: "support/note.md",
		}),
	);
	writeFileSync(join(dir, "support", "note.md"), "# Note fixture\n");
	writeFileSync(join(dir, "support", "note.eval.json"), JSON.stringify({ pass_bps: 10000, cases: [{ name: "one", input: { business: "x" }, output: { summary: "ok" }, accepted: true }] }));
	// A note that a person accepts, by a role no agent runs as.
	writeFileSync(join(dir, "support", "signoff.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "support", "note.json"), "utf8")), name: "support.signoff", acceptance: { kind: "person", role: "counsel" }, eval_set: "support/note.eval.json", playbook: "support/note.md" }));
	// The note as a P0 task type, such as a customer obligation: the only kind of task that opens as P0.
	writeFileSync(join(dir, "support", "urgent.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "support", "note.json"), "utf8")), name: "support.urgent", priority: "P0" }));
}

before(async () => {
	s = await scratch("tasks");
	runnerPool = new pg.Pool({ connectionString: as("office_runner"), max: 4 });
	consolePool = new pg.Pool({ connectionString: as("office_console"), max: 2 });
	tmp = mkdtempSync(join(tmpdir(), "tasks-"));
	fixtureTypes(join(tmp, "task-types"));
	registry = loadTaskTypes(join(tmp, "task-types"));
	for (const k of ["entity", "a", "b", "gm", "gmB", "worker", "workerB", "reviewer", "owner"] as const) w[k] = newId(k === "entity" ? "legal_entity" : k === "a" || k === "b" ? "business" : "role");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [w.entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), w.entity, operating]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Quiet Hours Audio', 'operating'), ($2, $3, 'Ledger Lane', 'watch')", [w.a, w.b, w.entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm'), ($3, $4, 'gm'), ($5, $2, 'worker'), ($6, null, 'independent-reviewer'), ($7, null, 'owner'), ($8, $4, 'worker')", [w.gm, w.a, w.gmB, w.b, w.worker, w.reviewer, w.owner, w.workerB]);
	tc = taskControl(tcConfig());
	await tc.sync();
	server = await toolServer({ pool: s.control, authority: null, now: () => new Date().toISOString() as Instant }).listen(0);
	mkdirSync(join(tmp, "bin"));
	cpSync(join(REPO, "packages/runner/fake-cli.ts"), join(tmp, "bin", "fake-cli.ts"));
	for (const b of ["claude", "codex"]) {
		writeFileSync(join(tmp, "bin", b), `#!/bin/sh\nexec "${process.execPath}" "${join(tmp, "bin", "fake-cli.ts")}" "$@"\n`);
		chmodSync(join(tmp, "bin", b), 0o755);
	}
	mkdirSync(join(tmp, "accounts", "claude-a"), { recursive: true });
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
// G-53: a task a role creates cites the key result it serves, of an objective of its own entity and business. A real
// one, through 0025's triggers: the objective is proposed as a draft, given its key result, then approved by the role
// given, else by its owner role, since the triggers check its key results and not its approver. One per entity and
// business and state, made on first use. A draft is left unapproved, and a dropped one is approved, then dropped.
const krs = new Map<string, Promise<string>>();
const keyResult = (entity: string, business: string | null, owner: string, approver = owner, state: "draft" | "active" | "dropped" = "active") => {
	const at = `${entity}/${business ?? "company"}/${state}`;
	if (!krs.has(at)) krs.set(at, (async () => {
		const [objective, kr] = [newId("objective"), newId("key_result")];
		const due = new Date(Date.now() + 30 * 86_400_000).toISOString();
		await s.admin.query("insert into metric (name, description) values ('task_orders', 'orders, for the task tests') on conflict do nothing");
		await s.admin.query("insert into objective (id, business, deadline, entity, level, statement, owner_role) values ($1, $2, $3, $4, $5, 'Reach 40 orders a month', $6)", [objective, business, due, entity, business ? "venture" : "company", owner]);
		await s.admin.query("insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'task_orders', 12, 40, $3)", [kr, objective, due]);
		if (state !== "draft") await s.admin.query("update objective set state = 'active', approved_by = $2, started_at = now() where id = $1", [objective, approver]);
		if (state === "dropped") await s.admin.query("update objective set state = 'dropped', reason = 'The venture changed its offer', decided_at = now() where id = $1", [objective]);
		return kr;
	})());
	return krs.get(at)!;
};
const krOf = (business: string | null, owner: string) => keyResult(w.entity, business, owner);
const events = async (type: string) => (await s.admin.query("select payload from event where type = $1 order by seq", [type])).rows.map((r) => r.payload);
const state = async (type: string, business: string | null) =>
	(await s.admin.query("select s.level, s.runs, s.accepted, s.incident is not null as held, s.level_runs from task_type_state s join task_type t on t.id = s.task_type where t.name = $1 and coalesce(s.business, '') = coalesce($2, '')", [type, business])).rows[0];

// A finished run of a task that attached `body`, written as the runner and the report tool would, without a session.
async function ran(task: string, role: string, kind: string, body: unknown, entity: string | null = w.entity): Promise<string> {
	const run = newId("agent_run");
	await s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [run, task, role, entity]);
	if (body !== undefined) await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, $3, $4, $5)", [run, task, kind, JSON.stringify(body), sha256(JSON.stringify(body))]);
	return run;
}
async function gmTask(business: string, st: string) {
	const o = await tc.open({ creator: null, type: "gm.daily_review", entity: w.entity, business, owner: business === w.a ? w.gm : w.gmB, input: { business, day, state: st }, deadline: deadline(), priority: "P1" });
	assert.ok(o.ok, JSON.stringify(o));
	return o.task;
}
// The PR-12 runner on a fake claude, with one plan account and every tier bound to it.
const binding = (tier: string) => ({ tier, tool: "claude-code", model: `fake-${tier}`, agent_model: `fake-${tier}`, effort: "high", prices: { input_per_mtok_cents: 0, output_per_mtok_cents: 0, checked_on: day }, context_tokens: 200_000, data_classes: ["public", "business_internal"] });
const bindings = () => parseRegistry({ api_key_route: { enabled: false }, bindings: ["small", "fast", "strong", "frontier"].map(binding) });
async function runnerDeps(o: Partial<Deps> = {}): Promise<Deps> {
	const accounts = [{ id: "claude-a", tool: "claude-code" as const, order: 1, home: join(tmp, "accounts", "claude-a") }];
	mkdirSync(join(tmp, "transcripts"), { recursive: true });
	return {
		rolesDir: join(REPO, "roles"),
		thirdPartyRoot: join(tmp, "third"),
		scratch: join(tmp, "work"),
		registry: bindings(),
		accounts,
		policy: { ...operating.plan_usage, p0_reserved_bps: operating.p0_reserved_bps },
		bins: { "claude-code": join(tmp, "bin", "claude"), codex: join(tmp, "bin", "codex") },
		host: { PATH: process.env.PATH, LANG: "C.UTF-8" },
		ledger: await dbLedger(runnerPool, accounts, operating.loop),
		store: localStore(join(tmp, "transcripts")),
		evaluated: async () => ({ ok: true, stage: null }),
		mcp: (run, key) => ({ command: process.execPath, args: [join(REPO, "packages/control/tools/mcp.ts")], env: { OFFICE_CONTROL_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, OFFICE_RUN: run, OFFICE_RUN_KEY: key } }),
		now: () => Date.now(),
		timeoutMs: 20_000,
		...o,
	};
}
async function judged(run: string) {
	const j = await tc.judgeRun(run);
	assert.ok(j.ok, JSON.stringify(j));
	return j;
}

test("Result: the GM daily review runs as a registered task type, is judged, and its acceptance rate shows in the console", async () => {
	const task = await gmTask(w.a, "operating");
	const req = await tc.request(task, { entity: w.entity, policy: `FAKE:${JSON.stringify([{ tool: "query", input: { view: "task" } }, { tool: "report", input: { kind: "venture.daily_report", body: report() } }])}` });
	assert.ok(!("ok" in req), JSON.stringify(req));
	const t = registry.types.get("gm.daily_review")!;
	assert.deepEqual([req.task_type, req.skill, req.identity, req.tier, req.tools, req.maxTurns, req.estimate_bps, req.data_classes], ["gm.daily_review", "gm", "gm", "strong", ["query", "report", "propose_improvement", "submit", "decide", "request_action", "consult"], 20, 20, ["business_internal"]]);
	assert.ok(req.prompt.startsWith(t.playbook.text));
	const o = await runAgent(req, await runnerDeps());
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
	// With the policy in force, which carries loop.ladder, the page states its thresholds, as the console's route does.
	const ladder = ladderOf((await reads(consolePool, w.entity as never).policy()).document);
	assert.match(taskTypesPage(rows, ladder).html, /after 20 runs with at least 95% accepted and no money or data incident\. At L2 and L3 a reviewer checks 10% of results/);
	assert.match(taskTypesPage(rows, ladder).html, /2 of 20 runs, 50% accepted of the 95% needed for L2/);
});

test("Unit: a result that fails its output schema is rejected without a reviewer call", async () => {
	const a = await tc.openAdhoc({ creator: null, entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description: "Answer the reseller's question about bulk pricing", deadline: deadline() });
	assert.ok(a.ok);
	const before = reviews.length;
	const j = await judged(await ran(a.task, w.worker, "adhoc.result", { summary: 42 }));
	assert.deepEqual(j.verdict, { via: "schema", accepted: false, reason: "$.summary is not a string" });
	// A run that attached nothing is rejected the same way.
	const b = await tc.openAdhoc({ creator: null, entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description: "Check one order's shipping label", deadline: deadline() });
	assert.ok(b.ok);
	assert.equal((await judged(await ran(b.task, w.worker, "adhoc.result", undefined))).verdict.via, "schema");
	assert.equal(reviews.length, before);
	const row = (await s.admin.query("select via, accepted, reviewer from task_acceptance where task = $1", [a.task])).rows[0];
	assert.deepEqual(row, { via: "schema", accepted: false, reviewer: null });
	// A conforming adhoc result goes to the reviewer model.
	assert.equal((await judged(await ran(b.task, w.worker, "adhoc.result", { summary: "Label reprinted" }))).verdict.via, "reviewer");
	assert.equal(reviews.length, before + 1);
});

test("Unit: the third repeat of the same adhoc work files an improvement item, once, and each later repeat adds a signal to it", async () => {
	const open = (description: string) => tc.openAdhoc({ creator: null, entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description, deadline: deadline() });
	const got = [];
	for (const d of ["Refund order 1041 after a double charge", "refund order 2210 after a double charge.", "Look up a customer's address", "Refund order 3307 after a double charge", "Refund order 4410 after a double charge", "Refund order 5512 after a double charge"]) got.push(await open(d));
	assert.deepEqual(got.map((g) => g.ok && [g.nth, g.improvement !== null]), [[1, false], [2, false], [1, false], [3, true], [4, false], [5, false]]);
	const items = (await s.admin.query("select id, source, entity, business, evidence, metric from improvement_item where source = 'adhoc_repeat'")).rows;
	assert.equal(items.length, 1);
	const tasks = got.map((g) => (g.ok ? g.task : ""));
	assert.deepEqual(items[0].evidence.tasks, [tasks[0], tasks[1], tasks[3]]);
	assert.deepEqual((await events("improvement.proposed")).filter((e) => e.source === "adhoc_repeat").map((e) => e.item), [items[0].id]);
	// The fourth and fifth repeats are signals of the open item.
	const refs = (await s.admin.query("select ref from improvement_signal where item = $1 order by ref", [items[0].id])).rows.map((r) => r.ref);
	assert.deepEqual(refs, [tasks[0], tasks[1], tasks[3], tasks[4], tasks[5]].sort());
});

test("Unit: a task type reaches L2 only after 20 runs at 95% accepted with no incident, and an incident moves it back one level", async () => {
	const runs = async (n: number, st = "operating") => {
		for (let i = 0; i < n; i++) await judged(await ran(await gmTask(w.a, "operating"), w.gm, "venture.daily_report", report(st)));
	};
	// The Result test left 1 accepted and 1 rejected run at L1.
	await runs(17);
	assert.deepEqual(await state("gm.daily_review", w.a), { level: "L1", runs: 19, accepted: 18, held: false, level_runs: 19 });
	// The 20th run makes 19 of 20 accepted, which is 95%. It cost plan usage.
	const last = await ran(await gmTask(w.a, "operating"), w.gm, "venture.daily_report", report("operating"));
	await usage(last, 7);
	await judged(last);
	assert.deepEqual(await state("gm.daily_review", w.a), { level: "L2", runs: 20, accepted: 19, held: false, level_runs: 0 });
	assert.deepEqual((await events("task_type.promoted")).at(-1), { task_type: "gm.daily_review", business: w.a, from: "L1", to: "L2" });
	const item = (await s.admin.query("select source, business, metric from improvement_item where source = 'ladder_l2'")).rows;
	assert.deepEqual(item, [{ source: "ladder_l2", business: w.a, metric: "loop.l3_run_share_bps" }]);
	// The L2 item's signal is what the agent has spent on the task type here, which code would save.
	const l2 = (
		await s.admin.query(
			"select g.usage_bps::int as signal, st.usage_bps::int as spent from improvement_signal g join improvement_item i on i.id = g.item join task_type_state st on st.task_type = i.task_type and st.entity = i.entity and st.business = i.business where i.source = 'ladder_l2'",
		)
	).rows;
	assert.equal(l2.length, 1);
	assert.ok(l2[0].signal >= 7 && l2[0].signal === l2[0].spent, JSON.stringify(l2));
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
	// gm.daily_review grants submit and decide, through which a GM hires and approves spend, so it starts over in business
	// B though it stands at L2 in A. The unit tests of ladder.ts hold a type that touches neither.
	assert.equal((await judged(await ran(await gmTask(w.b, "watch"), w.gmB, "venture.daily_report", report("watch")))).level, "L1");
	// support.refund reaches L2 in business A, then runs at L1 in business B, where every result goes to the reviewer.
	const refund = async (business: string) => {
		const o = await tc.open({ creator: null, type: "support.refund", entity: w.entity, business, owner: workerOf(business), input: { business, customer_email: "a@example.com" }, deadline: deadline() });
		assert.ok(o.ok, JSON.stringify(o));
		return judged(await ran(o.task, workerOf(business), "refund.draft", { amount_cents: 500 }));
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
	const a = await tc.openAdhoc({ creator: null, entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description: "Tidy the FAQ page", deadline: deadline() });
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

test("G-34: a task whose only judgment rejected its result is not done, and no task is inserted as done", async () => {
	const task = await noteTask(w.a);
	assert.deepEqual((await judged(await ran(task, w.worker, "note.result", { summary: 42 }))).verdict, { via: "schema", accepted: false, reason: "$.summary is not a string" });
	assert.deepEqual((await s.admin.query("select accepted from task_acceptance where task = $1", [task])).rows, [{ accepted: false }]);
	await assert.rejects(s.control.query("update task set state = 'done' where id = $1", [task]), /done needs an accepted result/);
	await assert.rejects(
		s.control.query("insert into task (id, business, task_type, owner_role, deadline, state) select $1, business, task_type, owner_role, deadline, 'done' from task where id = $2", [newId("task"), task]),
		/done needs an accepted result/,
	);
});

test("PR-15a: a rejected result, a person's rejection and an incident each file one open improvement item for the task type and business, and a repeat adds a signal", async () => {
	const item = async (key: string) =>
		(
			await s.admin.query(
				"select i.source, i.metric, t.name as task_type, array(select g.ref from improvement_signal g where g.item = i.id order by g.ref) as refs, (select coalesce(sum(g.usage_bps), 0)::int from improvement_signal g where g.item = i.id) as usage from improvement_item i left join task_type t on t.id = i.task_type where i.source_key = $1",
				[key],
			)
		).rows;
	const rejected = `rejected/support.note/${w.b}`;
	const before: string[] = (await item(rejected))[0]?.refs ?? [];
	const spent: number = (await item(rejected))[0]?.usage ?? 0;
	const runs: string[] = [];
	for (const n of [1, 2]) {
		const run = await ran(await noteTask(w.b), w.workerB, "note.result", { summary: n });
		await usage(run, 5 * n);
		const v = (await judged(run)).verdict;
		assert.ok("accepted" in v && v.accepted === false);
		runs.push(run);
	}
	const got = await item(rejected);
	assert.deepEqual(
		got.map((r) => [r.source, r.metric, r.task_type]),
		[["rejected_result", "loop.rejected_results", "support.note"]],
	);
	assert.deepEqual(got[0].refs, [...before, ...runs].sort());
	// Each rejected run's signal is what that run cost.
	assert.equal(got[0].usage, spent + 15);
	// A person's rejection is an owner correction of the work: one item for its task type and business.
	const counsel = await role(null, "counsel");
	const o = await tc.open({ creator: null, type: "support.signoff", entity: w.entity, business: w.b, owner: w.workerB, input: { business: w.b }, deadline: deadline(), priority: "P1" });
	assert.ok(o.ok, JSON.stringify(o));
	// The task's two runs cost plan usage: the rejection's signal carries their sum.
	for (const bps of [12, 30]) await usage(await ran(o.task, w.workerB, "note.result", undefined), bps);
	assert.equal(refusal(await tc.acceptByPerson({ task: o.task, by: counsel, accepted: false, reason: "the totals are wrong" })), "ok");
	assert.deepEqual((await item(`rejected/support.signoff/${w.b}`)).map((r) => [r.source, r.refs, r.usage]), [["rejected_result", [o.task], 42]]);
	// A money incident.
	await tc.ladder({ task_type: "support.note", entity: w.entity, business: w.b }, { kind: "incident", class: "money", ref: "inc-note-b" }, null);
	assert.deepEqual((await item(`incident/support.note/${w.b}`)).map((r) => [r.source, r.metric, r.refs]), [["incident", "loop.task_type_incidents", ["inc-note-b"]]]);
});

test("registry load at control: task-types/ loads, and a developer task type without /pstack:poteto-mode does not", () => {
	assert.deepEqual([...loadTaskTypes().types.keys()], [
		"ceo.capital_review",
		"ceo.inbox",
		"ceo.review_manager",
		"compliance.contact_change",
		"compliance.contact_confirmation",
		"compliance.export_sanctions",
		"compliance.inbox",
		"compliance.international",
		"compliance.us_law",
		"controller.board_vote",
		"controller.inbox",
		"controller.monthly_close",
		"controller.suspense",
		"controller.unexplained_effect",
		"designer.inbox",
		"developer.fix_s1_ticket",
		"developer.fix_ticket",
		"developer.release",
		"director.inbox",
		"director.review_manager",
		"gm.daily_review",
		"gm.inbox",
		"gm.launch_plan",
		"gm.launch_tests",
		"gm.library_update",
		"gm.release_approval",
		"gm.wind_down_notice",
		"mail.inbound",
		"platform.board_vote",
		"platform.inbox",
		"platform.self_hosted_upgrade",
		"procurement.subscription_review",
		"qa.inbox",
		"qa.release_check",
		"qa.review_fix",
		"qa.triage_ticket",
		"qa.verify_ticket",
		"research.evidence_pack",
		"research.idea_card",
		"research.inbox",
		"research.model_record",
		"research.pattern_card",
		"research.simulation_report",
		"research.weekly_review",
		"reviewer.acceptance",
		"reviewer.board_vote",
		"reviewer.inbox",
		"reviewer.monthly_scoring",
		"venture.fulfill_order",
	]);
	const dir = join(tmp, "bad-types");
	cpSync(join(REPO, "task-types"), dir, { recursive: true });
	mkdirSync(join(dir, "developer"), { recursive: true });
	writeFileSync(join(dir, "developer", "fix.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "gm", "daily_review.json"), "utf8")), name: "developer.fix", role: "worker", skill: "developer", sandbox: true, opens_with: null, eval_set: "gm/daily_review.eval.json", playbook: "gm/daily_review.md" }));
	assert.throws(() => loadTaskTypes(dir), (e: Error) => e instanceof BadRegistry && /developer\.fix: a development task type opens with \/pstack:poteto-mode/.test(e.message));
	// Every identity a skill in roles/ runs as is an agent's, so a person's acceptance names none of them.
	const gm = join(dir, "gm", "daily_review.json");
	writeFileSync(gm, JSON.stringify({ ...JSON.parse(readFileSync(gm, "utf8")), acceptance: { kind: "person", role: "independent-reviewer" } }));
	assert.throws(() => loadTaskTypes(dir), (e: Error) => e instanceof BadRegistry && /gm\.daily_review: acceptance\.role independent-reviewer is an agent identity/.test(e.message));
});

// Fix round 1: the verifier's probes, as tests.
async function noteTask(business: string) {
	const o = await tc.open({ creator: null, type: "support.note", entity: w.entity, business, owner: workerOf(business), input: { business }, deadline: deadline(), priority: "P1" });
	assert.ok(o.ok, JSON.stringify(o));
	return o.task;
}
const noteRun = async (business: string, body: unknown = { summary: "ok" }) => ran(await noteTask(business), workerOf(business), "note.result", body);
const refusal = (j: { ok: boolean; reason?: string }) => (j.ok ? "ok" : j.reason);
// Whether a statement is still waiting, on a lock, after `ms`.
const waits = (p: Promise<unknown>, ms = 300) => Promise.race([p.then(() => "settled", () => "settled"), new Promise((r) => setTimeout(() => r("waiting"), ms))]);
// A control pool that runs hooks[n] before its nth explicit connect(): each transaction of judgeRun takes one, so a
// hook lands between its level read and its write.
function racing(hooks: Record<number, () => Promise<unknown>>): pg.Pool {
	let n = 0;
	return new Proxy(s.control, {
		get(target, prop) {
			if (prop === "connect")
				return async (...args: unknown[]) => {
					if (!args.length) await hooks[++n]?.();
					return (target.connect as (...a: unknown[]) => unknown).apply(target, args);
				};
			const v = Reflect.get(target, prop, target);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}

test("a level change between judgeRun's read and its write is never recorded: control judges again at the rung's level, once (probe PA5)", async () => {
	await judged(await noteRun(w.b));
	const scope = { task_type: "support.note", entity: w.entity, business: w.b };
	const toL2 = () => s.admin.query("update task_type_state set level = 'L2', level_runs = 0, level_accepted = 0 where task_type = (select id from task_type where name = 'support.note') and business = $1", [w.b]);
	const incident = (ref: string) => () => tc.ladder(scope, { kind: "incident", class: "data", ref }, null);
	const raced = (hooks: Record<number, () => Promise<unknown>>) => taskControl({ ...tcConfig(), pool: racing(hooks), draw: () => 9999 });
	await toL2();
	// The incident lands after the read at L2: the unsampled verdict is dropped and the run is judged again at L1.
	let before = reviews.length;
	const run = await noteRun(w.b);
	const j = await raced({ 2: incident("inc-race") }).judgeRun(run);
	assert.ok(j.ok, JSON.stringify(j));
	assert.deepEqual([j.verdict.via, j.level, reviews.length - before], ["reviewer", "L1", 1]);
	assert.deepEqual((await s.admin.query("select via, level from task_acceptance where run = $1", [run])).rows, [{ via: "reviewer", level: "L1" }]);
	// The level changes during the second judgment too: control records nothing and says why.
	await tc.ladder(scope, { kind: "incident_reviewed", ref: "inc-race" }, w.reviewer);
	await toL2();
	before = reviews.length;
	const run2 = await noteRun(w.b);
	const k = await raced({ 2: incident("inc-race-2"), 4: toL2 }).judgeRun(run2);
	assert.equal(refusal(k), "level_changed");
	assert.equal(reviews.length - before, 1);
	assert.equal((await s.admin.query("select from task_acceptance where run = $1", [run2])).rowCount, 0);
});

test("two judgeRun calls for one run record one verdict, and the one that loses the insert returns it (probe PA6)", async () => {
	await judged(await noteRun(w.a));
	const runs = async () => (await state("support.note", w.a)).runs;
	const counted = await runs();
	const run = await noteRun(w.a);
	// A draw of 0 sends both calls to the reviewer, whose pause lets both pass the recorded-verdict check before either
	// records, so one of them loses the insert.
	const both = taskControl({ ...tcConfig(), draw: () => 0 });
	const asked = reviews.length;
	pause = 50;
	try {
		const [x, y] = await Promise.all([both.judgeRun(run), both.judgeRun(run)]);
		assert.ok(x.ok && y.ok, JSON.stringify([x, y]));
		assert.deepEqual(x.verdict, y.verdict);
	} finally {
		pause = 0;
	}
	// Each call asked the reviewer once; the loser judged nothing again.
	assert.equal(reviews.length - asked, 2);
	assert.equal((await s.admin.query("select from task_acceptance where run = $1", [run])).rowCount, 1);
	assert.equal((await runs()) - counted, 1);
});

test("a reviewer given by name is refused by name, not by a database error (probe PA1b)", async () => {
	const run = await noteRun(w.a);
	verdictOf = () => ({ accepted: true, reviewer: "independent-reviewer" });
	try {
		// A draw of 0 is always in the sample, at any level.
		assert.equal(refusal(await taskControl({ ...tcConfig(), draw: () => 0 }).judgeRun(run)), "unknown_reviewer");
	} finally {
		verdictOf = () => ({ accepted: true });
	}
	assert.equal((await s.admin.query("select from task_acceptance where run = $1", [run])).rowCount, 0);
});

test("adhoc never steps the ladder or files the L2 item, and every adhoc result is reviewed (probe PL5)", async () => {
	const before = reviews.length;
	for (const word of "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform".split(" ")) {
		const a = await tc.openAdhoc({ creator: null, entity: w.entity, business: w.b, owner: w.workerB, identity: "worker", skill: "support", description: `Sort the ${word} folder`, deadline: deadline() });
		assert.ok(a.ok, JSON.stringify(a));
		assert.equal((await judged(await ran(a.task, w.workerB, "adhoc.result", { summary: "sorted" }))).verdict.via, "reviewer");
	}
	assert.equal(reviews.length - before, 21);
	assert.deepEqual(await state("adhoc", w.b), { level: "L1", runs: 21, accepted: 21, held: false, level_runs: 0 });
	assert.equal((await s.admin.query("select from improvement_item i join task_type t on t.id = i.task_type where t.name = 'adhoc' and i.source = 'ladder_l2'")).rowCount, 0);
	// The console shows adhoc with its rate and no level.
	const html = taskTypesPage((await reads(consolePool, w.entity as never).taskTypes()).filter((r) => r.taskType === "adhoc")).html;
	assert.match(html, /<td class="level"><span class="pill">none<\/span>/);
	assert.doesNotMatch(html, /level-l\d/);
});

test("only a reviewer who is not a claimant, reviewing the incident that holds the task type, releases it (probe PL3)", async () => {
	const scope = { task_type: "support.note", entity: w.entity, business: w.a };
	await tc.ladder(scope, { kind: "incident", class: "money", ref: "inc-real" }, null);
	const review = (ref: string, by: string | null) => tc.ladder(scope, { kind: "incident_reviewed", ref }, by);
	assert.equal(refusal(await review("inc-unrelated", w.reviewer)), "wrong_incident");
	assert.equal(refusal(await review("inc-real", null)), "no_reviewer");
	assert.equal(refusal(await review("inc-real", "independent-reviewer")), "unknown_reviewer");
	assert.equal(refusal(await review("inc-real", w.worker)), "self_review");
	assert.equal((await state("support.note", w.a)).held, true);
	assert.equal(refusal(await review("inc-real", w.reviewer)), "ok");
	assert.equal((await state("support.note", w.a)).held, false);
	assert.deepEqual((await events("task_type.incident_reviewed")).at(-1), { task_type: "support.note", business: w.a, incident: "inc-real" });
});

test("judgeRun scopes a run by its task's entity, and refuses a run recorded under another entity or none (probe PC2)", async () => {
	const other = newId("legal_entity");
	await s.admin.query("insert into entity values ($1, 'Other LLC')", [other]);
	const task = await noteTask(w.a);
	assert.equal(refusal(await tc.judgeRun(await ran(task, w.worker, "note.result", { summary: "x" }, other))), "entity_mismatch");
	assert.equal(refusal(await tc.judgeRun(await ran(task, w.worker, "note.result", { summary: "x" }, null))), "run_without_entity");
	assert.equal((await s.admin.query("select from task_type_state where entity = $1", [other])).rowCount, 0);
});

test("an acceptance row names a run of its own task (probe PA2)", async () => {
	const [x, y] = [await noteTask(w.a), await noteTask(w.a)];
	const run = await ran(x, w.worker, "note.result", { summary: "x" });
	await assert.rejects(
		s.control.query("insert into task_acceptance (run, task, task_type, claimant, via, accepted, reviewer, level, usage_bps) select $1, $2, task_type, $3, 'reviewer', true, $4, 'L1', 0 from task where id = $2", [run, y, w.worker, w.reviewer]),
		/foreign key/,
	);
	await assert.rejects(s.control.query("update task set state = 'done' where id = $1", [y]), /done needs an accepted result/);
});

test("adhoc work described by punctuation alone is refused", async () => {
	const a = await tc.openAdhoc({ creator: null, entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description: "!!! ???", deadline: deadline() });
	assert.equal(refusal(a), "bad_input");
});

test("a task of a type outside the registry reaches done on the owner's recorded acceptance, never its owner role's own", async () => {
	// The mail connector opens tasks of types the registry does not hold (packages/connectors/m365-mail/store.ts).
	const tty = newId("task_type");
	const task = newId("task");
	await s.admin.query("insert into task_type values ($1, 'mail.draft_left', 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, w.a, tty, w.gm]);
	const accept = (by: string) => tc.acceptByPerson({ task, by, accepted: true, reason: null });
	assert.equal(refusal(await accept(w.gm)), "self_review");
	assert.equal(refusal(await accept(w.worker)), "wrong_person");
	await assert.rejects(s.control.query("update task set state = 'done' where id = $1", [task]), /done needs an accepted result/);
	assert.equal(refusal(await accept(w.owner)), "ok");
	await s.control.query("update task set state = 'done' where id = $1", [task]);
	assert.deepEqual((await events("task.judged")).at(-1), { task, task_type: "mail.draft_left", via: "person", accepted: true, by: w.owner });
	// A registered task type that a reviewer accepts is never closed by a person.
	assert.equal(refusal(await tc.acceptByPerson({ task: await noteTask(w.a), by: w.owner, accepted: true, reason: null })), "not_person_accepted");
});

// Fix round 2: the re-verifier's findings, as tests.
// The plan usage a run cost, on an account of the tests' own.
async function usage(run: string, used_bps: number) {
	await s.admin.query("insert into plan_account (id, tool, route_order) select 'usage-a', 'claude-code', coalesce(max(route_order), 0) + 1 from plan_account on conflict (id) do nothing");
	await s.admin.query("insert into plan_usage (run, account, priority, estimate_bps, used_bps) values ($1, 'usage-a', 'P1', $2, $2)", [run, used_bps]);
}
async function role(business: string | null, name: string) {
	const id = newId("role");
	await s.admin.query("insert into role values ($1, $2, $3)", [id, business, name]);
	return id;
}
// A director's staffing pool on a route of its own, holding the ventures given, as the CEO sets it (06's staffing
// allowances): the pool's row, and each venture's row naming the pool. moveTo moves a venture to another pool.
async function pooled(director: string, ...ventures: string[]) {
	const [route, ceo] = [`pool-${director.slice(-8).toLowerCase()}`, await role(null, "ceo")];
	await s.admin.query("insert into plan_account (id, tool, route_order) select $1, 'claude-code', coalesce(max(route_order), 0) + 1 from plan_account", [route]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, director, amount_bps, set_by, set_at) values ($1, $2, 'director', $3, 0, $4, now())", [w.entity, route, director, ceo]);
	for (const v of ventures) await s.admin.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, $4, 0, $5, now())", [w.entity, route, v, director, ceo]);
}
const moveTo = async (director: string, venture: string) =>
	s.admin.query("update staffing_allowance set pool = $1, set_by = $3 where business = $2 and holder = 'venture'", [director, venture, await role(null, "ceo")]);
// A business's daily review recorded missed on `day` in the zone `tz`, at the time and deadline the loop plans for it
// (G-33): local midnight, the first instant of G-33's day.
function missedOn(business: string, day: string, tz = "UTC") {
	const [run] = plan(cycleNamed("venture.daily_review")!, tz, zoned(day, "00:00", tz), zoned(addDays(day, 1), "00:00", tz), [business]);
	return s.admin.query("insert into cycle_run (id, loop, planned_at, entity, business, deadline, state, reason, recorded_at) values ($1, 'venture.daily_review', $2, $3, $4, $5, 'missed', 'output_invalid', now())", [newId("cycle_run"), new Date(run!.planned), w.entity, business, new Date(run!.deadline)]);
}

test("a person accepts a task of a type whose file names that person, and no one else does (plants P1 to P3)", async () => {
	const [counsel, counselB, ownerB] = [await role(null, "counsel"), await role(w.b, "counsel"), await role(w.b, "owner")];
	const o = await tc.open({ creator: null, type: "support.signoff", entity: w.entity, business: w.a, owner: w.worker, input: { business: w.a }, deadline: deadline(), priority: "P1" });
	assert.ok(o.ok, JSON.stringify(o));
	const accept = (by: string) => tc.acceptByPerson({ task: o.task, by, accepted: true, reason: null });
	// The file's person is counsel: the owner, and counsel of another business, are refused.
	assert.equal(refusal(await accept(w.owner)), "wrong_person");
	assert.equal(refusal(await accept(counselB)), "wrong_person");
	assert.equal(refusal(await accept(w.worker)), "self_review");
	await assert.rejects(s.control.query("update task set state = 'done' where id = $1", [o.task]), /done needs an accepted result/);
	assert.equal(refusal(await accept(counsel)), "ok");
	await s.control.query("update task set state = 'done' where id = $1", [o.task]);
	// The claimant that person's row records, with no run of the type, still may not review its incident.
	const scope = { task_type: "support.signoff", entity: w.entity, business: w.a };
	await tc.ladder(scope, { kind: "incident", class: "data", ref: "inc-signoff" }, null);
	assert.equal(refusal(await tc.ladder(scope, { kind: "incident_reviewed", ref: "inc-signoff" }, w.worker)), "self_review");
	// A task of a type outside the registry: the owner of another business is refused.
	const tty = newId("task_type");
	const mail = newId("task");
	await s.admin.query("insert into task_type values ($1, 'fixture.outside_registry', 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [mail, w.a, tty, w.gm]);
	assert.equal(refusal(await tc.acceptByPerson({ task: mail, by: ownerB, accepted: true, reason: null })), "wrong_person");
	// An adhoc task is never accepted by a person: a reviewer model accepts every adhoc result.
	const a = await tc.openAdhoc({ creator: null, entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description: "Write the signoff checklist", deadline: deadline() });
	assert.ok(a.ok);
	assert.equal(refusal(await tc.acceptByPerson({ task: a.task, by: w.owner, accepted: true, reason: null })), "not_person_accepted");
});

test("a role with any run of the task type, judged or not, finished or not, may not review its incident (probe Q7)", async () => {
	const scope = { task_type: "support.note", entity: w.entity, business: w.b };
	const lurker = await role(w.b, "worker");
	await ran(await noteTask(w.b), lurker, "note.result", { summary: "never judged" });
	await tc.ladder(scope, { kind: "incident", class: "data", ref: "inc-q7" }, null);
	assert.equal(refusal(await tc.ladder(scope, { kind: "incident_reviewed", ref: "inc-q7" }, lurker)), "self_review");
	// A run still going counts too (plant S1a).
	const [running, open] = [await role(w.b, "worker"), newId("agent_run")];
	await s.admin.query("insert into agent_run (id, task, role, entity) values ($1, $2, $3, $4)", [open, await noteTask(w.b), running, w.entity]);
	assert.equal(refusal(await tc.ladder(scope, { kind: "incident_reviewed", ref: "inc-q7" }, running)), "self_review");
	await s.admin.query("update agent_run set finished_at = now() where id = $1", [open]);
	assert.equal((await state("support.note", w.b)).held, true);
	assert.equal(refusal(await tc.ladder(scope, { kind: "incident_reviewed", ref: "inc-q7" }, w.reviewer)), "ok");
});

test("open, openAdhoc and ladder refuse a business of another entity and write nothing (probes E4 to E6)", async () => {
	const [e2, x2] = [newId("legal_entity"), newId("business")];
	await s.admin.query("insert into entity values ($1, 'Second LLC')", [e2]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), e2, operating]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Other Entity Shop', 'operating')", [x2, e2]);
	const rows = async () => (await s.admin.query("select (select count(*) from task) as tasks, (select count(*) from event) as events, (select count(*) from adhoc_work) as adhoc, (select count(*) from task_type_state) as states")).rows[0];
	const before = await rows();
	assert.equal(refusal(await tc.open({ creator: null, type: "support.note", entity: w.entity, business: x2, owner: w.worker, input: { business: x2 }, deadline: deadline(), priority: "P1" })), "entity_mismatch");
	assert.equal(refusal(await tc.openAdhoc({ creator: null, entity: w.entity, business: x2, owner: w.worker, identity: "worker", skill: "support", description: "Sort another entity's inbox", deadline: deadline() })), "entity_mismatch");
	assert.equal(refusal(await tc.ladder({ task_type: "support.note", entity: w.entity, business: x2 }, { kind: "incident", class: "money", ref: "inc-e6" }, null)), "entity_mismatch");
	assert.equal(refusal(await tc.ladder({ task_type: "support.note", entity: w.entity, business: newId("business") }, { kind: "incident", class: "money", ref: "inc-e7" }, null)), "unknown_business");
	assert.deepEqual(await rows(), before);
	assert.ok(!(await reads(consolePool, w.entity as never).taskTypes()).some((r) => r.businessName === "Other Entity Shop"));
	// Its own entity opens it.
	assert.ok((await tc.open({ creator: null, type: "support.note", entity: e2, business: x2, owner: await role(x2, "worker"), input: { business: x2 }, deadline: deadline(), priority: "P1" })).ok);
});

test("an acceptance row names its task's own type, and a row that is not a person's names a run (nit N2, plant F2)", async () => {
	const task = await noteTask(w.a);
	const run = await ran(task, w.worker, "note.result", { summary: "x" });
	await assert.rejects(
		s.control.query("insert into task_acceptance (run, task, task_type, claimant, via, accepted, reviewer, level, usage_bps) select $1, $2, id, $3, 'reviewer', true, $4, 'L1', 0 from task_type where name = 'gm.daily_review'", [run, task, w.worker, w.reviewer]),
		/foreign key/,
	);
	await assert.rejects(s.control.query("insert into task_acceptance (task, task_type, claimant, via, accepted, level, usage_bps) select $1, task_type, $2, 'check', true, 'L1', 0 from task where id = $1", [task, w.worker]), /task_acceptance_check/);
	await assert.rejects(s.control.query("update task set state = 'done' where id = $1", [task]), /done needs an accepted result/);
});

test("G-36: an edited schema, playbook or evaluation set changes the evaluation key, so the edited task type finds no passing record", async () => {
	const dir = join(tmp, "g36-types");
	cpSync(join(tmp, "task-types"), dir, { recursive: true });
	const strong = bindings().bindings.find((b) => b.tier === "strong")!;
	// A new task each time: a task whose run waits for its verdict is due no run (L70).
	const requestOf = async () => {
		const req = await taskControl({ ...tcConfig(), registry: loadTaskTypes(dir) }).request(await gmTask(w.a, "operating"), { entity: w.entity, policy: `FAKE:${JSON.stringify([{ print: "x" }])}` });
		assert.ok(!("ok" in req), JSON.stringify(req));
		return req;
	};
	const keyOf = async () => evaluationKey(join(REPO, "roles"), await requestOf(), strong);
	const was = await keyOf();
	for (const stage of ["replay", "shadow", "canary"]) await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'gm.daily_review', $2, $3, true, now())", [newId("evaluation"), was, stage]);
	const evaluated = await runnerDeps({ evaluated: byRecords(runnerPool, operating.loop) });
	const first = await runAgent(await requestOf(), evaluated);
	assert.equal(first.kind, "finished", JSON.stringify(first));
	// The output schema: a report may list one exception fewer.
	const file = join(dir, "gm", "daily_review.json");
	const def = JSON.parse(readFileSync(file, "utf8"));
	def.output.schema.properties.exceptions.maxItems = 49;
	writeFileSync(file, `${JSON.stringify(def, null, "\t")}\n`);
	const schema = await keyOf();
	assert.notEqual(schema, was, "the key stays the same when the output schema changes");
	const r = await runAgent(await requestOf(), evaluated);
	assert.deepEqual([r.kind, (r as { reason: string }).reason], ["refused", "no_evaluation"]);
	writeFileSync(join(dir, "gm", "daily_review.md"), `${readFileSync(join(dir, "gm", "daily_review.md"), "utf8")}\n- An edited step.\n`);
	const playbook = await keyOf();
	assert.notEqual(playbook, schema, "the key stays the same when the playbook changes");
	const evals = join(dir, "gm", "daily_review.eval.json");
	writeFileSync(evals, JSON.stringify({ ...JSON.parse(readFileSync(evals, "utf8")), pass_bps: 9000 }));
	assert.notEqual(await keyOf(), playbook, "the key stays the same when the evaluation set changes");
});

// Fix round 3: the second re-verifier's findings, as tests.
const counts = async () => (await s.admin.query("select (select count(*) from task) as tasks, (select count(*) from event) as events, (select count(*) from adhoc_work) as adhoc, (select count(*) from task_type_state) as states, (select count(*) from agent_run) as runs, (select count(*) from evaluation) as evaluations")).rows[0];

test("request() builds a run under its task's own entity, and refuses a caller of another entity (probes R1 and R1b)", async () => {
	const [e3, x3] = [newId("legal_entity"), newId("business")];
	await s.admin.query("insert into entity values ($1, 'Third LLC')", [e3]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), e3, operating]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Third Entity Shop', 'operating')", [x3, e3]);
	const asked = async (task: string, entity: string) => {
		const r = await tc.request(task, { entity, policy: "b" });
		return "ok" in r ? r.reason : `entity ${r.entity}`;
	};
	// A task of another entity's business.
	const theirs = await tc.open({ creator: null, type: "support.note", entity: e3, business: x3, owner: await role(x3, "worker"), input: { business: x3 }, deadline: deadline(), priority: "P1" });
	assert.ok(theirs.ok, JSON.stringify(theirs));
	assert.equal(await asked(theirs.task, w.entity), "entity_mismatch");
	assert.equal(await asked(theirs.task, e3), `entity ${e3}`);
	// An entity-wide task, whose entity is the one that opened it.
	const wide = await tc.open({ creator: null, type: "support.note", entity: w.entity, business: null, owner: await role(null, "controller"), input: { business: "none" }, deadline: deadline(), priority: "P1" });
	assert.ok(wide.ok, JSON.stringify(wide));
	assert.equal(await asked(wide.task, e3), "entity_mismatch");
	assert.equal(await asked(wide.task, w.entity), `entity ${w.entity}`);
	// A task with neither a business nor a task.created event belongs to no entity.
	const orphan = newId("task");
	await s.admin.query("insert into task (id, task_type, owner_role, deadline) select $1, id, $2, now() + interval '1 day' from task_type where name = 'support.note'", [orphan, w.worker]);
	assert.equal(await asked(orphan, w.entity), "no_entity");
});

test("request() refuses a task with no priority class, and open() refuses a parent of another entity (plants M8 and M10)", async () => {
	const t = await tc.open({ creator: null, type: "support.note", entity: w.entity, business: w.a, owner: w.worker, input: { business: w.a }, deadline: deadline(), priority: "P1" });
	assert.ok(t.ok, JSON.stringify(t));
	await s.admin.query("update task set priority = null where id = $1", [t.task]);
	const r = await tc.request(t.task, { entity: w.entity, policy: "b" });
	assert.equal("ok" in r ? r.reason : "built", "no_priority");
	const e3 = newId("legal_entity");
	await s.admin.query("insert into entity values ($1, 'Fourth LLC')", [e3]);
	// The owner is a role over no business, so only the parent's entity refuses it (SF2's role check passes it).
	const ceo = newId("role");
	await s.admin.query("insert into role values ($1, null, 'ceo')", [ceo]);
	const child = await tc.open({ creator: null, type: "support.note", entity: e3, business: null, parent: t.task, owner: ceo, input: { business: "none" }, deadline: deadline(), priority: "P1" });
	assert.deepEqual(child.ok ? "opened" : [child.reason, child.message], ["entity_mismatch", `task ${t.task} belongs to ${w.entity}, not ${e3}`]);
});

test("runAgent and evaluate() refuse a task-type hash that is missing or not a string of 64 lower-case hex digits, before any row is written (probes K1 to K3)", async () => {
	const req = await tc.request(await gmTask(w.a, "operating"), { entity: w.entity, policy: `FAKE:${JSON.stringify([{ print: "x" }])}` });
	assert.ok(!("ok" in req), JSON.stringify(req));
	const deps = await runnerDeps();
	let recorded = 0;
	const evaluation = (requests: (typeof req)[]) => evaluate({ stage: "replay", tool: "claude-code", cases: requests.map((request, i) => ({ name: `case ${i}`, request })), pass_bps: 10_000, deps, accept: async () => true, record: async () => void recorded++ });
	const before = await counts();
	// The registry's own hash, padded, broken by a line, lengthened, or carried in a type other than a string, is no hash.
	const h = req.task_type_sha256;
	for (const bad of [undefined, "", "not-a-hash", "A".repeat(64), "0".repeat(63), " " + h, h + "\n", "0".repeat(65), [h], new String(h)]) {
		const r = { ...req, task_type_sha256: bad as unknown as string };
		const o = await runAgent(r, deps);
		assert.deepEqual([o.kind, (o as { reason?: string }).reason], ["refused", "no_task_type_hash"], `runAgent with ${JSON.stringify(bad)}`);
		await assert.rejects(evaluation([r]), /no_task_type_hash/, `evaluate with ${JSON.stringify(bad)}`);
	}
	assert.equal(recorded, 0);
	assert.deepEqual(await counts(), before);
	// The cases of one evaluation set share one version of the task type's files, and the refusal says so.
	await assert.rejects(evaluation([req, { ...req, task_type_sha256: "1".repeat(64) }]), /task-type content hash/);
});

test("adhoc has no evaluation set, so the runner refuses every adhoc run with no_evaluation (G-36, SF3)", async () => {
	const a = await tc.openAdhoc({ creator: null, entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description: "Check the adhoc evaluation path", deadline: deadline() });
	assert.ok(a.ok, JSON.stringify(a));
	const req = await tc.request(a.task, { entity: w.entity, policy: `FAKE:${JSON.stringify([{ print: "x" }])}` });
	assert.ok(!("ok" in req), JSON.stringify(req));
	assert.deepEqual(registry.adhoc.type({ role: "worker", skill: "support" }).eval_set.cases, []);
	const before = await counts();
	const r = await runAgent(req, await runnerDeps({ evaluated: byRecords(runnerPool, operating.loop) }));
	assert.deepEqual([r.kind, (r as { reason: string }).reason], ["refused", "no_evaluation"]);
	assert.deepEqual(await counts(), before);
});

test("open, openAdhoc and ladder refuse an entity that does not exist, and write nothing (probes O1 and L1)", async () => {
	const ghost = newId("legal_entity");
	const before = await counts();
	assert.equal(refusal(await tc.open({ creator: null, type: "support.note", entity: ghost, business: null, owner: w.worker, input: { business: "none" }, deadline: deadline(), priority: "P1" })), "unknown_entity");
	assert.equal(refusal(await tc.openAdhoc({ creator: null, entity: ghost, business: null, owner: w.worker, identity: "worker", skill: "support", description: "Sort a missing entity's inbox", deadline: deadline() })), "unknown_entity");
	assert.equal(refusal(await tc.ladder({ task_type: "support.note", entity: ghost, business: null }, { kind: "incident", class: "money", ref: "inc-ghost" }, null)), "unknown_entity");
	assert.deepEqual(await counts(), before);
});

// Build plan PR-12b's Unit item on fan-out caps (docs/spec/14-operating-loop.md#scheduling-and-usage): the database
// enforces loop.fan_out, so a direct insert cannot bypass it, and control sends the refused work to the supervisor.
test("a task's sixth child task is refused and goes to its supervisor, and a tree stops at three levels (PR-12b Unit)", async () => {
	const note = (parent: string | null, owner = w.worker) => tc.open({ creator: null, type: "support.note", entity: w.entity, business: w.a, owner, input: { business: w.a }, deadline: deadline(), priority: "P2", ...(parent ? { parent } : {}) });
	const children = async (parent: string) => Number((await s.admin.query("select count(*) as n from task where parent = $1", [parent])).rows[0].n);
	const root = await note(null, w.gm);
	assert.ok(root.ok);
	const kids: string[] = [];
	for (let i = 0; i < operating.loop.fan_out.children_per_task; i++) {
		const k = await note(root.task);
		assert.ok(k.ok, JSON.stringify(k));
		kids.push(k.task);
	}
	const sixth = await note(root.task);
	assert.equal(refusal(sixth), "fan_out_cap");
	assert.equal(await children(root.task), 5);
	// The GM of a business with no director answers to the CEO.
	assert.deepEqual((await events("task.capped")).at(-1), { parent: root.task, cap: "children_per_task", role: w.gm, task_type:"support.note", owner: w.worker, to: { title: "ceo", business: w.a } });
	// A direct insert as control is refused the same way.
	await assert.rejects(
		s.control.query("insert into task (id, business, task_type, owner_role, deadline, priority, parent) select $1, business, task_type, owner_role, deadline, 'P2', $2 from task where id = $2", [newId("task"), root.task]),
		/fan_out_cap children_per_task/,
	);
	// Level 3 is the last: a worker's grandchild of the root opens, and its own child goes to the worker's GM.
	const grand = await note(kids[0]!);
	assert.ok(grand.ok);
	assert.equal(refusal(await note(grand.task)), "fan_out_cap");
	assert.deepEqual((await events("task.capped")).at(-1), { parent: grand.task, cap: "tree_depth", role: w.worker, task_type:"support.note", owner: w.worker, to: { title: "gm", business: w.a } });
	assert.equal((await events("task.capped")).length, 2, "one task.capped per refusal");
	// Two children racing for the last place (S3): T1 inserts the fifth and holds its transaction open, so open()'s
	// insert must wait on the parent's lock, and once T1 commits it is refused. Without the lock both would land.
	const other = await note(null, w.gm);
	assert.ok(other.ok);
	for (let i = 0; i < 4; i++) assert.ok((await note(other.task)).ok);
	const t1 = await s.control.connect();
	const waiting = new pg.Pool({ connectionString: as("office_control"), options: "-c lock_timeout=10000", max: 2 });
	try {
		await t1.query("begin");
		await t1.query("insert into task (id, business, task_type, owner_role, deadline, priority, parent) select $1, business, task_type, owner_role, deadline, 'P2', $2 from task where id = $2", [newId("task"), other.task]);
		const second = taskControl({ ...tcConfig(), pool: waiting }).open({ creator: null, type: "support.note", entity: w.entity, business: w.a, owner: w.worker, input: { business: w.a }, deadline: deadline(), priority: "P2", parent: other.task });
		const early = await Promise.race([second.then(() => "settled"), new Promise((r) => setTimeout(() => r("waiting"), 300))]);
		assert.equal(early, "waiting", "the sixth child did not wait for the fifth's transaction");
		await t1.query("commit");
		assert.equal(refusal(await second), "fan_out_cap");
	} finally {
		await t1.query("rollback").catch(() => {});
		t1.release();
		await close(waiting);
	}
	assert.equal(await children(other.task), 5);
});

test("a task opens with its priority class, and the runner's request carries it (PR-12b)", async () => {
	assert.equal(refusal(await tc.open({ creator: null, type: "support.note", entity: w.entity, business: w.a, owner: w.worker, input: { business: w.a }, deadline: deadline(), priority: "P9" as never })), "bad_priority");
	const o = await tc.open({ creator: null, type: "support.urgent", entity: w.entity, business: w.a, owner: w.worker, input: { business: w.a }, deadline: deadline() });
	assert.ok(o.ok);
	assert.equal((await s.admin.query("select priority from task where id = $1", [o.task])).rows[0].priority, "P0");
	const req = await tc.request(o.task, { entity: w.entity, policy: "" });
	assert.ok(!("ok" in req), JSON.stringify(req));
	assert.equal(req.priority, "P0");
	// A briefing whose playbook and task alone are over the cap is refused before the runner sees it.
	const tight = taskControl({ ...tcConfig(), briefingCap: 5 });
	assert.equal(refusal((await tight.request(o.task, { entity: w.entity, policy: "" })) as never), "briefing_over_cap");
});

// PR-12b fix round 1: the verifier's findings S1 and S2, as tests.
const ownerKeys = generateKeyPairSync("ed25519");
const signingKeys = generateKeyPairSync("ed25519");
// A business of a new entity whose only policy version is the treasury policy, published as production publishes it:
// signed by the owner, through publishPolicy, which refuses any key the treasury policy does not read (G-08).
async function publishedEntity() {
	const [entity, business, gm] = [newId("legal_entity"), newId("business"), newId("role")];
	await s.admin.query("insert into entity values ($1, 'Published LLC')", [entity]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Published Shop', 'operating')", [business, entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
	const a = authority({ pool: s.control, entity: entity as never, ownerKey: ownerKeys.publicKey, signingKey: signingKeys.privateKey, operating, claims: async () => new Map() });
	const published = await a.publishPolicy(signDocument({ editor: "owner", effective_at: new Date().toISOString(), policy: vectors.policy as Record<string, unknown> }, ownerKeys.privateKey));
	assert.ok(published.ok, JSON.stringify(published));
	return { entity, business, gm };
}
const childOf = (x: { entity: string; business: string; gm: string }, parent?: string) => tc.open({ creator: null, type: "support.note", entity: x.entity, business: x.business, owner: x.gm, input: { business: x.business }, deadline: deadline(), priority: "P2", ...(parent ? { parent } : {}) });

test("S1: the fan-out caps come from the fan_out_limit row grants.sql seeds from operating.launch.json, so a child opens under a published policy", async () => {
	assert.deepEqual((await s.admin.query("select children_per_task, tree_depth from fan_out_limit")).rows, [{ children_per_task: operating.loop.fan_out.children_per_task, tree_depth: operating.loop.fan_out.tree_depth }]);
	const x = await publishedEntity();
	assert.deepEqual((await s.admin.query("select document ? 'loop' as loop from policy_version where entity = $1", [x.entity])).rows, [{ loop: false }]);
	const root = await childOf(x);
	assert.ok(root.ok, JSON.stringify(root));
	for (let i = 0; i < operating.loop.fan_out.children_per_task; i++) assert.ok((await childOf(x, root.task)).ok);
	assert.equal(refusal(await childOf(x, root.task)), "fan_out_cap");
});

test("S1: with no fan_out_limit row every child is refused and goes to the supervisor, once (plants M1, M2)", async () => {
	const x = await publishedEntity();
	const root = await childOf(x);
	assert.ok(root.ok, JSON.stringify(root));
	const before = (await events("task.capped")).length;
	const seeded = (await s.admin.query("delete from fan_out_limit returning children_per_task, tree_depth")).rows[0];
	try {
		assert.equal(refusal(await childOf(x, root.task)), "fan_out_cap");
	} finally {
		await s.admin.query("insert into fan_out_limit (children_per_task, tree_depth) values ($1, $2)", [seeded.children_per_task, seeded.tree_depth]);
	}
	const capped = (await events("task.capped")).slice(before);
	assert.deepEqual(capped, [{ parent: root.task, cap: "no_limits", role: x.gm, task_type:"support.note", owner: x.gm, to: { title: "ceo", business: x.business } }]);
	assert.ok((await childOf(x, root.task)).ok);
});

test("S2: a child task is inserted only under READ COMMITTED, so a snapshot taken before the parent's lock cannot miss a sibling", async () => {
	const x = await publishedEntity();
	const root = await childOf(x);
	assert.ok(root.ok, JSON.stringify(root));
	const c = await s.control.connect();
	const insert = () => c.query("insert into task (id, business, task_type, owner_role, deadline, priority, parent) select $1, business, task_type, owner_role, deadline, 'P2', $2 from task where id = $2", [newId("task"), root.task]);
	try {
		for (const level of ["repeatable read", "serializable"]) {
			await c.query(`begin isolation level ${level}`);
			await assert.rejects(insert(), new RegExp(`child task is inserted under read committed, not ${level}`), level);
			await c.query("rollback");
		}
		await c.query("begin isolation level read committed");
		await insert();
		await c.query("rollback");
	} finally {
		await c.query("rollback").catch(() => {});
		c.release();
	}
});

// PR-12b fix round 2, nit N4: a task moved under another parent takes its subtree along, so the trigger counts the
// deepest task below it, and a task never moves under its own subtree, which would close the tree into a loop. control
// holds no update on task.parent; only the owner moves a task, so the test moves them as the admin.
test("N4: a task moved under another parent keeps its subtree within the tree's depth, and never moves under its own subtree", async () => {
	assert.equal(operating.loop.fan_out.tree_depth, 3);
	const x = await publishedEntity();
	const open = async (parent?: string) => {
		const t = await childOf(x, parent);
		assert.ok(t.ok, JSON.stringify(t));
		return t.task;
	};
	const move = (task: string, parent: string) => s.admin.query("update task set parent = $1 where id = $2", [parent, task]);
	const a = await open();
	const b = await open(a);
	await open(b);
	const other = await open();
	const p = await open(other);
	// b and its child under p would put that child at level 4.
	await assert.rejects(move(b, p), /fan_out_cap tree_depth/);
	// Under other, b's child is at level 3, the last.
	await move(b, other);
	assert.equal((await s.admin.query("select parent from task where id = $1", [b])).rows[0].parent, other);
	// With a deeper tree allowed, a task still never moves under a task of its own subtree.
	await s.admin.query("update fan_out_limit set tree_depth = 10");
	try {
		await assert.rejects(move(other, other), /fan_out_cap cycle/);
		await assert.rejects(move(other, p), /fan_out_cap cycle/);
	} finally {
		await s.admin.query("update fan_out_limit set tree_depth = $1", [operating.loop.fan_out.tree_depth]);
	}
});

// PR-12b fix round 3 (nit N-a, rv1 probes RV1-b and RV1-c): moves take turns on one lock, and a move takes the children
// lock of every task it moves, so two moves, or a move and a child insert, cannot close a loop or pass the depth limit
// that neither sees alone. A loop already in the rows is refused, never walked forever.
test("N-a: two moves at once never close a loop, a move and a child insert at once never pass the depth limit, and a loop in the rows is refused", async () => {
	const x = await publishedEntity();
	const open = async (parent?: string) => {
		const t = await childOf(x, parent);
		assert.ok(t.ok, JSON.stringify(t));
		return t.task;
	};
	const begin = async (pool: pg.Pool) => {
		const c = await pool.connect();
		await c.query("begin");
		await c.query("set local lock_timeout = '10s'");
		return c;
	};
	const end = async (...cs: pg.PoolClient[]) => {
		for (const c of cs) {
			await c.query("rollback").catch(() => {});
			c.release();
		}
	};
	const move = (c: pg.ClientBase, task: string, parent: string) => c.query("update task set parent = $1 where id = $2", [parent, task]);
	const insert = (c: pg.ClientBase, parent: string, id = newId("task")) => c.query("insert into task (id, business, task_type, owner_role, deadline, priority, parent) select $1, business, task_type, owner_role, deadline, 'P2', $2 from task where id = $2", [id, parent]);
	// RV1-b: A under B and B under A at once. The second move waits for the first, then finds the loop.
	const [a, b] = [await open(), await open()];
	let [t1, t2] = [await begin(s.admin), await begin(s.admin)];
	try {
		await move(t1, a, b);
		const second = move(t2, b, a);
		assert.equal(await waits(second), "waiting");
		await t1.query("commit");
		await assert.rejects(second, /fan_out_cap cycle/);
	} finally {
		await end(t1, t2);
	}
	// RV1-c: a child under Y while Y's root moves under P, in either order: the second waits for the first, then is
	// refused, since the child would be at level 4.
	for (const first of ["insert", "move"] as const) {
		const [p, root] = [await open(), await open()];
		const y = await open(root);
		[t1, t2] = [await begin(s.admin), await begin(s.control)];
		try {
			const run = (op: "insert" | "move") => (op === "insert" ? insert(t2, y) : move(t1, root, p));
			await run(first);
			const second = run(first === "insert" ? "move" : "insert");
			assert.equal(await waits(second), "waiting", first);
			await (first === "insert" ? t2 : t1).query("commit");
			await assert.rejects(second, /fan_out_cap tree_depth/, first);
		} finally {
			await end(t1, t2);
		}
	}
	// Two crossing moves held at the fan_out_limit read until both wait on a lock: without one lock for every move, each
	// holds its new parent's lock and waits for the other's subtree, a deadlock. With it, one runs, and the other then
	// waits for its commit and finds the loop (plant Na1).
	const [m, n, w1, w2] = [await open(), await open(), await open(), await open()];
	const gate = await s.admin.connect();
	[t1, t2] = [await s.admin.connect(), await s.admin.connect()];
	try {
		const pids: number[] = [];
		for (const t of [t1, t2]) {
			// A session compiles the trigger on its first move, which waits on the table the gate holds before the
			// move takes any lock of its own. One move rolled back first makes the gate stop each move past its first lock.
			await t.query("begin");
			await move(t, w1, w2);
			await t.query("rollback");
			await t.query("begin");
			await t.query("set local lock_timeout = '10s'");
			await t.query("set local deadlock_timeout = '200ms'");
			pids.push((await t.query("select pg_backend_pid() as pid")).rows[0].pid);
		}
		await gate.query("begin");
		await gate.query("lock table fan_out_limit in access exclusive mode");
		const moves = [move(t1, m, n), move(t2, n, m)];
		const blocked = async () => (await gate.query("select count(distinct pid)::int as n from pg_locks where not granted and pid = any($1)", [pids])).rows[0].n;
		for (let i = 0; (await blocked()) < 2; i++) {
			assert.ok(i < 100, "both moves wait on a lock");
			await new Promise((r) => setTimeout(r, 100));
		}
		await gate.query("commit");
		// Well past the deadlock timeout, so a deadlock would have ended one of them by now.
		await new Promise((r) => setTimeout(r, 1500));
		const state = [await waits(moves[0]!, 50), await waits(moves[1]!, 50)];
		assert.deepEqual([...state].sort(), ["settled", "waiting"]);
		const won = state.indexOf("settled");
		await moves[won];
		await [t1, t2][won]!.query("commit");
		await assert.rejects(moves[1 - won]!, /fan_out_cap cycle/);
	} finally {
		await gate.query("rollback").catch(() => {});
		gate.release();
		await end(t1, t2);
	}
	// A child C committed under the moved root while the move waits for the root's lock is not in the snapshot the move's
	// first walk began with. The walk repeats until it finds no task it has not locked, so it holds C's lock too: a
	// grandchild under C, which the move puts at level 4, waits for the move and is then refused (plant Na3).
	const [q, r] = [await open(), await open()];
	const c3 = newId("task");
	let t3: pg.PoolClient | undefined;
	[t1, t2] = [await begin(s.admin), await begin(s.control)];
	try {
		await insert(t2, r, c3);
		const mv = move(t1, r, q);
		assert.equal(await waits(mv), "waiting");
		await t2.query("commit");
		await mv;
		t3 = await begin(s.control);
		const grandchild = insert(t3, c3);
		assert.equal(await waits(grandchild), "waiting");
		await t1.query("commit");
		await assert.rejects(grandchild, /fan_out_cap tree_depth/);
	} finally {
		await end(t1, t2, ...(t3 ? [t3] : []));
	}
	// A loop written while the trigger was off: an insert under it is refused, not walked until a timeout.
	const [d, e] = [await open(), await open()];
	const c = await s.admin.connect();
	try {
		await c.query("set session_replication_role = replica");
		await move(c, d, e);
		await move(c, e, d);
		await c.query("set session_replication_role = default");
		await c.query("set statement_timeout = '3s'");
		await assert.rejects(insert(c, d), /fan_out_cap cycle/);
		await assert.rejects(move(c, d, a), /fan_out_cap cycle/);
		await c.query("update task set parent = null where id = any($1)", [[d, e]]);
	} finally {
		await c.query("reset session_replication_role; reset statement_timeout").catch(() => {});
		c.release();
	}
});

// G-53 (S9, lead decision L94 D16 a): a task a role creates is planned work, and cites the key result it serves, of an
// objective of its own entity and business. P0 work, and maintenance, the work control opens itself with no creator,
// need none, and a key result an exempt task cites is checked all the same. The database refuses a key result that
// does not exist even to a direct insert.
test("G-53: a planned task cites a key result of its own entity and business; P0 work and work control opens itself need none", async () => {
	const [x, y, e2] = [newId("business"), newId("business"), newId("legal_entity")];
	await s.admin.query("insert into entity values ($1, 'Planned LLC')", [e2]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Planned Shop', 'operating'), ($2, $3, 'Unplanned Shop', 'operating')", [x, y, w.entity]);
	const [gm, worker, gmY, ceo, director, ceo2] = [await role(x, "gm"), await role(x, "worker"), await role(y, "gm"), await role(null, "ceo"), await role(null, "director"), await role(null, "ceo")];
	const [mine, theirs, company, abroad] = [await keyResult(w.entity, x, gm, director), await keyResult(w.entity, y, gmY, director), await keyResult(w.entity, null, ceo), await keyResult(e2, null, ceo2)];
	const note = (o: { business?: string | null; owner?: string; creator?: string | null; key_result?: string; urgent?: boolean }) => {
		const business = o.business === undefined ? x : o.business;
		return tc.open({ type: o.urgent ? "support.urgent" : "support.note", entity: w.entity, business, owner: o.owner ?? worker, creator: o.creator === undefined ? gm : o.creator, input: { business: business ?? "none" }, deadline: deadline(), ...(o.key_result ? { key_result: o.key_result } : {}) });
	};
	const adhoc = (key_result?: string, creator: string | null = gm) => tc.openAdhoc({ entity: w.entity, business: x, owner: worker, creator, identity: "worker", skill: "support", description: "Plan the spring sale's landing page", deadline: deadline(), ...(key_result ? { key_result } : {}) });
	const before = await counts();
	// The GM's planned task with no key result is refused, and so is one citing another business's, the company's or
	// one that does not exist. Nothing is written.
	assert.deepEqual([refusal(await note({})), refusal(await adhoc())], ["no_key_result", "no_key_result"]);
	// Only an active objective's key result is cited (lead decision L98 D19): its own business's draft or dropped one is not.
	const [draft, dropped] = [await keyResult(w.entity, x, gm, director, "draft"), await keyResult(w.entity, x, gm, director, "dropped")];
	for (const kr of [theirs, company, newId("key_result"), draft, dropped]) assert.deepEqual([refusal(await note({ key_result: kr })), refusal(await adhoc(kr))], ["unknown_key_result", "unknown_key_result"], kr);
	// The CEO's task outside any business cites a key result of a company objective of its own entity.
	const wide = (key_result?: string) => note({ business: null, owner: ceo, creator: ceo, ...(key_result ? { key_result } : {}) });
	assert.deepEqual([refusal(await wide()), refusal(await wide(abroad)), refusal(await wide(mine))], ["no_key_result", "unknown_key_result", "unknown_key_result"]);
	assert.deepEqual(await counts(), before);
	// P0 work and work control opens itself need none. An exempt task that cites one is checked all the same.
	const exempt = [await note({ urgent: true }), await note({ creator: null }), await adhoc(undefined, null)];
	assert.ok(exempt.every((o) => o.ok), JSON.stringify(exempt));
	assert.deepEqual([refusal(await note({ urgent: true, key_result: theirs })), refusal(await note({ creator: null, key_result: abroad }))], ["unknown_key_result", "unknown_key_result"]);
	// Each cites its own, and the task row keeps it.
	const cited = [await note({ key_result: mine }), await adhoc(mine), await wide(company)];
	assert.ok(cited.every((o) => o.ok), JSON.stringify(cited));
	const cites = async (o: { ok: boolean; task?: string }) => (await s.admin.query("select key_result from task where id = $1", [o.task])).rows[0].key_result;
	assert.deepEqual(await Promise.all([...exempt, ...cited].map(cites)), [null, null, null, mine, mine, company]);
	// The reference refuses a key result that does not exist, even to a direct insert as control.
	const direct = "insert into task (id, business, task_type, owner_role, deadline, input, priority, key_result) select $1, $2, id, $3, $4, $5, 'P2', $6 from task_type where name = 'support.note'";
	await assert.rejects(s.control.query(direct, [newId("task"), x, worker, deadline(), { business: x }, newId("key_result")]), { code: "23503" });
	await s.admin.query("update task set state = 'cancelled' where owner_role = any($1)", [[worker, ceo]]);
});

// PR-12b fix round 1: the per-role caps of 14 (a role creates at most loop.fan_out.tasks_per_role_per_day tasks a day,
// and holds at most loop.wip.open_tasks_per_role open tasks), at 3 and 2 so the test stays short.
test("per-role caps: a role's task past its daily or open-task cap is refused and goes to its supervisor; P0 and work no role creates open past them and still tell it", async () => {
	const [x, gm, director, w1, w2] = [newId("business"), newId("role"), newId("role"), newId("role"), newId("role")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Capped Shop', 'operating')", [x, w.entity]);
	await s.admin.query("insert into role values ($1, $5, 'gm'), ($2, null, 'director'), ($3, $5, 'worker'), ($4, $5, 'worker')", [gm, director, w1, w2, x]);
	await pooled(director, x);
	const caps = (o: Partial<ReturnType<typeof tcConfig>> = {}) => taskControl({ ...tcConfig(), caps: { tasks_per_role_per_day: 3, open_tasks_per_role: 2 }, ...o });
	const tc3 = caps();
	const note = async (owner: string, creator: string | null, priority: "P0" | "P2" = "P2", t = tc3) => t.open({ type: priority === "P0" ? "support.urgent" : "support.note", entity: w.entity, business: x, owner, creator, input: { business: x }, deadline: deadline(), priority, key_result: await krOf(x, gm) });
	const before = (await events("task.capped")).length;
	const capped = async () => (await events("task.capped")).slice(before);
	// The director creates two tasks first: the daily cap counts each creator's own, so the GM still creates three.
	for (let i = 0; i < 2; i++) assert.ok((await note(gm, director)).ok);
	assert.ok((await note(w1, gm)).ok);
	assert.ok((await note(w1, gm)).ok);
	// The worker holds 2 open tasks: a third from the GM is refused, and the worker's supervisor, its GM, is told.
	assert.equal(refusal(await note(w1, gm)), "wip_cap");
	const day = dayOf(Date.now(), "UTC");
	assert.deepEqual(await capped(), [{ cap: "open_tasks_per_role", role: w1, task_type: "support.note", owner: w1, creator: gm, day, to: { title: "gm", business: x } }]);
	// A task of a P0 type, and a task no role created, open past the cap, and each still tells the supervisor.
	const p0 = await note(w1, gm, "P0");
	const unowned = await note(w1, null);
	assert.ok(p0.ok && unowned.ok, JSON.stringify([p0, unowned]));
	assert.deepEqual((await capped()).slice(1).map((e) => [e.cap, e.task, e.creator]), [["open_tasks_per_role", p0.task, gm], ["open_tasks_per_role", unowned.task, null]]);
	// The GM has created 3 tasks today (the refused one does not count): its fourth is refused, and goes to the director
	// over its business.
	assert.equal(refusal(await note(w2, gm)), "fan_out_cap");
	assert.deepEqual((await capped()).at(-1), { cap: "tasks_per_role_per_day", role: gm, task_type: "support.note", owner: w2, creator: gm, day, to: { title: "director", business: x, role: director } });
	assert.equal((await capped()).length, 4, "one task.capped per refusal or exempt open");
	// The day is the control plane's: just after a local midnight in some zone, on the same UTC day as the opens above,
	// the GM's count starts again, where counting in UTC would still refuse it.
	const t0 = Date.now() + 60_000;
	const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
	const zone = Array.from({ length: 27 }, (_, i) => i - 14)
		.map((k) => `Etc/GMT${k <= 0 ? "-" : "+"}${Math.abs(k)}`)
		.map((tz) => ({ tz, now: zoned(addDays(dayOf(t0, tz), 1), "00:00", tz) + 60_000 }))
		.find((z) => utcDay(z.now) === utcDay(t0));
	if (zone) assert.ok((await note(w2, gm, "P2", caps({ tz: zone.tz, now: () => zone.now }))).ok, `a new day in ${zone.tz}`);
	assert.ok((await note(w2, gm, "P2", caps({ now: () => Date.now() + 86_400_000 }))).ok, "the next day");
});

// PR-12b fix round 3 (SF1, probe RV1-a): a task's priority class comes from its task type. A caller may lower it and
// never raise it, so a role cannot pass its daily cap by labelling its tasks P0: only a P0 task type opens P0 work.
test("SF1: a role cannot pass its daily cap by labelling its tasks P0; only a P0 task type opens P0 work past it", async () => {
	const [x, gm, w1] = [newId("business"), newId("role"), newId("role")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'P0 Shop', 'operating')", [x, w.entity]);
	await s.admin.query("insert into role values ($1, $3, 'gm'), ($2, $3, 'worker')", [gm, w1, x]);
	const t = taskControl({ ...tcConfig(), caps: { tasks_per_role_per_day: 2, open_tasks_per_role: 100 } });
	const open = async (type: string, priority?: "P0" | "P1" | "P2" | "P3") => {
		const o = await t.open({ type, entity: w.entity, business: x, owner: w1, creator: gm, input: { business: x }, deadline: deadline(), key_result: await krOf(x, gm), ...(priority ? { priority } : {}) });
		return o.ok ? "opened" : o.reason;
	};
	const out: string[] = [];
	for (const p of ["P2", "P2", "P2", "P0", "P0", "P0", "P0", "P0"] as const) out.push(await open("support.note", p));
	assert.deepEqual(out, ["opened", "opened", "fan_out_cap", "priority_above_type", "priority_above_type", "priority_above_type", "priority_above_type", "priority_above_type"]);
	const created = async () => Number((await s.admin.query("select count(*) as n from event where type = 'task.created' and payload ->> 'by' = $1", [gm])).rows[0].n);
	assert.equal(await created(), 2);
	// With no class named, the task takes its type's: the note's P1, at the cap like any other.
	assert.equal(await open("support.note"), "fan_out_cap");
	// A P0 task type opens past the cap, and counts; the same type lowered to P3 is ordinary work, refused at the cap.
	assert.deepEqual([await open("support.urgent"), await open("support.urgent", "P3")], ["opened", "fan_out_cap"]);
	assert.equal(await created(), 3);
	const urgent = (await s.admin.query("select t.priority from task t join task_type y on y.id = t.task_type where y.name = 'support.urgent' and t.owner_role = $1", [w1])).rows;
	assert.deepEqual(urgent, [{ priority: "P0" }]);
	// adhoc's class is P2: an adhoc task never opens as P0 or P1.
	const adhoc = (priority?: "P0" | "P1" | "P3") => t.openAdhoc({ creator: null, entity: w.entity, business: x, owner: w1, identity: "worker", skill: "support", description: "Answer a reseller", deadline: deadline(), ...(priority ? { priority } : {}) });
	assert.deepEqual([refusal(await adhoc("P0")), refusal(await adhoc("P1"))], ["priority_above_type", "priority_above_type"]);
	const [a2, a3] = [await adhoc(), await adhoc("P3")];
	assert.ok(a2.ok && a3.ok, JSON.stringify([a2, a3]));
	assert.deepEqual((await s.admin.query("select priority from task where id = any($1) order by priority", [[a2.task, a3.task]])).rows.map((r) => r.priority), ["P2", "P3"]);
	await s.admin.query("update task set state = 'cancelled' where owner_role = $1", [w1]);
});

// PR-12b fix round 3 (SF2, probe RV1-f): a task's owner and creator are roles of its entity, and a run's briefing holds
// only its own entity's rows. A role over no business has no entity of record, so only the briefing's scope keeps its
// other entities' work out.
test("SF2: open and openAdhoc refuse an owner or creator of another entity, and a briefing lists only its entity's tasks", async () => {
	const other = await publishedEntity();
	const theirs = await childOf(other);
	assert.ok(theirs.ok, JSON.stringify(theirs));
	const before = await counts();
	const note = (o: { owner?: string; creator?: string | null }) => tc.open({ type: "support.note", entity: w.entity, business: w.a, owner: o.owner ?? w.worker, creator: o.creator ?? null, input: { business: w.a }, deadline: deadline() });
	const adhoc = (o: { owner?: string; creator?: string | null }) => tc.openAdhoc({ entity: w.entity, business: w.a, owner: o.owner ?? w.worker, creator: o.creator ?? null, identity: "worker", skill: "support", description: "Answer a reseller", deadline: deadline() });
	for (const o of [{ owner: other.gm }, { creator: other.gm }]) assert.deepEqual([refusal(await note(o)), refusal(await adhoc(o))], ["entity_mismatch", "entity_mismatch"], JSON.stringify(o));
	for (const o of [{ owner: newId("role") }, { creator: newId("role") }]) assert.deepEqual([refusal(await note(o)), refusal(await adhoc(o))], ["unknown_role", "unknown_role"], JSON.stringify(o));
	assert.deepEqual(await counts(), before);
	// A CEO holds work in two entities: each run's briefing lists the work of its own entity only.
	const ceo = newId("role");
	await s.admin.query("insert into role values ($1, null, 'ceo')", [ceo]);
	const open = async (entity: string) => {
		const o = await tc.open({ type: "support.note", entity, business: null, owner: ceo, creator: null, input: { business: "none" }, deadline: deadline() });
		assert.ok(o.ok, JSON.stringify(o));
		return o.task;
	};
	const [mine, also, elsewhere] = [await open(w.entity), await open(w.entity), await open(other.entity)];
	const t = registry.types.get("support.note")!;
	const work = async (entity: string, task: string) => (await projections(s.control, { entity, task, role: ceo, budget: t.budget, now: Date.now() })).work.tasks.map((x) => x.id);
	assert.deepEqual([await work(w.entity, mine), await work(other.entity, elsewhere)], [[also], []]);
	const req = await tc.request(mine, { entity: w.entity, policy: "" });
	assert.ok(!("ok" in req), JSON.stringify(req));
	assert.ok(req.prompt.includes(also) && !req.prompt.includes(elsewhere) && !req.prompt.includes(theirs.task));
	await s.admin.query("update task set state = 'cancelled' where id = any($1)", [[mine, also, elsewhere, theirs.task]]);
});

// PR-12b fix round 4 (rv2 SF-A, probe RV2-2): a role over a business owns and creates tasks of that business only. One
// GM cannot hand work to another business of its entity, get round its own missed review by naming another business,
// or see another business's tasks in its briefing. A role over the whole entity keeps the entity rule.
test("SF-A: open and openAdhoc refuse a business role as owner or creator of another business's task or of one outside any business, and a briefing lists only its business's tasks", async () => {
	const [x, y] = [newId("business"), newId("business")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Left Shop', 'operating'), ($2, $3, 'Right Shop', 'operating')", [x, y, w.entity]);
	const [gmX, gmY, wX, ceo] = [await role(x, "gm"), await role(y, "gm"), await role(x, "worker"), await role(null, "ceo")];
	await missedOn(y, dayOf(Date.now(), "UTC"));
	const note = async (business: string | null, owner: string, creator: string | null) => tc.open({ type: "support.note", entity: w.entity, business, owner, creator, input: { business: business ?? "none" }, deadline: deadline(), key_result: await krOf(business, owner) });
	const adhoc = (business: string | null, owner: string, creator: string | null) => tc.openAdhoc({ entity: w.entity, business, owner, creator, identity: "worker", skill: "support", description: "Answer a reseller", deadline: deadline() });
	const before = await counts();
	for (const [business, owner, creator] of [[x, gmY, null], [x, wX, gmY], [null, gmX, null], [null, ceo, gmY]] as const) {
		assert.deepEqual([refusal(await note(business, owner, creator)), refusal(await adhoc(business, owner, creator))], ["business_mismatch", "business_mismatch"], JSON.stringify({ business, owner, creator }));
	}
	assert.deepEqual(await counts(), before);
	// Y's GM, whose review missed today, has only its own business left, where G-33 refuses it.
	assert.equal(refusal(await note(y, gmY, gmY)), "daily_review_missed");
	// Each GM opens work in its own business, and the CEO in any business of the entity or in none.
	const opened = async (o: Awaited<ReturnType<typeof note>>) => (assert.ok(o.ok, JSON.stringify(o)), o.task);
	const [workerTask, ceoInX, ceoWide] = [await opened(await note(x, wX, gmX)), await opened(await note(x, ceo, null)), await opened(await note(null, ceo, null))];
	const [mine, also] = [await opened(await note(y, gmY, null)), await opened(await note(y, gmY, null))];
	// Rows a direct insert wrote before the rule: Y's GM owning a task of X, and one outside any business of this entity.
	const [stray, loose] = [newId("task"), newId("task")];
	for (const [id, business] of [[stray, x], [loose, null]] as const) {
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline, input, priority) select $1, $2, id, $3, now() + interval '1 day', '{}', 'P2' from task_type where name = 'support.note'", [id, business, gmY]);
		await s.control.query("select append_event($1, 'task.created', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4, $5, $6)", [newId("event"), w.entity, business, { task: id, task_type: "support.note", priority: "P2" }, gmY, id]);
	}
	const t = registry.types.get("support.note")!;
	assert.deepEqual((await projections(s.control, { entity: w.entity, task: mine, role: gmY, budget: t.budget, now: Date.now() })).work.tasks.map((k) => k.id), [also]);
	const req = await tc.request(mine, { entity: w.entity, policy: "" });
	assert.ok(!("ok" in req), JSON.stringify(req));
	assert.ok(req.prompt.includes(also) && !req.prompt.includes(stray) && !req.prompt.includes(loose));
	// The CEO, over the whole entity, still sees its work in every business and in none.
	assert.deepEqual((await projections(s.control, { entity: w.entity, task: ceoWide, role: ceo, budget: t.budget, now: Date.now() })).work.tasks.map((k) => k.id), [ceoInX]);
	await s.admin.query("update task set state = 'cancelled' where id = any($1)", [[workerTask, ceoInX, ceoWide, mine, also, stray, loose]]);
});

// PR-12b fix round 3 (SF3): section 4 holds the exceptions in the role's scope as well as its alerts: the open holds
// that cover its business, or any in its entity for a role over the whole entity, and the open owner exceptions of its
// business, or of its whole entity.
test("SF3: a briefing's alerts hold the open holds and owner exceptions in the role's scope, and none of another entity", async () => {
	const x = await publishedEntity();
	const far = await publishedEntity();
	const [y, ceo, owner, cx, cf] = [newId("business"), newId("role"), newId("role"), newId("connector"), newId("connector")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Second Shop', 'operating')", [y, x.entity]);
	await s.admin.query("insert into role values ($1, null, 'ceo'), ($2, null, 'owner')", [ceo, owner]);
	await s.admin.query("insert into connector (id, business, provider) values ($1, $2, 'mail'), ($3, $4, 'mail')", [cx, x.business, cf, far.business]);
	const hold = async (scope: string, ref: string | null, released = false) => {
		const id = newId("hold");
		await s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by, kind, released_at, released_by) values ($1, $2, $3, 'compliance', $4, $5, $6, $7)", [id, scope, ref, ceo, scope === "action_class" ? "purchase" : null, released ? new Date() : null, released ? ceo : null]);
		return id;
	};
	const hx = await hold("business", x.business);
	const hk = await hold("action_class", x.business);
	const he = await hold("entity", x.entity);
	const hy = await hold("business", y);
	const hc = await hold("connector", cx);
	const hp = await hold("portfolio", null);
	await hold("business", x.business, true);
	await hold("business", far.business);
	await hold("entity", far.entity);
	await hold("connector", cf);
	const exception = async (entity: string, business: string | null, cleared = false) => {
		const id = newId("owner_exception");
		await s.admin.query("insert into owner_exception (id, business, deadline, act, cleared_at) values ($1, $2, $3, 'review the card limit', $4)", [id, business, deadline(), cleared ? new Date() : null]);
		await s.control.query("select append_event($1, 'owner.exception_opened', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [newId("event"), entity, business, { owner_exception: id, act: "review the card limit" }]);
		return id;
	};
	const ox = await exception(x.entity, x.business);
	const oy = await exception(x.entity, y);
	const oe = await exception(x.entity, null);
	await exception(x.entity, x.business, true);
	await exception(far.entity, far.business);
	await exception(far.entity, null);
	const t = registry.types.get("support.note")!;
	const alerts = async (role: string) => {
		const p = await projections(s.control, { entity: x.entity, task: "none", role, budget: t.budget, now: Date.now() });
		return [p.alerts.holds.map((h) => h.hold).sort(), p.alerts.exceptions.map((e) => e.owner_exception).sort()];
	};
	try {
		assert.deepEqual(await alerts(x.gm), [[hx, hk, he, hc, hp].sort(), [ox]]);
		assert.deepEqual(await alerts(ceo), [[hx, hk, he, hy, hc, hp].sort(), [ox, oy, oe].sort()]);
		const g = await tc.open({ type: "support.note", entity: x.entity, business: x.business, owner: x.gm, creator: null, input: { business: x.business }, deadline: deadline() });
		assert.ok(g.ok, JSON.stringify(g));
		const req = await tc.request(g.task, { entity: x.entity, policy: "" });
		assert.ok(!("ok" in req), JSON.stringify(req));
		for (const part of [hx, hk, he, hc, hp, ox]) assert.ok(req.prompt.includes(part), part);
		for (const part of [hy, oy, oe]) assert.ok(!req.prompt.includes(part), part);
		await s.admin.query("update task set state = 'cancelled' where id = $1", [g.task]);
	} finally {
		// A portfolio hold covers every entity, so it does not outlive this test.
		await s.admin.query("update hold set released_at = now(), released_by = $2 where id = $1", [hp, owner]);
	}
});

// PR-12b fix round 3 (SF4, rv1 plants R1 to R4 and R10): a role over the whole entity, such as the CEO, gets only its
// own entity's alerts, capped work and decisions, the work capped for it in the last 8 days, and only its open work.
test("SF4: a CEO's briefing holds its entity's alerts, capped work and decisions only, capped work for 8 days, and open work only", async () => {
	const [x, far] = [await publishedEntity(), await publishedEntity()];
	const ceo = newId("role");
	await s.admin.query("insert into role values ($1, null, 'ceo')", [ceo]);
	const to = [{ title: "ceo", business: null }];
	const policy = "(select id from policy_version where entity = $2 order by version desc limit 1)";
	const capped = async (entity: string, role: string) => (await s.control.query(`select (append_event($1, 'task.capped', $2, null, ${policy}, $3)).at`, [newId("event"), entity, { cap: "open_tasks_per_role", role, task_type: "support.note", owner: role, creator: null, day: dayOf(Date.now(), "UTC"), to: to[0] }])).rows[0].at as Date;
	const alert = (entity: string, key: string) => s.control.query(`select append_event($1, 'watchdog.alert', $2, null, ${policy}, $3)`, [newId("event"), entity, { key, state: "open", check: "p0", to, subject: `subject of ${key}`, acts: [] }]);
	const mine = await tc.open({ type: "support.note", entity: x.entity, business: null, owner: ceo, creator: null, input: { business: "none" }, deadline: deadline() });
	const done = await tc.open({ type: "support.note", entity: x.entity, business: null, owner: ceo, creator: null, input: { business: "none" }, deadline: deadline() });
	const theirs = await tc.open({ type: "support.note", entity: far.entity, business: far.business, owner: far.gm, creator: null, input: { business: far.business }, deadline: deadline() });
	assert.ok(mine.ok && done.ok && theirs.ok, JSON.stringify([mine, done, theirs]));
	await s.admin.query("update task set state = 'cancelled' where id = $1", [done.task]);
	const [ours, other] = [newId("action_request"), newId("action_request")];
	for (const [req, entity, business, task] of [[ours, x.entity, x.business, mine.task], [other, far.entity, far.business, theirs.task]] as const) {
		await s.admin.query("insert into action_request (id, task, requester, digest, action) values ($1, $2, $3, $4, $5)", [req, task, ceo, sha256(req), { kind: "purchase", entity, business, expires_at: deadline() }]);
		await s.admin.query("insert into approval_hop (action_request, hop, approvers, reason) values ($1, 1, '{ceo}', 'routed')", [req]);
	}
	await alert(x.entity, `p0/${x.entity}/ceo`);
	await alert(far.entity, `p0/${far.entity}/ceo`);
	const at = await capped(x.entity, "role_ours");
	await capped(far.entity, "role_theirs");
	const t = registry.types.get("support.note")!;
	const brief = (now: number) => projections(s.control, { entity: x.entity, task: mine.task, role: ceo, budget: t.budget, now });
	const p = await brief(Date.now());
	assert.deepEqual(p.work.tasks, []);
	assert.deepEqual(p.work.decisions.map((d) => d.request), [ours]);
	assert.deepEqual(p.alerts.watchdog.map((a) => a.key), [`p0/${x.entity}/ceo`]);
	assert.deepEqual(p.alerts.capped.map((c) => c.role), ["role_ours"]);
	// Capped work stays in the briefing for 8 days, the watchdog's lookback, and then leaves it.
	const day = 86_400_000;
	assert.deepEqual((await brief(at.getTime() + 8 * day - 60_000)).alerts.capped.map((c) => c.role), ["role_ours"]);
	assert.deepEqual((await brief(at.getTime() + 8 * day + 60_000)).alerts.capped, []);
	await s.admin.query("update task set state = 'cancelled' where id = any($1)", [[mine.task, theirs.task]]);
});

// PR-12b fix round 3 (nit N-e, G-33): a GM whose daily review of a business is recorded missed today creates no P1 to
// P3 task for it that day. A task of a P0 type still opens, and so does work no role creates.
test("G-33: a GM whose daily review missed today is refused a P1 to P3 task for its business, and a P0 type still opens", async () => {
	const [x, gm, w1] = [newId("business"), newId("role"), newId("role")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Missed Shop', 'operating')", [x, w.entity]);
	await s.admin.query("insert into role values ($1, $3, 'gm'), ($2, $3, 'worker')", [gm, w1, x]);
	await missedOn(x, dayOf(Date.now(), "UTC"));
	const open = async (type: string, creator: string | null, priority?: "P3") => {
		const o = await tc.open({ type, entity: w.entity, business: x, owner: w1, creator, input: { business: x }, deadline: deadline(), key_result: await krOf(x, gm), ...(priority ? { priority } : {}) });
		return o.ok ? "opened" : o.reason;
	};
	const adhoc = await tc.openAdhoc({ entity: w.entity, business: x, owner: w1, creator: gm, identity: "worker", skill: "support", description: "Answer a reseller", deadline: deadline() });
	assert.deepEqual([await open("support.note", gm), await open("support.urgent", gm, "P3"), adhoc.ok ? "opened" : adhoc.reason], ["daily_review_missed", "daily_review_missed", "daily_review_missed"]);
	assert.deepEqual([await open("support.urgent", gm), await open("support.note", null), await open("support.note", w1)], ["opened", "opened", "opened"]);
	// The next day the GM creates as usual.
	const tomorrow = taskControl({ ...tcConfig(), now: () => Date.now() + 86_400_000 });
	assert.ok((await tomorrow.open({ type: "support.note", entity: w.entity, business: x, owner: w1, creator: gm, input: { business: x }, deadline: deadline(), key_result: await krOf(x, gm) })).ok);
	await s.admin.query("update task set state = 'cancelled' where owner_role = $1", [w1]);
});

// PR-12b fix round 4 (rv2 SF-B, probe RV2-3, plant V1): G-33's day is the control plane's, not UTC's. In Los Angeles a
// review missed on D refuses the GM until 23:59 local on D, which is already D+1 in UTC, and not at 23:59 on D-1, which
// is already D in UTC.
test("SF-B: G-33 refuses the GM through the control plane's local day of the missed review, in a zone behind UTC", async () => {
	const tz = "America/Los_Angeles";
	const x = newId("business");
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Zoned Shop', 'operating')", [x, w.entity]);
	const [gm, w1] = [await role(x, "gm"), await role(x, "worker")];
	const D = "2026-12-08";
	await missedOn(x, D, tz);
	const at =async (local: [string, string]) => {
		const o = await taskControl({ ...tcConfig(), tz, now: () => zoned(local[0], local[1], tz) }).open({ type: "support.note", entity: w.entity, business: x, owner: w1, creator: gm, input: { business: x }, deadline: deadline(), key_result: await krOf(x, gm) });
		return o.ok ? "opened" : o.reason;
	};
	const seen: string[] = [];
	for (const local of [[addDays(D, -1), "23:59"], [D, "00:00"], [D, "23:59"], [addDays(D, 1), "00:00"]] as [string, string][]) seen.push(await at(local));
	assert.deepEqual(seen, ["opened", "daily_review_missed", "daily_review_missed", "opened"]);
	await s.admin.query("update task set state = 'cancelled' where owner_role = $1", [w1]);
});

// PR-12b fix round 3 (SF4, rv1 plants R5, R7 and R8): the open-task cap counts claimed and waiting tasks, adhoc work
// meets both per-role caps, and two opens for one owner take turns on its lock.
test("SF4: claimed and waiting tasks count toward the open-task cap, and openAdhoc meets both per-role caps", async () => {
	const [x, gm, w1, w2] = [newId("business"), newId("role"), newId("role"), newId("role")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Held Shop', 'operating')", [x, w.entity]);
	await s.admin.query("insert into role values ($1, $4, 'gm'), ($2, $4, 'worker'), ($3, $4, 'worker')", [gm, w1, w2, x]);
	const t = taskControl({ ...tcConfig(), caps: { tasks_per_role_per_day: 4, open_tasks_per_role: 2 } });
	const note = async (owner: string) => t.open({ type: "support.note", entity: w.entity, business: x, owner, creator: gm, input: { business: x }, deadline: deadline(), key_result: await krOf(x, gm) });
	const adhoc = async (owner: string) => t.openAdhoc({ entity: w.entity, business: x, owner, creator: gm, identity: "worker", skill: "support", description: "Answer a reseller", deadline: deadline(), key_result: await krOf(x, gm) });
	const [a, b] = [await note(w1), await note(w1)];
	assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
	await s.admin.query("update task set state = 'claimed' where id = $1", [a.task]);
	await s.admin.query("update task set state = 'waiting' where id = $1", [b.task]);
	assert.equal(refusal(await note(w1)), "wip_cap");
	assert.equal(refusal(await adhoc(w1)), "wip_cap");
	// The GM has created 2 tasks today: adhoc work counts toward its daily cap of 4, and is refused at it.
	assert.ok((await adhoc(w2)).ok);
	assert.ok((await note(w2)).ok);
	assert.equal(refusal(await adhoc(w2)), "fan_out_cap");
	await s.admin.query("update task set state = 'cancelled' where owner_role = any($1)", [[w1, w2]]);
});

test("SF4: two opens for one owner one below its open-task cap take turns, so the second is refused (probe RV1-e)", async () => {
	const [x, gm, w1] = [newId("business"), newId("role"), newId("role")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Race Shop', 'operating')", [x, w.entity]);
	await s.admin.query("insert into role values ($1, $3, 'gm'), ($2, $3, 'worker')", [gm, w1, x]);
	const caps = { tasks_per_role_per_day: 100, open_tasks_per_role: 2 };
	const args = { type: "support.note", entity: w.entity, business: x, owner: w1, creator: gm, input: { business: x }, deadline: deadline(), key_result: await krOf(x, gm) };
	assert.ok((await taskControl({ ...tcConfig(), caps }).open(args)).ok);
	// The first open holds its transaction at its commit, so the second must wait for its lock, not race it.
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	let reached!: () => void;
	const atCommit = new Promise<void>((r) => (reached = r));
	const held = {
		connect: async () => {
			const c = await s.control.connect();
			return Object.assign(Object.create(c), { query: async (q: string, v?: unknown[]) => (q === "commit" && (reached(), await gate), c.query(q, v)), release: () => c.release() });
		},
		query: (q: string, v?: unknown[]) => s.control.query(q, v),
	} as unknown as pg.Pool;
	const waiting = new pg.Pool({ connectionString: as("office_control"), options: "-c lock_timeout=5000", max: 2 });
	try {
		const first = taskControl({ ...tcConfig(), caps, pool: held }).open(args);
		await atCommit;
		const second = taskControl({ ...tcConfig(), caps, pool: waiting }).open(args);
		const early = await waits(second, 500);
		release();
		assert.deepEqual([early, refusal(await first), refusal(await second)], ["waiting", "ok", "wip_cap"]);
		assert.equal(Number((await s.admin.query("select count(*) as n from task where owner_role = $1 and state = 'open'", [w1])).rows[0].n), 2);
	} finally {
		release();
		await close(waiting);
		await s.admin.query("update task set state = 'cancelled' where owner_role = $1", [w1]);
	}
});

// PR-12b fix round 2 (S6): control loads a run's briefing sections from its rows. The run's role sees its own open
// tasks, the requests whose latest hop waits on its title in its business, the open watchdog alerts addressed to it,
// and the work capped for it, so a task at a cap reaches the supervisor's briefing. Metrics, claims and the role's and
// route's budget have no store yet, and their sections say which entry adds them.
test("S6: a run's briefing holds the role's open tasks, the decisions waiting on it, its open alerts and the work capped for it", async () => {
	const [x, gm, w1, ceo] = [newId("business"), newId("role"), newId("role"), newId("role")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Briefed Shop', 'operating')", [x, w.entity]);
	await s.admin.query("insert into role values ($1, $4, 'gm'), ($2, $4, 'worker'), ($3, null, 'ceo')", [gm, w1, ceo, x]);
	const tc1 = taskControl({ ...tcConfig(), caps: { tasks_per_role_per_day: 100, open_tasks_per_role: 1 } });
	const note = async (owner: string, creator: string | null, priority: "P1" | "P2", business: string | null = x) => tc1.open({ type: "support.note", entity: w.entity, business, owner, creator, input: { business: x }, deadline: deadline(), priority, key_result: await krOf(business, business ? gm : ceo) });
	const opened = async (o: Awaited<ReturnType<typeof note>>) => (assert.ok(o.ok, JSON.stringify(o)), o.task);
	const g1 = await opened(await note(gm, null, "P1"));
	const g2 = await opened(await note(gm, null, "P2"));
	await opened(await note(w1, gm, "P2"));
	assert.equal(refusal(await note(w1, gm, "P2")), "wip_cap");
	// Two requests on g2: one whose latest hop waits on the GM, one escalated from the GM to the CEO.
	const [waiting, escalated] = [newId("action_request"), newId("action_request")];
	for (const [req, hops] of [[waiting, [["gm"]]], [escalated, [["gm"], ["ceo"]]]] as const) {
		await s.admin.query("insert into action_request (id, task, requester, digest, action) values ($1, $2, $3, $4, $5)", [req, g2, w1, sha256(req), { kind: "purchase", entity: w.entity, business: x, expires_at: deadline() }]);
		for (const [i, h] of hops.entries()) await s.admin.query("insert into approval_hop (action_request, hop, approvers, reason) values ($1, $2, $3, $4)", [req, i + 1, h, i ? "escalated" : "routed"]);
	}
	const alert = (key: string, state: "open" | "cleared", to: { title: string; business: string | null }[]) =>
		s.control.query("select append_event($1, 'watchdog.alert', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [newId("event"), w.entity, to[0]?.business ?? null, { key, state, check: "tasks", to, subject: `subject of ${key}`, acts: [] }]);
	await alert(`tasks/${x}/gm`, "open", [{ title: "gm", business: x }]);
	await alert(`tasks/${x}/gm-cleared`, "open", [{ title: "gm", business: x }]);
	await alert(`tasks/${x}/gm-cleared`, "cleared", []);
	await alert(`tasks/${x}/other-gm`, "open", [{ title: "gm", business: w.a }]);
	await alert(`p0/${x}/ceo`, "open", [{ title: "ceo", business: null }]);
	const t = registry.types.get("support.note")!;
	const forGm = await projections(s.control, { entity: w.entity, task: g1, role: gm, budget: t.budget, now: Date.now() });
	const iso = (v: unknown) => new Date(v as string).toISOString();
	const row = (await s.admin.query("select deadline, priority from task where id = $1", [g2])).rows[0];
	assert.deepEqual(forGm.work, { tasks: [{ id: g2, type: "support.note", priority: "P2", deadline: iso(row.deadline) }], decisions: [{ request: waiting, kind: "purchase", business: x, hop: 1 }], waiting: [], more: 0 });
	assert.deepEqual(forGm.alerts.watchdog.map((a) => [a.key, a.subject]), [[`tasks/${x}/gm`, `subject of tasks/${x}/gm`]]);
	assert.deepEqual(
		forGm.alerts.capped.map(({ at, ...c }) => (assert.ok(Date.parse(at) > 0), c)),
		[{ cap: "open_tasks_per_role", role: w1, task_type: "support.note", owner: w1, creator: gm, day: dayOf(Date.now(), "UTC") }],
	);
	assert.deepEqual(forGm.claims, { missing: "control serves no brain here" });
	assert.deepEqual(forGm.budget.task, t.budget);
	// The GM's run carries all of it: the capped work reaches the supervisor's briefing.
	const req = await tc1.request(g1, { entity: w.entity, policy: "" });
	assert.ok(!("ok" in req), JSON.stringify(req));
	for (const part of ["## Work", g2, waiting, "## Alerts", `subject of tasks/${x}/gm`, `"cap":"open_tasks_per_role"`, `"owner":"${w1}"`, "Not available: control serves no brain here"]) assert.ok(req.prompt.includes(part), part);
	for (const part of [escalated, "gm-cleared", "other-gm", `p0/${x}/ceo`]) assert.ok(!req.prompt.includes(part), part);
	// The CEO, a role over the whole entity, sees the alert addressed to it and none of the GM's.
	const c1 = await opened(await note(ceo, null, "P1", null));
	const forCeo = await projections(s.control, { entity: w.entity, task: c1, role: ceo, budget: t.budget, now: Date.now() });
	assert.deepEqual(forCeo.alerts.watchdog.map((a) => a.key), [`p0/${x}/ceo`]);
	assert.deepEqual(forCeo.work.decisions.filter((d) => d.business === x), [{ request: escalated, kind: "purchase", business: x, hop: 2 }]);
	await s.admin.query("update task set state = 'cancelled' where id = any($1)", [[g1, g2, c1]]);
});

// PR-12b fix round 1: adhoc's evaluation path, option B (G-36).
test("an adhoc run borrows the passing evaluation of a registered task type of its skill, at half budget, and a reviewer judges its result", async () => {
	const a = await tc.openAdhoc({ creator: null, entity: w.entity, business: w.a, owner: w.gm, identity: "gm", skill: "gm", description: "Summarize the week's refund requests", deadline: deadline(), priority: "P2" });
	assert.ok(a.ok, JSON.stringify(a));
	const script = [{ tool: "report", input: { kind: "adhoc.result", body: { summary: "Three refunds, all under the limit" } } }];
	const req = await tc.request(a.task, { entity: w.entity, policy: `FAKE:${JSON.stringify(script)}` });
	assert.ok(!("ok" in req), JSON.stringify(req));
	const daily = registry.types.get("gm.daily_review")!;
	const inbox = registry.types.get("gm.inbox")!;
	assert.deepEqual(req.borrowed, [daily, inbox].map((t) => ({ task_type: t.name, task_type_sha256: t.sha256, tools: t.tools })));
	assert.deepEqual([req.maxTurns, req.estimate_bps], [registry.adhoc.budget.calls, registry.adhoc.budget.usage_bps]);
	const strong = bindings().bindings.find((b) => b.tier === "strong")!;
	const [key, other] = req.borrowed!.map((x) => evaluationKey(join(REPO, "roles"), { ...req, ...x }, strong));
	// No passing record for the borrowed key: refused, as before. A stub stands in, because earlier tests may evaluate gm.daily_review.
	const keys: string[] = [];
	const none = await runnerDeps({ evaluated: async (k: string) => (keys.push(k), { ok: false, reason: "no_evaluation" }) });
	assert.deepEqual(((await runAgent(req, none)) as { reason?: string }).reason, "no_evaluation");
	assert.deepEqual(keys, [key, other]);
	const evaluated = await runnerDeps({ evaluated: byRecords(runnerPool, operating.loop) });
	for (const stage of ["replay", "shadow", "canary"]) await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'gm.daily_review', $2, $3, true, now())", [newId("evaluation"), key, stage]);
	const o = await runAgent(req, evaluated);
	assert.equal(o.kind, "finished", JSON.stringify(o));
	const started = (await events("agent_run.started")).at(-1);
	assert.deepEqual([started.task_type, started.evaluation_key], ["adhoc", key]);
	const asked = reviews.length;
	assert.equal((await judged((o as { run: string }).run)).verdict.via, "reviewer");
	assert.equal(reviews.length - asked, 1);
	// A support adhoc has no registered support type that grants every adhoc tool, so it borrows nothing.
	const b = await tc.openAdhoc({ creator: null, entity: w.entity, business: w.a, owner: w.worker, identity: "worker", skill: "support", description: "Check the borrowed evaluation path", deadline: deadline(), priority: "P2" });
	assert.ok(b.ok, JSON.stringify(b));
	const sreq = await tc.request(b.task, { entity: w.entity, policy: "" });
	assert.ok(!("ok" in sreq), JSON.stringify(sreq));
	assert.deepEqual(sreq.borrowed, []);
});

// PR-12b fix round 5 (rv3 SF-1, probe RV3-1): a child task is of its parent's business unless the parent is outside
// every business, so a role over one business cannot use up another business's fan-out or alert its supervisor.
test("SF-1: open refuses a child under a parent of another business, so a business's fan-out is its own; a parent outside every business takes children of any business", async () => {
	const [x, y] = [newId("business"), newId("business")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Low Shop', 'operating'), ($2, $3, 'High Shop', 'operating')", [x, y, w.entity]);
	const [gmX, gmY, ceo] = [await role(x, "gm"), await role(y, "gm"), await role(null, "ceo")];
	const note = async (business: string | null, owner: string, creator: string | null, parent?: string) => tc.open({ type: "support.note", entity: w.entity, business, owner, creator, input: { business: business ?? "none" }, deadline: deadline(), key_result: await krOf(business, owner), ...(parent ? { parent } : {}) });
	const opened = async (o: Awaited<ReturnType<typeof note>>) => (assert.ok(o.ok, JSON.stringify(o)), o.task);
	const [rootY, rootCeo] = [await opened(await note(y, gmY, null)), await opened(await note(null, ceo, null))];
	const before = await counts();
	// X's GM, and the CEO with work outside every business, hang nothing under Y's task, and nothing is written.
	for (let i = 0; i < 5; i++) assert.equal(refusal(await note(x, gmX, gmX, rootY)), "business_mismatch");
	assert.equal(refusal(await note(null, ceo, ceo, rootY)), "business_mismatch");
	assert.deepEqual(await counts(), before);
	// Y's five children are Y's own to open.
	const kids: string[] = [];
	for (let i = 0; i < 5; i++) kids.push(await opened(await note(y, gmY, gmY, rootY)));
	// A task outside every business, such as the CEO's, takes children of any business.
	const wide = [await opened(await note(x, gmX, gmX, rootCeo)), await opened(await note(y, gmY, ceo, rootCeo))];
	await s.admin.query("update task set state = 'cancelled' where id = any($1)", [[rootY, rootCeo, ...kids, ...wide]]);
});

// PR-12b fix round 5 (rv3 SF-2, probe RV3-5, plant Q2): the daily cap counts a role's tasks in the control plane's local
// day. A task.created event's time is the database's clock, not the injected one, so the zone comes from the real UTC
// hour: UTC+14 from 10:00 UTC, whose day is already the next UTC day, else UTC-12, whose day is still the last one.
test("SF-2: the daily cap counts the tasks a role created in the control plane's local day where that is not the UTC day", async () => {
	const tz = new Date().getUTCHours() >= 10 ? "Etc/GMT-14" : "Etc/GMT+12";
	const today = dayOf(Date.now(), tz);
	assert.notEqual(today, new Date().toISOString().slice(0, 10), tz);
	const x = newId("business");
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Far Shop', 'operating')", [x, w.entity]);
	const [gm, w1] = [await role(x, "gm"), await role(x, "worker")];
	const far = taskControl({ ...tcConfig(), tz, caps: { tasks_per_role_per_day: 2, open_tasks_per_role: 100 } });
	const seen: (string | undefined)[] = [];
	for (let i = 0; i < 3; i++) seen.push(refusal(await far.open({ type: "support.note", entity: w.entity, business: x, owner: w1, creator: gm, input: { business: x }, deadline: deadline(), key_result: await krOf(x, gm) })));
	assert.deepEqual(seen, ["ok", "ok", "fan_out_cap"]);
	const last = (await events("task.capped")).at(-1);
	assert.deepEqual([last.cap, last.role, last.day], ["tasks_per_role_per_day", gm, today]);
	await s.admin.query("update task set state = 'cancelled' where owner_role = $1", [w1]);
});

// L134: the sections that waited on the metric table, the brain, staffing and the inbox.
test("L134: a briefing holds the metrics that changed or are aimed at, the claims ranked for the task, every record that waits on the role, and the usage its hire and routes have left", async () => {
	const x = await publishedEntity();
	const put = (sql: string, v: unknown[]) => s.admin.query(sql, v);
	const [ceo, dev] = [newId("role"), newId("role")];
	await put("insert into role values ($1, null, 'ceo'), ($2, $3, 'worker')", [ceo, dev, x.business]);
	const other = newId("business");
	await put("insert into business (id, entity, name, state) values ($1, $2, 'Another shop', 'operating')", [other, x.entity]);
	const aim = (await put("select metric, target, baseline, o.id from key_result k join objective o on o.id = k.objective where k.id = $1", [await keyResult(x.entity, x.business, x.gm)])).rows[0];
	const metrics = ["venture.orders", "venture.contribution", "venture.net_revenue"];
	await put("insert into metric (name, description) select m, m from unnest($1::text[]) m on conflict (name) do nothing", [metrics]);
	const [d1, d2] = [new Date(Date.now() - 86_400_000).toISOString(), new Date(Date.now() - 3_600_000).toISOString()];
	const read = (metric: string, business: string | null, value: number, at: string, recorded = at) => put("insert into metric_reading (metric, entity, business, value, as_of, recorded_at) values ($1, $2, $3, $4, $5, $6)", [metric, x.entity, business, value, at, recorded]);
	await read("venture.orders", x.business, 4, d1);
	await read("venture.orders", x.business, 9, d1, d2);
	await read("venture.orders", x.business, 7, d2);
	await read("venture.contribution", x.business, 500, d1);
	await read("venture.contribution", x.business, 500, d2);
	await read("venture.orders", other, 1, d1);
	await read("venture.orders", other, 2, d2);
	await read("venture.net_revenue", null, 100, d1);
	await read("venture.net_revenue", null, 300, d2);
	await read("venture.net_revenue", null, 999, new Date(Date.now() + 86_400_000).toISOString());
	const t = registry.types.get("support.note")!;
	const g = await tc.open({ type: "support.note", entity: x.entity, business: x.business, owner: x.gm, creator: null, input: { business: x.business }, deadline: deadline() });
	assert.ok(g.ok, JSON.stringify(g));

	const asked: { role: string; scopes: readonly string[]; query: string; counted?: boolean }[] = [];
	let up = true;
	const hit = { claim: "clm_fixture", path: `ventures/${x.business}/a.md`, title: "Carriers", description: "d", status: "verified", passage: "p".repeat(900), score: 1 };
	const brain = {
		search: async (q: (typeof asked)[number]) => (asked.push(q), up ? { ok: true, value: { hits: [hit], refused: [] } } : Promise.reject(new Error("connect ECONNREFUSED"))),
		browse: async (q: { dir: string }) => ({ ok: true, value: `# ${q.dir}\n` }),
	} as unknown as Reads;
	const inbox = { entity: x.entity as never, tz: "UTC", board: operating.review_board.members, challenge: operating.challenge, wip: operating.loop.wip, inbox: operating.loop.inbox };
	const from: BriefingSources = { inbox, brain: () => brain, switchAtBps: 8000 };
	const brief = (role: string, task = g.task) => projections(s.control, { entity: x.entity, task, role, budget: t.budget, now: Date.now() }, from);
	// A request two roles approve: the GM already did, so only the other waits.
	const both = newId("action_request");
	await put("insert into action_request (id, task, requester, digest, action) values ($1, $2, $3, $4, $5)", [both, g.task, dev, sha256(both), { kind: "purchase", entity: x.entity, business: x.business, expires_at: deadline() }]);
	await put("insert into approval_hop (action_request, hop, approvers, reason) values ($1, 1, '{gm,ceo}', 'routed')", [both]);
	assert.deepEqual((await brief(x.gm)).work.decisions.map((d) => d.request), [both]);
	const c0 = await s.admin.connect();
	try {
		await c0.query("begin; set local session_replication_role = replica");
		await c0.query("insert into decision (id, action_request, digest, requester, approver, outcome, decided_at, expires_at, policy_version) values ($1, $2, $3, $4, $5, 'approved', now(), $6, 'pol_x')", [newId("decision"), both, sha256(both), dev, x.gm, deadline()]);
		await c0.query("commit");
	} finally {
		c0.release(true);
	}
	assert.deepEqual([(await brief(x.gm)).work.decisions, (await brief(ceo)).work.decisions.map((d) => d.request)], [[], [both]]);
	asked.length = 0;

	const gm = await brief(x.gm);
	const orders = gm.metrics.find((m) => m.metric === "venture.orders");
	assert.deepEqual([orders?.business, orders?.value, orders?.change, orders?.as_of, orders?.since], [x.business, 7, -2, d2, d1], "the later reading of a day replaces the earlier one");
	assert.deepEqual(gm.metrics.find((m) => m.metric === aim.metric)?.targets.map((k) => [k.objective, k.target]), [[aim.id, Number(aim.target)]]);
	assert.ok(!gm.metrics.some((m) => m.metric === "venture.contribution" && m.targets.length === 0), "an unchanged metric no objective aims at is left out");
	assert.ok(gm.metrics.every((m) => m.business === x.business), "another venture's and the company's figures are not the GM's");
	assert.deepEqual(gm.claims, { index: { scope: `ventures/${x.business}`, readme: `# ventures/${x.business}\n` }, verified: [{ claim: "clm_fixture", path: hit.path, title: "Carriers", passage: "p".repeat(600) }] });
	assert.deepEqual([asked[0]!.role, asked[0]!.scopes, asked[0]!.query], [x.gm, [`ventures/${x.business}`, "portfolio", "roles/gm"], "support note"]);
	const chief = await brief(ceo);
	const revenue = chief.metrics.find((m) => m.metric === "venture.net_revenue" && m.business === null);
	assert.deepEqual([revenue?.value, revenue?.change], [300, 200], "a reading dated ahead is not read");
	assert.deepEqual(chief.metrics.filter((m) => m.business !== null).map((m) => [m.metric, m.business, m.targets.length]), [[aim.metric, x.business, 1]], "a venture's metric reaches the CEO only where an objective aims at it");
	assert.deepEqual(asked.at(-1)!.scopes, ["portfolio", `ventures/${x.business}`]);

	// A brain that does not answer costs the section, never the run.
	up = false;
	assert.deepEqual((await brief(x.gm)).claims, { missing: "the brain did not answer" });
	up = true;
	// Every kind of record but a request, which the decisions already hold, in the order it is due.
	const lead = (await put("select id from role where business = $1 and name = 'gm'", [x.business])).rows[0].id;
	assert.equal(lead, x.gm);
	const plan = newId("provisioning_plan");
	await put("insert into provisioning_plan (id, entity, business, label, body, accepted_at) values ($1, $2, $3, 'launch', '{\"steps\": []}', now())", [plan, x.entity, x.business]);
	assert.deepEqual((await brief(x.gm)).work.waiting, [["offer.file", `${x.business}/no_offer`], ["objective.active", aim.id]].map(([kind, item]) => ({ kind, item, business: x.business, due_at: null })));
	assert.deepEqual((await brief(ceo)).work.waiting.filter((w) => w.kind === "offer.file"), []);

	// A hire's allowance and its own route; a role that is no hire sees every route.
	assert.equal(gm.budget.role, null);
	const free = await s.admin.connect();
	try {
		await free.query("begin; set local session_replication_role = replica");
		await free.query("insert into plan_account (id, tool, route_order, used_bps, week_resets_at, reported_at) values ('claude-a', 'claude-code', 9001, 900, now() + interval '3 days', now()), ('claude-b', 'claude-code', 9002, 8500, now() + interval '3 days', now()) on conflict (id) do update set used_bps = excluded.used_bps, week_resets_at = excluded.week_resets_at, reported_at = excluded.reported_at");
		await free.query("insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at) values ($1, $2, $3, 'developer', '{support.note}', 'fast', 'claude-a', 300, 'active', $4, $5, now())", [dev, x.entity, x.business, x.gm, newId("staffing_request")]);
		await free.query("commit");
	} finally {
		free.release(true);
	}
	const routes = (await brief(x.gm)).budget.routes;
	assert.deepEqual(routes.filter((r) => /^claude-[ab]$/.test(r.route)).map((r) => [r.route, r.used_bps, r.left_before_switch_bps]), [["claude-a", 900, 7100], ["claude-b", 8500, 0]]);
	const hired = await brief(dev);
	assert.deepEqual([hired.budget.role, hired.budget.routes.map((r) => r.route)], [{ route: "claude-a", allowance_bps: 300, used_bps: 0, left_bps: 300 }, ["claude-a"]]);

	// The run's own prompt holds them, and a task that waits for its run counts its claims as read once.
	const tcb = taskControl({ ...tcConfig(), briefing: from });
	asked.length = 0;
	for (let i = 0; i < 2; i++) {
		const req = await tcb.request(g.task, { entity: x.entity, policy: "" });
		assert.ok(!("ok" in req), JSON.stringify(req));
		for (const part of ["## Metrics", `"change":-2`, "## Claims", "clm_fixture", `The index of ventures/${x.business}:`, `${x.business}/no_offer`, '"left_before_switch_bps":7100']) assert.ok(req.prompt.includes(part), part);
	}
	assert.deepEqual(asked.map((q) => q.counted), [true, false]);
	await put("delete from worker where role = $1", [dev]).catch(() => undefined);
	await put("update task set state = 'cancelled' where id = $1", [g.task]);
});

// PR-12b fix round 5 (rv3 SF-3, probe RV3-6, plant Q3): approval routes a request to the title `gm` whatever its
// business, so a GM's briefing keeps only the decisions of its own business.
test("SF-3: a GM's briefing holds the requests waiting on `gm` in its own business, and not another business's", async () => {
	const [x, y] = [newId("business"), newId("business")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'East Shop', 'operating'), ($2, $3, 'West Shop', 'operating')", [x, y, w.entity]);
	const gms = { [x]: await role(x, "gm"), [y]: await role(y, "gm") };
	const opened: Record<string, string> = {};
	const requests: Record<string, string> = {};
	for (const b of [x, y]) {
		const o = await tc.open({ type: "support.note", entity: w.entity, business: b, owner: gms[b]!, creator: null, input: { business: b }, deadline: deadline() });
		assert.ok(o.ok, JSON.stringify(o));
		const req = newId("action_request");
		await s.admin.query("insert into action_request (id, task, requester, digest, action) values ($1, $2, $3, $4, $5)", [req, o.task, gms[b], sha256(req), { kind: "purchase", entity: w.entity, business: b, expires_at: deadline() }]);
		await s.admin.query("insert into approval_hop (action_request, hop, approvers, reason) values ($1, 1, '{gm}', 'routed')", [req]);
		[opened[b], requests[b]] = [o.task, req];
	}
	const t = registry.types.get("support.note")!;
	const forX = await projections(s.control, { entity: w.entity, task: opened[x]!, role: gms[x]!, budget: t.budget, now: Date.now() });
	assert.deepEqual(forX.work.decisions, [{ request: requests[x], kind: "purchase", business: x, hop: 1 }]);
	await s.admin.query("update task set state = 'cancelled' where id = any($1)", [Object.values(opened)]);
});

// Batch 2 combine (C-1): a director is a role over no business, and its staffing pool holds the ventures it supervises
// (docs/spec/06-agents-and-models.md#staffing-allowances). Work capped for a venture's GM goes to that director, and the
// director's briefing holds the alerts, capped work and decisions of its pool's ventures only.
test("C-1: a venture's director is the one whose staffing pool holds it, so moving the venture moves its capped work and both directors' briefings; a director with no pool supervises nothing", async () => {
	const [x, y] = [newId("business"), newId("business")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Pooled Shop', 'operating'), ($2, $3, 'Unpooled Shop', 'operating')", [x, y, w.entity]);
	const [gmX, gmY, a, b, idle] = [await role(x, "gm"), await role(y, "gm"), await role(null, "director"), await role(null, "director"), await role(null, "director")];
	await pooled(a, x);
	await pooled(b);
	await pooled(idle);
	const tc1 = taskControl({ ...tcConfig(), caps: { tasks_per_role_per_day: 1, open_tasks_per_role: 100 } });
	const note = async (business: string, owner: string, creator: string | null, parent?: string) =>
		tc1.open({ type: "support.note", entity: w.entity, business, owner, creator, input: { business }, deadline: deadline(), priority: "P2", key_result: await krOf(business, owner), ...(parent ? { parent } : {}) });
	const opened = async (o: Awaited<ReturnType<typeof note>>) => (assert.ok(o.ok, JSON.stringify(o)), o.task);
	const lastTo = async () => (await events("task.capped")).at(-1).to;
	// The GM's second task today passes its daily cap, and a sixth child its task's fan-out cap: both go to A.
	const root = await opened(await note(x, gmX, gmX));
	assert.equal(refusal(await note(x, gmX, gmX)), "fan_out_cap");
	assert.deepEqual(await lastTo(), { title: "director", business: x, role: a });
	for (let i = 0; i < operating.loop.fan_out.children_per_task; i++) await opened(await note(x, gmX, null, root));
	assert.equal(refusal(await note(x, gmX, null, root)), "fan_out_cap");
	assert.deepEqual(await lastTo(), { title: "director", business: x, role: a });
	// A venture in no director's pool answers to the CEO.
	const rootY = await opened(await note(y, gmY, gmY));
	assert.equal(refusal(await note(y, gmY, gmY)), "fan_out_cap");
	assert.deepEqual(await lastTo(), { title: "ceo", business: y });
	// An alert and a decision for each venture, addressed to the title `director`.
	const alert = (business: string) =>
		s.control.query("select append_event($1, 'watchdog.alert', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [newId("event"), w.entity, business, { key: `tasks/c1/${business}`, state: "open", check: "tasks", to: [{ title: "director", business }], subject: `late in ${business}`, acts: [] }]);
	const decision = async (business: string, task: string, requester: string) => {
		const req = newId("action_request");
		await s.admin.query("insert into action_request (id, task, requester, digest, action) values ($1, $2, $3, $4, $5)", [req, task, requester, sha256(req), { kind: "purchase", entity: w.entity, business, expires_at: deadline() }]);
		await s.admin.query("insert into approval_hop (action_request, hop, approvers, reason) values ($1, 1, '{director}', 'routed')", [req]);
		return req;
	};
	await alert(x);
	await alert(y);
	const reqX = await decision(x, root, gmX);
	await decision(y, rootY, gmY);
	const t = registry.types.get("support.note")!;
	const brief = async (director: string) => {
		const p = await projections(s.control, { entity: w.entity, task: "none", role: director, budget: t.budget, now: Date.now() });
		return { alerts: p.alerts.watchdog.map((k) => k.key), capped: p.alerts.capped.map((c) => c.cap), decisions: p.work.decisions.map((d) => d.request) };
	};
	const none = { alerts: [], capped: [], decisions: [] };
	const xs = { alerts: [`tasks/c1/${x}`], capped: ["tasks_per_role_per_day", "children_per_task"], decisions: [reqX] };
	assert.deepEqual([await brief(a), await brief(b), await brief(idle)], [xs, none, none]);
	// The CEO moves the venture to B's pool: B now supervises it, and A sees none of it.
	await moveTo(b, x);
	assert.deepEqual([await brief(a), await brief(b), await brief(idle)], [none, xs, none]);
	const sibling = await opened(await note(x, gmX, null));
	for (let i = 0; i < operating.loop.fan_out.children_per_task; i++) await opened(await note(x, gmX, null, sibling));
	assert.equal(refusal(await note(x, gmX, null, sibling)), "fan_out_cap");
	assert.deepEqual(await lastTo(), { title: "director", business: x, role: b });
	await s.admin.query("update task set state = 'cancelled' where business = any($1)", [[x, y]]);
});

// Batch 2 combine (business_mismatch audit): a director is a role over no business, so open() takes it as the creator
// or the owner of a task of a venture in its pool, and its own task outside every business takes that venture's
// children. The venture's GM still creates nothing for another business.
test("business_mismatch: a director over no business opens and owns a task of a venture in its pool, and its portfolio task takes the venture's children", async () => {
	const [x, y] = [newId("business"), newId("business")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Directed Shop', 'operating'), ($2, $3, 'Other Shop', 'operating')", [x, y, w.entity]);
	const [gmX, director] = [await role(x, "gm"), await role(null, "director")];
	await pooled(director, x);
	const note = async (business: string | null, owner: string, creator: string | null, parent?: string) =>
		tc.open({ type: "support.note", entity: w.entity, business, owner, creator, input: { business: x }, deadline: deadline(), priority: "P2", key_result: await krOf(business, owner), ...(parent ? { parent } : {}) });
	const forGm = await note(x, gmX, director);
	const own = await note(x, director, director);
	const portfolio = await note(null, director, director);
	assert.ok(forGm.ok && own.ok && portfolio.ok, JSON.stringify([forGm, own, portfolio]));
	const child = await note(x, gmX, director, portfolio.task);
	assert.ok(child.ok, JSON.stringify(child));
	assert.equal(refusal(await note(y, gmX, gmX)), "business_mismatch");
	assert.equal(refusal(await note(y, director, gmX)), "business_mismatch");
	await s.admin.query("update task set state = 'cancelled' where id = any($1)", [[forGm.task, own.task, portfolio.task, child.task]]);
});

// Batch 2 combine stage C: a director's scope is its pool's ventures (C-1), so it opens, owns and creates no task of a
// venture outside its pool, and one the CEO moves out of its pool leaves its scope at once. A director with no pool
// supervises nothing. Its portfolio task, outside every business, stays its own.
test("business_mismatch: a director opens, owns and creates tasks only of the ventures in its pool, and a portfolio task outside every business stays allowed", async () => {
	const [x, y] = [newId("business"), newId("business")];
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Pool Shop', 'operating'), ($2, $3, 'Outside Shop', 'operating')", [x, y, w.entity]);
	const [gmX, gmY, director, other, idle] = [await role(x, "gm"), await role(y, "gm"), await role(null, "director"), await role(null, "director"), await role(null, "director")];
	await pooled(director, x);
	await pooled(other, y);
	await pooled(idle);
	const note = async (business: string | null, owner: string, creator: string | null) =>
		tc.open({ type: "support.note", entity: w.entity, business, owner, creator, input: { business: x }, deadline: deadline(), priority: "P2", key_result: await krOf(business, owner) });
	const ok = async (o: Awaited<ReturnType<typeof note>>) => (assert.ok(o.ok, JSON.stringify(o)), o.task);
	const opened = [await ok(await note(x, gmX, director)), await ok(await note(x, director, director)), await ok(await note(null, director, director)), await ok(await note(null, idle, idle))];
	assert.deepEqual(
		[await note(y, gmY, director), await note(y, director, director), await note(y, director, null), await note(y, director, gmY), await note(x, idle, idle), await note(x, gmX, idle)].map(refusal),
		Array(6).fill("business_mismatch"),
	);
	// The CEO moves x to the other director's pool: the first director's scope no longer holds it.
	await moveTo(other, x);
	assert.equal(refusal(await note(x, director, director)), "business_mismatch");
	assert.equal(refusal(await note(x, gmX, director)), "business_mismatch");
	opened.push(await ok(await note(x, other, other)), await ok(await note(null, director, director)));
	await s.admin.query("update task set state = 'cancelled' where id = any($1)", [opened]);
});

// A8: accepting a monthly close closes the month its task's input names (docs/spec/05-treasury.md#ledger), in the
// acceptance's transaction, through the task type's onAccept.
test("A8: an accepted monthly close closes its input's month with period.closed, once, and never the month its report names", async () => {
	const controller = await role(null, "controller");
	const closing = taskControl({ ...tcConfig(), onAccept: { "controller.monthly_close": closeMonth } });
	const close = async (period: string, reported: string) => {
		const o = await closing.open({ creator: null, type: "controller.monthly_close", entity: w.entity, business: null, owner: controller, input: { period }, deadline: deadline() });
		assert.ok(o.ok, JSON.stringify(o));
		return ran(o.task, controller, "close.package", { period: reported, package: "Trial balance agrees with the ledger.", open_items: [] });
	};
	const closed = async () => (await s.admin.query("select c.period, e.type, e.payload ->> 'period' as named from closed_period c join event e on e.id = c.event where c.entity = $1 order by c.period", [w.entity])).rows.map((r) => [r.period, r.type, r.named]);
	verdictOf = () => ({ accepted: true });
	const j = await closing.judgeRun(await close("2026-01", "2025-12"));
	assert.ok(j.ok && "accepted" in j.verdict && j.verdict.accepted, JSON.stringify(j));
	assert.deepEqual(await closed(), [["2026-01", "period.closed", "2026-01"]], "the input's month closes, and the report's other month does not");
	// A second accepted close of the same month records nothing again.
	assert.ok((await closing.judgeRun(await close("2026-01", "2026-01"))).ok);
	assert.deepEqual(await closed(), [["2026-01", "period.closed", "2026-01"]]);
	// A rejected run closes nothing.
	verdictOf = () => ({ accepted: false });
	const rejected = await closing.judgeRun(await close("2026-02", "2026-02"));
	verdictOf = () => ({ accepted: true });
	assert.ok(rejected.ok && "accepted" in rejected.verdict && !rejected.verdict.accepted, JSON.stringify(rejected));
	assert.deepEqual((await closed()).map((r) => r[0]), ["2026-01"]);
	// A throw in the close rolls the acceptance back: no verdict is recorded, and the run is judged again later.
	const failing = taskControl({ ...tcConfig(), onAccept: { "controller.monthly_close": async () => Promise.reject(new Error("the close failed")) } });
	const run = await close("2026-03", "2026-03");
	await assert.rejects(failing.judgeRun(run), /the close failed/);
	assert.equal((await s.admin.query("select count(*)::int as n from task_acceptance where run = $1", [run])).rows[0].n, 0);
	assert.ok((await closing.judgeRun(run)).ok);
	assert.deepEqual((await closed()).map((r) => r[0]), ["2026-01", "2026-03"]);
	// Without the handler, as before batch 6, an accepted close closes nothing.
	assert.ok((await tc.judgeRun(await close("2026-04", "2026-04"))).ok);
	assert.deepEqual((await closed()).map((r) => r[0]), ["2026-01", "2026-03"]);
});

test("A8: a person's acceptance runs its task type's onAccept with no run, and a person's rejection runs none", async () => {
	const seen: unknown[] = [];
	const t = taskControl({ ...tcConfig(), onAccept: { "support.signoff": async (_c, x) => void seen.push(x) } });
	const counsel = await role(null, "counsel");
	const open = async () => {
		const o = await t.open({ creator: null, type: "support.signoff", entity: w.entity, business: w.a, owner: w.worker, input: { business: w.a }, deadline: deadline(), priority: "P1" });
		assert.ok(o.ok, JSON.stringify(o));
		return o.task;
	};
	const [no, yes] = [await open(), await open()];
	assert.equal(refusal(await t.acceptByPerson({ task: no, by: counsel, accepted: false, reason: "the totals are wrong" })), "ok");
	assert.equal(refusal(await t.acceptByPerson({ task: yes, by: counsel, accepted: true, reason: null })), "ok");
	assert.deepEqual(seen, [{ task: yes, task_type: "support.signoff", input: { business: w.a }, run: null }]);
});

// L33: control's process has no reviewer port. A run a reviewer accepts waits on a reviewer.acceptance task, and the
// review run's verdict, once its own check accepts it, records the run's acceptance in that transaction.
// control's task configuration as its main builds it: no reviewer port, and the monthly close's onAccept.
const portless = () => {
	const { review: _, ...c } = tcConfig();
	return taskControl({ ...c, onAccept: { "controller.monthly_close": closeMonth } });
};
test("L33: a reviewed monthly close waits on an independent reviewer's task, and the review's accepted verdict accepts it and closes its month in one transaction", async () => {
	const [controller, reviewer] = [await role(null, "controller"), await role(null, "independent_reviewer")];
	const production = portless();
	const o = await production.open({ creator: null, type: "controller.monthly_close", entity: w.entity, business: null, owner: controller, input: { period: "2026-07" }, deadline: deadline() });
	assert.ok(o.ok, JSON.stringify(o));
	const pkg = { period: "2026-07", package: "Trial balance agrees with the ledger.", open_items: [] };
	const run = await ran(o.task, controller, "close.package", pkg);
	const acceptance = async (r: string) => (await s.admin.query("select via, accepted, reviewer, draw_bps from task_acceptance where run = $1", [r])).rows;
	const closed = async () => (await s.admin.query("select period from closed_period where entity = $1 and period = '2026-07'", [w.entity])).rowCount;

	// The pass parks the run on one review task, owned by an independent reviewer that is not the claimant.
	const pass = await production.judgeFinished(w.entity);
	assert.ok(pass.awaiting.includes(run), JSON.stringify(pass));
	const j = await production.judgeRun(run);
	assert.ok(j.ok && j.verdict.via === "awaiting_review" && j.review, JSON.stringify(j));
	const review = j.review!;
	const t = (await s.admin.query("select t.owner_role, t.input, y.name from task t join task_type y on y.id = t.task_type where t.id = $1", [review])).rows[0];
	assert.deepEqual([t.name, t.owner_role, t.input.run, t.input.task_type, t.input.tier, JSON.parse(t.input.output)], ["reviewer.acceptance", reviewer, run, "controller.monthly_close", "strong", pkg]);
	assert.equal((await s.admin.query("select from task t join task_type y on y.id = t.task_type where y.name = 'reviewer.acceptance' and t.input ->> 'run' = $1", [run])).rowCount, 1, "a second judgment opens no second review");
	assert.ok(!(await production.judgeFinished(w.entity)).awaiting.includes(run), "a parked run is not judged again by the pass");
	assert.deepEqual([await acceptance(run), await closed()], [[], 0], "nothing is accepted, and no month closes, before the verdict");

	// A verdict on another run fails the review's own check: the review is rejected and the close still waits.
	const other = await ran(review, reviewer, "review.verdict", { run: `run_${"0".repeat(26)}`, accepted: true, reason: "Fine." });
	assert.ok((await production.judgeFinished(w.entity)).judged.includes(other));
	assert.deepEqual([(await acceptance(other))[0]?.via, (await acceptance(other))[0]?.accepted, await acceptance(run), await closed()], ["check", false, [], 0]);

	// The reviewer's verdict on the run: its check accepts it, and the same transaction accepts the close via reviewer,
	// by the reviewer's role id, and closes the input's month.
	const verdict = await ran(review, reviewer, "review.verdict", { run, accepted: true, reason: "The package covers the input's month." });
	const next = await production.judgeFinished(w.entity);
	assert.ok(next.judged.includes(verdict), JSON.stringify(next));
	assert.deepEqual(await acceptance(run), [{ via: "reviewer", accepted: true, reviewer, draw_bps: null }]);
	assert.equal(await closed(), 1);
	const judgedEvent = (await events("task.judged")).filter((e) => e.run === run);
	assert.deepEqual(judgedEvent.map((e) => [e.via, e.accepted]), [["reviewer", true]]);
});

test("L33: the review is never the claimant's: no other independent reviewer is no_reviewer, a claimant's verdict is self_review and records nothing, and a rejecting verdict closes nothing", async () => {
	const production = portless();
	// The scoring is the only independent reviewer's own run: no review opens for it.
	const scorer = String((await s.admin.query("select min(id) as id from role where name = 'independent_reviewer' and business is null")).rows[0].id ?? (await role(null, "independent_reviewer")));
	assert.equal((await s.admin.query("select count(*)::int as n from role where name = 'independent_reviewer' and business is null", [])).rows[0].n, 1);
	const sc = await production.open({ creator: null, type: "reviewer.monthly_scoring", entity: w.entity, business: null, owner: scorer, input: { month: "2026-08" }, deadline: deadline() });
	assert.ok(sc.ok, JSON.stringify(sc));
	const scored = await ran(sc.task, scorer, "scoring.monthly", { month: "2026-08", forecast_scores: [] });
	assert.equal(refusal(await production.judgeRun(scored)), "no_reviewer");
	assert.ok((await production.judgeFinished(w.entity)).refused.some((r) => r.run === scored && r.reason === "no_reviewer"));
	// A review run whose role is the claimant's is refused self_review, and neither verdict is recorded.
	const controller = await role(null, "controller");
	const reviewer = scorer;
	const o = await production.open({ creator: null, type: "controller.monthly_close", entity: w.entity, business: null, owner: controller, input: { period: "2026-09" }, deadline: deadline() });
	assert.ok(o.ok, JSON.stringify(o));
	const run = await ran(o.task, controller, "close.package", { period: "2026-09", package: "Agrees.", open_items: [] });
	const j = await production.judgeRun(run);
	assert.ok(j.ok && j.review, JSON.stringify(j));
	assert.notEqual((await s.admin.query("select owner_role from task where id = $1", [j.review])).rows[0].owner_role, controller);
	const self = await ran(j.review!, controller, "review.verdict", { run, accepted: true, reason: "Mine is fine." });
	assert.equal(refusal(await production.judgeRun(self)), "self_review");
	assert.equal((await s.admin.query("select from task_acceptance where run = any($1)", [[run, self]])).rowCount, 0);
	// A rejecting verdict by the reviewer rejects the close via reviewer, files its improvement item, and closes nothing.
	const no = await ran(j.review!, reviewer, "review.verdict", { run, accepted: false, reason: "The package omits the bank reconciliation." });
	assert.ok((await production.judgeRun(no)).ok);
	assert.deepEqual((await s.admin.query("select via, accepted, reviewer, reason from task_acceptance where run = $1", [run])).rows, [{ via: "reviewer", accepted: false, reviewer, reason: "The package omits the bank reconciliation." }]);
	assert.equal((await s.admin.query("select from closed_period where entity = $1 and period = '2026-09'", [w.entity])).rowCount, 0);
	assert.ok((await s.admin.query("select from improvement_item i join improvement_signal g on g.item = i.id where i.source = 'rejected_result' and g.ref = $1", [run])).rowCount);
});

// L70 item 1: a task reaches done in the transaction that records its first accepted result, by any path, with
// task.done. A rejection leaves it as it is, and a later rejected run leaves a done task done.
const stateOf = async (task: string) => (await s.admin.query("select state from task where id = $1", [task])).rows[0].state as string;
const doneOf = async (task: string) => [await stateOf(task), (await events("task.done")).filter((e) => e.task === task).length];
// The transactions that wrote the task's task.judged and task.done events.
const judgedWithDone = async (task: string) => (await s.admin.query("select count(distinct xmin::text)::int as n from event where correlation = $1 and type = 'task.done'", [task])).rows[0].n === 1 && (await s.admin.query("select from event d join event j on j.xmin::text = d.xmin::text and j.type = 'task.judged' where d.correlation = $1 and d.type = 'task.done'", [task])).rowCount === 1;
test("L70: a check's, a reviewer's, a sample's, a reviewer.acceptance run's and a person's acceptance each move the task to done with task.done in their transaction; a rejection does not, and a later rejected run leaves it done", async () => {
	// A check.
	const gm = await gmTask(w.a, "operating");
	assert.equal((await judged(await ran(gm, w.gm, "venture.daily_report", report()))).verdict.via, "check");
	assert.deepEqual(await doneOf(gm), ["done", 1]);
	assert.ok(await judgedWithDone(gm), "task.done commits with the acceptance's task.judged");
	// A reviewer rejects, and the task stays open; the next run is accepted, and a later rejected run leaves it done.
	const note = await noteTask(w.a);
	verdictOf = () => ({ accepted: false });
	try {
		assert.deepEqual((await judged(await ran(note, w.worker, "note.result", { summary: "first" }))).verdict.via, "reviewer");
		assert.deepEqual(await doneOf(note), ["open", 0]);
		verdictOf = () => ({ accepted: true });
		assert.equal((await judged(await ran(note, w.worker, "note.result", { summary: "second" }))).verdict.via, "reviewer");
		assert.deepEqual(await doneOf(note), ["done", 1]);
		verdictOf = () => ({ accepted: false });
		assert.deepEqual((await judged(await ran(note, w.worker, "note.result", { summary: "third" }))).verdict.via, "reviewer");
		assert.deepEqual(await doneOf(note), ["done", 1], "a later rejected run does not undo done");
	} finally {
		verdictOf = () => ({ accepted: true });
	}
	// The sample: an unsampled run at L2.
	await judged(await noteRun(w.b));
	await s.admin.query("update task_type_state set level = 'L2', incident = null where task_type = (select id from task_type where name = 'support.note') and business = $1", [w.b]);
	const sampled = await noteTask(w.b);
	const v = await taskControl({ ...tcConfig(), draw: () => 9999 }).judgeRun(await ran(sampled, w.workerB, "note.result", { summary: "ok" }));
	assert.ok(v.ok && v.verdict.via === "sample", JSON.stringify(v));
	assert.deepEqual(await doneOf(sampled), ["done", 1]);
	// A reviewer.acceptance run's accepted verdict: the reviewed task and the review task are both done.
	const production = portless();
	const [controller] = [await role(null, "controller"), await role(null, "independent_reviewer")];
	const close = await production.open({ creator: null, type: "controller.monthly_close", entity: w.entity, business: null, owner: controller, input: { period: "2026-04" }, deadline: deadline() });
	assert.ok(close.ok, JSON.stringify(close));
	const closeRun = await ran(close.task, controller, "close.package", { period: "2026-04", package: "Agrees.", open_items: [] });
	const parked = await production.judgeRun(closeRun);
	assert.ok(parked.ok && parked.review, JSON.stringify(parked));
	assert.deepEqual(await doneOf(close.task), ["open", 0], "a parked run closes nothing");
	const reviewer = String((await s.admin.query("select owner_role from task where id = $1", [parked.review])).rows[0].owner_role);
	await ran(parked.review!, reviewer, "review.verdict", { run: closeRun, accepted: true, reason: "Agrees." });
	await production.judgeFinished(w.entity);
	assert.deepEqual([await doneOf(close.task), await doneOf(parked.review!)], [["done", 1], ["done", 1]]);
	// A person: counsel's rejection leaves the sign-off open, and its acceptance closes it.
	const counsel = await role(null, "counsel");
	const signoff = await tc.open({ creator: null, type: "support.signoff", entity: w.entity, business: w.a, owner: w.worker, input: { business: w.a }, deadline: deadline(), priority: "P1" });
	assert.ok(signoff.ok, JSON.stringify(signoff));
	assert.equal(refusal(await tc.acceptByPerson({ task: signoff.task, by: counsel, accepted: false, reason: "Not yet." })), "ok");
	assert.deepEqual(await doneOf(signoff.task), ["open", 0]);
	assert.equal(refusal(await tc.acceptByPerson({ task: signoff.task, by: counsel, accepted: true, reason: null })), "ok");
	assert.deepEqual(await doneOf(signoff.task), ["done", 1]);
	assert.ok(await judgedWithDone(signoff.task));
	// 0023's trigger still refuses done with no accepted acceptance row.
	const rejected = await noteTask(w.a);
	await judged(await ran(rejected, w.worker, "note.result", { summary: 42 }));
	await assert.rejects(s.control.query("update task set state = 'done' where id = $1", [rejected]), /done needs an accepted result/);
	assert.equal(await stateOf(rejected), "open");
});

// L70 item 2: a person decides the result of the run named, once, under the task's row lock.
test("L70: acceptByPerson judges the result of the run it names: a second decision is already_judged, a replaced result stale_result, and of two concurrent decisions exactly one is recorded", async () => {
	const pool = new pg.Pool({ connectionString: as("office_control"), max: 4, options: "-c lock_timeout=10000" });
	const control = taskControl({ ...tcConfig(), pool });
	try {
		const counsel = await role(null, "counsel");
		const kind = registry.types.get("support.signoff")!.output.kind;
		const signoff = async () => {
			const o = await control.open({ creator: null, type: "support.signoff", entity: w.entity, business: w.a, owner: w.worker, input: { business: w.a }, deadline: deadline(), priority: "P1" });
			assert.ok(o.ok, JSON.stringify(o));
			return o.task;
		};
		const decide = async (task: string, run: string | undefined, accepted: boolean) => refusal(await control.acceptByPerson({ task, ...(run ? { run } : {}), by: counsel, accepted, reason: accepted ? null : "Redo it." }));
		// Run A's result is rejected once; run B replaces it, so a decision naming A, or a run of no result, is stale.
		const t = await signoff();
		const a = await ran(t, w.worker, kind, { summary: "first" });
		assert.equal(await decide(t, a, false), "ok");
		assert.equal(await decide(t, a, true), "already_judged");
		const b = await ran(t, w.worker, kind, { summary: "second" });
		assert.equal(await decide(t, a, true), "stale_result");
		assert.equal(await decide(t, `run_${"0".repeat(26)}`, true), "stale_result");
		// Two concurrent decisions on B's result: exactly one is recorded.
		assert.deepEqual((await Promise.all([decide(t, b, true), decide(t, b, false)])).sort(), ["already_judged", "ok"]);
		assert.equal((await s.admin.query("select count(*)::int as n from task_acceptance where task = $1 and recorded_at >= (select recorded_at from task_report where run = $2)", [t, b])).rows[0].n, 1);
		// The decision waits for the task's row, so a decision another transaction commits first leaves it already_judged.
		const v = await signoff();
		const c = await ran(v, w.worker, kind, { summary: "raced" });
		const holder = await s.admin.connect();
		try {
			await holder.query("begin");
			await holder.query("select from task where id = $1 for update", [v]);
			const late = decide(v, c, true);
			assert.equal(await waits(late), "waiting", "the decision waits for the task's row");
			await holder.query("insert into task_acceptance (task, task_type, claimant, via, accepted, reason, reviewer, usage_bps) select id, task_type, owner_role, 'person', false, 'Raced.', $2, 0 from task where id = $1", [v, counsel]);
			await holder.query("commit");
			assert.equal(await late, "already_judged");
		} finally {
			holder.release();
		}
		// Without a run, the newest result is judged, once; a done task is already_judged, and a cancelled one not_open.
		const u = await signoff();
		await ran(u, w.worker, kind, { summary: "only" });
		assert.deepEqual([await decide(u, undefined, true), await decide(u, undefined, false), await stateOf(u)], ["ok", "already_judged", "done"]);
		const gone = await signoff();
		await s.admin.query("update task set state = 'cancelled' where id = $1", [gone]);
		assert.equal(await decide(gone, undefined, true), "not_open");
	} finally {
		await pool.end();
	}
});

// L70 item 3: the person is of the task's entity.
test("L70: acceptByPerson refuses a person of another entity entity_mismatch, and records nothing", async () => {
	const other = { entity: newId("legal_entity"), business: newId("business") };
	await s.admin.query("insert into entity values ($1, 'Other LLC')", [other.entity]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Elsewhere', 'operating')", [other.business, other.entity]);
	const [outside, outsideOwner] = [await role(other.business, "counsel"), await role(other.business, "owner")];
	const o = await tc.open({ creator: null, type: "support.signoff", entity: w.entity, business: w.a, owner: w.worker, input: { business: w.a }, deadline: deadline(), priority: "P1" });
	assert.ok(o.ok, JSON.stringify(o));
	assert.equal(refusal(await tc.acceptByPerson({ task: o.task, by: outside, accepted: true, reason: null })), "entity_mismatch");
	const tty = newId("task_type");
	const mail = newId("task");
	await s.admin.query("insert into task_type values ($1, 'fixture.outside_entity', 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [mail, w.a, tty, w.gm]);
	assert.equal(refusal(await tc.acceptByPerson({ task: mail, by: outsideOwner, accepted: false, reason: "Not mine." })), "entity_mismatch");
	assert.equal((await s.admin.query("select from task_acceptance where task = any($1)", [[o.task, mail]])).rowCount, 0);
});

// L70 item 4: 14's redo rule, as control's request answers the runner, and the judging pass at the cap.
test("L70: request is due again after a failed run or a rejected result, under loop.max_runs_per_task, never while a run waits or after an acceptance, and the judging pass fails a spent task once", async () => {
	assert.equal(MAX_RUNS, operating.loop.max_runs_per_task);
	const ask = async (task: string) => {
		const r = await tc.request(task, { entity: w.entity, policy: "Fixture policy." });
		return "ok" in r ? r.reason : "due";
	};
	// A failed run, as the runner records it, is redone.
	const failed = await noteTask(w.a);
	assert.equal(await ask(failed), "due");
	const going = newId("agent_run");
	await runnerPool.query("insert into agent_run (id, task, role, entity) values ($1, $2, $3, $4)", [going, failed, w.worker, w.entity]);
	assert.equal(await ask(failed), "not_due", "a run is going");
	// It reported its result before it failed, so only its outcome, which the runner writes as the run finishes (L82),
	// makes it due.
	await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'note.result', $3, $4)", [going, failed, JSON.stringify({ summary: 0 }), sha256(JSON.stringify({ summary: 0 }))]);
	await runnerPool.query("update agent_run set finished_at = now(), outcome = 'failed' where id = $1", [going]);
	await runnerPool.query("select append_event($1, 'agent_run.finished', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4, $5, $6)", [newId("event"), w.entity, w.a, { run: going, outcome: "failed", reason: "timeout" }, w.worker, failed]);
	assert.equal(await ask(failed), "due", "a failed run is redone");
	// A result a check rejected, and one a person rejected, are redone; one that waits for its verdict is not.
	const rejected = await noteTask(w.a);
	const r1 = await ran(rejected, w.worker, "note.result", { summary: 1 });
	assert.equal(await ask(rejected), "not_due", "a result waits for its verdict");
	await judged(r1);
	assert.equal(await ask(rejected), "due", "a rejected result is redone");
	const counsel = await role(null, "counsel");
	const signoff = await tc.open({ creator: null, type: "support.signoff", entity: w.entity, business: w.a, owner: w.worker, input: { business: w.a }, deadline: deadline(), priority: "P1" });
	assert.ok(signoff.ok, JSON.stringify(signoff));
	await ran(signoff.task, w.worker, registry.types.get("support.signoff")!.output.kind, { summary: "ok" });
	assert.equal(await ask(signoff.task), "not_due", "a result waits for its person");
	assert.equal(refusal(await tc.acceptByPerson({ task: signoff.task, by: counsel, accepted: false, reason: "Redo it." })), "ok");
	assert.equal(await ask(signoff.task), "due", "a person's rejection is redone");
	// An accepted run is never redone.
	const accepted = await noteTask(w.a);
	await judged(await ran(accepted, w.worker, "note.result", { summary: "ok" }));
	assert.equal(await ask(accepted), "not_due");
	// At the cap with no accepted run, the pass moves the task to failed, never cancelled, with task.failed in the same
	// transaction, once (L72).
	await judged(await ran(rejected, w.worker, "note.result", { summary: 2 }));
	assert.equal(await ask(rejected), "due", "two runs of three");
	await judged(await ran(rejected, w.worker, "note.result", { summary: 3 }));
	assert.equal(await ask(rejected), "not_due", "three runs of three: no fourth");
	const pass = await tc.judgeFinished(w.entity);
	assert.ok(pass.failed.includes(rejected) && !pass.failed.includes(failed) && !pass.failed.includes(accepted), JSON.stringify(pass.failed));
	assert.deepEqual([await stateOf(rejected), (await events("task.failed")).filter((e) => e.task === rejected)], ["failed", [{ task: rejected, task_type: "support.note", runs: 3 }]]);
	const tx = await s.admin.query("select t.xmin::text = e.xmin::text as one from task t join event e on e.correlation = t.id and e.type = 'task.failed' where t.id = $1", [rejected]);
	assert.deepEqual(tx.rows, [{ one: true }], "the failed state and task.failed commit in one transaction");
	assert.equal(await ask(rejected), "not_due");
	const again = await tc.judgeFinished(w.entity);
	assert.ok(!again.failed.includes(rejected));
	assert.equal((await events("task.failed")).filter((e) => e.task === rejected).length, 1, "a rerun of the pass changes nothing");
});

// L157: a trial is no attempt at its task, unless its session failed.
test("L157: a task stays due through its trials and waits while one goes, and a trial whose session failed counts as a failed run of it", async () => {
	const ask = async (task: string) => {
		const r = await tc.request(task, { entity: w.entity, policy: "Fixture policy." });
		return "ok" in r ? r.reason : "due";
	};
	const trial = async (task: string, outcome: "succeeded" | "failed") => {
		const run = newId("agent_run");
		await s.admin.query("insert into agent_run (id, task, role, entity, evaluation_key, trial) values ($1, $2, $3, $4, $5, true)", [run, task, w.worker, w.entity, "8".repeat(64)]);
		assert.equal(await ask(task), "not_due", "a trial is going");
		await s.admin.query("update agent_run set finished_at = now(), outcome = $2 where id = $1", [run, outcome]);
	};
	const task = await noteTask(w.a);
	for (let n = 0; n <= MAX_RUNS; n++) {
		await trial(task, "succeeded");
		assert.equal(await ask(task), "due");
	}
	// A result that waits for its verdict is no less the task's newest attempt for a trial after it.
	const waits = await noteTask(w.a);
	await ran(waits, w.worker, "note.result", { summary: "ok" });
	await s.admin.query("insert into agent_run (id, task, role, entity, evaluation_key, trial, finished_at, outcome) values ($1, $2, $3, $4, $5, true, now(), 'succeeded')", [newId("agent_run"), waits, w.worker, w.entity, "8".repeat(64)]);
	assert.equal(await ask(waits), "not_due");
	for (let n = 1; n < MAX_RUNS; n++) {
		await trial(task, "failed");
		assert.equal(await ask(task), "due", `${n} failed sessions`);
	}
	await trial(task, "failed");
	assert.equal(await ask(task), "not_due", "the cap holds");
	assert.ok((await tc.judgeFinished(w.entity)).failed.includes(task));
});

// L72: a run that finished `succeeded` with no result of its type's result kind is redone as a failed run is, under the cap.
test("L72: a run that succeeded with no result of its type's kind is due again, a library search or a report of another kind is no result, and at loop.max_runs_per_task such runs fail the task", async () => {
	const ask = async (task: string) => {
		const r = await tc.request(task, { entity: w.entity, policy: "Fixture policy." });
		return "ok" in r ? r.reason : "due";
	};
	const succeeded = async (task: string, kind: string | null) => {
		const run = await ran(task, w.worker, kind ?? "note.result", kind ? { summary: kind } : undefined);
		await runnerPool.query("select append_event($1, 'agent_run.finished', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4, $5, $6)", [newId("event"), w.entity, w.a, { run, outcome: "succeeded", reason: null }, w.worker, task]);
		return run;
	};
	const empty = await noteTask(w.a);
	await succeeded(empty, null);
	assert.equal(await ask(empty), "due", "a run that succeeded with no report is redone");
	await succeeded(empty, "library.search");
	assert.equal(await ask(empty), "due", "a library search is no result");
	// A run that succeeded with its result waits for its verdict.
	const full = await noteTask(w.a);
	await succeeded(full, "note.result");
	assert.equal(await ask(full), "not_due", "a result waits for its verdict");
	// The third run's report is of another kind: the cap holds, and the judging pass fails the task.
	await succeeded(empty, "note.other");
	assert.equal(await ask(empty), "not_due", "three runs of three: no fourth");
	const pass = await tc.judgeFinished(w.entity);
	assert.ok(pass.failed.includes(empty) && !pass.failed.includes(full), JSON.stringify(pass.failed));
	assert.deepEqual([await stateOf(empty), (await events("task.failed")).filter((e) => e.task === empty)], ["failed", [{ task: empty, task_type: "support.note", runs: 3 }]]);
});

// L80: a review that ends `failed` rejects the run it reviews in the transaction that fails it, `review_failed` by the
// review's owner, so 14's redo rule runs the reviewed task again, or fails it at loop.max_runs_per_task in the same pass.
// The pass neither strands that run nor parks it again on the failed review.
test("L80: a failed reviewer.acceptance task rejects the run it reviews with review_failed, so its task is due again, and at loop.max_runs_per_task fails with task.failed", async () => {
	const production = portless();
	const [controller] = [await role(null, "controller"), await role(null, "independent_reviewer")];
	const o = await production.open({ creator: null, type: "controller.monthly_close", entity: w.entity, business: null, owner: controller, input: { period: "2026-10" }, deadline: deadline() });
	assert.ok(o.ok, JSON.stringify(o));
	const due = async () => (await dueRuns(s.admin, o.task)) !== null;
	const close = (n: number) => ran(o.task, controller, "close.package", { period: "2026-10", package: `Agrees, run ${n}.`, open_items: [] });
	// The run parks on a review whose every verdict names another run, so the review's own check rejects each one until
	// the review is spent and the pass fails it.
	const reviewFails = async (run: string) => {
		const j = await production.judgeRun(run);
		assert.ok(j.ok && j.verdict.via === "awaiting_review" && j.review, JSON.stringify(j));
		const owner = String((await s.admin.query("select owner_role from task where id = $1", [j.review])).rows[0].owner_role);
		let failed: string[] = [];
		for (let i = 0; i < MAX_RUNS; i++) {
			await ran(j.review!, owner, "review.verdict", { run: `run_${"0".repeat(26)}`, accepted: true, reason: "Fine." });
			failed = (await production.judgeFinished(w.entity)).failed;
		}
		return { review: j.review!, owner, failed };
	};
	const run1 = await close(1);
	// L81: the reviewed type's ladder row, which a failed review leaves as it was.
	const ladder = async () => (await s.admin.query(`select level, level_runs, level_accepted, runs, accepted, usage_bps from task_type_state where ${"task_type = (select id from task_type where name = $1) and entity = $2 and business is null"}`, ["controller.monthly_close", w.entity])).rows;
	const before = await ladder();
	const first = await reviewFails(run1);
	assert.ok(first.failed.includes(first.review) && !first.failed.includes(o.task), JSON.stringify(first.failed));
	assert.equal(await stateOf(first.review), "failed");
	assert.deepEqual((await s.admin.query("select via, accepted, reviewer, reason from task_acceptance where run = $1", [run1])).rows, [{ via: "reviewer", accepted: false, reviewer: first.owner, reason: "review_failed" }]);
	// The judgment makes the row if none was there, at the type's first level with nothing counted.
	const unmoved = before.length ? before : [{ level: "L1", level_runs: 0, level_accepted: 0, runs: 0, accepted: 0, usage_bps: "0" }];
	assert.deepEqual(await ladder(), unmoved, "L81: review_failed neither moves nor counts on the reviewed type's ladder");
	const items = await s.admin.query("select g.ref, i.source_key from improvement_signal g join improvement_item i on i.id = g.item where g.ref = any($1) order by g.ref", [[run1, first.review]]);
	assert.deepEqual(items.rows, [{ ref: first.review, source_key: "rejected/reviewer.acceptance/-" }], "L81: the failed review's improvement item is the review type's, against the review task, and the reviewed run files none");
	const one = await s.admin.query("select x.xmin::text = e.xmin::text as one from task_acceptance x join event e on e.correlation = $2 and e.type = 'task.failed' where x.run = $1", [run1, first.review]);
	assert.deepEqual(one.rows, [{ one: true }], "the rejection commits with the review's failure");
	assert.deepEqual([await stateOf(o.task), await due()], ["open", true], "the close is due its second run");
	// Judged again, the run returns its rejection: no second review opens, and the pass does not pick it up.
	const again = await production.judgeRun(run1);
	assert.ok(again.ok && again.verdict.via === "reviewer" && again.verdict.accepted === false && !again.review, JSON.stringify(again));
	assert.equal((await s.admin.query("select from task t join task_type y on y.id = t.task_type where y.name = 'reviewer.acceptance' and t.input ->> 'run' = $1", [run1])).rowCount, 1);
	// Two more runs whose reviews fail spend the close: the pass that fails the third review fails the close too, once.
	await reviewFails(await close(2));
	assert.equal(await due(), true, "two runs of three");
	const third = await reviewFails(await close(3));
	assert.ok(third.failed.includes(third.review) && third.failed.includes(o.task), JSON.stringify(third.failed));
	assert.deepEqual([await stateOf(o.task), (await events("task.failed")).filter((e) => e.task === o.task)], ["failed", [{ task: o.task, task_type: "controller.monthly_close", runs: 3 }]]);
	assert.equal(await due(), false);
	assert.ok(!(await production.judgeFinished(w.entity)).failed.includes(o.task));
	assert.equal((await events("task.failed")).filter((e) => e.task === o.task).length, 1, "a rerun of the pass changes nothing");
});
