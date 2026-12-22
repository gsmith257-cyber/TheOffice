// The action request's lifecycle past ready on Postgres (L46, docs/spec/03-domain-model.md#action-request-lifecycle):
// control's minute tick moves each request whose capability the executor claimed to executing, then through the
// outcome events the executor recorded, and releases a failed purchase's reservation once. The executor's side here is
// what it writes as office_executor: the claim with its provider.called, then action.executed or action.ambiguous.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/authority/lifecycle.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { after, before, test } from "../../db/db-test.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { OWNER_DECISION_IDS } from "../../core/authority/owner-decisions.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type ActionRequestId, type BusinessId, type LegalEntityId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import { type ControlDeps, startControl } from "../loop/main.ts";
import { close, fund, poolAs, type Scratch, scratch, vectors, type World } from "../treasury/fixture.ts";
import { openTreasury, treasury } from "../treasury/treasury.ts";
import { authority } from "./authority.ts";

const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const keys = { owner: owner.publicKey, signing: signing.privateKey, internal: randomBytes(32).toString("base64url"), unsubscribe: randomBytes(32) };
const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const TITLES: RoleTitle[] = ["owner", "ceo", "director", "gm", "worker", "controller", "compliance", "independent_reviewer", "platform_lead", "research_lead"];
const MIN = 60_000;
const at = (t: number) => new Date(t).toISOString() as Instant;
// Each request is approved and issued at T0, so its capability lives until T0 + 10 minutes, past every tick here.
const T0 = Date.parse("2026-12-14T17:00:00.000Z");
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));

let s: Scratch;
let executor: pg.Pool;
let controlUrl: string;
before(async () => {
	s = await scratch("lifecycle");
	executor = poolAs(s, "office_executor", 2);
	const u = new URL(s.url);
	u.username = "office_control";
	controlUrl = u.toString();
});
after(async () => {
	await close(executor);
	await s.drop();
});

// One entity with a funded treasury, a business whose worker buys from a registered vendor and whose GM approves,
// every owner decision signed, and control running on a clock that moves only when the test ticks it.
async function world() {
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
	await openTreasury(s.control, entity);
	await fund({ entity, t: treasury(s.control, entity) } as World, 2_000_000, at(T0 - MIN));
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	for (const t of TITLES) if (t !== "owner") for (const kind of ["spend", "data", "scope", "infra"]) ok(await a.delegate(signDocument({ role: role[t], kind, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	const decisions = Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: `as the charter says for ${id}`, decided_on: "2026-11-30", review_on: "2027-11-30" }]));
	ok(await a.signOwnerDecisions(signDocument({ editor: "owner", effective_at: "2026-11-30T00:00:00.000Z", decisions }, owner.privateKey)));
	const vendor = "example-hosting" as VendorKey;
	ok(await a.registerVendor({ vendor, merchant: "Example Hosting", checkout_domain: "billing.example.com", payment_ref: "card-on-file-1", at: at(T0) }));
	ok(await a.recordQuote({ vendor, quoted_at: at(T0), period: "once", unit_cents: 2000, min_term_months: 0, source: "price API" }));

	// What control's dispatch sent to the executor, which refuses each capability.
	const sent: string[] = [];
	const ports: ControlDeps["ports"] = {
		backfill: async () => [],
		versions: async () => [],
		dispatch: async () => ({ started: [], running: false }),
		bankFeed: async () => ({ ok: false, reason: "no_token" }),
		effects: async () => [],
		rollback: async () => ({ revision: "rev-a" }),
		preview: async () => ({ ok: false, reason: "ci_not_green" }),
		mailSubscriptions: async () => ({ renewed: 0, created: 0 }),
		mailIsolation: async () => ({ ok: true, mailbox: "support@a.example.com", code: 0, checks: [] }),
		execute: async (c) => (sent.push(c.payload.request), { ok: false, reason: "unknown_capability" }),
		libraryPublish: async () => ({ ok: false, reason: "unknown_capability" }),
	};
	let t = T0 + MIN / 2;
	const ticks: (() => void)[] = [];
	const log: string[] = [];
	const env = { OFFICE_ENV: "development" as const, DATABASE_URL: controlUrl, ENTITY: entity, ENTITY_TZ: "America/Denver", PORT: 0, EXECUTOR_INTERNAL: "http://127.0.0.1:9" };
	const c = await startControl(env, { clock: { now: () => at(t), every: (_ms, f) => (ticks.push(f), () => undefined) }, keys, ports, log: (l) => void log.push(l) });
	await c.settled();
	const tick = async () => {
		t += MIN;
		ticks[0]?.();
		await c.settled();
	};

	// A one-off purchase of 2000 cents, approved, reserved and issued at T0.
	async function issued(): Promise<{ request: ActionRequestId; reservation: string; capability: string }> {
		const draft = { kind: "purchase", entity, business, vendor, account: "5400", category: "tools", ceilings: [], experiment: null, terms: { period: "once", unit_cents: 2000, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 }, expires_at: at(T0 + 7 * 24 * 60 * MIN) };
		const { request, approvers } = ok(await a.submit({ requester: role.worker, task, draft, at: at(T0) }));
		// The GM approves the first ones, and the velocity cap routes later ones higher.
		ok(await a.decide({ request, approver: role[approvers[0] as RoleTitle], outcome: { outcome: "approved", expires_at: at(T0 + 7 * 24 * 60 * MIN) }, at: at(T0) }));
		const { reservation } = ok(await a.reserve({ request, at: at(T0) }));
		const cap = ok(await a.issue({ request, at: at(T0) }));
		return { request, reservation: String(reservation), capability: cap.capability };
	}
	// A project for the venture, which the executor makes, approved by the GM.
	async function project(): Promise<ActionRequestId> {
		const { request, approvers } = ok(await a.submit({ requester: role.worker, task, draft: { kind: "gitlab.create_project", entity, business, expires_at: at(T0 + 7 * 24 * 60 * MIN) }, at: at(T0) }));
		ok(await a.decide({ request, approver: role[approvers[0] as RoleTitle], outcome: { outcome: "approved", expires_at: at(T0 + 7 * 24 * 60 * MIN) }, at: at(T0) }));
		return request;
	}
	// The executor's claim: provider.called and claimed_at in one transaction, as executor.ts's claim statement does.
	async function claim(r: { request: ActionRequestId; capability: string }): Promise<void> {
		const x = await executor.connect();
		try {
			await x.query("begin");
			await x.query("select append_event($1, 'provider.called', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [newId("event"), entity, business, { action_request: r.request, capability: r.capability }]);
			await x.query("update capability set claimed_at = now() where id = $1", [r.capability]);
			await x.query("commit");
		} finally {
			x.release();
		}
	}
	// The executor's outcome event for one receipt, as executor.ts's receipt() records it.
	async function outcome(r: { request: ActionRequestId; capability: string }, trigger: string): Promise<void> {
		const type = trigger === "result_unknown" ? "action.ambiguous" : "action.executed";
		await executor.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5)", [newId("event"), type, entity, business, { action_request: r.request, capability: r.capability, receipt: newId("receipt"), trigger }]);
	}
	const stateOf = async (request: ActionRequestId) => (await s.admin.query("select state from action_request where id = $1", [request])).rows[0].state as string;
	const moves = async (request: ActionRequestId) =>
		(await s.admin.query("select payload ->> 'from' as f, payload ->> 'to' as t, payload ->> 'trigger' as x from event where type = 'action.transitioned' and payload ->> 'action_request' = $1 order by chain, seq", [request])).rows.map((r) => `${r.f} -> ${r.t}: ${r.x}`);
	const released = async (reservation: string) =>
		(await s.admin.query("select r.state, (select count(*)::int from event e where e.type = 'reservation.released' and e.payload ->> 'reservation' = r.id) as events from reservation r where r.id = $1", [reservation])).rows[0];
	// What the lifecycle could change for this entity: each request's state, the count of each type of event that names
	// a request or a reservation, and each reservation's state. The cycles the tick runs record their own events.
	const snapshot = async () => ({
		states: (await s.admin.query("select id, state from action_request where action ->> 'entity' = $1 order by id", [entity])).rows,
		events: (await s.admin.query("select type, count(*)::int as n from event where entity = $1 and (payload ? 'action_request' or payload ? 'reservation') group by type order by type", [entity])).rows,
		reservations: (await s.admin.query("select id, state from reservation where entity = $1 or business = $2 order by id", [entity, business])).rows,
	});
	return { c, log, sent, tick, issued, project, claim, outcome, stateOf, moves, released, snapshot };
}

test("L46: a request whose capability the executor claimed moves to executing on control's next tick, and stays there without an outcome", async () => {
	const w = await world();
	try {
		const r = await w.issued();
		await w.claim(r);
		assert.equal(await w.stateOf(r.request), "ready", "nothing moves it between ticks");
		await w.tick();
		assert.equal(await w.stateOf(r.request), "executing", w.log.join("\n"));
		await w.tick();
		assert.equal(await w.stateOf(r.request), "executing", "a request cut off after its claim stays executing, for the watchdog");
		assert.ok(!w.sent.includes(r.request), "a claimed request is never dispatched again");
	} finally {
		await w.c.stop();
	}
});

test("L46: an effect_confirmed event moves an executing request to succeeded on control's next tick", async () => {
	const w = await world();
	try {
		const r = await w.issued();
		await w.claim(r);
		await w.tick();
		await w.outcome(r, "effect_confirmed");
		await w.tick();
		assert.equal(await w.stateOf(r.request), "succeeded", w.log.join("\n"));
		assert.deepEqual(await w.moves(r.request), ["executing -> succeeded: effect_confirmed"]);
		assert.deepEqual(await w.released(r.reservation), { state: "open", events: 0 }, "a purchase that landed keeps its reservation for the bank match");
	} finally {
		await w.c.stop();
	}
});

test("L46: a no_effect_confirmed event on a purchase moves it to failed and releases its reservation once", async () => {
	const w = await world();
	try {
		const r = await w.issued();
		await w.claim(r);
		await w.outcome(r, "no_effect_confirmed");
		await w.tick();
		assert.equal(await w.stateOf(r.request), "failed", w.log.join("\n"));
		assert.deepEqual(await w.moves(r.request), ["executing -> failed: no_effect_confirmed"]);
		assert.deepEqual(await w.released(r.reservation), { state: "released", events: 1 });
		await w.tick();
		assert.deepEqual(await w.released(r.reservation), { state: "released", events: 1 }, "the next tick releases nothing more");
	} finally {
		await w.c.stop();
	}
});

test("L46: a failed purchase whose release a crash cut off is released on control's next tick, once", async () => {
	const w = await world();
	try {
		const r = await w.issued();
		await w.claim(r);
		await w.outcome(r, "no_effect_confirmed");
		// finish committed failed, and the process stopped before treasury's release.
		await s.admin.query("update action_request set state = 'failed' where id = $1", [r.request]);
		await w.tick();
		assert.deepEqual(await w.released(r.reservation), { state: "released", events: 1 }, w.log.join("\n"));
		await w.tick();
		assert.deepEqual(await w.released(r.reservation), { state: "released", events: 1 });
	} finally {
		await w.c.stop();
	}
});

test("L46: a lost answer moves an executing request to ambiguous, and a later effect_found to succeeded", async () => {
	const w = await world();
	try {
		const r = await w.issued();
		await w.claim(r);
		await w.outcome(r, "result_unknown");
		await w.tick();
		assert.equal(await w.stateOf(r.request), "ambiguous", w.log.join("\n"));
		await w.outcome(r, "effect_found");
		await w.tick();
		assert.equal(await w.stateOf(r.request), "succeeded");
		assert.deepEqual(await w.moves(r.request), ["executing -> ambiguous: result_unknown", "ambiguous -> succeeded: effect_found"]);
		assert.deepEqual(await w.released(r.reservation), { state: "open", events: 0 });
	} finally {
		await w.c.stop();
	}
});

test("L46: a rerun of control's tick changes nothing once every request has moved as far as its events say", async () => {
	const w = await world();
	try {
		const done = await w.issued();
		const lost = await w.issued();
		const failed = await w.issued();
		const running = await w.issued();
		for (const r of [done, lost, failed, running]) await w.claim(r);
		await w.outcome(done, "effect_confirmed");
		await w.outcome(lost, "result_unknown");
		await w.outcome(failed, "no_effect_confirmed");
		await w.tick();
		assert.deepEqual(await Promise.all([done, lost, failed, running].map((r) => w.stateOf(r.request))), ["succeeded", "ambiguous", "failed", "executing"], w.log.join("\n"));
		const first = await w.snapshot();
		await w.tick();
		await w.tick();
		assert.deepEqual(await w.snapshot(), first);
	} finally {
		await w.c.stop();
	}
});

test("L46: a request whose capability nobody claimed stays ready, and control's dispatch still sends it", async () => {
	const w = await world();
	try {
		const request = await w.project();
		await w.tick();
		assert.equal(await w.stateOf(request), "ready", w.log.join("\n"));
		assert.deepEqual(w.sent, [request], "the dispatch sent its capability");
		await w.tick();
		assert.equal(await w.stateOf(request), "ready");
		assert.deepEqual(w.sent, [request, request], "and sends it again while nobody claims it");
	} finally {
		await w.c.stop();
	}
});
