// Batch 9's B2 and B4a (lead decision L117, interface F2), against Postgres with the real task registry and delivery: a
// role plans a task with `submit` record kind task.plan, as its creator, so G-53 holds it to a key result of its own
// scope, and moves a ticket with ticket.<event>, as the move's actor, so may() decides who makes it (G-54). Each lands in
// the call's transaction, after its agent.tool_called row, or not at all (G-70). Each run creates its own database and
// drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/plan.db.test.ts
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { type Delivery, delivery } from "../delivery/delivery.ts";
import { loadTaskTypes, REPO } from "../tasks/load.ts";
import { taskControl } from "../tasks/tasks.ts";
import { failingCommit, type Scratch, scratch } from "../treasury/fixture.ts";
import { toolServer, Unrecorded } from "./server.ts";
import { TOOL_NAMES } from "./tools.ts";

const operating = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8"));
const now = () => new Date().toISOString() as Instant;
const deadline = () => new Date(Date.now() + 2 * 86_400_000).toISOString();
// The venture's GM, QA and developer (a worker), the CEO, and the GM of another venture of the entity.
type Who = "ceo" | "gm" | "qa" | "dev" | "gmB";
const TITLE: Record<Who, string> = { ceo: "ceo", gm: "gm", qa: "qa", dev: "worker", gmB: "gm" };

let s: Scratch;
let d: Delivery;
let tasks: ReturnType<typeof taskControl>;
let server: ReturnType<typeof toolServer>;
const w = { entity: "", a: "", b: "", kr: "", krB: "" };
const role = {} as Record<Who, string>;
const runs = {} as Record<Who, { run: string; key: string }>;

// An active venture objective's key result, approved by the CEO, as T3's fixture makes one through 0025's triggers.
async function keyResult(business: string, owner: string): Promise<string> {
	const [objective, kr] = [newId("objective"), newId("key_result")];
	const due = new Date(Date.now() + 30 * 86_400_000).toISOString();
	await s.admin.query("insert into metric (name, description) values ('task_orders', 'orders, for the tool tests') on conflict do nothing");
	await s.admin.query("insert into objective (id, business, deadline, entity, level, statement, owner_role) values ($1, $2, $3, $4, 'venture', 'Reach 40 orders a month', $5)", [objective, business, due, w.entity, owner]);
	await s.admin.query("insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'task_orders', 12, 40, $3)", [kr, objective, due]);
	await s.admin.query("update objective set state = 'active', approved_by = $2, started_at = now() where id = $1", [objective, role.ceo]);
	return kr;
}

before(async () => {
	s = await scratch("toolplan");
	[w.entity, w.a, w.b] = [newId("legal_entity"), newId("business"), newId("business")];
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [w.entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), w.entity, operating]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $3, 'Quiet Hours Audio', 'operating'), ($2, $3, 'Ledger Lane', 'operating')", [w.a, w.b, w.entity]);
	const manual = newId("task_type");
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [manual]);
	for (const who of Object.keys(TITLE) as Who[]) {
		role[who] = newId("role");
		const business = who === "ceo" ? null : who === "gmB" ? w.b : w.a;
		await s.admin.query("insert into role values ($1, $2, $3)", [role[who], business, TITLE[who]]);
		const [task, run, key] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex")];
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, manual, role[who]]);
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, task, role[who], w.entity, createHash("sha256").update(key).digest("hex"), TOOL_NAMES]);
		runs[who] = { run, key };
	}
	tasks = taskControl({
		pool: s.control,
		registry: loadTaskTypes(),
		policy: operating.loop.ladder,
		briefingCap: operating.loop.briefing_max_tokens,
		review: async () => ({ reviewer: role.qa, accepted: true, reason: null }),
		tz: "UTC",
		caps: { tasks_per_role_per_day: operating.loop.fan_out.tasks_per_role_per_day, open_tasks_per_role: operating.loop.wip.open_tasks_per_role },
	});
	await tasks.sync();
	d = delivery({ pool: s.control, tasks, policy: operating });
	[w.kr, w.krB] = [await keyResult(w.a, role.gm), await keyResult(w.b, role.gmB)];
	server = toolServer({ pool: s.control, authority: null, now, tasks, tickets: d });
});
after(async () => {
	await s.drop();
});

const submit = (who: Who, record: Record<string, unknown>, on = server) => on.call({ ...runs[who], tool: "submit", input: { record } });
const refused = (r: { ok: boolean; refused?: string }) => (r.ok ? "ok" : r.refused);
const plan = (who: Who, o: Record<string, unknown> = {}) => submit(who, { kind: "task.plan", type: "gm.launch_plan", business: w.a, owner: role.gm, key_result: w.kr, input: { business: w.a }, deadline: deadline(), ...o });
const planned = async () => (await s.admin.query("select count(*)::int as n from task t join task_type y on y.id = t.task_type where y.name = 'gm.launch_plan'")).rows[0].n as number;

test("B2: a role plans a task with submit task.plan, as its creator, citing a key result of its own venture; T3's refusals stand", async () => {
	const r = await plan("gm");
	assert.equal(r.ok, true, JSON.stringify(r));
	const task = (r as { result: { task: string } }).result.task;
	const row = (await s.admin.query("select t.business, t.owner_role, t.key_result, t.priority from task t where t.id = $1", [task])).rows[0];
	assert.deepEqual(row, { business: w.a, owner_role: role.gm, key_result: w.kr, priority: "P1" });
	const created = (await s.admin.query("select payload from event where type = 'task.created' and payload ->> 'task' = $1", [task])).rows;
	assert.deepEqual(created.map((e) => e.payload.by), [role.gm], "the task's creator is the role that planned it");
	// G-53 (T3, L98, L98a): a planned task cites a key result of an active objective of its own business.
	assert.equal(refused(await submit("gm", { kind: "task.plan", type: "gm.launch_plan", business: w.a, owner: role.gm, input: { business: w.a }, deadline: deadline() })), "no_key_result");
	assert.equal(refused(await plan("gm", { key_result: w.krB })), "unknown_key_result");
	assert.equal(refused(await plan("gm", { key_result: newId("key_result") })), "unknown_key_result");
	// The other venture's GM creates no task of this one, and tasks.open's own refusals reach the role.
	assert.equal(refused(await plan("gmB", { key_result: w.krB })), "business_mismatch");
	assert.equal(refused(await plan("gm", { type: "gm.no_such_type" })), "unknown_task_type");
	assert.equal(refused(await plan("gm", { input: {} })), "bad_input");
	assert.equal(refused(await plan("gm", { priority: "P0" })), "priority_above_type");
	for (const bad of [{ deadline: "soon" }, { business: undefined }, { owner: 7 }, { key_result: null }, { parent: "task_x" }]) assert.equal(refused(await plan("gm", bad)), "bad_input", JSON.stringify(bad));
	assert.equal(await planned(), 1, "a refused plan opened a task");
	assert.equal(refused(await submit("gm", { kind: "task.plan" }, toolServer({ pool: s.control, authority: null, now }))), "unavailable");
});

test("G-70: a planned task lands with its call's record, or not at all", async () => {
	const n = await planned();
	const record = { kind: "task.plan", type: "gm.launch_plan", business: w.a, owner: role.gm, key_result: w.kr, input: { business: w.a }, deadline: deadline() };
	await assert.rejects(submit("gm", record, toolServer({ pool: failingCommit(s.control), authority: null, now, tasks })), Unrecorded);
	assert.equal(await planned(), n, "a planned task committed without its call");
	assert.equal((await submit("gm", record)).ok, true);
	assert.equal(await planned(), n + 1);
});

async function file(): Promise<string> {
	const f = await d.file({ entity: w.entity, business: w.a, by: role.qa, kind: "bug", severity: "S3", breaks: [], summary: "The signup button does nothing", source: "release_check", found_by: "qa.release_check", evidence: { step: "click signup" }, key_result: null, at: now() });
	assert.equal(f.ok, true, JSON.stringify(f));
	return (f as { ticket: string }).ticket;
}
const stateOf = async (t: string) => (await s.admin.query("select state from ticket where id = $1", [t])).rows[0].state as string;
const moved = (state: string) => ({ ok: true, result: { state, checkout_held: false } });

test("B4a: roles move a ticket with submit ticket.<event>, as the move's actor, and may() decides who (G-54, SOD-11)", async () => {
	const t = await file();
	const move = (who: Who, event: string, o: Record<string, unknown> = {}) => submit(who, { kind: `ticket.${event}`, ticket: t, ...o });
	const triage = { severity: "S3", breaks: [], owner: role.dev };
	assert.equal(refused(await move("dev", "triage", triage)), "not_qa_or_gm");
	assert.equal(refused(await move("gmB", "triage", triage)), "not_qa_or_gm");
	assert.equal(refused(await move("qa", "wont_fix", { reason: "cosmetic" })), "not_gm");
	assert.deepEqual(await move("qa", "triage", triage), moved("triaged"));
	assert.equal(refused(await move("gm", "claim")), "not_owner");
	assert.deepEqual(await move("dev", "claim"), moved("in_progress"));
	assert.equal(refused(await move("qa", "open_review", { pull_request: "!7" })), "not_claimant");
	assert.deepEqual(await move("dev", "open_review", { pull_request: "!7" }), moved("in_review"));
	// Only control records the release: every role's ship is refused, and control's own moves the ticket on.
	for (const who of ["dev", "qa", "gm"] as Who[]) assert.equal(refused(await move(who, "ship", { release: "rel_a" })), "not_control", who);
	assert.equal(await stateOf(t), "in_review");
	assert.equal((await d.ship({ entity: w.entity, ticket: t, release: "rel_a", at: now() })).ok, true);
	assert.equal(refused(await move("dev", "verify", { check: { passed: true, on: "rel_a" } })), "self_verification");
	assert.equal(refused(await move("qa", "verify", { check: { passed: true, on: "rel_b" } })), "check_not_passed");
	assert.deepEqual(await move("qa", "verify", { check: { passed: true, on: "rel_a" } }), moved("closed"));
	assert.equal(refused(await move("dev", "reopen", { evidence: { step: "click signup" } })), "not_qa_or_gm");
	assert.deepEqual(await move("qa", "reopen", { evidence: { step: "click signup", seen: "nothing" } }), moved("triaged"));
	assert.deepEqual(await move("gm", "wont_fix", { reason: "The page is being replaced" }), moved("wont_fix"));
	const dup = await file();
	assert.equal(refused(await submit("dev", { kind: "ticket.mark_duplicate", ticket: dup, of: t })), "not_qa_or_gm");
	// A duplicate names a ticket of its own venture. Any other is refused, and the refused call keeps its record (G-70).
	const other = await d.file({ entity: w.entity, business: w.b, by: role.gmB, kind: "bug", severity: "S3", breaks: [], summary: "The other venture's button", source: "release_check", found_by: "gm.release_approval", evidence: { step: "click" }, key_result: null, at: now() });
	const calls = async () => (await s.admin.query("select count(*)::int as n from event where type = 'agent.tool_called' and payload ->> 'run' = $1", [runs.gm.run])).rows[0].n as number;
	const n = await calls();
	const wrong = [newId("ticket"), (other as { ticket: string }).ticket, dup, 7, null];
	for (const of of wrong) assert.equal(refused(await submit("gm", { kind: "ticket.mark_duplicate", ticket: dup, of })), "bad_duplicate", String(of));
	assert.equal(await calls(), n + wrong.length, "a refused duplicate left no agent.tool_called");
	assert.deepEqual(await submit("gm", { kind: "ticket.mark_duplicate", ticket: dup, of: t }), moved("duplicate"));
	// Each move's event names the role that made it; control's ship names no role.
	const actors = (await s.admin.query("select split_part(actor, '@', 1) as actor, payload ->> 'to' as to from event where type = 'ticket.transitioned' and payload ->> 'ticket' = $1 order by seq", [t])).rows.filter((e) => e.to !== "verifying");
	assert.deepEqual(actors, [
		{ actor: role.qa, to: "new" },
		{ actor: role.qa, to: "triaged" },
		{ actor: role.dev, to: "in_progress" },
		{ actor: role.dev, to: "in_review" },
		{ actor: role.qa, to: "closed" },
		{ actor: role.qa, to: "triaged" },
		{ actor: role.gm, to: "wont_fix" },
	]);
	// A malformed move reaches nothing; a ticket of no venture of the entity is unknown; filing is not a move.
	for (const [event, o] of [["claim", { ticket: 7 }], ["claim", { note: "x" }], ["open_review", {}], ["verify", { check: { passed: "yes", on: "rel_a" } }], ["verify", { check: null }]] as const)
		assert.equal(refused(await move("dev", event, o)), "bad_input", `${event} ${JSON.stringify(o)}`);
	assert.equal(refused(await submit("dev", { kind: "ticket.claim", ticket: newId("ticket") })), "unknown_ticket");
	assert.equal(refused(await submit("qa", { kind: "ticket.close", ticket: t })), "unknown_kind");
	assert.equal(refused(await submit("qa", { kind: "ticket.claim", ticket: t }, toolServer({ pool: s.control, authority: null, now }))), "unavailable");
	assert.equal(await stateOf(dup), "duplicate");
});

test("G-70: a ticket move lands with its call's record, or not at all", async () => {
	const t = await file();
	await assert.rejects(submit("qa", { kind: "ticket.triage", ticket: t, severity: "S2", breaks: [], owner: role.dev }, toolServer({ pool: failingCommit(s.control), authority: null, now, tickets: d })), Unrecorded);
	assert.equal(await stateOf(t), "new", "a ticket moved without its call");
	assert.deepEqual(await submit("qa", { kind: "ticket.triage", ticket: t, severity: "S2", breaks: [], owner: role.dev }), moved("triaged"));
});
