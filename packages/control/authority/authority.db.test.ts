// Authority on Postgres (build plan PR-07). Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/authority/authority.db.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "../../db/db-test.ts";
import pg from "pg";
import { verifyCapability } from "../../core/authority/capability.ts";
import type { Claim } from "../../core/authority/citation.ts";
import type { DecisionOutcome } from "../../core/authority/decision.ts";
import type { Scope } from "../../core/authority/hold.ts";
import { ACTION_KINDS, fixedApprovers, type RoleTitle } from "../../core/authority/kinds.ts";
import { type IsoDay, OWNER_DECISION_IDS } from "../../core/authority/owner-decisions.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { softPasskey } from "../../core/authority/soft-passkey.ts";
import { type ActionRequestId, type BusinessId, type LegalEntityId, type MemoryClaimId, newId, type OwnerExceptionId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import { derive } from "../../core/treasury/treasury.ts";
import { canonical } from "../../core/treasury/signed-policy.ts";
import { close, fund, hoursAfter, type Scratch, scratch, vectors, type World } from "../treasury/fixture.ts";
import { openTreasury, treasury } from "../treasury/treasury.ts";
import { type Ctx as CaseCtx, tx as caseTx, decideCase, openCase, referCase, reopenCase } from "../compliance/cases.ts";
import { releaseDispatch } from "../delivery/release.ts";
import { marketTest } from "../research/market-fixture.ts";
import { authority, type Authority } from "./authority.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const ceoKey = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");

let s: Scratch;
let executor: pg.Pool;
before(async () => {
	s = await scratch("authority");
	const u = new URL(s.url);
	u.username = "office_executor";
	executor = new pg.Pool({ connectionString: u.toString(), max: 2 });
});
after(async () => {
	await close(executor);
	await s.drop();
});

const T0 = "2026-12-01T00:00:00.000Z" as Instant;
const T1 = hoursAfter(T0, 1);
const WEEK = hoursAfter(T0, 24 * 7);
const TITLES: RoleTitle[] = ["owner", "ceo", "director", "gm", "worker", "controller", "compliance", "independent_reviewer"];
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
const count = async (sql: string, values: unknown[] = []) => (await s.admin.query(sql, values)).rows[0].n as number;
const approve = (expires_at: Instant = WEEK): DecisionOutcome => ({ outcome: "approved", expires_at });

// One entity with a funded treasury, one business, a role per title, an owner-signed delegation for every agent
// approver, and a registered vendor with a dated quote.
async function world(opts: { cents?: number; claims?: Map<MemoryClaimId, Claim>; vaultAbsent?: Parameters<typeof authority>[0]["vaultAbsent"] } = {}) {
	const entity = newId("legal_entity") as LegalEntityId;
	const business = newId("business") as BusinessId;
	const task = newId("task") as TaskId;
	const tty = newId("task_type");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	const role = Object.fromEntries(TITLES.map((t) => [t, newId("role") as RoleId])) as Record<RoleTitle, RoleId>;
	for (const t of TITLES) await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "gm" || t === "worker" ? business : null, t]);
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, role.worker]);
	const entityTask = newId("task") as TaskId;
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, null, $2, $3, now() + interval '1 day')", [entityTask, tty, role.controller]);
	await openTreasury(s.control, entity);
	await fund({ entity, t: treasury(s.control, entity) } as World, opts.cents ?? 2_000_000, T0);
	const claims = opts.claims ?? new Map();
	const a: Authority = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => claims, ...(opts.vaultAbsent ? { vaultAbsent: opts.vaultAbsent } : {}) });
	const delegation = (r: RoleId, kind: string, version = 1, revoked = false, key = owner.privateKey) => signDocument({ role: r, kind, scope: { entity }, limits: {}, version, revoked }, key);
	for (const t of TITLES) if (t !== "owner") for (const k of ["spend", "data", "scope"]) ok(await a.delegate(delegation(role[t], k)));
	const vendor = "example-hosting" as VendorKey;
	ok(await a.registerVendor({ vendor, merchant: "Example Hosting", checkout_domain: "billing.example.com", payment_ref: "card-on-file-1", at: T0 }));
	ok(await a.recordQuote({ vendor, quoted_at: T0, period: "once", unit_cents: 2000, min_term_months: 0, source: "price API" }));
	const purchase = (over: Record<string, unknown> = {}) => ({
		kind: "purchase",
		entity,
		business,
		vendor,
		account: "5400",
		category: "tools",
		ceilings: [],
		experiment: null,
		terms: { period: "once", unit_cents: 2000, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 },
		expires_at: WEEK,
		...over,
	});
	const submit = async (requester: RoleTitle, draft: Record<string, unknown>, extra: { resubmits?: ActionRequestId; at?: Instant; task?: TaskId } = {}) =>
		a.submit({ requester: role[requester], task: extra.task ?? task, draft, at: extra.at ?? T1, ...(extra.resubmits ? { resubmits: extra.resubmits } : {}) });
	const events = async (req: string) => (await s.admin.query("select type from event where payload ->> 'action_request' = $1 order by chain, seq", [req])).rows.map((r) => r.type);
	const stateOf = async (req: string) => (await s.admin.query("select state from action_request where id = $1", [req])).rows[0]?.state;
	return { entity, business, task, entityTask, role, a, vendor, purchase, submit, events, stateOf, delegation, claims };
}
type W = Awaited<ReturnType<typeof world>>;

// The executor's side of a claim, which PR-08 builds: provider.called and claimed_at in one transaction.
async function executorClaims(w: W, req: ActionRequestId, capability: string) {
	const c = await executor.connect();
	try {
		await c.query("begin");
		const pol = (await c.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id;
		await c.query("select append_event($1, 'provider.called', $2, $3, $4, $5)", [newId("event"), w.entity, w.business, pol, { action_request: req, capability }]);
		await c.query("update capability set claimed_at = now() where id = $1", [capability]);
		await c.query("commit");
	} finally {
		c.release();
	}
}

async function readyPurchase(w: W) {
	const { request } = ok(await w.submit("worker", w.purchase()));
	ok(await w.a.decide({ request, approver: w.role.gm, outcome: approve(), at: T1 }));
	ok(await w.a.reserve({ request, at: T1 }));
	return request;
}

test("Result: a request moves through pending_approval, approved, ready and executing, with an event at each step", async () => {
	const w = await world();
	const sub = ok(await w.submit("worker", w.purchase()));
	assert.deepEqual([sub.state, sub.approvers, await w.stateOf(sub.request)], ["pending_approval", ["gm"], "pending_approval"]);
	assert.deepEqual(await w.events(sub.request), ["action.requested", "approval.requested"]);
	const d = ok(await w.a.decide({ request: sub.request, approver: w.role.gm, outcome: approve(), at: T1 }));
	assert.equal(await w.stateOf(sub.request), "approved");
	assert.equal(d.state, "approved");
	const r = ok(await w.a.reserve({ request: sub.request, at: T1 }));
	assert.equal(await w.stateOf(sub.request), "ready");
	const cap = ok(await w.a.issue({ request: sub.request, at: T1 }));
	assert.equal(cap.payload.idempotency_key, r.reservation);
	assert.equal(cap.payload.business, w.business);
	assert.ok(verifyCapability(cap, signing.publicKey, T1).ok, "the capability verifies under control's key");
	assert.equal(reason(await w.a.claimed({ request: sub.request })), "not_claimed");
	assert.deepEqual(ok(await w.a.issue({ request: sub.request, at: T1 })), cap, "a retry gets the same capability");
	await executorClaims(w, sub.request, cap.capability);
	assert.equal(reason(await w.a.issue({ request: sub.request, at: T1 })), "already_issued");
	ok(await w.a.claimed({ request: sub.request }));
	assert.equal(await w.stateOf(sub.request), "executing");
	assert.deepEqual(await w.events(sub.request), ["action.requested", "approval.requested", "approval.decided", "reservation.requested", "capability.issued", "provider.called"]);
	const digest = await s.admin.query("select digest = encode(sha256(convert_to(canonical_json(action), 'UTF8')), 'hex') as same, action ->> 'merchant' as merchant, action ->> 'account' as account from action_request where id = $1", [sub.request]);
	assert.deepEqual(digest.rows[0], { same: true, merchant: "Example Hosting", account: "5400" }, "Postgres recomputes the digest, and the ledger finds the merchant and account");
});

test("G-20: a draft names its task's business, so control and the executor judge a business hold by the same one", async () => {
	const w = await world();
	const other = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, w.entity]);
	assert.equal(reason(await w.submit("worker", w.purchase({ business: other }))), "wrong_business");
	const unfreeze = { kind: "card.unfreeze", entity: w.entity, business: null, card: "card-1", expires_at: WEEK };
	assert.equal(reason(await w.submit("gm", unfreeze)), "wrong_business", "an entity-wide kind on a business's task");
	assert.equal(reason(await w.submit("gm", w.purchase(), { task: w.entityTask })), "wrong_business", "a business's kind on an entity-wide task");
	assert.equal(reason(await w.submit("gm", unfreeze, { task: newId("task") as TaskId })), "wrong_business", "an unknown task");
	assert.equal((await s.admin.query("select count(*)::int as n from action_request q join task t on t.id = q.task where t.business = $1 or t.id = $2", [w.business, w.entityTask])).rows[0].n, 0);
});

test("Unit: another business's role requests nothing on a business's task, nor another entity's task, and the database refuses it", async () => {
	const w = await world();
	const other = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, w.entity]);
	for (const title of ["gm", "worker"]) {
		const r = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, $2, $3)", [r, other, title]);
		ok(await w.a.delegate(w.delegation(r, "spend")));
		assert.equal(reason(await w.a.submit({ requester: r, task: w.task, draft: w.purchase(), at: T1 })), "requester_in_other_business", title);
	}
	const f = await world();
	for (const r of [w.role.worker, w.role.director])
		assert.equal(reason(await w.a.submit({ requester: r, task: f.task, draft: w.purchase({ business: f.business }), at: T1 })), "wrong_entity", "a task of another entity");
	assert.equal((await s.admin.query("select count(*)::int as n from action_request where task = any($1)", [[w.task, f.task]])).rows[0].n, 0);
	await assert.rejects(
		s.control.query("insert into action_request (id, task, requester, digest, action) values ($1, $2, $3, $4, '{}')", [newId("action_request"), w.task, f.role.gm, "0".repeat(64)]),
		{ code: "23514", constraint: "requester_in_business" },
	);
	for (const title of ["ceo", "director", "controller"] as RoleTitle[]) assert.equal(reason(await w.submit(title, w.purchase())), "ok", `a ${title}, of no business, files on the business's task`);
});

test("Unit: a GM's own request routes to the next approver, and an approver is never the requester (SOD-02)", async () => {
	const w = await world();
	const sub = ok(await w.submit("gm", w.purchase()));
	assert.deepEqual(sub.approvers, ["director"]);
	assert.equal(reason(await w.a.decide({ request: sub.request, approver: w.role.gm, outcome: approve(), at: T1 })), "not_routed");
	const row = (await s.admin.query("select digest from action_request where id = $1", [sub.request])).rows[0];
	const pol = (await s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id;
	await assert.rejects(
		s.control.query("insert into decision (id, action_request, requester, digest, approver, outcome, expires_at, policy_version) values ($1, $2, $3, $4, $3, 'approved', now() + interval '1 day', $5)", [newId("decision"), sub.request, w.role.gm, row.digest, pol]),
		{ code: "23514", constraint: "approver_is_not_requester" },
	);
	await assert.rejects(
		s.control.query("insert into decision (id, action_request, requester, digest, approver, outcome, expires_at, policy_version) values ($1, $2, $3, $4, $5, 'approved', now() + interval '1 day', $6)", [newId("decision"), sub.request, w.role.gm, row.digest, w.role.ceo, pol]),
		{ code: "23514", constraint: "eligible_approver" },
		"the database refuses an approver the request was not routed to",
	);
	ok(await w.a.decide({ request: sub.request, approver: w.role.director, outcome: approve(), at: T1 }));
});

test("Unit: another business's GM neither decides nor escalates a request, and the database refuses its decision", async () => {
	const w = await world();
	const other = newId("business") as BusinessId;
	const gm2 = newId("role") as RoleId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, w.entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm2, other]);
	ok(await w.a.delegate(w.delegation(gm2, "spend")));
	const sub = ok(await w.submit("worker", w.purchase()));
	assert.deepEqual(sub.approvers, ["gm"]);
	assert.equal(reason(await w.a.decide({ request: sub.request, approver: gm2, outcome: approve(), at: T1 })), "not_routed");
	assert.equal(reason(await w.a.escalate({ request: sub.request, by: gm2, at: T1 })), "not_routed");
	const row = (await s.admin.query("select digest from action_request where id = $1", [sub.request])).rows[0];
	const pol = (await s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id;
	await assert.rejects(
		s.control.query("insert into decision (id, action_request, requester, digest, approver, outcome, expires_at, policy_version) values ($1, $2, $3, $4, $5, 'approved', now() + interval '1 day', $6)", [newId("decision"), sub.request, w.role.worker, row.digest, gm2, pol]),
		{ code: "23514", message: /belongs to business/ },
	);
	ok(await w.a.decide({ request: sub.request, approver: w.role.gm, outcome: approve(), at: T1 }));
});

test("G-13: a $28 a month plan with a 12-month term reserves 33,600 cents, routes to the owner, and is checked against the vendor registry's dated quote", async () => {
	const w = await world();
	ok(await w.a.recordQuote({ vendor: w.vendor, quoted_at: T1, period: "month", unit_cents: 2800, min_term_months: 12, source: "billing page" }));
	const terms = { period: "month", unit_cents: 2800, min_term_months: 12, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 };
	const at = hoursAfter(T1, 1);
	assert.equal(reason(await w.submit("gm", w.purchase({ terms: { ...terms, unit_cents: 2700 } }), { at })), "quote_mismatch");
	assert.equal(reason(await w.submit("gm", w.purchase({ terms: { ...terms, min_term_months: 6 } }), { at })), "quote_mismatch");
	assert.equal(reason(await w.submit("gm", w.purchase({ terms }), { at: T0 })), "quote_mismatch", "the quote in force at T0 is the one-off price");
	const sub = ok(await w.submit("gm", w.purchase({ terms }), { at }));
	assert.deepEqual(sub.approvers, ["owner"]);
	const action = (await s.admin.query("select action from action_request where id = $1", [sub.request])).rows[0].action;
	assert.equal(action.amount_cents, 33_600);
	ok(await w.a.decide({ request: sub.request, approver: w.role.owner, outcome: approve(), at }));
	ok(await w.a.reserve({ request: sub.request, at }));
	const held = await s.admin.query("select sum(amount_cents)::int as total, count(*)::int as months, min(approver) as approver from reservation where action_request = $1", [sub.request]);
	assert.deepEqual(held.rows[0], { total: 33_600, months: 12, approver: "owner" });
	const unknown = ok(await w.submit("gm", w.purchase({ terms, ceilings: [newId("ceiling")] }), { at }));
	ok(await w.a.decide({ request: unknown.request, approver: w.role.owner, outcome: approve(), at }));
	assert.deepEqual(await w.a.reserve({ request: unknown.request, at }), { ok: false, reason: "treasury_rejected", treasury: "unknown_ceiling" }, "treasury's reason comes through");
	assert.equal(await w.stateOf(unknown.request), "rejected");
});

test("G-13: a purchase of $0 goes to treasury, which refuses the zero amount, so only a plan that costs nothing skips the reservation", async () => {
	const w = await world();
	const zero = { period: "once", unit_cents: 0, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 };
	ok(await w.a.recordQuote({ vendor: w.vendor, quoted_at: T1, period: "once", unit_cents: 0, min_term_months: 0, source: "price API" }));
	const sub = ok(await w.submit("worker", w.purchase({ terms: zero })));
	ok(await w.a.decide({ request: sub.request, approver: w.role[sub.approvers[0] as RoleTitle], outcome: approve(), at: T1 }));
	assert.deepEqual(await w.a.reserve({ request: sub.request, at: T1 }), { ok: false, reason: "treasury_rejected", treasury: "invalid_amount" });
	const held = await s.admin.query("select count(*)::int as n from reservation where action_request = $1", [sub.request]);
	assert.deepEqual([await w.stateOf(sub.request), held.rows[0].n], ["rejected", 0]);
});

test("Unit: a role cannot change a delegation or policy (SOD-13)", async () => {
	const w = await world();
	assert.equal(reason(await w.a.delegate(w.delegation(w.role.ceo, "spend", 2, false, ceoKey.privateKey))), "owner_signature_required");
	const body = { editor: "ceo", effective_at: T1, policy: vectors.policy };
	assert.equal(reason(await w.a.publishPolicy(signDocument(body, ceoKey.privateKey))), "owner_signature_required");
	ok(await w.a.publishPolicy(signDocument(body, owner.privateKey)));
	for (const sql of ["update delegation set limits = '{\"max_cents\": 999999}'", "update policy_version set document = '{}'", "delete from delegation"])
		await assert.rejects(s.control.query(`${sql} where id is not null`), { code: "42501" }, sql);
	assert.equal(canonical(JSON.parse(w.delegation(w.role.ceo, "spend"))), w.delegation(w.role.ceo, "spend"), "a delegation is a canonical signed document");
	const signed = async () => (await s.admin.query("select count(*)::int as n from event where type = 'delegation.signed' and payload ->> 'role' = $1", [w.role.ceo])).rows[0].n;
	const n = await signed();
	ok(await w.a.delegate(w.delegation(w.role.ceo, "spend")));
	assert.equal(await signed(), n, "a replay of the same signed delegation is a no-op");
	assert.equal(reason(await w.a.delegate(w.delegation(w.role.ceo, "spend", 1, true))), "delegation_version_exists", "another document at a signed version");
	assert.equal((await s.admin.query("select count(*)::int as n from delegation where role = $1 and kind = 'spend'", [w.role.ceo])).rows[0].n, 1);
});

test("L132: one owner signature grants or withdraws several delegations together, or none of them, and each row keeps the document it was signed in", async () => {
	const w = await world();
	const d = (role: string, kind: string, version: number, revoked = false, more: object = {}) => ({ role, kind, scope: { entity: w.entity }, limits: {}, version, revoked, ...more });
	const set = (delegations: unknown, over: object = {}, key = owner.privateKey) => signDocument({ delegations, entity: w.entity, ...over }, key);
	const rows = async () => (await s.admin.query("select role, kind, version, revoked, signature, document from delegation where role = any ($1) and version > 1 order by kind, role", [[w.role.gm, w.role.director]])).rows;
	const two = [d(w.role.gm, "infra", 2), d(w.role.director, "spend", 2)];
	assert.equal(reason(await w.a.delegate(set(two, {}, ceoKey.privateKey))), "owner_signature_required");
	assert.equal(reason(await w.a.delegate(set(two, { entity: newId("legal_entity") }))), "wrong_entity");
	// A document is refused whole: a kind the owner cannot delegate, limits no code would check, a scope past the entity,
	// one role and kind twice, no delegation at all, the owner's own role, and a role that does not exist.
	for (const bad of [[...two, d(w.role.gm, "policy", 2)], [...two, d(w.role.gm, "travel", 2)], [d(w.role.gm, "infra", 2, false, { limits: { max_cents: 5 } })], [d(w.role.gm, "infra", 2, false, { scope: { entity: w.entity, business: w.business } })], [two[0], two[0]], []])
		assert.equal(reason(await w.a.delegate(set(bad))), "invalid_delegation", JSON.stringify(bad));
	assert.equal(reason(await w.a.delegate(set([...two, d(w.role.owner, "spend", 1)]))), "invalid_delegation");
	assert.equal(reason(await w.a.delegate(set([...two, d(newId("role"), "spend", 1)]))), "unknown_role");
	assert.equal(reason(await w.a.delegate(set([...two, d(w.role.ceo, "spend", 1, true)]))), "delegation_version_exists", "the last of three, after two that were new");
	assert.deepEqual(await rows(), [], "a refused document changes nothing");
	const document = set(two);
	const session = { id: "session-1", oid: "owner", signed_in_at: T1 };
	ok(await w.a.delegate(document, session));
	const signature = JSON.parse(document).signature;
	assert.deepEqual(await rows(), [{ role: w.role.gm, kind: "infra", version: 2, revoked: false, signature, document }, { role: w.role.director, kind: "spend", version: 2, revoked: false, signature, document }]);
	const events = async () => (await s.admin.query("select payload from event where type = 'delegation.signed' and payload ->> 'version' = '2' and payload ->> 'role' = any ($1) order by seq", [[w.role.gm, w.role.director]])).rows.map((r) => r.payload);
	assert.deepEqual((await events()).map((p) => [p.role, p.kind, p.revoked, p.session]), [[w.role.gm, "infra", false, session], [w.role.director, "spend", false, session]]);
	ok(await w.a.delegate(document));
	assert.equal((await events()).length, 2, "the same document again changes nothing");
	// Another company's venture has its GM out of this owner's reach.
	const [other, biz, gm] = [newId("legal_entity"), newId("business"), newId("role")];
	await s.admin.query("insert into entity values ($1, 'Another LLC')", [other]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Theirs')", [biz, other]);
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, biz]);
	assert.equal(reason(await w.a.delegate(set([d(gm, "spend", 1)]))), "wrong_entity");
});

test("Unit: the triggering role cannot release a hold (SOD-03)", async () => {
	const w = await world();
	const sub = ok(await w.submit("worker", w.purchase()));
	const scope: Scope = { scope: "action_class", business: w.business, kind: "purchase" };
	const hold = ok(await w.a.placeHold({ scope, class: "compliance", by: w.role.compliance, blocks: sub.request, at: T1 }));
	// Make the triggering role one that could otherwise release a compliance hold.
	await s.admin.query("update role set name = 'compliance' where id = $1", [w.role.worker]);
	try {
		assert.equal(reason(await w.a.releaseHold({ hold, by: w.role.worker, at: T1 })), "blocked_requester");
		await assert.rejects(s.control.query("update hold set released_at = now(), released_by = $2 where id = $1", [hold, w.role.worker]), { code: "23514", constraint: "hold_releaser" });
		assert.equal(reason(await w.a.releaseHold({ hold, by: w.role.controller, at: T1 })), "not_a_releaser", "a treasury releaser cannot release a compliance hold");
		await assert.rejects(s.control.query("update hold set released_at = now(), released_by = $2 where id = $1", [hold, w.role.controller]), { code: "23514", constraint: "hold_releaser" }, "the database refuses it too");
		ok(await w.a.releaseHold({ hold, by: w.role.compliance, at: T1 }));
	} finally {
		await s.admin.query("update role set name = 'worker' where id = $1", [w.role.worker]);
	}
});

test("SOD-04: a budget approval cannot release a hold, and the hold blocks the capability", async () => {
	const w = await world();
	const hold = ok(await w.a.placeHold({ scope: { scope: "business", business: w.business, except: ["refund"] }, class: "treasury", by: w.role.controller, at: T1 }));
	const request = await readyPurchase(w);
	const r = await w.a.issue({ request, at: T1 });
	assert.deepEqual(r, { ok: false, reason: "blocked", blockers: [{ blocker: "hold", hold, class: "treasury" }] });
	assert.equal((await s.admin.query("select released_at from hold where id = $1", [hold])).rows[0].released_at, null);
	ok(await w.a.releaseHold({ hold, by: w.role.controller, at: T1 }));
	ok(await w.a.issue({ request, at: T1 }));
});

test("SOD-05: the executor cannot mark its own exception resolved", async () => {
	const w = await world();
	const pol = (await s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id;
	await assert.rejects(executor.query("select append_event($1, 'suspense.cleared', $2, null, $3, '{}')", [newId("event"), w.entity, pol]), { code: "42501" });
});

test("Unit: a request bounced twice for the same field escalates", async () => {
	const w = await world();
	const first = ok(await w.submit("worker", w.purchase()));
	const ret: DecisionOutcome = { outcome: "returned", fields: ["terms"] };
	assert.equal(reason(await w.a.decide({ request: first.request, approver: w.role.gm, outcome: { outcome: "returned", fields: ["memo" as never] }, at: T1 })), "free_text_return");
	assert.equal(reason(await w.a.decide({ request: first.request, approver: w.role.gm, outcome: { outcome: "returned", fields: ["business" as never] }, at: T1 })), "free_text_return", "the task fixes the business");
	assert.equal(ok(await w.a.decide({ request: first.request, approver: w.role.gm, outcome: ret, at: T1 })).state, "returned");
	const again = ok(await w.submit("worker", w.purchase({ account: "5000" }), { resubmits: first.request }));
	const second = ok(await w.a.decide({ request: again.request, approver: w.role.gm, outcome: { outcome: "returned", fields: ["account", "terms"] }, at: T1 }));
	assert.deepEqual(second, { decision: null, state: "pending_approval", escalated: ["director"], owner_exception: null });
	assert.equal((await s.admin.query("select count(*)::int as n from decision where action_request = $1", [again.request])).rows[0].n, 0);
	assert.deepEqual((await s.admin.query("select hop, approvers, reason from approval_hop where action_request = $1 order by hop", [again.request])).rows, [
		{ hop: 1, approvers: ["gm"], reason: "routed" },
		{ hop: 2, approvers: ["director"], reason: "returned_again" },
	]);
	assert.equal(reason(await w.a.decide({ request: again.request, approver: w.role.gm, outcome: approve(), at: T1 })), "not_routed", "the bounced approver no longer decides");
});

test("Unit: a card action or a wind-down never escalates, and a field returned twice rejects it back to its requester", async () => {
	const w = await world();
	const { state } = await treasury(s.control, w.entity).snapshot(T1);
	const cap = state.envelopes.tools + state.envelopes.research + state.envelopes.pilot;
	const kinds: [string, Record<string, unknown>, string, RoleTitle][] = [
		["card.create", { monthly_limit_cents: cap }, "monthly_limit_cents", "controller"],
		["card.raise_limit", { card: "card-1", monthly_limit_cents: cap }, "card", "controller"],
		["card.unfreeze", { card: "card-1" }, "card", "ceo"],
		["venture.wind_down", { reason: "thesis falsified" }, "reason", "ceo"],
	];
	// A request's state, its hop count and its owner exceptions.
	const trail = async (req: string) => [
		await w.stateOf(req),
		(await s.admin.query("select count(*)::int as n from approval_hop where action_request = $1", [req])).rows[0].n,
		(await s.admin.query("select count(*)::int as n from owner_exception where action_request = $1", [req])).rows[0].n,
	];
	for (const [kind, fields, field, second] of kinds) {
		const wind = kind === "venture.wind_down";
		const draft = { kind, entity: w.entity, business: wind ? w.business : null, ...fields, expires_at: WEEK };
		const where = wind ? {} : { task: w.entityTask };
		const a = ok(await w.submit("gm", draft, where));
		assert.equal(reason(await w.a.escalate({ request: a.request, by: w.role.ceo, at: T1 })), "fixed_approver", kind);
		assert.deepEqual(await trail(a.request), ["pending_approval", 1, 0], kind);
		const b = ok(await w.submit("gm", draft, where));
		assert.equal(ok(await w.a.decide({ request: b.request, approver: w.role.ceo, outcome: { outcome: "returned", fields: [field as never] }, at: T1 })).state, "returned");
		const c = ok(await w.submit("gm", draft, { ...where, resubmits: b.request }));
		const out = ok(await w.a.decide({ request: c.request, approver: w.role[second], outcome: { outcome: "returned", fields: [field as never] }, at: T1 }));
		assert.equal(out.state, "rejected", kind);
		assert.deepEqual([out.escalated, out.owner_exception], [null, null]);
		const d = (await s.admin.query("select outcome, reason, approver, fields from decision where id = $1", [out.decision])).rows[0];
		assert.deepEqual(d, { outcome: "rejected", reason: "returned_twice", approver: w.role[second], fields: null }, kind);
		assert.deepEqual(await trail(c.request), ["rejected", 1, 0], kind);
		assert.deepEqual((await w.events(c.request)).slice(-1), ["approval.decided"]);
	}
});

test("Unit: a request at the hop cap becomes an owner exception", async () => {
	const w = await world();
	const { request } = ok(await w.submit("worker", w.purchase()));
	assert.deepEqual(ok(await w.a.escalate({ request, by: w.role.gm, at: T1 })).escalated, ["director"]);
	assert.deepEqual(ok(await w.a.escalate({ request, by: w.role.director, at: T1 })).escalated, ["ceo"]);
	const capped = ok(await w.a.escalate({ request, by: w.role.ceo, at: T1 }));
	assert.ok(capped.owner_exception);
	const ox = await s.admin.query("select action_request, act from owner_exception where id = $1", [capped.owner_exception]);
	assert.equal(ox.rows[0].action_request, request);
	assert.match(ox.rows[0].act, /hop_cap/);
	assert.deepEqual(await w.events(request), ["action.requested", "approval.requested", "approval.requested", "approval.requested", "approval.requested", "owner.exception_opened"]);
	await assert.rejects(s.admin.query("insert into approval_hop values ($1, 5, '{owner}', 'escalated')", [request]), { code: "23514" });
});

test("Unit: the owner at the hop cap answers: an escalation or a repeated return is refused and changes nothing", async () => {
	const w = await world();
	const first = ok(await w.submit("worker", w.purchase()));
	ok(await w.a.decide({ request: first.request, approver: w.role.gm, outcome: { outcome: "returned", fields: ["terms"] }, at: T1 }));
	const { request } = ok(await w.submit("worker", w.purchase({ account: "5000" }), { resubmits: first.request }));
	for (const by of [w.role.gm, w.role.director, w.role.ceo]) ok(await w.a.escalate({ request, by, at: T1 }));
	const snapshot = async () => ({
		state: await w.stateOf(request),
		hops: (await s.admin.query("select hop, approvers from approval_hop where action_request = $1 order by hop", [request])).rows,
		exceptions: (await s.admin.query("select count(*)::int as n from owner_exception where action_request = $1", [request])).rows[0].n,
		decisions: (await s.admin.query("select count(*)::int as n from decision where action_request = $1", [request])).rows[0].n,
		events: await w.events(request),
	});
	const before = await snapshot();
	assert.deepEqual(before.hops.at(-1), { hop: 4, approvers: ["owner"] });
	assert.equal(reason(await w.a.escalate({ request, by: w.role.owner, at: T1 })), "owner_must_answer");
	assert.equal(reason(await w.a.decide({ request, approver: w.role.owner, outcome: { outcome: "returned", fields: ["terms"] }, at: T1 })), "owner_must_answer", "a second return of terms");
	assert.deepEqual(await snapshot(), before);
	ok(await w.a.decide({ request, approver: w.role.owner, outcome: approve(), at: T1 }));
	assert.equal(await w.stateOf(request), "approved", "the owner can still answer");
});

test("G-57: a card limit raise approved by the CEO alone is refused, and code caps the limit at the envelopes' sum (SOD-12)", async () => {
	const w = await world();
	const card = (monthly_limit_cents: number) => ({ kind: "card.raise_limit", entity: w.entity, business: null, card: "card-1", monthly_limit_cents, expires_at: WEEK });
	const { state } = await treasury(s.control, w.entity).snapshot(T1);
	const cap = state.envelopes.tools + state.envelopes.research + state.envelopes.pilot;
	assert.equal(reason(await w.submit("gm", card(cap + 1), { task: w.entityTask })), "card_limit_above_envelopes");
	assert.equal(reason(await w.submit("ceo", card(cap), { task: w.entityTask })), "requester_is_fixed_approver");
	assert.equal(reason(await w.submit("controller", card(cap), { task: w.entityTask })), "requester_is_fixed_approver");
	const sub = ok(await w.submit("gm", card(cap), { task: w.entityTask }));
	assert.deepEqual(sub.approvers, ["ceo", "controller"]);
	assert.equal(ok(await w.a.decide({ request: sub.request, approver: w.role.ceo, outcome: approve(), at: T1 })).state, "pending_approval");
	assert.equal(reason(await w.a.reserve({ request: sub.request, at: T1 })), "wrong_state");
	assert.equal(reason(await w.a.issue({ request: sub.request, at: T1 })), "wrong_state");
	assert.equal(ok(await w.a.decide({ request: sub.request, approver: w.role.controller, outcome: approve(), at: T1 })).state, "approved");
	ok(await w.a.reserve({ request: sub.request, at: T1 }));
	assert.equal(ok(await w.a.issue({ request: sub.request, at: T1 })).payload.business, null, "an entity-wide capability names no business");
});

test("G-23: a payee change needs the owner, and a purchase 71 hours after it resolves to the old details", async () => {
	const w = await world();
	const change = { kind: "vendor.update_payment_details", entity: w.entity, business: null, vendor: w.vendor, checkout_domain: "pay.example.net", payment_ref: "card-on-file-2", confirmed_via: "phone on file", expires_at: WEEK };
	const sub = ok(await w.submit("gm", change, { task: w.entityTask }));
	assert.deepEqual(sub.approvers, ["owner"]);
	assert.equal(reason(await w.a.decide({ request: sub.request, approver: w.role.ceo, outcome: approve(), at: T1 })), "not_routed");
	ok(await w.a.decide({ request: sub.request, approver: w.role.owner, outcome: approve(), at: T1 }));
	assert.equal(ok(await w.a.applyPaymentDetails({ request: sub.request })), hoursAfter(T1, 72));
	const resolved = async (h: number) => {
		const { merchant, ...draft } = { ...w.purchase(), merchant: null };
		const r = ok(await w.a.resolve(draft as never, hoursAfter(T1, h)));
		return r.kind === "purchase" ? [r.checkout_domain, r.payment_details] : [];
	};
	assert.deepEqual(await resolved(71), ["billing.example.com", "card-on-file-1"]);
	assert.deepEqual(await resolved(72), ["pay.example.net", "card-on-file-2"]);
	await assert.rejects(s.control.query("insert into payment_details (entity, vendor, checkout_domain, payment_ref, usable_from) values ($1, $2, 'evil.example.org', 'x', now())", [w.entity, w.vendor]), { code: "23514", constraint: "approved_payment_details" });
	const dec = (await s.admin.query("select id from decision where action_request = $1", [sub.request])).rows[0].id;
	await assert.rejects(
		s.control.query("insert into payment_details values ($1, $2, 'pay.example.net', 'card-on-file-2', $3, $4)", [w.entity, w.vendor, hoursAfter(T1, 71), dec]),
		{ code: "23514", constraint: "approved_payment_details" },
		"usable before 72 hours",
	);
	assert.deepEqual(fixedApprovers("vendor.update_payment_details"), ["owner"]);
	assert.equal(ACTION_KINDS["vendor.update_payment_details"].standingCover, false);
});

test("G-20: a hold or stop of every scope, an expired approval and a revoked delegation each block the capability, and a capability lives at most 10 minutes", async () => {
	const w = await world();
	const request = await readyPurchase(w);
	const scopes: Scope[] = [
		{ scope: "action_class", business: w.business, kind: "purchase" },
		{ scope: "business", business: w.business, except: [] },
		{ scope: "entity", entity: w.entity },
		{ scope: "portfolio" },
	];
	for (const scope of scopes) {
		const hold = ok(await w.a.placeHold({ scope, class: "compliance", by: w.role.compliance, at: T1 }));
		assert.deepEqual(await w.a.issue({ request, at: T1 }), { ok: false, reason: "blocked", blockers: [{ blocker: "hold", hold, class: "compliance" }] }, scope.scope);
		ok(await w.a.releaseHold({ hold, by: w.role.compliance, at: T1 }));
		if (scope.scope === "portfolio" || scope.scope === "entity" || scope.scope === "business" || scope.scope === "action_class") {
			assert.equal(reason(await w.a.stop({ scope, owner: w.role.ceo, at: T1 })), "not_a_releaser", "only the owner stops");
			const stop = ok(await w.a.stop({ scope, owner: w.role.owner, at: T1 }));
			assert.deepEqual(await w.a.issue({ request, at: T1 }), { ok: false, reason: "blocked", blockers: [{ blocker: "owner_stop", hold: stop }] }, `stop ${scope.scope}`);
			assert.equal(reason(await w.a.releaseHold({ hold: stop, by: w.role.compliance, at: T1 })), "not_a_releaser");
			ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }));
		}
	}
	const dec = (await s.admin.query("select id from decision where action_request = $1", [request])).rows[0].id;
	assert.deepEqual(await w.a.issue({ request, at: WEEK }), { ok: false, reason: "blocked", blockers: [{ blocker: "action_expired" }, { blocker: "approval_expired", decision: dec }] });
	ok(await w.a.delegate(w.delegation(w.role.gm, "spend", 2, true)));
	assert.deepEqual(await w.a.issue({ request, at: T1 }), { ok: false, reason: "blocked", blockers: [{ blocker: "delegation_revoked", role: w.role.gm }] });
	// The executor reads the same guards before its provider call: open holds, the approvals and their roles' latest delegations.
	const guards = await executor.query(
		`select d.approver, r.name, (select g.revoked from delegation g where g.role = d.approver and g.kind = 'spend' order by g.version desc limit 1) as revoked,
		(select count(*)::int from hold where released_at is null) as holds from decision d join role r on r.id = d.approver where d.action_request = $1`,
		[request],
	);
	assert.deepEqual(guards.rows, [{ approver: w.role.gm, name: "gm", revoked: true, holds: 0 }]);
	const pending = ok(await w.submit("worker", w.purchase()));
	assert.equal(reason(await w.a.decide({ request: pending.request, approver: w.role.gm, outcome: approve(), at: T1 })), "no_delegation", "a revoked approver cannot decide either");
	ok(await w.a.delegate(w.delegation(w.role.gm, "spend", 3)));
	await assert.rejects(
		s.control.query("insert into capability (id, action_request, nonce, issued_at, expires_at, payload, signature) values ($1, $2, 'n', $3, $4, '{}', 'x')", [newId("capability"), request, T1, new Date(Date.parse(T1) + 10 * 60_000 + 1).toISOString()]),
		{ code: "23514", constraint: "capability_lifetime" },
	);
	const cap = ok(await w.a.issue({ request, at: T1 }));
	assert.equal(Date.parse(cap.payload.expires_at) - Date.parse(T1), 10 * 60_000);
	assert.equal(reason(await w.a.issue({ request, at: cap.payload.expires_at })), "capability_expired", "an expired capability is not handed out again");
});

test("Lifecycle: a capability that expires unclaimed moves its request to expired and releases its money, once", async () => {
	const w = await world();
	const t = treasury(s.control, w.entity);
	const free = async (at: Instant) => {
		const { state, policy } = await t.snapshot(at);
		return derive(state, policy).freeCash;
	};
	const released = async (req: ActionRequestId) =>
		(await s.admin.query("select r.state, count(e.id)::int as events from reservation r left join event e on e.type = 'reservation.released' and e.payload ->> 'reservation' = r.id where r.action_request = $1 group by r.id, r.state", [req])).rows;
	const before = await free(T1);
	const once = await readyPurchase(w);
	const crashed = await readyPurchase(w);
	ok(await w.a.recordQuote({ vendor: w.vendor, quoted_at: T1, period: "month", unit_cents: 2800, min_term_months: 12, source: "billing page" }));
	const plan = ok(await w.submit("gm", w.purchase({ terms: { period: "month", unit_cents: 2800, min_term_months: 12, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 } })));
	ok(await w.a.decide({ request: plan.request, approver: w.role.owner, outcome: approve(), at: T1 }));
	ok(await w.a.reserve({ request: plan.request, at: T1 }));
	assert.equal(before - (await free(T1)), 2 * 2000 + 33_600);
	for (const request of [once, plan.request]) {
		const cap = ok(await w.a.issue({ request, at: T1 }));
		const at = cap.payload.expires_at;
		assert.deepEqual(await w.a.issue({ request, at }), { ok: false, reason: "capability_expired" });
		assert.deepEqual(await w.a.issue({ request, at }), { ok: false, reason: "capability_expired" }, "a retry changes nothing");
		assert.equal(await w.stateOf(request), "expired");
		assert.deepEqual((await w.events(request)).slice(-2), ["capability.issued", "action.transitioned"]);
		assert.ok((await released(request)).every((r) => r.state === "released" && r.events === 1), "each reservation released once, with its event");
		assert.equal(reason(await w.a.claimed({ request })), "not_claimed");
	}
	// A crash after the transition and before treasury's release: the retry releases what is left.
	const cap = ok(await w.a.issue({ request: crashed, at: T1 }));
	await s.admin.query("update action_request set state = 'expired' where id = $1", [crashed]);
	assert.deepEqual(await w.a.issue({ request: crashed, at: cap.payload.expires_at }), { ok: false, reason: "capability_expired" });
	assert.deepEqual(await released(crashed), [{ state: "released", events: 1 }]);
	assert.equal(await free(hoursAfter(T1, 1)), before, "the money is free again");
});

test("G-28: a wind-down with no challenge, or one the proposer challenged, is refused (SOD-01)", async () => {
	const w = await world();
	const sub = ok(await w.submit("gm", { kind: "venture.wind_down", entity: w.entity, business: w.business, reason: "thesis falsified", expires_at: WEEK }));
	assert.deepEqual(sub.approvers, ["ceo"]);
	assert.equal(reason(await w.a.decide({ request: sub.request, approver: w.role.ceo, outcome: approve(), at: T1 })), "challenge_missing");
	const challenge = (challenger: RoleId) => ({ challenger, evidence_at: T0, conclusion_at: T1, challenger_route: "route-b", proposer_route: "route-a", routes_available: 2, changed_outcome: false });
	ok(await w.a.recordChallenge({ request: sub.request, challenge: challenge(w.role.gm) }));
	assert.equal(reason(await w.a.decide({ request: sub.request, approver: w.role.ceo, challenger: w.role.gm, outcome: approve(), at: T1 })), "challenger_is_proposer");
	await assert.rejects(w.a.recordChallenge({ request: sub.request, challenge: { ...challenge(w.role.independent_reviewer), challenger_route: "route-a" } }), { code: "23514" }, "two routes, one used twice");
	ok(await w.a.recordChallenge({ request: sub.request, challenge: challenge(w.role.independent_reviewer) }));
	assert.equal(ok(await w.a.decide({ request: sub.request, approver: w.role.ceo, challenger: w.role.independent_reviewer, outcome: approve(), at: T1 })).state, "approved");
	assert.equal(reason(await w.a.reserve({ request: sub.request, at: T1 })), "internal_kind", "a wind-down gets no capability");
});

test("G-29: a decision citing a claim that expired yesterday is refused, and a claim that goes stale blocks the capability", async () => {
	const claims = new Map<MemoryClaimId, Claim>();
	const w = await world({ claims });
	const fresh = newId("memory_claim") as MemoryClaimId;
	const stale = newId("memory_claim") as MemoryClaimId;
	claims.set(fresh, { id: fresh, status: "verified", review_by: hoursAfter(T1, 48) });
	claims.set(stale, { id: stale, status: "verified", review_by: hoursAfter(T1, -24) });
	const { request } = ok(await w.submit("worker", w.purchase()));
	assert.equal(reason(await w.a.decide({ request, approver: w.role.gm, outcome: approve(), citations: [stale], at: T1 })), "stale_citation");
	ok(await w.a.decide({ request, approver: w.role.gm, outcome: approve(), citations: [fresh], at: T1 }));
	assert.deepEqual((await s.admin.query("select claim from decision_citation")).rows.filter((r) => r.claim === fresh).length, 1);
	ok(await w.a.reserve({ request, at: T1 }));
	claims.set(fresh, { id: fresh, status: "contested", review_by: hoursAfter(T1, 48) });
	assert.equal(reason(await w.a.issue({ request, at: T1 })), "stale_citation");
});

test("G-31: starting production with O-7 unset exits with owner_decision_missing:O-7", async () => {
	const w = await world();
	const today = "2026-12-01" as IsoDay;
	const decided = Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: `as the charter says for ${id}`, decided_on: "2026-11-30", review_on: "2027-11-30" }]));
	assert.deepEqual(await w.a.startRefusals("production", today), OWNER_DECISION_IDS.map((id) => `owner_decision_missing:${id}`));
	const { "O-7": _, ...rest } = decided;
	assert.equal(reason(await w.a.signOwnerDecisions(signDocument({ editor: "ceo", effective_at: T1, decisions: decided }, ceoKey.privateKey))), "owner_signature_required");
	ok(await w.a.signOwnerDecisions(signDocument({ editor: "owner", effective_at: T1, decisions: rest }, owner.privateKey)));
	assert.deepEqual(await w.a.startRefusals("production", today), ["owner_decision_missing:O-7"]);
	const pem = join(mkdtempSync(join(tmpdir(), "owner-")), "owner.pem");
	writeFileSync(pem, owner.publicKey.export({ type: "spki", format: "pem" }));
	const start = spawnSync(process.execPath, [new URL("start.ts", import.meta.url).pathname], {
		encoding: "utf8",
		env: { ...process.env, DATABASE_URL: (() => { const u = new URL(s.url); u.username = "office_control"; return u.toString(); })(), OFFICE_ENV: "production", OFFICE_ENTITY: w.entity, OWNER_PUBLIC_KEY: pem },
	});
	assert.deepEqual([start.status, start.stdout.trim()], [1, "owner_decision_missing:O-7"], start.stderr);
	assert.deepEqual(await w.a.startRefusals("development", today), []);
	ok(await w.a.signOwnerDecisions(signDocument({ editor: "owner", effective_at: hoursAfter(T1, 1), decisions: decided }, owner.privateKey)));
	assert.deepEqual(await w.a.startRefusals("production", today), []);
});

test("A policy version takes effect after the latest one: a replayed earlier version is refused and rolls nothing back", async () => {
	const w = await world();
	const floor = async () => (await s.admin.query("select version, document -> 'reserve' ->> 'floor_cents' as floor from policy_version where entity = $1 order by version desc limit 1", [w.entity])).rows[0];
	const policy = vectors.policy as { reserve: object };
	const at = (floor_cents: number, effective_at: Instant) => signDocument({ editor: "owner", effective_at, policy: { ...policy, reserve: { ...policy.reserve, floor_cents } } }, owner.privateKey);
	const a = at(30_000, hoursAfter(T0, 24));
	ok(await w.a.publishPolicy(a));
	ok(await w.a.publishPolicy(at(40_000, hoursAfter(T0, 48))));
	assert.deepEqual(await floor(), { version: 3, floor: "40000" });
	assert.equal(reason(await w.a.publishPolicy(a)), "stale_policy", "a replay of an earlier signed version");
	assert.equal(reason(await w.a.publishPolicy(at(50_000, hoursAfter(T0, 48)))), "stale_policy", "the same effective time as the latest");
	assert.deepEqual(await floor(), { version: 3, floor: "40000" }, "a refused version writes nothing");
	ok(await w.a.publishPolicy(at(50_000, hoursAfter(T0, 49))));
	assert.deepEqual(await floor(), { version: 4, floor: "50000" });
});

test("G-08: control refuses a new policy version with a key the policy does not define, and still reads a stored one", async () => {
	const w = await world();
	const extra = { ...(vectors.policy as object), burst_cents: 1 };
	assert.equal(reason(await w.a.publishPolicy(signDocument({ editor: "owner", effective_at: hoursAfter(T0, 24), policy: extra }, owner.privateKey))), "unknown_policy_key");
	assert.equal(await count("select max(version)::int as n from policy_version where entity = $1", [w.entity]), 1, "a refused version writes nothing");
	// A version stored with such a key, as a later control could write: this one reads it without the key.
	await s.admin.query("insert into policy_version (id, entity, version, document, signature) values ($1, $2, 2, $3, 'fixture')", [newId("policy_version"), w.entity, extra]);
	const { policy } = await treasury(s.control, w.entity).snapshot(T1);
	assert.equal(policy.velocity_cap.max_cents, (vectors.policy as { velocity_cap: { max_cents: number } }).velocity_cap.max_cents);
	assert.ok(!("burst_cents" in policy));
	await readyPurchase(w);
});

test("A policy version recorded before migration 0012 has no effective time, and its replay is refused from the first publish after it", async () => {
	const w = await world();
	const policy = vectors.policy as { reserve: object };
	const at = (floor_cents: number, effective_at: Instant) => signDocument({ editor: "owner", effective_at, policy: { ...policy, reserve: { ...policy.reserve, floor_cents } } }, owner.privateKey);
	const earlier = at(30_000, hoursAfter(T0, 24));
	// What 0012 leaves of a version published before it: the policy and its signature, and no effective time.
	await s.admin.query("insert into policy_version (id, entity, version, document, signature) values ($1, $2, 2, $3, $4)", [newId("policy_version"), w.entity, JSON.parse(earlier).policy, JSON.parse(earlier).signature]);
	assert.equal(reason(await w.a.publishPolicy(earlier)), "stale_policy");
	assert.equal(await count("select max(version)::int as n from policy_version where entity = $1", [w.entity]), 2, "a refused version writes nothing");
	ok(await w.a.publishPolicy(at(40_000, hoursAfter(T0, 23))));
	assert.equal(reason(await w.a.publishPolicy(earlier)), "stale_policy", "and after a version with an effective time");
});

test("An owner decision record takes effect after the latest one: a replayed earlier record is refused", async () => {
	const w = await world();
	const today = "2026-12-01" as IsoDay;
	const decided = Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: "x", decided_on: "2026-11-30", review_on: "2027-11-30" }]));
	const { "O-7": _, ...partial } = decided;
	const old = signDocument({ editor: "owner", effective_at: T1, decisions: partial }, owner.privateKey);
	assert.equal(ok(await w.a.signOwnerDecisions(old)), 1);
	const second = signDocument({ editor: "owner", effective_at: hoursAfter(T1, 1), decisions: partial }, owner.privateKey);
	assert.equal(ok(await w.a.signOwnerDecisions(second)), 2);
	assert.equal(ok(await w.a.signOwnerDecisions(signDocument({ editor: "owner", effective_at: hoursAfter(T1, 2), decisions: decided }, owner.privateKey))), 3);
	assert.equal(reason(await w.a.signOwnerDecisions(old)), "stale_record");
	assert.equal(reason(await w.a.signOwnerDecisions(second)), "stale_record", "a replay of a later record than the first");
	assert.deepEqual(await w.a.startRefusals("production", today), [], "the latest record stays in force");
});

test("The owner replaces a passkey: the new one takes effect once the owner key or an enrolled passkey signs it, and records the old one signed keep verifying until the owner removes it", async () => {
	const w = await world();
	const today = "2026-12-01" as IsoDay;
	const [a, b, stranger] = [softPasskey("localhost", "http://localhost:5173", w.entity), softPasskey("localhost", "http://localhost:5173", w.entity), softPasskey("localhost", "http://localhost:5173", w.entity)];
	const session = { id: "sess-1", oid: "00000000-0000-4000-8000-0000000000aa", signed_in_at: T0 };
	const by = (p: typeof a, body: Record<string, unknown>) => canonical({ ...body, signature: p.sign(canonical(body)) });
	assert.equal(reason(await w.a.enrollPasskey(by(a, a.record), session)), "owner_signature_required", "a passkey cannot enroll itself");
	assert.equal(reason(await w.a.enrollPasskey(signDocument(a.record, ceoKey.privateKey), session)), "owner_signature_required");
	// The operator's step: passkey.ts signs the record with the owner key, offline.
	const dir = mkdtempSync(join(tmpdir(), "passkey-"));
	writeFileSync(join(dir, "record.json"), JSON.stringify(a.record));
	writeFileSync(join(dir, "owner.pem"), owner.privateKey.export({ type: "pkcs8", format: "pem" }));
	const step = spawnSync(process.execPath, [new URL("passkey.ts", import.meta.url).pathname, join(dir, "record.json"), join(dir, "owner.pem")], { encoding: "utf8" });
	assert.equal(step.status, 0, step.stderr);
	assert.equal(ok(await w.a.enrollPasskey(step.stdout.trim(), session)), a.passkey.credentialId, "the operator's step binds the first passkey to the owner key");
	const decided = Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: "x", decided_on: "2026-11-30", review_on: "2027-11-30" }]));
	ok(await w.a.signOwnerDecisions(by(a, { editor: "owner", effective_at: T1, decisions: decided }), session));
	assert.deepEqual(await w.a.startRefusals("production", today), []);
	assert.equal(reason(await w.a.enrollPasskey(by(stranger, b.record), session)), "owner_signature_required", "a passkey nobody enrolled cannot bind another");
	assert.equal(ok(await w.a.enrollPasskey(by(a, b.record), session)), b.passkey.credentialId);
	assert.equal(ok(await w.a.enrollPasskey(by(a, b.record), session)), b.passkey.credentialId, "a replay changes nothing");
	assert.deepEqual(await w.a.startRefusals("production", today), [], "the record A signed still verifies after B is enrolled");
	ok(await w.a.publishPolicy(by(b, { editor: "owner", effective_at: T1, policy: vectors.policy }), session));
	const removeA = { credential_id: a.passkey.credentialId, entity: w.entity, removed_at: T1 };
	assert.equal(reason(await w.a.removePasskey(by(stranger, removeA), session)), "owner_signature_required");
	ok(await w.a.removePasskey(by(b, removeA), session));
	assert.equal(reason(await w.a.removePasskey(by(b, removeA), session)), "wrong_state", "a second removal of the same passkey is refused, not an error");
	assert.equal(reason(await w.a.removePasskey(signDocument(removeA, owner.privateKey), session)), "wrong_state", "the same with the owner key");
	assert.deepEqual(await w.a.startRefusals("production", today), OWNER_DECISION_IDS.map((id) => `owner_decision_missing:${id}`), "a removed passkey verifies nothing it signed");
	assert.equal(reason(await w.a.signOwnerDecisions(by(a, { editor: "owner", effective_at: hoursAfter(T1, 1), decisions: decided }), session)), "owner_signature_required");
	ok(await w.a.signOwnerDecisions(by(b, { editor: "owner", effective_at: hoursAfter(T1, 1), decisions: decided }), session));
	assert.deepEqual(await w.a.startRefusals("production", today), []);
	assert.equal(reason(await w.a.enrollPasskey(signDocument(a.record, owner.privateKey), session)), "passkey_removed", "a removed passkey never returns");
	const events = (await s.admin.query("select type, payload from event where entity = $1 and type like 'owner.passkey_%' order by chain, seq", [w.entity])).rows;
	assert.deepEqual(events.map((e) => [e.type, e.payload.credential_id, e.payload.session.id]), [
		["owner.passkey_enrolled", a.passkey.credentialId, "sess-1"],
		["owner.passkey_enrolled", b.passkey.credentialId, "sess-1"],
		["owner.passkey_removed", a.passkey.credentialId, "sess-1"],
	]);
	for (const sql of ["update owner_passkey set document = '{}'", "delete from owner_passkey"]) await assert.rejects(s.control.query(`${sql} where entity is not null`), { code: "42501" }, sql);
});

test("The operator's step signs an enrollment or a removal with exactly its keys, and nothing else", () => {
	const dir = mkdtempSync(join(tmpdir(), "passkey-"));
	writeFileSync(join(dir, "owner.pem"), owner.privateKey.export({ type: "pkcs8", format: "pem" }));
	const step = (record: Record<string, unknown>) => {
		writeFileSync(join(dir, "record.json"), JSON.stringify(record));
		return spawnSync(process.execPath, [new URL("passkey.ts", import.meta.url).pathname, join(dir, "record.json"), join(dir, "owner.pem")], { encoding: "utf8" });
	};
	const removal = { credential_id: "AAAA", entity: "ent_1", removed_at: T1 };
	assert.equal(step(removal).status, 0);
	for (const bad of [{ ...removal, extra: "x" }, { credential_id: "AAAA", removed_at: T1 }, { ...removal, origin: "https://example.com" }]) {
		const r = step(bad);
		assert.notEqual(r.status, 0, JSON.stringify(bad));
		assert.match(r.stderr, /the record must hold exactly credential_id, entity, origin, public_key, rp_id, or credential_id, entity, removed_at/);
		assert.equal(r.stdout, "", "it prints no signed record");
	}
});

test("Rows nobody signed in owner_passkey never block the owner's signed enrollment or removal", async () => {
	const w = await world();
	const [a, b] = [softPasskey("localhost", "http://localhost:5173", w.entity), softPasskey("localhost", "http://localhost:5173", w.entity)];
	const forge = (p: typeof a, act: string) => s.control.query("insert into owner_passkey (entity, credential_id, act, document) values ($1, $2, $3, '{}')", [w.entity, p.passkey.credentialId, act]);
	const by = (p: typeof a, body: Record<string, unknown>) => canonical({ ...body, signature: p.sign(canonical(body)) });
	await forge(a, "removed");
	await forge(a, "enrolled");
	await forge(b, "enrolled");
	assert.equal(ok(await w.a.enrollPasskey(signDocument(a.record, owner.privateKey))), a.passkey.credentialId, "a forged removal does not refuse a signed enrollment");
	assert.equal(ok(await w.a.enrollPasskey(by(a, b.record))), b.passkey.credentialId);
	assert.deepEqual(await w.a.passkeys(), [a.passkey.credentialId, b.passkey.credentialId], "a forged enrollment does not stand in for a signed one");
	await forge(b, "removed");
	const removeA = signDocument({ credential_id: a.passkey.credentialId, entity: w.entity, removed_at: T1 }, owner.privateKey);
	ok(await w.a.removePasskey(removeA));
	assert.equal(reason(await w.a.removePasskey(removeA)), "wrong_state");
	await forge(a, "enrolled");
	assert.deepEqual(await w.a.passkeys(), [b.passkey.credentialId], "the signed removal takes effect, and the forged rows add or hide nothing");
	assert.equal(reason(await w.a.enrollPasskey(signDocument(a.record, owner.privateKey))), "passkey_removed", "a removed passkey never returns");
	const events = (await s.admin.query("select type, payload ->> 'credential_id' as id from event where entity = $1 and type like 'owner.passkey_%' order by chain, seq", [w.entity])).rows;
	assert.deepEqual(events.map((e) => [e.type, e.id]), [
		["owner.passkey_enrolled", a.passkey.credentialId],
		["owner.passkey_enrolled", b.passkey.credentialId],
		["owner.passkey_removed", a.passkey.credentialId],
	]);
});

// control replays owner_passkey in seq order, so the order the rows were written in must be the order they are read in.
// A copy of a signed removal placed before the enrollments it followed would withdraw the passkey that signed them.
test("A copied removal cannot hide a passkey: control cannot choose a row's seq, and a copy at the end changes nothing", async () => {
	const w = await world();
	const [a, b] = [softPasskey("localhost", "http://localhost:5173", w.entity), softPasskey("localhost", "http://localhost:5173", w.entity)];
	const by = (p: typeof a, body: Record<string, unknown>) => canonical({ ...body, signature: p.sign(canonical(body)) });
	ok(await w.a.enrollPasskey(signDocument(a.record, owner.privateKey)));
	ok(await w.a.enrollPasskey(by(a, b.record)));
	const removeA = signDocument({ credential_id: a.passkey.credentialId, entity: w.entity, removed_at: T1 }, owner.privateKey);
	ok(await w.a.removePasskey(removeA));
	assert.deepEqual(await w.a.passkeys(), [b.passkey.credentialId]);
	await assert.rejects(s.control.query("insert into owner_passkey (seq, entity, credential_id, act, document) values (-1, $1, $2, 'removed', $3)", [w.entity, a.passkey.credentialId, removeA]), { code: "42501" });
	await assert.rejects(s.control.query("insert into owner_passkey (seq, entity, credential_id, act, document) overriding system value values (-1, $1, $2, 'removed', $3)", [w.entity, a.passkey.credentialId, removeA]), { code: "42501" });
	await s.control.query("insert into owner_passkey (entity, credential_id, act, document) values ($1, $2, 'removed', $3)", [w.entity, a.passkey.credentialId, removeA]);
	assert.deepEqual(await w.a.passkeys(), [b.passkey.credentialId], "a copy appended after the original hides nothing");
});

// Each owner command takes the chain heads before it reads owner_passkey, so two at once run one after the other. The
// test holds the heads while both start: in series the second sees the first's row and replays it; without the heads
// both read an empty table, both insert, and both record an enrollment.
test("Two enrollments of one passkey at once give the serial result: one row and one event, and both return it", async () => {
	const w = await world();
	const a = softPasskey("localhost", "http://localhost:5173", w.entity);
	const signed = signDocument(a.record, owner.privateKey);
	const gate = await s.admin.connect();
	try {
		await gate.query("begin");
		await gate.query("select lock_chain_heads()");
		const both = [w.a.enrollPasskey(signed), w.a.enrollPasskey(signed)];
		const waiting = "select count(*)::int as n from pg_stat_activity where datname = current_database() and usename = 'office_control' and wait_event_type = 'Lock'";
		for (let i = 0; i < 300 && (await count(waiting)) < 2; i++) await new Promise((r) => setTimeout(r, 20));
		assert.equal(await count(waiting), 2, "both enrollments wait on the chain heads");
		await gate.query("commit");
		assert.deepEqual((await Promise.all(both)).map(ok), [a.passkey.credentialId, a.passkey.credentialId]);
	} finally {
		gate.release();
	}
	assert.equal(await count("select count(*)::int as n from owner_passkey where entity = $1", [w.entity]), 1);
	assert.equal(await count("select count(*)::int as n from event where entity = $1 and type = 'owner.passkey_enrolled'", [w.entity]), 1);
	assert.deepEqual(await w.a.passkeys(), [a.passkey.credentialId]);
});

// owner_passkey keeps each entity's passkeys, so each enrollment and removal names its entity. The owner's passkey A is
// enrolled for two entities; B only for the first, by A.
test("An enrollment or removal signed for one entity is refused by another, and a copy in its rows adds or hides nothing", async () => {
	const [w, v] = [await world(), await world()];
	const [a, b] = [softPasskey("localhost", "http://localhost:5173", w.entity), softPasskey("localhost", "http://localhost:5173", w.entity)];
	const by = (p: typeof a, body: Record<string, unknown>) => canonical({ ...body, signature: p.sign(canonical(body)) });
	ok(await w.a.enrollPasskey(signDocument(a.record, owner.privateKey)));
	ok(await v.a.enrollPasskey(signDocument({ ...a.record, entity: v.entity }, owner.privateKey)));
	const enrollB = by(a, b.record);
	ok(await w.a.enrollPasskey(enrollB));
	const removeA = signDocument({ credential_id: a.passkey.credentialId, entity: w.entity, removed_at: T1 }, owner.privateKey);
	ok(await w.a.removePasskey(removeA));
	assert.equal(reason(await v.a.enrollPasskey(enrollB)), "wrong_entity");
	assert.equal(reason(await v.a.removePasskey(removeA)), "wrong_entity");
	const copy = (act: string, p: typeof a, document: string) => s.control.query("insert into owner_passkey (entity, credential_id, act, document) values ($1, $2, $3, $4)", [v.entity, p.passkey.credentialId, act, document]);
	await copy("enrolled", b, enrollB);
	await copy("removed", a, removeA);
	assert.deepEqual(await v.a.passkeys(), [a.passkey.credentialId], "the copies add and hide nothing in the other entity");
	assert.deepEqual(await w.a.passkeys(), [b.passkey.credentialId]);
	const events = async (entity: string) => (await s.admin.query("select type from event where entity = $1 and type like 'owner.passkey_%' order by chain, seq", [entity])).rows.map((e) => e.type);
	assert.deepEqual(await events(v.entity), ["owner.passkey_enrolled"], "a refused document records nothing");
});

// Before documents named their entity, an enrollment held credential_id, origin, public_key and rp_id, and a removal
// credential_id and removed_at. A database that stored them, which only development ones did, keeps them as rows that
// count for nothing: the owner's passkey page offers Create again, and the operator signs the new record.
test("An enrollment or removal stored before documents named their entity counts for nothing, and the owner enrolls the passkey again", async () => {
	const w = await world();
	const a = softPasskey("localhost", "http://localhost:5173", w.entity);
	const { entity: _, ...unbound } = a.record;
	const store = (act: string, document: string) => s.control.query("insert into owner_passkey (entity, credential_id, act, document) values ($1, $2, $3, $4)", [w.entity, a.passkey.credentialId, act, document]);
	await store("enrolled", signDocument(unbound, owner.privateKey));
	assert.deepEqual(await w.a.passkeys(), []);
	assert.equal(reason(await w.a.enrollPasskey(signDocument(unbound, owner.privateKey))), "owner_signature_required", "a record without its entity is not one control accepts");
	assert.equal(ok(await w.a.enrollPasskey(signDocument(a.record, owner.privateKey))), a.passkey.credentialId);
	await store("removed", signDocument({ credential_id: a.passkey.credentialId, removed_at: T1 }, owner.privateKey));
	assert.deepEqual(await w.a.passkeys(), [a.passkey.credentialId], "an old removal hides nothing either");
});

// Rows written out of seq order: B's enrollment, which A signed, lies on disk before A's. Read in seq order, A is enrolled
// first and binds B; read in disk order, B's comes first and binds nothing.
test("control reads owner_passkey in seq order, not in the order its rows lie on disk", async () => {
	const w = await world();
	const [a, b] = [softPasskey("localhost", "http://localhost:5173", w.entity), softPasskey("localhost", "http://localhost:5173", w.entity)];
	const by = (p: typeof a, body: Record<string, unknown>) => canonical({ ...body, signature: p.sign(canonical(body)) });
	const seq = 1_000_000_000 + Math.floor(Math.random() * 1_000_000);
	const write = (n: number, p: typeof a, document: string) => s.admin.query("insert into owner_passkey (seq, entity, credential_id, act, document) values ($1, $2, $3, 'enrolled', $4)", [n, w.entity, p.passkey.credentialId, document]);
	await write(seq + 1, b, by(a, b.record));
	await write(seq, a, signDocument(a.record, owner.privateKey));
	assert.deepEqual(await w.a.passkeys(), [a.passkey.credentialId, b.passkey.credentialId]);
});

test("The owner releases by hand only an open one-off reservation the policy in force would not approve: never one it approves, a subscription's month or a claimed one (05-treasury)", async () => {
	const w = await world();
	const session = { id: "sess-r", oid: "00000000-0000-4000-8000-0000000000aa", signed_in_at: T0 };
	const held = async (request: ActionRequestId) => (await s.admin.query("select id, state from reservation where action_request = $1 order by month nulls first", [request])).rows;
	const request = await readyPurchase(w);
	const [{ id: reservation }] = await held(request);
	assert.equal(reason(await w.a.releaseReservation({ reservation, owner: w.role.owner, at: T1, session })), "not_flagged", "the policy in force still approves it");
	const claimed = await readyPurchase(w);
	await executorClaims(w, claimed, ok(await w.a.issue({ request: claimed, at: T1 })).capability);
	ok(await w.a.recordQuote({ vendor: w.vendor, quoted_at: T1, period: "month", unit_cents: 2800, min_term_months: 12, source: "billing page" }));
	const plan = ok(await w.submit("gm", w.purchase({ terms: { period: "month", unit_cents: 2800, min_term_months: 12, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 } })));
	ok(await w.a.decide({ request: plan.request, approver: w.role.owner, outcome: approve(), at: T1 }));
	ok(await w.a.reserve({ request: plan.request, at: T1 }));
	const months = await held(plan.request);
	// A GM limit below the one-off and a reserve floor that leaves almost nothing free: no limit covers the purchases or a month of the plan any more.
	const policy = vectors.policy as { reserve: object; single_action_limits: { gm: object } };
	ok(await w.a.publishPolicy(signDocument({ editor: "owner", effective_at: T1, policy: { ...policy, reserve: { ...policy.reserve, floor_cents: 1_990_000 }, single_action_limits: { ...policy.single_action_limits, gm: { ...policy.single_action_limits.gm, max_cents: 1500 } } } }, owner.privateKey)));
	assert.equal(reason(await w.a.releaseReservation({ reservation, owner: w.role.ceo, at: T1, session })), "not_owner");
	for (const m of months) assert.equal(reason(await w.a.releaseReservation({ reservation: m.id, owner: w.role.owner, at: T1, session })), "subscription_month", m.id);
	assert.deepEqual(await held(plan.request), months, "every month stays reserved: the plan's capability names no reservation to recheck");
	const [{ id: claimedReservation }] = await held(claimed);
	assert.equal(reason(await w.a.releaseReservation({ reservation: claimedReservation, owner: w.role.owner, at: T1, session })), "capability_claimed", "the provider call may land");
	assert.deepEqual(await held(claimed), [{ id: claimedReservation, state: "open" }]);
	ok(await w.a.releaseReservation({ reservation, owner: w.role.owner, at: T1, session }));
	assert.deepEqual(await held(request), [{ id: reservation, state: "released" }]);
	const e = (await s.admin.query("select payload from event where type = 'reservation.released' and payload ->> 'reservation' = $1", [reservation])).rows;
	assert.deepEqual(e.map((x) => x.payload.session), [session], "the owner's session is on treasury's event");
	ok(await w.a.releaseReservation({ reservation, owner: w.role.owner, at: T1, session }));
	assert.equal((await s.admin.query("select count(*)::int as n from event where type = 'reservation.released' and payload ->> 'reservation' = $1", [reservation])).rows[0].n, 1, "a replay releases nothing twice");
});

test("G-19: the action_kind table holds the registry's rows", async () => {
	const rows = (await s.admin.query(`select kind, money_rail, permission, effect, standing_cover, approval, approvers, stop_runbook, rail, runbook from action_kind order by kind collate "C"`)).rows;
	const want = Object.entries(ACTION_KINDS)
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([kind, k]) => ({
			kind,
			money_rail: k.rail !== null,
			permission: k.permission,
			effect: k.effect,
			standing_cover: k.standingCover,
			approval: k.approval.mode,
			approvers: k.approval.mode === "routed" ? null : [...k.approval.titles],
			stop_runbook: k.stopRunbook,
			rail: k.rail,
			runbook: k.runbook,
		}));
	assert.deepEqual(rows, want);
});

test("The owner stops and resumes one action class, one business, the entity or the portfolio; a stop that names no real target, or a kind a stop cannot block, is refused", async () => {
	const w = await world();
	const other = newId("business") as BusinessId;
	const elsewhere = newId("legal_entity") as LegalEntityId;
	await s.admin.query("insert into entity values ($1, 'Other LLC')", [elsewhere]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, elsewhere]);
	const missing = [
		{ scope: "business", business: newId("business"), except: [] },
		{ scope: "business", business: "", except: [] },
		{ scope: "business", business: other, except: [] },
		{ scope: "action_class", business: newId("business"), kind: "purchase" },
		{ scope: "action_class", business: w.business, kind: "teleport" },
		{ scope: "entity", entity: elsewhere },
		{ scope: "entity", entity: newId("legal_entity") },
	] as unknown as Scope[];
	const stops = await count("select count(*)::int as n from hold where class = 'stop'");
	for (const scope of missing) assert.equal(reason(await w.a.stop({ scope: scope as never, owner: w.role.owner, at: T1 })), "unknown_target", JSON.stringify(scope));
	// A stop-runbook kind is how an owner stop acts, so a stop never blocks it (07-security): a stop of one would block nothing.
	for (const kind of Object.keys(ACTION_KINDS).filter((k) => ACTION_KINDS[k as keyof typeof ACTION_KINDS].stopRunbook))
		assert.equal(reason(await w.a.stop({ scope: { scope: "action_class", business: w.business, kind } as never, owner: w.role.owner, at: T1 })), "not_stoppable", kind);
	assert.equal(await count("select count(*)::int as n from hold where class = 'stop'"), stops, "a refused stop places no hold");
	const real: Scope[] = [{ scope: "action_class", business: w.business, kind: "purchase" }, { scope: "business", business: w.business, except: [] }, { scope: "entity", entity: w.entity }, { scope: "portfolio" }];
	for (const scope of real) {
		const hold = ok(await w.a.stop({ scope: scope as never, owner: w.role.owner, at: T1 }));
		ok(await w.a.releaseHold({ hold, by: w.role.owner, at: T1 }));
	}
});

// A connector's vault exception as provisioning opens it (L61 C): the owner exception, and its owner.exception_opened
// event naming the connector and, when given, the secrets the operator puts in the vault.
async function vaultException(w: { entity: LegalEntityId; business: BusinessId }, secrets?: string[]) {
	const ox = newId("owner_exception") as OwnerExceptionId;
	const connector = newId("connector");
	const act = "put the connector's secrets in the vault";
	await s.admin.query("insert into owner_exception (id, business, deadline, act) values ($1, $2, now() + interval '7 days', $3)", [ox, w.business, act]);
	const payload = { owner_exception: ox, act, connector, ...(secrets ? { secrets } : {}) };
	await s.control.query("select append_event($1, 'owner.exception_opened', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4, null, null)", [newId("event"), w.entity, w.business, payload]);
	return { ox, connector };
}

test("I17 (L67, L82): the clear of a vault exception asks the executor's vault for the secrets it names, refuses vault_missing naming each absent one and never a value, clears once all are present, and never asks for an exception that names none", async () => {
	const asked: unknown[] = [];
	let absent = ["stripe/webhook-secret"];
	const w = await world({ vaultAbsent: async (x) => (asked.push(x), { absent }) });
	const secrets = ["stripe/restricted-key", "stripe/webhook-secret"];
	const { ox, connector } = await vaultException(w, secrets);
	const open = () => count("select count(*)::int as n from owner_exception where id = $1 and cleared_at is null", [ox]);
	assert.deepEqual(await w.a.clearException({ exception: ox, owner: w.role.owner, minutes: 5, at: T1 }), { ok: false, reason: "vault_missing", missing: [`${connector.replace("_", "-")}--stripe-webhook-secret`] });
	assert.deepEqual(asked, [{ connector, names: secrets }], "the vault is asked for the exception's connector and secret names");
	assert.equal(await open(), 1, "a refused clear clears nothing");
	absent = [];
	ok(await w.a.clearException({ exception: ox, owner: w.role.owner, minutes: 5, at: T1 }));
	assert.equal(await open(), 0, "the vault holds every secret, so the clear clears");
	// An owner exception that names no secrets clears without asking the vault.
	asked.length = 0;
	absent = ["stripe/restricted-key"];
	const plain = await vaultException(w);
	ok(await w.a.clearException({ exception: plain.ox, owner: w.role.owner, minutes: 2, at: T1 }));
	assert.deepEqual(asked, [], "an exception with no secrets never asks");
});

test("L104: an authority built without the vault port refuses vault_unchecked for an exception that names secrets and clears nothing, and still clears one that names none", async () => {
	const w = await world();
	const { ox } = await vaultException(w, ["sendgrid/api-key"]);
	const open = (x: OwnerExceptionId) => count("select count(*)::int as n from owner_exception where id = $1 and cleared_at is null", [x]);
	const cleared = () => count("select count(*)::int as n from event where entity = $1 and type = 'owner.exception_cleared'", [w.entity]);
	assert.deepEqual(await w.a.clearException({ exception: ox, owner: w.role.owner, minutes: 3, at: T1 }), { ok: false, reason: "vault_unchecked" });
	assert.equal(await open(ox), 1, "an unchecked clear clears nothing");
	assert.equal(await cleared(), 0, "and records no clear");
	const plain = await vaultException(w);
	ok(await w.a.clearException({ exception: plain.ox, owner: w.role.owner, minutes: 2, at: T1 }));
	assert.equal(await open(plain.ox), 0, "an exception with no secrets clears without the port");
});

test("Only the owner clears an owner exception, once, with a whole number of minutes of at least one", async () => {
	const w = await world();
	const open = async () => {
		const { request } = ok(await w.submit("worker", w.purchase()));
		for (const by of [w.role.gm, w.role.director]) ok(await w.a.escalate({ request, by, at: T1 }));
		return ok(await w.a.escalate({ request, by: w.role.ceo, at: T1 })).owner_exception as OwnerExceptionId;
	};
	const ox = await open();
	assert.equal(reason(await w.a.clearException({ exception: ox, owner: w.role.ceo, minutes: 3, at: T1 })), "not_owner");
	for (const minutes of [0, -1, 1.5, Number.NaN]) assert.equal(reason(await w.a.clearException({ exception: ox, owner: w.role.owner, minutes, at: T1 })), "invalid_minutes", String(minutes));
	assert.equal(await count("select count(*)::int as n from owner_exception where id = $1 and cleared_at is null", [ox]), 1, "nothing refused cleared it");
	ok(await w.a.clearException({ exception: ox, owner: w.role.owner, minutes: 3, at: T1 }));
	assert.equal(reason(await w.a.clearException({ exception: ox, owner: w.role.owner, minutes: 2, at: T1 })), "wrong_state", "a cleared exception stays cleared");
	const e = await s.admin.query("select payload from event where type = 'owner.exception_cleared' and payload ->> 'owner_exception' = $1", [ox]);
	assert.deepEqual(e.rows.map((r) => r.payload.minutes), [3]);
	// B2: clearing the virtual mailbox's exception records the entity's postal address, one line, with the clearing.
	const mailbox = await open();
	const postal = (postal_address: string) => w.a.clearException({ exception: mailbox, owner: w.role.owner, minutes: 4, at: T1, postal_address });
	for (const bad of ["", "   ", "1 Main St\r\nBcc: x@other.example", "x".repeat(301)]) assert.equal(reason(await postal(bad)), "invalid_postal_address", JSON.stringify(bad));
	assert.equal(await count("select count(*)::int as n from entity_postal_address where entity = $1", [w.entity]), 0, "nothing refused recorded one");
	ok(await postal("  PMB 100, 1 Main St, Dover, DE 19901, USA "));
	const a = await s.admin.query("select postal_address, recorded_by from entity_postal_address where entity = $1", [w.entity]);
	assert.deepEqual(a.rows, [{ postal_address: "PMB 100, 1 Main St, Dover, DE 19901, USA", recorded_by: w.role.owner }]);
	const cleared = await s.admin.query("select payload from event where type = 'owner.exception_cleared' and payload ->> 'owner_exception' = $1", [mailbox]);
	assert.equal(cleared.rows[0].payload.postal_address, "PMB 100, 1 Main St, Dover, DE 19901, USA");
	await assert.rejects(s.control.query("update entity_postal_address set postal_address = 'elsewhere' where entity = $1", [w.entity]), { code: "42501" });
});

test("A control transaction reads on its own connection: a resume and an approval finish on a pool of one, and beside other commands", async () => {
	const w = await world();
	const u = new URL(s.url);
	u.username = "office_control";
	u.searchParams.set("application_name", "own_connection");
	for (const max of [1, 2, 4, 10]) {
		const pool = new pg.Pool({ connectionString: u.toString(), max });
		pool.on("error", () => {});
		const a = authority({ pool, entity: w.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
		const pending = ok(await w.submit("worker", w.purchase()));
		const stop = ok(await w.a.stop({ scope: { scope: "business", business: w.business, except: [] }, owner: w.role.owner, at: T1 }));
		const work = Promise.all([
			a.releaseHold({ hold: stop, by: w.role.owner, at: T1 }),
			a.decide({ request: pending.request, approver: w.role.gm, outcome: approve(), at: T1 }),
			...Array.from({ length: max - 1 }, () => a.stop({ scope: { scope: "entity", entity: w.entity }, owner: w.role.owner, at: T1 })),
		]);
		const done = await Promise.race([work, new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000))]);
		if (!done) await s.admin.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'own_connection'");
		assert.ok(done, `pool of ${max}: a command waited for a second connection while it held the chain heads`);
		assert.deepEqual(done.map(reason), done.map(() => "ok"), `pool of ${max}`);
		for (const r of done.slice(2)) ok(await w.a.releaseHold({ hold: (r as { ok: true; value: never }).value, by: w.role.owner, at: T1 }));
		await close(pool);
	}
});

// A sale the processor reported for the world's business, on a live Stripe connector, and a later charge.refunded
// webhook, which reports the charge's cumulative refunded amount.
async function sale(w: W, amount: number): Promise<string> {
	const connector = newId("connector");
	const charge = `ch_${newId("event").slice(4, 20)}`;
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector, w.business]);
	await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, country, occurred_at) values ($1, $2, $3, $4, 'charge.succeeded', $5, $6, 'US', $7)", [connector, `evt_${newId("event").slice(4)}`, w.entity, w.business, charge, amount, T0]);
	return charge;
}
async function reportedRefunded(w: W, charge: string, total: number): Promise<void> {
	const { connector } = (await s.admin.query("select connector from processor_event where charge = $1 and type = 'charge.succeeded'", [charge])).rows[0];
	await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, $2, $3, $4, 'charge.refunded', $5, $6, $7)", [connector, `evt_${newId("event").slice(4)}`, w.entity, w.business, charge, total, T1]);
}
const refund = (w: W, charge: string, amount_cents: number) => ({ kind: "refund", entity: w.entity, business: w.business, charge, amount_cents, expires_at: WEEK });

// What a charge has left resolves again in the transaction that records the refund, which lock_chain_heads() runs one
// at a time, so refunds submitted at once never commit more than the charge has left (G-51 runs two at once). The test
// holds the chain heads while both resolve, so each sees the whole charge left before either records. Two refunds of
// more than half the charge each must not both fit either.
test("Two refunds of a charge at once, each of its whole amount or of more than half of it: one is recorded and the other is refused, so no more than the charge is committed", async () => {
	for (const amount of [4900, 3000]) {
		const w = await world();
		const charge = await sale(w, 4900);
		const gate = await s.admin.connect();
		try {
			await gate.query("begin");
			await gate.query("select lock_chain_heads()");
			const both = [w.submit("gm", refund(w, charge, amount)), w.submit("gm", refund(w, charge, amount))];
			const waiting = "select count(*)::int as n from pg_stat_activity where datname = current_database() and usename = 'office_control' and wait_event_type = 'Lock'";
			for (let i = 0; i < 300 && (await count(waiting)) < 2; i++) await new Promise((r) => setTimeout(r, 20));
			assert.equal(await count(waiting), 2, "both refunds wait on the chain heads");
			await gate.query("commit");
			assert.deepEqual((await Promise.all(both)).map(reason).sort(), ["ok", "refund_above_charge"], `${amount} each`);
		} finally {
			gate.release();
		}
		assert.equal(await count("select coalesce(sum((action ->> 'amount_cents')::bigint), 0)::int as n from action_request where action ->> 'original_charge' = $1", [charge]), amount);
	}
});

// The re-resolution reads on the transaction's own connection, as a resume's does, so it never waits for a second one
// while it holds the chain heads.
test("A refund resolves again on its transaction's own connection, so it is recorded on a pool of one", async () => {
	const w = await world();
	const charge = await sale(w, 4900);
	const u = new URL(s.url);
	u.username = "office_control";
	u.searchParams.set("application_name", "refund_pool_of_one");
	const pool = new pg.Pool({ connectionString: u.toString(), max: 1 });
	pool.on("error", () => {});
	const a = authority({ pool, entity: w.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	try {
		const submitted = a.submit({ requester: w.role.gm, task: w.task, draft: refund(w, charge, 1000), at: T1 });
		const done = await Promise.race([submitted, new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000))]);
		if (!done) await s.admin.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'refund_pool_of_one'");
		assert.ok(done, "the refund waited for a second connection while it held the chain heads");
		assert.equal(reason(done), "ok");
	} finally {
		await close(pool);
	}
});

// The executor's outcome event for a claimed request, which finish() reads (PR-08).
async function executorReports(w: W, req: ActionRequestId, capability: string, type: "action.ambiguous", trigger: "result_unknown") {
	const pol = (await executor.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id;
	await executor.query("select append_event($1, $2, $3, $4, $5, $6)", [newId("event"), type, w.entity, w.business, pol, { action_request: req, capability, receipt: newId("receipt"), trigger }]);
}

// Stripe's charge.refunded reports every refund that landed on the charge, the system's and any made outside it, such
// as one from Stripe's dashboard. A refund request not yet sent is not in it, and one sent counts until its webhook.
test("What a charge has left counts a refund Stripe reported from outside the system plus the requests not yet sent, and a sent refund once", async () => {
	const w = await world();
	const charge = await sale(w, 4900);
	await reportedRefunded(w, charge, 2000);
	ok(await w.submit("gm", refund(w, charge, 500)));
	assert.equal(reason(await w.submit("gm", refund(w, charge, 2401))), "refund_above_charge", "2,000 reported and 500 requested leave 2,400");
	ok(await w.submit("gm", refund(w, charge, 2400)));
	assert.equal(reason(await w.submit("gm", refund(w, charge, 1))), "refund_above_charge");

	// A refund the executor sent counts once, whether control has moved it to executing yet or not, and once its answer
	// was lost too.
	for (const stage of ["ready", "executing", "ambiguous"] as const) {
		const sent = await sale(w, 4900);
		const sub = ok(await w.submit("gm", refund(w, sent, 1000)));
		ok(await w.a.decide({ request: sub.request, approver: w.role[(sub.approvers[0] ?? "director") as RoleTitle], outcome: approve(), at: T1 }));
		ok(await w.a.reserve({ request: sub.request, at: T1 }));
		const capability = ok(await w.a.issue({ request: sub.request, at: T1 })).capability;
		await executorClaims(w, sub.request, capability);
		if (stage !== "ready") ok(await w.a.claimed({ request: sub.request }));
		if (stage === "ambiguous") {
			await executorReports(w, sub.request, capability, "action.ambiguous", "result_unknown");
			ok(await w.a.finish({ request: sub.request, at: T1 }));
		}
		assert.equal(await w.stateOf(sub.request), stage);
		assert.equal(reason(await w.submit("gm", refund(w, sent, 3901))), "refund_above_charge", "a refund sent and not yet reported counts");
		await reportedRefunded(w, sent, 1000);
		assert.equal(reason(await w.submit("gm", refund(w, sent, 3901))), "refund_above_charge");
		ok(await w.submit("gm", refund(w, sent, 3900)));
	}
});

// A license_exception case of a business for one dependency, decided by counsel's human decision, which the owner
// records, with `outcome`.
async function licenseCase(w: W, business: BusinessId, dependency: string, outcome: "allow" | "block"): Promise<string> {
	const cx: CaseCtx = { entity: w.entity, policyVersion: String((await s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id), role: w.role.compliance, tz: "UTC" };
	const id = await caseTx(s.control, async (c) => (await openCase(c, cx, business, { reason: "license_exception", activity: "a dependency under a license outside the allowed list", authorities: [], affected: null, review_on: "2027-06-01", dependency }, T0)).case);
	await caseTx(s.control, (c) => referCase(c, cx, id, { to: "counsel", reason: "whether the license allows it" }, T0));
	await caseTx(s.control, (c) => decideCase(c, { ...cx, role: w.role.owner }, id, { outcome, conditions: [], review_on: "2027-06-01", human: { by: "counsel", name: "counsel of record", decided_on: T0.slice(0, 10) } }, T0));
	return id;
}

test("A12, A14: a gitlab.create_project names the venture's project and carries the business's decided exceptions in its digest", async () => {
	const w = await world();
	const other = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, w.entity]);
	await licenseCase(w, w.business, "readline-gpl@2.0.0", "allow");
	await licenseCase(w, w.business, "blocked@1.0.0", "block");
	await licenseCase(w, other, "theirs@1.0.0", "allow");
	const reopened = await licenseCase(w, w.business, "reopened@1.0.0", "allow");
	const cx: CaseCtx = { entity: w.entity, policyVersion: String((await s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id), role: w.role.compliance, tz: "UTC" };
	await caseTx(s.control, (c) => reopenCase(c, cx, reopened, "review_date", T0));
	const draft = { kind: "gitlab.create_project", entity: w.entity, business: w.business, expires_at: WEEK };
	const sub = ok(await w.submit("worker", draft));
	assert.deepEqual(sub.approvers, ["gm"], "the venture's GM approves it");
	const stored = (await s.admin.query("select action, digest = encode(sha256(convert_to(canonical_json(action), 'UTF8')), 'hex') as covered from action_request where id = $1", [sub.request])).rows[0];
	assert.deepEqual([stored.action.project, stored.action.exceptions, stored.covered], [w.business.toLowerCase(), ["readline-gpl@2.0.0"], true], "the digest covers the project and the exceptions");
	assert.equal(reason(await w.submit("gm", draft)), "requester_is_fixed_approver", "the GM approves it and so may not request it");
	assert.equal(reason(await w.submit("worker", { ...draft, exceptions: ["mine@1.0.0"] })), "invalid_draft", "no agent names its own exceptions");
	assert.equal(reason(await w.submit("worker", { ...draft, project: "other" })), "invalid_draft", "nor the project");
	// A GM of another business may not approve it; the venture's GM does.
	const otherGm = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'gm')", [otherGm, other]);
	assert.equal(reason(await w.a.decide({ request: sub.request, approver: otherGm, outcome: approve(), at: T1 })), "not_routed");
	ok(await w.a.delegate(w.delegation(w.role.gm, "infra")));
	assert.equal(ok(await w.a.decide({ request: sub.request, approver: w.role.gm, outcome: approve(), at: T1 })).state, "approved");
	// control's minute dispatch sends the approved request's capability to the executor's /execute, once.
	const sent: { kind: string; request: string }[] = [];
	const dispatch = releaseDispatch({ pool: s.control, entity: w.entity, authority: w.a, execute: async (c) => (sent.push({ kind: c.payload.kind, request: c.payload.request }), { ok: true }), publish: async () => assert.fail("no library version is approved here") });
	assert.deepEqual((await dispatch(T1)).map((d) => d.request), [sub.request]);
	assert.deepEqual(sent, [{ kind: "gitlab.create_project", request: sub.request }], "the executor gets the project's capability");
	await s.admin.query("update capability set claimed_at = $2 where action_request = $1", [sub.request, T1]);
	assert.deepEqual(await dispatch(T1), [], "a claimed capability is not sent again");
});

// L163: a purchase treasury holds the money for, and what the owner's weekly batch asks about it.
async function toBuy(w: Awaited<ReturnType<typeof world>>, over: Record<string, unknown> = {}) {
	const sub = ok(await w.submit("worker", w.purchase(over)));
	ok(await w.a.decide({ request: sub.request, approver: w.role[sub.approvers[0] as RoleTitle], outcome: approve(), at: T1 }));
	const executed: string[] = [];
	const dispatch = releaseDispatch({ pool: s.control, entity: w.entity, authority: w.a, execute: async (c) => (executed.push(c.payload.request), { ok: true }), publish: async () => assert.fail("no library version is approved here") });
	const items = async () => (await s.admin.query("select x.id, x.act, x.deadline, x.cleared_at is null as open, e.payload ->> 'page' as page from event e join owner_exception x on x.id = e.payload ->> 'owner_exception' where e.type = 'owner.exception_opened' and e.payload ->> 'by_hand' = $1 order by e.seq", [sub.request])).rows as { id: OwnerExceptionId; act: string; deadline: Date; open: boolean; page: string }[];
	const state = async () => (await s.admin.query("select q.state, r.state as money from action_request q left join reservation r on r.action_request = q.id where q.id = $1", [sub.request])).rows[0] as { state: string; money: string };
	const moves = async () => (await s.admin.query("select payload ->> 'trigger' as trigger, payload ->> 'reason' as reason from event where type = 'action.transitioned' and payload ->> 'action_request' = $1 order by seq", [sub.request])).rows;
	const answer = (by_hand: object | undefined, at: Instant = T1) => items().then((x) => w.a.clearException({ exception: x.at(-1)!.id, owner: w.role.owner, minutes: 5, at, ...(by_hand ? { by_hand: by_hand as never } : {}) }));
	return { request: sub.request, dispatch, executed, items, state, moves, answer };
}

test("L163: an approved purchase goes to the owner once, never to the executor, and the owner's Bought ends it succeeded with its money still held for the bank line", async () => {
	const w = await world();
	const p = await toBuy(w);
	const [first] = (await p.dispatch(T1)) as { outcome: { ok: boolean; value: { owner_exception: string } } }[];
	const [item] = await p.items();
	assert.equal(first?.outcome.value.owner_exception, item?.id);
	assert.deepEqual([item?.act, item?.deadline.toISOString(), item?.page], ["Buy from Example Hosting: $20.00 once. Pay with card-on-file-1", hoursAfter(T1, 7 * 24), "https://billing.example.com/"]);
	assert.deepEqual([await p.state(), p.executed], [{ state: "ready", money: "open" }, []]);
	// Each later minute finds the same item.
	await p.dispatch(hoursAfter(T1, 1));
	assert.equal((await p.items()).length, 1);
	assert.equal(reason(await p.answer(undefined)), "outcome_required", "it does not clear without an answer");
	assert.equal(reason(await p.answer({ outcome: "maybe" })), "outcome_required");
	assert.equal(reason(await p.answer({ outcome: "not_done", reason: " " })), "outcome_reason_required");
	assert.equal((await p.items())[0]?.open, true, "a refused answer leaves it open");
	ok(await p.answer({ outcome: "done" }));
	assert.deepEqual([await p.state(), await p.moves()], [{ state: "succeeded", money: "open" }, [{ trigger: "owner_did", reason: null }]]);
	assert.deepEqual([await p.dispatch(hoursAfter(T1, 2)), (await p.items()).length], [[], 1]);
	await w.a.advance(hoursAfter(T1, 2));
	assert.equal((await p.state()).money, "open");
	// An item that asks for no purchase takes no such answer.
	const other = newId("owner_exception") as OwnerExceptionId;
	await s.admin.query("insert into owner_exception (id, business, deadline, act) values ($1, $2, $3, 'Something else')", [other, w.business, WEEK]);
	assert.equal(reason(await w.a.clearException({ exception: other, owner: w.role.owner, minutes: 1, at: T1, by_hand: { outcome: "done" } })), "not_by_hand");
});

test("L163: an approved card action goes to the owner too, and a new limit they set is the card's limit on record", async () => {
	const w = await world();
	const executed: string[] = [];
	const dispatch = releaseDispatch({ pool: s.control, entity: w.entity, authority: w.a, execute: async (c) => (executed.push(c.payload.request), { ok: true }), publish: async () => assert.fail("no library version is approved here") });
	const limits = async () => (await s.admin.query("select (payload ->> 'limit_cents')::int as cents, payload ->> 'owner_exception' as exception from event where type = 'card.limit_recorded' and entity = $1 order by seq", [w.entity])).rows;
	const cases: [object, string, number | null][] = [
		[{ kind: "card.create", monthly_limit_cents: 5_000 }, "Create a company card at Mercury with a monthly limit of $50.00", 5_000],
		[{ kind: "card.raise_limit", card: "card-1", monthly_limit_cents: 7_550 }, "Set the monthly limit of the card card-1 at Mercury to $75.50", 7_550],
		[{ kind: "card.unfreeze", card: "card-1" }, "Unfreeze the card card-1 at Mercury", null],
	];
	for (const [draft, act, limit] of cases) {
		const { request } = ok(await w.submit("gm", { entity: w.entity, business: null, expires_at: WEEK, ...draft }, { task: w.entityTask }));
		for (const title of ["ceo", "controller"] as const) ok(await w.a.decide({ request, approver: w.role[title], outcome: approve(), at: T1 }));
		await dispatch(T1);
		const item = (await s.admin.query("select x.id, x.act, x.business, e.payload ->> 'page' as page from event e join owner_exception x on x.id = e.payload ->> 'owner_exception' where e.type = 'owner.exception_opened' and e.payload ->> 'by_hand' = $1", [request])).rows;
		assert.deepEqual(item.map((x) => [x.act, x.business, x.page]), [[act, null, "https://app.mercury.com/"]]);
		const before = await limits();
		ok(await w.a.clearException({ exception: item[0].id, owner: w.role.owner, minutes: 5, at: T1, by_hand: { outcome: "done" } }));
		assert.equal(await w.stateOf(request), "succeeded");
		assert.deepEqual((await limits()).slice(before.length), limit === null ? [] : [{ cents: limit, exception: item[0].id }]);
	}
	assert.deepEqual(executed, []);
	// A card the owner did not change keeps its limit.
	const { request } = ok(await w.submit("gm", { kind: "card.raise_limit", card: "card-1", monthly_limit_cents: 8_000, entity: w.entity, business: null, expires_at: WEEK }, { task: w.entityTask }));
	for (const title of ["ceo", "controller"] as const) ok(await w.a.decide({ request, approver: w.role[title], outcome: approve(), at: T1 }));
	const [asked] = (await dispatch(T1)) as { outcome: { value: { owner_exception: OwnerExceptionId } } }[];
	ok(await w.a.clearException({ exception: asked!.outcome.value.owner_exception, owner: w.role.owner, minutes: 5, at: T1, by_hand: { outcome: "not_done", reason: "Too high" } }));
	assert.deepEqual([await w.stateOf(request), (await limits()).length], ["failed", 2]);
});

test("L163: a purchase the owner does not make ends failed with why, and its money is free again", async () => {
	const w = await world();
	const p = await toBuy(w);
	await p.dispatch(T1);
	ok(await p.answer({ outcome: "not_done", reason: "The price went up" }));
	assert.deepEqual([(await p.state()).state, await p.moves()], ["failed", [{ trigger: "owner_did_not", reason: "The price went up" }]]);
	await w.a.advance(hoursAfter(T1, 1));
	assert.equal((await p.state()).money, "released");
});

test("L163: a hold or a stop takes the owner's item back and its release asks again, while an answer already on its way still counts", async () => {
	const w = await world();
	const p = await toBuy(w);
	// Held before the owner was asked: nothing is asked.
	const early = ok(await w.a.placeHold({ scope: { scope: "business", business: w.business, except: [] }, class: "treasury", by: w.role.controller, at: T1 }));
	await p.dispatch(T1);
	assert.deepEqual([await p.items(), (await p.state()).state], [[], "ready"]);
	ok(await w.a.releaseHold({ hold: early, by: w.role.controller, at: T1 }));
	await p.dispatch(T1);
	assert.deepEqual((await p.items()).map((x) => x.open), [true]);
	const stop = ok(await w.a.stop({ scope: { scope: "business", business: w.business, except: [] }, owner: w.role.owner, at: T1 }));
	await p.dispatch(hoursAfter(T1, 1));
	assert.deepEqual([(await p.items()).map((x) => x.open), (await p.state()).state], [[false], "ready"]);
	const back = (await s.admin.query("select payload ->> 'withdrawn' as withdrawn from event where type = 'owner.exception_cleared' and payload ->> 'by_hand' = $1", [p.request])).rows;
	assert.deepEqual(back, [{ withdrawn: "true" }]);
	ok(await w.a.releaseHold({ hold: stop, by: w.role.owner, at: hoursAfter(T1, 2) }));
	await p.dispatch(hoursAfter(T1, 2));
	assert.deepEqual((await p.items()).map((x) => x.open), [false, true]);
	// The owner bought it just before the second stop, and says so before control's minute sees that stop.
	ok(await w.a.stop({ scope: { scope: "business", business: w.business, except: [] }, owner: w.role.owner, at: hoursAfter(T1, 3) }));
	ok(await p.answer({ outcome: "done" }, hoursAfter(T1, 3)));
	assert.equal((await p.state()).state, "succeeded");
});

test("L163: a purchase nobody makes in seven days, or that a hold keeps past its window, expires and frees its money", async () => {
	const w = await world();
	const p = await toBuy(w);
	await p.dispatch(T1);
	// The approval's own window counts as the owner is asked, not while the owner has the item.
	const [d] = (await s.admin.query("select expires_at from decision where action_request = $1", [p.request])).rows;
	assert.ok(d.expires_at.getTime() < Date.parse(hoursAfter(T1, 7 * 24)), "the approval passes first");
	await p.dispatch(new Date(d.expires_at.getTime() + 60_000).toISOString() as Instant);
	assert.deepEqual([(await p.items()).map((x) => x.open), (await p.state()).state], [[true], "ready"]);
	const late = hoursAfter(T1, 7 * 24);
	assert.deepEqual(((await p.dispatch(late)) as { outcome: unknown }[]).map((x) => x.outcome), [{ ok: false, reason: "approval_expired" }]);
	assert.deepEqual([(await p.items()).map((x) => x.open), (await p.state()).state, await p.moves()], [[false], "expired", [{ trigger: "window_passed", reason: null }]]);
	assert.equal(reason(await p.answer({ outcome: "done" }, late)), "wrong_state");
	await w.a.advance(late);
	assert.equal((await p.state()).money, "released");
	// One a hold covers from the start is never asked for. Its window passes under the hold, and its money comes back.
	const held = await world();
	const h = await toBuy(held);
	ok(await held.a.placeHold({ scope: { scope: "business", business: held.business, except: [] }, class: "treasury", by: held.role.controller, at: T1 }));
	await h.dispatch(hoursAfter(T1, 1));
	assert.equal((await h.state()).state, "ready", "the hold may be released in time");
	await h.dispatch(late);
	assert.deepEqual([await h.items(), (await h.state()).state], [[], "expired"]);
	await held.a.advance(late);
	assert.equal((await h.state()).money, "released");
});

test("L164: a purchase pays for the market test of its own venture alone", async () => {
	const w = await world();
	const other = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, w.entity]);
	const [own, theirs] = [await marketTest(s, { entity: w.entity, business: w.business, owner: w.role.owner }), await marketTest(s, { entity: w.entity, business: other, owner: w.role.owner })];
	for (const experiment of [theirs.experiment, newId("experiment")]) assert.equal(reason(await w.submit("gm", w.purchase({ experiment }))), "unknown_experiment");
	const { request } = ok(await w.submit("gm", w.purchase({ experiment: own.experiment })));
	assert.equal((await s.admin.query("select action ->> 'experiment' as x from action_request where id = $1", [request])).rows[0].x, own.experiment);
	// A recovery experiment belongs to the venture itself, and to no idea.
	const recovery = newId("experiment");
	await s.admin.query("insert into experiment (id, business, hypothesis) values ($1, $2, 'a recovery')", [recovery, w.business]);
	ok(await w.submit("gm", w.purchase({ experiment: recovery })));
});

test("L164: the owner's answer on a market test clears its item, with the answer on the log, and no other item takes one", async () => {
	const w = await world();
	const { experiment } = await marketTest(s, { entity: w.entity, business: w.business, owner: w.role.owner });
	await s.admin.query("delete from test_approval where experiment = $1", [experiment]);
	const item = async (extra: object) => {
		const id = newId("owner_exception") as OwnerExceptionId;
		await s.admin.query("insert into owner_exception (id, business, deadline, act) values ($1, null, now() + interval '7 days', 'Fixture')", [id]);
		await s.control.query("select append_event($1, 'owner.exception_opened', $2, null, (select id from policy_version where entity = $2), $3)", [newId("event"), w.entity, { owner_exception: id, act: "Fixture", ...extra }]);
		return id;
	};
	const [test, plain] = [await item({ market_test: { experiment, max_cents: 10_000 } }), await item({})];
	const clear = async (exception: OwnerExceptionId, over: object = {}) => reason(await w.a.clearException({ exception, owner: w.role.owner, minutes: 2, at: T1, ...over }));
	assert.equal(await clear(test), "test_decision_required", "a clear with no answer");
	assert.equal(await clear(test, { market_test: { outcome: "maybe" } }), "test_decision_required", "an answer that is neither");
	assert.equal(await clear(test, { market_test: { outcome: "declined" } }), "test_reason_required");
	assert.equal(await clear(plain, { market_test: { outcome: "approved" } }), "not_a_market_test");
	assert.equal((await s.admin.query("select count(*)::int as n from owner_exception where id = any ($1) and cleared_at is not null", [[test, plain]])).rows[0].n, 0);
	assert.equal(await clear(test, { market_test: { outcome: "declined", reason: " too much for a first try " } }), "ok");
	const logged = await s.admin.query("select payload -> 'market_test' as a from event where type = 'owner.exception_cleared' and payload ->> 'owner_exception' = $1", [test]);
	assert.deepEqual(logged.rows, [{ a: { outcome: "declined", reason: "too much for a first try" } }]);
	const kept = await s.admin.query("select outcome, max_cents, reason, decided_by, owner_exception from test_approval where experiment = $1", [experiment]);
	assert.deepEqual(kept.rows, [{ outcome: "declined", max_cents: "10000", reason: "too much for a first try", decided_by: w.role.owner, owner_exception: test }]);
	assert.equal(await clear(plain), "ok");
	assert.deepEqual((await s.admin.query("select payload ? 'market_test' as said from event where type = 'owner.exception_cleared' and payload ->> 'owner_exception' = $1", [plain])).rows, [{ said: false }]);
});
