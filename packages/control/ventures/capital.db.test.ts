// G-18's owner-capital limits and the comparison that makes them bind, against Postgres: who may set a limit, the
// owner's signature, the order a limit in force resolves in, and a proposal compared with its capital memo option and
// the tranche capital committed to each venture. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/ventures/capital.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonical } from "../../core/authority/digest.ts";
import type { OwnerKeys } from "../../core/authority/owner-key.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { softPasskey } from "../../core/authority/soft-passkey.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { VenturePolicy } from "../../core/ventures/triggers.ts";
import { after, before, test } from "../../db/db-test.ts";
import { loadTaskTypes } from "../tasks/load.ts";
import { TOOL_NAMES } from "../tools/tools.ts";
import { toolServer } from "../tools/server.ts";
import { marketTest } from "../research/market-fixture.ts";
import { authority } from "../authority/authority.ts";
import { decisionEffects } from "../loop/effects.ts";
import { joinable } from "../tools/joined.ts";
import { fund, type Scratch, scratch, world } from "../treasury/fixture.ts";
import { limitChanges, limitsInForce, ownerCapitalLimits } from "./limits.ts";
import { ventures, type VentureSources } from "./ventures.ts";

const policy: VenturePolicy = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).ventures;
const DAY_MS = 86_400_000;
const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * DAY_MS).toISOString();
const clean: VentureSources = { launchUntested: async () => 0, liveCheckouts: async () => 0, liveCampaigns: async () => 0, liveSubscriptions: async () => 0, customersWithoutNotice: async () => 0, payingCustomers: async () => 5 };
const owner = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
// The keys an owner's row must verify under when control reads it: the owner key, and no passkey is enrolled here.
const keys: OwnerKeys = { key: owner.publicKey, passkeys: [] };
const use = { purpose: "a second acquisition channel", stop_condition: "stop at a $200 loss" };

let s: Scratch;
let w: Awaited<ReturnType<typeof world>>;
let limits: ReturnType<typeof ownerCapitalLimits>;
let v: ReturnType<typeof ventures>;
const roles: Record<string, RoleId> = {};
before(async () => {
	s = await scratch("capital");
	w = await world(s);
	for (const title of ["owner", "ceo", "controller", "director"]) {
		roles[title] = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, null, $2)", [roles[title], title]);
	}
	limits = ownerCapitalLimits({ pool: s.control, entity: w.entity, ownerKey: owner.publicKey });
	v = ventures({ pool: s.control, policy, sources: clean, ownerKey: owner.publicKey });
});
after(async () => {
	await s.drop();
});

const defaults = { downside_limit_cents: policy.owner_capital.downside_limit_cents, concentration_limit_bps: policy.owner_capital.concentration_limit_bps };
const inForce = async (entity: LegalEntityId = w.entity) => {
	const c = await s.control.connect();
	try {
		return await limitsInForce(c, entity, defaults, keys);
	} finally {
		c.release();
	}
};
const changes = (entity: LegalEntityId = w.entity) => limitChanges(s.control, entity, keys);
let clock = 0;
// A document the owner signs, as the console builds it, each one a second after the last.
const ownerDoc = (over: Record<string, unknown> = {}, key = owner.privateKey) =>
	signDocument({ entity: w.entity, field: "downside_limit_cents", owner: roles.owner, reason: "the owner's own figure", signed_at: new Date(NOW + ++clock * 1000).toISOString(), value: 30_000, ...over }, key);
// A run of the capital review, the one task type whose runs change a limit, as the tool server names it.
const review = () => ({ id: newId("agent_run"), task_type: "ceo.capital_review" });
const byCeo = (over: Record<string, unknown> = {}) => limits.setByCeo({ role: roles.ceo as RoleId, run: review(), field: "downside_limit_cents", value: 40_000, reason: "the CEO's figure", at: new Date().toISOString(), ...over });
const ok = (r: { ok: boolean }) => assert.equal(r.ok, true, JSON.stringify(r));
const sqlState = async (p: Promise<unknown>) => {
	try {
		await p;
		return "none";
	} catch (e) {
		return (e as { code: string }).code;
	}
};
// A row inserted directly as office_control, past control's checks: what each table's trigger must refuse on its own.
const insert = (table: "owner_capital_limit" | "owner_capital_proposal", r: Record<string, unknown>) =>
	s.control.query(`insert into ${table} (${Object.keys(r).join(", ")}) values (${Object.keys(r).map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(r));
const insertLimit = (r: Record<string, unknown>) => insert("owner_capital_limit", r);
const insertProposal = (r: Record<string, unknown>) => insert("owner_capital_proposal", r);

test("G-18: each limit in force is the default, then the CEO's value, then the owner's over it, and the CEO's again once the owner clears", async () => {
	const D = "downside_limit_cents";
	assert.deepEqual(await inForce(), { [D]: { value: 50_000, source: "default", at: null }, concentration_limit_bps: { value: 6_000, source: "default", at: null } });
	ok(await byCeo({ value: 40_000 }));
	assert.deepEqual([(await inForce())[D].value, (await inForce())[D].source], [40_000, "ceo"]);
	ok(await limits.setByOwner(ownerDoc({ value: 30_000 })));
	assert.deepEqual([(await inForce())[D].value, (await inForce())[D].source], [30_000, "owner"]);
	// The CEO changes its value after the owner's: the owner's still holds.
	ok(await byCeo({ value: 45_000 }));
	assert.deepEqual([(await inForce())[D].value, (await inForce())[D].source], [30_000, "owner"]);
	// The owner clears the override: the CEO's latest value applies again.
	ok(await limits.setByOwner(ownerDoc({ value: null, reason: "the CEO's figure is fine" })));
	assert.deepEqual([(await inForce())[D].value, (await inForce())[D].source], [45_000, "ceo"]);
	// The CEO clears its own: the default applies. The concentration limit never moved.
	ok(await byCeo({ value: null }));
	assert.deepEqual(await inForce(), { [D]: { value: 50_000, source: "default", at: null }, concentration_limit_bps: { value: 6_000, source: "default", at: null } });
	const events = (await s.admin.query("select payload, split_part(actor, '@', 1) as role_id from event where entity = $1 and type = 'owner_capital.limit_set' order by seq", [w.entity])).rows;
	assert.deepEqual(
		events.map((e) => [e.payload.by, e.payload.value, e.role_id]),
		[
			["ceo", 40_000, roles.ceo],
			["owner", 30_000, roles.owner],
			["ceo", 45_000, roles.ceo],
			["owner", null, roles.owner],
			["ceo", null, roles.ceo],
		],
	);
	assert.deepEqual(
		(await changes()).map((x) => x.reason),
		["the CEO's figure", "the owner's own figure", "the CEO's figure", "the CEO's figure is fine", "the CEO's figure"],
	);
});

test("G-18: only the CEO sets a limit unsigned: the owner must sign, and any other role is refused", async () => {
	const before = (await changes()).length;
	assert.deepEqual(await byCeo({ role: roles.owner }), { ok: false, reason: "owner_signature_required" });
	for (const title of ["controller", "director"]) assert.deepEqual(await byCeo({ role: roles[title] }), { ok: false, reason: "not_permitted" });
	assert.deepEqual(await byCeo({ role: w.role }), { ok: false, reason: "not_permitted" });
	const gm = newId("role") as RoleId;
	const biz = await w.business();
	await s.admin.query("insert into role values ($1, $2, 'ceo')", [gm, biz]);
	assert.deepEqual(await byCeo({ role: gm }), { ok: false, reason: "not_permitted" }, "a business role named ceo is no CEO");
	for (const bad of [{ value: 10_001, field: "concentration_limit_bps" }, { value: -1 }, { value: 1.5 }, { field: "liquidity_limit_cents" }, { reason: " " }, { reason: "x".repeat(501) }])
		assert.deepEqual(await byCeo(bad), { ok: false, reason: "invalid_limit" }, JSON.stringify(bad));
	assert.equal((await changes()).length, before);
});

test("G-18: the owner's change takes the owner's signature on exactly this entity's document, and a replay or an older document cannot roll a limit back", async () => {
	const F = { field: "concentration_limit_bps" };
	const before = (await changes()).length;
	// Unsigned, signed by another key, a tampered value, another entity, a role that is not the owner.
	const unsigned = JSON.stringify({ ...JSON.parse(ownerDoc({ ...F, value: 5_000 })), signature: "" });
	assert.deepEqual(await limits.setByOwner(unsigned), { ok: false, reason: "owner_signature_required" });
	assert.deepEqual(await limits.setByOwner(ownerDoc({ ...F, value: 5_000 }, stranger.privateKey)), { ok: false, reason: "owner_signature_required" });
	assert.deepEqual(await limits.setByOwner(ownerDoc({ ...F, value: 5_000 }).replace('"value":5000', '"value":9000')), { ok: false, reason: "owner_signature_required" });
	assert.deepEqual(await limits.setByOwner(ownerDoc({ ...F, value: 5_000, entity: newId("legal_entity") as LegalEntityId })), { ok: false, reason: "wrong_entity" });
	assert.deepEqual(await limits.setByOwner(ownerDoc({ ...F, value: 5_000, owner: roles.ceo })), { ok: false, reason: "owner_signature_required" });
	assert.deepEqual(await limits.setByOwner(ownerDoc({ ...F, value: 10_001 })), { ok: false, reason: "invalid_limit" });
	assert.equal((await changes()).length, before);
	const older = ownerDoc({ ...F, value: 4_000 });
	const newer = ownerDoc({ ...F, value: 5_000 });
	const set = await limits.setByOwner(newer);
	ok(set);
	assert.deepEqual(await limits.setByOwner(newer), set, "a replay returns the row it made");
	assert.deepEqual(await limits.setByOwner(older), { ok: false, reason: "stale_setting" });
	assert.deepEqual([(await inForce()).concentration_limit_bps.value, (await changes()).length], [5_000, before + 1]);
	ok(await limits.setByOwner(ownerDoc({ ...F, value: null, reason: "back to the default" })));
});

// A live run of `role` in `entity`, of task type `type`, granted the tools its task type grants, and its `submit` call
// through control's tool server, as the runtime makes it.
async function run(role: string, entity: LegalEntityId = w.entity, granted: readonly string[] = TOOL_NAMES, type = "ceo.capital_review") {
	await s.admin.query("insert into task_type values ($1, $2, 'manual') on conflict (name) do nothing", [newId("task_type"), type]);
	const tt = (await s.admin.query("select id from task_type where name = $1", [type])).rows[0].id;
	const task = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, null, $2, $3, now() + interval '1 day')", [task, tt, role]);
	const id = newId("agent_run");
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [id, task, role, entity, createHash("sha256").update(`key-${id}`).digest("hex"), [...granted]]);
	const tools = toolServer({ pool: s.control, authority: null, now: () => new Date().toISOString() as Instant, limits });
	return (record: Record<string, unknown>) => tools.call({ run: id, key: `key-${id}`, tool: "submit", input: { record } });
}

test("G-18: the runtime CEO changes a limit with submit inside the tool call's transaction, and the owner's or another role's run cannot", async () => {
	const limit = { kind: "owner_capital.limit", field: "concentration_limit_bps", value: 7_000, reason: "two strong ventures" };
	const before = (await changes()).length;
	const ceo = await run(roles.ceo as string);
	const set = await ceo(limit);
	assert.ok(set.ok, JSON.stringify(set));
	assert.deepEqual([(await inForce()).concentration_limit_bps.value, (await inForce()).concentration_limit_bps.source], [7_000, "ceo"]);
	assert.deepEqual(await ceo({ ...limit, value: 10_001 }), { ok: false, refused: "invalid_limit", message: "control refused the change: invalid_limit" });
	// By name: a run's second change to a field is refused too, so `ok: false` alone would not show the keys are checked.
	assert.equal(((await ceo({ ...limit, approved_by: "owner" })) as { refused: string }).refused, "bad_input");
	// A record must carry `value`, null to clear: without the key it is the tool's bad_input, before setByCeo sees it.
	const { value: _, ...valueless } = limit;
	assert.deepEqual(await (await run(roles.ceo as string))(valueless), { ok: false, refused: "bad_input", message: "an owner_capital.limit holds kind, field, value (null clears it) and reason" });
	assert.deepEqual(((await ceo({ kind: "objective", statement: "grow" })) as { refused: string }).refused, "unknown_kind");
	// N5: one change per field per run, so the run's report lists at most one setting per field.
	assert.deepEqual(await ceo({ ...limit, value: null, reason: "changed again" }), { ok: false, refused: "changed_this_run", message: "control refused the change: changed_this_run" });
	ok(await ceo({ ...limit, field: "downside_limit_cents", value: 45_000, reason: "the other field, once" }));
	const again = await run(roles.ceo as string);
	assert.deepEqual(((await (await run(roles.owner as string))(limit)) as { refused: string }).refused, "owner_signature_required");
	assert.deepEqual(((await (await run(roles.controller as string))(limit)) as { refused: string }).refused, "not_permitted");
	// v23: the CEO's run in another entity cannot change this entity's limits.
	assert.deepEqual(((await (await run(roles.ceo as string, (await world(s)).entity))(limit)) as { refused: string }).refused, "unavailable");
	ok(await again({ ...limit, value: null, reason: "back to the default" }));
	ok(await again({ ...limit, field: "downside_limit_cents", value: null, reason: "back to the default" }));
	assert.equal((await changes()).length, before + 4);
	assert.deepEqual([(await inForce()).concentration_limit_bps.source, (await inForce()).downside_limit_cents.source], ["default", "default"]);
});

test("G-18: a CEO run of the registered ceo.capital_review task type sets a limit, and a ceo.review_manager run is not granted submit", async () => {
	const registry = loadTaskTypes();
	const granted = (name: string) => registry.types.get(name)?.tools ?? assert.fail(`${name} is not registered`);
	const limit = { kind: "owner_capital.limit", field: "downside_limit_cents", value: 45_000, reason: "a second venture holds a tranche" };
	const before = (await changes()).length;
	assert.deepEqual(((await (await run(roles.ceo as string, w.entity, granted("ceo.review_manager")))(limit)) as { refused: string }).refused, "not_granted");
	// Granted submit anyway, a ceo.review_manager run reaches setByCeo, which takes no CEO task type but the capital review.
	assert.deepEqual(await (await run(roles.ceo as string, w.entity, TOOL_NAMES, "ceo.review_manager"))(limit), { ok: false, refused: "not_granted", message: "control refused the change: not_granted" });
	assert.equal((await changes()).length, before);
	const review = await run(roles.ceo as string, w.entity, granted("ceo.capital_review"));
	ok(await review(limit));
	const downside = (await inForce()).downside_limit_cents;
	assert.deepEqual([downside.value, downside.source], [45_000, "ceo"]);
	assert.deepEqual(((await review({ ...limit, value: null, reason: "back to the default" })) as { refused: string }).refused, "changed_this_run");
	ok(await (await run(roles.ceo as string, w.entity, granted("ceo.capital_review")))({ ...limit, value: null, reason: "back to the default" }));
	assert.equal((await changes()).length, before + 2);
	// Probe P4: a CEO run of another task type that grants submit cannot change a limit either.
	const upgrade = await run(roles.ceo as string, w.entity, granted("platform.self_hosted_upgrade"), "platform.self_hosted_upgrade");
	assert.deepEqual(((await upgrade(limit)) as { refused: string }).refused, "not_granted");
	assert.equal((await changes()).length, before + 2);
});

test("G-18: the database lets only the owner or the CEO set a limit, holds an owner's row to the document signed, and refuses any change to a row", async () => {
	const row = (over: Record<string, unknown>) =>
		insertLimit({ entity: w.entity, field: "downside_limit_cents", value: 1, set_by: roles.ceo, title: "ceo", set_at: new Date().toISOString(), reason: "forged", document: null, ...over });
	assert.equal(await sqlState(row({ set_by: roles.controller, title: "ceo" })), "42501");
	assert.equal(await sqlState(row({ set_by: roles.ceo, title: "owner", document: ownerDoc() })), "42501");
	assert.equal(await sqlState(row({ set_by: roles.owner, title: "owner" })), "23514", "an owner's row needs the signed document");
	assert.equal(await sqlState(row({ set_by: roles.ceo, document: "{}" })), "23514", "a CEO's row carries none");
	assert.equal(await sqlState(row({ field: "concentration_limit_bps", value: 10_001 })), "23514");
	assert.equal(await sqlState(s.control.query("update owner_capital_limit set value = 1")), "42501");
	assert.equal(await sqlState(s.admin.query("update owner_capital_limit set value = 1")), "55000");
	assert.equal(await sqlState(s.admin.query("delete from owner_capital_limit")), "55000");
});

// An owner's row as control writes it from the signed document, with some columns changed, inserted directly.
const ownerRow = (doc: string, over: Record<string, unknown> = {}) => {
	const d = JSON.parse(doc);
	return { entity: d.entity, field: d.field, value: d.value, set_by: d.owner, title: "owner", set_at: d.signed_at, reason: d.reason, document: doc, ...over };
};
// An entity of its own, with the owner's limits on it, so its owner rows meet no earlier test's.
async function ownEntity() {
	const e = await world(s);
	return { e, own: ownerCapitalLimits({ pool: s.control, entity: e.entity, ownerKey: owner.publicKey }) };
}

test("G-18: the database takes an owner's row only as the document signed, at its signed_at, after the field's last owner row, and not from the future", async () => {
	const { e, own } = await ownEntity();
	const doc = (over: Record<string, unknown> = {}) => ownerDoc({ entity: e.entity, value: 1, ...over });
	const count = async () => (await s.admin.query("select count(*)::int as n from owner_capital_limit where entity = $1", [e.entity])).rows[0].n;
	// The unsigned copy and its row come from one document, so the missing signature is the row's only mismatch.
	const signed = doc();
	const { signature: _, ...unsigned } = JSON.parse(signed);
	const mismatches: [Record<string, unknown>, string][] = [
		[ownerRow(doc({ value: 2 }), { value: 1 }), "a value the document does not hold"],
		[ownerRow(doc(), { reason: "a reason the owner did not sign" }), "a reason the document does not hold"],
		[ownerRow(doc({ entity: newId("legal_entity") }), { entity: e.entity }), "a document for another entity"],
		[ownerRow(doc({ owner: roles.ceo }), { set_by: roles.owner }), "a document naming another role as the owner"],
		[ownerRow(doc(), { set_at: "2001-01-01T00:00:00Z" }), "a set_at other than the document's signed_at"],
		[ownerRow(signed, { document: JSON.stringify(unsigned) }), "a document with no signature"],
	];
	for (const [r, why] of mismatches) assert.equal(await sqlState(insertLimit(r)), "23514", why);
	assert.equal(await count(), 0);
	// The same row as signed goes in, so each refusal above is its one mismatch.
	const older = doc({ value: 10_000 });
	const newer = doc({ value: 20_000 });
	assert.equal(await sqlState(insertLimit(ownerRow(older))), "none");
	ok(await own.setByOwner(newer));
	// An older document copied in after a newer one, at its own signed_at or at now, rolls nothing back.
	assert.equal(await sqlState(insertLimit(ownerRow(older))), "23514", "an older document after a newer one");
	assert.equal(await sqlState(insertLimit(ownerRow(older, { set_at: new Date().toISOString() }))), "23514", "an older document at a set_at it was not signed at");
	// A second document signed at the same instant as the field's latest is no newer.
	const { signature: __, ...body } = JSON.parse(newer);
	assert.equal(await sqlState(insertLimit(ownerRow(signDocument({ ...body, value: 21_000 }, owner.privateKey)))), "23514", "the latest document's signed_at again");
	// A document dated past the database's clock plus five minutes is refused, and control refuses it too.
	const future = doc({ value: 3, signed_at: new Date(Date.now() + 3_600_000).toISOString() });
	assert.equal(await sqlState(insertLimit(ownerRow(future))), "23514", "a document from the future");
	assert.deepEqual(await own.setByOwner(future), { ok: false, reason: "invalid_limit" });
	// Probe P3: a signed_at that is not the instant to the millisecond, as toISOString writes it, is refused by name,
	// not thrown by the database's set_at check.
	const later = new Date(NOW + ++clock * 1000).toISOString();
	for (const signed_at of [later.replace("Z", "123Z"), later.replace("Z", "+00:00")])
		assert.deepEqual(await own.setByOwner(doc({ value: 5, signed_at })), { ok: false, reason: "invalid_limit" }, signed_at);
	// Probe R8: a year below 1 round-trips through toISOString, but the database's timestamptz has no year 0, so on a
	// field with no owner row yet it is refused by name rather than thrown as 22008.
	for (const signed_at of ["0000-12-31T23:59:59.999Z", "-000001-01-01T00:00:00.000Z"])
		assert.deepEqual(await own.setByOwner(doc({ field: "concentration_limit_bps", value: 5, signed_at })), { ok: false, reason: "invalid_limit" }, signed_at);
	assert.deepEqual([await count(), (await inForce(e.entity)).downside_limit_cents.value], [2, 20_000]);
	// Within five minutes of the clock is skew, not the future.
	ok(await own.setByOwner(doc({ value: 4, signed_at: new Date(Date.now() + 240_000).toISOString() })));
	assert.equal((await inForce(e.entity)).downside_limit_cents.value, 4);
	// Year 1 is the first the database takes: a field with no owner row yet takes a document dated then.
	ok(await own.setByOwner(doc({ field: "concentration_limit_bps", value: 5_000, signed_at: "0001-01-01T00:00:00.000Z" })));
	assert.equal((await inForce(e.entity)).concentration_limit_bps.value, 5_000);
});

// A venture that meets every condition but the limits: 30 paid orders over 60 days, contribution above zero.
type World = { entity: LegalEntityId; policyId: string };
async function eligible(e: World = w): Promise<BusinessId> {
	const biz = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture venture', 'operating')", [biz, e.entity]);
	const con = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [con, biz]);
	for (let i = 0; i < 30; i++)
		await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, $2, $3, $4, 'charge.succeeded', $5, 4900, $6)", [con, `evt_${biz.slice(4)}x${i}`, e.entity, biz, `ch_${biz.slice(4)}x${i}`, ago(61 - i)]);
	const source = (await s.admin.query("select id from event where entity = $1 order by seq limit 1", [e.entity])).rows[0].id;
	const entry = newId("journal_entry");
	const k = await s.admin.connect();
	try {
		await k.query("begin");
		await k.query("insert into journal_entry (id, entity, effective_on, period, source_event, policy_version, memo) values ($1, $2, $3, $4, $5, $6, 'fixture')", [entry, e.entity, ago(30).slice(0, 10), ago(30).slice(0, 7), source, e.policyId]);
		for (const [i, [account, cents]] of ([["1000", 5_000], ["4000", -5_000]] as const).entries()) await k.query("insert into posting (entry, line, account, business, amount_cents) values ($1, $2, $3, $4, $5)", [entry, i + 1, account, biz, cents]);
		await k.query("commit");
	} finally {
		k.release();
	}
	return biz;
}
// A capital memo the CEO filed, as fileCapitalMemo writes it in one transaction: each option's forecast with its
// forecast.archived event, then the capital.memo event. Returns each option's forecast id.
let made = 0;
async function memo(options: [BusinessId, number, number, Record<string, unknown>?][], e: World = w): Promise<string[]> {
	const at = new Date(NOW - DAY_MS + ++made * 1000).toISOString();
	const c = await s.control.connect();
	const event = (type: string, payload: object) => c.query("select append_event($1, $2, $3, null, $4, $5::jsonb, $6)", [newId("event"), type, e.entity, e.policyId, JSON.stringify(payload), roles.ceo]);
	try {
		await c.query("begin");
		const ids: string[] = [];
		for (const [biz, commitment, low, over = {}] of options) {
			const id = newId("forecast");
			const cases = { low: { cash_cents: low, probability_bps: 2_500 }, base: { cash_cents: 10_000, probability_bps: 5_000 }, high: { cash_cents: 30_000, probability_bps: 2_500 } };
			const prediction = { subject: biz, commitment_cents: commitment, cases, max_cash_at_risk_cents: commitment, next_evidence_days: 30, ...over };
			await c.query("insert into forecast (id, entity, subject, kind, prediction, made_by, made_at) values ($1, $2, $3, 'capital', $4, $5, $6)", [id, e.entity, biz, prediction, roles.ceo, at]);
			await event("forecast.archived", { forecast: id, subject: biz, kind: "capital" });
			ids.push(id);
		}
		await event("capital.memo", { at, options: options.map(([biz]) => biz) });
		await c.query("commit");
		return ids;
	} finally {
		c.release();
	}
}
// A memo with the venture's option alone.
const option = async (biz: BusinessId, commitment: number, low: number, e: World = w) => (await memo([[biz, commitment, low]], e))[0]!;
const setState = async (biz: BusinessId, state: string) => {
	await s.admin.query("alter table business disable trigger venture_state_rules");
	await s.admin.query("update business set state = $2 where id = $1", [biz, state]);
	await s.admin.query("alter table business enable trigger venture_state_rules");
};
const tranche = (biz: BusinessId, cents: number) => s.admin.query("insert into ceiling (id, business, kind, limit_cents) values ($1, $2, 'tranche', $3)", [newId("ceiling"), biz, cents]);
// The tests of the limits propose again and again for one venture, so each earlier proposal counts as answered first.
const propose = async (biz: BusinessId, by = roles.ceo as RoleId, e: World = w) => {
	await s.admin.query("update owner_exception set cleared_at = now() where business = $1 and cleared_at is null", [biz]);
	return v.ownerCapital({ entity: e.entity, business: biz, by, use });
};
const reasons = async (biz: BusinessId, e: World = w) => {
	const r = await propose(biz, roles.ceo as RoleId, e);
	return "reasons" in r ? r.reasons : r.ok ? [] : [r.reason];
};
// A proposal row for a venture alone in its entity with a $100 tranche, asking $100 and losing $10, within the
// defaults with nothing set, to insert directly.
const alone = (e: World, biz: BusinessId, forecast: string, over: Record<string, unknown> = {}) => ({
	entity: e.entity, business: biz, forecast, commitment_cents: 10_000, loss_cents: 1_000, venture_committed_cents: 10_000, portfolio_committed_cents: 10_000, concentration: "single_venture",
	downside_limit_cents: defaults.downside_limit_cents, downside_source: "default", concentration_limit_bps: defaults.concentration_limit_bps, concentration_source: "default",
	purpose: "p", stop_condition: "s", proposed_by: roles.ceo, proposed_at: new Date().toISOString(), ...over,
});
// A soft passkey the owner key enrolled for the entity, and the owner's document signed with it, as the console signs.
async function passkey(entity: LegalEntityId) {
	const a = softPasskey("localhost", "http://localhost:5173", entity);
	await s.admin.query("insert into owner_passkey (entity, credential_id, act, document) values ($1, $2, 'enrolled', $3)", [entity, a.passkey.credentialId, signDocument(a.record, owner.privateKey)]);
	const sign = (over: Record<string, unknown>) => {
		const body = { entity, field: "downside_limit_cents", owner: roles.owner, reason: "the owner's figure", signed_at: new Date(NOW + ++clock * 1000).toISOString(), value: 20_000, ...over };
		return canonical({ ...body, signature: a.sign(canonical(body)) });
	};
	// The owner removes the passkey, with the owner key, as the console's recovery does.
	const remove = () =>
		s.admin.query("insert into owner_passkey (entity, credential_id, act, document) values ($1, $2, 'removed', $3)", [
			entity,
			a.passkey.credentialId,
			signDocument({ credential_id: a.passkey.credentialId, entity, removed_at: new Date().toISOString() }, owner.privateKey),
		]);
	return { a, sign, remove };
}
const proposals = async (biz: BusinessId) => (await s.admin.query("select * from owner_capital_proposal where business = $1 order by id", [biz])).rows;

test("G-18: a venture alone in the portfolio passes the concentration limit as single_venture, and its downside limit binds at the limit and one cent past it", async () => {
	const biz = await eligible();
	// No filed memo holds an option for it yet.
	assert.deepEqual(await reasons(biz), ["no_memo_option"]);
	await tranche(biz, 20_000);
	const forecast = await option(biz, 30_000, -50_000);
	const r = await propose(biz);
	assert.ok(r.ok, JSON.stringify(r));
	assert.deepEqual(r.comparison, { loss_cents: 50_000, concentration: "single_venture" });
	const [row] = await proposals(biz);
	assert.deepEqual(
		[row.forecast, Number(row.commitment_cents), Number(row.loss_cents), Number(row.venture_committed_cents), Number(row.portfolio_committed_cents), row.concentration, Number(row.downside_limit_cents), row.downside_source],
		[forecast, 30_000, 50_000, 20_000, 20_000, "single_venture", 50_000, "default"],
	);
	const event = (await s.admin.query("select payload, split_part(actor, '@', 1) as role_id from event where type = 'owner_capital.proposed' and business = $1", [biz])).rows[0];
	assert.deepEqual([event.payload.proposal, event.payload.concentration, event.role_id], [r.proposal, "single_venture", roles.ceo]);
	// A newer memo's option is the one compared: a low case one cent past the $500 default refuses.
	await option(biz, 30_000, -50_001);
	assert.deepEqual(await reasons(biz), ["over_downside_limit"]);
	// The CEO lowers the limit, and the owner's override binds over it.
	await option(biz, 30_000, -20_000);
	ok(await byCeo({ value: 19_999 }));
	assert.deepEqual(await reasons(biz), ["over_downside_limit"]);
	ok(await limits.setByOwner(ownerDoc({ value: 20_000, reason: "the owner allows $200" })));
	const owned = await propose(biz);
	assert.ok(owned.ok);
	assert.deepEqual([owned.limits.downside_limit_cents.source, (await proposals(biz)).at(-1).downside_source], ["owner", "owner"]);
	ok(await limits.setByOwner(ownerDoc({ value: null, reason: "back to the CEO's figure" })));
	assert.deepEqual(await reasons(biz), ["over_downside_limit"]);
	ok(await byCeo({ value: null }));
	// Only the CEO proposes.
	assert.deepEqual(await propose(biz, roles.controller as RoleId), { ok: false, reason: "not_permitted" });
});

test("G-18: with a second venture holding committed capital the concentration limit applies, at exactly the limit and one cent past it", async () => {
	// An entity of its own, so no earlier test's tranche counts. The other venture holds $400 and this one $200, and it
	// asks $400: $600 of $1,000 is exactly the 60% default.
	const { e, own } = await ownEntity();
	// The new entity's first event, which the fixture's journal entry cites: a CEO clear with nothing set changes nothing.
	ok(await own.setByCeo({ role: roles.ceo as RoleId, run: review(), field: "downside_limit_cents", value: null, reason: "nothing to clear", at: new Date().toISOString() }));
	const other = await eligible(e);
	await tranche(other, 40_000);
	const biz = await eligible(e);
	await tranche(biz, 20_000);
	await option(biz, 40_000, 0, e);
	const r = await propose(biz, roles.ceo as RoleId, e);
	assert.ok(r.ok, JSON.stringify(r));
	assert.deepEqual(r.comparison, { loss_cents: 0, concentration: "checked" });
	assert.deepEqual([(await proposals(biz))[0].venture_committed_cents, (await proposals(biz))[0].portfolio_committed_cents].map(Number), [20_000, 60_000]);
	await option(biz, 40_001, 0, e);
	assert.deepEqual(await reasons(biz, e), ["over_concentration_limit"]);
	// The CEO raises the share to 61%; the owner's 50% binds over it, and both limits can refuse at once.
	ok(await own.setByCeo({ role: roles.ceo as RoleId, run: review(), field: "concentration_limit_bps", value: 6_100, reason: "room for the leader", at: new Date().toISOString() }));
	assert.deepEqual(await reasons(biz, e), []);
	ok(await own.setByOwner(ownerDoc({ entity: e.entity, field: "concentration_limit_bps", value: 5_000, reason: "no venture past half" })));
	await option(biz, 40_000, -50_001, e);
	assert.deepEqual(await reasons(biz, e), ["over_downside_limit", "over_concentration_limit"]);
	// The other venture closes for good: its tranche is committed to nothing, so this one holds all, as single_venture.
	await setState(other, "financially_closed");
	await option(biz, 40_001, 0, e);
	const alone = await propose(biz, roles.ceo as RoleId, e);
	assert.ok(alone.ok, JSON.stringify(alone));
	assert.equal(alone.comparison.concentration, "single_venture");
});

test("G-18: the database records a proposal only from the CEO, with its venture's latest option and the tranche ceilings, within the limits in force", async () => {
	const biz = await eligible();
	await tranche(biz, 10_000);
	const old = await option(biz, 10_000, -1_000);
	const latest = await option(biz, 10_000, -1_000);
	const committed = Number((await s.admin.query("select coalesce(sum(c.limit_cents), 0) as n from ceiling c join business b on b.id = c.business where b.entity = $1 and c.kind = 'tranche' and not b.research and b.state <> 'financially_closed'", [w.entity])).rows[0].n);
	const row = (over: Record<string, unknown>) =>
		insertProposal({ entity: w.entity, business: biz, forecast: latest, commitment_cents: 10_000, loss_cents: 1_000, venture_committed_cents: 10_000, portfolio_committed_cents: committed, concentration: "checked", downside_limit_cents: 50_000, downside_source: "default", concentration_limit_bps: 6_000, concentration_source: "default", purpose: "p", stop_condition: "s", proposed_by: roles.ceo, proposed_at: new Date().toISOString(), ...over });
	assert.equal(await sqlState(row({})), "none");
	assert.equal(await sqlState(row({ proposed_by: roles.controller })), "42501");
	assert.equal(await sqlState(row({ forecast: old })), "23514", "an older option");
	assert.equal(await sqlState(row({ loss_cents: 999 })), "23514", "a loss that is not the option's");
	assert.equal(await sqlState(row({ commitment_cents: 9_999 })), "23514", "an ask that is not the option's");
	assert.equal(await sqlState(row({ portfolio_committed_cents: committed + 1 })), "23514", "committed capital that is not the ceilings'");
	assert.equal(await sqlState(row({ concentration: "single_venture" })), "23514", "single_venture while another venture holds capital");
	// Probe P5: a proposal dated past the database's clock plus five minutes of skew is refused.
	assert.equal(await sqlState(row({ proposed_at: "2099-01-01T00:00:00Z" })), "23514", "a proposal from the future");
	assert.equal(await sqlState(row({ proposed_at: new Date(Date.now() + 600_000).toISOString() })), "23514", "a proposal ten minutes ahead");
	// Each limit it records is the one in force, by effectiveLimits' rule, with its source. With nothing set, that is the
	// default: a setter that set nothing is refused, and so is a default the policy does not hold (the next test).
	assert.equal(await sqlState(row({ downside_source: "ceo" })), "23514", "a downside source that set nothing");
	assert.equal(await sqlState(row({ concentration_source: "owner" })), "23514", "a concentration source that set nothing");
	// The CEO's values in force: the default recorded instead is refused, and a proposal past them is refused.
	const ceoK = { concentration_limit_bps: 10_000, concentration_source: "ceo" };
	ok(await byCeo({ field: "concentration_limit_bps", value: 10_000 }));
	assert.equal(await sqlState(row(ceoK)), "none");
	assert.equal(await sqlState(row({})), "23514", "the default concentration while the CEO's is in force");
	ok(await byCeo({ value: 999 }));
	assert.equal(await sqlState(row(ceoK)), "23514", "the default downside while the CEO's is in force");
	assert.equal(await sqlState(row({ ...ceoK, downside_limit_cents: 999, downside_source: "ceo" })), "23514", "a loss past the limit in force");
	ok(await byCeo({ value: null }));
	ok(await byCeo({ field: "concentration_limit_bps", value: 0 }));
	assert.equal(await sqlState(row({ concentration_limit_bps: 0, concentration_source: "ceo" })), "23514", "a share past the limit in force");
	// Probe D: the owner's value overrides the CEO's, so a row recording the CEO's or the default is refused.
	ok(await limits.setByOwner(ownerDoc({ field: "concentration_limit_bps", value: 9_000 })));
	assert.equal(await sqlState(row({ concentration_limit_bps: 0, concentration_source: "ceo" })), "23514", "the CEO's value under the owner's");
	assert.equal(await sqlState(row({})), "23514", "the default under the owner's");
	assert.equal(await sqlState(row({ concentration_limit_bps: 9_000, concentration_source: "owner" })), "none");
	// The owner's clear lets the CEO's value apply again, and the CEO's clear the default.
	ok(await limits.setByOwner(ownerDoc({ field: "concentration_limit_bps", value: null })));
	assert.equal(await sqlState(row({ concentration_limit_bps: 9_000, concentration_source: "owner" })), "23514", "a cleared override");
	ok(await byCeo({ field: "concentration_limit_bps", value: null }));
	assert.equal(await sqlState(row({})), "none");
	assert.equal(await sqlState(s.admin.query("delete from owner_capital_proposal")), "55000");
});

test("G-18: with nothing set, the database holds a proposal's default to the operating policy's, which grants.sql writes into owner_capital_default", async () => {
	const { e, own } = await ownEntity();
	ok(await own.setByCeo({ role: roles.ceo as RoleId, run: review(), field: "concentration_limit_bps", value: null, reason: "the entity's first event", at: new Date().toISOString() }));
	const biz = await eligible(e);
	await tranche(biz, 10_000);
	// Probe P1: a low case losing $9,000, recorded against a default of $10,000 the policy does not hold.
	const f = await option(biz, 10_000, -900_000, e);
	assert.deepEqual(await reasons(biz, e), ["over_downside_limit"]);
	assert.equal(await sqlState(insertProposal(alone(e, biz, f, { loss_cents: 900_000, downside_limit_cents: 1_000_000 }))), "23514", "a downside default the policy does not hold");
	const within = alone(e, biz, await option(biz, 10_000, -30_000, e), { loss_cents: 30_000 });
	assert.equal(await sqlState(insertProposal({ ...within, concentration_limit_bps: defaults.concentration_limit_bps + 1 })), "23514", "a concentration default the policy does not hold");
	assert.equal(await sqlState(insertProposal(within)), "none");
	// N4: an option whose forecast has no commitment, or no low case, gives the database nothing to compare, so it
	// refuses the proposal rather than pass it vacuously.
	const highOnly = { base: { cash_cents: 10_000, probability_bps: 5_000 }, high: { cash_cents: 30_000, probability_bps: 5_000 } };
	for (const [over, loss_cents] of [[{ commitment_cents: undefined }, 30_000], [{ cases: highOnly }, 0]] as const) {
		const [g] = await memo([[biz, 10_000, -30_000, over]], e);
		assert.equal(await sqlState(insertProposal({ ...within, forecast: g, loss_cents })), "23514", JSON.stringify(over));
	}
});

test("G-18: only an operating venture gets a proposal, and its option is the one in the entity's latest capital memo", async () => {
	const { e, own } = await ownEntity();
	ok(await own.setByCeo({ role: roles.ceo as RoleId, run: review(), field: "downside_limit_cents", value: null, reason: "the entity's first event", at: new Date().toISOString() }));
	const biz = await eligible(e);
	const other = await eligible(e);
	await tranche(biz, 10_000);
	// Probe G: an older memo holds the venture's option, and the latest holds only another venture's.
	const older = await option(biz, 10_000, -1_000, e);
	await option(other, 10_000, -1_000, e);
	assert.deepEqual(await reasons(biz, e), ["no_memo_option"]);
	// Nor does the database take a proposal that cites the older memo's option (plant m14).
	assert.equal(await sqlState(insertProposal(alone(e, biz, older))), "23514", "an older memo's option once the latest memo leaves the venture out");
	// A memo of both: the venture's option in it is the one compared and recorded.
	const [f] = await memo([[biz, 10_000, -1_000], [other, 5_000, 0]], e);
	assert.ok((await propose(biz, roles.ceo as RoleId, e)).ok);
	const [row] = await proposals(biz);
	assert.equal(row.forecast, f);
	// Probe F: once the venture winds down, neither control nor the database takes a proposal for it.
	await setState(biz, "winding_down");
	assert.deepEqual(await propose(biz, roles.ceo as RoleId, e), { ok: false, reason: "not_current" });
	const { id: _, ...again } = row;
	assert.equal(await sqlState(insertProposal(again)), "23514", "a proposal for a venture that is not operating");
	assert.equal((await proposals(biz)).length, 1);
});

test("G-18: an option whose commitment or low case's cash is not an integer is no option, so the proposal refuses as no_memo_option", async () => {
	const { e, own } = await ownEntity();
	ok(await own.setByCeo({ role: roles.ceo as RoleId, run: review(), field: "downside_limit_cents", value: null, reason: "the entity's first event", at: new Date().toISOString() }));
	const biz = await eligible(e);
	await tranche(biz, 10_000);
	// Probe R7's two shapes, a forecast with no low case and one with no commitment, and a fractional commitment.
	const highOnly = { base: { cash_cents: 10_000, probability_bps: 5_000 }, high: { cash_cents: 30_000, probability_bps: 5_000 } };
	for (const over of [{ cases: highOnly }, { commitment_cents: undefined }, { commitment_cents: 10_000.5 }]) {
		await memo([[biz, 10_000, -1_000, over]], e);
		assert.deepEqual(await reasons(biz, e), ["no_memo_option"], JSON.stringify(over));
	}
	assert.equal((await proposals(biz)).length, 0);
	await option(biz, 10_000, -1_000, e);
	assert.ok((await propose(biz, roles.ceo as RoleId, e)).ok);
});

test("G-18: staleness is per entity and field, a CEO clear leaves the owner's value, a business role named ceo acts nowhere, and only tranches and losses count", async () => {
	const { e, own } = await ownEntity();
	const { e: e2, own: own2 } = await ownEntity();
	const now = new Date().toISOString();
	const D = "downside_limit_cents";
	// v01: a document signed at the same instant as the field's latest is stale, not a tie.
	const t = NOW + ++clock * 1000;
	ok(await own.setByOwner(ownerDoc({ entity: e.entity, value: 1_000, signed_at: new Date(t).toISOString() })));
	assert.deepEqual(await own.setByOwner(ownerDoc({ entity: e.entity, value: 2_000, signed_at: new Date(t).toISOString() })), { ok: false, reason: "stale_setting" });
	// v02: another entity's newer document does not make this entity's stale.
	ok(await own2.setByOwner(ownerDoc({ entity: e2.entity, value: 3_000, signed_at: new Date(t + 1_000).toISOString() })));
	ok(await own.setByOwner(ownerDoc({ entity: e.entity, value: 40_000, signed_at: new Date(t + 500).toISOString() })));
	// v06: the CEO clearing its own value leaves the owner's in force.
	ok(await own.setByCeo({ role: roles.ceo as RoleId, run: review(), field: D, value: 9_000, reason: "the CEO's", at: now }));
	ok(await own.setByCeo({ role: roles.ceo as RoleId, run: review(), field: D, value: null, reason: "the CEO's cleared", at: now }));
	assert.deepEqual([(await inForce(e.entity))[D].value, (await inForce(e.entity))[D].source], [40_000, "owner"]);
	// v09: a business role named ceo sets no limit, in control or in the database.
	const biz = await eligible(e);
	const gm = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'ceo')", [gm, biz]);
	assert.deepEqual(await own.setByCeo({ role: gm, run: review(), field: D, value: 1, reason: "r", at: now }), { ok: false, reason: "not_permitted" });
	assert.equal(await sqlState(insertLimit({ entity: e.entity, field: D, value: 1, set_by: gm, title: "ceo", set_at: now, reason: "r", document: null })), "42501");
	// v07, v08: nor does it propose: control answers not_permitted, and the database refuses its row.
	await tranche(biz, 10_000);
	await option(biz, 10_000, -1_000, e);
	assert.deepEqual(await propose(biz, gm, e), { ok: false, reason: "not_permitted" });
	assert.ok((await propose(biz, roles.ceo as RoleId, e)).ok);
	const { id: _, ...row } = (await proposals(biz))[0];
	assert.equal(await sqlState(insertProposal({ ...row, proposed_by: gm })), "42501");
	// v13: a vendor or experiment-loss ceiling caps spending that a reservation draws on beside the tranche
	// (docs/spec/05-treasury.md#ceilings), so it is no committed capital: only the tranche counts.
	await s.admin.query("insert into ceiling (id, business, kind, limit_cents, vendor) values ($1, $2, 'vendor', 3_000, 'fixture-vendor')", [newId("ceiling"), biz]);
	// v21: a low case that gains loses nothing, through control and the database.
	await option(biz, 10_000, 5_000, e);
	const gain = await propose(biz, roles.ceo as RoleId, e);
	assert.ok(gain.ok, JSON.stringify(gain));
	const last = (await proposals(biz)).at(-1);
	assert.deepEqual([Number(last.loss_cents), Number(last.venture_committed_cents), Number(last.portfolio_committed_cents)], [0, 10_000, 10_000]);
});

test("G-18: a row the database took with a forged signature sets no limit, and its field waits for the owner to sign again", async () => {
	const { e, own } = await ownEntity();
	ok(await own.setByOwner(ownerDoc({ entity: e.entity, value: 20_000 })));
	const forged = JSON.stringify({ ...JSON.parse(ownerDoc({ entity: e.entity, value: 60_000 })), signature: "Zm9yZ2Vk" });
	const strangers = ownerDoc({ entity: e.entity, value: 70_000 }, stranger.privateKey);
	// The database cannot check an ed25519 signature, so both rows go in and its proposal trigger counts the latest.
	// Control reads neither as a limit: the field holds none until the owner signs again.
	assert.equal(await sqlState(insertLimit(ownerRow(forged))), "none");
	assert.equal(await sqlState(insertLimit(ownerRow(strangers))), "none");
	const d = (await inForce(e.entity)).downside_limit_cents;
	assert.deepEqual([d.value, d.source], [null, "owner_resign_required"]);
	assert.deepEqual((await changes(e.entity)).map((c) => [c.value, c.unverified ?? false]), [[20_000, false], [60_000, true], [70_000, true]]);
	const biz = await eligible(e);
	await tranche(biz, 10_000);
	await option(biz, 10_000, -30_000, e);
	assert.deepEqual(await propose(biz, roles.ceo as RoleId, e), { ok: false, reason: "owner_resign_required", fields: ["downside_limit_cents"] });
	// The owner signs again: a low case losing $300 is over the owner's $200, not within a forged $600.
	ok(await own.setByOwner(ownerDoc({ entity: e.entity, value: 20_000 })));
	assert.deepEqual(await reasons(biz, e), ["over_downside_limit"]);
});

test("G-18: an owner's override signed with an enrolled passkey, as the console signs it, is the limit a proposal is compared with and records", async () => {
	const { e, own } = await ownEntity();
	ok(await own.setByOwner((await passkey(e.entity)).sign({})));
	const biz = await eligible(e);
	await tranche(biz, 10_000);
	await option(biz, 10_000, -15_000, e);
	const r = await propose(biz, roles.ceo as RoleId, e);
	assert.ok(r.ok, JSON.stringify(r));
	const [p] = await proposals(biz);
	assert.deepEqual([Number(p.downside_limit_cents), p.downside_source, Number(p.loss_cents)], [20_000, "owner", 15_000]);
});

test("G-18: an owner row signed with a passkey the owner later removed blocks its field, so control refuses a proposal by name rather than the database by 23514", async () => {
	const { e, own } = await ownEntity();
	const { sign, remove } = await passkey(e.entity);
	ok(await own.setByOwner(sign({ reason: "tighter" })));
	const biz = await eligible(e);
	await tranche(biz, 10_000);
	await option(biz, 10_000, -30_000, e);
	assert.deepEqual(await reasons(biz, e), ["over_downside_limit"]);
	// Probe P2: the passkey is removed. A $300 loss is within the $500 default, but the database still counts the
	// owner's $200, so control holds the field for the owner's signature.
	await remove();
	assert.deepEqual(await propose(biz, roles.ceo as RoleId, e), { ok: false, reason: "owner_resign_required", fields: ["downside_limit_cents"] });
	assert.equal((await proposals(biz)).length, 0);
	ok(await own.setByOwner(ownerDoc({ entity: e.entity, value: 30_000 })));
	assert.ok((await propose(biz, roles.ceo as RoleId, e)).ok);
});

test("G-18: when only the concentration limit's owner row no longer verifies, control refuses a proposal by name for that field", async () => {
	const { e, own } = await ownEntity();
	const { sign, remove } = await passkey(e.entity);
	ok(await own.setByOwner(sign({ field: "concentration_limit_bps", value: 9_000 })));
	await remove();
	const biz = await eligible(e);
	await tranche(biz, 10_000);
	await option(biz, 10_000, -1_000, e);
	// Probe V3-R6: a $100 tranche losing $10 is inside every limit, but the concentration field waits for the owner.
	assert.deepEqual(await propose(biz, roles.ceo as RoleId, e), { ok: false, reason: "owner_resign_required", fields: ["concentration_limit_bps"] });
	assert.equal((await proposals(biz)).length, 0);
});

// An entity with $500 of cleared cash after its reserve review: a $400 limit basis and a $200 pilot envelope. The CEO, a
// GM and the reviewer act under the owner's delegations, and approvals take effect as control's main wires them.
let companies = 0;
async function company() {
	const e = await world(s);
	await fund(e, 50_000, new Date().toISOString() as Instant);
	const joined = joinable(s.control);
	const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
	const a = authority({ pool: joined.pool, entity: e.entity, ownerKey: owner.publicKey, signingKey: owner.privateKey, operating, claims: async () => new Map() });
	const by: Record<string, RoleId> = { gm: newId("role") as RoleId, independent_reviewer: newId("role") as RoleId };
	const biz = await eligible(e);
	await s.admin.query("insert into role values ($1, $2, 'gm'), ($3, null, 'independent_reviewer')", [by.gm, biz, by.independent_reviewer]);
	const ceo = await a.delegate(signDocument({ role: roles.ceo, kind: "spend", scope: { entity: e.entity }, limits: {}, version: ++companies, revoked: false }, owner.privateKey));
	assert.ok(ceo.ok, JSON.stringify(ceo));
	const own = ventures({ pool: joined.pool, policy, sources: clean, ownerKey: owner.publicKey });
	decisionEffects({ joined, authority: a, ventures: own });
	const task = newId("task");
	const type = (await s.admin.query("select id from task_type limit 1")).rows[0].id;
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, biz, type, by.gm]);
	const now = () => new Date().toISOString() as Instant;
	const inDays = (n: number) => new Date(Date.now() + n * DAY_MS).toISOString() as Instant;
	const ask = (amount_cents: number, over: Record<string, unknown> = {}) =>
		a.submit({ requester: by.gm!, task: task as never, draft: { kind: "venture.release_tranche", entity: e.entity, business: biz, amount_cents, ...use, expires_at: inDays(14), ...over }, at: now() });
	const asked = async (amount: number) => {
		const r = await ask(amount);
		return r.ok ? r.value.request : assert.fail(r.reason);
	};
	const approve = async (request: string) => {
		const challenger = (await s.admin.query("select challenger from challenge where action_request = $1", [request])).rows[0];
		const r = await a.decide({ request: request as never, approver: roles.ceo as RoleId, outcome: { outcome: "approved", expires_at: inDays(2) }, ...challenger, at: now() });
		return r.ok ? r.value.state : r.reason;
	};
	const reject = async (request: string) => assert.ok((await a.decide({ request: request as never, approver: roles.ceo as RoleId, outcome: { outcome: "rejected", reason: "not now" }, at: now() })).ok);
	const challenge = async (request: string) =>
		assert.ok((await a.recordChallenge({ request: request as never, challenge: { challenger: by.independent_reviewer!, evidence_at: ago(0.5) as Instant, conclusion_at: now(), challenger_route: "codex-a", proposer_route: "claude-a", routes_available: 2, changed_outcome: false } })).ok);
	const ceilings = async () => (await s.admin.query("select limit_cents::int as limit, used_cents::int as used from ceiling where business = $1 and kind = 'tranche'", [biz])).rows;
	const clear = async (exception: string, over: Record<string, unknown> = {}) => {
		const r = await a.clearException({ exception: exception as never, owner: roles.owner as RoleId, minutes: 2, at: now(), ...over });
		return r.ok ? "cleared" : r.reason;
	};
	return { e, a, by, biz, own, ask, asked, approve, reject, challenge, ceilings, clear };
}
const stateOf = async (request: string) => (await s.admin.query("select state from action_request where id = $1", [request])).rows[0].state;

test("L149: the CEO releases an operating venture's next tranche on the latest memo's option, once, up to the pilot envelope", async () => {
	const x = await company();
	await tranche(x.biz, 20_000);
	await s.admin.query("update ceiling set used_cents = 15_000 where business = $1", [x.biz]);
	await setState(x.biz, "watch");
	assert.deepEqual(await x.ask(5_000), { ok: false, reason: "not_current" }, "only an operating venture");
	await setState(x.biz, "operating");
	assert.deepEqual(await x.ask(0), { ok: false, reason: "invalid_draft" });
	const first = await x.asked(5_000);
	assert.deepEqual(await x.ask(6_000), { ok: false, reason: "tranche_pending" }, "one request waits at a time");
	assert.equal(await x.approve(first), "no_memo_option");
	await option(x.biz, 5_001, -1_000, x.e);
	assert.equal(await x.approve(first), "not_the_commitment");
	await option(x.biz, 5_000, -1_000, x.e);
	assert.deepEqual([await stateOf(first), await x.ceilings()], ["pending_approval", [{ limit: 20_000, used: 15_000 }]], "a refused approval leaves both as they were");
	assert.equal(await x.approve(first), "approved");
	assert.deepEqual(await x.ceilings(), [{ limit: 25_000, used: 15_000 }], "one ceiling, raised, with its use kept");
	// The same option again, from a second request.
	const again = await x.asked(5_000);
	assert.equal(await x.approve(again), "tranche_released");
	await x.reject(again);
	assert.deepEqual(await x.ceilings(), [{ limit: 25_000, used: 15_000 }]);
	// $100 is left on the tranche and the pilot envelope holds $200, so $100 more is the most the CEO may release. Above
	// a quarter of the $400 limit basis, a release waits on its challenge.
	await option(x.biz, 10_001, -1_000, x.e);
	const over = await x.asked(10_001);
	assert.equal(await x.approve(over), "challenge_missing");
	await x.challenge(over);
	assert.equal(await x.approve(over), "tranche_over_pilot");
	await x.reject(over);
	await option(x.biz, 10_000, -1_000, x.e);
	assert.equal(await x.approve(await x.asked(10_000)), "approved");
	assert.deepEqual(await x.ceilings(), [{ limit: 35_000, used: 15_000 }]);
	const event = (await s.admin.query("select actor, payload from event where entity = $1 and type = 'ceiling.set' order by seq desc limit 1", [x.e.entity])).rows[0];
	assert.deepEqual([event.actor, event.payload.limit], [`${roles.ceo}@office_control`, 35_000]);
	// A venture that left operating while its request waited takes none.
	await option(x.biz, 100, -1_000, x.e);
	const late = await x.asked(100);
	await setState(x.biz, "watch");
	assert.equal(await x.approve(late), "not_current");
});

test("L149: the owner answers the CEO's request for more cash, and an approval raises the tranche past the pilot envelope", async () => {
	const x = await company();
	await tranche(x.biz, 20_000);
	const forecast = await option(x.biz, 40_000, -10_000, x.e);
	const cash = async () => {
		const r = await x.own.ownerCapital({ entity: x.e.entity, business: x.biz, by: roles.ceo as RoleId, use });
		return "owner_exception" in r ? r.owner_exception : assert.fail(JSON.stringify(r));
	};
	const first = await cash();
	const shown = (await s.admin.query("select payload from event where type = 'owner.exception_opened' and payload ->> 'owner_exception' = $1", [first])).rows[0].payload.owner_capital;
	assert.deepEqual([shown.forecast, shown.commitment_cents, shown.loss_cents, shown.venture_committed_cents, shown.portfolio_committed_cents, shown.concentration, shown.purpose, shown.stop_condition], [forecast, 40_000, 10_000, 20_000, 20_000, "single_venture", use.purpose, use.stop_condition]);
	assert.deepEqual(await x.own.ownerCapital({ entity: x.e.entity, business: x.biz, by: roles.ceo as RoleId, use }), { ok: false, reason: "already_proposed" });
	assert.equal(await x.clear(first), "capital_decision_required", "a clear with no answer");
	assert.equal(await x.clear(first, { owner_capital: { outcome: "maybe" } }), "capital_decision_required");
	assert.equal(await x.clear(first, { owner_capital: { outcome: "declined", reason: " " } }), "capital_reason_required");
	assert.equal(await x.clear(first, { owner_capital: { outcome: "approved", reason: "x".repeat(501) } }), "capital_reason_required");
	assert.equal(await x.clear(first, { owner_capital: { outcome: "declined", reason: "wait for March" } }), "cleared");
	assert.deepEqual(await x.ceilings(), [{ limit: 20_000, used: 0 }]);
	const answer = (await s.admin.query("select payload from event where type = 'owner.exception_cleared' and payload ->> 'owner_exception' = $1", [first])).rows[0].payload.owner_capital;
	assert.deepEqual(answer, { outcome: "declined", reason: "wait for March" });
	// Any other item takes no such answer.
	const other = newId("owner_exception");
	await s.admin.query("insert into owner_exception (id, business, deadline, act) values ($1, $2, now() + interval '7 days', 'Fixture')", [other, x.biz]);
	assert.equal(await x.clear(other, { owner_capital: { outcome: "approved" } }), "not_owner_capital");
	// $400 is twice the pilot envelope, which only the owner may pass.
	const second = await cash();
	await setState(x.biz, "watch");
	assert.equal(await x.clear(second, { owner_capital: { outcome: "approved" } }), "not_current");
	await setState(x.biz, "operating");
	assert.equal(await x.clear(second, { owner_capital: { outcome: "approved" } }), "cleared");
	assert.deepEqual(await x.ceilings(), [{ limit: 60_000, used: 0 }]);
	// The option is spent, so the CEO asks the owner for it no more.
	assert.deepEqual(await x.own.ownerCapital({ entity: x.e.entity, business: x.biz, by: roles.ceo as RoleId, use }), { ok: false, reason: "tranche_released" });
	// One the CEO released while the owner's item waited pays out no second time.
	await s.admin.query("update ceiling set used_cents = 60_000 where business = $1", [x.biz]);
	await option(x.biz, 5_000, -1_000, x.e);
	const third = await cash();
	assert.equal(await x.approve(await x.asked(5_000)), "approved");
	assert.equal(await x.clear(third, { owner_capital: { outcome: "approved" } }), "tranche_released");
	assert.deepEqual([(await s.admin.query("select cleared_at from owner_exception where id = $1", [third])).rows[0].cleared_at, await x.ceilings()], [null, [{ limit: 65_000, used: 60_000 }]]);
});

test("L164: a venture whose market test has not passed gets no second tranche, from the CEO or the owner", async () => {
	const x = await company();
	await tranche(x.biz, 20_000);
	const cash = () => x.own.ownerCapital({ entity: x.e.entity, business: x.biz, by: roles.ceo as RoleId, use });
	await option(x.biz, 5_000, -1_000, x.e);
	// Two asks from before the venture had a test to pass.
	const waiting = await x.asked(5_000);
	const owed = await cash();
	const item = "owner_exception" in owed ? owed.owner_exception : assert.fail(JSON.stringify(owed));
	const t = await marketTest(s, { entity: x.e.entity, business: x.biz, owner: roles.owner as RoleId });
	for (const failed of [false, true]) {
		if (failed) await t.grade(false);
		assert.equal(await x.clear(item, { owner_capital: { outcome: "approved" } }), "test_not_passed");
		assert.equal(await x.approve(waiting), "test_not_passed");
	}
	assert.deepEqual(await x.ceilings(), [{ limit: 20_000, used: 0 }]);
	// Neither can be asked for afresh.
	await x.reject(waiting);
	assert.equal(await x.clear(item, { owner_capital: { outcome: "declined", reason: "its test failed" } }), "cleared");
	assert.deepEqual(await x.ask(5_000), { ok: false, reason: "test_not_passed" });
	assert.deepEqual(await cash(), { ok: false, reason: "test_not_passed" });
	// One whose test passed goes on as before.
	const y = await company();
	await tranche(y.biz, 10_000);
	await option(y.biz, 5_000, -1_000, y.e);
	await (await marketTest(s, { entity: y.e.entity, business: y.biz, owner: roles.owner as RoleId })).grade(true);
	assert.equal(await y.approve(await y.asked(5_000)), "approved");
	assert.deepEqual(await y.ceilings(), [{ limit: 15_000, used: 0 }]);
});
