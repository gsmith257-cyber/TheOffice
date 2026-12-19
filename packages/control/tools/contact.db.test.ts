// G-23's contact change through the agent tools, against Postgres: Compliance requests it, the GM's approval records
// the new address pending, its confirmation body goes to the old address, and only a POST through the confirm route
// confirms it. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/contact.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { confirmLink, recordContact } from "../../connectors/sendgrid/contact.ts";
import { digestOf } from "../../core/authority/digest.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { authority } from "../authority/authority.ts";
import { fund, type Scratch, scratch, vectors, type World } from "../treasury/fixture.ts";
import { openTreasury, treasury } from "../treasury/treasury.ts";
import { contactChange } from "./contact.ts";
import { toolServer } from "./server.ts";
import { TOOL_NAMES } from "./tools.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const LINK_KEY = randomBytes(32);
const CONFIRM = "https://mail.example.test/confirm";
const OLD = "pat@customer.example.com";
const NEW = "pat.new@customer.example.org";
const LATER = new Date(Date.now() + 7 * 86_400_000).toISOString() as Instant;
const now = () => new Date().toISOString() as Instant;
const TITLES: RoleTitle[] = ["ceo", "gm", "worker", "compliance"];

let s: Scratch;
let entity: LegalEntityId;
let business: BusinessId;
const role = {} as Record<RoleTitle, RoleId>;
const runs = {} as Record<RoleTitle, { run: string; key: string }>;
let a: ReturnType<typeof authority>;
let route: ReturnType<typeof contactChange>;
let server: ReturnType<typeof toolServer>;
before(async () => {
	s = await scratch("contact");
	entity = newId("legal_entity") as LegalEntityId;
	business = newId("business") as BusinessId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	const tty = newId("task_type");
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	for (const t of TITLES) {
		role[t] = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "gm" || t === "worker" ? business : null, t]);
		const [task, run, key] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex")];
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, role[t]]);
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, task, role[t], entity, createHash("sha256").update(key).digest("hex"), TOOL_NAMES]);
		runs[t] = { run, key };
	}
	await openTreasury(s.control, entity);
	await fund({ entity, t: treasury(s.control, entity) } as World, 2_000_000, now());
	a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	for (const t of TITLES) for (const k of ["spend", "data", "scope"]) assert.equal((await a.delegate(signDocument({ role: role[t], kind: k, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey))).ok, true);
	route = contactChange({ pool: s.control, authority: a, linkKey: LINK_KEY });
	server = toolServer({ pool: s.control, authority: a, now });
	// The business sends new messages through its live SendGrid connector.
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'sendgrid', 'live')", [newId("connector"), business]);
});
after(async () => {
	await s.drop();
});

const call = (t: RoleTitle, tool: string, input: unknown) => server.call({ ...runs[t], tool, input });
const change = (customer: string, address: string) => ({ kind: "customer.change_contact", entity, business, customer, address, expires_at: LATER });
const ok = (r: { ok: boolean }) => (r.ok ? (r as { ok: true; result: Record<string, unknown> }).result : assert.fail(`refused: ${JSON.stringify(r)}`));
const contacts = async (customer: string) => (await s.admin.query("select address, state from customer_contact where business = $1 and customer = $2 order by recorded_at, seq", [business, customer])).rows.map((r) => `${r.address} ${r.state}`);
const approve = (request: unknown) => call("gm", "decide", { request, decision: { outcome: "approved", expires_at: LATER } });
const sha256 = (x: string) => createHash("sha256").update(x).digest("hex");
// The confirmed contact row a change's link goes to, as L47 binds it: its seq and its address's SHA-256.
const confirmedRow = async (customer: string, address: string) => ({ contact: (await s.admin.query("select seq::text as seq from customer_contact where business = $1 and customer = $2 and address = $3 and state = 'confirmed'", [business, customer, address])).rows[0].seq, sha256: sha256(address) });
// The requested address's contact_request row, as L53 binds it: its seq and its address's SHA-256.
const requests = async (customer: string) => (await s.admin.query("select seq::text as seq, address from contact_request where business = $1 and customer = $2 order by seq", [business, customer])).rows;
const requestedRow = async (customer: string, address: string) => ({ seq: (await requests(customer)).find((r) => r.address === address)?.seq, sha256: sha256(address) });

test("G-23: Compliance requests a contact change, the GM's approval records it pending, its link goes to the old address, and only a POST through the confirm route confirms it", async () => {
	await recordContact(s.control, { business, customer: "cus_a", address: OLD, at: now() });
	const asked = ok(await call("compliance", "request_action", { draft: change("cus_a", NEW) }));
	assert.deepEqual(asked.approvers, ["gm"]);
	// The action holds no address (L53). The digest covers the new address and the old one the link goes to, each bound
	// by its row and its SHA-256: the contact_request row the draft wrote, and the confirmed contact (L47).
	const q = (await s.admin.query("select digest, action from action_request where id = $1", [asked.request])).rows[0];
	assert.equal(JSON.stringify(q.action).includes("@"), false);
	assert.deepEqual(q.action.requested, await requestedRow("cus_a", NEW));
	assert.deepEqual(q.action.previous, await confirmedRow("cus_a", OLD));
	assert.equal(q.digest, digestOf(q.action));
	assert.notEqual(digestOf({ ...q.action, requested: { ...q.action.requested, sha256: sha256("pat.other@customer.example.org") } }), q.digest);
	assert.deepEqual(await contacts("cus_a"), [`${OLD} confirmed`], "nothing changes before the approval");
	// The approval records the requested address pending, and its answer to the GM's run names no address.
	const decided = ok(await approve(asked.request));
	assert.equal(JSON.stringify(decided).includes("@"), false);
	const pending = (decided.applied as { contact: { state: string; confirmation_sha256: string } }).contact;
	assert.equal(pending.state, "pending");
	assert.deepEqual(await contacts("cus_a"), [`${OLD} confirmed`, `${NEW} pending`]);
	// The confirmation body is the one mail the customer gets, and it goes to the old address.
	const mail = ok(await call("compliance", "request_action", { draft: { kind: "mail.send", entity, business, to: { customer: "cus_a" }, data: ["customer_personal"], expires_at: LATER } }));
	const sent = (await s.admin.query("select action from action_request where id = $1", [mail.request])).rows[0].action;
	assert.deepEqual([JSON.stringify(sent).includes("@"), sent.contact, sent.recipient_sha256, sent.body_sha256], [false, (await s.admin.query("select seq::text as seq from customer_contact where business = $1 and customer = 'cus_a' and address = $2", [business, OLD])).rows[0].seq, createHash("sha256").update(OLD).digest("hex"), pending.confirmation_sha256]);
	// Opening the link shows the form and changes nothing; posting it confirms the new address.
	const url = new URL(confirmLink(CONFIRM, LINK_KEY, { business, customer: "cus_a", sha256: pending.confirmation_sha256 })).pathname;
	assert.equal(route.path, "/confirm");
	assert.equal((await route.handle({ method: "GET", url }, now())).status, 200);
	assert.deepEqual(await contacts("cus_a"), [`${OLD} confirmed`, `${NEW} pending`]);
	assert.equal((await route.handle({ method: "POST", url }, now())).status, 200);
	assert.deepEqual(await contacts("cus_a"), [`${OLD} confirmed`, `${NEW} confirmed`]);
});

test("G-23: a link for an earlier change confirms nothing through the confirm route", async () => {
	await recordContact(s.control, { business, customer: "cus_b", address: OLD, at: now() });
	const links: string[] = [];
	for (const address of [NEW, "pat.newer@customer.example.org"]) {
		const asked = ok(await call("compliance", "request_action", { draft: change("cus_b", address) }));
		// Each change's link goes to the latest confirmed contact, never to a pending one.
		assert.deepEqual((await s.admin.query("select action -> 'previous' as p from action_request where id = $1", [asked.request])).rows[0].p, await confirmedRow("cus_b", OLD));
		const { contact } = ok(await approve(asked.request)).applied as { contact: { confirmation_sha256: string } };
		links.push(new URL(confirmLink(CONFIRM, LINK_KEY, { business, customer: "cus_b", sha256: contact.confirmation_sha256 })).pathname);
	}
	assert.equal((await route.handle({ method: "POST", url: links[0]! }, now())).status, 409);
	assert.deepEqual(await contacts("cus_b"), [`${OLD} confirmed`, `${NEW} pending`, "pat.newer@customer.example.org pending"]);
	assert.equal((await route.handle({ method: "POST", url: links[1]! }, now())).status, 200);
});

test("G-23: only Compliance requests a contact change, for a customer on file and an address that changes something", async () => {
	await recordContact(s.control, { business, customer: "cus_c", address: OLD, at: now() });
	for (const t of ["worker", "gm", "ceo"] as const) assert.equal(((await call(t, "request_action", { draft: change("cus_c", NEW) })) as { refused?: string }).refused, "not_requester", t);
	assert.equal(((await call("compliance", "request_action", { draft: change("cus_nobody", NEW) })) as { refused: string }).refused, "unknown_customer");
	assert.equal(((await call("compliance", "request_action", { draft: change("cus_c", OLD) })) as { refused: string }).refused, "no_change");
	assert.equal(((await call("compliance", "request_action", { draft: change("cus_c", "Pat@Customer.example.org") })) as { refused: string }).refused, "invalid_draft");
	assert.equal(((await call("compliance", "request_action", { draft: { kind: "mail.send", entity, business, to: { customer: "cus_c" }, data: ["customer_personal"], expires_at: LATER } })) as { refused: string }).refused, "bad_input");
	assert.equal((await s.admin.query("select count(*)::int as n from action_request where action ->> 'customer' = 'cus_c'")).rows[0].n, 0);
	assert.deepEqual(await requests("cus_c"), [], "a refused draft writes no contact_request row");
});

test("L53: an approval applies its own contact_request row, and nothing when that row is missing or holds another address", async () => {
	await recordContact(s.control, { business, customer: "cus_e", address: OLD, at: now() });
	const state = async (request: unknown) => (await s.admin.query("select q.state, (select count(*)::int from decision d where d.action_request = q.id) as decisions from action_request q where q.id = $1", [request])).rows[0];
	const row = async (request: unknown) => (await s.admin.query("select action -> 'requested' ->> 'seq' as seq from action_request where id = $1", [request])).rows[0].seq;
	// Two requests wait at once, and the first one's approval records its own address, not the later request's.
	const first = ok(await call("compliance", "request_action", { draft: change("cus_e", NEW) }));
	const edited = ok(await call("compliance", "request_action", { draft: change("cus_e", "pat.newer@customer.example.org") }));
	ok(await approve(first.request));
	assert.deepEqual(await contacts("cus_e"), [`${OLD} confirmed`, `${NEW} pending`]);
	// The owner's role edits the row a request binds: its address no longer hashes to the approved one, so the decision
	// is undone.
	await s.admin.query("update contact_request set address = 'pat.other@customer.example.org' where seq = $1", [await row(edited.request)]);
	assert.equal(((await approve(edited.request)) as { refused?: string }).refused, "digest_mismatch");
	assert.deepEqual(await state(edited.request), { state: "pending_approval", decisions: 0 });
	// A row that is gone is refused too.
	const gone = ok(await call("compliance", "request_action", { draft: change("cus_e", "pat.third@customer.example.org") }));
	await s.admin.query("delete from contact_request where seq = $1", [await row(gone.request)]);
	assert.equal(((await approve(gone.request)) as { refused?: string }).refused, "not_filed");
	assert.deepEqual(await state(gone.request), { state: "pending_approval", decisions: 0 });
	assert.deepEqual(await contacts("cus_e"), [`${OLD} confirmed`, `${NEW} pending`]);
});

// L58: the contact_request row is written in the transaction that records its request, so a submit that does not
// record leaves no row that no request binds.
const complianceTask = async () => (await s.admin.query("select task from agent_run where id = $1", [runs.compliance.run])).rows[0].task;

test("L58: a submit refused after its draft resolved leaves no contact_request row", async () => {
	await recordContact(s.control, { business, customer: "cus_f", address: OLD, at: now() });
	const ready = await a.prepare({ requester: role.compliance, task: await complianceTask(), draft: change("cus_f", NEW), at: now() });
	if (!ready.ok) assert.fail(ready.reason);
	assert.deepEqual(await requests("cus_f"), [], "resolving the draft writes no row");
	// Before the request is recorded the customer's latest contact becomes the requested address, so the submit is
	// refused in the transaction that would record it, and writes nothing.
	await recordContact(s.control, { business, customer: "cus_f", address: NEW, at: now() });
	assert.deepEqual(await ready.value(), { ok: false, reason: "no_change" });
	assert.deepEqual(await requests("cus_f"), []);
	assert.equal((await s.admin.query("select count(*)::int as n from action_request where action ->> 'customer' = 'cus_f'")).rows[0].n, 0);
});

test("L58: a failure between the contact_request row and its request leaves no row, though the caller commits", async () => {
	await recordContact(s.control, { business, customer: "cus_g", address: OLD, at: now() });
	const ready = await a.prepare({ requester: role.compliance, task: await complianceTask(), draft: change("cus_g", NEW), at: now() });
	if (!ready.ok) assert.fail(ready.reason);
	// The caller's transaction, as a tool call's: the request's insert fails after the row was written.
	const client = await s.control.connect();
	try {
		await client.query("begin");
		const crashing = { query: (text: string, values?: unknown[]) => (text.startsWith("insert into action_request") ? Promise.reject(new Error("the process failed before the request")) : client.query(text, values)) };
		await assert.rejects(ready.value(crashing as never), /failed before the request/);
		await client.query("commit");
	} finally {
		client.release();
	}
	assert.deepEqual(await requests("cus_g"), []);
	// The same draft submitted again records its request and its one row.
	ok(await call("compliance", "request_action", { draft: change("cus_g", NEW) }));
	assert.deepEqual((await requests("cus_g")).map((r) => r.address), [NEW]);
});

test("G-23: a contact change's approval does not land without its apply, and a rejection records nothing", async () => {
	await recordContact(s.control, { business, customer: "cus_d", address: OLD, at: now() });
	const bare = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	const task = (await s.admin.query("select task from agent_run where id = $1", [runs.compliance.run])).rows[0].task;
	const submitted = await bare.submit({ requester: role.compliance, task, draft: change("cus_d", NEW), at: now() });
	if (!submitted.ok) assert.fail(submitted.reason);
	const { request } = submitted.value;
	assert.deepEqual(await bare.decide({ request, approver: role.gm, outcome: { outcome: "approved", expires_at: LATER }, at: now() }), { ok: false, reason: "apply_missing" });
	ok(await call("gm", "decide", { request, decision: { outcome: "rejected", reason: "the customer did not ask" } }));
	assert.deepEqual(await contacts("cus_d"), [`${OLD} confirmed`]);
});
