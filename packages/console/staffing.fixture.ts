// The Staffing page's fixture (build plan PR-12c), for its database test and its screenshots: on a console harness,
// two routes, allowances for both ventures and the finance department, workers in each state, and two open requests,
// one waiting on the CEO for the Controller's input and one routed to the owner as a policy change with the input.
// Everything goes through control's staffing, as the agents' calls will.
import { readFileSync } from "node:fs";
import { staffing } from "../control/staffing/staffing.ts";
import { signDocument } from "../core/authority/signed.ts";
import { type BusinessId, newId, type RoleId, type StaffingRequestId, type TaskId } from "../core/ids.ts";
import { parsePolicy } from "../core/staffing/staffing.ts";
import { context, files, taskType } from "../core/tasks/fixture.ts";
import { loadRegistry } from "../core/tasks/registry.ts";
import type { Instant } from "../core/treasury/keys.ts";
import type { Harness } from "./harness.ts";

const operating = JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const typeFiles = files(
	taskType("support.reply", { role: "worker", skill: "support", tier: "fast" }),
	taskType("support.triage", { role: "worker", skill: "support", tier: "strong" }),
	taskType("support.escalation", { role: "worker", skill: "support", tier: "frontier" }),
	taskType("finance.match", { role: "worker", skill: "accounting-clerk", tier: "fast" }),
);

const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => {
	if (!r.ok) throw new Error(`fixture refused: ${r.reason}`);
	return r.value;
};

export async function staffingFixture(w: Harness) {
	const registry = loadRegistry(typeFiles, context(typeFiles));
	const policy = parsePolicy(operating);
	if (!registry.ok || !policy.ok) throw new Error("the fixture's task types or operating policy do not load");
	const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString() as Instant;
	const week = new Date(Date.now() + 7 * 86_400_000).toISOString() as Instant;
	const [ledgerline, quiet] = w.businesses as [BusinessId, BusinessId];
	// The policy in force carries the operating policy's staffing rules and split.
	const v = (await w.s.admin.query("select document, version from policy_version where entity = $1 order by version desc limit 1", [w.entity])).rows[0];
	await w.s.admin.query("insert into policy_version values ($1, $2, $3, $4, 'fixture')", [newId("policy_version"), w.entity, v.version + 1, { ...v.document, staffing: operating.staffing, inference_split_bps: operating.inference_split_bps, plan_usage: operating.plan_usage }]);
	for (const [id, tool, order] of [["claude-a", "claude-code", 1], ["codex-a", "codex", 2]] as const) await w.s.admin.query("insert into plan_account (id, tool, route_order) values ($1, $2, $3)", [id, tool, order]);
	// The second venture's GM, and a task the first venture's GM owns, for its request.
	const gm2 = newId("role") as RoleId;
	await w.s.admin.query("insert into role values ($1, $2, 'gm')", [gm2, quiet]);
	const task = newId("task") as TaskId;
	await w.s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, business, task_type, $2, deadline from task where id = $3", [task, w.role.gm, w.task]);
	for (const r of [w.role.ceo, w.role.gm, gm2, w.role.controller]) ok(await w.a.delegate(signDocument({ role: r, kind: "staff", scope: { entity: w.entity }, limits: {}, version: 1, revoked: false }, w.owner.privateKey)));

	const x = staffing({ pool: w.s.control, entity: w.entity, authority: w.a, registry: registry.registry, policy: policy.value });
	const venture = (business: string) => ({ kind: "venture" as const, business });
	ok(await x.assign({ by: w.role.ceo, target: venture(ledgerline), route: "claude-a", amount_bps: 400, at: at(72) }));
	ok(await x.assign({ by: w.role.ceo, target: { kind: "department", department: "finance" }, route: "claude-a", amount_bps: 600, at: at(72) }));
	ok(await x.assign({ by: w.role.ceo, target: venture(quiet), route: "codex-a", amount_bps: 300, at: at(72) }));
	const support = ok(await x.hire({ by: w.role.gm, holder: venture(ledgerline), skill: "support", task_types: ["support.reply"], route: "claude-a", allowance_bps: 150, at: at(48) }));
	const triage = ok(await x.hire({ by: w.role.gm, holder: venture(ledgerline), skill: "support", task_types: ["support.reply", "support.triage"], route: "claude-a", allowance_bps: 250, at: at(47) }));
	ok(await x.hire({ by: w.role.controller, holder: { kind: "department", department: "finance" }, skill: "accounting-clerk", task_types: ["finance.match"], route: "claude-a", allowance_bps: 200, at: at(46) }));
	const quietSupport = ok(await x.hire({ by: gm2, holder: venture(quiet), skill: "support", task_types: ["support.reply"], route: "codex-a", allowance_bps: 100, at: at(45) }));
	ok(await x.retire({ by: gm2, worker: quietSupport.worker, at: at(20) }));
	// Ledgerline's allowance is spent, so a frontier escalation worker goes to the CEO, and 1,500 bps more goes past
	// the route's Workers share to the owner, with the Controller's input.
	const why = { accepted_per_month: 40, queued_tasks: 12 };
	const frontier = ok(await x.request({ by: w.role.gm, task, act: "hire", holder: venture(ledgerline), skill: "support", task_types: ["support.escalation"], route: "claude-a", allowance_bps: 200, justification: why, expires_at: week, at: at(6) }));
	const more = ok(await x.request({ by: w.role.gm, task, act: "allowance", holder: venture(ledgerline), route: "claude-a", allowance_bps: 1500, justification: why, expires_at: week, at: at(5) }));
	const facts = (await w.s.admin.query("select facts from staffing_request where id = $1", [more.request])).rows[0].facts;
	ok(await x.input({ by: w.role.controller, request: more.request, input: { facts, recommendation: "reject", reason: "the route is past its switch threshold most weeks" }, at: at(4) }));
	return { x, gm2, support: support.worker, triage: triage.worker, retired: quietSupport.worker, frontier: frontier.request as StaffingRequestId, more: more.request as StaffingRequestId };
}
