// Build plan PR-09b, gate G-55: change plans, the board's two of three, the scoped grant and the S1 path.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type BusinessId, type ChangePlanId, type LegalEntityId, newId, type RoleId, type TicketId } from "../ids.ts";
import type { RoleTitle } from "../authority/kinds.ts";
import type { Instant } from "../treasury/keys.ts";
import { approveS1, type BoardPolicy, boardState, type Incident, oneBusinessDayAfter, parseBoardPolicy, type Vote, voteRefusal } from "./board.ts";
import { type Applier, type ApplyCall, applyChange, changeRefusal, type InfraGrant, type Issuer, grantRefusal } from "./grant.ts";
import { type Actor, type ChangePlan, type ChangePlanBody, nextState, type PlanState, parsePlan, parseResourceId, planDigest, type ResourceId, templateSha } from "./plan.ts";

const root = new URL("../../../", import.meta.url).pathname;
const policy = ((): BoardPolicy => {
	const p = parseBoardPolicy(JSON.parse(readFileSync(`${root}spec/policy/operating.launch.json`, "utf8")).review_board);
	return p.ok ? p.value : assert.fail(p.errors.join("; "));
})();

const at = (s: string) => s as Instant;
const entity = newId("legal_entity") as LegalEntityId;
const venture = newId("business") as BusinessId;
const who = (title: RoleTitle): Actor => ({ role: newId("role") as RoleId, title });
const lead = who("platform_lead");
const controller = who("controller");
const reviewer = who("independent_reviewer");
const ceo = who("ceo");
const worker = who("worker");
const stranger = who("worker");
const ticket = newId("ticket") as TicketId;

const ARM = "/subscriptions/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0/resourceGroups/rg-office-dev/providers/";
const rid = (path: string): ResourceId => {
	const p = parseResourceId(ARM + path, "id");
	return p.ok ? p.value : assert.fail(p.errors.join("; "));
};
const server = rid("Microsoft.DBforPostgreSQL/flexibleServers/office-pg");
const vault = rid("Microsoft.KeyVault/vaults/office-kv");

const raw = (over: Record<string, unknown> = {}) => ({
	entity,
	business: null,
	provider: "azure",
	region: "eastus2",
	resources: [{ id: ARM + "Microsoft.DBforPostgreSQL/flexibleServers/office-pg", change: "start", size: "Standard_B1ms" }],
	cost: { terms: { period: "month", unit_cents: 1300, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 }, price_source: "fixture price list", priced_on: "2026-12-01" },
	lifetime: { removal_condition: "stop when the pilot closes" },
	data: ["business_internal"],
	network: { public_endpoint: false, egress: [] },
	rollback: "stop the server again",
	test: "control connects and runs select 1",
	incident: null,
	expires_at: "2026-12-31T00:00:00.000Z",
	...over,
});
const body = (over: Record<string, unknown> = {}): ChangePlanBody => {
	const p = parsePlan(raw(over));
	return p.ok ? p.value : assert.fail(p.errors.join("; "));
};
const plan = (over: Record<string, unknown> = {}, requester: Actor = lead): ChangePlan => {
	const b = body(over);
	return { id: newId("change_plan") as ChangePlanId, requester, digest: planDigest(b), body: b };
};
const vote = (p: ChangePlan, by: Actor, v: "approve" | "reject" | "return" = "approve"): Vote => {
	const base = { ...by, plan: p.id, digest: p.digest, at: at("2026-12-03T10:00:00.000Z") };
	if (v === "approve") return { ...base, vote: v };
	return v === "reject" ? { ...base, vote: v, checks: ["cost"] } : { ...base, vote: v, fields: ["rollback"] };
};
const grant = (p: ChangePlan, by: Actor, over: Partial<InfraGrant> = {}): InfraGrant => ({
	plan: p.id,
	digest: p.digest,
	worker: worker.role,
	scope: { region: p.body.region, resources: p.body.resources },
	issued_by: by.role,
	issued_at: at("2026-12-03T11:00:00.000Z"),
	expires_at: at("2026-12-04T11:00:00.000Z"),
	...over,
});
const NOW = at("2026-12-03T12:00:00.000Z");

// Control's check at the provider call, letting every call go: these tests are about the grant.
const pass = async () => null;

// A fake Azure Resource Manager: it records every call and keeps each resource's state.
function fakeAzure(): Applier & { calls: ApplyCall[]; state: Map<ResourceId, string> } {
	const calls: ApplyCall[] = [];
	const state = new Map<ResourceId, string>();
	return {
		calls,
		state,
		async apply(c) {
			calls.push(c);
			state.set(c.resource, c.change === "start" || c.change === "create" ? "running" : c.change === "stop" ? "stopped" : c.change === "remove" ? "gone" : c.size);
			return { receipt: `arm-op-${calls.length}`, outcome: "succeeded" };
		},
	};
}

test("L48: a resource names its infra template, the plan's digest covers it, and the call carries it with the template's JSON", async () => {
	const json = { parameters: { serverName: { type: "string" } }, resources: [] };
	const ref = { item: newId("library_item"), version: "1.0.0", sha256: templateSha(json), variables: { serverName: "office-pg" } };
	const res = (template: unknown) => ({ resources: [{ id: ARM + "Microsoft.DBforPostgreSQL/flexibleServers/office-pg", change: "start", size: "Standard_B1ms", template }] });
	const p = plan(res(ref));
	assert.deepEqual(p.body.resources[0]!.template, ref);
	assert.notEqual(p.digest, plan(res({ ...ref, sha256: templateSha({ ...json, resources: [{}] }) })).digest);
	assert.notEqual(p.digest, plan(res({ ...ref, variables: { serverName: "other" } })).digest);
	for (const bad of [{ ...ref, item: "x" }, { ...ref, sha256: "x" }, { ...ref, variables: { serverName: 1 } }, { ...ref, extra: 1 }]) assert.equal(parsePlan(raw(res(bad))).ok, false);
	const azure = fakeAzure();
	await applyChange(azure, worker.role, { resource: server, change: "start", size: "Standard_B1ms" }, [grant(p, ceo)], NOW, pass, json);
	await applyChange(azure, worker.role, { resource: server, change: "start", size: "Standard_B1ms" }, [grant(plan(), ceo)], NOW, pass, json);
	assert.deepEqual(azure.calls.map((c) => c.template), [{ ...ref, body: json }, null]);
});

test("PR-09b Unit SOD-10: a plan its requester approved is refused", () => {
	const p = plan();
	assert.equal(voteRefusal(p, vote(p, lead), [], policy), "requester");
	// The requester's approval counts for nothing: with one other approval the plan still waits for a second seat.
	assert.deepEqual(boardState(p, [vote(p, lead), vote(p, controller)], policy), { state: "pending", waiting: ["independent_reviewer"] });
	const approved = boardState(p, [vote(p, lead), vote(p, controller), vote(p, reviewer)], policy);
	assert.equal(approved.state, "approved");
	assert.deepEqual(approved.state === "approved" && approved.votes.map((v) => v.title), ["controller", "independent_reviewer"]);
});

test("PR-09b Unit: a worker without a delegation cannot change a resource", async () => {
	const p = plan({}, controller);
	const target = { resource: server, change: "start" as const, size: "Standard_B1ms" };
	const azure = fakeAzure();
	for (const grants of [[], [grant(p, ceo, { worker: stranger.role })], [grant(p, ceo, { expires_at: at("2026-12-03T11:30:00.000Z") })]]) {
		assert.deepEqual(await applyChange(azure, worker.role, target, grants, NOW, pass), { ok: false, reason: "no_delegation" });
	}
	assert.equal(azure.calls.length, 0);
	const done = await applyChange(azure, worker.role, target, [grant(p, ceo)], NOW, pass);
	assert.equal(done.ok && done.applied.outcome, "succeeded");
	assert.equal(azure.calls.length, 1);
});

test("PR-09b Unit: a delegated worker cannot touch a resource the plan does not list", async () => {
	const p = plan({}, controller);
	const azure = fakeAzure();
	const g = [grant(p, ceo)];
	assert.deepEqual(await applyChange(azure, worker.role, { resource: vault, change: "start", size: "Standard_B1ms" }, g, NOW, pass), { ok: false, reason: "outside_plan" });
	assert.deepEqual(changeRefusal(worker.role, { resource: server, change: "remove", size: "Standard_B1ms" }, g, NOW), { ok: false, reason: "change_not_planned" });
	assert.deepEqual(changeRefusal(worker.role, { resource: server, change: "start", size: "Standard_D4s_v3" }, g, NOW), { ok: false, reason: "change_not_planned" });
	assert.equal(azure.calls.length, 0);
	// ARM compares names case-insensitively, so another spelling of the listed id is the same resource.
	const upper = parseResourceId((ARM + "Microsoft.DBforPostgreSQL/flexibleServers/office-pg").toUpperCase(), "id");
	assert.ok(upper.ok);
	assert.equal(changeRefusal(worker.role, { resource: upper.value, change: "start", size: "Standard_B1ms" }, g, NOW).ok, true);
});

test("PR-09b Unit: a CEO-only S1 change opens a board review due in one business day", () => {
	const incident: Incident = { ticket, business: venture, severity: "S1", open: true };
	const p = plan({ business: venture, incident: ticket });
	// The same local time on the next Monday-to-Friday day in the control plane's time zone. Holidays count.
	for (const [tz, approvedAt, due] of [
		// UTC: Thursday to Friday, Friday to Monday, Saturday and Sunday to Monday.
		["UTC", "2026-12-03T10:00:00.000Z", "2026-12-04T10:00:00.000Z"],
		["UTC", "2026-12-04T16:30:00.000Z", "2026-12-07T16:30:00.000Z"],
		["UTC", "2026-12-05T09:00:00.000Z", "2026-12-07T09:00:00.000Z"],
		["UTC", "2026-12-06T23:59:59.000Z", "2026-12-07T23:59:59.000Z"],
		// Christmas Day is a Friday in 2026 and still a business day.
		["UTC", "2026-12-24T12:00:00.000Z", "2026-12-25T12:00:00.000Z"],
		// Asia/Tokyo, UTC+9: Friday 09:00 to Monday 09:00.
		["Asia/Tokyo", "2026-12-04T00:00:00.000Z", "2026-12-07T00:00:00.000Z"],
		// Friday 16:30 in UTC is Saturday 01:30 in Tokyo, so the review is due Monday 01:30 there, a Sunday in UTC.
		["Asia/Tokyo", "2026-12-04T16:30:00.000Z", "2026-12-06T16:30:00.000Z"],
		// Sunday 23:00 in UTC is Monday 08:00 in Tokyo, so the review is due Tuesday 08:00 there.
		["Asia/Tokyo", "2026-12-06T23:00:00.000Z", "2026-12-07T23:00:00.000Z"],
		// Thursday 20:00 in Tokyo to Friday 20:00.
		["Asia/Tokyo", "2026-12-03T11:00:00.000Z", "2026-12-04T11:00:00.000Z"],
	]) {
		const r = approveS1(p, ceo, incident, at(approvedAt as string), tz as string);
		assert.deepEqual(r, { ok: true, review: { plan: p.id, ticket, approved_by: ceo.role, opened_at: approvedAt, due_at: due } }, `${tz} ${approvedAt}`);
	}
	// A daylight saving change keeps the local time: Friday 10:00 in New York before the November change, Monday 10:00 after.
	assert.equal(oneBusinessDayAfter(at("2026-10-30T14:00:00.000Z"), "America/New_York"), "2026-11-02T15:00:00.000Z");
	// The change lands within a day before the due time: Friday 01:30 before it, Monday 01:30 after it.
	assert.equal(oneBusinessDayAfter(at("2026-10-30T05:30:00.000Z"), "America/New_York"), "2026-11-02T06:30:00.000Z");
	// A local time the change skips moves forward by the gap: Cairo's clocks go from Friday 00:00 to 01:00 on 24 April
	// 2026, so Thursday 00:30 is due Friday 01:30.
	assert.equal(oneBusinessDayAfter(at("2026-04-22T22:30:00.000Z"), "Africa/Cairo"), "2026-04-23T22:30:00.000Z");
	// A local time the change repeats is the earlier of the two: Cairo's clocks go back from Friday 00:00 to Thursday
	// 23:00 on 29 October 2026, so Wednesday 23:30 is due Thursday 23:30 at UTC+3, not an hour later at UTC+2.
	assert.equal(oneBusinessDayAfter(at("2026-10-28T20:30:00.000Z"), "Africa/Cairo"), "2026-10-29T20:30:00.000Z");
	assert.throws(() => oneBusinessDayAfter(at("2026-12-03T10:00:00.000Z"), "Mars/Olympus"));
	const T = at("2026-12-03T10:00:00.000Z");
	assert.deepEqual(approveS1(p, lead, incident, T, "UTC"), { ok: false, reason: "not_ceo" });
	assert.deepEqual(approveS1(plan({ incident: ticket }, ceo), ceo, incident, T, "UTC"), { ok: false, reason: "requester" });
	assert.deepEqual(approveS1(plan(), ceo, incident, T, "UTC"), { ok: false, reason: "other_incident" });
	assert.deepEqual(approveS1(p, ceo, { ...incident, severity: "S2" }, T, "UTC"), { ok: false, reason: "not_s1" });
	assert.deepEqual(approveS1(p, ceo, { ...incident, open: false }, T, "UTC"), { ok: false, reason: "incident_closed" });
	// Decision D5: a venture's plan cites an S1 ticket of its own venture, and company hosting's a ticket of any venture.
	const other = { ...incident, business: newId("business") as BusinessId };
	assert.deepEqual(approveS1(p, ceo, other, T, "UTC"), { ok: false, reason: "other_business" });
	assert.equal(approveS1(plan({ incident: ticket }), ceo, other, T, "UTC").ok, true);
});

test("PR-09b Result: a plan to start a database is approved, reserved, delegated to a worker and applied, and the board's record links to the result", async () => {
	const p = plan();
	let state: PlanState = "submitted";
	const step = (s: Parameters<typeof nextState>[1]) => {
		const n = nextState(state, s);
		state = n ?? assert.fail(`${s} from ${state}`);
	};
	const board = boardState(p, [vote(p, controller), vote(p, reviewer)], policy);
	assert.equal(board.state, "approved");
	step("approve");
	assert.equal(nextState(state, "delegate"), null, "nothing is delegated before treasury reserves the cost");
	step("reserve");
	const g = grant(p, ceo);
	assert.equal(grantRefusal(p, state, { ...ceo, business: null }, worker, g, []), null);
	step("delegate");
	const azure = fakeAzure();
	const result = await applyChange(azure, worker.role, { resource: server, change: "start", size: "Standard_B1ms" }, [g], NOW, pass);
	assert.ok(result.ok);
	step("apply");
	assert.equal(state, "applied");
	assert.equal(azure.state.get(server), "running");
	assert.deepEqual(azure.calls, [{ resource: server, change: "start", size: "Standard_B1ms", region: "eastus2", idempotency_key: `${p.id}:${server}:start`, template: null }]);
	// The board's record: the plan, the votes that approved it and the receipt of what applied.
	assert.deepEqual({ plan: result.plan, applied: result.applied }, { plan: p.id, applied: { receipt: "arm-op-1", outcome: "succeeded" } });
});

test("G-55: the board approves with two of three, rejects when two cannot approve, and returns named fields", () => {
	const p = plan({}, who("gm"));
	assert.deepEqual(boardState(p, [vote(p, lead, "reject")], policy), { state: "pending", waiting: ["controller", "independent_reviewer"] });
	assert.equal(boardState(p, [vote(p, lead, "reject"), vote(p, controller), vote(p, reviewer)], policy).state, "approved");
	assert.equal(boardState(p, [vote(p, lead, "reject"), vote(p, controller, "reject")], policy).state, "rejected");
	assert.deepEqual(boardState(p, [vote(p, lead, "return"), vote(p, controller, "reject")], policy), { state: "returned", fields: ["rollback"] });
	// A seat votes once, and a vote on another digest counts for nothing.
	assert.equal(voteRefusal(p, vote(p, controller), [vote(p, controller, "reject")], policy), "already_voted");
	assert.equal(voteRefusal(p, vote(p, ceo), [], policy), "not_member");
	const changed = plan({ region: "westus2" }, p.requester);
	assert.notEqual(changed.digest, p.digest);
	assert.equal(boardState({ ...changed, id: p.id }, [vote(p, controller), vote(p, reviewer)], policy).state, "pending");
});

test("G-55: a grant comes after the reservation, from the right issuer, for exactly the plan's scope and lifetime", () => {
	const company = plan({}, controller);
	const ok = grant(company, ceo);
	const ceoIssuer: Issuer = { ...ceo, business: null };
	assert.equal(grantRefusal(company, "reserved", ceoIssuer, worker, ok, []), null);
	assert.equal(grantRefusal(company, "approved", ceoIssuer, worker, ok, []), "not_reserved");
	const gm: Issuer = { ...who("gm"), business: venture };
	assert.equal(grantRefusal(company, "reserved", gm, worker, grant(company, gm), []), "wrong_issuer");
	assert.equal(grantRefusal(company, "reserved", ceoIssuer, lead, grant(company, ceo, { worker: lead.role }), []), "not_a_worker");
	const two = [...company.body.resources, { id: vault, change: "create" as const, size: "standard" }];
	assert.equal(grantRefusal(company, "reserved", ceoIssuer, worker, grant(company, ceo, { scope: { region: "eastus2", resources: two } }), []), "scope_not_plan");
	assert.equal(grantRefusal(company, "reserved", ceoIssuer, worker, grant(company, ceo, { scope: { region: "eastus2", resources: [] } }), []), "scope_not_plan");
	assert.equal(grantRefusal(company, "reserved", ceoIssuer, worker, grant(company, ceo, { scope: { region: "westus2", resources: company.body.resources } }), []), "scope_not_plan");
	assert.equal(grantRefusal(company, "reserved", ceoIssuer, worker, grant(company, ceo, { expires_at: at("2027-01-01T00:00:00.000Z") }), []), "bad_expiry");
	// A venture's plan: its own GM, or the CEO while no director is active.
	const ventured = plan({ business: venture }, controller);
	assert.equal(grantRefusal(ventured, "reserved", gm, worker, grant(ventured, gm), []), null);
	assert.equal(grantRefusal(ventured, "reserved", { ...gm, business: newId("business") as BusinessId }, worker, grant(ventured, gm), []), "wrong_issuer");
	assert.equal(grantRefusal(ventured, "reserved", ceoIssuer, worker, grant(ventured, ceo), []), null);
	assert.equal(grantRefusal(ventured, "reserved", ceoIssuer, worker, grant(ventured, ceo), ["director"]), "wrong_issuer");
});

test("G-55: a plan with a missing or unknown field, or a resource named twice, does not parse", () => {
	const { rollback: _, ...missing } = raw();
	assert.equal(parsePlan(missing).ok, false);
	assert.equal(parsePlan(raw({ approved_by: ceo.role })).ok, false);
	const twice = [raw().resources[0], { id: (ARM + "Microsoft.DBforPostgreSQL/flexibleServers/OFFICE-PG"), change: "stop", size: "Standard_B1ms" }];
	assert.equal(parsePlan(raw({ resources: twice })).ok, false);
	assert.equal(parsePlan(raw({ resources: [] })).ok, false);
	assert.equal(parsePlan(raw({ resources: [{ id: `${ARM}Microsoft.Sql/servers/a?api-version=1`, change: "create", size: "s" }] })).ok, false);
	assert.deepEqual(policy, { members: ["platform_lead", "controller", "independent_reviewer"], approvals_required: 2 });
	assert.equal(parseBoardPolicy({ members: ["controller", "controller"], approvals_required: 2 }).ok, false);
});
