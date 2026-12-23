// Questions between roles and tasks that wait, through the agent tools, against Postgres
// (docs/spec/04-authority.md#escalating-a-question, docs/spec/14-operating-loop.md#what-a-task-waits-on, L130). Each run
// creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/consult.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { type BusinessId, type LegalEntityId, newId, type OwnerExceptionId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { reads } from "../../console/read.ts";
import { authority } from "../authority/authority.ts";
import { passOverdue } from "../tasks/consult.ts";
import { loadTaskTypes } from "../tasks/load.ts";
import { dueRuns } from "../tasks/tasks.ts";
import { reopen } from "../tasks/wait.ts";
import { type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { joinable } from "./joined.ts";
import { records } from "./records.ts";
import { toolServer } from "./server.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const TZ = "UTC";
const H = 3_600_000;
const at = (ms: number) => new Date(ms).toISOString() as Instant;
// Monday 7 December 2026, 10:00: a business day later is the same time on Tuesday.
const START = Date.parse("2026-12-07T10:00:00.000Z");
let t = START;
const now = () => at(t);
const TITLES = ["owner", "ceo", "director", "gm", "worker", "compliance"] as const satisfies readonly RoleTitle[];
type Title = (typeof TITLES)[number];
const keys = { owner: generateKeyPairSync("ed25519"), signing: generateKeyPairSync("ed25519") };

let s: Scratch;
let server: ReturnType<typeof toolServer>;
let a: ReturnType<typeof authority>;
const entity = newId("legal_entity") as LegalEntityId;
const business = newId("business") as BusinessId;
const type = newId("task_type");
const role = Object.fromEntries(TITLES.map((x) => [x, newId("role")])) as Record<Title, RoleId>;

before(async () => {
	s = await scratch("consulttool");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture', 'operating')", [business, entity]);
	await s.admin.query("insert into task_type (id, name, automation_level, result_kind) values ($1, $1, 'manual', 'work.done')", [type]);
	for (const x of TITLES) await s.admin.query("insert into role values ($1, $2, $3)", [role[x], x === "gm" || x === "worker" ? business : null, x]);
	// The director's pool holds the venture. The rows skip the triggers that weigh a pool against its share.
	const c = await s.admin.connect();
	await c.query("begin; set local session_replication_role = replica");
	await c.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, 'claude-a', 'venture', $2, $3, 100, $4, now())", [entity, business, role.director, role.ceo]);
	await c.query("commit");
	c.release();
	const joined = joinable(s.control);
	a = authority({ pool: s.control, entity, ownerKey: keys.owner.publicKey, signingKey: keys.signing.privateKey, operating, claims: async () => new Map() });
	const { questions_per_task, waits_per_task } = operating.loop.inbox;
	server = toolServer({ pool: joined.pool, authority: a, now, records: records({ joined, entity, tz: TZ, registry: loadTaskTypes() } as never), asks: { tz: TZ, questions_per_task, waits_per_task } });
});
after(() => s.drop());

type Reply = { ok: boolean; result?: any; refused?: string; message?: string };
async function newTask(by: Title, on: string | null = by === "gm" || by === "worker" ? business : null): Promise<string> {
	const id = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, $5)", [id, on, type, role[by], at(t + 24 * H)]);
	return id;
}
// One run of a task: its tools, and its end.
async function run(by: Title, task?: string) {
	const mine = task ?? (await newTask(by));
	const [id, key] = [newId("agent_run"), randomBytes(16).toString("hex")];
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools, started_at) values ($1, $2, $3, $4, $5, false, '{query,decide,consult,report,request_action}', $6)", [id, mine, role[by], entity, createHash("sha256").update(key).digest("hex"), now()]);
	const tool = (name: string) => async (input: object) => (await server.call({ run: id, key, tool: name, input })) as Reply;
	const end = () => s.admin.query("update agent_run set finished_at = $2, outcome = 'succeeded' where id = $1", [id, now()]);
	return { id, task: mine, query: tool("query"), decide: tool("decide"), consult: tool("consult"), report: tool("report"), end };
}
const asked = async (r: Promise<Reply>): Promise<string> => {
	const x = await r;
	assert.equal(x.ok, true, x.message);
	return x.result.consult;
};
const row = async (id: string) => (await s.admin.query("select asked_to, hop, answer, answered_by, lapsed_at, due_at, owner_exception from consult where id = $1", [id])).rows[0];
const state = async (task: string) => (await s.admin.query("select state from task where id = $1", [task])).rows[0].state;
const events = async (task: string) => (await s.admin.query("select type from event where correlation = $1 and type not like 'agent.%' order by seq", [task])).rows.map((r) => r.type);

test("04: a task asks a role, only that role answers, once, and the asker reads the answer in its task", async () => {
	const worker = await run("worker");
	const r = await worker.consult({ to: "gm", question: "Do we ship to Canada?" });
	assert.deepEqual([r.ok, r.result?.asked, r.result?.due_at], [true, "gm", at(START + 24 * H)], r.message);
	const q = r.result.consult;
	assert.equal((await row(q)).asked_to, role.gm);
	const gm = await run("gm");
	assert.equal((await (await run("ceo")).decide({ request: q, decision: { answer: "yes" } })).refused, "not_asked");
	assert.equal((await worker.decide({ request: q, decision: { answer: "yes" } })).refused, "not_yours", "a worker answers no question");
	for (const decision of [{}, { answer: " " }, { answer: "yes", outcome: "escalated" }, { outcome: "approved" }]) assert.equal((await gm.decide({ request: q, decision })).refused, "bad_input", JSON.stringify(decision));
	assert.equal((await gm.decide({ request: q, decision: { answer: "Not yet." } })).ok, true);
	assert.equal((await gm.decide({ request: q, decision: { answer: "Yes." } })).refused, "unknown_question", "an answer never changes");
	const seen = (await worker.query({ view: "task" })).result.questions;
	assert.deepEqual(seen.map((x: any) => [x.consult, x.asked, x.state, x.answer, x.answered_by]), [[q, "gm", "answered", "Not yet.", "gm"]]);
	assert.deepEqual(await events(worker.task), ["specialist.consulted", "consult.answered"]);
	await assert.rejects(s.control.query("update consult set answer = 'Yes.' where id = $1", [q]), /is closed/);
});

test("04: a question names a role that exists, a business the asker has, and no more than the policy's open ones", async () => {
	const [worker, ceo] = [await run("worker"), await run("ceo")];
	for (const [who, input, why] of [
		[worker, { to: "owner", question: "?" }, "unknown_role"],
		[worker, { question: "?" }, "unknown_role"],
		[worker, { to: "gm" }, "bad_input"],
		[worker, { to: "gm", question: "x".repeat(4_001) }, "bad_input"],
		[worker, { to: "gm", question: "?", urgent: true }, "bad_input"],
		[worker, { to: "gm", question: "?", business: newId("business") }, "unknown_business"],
		[worker, { to: "controller", question: "?" }, "no_holder"],
		[ceo, { to: "gm", question: "?" }, "no_holder"],
		[ceo, { to: "ceo", question: "?" }, "own_role"],
	] as const)
		assert.equal((await who.consult(input)).refused, why, JSON.stringify(input).slice(0, 80));
	assert.equal((await ceo.consult({ to: "gm", question: "Is the site up?", business })).result?.asked, "gm");
	assert.equal((await ceo.consult({ to: "director", question: "Is the pool spent?", business })).result?.asked, "director");
	for (let n = 0; n < operating.loop.inbox.questions_per_task; n++) await asked(worker.consult({ to: "gm", question: `Question ${n}?` }));
	assert.equal((await worker.consult({ to: "gm", question: "One more?" })).refused, "too_many_questions");
});

test("11: a question joins an open case of the asker's venture and shows in the case, and Compliance hands one to its own specialty", async () => {
	const compliance = await run("compliance");
	const [open, decided, elsewhere] = [newId("compliance_case"), newId("compliance_case"), newId("compliance_case")];
	const other = newId("business");
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Other', 'operating')", [other, entity]);
	for (const [id, st, b] of [[open, "open", business], [decided, "decided", business], [elsewhere, "open", other]]) await s.admin.query("insert into compliance_case (id, business, state) values ($1, $2, $3)", [id, b, st]);
	const worker = await run("worker");
	const r = await worker.consult({ case: open, question: "Does the refund term need a cooling-off period?" });
	assert.deepEqual([r.result?.asked, (await row(r.result.consult)).asked_to], ["compliance", role.compliance]);
	assert.equal((await worker.consult({ case: decided, question: "?" })).refused, "case_decided");
	assert.equal((await worker.consult({ case: elsewhere, question: "?" })).refused, "unknown_case", "another venture's case is not the worker's");
	assert.equal((await worker.consult({ case: open, to: "gm", question: "?" })).refused, "bad_input");
	const law = await compliance.consult({ case: open, to: "us-law", question: "Which state's rule applies?" });
	assert.equal(law.result?.asked, "us-law");
	assert.equal((await compliance.consult({ to: "compliance", question: "?" })).refused, "own_role");
});

test("04: a question passed up or past its due time goes one level up, and lapses when the level above is the asker", async () => {
	const worker = await run("worker");
	const q = await asked(worker.consult({ to: "gm", question: "May we match the price?" }));
	assert.deepEqual((await (await run("gm")).decide({ request: q, decision: { outcome: "escalated" } })).result, { consult: q, passed_to: "director" });
	assert.deepEqual([(await row(q)).asked_to, (await row(q)).hop], [role.director, 2]);
	assert.ok(!(await passOverdue(s.control, { entity, tz: TZ, at: now() })).includes(q), "it is not due yet");
	t += 24 * H;
	assert.ok((await passOverdue(s.control, { entity, tz: TZ, at: now() })).includes(q));
	assert.deepEqual([(await row(q)).asked_to, (await row(q)).hop, at((await row(q)).due_at.getTime())], [role.ceo, 3, at(t + 24 * H)]);
	// The CEO asked the director, whose supervisor is the CEO.
	const ceo = await run("ceo");
	const back = await asked(ceo.consult({ to: "director", question: "Is the pool spent?", business }));
	assert.deepEqual((await (await run("director")).decide({ request: back, decision: { outcome: "escalated" } })).result.passed_to, "nobody");
	assert.ok((await row(back)).lapsed_at);
	assert.match((await ceo.query({ view: "task" })).result.questions[0].state, /^nobody answered/);
});

test("04: a question no role answers becomes an owner exception, and the owner clears it only with an answer", async () => {
	const worker = await run("worker");
	const q = await asked(worker.consult({ to: "ceo", question: "Do we enter a new market?" }));
	assert.equal((await (await run("ceo")).decide({ request: q, decision: { outcome: "escalated" } })).result.passed_to, "owner");
	const ox = (await row(q)).owner_exception as OwnerExceptionId;
	t += 10 * 24 * H;
	await passOverdue(s.control, { entity, tz: TZ, at: now() });
	assert.equal((await row(q)).asked_to, role.owner, "the owner's question stays the owner's");
	const item = (await reads(s.control, entity).batch(now())).find((x) => x.exception === ox)!;
	assert.deepEqual(item.question, { text: "Do we enter a new market?", asked_by: "worker" });
	const clear = (extra: object) => a.clearException({ exception: ox, owner: role.owner, minutes: 2, at: now(), ...extra });
	assert.deepEqual(await clear({}), { ok: false, reason: "answer_missing" });
	assert.deepEqual(await clear({ answer: "  " }), { ok: false, reason: "invalid_answer" });
	assert.equal((await clear({ answer: "Not this year." })).ok, true);
	assert.deepEqual([(await row(q)).answer, (await row(q)).answered_by], ["Not this year.", role.owner]);
	const plain = newId("owner_exception");
	await s.admin.query("insert into owner_exception (id, business, deadline, act, opened_at) values ($1, $2, $3, 'Sign a form', $4)", [plain, business, at(t + H), now()]);
	assert.deepEqual(await a.clearException({ exception: plain as OwnerExceptionId, owner: role.owner, minutes: 2, at: now(), answer: "x" }), { ok: false, reason: "no_question" });
});

test("03: a blocked task waits, due no run, until what it waits on is settled, and the blocked run is no attempt", async () => {
	const first = await run("worker");
	const q = await asked(first.consult({ to: "gm", question: "Which plan?" }));
	const other = await newTask("gm");
	for (const [body, why] of [
		[{ waits_on: [], reason: "x" }, "bad_input"],
		[{ waits_on: [q] }, "bad_input"],
		[{ waits_on: [q, q], reason: "x" }, "bad_input"],
		[{ waits_on: [newId("consult")], reason: "x" }, "not_a_record"],
		[{ waits_on: [first.task], reason: "x" }, "not_a_record"],
		[{ waits_on: ["clm_1"], reason: "x" }, "not_a_record"],
	] as const)
		assert.equal((await first.report({ kind: "task.blocked", body })).refused, why, JSON.stringify(body));
	assert.equal(await state(first.task), "open", "a refused wait leaves the task as it was");
	assert.equal((await first.report({ kind: "task.blocked", body: { waits_on: [q, other], reason: "the price depends on the plan" } })).ok, true);
	assert.equal((await first.report({ kind: "work.done", body: {} })).refused, "task_waits");
	await first.end();
	assert.equal(await state(first.task), "waiting");
	assert.equal(await dueRuns(s.control, first.task), null);
	const again = () => reopen(s.control, { entity, at: now(), days: operating.loop.inbox.wait_days });
	assert.deepEqual(await again(), []);
	assert.equal((await (await run("gm")).decide({ request: q, decision: { answer: "The small one." } })).ok, true);
	assert.deepEqual(await again(), [], "one of the two is still open");
	await s.admin.query("update task set state = 'cancelled' where id = $1", [other]);
	assert.deepEqual(await again(), [first.task]);
	assert.deepEqual([await state(first.task), await dueRuns(s.control, first.task)], ["open", 0], "the blocked run is no attempt");
	const next = await run("worker", first.task);
	const seen = (await next.query({ view: "task" })).result;
	assert.deepEqual([seen.questions[0].answer, seen.waited_on.map((w: any) => [w.item, w.ended_at !== null])], ["The small one.", [[q, true], [other, true]].sort()]);
	assert.equal((await next.report({ kind: "task.blocked", body: { waits_on: [q], reason: "x" } })).refused, "settled");
	assert.equal((await next.report({ kind: "work.done", body: {} })).ok, true);
	assert.equal((await next.report({ kind: "task.blocked", body: { waits_on: [await newTask("gm")], reason: "x" } })).refused, "already_reported");
	assert.deepEqual((await events(first.task)).filter((e) => e.startsWith("task.")), ["task.waiting", "task.reopened"]);
});

test("03: a wait ends after loop.inbox.wait_days, and a task waits at most loop.inbox.waits_per_task times", async () => {
	const task = await newTask("worker");
	const slow = await newTask("gm");
	const { wait_days, waits_per_task } = operating.loop.inbox;
	for (let n = 0; n < waits_per_task; n++) {
		const r = await run("worker", task);
		assert.equal((await r.report({ kind: "task.blocked", body: { waits_on: [slow], reason: `wait ${n}` } })).ok, true);
		await r.end();
		t += wait_days * 24 * H - 1;
		assert.deepEqual(await reopen(s.control, { entity, at: now(), days: wait_days }), []);
		t += 1;
		assert.deepEqual(await reopen(s.control, { entity, at: now(), days: wait_days }), [task]);
	}
	const e = (await s.admin.query("select payload from event where correlation = $1 and type = 'task.reopened' order by seq desc limit 1", [task])).rows[0].payload;
	assert.deepEqual([e.settled, e.unsettled], [[], [slow]]);
	const last = await run("worker", task);
	assert.equal((await last.report({ kind: "task.blocked", body: { waits_on: [slow], reason: "again" } })).refused, "too_many_waits");
});
