// The inbox (inbox.ts, docs/spec/14-operating-loop.md#the-inbox), against Postgres: each record that waits reaches the
// one role that answers it, under the type that role works it with, and control's minute opens each role's task once.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tasks/inbox.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { digestOf } from "../compliance/gate.ts";
import { filedOffer, type Terms } from "../compliance/launch.ts";
import { type Scratch, scratch } from "../treasury/fixture.ts";
import { INBOX_TYPES, type InboxConfig, inboxOf, KINDS, openInboxTasks, unsettled, waitingNow } from "./inbox.ts";
import { loadTaskTypes } from "./load.ts";
import { taskControl } from "./tasks.ts";

const OPERATING = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const AT = "2026-06-10T15:00:00.000Z" as Instant;
const HOUR = 3_600_000;
const later = (ms: number) => new Date(Date.parse(AT) + ms).toISOString() as Instant;
const DUE = later(5 * HOUR);

let s: Scratch;
let free: pg.Client;
const columns = new Map<string, { name: string; type: string; required: boolean }[]>();
before(async () => {
	s = await scratch("inbox");
	free = new pg.Client({ connectionString: s.url });
	await free.connect();
	await free.query("set session_replication_role = replica");
	// A row here holds only what the sources read. The operations that write whole rows have tests of their own.
	for (const r of (await free.query("select conrelid::regclass::text as t, conname from pg_constraint where contype = 'c' and connamespace = 'public'::regnamespace and conrelid::regclass::text <> 'inbox_item'")).rows) await free.query(`alter table ${r.t} drop constraint "${r.conname}"`);
	for (const r of (await free.query("select table_name, column_name, data_type, is_nullable = 'NO' and column_default is null and is_generated = 'NEVER' and is_identity = 'NO' as required from information_schema.columns where table_schema = 'public'")).rows)
		columns.set(r.table_name, [...(columns.get(r.table_name) ?? []), { name: r.column_name, type: r.data_type, required: r.required }]);
});
after(async () => {
	await free.end();
	await s.drop();
});

const FILL: Record<string, unknown> = { text: "x", bigint: 1, integer: 1, smallint: 1, boolean: false, jsonb: "{}", ARRAY: "{}", "timestamp with time zone": AT, date: "2026-06-10", tsvector: "" };
async function put(table: string, row: Record<string, unknown>): Promise<string> {
	const all = { ...Object.fromEntries(columns.get(table)!.filter((c) => c.required && !(c.name in row)).map((c) => [c.name, FILL[c.type]])), ...row };
	const k = Object.keys(all);
	const v = Object.values(all).map((x) => (typeof x === "object" && x !== null && !Array.isArray(x) && !(x instanceof Date) ? JSON.stringify(x) : x));
	return (await free.query(`insert into ${table} (${k.join(", ")}) values (${k.map((_, i) => `$${i + 1}`).join(", ")}) returning *`, v)).rows[0].id ?? "";
}

type Who = "owner" | "ceo" | "director" | "research_lead" | "controller" | "compliance" | "independent_reviewer" | "platform_lead" | "gm" | "qa" | "dev" | "designer";
type W = { entity: string; biz: string; idle: string; role: Record<Who, RoleId>; cfg: InboxConfig; event(type: string, payload: object, by?: string, business?: string | null, at?: string): Promise<void>; request(action: object, o?: { state?: string; approvers?: string[]; requester?: string; business?: string | null }): Promise<string> };
let seq = 1;
// An entity with every company role, a venture with its GM, QA, developer and designer in the director's pool, and a
// second venture with no role of its own.
async function company(): Promise<W> {
	// Company roles belong to no entity, so each world starts without the last one's.
	await free.query("delete from role where business is null");
	const [entity, biz, idle] = [newId("legal_entity"), newId("business"), newId("business")];
	await put("entity", { id: entity, name: "Fixture LLC" });
	await put("business", { id: biz, entity, name: "Quiet Hours", state: "operating" });
	await put("business", { id: idle, entity, name: "Ledger Lane", state: "incubating" });
	const role = {} as Record<Who, RoleId>;
	for (const t of ["owner", "ceo", "director", "research_lead", "controller", "compliance", "independent_reviewer", "platform_lead"] as const) await put("role", { id: (role[t] = newId("role") as RoleId), business: null, name: t });
	for (const [k, name] of [["gm", "gm"], ["qa", "qa"], ["dev", "worker"], ["designer", "worker"]] as const) await put("role", { id: (role[k] = newId("role") as RoleId), business: biz, name });
	for (const [k, skill] of [["dev", "developer"], ["designer", "designer"], ["qa", "qa"]] as const) await put("worker", { role: role[k], entity, business: biz, skill, state: "active", manager: role.gm, retired_at: null });
	await put("staffing_allowance", { entity, route: "r1", holder: "venture", business: biz, pool: role.director, amount_bps: 100 });
	await put("treasury", { entity, limit_basis_cents: 100_000 });
	await put("policy_version", { id: newId("policy_version"), entity, version: 1 });
	// Every scope has an objective in force for months yet, so none waits on its setter.
	const inForce = { entity, state: "active", business: null, started_at: later(-30 * 24 * HOUR), deadline: later(90 * 24 * HOUR) };
	await put("objective", { ...inForce, id: newId("objective"), level: "company", owner_role: role.ceo });
	for (const [department, lead] of [["research", "research_lead"], ["finance", "controller"], ["compliance", "compliance"], ["platform", "platform_lead"]] as const) await put("objective", { ...inForce, id: newId("objective"), level: "department", department, owner_role: role[lead] });
	await put("objective", { ...inForce, id: newId("objective"), level: "venture", business: biz, owner_role: role.gm });
	const cfg: InboxConfig = { entity, tz: "UTC", board: OPERATING.review_board.members, challenge: OPERATING.challenge, wip: OPERATING.loop.wip, inbox: OPERATING.loop.inbox };
	const event = async (type: string, payload: object, by: string = role.ceo, business: string | null = null, at: string = AT) => {
		await put("event", { id: newId("event"), chain: "main", seq: 1_000 + seq++, type, at, entity, business, actor: `${by}@v1`, payload, hash: String(seq).padStart(64, "0") });
	};
	const request = async (action: object, o: { state?: string; approvers?: string[]; requester?: string; business?: string | null } = {}) => {
		const [id, task] = [newId("action_request"), newId("task")];
		await put("task", { id: task, business: o.business === undefined ? biz : o.business, owner_role: o.requester ?? role.dev, input: {}, state: "done", deadline: AT });
		await put("action_request", { id, task, requester: o.requester ?? role.dev, digest: "d", action: { entity, business: biz, expires_at: DUE, ...action }, state: o.state ?? "pending_approval", resubmits: null });
		await put("approval_hop", { action_request: id, hop: 1, approvers: o.approvers ?? ["gm"] });
		return id;
	};
	return { entity, biz, idle, role, cfg, event, request };
}
// What waits, as [role, kind, item, type, business].
async function waits(w: W, at: Instant = AT) {
	const who = new Map(Object.entries(w.role).map(([k, v]) => [v as string, k]));
	return (await waitingNow(free, w.cfg, at)).map((x) => [who.get(x.role), x.kind, x.item, x.type, x.business === w.biz ? "biz" : x.business === w.idle ? "idle" : x.business]).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
}
const same = (got: unknown[][], want: unknown[][], what: string) => assert.deepEqual(got, [...want].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)), what);

test("the inbox: a request waits on each approver of its latest hop that has not approved it, after its challenge and the Controller's input", async () => {
	const w = await company();
	const buy = await w.request({ kind: "purchase", amount_cents: 500 });
	const mail = await w.request({ kind: "mail.send" }, { approvers: ["compliance", "gm"] });
	await put("decision", { id: newId("decision"), action_request: mail, digest: "d", approver: w.role.compliance, outcome: "approved" });
	const release = await w.request({ kind: "deploy.release" });
	const scope = await w.request({ kind: "connector.grant_scope" }, { approvers: ["owner"] });
	const close = await w.request({ kind: "venture.wind_down" }, { approvers: ["ceo"], requester: w.role.gm });
	const hire = await w.request({ kind: "staffing.request", terms: { director: w.role.director } }, { approvers: ["director"], requester: w.role.gm });
	const more = await w.request({ kind: "staffing.request" }, { approvers: ["ceo"], requester: w.role.gm });
	const stf = newId("staffing_request");
	await put("staffing_request", { id: stf, entity: w.entity, business: w.biz, requester: w.role.gm, action_request: more });
	assert.ok(release && scope);
	const before = [
		["gm", "request", buy, "gm.inbox", "biz"],
		["gm", "request", mail, "gm.inbox", "biz"],
		["independent_reviewer", "request.challenge", close, "reviewer.inbox", null],
		["director", "request", hire, "director.inbox", null],
		["controller", "staffing.input", stf, "controller.inbox", null],
	];
	same(await waits(w), before, "the release has its own task type, and the owner's waits in the console");
	await put("challenge", { action_request: close });
	await put("staffing_input", { staffing_request: stf });
	same(await waits(w), [...before.filter((x) => x[1] === "request"), ["ceo", "request", close, "ceo.inbox", null], ["ceo", "request", more, "ceo.inbox", null]], "a challenge and an input hand the decision to the CEO");
});

test("the inbox: a venture's next tranche waits for a capital memo filed after it, then on its challenge when it is material, then on the CEO (L149)", async () => {
	const w = await company();
	const ask = (cents: number) => w.request({ kind: "venture.release_tranche", amount_cents: cents }, { approvers: ["ceo"], requester: w.role.gm });
	await w.event("capital.memo", {});
	const [small, large] = [await ask(25_000), await ask(25_001)];
	for (const r of [small, large]) await w.event("action.requested", { action_request: r }, w.role.gm, w.biz);
	same(await waits(w), [], "the memo before them ranks neither");
	await w.event("capital.memo", {});
	const reviewer = ["independent_reviewer", "request.challenge", large, "reviewer.inbox", null];
	const ceo = (r: string) => ["ceo", "request.tranche", r, "ceo.inbox", null];
	same(await waits(w), [ceo(small), reviewer], "a quarter of the limit basis is not material, and a cent more is");
	await put("challenge", { action_request: large });
	same(await waits(w), [ceo(small), ceo(large)], "after the challenge both wait on the CEO");
});

test("the inbox: a returned request goes back to its requester or a worker's manager until it is sent again, for a week", async () => {
	const w = await company();
	const back = async (requester: RoleId, at: string) => {
		const r = await w.request({ kind: "purchase", amount_cents: 500 }, { state: "returned", requester });
		await put("decision", { id: newId("decision"), action_request: r, digest: "d", approver: w.role.gm, outcome: "returned", decided_at: at });
		return r;
	};
	const [mine, workers, old, again] = [await back(w.role.platform_lead, AT), await back(w.role.dev, AT), await back(w.role.gm, later(-8 * 24 * HOUR)), await back(w.role.gm, AT)];
	await put("action_request", { id: newId("action_request"), task: newId("task"), requester: w.role.gm, digest: "d", action: { entity: w.entity }, state: "failed", resubmits: again });
	assert.ok(old);
	// A company role's task names the business its request was about.
	same(await waits(w), [["platform_lead", "request.returned", mine, "platform.inbox", "biz"], ["gm", "request.returned", workers, "gm.inbox", "biz"]], "the old one and the one sent again wait on nobody");
});

test("the inbox: a draft objective waits on the level above its owner, and one turned down goes back to it", async () => {
	const w = await company();
	const objective = (o: object) => put("objective", { id: newId("objective"), entity: w.entity, state: "draft", owner_role: w.role.gm, business: null, ...o });
	const [pool, lone, dept] = [await objective({ level: "venture", business: w.biz }), await objective({ level: "venture", business: w.idle }), await objective({ level: "department", department: "platform", owner_role: w.role.platform_lead })];
	await objective({ level: "company", owner_role: w.role.ceo });
	await objective({ level: "department", state: "active", started_at: later(-7 * 24 * HOUR), owner_role: w.role.controller });
	const begun = await objective({ level: "department", state: "active", started_at: later(-6 * 24 * HOUR), owner_role: w.role.controller });
	const down = await objective({ level: "department", state: "dropped", decided_at: AT, owner_role: w.role.compliance });
	await objective({ level: "department", state: "dropped", started_at: AT, decided_at: AT, owner_role: w.role.compliance });
	same(await waits(w), [["director", "objective", pool, "director.inbox", null], ["ceo", "objective", lone, "ceo.inbox", null], ["ceo", "objective", dept, "ceo.inbox", null], ["compliance", "objective.returned", down, "compliance.inbox", null], ["controller", "objective.active", begun, "controller.inbox", null]], "a venture in no director's pool is the CEO's");
});

test("the inbox: a scope with no objective waits on its setter, the company's first, and again before the last one ends (L144)", async () => {
	const w = await company();
	await free.query("delete from objective where entity = $1", [w.entity]);
	const DAY = 24 * HOUR;
	const [lead, finance, legal, platform] = (["research", "finance", "compliance", "platform"] as const).map((d, i) => [["research_lead", "controller", "compliance", "platform_lead"][i], "objective.missing", `${w.entity}/${d}`, ["research.inbox", "controller.inbox", "compliance.inbox", "platform.inbox"][i], null]) as [unknown[], unknown[], unknown[], unknown[]];
	const ceo = ["ceo", "objective.missing", `${w.entity}/company`, "ceo.inbox", null];
	const gm = ["gm", "objective.missing", `${w.biz}/objective`, "gm.inbox", "biz"];
	const objective = (o: object) => put("objective", { id: newId("objective"), entity: w.entity, state: "active", owner_role: w.role.ceo, business: null, level: "company", started_at: later(-30 * DAY), ...o });
	const set = (id: string, o: Record<string, unknown>) => free.query(`update objective set ${Object.keys(o).map((k, i) => `${k} = $${i + 2}`).join(", ")} where id = $1`, [id, ...Object.values(o)]);
	same(await waits(w), [ceo], "nobody sets an objective before the company's");
	const first = await objective({ state: "draft", started_at: null, deadline: later(90 * DAY) });
	same(await waits(w), [], "a draft waits on the owner, in the console");
	await set(first, { state: "active", started_at: later(-30 * DAY) });
	same(await waits(w), [lead, finance, legal, platform, gm], "each department and each running venture with a GM sets its own under it");
	// A venture's GM is asked while it runs, and never one that closes.
	for (const [state, asked] of [["incubating", true], ["watch", true], ["turnaround", true], ["winding_down", false], ["commercially_closed", false]] as const) {
		await free.query("update business set state = $2 where id = $1", [w.biz, state]);
		assert.equal((await waits(w)).some((x) => x[1] === "objective.missing" && x[0] === "gm"), asked, state);
	}
	await free.query("update business set state = 'operating' where id = $1", [w.biz]);
	const child = (o: object) => objective({ deadline: later(30 * DAY), ...o });
	const research = await child({ level: "department", department: "research", owner_role: w.role.research_lead });
	await child({ level: "department", department: "finance", owner_role: w.role.controller });
	await child({ level: "venture", business: w.biz, owner_role: w.role.gm });
	// Another scope's, and one that is decided, stand in for none.
	await child({ level: "department", department: "platform", owner_role: w.role.platform_lead, state: "missed", decided_at: later(-DAY) });
	same(await waits(w), [legal, platform], "each objective covers its own scope alone");
	// The next is asked for a week before the last ends, and two weeks before for the company.
	same((await waits(w, later(23 * DAY))).filter((x) => x[0] === "research_lead" || x[0] === "ceo"), [], "a week is left");
	same((await waits(w, later(23 * DAY + HOUR))).filter((x) => x[0] === "research_lead" || x[0] === "ceo"), [lead], "less than a week is left");
	same((await waits(w, later(76 * DAY + HOUR))).filter((x) => x[0] === "ceo"), [ceo], "less than two weeks are left of the company's");
	// No child outlives the company's, so one that ends with it is asked for no successor until the next is in force.
	await set(research, { deadline: later(90 * DAY) });
	same((await waits(w, later(88 * DAY))).filter((x) => x[0] === "research_lead"), [], "it ends with the company's");
	await objective({ deadline: later(180 * DAY) });
	same((await waits(w, later(88 * DAY))).filter((x) => x[0] === "research_lead" || x[0] === "ceo"), [lead], "the next company objective is in force");
});

test("the inbox: a change plan waits on each board seat that has not voted, an incident's on the CEO too, and a reserved one on the GM", async () => {
	const w = await company();
	const plan = async (state: string, o: object = {}) => put("change_plan", { id: newId("change_plan"), entity: w.entity, business: w.biz, requester: w.role.platform_lead, digest: "p", body: { expires_at: DUE }, state, submitted_at: AT, ...o });
	const p = await plan("submitted");
	await put("change_vote", { plan: p, digest: "p", role: w.role.controller, title: "controller", vote: "approve" });
	await put("change_vote", { plan: p, digest: "older", role: w.role.independent_reviewer, title: "independent_reviewer", vote: "approve" });
	const ticket = await put("ticket", { id: newId("ticket"), business: w.biz, severity: "S1", state: "in_progress" });
	const urgent = await plan("submitted", { requester: w.role.gm, body: { expires_at: DUE, incident: ticket } });
	const [ready, hosting, back] = [await plan("reserved"), await plan("reserved", { business: null }), await plan("returned", { requester: w.role.gm })];
	await plan("approved");
	const alone = await plan("applied", { requester: w.role.gm });
	await put("change_review", { plan: alone, ticket, opened_at: AT, due_at: DUE });
	const seats = (kind: string, item: string) => [["platform_lead", kind, item, "platform.board_vote", null], ["controller", kind, item, "controller.board_vote", null], ["independent_reviewer", kind, item, "reviewer.board_vote", null]];
	same(
		await waits(w),
		[["independent_reviewer", "change.vote", p, "reviewer.board_vote", null], ...seats("change.vote", urgent), ["ceo", "change.incident", urgent, "ceo.inbox", null], ["gm", "change.delegate", ready, "gm.inbox", "biz"], ["ceo", "change.delegate", hosting, "ceo.inbox", null], ["gm", "change.returned", back, "gm.inbox", "biz"], ...seats("change.review", alone)],
		"the requester's seat never votes, and a vote on an older digest does not count",
	);
});

test("the inbox: a submitted library version waits on its kind's reviewer, never its author, and a policy on Compliance first", async () => {
	const w = await company();
	const version = async (kind: string, author: RoleId, o: object = {}, business: string | null = null) => {
		const item = await put("library_item", { id: newId("library_item"), name: `i${seq++}`, entity: w.entity, kind, business });
		await put("library_version", { item, version: "1.0.0", status: "draft", author, owner_role: author, reviewer: null, commit_sha: null, ...o });
		return `${item}/1.0.0`;
	};
	const legal = await version("legal", w.role.compliance);
	const [brand, own] = [await version("brand", w.role.dev), await version("brand", w.role.designer, {}, w.biz)];
	const design = await version("design", w.role.dev);
	const [code, leads] = [await version("code", w.role.dev), await version("code", w.role.platform_lead)];
	const [infra, books] = [await version("infra", w.role.platform_lead), await version("infra", w.role.controller)];
	const vendor = await version("vendor", w.role.platform_lead);
	const [policy, seen] = [await version("support", w.role.dev, { states_policy: true }, w.biz), await version("support", w.role.dev, { states_policy: true, policy_reviewer: w.role.compliance }, w.biz)];
	// An approved code version whose publish failed is approved again, and one published is not.
	const [failed, published] = [await version("code", w.role.dev, { status: "approved" }), await version("code", w.role.dev, { status: "approved" })];
	const publish = (v: string, state: string) => put("action_request", { id: newId("action_request"), task: newId("task"), requester: w.role.dev, digest: "d", action: { kind: "library.publish", item: v.split("/")[0], version: "1.0.0" }, state, resubmits: null });
	await publish(failed, "failed");
	await publish(published, "succeeded");
	// A newer draft replaces the older one's review.
	await put("library_version", { item: vendor.split("/")[0], version: "1.1.0", status: "draft", author: w.role.platform_lead, commit_sha: null });
	const down = await version("legal", w.role.dev, { status: "withdrawn", approved_at: null });
	await w.event("library.withdrawn", { item: down.split("/")[0], version: "1.0.0", reason: "x" });
	const by = (who: string, item: string, type: string, business: string | null = null, kind = "library.review") => [who, kind, item, type, business];
	same(
		await waits(w),
		[
			by("independent_reviewer", legal, "reviewer.inbox"),
			by("ceo", brand, "ceo.inbox"),
			by("gm", own, "gm.inbox", "biz"),
			by("designer", design, "designer.inbox", "biz"),
			by("platform_lead", code, "platform.inbox"),
			by("platform_lead", failed, "platform.inbox"),
			by("independent_reviewer", leads, "reviewer.inbox"),
			by("controller", infra, "controller.inbox"),
			by("independent_reviewer", books, "reviewer.inbox"),
			by("controller", vendor.replace("1.0.0", "1.1.0"), "controller.inbox"),
			by("compliance", policy, "compliance.inbox", null, "library.policy"),
			by("gm", seen, "gm.inbox", "biz"),
			by("gm", down, "gm.inbox", "biz", "library.returned"),
		],
		"each version's reviewer",
	);
	// The only designer wrote it: nobody can review it, which the CEO hears of once.
	const alone = await version("design", w.role.designer);
	assert.deepEqual((await waits(w)).filter((x) => x[2] === alone), [["ceo", "unheld", alone, "ceo.inbox", null]]);
});

test("the inbox: an open compliance case waits on Compliance in its venture's task, a launch case on nobody", async () => {
	const w = await company();
	const opened = async (reason: string, state = "open") => {
		const id = await put("compliance_case", { id: newId("compliance_case"), business: w.biz, state });
		await w.event("case.opened", { case: id, reason }, w.role.ceo, w.biz);
		return id;
	};
	const [plain, country] = [await opened("a new data use"), await opened("billing_country_outside_checkout_countries")];
	await opened("launch");
	await opened("a new data use", "referred");
	same(await waits(w), [["compliance", "case", plain, "compliance.inbox", "biz"], ["compliance", "case.country", country, "compliance.inbox", "biz"]], "the gate's run decides a launch case");
});

test("L133: the inbox: a venture's offer waits on its GM until it is filed and passes, and on Compliance once QA passed the site", async () => {
	const w = await company();
	await put("mail_identity", { business: w.biz, disclosure: "x" });
	same(await waits(w), [], "no launch plan, so nothing to sell");
	await put("provisioning_plan", { id: newId("provisioning_plan"), entity: w.entity, business: w.biz, body: { steps: [] }, state: "running" });
	same(await waits(w), [["gm", "offer.file", `${w.biz}/no_offer`, "gm.inbox", "biz"]], "the GM names the terms before anyone builds the site");
	const id = newId("compliance_case");
	const terms: Terms = { offer_kind: "digital", name: "Focus Pack", price_cents: 1900, refund_window_days: 14, contact: "help@example.com", collects: [], messages: [] };
	const { digest } = await digestOf(free, filedOffer({ id: w.biz, name: "Quiet Hours" }, terms));
	await put("compliance_case", { id, business: w.biz, state: "open" });
	await w.event("offer.filed", { case: id, digest, terms }, w.role.gm, w.biz);
	same(await waits(w), [], "QA has passed no site");
	const check = async (revision: string, passed: boolean) => put("preview_check", { business: w.biz, revision, passed, findings: "[]" });
	const first = await check("site--1", true);
	same(await waits(w), [["compliance", "case.launch", id, "compliance.inbox", "biz"]], "Compliance runs the gate");
	const decide = async (outcome: string, rehearsal: string) => (await free.query("update compliance_case set state = 'decided' where id = $1", [id]), w.event("case.decided", { case: id, outcome, launch: { rehearsal, failures: [] } }, w.role.compliance, w.biz));
	await decide("block", String(first));
	same(await waits(w), [["gm", "offer.file", `${w.biz}/blocked`, "gm.inbox", "biz"]], "a blocked offer goes back to its GM");
	const second = await check("site--2", true);
	same(await waits(w), [["compliance", "case.launch", id, "compliance.inbox", "biz"]], "or its site is judged again once QA passes another");
	await decide("allow", String(second));
	same(await waits(w), [], "a pass waits on nobody");
});

test("L164: a venture's market test waits on its GM to buy its advertising, then on the reviewer once its window ended and the sales were read past it, and a failed one on the GM to close", async () => {
	const w = await company();
	const idea = await put("idea", { id: newId("idea"), entity: w.entity, stage: "incubate", business: w.biz, filed_at: AT });
	const [old, x] = [newId("experiment"), newId("experiment")];
	for (const [id, registered_at] of [[old, later(-HOUR)], [x, AT]] as const) {
		await put("experiment", { id, idea, registration: { window_days: 7 }, registered_at, graded_at: null, passed: null });
		await put("test_approval", { experiment: id, owner_exception: newId("owner_exception"), outcome: "approved", decided_by: w.role.owner });
	}
	const of = async (at: Instant = AT) => (await waits(w, at)).filter((i) => String(i[1]).startsWith("experiment."));
	const state = (to: string) => free.query("update business set state = $2 where id = $1", [w.biz, to]);
	const run = ["gm", "experiment.run", x, "gm.inbox", "biz"];
	await state("incubating");
	same(await of(), [], "nothing to advertise before the venture opens");
	await state("operating");
	same(await of(), [run], "its latest test only");
	// Any purchase of the venture that names the test and is still alive is the GM's answer.
	const buy = (over: object, st: string) => w.request({ kind: "purchase", experiment: x, ...over }, { state: st, requester: w.role.gm });
	await buy({ experiment: null }, "pending_approval");
	await buy({ experiment: old }, "pending_approval");
	await buy({ kind: "refund" }, "pending_approval");
	for (const dead of ["rejected", "expired", "failed"]) await buy({}, dead);
	same(await of(), [run], "one that ended without an advert leaves it waiting");
	const ads = await buy({}, "pending_approval");
	for (const st of ["pending_approval", "returned", "ready"]) {
		await free.query("update action_request set state = $2 where id = $1", [ads, st]);
		same(await of(later(30 * 24 * HOUR)), [], `${st} is on its way`);
	}
	await free.query("update action_request set state = 'succeeded' where id = $1", [ads]);
	await w.event("action.transitioned", { action_request: ads, from: "ready", to: "succeeded" }, w.role.owner, w.biz, AT);
	const ends = later(7 * 24 * HOUR);
	const read = (planned_at: string, o: object = {}) => put("cycle_run", { id: newId("cycle_run"), loop: "processor.backfill", entity: w.entity, planned_at, state: "completed", ...o });
	const grade = ["independent_reviewer", "experiment.grade", x, "reviewer.inbox", "biz"];
	same(await of(ends), [], "the sales are not read to the window's end");
	await read(later(7 * 24 * HOUR - 1_000));
	await read(later(7 * 24 * HOUR + 1_000), { state: "missed" });
	await read(ends, { loop: "bank.feed" });
	await read(ends, { entity: newId("legal_entity") });
	same(await of(ends), [], "nor by a missed read, another feed or another company");
	await read(ends);
	same(await of(later(7 * 24 * HOUR - 1_000)), [], "the window is open to its last second");
	same(await of(ends), [grade], "the reviewer grades it");
	const graded = (passed: boolean) => free.query("update experiment set passed = $2, graded_at = $3 where id = $1", [x, passed, ends]);
	await graded(true);
	same(await of(ends), [], "a pass waits on nobody");
	await graded(false);
	const failed = ["gm", "experiment.failed", x, "gm.inbox", "biz"];
	same(await of(ends), [failed], "a failed test's GM asks to close");
	const close = async (at: string, st = "pending_approval") => {
		const r = await w.request({ kind: "venture.wind_down" }, { state: st, requester: w.role.gm, approvers: ["ceo"] });
		await w.event("action.requested", { action_request: r }, w.role.gm, w.biz, at);
		return r;
	};
	await close(AT);
	await close(ends, "returned");
	same(await of(ends), [failed], "a request from before the grade, or sent back, is no answer to it");
	for (const st of ["watch", "turnaround"]) {
		await state(st);
		same(await of(ends), [failed], st);
	}
	await state("winding_down");
	same(await of(ends), [], "it is closing");
	await state("operating");
	await close(ends, "rejected");
	same(await of(ends), [], "the CEO's answer to the GM stands, whichever it was");
});

test("the inbox: an idea waits on the Research lead between its stages, and its pitch on the challenge, the readiness reviews, the CEO, and the CEO's move", async () => {
	const w = await company();
	const idea = (stage: string) => put("idea", { id: newId("idea"), entity: w.entity, stage, filed_at: later(seq++) });
	const [sourced, screened, busy, tested] = [await idea("source"), await idea("screen"), await idea("model"), await idea("test")];
	await put("task", { id: newId("task"), owner_role: w.role.dev, input: { idea: busy }, state: "open", deadline: AT });
	const asked = (registered_at: string) => put("experiment", { id: newId("experiment"), idea: tested, registration: { window_days: 7 }, registered_at, graded_at: null });
	const answer = (experiment: string, outcome: string) => put("test_approval", { experiment, owner_exception: newId("owner_exception"), outcome, decided_by: w.role.owner });
	const turned = await asked(later(-6 * 24 * HOUR));
	const pitched = await idea("pitch");
	const lead = (i: string, at: string) => ["research_lead", "idea.next", `${i}/${at}`, "research.inbox", null];
	same(await waits(w), [lead(sourced, "source"), lead(screened, "screen"), lead(pitched, "pitch")], "a task or a test the owner has not answered is work already going");
	// The owner's answer on the idea's latest test brings it back to the lead, whichever it is (L164).
	const answers = async () => (await waits(w, later(365 * 24 * HOUR))).filter((x) => String(x[2]).startsWith(tested) || String(x[1]).startsWith("experiment."));
	await answer(turned, "declined");
	same(await answers(), [lead(tested, "test")], "declined");
	const again = await asked(later(-HOUR));
	same(await answers(), [], "a newer test waits on the owner again");
	await answer(again, "approved");
	same(await answers(), [lead(tested, "test")], "approved, and no venture runs it yet");

	const pitch = await put("pitch", { entity: w.entity, idea: pitched, offer_kind: "physical" });
	const at = `${pitched}/pitch-${pitch}`;
	const of = async () => (await waits(w)).filter((x) => String(x[2]).startsWith(pitched));
	const step = (who: string, kind: string, type: string) => [who, kind, at, type, null];
	const readiness = [step("compliance", "pitch.readiness", "compliance.inbox"), step("controller", "pitch.readiness", "controller.inbox")];
	same(await of(), [step("independent_reviewer", "pitch.challenge", "reviewer.inbox"), ...readiness], "a physical offer has two readiness reviews");
	await put("funding_challenge", { pitch, challenger: w.role.independent_reviewer });
	for (const title of ["compliance", "controller"]) await put("readiness_review", { pitch, title, reviewer: w.role.compliance, outcome: "approved" });
	same(await of(), [step("ceo", "pitch.funding", "ceo.inbox")], "then the CEO decides");
	const decided = await put("funding_decision", { pitch, idea: pitched, outcome: "fund" });
	// One pilot is live already, which is the stage limit.
	same(await of(), [], "a funded pitch waits for the running pilot to end");
	await free.query("update business set state = 'operating' where id = $1", [w.idle]);
	const first = await put("idea", { id: newId("idea"), entity: w.entity, stage: "incubate", business: w.idle, filed_at: AT });
	const piloted = await put("experiment", { id: newId("experiment"), idea: first, registration: { window_days: 7 }, registered_at: AT, passed: null });
	await answer(piloted, "approved");
	same(await of(), [], "an open venture is a pilot until its market test passes");
	await free.query("update experiment set passed = true, graded_at = $2 where id = $1", [piloted, AT]);
	same(await of(), [step("ceo", "pitch.incubate", "ceo.inbox")], "and then on the CEO's move");
	await free.query("update funding_decision set outcome = 'retest' where id = $1", [decided]);
	same(await of(), [lead(pitched, `retest-${pitch}`)], "a retest is the lead's to plan");
	await free.query("update funding_decision set outcome = 'defer' where id = $1", [decided]);
	same(await of(), [], "a deferred pitch waits on nobody");
	await free.query("update idea set stage = 'screen' where entity = $1 and stage = 'pitch'", [w.entity]);
	const full = { ...w, cfg: { ...w.cfg, wip: { ...w.cfg.wip, screen: 2 } } };
	assert.deepEqual((await waits(full)).filter((x) => x[2] === `${sourced}/source`), [], "a sourced idea waits while Screen is full");
});

test("the inbox: a proposed venture move waits on the other signer, and a memory claim on the first role that may verify it", async () => {
	const w = await company();
	await w.event("venture.move_proposed", { business: w.biz, event: "commercially_closed" }, w.role.gm, w.biz);
	same(await waits(w), [], "an operating venture does not close");
	await free.query("update business set state = 'winding_down' where id = $1", [w.biz]);
	same(await waits(w), [["director", "venture.verify", `${w.biz}/commercially_closed`, "director.inbox", null]], "the director verifies the GM's");
	await w.event("venture.transitioned", { business: w.biz }, w.role.gm, w.biz);
	same(await waits(w), [], "a move ends its proposals");

	const claim = async (scope: string, by: string, business: string | null, to = "proposed") => {
		const id = newId("memory_claim");
		await w.event("claim.proposed", { claim: id, scope, to: "proposed" }, by, business);
		if (to !== "proposed") await w.event("claim.transitioned", { claim: id, scope, to }, w.role.ceo, business);
		return id;
	};
	const [portfolio, venture, contested] = [await claim("portfolio", w.role.ceo, null), await claim(`ventures/${w.biz}`, w.role.gm, w.biz), await claim("departments/platform", w.role.platform_lead, null, "contested")];
	const used = await claim("portfolio", w.role.ceo, null, "verified");
	const verify = [["independent_reviewer", "claim.verify", portfolio, "reviewer.inbox", null], ["ceo", "claim.verify", venture, "ceo.inbox", null], ["ceo", "claim.verify", contested, "ceo.inbox", null]];
	same(await waits(w), verify, "never on its author");

	// L134: the week's sample goes back to a verifier, once a run, and a contested claim to whoever's decision cites it.
	const sampled = (claims: string[], at: string, state = "completed") => put("cycle_run", { id: newId("cycle_run"), entity: w.entity, loop: "brain.reverify", planned_at: at, recorded_at: at, state, output: { sampled: claims, expired: [] } });
	await sampled([used], later(-8 * 24 * HOUR));
	same(await waits(w), verify, "last week's sample is over");
	await sampled([used], later(-HOUR), "missed");
	same(await waits(w), verify, "and a missed run sampled nothing");
	const run = await sampled([used, contested], later(-2 * HOUR));
	const recheck = ["independent_reviewer", "claim.recheck", `${used}/${run}`, "reviewer.inbox", null];
	same(await waits(w), [...verify, recheck], "a contested claim is already its verifier's");
	const cites = async (approver: RoleId, claim: string) => {
		const d = await put("decision", { id: newId("decision"), action_request: newId("action_request"), digest: "d", approver, outcome: "approved" });
		await put("decision_citation", { decision: d, claim });
		return d;
	};
	const relied = await cites(w.role.gm, contested);
	await cites(w.role.gm, used);
	await cites(w.role.owner, contested);
	same(await waits(w), [...verify, recheck, ["gm", "claim.cited", `${relied}/${contested}`, "gm.inbox", "biz"]], "the owner's own decision opens no agent's task");
});

test("the inbox: a question waits on the role it was asked, in the specialty it names, and its venture's task", async () => {
	const w = await company();
	const ask = (to: RoleId, o: object = {}) => put("consult", { id: newId("consult"), entity: w.entity, asked_to: to, asked_by: w.role.gm, specialty: null, business: null, answer: null, lapsed_at: null, owner_exception: null, due_at: DUE, ...o });
	const [plain, law] = [await ask(w.role.controller, { business: w.biz }), await ask(w.role.compliance, { specialty: "us-law" })];
	await ask(w.role.ceo, { answer: "yes" });
	await ask(w.role.ceo, { lapsed_at: AT });
	await ask(w.role.ceo, { owner_exception: newId("owner_exception") });
	same(await waits(w), [["controller", "question", plain, "controller.inbox", "biz"], ["compliance", "question", law, "compliance.us_law", null]], "an answered, lapsed or passed-up question waits on nobody");
});

test("the inbox: a provisioning step waits on its accountable role once its needs are done, and a closing venture's plan on its GM", async () => {
	const w = await company();
	const plan = newId("provisioning_plan");
	const steps = [{ id: "repo", needs: [], creates: { kind: "repository" } }, { id: "checks", needs: [], creates: { kind: "setting" } }, { id: "db", needs: ["repo"] }, { id: "app", needs: ["repo", "db"] }, { id: "stripe", needs: [] }];
	await put("provisioning_plan", { id: plan, entity: w.entity, business: w.biz, body: { steps }, state: "running" });
	const step = (id: string, kind: string, owner: RoleId, o: object = {}) => put("provisioning_step", { plan, step: id, kind, owner_role: owner, state: "pending", teardown: "none", ...o });
	await step("repo", "configure", w.role.gm);
	await step("checks", "configure", w.role.platform_lead, { state: "done" });
	await step("db", "change_plan", w.role.platform_lead);
	await step("app", "change_plan", w.role.gm);
	await step("stripe", "owner_exception", w.role.gm);
	const sells = ["gm", "offer.file", `${w.biz}/no_offer`, "gm.inbox", "biz"];
	// L158: the GM approves the venture's project, so the Platform lead asks for it whoever the plan names, once at a time.
	const asks = ["platform_lead", "provisioning.project", `${plan}/repo`, "platform.inbox", "biz"];
	same(await waits(w), [asks, sells], "nothing asked for the project yet");
	await w.request({ kind: "gitlab.create_project", business: w.idle }, { state: "executing" });
	const asked = await w.request({ kind: "gitlab.create_project", business: w.biz }, { state: "executing" });
	same(await waits(w), [sells], "a request for it is under way");
	for (const state of ["rejected", "returned", "expired", "failed"]) {
		await free.query("update action_request set state = $2 where id = $1", [asked, state]);
		same(await waits(w), [asks, sells], `asked again once the request ended ${state}`);
	}
	const again = await w.request({ kind: "gitlab.create_project", business: w.biz }, { state: "executing" });
	same(await waits(w), [sells], "the second request is under way beside the one that failed");
	await free.query("update action_request set state = 'succeeded' where id = $1", [again]);
	same(await waits(w), [sells], "control finishes the step itself");
	await free.query("update provisioning_step set state = 'done' where plan = $1 and step = 'repo'", [plan]);
	same(await waits(w), [["platform_lead", "provisioning.step", `${plan}/db`, "platform.inbox", "biz"], sells], "the owner's own step is in the owner's batch");
	await free.query("update provisioning_step set state = case step when 'db' then 'failed' else 'blocked' end where plan = $1 and step in ('db', 'app')", [plan]);
	same(await waits(w), [["gm", "provisioning.failed", `${plan}/db`, "gm.inbox", "biz"], sells], "L156: the GM plans again what a failed step stopped, once for the step that failed");
	const own = newId("provisioning_plan");
	await put("provisioning_plan", { id: own, entity: w.entity, body: { steps: [{ id: "vm", needs: [] }] }, state: "running" });
	await put("provisioning_step", { plan: own, step: "vm", kind: "change_plan", owner_role: w.role.platform_lead, state: "failed", teardown: "none" });
	same(await waits(w), [["gm", "provisioning.failed", `${plan}/db`, "gm.inbox", "biz"], ["platform_lead", "provisioning.failed", `${own}/vm`, "platform.inbox", null], sells], "L156: a company plan's failed step is the Platform lead's");
	await free.query("update provisioning_step set state = 'done' where plan = $1", [own]);
	// The step stays failed whatever the GM plans next, so the report's word that it is dealt with is taken.
	const tc = control(w);
	await tc.sync();
	for (const ms of [0, HOUR]) await openInboxTasks(s.control, tc, w.cfg, later(ms));
	const told = (await opened(w)).find((t) => t.type === "gm.inbox");
	assert.ok(told.items.includes(`${plan}/db`));
	assert.equal(await unsettled(s.control, w.cfg, told.id, { done: [`${plan}/db`] }, later(HOUR)), null);
	// Neither a failed step nor one that could start waits on anybody once the venture closes.
	for (const db of ["failed", "pending"]) {
		await free.query("update provisioning_step set state = $2 where plan = $1 and step = 'db'", [plan, db]);
		for (const state of ["commercially_closed", "financially_closed", "winding_down"]) {
			await free.query("update business set state = $2 where id = $1", [w.biz, state]);
			same(await waits(w), [["gm", "provisioning.teardown", plan, "gm.inbox", "biz"]], `nothing starts once the venture closes: ${state}, ${db}`);
		}
	}
	const removal = await put("change_plan", { id: newId("change_plan"), entity: w.entity, business: w.biz, requester: w.role.platform_lead, state: "approved", body: {} });
	await free.query("update provisioning_plan set state = 'tearing_down' where id = $1", [plan]);
	await free.query("update provisioning_step set teardown = 'started', removal_plan = case when step = 'app' then $2 end where plan = $1 and step in ('repo', 'checks', 'app')", [plan, removal]);
	same(await waits(w), [["platform_lead", "provisioning.torn_down", `${plan}/checks`, "platform.inbox", "biz"]], "a removal plan is the board's, and the executor archives the repository (L147)");
	await free.query("update change_plan set state = 'rejected' where id = $1", [removal]);
	assert.deepEqual((await waits(w)).filter((x) => x[1] === "provisioning.teardown"), [["gm", "provisioning.teardown", plan, "gm.inbox", "biz"]], "one turned down goes back to the GM");
});

test("L146, the inbox: a connector waits on the Platform lead to decide, test and take down, and on its GM once the company has its adapter", async () => {
	const w = await company();
	const sells = ["gm", "offer.file", `${w.biz}/no_offer`, "gm.inbox", "biz"];
	const connector = (provider: string, state: string) => put("connector", { id: newId("connector"), business: w.biz, provider, state });
	const lead = (kind: string, id: string) => ["platform_lead", kind, id, "platform.inbox", "biz"];
	const crm = await connector("example-crm", "proposed");
	const stripe = await connector("stripe", "approved");
	await connector("sendgrid", "live");
	await connector("m365-mail", "revoked");
	// Approved while the company had no adapter: now that one exists, its GM's plan connects it.
	same(await waits(w), [lead("connector.proposed", crm), ["gm", "connector.adapted", stripe, "gm.inbox", "biz"]], "a live and a revoked one wait on nobody");
	await free.query("update connector set state = 'approved' where id = $1", [crm]);
	const plan = newId("provisioning_plan");
	await put("provisioning_plan", { id: plan, entity: w.entity, business: w.biz, body: { steps: [{ id: "checkout", needs: [], connector: "stripe" }] }, state: "running" });
	await put("provisioning_step", { plan, step: "checkout", kind: "configure", owner_role: w.role.gm, state: "started", teardown: "none" });
	same(await waits(w), [sells], "an approved one with no adapter waits on a builder, and one whose step runs waits on it");
	await free.query("update provisioning_step set state = 'done' where plan = $1", [plan]);
	same(await waits(w), [sells, lead("connector.untested", stripe)], "an operating venture has no launch test to cover it");
	await free.query("update business set state = 'incubating' where id = $1", [w.biz]);
	assert.deepEqual((await waits(w)).filter((x) => String(x[1]).startsWith("connector.")), [], "an incubating venture's launch tests do");

	// Closing: the plan's own connector comes down with its step, which waits on no role, and any other on the lead.
	await free.query("update business set state = 'commercially_closed' where id = $1", [w.biz]);
	const left = (await free.query("select id from connector where business = $1 and provider = 'sendgrid'", [w.biz])).rows[0].id;
	same(await waits(w), [["gm", "provisioning.teardown", plan, "gm.inbox", "biz"], lead("connector.unplanned", crm), lead("connector.unplanned", left)], "a commercially closed venture's teardown still starts");
	await free.query("update provisioning_plan set state = 'tearing_down' where id = $1", [plan]);
	await free.query("update provisioning_step set teardown = 'started' where plan = $1", [plan]);
	same(await waits(w), [lead("connector.unplanned", crm), lead("connector.unplanned", left)], "control takes the step down");
	await free.query("update connector set state = 'revoked' where id = any ($1)", [[crm, left]]);
	same(await waits(w), [], "nothing is left");
});

// The minute ---------------------------------------------------------------------------------------------------------

function control(w: W, at: () => Instant = () => AT) {
	const registry = loadTaskTypes();
	return taskControl({
		pool: s.control,
		registry,
		policy: OPERATING.loop.ladder,
		briefingCap: OPERATING.loop.briefing_max_tokens,
		tz: "UTC",
		caps: { tasks_per_role_per_day: 40, open_tasks_per_role: 10 },
		now: () => Date.parse(at()),
		settled: Object.fromEntries(INBOX_TYPES.map((t) => [t, (x) => unsettled(s.control, w.cfg, x.task, x.output as { done?: string[] }, at())])),
	});
}
const opened = async (w: W) =>
	(await s.admin.query("select t.id, y.name as type, t.owner_role, t.business, t.input -> 'items' as items, t.deadline, t.priority, t.state from task t join task_type y on y.id = t.task_type where y.name = any ($1) and t.owner_role = any ($2) order by t.id", [INBOX_TYPES, Object.values(w.role)])).rows;

test("the inbox: control names an item once it has waited fifteen minutes, in one open task a role, and again a day after a task left it", async () => {
	const w = await company();
	const tc = control(w);
	await tc.sync();
	const buy = await w.request({ kind: "purchase", amount_cents: 500 });
	const go = (ms: number) => openInboxTasks(s.control, tc, w.cfg, later(ms));
	assert.deepEqual(await go(0), { opened: [], refused: [] }, "the item is only seen");
	const second = await w.request({ kind: "purchase", amount_cents: 700, expires_at: later(3 * HOUR) });
	assert.deepEqual((await go(14 * 60_000)).opened, []);
	const [first] = (await go(15 * 60_000)).opened;
	const [t] = await opened(w);
	// The task carries the younger item too, first since it is due first, and is due when that one is.
	assert.deepEqual([t.id, t.type, t.owner_role, t.business, t.items, t.deadline.toISOString(), t.priority], [first, "gm.inbox", w.role.gm, w.biz, [second, buy], later(3 * HOUR), "P1"]);
	const third = await w.request({ kind: "purchase", amount_cents: 900 });
	for (const minute of [40, 55]) assert.deepEqual((await go(minute * 60_000)).opened, [], "one open task a role");
	await s.admin.query("update task set state = 'cancelled' where id = $1", [first]);
	const [next] = (await go(56 * 60_000)).opened;
	assert.deepEqual((await opened(w)).map((x) => x.items), [[second, buy], [third]], "an item is not named again within the day");
	await s.admin.query("update task set state = 'cancelled' where id = $1", [next]);
	// Two leave: one is decided, one expires. The one left is named again a day later.
	await s.admin.query("update action_request set state = 'approved' where id = $1", [third]);
	await s.admin.query("update action_request set state = 'expired' where id = $1", [second]);
	assert.deepEqual((await go(24 * HOUR)).opened, []);
	assert.equal((await go(24 * HOUR + 15 * 60_000)).opened.length, 1);
	assert.deepEqual((await opened(w)).at(-1).items, [buy]);
	assert.deepEqual((await s.admin.query("select item, settled_at from inbox_item where entity = $1 and settled_at is not null order by seen_at, item", [w.entity])).rows.map((r) => [r.item, r.settled_at.toISOString()]), [second, third].map((i) => [i, later(24 * HOUR)]));
	// A deadline that passed frees the role for the next task.
	const fourth = await w.request({ kind: "purchase", amount_cents: 100, expires_at: later(240 * HOUR) });
	const [late] = (await opened(w)).slice(-1);
	// A trial took it, and left it as it was (L157).
	await put("agent_run", { id: newId("agent_run"), task: late.id, role: w.role.gm, entity: w.entity, evaluation_key: "9".repeat(64), trial: true, finished_at: later(30 * HOUR), outcome: "succeeded" });
	const [after] = (await go(72 * HOUR)).opened;
	assert.deepEqual((await opened(w)).at(-1).items, [buy, fourth]);
	// The task nobody ran goes with it. One that a run took stays, for that run's verdict or its redo.
	const state = async (id: string) => (await s.admin.query("select state from task where id = $1", [id])).rows[0].state;
	assert.deepEqual([await state(late.id), await state(after!)], ["cancelled", "open"]);
	await put("agent_run", { id: newId("agent_run"), task: after, role: w.role.gm, entity: w.entity });
	assert.equal((await go(144 * HOUR)).opened.length, 1);
	assert.equal(await state(after!), "open");
});

test("the inbox: a task names at most max_items, a company role gets one a venture, and a notice is named once", async () => {
	const w = await company();
	const tc = control(w);
	const small = { ...w.cfg, inbox: { ...w.cfg.inbox, max_items: 2 } };
	for (let i = 0; i < 3; i++) await w.request({ kind: "purchase", amount_cents: 500 });
	const ask = (business: string | null) => put("consult", { id: newId("consult"), entity: w.entity, asked_to: w.role.controller, asked_by: w.role.ceo, specialty: null, business, answer: null, lapsed_at: null, owner_exception: null, due_at: DUE });
	const [a, b] = [await ask(w.biz), await ask(null)];
	const down = await put("objective", { id: newId("objective"), entity: w.entity, state: "dropped", decided_at: AT, owner_role: w.role.compliance, level: "department", business: null });
	const go = (ms: number) => openInboxTasks(s.control, tc, small, later(ms));
	await go(0);
	assert.equal((await go(HOUR)).opened.length, 4);
	const all = await opened(w);
	assert.deepEqual(all.filter((t) => t.type === "gm.inbox").map((t) => t.items.length), [2]);
	assert.deepEqual(all.filter((t) => t.type === "controller.inbox").map((t) => [t.items, t.business]).sort(), [[[a], w.biz], [[b], null]].sort());
	const notice = all.find((t) => t.type === "compliance.inbox");
	assert.deepEqual([notice.items, notice.deadline.toISOString()], [[down], "2026-06-11T16:00:00.000Z"], "an item with no due time is due within a business day");
	// A task that ended without its report leaves the notice for the next day, and an accepted one ends it.
	await s.admin.query("update task set state = 'cancelled' where id = $1", [notice.id]);
	await go(26 * HOUR);
	const again = (await opened(w)).filter((t) => t.type === "compliance.inbox");
	assert.equal(again.length, 2);
	// Nothing settles a notice, so the report's word is taken.
	assert.equal(await unsettled(s.control, w.cfg, again[1].id, { done: [down] }, later(26 * HOUR)), null);
	await free.query("update task set state = 'done' where id = $1", [again[1].id]);
	for (const h of [27, 60, 120]) await go(h * HOUR);
	assert.equal((await opened(w)).filter((t) => t.type === "compliance.inbox").length, 2);
	assert.deepEqual(((await inboxOf(free, w.cfg, { role: w.role.compliance, task: again[1].id, type: "compliance.inbox", business: null, at: later(27 * HOUR) })) as { waiting: unknown[] }).waiting, []);
});

test("the inbox: a settled incident's review waits on the first reviewing role that never did the held work", async () => {
	const w = await company();
	const tty = newId("task_type");
	await put("task_type", { id: tty, name: `fixture.${tty.slice(-6).toLowerCase()}` });
	const name = `fixture.${tty.slice(-6).toLowerCase()}`;
	const [closed, open] = [await put("ticket", { id: newId("ticket"), business: w.biz, state: "closed" }), await put("ticket", { id: newId("ticket"), business: w.idle, state: "verifying" })];
	const hold = (incident: string, business: string) => put("task_type_state", { task_type: tty, entity: w.entity, business, level: "L1", incident });
	await hold(closed, w.biz);
	await hold(open, w.idle);
	same(await waits(w), [["independent_reviewer", "incident.review", `${closed}/${name}`, "reviewer.inbox", "biz"]], "the open incident waits on its ticket");
	const task = await put("task", { id: newId("task"), business: w.idle, task_type: tty, owner_role: w.role.independent_reviewer });
	await put("agent_run", { id: newId("agent_run"), task, role: w.role.independent_reviewer, entity: w.entity });
	same(await waits(w), [["compliance", "incident.review", `${closed}/${name}`, "compliance.inbox", "biz"]], "the reviewer did that work in the other venture");
	await put("task_acceptance", { run: newId("agent_run"), task, task_type: tty, claimant: w.role.compliance, via: "check", accepted: true, level: "L1" });
	same(await waits(w), [["controller", "incident.review", `${closed}/${name}`, "controller.inbox", "biz"]], "Compliance's own run of it was judged");
});

test("the inbox: a refused task stops no other role's, and the refusal is returned", async () => {
	const w = await company();
	await w.request({ kind: "purchase", amount_cents: 500 });
	await put("consult", { id: newId("consult"), entity: w.entity, asked_to: w.role.controller, asked_by: w.role.ceo, specialty: null, business: null, answer: null, lapsed_at: null, owner_exception: null, due_at: DUE });
	const tc = control(w);
	const open: typeof tc.open = async (o, c) => (o.type === "gm.inbox" ? { ok: false, reason: "frozen", message: "no" } : tc.open(o, c));
	await openInboxTasks(s.control, { open }, w.cfg, AT);
	const r = await openInboxTasks(s.control, { open }, w.cfg, later(HOUR));
	assert.deepEqual([r.opened.length, r.refused], [1, [`gm.inbox for ${w.role.gm}: frozen: no`]]);
	assert.deepEqual((await openInboxTasks(s.control, tc, w.cfg, later(HOUR))).opened.length, 1, "and is tried again at the next minute");
});

test("the inbox: a report that calls an item done while it still waits is rejected, and the view lists what settled", async () => {
	const w = await company();
	const [buy, gone] = [await w.request({ kind: "purchase", amount_cents: 500 }), await w.request({ kind: "purchase", amount_cents: 600 })];
	const tc = control(w);
	await openInboxTasks(s.control, tc, w.cfg, AT);
	const [t] = (await openInboxTasks(s.control, tc, w.cfg, later(HOUR))).opened;
	await s.admin.query("update action_request set state = 'rejected' where id = $1", [gone]);
	const says = (done: string[]) => unsettled(s.control, w.cfg, t!, { done }, later(HOUR));
	assert.equal(await says([gone]), null);
	assert.equal(await says([buy, gone]), `the report calls ${buy} done, and it still waits on this role`);
	const view = (await inboxOf(free, w.cfg, { role: w.role.gm, task: t!, type: "gm.inbox", business: w.biz, at: later(HOUR) })) as { waiting: { item: string; since: string; due_at: string; kind: string }[]; how: Record<string, string>; settled: string[] };
	assert.deepEqual(view.waiting, [{ item: buy, request: buy, kind: "request", since: AT, due_at: DUE }]);
	assert.deepEqual([view.how, view.settled], [{ request: KINDS.request.how }, [gone]]);
	// Another task of the role's reads all that waits on it, and nothing that waits on another role.
	await put("consult", { id: newId("consult"), entity: w.entity, asked_to: w.role.controller, asked_by: w.role.ceo, specialty: null, business: null, answer: null, lapsed_at: null, owner_exception: null, due_at: DUE });
	const daily = (await inboxOf(free, w.cfg, { role: w.role.gm, task: newId("task"), type: "gm.daily_review", business: w.biz, at: later(HOUR) })) as { waiting: { item: string }[] };
	assert.deepEqual(daily.waiting.map((x) => x.item), [buy]);
	// The judging pass holds the report to it.
	const run = newId("agent_run");
	await put("agent_run", { id: run, task: t, role: w.role.gm, entity: w.entity, finished_at: AT, outcome: "succeeded" });
	await put("task_report", { run, task: t, n: 1, kind: "inbox.worked", body: { done: [buy, gone], left: [] } });
	const j = await tc.judgeRun(run);
	assert.deepEqual(j.ok && j.verdict, { via: "check", accepted: false, reason: `the report calls ${buy} done, and it still waits on this role` });
});
