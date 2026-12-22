// The records and decisions of records.ts through the agent tools, against Postgres, on the modules control's main
// builds (L126). Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/records.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { manifestFor } from "../../core/connector/account.ts";
import { type BusinessId, ID_PREFIXES, type IdPrefix, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import { parseBoardPolicy } from "../../core/infra/board.ts";
import { tagFile } from "../../core/library/library.ts";
import { parsePolicy as parseStaffing } from "../../core/staffing/staffing.ts";
import type { Schema } from "../../core/tasks/schema.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { openHolds, settleCitations } from "../../audit/transcripts.ts";
import { after, before, test } from "../../db/db-test.ts";
import { authority } from "../authority/authority.ts";
import { brain, type Brain } from "../brain/brain.ts";
import { fakeWorker } from "../brain/worker.ts";
import { openCase, tx } from "../compliance/cases.ts";
import { TRIGGER as COUNTRY } from "../compliance/country.ts";
import { delivery } from "../delivery/delivery.ts";
import { infra } from "../infra/infra.ts";
import { fileStack, STACK } from "../infra/stack.ts";
import { library } from "../library/library.ts";
import { provisioning } from "../provisioning/provisioning.ts";
import { importMemo } from "../research/research.ts";
import { staffing } from "../staffing/staffing.ts";
import { loadTaskTypes } from "../tasks/load.ts";
import { taskControl } from "../tasks/tasks.ts";
import { fund, type Scratch, scratch, vectors, type World } from "../treasury/fixture.ts";
import { openTreasury, treasury } from "../treasury/treasury.ts";
import { ventures } from "../ventures/ventures.ts";
import { joinable } from "./joined.ts";
import { DECISIONS, records, SUBMITS } from "./records.ts";
import { toolServer } from "./server.ts";
import { TOOL_NAMES } from "./tools.ts";

const OPERATING = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const TITLES = ["ceo", "director", "research_lead", "gm", "worker", "controller", "compliance", "independent_reviewer", "platform_lead", "qa"] as const satisfies readonly RoleTitle[];
type Title = (typeof TITLES)[number];
const now = () => new Date().toISOString() as Instant;
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString() as Instant;
const value = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");

// The owner's hosting settings, and each change plan's body as it reached the board or a provisioning plan's step.
const SUB = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups";
const HOSTING = { VENTURE_APPS: "00000000-0000-4000-8000-000000000001/rg-ventures", VENTURE_LOCATION: "westus3", GITLAB_VM: `${SUB}/rg-gitlab/providers/Microsoft.Compute/virtualMachines/vm-gitlab`, GITLAB_LOCATION: "westus3" };
const plans: any[] = [];

let s: Scratch;
let lib: ReturnType<typeof library>;
let home: string;
let b: Brain;
let server: ReturnType<typeof toolServer>;
let bare: ReturnType<typeof toolServer>;
const entity = newId("legal_entity") as LegalEntityId;
const business = newId("business") as BusinessId;
const policyVersion = newId("policy_version");
const role = {} as Record<Title, RoleId>;
const runs = {} as Record<Title, { run: string; key: string }>;
const route = `route-records-${process.pid}`;
before(async () => {
	s = await scratch("recordstool");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [policyVersion, entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	await s.admin.query("insert into plan_account (id, tool, route_order) values ($1, 'claude-code', 7)", [route]);
	const tty = newId("task_type");
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	for (const t of TITLES) {
		role[t] = newId("role") as RoleId;
		const of = t === "gm" ? business : null;
		await s.admin.query("insert into role values ($1, $2, $3)", [role[t], of, t]);
		const [task, run, key] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex")];
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, of, tty, role[t]]);
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, task, role[t], entity, createHash("sha256").update(key).digest("hex"), TOOL_NAMES]);
		runs[t] = { run, key };
	}
	await s.admin.query("insert into role values ($1, null, 'owner')", [newId("role")]);
	await openTreasury(s.control, entity);
	home = mkdtempSync(join(tmpdir(), "records-tool-"));
	const joined = joinable(s.control);
	const { pool } = joined;
	const dir = join(home, "brain.git");
	b = brain({ pool, entity, dir, worker: fakeWorker(dir) });
	await b.open(now());
	const registry = loadTaskTypes();
	const a = authority({ pool, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating: OPERATING, claims: async () => new Map() });
	for (const t of ["ceo", "gm"] as const) value(await a.delegate(signDocument({ role: role[t], kind: "staff", scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	const [staff, board] = [parseStaffing(OPERATING), parseBoardPolicy(OPERATING.review_board)];
	if (!staff.ok || !board.ok) throw new Error("the launch policy does not parse");
	const tasks = taskControl({ pool, registry, policy: OPERATING.loop.ladder, briefingCap: 6_000, tz: "UTC", caps: { tasks_per_role_per_day: 50, open_tasks_per_role: 50 }, now: () => Date.now() });
	const inf = infra({ pool, entity, authority: a, board: board.value, tz: "UTC" });
	lib = library({ pool, entity, allowed: OPERATING.provisioning.open_source_allowed, policy: OPERATING.library, open: tasks.open, publish: a.filePublish });
	const prov = provisioning({ pool, entity, tz: "UTC", infra: inf, tasks, roles: { ceo: role.ceo, owner: role.ceo, leads: {} }, limits: { forecast_horizon_months: 3, ...OPERATING.provisioning, account_readers: [] } } as never);
	const filed = records({
		joined,
		entity,
		tz: "UTC",
		registry,
		authority: a,
		staffing: staffing({ pool, entity, authority: a, registry, policy: staff.value }),
		delivery: delivery({ pool, tasks, policy: OPERATING }),
		tasks,
		library: lib,
		ventures: ventures({ pool, policy: OPERATING.ventures, ownerKey: owner.publicKey, now }),
		infra: { ...inf, submit: (r) => (plans.push(r.plan), inf.submit(r)) },
		provisioning: { ...prov, startChange: (r) => (plans.push(r.body), prov.startChange(r)) },
		hosting: HOSTING,
		brain: b,
		research: { policy: OPERATING, holdbacks: (vectors.policy as { holdbacks: never }).holdbacks, manifests: async () => manifestFor },
	});
	server = toolServer({ pool, authority: a, now, records: filed });
	bare = toolServer({ pool: s.control, authority: a, now });
});
after(async () => {
	await s.drop();
	rmSync(home, { recursive: true, force: true });
});

type Reply = { ok: boolean; result?: any; refused?: string; message?: string };
const ask = async (t: Title, tool: string, input: unknown, at = server): Promise<Reply> => (await at.call({ ...runs[t], tool, input })) as Reply;
const submit = (t: Title, kind: string, fields: object) => ask(t, "submit", { record: { kind, ...fields } });
const decide = (t: Title, request: string, decision: unknown) => ask(t, "decide", { request, decision });
const done = (r: Reply) => (r.ok ? r.result : assert.fail(`${r.refused}: ${r.message}`));
const events = async (type: string) => (await s.admin.query("select actor, business, payload from event where entity = $1 and type = $2 order by seq", [entity, type])).rows;

// A value each shape takes, so a row's own operation is what answers.
const sample = (f: Schema | { own: string }): unknown => {
	if ("own" in f) return {};
	switch (f.type) {
		case "object":
			return Object.fromEntries(f.required.map((k) => [k, sample(f.properties[k]!)]));
		case "array":
			return [sample(f.items)];
		case "integer":
			return Math.max(1, f.minimum ?? 1);
		case "boolean":
			return false;
		case "string": {
			if (f.enum) return f.enum[0];
			const p = f.pattern && /^\^([a-z]+)_\[0-7\]/.exec(f.pattern.source)?.[1];
			if (p) return newId(ID_PREFIXES[p as IdPrefix]);
			return f.pattern?.source.startsWith("^\\d{4}-\\d{2}-\\d{2}T") ? inDays(30) : f.pattern?.source.startsWith("^\\d{4}") ? inDays(30).slice(0, 10) : f.pattern?.source.includes("{40}") ? "a".repeat(40) : "x";
		}
	}
};
async function inTx<T>(body: (c: pg.PoolClient) => Promise<T>): Promise<T> {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		const v = await body(c);
		await c.query("commit");
		return v;
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
}
const filled = (r: { fields: Record<string, Schema | { own: string }> }) => Object.fromEntries(Object.entries(r.fields).map(([k, f]) => [k, sample(f)]));

test("L126: every record a role may submit or decide reaches its operation, which answers for itself", async () => {
	// The fields only one of which a row takes, or that an operation parses whole.
	const over: Record<string, object> = { "connector.propose": { provider: "example-crm" }, "incident.record": { incident: newId("ticket") }, "incident.review": { incident: newId("compliance_case") }, "staffing.assign": { business }, "standing.propose": { business }, "capital.draft": { options: [] }, "case.open": { business: newId("business") }, "offer.file": { contact: "help@example.com" }, "case.launch_check": { preview_check: "1" }, "provisioning.change": { body: { cost: { terms: {} } } }, "envelope.move": { to: "pilot" }, "ticket.file": { business: newId("business"), evidence: { task: "a" } }, "hold.place": { scope: "connector", connector: newId("connector") }, "library.submit": { files: [] } };
	const answers: Record<string, string | undefined> = {};
	for (const [kind, r] of Object.entries(SUBMITS)) {
		const a = await submit(r.by[0] as Title, kind, { ...filled(r), ...over[kind] });
		answers[kind] = a.ok ? "ok" : a.refused;
	}
	for (const [prefix, rows] of Object.entries(DECISIONS))
		for (const [i, r] of rows.entries()) {
			const by = r.by.find((t) => t !== "owner") as Title;
			const a = await decide(by, newId(ID_PREFIXES[prefix as IdPrefix]), filled(r));
			answers[`${prefix} ${i}`] = a.ok ? "ok" : a.refused;
		}
	assert.deepEqual(answers, {
		"idea.move": "unknown_idea",
		"experiment.register": "unknown_idea",
		"experiment.grade": "unknown_experiment",
		"simulation.run": "not_permitted",
		"idea.override_owner_minutes": "unknown_idea",
		"idea.override_budget": "unknown_idea",
		"pitch.file": "invalid_field",
		"pitch.challenge": "no_pitch",
		"pitch.readiness": "unknown_idea",
		"idea.incubate": "unknown_idea",
		"capital.draft": "ok",
		"request.challenge": "unknown_request",
		"staffing.assign": "unknown_route",
		"staffing.hire": "unknown_task_type",
		"staffing.resize": "unknown_worker",
		"staffing.retire": "unknown_worker",
		"staffing.request": "no_task_types",
		"staffing.input": "unknown_request",
		"objective.propose": "unregistered_metric",
		"venture.recovery": "unknown_business",
		"venture.owner_capital": "unknown_business",
		"venture.propose_move": "ok",
		"envelope.move": "category_exhausted",
		"ticket.file": "unknown_business",
		"incident.record": "unknown_incident",
		"incident.review": "unknown_incident",
		"task.adhoc": "unknown_role",
		"hold.place": "unknown_connector",
		"transcript.hold": "no_transcript",
		"transcript.release": "no_open_hold",
		"standing.propose": "covers_nothing",
		"owner.exception": "ok",
		"library.submit": "bad_version",
		"library.use": "unknown_item",
		"change.plan": "invalid_plan",
		"change.delegate": "unknown_plan",
		"provisioning.change": "unknown_plan",
		"provisioning.purchase": "unknown_plan",
		"provisioning.torn_down": "unknown_plan",
		"provisioning.teardown": "unknown_plan",
		"connector.propose": "ok",
		"offer.file": "ok",
		"case.launch_check": "no_offer_filed",
		"case.refund_sales": "no_venture",
		"subscription.used": "unknown_subscription",
		"subscription.cancel": "unknown_subscription",
		"case.open": "unknown_business",
		"idea 0": "unknown_idea",
		"obj 0": "unknown_objective",
		"obj 1": "unknown_objective",
		"chg 0": "unknown_plan",
		"chg 1": "unknown_plan",
		"con 0": "unknown_connector",
		"con 1": "unknown_connector",
		"con 2": "unknown_connector",
		"sub 0": "unknown_subscription",
		"case 0": "unknown_case",
		"case 1": "unknown_case",
		"case 2": "unknown_case",
		"clm 0": "unknown_claim",
		"cst 0": "unknown_question",
		"cst 1": "unknown_question",
		"tkt 0": "unknown_ticket",
		"lib 0": "unknown_item",
		"lib 1": "unknown_item",
		"biz 0": "not_proposed",
		"biz 1": "unknown_business",
	});
});

test("L126: the records view names what the run's own title may submit and decide, with each field's shape", async () => {
	const view = async (t: Title) => done(await ask(t, "query", { view: "records" })) as { submit: { kind: string; does: string; fields: Record<string, string> }[]; decide: { request: string; fields: Record<string, string> }[] };
	const [gm, reviewer, controller] = [await view("gm"), await view("independent_reviewer"), await view("controller")];
	assert.ok(gm.submit.some((r) => r.kind === "staffing.hire") && !gm.submit.some((r) => r.kind === "idea.move" || r.kind === "staffing.assign"));
	assert.deepEqual(reviewer.submit.find((r) => r.kind === "experiment.grade")?.fields, { experiment: "a exp_ id", paid_orders: "a whole number, 0 or more", spend_cents: "a whole number, 0 or more", notes: "text" });
	assert.deepEqual(reviewer.submit.find((r) => r.kind === "case.open")?.fields, { business: "a biz_ id", reason: "text", activity: "text", authorities: "[text]", review_on: "a day, YYYY-MM-DD", "affected?": reviewer.submit.find((r) => r.kind === "case.open")?.fields["affected?"] });
	assert.ok(!controller.decide.some((r) => r.request === "a case_ id"), "only Compliance decides a case");
	assert.equal((await ask("gm", "query", { view: "records" }, bare)).refused, "unavailable");
	for (const input of [{ record: { kind: "case.open" } }]) assert.equal((await ask("gm", "submit", input, bare)).refused, "unavailable");
	assert.equal((await ask("ceo", "decide", { request: newId("idea"), decision: {} }, bare)).refused, "unavailable");
});

test("L126: another title's record, an unknown or missing field and a value of the wrong shape are refused before any operation runs", async () => {
	const no = async (r: Promise<Reply>) => [(await r).refused, (await r).message];
	assert.deepEqual(await no(submit("gm", "idea.move", { idea: newId("idea"), to: "screen" })), ["not_yours", "idea.move is not a gm's record"]);
	const item = newId("compliance_case");
	assert.deepEqual(await no(decide("controller", item, { outcome: "reopened", reason: "x" })), ["not_yours", `no decision on ${item} is a controller's`]);
	assert.deepEqual(await no(submit("research_lead", "idea.move", { idea: "idea_1", to: "pitch", by: role.ceo })), ["bad_input", "idea.move: idea does not match its pattern; by is not a field"]);
	assert.deepEqual(await no(submit("research_lead", "idea.move", { idea: newId("idea"), to: "pitch", by: role.ceo })), ["bad_input", "idea.move: by is not a field"], "alone it is refused too");
	assert.deepEqual(await no(submit("research_lead", "idea.move", { to: "test" })), ["bad_input", "idea.move: idea is missing; to is not one of screen, model, simulate, pitch, archived"]);
	// A decision's problems are those of the row it comes nearest to.
	assert.deepEqual(await no(decide("compliance", item, { refer_to: "the president", reason: "x" })), ["bad_input", `the decision on ${item}: refer_to is not one of counsel, accountant, owner`]);
	assert.equal((await decide("compliance", item, "reopen")).refused, "bad_input");
	assert.equal((await submit("worker", "simulation.run", { idea: newId("idea"), model: newId("model_record"), mode: "rerun" })).message, "control refused simulation.run: bad_input (a rerun run names idea, model, of)");
	assert.equal((await submit("ceo", "staffing.assign", { route, amount_bps: 100 })).refused, "bad_input");
});

test("L126: the CEO assigns an allowance, and the GM hires, resizes and retires a worker of its own venture", async () => {
	done(await submit("ceo", "staffing.assign", { route, amount_bps: 400, business }));
	const hired = done(await submit("gm", "staffing.hire", { skill: "support", task_types: ["mail.inbound"], route, allowance_bps: 100 })) as { worker?: string } | string;
	const worker = (await s.admin.query("select role, business, skill, allowance_bps, state from worker where entity = $1", [entity])).rows;
	assert.deepEqual(worker.map(({ role: _, ...w }) => w), [{ business, skill: "support", allowance_bps: 100, state: "active" }], JSON.stringify(hired));
	assert.equal((await submit("research_lead", "staffing.resize", { worker: worker[0].role, allowance_bps: 50 })).ok, false, "another holder's worker");
	done(await submit("gm", "staffing.resize", { worker: worker[0].role, allowance_bps: 200 }));
	assert.ok((await submit("gm", "staffing.hire", { skill: "support", task_types: ["mail.inbound"], route, allowance_bps: 300 })).refused, "past the venture's allowance");
	done(await submit("gm", "staffing.retire", { worker: worker[0].role }));
	assert.deepEqual((await s.admin.query("select allowance_bps, state from worker where entity = $1", [entity])).rows, [{ allowance_bps: 200, state: "retired" }]);
});

test("L126: the Research lead proposes its department's objective, the CEO approves it, and its setter's level is never the agent's word", async () => {
	const kr = { metric: "loop.l3_run_share_bps", baseline: 1_000, target: 5_000, deadline: inDays(20) };
	done(await submit("research_lead", "objective.propose", { statement: "More of the loop runs at L3", deadline: inDays(21), key_results: [kr] }));
	const o = (await s.admin.query("select id, level, department, business, state from objective where entity = $1", [entity])).rows;
	assert.deepEqual(o.map(({ id: _, ...x }) => x), [{ level: "department", department: "research", business: null, state: "draft" }]);
	assert.ok((await decide("director", o[0].id, { outcome: "approved" })).refused);
	done(await decide("ceo", o[0].id, { outcome: "approved" }));
	assert.equal((await s.admin.query("select state from objective where id = $1", [o[0].id])).rows[0].state, "active");
});

test("L126: a GM opens a compliance case only for its own venture, its hold lands with it, and Compliance refers it to counsel", async () => {
	const facts = { reason: "a supplier's claim about safety", activity: "claims", authorities: ["16 CFR 255"], review_on: inDays(30).slice(0, 10), affected: "mail.send" };
	assert.equal((await submit("gm", "case.open", { business: newId("business"), ...facts })).refused, "not_your_venture");
	const opened = done(await submit("gm", "case.open", { business, ...facts })) as { case: string; hold: string };
	assert.equal((await s.admin.query("select kind from hold where id = $1 and released_at is null", [opened.hold])).rows[0]?.kind, "mail.send");
	done(await decide("compliance", opened.case, { refer_to: "counsel", reason: "no playbook covers the claim" }));
	assert.equal((await s.admin.query("select state from compliance_case where id = $1", [opened.case])).rows[0].state, "referred");
	assert.equal((await decide("compliance", opened.case, { refer_to: "counsel", reason: "again" })).refused, "wrong_state");
	assert.equal((await events("case.opened")).at(-1)?.actor, `${role.gm}@office_control`);
	// A review of a vendor's terms that lets them stand says what they allow. Today no playbook decides one, so Compliance
	// refers it, and the owner records what the person it went to decided.
	const review = done(await submit("compliance", "case.open", { business, reason: "vendor_terms", activity: "an account at a data vendor", authorities: [], review_on: "2027-06-01" })) as { case: string };
	const allow = { outcome: "allow", conditions: [], review_on: "2027-06-01", playbooks: ["case.vendor_terms@1"] };
	const terms = { data_classes: ["business_internal"], automated_access: true, agent_use: true, commercial_use: true };
	assert.equal((await decide("compliance", review.case, allow)).refused, "terms_facts_missing");
	assert.equal((await decide("compliance", review.case, { ...allow, terms: { ...terms, agent_use: "yes" } })).refused, "bad_input");
	assert.equal((await decide("compliance", review.case, { ...allow, terms })).refused, "no_matching_playbook");
	assert.equal((await decide("compliance", review.case, { ...allow, outcome: "block" })).refused, "no_matching_playbook", "a blocked review says nothing of what is allowed");
});

test("L148: the CEO proposes a standing authorization for what went to the owner, and no other title files one", async () => {
	const request = newId("action_request");
	const action = { kind: "purchase", entity, business, vendor: "example-hosting", terms: { period: "month", unit_cents: 2_800, min_term_months: 12 }, amount_cents: 33_600 };
	const task = (await s.admin.query("select task from agent_run where id = $1", [runs.gm.run])).rows[0].task;
	await s.admin.query("insert into action_request (id, task, requester, digest, action) values ($1, $2, $3, $4, $5)", [request, task, role.gm, "0".repeat(64), action]);
	await s.admin.query("insert into approval_hop (action_request, hop, approvers, reason) values ($1, 1, '{owner}', 'routed')", [request]);
	await s.control.query("select append_event($1, 'action.requested', $2, $3, $4, $5, $6)", [newId("event"), entity, business, policyVersion, { action_request: request }, role.gm]);
	const wish = { kind_of_action: "purchase", business, counterparty: "example-hosting", per_action_cents: 33_600, period_cents: 33_600, period_days: 30, days: 90, reason: "the plan renews on the same terms" };
	const plan = { plan_cents_a_month: 2_800, plan_min_term_months: 12 };
	assert.equal((await submit("gm", "standing.propose", wish)).refused, "not_yours");
	assert.equal((await submit("ceo", "standing.propose", { ...wish, kind_of_action: "staffing.request" })).refused, "bad_input");
	assert.equal((await submit("ceo", "standing.propose", { ...wish, business: newId("business") })).refused, "unknown_business");
	assert.deepEqual([(await submit("ceo", "standing.propose", { ...wish, plan_cents_a_month: 2_800 })).message, (await submit("ceo", "standing.propose", { ...wish, ...plan, plan_min_term_months: 11 })).refused], ["control refused standing.propose: bad_input (plan_cents_a_month and plan_min_term_months go together)", "covers_nothing"]);
	const filed = done(await submit("ceo", "standing.propose", { ...wish, ...plan })) as { owner_exception: string; past: { requests: number } };
	assert.equal(filed.past.requests, 1);
	const [e] = (await events("owner.exception_opened")).filter((x) => x.payload.standing);
	assert.deepEqual([e.actor, e.business, e.payload.owner_exception, e.payload.standing.conditions, e.payload.standing.days], [`${role.ceo}@office_control`, business, filed.owner_exception, [{ condition: "plan", period: "month", unit_cents: 2_800, min_term_months: 12 }], 90]);
	assert.equal((await submit("ceo", "standing.propose", { ...wish, ...plan })).refused, "already_proposed");
});

test("L146: a GM proposes a connector for its own venture, the Platform lead decides it by what its decision names, and Compliance or the lead revokes it", async () => {
	const wish = { provider: "example-books", purpose: "send invoices", hours_saved_month: 5, saved_cents_month: 0, projected_use: "ten invoices a month", scopes: ["invoices.write"] };
	assert.equal((await submit("platform_lead", "connector.propose", wish)).refused, "not_yours");
	assert.equal((await submit("gm", "connector.propose", { ...wish, provider: "Example Books" })).refused, "bad_input");
	assert.equal((await submit("gm", "connector.propose", { ...wish, provider: "sendgrid" })).refused, "made_by_a_plan_step");
	const { connector } = done(await submit("gm", "connector.propose", wish)) as { connector: string };
	assert.deepEqual((await events("connector.transitioned")).at(-1), { actor: `${role.gm}@office_control`, business, payload: { connector, provider: "example-books", from: null, to: "proposed", proposal: (({ provider: _, ...p }) => p)(wish) } });
	const row = { provider: "example-books", monthly_cents: 0, source: "its pricing page", note: "free up to ten a month" };
	const yes = { outcome: "approved", comparison: [row, { ...row, provider: "none", note: "by hand" }], terms_case: newId("compliance_case") };
	assert.equal((await decide("gm", connector, yes)).refused, "not_yours");
	assert.equal((await decide("compliance", connector, yes)).refused, "bad_input", "Compliance only revokes one");
	assert.equal((await decide("platform_lead", connector, yes)).refused, "terms_not_reviewed");
	assert.equal((await decide("platform_lead", connector, { outcome: "tested", evidence: "ran it" })).refused, "wrong_state");
	assert.deepEqual(done(await decide("compliance", connector, { outcome: "revoked", reason: "the vendor sells its customers' data" })), { connector, state: "revoked" });
	assert.deepEqual((await events("connector.transitioned")).at(-1)?.actor, `${role.compliance}@office_control`);
	assert.equal((await decide("platform_lead", connector, { outcome: "revoked", reason: "again" })).refused, "wrong_state");
});

test("L133: a venture's GM files its offer and Compliance runs the launch gate on the site QA passed, each through the tools", async () => {
	const terms = { offer_kind: "digital", name: "Focus Pack", price_cents: 1900, refund_window_days: 14, contact: "help@example.com", collects: ["contact details"], messages: [{ channel: "chat", text: "You are talking with an AI agent of Fixture, not a person." }] };
	assert.equal((await submit("compliance", "offer.file", terms)).refused, "not_yours");
	assert.equal((await submit("gm", "offer.file", { ...terms, price_cents: 0 })).refused, "bad_input");
	assert.equal((await submit("gm", "offer.file", { ...terms, offer_kind: "physical" })).refused, "bad_input");
	const filed = done(await submit("gm", "offer.file", terms)) as { case: string };
	assert.deepEqual((await events("offer.filed")).at(-1)?.actor, `${role.gm}@office_control`);
	const id = await inTx(async (c) => {
		await c.query("set local session_replication_role = replica");
		return String((await c.query("insert into preview_check (business, commit_sha, revision, qa_role, passed, findings, checked_at) values ($1, $2, 'site--1', $3, true, '[]', now()) returning id", [business, "a".repeat(40), role.qa])).rows[0].id);
	});
	assert.equal((await submit("gm", "case.launch_check", { case: filed.case, preview_check: id })).refused, "not_yours", "no GM runs its own gate");
	const ran = done(await submit("compliance", "case.launch_check", { case: filed.case, preview_check: id, differs: ["no refund policy on the site"] })) as { passed: boolean; failures: { reason: string }[] };
	assert.deepEqual([ran.passed, ran.failures.map((f) => f.reason).includes("site_differs: no refund policy on the site")], [false, true]);
	assert.equal((await decide("compliance", filed.case, { refer_to: "counsel", reason: "again" })).refused, "launch_case");
});

test("L131: Compliance answers its task's venture's cases of a sale billed outside the checkout countries, and a task with no venture answers none", async () => {
	assert.equal((await submit("compliance", "case.refund_sales", { expires_at: inDays(3) })).refused, "no_venture");
	assert.equal((await submit("ceo", "provisioning.teardown", { plan: newId("provisioning_plan") })).refused, "not_yours", "a teardown is its venture's GM's");
	const other = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Another venture')", [other, entity]);
	const ctx = { entity, policyVersion, role: role.compliance, tz: "UTC" };
	const open = (b: BusinessId, charge: string) => tx(s.control, (c) => openCase(c, ctx as never, b, { reason: COUNTRY, activity: "refund", authorities: [], affected: null, review_on: inDays(30).slice(0, 10), charge }, now()));
	const opened = await open(business, "ch_unknown");
	await open(other, "ch_elsewhere");
	const [task, run, key] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex")];
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, $2, task_type, $3, deadline from task where owner_role = $3 limit 1", [task, business, role.compliance]);
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{submit}')", [run, task, role.compliance, entity, createHash("sha256").update(key).digest("hex")]);
	const answer = done((await server.call({ run, key, tool: "submit", input: { record: { kind: "case.refund_sales", expires_at: inDays(3) } } })) as Reply) as { refused: { case: string }[] };
	assert.deepEqual(answer.refused.map((x) => x.case), [opened.case], "the charge is unknown, so the case stays open");
});

test("L126: the independent reviewer verifies another role's claim, in the call's transaction", async () => {
	const c = value(await b.propose({ role: role.ceo, draft: { path: "portfolio/records-claim.md", scope: "portfolio", title: "Records claim", description: "Records claim.", kind: "other", data_class: "business_internal", source: `evt_${"0".repeat(26)}`, observed_at: now().slice(0, 10), confidence: "medium", review_by: inDays(20).slice(0, 10), body: "Refunds arrive early." } as never, at: now() }));
	assert.ok((await decide("ceo", c.claim, { act: "verify" })).refused, "its author");
	done(await decide("independent_reviewer", c.claim, { act: "verify" }));
	assert.match((await b.cardText("portfolio/records-claim.md")) ?? "", /^status: verified$/m);
	// The move's event follows the call's own row, and both are on one chain.
	const [called, moved] = (await s.admin.query("select type, actor from event where type in ('agent.tool_called', 'claim.transitioned') order by seq desc limit 2")).rows.reverse();
	assert.deepEqual([called, moved], [{ type: "agent.tool_called", actor: `${role.independent_reviewer}@office_control` }, { type: "claim.transitioned", actor: `${role.independent_reviewer}@office_control` }]);
});

test("L126: the reviewer's challenge of a pitch takes its time and routes from the records, and needs its evidence first", async () => {
	const lead = { entity, policyVersion: policyVersion as never, role: role.research_lead };
	const markdown = readFileSync(new URL("../research/fixtures/data-digest.md", import.meta.url), "utf8");
	const { idea } = value(await importMemo(s.control, lead, OPERATING, { source: "research/records.md", markdown, at: now() }));
	assert.equal((await submit("research_lead", "idea.move", { idea, to: "archived", reason: "" })).refused, "bad_input");
	await s.admin.query("update idea set stage = 'pitch' where id = $1", [idea]);
	await s.admin.query("insert into pitch (entity, idea, name, stack_budget_cents, offer_kind, partners, filed_by, owner_minutes, packets, filed_at) values ($1, $2, 'Data digest', 500, 'digital', '{stripe}', $3, 10, '{}', now())", [entity, idea, role.research_lead]);
	const challenge = () => submit("independent_reviewer", "pitch.challenge", { idea, changed_outcome: false });
	// Neither a report of this run of another kind nor another run's evidence is this challenge's.
	done(await ask("independent_reviewer", "report", { kind: "challenge.notes", body: { summary: "a start" } }));
	done(await ask("qa", "report", { kind: "challenge.evidence", body: { summary: "another run's" } }));
	assert.equal((await challenge()).refused, "no_evidence");
	done(await ask("independent_reviewer", "report", { kind: "challenge.evidence", body: { summary: "three sources" } }));
	assert.equal((await challenge()).refused, "no_route");
	await s.admin.query("insert into plan_usage (run, account, priority, estimate_bps) values ($1, $2, 'P2', 10)", [runs.independent_reviewer.run, route]);
	done(await challenge());
	const row = (await s.admin.query("select challenger, challenger_route, proposer_route, evidence_at < conclusion_at as ordered from funding_challenge")).rows;
	assert.deepEqual(row, [{ challenger: role.independent_reviewer, challenger_route: route, proposer_route: "none", ordered: true }]);
	assert.equal((await challenge()).refused, "already_challenged");
});

test("L126: the CEO moves unspent authority between envelopes with a reason, and nobody else does", async () => {
	await fund({ entity, t: treasury(s.control, entity) } as World, 500_000, now());
	const left = async () => Object.fromEntries((await s.admin.query("select category, remaining_cents::int as cents from envelope where entity = $1", [entity])).rows.map((r) => [r.category, r.cents]));
	const before = await left();
	const move = { from: "unallocated", to: "tools", amount_cents: 1_000, reason: "hosting for the pilot" };
	assert.equal((await submit("gm", "envelope.move", move)).refused, "not_yours");
	assert.equal((await submit("ceo", "envelope.move", { ...move, to: "unallocated" })).refused, "invalid_amount");
	done(await submit("ceo", "envelope.move", move));
	assert.deepEqual(await left(), { ...before, unallocated: before.unallocated - 1_000, tools: before.tools + 1_000 });
	const [e] = await events("envelope.moved");
	assert.deepEqual([e.actor, e.payload.reason, e.payload.amount], [`${role.ceo}@office_control`, move.reason, 1_000]);
});

test("L126: a venture's own roles file its tickets, a support worker only a support case's, and each names its venture and evidence", async () => {
	const x = { type: "bug", severity: "S3", breaks: [], summary: "The receipt shows no tax line", source: "support_case", found_by: "a support reply", evidence: { task: "t", expected: "a tax line", actual: "none" } };
	assert.equal((await submit("gm", "ticket.file", { ...x, business: newId("business") })).refused, "not_your_venture");
	assert.equal((await submit("worker", "ticket.file", x)).refused, "bad_input", "a role outside every venture names one");
	assert.equal((await submit("worker", "ticket.file", { ...x, business, source: "error_monitoring" })).refused, "not_qa_or_gm");
	assert.equal((await submit("gm", "ticket.file", { ...x, evidence: "a page" })).refused, "bad_input");
	for (const source of ["synthetic_check", "image_build"]) assert.equal((await submit("gm", "ticket.file", { ...x, source })).refused, "bad_input", `${source} is control's own`);
	const t = done(await submit("worker", "ticket.file", { ...x, business })) as { ticket: string };
	assert.deepEqual((await s.admin.query("select business, kind, severity, filed_by, source from ticket where id = $1", [t.ticket])).rows, [{ business, kind: "bug", severity: "S3", filed_by: role.worker, source: "support_case" }]);
});

const named = (type: string) => s.admin.query("insert into task_type (id, name, automation_level) values ($1, $2, 'per_business') on conflict (name) do nothing", [newId("task_type"), type]);

test("L138: an S1 ticket or a case is recorded as the incident of a task type that ran there, once, and its review, by a role that never did that work once it is settled, lets the type rise again", async () => {
	const type = "gm.daily_review";
	const state = async () => (await s.admin.query("select s.level, s.incident from task_type_state s join task_type k on k.id = s.task_type where s.entity = $1 and s.business = $2 and k.name = $3", [entity, business, type])).rows[0];
	const ticket = async (severity: string, at: string = business) => {
		const id = newId("ticket");
		await inTx(async (c) => {
			await c.query("set local session_replication_role = replica");
			await c.query(
				`insert into ticket (id, business, owner_role, severity, kind, state, breaks, summary, source, found_by, evidence, filed_by, filed_at, due_at, changed_at)
				values ($1, $2, $3, $4, 'bug', 'new', $5, 'The review read a customer list', 'support_case', 'a reply', '{"task":"t"}', $3, now(), now() + interval '1 day', now())`,
				[id, at, role.gm, severity, severity === "S1" ? ["customer_data"] : []],
			);
		});
		return id;
	};
	const [minor, open] = [await ticket("S2"), await ticket("S1")];
	const record = (t: Title, incident: string, task_type = type) => submit(t, "incident.record", { incident, task_type, class: "data" });
	const review = (t: Title, incident: string) => submit(t, "incident.review", { incident, task_type: type, finding: "The review now reads totals only." });
	assert.equal((await record("worker", open)).refused, "not_yours");
	assert.equal((await record("gm", minor)).refused, "not_an_incident");
	const elsewhere = newId("business");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'A venture this GM does not run')", [elsewhere, entity]);
	assert.equal((await record("gm", await ticket("S1", elsewhere))).refused, "not_your_venture");
	// The type ran once in each venture, first in the one the incident is not of.
	await named(type);
	const ran = async (at: string) => {
		const [task, run] = [newId("task"), newId("agent_run")];
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, $2, id, $3, now() + interval '1 day' from task_type where name = $4", [task, at, at === business ? role.gm : role.ceo, type]);
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools, finished_at, outcome) values ($1, $2, $3, $4, $5, false, '{}', now(), 'succeeded')", [run, task, at === business ? role.gm : role.ceo, entity, createHash("sha256").update(run).digest("hex")]);
	};
	await ran(elsewhere);
	assert.equal((await record("compliance", open)).refused, "never_ran");
	await ran(business);
	await s.admin.query("insert into task_type_state (task_type, entity, business, level) select id, $2, $3, 'L2' from task_type where name = $1", [type, entity, business]);
	done(await record("gm", open));
	assert.deepEqual(await state(), { level: "L1", incident: open });
	assert.equal((await record("compliance", open)).refused, "already_recorded");
	assert.equal((await review("independent_reviewer", open)).refused, "incident_open");
	await inTx(async (c) => {
		await c.query("set local session_replication_role = replica");
		await c.query("update ticket set state = 'wont_fix', reason = 'The list was a test one' where id = $1", [open]);
	});
	assert.equal((await review("gm", open)).refused, "not_yours");
	done(await review("independent_reviewer", open));
	assert.deepEqual(await state(), { level: "L1", incident: null });
	assert.deepEqual((await events("task_type.incident_reviewed")).map((e) => [e.actor, e.business, e.payload.incident, e.payload.finding]), [[`${role.independent_reviewer}@office_control`, business, open, "The review now reads totals only."]]);
	assert.equal((await record("compliance", open)).refused, "already_recorded", "nor after its review");
	assert.equal((await submit("gm", "incident.record", { incident: newId("compliance_case"), task_type: type, class: "money" })).refused, "unknown_incident");
});

test("L138: a role plans one-off work for a role of its own scope, which does it under its own skill and cites a key result", async () => {
	const [objective, kr] = [newId("objective"), newId("key_result")];
	await named("adhoc");
	await inTx(async (c) => {
		await c.query("set local session_replication_role = replica");
		await c.query("insert into objective (id, entity, business, level, statement, owner_role, deadline, state, started_at, approved_by) values ($1, $2, $3, 'venture', 'Launch', $4, current_date + 90, 'active', now(), $5)", [objective, entity, business, role.gm, role.ceo]);
		await c.query("insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, 'loop.adhoc_runs', 0, 1, current_date + 90)", [kr, objective]);
	});
	const plan = (o: object = {}, t: Title = "gm") => submit(t, "task.adhoc", { owner: role.gm, description: "Compare three help centers and list what ours lacks", key_result: kr, deadline: inDays(2), ...o });
	assert.equal((await plan({}, "qa")).refused, "not_yours");
	assert.equal((await plan({ key_result: newId("key_result") })).refused, "unknown_key_result");
	assert.equal((await plan({ owner: role.worker })).refused, "retired", "a worker with no hire holds no skill");
	const r = done(await plan()) as { task: string; nth: number; improvement: string | null };
	assert.deepEqual([r.nth, r.improvement], [1, null]);
	assert.deepEqual((await s.admin.query("select t.business, t.owner_role, t.key_result, k.name, a.role, a.skill from task t join task_type k on k.id = t.task_type join adhoc_work a on a.task = t.id where t.id = $1", [r.task])).rows, [{ business, owner_role: role.gm, key_result: kr, name: "adhoc", role: "gm", skill: "gm" }]);
	assert.equal((await events("task.created")).find((e) => e.payload.task === r.task)?.payload.by, role.gm, "the GM planned it");
});

test("L126: Compliance and the Controller place a hold of their own class, on a scope that names exactly its parts", async () => {
	const place = (t: Title, x: object) => submit(t, "hold.place", x);
	assert.equal((await place("gm", { scope: "entity" })).refused, "not_yours");
	for (const x of [{ scope: "action_class", business }, { scope: "entity", business }, { scope: "connector" }, { scope: "action_class", business, kind_of_action: "refund", except: ["purchase"] }]) assert.equal((await place("compliance", x)).refused, "bad_input", JSON.stringify(x));
	const [a, b2] = [done(await place("compliance", { scope: "action_class", business, kind_of_action: "ads.pause" })) as { hold: string }, done(await place("controller", { scope: "business", business, except: ["refund"] })) as { hold: string }];
	assert.deepEqual((await s.admin.query("select id, class, scope, placed_by, kind, except_kinds from hold where id = any($1) order by class", [[a.hold, b2.hold]])).rows, [
		{ id: a.hold, class: "compliance", scope: "action_class", placed_by: role.compliance, kind: "ads.pause", except_kinds: [] },
		{ id: b2.hold, class: "treasury", scope: "business", placed_by: role.controller, kind: null, except_kinds: ["refund"] },
	]);
	await s.admin.query("update hold set released_at = now(), released_by = $2 where id = $1", [b2.hold, role.controller]);
});

test("L126: a transcript hold is its placer's to release, once, and the audit job reads both records", async () => {
	const run = newId("agent_run");
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools, finished_at, transcript_sha256) select $1, task, role, entity, $2, false, tools, now(), $3 from agent_run where id = $4", [run, "e".repeat(64), "f".repeat(64), runs.gm.run]);
	const { hold } = done(await submit("compliance", "transcript.hold", { run, reason: "a customer dispute cites it" })) as { hold: string };
	assert.deepEqual([...(await openHolds(s.control))], [run]);
	assert.equal((await submit("independent_reviewer", "transcript.release", { run, hold })).refused, "no_open_hold");
	done(await submit("compliance", "transcript.release", { run, hold }));
	assert.equal((await openHolds(s.control)).size, 0);
	assert.equal((await submit("compliance", "transcript.release", { run, hold })).refused, "no_open_hold");
});

test("L137, G-73: Compliance cites a run in its open case and the reviewer in a request it challenged, each with a hold that ends with the record and returns when the case reopens", async () => {
	const ended = async () => {
		const run = newId("agent_run");
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools, finished_at, transcript_sha256) select $1, task, role, entity, $2, false, tools, now(), $3 from agent_run where id = $4", [run, createHash("sha256").update(run).digest("hex"), "f".repeat(64), runs.gm.run]);
		return run;
	};
	const [one, two] = [await ended(), await ended()];
	const facts = { reason: "a claim in an advert", activity: "advertising", authorities: ["ftc_act_5"], review_on: inDays(60).slice(0, 10) };
	const { case: kase } = done(await submit("compliance", "case.open", { business, ...facts })) as { case: string };
	// A request the reviewer challenged. The challenge's own rules have tests of their own.
	const request = newId("action_request");
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session_replication_role = replica");
		await c.query("insert into action_request (id, task, requester, digest, action, state) select $1, task, role, $4, jsonb_build_object('kind', 'purchase', 'entity', $2::text), 'pending_approval' from agent_run where id = $3", [request, entity, runs.gm.run, "a".repeat(64)]);
		await c.query("insert into challenge values ($1, $2, now() - interval '1 hour', now(), 'route-b', 'route-a', 2, false)", [request, role.independent_reviewer]);
		await c.query("commit");
	} finally {
		c.release(true);
	}
	const hold = (t: Title, run: string, cites: object) => submit(t, "transcript.hold", { run, reason: "the advert's draft", ...cites });
	const cited = async () => (await s.admin.query("select run, record_type, record_id, reader from transcript_citation order by record_type")).rows;
	assert.equal((await hold("compliance", one, { case: kase, request })).refused, "bad_input");
	assert.equal((await hold("independent_reviewer", one, { case: kase })).refused, "not_yours", "a case is Compliance's");
	assert.equal((await hold("compliance", two, { request })).refused, "not_yours", "a challenge is the reviewer's");
	assert.equal((await hold("compliance", one, { case: newId("compliance_case") })).refused, "no_open_record");
	assert.equal((await hold("independent_reviewer", two, { request: newId("action_request") })).refused, "no_open_record");
	assert.deepEqual([await cited(), (await openHolds(s.control)).size], [[], 0], "a refused citation writes nothing");
	const placed = done(await hold("compliance", one, { case: kase })) as { hold: string };
	done(await hold("independent_reviewer", two, { request }));
	assert.deepEqual(await cited(), [{ run: two, record_type: "challenge", record_id: request, reader: role.independent_reviewer }, { run: one, record_type: "compliance_case", record_id: kase, reader: role.compliance }]);
	const byHand = done(await hold("compliance", two, {})) as { hold: string };
	const held = async () => [...(await openHolds(s.control))].sort();
	const both = [one, two].sort();
	assert.deepEqual([await settleCitations(s.control, entity), await held()], [{ released: 0, held: 0 }, both], "open records keep their holds");

	await s.admin.query("update compliance_case set state = 'decided' where id = $1", [kase]);
	await s.admin.query("set session_replication_role = replica; update action_request set state = 'rejected' where id = '" + request + "'; set session_replication_role = origin");
	assert.deepEqual([await settleCitations(s.control, entity), await held()], [{ released: 2, held: 0 }, [two]], "a hold placed by hand stays");
	assert.equal((await hold("compliance", one, { case: kase })).refused, "no_open_record", "a decided case cites nothing more");
	assert.equal((await submit("compliance", "transcript.release", { run: one, hold: placed.hold })).refused, "no_open_hold");
	await s.admin.query("update compliance_case set state = 'open' where id = $1", [kase]);
	assert.deepEqual([await settleCitations(s.control, entity), await settleCitations(s.control, entity), await held()], [{ released: 0, held: 1 }, { released: 0, held: 0 }, both], "the reopened case holds its transcript again, once");
	done(await submit("compliance", "transcript.release", { run: two, hold: byHand.hold }));
	assert.deepEqual(await held(), [one]);
});

test("L126: any role asks the owner for an act by a deadline ahead, and the owner's exception names the task that asked", async () => {
	assert.equal((await submit("compliance", "owner.exception", { act: "Sign the W-9", deadline: inDays(-1) })).refused, "past_deadline");
	const { owner_exception } = done(await submit("compliance", "owner.exception", { act: "Sign the W-9", deadline: inDays(3) })) as { owner_exception: string };
	assert.deepEqual((await s.admin.query("select business, act from owner_exception where id = $1", [owner_exception])).rows, [{ business: null, act: "Sign the W-9" }]);
	const task = (await s.admin.query("select task from agent_run where id = $1", [runs.compliance.run])).rows[0].task;
	assert.deepEqual((await events("owner.exception_opened")).filter((e) => e.payload.owner_exception === owner_exception).map((e) => e.payload), [{ owner_exception, act: "Sign the W-9", task }]);
});

test("L126: a role submits a library item, its kind's reviewer approves it, and a venture's run records that it uses it", async () => {
	const kit = { item_kind: "brand", slug: "quiet-kit", version: "1.0.0", title: "Quiet kit", description: "Logo and colors.", license: "company-owned", owner_role: role.ceo, files: [{ path: "logo.svg", text: "<svg/>" }], from: [] };
	const { item } = done(await submit("platform_lead", "library.submit", kit)) as { item: string };
	assert.deepEqual((await s.admin.query("select author, provenance from library_version where item = $1", [item])).rows, [{ author: role.platform_lead, provenance: { task: (await s.admin.query("select task from agent_run where id = $1", [runs.platform_lead.run])).rows[0].task, from: [] } }]);
	// Control pins what the agent gave or named: a kept text, a legal template's, a tag's commit or an infra template.
	const held = async (i: string) => (await s.admin.query("select files, texts from library_version where item = $1", [i])).rows[0];
	assert.deepEqual(await held(item), { files: [{ path: "logo.svg", sha256: createHash("sha256").update("<svg/>").digest("hex") }], texts: { "logo.svg": "<svg/>" } });
	const base = { version: "1.0.0", title: "T", description: "D.", license: "company-owned", owner_role: role.ceo, from: [] };
	const path = "playbooks/templates/terms-of-service.md";
	const legal = done(await submit("compliance", "library.submit", { ...base, item_kind: "legal", slug: "terms", files: [{ path }], variables: ["business_name"] })) as { item: string };
	assert.deepEqual(await held(legal.item), { files: [{ path, sha256: createHash("sha256").update(readFileSync(new URL(`../../../${path}`, import.meta.url))).digest("hex") }], texts: null });
	const template = { parameters: { name: { type: "string" } }, resources: [] };
	const infra = done(await submit("platform_lead", "library.submit", { ...base, item_kind: "infra", slug: "app", template, variables: ["name"] })) as { item: string };
	assert.equal((await held(infra.item)).files[0].path, "template.json");
	const commit = "c".repeat(40);
	const code = done(await submit("platform_lead", "library.submit", { ...base, item_kind: "code", slug: "starter", commit, dependencies: [] })) as { item: string };
	assert.deepEqual((await held(code.item)).files, [tagFile("starter", "1.0.0", commit)]);
	for (const [o, why] of [
		[{ item_kind: "brand", files: [{ path: "a.md" }] }, /list of \{ path, text \}/],
		[{ item_kind: "brand" }, /list of \{ path, text \}/],
		[{ item_kind: "legal", files: [{ path: "playbooks/none.md" }] }, /no template of the legal register/],
		[{ item_kind: "legal", files: [{ path, text: "my own terms" }] }, /each under playbooks/],
		[{ item_kind: "code", commit, dependencies: [], files: [{ path: "a" }] }, /its tag/],
	] as const) {
		const a = await submit("platform_lead", "library.submit", { ...base, slug: "other", ...o });
		assert.deepEqual([a.refused, why.test(a.message ?? "")], ["bad_input", true], `${JSON.stringify(o)}: ${a.message}`);
	}
	assert.equal((await submit("platform_lead", "library.submit", { ...base, item_kind: "brand", slug: "leak", files: [{ path: "a.md", text: "write to jane.doe@example.com" }] })).refused, "scan", "an item's own text is scanned too");
	assert.equal((await submit("gm", "library.use", { item, version: "1.0.0", variables: {} })).refused, "not_reusable");
	assert.equal((await decide("gm", item, { version: "1.0.0", outcome: "approved" })).refused, "not_reviewer");
	done(await decide("ceo", item, { version: "1.0.0", outcome: "approved" }));
	assert.equal((await submit("gm", "library.use", { item, version: "1.0.0", variables: [] })).refused, "bad_input");
	done(await submit("gm", "library.use", { item, version: "1.0.0", variables: {} }));
	assert.deepEqual((await s.admin.query("select business, version from library_instance where item = $1", [item])).rows, [{ business, version: "1.0.0" }]);
	done(await decide("ceo", item, { version: "1.0.0", outcome: "withdrawn", reason: "a new logo" }));
});

// A change plan's fields but its resources.
const AZURE = (resources: object[]) => ({
	provider: "azure", region: "westus3", resources,
	cost: { terms: { period: "month", unit_cents: 100, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 }, price_source: "the Azure price list", priced_on: "2026-12-07" },
	lifetime: { removal_condition: "the tool is retired" }, data: ["business_internal"], network: { public_endpoint: false, egress: [] }, rollback: "resize it back", test: "it starts", incident: null, expires_at: inDays(5),
});

test("L152: a change plan needs no company id, and a refused one names each field, also through a plan's step", async () => {
	const plan = AZURE([{ id: `${SUB}/office/providers/Microsoft.App/containerApps/gitlab`, change: "stop", size: "4 GB" }]);
	const filed = await submit("platform_lead", "change.plan", { plan, category: "tools" });
	assert.equal(filed.refused, "unknown_vendor", "the plan itself passes: only its vendor is not on file here");
	const { region: _, ...bad } = plan;
	const no = await submit("platform_lead", "change.plan", { plan: { ...bad, size: "x" }, category: "tools" });
	assert.equal(no.refused, "invalid_plan");
	for (const f of ["plan.size is not a field", "plan.region must be"]) assert.ok(no.message!.includes(f), no.message);
	assert.ok(!no.message!.includes("entity"), no.message);
	assert.equal((await submit("platform_lead", "change.plan", { plan: { ...plan, entity: newId("legal_entity") }, category: "tools" })).refused, "wrong_entity", "a plan that names another company is judged, not corrected");
});

test("L156: control files each shipped template once as the Platform lead, an infra reviewer approves it, and a plan that names it gives no variables", async () => {
	const at = now();
	const file = () => fileStack({ pool: s.control, entity, library: lib, role: role.platform_lead, at });
	assert.deepEqual(await file(), { filed: STACK.map((t) => `${t.slug}@${t.version}`), refused: [] });
	assert.deepEqual(await file(), { filed: [], refused: [] }, "a second start files none");
	const held = (await s.admin.query("select i.name, i.id, v.version, v.status, v.author, i.business from library_item i join library_version v on v.item = i.id where i.entity = $1 and i.name = any ($2)", [entity, STACK.map((t) => t.slug)])).rows;
	assert.deepEqual([held.length, ...new Set(held.map((h) => `${h.status} ${h.author} ${h.business}`))], [4, `draft ${role.platform_lead} null`]);
	const app = held.find((h) => h.name === "venture-app");
	const template = { item: app.id, version: app.version, sha256: STACK.find((t) => t.slug === "venture-app")!.sha256, variables: {} };
	const plan = AZURE([{ id: `${SUB}/rg-ventures/providers/Microsoft.App/containerApps/pilot-web`, change: "create", size: "1 vCPU", template }]);
	assert.equal((await submit("gm", "change.plan", { plan: { ...plan, business }, category: "pilot" })).refused, "template_not_approved");
	assert.equal((await decide("platform_lead", app.id, { version: app.version, outcome: "approved" })).ok, false, "its author does not approve it");
	done(await decide("controller", app.id, { version: app.version, outcome: "approved" }));
	assert.equal((await submit("gm", "change.plan", { plan: { ...plan, business }, category: "pilot" })).refused, "unknown_vendor", "the plan itself passes: only its vendor is not on file here");
	const want = { appName: "pilot-web", business, location: "westus3" };
	assert.deepEqual(plans.at(-1).resources[0].template, { ...template, variables: want });
	// The same through a step of a provisioning plan, whose business the body need not name.
	const prv = newId("provisioning_plan");
	await s.admin.query("insert into provisioning_plan (id, business, entity, label, body, accepted_at) values ($1, $2, $3, 'stack', $4, now())", [prv, business, entity, { steps: [] }]);
	await submit("gm", "provisioning.change", { plan: prv, step: "app", body: plan, category: "pilot" });
	assert.deepEqual([plans.at(-1).business, plans.at(-1).resources[0].template.variables], [business, want]);
	// What control cannot fill never reaches the board, and its refusal says why.
	const reached = plans.length;
	for (const [resource, reason, says] of [
		[{ ...plan.resources[0]!, template: undefined }, "template_missing", /the hosting view lists the stack's templates/],
		[{ ...plan.resources[0]!, id: `${SUB}/rg-office/providers/Microsoft.App/containerApps/pilot-web` }, "stack_resource_wrong", /rg-ventures/],
		[{ id: `${SUB}/rg-gitlab/providers/Microsoft.App/jobs/job-x`, change: "create", size: "s", template: { ...template, sha256: STACK.find((t) => t.slug === "runner-job")!.sha256 } }, "stack_setting_missing", /has not set CI_IMAGE, CI_IDENTITY_ID, KEY_VAULT_URL/],
	] as const)
		for (const r of [await submit("gm", "change.plan", { plan: { ...plan, business, resources: [resource] }, category: "pilot" }), await submit("gm", "provisioning.change", { plan: prv, step: "app", body: { ...plan, resources: [resource] }, category: "pilot" })]) {
			assert.equal(r.refused, reason, r.message);
			assert.match(r.message!, says);
		}
	assert.equal(plans.length, reached);
});

test("L126: a move two roles sign needs the first one's proposal since the last move, and its verifier's decision reaches the move's guards", async () => {
	const biz = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Second')", [biz, entity]);
	const decided = (t: Title, verify: string) => decide(t, biz, { verify });
	assert.equal((await decided("ceo", "launched")).refused, "not_proposed");
	assert.equal((await submit("gm", "venture.propose_move", { event: "launched", business: biz })).refused, "not_your_venture");
	assert.equal((await submit("controller", "venture.propose_move", { event: "launched" })).refused, "bad_input");
	done(await submit("controller", "venture.propose_move", { event: "launched", business: biz }));
	assert.equal((await decided("controller", "launched")).refused, "own_proposal");
	assert.equal((await decided("ceo", "launched")).refused, "not_decider", "the Controller proposes no launch");
	assert.equal((await decide("ceo", business, { verify: "commercially_closed" })).refused, "not_proposed");
	done(await submit("gm", "venture.propose_move", { event: "launched" }));
	assert.equal((await decide("ceo", business, { verify: "launched" })).refused, "no_paid_order", "the CEO is the venture's director while no pool holds it");
});
