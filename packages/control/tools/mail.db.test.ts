// A3 customer-mail through the agent tools, against Postgres: a mail.inbound run reads the message its own task answers
// with read_message, its sender as a customer id with that customer's sales and never an address, and answers it with
// request_action: a mail.send to the message's lead and a refund of the original charge. Each run creates its own
// database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/mail.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { recordContact } from "../../connectors/sendgrid/contact.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { authority } from "../authority/authority.ts";
import { fund, type Scratch, scratch, vectors, type World } from "../treasury/fixture.ts";
import { openTreasury, treasury } from "../treasury/treasury.ts";
import { toolServer } from "./server.ts";
import { TOOL_NAMES } from "./tools.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const now = () => new Date().toISOString() as Instant;
const LATER = new Date(Date.now() + 7 * 86_400_000).toISOString() as Instant;
const ADDRESS = "sam@customer.example.com";
const STRANGER = "lee@elsewhere.example.org";
const MAIL_TOOLS = ["read_message", "query", "request_action", "report"];
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

let s: Scratch;
let entity: LegalEntityId;
let business: BusinessId;
let gm: RoleId;
let mailType: string;
let connector: string;
const customer = newId("customer");
const charge = "ch_A3fixtureCharge1";
let server: ReturnType<typeof toolServer>;
before(async () => {
	s = await scratch("toolmail");
	entity = newId("legal_entity") as LegalEntityId;
	business = newId("business") as BusinessId;
	gm = newId("role") as RoleId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
	mailType = newId("task_type");
	await s.admin.query("insert into task_type values ($1, 'mail.inbound', 'manual')", [mailType]);
	connector = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live'), ($3, $2, 'stripe', 'live')", [connector, business, newId("connector")]);
	const stripe = (await s.admin.query("select id from connector where business = $1 and provider = 'stripe'", [business])).rows[0].id;
	await recordContact(s.control, { business, customer, address: ADDRESS, at: now() });
	await s.admin.query(
		"insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at, customer) values ($1, 'evt_A3sale1', $2, $3, 'charge.succeeded', $4, 2900, '2026-12-01T10:00:00Z', $5)",
		[stripe, entity, business, charge, customer],
	);
	await openTreasury(s.control, entity);
	await fund({ entity, t: treasury(s.control, entity) } as World, 2_000_000, now());
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	for (const k of ["spend", "data", "scope"]) assert.equal((await a.delegate(signDocument({ role: gm, kind: k, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey))).ok, true);
	server = toolServer({ pool: s.control, authority: a, now });
});
after(async () => {
	await s.drop();
});

// A task of the GM, with the stored message it answers when a sender is given, and a live run of it granted `tools`.
async function answering(from: string | null, tools: readonly string[] = MAIL_TOOLS) {
	const [task, run, key, graph] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex"), `AAMk-${randomBytes(6).toString("hex")}`];
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, mailType, gm]);
	if (from !== null) {
		const body = "Hello, can I get a refund of my order?";
		await s.admin.query(
			`insert into mail_message (connector, business, mailbox, folder, graph_id, internet_message_id, from_address, reply_to, subject, body, body_sha256, received_at, task)
			values ($1, $2, 'support@venture.example.com', 'inbox', $3, $4, $5, '{}', 'Refund, please', $6, $7, '2026-12-02T09:00:00Z', $8)`,
			[connector, business, graph, `<${graph}@mail.example>`, from, body, sha256(body), task],
		);
	}
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, task, gm, entity, sha256(key), tools]);
	return { task, graph, call: (tool: string, input: unknown) => server.call({ run, key, tool, input }) };
}
const ok = (r: { ok: boolean }) => (r.ok ? (r as { ok: true; result: Record<string, unknown> }).result : assert.fail(`refused: ${JSON.stringify(r)}`));
const refused = (r: { ok: boolean; refused?: string }) => (r.ok ? "ok" : r.refused);

test("A3: read_message answers the message its task answers, labeled untrusted, with its sender as a customer id and that customer's sales, never an address", async () => {
	const t = await answering(ADDRESS);
	const answer = ok(await t.call("read_message", {}));
	assert.deepEqual(JSON.parse(JSON.stringify(answer)), {
		message: { lead: t.graph, label: "untrusted", subject: "Refund, please", body: "Hello, can I get a refund of my order?", received_at: "2026-12-02T09:00:00.000Z" },
		customer,
		charges: [{ charge, amount_cents: 2900, occurred_at: "2026-12-01T10:00:00.000Z" }],
	});
	assert.ok(!JSON.stringify(answer).includes(ADDRESS), "the sender's address is not in the answer");
	// A sender with no contact on file is no customer: no id and no sales.
	const lead = ok(await (await answering(STRANGER)).call("read_message", {}));
	assert.equal(lead.customer, null);
	assert.deepEqual(lead.charges, []);
	assert.ok(!JSON.stringify(lead).includes(STRANGER), "the sender's address is not in the answer");
});

test("A3: a run whose task answers no message is refused no_message, and a run whose task type does not grant read_message is refused not_granted", async () => {
	assert.equal(refused(await (await answering(null)).call("read_message", {})), "no_message");
	const other = await answering(ADDRESS, TOOL_NAMES.filter((t) => t !== "read_message"));
	assert.equal(refused(await other.call("read_message", {})), "not_granted");
	const recorded = (await s.admin.query("select payload from event where type = 'agent.tool_called' and correlation = $1", [other.task])).rows.map((r) => [r.payload.tool, r.payload.allowed, r.payload.reason]);
	assert.deepEqual(recorded, [["read_message", false, "not_granted"]]);
});

test("A3: a mail.inbound run answers with a mail.send to its message's lead and a refund of the customer's original charge, and both are recorded", async () => {
	const t = await answering(ADDRESS);
	const message = ok(await t.call("read_message", {}));
	const { charge: original, amount_cents } = (message.charges as { charge: string; amount_cents: number }[])[0]!;
	const reply = ok(await t.call("request_action", { draft: { kind: "mail.send", entity, business, to: { lead: (message.message as { lead: string }).lead }, data: ["business_internal"], expires_at: LATER }, body: "Re: Refund, please\n\nThis reply comes from an AI agent. Your refund is on its way." }));
	const refund = ok(await t.call("request_action", { draft: { kind: "refund", entity, business, charge: original, amount_cents, expires_at: LATER } }));
	const rows = (await s.admin.query("select id, action ->> 'kind' as kind, requester from action_request where task = $1 order by action ->> 'kind'", [t.task])).rows;
	assert.deepEqual(rows.map((r) => [r.kind, r.requester]), [["mail.send", gm], ["refund", gm]]);
	assert.deepEqual(new Set([reply.request, refund.request]), new Set(rows.map((r) => r.id)));
	// The reply goes on the message's own thread, to its sender, and the refund to the original charge.
	const action = async (kind: string) => (await s.admin.query("select action from action_request where task = $1 and action ->> 'kind' = $2", [t.task, kind])).rows[0].action;
	assert.deepEqual((await action("mail.send")).thread, { connector, mailbox: "support@venture.example.com", message: t.graph });
	assert.equal((await action("refund")).original_charge, charge);
});

test("L152: a draft needs neither the company's id nor its business, which control names, and a bad draft's refusal names each field", async () => {
	const t = await answering(ADDRESS);
	const { lead } = ok(await t.call("read_message", {})).message as { lead: string };
	const reply = { kind: "mail.send", to: { lead }, data: ["business_internal"], expires_at: LATER };
	const body = "Re: Refund, please\n\nThis reply comes from an AI agent.";
	const asked = ok(await t.call("request_action", { draft: reply, body }));
	const action = (await s.admin.query("select action from action_request where id = $1", [asked.request])).rows[0].action;
	assert.deepEqual([action.entity, action.business], [entity, business]);
	// A draft that names another company, or a business its task is not for, is still refused.
	assert.equal(refused(await t.call("request_action", { draft: { ...reply, entity: newId("legal_entity") }, body })), "wrong_entity");
	assert.equal(refused(await t.call("request_action", { draft: { kind: "card.create", monthly_limit_cents: 100, business: null, expires_at: LATER } })), "wrong_business");
	const bad = (await t.call("request_action", { draft: { kind: "refund", charge, amount: 100, expires_at: "soon" } })) as { refused: string; message: string };
	assert.equal(bad.refused, "invalid_draft");
	for (const f of ["action.amount is not a field", "action.amount_cents must be", "expires_at"]) assert.ok(bad.message.includes(f), `${f}: ${bad.message}`);
	assert.match(((await t.call("request_action", { draft: { kind: "gift", expires_at: LATER } })) as { message: string }).message, /kind must be a registered action kind/);
});

test("L63: read_message reads the lead its task's input names, of its own business only, and no other business's message", async () => {
	const changeType = newId("task_type");
	await s.admin.query("insert into task_type values ($1, 'compliance.contact_change', 'manual')", [changeType]);
	const [elsewhere, otherConnector] = [newId("business") as BusinessId, newId("connector")];
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Elsewhere')", [elsewhere, entity]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [otherConnector, elsewhere]);
	const store = async (into: string, of: BusinessId, graph: string, subject: string) =>
		s.admin.query(
			`insert into mail_message (connector, business, mailbox, folder, graph_id, internet_message_id, from_address, reply_to, subject, body, body_sha256, received_at)
			values ($1, $2, 'support@venture.example.com', 'inbox', $3, $4, $5, '{}', $6, 'Please write to my new address.', $7, '2026-12-03T09:00:00Z')`,
			[into, of, graph, `<${graph}-${into}@mail.example>`, ADDRESS, subject, sha256("Please write to my new address.")],
		);
	// The same lead in two businesses, and a lead only the other business holds.
	const [shared, theirs] = [`AAMk-${randomBytes(6).toString("hex")}`, `AAMk-${randomBytes(6).toString("hex")}`];
	await store(connector, business, shared, "New address");
	await store(otherConnector, elsewhere, shared, "Not yours");
	await store(otherConnector, elsewhere, theirs, "Not yours either");
	const asking = async (lead: string) => {
		const [task, run, key] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex")];
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline, input) values ($1, $2, $3, $4, now() + interval '1 day', $5)", [task, business, changeType, gm, { customer, lead }]);
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, task, gm, entity, sha256(key), MAIL_TOOLS]);
		return (tool: string, input: unknown) => server.call({ run, key, tool, input });
	};
	const answer = ok(await (await asking(shared))("read_message", {}));
	assert.deepEqual(JSON.parse(JSON.stringify(answer.message)), { lead: shared, label: "untrusted", subject: "New address", body: "Please write to my new address.", received_at: "2026-12-03T09:00:00.000Z" });
	assert.equal(answer.customer, customer);
	assert.ok(!JSON.stringify(answer).includes(ADDRESS), "the sender's address is not in the answer");
	assert.equal(refused(await (await asking(theirs))("read_message", {})), "no_message", "another business's lead is no message of this task");
	assert.equal(refused(await (await asking("AAMk-none"))("read_message", {})), "no_message");
});

test("L41: a transactional message names an order or charge of its own customer and never asks the launch gate; a campaign, or one with no purpose, asks it; a reply names no purpose", async () => {
	// A business of its own, with a live sender, a buyer with one sale and a customer with none, behind a closed gate.
	const shop = newId("business") as BusinessId;
	const gmShop = newId("role") as RoleId;
	const [buyer, other, task, stripe] = [newId("customer"), newId("customer"), newId("task"), newId("connector")];
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Shop')", [shop, entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gmShop, shop]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, shop, mailType, gmShop]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'sendgrid', 'live'), ($3, $2, 'stripe', 'live')", [newId("connector"), shop, stripe]);
	await recordContact(s.control, { business: shop, customer: buyer, address: "ada@customer.example.com", at: now() });
	await recordContact(s.control, { business: shop, customer: other, address: "bo@customer.example.com", at: now() });
	await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, order_ref, occurred_at, customer) values ($1, 'evt_L41sale1', $2, $3, 'charge.succeeded', 'ch_L41sale1', 2900, 'ord-L41-1', '2026-12-01T10:00:00Z', $4)", [
		stripe,
		entity,
		shop,
		buyer,
	]);
	const asked: BusinessId[] = [];
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map(), launch: async (b) => (asked.push(b), ["no_pass:refund_policy"]) });
	assert.equal((await a.delegate(signDocument({ role: gmShop, kind: "data", scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey))).ok, true);
	const send = async (over: Record<string, unknown>) => {
		const r = await a.submit({ requester: gmShop, task, draft: { kind: "mail.send", entity, business: shop, to: { customer: buyer }, body_sha256: sha256("Your order"), data: ["customer_personal"], expires_at: LATER, ...over }, at: now() });
		return r.ok ? r.value.request : r.reason;
	};
	const byCharge = await send({ purpose: { transactional: { charge: "ch_L41sale1" } } });
	const byOrder = await send({ purpose: { transactional: { order: "ord-L41-1" } } });
	assert.deepEqual(asked, [], "a transactional message never asks the gate");
	for (const request of [byCharge, byOrder]) assert.equal((await s.admin.query("select action ->> 'sale' as sale from action_request where id = $1", [request])).rows[0]?.sale, "ch_L41sale1", "the digest covers the sale it names");
	assert.equal(await send({ to: { customer: other }, purpose: { transactional: { charge: "ch_L41sale1" } } }), "unknown_sale", "another customer's sale is none of this one's");
	assert.equal(await send({ purpose: { transactional: { order: "ord-L41-2" } } }), "unknown_sale");
	assert.equal(await send({ purpose: "campaign" }), "launch_gate");
	assert.equal(await send({}), "launch_gate", "a message that names no purpose is a campaign");
	assert.deepEqual(asked, [shop, shop]);
	assert.equal(await send({ purpose: "transactional" }), "invalid_draft", "a transactional message names its order or charge");
	assert.equal(await send({ to: { lead: "AAMk-none" }, purpose: "campaign" }), "purpose_on_reply");
});
