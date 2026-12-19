// B1 (G-43) launch tests through submit, against Postgres: the venture's GM names, for each area it tested, the event
// on the log that shows it, and control writes the area's launch_test row with launch.tested only when every named
// event shows its area. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/launch.db.test.ts
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { close, type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { toolServer } from "./server.ts";

const now = () => new Date().toISOString() as Instant;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const POLICY = "(select id from policy_version where entity = $2 order by version desc limit 1)";
const customer = newId("customer");

let s: Scratch;
let executor: pg.Pool;
let entity: LegalEntityId;
const biz = { b: "" as BusinessId, o: "" as BusinessId };
const role = { gm: "" as RoleId, worker: "" as RoleId };
const con = { b: "", o: "" };
const type = { gm: "", inbound: "" };
let server: ReturnType<typeof toolServer>;
// The fixture's events, named by what each shows.
const ev = {} as Record<"sale" | "foreign" | "stray" | "later" | "refund" | "otherRefund" | "mail" | "otherMail" | "accepted" | "rejected", string>;

// A task of the business, of a type.
const task = async (business: BusinessId, t: string) => {
	const id = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [id, business, t, role.gm]);
	return id;
};
// A sale stored at a connector for a business, posted by control with journal.posted, as the ledger's postOne posts it.
async function sale(connector: string, business: BusinessId, charge: string, occurred: string) {
	const id = `evt_${randomBytes(8).toString("hex")}`;
	await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at, customer) values ($1, $2, $3, $4, 'charge.succeeded', $5, 2900, $6, $7)", [connector, id, entity, business, charge, occurred, customer]);
	const event = newId("event");
	await s.control.query(`select append_event($1, 'journal.posted', $2, null, ${POLICY}, $3)`, [event, entity, { entry: newId("journal_entry"), memo: `stripe sale: ${charge}`, processor_event: `${connector}/${id}` }]);
	return event;
}
// An action request of the business, executed by the executor.
async function executed(action: Record<string, unknown>) {
	const [request, event] = [newId("action_request"), newId("event")];
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'succeeded')", [request, await task(biz.b, type.inbound), role.gm, "0".repeat(64), { entity, business: biz.b, expires_at: now(), ...action }]);
	await executor.query(`select append_event($1, 'action.executed', $2, $3, ${POLICY}, $4)`, [event, entity, biz.b, { action_request: request, capability: "cap_fixture", receipt: newId("receipt"), trigger: "effect" }]);
	return event;
}
// A mail.inbound task of the business, judged.
async function judged(accepted: boolean) {
	const [t, event] = [await task(biz.b, type.inbound), newId("event")];
	await s.control.query(`select append_event($1, 'task.judged', $2, $3, ${POLICY}, $4)`, [event, entity, biz.b, { task: t, task_type: "mail.inbound", via: "person", accepted, by: role.gm }]);
	return event;
}

before(async () => {
	s = await scratch("toollaunch");
	const u = new URL(s.url);
	u.username = "office_executor";
	executor = new pg.Pool({ connectionString: u.toString(), max: 1 });
	entity = newId("legal_entity") as LegalEntityId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	for (const k of ["b", "o"] as const) {
		biz[k] = newId("business") as BusinessId;
		con[k] = newId("connector");
		await s.admin.query("insert into business (id, entity, name) values ($1, $2, $3)", [biz[k], entity, `Fixture ${k}`]);
		await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [con[k], biz[k]]);
	}
	role.gm = newId("role") as RoleId;
	role.worker = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'gm'), ($3, $2, 'worker')", [role.gm, biz.b, role.worker]);
	for (const [k, name] of [["gm", "gm.daily_review"], ["inbound", "mail.inbound"]] as const) {
		type[k] = newId("task_type");
		await s.admin.query("insert into task_type values ($1, $2, 'manual')", [type[k], name]);
	}
	ev.sale = await sale(con.b, biz.b, "ch_LaunchSale1", "2026-12-01T10:00:00Z");
	ev.foreign = await sale(con.o, biz.o, "ch_LaunchForeign1", "2026-12-01T10:00:00Z");
	ev.stray = await sale(con.o, biz.b, "ch_LaunchStray1", "2026-12-01T10:00:00Z");
	ev.later = await sale(con.b, biz.b, "ch_LaunchLater1", new Date(Date.now() + 86_400_000).toISOString());
	ev.refund = await executed({ kind: "refund", charge: "ch_LaunchSale1", amount_cents: 2900 });
	ev.otherRefund = await executed({ kind: "refund", charge: "ch_LaunchOther1", amount_cents: 2900 });
	ev.mail = await executed({ kind: "mail.send", to: { customer }, body_sha256: sha256("Thanks"), data: ["business_internal"] });
	ev.otherMail = await executed({ kind: "mail.send", to: { customer: newId("customer") }, body_sha256: sha256("Thanks"), data: ["business_internal"] });
	ev.accepted = await judged(true);
	ev.rejected = await judged(false);
	server = toolServer({ pool: s.control, authority: null, now });
});
after(async () => {
	await close(executor);
	await s.drop();
});

// A live run of a GM task, as `as`, granted submit.
async function submit(record: Record<string, unknown>, as: RoleId = role.gm) {
	const [run, key] = [newId("agent_run"), randomBytes(16).toString("hex")];
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{submit}')", [run, await task(biz.b, type.gm), as, entity, sha256(key)]);
	return server.call({ run, key, tool: "submit", input: { record: { kind: "launch.tests", ...record } } });
}
// The launch_tests view, read by a live run of a GM task as `as`, granted query.
async function view(as: RoleId = role.gm) {
	const [run, key] = [newId("agent_run"), randomBytes(16).toString("hex")];
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{query}')", [run, await task(biz.b, type.gm), as, entity, sha256(key)]);
	return server.call({ run, key, tool: "query", input: { view: "launch_tests" } });
}
const sorted = (v: { tested: unknown; sale: unknown; candidates: Record<string, string[]> }) => ({ ...v, candidates: Object.fromEntries(Object.entries(v.candidates).map(([k, ids]) => [k, [...ids].sort()])) });
const refusal = (r: { ok: boolean; refused?: string; message?: string }) => (r.ok ? assert.fail(`not refused: ${JSON.stringify(r)}`) : { refused: r.refused, message: r.message ?? "" });
const tests = async () => (await s.admin.query("select area, evidence, recorded_by from launch_test where business = $1 order by area collate \"C\"", [biz.b])).rows.map((r) => [r.area, r.evidence, r.recorded_by]);
const tested = async () => (await s.admin.query("select payload from event where type = 'launch.tested' and business = $1 order by seq", [biz.b])).rows.map((r) => r.payload);

test("B1: launch.tests refuses every area whose named event does not show it, records none of the record's areas, and comes only from the venture's GM", async () => {
	const r = refusal(await submit({ checkout: ev.sale, refund: ev.otherRefund, fulfillment: ev.otherMail, support: ev.rejected }));
	assert.equal(r.refused, "unproven");
	assert.deepEqual(
		[...r.message.matchAll(/(checkout|refund|fulfillment|support): evt_/g)].map((m) => m[1]),
		["refund", "fulfillment", "support"],
		"each failing area is named, and the checkout that holds is not",
	);
	assert.deepEqual(await tests(), [], "one failing area records none of the record's areas");
	// A sale of another business, or one at another business's connector, is no checkout of this venture.
	for (const checkout of [ev.foreign, ev.stray]) assert.match(refusal(await submit({ checkout })).message, /^control refused the launch tests: checkout: /);
	// A mail sent before the charge it fulfills fulfills nothing.
	assert.match(refusal(await submit({ checkout: ev.later, fulfillment: ev.mail })).message, /: fulfillment: evt_\S+ is not an executed mail.send to the checkout test's customer after its charge$/);
	// Refund and fulfillment are of the checkout test's sale, so without one on file they wait for it.
	assert.match(refusal(await submit({ refund: ev.refund })).message, /refund: evt_\S+ has no checkout test's sale/);
	assert.equal(refusal(await submit({ checkout: ev.sale }, role.worker)).refused, "not_gm");
	for (const bad of [{}, { checkout: "evt_x" }, { checkout: ev.sale, launch: ev.sale }, { checkout: [ev.sale] }]) assert.equal(refusal(await submit(bad)).refused, "bad_input", JSON.stringify(bad));
	assert.deepEqual(await tests(), []);
	assert.deepEqual(await tested(), []);
});

test("L24: the GM's launch_tests view lists, for each area not on file, exactly the events launch.tests accepts against the earliest sale, and answers only the venture's GM", async () => {
	const r = await view();
	assert.equal(r.ok, true, JSON.stringify(r));
	const v = (r as { result: { tested: unknown; sale: unknown; candidates: Record<string, string[]> } }).result;
	// The sales at another business's connector and of another business are no candidates, nor is any refund, mail or
	// judgment that does not pair with the earliest sale.
	assert.deepEqual(sorted(v), { tested: [], sale: ev.sale, candidates: { checkout: [ev.sale, ev.later].sort(), refund: [ev.refund], fulfillment: [ev.mail], support: [ev.accepted] } });
	assert.equal(refusal(await view(role.worker)).refused, "not_gm");
	assert.deepEqual(await tests(), [], "the view writes nothing");
});

test("B1: the GM's launch.tests records each area once its event shows it, with launch.tested, and an area keeps its first event", async () => {
	const answer = await submit({ checkout: ev.sale });
	assert.deepEqual(answer, { ok: true, result: { tested: [{ area: "checkout", evidence: ev.sale }] } });
	// The refund and the fulfillment are of the checkout test's sale on file.
	assert.equal((await submit({ refund: ev.refund, fulfillment: ev.mail })).ok, true);
	assert.deepEqual(await submit({ support: ev.accepted, checkout: ev.later }), {
		ok: true,
		result: { tested: ["checkout", "fulfillment", "refund", "support"].map((area) => ({ area, evidence: area === "checkout" ? ev.sale : area === "refund" ? ev.refund : area === "fulfillment" ? ev.mail : ev.accepted })) },
	});
	assert.deepEqual(await tests(), [
		["checkout", ev.sale, role.gm],
		["fulfillment", ev.mail, role.gm],
		["refund", ev.refund, role.gm],
		["support", ev.accepted, role.gm],
	]);
	assert.deepEqual(await tested(), [
		{ area: "checkout", evidence: ev.sale },
		{ area: "refund", evidence: ev.refund },
		{ area: "fulfillment", evidence: ev.mail },
		{ area: "support", evidence: ev.accepted },
	]);
});

test("L24: once every area is on file, the view pairs with the checkout on file and lists no candidate", async () => {
	const r = await view();
	assert.deepEqual(r, {
		ok: true,
		result: {
			tested: (await tests()).map(([area, evidence]) => ({ area, evidence })),
			sale: ev.sale,
			candidates: { checkout: [], refund: [], fulfillment: [], support: [] },
		},
	});
});
