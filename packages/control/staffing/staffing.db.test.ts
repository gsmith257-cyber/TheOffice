// Staffing and gate G-38 on Postgres. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/staffing/staffing.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import type { DecisionOutcome } from "../../core/authority/decision.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId, type StaffingRequestId, type TaskId } from "../../core/ids.ts";
import { context, files, taskType } from "../../core/tasks/fixture.ts";
import { loadRegistry } from "../../core/tasks/registry.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { parsePolicy, type StaffingFacts } from "../../core/staffing/staffing.ts";
import { after, before, test } from "../../db/db-test.ts";
import { authority } from "../authority/authority.ts";
import { loop } from "../loop/store.ts";
import { limitsOf } from "../loop/watchdog.ts";
import { toolServer } from "../tools/server.ts";
import { close, type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { openTreasury } from "../treasury/treasury.ts";
import { retireIdle, staffing, watchStaffing } from "./staffing.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const policy = ((p) => (p.ok ? p.value : assert.fail(p.errors.join("; "))))(parsePolicy(operating));
// Support task types at three tiers, and a finance one under another skill.
const typeFiles = files(
	taskType("support.reply", { role: "worker", skill: "support", tier: "fast" }),
	taskType("qa.release_check", { role: "worker", skill: "qa", tier: "fast" }),
	taskType("support.triage", { role: "worker", skill: "support", tier: "strong" }),
	taskType("support.escalation", { role: "worker", skill: "support", tier: "frontier" }),
	taskType("finance.match", { role: "worker", skill: "accounting-clerk", tier: "fast" }),
);
const registry = ((r) => (r.ok ? r.registry : assert.fail(r.errors.join("; "))))(loadRegistry(typeFiles, context(typeFiles)));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const DAY = 86_400_000;
const T0 = new Date().toISOString() as Instant;
const after_ = (t: Instant, ms: number) => new Date(Date.parse(t) + ms).toISOString() as Instant;
const WEEK = after_(T0, 7 * DAY);
const approve: DecisionOutcome = { outcome: "approved", expires_at: WEEK };
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
const TITLES: RoleTitle[] = ["owner", "ceo", "controller", "gm", "research_lead", "independent_reviewer"];
const why = { accepted_per_month: 40, queued_tasks: 12 };

let s: Scratch;
let routes = 0;
before(async () => {
	s = await scratch("staffing");
});
after(async () => {
	await s.drop();
});

// One entity with an open treasury, one venture, a role per title, a route of its own, the CEO's staff delegation, and
// 400 bps of the route assigned to the venture and 600 to research.
async function world() {
	const entity = newId("legal_entity") as LegalEntityId;
	const business = newId("business") as BusinessId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	const role = Object.fromEntries(TITLES.map((t) => [t, newId("role") as RoleId])) as Record<RoleTitle, RoleId>;
	for (const t of TITLES) await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "gm" ? business : null, t]);
	const route = `route-${process.pid}-${++routes}`;
	await s.admin.query("insert into plan_account (id, tool, route_order) values ($1, 'claude-code', $2)", [route, process.pid * 100 + routes]);
	const tty = newId("task_type");
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	const ventureTask = newId("task") as TaskId;
	const researchTask = newId("task") as TaskId;
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day'), ($5, null, $3, $6, now() + interval '1 day')", [ventureTask, business, tty, role.gm, researchTask, role.research_lead]);
	await openTreasury(s.control, entity);
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	for (const t of ["ceo", "gm"] as const) ok(await a.delegate(signDocument({ role: role[t], kind: "staff", scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	const x = staffing({ pool: s.control, entity, authority: a, registry, policy });
	ok(await x.assign({ by: role.ceo, target: { kind: "venture", business }, route, amount_bps: 400, at: T0 }));
	ok(await x.assign({ by: role.ceo, target: { kind: "department", department: "research" }, route, amount_bps: 600, at: T0 }));
	const venture = { kind: "venture" as const, business };
	const hire = (over: Record<string, unknown> = {}) => x.hire({ by: role.gm, holder: venture, skill: "support", task_types: ["support.reply"], route, allowance_bps: 100, at: T0, ...over });
	const request = (over: Record<string, unknown> = {}) => x.request({ by: role.gm, task: ventureTask, act: "hire", holder: venture, skill: "support", task_types: ["support.reply"], route, allowance_bps: 500, justification: why, expires_at: WEEK, at: T0, ...over });
	const events = async (type: string) => (await s.admin.query("select payload from event where entity = $1 and type = $2 order by seq", [entity, type])).rows.map((r) => r.payload);
	const facts = async (stf: StaffingRequestId): Promise<StaffingFacts> => (await s.admin.query("select facts from staffing_request where id = $1", [stf])).rows[0].facts;
	const hop = async (stf: StaffingRequestId) => (await s.admin.query("select h.approvers from approval_hop h join staffing_request r on r.action_request = h.action_request where r.id = $1 order by h.hop desc limit 1", [stf])).rows[0]?.approvers;
	const workers = async () => (await s.admin.query("select role, state, allowance_bps, retired_reason from worker where entity = $1 order by hired_at, role", [entity])).rows;
	const allowance = async () => Number((await s.admin.query("select amount_bps from staffing_allowance where entity = $1 and business = $2", [entity, business])).rows[0]?.amount_bps);
	return { entity, business, role, route, ventureTask, researchTask, a, x, venture, hire, request, events, facts, hop, workers, allowance };
}
type W = Awaited<ReturnType<typeof world>>;

async function answer(w: W, stf: StaffingRequestId, over: Partial<StaffingFacts> = {}) {
	return w.x.input({ by: w.role.controller, request: stf, input: { facts: { ...(await w.facts(stf)), ...over }, recommendation: "approve", reason: "the route has room this week" }, at: T0 });
}

// A decision written straight to the table, past control, by the approver given.
const directDecision = (w: W, approver: RoleId, request: string) =>
	s.control.query(
		"insert into decision (id, action_request, requester, digest, approver, outcome, decided_at, expires_at, policy_version) select $1, q.id, q.requester, q.digest, $2, 'approved', now(), now() + interval '1 day', (select id from policy_version where entity = $3) from action_request q where q.id = $4",
		[newId("decision"), approver, w.entity, request],
	);

test("Result: a GM hires a worker for a task type within its allowance. A request beyond it reaches the CEO with the Controller's input attached", async () => {
	const w = await world();
	// The policy in force holds treasury keys only, as publishPolicy keeps it, so every staffing number here comes from
	// the operating policy in staffing's config.
	assert.equal((await s.admin.query("select document from policy_version where entity = $1", [w.entity])).rows[0].document.staffing, undefined);
	const hired = ok(await w.hire());
	assert.deepEqual((await w.workers()).map((r) => [r.role, r.state, r.allowance_bps]), [[hired.worker, "active", 100]]);
	const decided = await w.events("staffing.decided");
	assert.equal(decided.length, 3);
	assert.deepEqual([decided[2].staffing_request, decided[2].decider, decided[2].by], [hired.request, "self", w.role.gm]);
	assert.equal((await w.events("worker.hired"))[0].worker, hired.worker);
	// 300 left of 400; the next hire asks 500, so it goes up.
	const filed = ok(await w.request());
	assert.equal(filed.decider, "ceo");
	assert.deepEqual(await w.hop(filed.request), ["ceo"]);
	const f = await w.facts(filed.request);
	assert.equal(f.request, filed.request);
	assert.deepEqual(
		f.allowances.map((x) => [x.holder, x.amount_bps, x.assigned_bps]),
		[
			[`department:research`, 600, 0],
			[`venture:${w.business}`, 400, 100],
		],
	);
	assert.deepEqual(f.workers.map((x) => x.worker), [hired.worker]);
	assert.equal(f.cash_cost_cents, 0);
	ok(await answer(w, filed.request));
	const done = ok(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: approve, at: T0 }));
	assert.equal(done.state, "approved");
	// The venture's allowance rose by the 200 it lacked, from the CEO pool, and the worker is hired.
	assert.equal(await w.allowance(), 600);
	assert.deepEqual((await w.workers()).map((r) => r.allowance_bps), [100, 500]);
	assert.equal((await w.events("worker.hired")).length, 2);
});

test("a QA hire's identity carries the title qa, which release checks and ticket checks ask for, and every other hire's is worker", async () => {
	const w = await world();
	const title = async (role: string) => (await s.admin.query("select name, business from role where id = $1", [role])).rows[0];
	assert.deepEqual(await title(ok(await w.hire()).worker), { name: "worker", business: w.business });
	assert.deepEqual(await title(ok(await w.hire({ skill: "qa", task_types: ["qa.release_check"] })).worker), { name: "qa", business: w.business });
});

// A plan account whose report says its week resets more than seven days ahead names no week, as with no report, so
// the CEO's facts give the route no reset and the no-week forecast.
test("Unit: a request's facts give a route whose reported reset is ten days ahead no week_resets_at and the no-week forecast", async () => {
	const w = await world();
	await s.admin.query("update plan_account set used_bps = 700, week_resets_at = $2, reported_at = $3 where id = $1", [w.route, after_(T0, 10 * DAY), T0]);
	const filed = ok(await w.request());
	const route = (await w.facts(filed.request)).routes.find((r) => r.route === w.route);
	assert.deepEqual(route && { week_resets_at: route.week_resets_at, used_bps: route.used_bps, forecast_bps: route.forecast_bps }, { week_resets_at: null, used_bps: 700, forecast_bps: 700 });
});

test("Unit: a GM hire that would push the venture's worker allowances past its staffing allowance is refused, by control and by the database", async () => {
	const w = await world();
	ok(await w.hire({ allowance_bps: 300 }));
	assert.equal(reason(await w.hire({ allowance_bps: 101 })), "over_allowance");
	ok(await w.hire({ allowance_bps: 100 }));
	assert.equal(reason(await w.hire({ allowance_bps: 1 })), "over_allowance");
	// A direct write past the allowance is refused by the trigger.
	const stf = (await s.admin.query("select request from worker where entity = $1 limit 1", [w.entity])).rows[0].request;
	const extra = newId("role");
	await s.admin.query("insert into role values ($1, $2, 'worker')", [extra, w.business]);
	await assert.rejects(
		s.control.query(
			"insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at) values ($1, $2, $3, 'support', '{support.reply}', 'fast', $4, 1, 'active', $5, $6, now())",
			[extra, w.entity, w.business, w.route, w.role.gm, stf],
		),
		/workers would hold 401 of an allowance of 400 bps/,
	);
	// And an allowance lowered below its workers is refused.
	assert.equal(reason(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: w.business }, route: w.route, amount_bps: 399, at: T0 })), "below_assigned");
	await assert.rejects(s.control.query("update staffing_allowance set amount_bps = 399 where business = $1", [w.business]), /below the 400 bps its workers hold/);
});

test("Unit: with no director, a GM's request beyond its allowance routes to the CEO", async () => {
	const w = await world();
	const filed = ok(await w.request({ allowance_bps: 401 }));
	assert.equal(filed.decider, "ceo");
	assert.deepEqual(await w.hop(filed.request), ["ceo"]);
	const [requested] = await w.events("staffing.requested");
	assert.deepEqual([requested.staffing_request, requested.decider, requested.need_bps], [filed.request, "ceo", 1]);
	// A request the GM could decide alone is not filed.
	assert.equal(reason(await w.request({ allowance_bps: 400 })), "within_authority");
	// A department's request goes to the CEO too.
	const dept = ok(await w.x.request({ by: w.role.research_lead, task: w.researchTask, act: "allowance", holder: { kind: "department", department: "research" }, route: w.route, allowance_bps: 50, justification: why, expires_at: WEEK, at: T0 }));
	assert.deepEqual(await w.hop(dept.request), ["ceo"]);
	// Only the holder's own manager files for it.
	assert.equal(reason(await w.x.request({ by: w.role.research_lead, task: w.researchTask, act: "allowance", holder: w.venture, route: w.route, allowance_bps: 50, justification: why, expires_at: WEEK, at: T0 })), "not_manager");
	// The watchdog's input check reads both, as requests that wait on the CEO without the Controller's answer.
	const waiting = (await watchStaffing(s.control, w.entity, T0)).requests.map((r) => [r.id, r.answered]);
	assert.deepEqual(waiting.sort(), [[filed.request, false], [dept.request, false]].sort());
	// An agent's own staffing.request draft names no filed request.
	assert.equal(reason(await w.a.submit({ requester: w.role.gm, task: w.ventureTask, draft: { kind: "staffing.request", entity: w.entity, business: w.business, expires_at: WEEK, staffing: newId("staffing_request") }, at: T0 })), "not_filed");
});

test("Unit: a CEO staffing decision without the Controller's input is refused, by authority and by the database (SOD-09)", async () => {
	const w = await world();
	const filed = ok(await w.request());
	assert.equal(reason(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: approve, at: T0 })), "controller_input_missing");
	await assert.rejects(directDecision(w, w.role.ceo, filed.action_request), /cites the Controller's input/);
	assert.deepEqual(await w.workers(), []);
	// G-38: an input stating a route balance different from the ledger is refused, by control and by the trigger.
	const f = await w.facts(filed.request);
	const off = { ...f, routes: f.routes.map((r) => ({ ...r, used_bps: r.used_bps + 1 })) };
	assert.equal(reason(await answer(w, filed.request, { routes: off.routes })), "facts_mismatch");
	await assert.rejects(s.control.query("insert into staffing_input values ($1, $2, $3, 'approve', 'x', now())", [filed.request, w.role.controller, off]), /differ from the StaffingFacts snapshot/);
	// Only the Controller answers the consult.
	assert.equal(reason(await w.x.input({ by: w.role.ceo, request: filed.request, input: { facts: f, recommendation: "approve", reason: "x" }, at: T0 })), "not_controller");
	await assert.rejects(s.control.query("insert into staffing_input values ($1, $2, $3, 'approve', 'x', now())", [filed.request, w.role.ceo, f]), /only the Controller answers the consult/);
	ok(await answer(w, filed.request));
	assert.equal(reason(await answer(w, filed.request)), "already_answered");
	ok(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: approve, at: T0 }));
	// A decided request takes no input.
	assert.equal(reason(await answer(w, filed.request)), "wrong_state");
});

test("Unit: a sixth worker in one venture is refused, and so is a GM's frontier-tier hire", async () => {
	const w = await world();
	for (let i = 0; i < 5; i++) ok(await w.hire({ allowance_bps: 10 }));
	assert.equal(reason(await w.hire({ allowance_bps: 10 })), "worker_cap");
	// No decider lifts the cap: a request for a sixth is refused too.
	assert.equal(reason(await w.request()), "worker_cap");
	const v = await world();
	assert.equal(reason(await v.hire({ task_types: ["support.escalation"] })), "tier_cap");
	// A hire's tier is its task types' highest, so naming a lower one changes nothing.
	assert.equal(reason(await v.hire({ task_types: ["support.reply", "support.escalation"] })), "tier_cap");
	// The frontier worker needs the CEO: within the allowance it still goes up.
	const filed = ok(await v.request({ task_types: ["support.escalation"], allowance_bps: 100 }));
	assert.deepEqual([filed.decider, await v.hop(filed.request)], ["ceo", ["ceo"]]);
	ok(await answer(v, filed.request));
	ok(await v.a.decide({ request: filed.action_request, approver: v.role.ceo, outcome: approve, at: T0 }));
	assert.deepEqual((await v.workers()).map((r) => r.allowance_bps), [100]);
	assert.equal(await v.allowance(), 400);
	// A hire names one skill, and each task type names it.
	assert.equal(reason(await v.hire({ task_types: ["finance.match"] })), "skill_mismatch");
	// An approval checks the cap again: a fifth worker hired after filing leaves no place for the approved one.
	const u = await world();
	for (let i = 0; i < 4; i++) ok(await u.hire({ allowance_bps: 10 }));
	const late = ok(await u.request({ task_types: ["support.escalation"], allowance_bps: 100 }));
	ok(await u.hire({ allowance_bps: 10 }));
	ok(await answer(u, late.request));
	assert.equal(reason(await u.a.decide({ request: late.action_request, approver: u.role.ceo, outcome: approve, at: T0 })), "worker_cap");
	assert.equal((await u.workers()).length, 5);
});

test("Unit: a GM lowers any worker's allowance, a frontier one's too, and raises one past its tier cap only by retiring it and requesting a hire", async () => {
	const w = await world();
	const filed = ok(await w.request({ task_types: ["support.escalation"], allowance_bps: 100 }));
	ok(await answer(w, filed.request));
	ok(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: approve, at: T0 }));
	const [frontier] = await w.workers();
	ok(await w.x.resize({ by: w.role.gm, worker: frontier.role, allowance_bps: 60, at: T0 }));
	ok(await w.x.resize({ by: w.role.gm, worker: frontier.role, allowance_bps: 60, at: T0 }));
	assert.equal(reason(await w.x.resize({ by: w.role.gm, worker: frontier.role, allowance_bps: 61, at: T0 })), "tier_cap");
	assert.deepEqual((await w.workers()).map((r) => r.allowance_bps), [60]);
	// A worker within the cap still rises inside the venture's room.
	const fast = ok(await w.hire({ allowance_bps: 10 }));
	ok(await w.x.resize({ by: w.role.gm, worker: fast.worker, allowance_bps: 20, at: T0 }));
	assert.deepEqual((await w.workers()).map((r) => r.allowance_bps), [60, 20]);
});

test("G-38: the snapshot counts a holder's usage this week only, the last seven days while the route reports no reset", async () => {
	const w = await world();
	const { worker } = ok(await w.hire({ allowance_bps: 100 }));
	// Two of the worker's runs on the route: 30 bps eight days ago, before this week, and 20 an hour ago.
	for (const [i, used, ago] of [[1, 30, "8 days"], [2, 20, "1 hour"]] as const) {
		const run = newId("agent_run");
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{}')", [run, w.ventureTask, worker, w.entity, String(i).repeat(64)]);
		await s.admin.query(`insert into plan_usage (run, account, priority, estimate_bps, used_bps, reserved_at) values ($1, $2, 'P2', $3, $3, now() - interval '${ago}')`, [run, w.route, used]);
	}
	const filed = ok(await w.request({ allowance_bps: 400 }));
	const venture = (await w.facts(filed.request)).allowances.find((a) => a.holder === `venture:${w.business}`);
	assert.deepEqual([venture?.amount_bps, venture?.assigned_bps, venture?.used_bps], [400, 100, 20]);
});

test("Unit: a paused worker keeps its place under the worker cap, so no resume ever makes a sixth active worker", async () => {
	const w = await world();
	const hired = [];
	for (let i = 0; i < 5; i++) hired.push(ok(await w.hire({ allowance_bps: 10 })));
	// control pauses a worker whose allowance is spent or that a hold covers (03). It keeps its allowance and its place.
	await s.admin.query("update worker set state = 'paused' where role = $1", [hired[0]!.worker]);
	assert.equal(reason(await w.hire({ allowance_bps: 10 })), "worker_cap");
	assert.equal(reason(await w.request()), "worker_cap");
	// A raised allowance resumes it with no cap to pass, since it never left the count.
	ok(await w.x.resize({ by: w.role.gm, worker: hired[0]!.worker, allowance_bps: 20, at: T0 }));
	assert.deepEqual((await w.workers()).map((r) => r.state), ["active", "active", "active", "active", "active"]);
});

test("Unit: a worker with no task for 14 days is retired, and its allowance returns to the venture", async () => {
	const w = await world();
	const idle = ok(await w.hire({ allowance_bps: 300 }));
	const busy = ok(await w.hire({ allowance_bps: 100 }));
	// The busy worker has an open task.
	const tty = (await s.admin.query("select id from task_type limit 1")).rows[0].id;
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '30 days')", [newId("task"), w.business, tty, busy.worker]);
	assert.deepEqual(await w.x.retireIdle({ at: after_(T0, 14 * DAY - 1) }), []);
	assert.equal(reason(await w.hire({ allowance_bps: 1 })), "over_allowance");
	assert.deepEqual(await w.x.retireIdle({ at: after_(T0, 14 * DAY) }), [idle.worker]);
	assert.deepEqual((await w.workers()).map((r) => [r.role, r.state, r.retired_reason]), [
		[idle.worker, "retired", "idle"],
		[busy.worker, "active", null],
	]);
	const [retired] = await w.events("worker.retired");
	assert.deepEqual([retired.worker, retired.reason, retired.returned_bps], [idle.worker, "idle", 300]);
	// Its 300 bps are the venture's again.
	ok(await w.hire({ allowance_bps: 300 }));
	// A hire starts active, whatever path writes it (G-39).
	const stf = (await s.admin.query("select request from worker where role = $1", [idle.worker])).rows[0].request;
	for (const state of ["paused", "retired"]) {
		const r = newId("role");
		await s.admin.query("insert into role values ($1, $2, 'worker')", [r, w.business]);
		await assert.rejects(
			s.control.query("insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at, retired_at, retired_reason) values ($1, $2, $3, 'support', '{support.reply}', 'fast', $4, 1, $5, $6, $7, now(), $8, $9)", [r, w.entity, w.business, w.route, state, w.role.gm, stf, state === "retired" ? T0 : null, state === "retired" ? "idle" : null]),
			new RegExp(`a hire starts active, not ${state}`),
		);
	}
	await assert.rejects(s.control.query("update worker set state = 'active', retired_at = null, retired_reason = null where role = $1", [idle.worker]), /retired is terminal/);
});

test("idleness counts from the worker's last task, and a claimed or waiting task keeps it", async () => {
	const w = await world();
	const [recent, claimed, waiting] = [ok(await w.hire()), ok(await w.hire()), ok(await w.hire())];
	// All three were hired 20 days ago. The first had a task created now that is closed; the others hold a claimed and a
	// waiting task.
	await s.admin.query("update worker set hired_at = $2::timestamptz - interval '20 days' where entity = $1", [w.entity, T0]);
	const tty = (await s.admin.query("select id from task_type limit 1")).rows[0].id;
	const tasks = [newId("task"), newId("task"), newId("task")];
	await s.admin.query(
		"insert into task (id, business, task_type, owner_role, deadline, state) values ($1, $4, $5, $6, now() + interval '1 day', 'cancelled'), ($2, $4, $5, $7, now() + interval '1 day', 'claimed'), ($3, $4, $5, $8, now() + interval '1 day', 'waiting')",
		[...tasks, w.business, tty, recent.worker, claimed.worker, waiting.worker],
	);
	await s.control.query("select append_event($1, 'task.created', $2, $3, (select id from policy_version where entity = $2), jsonb_build_object('task', $4::text), null, $4)", [newId("event"), w.entity, w.business, tasks[0]]);
	assert.deepEqual(await w.x.retireIdle({ at: after_(T0, 13 * DAY) }), []);
	// The watchdog's retire act retires only the workers it names.
	assert.deepEqual(await retireIdle(s.control as unknown as pg.ClientBase, w.entity, after_(T0, 14 * DAY + 60_000), 14, []), []);
	assert.deepEqual(await w.x.retireIdle({ at: after_(T0, 14 * DAY + 60_000) }), [recent.worker]);
});

test("Unit: the watchdog's retire act retires the idle worker in its own pass", async () => {
	const w = await world();
	const idle = ok(await w.hire({ allowance_bps: 300 }));
	const l = loop({ pool: s.control, entity: w.entity, tz: "UTC", live: {}, limits: limitsOf(operating, { bank_feed_max_age_hours: 48 }), treasuryHold: async () => undefined, beat: async () => undefined });
	const early = await l.watch(after_(T0, 13 * DAY));
	assert.equal(early.raised.filter((a) => a.check === "staffing").length, 0);
	const pass = await l.watch(after_(T0, 14 * DAY + 60_000));
	assert.deepEqual(
		pass.raised.filter((a) => a.check === "staffing").map((a) => a.acts),
		[[{ act: "retire", role: idle.worker }]],
	);
	assert.equal((await w.workers())[0].state, "retired");
	// The next pass finds no idle worker, and clears the alert.
	assert.deepEqual((await l.watch(after_(T0, 14 * DAY + 120_000))).cleared, [`staffing/idle/${idle.worker}`]);
});

test("Unit: a request on a route an API key pays for states the most it can cost in a month, and its week is the calendar's", async () => {
	const w = await world();
	await s.admin.query("insert into policy_version values ($1, $2, 2, $3, 'fixture')", [newId("policy_version"), w.entity, { ...(vectors.policy as object), paid_inference_overage_cents_per_month: 30_001 }]);
	assert.equal((await w.facts(ok(await w.request()).request)).cash_cost_cents, 0, "a plan's usage costs no cash");
	await s.admin.query("update plan_account set billing = 'api_key' where id = $1", [w.route]);
	// 5% of $300.01, rounded up.
	const f = await w.facts(ok(await w.request()).request);
	assert.equal(f.cash_cost_cents, 1_501);
	const week = f.routes.find((r) => r.route === w.route)!.week_resets_at!;
	assert.deepEqual([new Date(week).getUTCDay(), week.slice(11)], [1, "00:00:00.000Z"]);
});

test("Unit: a request for more credit than the route holds routes to the owner as a policy change", async () => {
	const w = await world();
	const filed = ok(await w.request({ act: "allowance", skill: undefined, task_types: undefined, allowance_bps: 1750 - 400 + 1 }));
	assert.equal(filed.decider, "owner");
	assert.deepEqual(await w.hop(filed.request), ["owner"]);
	// The owner's policy change cites the Controller's input too, which states its cash cost (06), and a decision written
	// past control is refused the same way.
	assert.equal(reason(await w.a.decide({ request: filed.action_request, approver: w.role.owner, outcome: approve, at: T0 })), "controller_input_missing");
	await assert.rejects(directDecision(w, w.role.owner, filed.action_request), /cites the Controller's input/);
	ok(await answer(w, filed.request));
	assert.equal((await w.facts(filed.request)).cash_cost_cents, 0);
	const done = ok(await w.a.decide({ request: filed.action_request, approver: w.role.owner, outcome: approve, at: T0 }));
	// The owner's approval is the policy change's answer: nothing in the route moves until a policy turns the API-key
	// route on.
	assert.deepEqual([done.state, done.applied?.applied], ["approved", "policy_change"]);
	assert.equal(await w.allowance(), 400);
	// Within the route's share it is the CEO's.
	assert.equal(ok(await w.request({ act: "allowance", skill: undefined, task_types: undefined, allowance_bps: 1750 - 400 })).decider, "ceo");
});

test("an approval recomputes the need: room the GM spent since filing is refused over_allowance, and room it freed is not drawn again", async () => {
	const w = await world();
	ok(await w.hire({ allowance_bps: 100 }));
	// 300 left of 400, so a 500 hire needs 200.
	const filed = ok(await w.request());
	// The GM then spends the room within its own allowance: the hire now needs 500, more than the 200 approved.
	ok(await w.hire({ allowance_bps: 300 }));
	ok(await answer(w, filed.request));
	assert.equal(reason(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: approve, at: T0 })), "over_allowance");
	// Nothing is recorded, so the request stays open for a rejection.
	assert.equal((await s.admin.query("select state from action_request where id = $1", [filed.action_request])).rows[0].state, "pending_approval");
	assert.equal((await s.admin.query("select count(*)::integer as n from decision where action_request = $1", [filed.action_request])).rows[0].n, 0);
	assert.deepEqual([await w.allowance(), (await w.workers()).length], [400, 2]);
	ok(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: { outcome: "rejected", reason: "the venture spent the room" }, at: T0 }));
	// A hire filed with a need of 200, after which the GM freed 100: the approval raises the allowance by the 100 it
	// needs now, not by the 200 filed.
	const v = await world();
	ok(await v.hire({ allowance_bps: 300 }));
	const freed = ok(await v.hire({ allowance_bps: 100 }));
	const again = ok(await v.request({ allowance_bps: 200 }));
	ok(await v.x.retire({ by: v.role.gm, worker: freed.worker, at: T0 }));
	ok(await answer(v, again.request));
	assert.equal(ok(await v.a.decide({ request: again.action_request, approver: v.role.ceo, outcome: approve, at: T0 })).applied?.applied, "hired");
	assert.equal(await v.allowance(), 500);
});

// A director with the staff delegation, and a venture with its own GM and task.
async function director(w: W): Promise<RoleId> {
	const d = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, 'director')", [d]);
	ok(await w.a.delegate(signDocument({ role: d, kind: "staff", scope: { entity: w.entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	return d;
}
async function venture(w: W, name: string) {
	const b = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, $3)", [b, w.entity, name]);
	const gm = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, b]);
	const task = newId("task") as TaskId;
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, $2, task_type, $3, deadline from task where id = $4", [task, b, gm, w.ventureTask]);
	ok(await w.a.delegate(signDocument({ role: gm, kind: "staff", scope: { entity: w.entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	const raise = (allowance_bps: number) => w.x.request({ by: gm, task, act: "allowance", holder: { kind: "venture", business: b }, route: w.route, allowance_bps, justification: why, expires_at: WEEK, at: T0 });
	const amount = async () => (await s.admin.query("select amount_bps, pool from staffing_allowance where business = $1", [b])).rows[0];
	return { b, gm, task, raise, amount };
}
const pool = async (d: RoleId) => (await s.admin.query("select amount_bps from staffing_allowance where director = $1", [d])).rows[0]?.amount_bps;
const decidedOf = async (w: W, request: string) => (await w.events("staffing.decided")).filter((e) => e.action_request === request);

test("director routing: only the CEO puts a venture in a director's pool or moves it, and a venture has one supervisor", async () => {
	const w = await world();
	const [dA, dB] = [await director(w), await director(w)];
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: dA }, route: w.route, amount_bps: 500, at: T0 }));
	const v = await venture(w, "Unsupervised");
	// A director cannot take a venture the CEO never gave it, by control or past it.
	assert.equal(reason(await w.x.assign({ by: dA, target: { kind: "venture", business: v.b }, route: w.route, amount_bps: 100, at: T0 })), "not_allocator");
	assert.equal(reason(await w.x.assign({ by: dA, target: { kind: "venture", business: v.b, pool: dA }, route: w.route, amount_bps: 100, at: T0 })), "not_allocator");
	await assert.rejects(
		s.control.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, $4, 100, $4, now())", [w.entity, w.route, v.b, dA]),
		/only the CEO puts a venture in a director's pool/,
	);
	// The CEO puts it in dA's pool; dA then sets its allowance within the pool, and dB cannot.
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool: dA }, route: w.route, amount_bps: 100, at: T0 }));
	ok(await w.x.assign({ by: dA, target: { kind: "venture", business: v.b }, route: w.route, amount_bps: 150, at: T0 }));
	assert.equal(reason(await w.x.assign({ by: dB, target: { kind: "venture", business: v.b }, route: w.route, amount_bps: 200, at: T0 })), "not_allocator");
	assert.deepEqual(await v.amount(), { amount_bps: 150, pool: dA });
	// dA's pool never drops below what its ventures hold.
	assert.equal(reason(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: dA }, route: w.route, amount_bps: 149, at: T0 })), "below_assigned");
	await assert.rejects(s.control.query("update staffing_allowance set amount_bps = 149 where director = $1", [dA]), /below the 150 bps its ventures hold/);
	// Only the CEO moves the venture, and it brings its whole 150 into the pool it joins: dB has none yet.
	const move = (by: RoleId, pool: RoleId | null, amount_bps = 150, route = w.route, business: string = v.b) => w.x.assign({ by, target: { kind: "venture", business, pool }, route, amount_bps, at: T0 });
	assert.equal(reason(await move(dA, dB)), "not_allocator");
	assert.equal(reason(await move(w.role.ceo, dB)), "over_pool");
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: dA }, route: w.route, amount_bps: 150, at: T0 }));
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: dB }, route: w.route, amount_bps: 300, at: T0 }));
	ok(await move(w.role.ceo, dB));
	assert.deepEqual(await v.amount(), { amount_bps: 150, pool: dB });
	assert.equal((await w.events("staffing.decided")).at(-1).pool, dB);
	// dB supervises it now, and dA no longer does.
	assert.equal(reason(await w.x.assign({ by: dA, target: { kind: "venture", business: v.b }, route: w.route, amount_bps: 160, at: T0 })), "not_allocator");
	ok(await w.x.assign({ by: dB, target: { kind: "venture", business: v.b }, route: w.route, amount_bps: 160, at: T0 }));
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: dA }, route: w.route, amount_bps: 0, at: T0 }));
	// The CEO takes it back to the CEO pool, and puts a venture that held CEO-pool allowance in a director's pool.
	assert.equal(reason(await move(dB, null, 160)), "not_allocator");
	ok(await move(w.role.ceo, null, 160));
	assert.deepEqual(await v.amount(), { amount_bps: 160, pool: null });
	ok(await move(w.role.ceo, dB, 100, w.route, w.business));
	assert.equal((await s.admin.query("select pool from staffing_allowance where business = $1", [w.business])).rows[0].pool, dB);
	// Past control, the trigger lets only a write the CEO set move a venture.
	await assert.rejects(s.control.query("update staffing_allowance set pool = $2, set_by = $2 where business = $1", [v.b, dB]), /only the CEO puts a venture in a director's pool or moves it/);
	await s.control.query("update staffing_allowance set pool = $2, set_by = $3 where business = $1", [v.b, dB, w.role.ceo]);
	// One supervisor: naming dA's pool on a second route moves the venture on every route, and dA's emptied pool on the
	// first cannot take its 160. Past control, a write that leaves it in two directors' pools is refused at commit.
	const r2 = `${w.route}-b`;
	await s.admin.query("insert into plan_account (id, tool, route_order) values ($1, 'codex', $2)", [r2, process.pid * 100 + 90 + routes]);
	for (const d of [dA, dB]) ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: d }, route: r2, amount_bps: 300, at: T0 }));
	assert.equal(reason(await move(w.role.ceo, dA, 100, r2)), "over_pool");
	await assert.rejects(
		s.control.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, $4, 100, $5, now())", [w.entity, r2, v.b, dA, w.role.ceo]),
		/a venture has one supervisor/,
	);
	// On a route where it holds nothing yet, the venture is already in its director's pool: joining it there is no move.
	ok(await move(w.role.ceo, dB, 100, r2));
	assert.deepEqual((await s.admin.query("select route, pool from staffing_allowance where business = $1 order by route", [v.b])).rows, [{ route: w.route, pool: dB }, { route: r2, pool: dB }]);
});

// A second route of the world's entity, with a pool of `amount_bps` for each director given on it.
async function route2(w: W, suffix: string, directors: readonly RoleId[] = [], amount_bps = 300): Promise<string> {
	const r = `${w.route}-${suffix}`;
	await s.admin.query("insert into plan_account (id, tool, route_order) select $1, 'codex', greatest(max(route_order), 2000000000) + 1 from plan_account", [r]);
	for (const d of directors) ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: d }, route: r, amount_bps, at: T0 }));
	return r;
}
const rowsOf = async (b: string, ...named: string[]) =>
	(await s.admin.query("select route, pool, amount_bps from staffing_allowance where business = $1 order by route", [b])).rows.map((r) => [named.indexOf(r.route), r.pool, r.amount_bps]);
// The part of the CEO pool on a route that nothing is assigned from.
const ceoLeft = async (w: W, route: string) => 1750 - Number((await s.admin.query("select coalesce(sum(amount_bps), 0) as n from staffing_allowance where entity = $1 and route = $2 and (holder <> 'venture' or pool is null)", [w.entity, route])).rows[0].n);

test("director routing: a move is one act over the venture: held on two routes, it moves from one director's pool to another's directly, with the CEO pool full, by control and by direct SQL", async () => {
	const w = await world();
	const [dA, dB] = [await director(w), await director(w)];
	for (const d of [dA, dB]) ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: d }, route: w.route, amount_bps: 300, at: T0 }));
	const r2 = await route2(w, "m", [dA, dB]);
	const [v, u] = [await venture(w, "Moves"), await venture(w, "MovesBySql")];
	for (const route of [w.route, r2]) for (const b of [v.b, u.b]) ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: b, pool: dA }, route, amount_bps: 100, at: T0 }));
	// The CEO assigns what is left of its pool on both routes, so no move can pass through it.
	for (const route of [w.route, r2]) ok(await w.x.assign({ by: w.role.ceo, target: { kind: "department", department: "finance" }, route, amount_bps: await ceoLeft(w, route), at: T0 }));
	assert.deepEqual([await ceoLeft(w, w.route), await ceoLeft(w, r2)], [0, 0]);
	assert.equal(reason(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool: null }, route: w.route, amount_bps: 100, at: T0 })), "over_pool");
	// Naming dB on one route moves the venture on both, and only the CEO moves it.
	assert.equal(reason(await w.x.assign({ by: dA, target: { kind: "venture", business: v.b, pool: dB }, route: w.route, amount_bps: 100, at: T0 })), "not_allocator");
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool: dB }, route: w.route, amount_bps: 120, at: T0 }));
	assert.deepEqual(await rowsOf(v.b, w.route, r2), [[0, dB, 120], [1, dB, 100]]);
	const moved = (await w.events("staffing.decided")).at(-1);
	assert.deepEqual([moved.route, moved.pool, moved.carried], [w.route, dB, [{ route: r2, amount_bps: 100 }]]);
	// Each route's allowance must fit the pool it joins: dB has 300 - 100 = 200 left on route 2, short of u's 250 there.
	ok(await w.x.assign({ by: dA, target: { kind: "venture", business: u.b }, route: r2, amount_bps: 250, at: T0 }));
	assert.equal(reason(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: u.b, pool: dB }, route: w.route, amount_bps: 100, at: T0 })), "over_pool");
	assert.deepEqual(await rowsOf(u.b, w.route, r2), [[0, dA, 100], [1, dA, 250]]);
	ok(await w.x.assign({ by: dA, target: { kind: "venture", business: u.b }, route: r2, amount_bps: 100, at: T0 }));
	// Past control, one transaction moves both rows, and the one-supervisor check judges the state it commits.
	const c = await s.control.connect();
	try {
		await c.query("begin");
		for (const route of [w.route, r2]) await c.query("update staffing_allowance set pool = $3, set_by = $4 where business = $1 and route = $2", [u.b, route, dB, w.role.ceo]);
		await c.query("commit");
	} finally {
		c.release();
	}
	assert.deepEqual(await rowsOf(u.b, w.route, r2), [[0, dB, 100], [1, dB, 100]]);
	// A transaction that leaves the venture in two directors' pools is refused when it commits, and changes nothing.
	await assert.rejects(s.control.query("update staffing_allowance set pool = $3, set_by = $4 where business = $1 and route = $2", [u.b, r2, dA, w.role.ceo]), /a venture has one supervisor/);
	assert.deepEqual(await rowsOf(u.b, w.route, r2), [[0, dB, 100], [1, dB, 100]]);
});

test("director routing: a move covers all three routes a venture holds, from the CEO pool to one director's, to another's and back, and only route 3 short refuses it whole", async () => {
	const w = await world();
	const [dA, dB] = [await director(w), await director(w)];
	for (const d of [dA, dB]) ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: d }, route: w.route, amount_bps: 300, at: T0 }));
	// Launch has three plan accounts (docs/spec/01-charter.md). dB has no pool on route 3 yet.
	const [r2, r3] = [await route2(w, "t2", [dA, dB]), await route2(w, "t3", [dA])];
	const v = await venture(w, "ThreeRoutes");
	for (const [route, amount_bps] of [[w.route, 100], [r2, 60], [r3, 40]] as const) ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool: null }, route, amount_bps, at: T0 }));
	const move = (pool: RoleId | null, route: string, amount_bps: number) => w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool }, route, amount_bps, at: T0 });
	const rows = () => rowsOf(v.b, w.route, r2, r3);
	const carried = async () => (await w.events("staffing.decided")).at(-1).carried.map((m: { route: string; amount_bps: number }) => [[w.route, r2, r3].indexOf(m.route), m.amount_bps]);
	// Named on route 2, the CEO pool to dA moves all three rows, and the event carries routes 1 and 3.
	ok(await move(dA, r2, 70));
	assert.deepEqual(await rows(), [[0, dA, 100], [1, dA, 70], [2, dA, 40]]);
	assert.deepEqual(await carried(), [[0, 100], [2, 40]]);
	// Named on route 1, dA to dB fits routes 1 and 2, and route 3, the last one checked, has no dB pool: nothing moves.
	assert.equal(reason(await move(dB, w.route, 100)), "over_pool");
	assert.deepEqual(await rows(), [[0, dA, 100], [1, dA, 70], [2, dA, 40]]);
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: dB }, route: r3, amount_bps: 40, at: T0 }));
	ok(await move(dB, w.route, 100));
	assert.deepEqual(await rows(), [[0, dB, 100], [1, dB, 70], [2, dB, 40]]);
	assert.deepEqual(await carried(), [[1, 70], [2, 40]]);
	// Back to the CEO pool with the CEO pool full on route 3 only: refused, and nothing moves. With 40 freed there, it fits.
	const left = await ceoLeft(w, r3);
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "department", department: "finance" }, route: r3, amount_bps: left, at: T0 }));
	assert.equal(reason(await move(null, w.route, 100)), "over_pool");
	assert.deepEqual(await rows(), [[0, dB, 100], [1, dB, 70], [2, dB, 40]]);
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "department", department: "finance" }, route: r3, amount_bps: left - 40, at: T0 }));
	ok(await move(null, w.route, 100));
	assert.deepEqual(await rows(), [[0, null, 100], [1, null, 70], [2, null, 40]]);
	assert.deepEqual(await carried(), [[1, 70], [2, 40]]);
});

test("director routing: a supervised venture's request on a route where it holds nothing goes to its director, and the approval puts it in that director's pool", async () => {
	const w = await world();
	const dA = await director(w);
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: dA }, route: w.route, amount_bps: 300, at: T0 }));
	const [r2, r3] = [await route2(w, "p", [dA]), await route2(w, "q", [dA])];
	const v = await venture(w, "NewRoute");
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool: dA }, route: w.route, amount_bps: 100, at: T0 }));
	const ask = (route: string, allowance_bps: number, x = v) => w.x.request({ by: x.gm, task: x.task, act: "allowance", holder: { kind: "venture", business: x.b }, route, allowance_bps, justification: why, expires_at: WEEK, at: T0 });
	const directorOf = async (request: string) => (await s.admin.query("select director from staffing_request where id = $1", [request])).rows[0].director;
	const filed = ok(await ask(r2, 50));
	assert.deepEqual([filed.decider, await w.hop(filed.request)], ["director", ["director"]]);
	assert.equal(await directorOf(filed.request), dA);
	// A venture no director supervises is in the CEO pool there, though another venture is in dA's.
	const other = ok(await ask(r2, 50, await venture(w, "NoDirector")));
	assert.deepEqual([other.decider, await directorOf(other.request)], ["ceo", null]);
	assert.equal(ok(await w.a.decide({ request: filed.action_request, approver: dA, outcome: approve, at: T0 })).applied?.applied, "raised");
	assert.deepEqual(await rowsOf(v.b, w.route, r2), [[0, dA, 100], [1, dA, 50]]);
	// More than dA's pool on route 2 holds goes to the CEO, whose approval tops that pool up and keeps the venture in it.
	const big = ok(await ask(r2, 300));
	assert.equal(big.decider, "ceo");
	ok(await answer(w, big.request));
	ok(await w.a.decide({ request: big.action_request, approver: w.role.ceo, outcome: approve, at: T0 }));
	assert.deepEqual([await rowsOf(v.b, w.route, r2), Number((await s.admin.query("select amount_bps from staffing_allowance where director = $1 and route = $2", [dA, r2])).rows[0].amount_bps)], [[[0, dA, 100], [1, dA, 350]], 350]);
	// And dA sets the venture's allowance on a third route, inside its pool there, with no move.
	ok(await w.x.assign({ by: dA, target: { kind: "venture", business: v.b }, route: r3, amount_bps: 20, at: T0 }));
	assert.deepEqual(await rowsOf(v.b, w.route, r2, r3), [[0, dA, 100], [1, dA, 350], [2, dA, 20]]);
	// A director's plain amount change moves nothing: it carries no route, and the venture's other rows keep who set
	// them and when.
	const setOn = async () => (await s.admin.query("select route, set_by, set_at from staffing_allowance where business = $1 and route <> $2 order by route", [v.b, r3])).rows;
	const before = await setOn();
	ok(await w.x.assign({ by: dA, target: { kind: "venture", business: v.b }, route: r3, amount_bps: 30, at: after_(T0, DAY) }));
	assert.deepEqual((await w.events("staffing.decided")).at(-1).carried, []);
	assert.deepEqual(await setOn(), before);
});

test("one supervisor: the CEO pool is no supervisor: a venture with CEO-pool allowance on one route joins a director's pool on another, through control and by direct SQL", async () => {
	const w = await world();
	const dA = await director(w);
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: dA }, route: w.route, amount_bps: 300, at: T0 }));
	const r2 = await route2(w, "s", [dA]);
	const [v, u] = [await venture(w, "CeoRow"), await venture(w, "CeoRowSql")];
	for (const b of [v.b, u.b]) ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: b, pool: null }, route: w.route, amount_bps: 100, at: T0 }));
	// Through control, naming dA's pool on route 2 moves the venture: it joins dA there and brings its CEO-pool 100 on
	// route 1 along.
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool: dA }, route: r2, amount_bps: 50, at: T0 }));
	assert.deepEqual(await rowsOf(v.b, w.route, r2), [[0, dA, 100], [1, dA, 50]]);
	// Past control, a row in dA's pool on route 2 beside a CEO-pool row on route 1 names one director, and commits.
	await s.control.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, $4, 50, $5, now())", [w.entity, r2, u.b, dA, w.role.ceo]);
	assert.deepEqual(await rowsOf(u.b, w.route, r2), [[0, null, 100], [1, dA, 50]]);
	// Taking a venture back to the CEO pool is a move too: past control, only a write the CEO set makes it.
	await assert.rejects(s.control.query("update staffing_allowance set pool = null, set_by = $2 where business = $1 and route = $3", [v.b, dA, r2]), /only the CEO puts a venture in a director's pool or moves it/);
	assert.deepEqual(await rowsOf(v.b, w.route, r2), [[0, dA, 100], [1, dA, 50]]);
});

test("director routing: a director pool and a venture's pool name a role titled director, by control and by the database", async () => {
	const w = await world();
	const v = await venture(w, "NotADirector");
	assert.equal(reason(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: w.role.controller }, route: w.route, amount_bps: 100, at: T0 })), "unknown_role");
	assert.equal(reason(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool: w.role.controller }, route: w.route, amount_bps: 100, at: T0 })), "unknown_role");
	const insert = (holder: "director" | "venture", role: RoleId) =>
		s.control.query(
			"insert into staffing_allowance (entity, route, holder, business, director, pool, amount_bps, set_by, set_at) values ($1, $2, $3, $4, $5, $6, 0, $7, now())",
			[w.entity, w.route, holder, holder === "venture" ? v.b : null, holder === "director" ? role : null, holder === "venture" ? role : null, w.role.ceo],
		);
	await assert.rejects(insert("director", w.role.controller), /names a role titled controller, not a director/);
	await assert.rejects(insert("venture", w.role.controller), /names a role titled controller, not a director/);
	const d = await director(w);
	await insert("director", d);
	await insert("venture", d);
	assert.deepEqual(await rowsOf(v.b, w.route), [[0, d, 0]]);
	// An update meets the same check: the CEO's move of the venture into a controller's "pool" is refused.
	await assert.rejects(s.control.query("update staffing_allowance set pool = $2, set_by = $3 where business = $1", [v.b, w.role.controller, w.role.ceo]), (e: { code?: string; message: string }) => e.code === "23514" && /names a role titled controller, not a director/.test(e.message));
	assert.deepEqual(await rowsOf(v.b, w.route), [[0, d, 0]]);
});

test("director routing: a request filed under the venture's old pool is refused when approved, and can still be rejected", async () => {
	const w = await world();
	const [dA, dB] = [await director(w), await director(w)];
	for (const d of [dA, dB]) ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: d }, route: w.route, amount_bps: 300, at: T0 }));
	const v = await venture(w, "Moved");
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool: dA }, route: w.route, amount_bps: 100, at: T0 }));
	const filed = ok(await v.raise(50));
	assert.equal(filed.decider, "director");
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool: dB }, route: w.route, amount_bps: 100, at: T0 }));
	assert.equal(reason(await w.a.decide({ request: filed.action_request, approver: dA, outcome: approve, at: T0 })), "pool_moved");
	assert.equal(reason(await w.a.decide({ request: filed.action_request, approver: dB, outcome: approve, at: T0 })), "not_routed");
	ok(await w.a.escalate({ request: filed.action_request, by: dA, at: T0 }));
	ok(await answer(w, filed.request));
	assert.equal(reason(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: approve, at: T0 })), "pool_moved");
	assert.equal((await s.admin.query("select state from action_request where id = $1", [filed.action_request])).rows[0].state, "pending_approval");
	ok(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: { outcome: "rejected", reason: "the venture moved pools" }, at: T0 }));
	assert.deepEqual([await v.amount(), await pool(dA), await pool(dB)], [{ amount_bps: 100, pool: dB }, 300, 300]);
	assert.deepEqual((await decidedOf(w, filed.action_request)).map((e) => [e.outcome, e.applied]), [["rejected", null]]);
	// A request filed in the CEO pool is refused the same way once the CEO puts its venture in a director's pool.
	const u = await venture(w, "Joined");
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: u.b, pool: null }, route: w.route, amount_bps: 50, at: T0 }));
	const asked = ok(await u.raise(10));
	assert.equal(asked.decider, "ceo");
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: u.b, pool: dA }, route: w.route, amount_bps: 50, at: T0 }));
	ok(await answer(w, asked.request));
	assert.equal(reason(await w.a.decide({ request: asked.action_request, approver: w.role.ceo, outcome: approve, at: T0 })), "pool_moved");
});

test("director routing: only the venture's pool director decides its request, by authority and the database", async () => {
	const w = await world();
	const [dA, dB] = [await director(w), await director(w)];
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: dA }, route: w.route, amount_bps: 500, at: T0 }));
	const v = await venture(w, "VA");
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool: dA }, route: w.route, amount_bps: 100, at: T0 }));
	const filed = ok(await v.raise(50));
	assert.deepEqual([filed.decider, await w.hop(filed.request)], ["director", ["director"]]);
	assert.equal((await s.admin.query("select director from staffing_request where id = $1", [filed.request])).rows[0].director, dA);
	assert.equal(reason(await w.a.decide({ request: filed.action_request, approver: dB, outcome: approve, at: T0 })), "not_routed");
	assert.equal(reason(await w.a.escalate({ request: filed.action_request, by: dB, at: T0 })), "not_routed");
	await assert.rejects(directDecision(w, dB, filed.action_request), /only the director whose pool holds the venture decides it/);
	assert.equal((await v.amount()).amount_bps, 100);
	// dA's pool covers the 50: its approval raises the venture from it, and no Controller input is needed.
	assert.equal(ok(await w.a.decide({ request: filed.action_request, approver: dA, outcome: approve, at: T0 })).applied?.applied, "raised");
	assert.deepEqual([(await v.amount()).amount_bps, await pool(dA)], [150, 500]);
});

test("director routing: a director's approval its pool no longer holds is refused, and the CEO it escalates to tops the pool up", async () => {
	const w = await world();
	const dA = await director(w);
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: dA }, route: w.route, amount_bps: 200, at: T0 }));
	const v = await venture(w, "VE");
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "venture", business: v.b, pool: dA }, route: w.route, amount_bps: 100, at: T0 }));
	const filed = ok(await v.raise(100));
	assert.equal(filed.decider, "director");
	// The CEO shrinks dA's pool to 150, so 50 of it is unassigned, short of the 100 needed.
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: dA }, route: w.route, amount_bps: 150, at: T0 }));
	assert.equal(reason(await w.a.decide({ request: filed.action_request, approver: dA, outcome: approve, at: T0 })), "pool_short");
	ok(await w.a.escalate({ request: filed.action_request, by: dA, at: T0 }));
	assert.deepEqual(await w.hop(filed.request), ["ceo"]);
	ok(await answer(w, filed.request));
	// The CEO decided, so the CEO pool tops dA's pool up by the 50 it lacks (06).
	assert.equal(ok(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: approve, at: T0 })).applied?.applied, "raised");
	assert.deepEqual([(await v.amount()).amount_bps, await pool(dA)], [200, 200]);
});

test("authority's decide runs staffing's apply in the decision's transaction: an approval hires and records staffing.decided", async () => {
	const w = await world();
	// 400 of room, so a 700 hire needs 300 from the CEO pool.
	const filed = ok(await w.request({ allowance_bps: 700 }));
	ok(await answer(w, filed.request));
	const done = ok(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: approve, at: T0 }));
	assert.equal(done.state, "approved");
	assert.deepEqual([await w.allowance(), (await w.workers()).map((r) => r.allowance_bps)], [700, [700]]);
	const [decided] = await decidedOf(w, filed.action_request);
	assert.deepEqual([decided?.staffing_request, decided?.outcome, decided?.by, decided?.applied], [filed.request, "approved", w.role.ceo, "hired"]);
	assert.equal(decided?.worker, (await w.workers())[0].role);
});

test("an authority with no staffing apply registered refuses a staffing decision rather than approve it with no effect", async () => {
	const w = await world();
	const filed = ok(await w.request({ allowance_bps: 700 }));
	ok(await answer(w, filed.request));
	const bare = authority({ pool: s.control, entity: w.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	for (const outcome of [approve, { outcome: "rejected", reason: "no" } as DecisionOutcome]) assert.equal(reason(await bare.decide({ request: filed.action_request, approver: w.role.ceo, outcome, at: T0 })), "apply_missing");
	assert.equal((await s.admin.query("select state from action_request where id = $1", [filed.action_request])).rows[0].state, "pending_approval");
	assert.deepEqual([await w.allowance(), await w.workers(), await decidedOf(w, filed.action_request)], [400, [], []]);
});

test("a second staffing on the same authority is refused at construction, so its apply never replaces the first one's", async () => {
	const w = await world();
	assert.throws(() => staffing({ pool: s.control, entity: w.entity, authority: w.a, registry, policy }), /staffing\.request already has an apply registered/);
	// The first staffing's apply still runs.
	const filed = ok(await w.request({ allowance_bps: 700 }));
	ok(await answer(w, filed.request));
	assert.equal(ok(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: approve, at: T0 })).applied?.applied, "hired");
});

test("the agents' decide tool runs staffing's apply: the CEO's run approves a hire and the worker is hired", async () => {
	const w = await world();
	const filed = ok(await w.request({ allowance_bps: 700 }));
	ok(await answer(w, filed.request));
	const key = "5".repeat(64);
	const run = newId("agent_run");
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{decide}')", [run, w.ventureTask, w.role.ceo, w.entity, createHash("sha256").update(key).digest("hex")]);
	const answered = await toolServer({ pool: s.control, authority: w.a, now: () => T0 }).call({ run, key, tool: "decide", input: { request: filed.action_request, decision: approve } });
	assert.equal(answered.ok, true, JSON.stringify(answered));
	assert.deepEqual([await w.allowance(), (await w.workers()).length, (await decidedOf(w, filed.action_request)).map((e) => e.applied)], [700, 1, ["hired"]]);
});

test("a department lead hires within its allowance, a manager retires and resizes its own workers, and nobody else's", async () => {
	const w = await world();
	const r = ok(await w.x.hire({ by: w.role.research_lead, holder: { kind: "department", department: "research" }, skill: "support", task_types: ["support.reply"], route: w.route, allowance_bps: 600, at: T0 }));
	assert.equal(reason(await w.x.hire({ by: w.role.gm, holder: { kind: "department", department: "research" }, skill: "support", task_types: ["support.reply"], route: w.route, allowance_bps: 1, at: T0 })), "not_manager");
	assert.equal(reason(await w.x.retire({ by: w.role.gm, worker: r.worker, at: T0 })), "not_manager");
	assert.equal(reason(await w.x.resize({ by: w.role.research_lead, worker: r.worker, allowance_bps: 601, at: T0 })), "over_allowance");
	ok(await w.x.resize({ by: w.role.research_lead, worker: r.worker, allowance_bps: 200, at: T0 }));
	ok(await w.x.retire({ by: w.role.research_lead, worker: r.worker, at: T0 }));
	assert.equal(reason(await w.x.retire({ by: w.role.research_lead, worker: r.worker, at: T0 })), "wrong_state");
	const [retired] = await w.events("worker.retired");
	assert.deepEqual([retired.reason, retired.returned_bps], ["manager", 200]);
	// Only the CEO sets a department's allowance, and never past the CEO pool.
	assert.equal(reason(await w.x.assign({ by: w.role.gm, target: { kind: "department", department: "research" }, route: w.route, amount_bps: 700, at: T0 })), "not_allocator");
	assert.equal(reason(await w.x.assign({ by: w.role.ceo, target: { kind: "department", department: "research" }, route: w.route, amount_bps: 1750 - 400 + 1, at: T0 })), "over_pool");
});

test("Unit: each department's workers sum against its own allowance, on a route two departments share", async () => {
	const w = await world();
	ok(await w.x.assign({ by: w.role.ceo, target: { kind: "department", department: "finance" }, route: w.route, amount_bps: 200, at: T0 }));
	const dept = (department: "research" | "finance", by: RoleId, allowance_bps: number) => w.x.hire({ by, holder: { kind: "department", department }, skill: "support", task_types: ["support.reply"], route: w.route, allowance_bps, at: T0 });
	ok(await dept("research", w.role.research_lead, 500));
	const finance = ok(await dept("finance", w.role.controller, 200));
	assert.deepEqual((await w.workers()).map((r) => r.allowance_bps), [500, 200]);
	// Past control, the trigger sums finance's workers alone: the research worker's 500 is not finance's.
	await s.control.query("update worker set allowance_bps = 150 where role = $1", [finance.worker]);
	await assert.rejects(s.control.query("update worker set allowance_bps = 201 where role = $1", [finance.worker]), /workers would hold 201 of an allowance of 200 bps/);
});

test("Unit: the owner deciding a request the CEO escalated to it acts as the CEO: the CEO pool covers the hire", async () => {
	const w = await world();
	// 400 of room, so a 700 hire needs 300 from the CEO pool, inside the route's Workers share: not a policy change.
	const filed = ok(await w.request({ allowance_bps: 700 }));
	assert.equal(filed.decider, "ceo");
	ok(await answer(w, filed.request));
	ok(await w.a.escalate({ request: filed.action_request, by: w.role.ceo, at: T0 }));
	assert.deepEqual(await w.hop(filed.request), ["owner"]);
	assert.equal(ok(await w.a.decide({ request: filed.action_request, approver: w.role.owner, outcome: approve, at: T0 })).applied?.applied, "hired");
	assert.deepEqual([await w.allowance(), (await w.workers()).map((r) => r.allowance_bps)], [700, [700]]);
	assert.deepEqual((await decidedOf(w, filed.action_request)).map((e) => [e.by, e.outcome, e.applied]), [[w.role.owner, "approved", "hired"]]);
});

test("concurrency: two hires racing for the last of an allowance; only one succeeds", async () => {
	const w = await world();
	ok(await w.hire({ allowance_bps: 300 }));
	// Each racer's connection waits at most 5 s for a lock, so a deadlock fails the test instead of hanging it.
	const timed = new pg.Pool({ connectionString: (s.control as unknown as { options: { connectionString: string } }).options.connectionString, max: 4, options: "-c lock_timeout=5000" });
	try {
		const y = staffing({ pool: timed, entity: w.entity, authority: authority({ pool: timed, entity: w.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() }), registry, policy });
		const race = await Promise.all([0, 1].map(() => y.hire({ by: w.role.gm, holder: w.venture, skill: "support", task_types: ["support.reply"], route: w.route, allowance_bps: 100, at: T0 })));
		assert.deepEqual(race.map(reason).sort(), ["ok", "over_allowance"]);
		assert.deepEqual((await w.workers()).map((r) => r.allowance_bps), [300, 100]);
	} finally {
		await close(timed);
	}
});

test("isolation: on sessions that default to REPEATABLE READ, staffing's own commands run under READ COMMITTED, and an approval in another's transaction is refused, typed", async () => {
	const w = await world();
	const rr = new pg.Pool({ connectionString: (s.control as unknown as { options: { connectionString: string } }).options.connectionString, max: 4, options: "-c default_transaction_isolation=repeatable\\ read -c lock_timeout=5000" });
	try {
		const a = authority({ pool: rr, entity: w.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
		const y = staffing({ pool: rr, entity: w.entity, authority: a, registry, policy });
		ok(await y.hire({ by: w.role.gm, holder: w.venture, skill: "support", task_types: ["support.reply"], route: w.route, allowance_bps: 100, at: T0 }));
		const filed = ok(await y.request({ by: w.role.gm, task: w.ventureTask, act: "hire", holder: w.venture, skill: "support", task_types: ["support.reply"], route: w.route, allowance_bps: 500, justification: why, expires_at: WEEK, at: T0 }));
		ok(await answer(w, filed.request));
		// Authority's decide runs the apply in its own transaction, which the session default makes REPEATABLE READ.
		assert.equal(reason(await a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: approve, at: T0 })), "not_read_committed");
		assert.equal((await s.admin.query("select state from action_request where id = $1", [filed.action_request])).rows[0].state, "pending_approval");
		assert.deepEqual((await w.workers()).map((r) => r.allowance_bps), [100]);
	} finally {
		await close(rr);
	}
});

test("isolation: a decision inside a caller's SERIALIZABLE or REPEATABLE READ transaction, on a READ COMMITTED session, is refused not_read_committed, and the caller's transaction goes on", async () => {
	const w = await world();
	for (const level of ["serializable", "repeatable read"]) {
		const filed = ok(await w.request({ allowance_bps: 700 }));
		ok(await answer(w, filed.request));
		const c = await s.control.connect();
		try {
			await c.query(`begin isolation level ${level}`);
			assert.equal(reason(await w.a.decide({ request: filed.action_request, approver: w.role.ceo, outcome: approve, at: T0 }, c)), "not_read_committed");
			assert.equal((await c.query("select 1 as one")).rows[0].one, 1);
			await c.query("commit");
		} finally {
			c.release();
		}
		assert.equal(Number((await s.admin.query("select count(*) as n from decision where action_request = $1", [filed.action_request])).rows[0].n), 0);
		assert.deepEqual(await w.workers(), []);
	}
});

test("concurrency: two direct worker writes for the last of an allowance take turns on its row, and the second is refused", async () => {
	const w = await world();
	const first = ok(await w.hire({ allowance_bps: 300 }));
	const stf = (await s.admin.query("select request from worker where role = $1", [first.worker])).rows[0].request;
	const roles = [newId("role"), newId("role")] as const;
	await s.admin.query("insert into role values ($1, $3, 'worker'), ($2, $3, 'worker')", [...roles, w.business]);
	const timed = new pg.Pool({ connectionString: (s.control as unknown as { options: { connectionString: string } }).options.connectionString, max: 2, options: "-c lock_timeout=5000" });
	const [a, b] = [await timed.connect(), await timed.connect()];
	const insert = (c: pg.PoolClient, role: string) =>
		c.query("insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at) values ($1, $2, $3, 'support', '{support.reply}', 'fast', $4, 100, 'active', $5, $6, now())", [role, w.entity, w.business, w.route, w.role.gm, stf]);
	try {
		await a.query("begin");
		await b.query("begin");
		await insert(a, roles[0]);
		const second = insert(b, roles[1]).then(
			() => "written",
			(e: Error) => e.message,
		);
		// The second write waits on the allowance row the first locked; give it up to 2 s to get there.
		for (let i = 0; i < 100 && !(await s.admin.query("select from pg_stat_activity where wait_event_type = 'Lock' and query like 'insert into worker%'")).rowCount; i++) await new Promise((r) => setTimeout(r, 20));
		await a.query("commit");
		assert.match(await second, /workers would hold 500 of an allowance of 400 bps/);
		await b.query("rollback");
	} finally {
		a.release();
		b.release();
		await close(timed);
	}
	assert.deepEqual((await w.workers()).map((r) => r.allowance_bps), [300, 100]);
});

test("concurrency: two direct writes that put a venture in two directors' pools on two routes take turns at commit, and the second is refused", async () => {
	const w = await world();
	const [dA, dB] = [await director(w), await director(w)];
	const r2 = `${w.route}-b`;
	await s.admin.query("insert into plan_account (id, tool, route_order) values ($1, 'codex', $2)", [r2, process.pid * 100 + 90 + routes]);
	for (const [d, route] of [[dA, w.route], [dB, r2]] as const) ok(await w.x.assign({ by: w.role.ceo, target: { kind: "director", director: d }, route, amount_bps: 300, at: T0 }));
	const v = await venture(w, "Contested");
	const timed = new pg.Pool({ connectionString: (s.control as unknown as { options: { connectionString: string } }).options.connectionString, max: 2, options: "-c lock_timeout=5000" });
	const [a, b] = [await timed.connect(), await timed.connect()];
	const insert = (c: pg.PoolClient, route: string, pool: RoleId) =>
		c.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, $4, 100, $5, now())", [w.entity, route, v.b, pool, w.role.ceo]);
	try {
		await a.query("begin");
		await b.query("begin");
		await insert(a, w.route, dA);
		await insert(b, r2, dB);
		// a runs its one-supervisor check now, which takes the venture's lock until a commits; b's check at its commit
		// waits for that lock, then counts a's row.
		await a.query("set constraints staffing_one_supervisor immediate");
		const second = b.query("commit").then(
			() => "committed",
			(e: Error) => e.message,
		);
		// Give b's commit up to 2 s to reach the lock.
		for (let i = 0; i < 100 && !(await s.admin.query("select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query = 'commit'")).rowCount; i++) await new Promise((r) => setTimeout(r, 20));
		await a.query("commit");
		assert.match(await second, /a venture has one supervisor/);
	} finally {
		a.release();
		b.release();
		await close(timed);
	}
	assert.deepEqual((await s.admin.query("select route, pool from staffing_allowance where business = $1", [v.b])).rows, [{ route: w.route, pool: dA }]);
});

// The triggers' sums read after the row lock taken before them, which READ COMMITTED gives each statement. Under
// REPEATABLE READ or SERIALIZABLE a transaction reads its first snapshot, which can predate a READ COMMITTED writer's
// commit, and SERIALIZABLE detects no conflict with a READ COMMITTED writer. So both triggers refuse any other level.
for (const [level, refused] of [
	["read committed", [/workers would hold 500 of an allowance of 400 bps/, /director pool \S+ would hold 700 of 500 bps/]],
	["read uncommitted", [/under read committed, not read uncommitted/, /under read committed, not read uncommitted/]],
	["repeatable read", [/under read committed, not repeatable read/, /under read committed, not repeatable read/]],
	["serializable", [/under read committed, not serializable/, /under read committed, not serializable/]],
] as const)
	test(`concurrency: under ${level}, a direct write whose transaction began before another's commit passes neither an allowance nor a director pool`, async () => {
		const w = await world();
		const first = ok(await w.hire({ allowance_bps: 300 }));
		const stf = (await s.admin.query("select request from worker where role = $1", [first.worker])).rows[0].request;
		const roles = [newId("role"), newId("role")] as const;
		await s.admin.query("insert into role values ($1, $3, 'worker'), ($2, $3, 'worker')", [...roles, w.business]);
		// A director pool of 500 with one venture holding 300 of it.
		const director = newId("role");
		const [v1, v2] = [newId("business"), newId("business")];
		await s.admin.query("insert into role values ($1, null, 'director')", [director]);
		await s.admin.query("insert into business (id, entity, name) values ($1, $3, 'V1'), ($2, $3, 'V2')", [v1, v2, w.entity]);
		await s.admin.query("insert into staffing_allowance (entity, route, holder, director, amount_bps, set_by, set_at) values ($1, $2, 'director', $3, 500, $4, now())", [w.entity, w.route, director, w.role.ceo]);
		await s.admin.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, $4, 300, $5, now())", [w.entity, w.route, v1, director, w.role.ceo]);
		const timed = new pg.Pool({ connectionString: (s.control as unknown as { options: { connectionString: string } }).options.connectionString, max: 2, options: "-c lock_timeout=5000" });
		const [a, b] = [await timed.connect(), await timed.connect()];
		// b's transaction reads first, then a commits its write, then b writes for the same last room.
		const race = async (write: (c: pg.PoolClient) => Promise<unknown>, other: (c: pg.PoolClient) => Promise<unknown>) => {
			await b.query(`begin isolation level ${level}`);
			await b.query("select from worker, staffing_allowance limit 1");
			await other(a);
			const second = await write(b).then(
				() => "written",
				(e: Error) => e.message,
			);
			await b.query("rollback");
			return second;
		};
		const worker = (c: pg.PoolClient, role: string) =>
			c.query("insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at) values ($1, $2, $3, 'support', '{support.reply}', 'fast', $4, 100, 'active', $5, $6, now())", [role, w.entity, w.business, w.route, w.role.gm, stf]);
		try {
			assert.match(await race((c) => worker(c, roles[1]), (c) => worker(c, roles[0])), refused[0]);
			assert.match(
				await race(
					(c) => c.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, $4, 200, $5, now())", [w.entity, w.route, v2, director, w.role.ceo]),
					(c) => c.query("update staffing_allowance set amount_bps = 500 where business = $1", [v1]),
				),
				refused[1],
			);
		} finally {
			a.release();
			b.release();
			await close(timed);
		}
		assert.deepEqual((await w.workers()).map((r) => r.allowance_bps), [300, 100]);
		assert.equal(Number((await s.admin.query("select sum(amount_bps) as n from staffing_allowance where pool = $1", [director])).rows[0].n), 500);
	});
