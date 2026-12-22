// Build plan PR-09b, gate G-55, on Postgres. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/infra/infra.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { after, before, test } from "../../db/db-test.ts";
import type { DecisionOutcome } from "../../core/authority/decision.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BoardPolicy, parseBoardPolicy } from "../../core/infra/board.ts";
import type { Applier, ApplyCall } from "../../core/infra/grant.ts";
import { parsePlan, parseResourceId, planDigest, type ResourceId, templateSha } from "../../core/infra/plan.ts";
import { type ActionRequestId, type BusinessId, type ChangePlanId, type LegalEntityId, newId, type ReservationId, type RoleId, type TaskId, type TicketId } from "../../core/ids.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import type { Category } from "../../core/treasury/policy.ts";
import { fund, hoursAfter, type Scratch, scratch, vectors, type World } from "../treasury/fixture.ts";
import { openTreasury, treasury } from "../treasury/treasury.ts";
import { authority } from "../authority/authority.ts";
import { loop } from "../loop/store.ts";
import { infra, type InfraPort, type Reconciled } from "./infra.ts";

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

// A fake Azure Resource Manager: it records every call and keeps each resource's state. Like the executor's applier,
// it runs the check it is handed before the call, and a refusal stops the call.
function fakeAzure(outcome: "succeeded" | "failed" = "succeeded"): Applier & { calls: ApplyCall[]; state: Map<ResourceId, string> } {
	const calls: ApplyCall[] = [];
	const state = new Map<ResourceId, string>();
	return {
		calls,
		state,
		async apply(c, recheck) {
			const refused = await recheck();
			if (refused) return { outcome: "refused", refused };
			calls.push(c);
			if (outcome === "succeeded") state.set(c.resource, c.change === "start" || c.change === "create" ? "running" : c.change === "stop" ? "stopped" : c.change === "remove" ? "gone" : c.size);
			return { receipt: `arm-op-${calls.length}`, outcome };
		},
	};
}

// An applier whose provider call, once the check at the call lets it go, takes long enough for `during` to run.
const going = (during: () => Promise<unknown>, inner: Applier = fakeAzure()): Applier => ({
	async apply(c, recheck) {
		const refused = await recheck();
		if (refused) return { outcome: "refused", refused };
		await during();
		return inner.apply(c, async () => null);
	},
});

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
	// A board seat votes on a plan under its own infra delegation.
	for (const t of ["controller", "independent_reviewer", "platform_lead"] as const) ok(await a.delegate(signDocument({ role: role[t], kind: "infra", scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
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
	return { entity, business, role, ventureWorker, platformWorker, stranger, ventureTask, companyTask, a, x, plan, submit, events, stateOf };
}
type W = Awaited<ReturnType<typeof world>>;

// The board's two of three, then the routed spend approver, then treasury.
async function approved(w: W, plan: ChangePlanId, spender: RoleId = w.role.ceo, until: Instant = WEEK) {
	ok(await w.x.vote({ plan, by: w.role.controller, ballot: { vote: "approve" }, at: T1 }));
	assert.equal(ok(await w.x.vote({ plan, by: w.role.independent_reviewer, ballot: { vote: "approve" }, at: T1 })).state, "approved");
	ok(await w.x.decideSpend({ plan, approver: spender, outcome: approve(until), at: T1 }));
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
	assert.deepEqual(azure.calls, [{ resource: server, change: "start", size: "Standard_B1ms", region: "eastus2", idempotency_key: `${sub.plan}:${server}:start`, template: null }]);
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

// An `infra` library version with its JSON template, written as the library leaves an approved one (L48).
const APP = { $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#", contentVersion: "1.0.0.0", parameters: { serverName: { type: "string" } }, resources: [] };
async function infraItem(w: W, o: { business?: BusinessId | null; status?: "draft" | "approved"; template?: Record<string, unknown> } = {}) {
	const item = newId("library_item");
	const t = o.template ?? APP;
	await s.admin.query("insert into library_item (id, name, entity, kind, business) values ($1, $2, $3, 'infra', $4)", [item, `server-${item.slice(-6).toLowerCase()}`, w.entity, o.business ?? null]);
	await s.admin.query(
		`insert into library_version (item, version, status, title, description, owner_role, author, license, files, variables, provenance, submitted_at, template)
		values ($1, '1.0.0', 'draft', 'A server', 'A server, started.', $2, $2, 'company-owned', $3, $4, '{}', $5, $6)`,
		[item, w.role.platform_lead, JSON.stringify([{ path: "template.json", sha256: templateSha(t) }]), Object.keys(t.parameters as object), T0, JSON.stringify(t)],
	);
	if ((o.status ?? "approved") === "approved") await s.admin.query("update library_version set status = 'approved', reviewer = $2, approved_at = $3 where item = $1", [item, w.role.controller, T0]);
	return { item, version: "1.0.0", sha256: templateSha(t), variables: { serverName: "office-pg" } };
}

test("L48: a plan's resource names an approved infra template by its SHA-256, under the plan's digest, and apply hands the executor that template", async () => {
	const w = await world();
	const ref = await infraItem(w);
	const res = (template: unknown) => ({ resources: [{ id: ARM + "Microsoft.DBforPostgreSQL/flexibleServers/office-pg", change: "start", size: "Standard_B1ms", template }] });
	const other = { ...APP, resources: [{ type: "Microsoft.Network/dnsZones", name: "x" }] };
	assert.deepEqual(
		[
			reason(await w.submit(res({ ...ref, item: newId("library_item") }))),
			reason(await w.submit(res({ ...ref, sha256: templateSha(other) }))),
			reason(await w.submit(res({ ...ref, variables: { serverName: "x", image: "y" } }))),
			reason(await w.submit(res(await infraItem(w, { status: "draft" })))),
			reason(await w.submit(res(await infraItem(w, { business: w.business })))),
			reason(await w.submit(res({ ...ref, sha256: "A".repeat(64) }))),
		],
		["unknown_template", "template_mismatch", "wrong_variables", "template_not_approved", "unknown_template", "invalid_plan"],
	);
	// The digest covers the reference: the same plan naming another template is another digest.
	const body = (t: unknown) => (parsePlan(w.plan(res(t))) as { ok: true; value: never }).value;
	assert.notEqual(planDigest(body(ref)), planDigest(body({ ...ref, variables: { serverName: "other" } })));
	const sub = ok(await w.submit(res(ref)));
	await approved(w, sub.plan);
	ok(await w.x.reserve({ plan: sub.plan, at: T1 }));
	ok(await w.x.delegate({ plan: sub.plan, by: w.role.ceo, worker: w.platformWorker, expires_at: hoursAfter(T1, 24), at: T1 }));
	const azure = fakeAzure();
	const target = { resource: server, change: "start" as const, size: "Standard_B1ms" };
	ok(await w.x.apply({ worker: w.platformWorker, target, applier: azure, at: hoursAfter(T1, 1) }));
	assert.deepEqual(azure.calls.map((c) => c.template), [{ ...ref, body: APP }]);
});

test("L48: a template withdrawn after the board's approval is not handed over, and no call goes", async () => {
	const w = await world();
	const ref = await infraItem(w);
	const sub = ok(await w.submit({ resources: [{ id: ARM + "Microsoft.DBforPostgreSQL/flexibleServers/office-pg", change: "start", size: "Standard_B1ms", template: ref }] }));
	await approved(w, sub.plan);
	ok(await w.x.reserve({ plan: sub.plan, at: T1 }));
	ok(await w.x.delegate({ plan: sub.plan, by: w.role.ceo, worker: w.platformWorker, expires_at: hoursAfter(T1, 24), at: T1 }));
	await s.admin.query("update library_version set status = 'withdrawn', withdrawn_reason = 'found wrong' where item = $1", [ref.item]);
	const azure = fakeAzure();
	assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target: { resource: server, change: "start", size: "Standard_B1ms" }, applier: azure, at: hoursAfter(T1, 1) })), "template_unavailable");
	assert.deepEqual([azure.calls.length, await w.stateOf(sub.plan)], [0, "delegated"]);
});

test("L131: a removal may name the template version that made its resource after that was replaced, and only one that names the resource's type", async () => {
	const w = await world();
	const removes = (template: unknown) => ({ resources: [{ id: ARM + "Microsoft.DBforPostgreSQL/flexibleServers/office-pg", change: "remove", size: "Standard_B1ms", template }] });
	assert.equal(reason(await w.submit(removes(await infraItem(w)))), "template_mismatch", "the template makes no such server, so it names no api-version for one");
	const pg = { ...APP, resources: [{ type: "Microsoft.DBforPostgreSQL/flexibleServers", apiVersion: "2024-08-01", name: "[parameters('serverName')]" }] };
	assert.equal(reason(await w.submit(removes(await infraItem(w, { status: "draft", template: pg })))), "template_not_approved");
	const ref = await infraItem(w, { template: pg });
	await s.admin.query("update library_version set status = 'withdrawn', withdrawn_reason = 'a newer one replaced it' where item = $1", [ref.item]);
	const sub = ok(await w.submit(removes(ref)));
	await approved(w, sub.plan);
	ok(await w.x.reserve({ plan: sub.plan, at: T1 }));
	ok(await w.x.delegate({ plan: sub.plan, by: w.role.ceo, worker: w.platformWorker, expires_at: hoursAfter(T1, 24), at: T1 }));
	// The executor gets the template with the removal, and again with the lookup of one whose answer was lost.
	const f = fakePort();
	f.lose = true;
	await w.x.drive({ port: f.port, at: hoursAfter(T1, 1) });
	const seen: ApplyCall[] = [];
	await w.x.drive({ port: { ...f.port, reconcile: async (a) => (seen.push(...a.map((x) => x.call)), f.port.reconcile(a)) }, at: hoursAfter(T1, 1) });
	assert.deepEqual([...f.posts, ...seen].map((c) => [c.change, c.template]), [["remove", { ...ref, body: pg }], ["remove", { ...ref, body: pg }]]);
});

// The executor's /infra/apply and /infra/reconcile as control's minute driver reaches them (L45). Each POST is counted.
// `deployments` is the fake Resource Manager's record of each change by its idempotency key, which reconcile's lookup
// reads. `lose` makes a change land and its answer go missing, with the deployment still running.
function fakePort() {
	const f = { posts: [] as ApplyCall[], lookups: 0, deployments: new Map<string, "running" | "succeeded" | "failed">(), lose: false, port: undefined as unknown as InfraPort };
	f.port = {
		async apply(call) {
			f.posts.push(call);
			f.deployments.set(call.idempotency_key, f.lose ? "running" : "succeeded");
			if (f.lose) throw new Error("the executor answered /infra/apply with 502");
			return { receipt: `deployment/${call.idempotency_key}`, outcome: "succeeded" };
		},
		async reconcile(attempts) {
			f.lookups += attempts.length;
			return attempts.map(({ call }): Reconciled => {
				const d = f.deployments.get(call.idempotency_key);
				if (d === "running") return { call, outcome: "running" };
				return d ? { call, outcome: d, receipt: `deployment/${call.idempotency_key}` } : { call, outcome: "withdrawn" };
			});
		},
	};
	return f;
}

test("L45: control's minute driver applies a delegated plan once through the executor's port, and the next minute sends nothing", async () => {
	const w = await world();
	const { plan } = await delegated(w);
	const f = fakePort();
	const first = await w.x.drive({ port: f.port, at: hoursAfter(T1, 1) });
	assert.deepEqual(first, { applied: [{ plan, resource: server, result: "succeeded, plan applied" }], reconciled: [] });
	assert.deepEqual(
		f.posts.map((c) => [c.resource, c.change, c.idempotency_key]),
		[[server, "start", `${plan}:${server}:start`]],
	);
	assert.deepEqual(await w.x.drive({ port: f.port, at: hoursAfter(T1, 1) }), { applied: [], reconciled: [] });
	assert.deepEqual([f.posts.length, f.lookups, await w.stateOf(plan), await resultsOf(plan)], [1, 0, "applied", 1]);
});

test("L45: a plan whose change is in flight is not sent again, and reconciliation finds its lost answer by lookup and records it", async () => {
	const w = await world();
	const { plan } = await delegated(w);
	const f = fakePort();
	f.lose = true;
	const lost = await w.x.drive({ port: f.port, at: hoursAfter(T1, 1) });
	assert.match(lost.applied[0]!.result, /^no answer: the executor answered \/infra\/apply with 502/);
	f.lose = false;
	// The deployment is still running: the next minute looks it up, leaves it in flight and sends nothing.
	assert.deepEqual(await w.x.drive({ port: f.port, at: hoursAfter(T1, 1) }), { applied: [], reconciled: [{ plan, resource: server, outcome: "running" }] });
	assert.deepEqual([f.posts.length, await w.stateOf(plan), await resultsOf(plan)], [1, "delegated", 0]);
	// It ended: the lookup's answer is recorded as the applier's would have been, and the plan is applied.
	f.deployments.set(`${plan}:${server}:start`, "succeeded");
	assert.deepEqual(await w.x.drive({ port: f.port, at: hoursAfter(T1, 1) }), { applied: [], reconciled: [{ plan, resource: server, outcome: "succeeded" }] });
	const receipts = (await s.admin.query("select receipt, outcome from change_result where plan = $1", [plan])).rows;
	assert.deepEqual([f.posts.length, await w.stateOf(plan), receipts], [1, "applied", [{ receipt: `deployment/${plan}:${server}:start`, outcome: "succeeded" }]]);
	// A lost answer whose deployment never landed is withdrawn by the lookup, and the same minute sends the change again.
	const v = await world();
	const again = await delegated(v);
	const g = fakePort();
	g.lose = true;
	await v.x.drive({ port: g.port, at: hoursAfter(T1, 1) });
	g.lose = false;
	g.deployments.clear();
	const retried = await v.x.drive({ port: g.port, at: hoursAfter(T1, 2) });
	assert.deepEqual(retried, { applied: [{ plan: again.plan, resource: server, result: "succeeded, plan applied" }], reconciled: [{ plan: again.plan, resource: server, outcome: "withdrawn" }] });
	assert.equal(g.posts.length, 2);
});

test("L45: an owner stop, a hold or a released reservation makes no POST, and so does a stop placed after apply's checks, right before the handover", async () => {
	const at = hoursAfter(T1, 2);
	for (const [name, place, want] of [
		["the owner stop of the entity", (w: W) => w.a.stop({ scope: { scope: "entity", entity: w.entity }, owner: w.role.owner, at: hoursAfter(T1, 1) }).then(ok), ["refused blocked", "delegated"]],
		["a treasury hold on the entity", (w: W) => w.a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "treasury", by: w.role.controller, at: hoursAfter(T1, 1) }).then(ok), ["refused blocked", "delegated"]],
		[
			"a released reservation",
			async (w: W, plan: ChangePlanId) => {
				const id = (await s.admin.query("select r.id from reservation r join action_request q on q.id = r.action_request where q.action ->> 'plan' = $1 order by r.month nulls first limit 1", [plan])).rows[0].id;
				assert.equal((await treasury(s.control, w.entity).release({ key: `test/${id}`, reservation: id, at: hoursAfter(T1, 1) })).kind, "applied");
			},
			["refused recheck_failed", "failed"],
		],
		[
			// The stop comes once apply's checks committed the change's in-flight row: only the check right before the
			// handover can stop it.
			"a stop placed right after the in-flight row",
			async (w: W, plan: ChangePlanId) => {
				const fn = `stop_after_${plan}`;
				await s.admin.query(
					`create function "${fn}"() returns trigger language plpgsql security definer as $f$ begin insert into hold (id, scope, scope_ref, class, placed_by, placed_at) values ('${newId("hold")}', 'entity', '${w.entity}', 'stop', '${w.role.owner}', new.started_at); return new; end $f$`,
				);
				await s.admin.query(`create trigger "${fn}" after insert on change_attempt for each row when (new.plan = '${plan}') execute function "${fn}"()`);
			},
			["refused blocked", "delegated"],
		],
	] as const) {
		const w = await world();
		const { plan } = await delegated(w);
		await place(w, plan);
		const f = fakePort();
		const r = await w.x.drive({ port: f.port, at });
		assert.deepEqual([r.applied.map((x) => x.result), f.posts.length, await w.stateOf(plan), await resultsOf(plan)], [[want[0]], 0, want[1], 0], name);
	}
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
		// The stored review, which the board's record reads, is due at the same time.
		assert.equal(ok(await w.x.record(sub.plan)).review?.due_at, due, `${tz} ${at}`);
		// The board does not vote on a plan the CEO already approved.
		assert.equal(reason(await w.x.vote({ plan: sub.plan, by: w.role.controller, ballot: { vote: "approve" }, at: when })), "wrong_state");
		// An S2 ticket, a closed S1 ticket and a plan that cites none do not open the S1 path.
		const s2 = ok(await w.submit({ business: w.business, incident: minor }));
		assert.equal(reason(await w.x.approveIncident({ plan: s2.plan, by: w.role.ceo, at: when })), "not_s1");
		const none = ok(await w.submit({ business: w.business, rollback: "start the replica" }));
		assert.equal(reason(await w.x.approveIncident({ plan: none.plan, by: w.role.ceo, at: when })), "other_incident");
		const closed = ok(await w.submit({ business: w.business, incident: ticket, rollback: "restore the snapshot" }));
		await end(ticket, w.business, "closed", minor);
		assert.equal(reason(await w.x.approveIncident({ plan: closed.plan, by: w.role.ceo, at: when })), "incident_closed");
	}
});

// Moves a ticket to an end state, or to verifying, through the moves ticket_rules() allows, writing what control's moves
// write.
async function end(ticket: TicketId, business: BusinessId, state: "verifying" | "closed" | "duplicate" | "wont_fix", other: TicketId) {
	const set = (sql: string, values: unknown[] = []) => s.admin.query(`update ticket set ${sql} where id = $1`, [ticket, ...values]);
	// Triage gives an S1 its due time and its P0 task, a live developer.fix_s1_ticket task of its venture for it.
	const type = (await s.admin.query("insert into task_type (id, name, automation_level) values ($1, 'developer.fix_s1_ticket', 'manual') on conflict (name) do update set name = excluded.name returning id", [newId("task_type")])).rows[0].id;
	const p0 = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline, input) select $1, business, $2, owner_role, now() + interval '1 day', jsonb_build_object('ticket', id) from ticket where id = $3", [p0, type, ticket]);
	await set("state = 'triaged', due_at = now() + interval '1 day', p0_task = $2", [p0]);
	if (state === "wont_fix") return set("state = 'wont_fix', reason = 'not reproducible'");
	if (state === "duplicate") return set("state = 'duplicate', duplicate_of = $2", [other]);
	const qa = newId("role");
	await s.admin.query("insert into role values ($1, $2, 'qa')", [qa, business]);
	for (const move of ["state = 'in_progress', claimed_by = owner_role", "state = 'in_review', pull_request = 'PR 1'", "state = 'verifying', released_in = 'v1'"]) await set(move);
	if (state === "verifying") return;
	return set("state = 'closed', verified_by = $2, verified_on = 'v1'", [qa]);
}

// Batch 2 combine fixer F (final verifier v19): a ticket in verifying is open (core/tickets OPEN, as board's rules read
// it), so an S1 whose fix shipped and waits for its check still opens the S1 path.
test("PR-09b Unit: an S1 ticket in verifying is open, so a plan that cites it opens the S1 path", async () => {
	const w = await world();
	const [ticket, other] = [newId("ticket"), newId("ticket")] as [TicketId, TicketId];
	await s.admin.query("insert into ticket (id, business, owner_role, severity) values ($1, $3, $4, 'S1'), ($2, $3, $4, 'S2')", [ticket, other, w.business, w.role.gm]);
	await end(ticket, w.business, "verifying", other);
	const plan = ok(await w.submit({ business: w.business, incident: ticket }));
	assert.equal(ok(await w.x.approveIncident({ plan: plan.plan, by: w.role.ceo, at: T1 })).ticket, ticket);
});

// Board's S1 rules call a ticket open in core/tickets' OPEN states; infra reads the same state, not the event log.
for (const state of ["closed", "duplicate", "wont_fix"] as const)
	test(`PR-09b Unit: an S1 ticket that ended ${state} opens no S1 path, and one a ticket.transitioned event alone names closed still does`, async () => {
		const w = await world();
		const [ticket, other, evented] = [newId("ticket"), newId("ticket"), newId("ticket")] as TicketId[];
		await s.admin.query("insert into ticket (id, business, owner_role, severity) values ($1, $4, $5, 'S1'), ($2, $4, $5, 'S2'), ($3, $4, $5, 'S1')", [ticket, other, evented, w.business, w.role.gm]);
		await end(ticket as TicketId, w.business, state, other as TicketId);
		const ended = ok(await w.submit({ business: w.business, incident: ticket }));
		assert.equal(reason(await w.x.approveIncident({ plan: ended.plan, by: w.role.ceo, at: T1 })), "incident_closed");
		const c = await s.control.connect();
		await c.query("begin");
		await c.query("select lock_chain_heads()");
		await c.query("select append_event($1, 'ticket.transitioned', $2, $3, (select id from policy_version where entity = $2), $4, $5)", [newId("event"), w.entity, w.business, { ticket: evented, from: "new", to: "closed" }, w.role.gm]);
		await c.query("commit");
		c.release();
		const live = ok(await w.submit({ business: w.business, incident: evented, rollback: "restore the snapshot" }));
		assert.equal(ok(await w.x.approveIncident({ plan: live.plan, by: w.role.ceo, at: T1 })).ticket, evented);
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

// A one-off cost, which treasury reserves as one reservation.
const once = (unit_cents: number) => ({ cost: { terms: { period: "once", unit_cents, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 }, price_source: "Azure Retail Prices API", priced_on: "2026-12-07" } });
const start = { resource: server, change: "start" as const, size: "Standard_B1ms" };
const reservationsOf = async (plan: ChangePlanId) =>
	(await s.admin.query("select r.state from reservation r join action_request q on q.id = r.action_request where q.action ->> 'plan' = $1 order by r.month nulls first", [plan])).rows.map((r) => r.state);
const resultsOf = async (plan: ChangePlanId) => (await s.admin.query("select count(*)::int as n from change_result where plan = $1", [plan])).rows[0].n;

// A company plan delegated to the platform worker until `until`, a day after T1 unless the test says. Each $39 plan
// fits the $60 tools envelope once, so a second one takes the pilot envelope.
async function delegated(w: W, over: Record<string, unknown> = {}, category: Category = "tools", until: Instant = hoursAfter(T1, 24)) {
	const sub = ok(await w.submit(over, category));
	await approved(w, sub.plan);
	const reserved = ok(await w.x.reserve({ plan: sub.plan, at: T1 }));
	ok(await w.x.delegate({ plan: sub.plan, by: w.role.ceo, worker: w.platformWorker, expires_at: until, at: T1 }));
	return { plan: sub.plan, request: reserved.request };
}

test("PR-09b B1: an owner stop or a hold over the plan stops its change before the applier, as it stops a capability", async () => {
	// apply's own check stops the change before any attempt is written, not only the applier's check at the call.
	const blocked = ["blocked", 0, 0, "delegated", 0];
	const attemptsOf = async (plan: ChangePlanId) => (await s.admin.query("select count(*)::int as n from change_attempt where plan = $1", [plan])).rows[0].n;
	// What each guard does to company hosting's plan and to the venture's. A hold on the venture's infra.change class
	// covers the venture's plan, not company hosting's.
	for (const [name, place, company] of [
		["the owner stop of the entity", (w: W) => w.a.stop({ scope: { scope: "entity", entity: w.entity }, owner: w.role.owner, at: hoursAfter(T1, 1) }), blocked],
		["a treasury hold on the entity", (w: W) => w.a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "treasury", by: w.role.controller, at: hoursAfter(T1, 1) }), blocked],
		["a hold on the venture's infra changes", (w: W) => w.a.placeHold({ scope: { scope: "action_class", business: w.business, kind: "infra.change" }, class: "compliance", by: w.role.controller, at: hoursAfter(T1, 1) }), ["ok", 1, 1, "applied", 1]],
	] as const) {
		const w = await world();
		const { plan } = await delegated(w);
		const venture = await delegatedVenture(w);
		ok(await place(w));
		for (const [p, worker, want] of [
			[plan, w.platformWorker, company],
			[venture, w.ventureWorker, blocked],
		] as const) {
			const azure = fakeAzure();
			const r = await w.x.apply({ worker, target: start, applier: azure, at: hoursAfter(T1, 2) });
			assert.deepEqual([reason(r), azure.calls.length, await resultsOf(p), await w.stateOf(p), await attemptsOf(p)], want, `${name}: ${p === plan ? "company hosting" : "the venture"}`);
		}
	}
});

test("PR-12h: a hold or open suspense that comes after apply's checks stops the provider call at the applier's check, and the change is withdrawn, not in flight", async () => {
	for (const [name, place, want] of [
		["a treasury hold on the entity", (w: W) => w.a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "treasury", by: w.role.controller, at: hoursAfter(T1, 1) }), "blocked"],
		["open suspense", (w: W) => treasury(s.control, w.entity).post({ type: "suspense.opened", id: `${w.entity}/line`, item: `${w.entity}/line`, amount: 900, owner: w.role.controller, deadline: hoursAfter(T1, 48), at: T1 } as never), "recheck_failed"],
	] as const) {
		const w = await world();
		const { plan } = await delegated(w);
		const azure = fakeAzure();
		// It comes after apply found nothing to stop the change, and before the applier's call.
		const late: Applier = {
			async apply(c, recheck) {
				await place(w);
				return azure.apply(c, recheck);
			},
		};
		const r = await w.x.apply({ worker: w.platformWorker, target: start, applier: late, at: hoursAfter(T1, 1) });
		const withdrawn = (await s.admin.query("select withdrawn_at is not null as w from change_attempt where plan = $1", [plan])).rows.map((x) => x.w);
		assert.deepEqual([reason(r), azure.calls.length, await resultsOf(plan), await w.stateOf(plan), withdrawn], [want, 0, 0, "delegated", [true]], name);
		// A retry meets the same stop, not in_flight: no call of the change went.
		assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 2) })), want, name);
	}
});

// A venture plan delegated by its GM to its own worker until a day after T1. Its director approved the spend until
// `until`.
async function delegatedVenture(w: W, until: Instant = WEEK) {
	const sub = ok(await w.submit({ business: w.business }, "pilot"));
	await approved(w, sub.plan, w.role.director, until);
	ok(await w.x.reserve({ plan: sub.plan, at: T1 }));
	ok(await w.x.delegate({ plan: sub.plan, by: w.role.gm, worker: w.ventureWorker, expires_at: hoursAfter(T1, 24), at: T1 }));
	return sub.plan;
}

test("PR-09b B1: the write freeze stops an infra change before the applier", async () => {
	const w = await world();
	const { plan } = await delegated(w);
	const azure = fakeAzure();
	await s.admin.query("update write_freeze set frozen = true");
	try {
		await assert.rejects(w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 1) }), /writes are frozen/);
	} finally {
		await s.admin.query("update write_freeze set frozen = false");
	}
	assert.deepEqual([azure.calls.length, await resultsOf(plan), await w.stateOf(plan)], [0, 0, "delegated"]);
});

test("PR-09b B2: an infra change takes no capability, so no capability's expiry frees its cost, and control's restart keeps a live plan's reservation", async () => {
	const w = await world();
	const { plan, request } = await delegated(w, once(1300));
	assert.equal(reason(await w.a.issue({ request, at: T1 })), "no_capability");
	assert.equal(reason(await w.a.issue({ request, at: hoursAfter(T1, 1) })), "no_capability");
	assert.equal((await s.admin.query("select count(*)::int as n from capability where action_request = $1", [request])).rows[0].n, 0);
	assert.deepEqual(await reservationsOf(plan), ["open"]);
	// treasury.recover() runs at every control start: a delegated plan's reservation, then an applied one's, stays open.
	assert.deepEqual(await treasury(s.control, w.entity).recover(hoursAfter(T1, 1)), []);
	ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: fakeAzure(), at: hoursAfter(T1, 1) }));
	assert.deepEqual(await treasury(s.control, w.entity).recover(hoursAfter(T1, 2)), []);
	assert.deepEqual([await reservationsOf(plan), await w.stateOf(plan)], [["open"], "applied"]);
});

test("PR-09b B3 (D3): the spend approver of a plan's cost decides under its spend delegation, which its infra delegation does not stand in for", async () => {
	const w = await world();
	const sub = ok(await w.submit());
	const sign = async (kind: string, version: number, revoked: boolean) => ok(await w.a.delegate(signDocument({ role: w.role.ceo, kind, scope: { entity: w.entity }, limits: {}, version, revoked }, owner.privateKey)));
	await sign("spend", 2, true);
	assert.equal(reason(await w.x.decideSpend({ plan: sub.plan, approver: w.role.ceo, outcome: approve(), at: T1 })), "no_delegation");
	await sign("spend", 3, false);
	await sign("infra", 2, true);
	ok(await w.x.decideSpend({ plan: sub.plan, approver: w.role.ceo, outcome: approve(), at: T1 }));
});

test("PR-09b S1: a plan whose request authority refuses stores nothing: no change_plan row and no change.planned event", async () => {
	const w = await world();
	const stored = async () => [
		(await s.admin.query("select count(*)::int as n from change_plan where entity = $1", [w.entity])).rows[0].n,
		(await s.admin.query("select count(*)::int as n from event where entity = $1 and type = 'change.planned'", [w.entity])).rows[0].n,
	];
	// Company hosting under a venture's task, and a ceiling that is no ceiling id.
	assert.equal(reason(await w.x.submit({ requester: w.role.platform_lead, task: w.ventureTask, plan: w.plan(), category: "tools", at: T1 })), "wrong_business");
	assert.equal(reason(await w.x.submit({ requester: w.role.platform_lead, task: w.companyTask, plan: w.plan(), category: "tools", ceilings: ["not-a-ceiling"] as never, at: T1 })), "invalid_draft");
	assert.deepEqual(await stored(), [0, 0]);
	ok(await w.submit());
	assert.deepEqual(await stored(), [1, 1]);
});

test("PR-09b S2: a plan past its expiry moves to expired and frees its cost, and a daily run takes the step once", async () => {
	const w = await world();
	const late = ok(await w.submit({ expires_at: hoursAfter(T1, 5) }));
	await approved(w, late.plan);
	ok(await w.x.reserve({ plan: late.plan, at: T1 }));
	ok(await w.x.delegate({ plan: late.plan, by: w.role.ceo, worker: w.platformWorker, expires_at: hoursAfter(T1, 4), at: T1 }));
	const unvoted = ok(await w.submit({ expires_at: hoursAfter(T1, 5), rollback: "start nothing" }));
	const live = ok(await w.submit());
	assert.deepEqual(ok(await w.x.expire({ at: hoursAfter(T1, 4) })), []);
	assert.deepEqual(new Set(ok(await w.x.expire({ at: hoursAfter(T1, 5) }))), new Set([late.plan, unvoted.plan]));
	assert.deepEqual([await w.stateOf(late.plan), await w.stateOf(unvoted.plan), await w.stateOf(live.plan)], ["expired", "expired", "submitted"]);
	assert.deepEqual(await reservationsOf(late.plan), ["released", "released", "released"]);
	assert.deepEqual((await w.events(late.plan)).at(-1), "change.expired");
	assert.deepEqual(ok(await w.x.expire({ at: hoursAfter(T1, 6) })), []);
	assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target: start, applier: fakeAzure(), at: hoursAfter(T1, 6) })), "no_delegation");
});

test("PR-09b S2: the loop's daily infra.plan_expiry cycle runs expire() and records the plans it expired; a refused run records nothing", async () => {
	const w = await world();
	const late = ok(await w.submit({ expires_at: hoursAfter(T1, 5) }));
	const l = loop({ pool: s.control, entity: w.entity, tz: "UTC", live: {}, limits: {} as never, treasuryHold: async () => {}, beat: async () => {} });
	const runs = async () => (await s.admin.query("select state, output from cycle_run where entity = $1 and loop = 'infra.plan_expiry'", [w.entity])).rows;
	// Planned an hour before the plan's expiry and run at it: the job reads the time it runs, not the planned time.
	const r = await l.expirePlans(hoursAfter(T1, 4), hoursAfter(T1, 5), w.x.expire);
	assert.equal(r.ok && r.state, "completed");
	assert.equal(await w.stateOf(late.plan), "expired");
	assert.deepEqual(await runs(), [{ state: "completed", output: { expired: [late.plan] } }]);
	// A refused expiry is no output: the run records nothing, and the watchdog records it missed at its deadline.
	await assert.rejects(l.expirePlans(hoursAfter(T1, 29), hoursAfter(T1, 29), async () => ({ ok: false, reason: "treasury_rejected" })), /plan expiry refused: treasury_rejected/);
	assert.equal((await runs()).length, 1);
});

test("PR-09b S2: expire() frees ended plans in id order and stops at a release treasury refuses, so a later plan keeps its cost and the cycle records no run", async () => {
	const w = await world();
	const early = ok(await w.submit({ expires_at: hoursAfter(T1, 5) }));
	await approved(w, early.plan);
	ok(await w.x.reserve({ plan: early.plan, at: T1 }));
	// The second $39 plan takes the pilot envelope.
	const later = ok(await w.submit({ expires_at: hoursAfter(T1, 5), rollback: "stop the server, then check it stopped" }, "pilot"));
	await approved(w, later.plan);
	ok(await w.x.reserve({ plan: later.plan, at: T1 }));
	assert.ok(early.plan < later.plan, "the early plan comes first in id order");
	// The early plan's last month, which free() releases first, is open in its row but outside the state treasury loads
	// for the entity: treasury's state and its rows disagree, and treasury refuses the release.
	const other = newId("legal_entity");
	await s.admin.query("insert into entity values ($1, 'Other LLC')", [other]);
	await s.admin.query("update reservation set entity = $2 where id = (select r.id from reservation r join action_request q on q.id = r.action_request where q.action ->> 'plan' = $1 order by r.month desc limit 1)", [early.plan, other]);
	const refused = await w.x.expire({ at: hoursAfter(T1, 5) });
	assert.equal(reason(refused), "treasury_rejected");
	assert.deepEqual([await w.stateOf(early.plan), await w.stateOf(later.plan)], ["expired", "expired"]);
	assert.deepEqual(await reservationsOf(later.plan), ["open", "open", "open"], "the run stopped at the early plan, so the later one keeps its cost");
	const l = loop({ pool: s.control, entity: w.entity, tz: "UTC", live: {}, limits: {} as never, treasuryHold: async () => {}, beat: async () => {} });
	await assert.rejects(l.expirePlans(hoursAfter(T1, 5), hoursAfter(T1, 6), w.x.expire), /plan expiry refused: treasury_rejected/);
	assert.deepEqual([await reservationsOf(early.plan), await reservationsOf(later.plan)], [["open", "open", "open"], ["open", "open", "open"]]);
	assert.equal((await s.admin.query("select count(*)::int as n from cycle_run where entity = $1 and loop = 'infra.plan_expiry'", [w.entity])).rows[0].n, 0);
});

test("PR-09b S2: a failed plan frees its cost, unless a resource it lists already changed", async () => {
	const w = await world();
	const { plan } = await delegated(w);
	const failed = ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: fakeAzure("failed"), at: hoursAfter(T1, 1) }));
	assert.deepEqual([failed.state, await reservationsOf(plan)], ["failed", ["released", "released", "released"]]);
	// The server started and the vault failed: the server still costs money, so the plan keeps its cost.
	const two = await delegated(w, { resources: [{ id: server, change: "start", size: "Standard_B1ms" }, { id: vault, change: "create", size: "standard" }], rollback: "stop the server, remove the vault" }, "pilot");
	assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: fakeAzure(), at: hoursAfter(T1, 1) })).state, "delegated");
	assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: { resource: vault, change: "create", size: "standard" }, applier: fakeAzure("failed"), at: hoursAfter(T1, 1) })).state, "failed");
	assert.deepEqual(await reservationsOf(two.plan), ["open", "open", "open"]);
	assert.deepEqual(ok(await w.x.expire({ at: hoursAfter(T1, 2) })), []);
	assert.deepEqual(await reservationsOf(two.plan), ["open", "open", "open"]);
});

test("PR-09b S4: a plan is applied only once every listed resource succeeded", async () => {
	const w = await world();
	const { plan } = await delegated(w, { resources: [{ id: server, change: "start", size: "Standard_B1ms" }, { id: vault, change: "create", size: "standard" }], rollback: "stop the server, remove the vault" });
	const azure = fakeAzure();
	assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 1) })).state, "delegated");
	assert.equal(await w.stateOf(plan), "delegated");
	assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: { resource: vault, change: "create", size: "standard" }, applier: azure, at: hoursAfter(T1, 1) })).state, "applied");
	assert.deepEqual((await w.events(plan)).at(-1), "change.applied");
});

test("PR-09b S4: a grant covers nothing before it is issued, and one entity's apply never reads another's grants", async () => {
	const w = await world();
	const sub = ok(await w.submit());
	await approved(w, sub.plan);
	ok(await w.x.reserve({ plan: sub.plan, at: T1 }));
	ok(await w.x.delegate({ plan: sub.plan, by: w.role.ceo, worker: w.platformWorker, expires_at: hoursAfter(T1, 24), at: hoursAfter(T1, 2) }));
	const azure = fakeAzure();
	assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 1) })), "no_delegation");
	const other = await world();
	assert.equal(reason(await other.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 3) })), "no_delegation");
	assert.equal(azure.calls.length, 0);
	assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 3) })).state, "applied");
});

test("PR-09b S4: a second role with the requester's title never votes on the plan (SOD-10)", async () => {
	const w = await world();
	const sub = ok(await w.submit());
	const lead = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, 'platform_lead')", [lead]);
	ok(await w.a.delegate(signDocument({ role: lead, kind: "infra", scope: { entity: w.entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	assert.equal(reason(await w.x.vote({ plan: sub.plan, by: lead, ballot: { vote: "approve" }, at: T1 })), "requester");
});

test("PR-09b S4: treasury reserves only under the digest the board approved", async () => {
	const w = await world();
	const sub = ok(await w.submit());
	await approved(w, sub.plan);
	// A plan row whose digest no longer matches the request's: the board approved another digest.
	await s.admin.query("update change_plan set digest = $2 where id = $1", [sub.plan, "0".repeat(64)]);
	assert.equal(reason(await w.a.reserve({ request: sub.request, at: T1 })), "board_pending");
	assert.deepEqual(await reservationsOf(sub.plan), []);
});

test("PR-09b S4 (D2): treasury refuses a company reservation that hangs off a venture's request", async () => {
	const w = await world();
	const sub = ok(await w.submit({ business: w.business }));
	const o = await treasury(s.control, w.entity).reserve({ key: `${sub.request}/company`, reservation: newId("reservation") as never, actionRequest: sub.request, business: null, vendor: "azure" as VendorKey, category: "tools", ceilings: [], approver: "ceo", at: T1, terms: { ...once(1300).cost.terms, period: "once" } });
	assert.deepEqual(o, { kind: "rejected", reason: "action_request_mismatch" });
});

test("PR-09b S5: control refuses a board vote, or the CEO's S1 approval, outside the role's infra delegation", async () => {
	const w = await world();
	const sub = ok(await w.submit());
	ok(await w.a.delegate(signDocument({ role: w.role.controller, kind: "infra", scope: { entity: w.entity }, limits: {}, version: 2, revoked: true }, owner.privateKey)));
	assert.equal(reason(await w.x.vote({ plan: sub.plan, by: w.role.controller, ballot: { vote: "approve" }, at: T1 })), "no_delegation");
	assert.equal(ok(await w.x.vote({ plan: sub.plan, by: w.role.independent_reviewer, ballot: { vote: "approve" }, at: T1 })).state, "pending");
	const ticket = newId("ticket") as TicketId;
	await s.admin.query("insert into ticket (id, business, owner_role, severity) values ($1, $2, $3, 'S1')", [ticket, w.business, w.role.gm]);
	const s1 = ok(await w.submit({ incident: ticket }));
	ok(await w.a.delegate(signDocument({ role: w.role.ceo, kind: "infra", scope: { entity: w.entity }, limits: {}, version: 2, revoked: true }, owner.privateKey)));
	assert.equal(reason(await w.x.approveIncident({ plan: s1.plan, by: w.role.ceo, at: T1 })), "no_delegation");
});

test("PR-09b S6 (D5): a venture's plan cites an S1 ticket of its own venture, and company hosting's an S1 ticket of any venture of the entity", async () => {
	const w = await world();
	const other = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, w.entity]);
	const ticket = newId("ticket") as TicketId;
	await s.admin.query("insert into ticket (id, business, owner_role, severity) values ($1, $2, $3, 'S1')", [ticket, other, w.role.ceo]);
	const venture = ok(await w.submit({ business: w.business, incident: ticket }));
	assert.equal(reason(await w.x.approveIncident({ plan: venture.plan, by: w.role.ceo, at: T1 })), "other_business");
	const company = ok(await w.submit({ incident: ticket }));
	assert.equal(ok(await w.x.approveIncident({ plan: company.plan, by: w.role.ceo, at: T1 })).ticket, ticket);
});

test("PR-09b NS1: the daily run neither expires nor frees a plan while a change is in flight, and the change's result then applies it", async () => {
	const w = await world();
	const { plan } = await delegated(w, { expires_at: hoursAfter(T1, 5) }, "tools", hoursAfter(T1, 5));
	let during: unknown[] = [];
	// The provider call straddles the plan's expiry: the daily run comes while Azure is still working.
	const slow = going(async () => {
		during = [ok(await w.x.expire({ at: hoursAfter(T1, 5) })), await w.stateOf(plan), await reservationsOf(plan)];
	});
	const done = ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: slow, at: hoursAfter(T1, 4) }));
	assert.deepEqual(during, [[], "delegated", ["open", "open", "open"]]);
	assert.deepEqual([done.state, await reservationsOf(plan)], ["applied", ["open", "open", "open"]]);
});

test("PR-12h: when control's own check at the provider call throws, nothing was sent, so the change is withdrawn and a retry calls", async () => {
	const w = await world();
	const { plan } = await delegated(w);
	const azure = fakeAzure();
	// The write freeze comes at the call and lifts before the throw reaches apply.
	const frozen: Applier = {
		async apply(c, recheck) {
			await s.admin.query("update write_freeze set frozen = true");
			try {
				return await azure.apply(c, recheck);
			} finally {
				await s.admin.query("update write_freeze set frozen = false");
			}
		},
	};
	await assert.rejects(w.x.apply({ worker: w.platformWorker, target: start, applier: frozen, at: hoursAfter(T1, 1) }), /writes are frozen/);
	const withdrawn = (await s.admin.query("select withdrawn_at is not null as w from change_attempt where plan = $1", [plan])).rows.map((x) => x.w);
	assert.deepEqual([azure.calls.length, withdrawn], [0, [true]]);
	assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 2) })), "ok", "not in_flight");
	assert.equal(azure.calls.length, 1);
});

test("PR-12h: the check at the provider call judges at the applier's time of the call, not apply's: a feed gone stale in between stops the call", async () => {
	const w = await world();
	const { plan } = await delegated(w, {}, "tools", hoursAfter(T1, 48));
	const azure = fakeAzure();
	const late: Applier = { apply: (c, recheck) => azure.apply(c, () => recheck(hoursAfter(T0, 30))) };
	const r = await w.x.apply({ worker: w.platformWorker, target: start, applier: late, at: hoursAfter(T1, 1) });
	assert.deepEqual([reason(r), recheckOf(r), azure.calls.length, await w.stateOf(plan)], ["recheck_failed", "stale_feed", 0, "delegated"]);
});

test("PR-09b NS1: a change whose call never answered keeps its plan's cost past the plan's expiry, until its result is recorded", async () => {
	const w = await world();
	const { plan } = await delegated(w, { expires_at: hoursAfter(T1, 5) }, "tools", hoursAfter(T1, 5));
	const lost: Applier = {
		async apply(_, recheck) {
			assert.equal(await recheck(), null);
			throw new Error("Azure never answered");
		},
	};
	await assert.rejects(w.x.apply({ worker: w.platformWorker, target: start, applier: lost, at: hoursAfter(T1, 1) }), /never answered/);
	assert.deepEqual(ok(await w.x.expire({ at: hoursAfter(T1, 6) })), []);
	assert.deepEqual([await w.stateOf(plan), await reservationsOf(plan)], ["delegated", ["open", "open", "open"]]);
	// The executor's reconciliation (PR-12h) records the call's result: it failed, so the next daily run expires the
	// plan and frees its cost.
	await s.admin.query("insert into change_result (plan, resource, change, worker, receipt, outcome, applied_at) values ($1, $2, 'start', $3, 'arm-op-lost', 'failed', $4)", [plan, server, w.platformWorker, hoursAfter(T1, 6)]);
	assert.deepEqual(ok(await w.x.expire({ at: hoursAfter(T1, 7) })), [plan]);
	assert.deepEqual([await w.stateOf(plan), await reservationsOf(plan)], ["expired", ["released", "released", "released"]]);
});

test("PR-09b NS1: a plan that expires after apply found its grant live, and before the change starts, is never changed", async () => {
	const w = await world();
	const { plan } = await delegated(w, { expires_at: hoursAfter(T1, 5) }, "tools", hoursAfter(T1, 5));
	// The daily run comes while authority checks the stops.
	const late = infra({ pool: s.control, entity: w.entity, board, tz: "UTC", authority: { ...w.a, blockers: async (x, at) => (ok(await w.x.expire({ at: hoursAfter(T1, 5) })), w.a.blockers(x, at)) } });
	const azure = fakeAzure();
	assert.equal(reason(await late.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 4) })), "no_delegation");
	assert.deepEqual([azure.calls.length, await w.stateOf(plan), await reservationsOf(plan)], [0, "expired", ["released", "released", "released"]]);
});

test("PR-09b NS1: a plan that fails while another of its changes is in flight keeps its cost, and the change that lands keeps it", async () => {
	const w = await world();
	const { plan } = await delegated(w, { resources: [{ id: server, change: "start", size: "Standard_B1ms" }, { id: vault, change: "create", size: "standard" }], rollback: "stop the server, remove the vault" });
	let during: unknown[] = [];
	// While Azure starts the server, the vault's create fails.
	const slow = going(async () => {
		const vaultFailed = ok(await w.x.apply({ worker: w.platformWorker, target: { resource: vault, change: "create", size: "standard" }, applier: fakeAzure("failed"), at: hoursAfter(T1, 1) }));
		during = [vaultFailed.state, await reservationsOf(plan)];
	});
	const done = ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: slow, at: hoursAfter(T1, 1) }));
	assert.deepEqual(during, ["failed", ["open", "open", "open"]]);
	assert.deepEqual([done.outcome, done.state, await reservationsOf(plan)], ["succeeded", "failed", ["open", "open", "open"]]);
	assert.deepEqual(ok(await w.x.expire({ at: hoursAfter(T1, 2) })), []);
	assert.deepEqual(await reservationsOf(plan), ["open", "open", "open"]);
});

test("PR-09b NS2 (G-20): a revoked delegation of the grant's issuer or of the spend approver, or a spend approval past its expiry, stops the change before the applier", async () => {
	// A venture's plan: its director approves the spend, and its GM issues the grant. Each acts under its own kind, so
	// the issuer's spend delegation and the approver's infra delegation do not stop the change.
	const revoke = (title: RoleTitle, kind: string) => async (w: W) => ok(await w.a.delegate(signDocument({ role: w.role[title], kind, scope: { entity: w.entity }, limits: {}, version: 2, revoked: true }, owner.privateKey)));
	const decisionOf = async (plan: ChangePlanId) => (await s.admin.query("select d.id from decision d join action_request q on q.id = d.action_request where q.action ->> 'plan' = $1", [plan])).rows[0].id;
	for (const [name, until, change, want] of [
		["the issuer's infra delegation revoked", WEEK, revoke("gm", "infra"), async (w: W) => [{ blocker: "delegation_revoked", role: w.role.gm }]],
		["the spend approver's spend delegation revoked", WEEK, revoke("director", "spend"), async (w: W) => [{ blocker: "delegation_revoked", role: w.role.director }]],
		["the spend approval past its expiry", hoursAfter(T1, 2), async () => {}, async (_: W, plan: ChangePlanId) => [{ blocker: "approval_expired", decision: await decisionOf(plan) }]],
		["the issuer's spend delegation revoked", WEEK, revoke("gm", "spend"), async () => null],
		["the spend approver's infra delegation revoked", WEEK, revoke("director", "infra"), async () => null],
	] as const) {
		const w = await world();
		const plan = await delegatedVenture(w, until);
		await change(w);
		const azure = fakeAzure();
		const r = await w.x.apply({ worker: w.ventureWorker, target: start, applier: azure, at: hoursAfter(T1, 3) });
		const blockers = await want(w, plan);
		const expected = blockers ? ["blocked", blockers, 0, "delegated"] : ["ok", undefined, 1, "applied"];
		assert.deepEqual([reason(r), r.ok ? undefined : r.blockers, azure.calls.length, await w.stateOf(plan)], expected, name);
	}
});

// A NewPlan for authority.submit, as infra's submit builds one, with its digest given to forge one.
function newPlan(w: W, over: Record<string, unknown> = {}, digest?: string) {
	const parsed = parsePlan(w.plan(over));
	const body = parsed.ok ? parsed.value : assert.fail(parsed.errors.join("; "));
	return { id: newId("change_plan") as ChangePlanId, digest: digest ?? planDigest(body), body };
}
const draftOf = (w: W, p: { id: ChangePlanId; body: { business: BusinessId | null } }) => ({ kind: "infra.change", entity: w.entity, business: p.body.business, plan: p.id, category: "tools", ceilings: [], expires_at: "2026-12-31T00:00:00.000Z" });
const countOf = async (sql: string, values: unknown[]) => (await s.admin.query(sql, values)).rows[0].n as number;
const plansOf = (w: W) => countOf("select count(*)::int as n from change_plan where entity = $1", [w.entity]);
const requestsOf = (plan: ChangePlanId) => countOf("select count(*)::int as n from action_request where action ->> 'plan' = $1", [plan]);

test("G-55: only an infra.change brings a plan: a purchase or a refund that brings one is refused and stores no plan", async () => {
	const w = await world();
	const purchase = { kind: "purchase", entity: w.entity, business: w.business, vendor: "azure", account: "5400", category: "tools", ceilings: [], experiment: null, terms: { period: "once", unit_cents: 1300, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 }, expires_at: "2026-12-31T00:00:00.000Z" };
	const refund = { kind: "refund", entity: w.entity, business: w.business, charge: "ch_fixture", amount_cents: 1300, expires_at: "2026-12-31T00:00:00.000Z" };
	for (const draft of [purchase, refund]) {
		const p = newPlan(w, { business: w.business });
		assert.equal(reason(await w.a.submit({ requester: w.role.platform_lead, task: w.ventureTask, draft, at: T1 }, p)), "unknown_plan", draft.kind);
		assert.deepEqual([await plansOf(w), await requestsOf(p.id)], [0, 0], draft.kind);
	}
});

test("PR-09b NS3: authority stores a new plan only under its body's own digest", async () => {
	const w = await world();
	const submit = (p: ReturnType<typeof newPlan>) => w.a.submit({ requester: w.role.platform_lead, task: w.companyTask, draft: draftOf(w, p), at: T1 }, p);
	const forged = newPlan(w, {}, "d".repeat(64));
	assert.equal(reason(await submit(forged)), "digest_mismatch");
	// A body that is not its parsed form, under the parsed form's digest: its resource id spelled in capitals.
	const parsed = newPlan(w, { rollback: "spelled" });
	const spelled = { ...parsed, body: { ...parsed.body, resources: parsed.body.resources.map((x) => ({ ...x, id: x.id.toUpperCase() })) as unknown as typeof parsed.body.resources } };
	assert.equal(reason(await submit(spelled)), "digest_mismatch");
	assert.deepEqual([await plansOf(w), await requestsOf(forged.id), await requestsOf(spelled.id)], [0, 0, 0]);
	const real = newPlan(w);
	ok(await submit(real));
	const row = (await s.admin.query("select digest from change_plan where id = $1", [real.id])).rows[0];
	const req = (await s.admin.query("select action ->> 'plan_digest' as digest from action_request where action ->> 'plan' = $1", [real.id])).rows[0];
	assert.deepEqual([row.digest, req.digest], [planDigest(real.body), planDigest(real.body)]);
	// The stored body is the one the digest names.
	const body = (await s.admin.query("select body from change_plan where id = $1", [real.id])).rows[0].body;
	assert.equal(planDigest(body), row.digest);
	// The same capitals under their own digest: the body is not its parsed form.
	const own = { ...spelled, id: newId("change_plan") as ChangePlanId, digest: planDigest(spelled.body as never) };
	assert.equal(reason(await submit(own)), "digest_mismatch");
	assert.equal(await requestsOf(own.id), 0);
});

test("PR-09b NS4: an infra.change draft is accepted only with the new plan it names, and a plan is requested once", async () => {
	const w = await world();
	const stored = ok(await w.submit());
	const submit = (draft: unknown, plan?: ReturnType<typeof newPlan>) => w.a.submit({ requester: w.role.platform_lead, task: w.companyTask, draft, at: T1 }, plan);
	// request_action, or any caller that brings no plan, opens no request, even for a stored plan.
	assert.equal(reason(await submit(draftOf(w, { id: stored.plan, body: { business: null } }))), "plan_required");
	// The tools server's request_action calls prepare with the submission alone, and gets the same refusal before it
	// records anything, for a stored plan or a new one.
	const fresh = newPlan(w, { rollback: "fresh" });
	for (const p of [{ id: stored.plan, body: { business: null } }, fresh]) assert.equal(reason(await w.a.prepare({ requester: w.role.platform_lead, task: w.companyTask, draft: draftOf(w, p), at: T1 })), "plan_required");
	// A new plan that is not the one the draft names is refused, and stored nowhere.
	const other = newPlan(w, { rollback: "other" });
	assert.equal(reason(await submit({ ...draftOf(w, other), plan: stored.plan }, other)), "unknown_plan");
	// A new plan that reuses a stored plan's id is refused.
	const reused = { ...newPlan(w, { rollback: "reused" }), id: stored.plan };
	assert.equal(reason(await submit(draftOf(w, reused), reused)), "plan_exists");
	assert.deepEqual([await requestsOf(stored.plan), await requestsOf(fresh.id), await plansOf(w)], [1, 0, 1]);
});

test("PR-09b N4: a new plan of another entity, or of a business other than its draft's, is refused and stored nowhere", async () => {
	const w = await world();
	const other = newId("legal_entity") as LegalEntityId;
	await s.admin.query("insert into entity values ($1, 'Other LLC')", [other]);
	const foreign = newPlan(w, { entity: other });
	const venture = newPlan(w, { business: w.business });
	const submit = (draft: unknown, plan: ReturnType<typeof newPlan>) => w.a.submit({ requester: w.role.platform_lead, task: w.companyTask, draft, at: T1 }, plan);
	assert.equal(reason(await submit(draftOf(w, foreign), foreign)), "unknown_plan");
	assert.equal(reason(await submit({ ...draftOf(w, venture), business: null }, venture)), "unknown_plan");
	assert.deepEqual([await countOf("select count(*)::int as n from change_plan where entity = $1 or entity = $2", [w.entity, other]), await requestsOf(foreign.id), await requestsOf(venture.id)], [0, 0, 0]);
});

test("PR-09b N2: a plan frees its months latest first, each under its own key, so a retry releases what is left", async () => {
	const w = await world();
	const { plan } = await delegated(w);
	assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: fakeAzure("failed"), at: hoursAfter(T1, 1) })).state, "failed");
	const released = (
		await s.admin.query(
			"select e.payload ->> 'id' as key, r.id, r.month::text as month from event e join reservation r on r.id = e.payload ->> 'reservation' where e.entity = $1 and e.type = 'reservation.released' order by e.seq",
			[w.entity],
		)
	).rows;
	assert.equal(released.length, 3);
	assert.deepEqual(
		released.map((x) => x.month),
		released.map((x) => x.month).sort((a, b) => b.localeCompare(a)),
	);
	assert.deepEqual(
		released.map((x) => x.key),
		released.map((x) => `${plan}/free/${x.id}`),
	);
});

test("PR-09b N3: a board seat, or the CEO on the S1 path, with a spend delegation and no infra one is refused", async () => {
	const w = await world();
	const only = async (title: RoleTitle) => {
		const role = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, null, $2)", [role, title]);
		ok(await w.a.delegate(signDocument({ role, kind: "spend", scope: { entity: w.entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
		return role;
	};
	const sub = ok(await w.submit());
	assert.equal(reason(await w.x.vote({ plan: sub.plan, by: await only("controller"), ballot: { vote: "approve" }, at: T1 })), "no_delegation");
	const ticket = newId("ticket") as TicketId;
	await s.admin.query("insert into ticket (id, business, owner_role, severity) values ($1, $2, $3, 'S1')", [ticket, w.business, w.role.gm]);
	const s1 = ok(await w.submit({ incident: ticket }));
	assert.equal(reason(await w.x.approveIncident({ plan: s1.plan, by: await only("ceo"), at: T1 })), "no_delegation");
});

const recheckOf = (r: object) => (r as { recheck?: string }).recheck ?? null;
const heldBy = async (request: ActionRequestId) => (await s.admin.query("select id from reservation where action_request = $1 order by month nulls first", [request])).rows.map((x) => x.id as ReservationId);
// The owner lowers every agent limit below a $39 one-off plan's cost, so the console flags its reservation, which the
// owner may then release by hand (docs/spec/05-treasury.md#recheck-before-execution).
async function flag(w: W) {
	const policy = vectors.policy as { single_action_limits: Record<"gm" | "director" | "ceo", object> };
	const limits = policy.single_action_limits;
	const lowered = { gm: { ...limits.gm, max_cents: 1000 }, director: { ...limits.director, max_cents: 1200 }, ceo: { ...limits.ceo, max_cents: 1500 } };
	ok(await w.a.publishPolicy(signDocument({ editor: "owner", effective_at: T1, policy: { ...policy, single_action_limits: lowered } }, owner.privateKey)));
}

test("PR-09b NS5: a plan whose reservation the owner released by hand fails before the applier", async () => {
	const w = await world();
	const { plan, request } = await delegated(w, once(3900));
	const [id] = await heldBy(request);
	assert.ok(id);
	await flag(w);
	ok(await w.a.releaseReservation({ reservation: id, owner: w.role.owner, at: T1 }));
	const azure = fakeAzure();
	const r = await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 1) });
	assert.deepEqual([reason(r), recheckOf(r), azure.calls.length, await w.stateOf(plan), await reservationsOf(plan)], ["recheck_failed", "unknown_reservation", 0, "failed", ["released"]]);
	assert.equal((await w.events(plan)).at(-1), "change.failed");
	assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 2) })), "no_delegation");
	assert.equal(azure.calls.length, 0);
});

test("PR-09b NS5: treasury's recheck before the applier defers a change on a stale feed, open suspense or cash below commitments, and fails a plan whose reservation is no longer open", async () => {
	type T = ReturnType<typeof treasury>;
	type Held = readonly ReservationId[];
	const deferred = (why: string) => ["recheck_failed", why, 0, "delegated", ["open", "open", "open"]];
	const failed = (months: string[]) => ["recheck_failed", "unknown_reservation", 0, "failed", months];
	for (const [name, cause, at, want] of [
		["a stale feed", async () => {}, hoursAfter(T0, 30), deferred("stale_feed")],
		["open suspense", (w: W, t: T) => t.post({ type: "suspense.opened", id: `${w.entity}/line`, item: `${w.entity}/line`, amount: 900, owner: w.role.controller, deadline: hoursAfter(T1, 48), at: T1 } as never), hoursAfter(T1, 1), deferred("open_suspense")],
		["cash below commitments", (w: W, t: T) => t.post({ type: "debit.unmatched", id: `${w.entity}/debit`, amount: 47_000, at: T1 } as never), hoursAfter(T1, 1), deferred("insufficient_cash")],
		["a month settled by another path", (_: W, t: T, held: Held) => t.settle({ key: "settle-1", reservation: held[0], amount: 1300, at: T1 } as never), hoursAfter(T1, 1), failed(["settled", "released", "released"])],
		["a month released by another path", (_: W, t: T, held: Held) => t.release({ key: "release-3", reservation: held[2] as ReservationId, at: T1 }), hoursAfter(T1, 1), failed(["released", "released", "released"])],
		["every month released, the subscription stopped", async (_: W, t: T, held: Held) => {
			for (const x of [...held].reverse()) await t.release({ key: `stop-${x}`, reservation: x, at: T1 });
		}, hoursAfter(T1, 1), failed(["released", "released", "released"])],
	] as const) {
		const w = await world();
		const { plan, request } = await delegated(w, {}, "tools", hoursAfter(T1, 48));
		const t = treasury(s.control, w.entity);
		await cause(w, t, await heldBy(request));
		const azure = fakeAzure();
		const r = await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at });
		assert.deepEqual([reason(r), recheckOf(r), azure.calls.length, await w.stateOf(plan), await reservationsOf(plan)], want, name);
		if (name === "a stale feed") {
			// Once the feed syncs, the same change goes through.
			assert.equal((await t.post({ type: "feed.synced", id: `${w.entity}/feed-2`, at } as never)).kind, "applied");
			assert.deepEqual([ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at })).state, azure.calls.length], ["applied", 1]);
		}
	}
});

test("PR-09b NS5: a plan with a cost and no reservation fails before the applier", async () => {
	const w = await world();
	const { plan, request } = await delegated(w);
	// Another plan's request, which treasury reserved, takes this plan's months.
	const other = ok(await w.submit(once(1300), "pilot"));
	await approved(w, other.plan);
	ok(await w.x.reserve({ plan: other.plan, at: T1 }));
	await s.admin.query("update reservation set action_request = $2 where action_request = $1", [request, other.request]);
	const azure = fakeAzure();
	const r = await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 1) });
	assert.deepEqual([reason(r), recheckOf(r), azure.calls.length, await w.stateOf(plan)], ["recheck_failed", "unknown_reservation", 0, "failed"]);
});

test("PR-09b SF1 (G-16): the owner cannot release by hand a plan's reservation once a change of the plan was attempted", async () => {
	const w = await world();
	const { plan, request } = await delegated(w, once(3900));
	const [id] = await heldBy(request);
	assert.ok(id);
	await flag(w);
	let during: unknown = null;
	const slow = going(async () => {
		during = reason(await w.a.releaseReservation({ reservation: id, owner: w.role.owner, at: hoursAfter(T1, 1) }));
	});
	assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: slow, at: hoursAfter(T1, 1) })).state, "applied");
	assert.equal(during, "change_attempted");
	assert.equal(reason(await w.a.releaseReservation({ reservation: id, owner: w.role.owner, at: hoursAfter(T1, 2) })), "change_attempted");
	assert.deepEqual(await reservationsOf(plan), ["open"]);
});

test("PR-12h: a change the check at the call withdrew never went, so the owner may release the plan's flagged reservation by hand, as before any attempt", async () => {
	const w = await world();
	const { plan, request } = await delegated(w, once(3900));
	const [id] = await heldBy(request);
	assert.ok(id);
	await flag(w);
	const late: Applier = {
		async apply(c, recheck) {
			await w.a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "treasury", by: w.role.controller, at: hoursAfter(T1, 1) });
			return fakeAzure().apply(c, recheck);
		},
	};
	assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target: start, applier: late, at: hoursAfter(T1, 1) })), "blocked");
	const withdrawn = (await s.admin.query("select withdrawn_at is not null as w from change_attempt where plan = $1", [plan])).rows.map((x) => x.w);
	assert.deepEqual(withdrawn, [true]);
	assert.equal(reason(await w.a.releaseReservation({ reservation: id, owner: w.role.owner, at: hoursAfter(T1, 2) })), "ok");
	assert.deepEqual(await reservationsOf(plan), ["released"]);
});

test("PR-09b SF2 (G-16): no second provider call goes while a change's first call may still land", async () => {
	const w = await world();
	await delegated(w);
	const azure = fakeAzure();
	let second: unknown = null;
	const slow = going(async () => {
		second = reason(await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 1) }));
	}, azure);
	assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: slow, at: hoursAfter(T1, 1) })).state, "applied");
	assert.deepEqual([second, azure.calls.length], ["in_flight", 1]);
	// A call that never answered, then a retry after control restarted.
	const v = await world();
	const { plan } = await delegated(v);
	await assert.rejects(v.x.apply({ worker: v.platformWorker, target: start, applier: { apply: async () => Promise.reject(new Error("Azure never answered")) }, at: hoursAfter(T1, 1) }), /never answered/);
	const restarted = infra({ pool: s.control, entity: v.entity, authority: v.a, board, tz: "UTC" });
	const retry = fakeAzure();
	assert.equal(reason(await restarted.apply({ worker: v.platformWorker, target: start, applier: retry, at: hoursAfter(T1, 2) })), "in_flight");
	assert.deepEqual([retry.calls.length, await countOf("select count(*)::int as n from change_attempt where plan = $1", [plan]), await v.stateOf(plan)], [0, 1, "delegated"]);
});

// A plan of two resources: the server to start and a vault to create.
const two = { resources: [{ id: server, change: "start", size: "Standard_B1ms" }, { id: vault, change: "create", size: "standard" }], rollback: "stop the server, remove the vault" };
const vaultCreate = { resource: vault, change: "create" as const, size: "standard" };

test("PR-09b SF2 (G-16): on a plan of two resources, one resource's result does not clear the other's call that may still land", async () => {
	const w = await world();
	const { plan } = await delegated(w, two);
	assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: fakeAzure(), at: hoursAfter(T1, 1) })).state, "delegated");
	await assert.rejects(w.x.apply({ worker: w.platformWorker, target: vaultCreate, applier: { apply: async () => Promise.reject(new Error("Azure never answered")) }, at: hoursAfter(T1, 1) }), /never answered/);
	const retry = fakeAzure();
	assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target: vaultCreate, applier: retry, at: hoursAfter(T1, 2) })), "in_flight");
	assert.deepEqual([retry.calls.length, await resultsOf(plan), await w.stateOf(plan)], [0, 1, "delegated"]);
});

// SF10: the check at the provider call reads the plan's state at the call. One resource's failed result fails the plan
// while the other's call waits, so that call is refused, sends nothing, and its attempt is withdrawn.
test("PR-12h: a plan another resource's failure took out of delegated after apply's checks is refused at the provider call, and nothing is sent", async () => {
	const w = await world();
	const { plan } = await delegated(w, two);
	const azure = fakeAzure();
	const late: Applier = {
		async apply(c, recheck) {
			assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: vaultCreate, applier: fakeAzure("failed"), at: hoursAfter(T1, 1) })).state, "failed");
			return azure.apply(c, recheck);
		},
	};
	const r = await w.x.apply({ worker: w.platformWorker, target: start, applier: late, at: hoursAfter(T1, 1) });
	const withdrawn = (await s.admin.query("select withdrawn_at is not null as w from change_attempt where plan = $1 and resource = $2", [plan, server])).rows.map((x) => x.w);
	assert.deepEqual([reason(r), azure.calls.length, await w.stateOf(plan), withdrawn], ["no_delegation", 0, "failed", [true]]);
});

// The same race with both transactions open at once. control's own writers take the chain heads before the plan's row,
// so the check already waits for them there; this mover holds only the plan's row, so the row lock alone must stop it.
test("PR-12h: the check at the provider call waits for a transaction that holds the plan's row and takes it out of delegated, then refuses, and nothing is sent", async () => {
	const w = await world();
	const { plan } = await delegated(w);
	const azure = fakeAzure();
	// The check's connection waits at most 5 s for a lock, so a broken lock fails the test instead of hanging it.
	const timed = new pg.Pool({ connectionString: (s.control as unknown as { options: { connectionString: string } }).options.connectionString, max: 2, options: "-c lock_timeout=5000" });
	const mover = await s.control.connect();
	let waited = false;
	try {
		const y = infra({ pool: timed, entity: w.entity, authority: w.a, board, tz: "UTC" });
		const racing: Applier = {
			async apply(c, recheck) {
				await mover.query("begin");
				await mover.query("update change_plan set state = 'failed' where id = $1 and state = 'delegated'", [plan]);
				const pid = (await mover.query("select pg_backend_pid() as pid")).rows[0].pid;
				let answered = false;
				const checked = recheck().finally(() => {
					answered = true;
				});
				// The mover commits once the check is seen waiting for it, or once the check has answered without waiting.
				const until = Date.now() + 10_000;
				while (!answered && Date.now() < until) {
					waited = (await s.admin.query("select count(*)::int as n from pg_stat_activity where $1 = any (pg_blocking_pids(pid))", [pid])).rows[0].n > 0;
					if (waited) break;
					await new Promise((r) => setTimeout(r, 20));
				}
				await mover.query("commit");
				const refused = await checked;
				return refused ? { outcome: "refused", refused } : azure.apply(c, async () => null);
			},
		};
		const r = await y.apply({ worker: w.platformWorker, target: start, applier: racing, at: hoursAfter(T1, 1) });
		const withdrawn = (await s.admin.query("select withdrawn_at is not null as w from change_attempt where plan = $1", [plan])).rows.map((x) => x.w);
		assert.deepEqual([waited, reason(r), azure.calls.length, await w.stateOf(plan), withdrawn], [true, "no_delegation", 0, "failed", [true]]);
	} finally {
		await mover.query("rollback").catch(() => {});
		mover.release();
		await timed.end();
	}
});

test("PR-09b SF2 (G-16): a resource whose change succeeded is not called again while its plan waits for its other resources", async () => {
	const w = await world();
	const { plan } = await delegated(w, two);
	const azure = fakeAzure();
	assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 1) })).state, "delegated");
	assert.equal(reason(await w.x.apply({ worker: w.platformWorker, target: start, applier: azure, at: hoursAfter(T1, 2) })), "in_flight");
	assert.deepEqual([azure.calls.length, await resultsOf(plan), await w.stateOf(plan)], [1, 1, "delegated"]);
	assert.equal(ok(await w.x.apply({ worker: w.platformWorker, target: vaultCreate, applier: azure, at: hoursAfter(T1, 2) })).state, "applied");
	assert.deepEqual(azure.calls.map((c) => c.resource), [server, vault]);
});

test("PR-09b SF3: a plan that costs nothing, such as a removal, reserves nothing and is applied after its approvals, the board's among them", async () => {
	const removal = { resources: [{ id: ARM + "Microsoft.DBforPostgreSQL/flexibleServers/office-pg", change: "remove", size: "Standard_B1ms" }], rollback: "restore the server from its backup" };
	for (const cost of [monthly(0), once(0)]) {
		const w = await world();
		const sub = ok(await w.submit({ ...removal, ...cost }));
		// G-55: the board votes on a plan that costs nothing as on any other, so the spend approval alone reserves nothing.
		ok(await w.x.decideSpend({ plan: sub.plan, approver: w.role.ceo, outcome: approve(), at: T1 }));
		assert.equal(reason(await w.x.reserve({ plan: sub.plan, at: T1 })), "board_pending");
		assert.deepEqual([await w.stateOf(sub.plan), await reservationsOf(sub.plan)], ["submitted", []]);
		ok(await w.x.vote({ plan: sub.plan, by: w.role.controller, ballot: { vote: "approve" }, at: T1 }));
		assert.equal(ok(await w.x.vote({ plan: sub.plan, by: w.role.independent_reviewer, ballot: { vote: "approve" }, at: T1 })).state, "approved");
		assert.deepEqual(ok(await w.x.reserve({ plan: sub.plan, at: T1 })), { request: sub.request, reservation: null });
		assert.deepEqual([await w.stateOf(sub.plan), await reservationsOf(sub.plan)], ["reserved", []]);
		ok(await w.x.delegate({ plan: sub.plan, by: w.role.ceo, worker: w.platformWorker, expires_at: hoursAfter(T1, 24), at: T1 }));
		const azure = fakeAzure();
		const done = ok(await w.x.apply({ worker: w.platformWorker, target: { resource: server, change: "remove", size: "Standard_B1ms" }, applier: azure, at: hoursAfter(T1, 1) }));
		assert.deepEqual([done.state, azure.state.get(server), azure.calls.length], ["applied", "gone", 1], cost.cost.terms.period);
		// Treasury itself still refuses a zero amount.
		const zero = await treasury(s.control, w.entity).reserve({ key: `${sub.request}/zero`, reservation: newId("reservation") as never, actionRequest: sub.request, business: null, vendor: "azure" as VendorKey, category: "tools", ceilings: [], approver: "ceo", at: T1, terms: { ...once(0).cost.terms, period: "once" } });
		assert.deepEqual(zero, { kind: "rejected", reason: "invalid_amount" });
	}
});

test("PR-09b N-a: two submits racing on one new plan store it once, and the second is refused plan_exists", async () => {
	const w = await world();
	const p = newPlan(w, { rollback: "race" });
	const submit = () => w.a.submit({ requester: w.role.platform_lead, task: w.companyTask, draft: draftOf(w, p), at: T1 }, p);
	// Another transaction holds the chain heads until both submits wait on them, so each has read and routed its draft.
	const hold = await s.admin.connect();
	await hold.query("begin");
	await hold.query("select lock_chain_heads()");
	const racing = Promise.allSettled([submit(), submit()]);
	const waiting = async () => (await s.admin.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0].n as number;
	for (let i = 0; (await waiting()) < 2; i++) {
		assert.ok(i < 500, "both submits wait on the chain heads");
		await new Promise((done) => setTimeout(done, 10));
	}
	await hold.query("commit");
	hold.release();
	const both = await racing;
	assert.deepEqual(both.map((x) => (x.status === "fulfilled" ? reason(x.value) : `threw ${String(x.reason)}`)).sort(), ["ok", "plan_exists"]);
	assert.deepEqual([await plansOf(w), await requestsOf(p.id)], [1, 1]);
});

test("PR-09b N-b: a plan is stored in the transaction that records its request, so a request that fails to record stores no plan", async () => {
	const w = await world();
	await s.admin.query("create function fail_request() returns trigger language plpgsql as $$ begin raise exception 'planted: the request does not record'; end $$");
	await s.admin.query("create trigger fail_request before insert on action_request for each row execute function fail_request()");
	try {
		await assert.rejects(w.submit(), /planted/);
	} finally {
		await s.admin.query("drop trigger fail_request on action_request");
		await s.admin.query("drop function fail_request()");
	}
	assert.deepEqual([await plansOf(w), await countOf("select count(*)::int as n from event where entity = $1 and type = 'change.planned'", [w.entity])], [0, 0]);
});

test("PR-09b N-b: a result names its plan's attempt for that resource, and an issuer with no infra delegation at all is blocked", async () => {
	const w = await world();
	const { plan, request } = await delegated(w);
	ok(await w.x.apply({ worker: w.platformWorker, target: start, applier: fakeAzure(), at: hoursAfter(T1, 1) }));
	const other = ok(await w.submit({ rollback: "other" }));
	const result = (p: ChangePlanId, resource: ResourceId) => s.admin.query("insert into change_result (plan, resource, change, worker, receipt, outcome, applied_at) values ($1, $2, 'create', $3, 'forged', 'succeeded', $4)", [p, resource, w.platformWorker, T1]);
	await assert.rejects(result(plan, vault), /foreign key/);
	await assert.rejects(result(other.plan, server), /foreign key/);
	// delegate() needs the issuer's infra delegation, so only a forged grant names an issuer with none.
	assert.deepEqual(ok(await w.a.blockers({ request, issuer: w.role.owner }, hoursAfter(T1, 1))), [{ blocker: "delegation_revoked", role: w.role.owner }]);
});
