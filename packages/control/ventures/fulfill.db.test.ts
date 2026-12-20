// L66 fulfillment: control opens one venture.fulfill_order task per recorded sale of a digital offer, for the sale's
// customer and order, and none for a refunded sale, a physical or service offer, a sale that names no offer, or a sale
// at another business's connector. L69: it opens as soon as the executor has recorded the verified charge.succeeded,
// before any posting, and a delivery the executor cannot verify is never recorded. A rerun opens no second task. The
// task's mail.send binds the customer's contact row (L47): its input and its draft hold the customer's id, never an
// address.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { FakeStripe } from "../../connectors/processor/fake.ts";
import { type Receiver, receive } from "../../connectors/processor/receive.ts";
import { type BusinessId, type ConnectorId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { loadTaskTypes, REPO } from "../tasks/load.ts";
import { taskControl } from "../tasks/tasks.ts";
import { type Scratch, scratch } from "../treasury/fixture.ts";
import { FULFILL_TASK, openFulfillment } from "./fulfill.ts";

const operating = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8"));
const at = () => new Date().toISOString() as Instant;
const ADDRESS = "buyer@example.com";

let s: Scratch;
let executor: pg.Pool;
let entity: LegalEntityId;
let business: BusinessId;
let other: BusinessId;
let gm: RoleId;
let connector: string;
let tc: ReturnType<typeof taskControl>;
before(async () => {
	s = await scratch("fulfill");
	const u = new URL(s.url);
	u.username = "office_executor";
	executor = new pg.Pool({ connectionString: u.toString(), max: 1 });
	entity = newId("legal_entity") as LegalEntityId;
	[business, other] = [newId("business") as BusinessId, newId("business") as BusinessId];
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, operating]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Pilot'), ($3, $2, 'Other')", [business, entity, other]);
	gm = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'gm'), ($3, $4, 'gm')", [gm, business, newId("role"), other]);
	connector = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector, business]);
	for (const [kind, digest] of [["digital", DIGITAL], ["physical", PHYSICAL], ["service", SERVICE]])
		await s.admin.query("insert into offer (business, digest, kind, name, price_cents, refund_window_days, delivery_days, terms, registered_at) values ($1, $2, $3, $4, 2900, 14, 0, '{}', now())", [business, digest, kind, `${kind} offer`]);
	tc = taskControl({
		pool: s.control,
		registry: loadTaskTypes(),
		policy: operating.loop.ladder,
		briefingCap: operating.loop.briefing_max_tokens,
		review: async () => assert.fail("no review here"),
		tz: "UTC",
		caps: { tasks_per_role_per_day: Number.MAX_SAFE_INTEGER, open_tasks_per_role: Number.MAX_SAFE_INTEGER },
	});
	await tc.sync();
});
after(async () => {
	await executor.end();
	await s.drop();
});

const DIGITAL = "d".repeat(64);
const PHYSICAL = "e".repeat(64);
const SERVICE = "f".repeat(64);
// A charge.succeeded of the business at its connector, for an offer and an order, as the executor records it.
async function sale(o: { offer: string | null; order: string; customer: string; at?: string }) {
	const id = `evt_${o.order.replace(/[^A-Za-z0-9]/g, "")}`;
	const charge = `ch_${o.order.replace(/[^A-Za-z0-9]/g, "")}`;
	await s.admin.query(
		"insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at, customer, offer, order_ref) values ($1, $2, $3, $4, 'charge.succeeded', $5, 2900, now() - interval '1 hour', $6, $7, $8)",
		[o.at ?? connector, id, entity, business, charge, o.customer, o.offer, o.order],
	);
	return { id, charge };
}
const open = async () => (await openFulfillment(s.control, tc, entity, at())).opened;
const fulfilling = async () =>
	(await s.admin.query(`select t.business, t.owner_role as owner, t.input from task t join task_type y on y.id = t.task_type where y.name = $1 order by t.input ->> 'order'`, [FULFILL_TASK])).rows as { business: string; owner: string; input: { business: string; customer: string; order: string } }[];

test("L66: one venture.fulfill_order per recorded sale of a digital offer, for its GM, its customer and its order, and a rerun opens no second", async () => {
	const customer = newId("customer");
	await sale({ offer: DIGITAL, order: "ord-a", customer });
	assert.equal(await open(), 1);
	assert.equal(await open(), 0, "a rerun opens nothing");
	assert.deepEqual(await fulfilling(), [{ business, owner: gm, input: { business, customer, order: "ord-a" } }]);
	// Its input names the customer by id: the request it makes binds the customer's contact row, never an address.
	assert.ok(!JSON.stringify(await fulfilling()).includes("@"));
	// A second posted sale of the same order opens nothing more; a sale of another order opens its own task.
	await sale({ offer: DIGITAL, order: "ord-b", customer });
	assert.equal(await open(), 1);
	assert.deepEqual((await fulfilling()).map((t) => t.input.order), ["ord-a", "ord-b"]);
});

test("L66: a refunded sale, a physical or service offer, a sale that names no offer and a sale at another business's connector open nothing", async () => {
	const before = (await fulfilling()).length;
	const refunded = await sale({ offer: DIGITAL, order: "ord-refunded", customer: newId("customer") });
	await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, $2, $3, $4, 'charge.refunded', $5, 2900, now())", [connector, `${refunded.id}r`, entity, business, refunded.charge]);
	// The venture's own refund executed before the processor's refund event arrived.
	const early = await sale({ offer: DIGITAL, order: "ord-refund-executed", customer: newId("customer") });
	const request = newId("action_request");
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) select $1, t.id, $2, $3, $4, 'succeeded' from task t where t.business = $5 order by t.id limit 1", [request, gm, "0".repeat(64), { kind: "refund", entity, business, charge: early.charge, amount_cents: 2900, expires_at: at() }, business]);
	await executor.query("select append_event($1, 'action.executed', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [newId("event"), entity, business, { action_request: request, capability: "cap_fixture", receipt: newId("receipt"), trigger: "effect" }]);
	await sale({ offer: PHYSICAL, order: "ord-physical", customer: newId("customer") });
	await sale({ offer: SERVICE, order: "ord-service", customer: newId("customer") });
	await sale({ offer: null, order: "ord-no-offer", customer: newId("customer") });
	const foreign = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [foreign, other]);
	await sale({ offer: DIGITAL, order: "ord-foreign", customer: newId("customer"), at: foreign });
	assert.equal(await open(), 0);
	assert.equal((await fulfilling()).length, before);
	assert.ok(!JSON.stringify(await fulfilling()).includes(ADDRESS));
});

test("L69: the executor's verified charge.succeeded opens its venture.fulfill_order before any posting, and a delivery whose signature fails is never recorded and opens none", async () => {
	const secret = "whsec_fulfill_fixture";
	const receiver: Receiver = { pool: executor, connector: connector as ConnectorId, webhookSecret: secret, call: async () => assert.fail("a sale's delivery makes no call"), environment: "development", now: () => Math.floor(Date.now() / 1000) };
	const customer = newId("customer");
	const bought = { offer: DIGITAL, customer };
	const forged = new FakeStripe("whsec_not_the_endpoints", () => Date.now()).pay(2900, "US", "ord-verified", bought);
	assert.equal((await receive(receiver, forged.header, forged.body)).status, 400);
	assert.equal(await open(), 0, "an unverified delivery opens nothing");
	const paid = new FakeStripe(secret, () => Date.now()).pay(2900, "US", "ord-verified", bought);
	assert.equal((await receive(receiver, paid.header, paid.body)).stored, true);
	assert.equal(await open(), 1, "the recorded sale opens its task with no journal.posted");
	assert.equal((await s.admin.query("select count(*)::int as n from event where entity = $1 and type = 'journal.posted'", [entity])).rows[0].n, 0);
	assert.deepEqual((await fulfilling()).find((t) => t.input.order === "ord-verified")?.input, { business, customer, order: "ord-verified" });
});
