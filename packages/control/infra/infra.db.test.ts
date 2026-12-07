// Build plan PR-09b, gate G-55, on Postgres. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/infra/infra.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before } from "node:test";
import { test } from "../../db/db-test.ts";
import type { DecisionOutcome } from "../../core/authority/decision.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BoardPolicy, parseBoardPolicy } from "../../core/infra/board.ts";
import type { Applier, ApplyCall } from "../../core/infra/grant.ts";
import { parseResourceId, type ResourceId } from "../../core/infra/plan.ts";
import { type BusinessId, type ChangePlanId, type LegalEntityId, newId, type RoleId, type TaskId, type TicketId } from "../../core/ids.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import type { Category } from "../../core/treasury/policy.ts";
import { fund, hoursAfter, type Scratch, scratch, vectors, type World } from "../treasury/fixture.ts";
import { openTreasury, treasury } from "../treasury/treasury.ts";
import { authority } from "../authority/authority.ts";
import { infra } from "./infra.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const board = ((): BoardPolicy => {
	const p = parseBoardPolicy(operating.review_board);
	return p.ok ? p.value : assert.fail(p.errors.join("; "));
})();
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");

let s: Scratch;
before(async () => {
	s = await scratch("infra");
});
after(async () => {
	await s.drop();
});

// Tuesday 1 December 2026.
const T0 = "2026-12-01T00:00:00.000Z" as Instant;
const T1 = hoursAfter(T0, 1);
const WEEK = hoursAfter(T0, 24 * 7);
const approve = (expires_at: Instant = WEEK): DecisionOutcome => ({ outcome: "approved", expires_at });
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
const TITLES: RoleTitle[] = ["owner", "ceo", "director", "gm", "controller", "independent_reviewer", "platform_lead"];

const ARM = "/subscriptions/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0/resourceGroups/rg-office-dev/providers/";
const rid = (path: string): ResourceId => {
	const p = parseResourceId(ARM + path, "id");
	return p.ok ? p.value : assert.fail(p.errors.join("; "));
};
// A plan's monthly cost, priced from the Azure Retail Prices API.
const monthly = (unit_cents: number) => ({ cost: { terms: { period: "month", unit_cents, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 }, price_source: "Azure Retail Prices API", priced_on: "2026-12-07" } });
const server = rid("Microsoft.DBforPostgreSQL/flexibleServers/office-pg");
const vault = rid("Microsoft.KeyVault/vaults/office-kv");

// A fake Azure Resource Manager: it records every call and keeps each resource's state.
function fakeAzure(outcome: "succeeded" | "failed" = "succeeded"): Applier & { calls: ApplyCall[]; state: Map<ResourceId, string> } {
	const calls: ApplyCall[] = [];
	const state = new Map<ResourceId, string>();
	return {
		calls,
		state,
		async apply(c) {
			calls.push(c);
			if (outcome === "succeeded") state.set(c.resource, c.change === "start" || c.change === "create" ? "running" : c.change === "stop" ? "stopped" : c.change === "remove" ? "gone" : c.size);
			return { receipt: `arm-op-${calls.length}`, outcome };
		},
	};
}

// One entity with a funded treasury at the opening vector's numbers (free cash $400; GM $20, director $60, CEO $100;
// velocity cap $100 a day), one venture, a role per title, a venture worker and a platform worker, owner-signed spend
// and infra delegations for every agent approver, and Azure in the vendor registry.
async function world(opts: { tz?: string } = {}) {
	const entity = newId("legal_entity") as LegalEntityId;
	const business = newId("business") as BusinessId;
	const tty = newId("task_type");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	const role = Object.fromEntries(TITLES.map((t) => [t, newId("role") as RoleId])) as Record<RoleTitle, RoleId>;
	for (const t of TITLES) await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "gm" ? business : null, t]);
	const ventureWorker = newId("role") as RoleId;
	const platformWorker = newId("role") as RoleId;
	const stranger = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'worker'), ($3, null, 'worker'), ($4, null, 'worker')", [ventureWorker, business, platformWorker, stranger]);
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	const ventureTask = newId("task") as TaskId;
	const companyTask = newId("task") as TaskId;
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day'), ($5, null, $3, $6, now() + interval '1 day')", [
		ventureTask,
		business,
		tty,
		role.platform_lead,
		companyTask,
		role.platform_lead,
	]);
	await openTreasury(s.control, entity);
	await fund({ entity, t: treasury(s.control, entity) } as World, 50_000, T0);
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	for (const t of ["ceo", "director", "gm"] as const) for (const k of ["spend", "infra"]) ok(await a.delegate(signDocument({ role: role[t], kind: k, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	ok(await a.registerVendor({ vendor: "azure" as VendorKey, merchant: "Microsoft Azure", checkout_domain: "portal.azure.com", payment_ref: "card-on-file-1", at: T0 }));
	const x = infra({ pool: s.control, entity, authority: a, board, tz: opts.tz ?? "UTC" });
	const plan = (over: Record<string, unknown> = {}) => ({
		entity,
		business: null,
		provider: "azure",
		region: "eastus2",
		resources: [{ id: ARM + "Microsoft.DBforPostgreSQL/flexibleServers/office-pg", change: "start", size: "Standard_B1ms" }],
		// B1MS compute in eastus2 is $0.017 an hour (Azure Retail Prices API, read 7 December 2026): about $12.41 for 730
		// hours, rounded up to $13. Storage is billed apart and left out of this fixture.
		...monthly(1300),
		lifetime: { removal_condition: "stop when the pilot closes" },
		data: ["business_internal"],
		network: { public_endpoint: false, egress: [] },
		rollback: "stop the server again",
		test: "control connects and runs select 1",
		incident: null,
		expires_at: "2026-12-31T00:00:00.000Z",
		...over,
	});
	const submit = async (over: Record<string, unknown> = {}, category: Category = "tools") => {
		const body = plan(over);
		return x.submit({ requester: role.platform_lead, task: body.business === null ? companyTask : ventureTask, plan: body, category, at: T1 });
	};
	const events = async (plan: ChangePlanId) => (await s.admin.query("select type from event where entity = $1 and payload ->> 'plan' = $2 order by seq", [entity, plan])).rows.map((r) => r.type);
	const stateOf = async (plan: ChangePlanId) => (await s.admin.query("select state from change_plan where id = $1", [plan])).rows[0]?.state;
	return { entity, business, role, ventureWorker, platformWorker, stranger, a, x, plan, submit, events, stateOf };
}
type W = Awaited<ReturnType<typeof world>>;

// The board's two of three, then the routed spend approver, then treasury.
async function approved(w: W, plan: ChangePlanId, spender: RoleId = w.role.ceo) {
	ok(await w.x.vote({ plan, by: w.role.controller, ballot: { vote: "approve" }, at: T1 }));
	assert.equal(ok(await w.x.vote({ plan, by: w.role.independent_reviewer, ballot: { vote: "approve" }, at: T1 })).state, "approved");
	ok(await w.x.decideSpend({ plan, approver: spender, outcome: approve(), at: T1 }));
}

test("PR-09b Result: a plan to start a database is approved, reserved, delegated to a worker and applied, and the board's record links to the result", async () => {
	const w = await world();
	const sub = ok(await w.submit());
	// Company hosting routes from the CEO up: $13 a month for three months is $39, within a director's $60, but no GM
	// or director approves company hosting.
	assert.deepEqual(sub.approvers, ["ceo"]);
	await approved(w, sub.plan);
	const reserved = ok(await w.x.reserve({ plan: sub.plan, at: T1 }));
	assert.equal(await w.stateOf(sub.plan), "reserved");
	// Treasury reserved the recurring cost rule's three months under the routed approver, naming only the entity.
	const months = (await s.admin.query("select amount_cents, approver, business, entity, vendor, subscription is not null as monthly from reservation where action_request = $1 order by month", [reserved.request])).rows;
	assert.deepEqual(months, [1, 2, 3].map(() => ({ amount_cents: "1300", approver: "ceo", business: null, entity: w.entity, vendor: "azure", monthly: true })));
	const g = ok(await w.x.delegate({ plan: sub.plan, by: w.role.ceo, worker: w.platformWorker, expires_at: hoursAfter(T1, 24), at: T1 }));
	assert.deepEqual(g.scope, { region: "eastus2", resources: [{ id: server, change: "start", size: "Standard_B1ms" }] });
	const azure = fakeAzure();
	const done = ok(await w.x.apply({ worker: w.platformWorker, target: { resource: server, change: "start", size: "Standard_B1ms" }, applier: azure, at: hoursAfter(T1, 1) }));
	assert.deepEqual(done, { plan: sub.plan, receipt: "arm-op-1", outcome: "succeeded", state: "applied" });
	assert.equal(azure.state.get(server), "running");
	assert.deepEqual(azure.calls, [{ resource: server, change: "start", size: "Standard_B1ms", region: "eastus2", idempotency_key: `${sub.plan}:${server}:start` }]);
	// The board's record links the plan, its votes and its request to the executor's result.
	const rec = ok(await w.x.record(sub.plan));
	assert.equal(rec.plan.state, "applied");
	assert.deepEqual(rec.votes.map((v) => [v.title, v.vote]), [["controller", "approve"], ["independent_reviewer", "approve"]]);
	assert.equal(rec.request, reserved.request);
	assert.equal(rec.reservations.length, 3);
	assert.equal(rec.grant?.worker, w.platformWorker);
	assert.deepEqual(rec.results.map((r) => [r.resource, r.change, r.receipt, r.outcome]), [[server, "start", "arm-op-1", "succeeded"]]);
	assert.deepEqual(await w.events(sub.plan), ["change.planned", "change.voted", "change.voted", "change.approved", "change.delegated", "change.applied"]);
	const applied = (await s.admin.query("select payload from event where type = 'change.applied' and payload ->> 'plan' = $1", [sub.plan])).rows[0].payload;
	assert.deepEqual([applied.request, applied.receipts], [reserved.request, ["arm-op-1"]]);
	// A retry of the same change finds the plan applied and no live grant: nothing reaches Azure again.
	assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target: { resource: server, change: "start", size: "Standard_B1ms" }, applier: azure, at: hoursAfter(T1, 2) })), "no_delegation");
	assert.equal(azure.calls.length, 1);
});

test("PR-09b Unit SOD-10: a plan its requester approved is refused, and treasury reserves nothing before the board approves", async () => {
	const w = await world();
	const sub = ok(await w.submit());
	assert.equal(reason(await w.x.vote({ plan: sub.plan, by: w.role.platform_lead, ballot: { vote: "approve" }, at: T1 })), "requester");
	assert.equal(reason(await w.x.vote({ plan: sub.plan, by: w.role.ceo, ballot: { vote: "approve" }, at: T1 })), "not_member");
	assert.equal(ok(await w.x.vote({ plan: sub.plan, by: w.role.controller, ballot: { vote: "approve" }, at: T1 })).state, "pending");
	assert.equal(reason(await w.x.vote({ plan: sub.plan, by: w.role.controller, ballot: { vote: "approve" }, at: T1 })), "already_voted");
	// The routed spend approval does not stand in for the board's.
	ok(await w.x.decideSpend({ plan: sub.plan, approver: w.role.ceo, outcome: approve(), at: T1 }));
	assert.equal(reason(await w.x.reserve({ plan: sub.plan, at: T1 })), "board_pending");
	assert.equal((await s.admin.query("select count(*)::int as n from reservation r join action_request q on q.id = r.action_request where q.action ->> 'plan' = $1", [sub.plan])).rows[0].n, 0);
	assert.equal(await w.stateOf(sub.plan), "submitted");
	// The second seat other than the requester's approves the plan, and treasury reserves.
	ok(await w.x.vote({ plan: sub.plan, by: w.role.independent_reviewer, ballot: { vote: "approve" }, at: T1 }));
	assert.equal(await w.stateOf(sub.plan), "approved");
	ok(await w.x.reserve({ plan: sub.plan, at: T1 }));
	assert.equal(await w.stateOf(sub.plan), "reserved");
});

test("PR-09b Unit: a worker without a delegation cannot change a resource", async () => {
	const w = await world();
	const sub = ok(await w.submit());
	await approved(w, sub.plan);
	ok(await w.x.reserve({ plan: sub.plan, at: T1 }));
	const azure = fakeAzure();
	const target = { resource: server, change: "start" as const, size: "Standard_B1ms" };
	// Reserved but not delegated: no worker holds a grant.
	assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target, applier: azure, at: T1 })), "no_delegation");
	// Only the CEO delegates company hosting, a worker receives it, and the grant ends no later than the plan.
	assert.equal(reason(await w.x.delegate({ plan: sub.plan, by: w.role.director, worker: w.platformWorker, expires_at: hoursAfter(T1, 24), at: T1 })), "wrong_issuer");
	assert.equal(reason(await w.x.delegate({ plan: sub.plan, by: w.role.ceo, worker: w.role.controller, expires_at: hoursAfter(T1, 24), at: T1 })), "not_a_worker");
	assert.equal(reason(await w.x.delegate({ plan: sub.plan, by: w.role.ceo, worker: w.platformWorker, expires_at: "2027-01-01T00:00:00.000Z" as Instant, at: T1 })), "bad_expiry");
	// The CEO issues the grant under its own owner-signed infra delegation: revoked, it issues nothing.
	const infraDelegation = (version: number, revoked: boolean) => signDocument({ role: w.role.ceo, kind: "infra", scope: { entity: w.entity }, limits: {}, version, revoked }, owner.privateKey);
	ok(await w.a.delegate(infraDelegation(2, true)));
	assert.equal(reason(await w.x.delegate({ plan: sub.plan, by: w.role.ceo, worker: w.platformWorker, expires_at: hoursAfter(T1, 24), at: T1 })), "no_delegation");
	ok(await w.a.delegate(infraDelegation(3, false)));
	ok(await w.x.delegate({ plan: sub.plan, by: w.role.ceo, worker: w.platformWorker, expires_at: hoursAfter(T1, 24), at: T1 }));
	// Another worker, and the named worker once its grant expired, hold no delegation.
	assert.equal(reason(await w.x.apply({ worker: w.stranger, target, applier: azure, at: hoursAfter(T1, 1) })), "no_delegation");
	assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target, applier: azure, at: hoursAfter(T1, 24) })), "no_delegation");
	assert.equal(azure.calls.length, 0);
	assert.equal((await s.admin.query("select count(*)::int as n from change_result where plan = $1", [sub.plan])).rows[0].n, 0);
	assert.equal(await w.stateOf(sub.plan), "delegated");
});

test("PR-09b Unit: a delegated worker cannot touch a resource the plan does not list", async () => {
	const w = await world();
	const sub = ok(await w.submit({ business: w.business }));
	// A venture's plan routes by the amount through the approver limits: $39 is past the GM's $20 and within the director's $60.
	assert.deepEqual(sub.approvers, ["director"]);
	await approved(w, sub.plan, w.role.director);
	ok(await w.x.reserve({ plan: sub.plan, at: T1 }));
	// The venture's own GM delegates to its own worker; a worker of no business is not this venture's.
	assert.equal(reason(await w.x.delegate({ plan: sub.plan, by: w.role.gm, worker: w.platformWorker, expires_at: hoursAfter(T1, 24), at: T1 })), "not_a_worker");
	ok(await w.x.delegate({ plan: sub.plan, by: w.role.gm, worker: w.ventureWorker, expires_at: hoursAfter(T1, 24), at: T1 }));
	const azure = fakeAzure();
	const at = hoursAfter(T1, 1);
	assert.equal(reason(await w.x.apply({ worker: w.ventureWorker, target: { resource: vault, change: "create", size: "standard" }, applier: azure, at })), "outside_plan");
	assert.equal(reason(await w.x.apply({ worker: w.ventureWorker, target: { resource: server, change: "remove", size: "Standard_B1ms" }, applier: azure, at })), "change_not_planned");
	assert.equal(reason(await w.x.apply({ worker: w.ventureWorker, target: { resource: server, change: "start", size: "Standard_D4s_v3" }, applier: azure, at })), "change_not_planned");
	assert.equal(azure.calls.length, 0);
	// A failed apply fails the plan and records the result.
	const failed = ok(await w.x.apply({ worker: w.ventureWorker, target: { resource: server, change: "start", size: "Standard_B1ms" }, applier: fakeAzure("failed"), at }));
	assert.deepEqual([failed.outcome, failed.state], ["failed", "failed"]);
	assert.deepEqual(await w.events(sub.plan), ["change.planned", "change.voted", "change.voted", "change.approved", "change.delegated", "change.failed"]);
});

test("PR-09b Unit: a CEO-only S1 change opens a board review due in one business day", async () => {
	for (const [tz, at, due] of [
		// Friday 16:30 UTC: Monday 16:30 in UTC, and Monday 01:30 in Tokyo, which is Sunday 16:30 UTC.
		["UTC", "2026-12-04T16:30:00.000Z", "2026-12-07T16:30:00.000Z"],
		["Asia/Tokyo", "2026-12-04T16:30:00.000Z", "2026-12-06T16:30:00.000Z"],
		// Thursday 10:00 UTC, Thursday 19:00 in Tokyo: Friday at the same time in both.
		["UTC", "2026-12-03T10:00:00.000Z", "2026-12-04T10:00:00.000Z"],
		["Asia/Tokyo", "2026-12-03T10:00:00.000Z", "2026-12-04T10:00:00.000Z"],
	] as const) {
		const w = await world({ tz });
		const ticket = newId("ticket") as TicketId;
		const minor = newId("ticket") as TicketId;
		await s.admin.query("insert into ticket (id, business, owner_role, severity) values ($1, $2, $3, 'S1'), ($4, $2, $3, 'S2')", [ticket, w.business, w.role.gm, minor]);
		const sub = ok(await w.submit({ business: w.business, incident: ticket }));
		const when = at as Instant;
		assert.equal(reason(await w.x.approveIncident({ plan: sub.plan, by: w.role.director, at: when })), "not_ceo");
		const review = ok(await w.x.approveIncident({ plan: sub.plan, by: w.role.ceo, at: when }));
		assert.deepEqual(review, { plan: sub.plan, ticket, approved_by: w.role.ceo, opened_at: when, due_at: due }, `${tz} ${at}`);
		assert.equal(await w.stateOf(sub.plan), "approved");
		const opened = (await s.admin.query("select payload from event where type = 'change.review_opened' and payload ->> 'plan' = $1", [sub.plan])).rows[0].payload;
		assert.deepEqual([opened.ticket, opened.due_at], [ticket, due]);
		// The board does not vote on a plan the CEO already approved.
		assert.equal(reason(await w.x.vote({ plan: sub.plan, by: w.role.controller, ballot: { vote: "approve" }, at: when })), "wrong_state");
		// An S2 ticket, a closed S1 ticket and a plan that cites none do not open the S1 path.
		const s2 = ok(await w.submit({ business: w.business, incident: minor }));
		assert.equal(reason(await w.x.approveIncident({ plan: s2.plan, by: w.role.ceo, at: when })), "not_s1");
		const none = ok(await w.submit({ business: w.business, rollback: "start the replica" }));
		assert.equal(reason(await w.x.approveIncident({ plan: none.plan, by: w.role.ceo, at: when })), "other_incident");
		const closed = ok(await w.submit({ business: w.business, incident: ticket, rollback: "restore the snapshot" }));
		const c = await s.control.connect();
		await c.query("begin");
		await c.query("select lock_chain_heads()");
		await c.query("select append_event($1, 'ticket.transitioned', $2, $3, (select id from policy_version where entity = $2), $4, $5)", [newId("event"), w.entity, w.business, { ticket, from: "open", to: "closed" }, w.role.gm]);
		await c.query("commit");
		c.release();
		assert.equal(reason(await w.x.approveIncident({ plan: closed.plan, by: w.role.ceo, at: when })), "incident_closed");
	}
});

test("G-55: a plan's reservation records its routed approver and counts toward the velocity cap like any agent approval", async () => {
	const w = await world();
	// Free cash is $400, so the pilot envelope is $200 and the CEO's limit $100. $30 a month of company hosting is $90
	// for three months: the CEO's approval.
	const big = ok(await w.submit(monthly(3000), "pilot"));
	assert.deepEqual(big.approvers, ["ceo"]);
	await approved(w, big.plan);
	ok(await w.x.reserve({ plan: big.plan, at: T1 }));
	// A venture's $5 a month plan routes to its GM, and its $15 would take agent approvals past the $100 cap.
	const small = ok(await w.submit({ business: w.business, ...monthly(500) }, "pilot"));
	assert.deepEqual(small.approvers, ["gm"]);
	await approved(w, small.plan, w.role.gm);
	assert.deepEqual(await w.x.reserve({ plan: small.plan, at: T1 }), { ok: false, reason: "treasury_rejected", treasury: "velocity_cap" });
	assert.equal(await w.stateOf(small.plan), "approved");
	// A second company plan with the same vendor is related spend: $90 + $15 is past the CEO's $100, so it goes to the owner.
	const more = ok(await w.submit(monthly(500), "pilot"));
	assert.deepEqual(more.approvers, ["owner"]);
});
