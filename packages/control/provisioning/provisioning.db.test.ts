// Build plan PR-12g, gates G-74 to G-76, on Postgres. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/provisioning/provisioning.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { after, before, test } from "../../db/db-test.ts";
import type { DecisionOutcome } from "../../core/authority/decision.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { parseBoardPolicy } from "../../core/infra/board.ts";
import type { Applier } from "../../core/infra/grant.ts";
import { type ChangePlanBody, parsePlan, parseResourceId, type ResourceId } from "../../core/infra/plan.ts";
import { type ActionRequestId, type BusinessId, type CeilingId, type ChangePlanId, type LegalEntityId, newId, type OwnerExceptionId, type ProvisioningPlanId, type RoleId, type SubscriptionId, type TaskId } from "../../core/ids.ts";
import { type Instant, type VendorKey } from "../../core/treasury/keys.ts";
import { BROKEN } from "../../../spec/provisioning/broken.ts";
import { checkPlan } from "../../../spec/provisioning/plan.ts";
import { reads } from "../../console/read.ts";
import { accountability } from "../accountability/accountability.ts";
import { type Ctx as CaseCtx, tx as caseTx, decideCase, openCase, referCase, reopenCase } from "../compliance/cases.ts";
import { authority, type HandAnswer } from "../authority/authority.ts";
import { gitlabWork } from "../delivery/gitlab-work.ts";
import { type InfraPort, infra } from "../infra/infra.ts";
import { clearSuspense, importStatement, openSuspense } from "../ledger/ledger.ts";
import type { LineKey } from "../ledger/statement.ts";
import { loop } from "../loop/store.ts";
import { loadTaskTypes } from "../tasks/load.ts";
import { taskControl } from "../tasks/tasks.ts";
import { close, failingCommit, fund, hoursAfter, type Scratch, scratch, stallPool, vectors, type World } from "../treasury/fixture.ts";
import { openTreasury, treasury } from "../treasury/treasury.ts";
import { toolServer, Unrecorded } from "../tools/server.ts";
import * as connectors from "./connectors.ts";
import type { Ctx as ConnectorCtx } from "./connectors.ts";
import { provisioning, REVIEW_TASK_TYPE } from "./provisioning.ts";
import { accountReaders } from "../../core/connector/account.ts";

const read = (p: string) => JSON.parse(readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8"));
const operating = read("spec/policy/operating.launch.json");
const horizon = read("spec/treasury/policy.launch.json").forecast_horizon_months;
// The registry's account readers, and the example's data provider, whose connector the example plan assumes (L82 D1 a).
// It stays listed: the G-40 option (a) tests give its packet a draft manifest that declares no account read (L117 B14).
const limits = { forecast_horizon_months: horizon, ...operating.provisioning, account_readers: [...accountReaders(), "data-api"] };
const example = read("spec/provisioning/example.json");
const gitlab = read("spec/provisioning/company-gitlab.json");
const board = ((p) => (p.ok ? p.value : assert.fail(p.errors.join("; "))))(parseBoardPolicy(operating.review_board));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");

let s: Scratch;
before(async () => {
	s = await scratch("provisioning");
});
after(async () => {
	await s.drop();
});

// Monday 3 August 2026, UTC: far enough back that the bank lines below are past by the database clock.
const T0 = "2026-08-03T00:00:00.000Z" as Instant;
const T1 = hoursAfter(T0, 1);
const WEEK = hoursAfter(T0, 24 * 7);
const dayAt = (day: string) => `${day}T00:00:00.000Z` as Instant;
const approve = (): DecisionOutcome => ({ outcome: "approved", expires_at: WEEK });
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${JSON.stringify(r)}`));
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
const TITLES: RoleTitle[] = ["owner", "ceo", "director", "gm", "controller", "independent_reviewer", "platform_lead", "qa"];
// What a terms review that allows an onboarding packet found (docs/spec/18-venture-infrastructure.md).
const ALLOWS = { data_classes: ["business_internal"], automated_access: true, agent_use: true, commercial_use: true };
const ARM = "/subscriptions/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0/resourceGroups/rg-digest/providers/";
const rid = (path: string): ResourceId => ((p) => (p.ok ? p.value : assert.fail(p.errors.join("; "))))(parseResourceId(ARM + path, "id"));
const RESOURCES: Record<string, string> = {
	runner: "Microsoft.App/jobs/digest-runner",
	app: "Microsoft.App/containerApps/digest-app",
	db: "Microsoft.DBforPostgreSQL/flexibleServers/office-pg/databases/digest",
	domain: "Microsoft.DomainRegistration/domains/digest.example",
	dns: "Microsoft.Network/dnszones/digest.example",
};

// The venture winds down the only way migration 0033 allows: the CEO's approved venture.wind_down on a task of its own,
// and the transition record in the move's transaction.
async function windDown(x: { business: BusinessId; role: Record<RoleTitle, RoleId> }): Promise<void> {
	const task = newId("task");
	const request = newId("action_request");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, (select id from task_type limit 1), $3, now() + interval '1 day')", [task, x.business, x.role.ceo]);
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'approved')", [request, task, x.role.ceo, createHash("sha256").update(request).digest("hex"), { kind: "venture.wind_down", business: x.business }]);
	await s.admin.query(`begin;
		insert into venture_transition (business, from_state, event, to_state, decided_by, request, at) values ('${x.business}', 'incubating', 'pilot_failed', 'winding_down', '${x.role.ceo}', '${request}', now());
		update business set state = 'winding_down' where id = '${x.business}';
		commit`);
}

// A fake Azure Resource Manager that records each call.
const fakeAzure = (): Applier & { calls: string[] } => {
	const calls: string[] = [];
	return { calls, apply: async (c) => (calls.push(`${c.change} ${c.resource}`), { receipt: `arm-op-${calls.length}`, outcome: "succeeded" }) };
};

// Compliance's terms review of a vendor: a case on the entity's research business, referred to counsel, whose decision
// the owner records with what it found, answering the referral. With no findings the case stays referred, undecided.
// Compliance's role is the research business's, so no company role holds the title a test below names for nobody.
type Reviewers = { entity: LegalEntityId; research: BusinessId; policyVersion: string; compliance: RoleId; owner: RoleId };
async function termsReview(x: Reviewers, found: object | null): Promise<string> {
	const cx: CaseCtx = { entity: x.entity, policyVersion: x.policyVersion, role: x.compliance, tz: "UTC" };
	const id = await caseTx(s.control, async (c) => (await openCase(c, cx, x.research, { reason: "vendor_terms", activity: "an account at a new vendor", authorities: [], affected: null, review_on: "2027-06-01" }, T0)).case);
	await caseTx(s.control, (c) => referCase(c, cx, id, { to: "counsel", reason: "whether the terms allow the packet" }, T0));
	if (!found) return id;
	const human = { by: "counsel" as const, name: "counsel of record", decided_on: T0.slice(0, 10) };
	await caseTx(s.control, (c) => decideCase(c, { ...cx, role: x.owner }, id, { outcome: "allow", conditions: [], review_on: "2027-06-01", human, ...found }, T0));
	await s.admin.query("update owner_exception set cleared_at = $2 where act like $1", [`%compliance case ${id}%`, T0]);
	return id;
}

// One entity with a funded treasury, one venture with a GM and a procurement worker, a role for each title, owner-signed
// spend and infra delegations, Azure in the vendor registry, the task-type registry, and provisioning over infra. The
// example plan's owner exceptions cite terms reviews that allow their packets.
async function world(minTerm = 1) {
	const entity = newId("legal_entity") as LegalEntityId;
	const business = newId("business") as BusinessId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	// The launch policy with a wider velocity cap: at $100 a day the example's reservations would spread over several days.
	const policy = { ...(vectors.policy as object), velocity_cap: { window_hours: 24, max_cents: 1_000_000 } };
	const policyVersion = newId("policy_version");
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [policyVersion, entity, policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Digest')", [business, entity]);
	const role = Object.fromEntries(TITLES.map((t) => [t, newId("role") as RoleId])) as Record<RoleTitle, RoleId>;
	for (const t of TITLES) await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "gm" ? business : null, t]);
	const worker = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'worker')", [worker, business]);
	const tty = newId("task_type");
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	const task = newId("task") as TaskId;
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '30 days')", [task, business, tty, role.gm]);
	await openTreasury(s.control, entity);
	await fund({ entity, t: treasury(s.control, entity) } as World, 2_000_000, T0);
	// The operator has put every secret a vault exception names in the vault, as the executor's port would answer (L104).
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map(), vaultAbsent: async () => ({ absent: [] }) });
	for (const t of ["ceo", "director", "gm"] as const) for (const k of ["spend", "infra"]) ok(await a.delegate(signDocument({ role: role[t], kind: k, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	for (const t of ["controller", "independent_reviewer", "platform_lead"] as const) ok(await a.delegate(signDocument({ role: role[t], kind: "infra", scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	ok(await a.registerVendor({ vendor: "azure" as VendorKey, merchant: "Microsoft Azure", checkout_domain: "portal.azure.com", payment_ref: "card-on-file-1", at: T0 }));
	const x = infra({ pool: s.control, entity, authority: a, board, tz: "UTC" });
	const tasks = taskControl({
		pool: s.control,
		registry: loadTaskTypes(),
		policy: operating.loop.ladder,
		briefingCap: operating.loop.briefing_max_tokens,
		review: async () => ({ reviewer: role.qa, accepted: true, reason: null }),
		tz: "UTC",
		caps: { tasks_per_role_per_day: operating.loop.fan_out.tasks_per_role_per_day, open_tasks_per_role: operating.loop.wip.open_tasks_per_role },
	});
	await tasks.sync();
	// The provider check the owner's accounts pass: the data provider's account is verified and enters the registry. Each
	// read is asked with the step's business and its packet's provider; a step in `absent` names no account.
	const verified: string[] = [];
	const asked: { step: string; business: BusinessId | null; provider: string }[] = [];
	const absent = new Set<string>();
	// Whether the owner also records the data provider through authority's registerVendor, with its quote, as the
	// console's harness does. Off, the verified clear's own entry is the only one.
	const harness = { records: true };
	const cfg: Parameters<typeof provisioning>[0] = {
		pool: s.control,
		entity,
		tz: "UTC",
		infra: x,
		tasks,
		roles: { ceo: role.ceo, owner: role.owner, leads: {} },
		limits,
		verify: async ({ step, business: b, provider }) => {
			asked.push({ step, business: b, provider });
			if (absent.has(step)) return { verified: false, reason: "not_found" };
			verified.push(step);
			if (step === "data_account" && harness.records) {
				ok(await a.registerVendor({ vendor: "data-api" as VendorKey, merchant: "Example Data", checkout_domain: "billing.example-data.com", payment_ref: "card-on-file-1", at: T1 }));
				ok(await a.recordQuote({ vendor: "data-api" as VendorKey, quoted_at: T1, period: "month", unit_cents: 2900, min_term_months: minTerm, source: "billing page" }));
			}
			const billing = step === "data_account" ? { merchant: "Example Data", checkout_domain: "billing.example-data.com", payment_ref: "card-on-file-1" } : {};
			return { verified: true, account: { provider, id: `acct-${step}`, ...billing } };
		},
	};
	const p = provisioning(cfg);
	const research = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name, research) values ($1, $2, 'Research', true)", [research, entity]);
	const compliance = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'compliance')", [compliance, research]);
	const terms = (found: object | null = ALLOWS) => termsReview({ entity, research, policyVersion, compliance, owner: role.owner }, found);
	const caseCx: CaseCtx = { entity, policyVersion, role: compliance, tz: "UTC" };
	const reopen = (id: string) => caseTx(s.control, (c) => reopenCase(c, caseCx, id, "the vendor changed its terms", T1));
	const plan = { ...structuredClone(example), business };
	for (const id of ["mailbox", "data_account"]) (step(plan, id).packet as { terms_case: string }).terms_case = await terms();
	// A change plan for a step, drafted by its role, at the step's price.
	const body = (step: string, change = "create"): ChangePlanBody => {
		const st = example.steps.find((x: { id: string }) => x.id === step);
		const parsed = parsePlan({
			entity,
			business,
			provider: "azure",
			region: "eastus2",
			resources: [{ id: rid(RESOURCES[step]!), change, size: "consumption" }],
			cost: { terms: { period: "month", unit_cents: change === "remove" ? 0 : st.monthly_cents, min_term_months: change === "remove" ? 0 : st.min_term_months, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 }, price_source: "Azure Retail Prices API", priced_on: "2026-08-01" },
			lifetime: { removal_condition: "the venture winds down" },
			data: ["business_internal"],
			network: { public_endpoint: false, egress: [] },
			rollback: "remove it again",
			test: "the resource answers its health check",
			incident: null,
			expires_at: "2026-08-31T00:00:00.000Z",
		});
		return parsed.ok ? parsed.value : assert.fail(parsed.errors.join("; "));
	};
	const stateOf = async (id: ProvisioningPlanId) => (await s.admin.query("select step, state from provisioning_step where plan = $1", [id])).rows.reduce((m, r) => ({ ...m, [r.step]: r.state }), {} as Record<string, string>);
	// The role accountable for a step. A Platform lead step names a company role, and company roles name no entity, so in
	// this shared database it may be another fixture's Platform lead.
	const ownerOf = async (id: ProvisioningPlanId, step: string) => (await s.admin.query("select owner_role from provisioning_step where plan = $1 and step = $2", [id, step])).rows[0].owner_role as RoleId;
	return { entity, business, role, worker, task, a, x, tasks, cfg, p, plan, body, verified, asked, absent, harness, stateOf, ownerOf, terms, caseCx, reopen };
}
type W = Awaited<ReturnType<typeof world>>;

// The board's two of three, the routed spend approver, treasury's reservation, and for `applied` the GM's grant to the
// venture worker and the fake Azure call.
async function board2(w: W, plan: ChangePlanId, approvers: readonly string[], applied = false) {
	ok(await w.x.vote({ plan, by: w.role.controller, ballot: { vote: "approve" }, at: T1 }));
	ok(await w.x.vote({ plan, by: w.role.independent_reviewer, ballot: { vote: "approve" }, at: T1 }));
	if (approvers.length) ok(await w.x.decideSpend({ plan, approver: w.role[approvers[0] as RoleTitle], outcome: approve(), at: T1 }));
	ok(await w.x.reserve({ plan, at: T1 }));
	if (applied) await applyIt(w, plan, T1);
}
async function applyIt(w: W, plan: ChangePlanId, at: Instant) {
	ok(await w.x.delegate({ plan, by: w.role.gm, worker: w.worker, expires_at: hoursAfter(at, 24), at }));
	const target = (await s.admin.query("select body -> 'resources' -> 0 as r from change_plan where id = $1", [plan])).rows[0].r;
	ok(await w.x.apply({ worker: w.worker, target: { resource: target.id, change: target.change, size: target.size }, applier: fakeAzure(), at }));
}

// Procurement's purchase of the data plan at its quote, naming the plan step it buys for, if any.
const dataDraft = (w: Pick<W, "entity" | "business">, provisioning?: { plan: ProvisioningPlanId; step: string }, minTerm = 1) => ({
	kind: "purchase",
	entity: w.entity,
	business: w.business,
	vendor: "data-api",
	account: "5400",
	category: "pilot",
	ceilings: [],
	experiment: null,
	terms: { period: "month", unit_cents: 2900, min_term_months: minTerm, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 },
	expires_at: WEEK,
	...(provisioning ? { provisioning } : {}),
});

// The executor made the venture's project under an approved gitlab.create_project, so control's minute finishes the plan's
// repository step (L158).
async function projectMade(w: { entity: LegalEntityId; business: BusinessId; task: TaskId; worker: RoleId; p: Awaited<ReturnType<typeof world>>["p"] }, plan: ProvisioningPlanId, trigger = "effect_confirmed", advance = true): Promise<string> {
	const request = newId("action_request");
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, $6)", [
		request,
		w.task,
		w.worker,
		createHash("sha256").update(request).digest("hex"),
		{ kind: "gitlab.create_project", business: w.business },
		trigger === "effect_confirmed" ? "succeeded" : "failed",
	]);
	await executorEvent(w, "action.executed", { action_request: request, trigger });
	if (advance) ok(await w.p.advance({ plan, at: T1 }));
	return request;
}

// The example plan run in dev up to its register: the GM accepts it, the owner's two accounts open in one batch, the
// configure steps report, the change plans go to the board (the DNS zone all the way to applied, so the domain can start), and
// the data plan is bought once its account is verified. `mut` changes the plan first, and `minTerm` is the data plan's
// minimum term.
// The owner makes a purchase treasury holds the money for, and says so on the Weekly batch (L163).
const askedToBuy = async (w: W, request: string, at: Instant) => ok(await w.a.askOwner({ request: request as ActionRequestId, at })).owner_exception;
const ownerBuys = async (w: W, request: string, at: Instant, by_hand: HandAnswer = { outcome: "done" }) => ok(await w.a.clearException({ exception: await askedToBuy(w, request, at), owner: w.role.owner, minutes: 5, at, by_hand }));

async function launched(mut: (p: { steps: Record<string, unknown>[] }) => void = () => {}, minTerm = 1, bought = true) {
	const w = await world(minTerm);
	mut(w.plan);
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	await projectMade(w, plan);
	ok(await w.p.configured({ plan, step: "checkout", by: w.role.gm, at: T1 }));
	const changes: Record<string, ChangePlanId> = {};
	for (const step of ["runner", "app", "db", "dns"]) {
		const c = ok(await w.p.startChange({ plan, step, by: await w.ownerOf(plan, step), body: w.body(step), task: w.task, category: "pilot", at: T1 }));
		changes[step] = c.change_plan;
		if (step === "app") await board2(w, c.change_plan, c.approvers);
		if (step === "dns") await board2(w, c.change_plan, c.approvers, true);
	}
	ok(await w.p.advance({ plan, at: T1 }));
	const domain = ok(await w.p.startChange({ plan, step: "domain", by: await w.ownerOf(plan, "domain"), body: w.body("domain"), task: w.task, category: "pilot", at: T1 }));
	changes.domain = domain.change_plan;
	await board2(w, domain.change_plan, domain.approvers);
	// The owner does the batch: both accounts in one sitting.
	await s.admin.query("update owner_exception set cleared_at = $2 from provisioning_step p where p.owner_exception = owner_exception.id and p.plan = $1", [plan, hoursAfter(T1, 1)]);
	ok(await w.p.advance({ plan, at: T1 }));
	const req = ok(await w.a.submit({ requester: w.worker, task: w.task, draft: dataDraft(w, { plan, step: "data_plan" }, minTerm), at: T1 }));
	ok(await w.p.startPurchase({ plan, step: "data_plan", by: w.role.gm, request: req.request, at: T1 }));
	ok(await w.a.decide({ request: req.request, approver: w.role[req.approvers[0] as RoleTitle], outcome: approve(), at: T1 }));
	ok(await w.a.reserve({ request: req.request, at: T1 }));
	if (bought) await ownerBuys(w, req.request, T1);
	ok(await w.p.advance({ plan, at: T1 }));
	return { ...w, id: plan, changes, request: req.request as ActionRequestId };
}
type L = Awaited<ReturnType<typeof launched>>;
const subOf = async (l: L, step: string) => (await s.admin.query("select subscription from provisioning_step where plan = $1 and step = $2", [l.id, step])).rows[0].subscription as SubscriptionId;
// The subscription's accountable role reports its use on `on`.
const use = async (l: L, sub: SubscriptionId, on: string) => l.p.used({ subscription: sub, by: (await s.admin.query("select owner_role from subscription where id = $1", [sub])).rows[0].owner_role, on });

test("L82 D1 a: the connectors pass verifies each cleared owner exception at its provider, and only a named account completes its step", async () => {
	const w = await world();
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	w.absent.add("mailbox");
	// Nothing is read while the exceptions are open.
	await w.p.connectors({ at: T1 });
	assert.equal(w.asked.length, 0, "nothing is read while the exceptions are open");
	await s.admin.query("update owner_exception set cleared_at = $2 from provisioning_step p where p.owner_exception = owner_exception.id and p.plan = $1", [plan, T1]);
	await w.p.connectors({ at: T1 });
	const asked = [...w.asked].sort((x, y) => x.step.localeCompare(y.step));
	assert.deepEqual(asked, [
		{ step: "data_account", business: w.business, provider: "data-api" },
		{ step: "mailbox", business: w.business, provider: "m365-mail" },
	]);
	const st = await w.stateOf(plan);
	assert.deepEqual([st.mailbox, st.data_account], ["started", "done"]);
	const done = (await s.admin.query("select payload from event where entity = $1 and type = 'provisioning.step_done' and payload ->> 'plan' = $2", [w.entity, plan])).rows.map((r) => r.payload);
	assert.deepEqual(done, [{ plan, step: "data_account", verified: { provider: "data-api", account: "acct-data_account" } }]);
	// The mailbox's account answers on a later pass, which completes it.
	w.absent.clear();
	await w.p.connectors({ at: T1 });
	assert.equal((await w.stateOf(plan)).mailbox, "done");
});

test("L82: a verified account's step writes its vendor entry in the step's own transaction, once, and a failed commit writes neither", async () => {
	const w = await world();
	w.harness.records = false;
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	await s.admin.query("update owner_exception set cleared_at = $2 from provisioning_step p where p.owner_exception = owner_exception.id and p.plan = $1", [plan, T1]);
	const vendors = async () => (await s.admin.query("select v.key, v.merchant, d.checkout_domain, d.payment_ref from vendor v left join payment_details d on d.entity = v.entity and d.vendor = v.key where v.entity = $1 order by v.key", [w.entity])).rows;
	const azure = { key: "azure", merchant: "Microsoft Azure", checkout_domain: "portal.azure.com", payment_ref: "card-on-file-1" };
	// The step's commit fails: neither the step nor its vendor is recorded.
	await assert.rejects(provisioning({ ...w.cfg, pool: failingCommit(s.control) }).advance({ plan, at: T1 }));
	assert.deepEqual(await vendors(), [azure]);
	assert.deepEqual([(await w.stateOf(plan)).data_account, (await w.stateOf(plan)).mailbox], ["started", "started"]);
	ok(await w.p.advance({ plan, at: T1 }));
	assert.deepEqual(await vendors(), [
		azure,
		{ key: "data-api", merchant: "Example Data", checkout_domain: "billing.example-data.com", payment_ref: "card-on-file-1" },
		{ key: "m365-mail", merchant: "Microsoft 365, the existing tenant", checkout_domain: null, payment_ref: null },
	]);
	const recorded = (await s.admin.query("select payload from event where entity = $1 and type = 'vendor.recorded' and payload ? 'verified' order by payload ->> 'vendor'", [w.entity])).rows.map((r) => r.payload);
	assert.deepEqual(recorded, [
		{ vendor: "data-api", merchant: "Example Data", usable_from: T1, verified: { plan, step: "data_account", account: "acct-data_account" } },
		{ vendor: "m365-mail", merchant: "Microsoft 365, the existing tenant", usable_from: T1, verified: { plan, step: "mailbox", account: "acct-mailbox" } },
	]);
	// A vendor already in the registry is recorded once: a second plan's verified account changes no row.
	const again = ok(await w.p.accept({ by: w.role.gm, plan: { ...structuredClone(w.plan), id: "prv_digest_again" }, at: T1 }));
	await s.admin.query("update owner_exception set cleared_at = $2 from provisioning_step p where p.owner_exception = owner_exception.id and p.plan = $1", [again.plan, T1]);
	ok(await w.p.advance({ plan: again.plan, at: T1 }));
	assert.equal((await w.stateOf(again.plan)).data_account, "done");
	assert.equal((await vendors()).length, 3);
	assert.equal((await s.admin.query("select from event where entity = $1 and type = 'vendor.recorded' and payload ? 'verified'", [w.entity])).rowCount, 2);
});

test("Result: the example plan runs in dev: change plans at the board, two owner exceptions in one batch, subscriptions in the register", async () => {
	const w = await world();
	const accepted = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	assert.deepEqual([accepted.committed_cents, accepted.owner_minutes], [11058, 25]);
	// Both owner exceptions opened in the plan's first advance, in one transaction, and the owner's batch shows both.
	const ox = (await s.admin.query("select x.id, x.opened_at, x.packet ->> 'vendor' as vendor, p.step from owner_exception x join provisioning_step p on p.owner_exception = x.id where p.plan = $1 order by p.step", [accepted.plan])).rows;
	assert.deepEqual(ox.map((r) => [r.step, r.vendor]), [["data_account", "an example data API"], ["mailbox", "Microsoft 365, the existing tenant"]]);
	assert.equal(ox[0].opened_at.getTime(), ox[1].opened_at.getTime(), "opened in one transaction");
	const batch = await reads(s.control, w.entity).batch(T1);
	assert.deepEqual(batch.map((b) => b.exception).sort(), ox.map((r) => r.id).sort());
	assert.ok(batch.every((b) => b.businessName === "Digest" && /owner minutes\)\. 1\. /.test(b.act)));

	const l = await launched();
	const st = await l.stateOf(l.id);
	assert.deepEqual(st, { repo: "done", runner: "started", app: "started", db: "started", domain: "started", dns: "done", mailbox: "done", sending: "pending", data_account: "done", data_plan: "done", checkout: "done", checks: "pending" });
	assert.deepEqual(l.verified.sort(), ["data_account", "mailbox"]);
	const boardStates = (await s.admin.query("select c.id, c.state from change_plan c where c.id = any($1)", [Object.values(l.changes)])).rows.reduce((m, r) => ({ ...m, [r.id]: r.state }), {} as Record<string, string>);
	assert.deepEqual(Object.fromEntries(Object.entries(l.changes).map(([k, v]) => [k, boardStates[v]])), { runner: "submitted", app: "reserved", db: "submitted", domain: "reserved", dns: "applied" });
	const register = await l.p.registered();
	assert.deepEqual(
		register.map((r) => [r.step, r.state, r.vendor, r.item_kind, r.unit_cents, r.renews_on, r.on_no_decision]),
		[["app", "active", "azure", "hosting", 300, "2026-09-03", "cancel"], ["data_plan", "active", "data-api", "license", 2900, "2026-09-03", "cancel"], ["dns", "active", "azure", "hosting", 50, "2026-09-03", "cancel"], ["domain", "active", "azure", "domain", 109, "2027-08-03", "renew"]],
	);
	const data = (await s.admin.query("select owner_role, terms_case, cancellation, notice_days from subscription where id = $1", [await subOf(l, "data_plan")])).rows[0];
	assert.deepEqual(data, { owner_role: l.role.gm, terms_case: "case_data_terms", cancellation: "billing_page", notice_days: 0 });
	// A second advance changes nothing, and the register's fields are written once.
	ok(await l.p.advance({ plan: l.id, at: hoursAfter(T1, 5) }));
	assert.deepEqual(await l.stateOf(l.id), st);
	await assert.rejects(s.control.query("update subscription set vendor = 'other' where id = $1", [await subOf(l, "app")]), { code: "23514" });
});

test("Unit: each broken plan in spec/provisioning/check.ts is refused by control with the model's code, and stores nothing", async () => {
	const w = await world();
	for (const b of BROKEN) {
		const raw = structuredClone(b.base === "gitlab" ? gitlab : w.plan);
		b.mutate(raw);
		const r = await w.p.accept({ by: w.role.gm, plan: raw, at: T1 });
		assert.equal(r.ok, false, b.name);
		const codes = r.ok ? [] : (r.problems ?? []).map((x) => x.code);
		assert.ok(codes.includes(b.code), `${b.name}: got [${codes}], want ${b.code}`);
		assert.equal(r.ok ? "" : r.reason, codes[0]);
		assert.deepEqual(codes, checkPlan(raw, limits).map((x) => x.code), b.name);
	}
	const tool = structuredClone(w.plan);
	tool.steps.find((x: { id: string }) => x.id === "data_plan").on_no_decision = "renew";
	assert.equal(reason(await w.p.accept({ by: w.role.gm, plan: tool, at: T1 })), "renew_not_allowed");
	assert.equal(reason(await w.p.accept({ by: w.role.gm, plan: { ...w.plan, steps: "none" }, at: T1 })), "invalid_plan");
	assert.equal(reason(await w.p.accept({ by: w.role.gm, plan: { ...w.plan, business: newId("business") }, at: T1 })), "unknown_business");
	assert.equal((await s.admin.query("select count(*)::int as n from provisioning_plan where entity = $1", [w.entity])).rows[0].n, 0);
	// The company GitLab plan is the entity's, with no venture.
	const company = ok(await w.p.accept({ by: w.role.platform_lead, plan: gitlab, at: T1 }));
	assert.equal((await s.admin.query("select business from provisioning_plan where id = $1", [company.plan])).rows[0].business, null);
});

test("Unit: a step starts only on its own path once its needs are done, and a failed step stops only what needs it", async () => {
	const w = await world();
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	const by = (step: string) => w.ownerOf(plan, step);
	assert.equal(reason(await w.p.startChange({ plan, step: "domain", by: await by("domain"), body: w.body("domain"), task: w.task, category: "pilot", at: T1 })), "not_ready");
	assert.equal(reason(await w.p.startChange({ plan, step: "repo", by: await w.ownerOf(plan, "repo"), body: w.body("db"), task: w.task, category: "pilot", at: T1 })), "wrong_kind");
	assert.equal(reason(await w.p.startChange({ plan, step: "db", by: await by("db"), body: w.body("app"), task: w.task, category: "pilot", at: T1 })), "step_mismatch");
	assert.equal(reason(await w.p.configured({ plan, step: "repo", by: w.role.qa, at: T1 })), "not_accountable");
	await projectMade(w, plan);
	const app = ok(await w.p.startChange({ plan, step: "app", by: w.role.gm, body: w.body("app"), task: w.task, category: "pilot", at: T1 }));
	assert.equal(reason(await w.p.startChange({ plan, step: "app", by: w.role.gm, body: w.body("app"), task: w.task, category: "pilot", at: T1 })), "wrong_state");
	ok(await w.x.vote({ plan: app.change_plan, by: w.role.controller, ballot: { vote: "reject", checks: ["cost"] }, at: T1 }));
	ok(await w.x.vote({ plan: app.change_plan, by: w.role.independent_reviewer, ballot: { vote: "reject", checks: ["cost"] }, at: T1 }));
	ok(await w.p.advance({ plan, at: T1 }));
	const st = await w.stateOf(plan);
	assert.deepEqual([st.app, st.checks, st.runner, st.db], ["failed", "blocked", "pending", "pending"]);
});

// The data plan's receipt on the day the vendor charged, as the executor records it, and the import of one $29 card
// line for it on `postedOn`, exported at `exportedAt`.
async function cardLines(l: L) {
	// The owner bought it on 3 August, as launched has it. The events carry the server's clock, so they are dated here.
	const c = await s.admin.connect();
	try {
		await c.query("set session_replication_role = replica");
		await c.query("update event set at = '2026-08-03T12:00:00Z' where payload ->> 'by_hand' = $1 or (payload ->> 'trigger' = 'owner_did' and payload ->> 'action_request' = $1)", [l.request]);
		await c.query("reset session_replication_role");
	} finally {
		c.release();
	}
	const ctx = { entity: l.entity, policyVersion: (await s.admin.query("select id from policy_version where entity = $1", [l.entity])).rows[0].id, role: l.role.controller };
	const assignee = { owner: l.role.controller, deadline: "2026-11-20" };
	return async (key: string, postedOn: string, exportedAt: string) => {
		const db = await s.control.connect();
		try {
			const line = { key: createHash("sha256").update(key).digest("hex") as LineKey, postedOn, amount: -2900, description: `EXAMPLE DATA ${key}` };
			return await importStatement(db, ctx, [line as never], exportedAt as Instant, assignee as never);
		} finally {
			db.release();
		}
	};
}
const openMonths = async (sub: SubscriptionId) => (await s.admin.query("select coalesce(array_agg(month order by month), '{}') as m from reservation where subscription = $1 and state = 'open'", [sub])).rows[0].m;

test("Unit: a card charge for an active subscription settles it, and one that matches no active subscription opens a suspense item", async () => {
	const l = await launched();
	const sub = await subOf(l, "data_plan");
	const charge = await cardLines(l);
	// The first month's charge while the subscription is active matches it and settles it: no suspense.
	assert.deepEqual(await charge("august", "2026-08-04", "2026-08-05T00:00:00.000Z"), { matched: 1, suspense: 0, duplicates: 0 });
	// The role's cancellation has committed and the release of the months past its end has not run, as a crash between
	// the two leaves it: treasury still holds months 2 to 4.
	await s.admin.query("update subscription set state = 'cancelled', ends_on = renews_on where id = $1", [sub]);
	assert.deepEqual(await openMonths(sub), [2, 3, 4]);
	// The vendor charges month 2 anyway. Its day, 3 September, is the term's end, so it matches no active subscription.
	assert.deepEqual(await charge("september", "2026-09-04", "2026-09-05T00:00:00.000Z"), { matched: 0, suspense: 1, duplicates: 0 });
	const db = await s.control.connect();
	try {
		assert.deepEqual((await openSuspense(db, l.entity)).map((x) => Math.abs(x.amount)), [2900]);
	} finally {
		db.release();
	}
	// G-75: the open item blocks new reservations until the Controller resolves it.
	const terms = { period: "once", unit_cents: 1200, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 };
	ok(await l.a.recordQuote({ vendor: "data-api" as VendorKey, quoted_at: hoursAfter(T1, 2), period: "once", unit_cents: 1200, min_term_months: 0, source: "billing page" }));
	const req = ok(await l.a.submit({ requester: l.worker, task: l.task, draft: { kind: "purchase", entity: l.entity, business: l.business, vendor: "data-api", account: "5400", category: "pilot", ceilings: [], experiment: null, terms, expires_at: WEEK }, at: hoursAfter(T1, 2) }));
	ok(await l.a.decide({ request: req.request, approver: l.role[req.approvers[0] as RoleTitle], outcome: approve(), at: hoursAfter(T1, 2) }));
	assert.deepEqual(await l.a.reserve({ request: req.request, at: hoursAfter(T1, 2) }), { ok: false, reason: "treasury_rejected", treasury: "open_suspense" });
});

test("Unit: a cancelled subscription's last month's charge settles it, and treasury reserves no month past the term's end", async () => {
	const l = await launched();
	const sub = await subOf(l, "data_plan");
	const charge = await cardLines(l);
	// The role cancels: the term ends on its renewal day, 3 September, and the months past it are released.
	ok(await l.p.cancel({ subscription: sub, by: l.role.gm, at: T1 }));
	assert.deepEqual(await openMonths(sub), [1]);
	// The month inside the term is still owed: its charge matches the cancelled subscription and settles it.
	assert.deepEqual(await charge("august", "2026-08-04", "2026-08-05T00:00:00.000Z"), { matched: 1, suspense: 0, duplicates: 0 });
	// A charge reserves forward, but never a month from a cancelled subscription's end on: nothing is left open.
	assert.deepEqual(await openMonths(sub), []);
});

// The loop's subscription.daily_review cycle, run on a local day.
const cycleOf = (l: Pick<W, "entity">) => loop({ pool: s.control, entity: l.entity, tz: "UTC", live: {}, limits: {} as never, treasuryHold: async () => null, beat: async () => {} });
const runReview = async (l: Pick<W, "entity" | "p">, day: string) => {
	const r = await cycleOf(l).reviewSubscriptions(dayAt(day), hoursAfter(dayAt(day), 1), l.p.review);
	assert.equal(r.ok && r.state, "completed");
	return (await s.admin.query("select output from cycle_run where entity = $1 and loop = 'subscription.daily_review' and planned_at = $2", [l.entity, dayAt(day)])).rows[0].output;
};
const sorted = (xs: readonly string[]) => [...xs].sort();
// The state of a subscription's review task or cancel task.
const taskState = async (sub: SubscriptionId, task: "review_task" | "cancel_task") => (await s.admin.query(`select t.state from subscription s join task t on t.id = s.${task} where s.id = $1`, [sub])).rows[0]?.state;

test("Unit: a renewal review left undecided becomes due at its notice deadline, and the subscription follows its on_no_decision", async () => {
	const l = await launched();
	const [app, dns, data, domain] = [await subOf(l, "app"), await subOf(l, "dns"), await subOf(l, "data_plan"), await subOf(l, "domain")];
	for (const id of [app, dns, data, domain]) await use(l, id, "2027-08-01");
	// The monthly items renew on 3 September with no notice, so their deadline is the day before. 14 days before it, each
	// review task opens for its role, due as the deadline day ends.
	assert.deepEqual((await runReview(l, "2026-08-18")).renewal_due, []);
	assert.deepEqual(sorted((await runReview(l, "2026-08-19")).renewal_due), sorted([app, dns, data]));
	const t = (await s.admin.query("select t.owner_role, t.deadline, t.input, tt.name from subscription s join task t on t.id = s.review_task join task_type tt on tt.id = t.task_type where s.id = $1", [data])).rows[0];
	assert.deepEqual([t.owner_role, t.deadline.toISOString(), t.input, t.name], [l.role.gm, "2026-09-03T00:00:00.000Z", { subscription: data, reason: "renewal", deadline: "2026-09-02" }, REVIEW_TASK_TYPE]);
	assert.equal(REVIEW_TASK_TYPE, "procurement.subscription_review");
	// The GM decides the app's review; the platform lead cannot decide it for the GM.
	assert.equal(reason(await l.p.decide({ subscription: app, by: l.role.platform_lead, decision: "renew", at: dayAt("2026-08-21") })), "not_accountable");
	assert.equal(await taskState(app, "review_task"), "open");
	ok(await l.p.decide({ subscription: app, by: l.role.gm, decision: "renew", at: dayAt("2026-08-21") }));
	// The decision answers the review, so its task closes.
	assert.equal(await taskState(app, "review_task"), "cancelled");
	// Nobody decides the others. On the deadline each follows its on_no_decision: hosting and a tool are cancelled and
	// end at their term's end.
	assert.deepEqual((await runReview(l, "2026-09-02")).no_decision, []);
	assert.deepEqual(sorted((await runReview(l, "2026-09-03")).no_decision), sorted([dns, data]));
	assert.deepEqual((await s.admin.query("select state, to_char(ends_on, 'YYYY-MM-DD') as ends_on from subscription where id = $1", [data])).rows[0], { state: "cancelled", ends_on: "2026-09-03" });
	const decided = (await s.admin.query("select payload from event where entity = $1 and type = 'subscription.renewal_decided' and payload ->> 'subscription' = $2", [l.entity, data])).rows.map((r) => r.payload);
	assert.deepEqual(decided, [{ subscription: data, decision: "cancel", by: null, undecided: true }]);
	assert.deepEqual((await s.admin.query("select state, to_char(renews_on, 'YYYY-MM-DD') as renews_on from subscription where id = $1", [app])).rows[0], { state: "active", renews_on: "2026-10-03" });
	// The domain renews with nobody deciding, for another twelve months.
	assert.ok((await runReview(l, "2027-07-18")).renewal_due.every((x: string) => x !== domain));
	assert.ok((await runReview(l, "2027-07-19")).renewal_due.includes(domain));
	assert.ok((await runReview(l, "2027-08-03")).no_decision.includes(domain));
	assert.deepEqual((await s.admin.query("select state, to_char(renews_on, 'YYYY-MM-DD') as renews_on from subscription where id = $1", [domain])).rows[0], { state: "active", renews_on: "2028-08-03" });
	// A renewal the deadline gave still waits for a decision; the cancellations it gave stand.
	assert.equal(reason(await l.p.decide({ subscription: data, by: l.role.gm, decision: "renew", at: dayAt("2027-08-04") })), "wrong_state");
});

test("Unit: a subscription idle for provisioning.idle_days_before_cancel opens one cancel task for its role", async () => {
	const l = await launched();
	const domain = await subOf(l, "domain");
	for (const st of ["app", "dns", "data_plan"]) await use(l, await subOf(l, st), "2026-09-01");
	// Use only moves forward: the domain was last used on the day it was registered, 3 August.
	await use(l, domain, "2026-07-01");
	assert.equal(operating.provisioning.idle_days_before_cancel, 30);
	assert.deepEqual((await runReview(l, "2026-09-01")).cancel, []);
	assert.deepEqual((await runReview(l, "2026-09-02")).cancel, [domain]);
	const t = (await s.admin.query("select t.owner_role, t.input ->> 'reason' as reason from subscription s join task t on t.id = s.cancel_task where s.id = $1", [domain])).rows[0];
	assert.deepEqual(t, { owner_role: l.role.gm, reason: "idle" });
	// The data plan's renewal review opened on 1 September. The role cancels it before its deadline, which answers
	// the review: its task closes.
	const data = await subOf(l, "data_plan");
	assert.equal(await taskState(data, "review_task"), "open");
	ok(await l.p.cancel({ subscription: data, by: l.role.gm, at: dayAt("2026-09-02") }));
	assert.equal(await taskState(data, "review_task"), "cancelled");
	assert.deepEqual((await runReview(l, "2026-09-05")).cancel, [], "one cancel task while it is open");
	// The role cancels the idle domain, and its cancel task closes.
	ok(await l.p.cancel({ subscription: domain, by: l.role.gm, at: dayAt("2026-09-05") }));
	assert.equal(await taskState(domain, "cancel_task"), "cancelled");
});

test("Teardown at wind-down: reverse dependency order, subscriptions cancelled, removal plans through the board, and the dispute window waited for", async () => {
	const l = await launched();
	// The app and the domain go live too, so one step leaves through a removal plan before the window ends and one after.
	for (const id of ["app", "domain"]) await applyIt(l, l.changes[id]!, T1);
	ok(await l.p.advance({ plan: l.id, at: T1 }));
	const subState = async (step: string) => (await s.admin.query("select state from subscription where id = $1", [await subOf(l, step)])).rows[0].state;
	const removal = (step: string) => l.body(step, "remove");
	const run = (at: Instant, by: RoleId = l.role.gm) => l.p.teardown({ plan: l.id, by, task: l.task, category: "pilot", disputeWindowEnds: WEEK, removal, at });
	assert.equal(reason(await run(T1)), "not_winding_down");
	await windDown(l);
	// Only the venture's GM runs its teardown.
	for (const by of [l.role.qa, l.role.platform_lead, newId("role") as RoleId]) assert.equal(reason(await run(T1, by)), "not_accountable");
	assert.equal((await s.admin.query("select state from provisioning_plan where id = $1", [l.id])).rows[0].state, "running");
	// Reverse order: what nothing needs comes down first. Steps that created nothing are done at once, even under the
	// window, the repository waits for the runner and the app that need it, and the DNS zone for its domain.
	const first = ok(await run(hoursAfter(T1, 2)));
	assert.deepEqual(first, { repo: "none", runner: "done", app: "started", db: "done", domain: "waiting", dns: "none", mailbox: "started", sending: "done", data_account: "started", data_plan: "done", checkout: "started", checks: "done" });
	assert.deepEqual([await subState("app"), await subState("dns"), await subState("data_plan"), await subState("domain")], ["cancelled", "active", "cancelled", "active"]);
	const appRemoval = (await s.admin.query("select c.id, c.body -> 'resources' -> 0 ->> 'change' as change, c.state from provisioning_step p join change_plan c on c.id = p.removal_plan where p.plan = $1 and p.step = 'app'", [l.id])).rows[0];
	assert.deepEqual([appRemoval.change, appRemoval.state], ["remove", "submitted"]);
	// A role reports its own teardown; nobody else can.
	assert.equal(reason(await l.p.tornDown({ plan: l.id, step: "checkout", by: l.role.platform_lead, at: T1 })), "not_accountable");
	ok(await l.p.tornDown({ plan: l.id, step: "checkout", by: l.role.gm, at: T1 }));
	// The removal plan passes the board and applies; the repository can come down next.
	const hop = (await s.admin.query("select h.approvers from approval_hop h join action_request q on q.id = h.action_request where q.action ->> 'plan' = $1 order by h.hop desc limit 1", [appRemoval.id])).rows[0];
	await board2(l, appRemoval.id, hop?.approvers ?? []);
	await applyIt(l, appRemoval.id, hoursAfter(T1, 3));
	const second = ok(await run(hoursAfter(T1, 4)));
	assert.deepEqual([second.app, second.repo, second.checkout, second.domain], ["done", "started", "done", "waiting"]);
	// L147: the repository is the executor's to archive, which control asks for each minute, and no role reports it.
	const asked = async () => (await gitlabWork(s.control, l.entity, T1)).archives;
	assert.deepEqual(await asked(), [l.business]);
	assert.equal(reason(await l.p.tornDown({ plan: l.id, step: "repo", by: l.role.platform_lead, at: T1 })), "wrong_state");
	assert.equal(ok(await run(hoursAfter(T1, 5))).repo, "started");
	await executorEvent(l, "repository.archived", { project: 7, runners: [3], at: hoursAfter(T1, 5) });
	assert.deepEqual(await asked(), []);
	assert.equal(ok(await run(hoursAfter(T1, 6))).repo, "done");
	assert.match((await s.admin.query("select payload ->> 'how' as how from event where type = 'provisioning.step_torn_down' and payload ->> 'plan' = $1 and payload ->> 'step' = 'repo'", [l.id])).rows[0].how, /archived read-only/);
	// Past the dispute window the domain is cancelled and leaves through its own removal plan.
	const late = ok(await run(hoursAfter(WEEK, 1)));
	assert.deepEqual([late.domain, late.dns], ["started", "none"], "the zone stays until its domain has gone");
	assert.equal(await subState("domain"), "cancelled");
	assert.equal((await s.admin.query("select state from provisioning_plan where id = $1", [l.id])).rows[0].state, "tearing_down");
});

test("L131: a closing venture's GM starts its teardown once, and control's minute carries it on with removal plans of its own, until one ends unapplied", async () => {
	const l = await launched();
	for (const id of ["app", "domain"]) await applyIt(l, l.changes[id]!, T1);
	ok(await l.p.advance({ plan: l.id, at: T1 }));
	// The venture's last sale opens the policy's 120-day dispute window.
	const connector = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector, l.business]);
	await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, 'evt_1', $2, $3, 'charge.succeeded', 'ch_1', 4900, $4)", [connector, l.entity, l.business, T1]);
	const window = 120 * 24;
	assert.equal(reason(await l.p.startTeardown({ plan: l.id, by: l.role.gm, task: l.task, at: T1 })), "not_winding_down");
	await windDown(l);
	assert.equal(reason(await l.p.startTeardown({ plan: l.id, by: l.role.platform_lead, task: l.task, at: T1 })), "not_accountable");
	assert.equal(reason(await l.p.startTeardown({ plan: newId("provisioning_plan") as ProvisioningPlanId, by: l.role.gm, task: l.task, at: T1 })), "unknown_plan");
	const state = async (id: string) => (await s.admin.query("select teardown, removal_plan from provisioning_step where plan = $1 and step = $2", [l.id, id])).rows[0] as { teardown: string; removal_plan: ChangePlanId | null };
	assert.deepEqual(await l.p.carryTeardowns({ at: hoursAfter(T1, 1) }), []);
	assert.equal((await state("app")).teardown, "none", "nothing comes down before the GM starts it");

	const first = ok(await l.p.startTeardown({ plan: l.id, by: l.role.gm, task: l.task, at: hoursAfter(T1, 2) }));
	assert.deepEqual([first.app, first.domain, first.repo], ["started", "waiting", "none"]);
	const one = (await state("app")).removal_plan!;
	const row = (await s.admin.query("select body, requester from change_plan where id = $1", [one])).rows[0];
	const made = (await s.admin.query("select body from change_plan where id = $1", [l.changes.app])).rows[0].body;
	assert.deepEqual(row.body.resources, made.resources.map((r: object) => ({ ...r, change: "remove" })));
	assert.deepEqual([row.body.cost.terms.unit_cents, row.body.cost.priced_on, row.body.expires_at], [0, "2026-08-03", hoursAfter(T1, 2 + 14 * 24)]);

	// The board turns the removal down. control's minute leaves it, and the GM starts it again with a new plan.
	for (const by of [l.role.controller, l.role.independent_reviewer]) ok(await l.x.vote({ plan: one, by, ballot: { vote: "reject", checks: ["the app still serves its last page"] }, at: hoursAfter(T1, 3) }));
	assert.deepEqual(await l.p.carryTeardowns({ at: hoursAfter(T1, 3) }), []);
	assert.equal((await state("app")).removal_plan, one);
	ok(await l.p.startTeardown({ plan: l.id, by: l.role.gm, task: l.task, at: hoursAfter(T1, 4) }));
	const two = (await state("app")).removal_plan!;
	assert.notEqual(two, one);

	// The board and the spend approver approve it. control reserves it once both have, and only then.
	ok(await l.x.vote({ plan: two, by: l.role.controller, ballot: { vote: "approve" }, at: hoursAfter(T1, 5) }));
	assert.deepEqual(await l.x.reserveApproved({ at: hoursAfter(T1, 5) }), { reserved: [], refused: [] });
	ok(await l.x.vote({ plan: two, by: l.role.independent_reviewer, ballot: { vote: "approve" }, at: hoursAfter(T1, 5) }));
	const hop = (await s.admin.query("select h.approvers from approval_hop h join action_request q on q.id = h.action_request where q.action ->> 'plan' = $1 order by h.hop desc limit 1", [two])).rows[0];
	if (hop?.approvers.length) {
		assert.deepEqual(await l.x.reserveApproved({ at: hoursAfter(T1, 5) }), { reserved: [], refused: [] });
		ok(await l.x.decideSpend({ plan: two, approver: l.role[hop.approvers[0] as RoleTitle], outcome: approve(), at: hoursAfter(T1, 5) }));
	}
	assert.deepEqual(await l.x.reserveApproved({ at: hoursAfter(T1, 5) }), { reserved: [two], refused: [] });
	assert.deepEqual(await l.x.reserveApproved({ at: hoursAfter(T1, 5) }), { reserved: [], refused: [] });
	await applyIt(l, two, hoursAfter(T1, 6));

	// control's minute sees it applied and goes on to what the app needed, and to the domain once the window ends.
	assert.deepEqual(await l.p.carryTeardowns({ at: hoursAfter(T1, 7) }), []);
	assert.deepEqual([(await state("app")).teardown, (await state("repo")).teardown, (await state("domain")).teardown], ["done", "started", "waiting"]);
	assert.deepEqual(await l.p.carryTeardowns({ at: hoursAfter(T1, window - 1) }), []);
	assert.equal((await state("domain")).teardown, "waiting");
	// A teardown whose start names no task, as one cut off between its two writes, waits for its GM to start it again.
	await s.admin.query("update provisioning_plan set teardown_task = null where id = $1", [l.id]);
	assert.deepEqual(await l.p.carryTeardowns({ at: hoursAfter(T1, window) }), []);
	assert.equal((await state("domain")).teardown, "waiting", "control's minute starts no teardown itself");
	await s.admin.query("update provisioning_plan set teardown_task = $2 where id = $1", [l.id, l.task]);
	assert.deepEqual(await l.p.carryTeardowns({ at: hoursAfter(T1, window) }), []);
	assert.equal((await state("domain")).teardown, "started");
});

const step = (p: { steps: Record<string, unknown>[] }, id: string) => p.steps.find((x) => x.id === id)!;
const months = async (sub: SubscriptionId) => (await s.admin.query("select month, state from reservation where subscription = $1 order by month", [sub])).rows.map((r) => `${r.month}:${r.state}`);
const subRow = async (sub: SubscriptionId) => (await s.admin.query("select state, to_char(renews_on, 'YYYY-MM-DD') as renews_on, to_char(ends_on, 'YYYY-MM-DD') as ends_on from subscription where id = $1", [sub])).rows[0];
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
// The bank feed synced at `at`, so treasury reserves then.
const freshFeed = async (l: Pick<W, "entity">, at: Instant) => assert.equal((await treasury(s.control, l.entity).post({ type: "feed.synced", id: `feed/${at}` as never, at })).kind, "applied");
// The months treasury rejected for a subscription, with the reason.
const rejected = async (l: L, sub: SubscriptionId) =>
	(await s.admin.query("select payload -> 'fields' ->> 'month' as month, payload ->> 'reason' as reason from event where entity = $1 and type = 'treasury.rejected' and payload -> 'fields' ->> 'subscription' = $2 order by seq", [l.entity, sub])).rows.map((r) => `${r.month}:${r.reason}`);
const ctxOf = async (l: L) => ({ entity: l.entity, policyVersion: (await s.admin.query("select id from policy_version where entity = $1", [l.entity])).rows[0].id, role: l.role.controller });
// One bank statement of `lines`, exported at `exportedAt`.
async function statement(l: L, lines: { key: string; postedOn: string; amount: number; description: string }[], exportedAt: string) {
	const db = await s.control.connect();
	try {
		const parsed = lines.map((x) => ({ ...x, key: createHash("sha256").update(x.key).digest("hex") as LineKey }));
		return await importStatement(db, (await ctxOf(l)) as never, parsed as never, exportedAt as Instant, { owner: l.role.controller, deadline: "2026-12-20" } as never);
	} finally {
		db.release();
	}
}

test("Unit: a cancellation after the vendor's notice deadline ends at the next term's end, and treasury keeps that term reserved", async () => {
	const l = await launched((p) => {
		for (const id of ["app", "dns"]) step(p, id).notice_days = 10;
		step(p, "domain").notice_days = 30;
	});
	const [app, dns, domain] = [await subOf(l, "app"), await subOf(l, "dns"), await subOf(l, "domain")];
	// The app and DNS renew on 3 September with 10 days' notice: the deadline is 24 August. A cancellation that day saves
	// the next term; one a day later does not, so the vendor bills 3 September and the term ends on 3 October.
	// DNS is the Platform lead's. Company roles name no entity, so the plan took the first in this shared database.
	const lead = (await s.admin.query("select owner_role from subscription where id = $1", [dns])).rows[0].owner_role;
	ok(await l.p.cancel({ subscription: dns, by: lead, at: dayAt("2026-08-24") }));
	ok(await l.p.cancel({ subscription: app, by: l.role.gm, at: dayAt("2026-08-25") }));
	assert.deepEqual(await subRow(dns), { state: "cancelled", renews_on: "2026-09-03", ends_on: "2026-09-03" });
	assert.deepEqual(await subRow(app), { state: "cancelled", renews_on: "2026-09-03", ends_on: "2026-10-03" });
	assert.deepEqual([await openMonths(dns), await openMonths(app)], [[1], [1, 2]]);
	// The domain's year renews on 3 August 2027 with 30 days' notice. Cancelled after its deadline, the next year is
	// owed, and treasury reserves all of it at once.
	await freshFeed(l, dayAt("2027-07-10"));
	ok(await l.p.cancel({ subscription: domain, by: l.role.gm, at: dayAt("2027-07-10") }));
	assert.deepEqual(await subRow(domain), { state: "cancelled", renews_on: "2027-08-03", ends_on: "2028-08-03" });
	assert.deepEqual(await openMonths(domain), range(1, 24));
});

test("Unit: the charge for a month that a late cancellation still owes settles, and nothing goes to suspense", async () => {
	const l = await launched((p) => void (step(p, "data_plan").notice_days = 10));
	const sub = await subOf(l, "data_plan");
	const charge = await cardLines(l);
	assert.deepEqual(await charge("august", "2026-08-04", "2026-08-05T00:00:00.000Z"), { matched: 1, suspense: 0, duplicates: 0 });
	// Cancelled on 30 August, after the deadline of 24 August: September's term is billed.
	ok(await l.p.cancel({ subscription: sub, by: l.role.gm, at: dayAt("2026-08-30") }));
	assert.deepEqual(await charge("september", "2026-09-04", "2026-09-05T00:00:00.000Z"), { matched: 1, suspense: 0, duplicates: 0 });
	assert.deepEqual(await months(sub), ["1:settled", "2:settled", "3:released", "4:released"]);
});

test("Unit: a renewal keeps the whole new term reserved, and a month treasury rejects is reserved on the next feed sync", async () => {
	const l = await launched((p) => void (step(p, "data_plan").min_term_months = 4), 4);
	const sub = await subOf(l, "data_plan");
	await use(l, sub, "2027-08-01");
	const charge = await cardLines(l);
	for (const [k, m] of [["aug", "08"], ["sep", "09"], ["oct", "10"], ["nov", "11"]] as const) assert.deepEqual(await charge(k, `2026-${m}-04`, `2026-${m}-05T00:00:00.000Z`), { matched: 1, suspense: 0, duplicates: 0 });
	assert.deepEqual(await openMonths(sub), [5, 6, 7]);
	assert.ok((await runReview(l, "2026-11-19")).renewal_due.includes(sub));
	// The GM renews on 20 November for four more months, to 3 April 2027. The feed is stale, so treasury rejects the
	// renewed term's month 8 (3 March), and records why.
	const before = await rejected(l, sub);
	ok(await l.p.decide({ subscription: sub, by: l.role.gm, decision: "renew", at: dayAt("2026-11-20") }));
	assert.deepEqual(await subRow(sub), { state: "active", renews_on: "2027-04-03", ends_on: null });
	assert.deepEqual((await rejected(l, sub)).slice(before.length), ["8:stale_feed"]);
	// The next import syncs the feed and reserves it.
	assert.deepEqual(await statement(l, [], "2026-11-21T00:00:00.000Z"), { matched: 0, suspense: 0, duplicates: 0 });
	assert.deepEqual(await openMonths(sub), [5, 6, 7, 8]);
});

test("Unit: a year renewed with nobody deciding has its whole next year reserved", async () => {
	const l = await launched();
	const domain = await subOf(l, "domain");
	for (const st of ["app", "dns", "data_plan", "domain"]) await use(l, await subOf(l, st), "2028-01-01");
	assert.ok((await runReview(l, "2027-07-20")).renewal_due.includes(domain));
	await freshFeed(l, dayAt("2027-08-03"));
	assert.ok((await runReview(l, "2027-08-03")).no_decision.includes(domain));
	assert.deepEqual(await subRow(domain), { state: "active", renews_on: "2028-08-03", ends_on: null });
	assert.deepEqual(await openMonths(domain), range(1, 24));
});

// One watchdog pass of accountability at `at`, in a transaction that holds the watchdog lock and the chain heads, as the
// loop's watch does.
async function watchPass(acc: ReturnType<typeof accountability>, entity: LegalEntityId, at: Instant) {
	const c = await s.control.connect();
	try {
		await c.query("begin");
		await c.query("select pg_advisory_xact_lock(hashtext('theoffice watchdog'), hashtext($1))", [entity]);
		await c.query("select lock_chain_heads()");
		await acc.pass(c, at);
		await c.query("commit");
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
}
const followups = async (entity: LegalEntityId) =>
	(await s.admin.query("select kind, source, item, acting_role, level, business, closed_at is not null as closed from followup where entity = $1 order by opened_at, id", [entity])).rows;

test("Unit: a renewal the deadline gave with nobody deciding opens one follow-up for the role above, which climbs until a decision clears it, and a note never answers the review", async () => {
	const l = await launched();
	const domain = await subOf(l, "domain");
	for (const st of ["app", "dns", "data_plan", "domain"]) await use(l, await subOf(l, st), "2028-01-01");
	const acc = accountability({ pool: s.control, entity: l.entity, roles: { ceo: l.role.ceo, owner: l.role.owner, leads: {} }, tz: "UTC", policy: operating.accountability, open_tasks_per_role: operating.loop.wip.open_tasks_per_role, tasks: l.tasks });
	assert.ok((await runReview(l, "2027-07-20")).renewal_due.includes(domain));
	// The procurement worker's note on the review is its input, never its answer: the check refuses it while the
	// subscription waits for its role's decision, so the task stays open for detection's task rules.
	const review = (await s.admin.query("select review_task from subscription where id = $1", [domain])).rows[0].review_task as TaskId;
	const note = JSON.stringify({ subscription: domain, recommendation: "renew", reason: "The domain carries the venture's site and mail." });
	const run = newId("agent_run");
	await s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [run, review, l.worker, l.entity]);
	await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'subscription.review', $3, $4)", [run, review, note, createHash("sha256").update(note).digest("hex")]);
	const judged = await l.tasks.judgeRun(run);
	assert.ok(judged.ok && judged.verdict.via === "check" && !judged.verdict.accepted, JSON.stringify(judged));
	assert.equal(await taskState(domain, "review_task"), "open");
	// Nobody decides by the notice deadline: the domain renews, and the deadline's decision closes the review.
	await freshFeed(l, dayAt("2027-08-03"));
	assert.ok((await runReview(l, "2027-08-03")).no_decision.includes(domain));
	assert.equal(await taskState(domain, "review_task"), "cancelled");
	// One follow-up for the GM's role above, the CEO with no director, and none for the cancellations the deadline gave.
	await watchPass(acc, l.entity, hoursAfter(dayAt("2027-08-03"), 2));
	const opened = { kind: "undecided_renewal", source: "subscription", item: domain, acting_role: l.role.ceo, level: 0, business: l.business, closed: false };
	assert.deepEqual(await followups(l.entity), [opened]);
	await watchPass(acc, l.entity, hoursAfter(dayAt("2027-08-03"), 3));
	assert.deepEqual(await followups(l.entity), [opened]);
	// Nobody acts by its due time, so it climbs to the owner, whose batch gets it.
	await watchPass(acc, l.entity, hoursAfter(dayAt("2027-08-03"), 51));
	assert.deepEqual(await followups(l.entity), [{ ...opened, acting_role: l.role.owner, level: 1 }]);
	// A stranger cannot decide it; the GM keeps the renewal, which reserves nothing more.
	assert.equal(reason(await l.p.decide({ subscription: domain, by: l.role.platform_lead, decision: "renew", at: dayAt("2027-08-06") })), "not_accountable");
	ok(await l.p.decide({ subscription: domain, by: l.role.gm, decision: "renew", at: dayAt("2027-08-06") }));
	assert.deepEqual(await subRow(domain), { state: "active", renews_on: "2028-08-03", ends_on: null });
	assert.deepEqual(await openMonths(domain), range(1, 24));
	assert.equal(reason(await l.p.decide({ subscription: domain, by: l.role.gm, decision: "renew", at: dayAt("2027-08-07") })), "wrong_state");
	// The condition cleared, but a follow-up closes only through a typed action: the holder records one, and the next
	// pass closes it. No second one opens.
	await watchPass(acc, l.entity, hoursAfter(dayAt("2027-08-06"), 1));
	assert.equal((await followups(l.entity))[0].closed, false);
	const acted = await acc.act({ followup: (await s.admin.query("select id from followup where item = $1", [domain])).rows[0].id, by: l.role.owner, action: { action: "unblock", input: "the GM's renewal decision", note: "The GM kept the domain." }, at: hoursAfter(dayAt("2027-08-06"), 2) });
	assert.ok(acted.ok, JSON.stringify(acted));
	await watchPass(acc, l.entity, hoursAfter(dayAt("2027-08-06"), 3));
	await watchPass(acc, l.entity, hoursAfter(dayAt("2027-08-06"), 4));
	assert.deepEqual(await followups(l.entity), [{ ...opened, acting_role: l.role.owner, level: 1, closed: true }]);
});

test("Unit: after the deadline renewed it, the role above holding the follow-up may cancel the subscription, which ends at the renewed term's end", async () => {
	const l = await launched();
	const domain = await subOf(l, "domain");
	for (const st of ["app", "dns", "data_plan", "domain"]) await use(l, await subOf(l, st), "2028-01-01");
	const acc = accountability({ pool: s.control, entity: l.entity, roles: { ceo: l.role.ceo, owner: l.role.owner, leads: {} }, tz: "UTC", policy: operating.accountability, open_tasks_per_role: operating.loop.wip.open_tasks_per_role, tasks: l.tasks });
	assert.ok((await runReview(l, "2027-07-20")).renewal_due.includes(domain));
	await freshFeed(l, dayAt("2027-08-03"));
	assert.ok((await runReview(l, "2027-08-03")).no_decision.includes(domain));
	await watchPass(acc, l.entity, hoursAfter(dayAt("2027-08-03"), 2));
	ok(await l.p.cancel({ subscription: domain, by: l.role.ceo, at: dayAt("2027-08-04") }));
	assert.deepEqual(await subRow(domain), { state: "cancelled", renews_on: "2028-08-03", ends_on: "2028-08-03" });
	assert.deepEqual(await openMonths(domain), range(1, 24));
	const acted = await acc.act({ followup: (await s.admin.query("select id from followup where item = $1", [domain])).rows[0].id, by: l.role.ceo, action: { action: "unblock", input: "the cancellation", note: "Cancelled at the renewed term's end." }, at: dayAt("2027-08-04") });
	assert.ok(acted.ok, JSON.stringify(acted));
	await watchPass(acc, l.entity, hoursAfter(dayAt("2027-08-04"), 1));
	assert.deepEqual((await followups(l.entity)).map((f) => [f.item, f.closed]), [[domain, true]]);
});

test("Unit: the role above the follow-up's holder may decide and cancel the undecided renewal too, and nobody else may", async () => {
	const l = await launched();
	const domain = await subOf(l, "domain");
	for (const st of ["app", "dns", "data_plan", "domain"]) await use(l, await subOf(l, st), "2028-01-01");
	const acc = accountability({ pool: s.control, entity: l.entity, roles: { ceo: l.role.ceo, owner: l.role.owner, leads: {} }, tz: "UTC", policy: operating.accountability, open_tasks_per_role: operating.loop.wip.open_tasks_per_role, tasks: l.tasks });
	assert.ok((await runReview(l, "2027-07-20")).renewal_due.includes(domain));
	await freshFeed(l, dayAt("2027-08-03"));
	assert.ok((await runReview(l, "2027-08-03")).no_decision.includes(domain));
	await watchPass(acc, l.entity, hoursAfter(dayAt("2027-08-03"), 2));
	// The CEO holds the follow-up (the GM has no director), so the owner is the role above.
	assert.deepEqual((await followups(l.entity)).map((f) => [f.acting_role, f.closed]), [[l.role.ceo, false]]);
	assert.deepEqual(await l.p.decide({ subscription: domain, by: l.role.platform_lead, decision: "renew", at: dayAt("2027-08-04") }), { ok: false, reason: "not_accountable" });
	ok(await l.p.decide({ subscription: domain, by: l.role.owner, decision: "renew", at: dayAt("2027-08-04") }));
	assert.deepEqual(await subRow(domain), { state: "active", renews_on: "2028-08-03", ends_on: null });
	ok(await l.p.cancel({ subscription: domain, by: l.role.owner, at: dayAt("2027-08-05") }));
	assert.deepEqual(await subRow(domain), { state: "cancelled", renews_on: "2028-08-03", ends_on: "2028-08-03" });
});

test("Unit: clearing suspense reserves no month from a cancelled subscription's end on", async () => {
	const l = await launched((p) => void (step(p, "data_plan").min_term_months = 3), 3);
	const sub = await subOf(l, "data_plan");
	const charge = await cardLines(l);
	assert.deepEqual(await openMonths(sub), [1, 2, 3]);
	// An unknown debit opens suspense, so the August charge settles month 1 and treasury rejects month 4.
	assert.deepEqual(await statement(l, [{ key: "mystery", postedOn: "2026-08-04", amount: -1234, description: "MYSTERY SHOP 991" }], "2026-08-05T00:00:00.000Z"), { matched: 0, suspense: 1, duplicates: 0 });
	assert.deepEqual(await charge("august", "2026-08-04", "2026-08-06T00:00:00.000Z"), { matched: 1, suspense: 0, duplicates: 0 });
	assert.deepEqual(await rejected(l, sub), ["4:open_suspense", "4:open_suspense"]);
	// The GM cancels: the three-month term ends on 3 November, the day month 4 would start.
	ok(await l.p.cancel({ subscription: sub, by: l.role.gm, at: hoursAfter(dayAt("2026-08-06"), 1) }));
	assert.deepEqual(await subRow(sub), { state: "cancelled", renews_on: "2026-11-03", ends_on: "2026-11-03" });
	// The Controller clears the item on the day of the last import, while the feed is fresh. The retry reserves nothing.
	const db = await s.control.connect();
	try {
		const item = (await openSuspense(db, l.entity))[0]!.item;
		await clearSuspense(db, (await ctxOf(l)) as never, item as never, "5400" as never, "2026-08-06" as never);
	} finally {
		db.release();
	}
	assert.deepEqual(await months(sub), ["1:settled", "2:open", "3:open"]);
});

test("Unit: an idle cancel task the role closed opens again only after a fresh idle window", async () => {
	const l = await launched();
	const domain = await subOf(l, "domain");
	for (const st of ["app", "dns", "data_plan"]) await use(l, await subOf(l, st), "2027-09-01");
	assert.deepEqual((await runReview(l, "2026-09-02")).cancel, [domain]);
	// The role closes the task and keeps the domain. The review sees it closed on 3 September, which starts 30 new days.
	await s.admin.query("update task set state = 'cancelled' from subscription s where s.cancel_task = task.id and s.id = $1", [domain]);
	assert.deepEqual((await runReview(l, "2026-09-03")).cancel, []);
	assert.deepEqual((await runReview(l, "2026-10-02")).cancel, []);
	assert.deepEqual((await runReview(l, "2026-10-03")).cancel, [domain]);
	assert.equal(await taskState(domain, "cancel_task"), "open");
});

test("Unit: the default cancellation at the notice deadline closes the review task and the idle cancel task it answers", async () => {
	const l = await launched();
	const data = await subOf(l, "data_plan");
	for (const st of ["app", "dns", "domain"]) await use(l, await subOf(l, st), "2027-09-01");
	assert.ok((await runReview(l, "2026-08-20")).renewal_due.includes(data));
	assert.deepEqual((await runReview(l, "2026-09-02")).cancel, [data]);
	assert.ok((await runReview(l, "2026-09-03")).no_decision.includes(data));
	assert.deepEqual([(await subRow(data)).state, await taskState(data, "review_task"), await taskState(data, "cancel_task")], ["cancelled", "cancelled", "cancelled"]);
	const events = (await s.admin.query("select count(*)::int as n from event where entity = $1 and type = 'task.cancelled' and payload ->> 'subscription' = $2", [l.entity, data])).rows[0].n;
	assert.equal(events, 2);
});

const countOf = async (sql: string, entity: LegalEntityId) => (await s.admin.query(sql, [entity])).rows[0].n as number;
const PLANS = "select count(*)::int as n from provisioning_plan where entity = $1";
const EXCEPTIONS = "select count(*)::int as n from owner_exception x join provisioning_step p on p.owner_exception = x.id join provisioning_plan q on q.id = p.plan where q.entity = $1";

test("Unit: only the venture's GM accepts its plan, and the Platform lead a company plan; a retry returns the stored plan and opens no second batch", async () => {
	const w = await world();
	// QA, an id that names no role, and the Platform lead cannot accept the venture's plan, nor the GM the company's.
	assert.equal(reason(await w.p.accept({ by: w.role.qa, plan: w.plan, at: T1 })), "not_accountable");
	assert.equal(reason(await w.p.accept({ by: newId("role") as RoleId, plan: w.plan, at: T1 })), "not_accountable");
	assert.equal(reason(await w.p.accept({ by: w.role.platform_lead, plan: w.plan, at: T1 })), "not_accountable");
	assert.equal(reason(await w.p.accept({ by: w.role.gm, plan: gitlab, at: T1 })), "not_accountable");
	assert.deepEqual([await countOf(PLANS, w.entity), await countOf(EXCEPTIONS, w.entity)], [0, 0]);
	const first = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	// A retry of the same plan returns the stored one: one plan, and its two owner exceptions once.
	assert.deepEqual(ok(await w.p.accept({ by: w.role.gm, plan: structuredClone(w.plan), at: hoursAfter(T1, 1) })), first);
	assert.deepEqual([await countOf(PLANS, w.entity), await countOf(EXCEPTIONS, w.entity)], [1, 2]);
	// Another plan under the same label is refused.
	const other = structuredClone(w.plan);
	step(other, "app").title = "another app";
	assert.equal(reason(await w.p.accept({ by: w.role.gm, plan: other, at: T1 })), "label_taken");
	ok(await w.p.accept({ by: w.role.platform_lead, plan: gitlab, at: T1 }));
	assert.equal(await countOf(PLANS, w.entity), 2);
});

test("G-70: the GM's plan through the tool server's submit lands in the call's transaction, after its agent.tool_called row, or not at all, and needs no second connection", async () => {
	const w = await world();
	const [run, key] = [newId("agent_run"), "fixture-key-a"];
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{submit}')", [run, w.task, w.role.gm, w.entity, createHash("sha256").update(key).digest("hex")]);
	const call = { run, key, tool: "submit", input: { record: { kind: "provisioning.plan", plan: w.plan } } };
	const PLANNED = "select count(*)::int as n from event where entity = $1 and type = 'provisioning.planned'";
	const CALLS = "select count(*)::int as n from event where entity = $1 and type = 'agent.tool_called'";
	const counts = async () => [await countOf(PLANS, w.entity), await countOf(EXCEPTIONS, w.entity), await countOf(PLANNED, w.entity), await countOf(CALLS, w.entity)];
	// The plan is stored and its two owner exceptions open, and then the call's transaction fails to commit. A plan that
	// takes a second connection waits there on the chain heads the call holds.
	const two = stallPool(s, "office_control", 2);
	const failed = await two.race(toolServer({ pool: failingCommit(two.pool), authority: null, now: () => T1, provisioning: provisioning({ ...w.cfg, pool: two.pool }) }).call(call).catch((e: Error) => e));
	assert.notEqual(failed, "stalled", "the plan waited on a second connection for the chain heads its call held");
	assert.ok(failed instanceof Unrecorded, String(failed));
	await close(two.pool);
	assert.deepEqual(await counts(), [0, 0, 0, 0], "the plan committed without its call");
	// On a pool of one, the call reads and writes only on its own connection, and the plan lands with its row.
	const one = stallPool(s, "office_control", 1);
	const r = await one.race(toolServer({ pool: one.pool, authority: null, now: () => T1, provisioning: provisioning({ ...w.cfg, pool: one.pool }) }).call(call));
	assert.notEqual(r, "stalled", "the call waited for a second connection while its transaction held the chain heads");
	assert.equal((r as { ok: boolean }).ok, true, JSON.stringify(r));
	await close(one.pool);
	assert.deepEqual(await counts(), [1, 2, 1, 1]);
});

test("Unit: a step starts only by its accountable role, and only a subscription's accountable role reports its use or cancels it", async () => {
	const w = await world();
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	await projectMade(w, plan);
	// The app is the GM's and the runner the Platform lead's: nobody else starts either.
	assert.equal(reason(await w.p.startChange({ plan, step: "app", by: w.role.qa, body: w.body("app"), task: w.task, category: "pilot", at: T1 })), "not_accountable");
	assert.equal(reason(await w.p.startChange({ plan, step: "runner", by: w.role.gm, body: w.body("runner"), task: w.task, category: "pilot", at: T1 })), "not_accountable");
	// The data plan is the GM's purchase, once the owner's accounts are done.
	await s.admin.query("update owner_exception set cleared_at = $2 from provisioning_step p where p.owner_exception = owner_exception.id and p.plan = $1", [plan, hoursAfter(T1, 1)]);
	ok(await w.p.advance({ plan, at: T1 }));
	const req = ok(await w.a.submit({ requester: w.worker, task: w.task, draft: dataDraft(w, { plan, step: "data_plan" }), at: T1 }));
	assert.equal(reason(await w.p.startPurchase({ plan, step: "data_plan", by: w.role.qa, request: req.request, at: T1 })), "not_accountable");
	const st = await w.stateOf(plan);
	assert.deepEqual([st.app, st.runner, st.data_plan], ["pending", "pending", "pending"]);
	assert.equal((await s.admin.query("select count(*)::int as n from change_plan where entity = $1", [w.entity])).rows[0].n, 0);

	const l = await launched();
	const data = await subOf(l, "data_plan");
	assert.equal(reason(await l.p.used({ subscription: data, by: l.role.qa, on: "2026-08-20" })), "not_accountable");
	assert.equal(reason(await l.p.cancel({ subscription: data, by: l.role.qa, at: T1 })), "not_accountable");
	assert.equal(reason(await l.p.used({ subscription: newId("subscription") as SubscriptionId, by: l.role.gm, on: "2026-08-20" })), "unknown_subscription");
	ok(await l.p.used({ subscription: data, by: l.role.gm, on: "2026-08-20" }));
	assert.deepEqual([(await subRow(data)).state, (await s.admin.query("select to_char(last_used_on, 'YYYY-MM-DD') as d from subscription where id = $1", [data])).rows[0].d], ["active", "2026-08-20"]);
});

test("Unit: a subscription bought outside a plan is registered by the daily review with defaults, and gets its renewal review, its idle check, a decision and a cancellation", async () => {
	const w = await world();
	ok(await w.a.registerVendor({ vendor: "tool-x" as VendorKey, merchant: "Tool X", checkout_domain: "billing.tool-x.example", payment_ref: "card-on-file-1", at: T0 }));
	ok(await w.a.recordQuote({ vendor: "tool-x" as VendorKey, quoted_at: T0, period: "month", unit_cents: 1500, min_term_months: 1, source: "billing page" }));
	const terms = { period: "month", unit_cents: 1500, min_term_months: 1, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 };
	const draft = { kind: "purchase", entity: w.entity, business: w.business, vendor: "tool-x", account: "5400", category: "tools", ceilings: [], experiment: null, terms, expires_at: WEEK };
	const req = ok(await w.a.submit({ requester: w.worker, task: w.task, draft, at: T1 }));
	ok(await w.a.decide({ request: req.request, approver: w.role[req.approvers[0] as RoleTitle], outcome: approve(), at: T1 }));
	ok(await w.a.reserve({ request: req.request, at: T1 }));
	const sub = (await s.admin.query("select subscription from reservation where action_request = $1 and month = 1", [req.request])).rows[0].subscription as SubscriptionId;
	// A change plan outside any plan buys hosting.
	const change = ok(await w.x.submit({ requester: w.role.gm, task: w.task, plan: w.body("app"), category: "pilot", at: T1 }));
	await board2(w, change.plan, change.approvers);
	const hosting = (await s.admin.query("select r.subscription, r.action_request from reservation r join action_request q on q.id = r.action_request where q.action ->> 'plan' = $1 and r.month = 1", [change.plan])).rows[0];
	// Treasury made the records; nothing has registered them yet.
	assert.equal(reason(await w.p.cancel({ subscription: sub, by: w.worker, at: T1 })), "unknown_subscription");
	// The next daily review registers them, with their terms anchored at their first month, 3 August.
	assert.deepEqual(sorted((await runReview(w, "2026-08-04")).registered), sorted([sub, hosting.subscription]));
	const kept = (await s.admin.query("select vendor, plan_name, cancellation, data_classes, item_kind, on_no_decision, to_char(renews_on, 'YYYY-MM-DD') as renews_on from subscription where id = $1", [hosting.subscription])).rows[0];
	assert.deepEqual(kept, { vendor: "azure", plan_name: hosting.action_request, cancellation: "api", data_classes: ["business_internal"], item_kind: "hosting", on_no_decision: "renew", renews_on: "2026-09-03" });
	const row = (await s.admin.query(
		`select owner_role, vendor, plan_name, seats, unit_cents::int, billing_period, cancellation, notice_days, data_classes, terms_case, item_kind, on_no_decision, provisioning_plan, step,
		to_char(renews_on, 'YYYY-MM-DD') as renews_on, to_char(last_used_on, 'YYYY-MM-DD') as last_used_on from subscription where id = $1`,
		[sub],
	)).rows[0];
	assert.deepEqual(row, { owner_role: w.worker, vendor: "tool-x", plan_name: req.request, seats: 1, unit_cents: 1500, billing_period: "month", cancellation: "billing_page", notice_days: 0, data_classes: [], terms_case: null, item_kind: "tool", on_no_decision: "cancel", provisioning_plan: null, step: null, renews_on: "2026-09-03", last_used_on: "2026-08-04" });
	// The purchase's request carries no data classes and no terms case, so its registration opens one owner exception for
	// the license determination, in the owner's batch. The change plan carries its own data classes and opens none.
	const batch = async () => (await reads(s.control, w.entity).batch(dayAt("2026-08-05"))).filter((b) => b.businessName === "Digest").map((b) => b.act);
	const acts = await batch();
	assert.equal(acts.length, 1);
	assert.ok(acts[0]!.includes(sub) && acts[0]!.includes("tool-x") && !acts[0]!.includes(hosting.subscription));
	assert.deepEqual((await runReview(w, "2026-08-05")).registered, [], "registered once");
	assert.deepEqual(await batch(), acts);
	// Its renewal review opens for its role, which renews it.
	assert.ok((await runReview(w, "2026-08-20")).renewal_due.includes(sub));
	assert.equal(await taskState(sub, "review_task"), "open");
	ok(await w.p.decide({ subscription: sub, by: w.worker, decision: "renew", at: dayAt("2026-08-21") }));
	assert.deepEqual(await subRow(sub), { state: "active", renews_on: "2026-10-03", ends_on: null });
	// Unused for 30 days after it registered, it gets a cancel task, and its role cancels it. The hosting is in use.
	ok(await w.p.used({ subscription: hosting.subscription, by: w.role.gm, on: "2026-09-01" }));
	assert.deepEqual((await runReview(w, "2026-09-03")).cancel, [sub]);
	ok(await w.p.cancel({ subscription: sub, by: w.worker, at: dayAt("2026-09-04") }));
	assert.deepEqual([await subRow(sub), await taskState(sub, "cancel_task")], [{ state: "cancelled", renews_on: "2026-10-03", ends_on: "2026-10-03" }, "cancelled"]);
});

test("Unit: a decision counts through its notice deadline day, and nobody's decision applies on the day after it", async () => {
	const l = await launched((p) => {
		for (const id of ["app", "dns"]) step(p, id).notice_days = 10;
	});
	const [app, dns] = [await subOf(l, "app"), await subOf(l, "dns")];
	for (const st of ["app", "dns", "data_plan", "domain"]) await use(l, await subOf(l, st), "2027-09-01");
	// The app and DNS renew on 3 September with 10 days' notice: the deadline is 24 August, and the review task is due as it ends.
	assert.ok((await runReview(l, "2026-08-10")).renewal_due.includes(app));
	const t = (await s.admin.query("select t.deadline, t.input ->> 'deadline' as day from subscription s join task t on t.id = s.review_task where s.id = $1", [app])).rows[0];
	assert.deepEqual([t.deadline.toISOString(), t.day], ["2026-08-25T00:00:00.000Z", "2026-08-24"]);
	// The deadline day's review leaves both open, and the GM's cancellation late that day is in time.
	assert.deepEqual((await runReview(l, "2026-08-24")).no_decision, []);
	ok(await l.p.decide({ subscription: app, by: l.role.gm, decision: "cancel", at: hoursAfter(dayAt("2026-08-24"), 23) }));
	assert.deepEqual(await subRow(app), { state: "cancelled", renews_on: "2026-09-03", ends_on: "2026-09-03" });
	// Nobody decided DNS: the next day's review cancels it, given as the deadline day ended, so in time too.
	assert.deepEqual((await runReview(l, "2026-08-25")).no_decision, [dns]);
	assert.deepEqual(await subRow(dns), { state: "cancelled", renews_on: "2026-09-03", ends_on: "2026-09-03" });
});

test("Unit: the review records a task open the task path refused, and carries on with the next subscription", async () => {
	const l = await launched();
	const [app, dns, data] = [await subOf(l, "app"), await subOf(l, "dns"), await subOf(l, "data_plan")];
	for (const st of ["app", "dns", "data_plan", "domain"]) await use(l, await subOf(l, st), "2027-09-01");
	// The task path refuses the app's review task, as a cap or an unsynced registry would.
	const open: W["tasks"]["open"] = async (t, c) => ((t.input as { subscription: string }).subscription === app ? { ok: false, reason: "fixture_refused", message: "refused" } : l.tasks.open(t, c));
	const p = provisioning({ pool: s.control, entity: l.entity, tz: "UTC", infra: l.x, tasks: { open }, roles: { ceo: l.role.ceo, owner: l.role.owner, leads: {} }, limits, verify: async ({ provider }) => ({ verified: true, account: { provider, id: "acct-a" } }) });
	const out = await runReview({ entity: l.entity, p }, "2026-08-19");
	assert.deepEqual(out.refused, [{ subscription: app, task: "renewal", reason: "fixture_refused" }]);
	assert.deepEqual(sorted(out.renewal_due), sorted([dns, data]));
	assert.equal((await subRow(app)).state, "active");
	// The next day's review opens it.
	assert.deepEqual((await runReview(l, "2026-08-20")).renewal_due, [app]);
});

test("Teardown: an open owner exception is withdrawn, and a purchase whose request is undecided comes down once it is decided", async () => {
	const w = await world();
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	// The owner made the data provider's account, not the mailbox. The GM starts the data plan, and nobody decides it yet.
	await s.admin.query("update owner_exception set cleared_at = $2 from provisioning_step p where p.owner_exception = owner_exception.id and p.plan = $1 and p.step = 'data_account'", [plan, hoursAfter(T1, 1)]);
	ok(await w.p.advance({ plan, at: T1 }));
	const req = ok(await w.a.submit({ requester: w.worker, task: w.task, draft: dataDraft(w, { plan, step: "data_plan" }), at: T1 }));
	ok(await w.p.startPurchase({ plan, step: "data_plan", by: w.role.gm, request: req.request, at: T1 }));
	const mailbox = (await s.admin.query("select owner_exception from provisioning_step where plan = $1 and step = 'mailbox'", [plan])).rows[0].owner_exception;
	// The owner's batch, without the company plans' exceptions other fixtures left, which have no entity.
	const batch = async () => (await reads(s.control, w.entity).batch(T1)).filter((b) => b.businessName === "Digest").map((b) => b.exception);
	assert.deepEqual(await batch(), [mailbox]);
	await windDown(w);
	const run = (at: Instant) => w.p.teardown({ plan, by: w.role.gm, task: w.task, category: "pilot", disputeWindowEnds: T1, removal: (step) => w.body(step, "remove"), at });
	const first = ok(await run(hoursAfter(T1, 2)));
	// The mailbox exception leaves the owner's batch, withdrawn, and its step created nothing. The data plan waits for its
	// request, and the data account waits for the data plan.
	assert.deepEqual(await batch(), []);
	const withdrawn = (await s.admin.query("select payload from event where entity = $1 and type = 'owner.exception_cleared'", [w.entity])).rows.map((r) => r.payload);
	assert.deepEqual(withdrawn, [{ owner_exception: mailbox, withdrawn: true, plan, step: "mailbox" }]);
	assert.deepEqual([first.mailbox, first.data_plan, first.data_account], ["done", "none", "none"]);
	assert.deepEqual((await w.stateOf(plan)).mailbox, "failed");
	assert.equal((await s.admin.query("select state from provisioning_plan where id = $1", [plan])).rows[0].state, "tearing_down");
	// The request is approved and treasury reserves it. The next run registers the subscription, cancels it, and the
	// data plan and then the data account come down.
	ok(await w.a.decide({ request: req.request, approver: w.role[req.approvers[0] as RoleTitle], outcome: approve(), at: hoursAfter(T1, 3) }));
	ok(await w.a.reserve({ request: req.request, at: hoursAfter(T1, 3) }));
	// Before control's minute looks at the purchase, it may still be made, so its step waits.
	assert.equal(ok(await run(hoursAfter(T1, 3))).data_plan, "none");
	// L163: the plan is coming down, so the owner is not asked to buy it.
	assert.equal(reason(await w.a.askOwner({ request: req.request as ActionRequestId, at: hoursAfter(T1, 3) })), "approval_expired");
	assert.deepEqual(await batch(), []);
	const second = ok(await run(hoursAfter(T1, 4)));
	assert.deepEqual([second.data_plan, second.data_account], ["done", "started"]);
	const sub = (await s.admin.query("select subscription from provisioning_step where plan = $1 and step = 'data_plan'", [plan])).rows[0].subscription as SubscriptionId;
	assert.equal((await subRow(sub)).state, "cancelled");
	// No owner exception opens again while the plan tears down.
	ok(await w.p.advance({ plan, at: hoursAfter(T1, 5) }));
	assert.equal(await countOf(EXCEPTIONS, w.entity), 2);
	// Nobody bought it, so the owner is not asked to cancel it either, and the review frees its month.
	assert.deepEqual(await batch(), []);
	assert.deepEqual((await w.p.review({ at: hoursAfter(T1, 6) })).ended, [sub]);
	assert.deepEqual(await openMonths(sub), []);
});

test("L50: a one-off purchase step whose request the executor ends with no effect fails once control's tick moves the request to failed", async () => {
	const w = await world();
	const step = w.plan.steps.find((x: { id: string }) => x.id === "data_plan")!;
	Object.assign(step, { setup_cents: 2900, monthly_cents: 0, min_term_months: 0 });
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	await s.admin.query("update owner_exception set cleared_at = $2 from provisioning_step p where p.owner_exception = owner_exception.id and p.plan = $1 and p.step = 'data_account'", [plan, hoursAfter(T1, 1)]);
	ok(await w.p.advance({ plan, at: T1 }));
	const T2 = hoursAfter(T1, 2);
	ok(await w.a.recordQuote({ vendor: "data-api" as VendorKey, quoted_at: hoursAfter(T1, 1), period: "once", unit_cents: 0, min_term_months: 0, source: "billing page" }));
	const draft = { ...dataDraft(w, { plan, step: "data_plan" }), terms: { period: "once", unit_cents: 0, min_term_months: 0, fees_cents: 2900, tax_cents: 0, usage_cap_cents: 0 } };
	const req = ok(await w.a.submit({ requester: w.worker, task: w.task, draft, at: T2 }));
	ok(await w.p.startPurchase({ plan, step: "data_plan", by: w.role.gm, request: req.request, at: T2 }));
	ok(await w.a.decide({ request: req.request, approver: w.role[req.approvers[0] as RoleTitle], outcome: approve(), at: T2 }));
	ok(await w.a.reserve({ request: req.request, at: T2 }));
	const cap = ok(await w.a.issue({ request: req.request as ActionRequestId, at: T2 }));
	// A one-off purchase registers no subscription, so its step waits on the request.
	ok(await w.p.advance({ plan, at: T2 }));
	assert.equal((await w.stateOf(plan)).data_plan, "started");
	// The executor's claim, then its outcome, as office_executor writes them: the vendor refused the purchase, so nothing
	// was bought.
	const u = new URL(s.url);
	u.username = "office_executor";
	const executor = new pg.Pool({ connectionString: u.toString(), max: 1 });
	try {
		const policy = "(select id from policy_version where entity = $2 order by version desc limit 1)";
		await executor.query(`select append_event($1, 'provider.called', $2, $3, ${policy}, $4)`, [newId("event"), w.entity, w.business, { action_request: req.request, capability: cap.capability }]);
		await executor.query("update capability set claimed_at = now() where id = $1", [cap.capability]);
		await executor.query(`select append_event($1, 'action.executed', $2, $3, ${policy}, $4)`, [newId("event"), w.entity, w.business, { action_request: req.request, capability: cap.capability, receipt: newId("receipt"), trigger: "no_effect_confirmed" }]);
	} finally {
		await close(executor);
	}
	await w.a.advance(hoursAfter(T1, 3));
	assert.equal((await s.admin.query("select state from action_request where id = $1", [req.request])).rows[0].state, "failed");
	// control's minute runs connectors, which advances the plan (L131).
	await w.p.connectors({ at: hoursAfter(T1, 3) });
	assert.equal((await w.stateOf(plan)).data_plan, "failed");
	const failed = (await s.admin.query("select payload ->> 'reason' as reason from event where type = 'provisioning.step_failed' and payload ->> 'plan' = $1 and payload ->> 'step' = 'data_plan'", [plan])).rows.map((r) => r.reason);
	assert.deepEqual(failed, [`purchase request ${req.request} is failed`]);
});

test("L163, R4a gap 4: a recurring purchase the owner does not make fails its step, and the review ends its subscription and releases its months", async () => {
	const l = await launched(undefined, 1, false);
	const sub = await subOf(l, "data_plan");
	assert.equal((await l.stateOf(l.id)).data_plan, "started");
	assert.equal((await subRow(sub)).state, "active");
	// While the owner may still buy it, the review leaves the subscription alone.
	assert.deepEqual((await l.p.review({ at: hoursAfter(T1, 1) })).ended, []);
	await ownerBuys(l, l.request, hoursAfter(T1, 2), { outcome: "not_done", reason: "The plan costs $39 now" });
	assert.equal((await s.admin.query("select state from action_request where id = $1", [l.request])).rows[0].state, "failed");
	ok(await l.p.advance({ plan: l.id, at: hoursAfter(T1, 3) }));
	assert.equal((await l.stateOf(l.id)).data_plan, "failed");
	assert.deepEqual((await l.p.review({ at: hoursAfter(T1, 4) })).ended, [sub]);
	assert.equal((await subRow(sub)).state, "ended");
	assert.equal((await s.admin.query("select count(*)::int as n from reservation where subscription = $1 and state = 'open'", [sub])).rows[0].n, 0);
	const ended = (await s.admin.query("select payload ->> 'request' as request, payload ->> 'reason' as reason from event where type = 'subscription.ended' and payload ->> 'subscription' = $1", [sub])).rows;
	assert.deepEqual(ended, [{ request: l.request, reason: `purchase request ${l.request} is failed` }]);
	// A second review ends nothing more.
	assert.deepEqual((await l.p.review({ at: hoursAfter(T1, 5) })).ended, []);
});

const CANCELS = "select x.act, x.deadline, x.cleared_at, e.payload ->> 'page' as page from event e join owner_exception x on x.id = e.payload ->> 'owner_exception' where e.type = 'owner.exception_opened' and e.payload ->> 'cancels' = $1";
test("L163: a role's cancellation asks the owner, once, to cancel at the vendor a subscription the owner bought, and never one a change plan made or nobody bought", async () => {
	const l = await launched();
	const [data, app] = [await subOf(l, "data_plan"), await subOf(l, "app")];
	// The change plan's request ran, as the owner's purchase did, so only its kind tells them apart.
	await s.admin.query("set session_replication_role = replica; update action_request q set state = 'succeeded' from reservation r where r.action_request = q.id and r.subscription = '" + app + "'; reset session_replication_role");
	ok(await l.p.cancel({ subscription: data, by: l.role.gm, at: T1 }));
	ok(await l.p.cancel({ subscription: app, by: await ownerRole(app), at: T1 }));
	const asked = (await s.admin.query(CANCELS, [data])).rows;
	assert.deepEqual(asked, [{ act: "Cancel the subscription at Example Data, $29.00 a month, on its billing page before 2026-09-03, when its next term would start", deadline: new Date("2026-09-02T00:00:00.000Z"), cleared_at: null, page: "https://billing.example-data.com/" }]);
	assert.deepEqual((await s.admin.query(CANCELS, [app])).rows, [], "the change plan's removal takes it away");
	assert.equal(reason(await l.p.cancel({ subscription: data, by: l.role.gm, at: T1 })), "wrong_state");
	assert.equal((await s.admin.query(CANCELS, [data])).rowCount, 1);
	const never = await launched(undefined, 1, false);
	const unbought = await subOf(never, "data_plan");
	const step = await askedToBuy(never, never.request, T1);
	ok(await never.p.cancel({ subscription: unbought, by: never.role.gm, at: T1 }));
	assert.deepEqual((await s.admin.query(CANCELS, [unbought])).rows, []);
	// Its open purchase is withdrawn, so the owner does not buy what a role no longer wants.
	assert.equal(reason(await never.a.askOwner({ request: never.request, at: T1 })), "approval_expired");
	assert.ok((await s.admin.query("select cleared_at from owner_exception where id = $1", [step])).rows[0].cleared_at);
});

test("Teardown: owner exceptions that were not ready when the venture wound down never open", async () => {
	const w = await world();
	for (const id of ["mailbox", "data_account"]) step(w.plan, id).needs = ["checkout"];
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	assert.equal(await countOf(EXCEPTIONS, w.entity), 0);
	// The checkout is configured, which readies both, but the venture winds down before the plan advances.
	ok(await w.p.configured({ plan, step: "checkout", by: w.role.gm, at: T1 }));
	await windDown(w);
	ok(await w.p.teardown({ plan, by: w.role.gm, task: w.task, category: "pilot", disputeWindowEnds: T1, removal: (st) => w.body(st, "remove"), at: hoursAfter(T1, 1) }));
	ok(await w.p.advance({ plan, at: hoursAfter(T1, 2) }));
	assert.equal(await countOf(EXCEPTIONS, w.entity), 0);
});

test("Unit: a decision cancels its claimed review task and waiting cancel task with an event each, and leaves a failed task alone", async () => {
	const l = await launched();
	const [app, data] = [await subOf(l, "app"), await subOf(l, "data_plan")];
	for (const st of ["app", "dns", "domain"]) await use(l, await subOf(l, st), "2027-09-01");
	await runReview(l, "2026-08-20");
	assert.deepEqual((await runReview(l, "2026-09-02")).cancel, [data]);
	// The idle check opened on the notice deadline itself, so its cancel task is due as that day ends, not a week later.
	const idle = (await s.admin.query("select t.input ->> 'deadline' as day, t.deadline from subscription s join task t on t.id = s.cancel_task where s.id = $1", [data])).rows[0];
	assert.deepEqual([idle.day, idle.deadline.toISOString()], ["2026-09-02", "2026-09-03T00:00:00.000Z"]);
	await s.admin.query("update task set state = 'claimed' from subscription s where s.review_task = task.id and s.id = $1", [data]);
	await s.admin.query("update task set state = 'waiting' from subscription s where s.cancel_task = task.id and s.id = $1", [data]);
	ok(await l.p.decide({ subscription: data, by: l.role.gm, decision: "cancel", at: dayAt("2026-09-02") }));
	assert.deepEqual([await taskState(data, "review_task"), await taskState(data, "cancel_task")], ["cancelled", "cancelled"]);
	const events = (await s.admin.query("select count(*)::int as n from event where entity = $1 and type = 'task.cancelled' and payload ->> 'subscription' = $2", [l.entity, data])).rows[0].n;
	assert.equal(events, 2);
	await s.admin.query("update task set state = 'failed' from subscription s where s.review_task = task.id and s.id = $1", [app]);
	ok(await l.p.decide({ subscription: app, by: l.role.gm, decision: "renew", at: dayAt("2026-09-02") }));
	assert.equal(await taskState(app, "review_task"), "failed");
});

test("Unit: the register's trigger refuses a move outside the lifecycle, and an ended subscription's open months are released", async () => {
	const l = await launched();
	const data = await subOf(l, "data_plan");
	for (const st of ["app", "dns", "domain"]) await use(l, await subOf(l, st), "2027-09-01");
	ok(await l.p.cancel({ subscription: data, by: l.role.gm, at: T1 }));
	await assert.rejects(s.control.query("update subscription set state = 'active', ends_on = null where id = $1", [data]), { code: "23514" });
	// Nobody charged August. The term ends on 3 September, and its last open month is released then.
	assert.deepEqual(await months(data), ["1:open", "2:released", "3:released"]);
	assert.deepEqual((await runReview(l, "2026-09-03")).ended, [data]);
	assert.deepEqual(await months(data), ["1:released", "2:released", "3:released"]);
	await assert.rejects(s.control.query("update subscription set state = 'active', ends_on = null where id = $1", [data]), { code: "23514" });
});

test("Unit: a charge for an ended subscription goes to suspense even while treasury still holds its month", async () => {
	const l = await launched();
	const sub = await subOf(l, "data_plan");
	const charge = await cardLines(l);
	assert.deepEqual(await charge("august", "2026-08-04", "2026-08-05T00:00:00.000Z"), { matched: 1, suspense: 0, duplicates: 0 });
	// The subscription ended and a crash left its months reserved.
	await s.admin.query("update subscription set state = 'cancelled', ends_on = renews_on where id = $1", [sub]);
	await s.admin.query("update subscription set state = 'ended' where id = $1", [sub]);
	assert.deepEqual(await openMonths(sub), [2, 3, 4]);
	assert.deepEqual(await charge("september", "2026-09-04", "2026-09-05T00:00:00.000Z"), { matched: 0, suspense: 1, duplicates: 0 });
});

test("Unit: a purchase step refuses another business's request, and a plan naming a role nobody holds is refused unknown_role", async () => {
	const w = await world();
	const nobody = structuredClone(w.plan);
	step(nobody, "checkout").owner_role = "compliance";
	assert.equal(reason(await w.p.accept({ by: w.role.gm, plan: nobody, at: T1 })), "unknown_role");
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	await s.admin.query("update owner_exception set cleared_at = $2 from provisioning_step p where p.owner_exception = owner_exception.id and p.plan = $1", [plan, hoursAfter(T1, 1)]);
	ok(await w.p.advance({ plan, at: T1 }));
	// The same terms, bought by the CEO for another venture of the entity.
	const other = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, w.entity]);
	const task = newId("task") as TaskId;
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, $2, task_type, $3, deadline from task where id = $4", [task, other, w.role.ceo, w.task]);
	const req = ok(await w.a.submit({ requester: w.role.ceo, task, draft: dataDraft({ entity: w.entity, business: other }, { plan, step: "data_plan" }), at: T1 }));
	assert.equal(reason(await w.p.startPurchase({ plan, step: "data_plan", by: w.role.gm, request: req.request, at: T1 })), "step_mismatch");
});

test("Unit: a purchase reserved before its plan step starts, with a daily review between, is registered from its step", async () => {
	const w = await world();
	Object.assign(step(w.plan, "data_plan"), { notice_days: 10, cancellation: "owner" });
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	await s.admin.query("update owner_exception set cleared_at = $2 from provisioning_step p where p.owner_exception = owner_exception.id and p.plan = $1", [plan, hoursAfter(T1, 1)]);
	ok(await w.p.advance({ plan, at: T1 }));
	// Procurement's request names the step it buys for, and treasury reserves it before the GM starts the step.
	const buy = async (provisioning?: { plan: ProvisioningPlanId; step: string }) => ok(await w.a.submit({ requester: w.worker, task: w.task, draft: dataDraft(w, provisioning), at: T1 }));
	const req = await buy({ plan, step: "data_plan" });
	ok(await w.a.decide({ request: req.request, approver: w.role[req.approvers[0] as RoleTitle], outcome: approve(), at: T1 }));
	ok(await w.a.reserve({ request: req.request, at: T1 }));
	const sub = (await s.admin.query("select subscription from reservation where action_request = $1 and month = 1", [req.request])).rows[0].subscription as SubscriptionId;
	// The daily review leaves it to its step, which is still pending.
	assert.deepEqual((await runReview(w, "2026-08-04")).registered, []);
	// Only a request that names this plan and step starts it.
	const at = hoursAfter(dayAt("2026-08-04"), 2);
	for (const other of [undefined, { plan, step: "checks" }, { plan: newId("provisioning_plan") as ProvisioningPlanId, step: "data_plan" }])
		assert.equal(reason(await w.p.startPurchase({ plan, step: "data_plan", by: w.role.gm, request: (await buy(other)).request, at })), "step_mismatch");
	ok(await w.p.startPurchase({ plan, step: "data_plan", by: w.role.gm, request: req.request, at }));
	ok(await w.p.advance({ plan, at }));
	assert.equal((await w.stateOf(plan)).data_plan, "started", "its money is held, and nobody bought it yet");
	await ownerBuys(w, req.request, at);
	ok(await w.p.advance({ plan, at }));
	const row = (await s.admin.query("select notice_days, cancellation, plan_name, provisioning_plan, step, item_kind, terms_case, owner_role from subscription where id = $1", [sub])).rows[0];
	assert.deepEqual(row, { notice_days: 10, cancellation: "owner", plan_name: step(w.plan, "data_plan").title, provisioning_plan: plan, step: "data_plan", item_kind: "license", terms_case: "case_data_terms", owner_role: w.role.gm });
	assert.equal((await w.stateOf(plan)).data_plan, "done");
	assert.deepEqual((await runReview(w, "2026-08-05")).registered, []);
});

test("Unit: a term runs from its first month's day however late its step registers, and a renewal reserves each month whose day falls before the new term's end", async () => {
	// A 10-month data plan, bought on 31 August and registered by the step's advance on 3 September.
	const w = await world(10);
	step(w.plan, "data_plan").min_term_months = 10;
	w.plan.stack_budget_cents += 2900 * 10;
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	await s.admin.query("update owner_exception set cleared_at = $2 from provisioning_step p where p.owner_exception = owner_exception.id and p.plan = $1", [plan, hoursAfter(T1, 1)]);
	ok(await w.p.advance({ plan, at: T1 }));
	const bought = "2026-08-31T10:00:00.000Z" as Instant;
	const expires = hoursAfter(bought, 24 * 7);
	await freshFeed(w, bought);
	const req = ok(await w.a.submit({ requester: w.worker, task: w.task, draft: { ...dataDraft(w, { plan, step: "data_plan" }, 10), expires_at: expires }, at: bought }));
	ok(await w.p.startPurchase({ plan, step: "data_plan", by: w.role.gm, request: req.request, at: bought }));
	ok(await w.a.decide({ request: req.request, approver: w.role[req.approvers[0] as RoleTitle], outcome: { outcome: "approved", expires_at: expires }, at: bought }));
	ok(await w.a.reserve({ request: req.request, at: bought }));
	ok(await w.p.advance({ plan, at: dayAt("2026-09-03") }));
	const sub = (await s.admin.query("select subscription from provisioning_step where plan = $1 and step = 'data_plan'", [plan])).rows[0].subscription as SubscriptionId;
	// Ten months from 31 August is 30 June 2027, that month's last day.
	assert.deepEqual([await subRow(sub), await openMonths(sub)], [{ state: "active", renews_on: "2027-06-30", ends_on: null }, range(1, 10)]);
	// The GM renews it. The next term ends on 30 April 2028, and month 20, due on 31 March 2028, falls inside it.
	assert.ok((await runReview(w, "2027-06-15")).renewal_due.includes(sub));
	await freshFeed(w, dayAt("2027-06-16"));
	ok(await w.p.decide({ subscription: sub, by: w.role.gm, decision: "renew", at: dayAt("2027-06-16") }));
	assert.deepEqual([await subRow(sub), await openMonths(sub)], [{ state: "active", renews_on: "2028-04-30", ends_on: null }, range(1, 20)]);
});

const ownerRole = async (sub: SubscriptionId) => (await s.admin.query("select owner_role from subscription where id = $1", [sub])).rows[0].owner_role as RoleId;
const rows = async (sub: SubscriptionId) => (await s.admin.query("select count(*)::int as n, count(distinct month)::int as d from reservation where subscription = $1", [sub])).rows[0];

test("Unit: a 12-month term holds months 1 to 12, a renewal that crashes reserves nothing, and each renewal reserves the next 12 months once", async () => {
	const l = await launched();
	const domain = await subOf(l, "domain");
	for (const st of ["app", "dns", "data_plan", "domain"]) await use(l, await subOf(l, st), "2031-01-01");
	assert.deepEqual([await subRow(domain), await openMonths(domain)], [{ state: "active", renews_on: "2027-08-03", ends_on: null }, range(1, 12)]);
	assert.ok((await runReview(l, "2027-07-19")).renewal_due.includes(domain));
	await freshFeed(l, dayAt("2027-07-20"));
	// A crash inside the decision's transaction, after its reservations: closing the review task fails.
	const task = (await s.admin.query("select review_task from subscription where id = $1", [domain])).rows[0].review_task;
	await s.admin.query(`create function crash_review() returns trigger language plpgsql as $$ begin if new.id = '${task}' then raise exception 'crash'; end if; return new; end $$`);
	await s.admin.query("create trigger crash_review before update on task for each row execute function crash_review()");
	await assert.rejects(l.p.decide({ subscription: domain, by: l.role.gm, decision: "renew", at: dayAt("2027-07-20") }), /crash/);
	await s.admin.query("drop trigger crash_review on task");
	await s.admin.query("drop function crash_review()");
	assert.deepEqual([(await subRow(domain)).state, await rows(domain)], ["renewal_due", { n: 12, d: 12 }]);
	ok(await l.p.decide({ subscription: domain, by: l.role.gm, decision: "renew", at: dayAt("2027-07-20") }));
	assert.deepEqual([await subRow(domain), await openMonths(domain), await rows(domain)], [{ state: "active", renews_on: "2028-08-03", ends_on: null }, range(1, 24), { n: 24, d: 24 }]);
	await freshFeed(l, dayAt("2027-07-21"));
	await runReview(l, "2027-07-21");
	assert.deepEqual(await rows(domain), { n: 24, d: 24 });
	assert.ok((await runReview(l, "2028-07-19")).renewal_due.includes(domain));
	await freshFeed(l, dayAt("2028-07-20"));
	ok(await l.p.decide({ subscription: domain, by: l.role.gm, decision: "renew", at: dayAt("2028-07-20") }));
	assert.deepEqual([await subRow(domain), await openMonths(domain), await rows(domain)], [{ state: "active", renews_on: "2029-08-03", ends_on: null }, range(1, 36), { n: 36, d: 36 }]);
});

test("Unit: a one-month term renewed by its role keeps the horizon reserved, and a charge after it reserves the next month", async () => {
	const l = await launched();
	const data = await subOf(l, "data_plan");
	for (const st of ["app", "dns", "data_plan", "domain"]) await use(l, await subOf(l, st), "2031-01-01");
	assert.deepEqual(await openMonths(data), [1, 2, 3]);
	assert.ok((await runReview(l, "2026-08-19")).renewal_due.includes(data));
	ok(await l.p.decide({ subscription: data, by: l.role.gm, decision: "renew", at: dayAt("2026-08-20") }));
	assert.deepEqual([await subRow(data), await openMonths(data), await rows(data)], [{ state: "active", renews_on: "2026-10-03", ends_on: null }, [1, 2, 3], { n: 3, d: 3 }]);
	const charge = await cardLines(l);
	await charge("august", "2026-08-04", "2026-08-20T12:00:00.000Z");
	assert.deepEqual([await openMonths(data), await rows(data)], [[2, 3, 4], { n: 4, d: 4 }]);
});

test("Unit: in the control plane's time zone, a decision late on the deadline day is in time, one after its midnight is late, and the review task is due at local midnight", async () => {
	const l = await launched((p) => {
		for (const id of ["app", "dns", "data_plan"]) step(p, id).notice_days = 10;
	});
	const [app, dns, data] = [await subOf(l, "app"), await subOf(l, "dns"), await subOf(l, "data_plan")];
	for (const st of ["app", "dns", "data_plan", "domain"]) await use(l, await subOf(l, st), "2031-01-01");
	const la = provisioning({ pool: s.control, entity: l.entity, tz: "America/Los_Angeles", infra: l.x, tasks: l.tasks, roles: { ceo: l.role.ceo, owner: l.role.owner, leads: {} }, limits, verify: async ({ provider }) => ({ verified: true, account: { provider, id: "acct-a" } }) });
	// 10 August 12:00 UTC is 10 August in Los Angeles. The deadline is 24 August, and the task is due as that day ends there.
	assert.ok((await la.review({ at: "2026-08-10T12:00:00.000Z" as Instant })).renewal_due.includes(app));
	const t = (await s.admin.query("select t.deadline, t.input ->> 'deadline' as day from subscription s join task t on t.id = s.review_task where s.id = $1", [app])).rows[0];
	assert.deepEqual([t.deadline.toISOString(), t.day], ["2026-08-25T07:00:00.000Z", "2026-08-24"]);
	// 06:30 UTC on 25 August is 23:30 on 24 August in Los Angeles: in time. 07:30 UTC is 00:30 on 25 August there: late.
	ok(await la.decide({ subscription: app, by: l.role.gm, decision: "cancel", at: "2026-08-25T06:30:00.000Z" as Instant }));
	ok(await la.decide({ subscription: dns, by: await ownerRole(dns), decision: "cancel", at: "2026-08-25T07:30:00.000Z" as Instant }));
	// Nobody decided the data plan. The review at 01:00 on 25 August there gives the default as the 24th ended: in time.
	assert.deepEqual((await la.review({ at: "2026-08-25T08:00:00.000Z" as Instant })).no_decision, [data]);
	assert.deepEqual(await subRow(app), { state: "cancelled", renews_on: "2026-09-03", ends_on: "2026-09-03" });
	assert.deepEqual(await subRow(dns), { state: "cancelled", renews_on: "2026-09-03", ends_on: "2026-10-03" });
	assert.deepEqual(await subRow(data), { state: "cancelled", renews_on: "2026-09-03", ends_on: "2026-09-03" });
});

test("Unit: a review that runs two days after the deadline gives the default cancellation late, so the next term stays reserved", async () => {
	const l = await launched((p) => void (step(p, "data_plan").notice_days = 10));
	const data = await subOf(l, "data_plan");
	for (const st of ["app", "dns", "data_plan", "domain"]) await use(l, await subOf(l, st), "2031-01-01");
	assert.ok((await runReview(l, "2026-08-10")).renewal_due.includes(data));
	assert.ok((await runReview(l, "2026-08-27")).no_decision.includes(data));
	assert.deepEqual(await subRow(data), { state: "cancelled", renews_on: "2026-09-03", ends_on: "2026-10-03" });
});

test("Unit: a late cancellation's next-term months that a stale feed rejects are reserved on the next import's sync, and none past the end", async () => {
	// A 4-month data plan renews on 3 December with 10 days' notice: the deadline is 23 November. Imports are dated before
	// the database clock.
	const l = await launched((p) => Object.assign(step(p, "data_plan"), { notice_days: 10, min_term_months: 4 }), 4);
	const data = await subOf(l, "data_plan");
	const before = await rejected(l, data);
	ok(await l.p.cancel({ subscription: data, by: l.role.gm, at: dayAt("2026-11-25") }));
	assert.deepEqual(await subRow(data), { state: "cancelled", renews_on: "2026-12-03", ends_on: "2027-04-03" });
	assert.ok((await rejected(l, data)).length > before.length, "the stale feed rejects the next term's months");
	await statement(l, [], "2026-11-26T00:00:00.000Z");
	assert.deepEqual([await openMonths(data), await rows(data)], [range(1, 8), { n: 8, d: 8 }]);
	await statement(l, [], "2026-11-27T00:00:00.000Z");
	await runReview(l, "2026-11-27");
	assert.deepEqual(await rows(data), { n: 8, d: 8 });
});

test("Unit: another venture's GM cannot accept this venture's plan, the same label in another venture is its own plan, and a company plan's retry returns it", async () => {
	const w = await world();
	const other = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, w.entity]);
	const otherGm = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'gm')", [otherGm, other]);
	assert.equal(reason(await w.p.accept({ by: otherGm, plan: w.plan, at: T1 })), "not_accountable");
	const mine = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	const theirs = ok(await w.p.accept({ by: otherGm, plan: { ...structuredClone(w.plan), business: other }, at: T1 }));
	assert.notEqual(theirs.plan, mine.plan);
	const c1 = ok(await w.p.accept({ by: w.role.platform_lead, plan: gitlab, at: T1 }));
	const c2 = ok(await w.p.accept({ by: w.role.platform_lead, plan: structuredClone(gitlab), at: hoursAfter(T1, 2) }));
	assert.equal(c2.plan, c1.plan);
	assert.equal(await countOf(PLANS, w.entity), 3);
});

test("Unit: an off-plan subscription first reviewed on its renewal day renews on the next boundary, and a 3-month one on its term's", async () => {
	const w = await world();
	ok(await w.a.registerVendor({ vendor: "tool-y" as VendorKey, merchant: "Tool Y", checkout_domain: "billing.tool-y.example", payment_ref: "card-on-file-1", at: T0 }));
	const buy = async (minTerm: number) => {
		ok(await w.a.recordQuote({ vendor: "tool-y" as VendorKey, quoted_at: new Date(Date.parse(T0) + minTerm * 60_000).toISOString() as Instant, period: "month", unit_cents: 1000, min_term_months: minTerm, source: "billing page" }));
		const terms = { period: "month", unit_cents: 1000, min_term_months: minTerm, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 };
		const draft = { kind: "purchase", entity: w.entity, business: w.business, vendor: "tool-y", account: "5400", category: "tools", ceilings: [], experiment: null, terms, expires_at: WEEK };
		const req = ok(await w.a.submit({ requester: w.worker, task: w.task, draft, at: T1 }));
		ok(await w.a.decide({ request: req.request, approver: w.role[req.approvers[0] as RoleTitle], outcome: approve(), at: T1 }));
		ok(await w.a.reserve({ request: req.request, at: T1 }));
		return (await s.admin.query("select subscription from reservation where action_request = $1 and month = 1", [req.request])).rows[0].subscription as SubscriptionId;
	};
	const one = await buy(1);
	const three = await buy(3);
	// Both were bought on 3 August; the first review runs on 3 September, the one-month term's renewal day.
	assert.deepEqual(sorted((await runReview(w, "2026-09-03")).registered), sorted([one, three]));
	assert.deepEqual([(await subRow(one)).renews_on, (await subRow(three)).renews_on], ["2026-10-03", "2026-11-03"]);
});

test("Unit: a domain bought by a change plan outside any plan registers as a domain that renews", async () => {
	const w = await world();
	const change = ok(await w.x.submit({ requester: w.role.gm, task: w.task, plan: w.body("domain"), category: "pilot", at: T1 }));
	await board2(w, change.plan, change.approvers);
	const sub = (await s.admin.query("select r.subscription from reservation r join action_request q on q.id = r.action_request where q.action ->> 'plan' = $1 and r.month = 1", [change.plan])).rows[0].subscription as SubscriptionId;
	assert.deepEqual((await runReview(w, "2026-08-04")).registered, [sub]);
	const row = (await s.admin.query("select item_kind, on_no_decision, cancellation, to_char(renews_on, 'YYYY-MM-DD') as renews_on from subscription where id = $1", [sub])).rows[0];
	assert.deepEqual(row, { item_kind: "domain", on_no_decision: "renew", cancellation: "api", renews_on: "2027-08-03" });
});

test("Unit: a daily review between a started step's reservation and its advance leaves the subscription to its step", async () => {
	const w = await world();
	step(w.plan, "data_plan").notice_days = 10;
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	await s.admin.query("update owner_exception set cleared_at = $2 from provisioning_step p where p.owner_exception = owner_exception.id and p.plan = $1", [plan, hoursAfter(T1, 1)]);
	ok(await w.p.advance({ plan, at: T1 }));
	const req = ok(await w.a.submit({ requester: w.worker, task: w.task, draft: dataDraft(w, { plan, step: "data_plan" }), at: T1 }));
	ok(await w.p.startPurchase({ plan, step: "data_plan", by: w.role.gm, request: req.request, at: T1 }));
	ok(await w.a.decide({ request: req.request, approver: w.role[req.approvers[0] as RoleTitle], outcome: approve(), at: T1 }));
	ok(await w.a.reserve({ request: req.request, at: T1 }));
	assert.deepEqual((await runReview(w, "2026-08-04")).registered, []);
	ok(await w.p.advance({ plan, at: hoursAfter(dayAt("2026-08-04"), 2) }));
	const sub = (await s.admin.query("select subscription from reservation where action_request = $1 and month = 1", [req.request])).rows[0].subscription as SubscriptionId;
	const row = (await s.admin.query("select notice_days, step, provisioning_plan from subscription where id = $1", [sub])).rows[0];
	assert.deepEqual(row, { notice_days: 10, step: "data_plan", provisioning_plan: plan });
});

test("G-40 option (a): a venture's owner exception for a vendor its idea's latest pitch named carries the packet that pitch carried", async () => {
	const w = await world();
	// The data provider's packet names its draft manifest's provider, as a pitched packet does.
	(step(w.plan, "data_account").packet as { manifest?: object }).manifest = { provider: "data-api" };
	const { id: _, ...pitched } = step(w.plan, "data_account");
	// The venture's idea moved into Incubate on its latest pitch, whose packet for the data provider is the plan's step.
	// An earlier pitch carried another quote.
	const incubated = async (business: BusinessId) => {
		const idea = newId("idea");
		await s.admin.query("insert into idea (id, entity, card_key, facts, stage, filed_by, filed_at, business) values ($1, $2, $3, '{}', 'incubate', $4, $5, $6)", [idea, w.entity, `card ${idea}`, w.role.ceo, T0, business]);
		return (packet: object) =>
			s.admin.query("insert into pitch (entity, idea, name, stack_budget_cents, offer_kind, partners, filed_by, owner_minutes, packets, filed_at) values ($1, $2, 'Digest', 20000, 'digital', $3, $4, 10, $5, $6)", [w.entity, idea, ["data-api"], w.role.ceo, { "data-api": { ...pitched, packet } }, T0]);
	};
	const pitch = await incubated(w.business);
	await pitch({ ...(pitched.packet as object), quote_cents: 1 });
	await pitch(pitched.packet as object);
	// A plan whose step for that vendor carries another packet is refused by name and stores nothing.
	const other = structuredClone(w.plan);
	(step(other, "data_account").packet as { terms_case: string }).terms_case = "case_other_terms";
	assert.deepEqual(await w.p.accept({ by: w.role.gm, plan: other, at: T1 }), { ok: false, reason: "pitch_packet_mismatch", problems: [{ step: "data_account", code: "pitch_packet_mismatch" }] });
	// So is one that keeps the packet but changes the step's owner minutes and setup cost, which Incubate checked too.
	const minutes = structuredClone(w.plan);
	Object.assign(step(minutes, "data_account"), { owner_minutes: 30, setup_cents: 100 });
	assert.deepEqual(await w.p.accept({ by: w.role.gm, plan: minutes, at: T1 }), { ok: false, reason: "pitch_packet_mismatch", problems: [{ step: "data_account", code: "pitch_packet_mismatch" }] });
	// A step that renames the vendor but keeps the provider is still the pitched partner's.
	const renamed = structuredClone(w.plan);
	(step(renamed, "data_account").packet as { vendor: string }).vendor = "Example Data API, Inc.";
	assert.deepEqual(await w.p.accept({ by: w.role.gm, plan: renamed, at: T1 }), { ok: false, reason: "pitch_packet_mismatch", problems: [{ step: "data_account", code: "pitch_packet_mismatch" }] });
	// One that renames both is another vendor's, and still cites a terms review that allows its packet: an undecided case,
	// or another entity's, is refused by name.
	const elsewhere = (terms_case: string) => {
		const p = { ...structuredClone(w.plan), id: "digest-elsewhere" };
		Object.assign(step(p, "data_account").packet as object, { vendor: "Another data API", manifest: { provider: "data-api-b" }, terms_case });
		return w.p.accept({ by: w.role.gm, plan: p, at: T1 });
	};
	const refused = { ok: false, reason: "packet_terms_not_allowed", problems: [{ step: "data_account", code: "packet_terms_not_allowed" }] };
	assert.deepEqual(await elsewhere("case_never_decided"), refused);
	assert.deepEqual(await elsewhere(await w.terms(null)), refused);
	assert.deepEqual(await elsewhere(await (await world()).terms()), refused);
	assert.equal(await countOf(PLANS, w.entity), 0);
	ok(await elsewhere(await w.terms()));
	// Another venture's later pitch, with another quote for the vendor, does not govern this venture's plan, which carries
	// its own latest pitch's step.
	const another = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Another venture')", [another, w.entity]);
	await (await incubated(another))({ ...(pitched.packet as object), quote_cents: 2 });
	ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
});

test("G-40 option (a): every owner exception of a venture's plan cites a terms review that allows its packet, whether or not a pitch named it", async () => {
	const w = await world();
	// The venture came from no idea. The probe PP2: a step citing a case nobody decided.
	const undecided = structuredClone(w.plan);
	Object.assign(step(undecided, "data_account").packet as object, { vendor: "Example Data API, Inc.", terms_case: "case_never_decided" });
	assert.deepEqual(await w.p.accept({ by: w.role.gm, plan: undecided, at: T1 }), { ok: false, reason: "packet_terms_not_allowed", problems: [{ step: "data_account", code: "packet_terms_not_allowed" }] });
	// The mailbox's review allows it, so the first owner exception is not the only one checked.
	const mailbox = structuredClone(w.plan);
	(step(mailbox, "mailbox").packet as { terms_case: string }).terms_case = await w.terms(null);
	assert.deepEqual(await w.p.accept({ by: w.role.gm, plan: mailbox, at: T1 }), { ok: false, reason: "packet_terms_not_allowed", problems: [{ step: "mailbox", code: "packet_terms_not_allowed" }] });
	assert.equal(await countOf(PLANS, w.entity), 0);
	ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
});

type Step = Record<string, unknown> & { packet: Record<string, unknown> };
// A world whose venture's idea moved into Incubate on a pitch carrying `packets` by partner: by default the data
// provider's step, whose packet names its draft manifest's provider as a pitched packet does. `accept` sends the plan
// with an edit.
async function pitchedWorld(packets: (pitched: Step) => Record<string, Step> = (pitched) => ({ "data-api": pitched }), stackBudget = 20_000) {
	const w = await world();
	step(w.plan, "data_account").packet = { ...(step(w.plan, "data_account").packet as object), manifest: { provider: "data-api" } };
	const { id: _, ...pitched } = step(w.plan, "data_account") as Step;
	const idea = newId("idea");
	await s.admin.query("insert into idea (id, entity, card_key, facts, stage, filed_by, filed_at, business) values ($1, $2, $3, '{}', 'incubate', $4, $5, $6)", [idea, w.entity, `card ${idea}`, w.role.ceo, T0, w.business]);
	const packs = packets(pitched);
	await s.admin.query("insert into pitch (entity, idea, name, stack_budget_cents, offer_kind, partners, filed_by, owner_minutes, packets, filed_at) values ($1, $2, 'Digest', $7, 'digital', $3, $4, 10, $5, $6)", [w.entity, idea, Object.keys(packs), w.role.ceo, packs, T0, stackBudget]);
	const accept = (edit: (p: { steps: Record<string, unknown>[] }) => void) => {
		const p = structuredClone(w.plan);
		edit(p);
		return w.p.accept({ by: w.role.gm, plan: p, at: T1 });
	};
	return { ...w, accept };
}
const refusedAt = (step: string, code: string) => ({ ok: false, reason: code, problems: [{ step, code }] });

test("G-40 option (a): with two pitched steps from one vendor, an owner exception equal to a pitched step it matches is accepted, and one equal to neither is refused", async () => {
	// The vendor's second product, at its own provider. A step for it matches both pitched steps by the vendor's name.
	const title = "Account at the data provider's second product";
	const w = await pitchedWorld((pitched) => ({ "data-api": pitched, "data-api-b": { ...pitched, title, packet: { ...pitched.packet, manifest: { provider: "data-api-b" } } } }));
	const second = (provider: string) => (p: { steps: Record<string, unknown>[] }) => {
		const b = structuredClone(step(p, "data_account")) as Step;
		Object.assign(b, { id: "data_account_b", title });
		b.packet.manifest = { provider };
		p.steps.push(b);
	};
	// The second product's title with the first product's provider is equal to neither pitched step.
	assert.deepEqual(await w.accept(second("data-api")), refusedAt("data_account_b", "pitch_packet_mismatch"));
	ok(await w.accept(second("data-api-b")));
});

test("G-40 option (a): an owner exception that changes any field of the pitched step but its id and needs is refused, and one with other needs is accepted", async () => {
	const w = await pitchedWorld();
	const edits: [string, (d: Step) => void][] = [
		["title", (d) => (d.title = "Another account")],
		["creates", (d) => (d.creates = { kind: "account", name: "another account" })],
		["teardown", (d) => (d.teardown = "leave the account open")],
		["owner_role", (d) => (d.owner_role = "controller")],
		// It keeps the vendor's name and names another provider.
		["provider", (d) => (d.packet.manifest = { provider: "data-api-b" })],
	];
	for (const [field, edit] of edits) assert.deepEqual(await w.accept((p) => edit(step(p, "data_account") as Step)), refusedAt("data_account", "pitch_packet_mismatch"), field);
	ok(await w.accept((p) => (step(p, "data_account").needs = ["repo"])));
});

test("G-40 option (a): a venture's plan carries each pitched step once", async () => {
	const w = await pitchedWorld();
	// The same step again under another id would open a second owner exception for one account.
	assert.deepEqual(await w.accept((p) => p.steps.push({ ...structuredClone(step(p, "data_account")), id: "data_account_b" })), refusedAt("data_account_b", "pitched_step_repeated"));
	assert.equal(await countOf(PLANS, w.entity), 0);
});

test("G-40 x G-74: a venture's plan commits no more than its idea's latest pitch set aside for the stack", async () => {
	// The example plan commits $110.58 to the forecast horizon, within the $150 the plan itself declares.
	const over = await pitchedWorld(undefined, 11_057);
	assert.deepEqual(await over.accept(() => {}), { ok: false, reason: "over_pitch_stack_budget", problems: [{ step: null, code: "over_pitch_stack_budget" }] });
	assert.equal(await countOf(PLANS, over.entity), 0);
	const at = await pitchedWorld(undefined, 11_058);
	assert.equal(ok(await at.accept(() => {})).committed_cents, 11_058);
});

test("Unit: a retry of an accepted venture plan returns it after its terms case reopens, and a changed plan under its label is checked again", async () => {
	const w = await world();
	const first = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	await w.reopen((step(w.plan, "data_account").packet as { terms_case: string }).terms_case);
	// A crash between storing the plan and opening its owner exceptions is retried with the same plan, which passed the
	// G-40 checks when it was stored.
	assert.deepEqual(ok(await w.p.accept({ by: w.role.gm, plan: structuredClone(w.plan), at: T1 })), first);
	const changed = structuredClone(w.plan);
	step(changed, "app").title = "another app";
	assert.deepEqual(await w.p.accept({ by: w.role.gm, plan: changed, at: T1 }), refusedAt("data_account", "packet_terms_not_allowed"));
});

// accept reads the pitch, the stored plan and the terms reviews after it locks the chain heads. This holds that lock in
// a session of `by`, makes `change` there, sends the world's plan `n` times at once on a pool whose sessions give up on
// a lock after 10 s, and commits once every send waits for the lock.
async function whileLocked(w: W, n: number, by: pg.Pool, change: (held: pg.PoolClient) => Promise<unknown>) {
	const u = new URL(s.url);
	u.username = "office_control";
	const pool = new pg.Pool({ connectionString: u.toString(), max: 4 * n, options: "-c lock_timeout=10s" });
	const held = await by.connect();
	let open = true;
	try {
		await held.query("begin");
		await held.query("select lock_chain_heads()");
		await change(held);
		const accepted = Promise.all(Array.from({ length: n }, () => provisioning({ ...w.cfg, pool }).accept({ by: w.role.gm, plan: structuredClone(w.plan), at: T1 })));
		const waits = "select count(*)::int as n from pg_stat_activity where datname = current_database() and usename = 'office_control' and wait_event_type = 'Lock'";
		for (const until = Date.now() + 10_000; (await s.admin.query(waits)).rows[0].n < n; await new Promise((r) => setTimeout(r, 20))) if (Date.now() > until) assert.fail("accept never waited for the chain heads");
		await held.query("commit");
		open = false;
		return await accepted;
	} finally {
		if (open) await held.query("rollback");
		held.release();
		await close(pool);
	}
}

test("G-40 option (a): a terms case reopened while accept waits for the chain heads' lock refuses the plan", async () => {
	const w = await world();
	const [accepted] = await whileLocked(w, 1, s.control, (held) => reopenCase(held, w.caseCx, (step(w.plan, "data_account").packet as { terms_case: string }).terms_case, "the vendor changed its terms", T1));
	assert.deepEqual(accepted, refusedAt("data_account", "packet_terms_not_allowed"));
	assert.equal(await countOf(PLANS, w.entity), 0);
});

test("G-40 x G-74: a pitch recorded while accept waits for the chain heads' lock sets the stack budget the plan is held to", async () => {
	const w = await pitchedWorld();
	// The example plan commits $110.58 and the venture's first pitch set aside $200. Its later pitch sets aside $110.57.
	const later = "insert into pitch (entity, idea, name, stack_budget_cents, offer_kind, partners, filed_by, owner_minutes, packets, filed_at) select entity, idea, name, 11057, offer_kind, partners, filed_by, owner_minutes, packets, filed_at from pitch where idea = (select id from idea where business = $1)";
	const [accepted] = await whileLocked(w, 1, s.admin, (held) => held.query(later, [w.business]));
	assert.deepEqual(accepted, { ok: false, reason: "over_pitch_stack_budget", problems: [{ step: null, code: "over_pitch_stack_budget" }] });
	assert.equal(await countOf(PLANS, w.entity), 0);
});

test("Unit: one plan sent twice while another session holds the chain heads' lock is stored once, and both sends return it", async () => {
	const w = await world();
	const [first, second] = await whileLocked(w, 2, s.control, async () => {});
	assert.deepEqual(ok(second!), ok(first!));
	assert.equal(await countOf(PLANS, w.entity), 1);
});

// The launch plan's hosting, runner and partner steps, each naming the connector it makes (deploy-path/connector-rows).
const CONNECTED = (p: { steps: Record<string, unknown>[] }) => {
	step(p, "runner").connector = "gitlab-runner";
	step(p, "app").connector = "azure-containerapps";
	step(p, "checkout").connector = "stripe";
	step(p, "sending").connector = "sendgrid";
};
const connectorsOf = async (business: BusinessId) => (await s.admin.query("select provider, state from connector where business = $1 order by provider", [business])).rows.map((r) => [r.provider, r.state]);
const connectorOf = async (business: BusinessId, provider: string) => (await s.admin.query("select id from connector where business = $1 and provider = $2", [business, provider])).rows[0].id as string;
const movesOf = async (business: BusinessId, provider: string) =>
	(await s.admin.query("select payload from event where business = $1 and type = 'connector.transitioned' and payload ->> 'provider' = $2 order by at, chain, seq", [business, provider])).rows.map((r) => [r.payload.from, r.payload.to, r.payload.evidence]);
const doneOf = async (l: L, step: string) => (await s.admin.query("select id from event where type = 'provisioning.step_done' and payload ->> 'plan' = $1 and payload ->> 'step' = $2", [l.id, step])).rows[0].id as string;
// An event the executor writes, written as office_executor.
async function executorEvent(l: { entity: LegalEntityId; business: BusinessId }, type: string, payload: object): Promise<string> {
	const id = newId("event");
	const policy = (await s.admin.query("select id from policy_version where entity = $1", [l.entity])).rows[0].id;
	const u = new URL(s.url);
	u.username = "office_executor";
	const executor = new pg.Pool({ connectionString: u.toString(), max: 1 });
	try {
		await executor.query("select append_event($1, $2, $3, $4, $5, $6)", [id, type, l.entity, l.business, policy, payload]);
	} finally {
		await close(executor);
	}
	return id;
}

test("A13: an applied hosting or runner step and a configured partner step write the venture's connector approved, with the step's done event", async () => {
	const l = await launched(CONNECTED);
	// launched configured the checkout: Stripe is approved, and the change plans not yet applied wrote nothing.
	assert.deepEqual(await connectorsOf(l.business), [["stripe", "approved"]]);
	assert.deepEqual(await movesOf(l.business, "stripe"), [["proposed", "approved", await doneOf(l, "checkout")]]);
	await applyIt(l, l.changes.app!, T1);
	// The runner's plan as the board's record would say once applied: advance reads only that record.
	await s.admin.query("update change_plan set state = 'applied' where id = $1", [l.changes.runner]);
	ok(await l.p.advance({ plan: l.id, at: T1 }));
	assert.deepEqual(await connectorsOf(l.business), [["azure-containerapps", "approved"], ["gitlab-runner", "live"], ["stripe", "approved"]]);
	assert.deepEqual(await movesOf(l.business, "azure-containerapps"), [["proposed", "approved", await doneOf(l, "app")]]);
	// A runner makes no call of its own, so its step's apply is its test, and it needs no owner bootstrap.
	const runner = await doneOf(l, "runner");
	assert.deepEqual(await movesOf(l.business, "gitlab-runner"), [["proposed", "approved", runner], ["approved", "tested", runner], ["tested", "live", runner]]);
	// Advancing again, or a connector pass with no call, writes nothing more. The domain's applied step names no connector.
	ok(await l.p.advance({ plan: l.id, at: hoursAfter(T1, 2) }));
	assert.deepEqual(await l.p.connectors({ at: hoursAfter(T1, 2) }), []);
	assert.equal((await s.admin.query("select count(*)::int as n from event where business = $1 and type = 'connector.transitioned'", [l.business])).rows[0].n, 5);
	// A connector the step's kind does not make, or one in the company's own plan, is refused at accept.
	const wrong = structuredClone(l.plan);
	step(wrong, "app").connector = "stripe";
	assert.equal(reason(await l.p.accept({ by: l.role.gm, plan: { ...wrong, id: "wrong-kind" }, at: T1 })), "connector_not_allowed");
	step(wrong, "app").connector = "github";
	assert.equal(reason(await l.p.accept({ by: l.role.gm, plan: { ...wrong, id: "unknown-provider" }, at: T1 })), "connector_not_allowed");
});

test("A13: a connector's first call that landed makes it tested, then live, and a call that did not land moves nothing", async () => {
	const l = await launched(CONNECTED);
	await applyIt(l, l.changes.app!, T1);
	ok(await l.p.advance({ plan: l.id, at: T1 }));
	const app = await connectorOf(l.business, "azure-containerapps");
	const stripe = await connectorOf(l.business, "stripe");
	const preview = (revision: string) => executorEvent(l, "provider.called", { connector: app, app: "digest-app", preview: revision, run: "run-a", operation: "preview", call_sha256: "0".repeat(64) });
	// A preview whose revision the executor never recorded, and a Stripe call whose request ended with no effect.
	await preview("digest-app--00000000000a");
	const request = newId("action_request");
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'approved')", [request, l.task, l.worker, createHash("sha256").update(request).digest("hex"), { kind: "checkout.create", business: l.business }]);
	const call = await executorEvent(l, "provider.called", { action_request: request, connector: stripe, operation: "createCheckoutSession" });
	await executorEvent(l, "action.executed", { action_request: request, capability: "cap-a", receipt: "rcpt-a", trigger: "no_effect_confirmed" });
	assert.deepEqual(await l.p.connectors({ at: T1 }), []);
	// The first preview the executor recorded lands, and so does a request whose execution confirmed its effect.
	const landed = await preview("digest-app--00000000000b");
	await executorEvent(l, "release.previewed", { app: "digest-app", commit: "b".repeat(40), image: "registry.example/digest@sha256:" + "1".repeat(64), revision: "digest-app--00000000000b", run: "run-a", at: T1 });
	await preview("digest-app--00000000000c");
	const again = newId("action_request");
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'approved')", [again, l.task, l.worker, createHash("sha256").update(again).digest("hex"), { kind: "checkout.create", business: l.business }]);
	const effect = await executorEvent(l, "provider.called", { action_request: again, connector: stripe, operation: "createCheckoutSession" });
	await executorEvent(l, "action.executed", { action_request: again, capability: "cap-b", receipt: "rcpt-b", trigger: "effect_confirmed" });
	const moved = await l.p.connectors({ at: T1 });
	assert.deepEqual(moved.map((m) => [m.provider, m.to]).sort(), [["azure-containerapps", "live"], ["stripe", "live"]]);
	assert.deepEqual((await movesOf(l.business, "azure-containerapps")).slice(1), [["approved", "tested", landed], ["tested", "live", landed]]);
	assert.deepEqual((await movesOf(l.business, "stripe")).slice(1), [["approved", "tested", effect], ["tested", "live", effect]]);
	assert.notEqual(effect, call);
	assert.deepEqual(await l.p.connectors({ at: hoursAfter(T1, 1) }), []);
	// office_control may move a connector's state and nothing else.
	await assert.rejects(s.control.query("update connector set provider = 'other' where id = $1", [stripe]), { code: "42501" });
});

// L61 C (docs/spec/03-domain-model.md#connector-lifecycle): the executor loads a step-made partner connector only once
// the vault holds every secret its manifest names, which only the owner can put there. So the step's transaction that
// writes the connector approved opens one owner exception that asks for them by name. Control never holds a value.
const vaultAsks = async (business: BusinessId) =>
	(
		await s.admin.query(
			`select x.id, x.business, x.act, x.deadline, x.packet, x.action_request, x.cleared_at, e.payload, x.xmin::text as tx
			from owner_exception x join event e on e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id
			where x.business = $1 and e.payload ? 'secrets' order by x.opened_at, x.id`,
			[business],
		)
	).rows;

test("L61 C: a configure step that writes a Stripe connector approved opens one owner exception for its vault secrets by name, in the step's transaction, due in a week; a rerun opens no second, and a provider with no secrets opens none", async () => {
	const l = await launched(CONNECTED);
	const stripe = await connectorOf(l.business, "stripe");
	const names = ["stripe-restricted-key", "stripe-webhook-secret"];
	const asks = await vaultAsks(l.business);
	assert.equal(asks.length, 1, "one owner exception for the Stripe connector's secrets");
	const [ask] = asks;
	const done = (await s.admin.query("select at from event where id = $1", [await doneOf(l, "checkout")])).rows[0].at as Date;
	const step = (await s.admin.query("select xmin::text as tx from provisioning_step where plan = $1 and step = 'checkout'", [l.id])).rows[0].tx;
	// The row and the event name the connector, the business and the secrets, and hold nothing else: no value.
	assert.deepEqual(
		{ ...ask, deadline: ask.deadline.getTime() },
		{ id: ask.id, business: l.business, act: `stripe connector ${stripe}: store its secrets in the executor's Key Vault, each tagged environment with this environment's name: ${stripe.replace("_", "-")}--stripe-restricted-key, ${stripe.replace("_", "-")}--stripe-webhook-secret.`, deadline: done.getTime() + 7 * 86_400_000, packet: null, action_request: null, cleared_at: null, payload: { owner_exception: ask.id, act: ask.act, connector: stripe, secrets: names }, tx: step },
	);
	// A rerun: the done step refuses a second report, and advancing or the connectors pass again opens nothing.
	assert.equal(reason(await l.p.configured({ plan: l.id, step: "checkout", by: l.role.gm, at: T1 })), "wrong_state");
	ok(await l.p.advance({ plan: l.id, at: hoursAfter(T1, 2) }));
	await l.p.connectors({ at: hoursAfter(T1, 2) });
	// The app's and the runner's providers name no secrets, so their applied steps write their connectors and ask nothing.
	await applyIt(l, l.changes.app!, T1);
	await s.admin.query("update change_plan set state = 'applied' where id = $1", [l.changes.runner]);
	ok(await l.p.advance({ plan: l.id, at: T1 }));
	assert.deepEqual(await connectorsOf(l.business), [["azure-containerapps", "approved"], ["gitlab-runner", "live"], ["stripe", "approved"]]);
	assert.deepEqual((await vaultAsks(l.business)).map((x) => x.id), [ask.id]);
});

// L74 (docs/spec/03-domain-model.md#connector-lifecycle): an m365-mail connector needs the owner's bootstrap, which the
// owner records by clearing the connector's own vault exception. A tested one goes live in the clear's transaction, and
// an approved one goes live as its landed call makes it tested. No other clear moves a connector.
const MAILBOX_STEP = (p: { steps: Record<string, unknown>[] }) => {
	CONNECTED(p);
	step(p, "checkout").connector = "m365-mail";
};
async function landed(l: L, connector: string): Promise<string> {
	const request = newId("action_request");
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'approved')", [request, l.task, l.worker, createHash("sha256").update(request).digest("hex"), { kind: "mail.send", business: l.business }]);
	const call = await executorEvent(l, "provider.called", { action_request: request, connector, operation: "sendMail" });
	await executorEvent(l, "action.executed", { action_request: request, capability: `cap-${request}`, receipt: `rcpt-${request}`, trigger: "effect_confirmed" });
	return call;
}
const clearedOf = async (exception: string) => (await s.admin.query("select id from event where type = 'owner.exception_cleared' and payload ->> 'owner_exception' = $1", [exception])).rows.map((r) => r.id as string);
const transitions = async (business: BusinessId) => Number((await s.admin.query("select count(*) as n from event where business = $1 and type = 'connector.transitioned'", [business])).rows[0].n);

test("L74: clearing an m365-mail connector's vault exception moves it from tested to live in the clear's transaction, once; cleared while approved it waits and goes live as its landed call makes it tested; another exception's clear moves nothing", async () => {
	// Tested first: the landed call stops at tested, since the owner has not recorded the bootstrap.
	const l = await launched(MAILBOX_STEP);
	const mail = await connectorOf(l.business, "m365-mail");
	const [ask] = await vaultAsks(l.business);
	assert.deepEqual(ask?.payload.secrets, ["m365-mail/client-secret", "m365-mail/client-id", "m365-mail/mailbox"]);
	const call = await landed(l, mail);
	assert.deepEqual((await l.p.connectors({ at: T1 })).map((m) => m.to), ["tested"]);
	// An owner exception of another kind, cleared, moves nothing.
	const other = newId("owner_exception");
	await s.admin.query("insert into owner_exception (id, business, deadline, act) values ($1, $2, now() + interval '7 days', 'sign the lease')", [other, l.business]);
	ok(await l.a.clearException({ exception: other as never, owner: l.role.owner, minutes: 5, at: T1 }));
	assert.deepEqual(await connectorsOf(l.business), [["m365-mail", "tested"]]);
	const before = await transitions(l.business);
	ok(await l.a.clearException({ exception: ask!.id, owner: l.role.owner, minutes: 10, at: hoursAfter(T1, 1) }));
	const [cleared] = await clearedOf(ask!.id);
	assert.deepEqual(await connectorsOf(l.business), [["m365-mail", "live"]], "the clear records the bootstrap");
	assert.deepEqual((await movesOf(l.business, "m365-mail")).slice(1), [["approved", "tested", call], ["tested", "live", cleared]]);
	const tx = (id: string) => s.admin.query("select xmin::text as x from event where id = $1", [id]).then((r) => r.rows[0].x);
	const live = (await s.admin.query("select id from event where type = 'connector.transitioned' and payload ->> 'connector' = $1 and payload ->> 'to' = 'live'", [mail])).rows[0].id;
	assert.equal(await tx(live), await tx(cleared!), "the move is in the clear's transaction");
	// A rerun changes nothing: the exception is cleared, and the pass has nothing to move.
	assert.equal(reason(await l.a.clearException({ exception: ask!.id, owner: l.role.owner, minutes: 10, at: hoursAfter(T1, 2) })), "wrong_state");
	assert.deepEqual(await l.p.connectors({ at: hoursAfter(T1, 2) }), []);
	assert.equal(await transitions(l.business), before + 1);

	// Cleared while approved: the clear moves nothing, and the landed call's pass then moves it through tested to live.
	const m = await launched(MAILBOX_STEP);
	const mail2 = await connectorOf(m.business, "m365-mail");
	const [ask2] = await vaultAsks(m.business);
	ok(await m.a.clearException({ exception: ask2!.id, owner: m.role.owner, minutes: 10, at: T1 }));
	assert.deepEqual(await connectorsOf(m.business), [["m365-mail", "approved"]], "an approved connector waits for its landed call");
	assert.deepEqual(await m.p.connectors({ at: T1 }), []);
	const call2 = await landed(m, mail2);
	assert.deepEqual((await m.p.connectors({ at: hoursAfter(T1, 1) })).map((x) => x.to), ["live"]);
	assert.deepEqual((await movesOf(m.business, "m365-mail")).slice(1), [["approved", "tested", call2], ["tested", "live", (await clearedOf(ask2!.id))[0]]]);
	assert.deepEqual(await m.p.connectors({ at: hoursAfter(T1, 2) }), []);
});

test("L74: a Stripe connector's vault exception, cleared, moves nothing extra: an approved one stays approved, and its landed call moves it live as before", async () => {
	const l = await launched(CONNECTED);
	const stripe = await connectorOf(l.business, "stripe");
	const [ask] = await vaultAsks(l.business);
	const before = await transitions(l.business);
	ok(await l.a.clearException({ exception: ask!.id, owner: l.role.owner, minutes: 10, at: T1 }));
	assert.deepEqual(await connectorsOf(l.business), [["stripe", "approved"]]);
	assert.equal(await transitions(l.business), before);
	const call = await landed(l, stripe);
	await l.p.connectors({ at: T1 });
	assert.deepEqual((await movesOf(l.business, "stripe")).slice(1), [["approved", "tested", call], ["tested", "live", call]]);
});

// L146 (docs/spec/03-domain-model.md#connector-lifecycle): what a GM, the Platform lead, Compliance, the owner and a
// venture's teardown do to a connector.
const onConnector = <T>(l: Pick<W, "entity">, role: RoleId | null, fn: (c: pg.ClientBase, x: ConnectorCtx) => Promise<T>, at: Instant = T1) => caseTx(s.control, (c) => fn(c, { entity: l.entity, role, at }));
const revocations = async (business: BusinessId) =>
	(await s.admin.query("select x.id, x.act, x.cleared_at from owner_exception x join event e on e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id where x.business = $1 and e.payload ? 'revoked' order by x.id", [business])).rows as { id: OwnerExceptionId; act: string; cleared_at: Date | null }[];
const lastMove = async (connector: string) => (await s.admin.query("select actor, payload from event where type = 'connector.transitioned' and payload ->> 'connector' = $1 order by at desc, chain, seq desc limit 1", [connector])).rows[0] as { actor: string; payload: Record<string, unknown> };
const PROPOSAL = { provider: "example-crm", purpose: "keep the customer list", hours_saved_month: 6, saved_cents_month: 0, projected_use: "about 200 contacts a month", scopes: ["contacts.read", "contacts.write"] };

test("L146: a GM proposes a connector the company has no adapter for, and the Platform lead approves it only beside another way, with terms that allow it and the money for it", async () => {
	const l = await world();
	const ask = (p: Partial<typeof PROPOSAL>, business = l.business) => onConnector(l, l.role.gm, (c, x) => connectors.propose(c, x, business, { ...PROPOSAL, ...p }));
	for (const [p, why] of [[{ provider: "stripe" }, "made_by_a_plan_step"], [{ provider: "mercury" }, "company_account"], [{ hours_saved_month: 0 }, "saves_nothing"], [{ scopes: [] }, "no_scopes"]] as const) assert.equal(reason(await ask(p as Partial<typeof PROPOSAL>)), why);
	assert.equal(reason(await ask({}, newId("business") as BusinessId)), "unknown_business");
	const { connector } = ok(await ask({}));
	assert.equal(reason(await ask({})), "already_connected");
	const { provider: _, ...proposal } = PROPOSAL;
	const made = await lastMove(connector);
	assert.deepEqual([made.actor.split("@")[0], made.payload], [l.role.gm, { connector, provider: "example-crm", from: null, to: "proposed", proposal }]);

	const terms = await l.terms();
	const undecided = await l.terms(null);
	const chosen = { provider: "example-crm", monthly_cents: 1200, source: "https://crm.example.com/pricing", note: "has the two scopes" };
	const none = { provider: "none", monthly_cents: 0, source: "the GM's own estimate", note: "six hours a month by hand" };
	const decide = (over: Partial<connectors.Approval>, id = connector) => onConnector(l, l.role.platform_lead, (c, x) => connectors.approve(c, x, id, { comparison: [chosen, none], terms_case: terms, ...over }));
	assert.equal(reason(await decide({}, "con_00000000000000000000000000")), "unknown_connector");
	assert.equal(reason(await decide({ comparison: [chosen] })), "not_compared");
	assert.equal(reason(await decide({ comparison: [none] })), "not_compared");
	assert.equal(reason(await decide({ terms_case: undecided })), "terms_not_reviewed");
	assert.equal(reason(await decide({})), "not_funded");
	const purchase = newId("action_request") as ActionRequestId;
	const buys = (business: string, state: string) => s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, $6) on conflict (id) do update set state = excluded.state", [purchase, l.task, l.worker, createHash("sha256").update(purchase).digest("hex"), { kind: "purchase", business }, state]);
	await buys(l.business, "pending_approval");
	assert.equal(reason(await decide({ request: purchase })), "not_funded", "a request nobody approved funds nothing");
	await buys(l.business, "approved");
	assert.equal(ok(await decide({ request: purchase })).state, "approved");
	assert.deepEqual((await lastMove(connector)).payload, { connector, provider: "example-crm", from: "proposed", to: "approved", comparison: [chosen, none], terms_case: terms, request: purchase });
	assert.equal(reason(await decide({ request: purchase })), "wrong_state");
	// No adapter, so no sandbox test and no secret to ask for yet.
	assert.equal(reason(await onConnector(l, l.role.platform_lead, (c, x) => connectors.tested(c, x, connector, true, "ran it"))), "no_adapter");
	assert.deepEqual(await vaultAsks(l.business), []);

	// One that costs nothing needs no purchase, a proposal the lead turns down asks the owner for nothing, and one of a
	// venture that starts to close goes down on control's next minute.
	const free = ok(await ask({ provider: "example-forms" })).connector;
	assert.equal(ok(await decide({ comparison: [{ ...chosen, provider: "example-forms", monthly_cents: 0 }, none] }, free)).state, "approved");
	const turned = ok(await ask({ provider: "example-chat" })).connector;
	assert.equal(ok(await onConnector(l, l.role.platform_lead, (c, x) => connectors.revoke(c, x, turned, "email does it"))).state, "revoked");
	assert.deepEqual((await lastMove(turned)).payload, { connector: turned, provider: "example-chat", from: "proposed", to: "revoked", reason: "email does it" });
	const late = ok(await ask({ provider: "example-chat" })).connector;
	await windDown(l);
	assert.equal(reason(await ask({ provider: "example-maps" })), "venture_closing");
	await l.p.connectors({ at: T1 });
	assert.deepEqual([(await lastMove(late)).payload.to, (await lastMove(late)).payload.reason], ["revoked", "the venture is closing"]);
	assert.deepEqual(await revocations(l.business), []);
	assert.equal((await lastMove(free)).payload.to, "approved");
});

test("L146: an operating venture replaces a revoked connector: sandbox tests make the new one tested, the owner's clear makes it live whichever comes first, and three failures revoke it", async () => {
	for (const clearFirst of [true, false]) {
		const l = await launched(CONNECTED);
		const old = await connectorOf(l.business, "stripe");
		const test = (id: string, passed = true) => onConnector(l, l.role.platform_lead, (c, x) => connectors.tested(c, x, id, passed, "twelve sandbox calls with synthetic data"));
		assert.equal(reason(await test(old)), "tested_by_its_first_call");
		assert.equal(reason(await onConnector(l, l.role.gm, (c, x) => connectors.revoke(c, x, old, "not mine to do"))), "not_yours");
		assert.equal(ok(await onConnector(l, l.role.platform_lead, (c, x) => connectors.revoke(c, x, old, "its key leaked"))).state, "revoked");
		assert.equal(reason(await onConnector(l, l.role.platform_lead, (c, x) => connectors.revoke(c, x, old, "again"))), "wrong_state");
		// The owner had put nothing in the vault, so the open ask is withdrawn and there is no access to take away.
		assert.ok((await vaultAsks(l.business))[0]!.cleared_at);
		assert.deepEqual(await revocations(l.business), []);
		await s.admin.query("alter table business disable trigger user");
		await s.admin.query("update business set state = 'operating' where id = $1", [l.business]);
		await s.admin.query("alter table business enable trigger user");

		// The same step done again makes a new one, and asks for its own secrets.
		const event = await doneOf(l, "checkout");
		await onConnector(l, null, (c, x) => connectors.approveFromStep(c, x, l.business, "stripe", event));
		const id = (await s.admin.query("select id from connector where business = $1 and state = 'approved'", [l.business])).rows[0].id as string;
		const ask = (await vaultAsks(l.business)).find((a) => a.payload.connector === id)!;
		const clear = async () => ok(await l.a.clearException({ exception: ask.id, owner: l.role.owner, minutes: 10, at: T1 }));
		if (clearFirst) await clear();
		assert.equal(ok(await test(id)).state, clearFirst ? "live" : "tested");
		const move = await lastMove(id);
		if (!clearFirst) {
			assert.deepEqual(move.payload, { connector: id, provider: "stripe", from: "approved", to: "tested", tests: "twelve sandbox calls with synthetic data" });
			await clear();
			assert.deepEqual((await lastMove(id)).payload, { connector: id, provider: "stripe", from: "tested", to: "live", evidence: (await clearedOf(ask.id))[0] });
		}
		assert.equal(reason(await test(id)), "wrong_state");
		// Revoked with the owner's key in the vault: the owner is asked to take it away, and doing so moves nothing.
		ok(await onConnector(l, l.role.owner, (c, x) => connectors.revoke(c, x, id, "a new key each year")));
		const [left] = await revocations(l.business);
		assert.equal(left!.act, `stripe connector ${id} is revoked. Take its access away at the provider (the owner deletes the restricted key and the webhook endpoint in the Stripe dashboard), and delete its secrets from the vault: ${id.replace("_", "-")}--stripe-restricted-key, ${id.replace("_", "-")}--stripe-webhook-secret.`);
		await onConnector(l, null, (c, x) => connectors.approveFromStep(c, x, l.business, "stripe", event));
		const third = (await s.admin.query("select id from connector where business = $1 and state = 'approved'", [l.business])).rows[0].id as string;
		ok(await l.a.clearException({ exception: left!.id, owner: l.role.owner, minutes: 5, at: T1 }));
		for (const [n, to] of [[1, "approved"], [2, "approved"], [3, "revoked"]] as const) assert.equal(ok(await test(third, false)).state, to, `failure ${n}`);
		assert.equal((await lastMove(third)).payload.reason, "its sandbox tests failed 3 times");
	}
});

test("L146: a closing venture's connectors come down with its plan, after its dispute window and its open money, even once it is commercially closed, and the owner takes the access away", async () => {
	const l = await launched(CONNECTED);
	await applyIt(l, l.changes.app!, T1);
	await s.admin.query("update change_plan set state = 'applied' where id = $1", [l.changes.runner]);
	ok(await l.p.advance({ plan: l.id, at: T1 }));
	const stripe = await connectorOf(l.business, "stripe");
	const [ask] = await vaultAsks(l.business);
	ok(await l.a.clearException({ exception: ask!.id, owner: l.role.owner, minutes: 10, at: T1 }));
	await landed(l, stripe);
	await l.p.connectors({ at: T1 });
	await windDown(l);
	const states = async () => Object.fromEntries((await s.admin.query("select provider, state from connector where business = $1", [l.business])).rows.map((r) => [r.provider, r.state]));
	const run = async (at: Instant) => ok(await l.p.teardown({ plan: l.id, by: l.role.gm, task: l.task, category: "pilot", disputeWindowEnds: WEEK, removal: (id) => l.body(id, "remove"), at }));
	const first = await run(hoursAfter(T1, 2));
	assert.deepEqual([first.checkout, first.app, first.runner], ["waiting", "started", "started"]);
	assert.equal(reason(await l.p.tornDown({ plan: l.id, step: "checkout", by: l.role.gm, at: T1 })), "wrong_state");
	assert.deepEqual(await states(), { stripe: "live", "azure-containerapps": "approved", "gitlab-runner": "live" });
	// Each hosting connector goes with its removal, which takes its access with it, so nobody is asked for anything.
	await s.admin.query("update change_plan set state = 'applied' where id in (select removal_plan from provisioning_step where plan = $1 and step in ('app', 'runner'))", [l.id]);
	const second = await run(hoursAfter(T1, 3));
	assert.deepEqual([second.app, second.runner, second.checkout], ["done", "done", "waiting"]);
	assert.deepEqual(await states(), { stripe: "live", "azure-containerapps": "revoked", "gitlab-runner": "revoked" });

	// Past the window, an open refund and then an open holdback still need the processor.
	await s.admin.query("alter table business disable trigger user");
	await s.admin.query("update business set state = 'commercially_closed' where id = $1", [l.business]);
	await s.admin.query("alter table business enable trigger user");
	const refund = newId("action_request");
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'approved')", [refund, l.task, l.worker, createHash("sha256").update(refund).digest("hex"), { kind: "refund", business: l.business }]);
	assert.equal((await run(hoursAfter(WEEK, 1))).checkout, "waiting", "an open refund");
	await s.admin.query("update action_request set state = 'succeeded' where id = $1", [refund]);
	const held = newId("obligation");
	await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, 'evt_held', $2, $3, 'charge.succeeded', 'ch_held', 4900, $4)", [stripe, l.entity, l.business, T0]);
	await s.admin.query("insert into obligation (id, entity, business, kind, amount_cents) values ($1, $2, $3, 'holdback', 4900)", [held, l.entity, l.business]);
	await s.admin.query("insert into holdback (obligation, connector, sale, kind, releases_at) values ($1, $2, 'evt_held', 'dispute', now() + interval '30 days')", [held, stripe]);
	assert.equal((await run(hoursAfter(WEEK, 2))).checkout, "waiting", "an open holdback");
	await s.admin.query("update obligation set closed_at = now() where id = $1", [held]);
	assert.equal((await states()).stripe, "live");

	// Then control revokes it and asks the owner, whose clear is what takes the step down.
	assert.equal((await run(hoursAfter(WEEK, 3))).checkout, "started");
	assert.equal((await states()).stripe, "revoked");
	assert.equal(reason(await l.p.tornDown({ plan: l.id, step: "checkout", by: l.role.gm, at: T1 })), "wrong_state", "the owner's clear takes it down, not a role's word");
	const [left, ...more] = await revocations(l.business);
	assert.equal(more.length, 0);
	assert.match(left!.act, /^stripe connector con_\w+ is revoked\. .* The venture is closing, so also: .+\.$/u);
	assert.equal((await run(hoursAfter(WEEK, 4))).checkout, "started", "the owner has not taken it away yet");
	assert.equal((await revocations(l.business)).length, 1);
	ok(await l.a.clearException({ exception: left!.id, owner: l.role.owner, minutes: 10, at: hoursAfter(WEEK, 5) }));
	assert.equal((await run(hoursAfter(WEEK, 6))).checkout, "done");
	assert.equal((await s.admin.query("select count(*)::int as n from connector where business = $1 and state <> 'revoked'", [l.business])).rows[0].n, 0, "nothing of the close waits on a connector");
});

test("L158: control finishes a venture's repository step once the executor made its project, on its minute, and on nobody's word", async () => {
	const w = await world();
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	const lead = await w.ownerOf(plan, "repo");
	assert.equal(reason(await w.p.configured({ plan, step: "repo", by: lead, at: T1 })), "control_records_it");
	const repo = async () => (await w.stateOf(plan)).repo;
	const minute = async () => void (await w.p.connectors({ at: T1 }));
	await minute();
	assert.equal(await repo(), "pending", "no project yet");
	// A run that confirmed no effect made none, and another venture's project is not this one's.
	await projectMade(w, plan, "no_effect_confirmed");
	const other = await world();
	await projectMade(other, ok(await other.p.accept({ by: other.role.gm, plan: other.plan, at: T1 })).plan);
	await minute();
	assert.equal(await repo(), "pending");
	const request = await projectMade(w, plan, "effect_confirmed", false);
	assert.equal(await repo(), "pending");
	await minute();
	assert.equal(await repo(), "done");
	const done = (await s.admin.query("select payload from event where type = 'provisioning.step_done' and payload ->> 'plan' = $1", [plan])).rows;
	assert.deepEqual(done.map((r) => r.payload), [{ plan, step: "repo", action_request: request }], "the step names the request that made it");
	// The next plan of the same venture finds its project there.
	const again = ok(await w.p.accept({ by: w.role.gm, plan: { ...w.plan, id: "again" }, at: T1 })).plan;
	assert.equal((await w.stateOf(again)).repo, "done");
	assert.equal(reason(await w.p.configured({ plan: again, step: "repo", by: lead, at: T1 })), "wrong_state");
});

test("L147: a repository whose step failed after its project was made is archived all the same, and a venture with no project has nothing to archive", async () => {
	for (const result of [{ trigger: "no_effect_confirmed", left: { project: 7, runner: null } }, { trigger: "no_effect_confirmed", left: { project: null, runner: null } }]) {
		const l = await launched();
		// Nothing of the plan stands but, perhaps, the project a cut-off gitlab.create_project left.
		await s.admin.query("update provisioning_step set state = case when step = 'repo' then 'failed' else 'pending' end where plan = $1", [l.id]);
		const request = newId("action_request");
		await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'failed')", [request, l.task, l.worker, createHash("sha256").update(request).digest("hex"), { kind: "gitlab.create_project", business: l.business }]);
		await s.admin.query("insert into capability (id, action_request, nonce, issued_at, expires_at, payload, signature) values ($1, $2, $1, now(), now() + interval '5 minutes', '{}', 'x')", [newId("capability"), request]);
		await s.admin.query("insert into receipt (id, action_request, capability, result, recorded_at) select $1, $2, id, $3, now() from capability where action_request = $2", [newId("receipt"), request, result]);
		await windDown(l);
		const run = async (at: Instant) => ok(await l.p.teardown({ plan: l.id, by: l.role.gm, task: l.task, category: "pilot", disputeWindowEnds: WEEK, removal: (id) => l.body(id, "remove"), at }));
		const archives = async () => (await gitlabWork(s.control, l.entity, T1)).archives;
		if (result.left.project === null) {
			assert.equal((await run(hoursAfter(T1, 2))).repo, "done");
			assert.deepEqual(await archives(), []);
			continue;
		}
		assert.equal((await run(hoursAfter(T1, 2))).repo, "started");
		assert.deepEqual(await archives(), [l.business]);
		await executorEvent(l, "repository.archived", { project: 7, runners: [], at: hoursAfter(T1, 2) });
		assert.equal((await run(hoursAfter(T1, 3))).repo, "done");
	}
});

test("L146: a step connects what its GM proposed or the Platform lead approved before, and asks the owner for its secrets once", async () => {
	for (const state of ["proposed", "approved"]) {
		const l = await world();
		const id = newId("connector");
		await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', $3)", [id, l.business, state]);
		const evidence = (await s.admin.query("select id from event where entity = $1 order by seq desc limit 1", [l.entity])).rows[0].id as string;
		for (const _ of [1, 2]) await onConnector(l, null, (c, x) => connectors.approveFromStep(c, x, l.business, "stripe", evidence));
		assert.deepEqual(await connectorsOf(l.business), [["stripe", "approved"]]);
		assert.deepEqual(await movesOf(l.business, "stripe"), state === "proposed" ? [["proposed", "approved", evidence]] : []);
		assert.deepEqual((await vaultAsks(l.business)).map((a) => a.payload.connector), [id]);
	}
});

test("L146: a connector two steps stand on is revoked with the last of them", async () => {
	const l = await launched(CONNECTED);
	const id = newId("provisioning_plan");
	// A second plan of the venture, whose done step also names Stripe.
	const body = { ...l.plan, id: "second", steps: [{ ...step(l.plan as never, "checkout"), id: "checkout-b", needs: [] }] };
	await s.admin.query("insert into provisioning_plan select (jsonb_populate_record(p, $2)).* from provisioning_plan p where p.id = $1", [l.id, { id, label: "second", body }]);
	await s.admin.query("insert into provisioning_step select (jsonb_populate_record(t, $2)).* from provisioning_step t where t.plan = $1 and t.step = 'checkout'", [l.id, { plan: id, step: "checkout-b" }]);
	const retire = (plan: string, stepId: string) => onConnector(l, null, (c, x) => connectors.retire(c, x, { business: l.business, provider: "stripe", plan, step: stepId, teardown: "close it" }));
	assert.equal(await retire(l.id, "checkout"), true);
	assert.deepEqual(await connectorsOf(l.business), [["stripe", "approved"]]);
	await s.admin.query("update provisioning_step set teardown = 'done' where plan = $1 and step = 'checkout'", [l.id]);
	assert.equal(await retire(id, "checkout-b"), true, "the owner had put no key in the vault");
	assert.deepEqual(await connectorsOf(l.business), [["stripe", "revoked"]]);
});

test("G-12: a change plan step's request names the ceilings its spend draws on, so a funded venture's step that names its tranche reserves, and one that names none is refused missing_ceiling", async () => {
	const w = await world();
	const { plan } = ok(await w.p.accept({ by: w.role.gm, plan: w.plan, at: T1 }));
	await projectMade(w, plan);
	// The venture's funding set its tranche, as the move into Incubate does.
	const tranche = newId("ceiling") as CeilingId;
	const set = await treasury(s.control, w.entity).post({ type: "ceiling.set", id: `${tranche}/set`, ceiling: tranche, limit: 50_000, at: T1, links: { business: w.business, kind: "tranche" } } as never);
	assert.equal((set as { kind: string }).kind, "applied");
	// Two steps that cost something: the runner costs nothing, so it reserves nothing.
	const unnamed = ok(await w.p.startChange({ plan, step: "dns", by: await w.ownerOf(plan, "dns"), body: w.body("dns"), task: w.task, category: "pilot", at: T1 }));
	const named = ok(await w.p.startChange({ plan, step: "app", by: await w.ownerOf(plan, "app"), body: w.body("app"), task: w.task, category: "pilot", ceilings: [tranche], at: T1 }));
	const ceilingsOf = async (change: ChangePlanId) => (await s.admin.query("select q.action -> 'ceilings' as c from action_request q where q.action ->> 'plan' = $1", [change])).rows[0].c;
	assert.deepEqual([await ceilingsOf(unnamed.change_plan), await ceilingsOf(named.change_plan)], [[], [tranche]]);
	for (const c of [unnamed, named]) {
		ok(await w.x.vote({ plan: c.change_plan, by: w.role.controller, ballot: { vote: "approve" }, at: T1 }));
		ok(await w.x.vote({ plan: c.change_plan, by: w.role.independent_reviewer, ballot: { vote: "approve" }, at: T1 }));
		if (c.approvers.length) ok(await w.x.decideSpend({ plan: c.change_plan, approver: w.role[c.approvers[0] as RoleTitle], outcome: approve(), at: T1 }));
	}
	assert.deepEqual(await w.x.reserve({ plan: unnamed.change_plan, at: T1 }), { ok: false, reason: "treasury_rejected", treasury: "missing_ceiling" });
	ok(await w.x.reserve({ plan: named.change_plan, at: T1 }));
	assert.equal((await s.admin.query("select state from change_plan where id = $1", [named.change_plan])).rows[0].state, "reserved");
});

test("L52 (b): the minute's connectors pass first advances each running plan's started change plan steps, so an applied step is done on the next minute and writes its connector once, while a change in flight or withdrawn moves nothing", async () => {
	const l = await launched(CONNECTED);
	const app = l.changes.app!;
	ok(await l.x.delegate({ plan: app, by: l.role.gm, worker: l.worker, expires_at: hoursAfter(T1, 24), at: T1 }));
	const target = (await s.admin.query("select body -> 'resources' -> 0 as r from change_plan where id = $1", [app])).rows[0].r;
	const change = (applier: Applier, at: Instant) => l.x.apply({ worker: l.worker, target: { resource: target.id, change: target.change, size: target.size }, applier, at });
	const minute = async (at: Instant) => [await l.p.connectors({ at }), (await l.stateOf(l.id)).app, await connectorsOf(l.business)];
	const waiting = [[], "started", [["stripe", "approved"]]];
	// A change the applier refused before any call is withdrawn: its step waits, and no connector is written.
	assert.equal(reason(await change({ apply: async () => ({ outcome: "refused", refused: { reason: "blocked", blockers: [] } }) }, T1)), "blocked");
	assert.deepEqual(await minute(T1), waiting);
	// A change whose answer was lost is in flight: its step still waits.
	await assert.rejects(change({ apply: async () => Promise.reject(new Error("the executor answered /infra/apply with 502")) }, hoursAfter(T1, 1)), /502/);
	assert.deepEqual(await minute(hoursAfter(T1, 1)), waiting);
	// Reconciliation records its result and the plan is applied. The next minute's pass makes the step done, and the
	// app's connector is written approved with the step's done event, no other process taking part.
	const landed: InfraPort = { apply: async () => assert.fail("no change is due"), reconcile: async (xs) => xs.map(({ call }) => ({ call, outcome: "succeeded", receipt: "arm-op-a" })) };
	assert.deepEqual((await l.x.drive({ port: landed, at: hoursAfter(T1, 2) })).reconciled.map((x) => x.outcome), ["succeeded"]);
	assert.equal((await l.stateOf(l.id)).app, "started");
	const done = [[], "done", [["azure-containerapps", "approved"], ["stripe", "approved"]]];
	assert.deepEqual(await minute(hoursAfter(T1, 2)), done);
	assert.deepEqual(await movesOf(l.business, "azure-containerapps"), [["proposed", "approved", await doneOf(l, "app")]]);
	// A rerun changes nothing: one done event, one connector, one move.
	assert.deepEqual(await minute(hoursAfter(T1, 3)), done);
	const count = async (type: string) => (await s.admin.query("select count(*)::int as n from event where business = $1 and type = $2 and (payload ->> 'step' = 'app' or payload ->> 'provider' = 'azure-containerapps')", [l.business, type])).rows[0].n;
	assert.deepEqual([await count("provisioning.step_done"), await count("connector.transitioned")], [1, 1]);
});

test("B2: the sending step names the business's sender on its own domain, and control writes it with the disclosure it renders", async () => {
	const l = await launched(CONNECTED);
	await applyIt(l, l.changes.app!, T1);
	await applyIt(l, l.changes.domain!, T1);
	ok(await l.p.advance({ plan: l.id, at: T1 }));
	const send = async (sender?: { email: string; name: string }, stepId = "sending") => l.p.configured({ plan: l.id, step: stepId, by: await l.ownerOf(l.id, stepId), at: T1, ...(sender ? { sender } : {}) });
	assert.equal(reason(await send()), "sender_required");
	assert.equal(reason(await send({ email: "hello@digest-other.example", name: "Digest" })), "sender_domain_not_the_business");
	assert.equal(reason(await send({ email: "hello@notdigest.example", name: "Digest" })), "sender_domain_not_the_business");
	assert.equal(reason(await send({ email: "hello@digest.example\r\nBcc: x@other.example", name: "Digest" })), "invalid_sender");
	assert.equal(reason(await send({ email: "hello@digest.example", name: "Digest\r\nBcc: x@other.example" })), "invalid_sender");
	assert.equal(reason(await send({ email: "hello@digest.example", name: "" })), "invalid_sender");
	// Only the sending step takes a sender.
	assert.equal(reason(await send({ email: "hello@digest.example", name: "Digest" }, "checks")), "step_mismatch");
	assert.equal((await s.admin.query("select count(*)::int as n from mail_identity where business = $1", [l.business])).rows[0].n, 0);
	ok(await send({ email: " Hello@Mail.Digest.Example ", name: "Digest support" }));
	const footer = (await s.admin.query("select business, sender_email, sender_name, disclosure, postal_address from mail_footer where business = $1", [l.business])).rows;
	assert.deepEqual(footer, [{ business: l.business, sender_email: "hello@mail.digest.example", sender_name: "Digest support", disclosure: "You are talking with an AI agent of Digest, not a person.", postal_address: null }]);
	assert.equal((await s.admin.query("select set_by from mail_identity where business = $1", [l.business])).rows[0].set_by, l.role.gm);
	assert.deepEqual((await s.admin.query("select payload -> 'sender' as s from event where id = $1", [await doneOf(l, "sending")])).rows[0].s, { email: "hello@mail.digest.example", name: "Digest support" });
	assert.deepEqual(await movesOf(l.business, "sendgrid"), [["proposed", "approved", await doneOf(l, "sending")]]);
	// control may add a sender, never change one.
	await assert.rejects(s.control.query("update mail_identity set sender_email = 'x@digest.example' where business = $1", [l.business]), { code: "42501" });
});

