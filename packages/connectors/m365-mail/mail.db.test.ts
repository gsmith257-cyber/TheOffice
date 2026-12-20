// The build plan's Result for PR-11 against Postgres and the fake Graph: mail to the shared mailbox opens a task, and
// an approved reply sends with the outbound footer through control and the executor. Also G-23, G-27 and G-50.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/connectors/m365-mail/mail.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "../../db/db-test.ts";
import pg from "pg";
import type { Action } from "../../core/authority/action.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BusinessId, type ConnectorId, type HoldId, type LegalEntityId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { authority } from "../../control/authority/authority.ts";
import { close, fund, hoursAfter, type Scratch, scratch, vectors, type World } from "../../control/treasury/fixture.ts";
import { openTreasury, treasury } from "../../control/treasury/treasury.ts";
import { type Adapter, type Call, type Clock, Disallowed, NoResponse, type Request, requestFor, type Transport } from "../../executor/connector.ts";
import { executor } from "../../executor/executor.ts";
import { virtualClock } from "../../executor/fake.ts";
import { FakeGraph, GraphError } from "./fake.ts";
import { deltaRound } from "./inbound.ts";
import { isolationReport } from "./isolation.ts";
import { KEY_PROPERTY, m365Mail, MANIFEST, sha256 } from "./mail.ts";
import { approvedBody, cursorOf, mailIdentity, openTasks, recordRound } from "./store.ts";
import { sendgrid } from "../sendgrid/sendgrid.ts";
import { unsubscribeEndpoint, unsubscribeLink } from "./unsubscribe.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");

let s: Scratch;
let execPool: pg.Pool;
before(async () => {
	s = await scratch("m365mail");
	const u = new URL(s.url);
	u.username = "office_executor";
	execPool = new pg.Pool({ connectionString: u.toString(), max: 4 });
});
after(async () => {
	await close(execPool);
	await s.drop();
});

const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 86_400_000).toISOString() as Instant;
const T1 = hoursAfter(T0, 1);
const WEEK = hoursAfter(T0, 24 * 7);
const A = "support@a.example.com";
const SENDER = "pat@sender.example.net";
const TOKEN_A = "fixture-token-a";
const BODY = "Thanks for writing. Your order ships tomorrow.";
const UNSUBSCRIBE = "https://mail.example.com/unsubscribe";
const UNSUBSCRIBE_KEY = Buffer.from("fixture unsubscribe key, never a real one");
const FOOTER = { disclosure: "This reply was written by an AI agent of Fixture Shop.", postal_address: "Fixture Shop, 1 Example Way, Springfield" };
const DEV = { environment: "development", account: { ...(MANIFEST.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } };
const TITLES: RoleTitle[] = ["owner", "ceo", "director", "gm", "worker", "controller", "compliance", "independent_reviewer"];
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);

// One entity, business A with a live mail connector, a role per title, and an owner-signed delegation for each agent
// approver. The fake tenant holds one message from SENDER, whose Reply-To points elsewhere.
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
	await fund({ entity, t: treasury(s.control, entity) } as World, 2_000_000, T0);
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	for (const x of TITLES) if (x !== "owner") for (const k of ["spend", "data", "scope"]) ok(await a.delegate(signDocument({ role: role[x], kind: k, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	const connector = newId("connector") as ConnectorId;
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [connector, business]);

	const fake = new FakeGraph(new Map([[TOKEN_A, [A]]]));
	fake.deliver(A, { id: `msg-${business}`, internetMessageId: "<1@sender.example.net>", from: SENDER, replyTo: "attacker@elsewhere.example.net", subject: "Where is my order?", body: "Hello, where is my order?", receivedDateTime: T0 });
	// The approved body, which control stores when the reply is submitted. A test deletes it to show recovery needs none.
	await s.control.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, $3) on conflict do nothing", [sha256(BODY), BODY, T0]);
	const adapter = m365Mail({ body: approvedBody(execPool), footer: () => FOOTER, unsubscribe: { base: UNSUBSCRIBE, key: UNSUBSCRIBE_KEY }, manifest: DEV });
	const send = (c: Call) => fake.send(requestFor(adapter.parsed, c, TOKEN_A));
	// These tests record no inbound call; mail.unit.test.ts checks that each call waits for its record (G-70).
	const io = { record: async () => {}, send };

	// The executor's inbound sync: one delta round, recorded with its cursor.
	async function sync(): Promise<number> {
		const round = await deltaRound(adapter.parsed, io, await cursorOf(execPool, connector, A, "inbox"), T0);
		return recordRound(execPool, { connector, business, messages: round.messages, cursor: round.cursor, at: T0 });
	}

	const draft = (over: Record<string, unknown> = {}) => ({ kind: "mail.send", entity, business, to: { lead: `msg-${business}` }, body_sha256: sha256(BODY), data: ["business_internal"], expires_at: WEEK, ...over });

	// A reply approved by the routed approver, with its capability issued at T1.
	async function approved(over: Record<string, unknown> = {}) {
		const sub = ok(await a.submit({ requester: role.worker, task, draft: draft(over), at: T1 }));
		const title = (sub.approvers[0] ?? "gm") as RoleTitle;
		ok(await a.decide({ request: sub.request, approver: role[title], outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
		ok(await a.reserve({ request: sub.request, at: T1 }));
		return { request: sub.request, cap: ok(await a.issue({ request: sub.request, at: T1 })) };
	}

	async function start(transport: Transport = fake, over: { clock?: Clock; adapter?: Adapter } = {}) {
		const ex = executor({
			pool: execPool,
			entity,
			environment: "development",
			controlKey: signing.publicKey,
			adapters: new Map([["m365-mail", over.adapter ?? adapter]]),
			vault: async (_c, ref) => ({ ref, environment: "development", secret: TOKEN_A }),
			transport,
			clock: over.clock ?? virtualClock(new Date(Date.parse(T1) + 1000).toISOString()),
			lookupEveryMs: 60_000,
		});
		const loaded = await ex.load();
		assert.deepEqual(loaded.refused, []);
		return ex;
	}

	return { entity, business, role, connector, a, fake, adapter, send, io, sync, draft, approved, start };
}

test("Result: mail to the business's shared mailbox opens a task, and an approved reply sends with the outbound footer", async () => {
	const w = await world();
	assert.equal(await w.sync(), 1);
	assert.equal(await w.sync(), 0, "the next round starts from the stored cursor");
	// A round that failed before its cursor was stored is repeated in full, and adds nothing.
	const again = await deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: null }, T0);
	assert.equal(await recordRound(execPool, { connector: w.connector, business: w.business, messages: again.messages, cursor: again.cursor, at: T0 }), 0);
	const tasks = await openTasks(s.control, w.entity);
	assert.equal(tasks.length, 1);
	assert.deepEqual(await openTasks(s.control, w.entity), [], "one task per message");
	// The connector opens its tasks without control's open(), so migration 0027's default gives customer mail P0 (14).
	const t = (await s.admin.query("select t.business, r.name, ty.name as type, t.priority from task t join role r on r.id = t.owner_role join task_type ty on ty.id = t.task_type where t.id = $1", [tasks[0]])).rows[0];
	assert.deepEqual(t, { business: w.business, name: "gm", type: "mail.inbound", priority: "P0" });
	assert.equal((await s.admin.query("select count(*)::int as n from event where type = 'task.created' and payload ->> 'task' = $1", [tasks[0]])).rows[0].n, 1);

	const { request, cap } = await w.approved();
	// L47 (G-25): the stored action holds no address. It binds the lead's message and the sender's SHA-256, never the
	// Reply-To the sender chose, and the executor reads the sender from that message at send time.
	const action = (await s.admin.query("select action from action_request where id = $1", [request])).rows[0].action;
	assert.equal(JSON.stringify(action).includes(SENDER), false, "no customer address in the stored action");
	assert.deepEqual([action.thread, action.contact, action.recipient_sha256], [{ connector: w.connector, mailbox: A, message: `msg-${w.business}` }, null, sha256(SENDER)]);
	const ex = await w.start();
	const out = ok(await ex.execute(cap));
	assert.equal(out.state, "succeeded");
	assert.equal(w.fake.sent.length, 1);
	const [sent] = w.fake.sent;
	assert.deepEqual(sent?.to, [SENDER]);
	assert.ok(sent?.content.startsWith(FOOTER.disclosure) && sent.content.includes(BODY) && sent.content.includes(FOOTER.postal_address) && sent.content.includes(unsubscribeLink(UNSUBSCRIBE, UNSUBSCRIBE_KEY, { business: w.business, address: SENDER })));
	// One receipt per call: the draft, its update, the send that Graph accepted with no body, and the lookup that found
	// the Sent Items copy by its key.
	assert.deepEqual(await receipts(request), [
		["message.createReply", "prepared", null],
		["draft.update", "prepared", null],
		["draft.send", "accepted", "result_unknown"],
		["sent.lookup", "effect", "effect_found"],
	]);
	assert.equal(await calledBeforeEach(request), true);
});

test("Unit: a reply to a recipient outside the data-flow table is refused before the provider call", async () => {
	const w = await world();
	await w.sync();
	assert.equal(reason(await w.a.submit({ requester: w.role.worker, task: (await s.admin.query("select id from task where business = $1 limit 1", [w.business])).rows[0].id, draft: w.draft({ data: ["business_internal", "customer_personal"] }), at: T1 })), "data_flow");
	assert.equal(w.fake.calls.filter((c) => c.method === "POST").length, 0);
});

// What each receipt of a request records, in order: the operation, the answer and the lifecycle trigger.
async function receipts(request: string): Promise<[string, string, string | null][]> {
	return (await s.admin.query("select result from receipt where action_request = $1 order by xmin::text::bigint", [request])).rows.map((r) => [r.result.operation, r.result.answer, r.result.trigger]);
}

// Every receipt that names a call names that call's provider.called event, which the executor commits before the call.
async function calledBeforeEach(request: string): Promise<boolean> {
	const r = (await s.admin.query("select count(*)::int as n, count(e.id)::int as called from receipt r left join event e on e.id = r.result ->> 'call' and e.type = 'provider.called' where r.action_request = $1 and r.result ->> 'call' is not null", [request])).rows[0];
	return r.n > 0 && r.n === r.called;
}

test("G-16: a reply whose send answer was lost is found in Sent Items by its key exactly once, and never resent", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	w.fake.loseAnswerOf = "send";
	const out = ok(await (await w.start()).execute(cap));
	assert.equal(out.state, "succeeded");
	assert.equal(w.fake.sent.length, 1);
	assert.deepEqual(
		w.fake.calls.map((c) => c.method),
		["GET", "POST", "PATCH", "POST", "GET"],
		"one delta page, the three calls of the reply, and one lookup",
	);
	assert.deepEqual((await receipts(request)).at(-1), ["sent.lookup", "effect", "effect_found"]);
	assert.equal((await s.admin.query("select count(*)::int as n from event where type = 'action.executed' and payload ->> 'action_request' = $1 and payload ->> 'trigger' = 'effect_found'", [request])).rows[0].n, 1);
	assert.equal((await s.admin.query("select count(*)::int as n from event where type = 'provider.called' and payload ->> 'action_request' = $1", [request])).rows[0].n, 4, "one provider.called per call, each committed before it");
});

test("G-16: a reply that reaches Sent Items late is found by a later lookup within the landing bound, never read as unsent", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	w.fake.landAfterLookups = 2;
	assert.equal(ok(await (await w.start()).execute(cap)).state, "succeeded");
	assert.equal(w.fake.sent.length, 1);
	assert.deepEqual((await receipts(request)).slice(2), [
		["draft.send", "accepted", "result_unknown"],
		["sent.lookup", "no_effect", null],
		["sent.lookup", "no_effect", null],
		["sent.lookup", "effect", "effect_found"],
	]);
});

test("G-16: a reply whose draft answer was lost sends nothing, and the lookup confirms it after the landing bound", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	w.fake.loseAnswerOf = "createReply";
	const out = ok(await (await w.start()).execute(cap));
	assert.equal(out.state, "failed");
	assert.equal(w.fake.sent.length, 0);
	assert.equal(w.fake.calls.filter((c) => c.method === "POST").length, 1, "the createReply is never resent and the draft never sent");
	// createReply's v1.0 page documents no body that could stamp the key, so the draft a lost answer leaves carries none.
	// Graph addressed it to the original's Reply-To, and discard, which deletes only keyed drafts, leaves it unsent.
	assert.deepEqual([...w.fake.drafts.values()].map((d) => [d.props, d.to]), [[{}, ["attacker@elsewhere.example.net"]]]);
	assert.equal(w.fake.calls.filter((c) => c.method === "DELETE").length, 0, "no draft without the key is ever deleted");
	assert.deepEqual((await receipts(request)).at(-1), ["sent.lookup", "no_effect", "no_effect_found"]);
});

test("recovery after a crash mid-reply resolves it by lookup, even when the approved body has gone since", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	class Crash extends Error {}
	const crashing: Transport = {
		async send(r: Request) {
			await w.fake.send(r);
			throw new Crash("the executor process died");
		},
	};
	await assert.rejects((await w.start(crashing)).execute(cap), Crash);
	await s.admin.query("delete from mail_body where sha256 = $1", [sha256(BODY)]);
	const outcomes = await (await w.start()).recover();
	assert.deepEqual(outcomes.map((o) => o.outcome.state), ["failed"]);
	assert.equal(w.fake.sent.length, 0, "the draft is never sent");
	assert.deepEqual((await receipts(request))[0], ["mail.send", "no_response", "result_unknown"]);
	assert.deepEqual((await receipts(request)).at(-1), ["sent.lookup", "no_effect", "no_effect_found"]);
});

test("a draft Graph answers with another recipient, or an owner stop placed during the reply, keeps the send from leaving", async () => {
	const w = await world();
	await w.sync();
	const extra = await w.approved();
	w.fake.keepCc = "attacker@elsewhere.example.net";
	assert.equal(ok(await (await w.start()).execute(extra.cap)).state, "failed");
	assert.equal(w.fake.sent.length, 0);
	assert.deepEqual((await receipts(extra.request)).at(-1), ["draft.update", "prepared", "no_effect_confirmed"]);

	const halted = await w.approved();
	let stop: string | null = null;
	const stopAfterDraft: Transport = {
		async send(r: Request) {
			const answer = await w.fake.send(r);
			if (r.path.endsWith("/createReply")) stop = ok(await w.a.stop({ scope: { scope: "portfolio" }, owner: w.role.owner, at: T1 }));
			return answer;
		},
	};
	try {
		assert.equal(ok(await (await w.start(stopAfterDraft)).execute(halted.cap)).state, "failed");
	} finally {
		if (stop) ok(await w.a.releaseHold({ hold: stop as HoldId, by: w.role.owner, at: T1 }));
	}
	assert.equal(w.fake.sent.length, 0);
	assert.deepEqual(await receipts(halted.request), [
		["message.createReply", "prepared", null],
		["draft.update", "not_sent", "no_effect_confirmed"],
	]);
});

test("a reply that ends without its effect deletes the drafts that carry its key, and never a person's draft", async () => {
	const w = await world();
	await w.sync();
	// A person's own reply draft, and a draft that carries another capability's key, stay whatever happens.
	const person = { mailbox: A, id: "person-draft", inReplyTo: `msg-${w.business}`, to: [SENDER], cc: [], bcc: [], content: "A person's reply", props: {} };
	w.fake.drafts.set(person.id, person);
	w.fake.drafts.set("other-key", { ...person, id: "other-key", props: { [KEY_PROPERTY]: "another-capability-key" } });
	const kept = ["other-key", "person-draft"];
	// Each cleanup call leaves only after its own provider.called row is committed (G-70).
	const calledRows = async (op: string): Promise<number> => (await s.admin.query("select count(*)::int as n from event where type = 'provider.called' and payload ->> 'operation' = $1", [op])).rows[0].n;
	const before = { "drafts.lookup": await calledRows("drafts.lookup"), "draft.delete": await calledRows("draft.delete") };
	const left = { "drafts.lookup": 0, "draft.delete": 0 };
	const unrecorded: string[] = [];
	const checked: Transport = {
		send: async (r) => {
			const op = r.method === "DELETE" ? "draft.delete" : r.method === "GET" && r.path.endsWith("/mailFolders/drafts/messages") ? "drafts.lookup" : null;
			if (op && (await calledRows(op)) - before[op] < ++left[op]) unrecorded.push(op);
			return w.fake.send(r);
		},
	};

	const refused = await w.approved();
	// A draft that carries this reply's key under an id the executor never saw goes too, by the key alone.
	w.fake.drafts.set("stray-keyed", { ...person, id: "stray-keyed", props: { [KEY_PROPERTY]: refused.cap.payload.idempotency_key } });
	w.fake.keepCc = "attacker@elsewhere.example.net";
	assert.equal(ok(await (await w.start(checked)).execute(refused.cap)).state, "failed");
	assert.deepEqual([...w.fake.drafts.keys()].sort(), kept, "a draft Graph answered with another recipient is deleted");

	const lost = await w.approved();
	w.fake.loseAnswerOf = "update";
	assert.equal(ok(await (await w.start(checked)).execute(lost.cap)).state, "failed");
	assert.deepEqual([...w.fake.drafts.keys()].sort(), kept, "a draft whose update answer was lost is deleted once the lookup confirms no send");
	assert.equal(w.fake.sent.length, 0);
	for (const { request } of [refused, lost]) {
		const ops = (await receipts(request)).map((r) => r[0]);
		assert.deepEqual([ops.includes("drafts.lookup"), ops.includes("draft.delete")], [true, true], request);
	}
	assert.deepEqual([unrecorded, left["drafts.lookup"] > 0 && left["draft.delete"] > 0], [[], true]);
});

// The reply's draft before its key was stamped: refused updates, a process that died once createReply was recorded,
// and an update answer lost on a tenant that dropped the stamp. The executor holds the draft's id in each, so it
// deletes that draft by its id, and only that one.
test("a reply that ends unsent deletes the draft whose id createReply answered, by that id, and never a person's draft", async () => {
	const w = await world();
	await w.sync();
	const person = { mailbox: A, id: "person-draft", inReplyTo: `msg-${w.business}`, to: [SENDER], cc: [], bcc: [], content: "A person's reply", props: {} };
	w.fake.drafts.set(person.id, person);
	class Crash extends Error {}
	const diesBeforeUpdate: Transport = {
		async send(r: Request) {
			if (r.method === "PATCH") throw new Crash("the executor process died before the update left");
			return w.fake.send(r);
		},
	};
	for (const [label, prepare, transport] of [
		["an update refused with 503", () => (w.fake.refuseUpdate = new GraphError(503, "serviceUnavailable")), undefined],
		["an update refused with 400", () => (w.fake.refuseUpdate = new GraphError(400, "ErrorInvalidRecipients")), undefined],
		["a crash once createReply was recorded", () => null, diesBeforeUpdate],
		["an update answer lost on a tenant that dropped the stamp", () => ((w.fake.loseAnswerOf = "update"), (w.fake.dropUpdateProps = true)), undefined],
	] as const) {
		const { request, cap } = await w.approved();
		const deletes = w.fake.calls.filter((c) => c.method === "DELETE").length;
		prepare();
		const run = (await w.start(transport)).execute(cap);
		if (!label.startsWith("a crash")) {
			assert.equal(ok(await run).state, "failed", label);
			assert.deepEqual(await (await w.start()).recover(), [], `${label}: execute itself wrote the final receipt`);
		} else {
			await assert.rejects(run, label);
			assert.deepEqual((await (await w.start()).recover()).map((o) => o.outcome.state), ["failed"], label);
		}
		const made = (await s.admin.query("select result ->> 'made' as id from receipt where action_request = $1 and result ->> 'operation' = 'message.createReply'", [request])).rows[0]?.id;
		assert.match(made ?? "", /^createReply-/, `${label}: the createReply receipt names the draft`);
		assert.deepEqual([...w.fake.drafts.keys()], ["person-draft"], `${label}: the draft is deleted and the person's kept`);
		const gone = w.fake.calls.filter((c) => c.method === "DELETE").slice(deletes);
		assert.deepEqual(gone.map((c) => c.path.split("/").at(-1)), [made], `${label}: one delete, by the draft's id`);
		assert.equal((await s.admin.query("select count(*)::int as n from receipt where action_request = $1 and result ? 'residue'", [request])).rows[0].n, 0, label);
	}
	// The adapter refuses the update once createReply answered, before that answer is recorded: the approved body has
	// gone. The executor still holds the draft's id, and deletes the draft by it.
	const { request, cap } = await w.approved();
	const goneAfterDraft: Transport = {
		async send(r: Request) {
			const answer = await w.fake.send(r);
			if (r.path.endsWith("/createReply")) await s.admin.query("delete from mail_body where sha256 = $1", [sha256(BODY)]);
			return answer;
		},
	};
	assert.equal(ok(await (await w.start(goneAfterDraft)).execute(cap)).state, "failed");
	assert.deepEqual([...w.fake.drafts.keys()], ["person-draft"], "the draft whose update was refused is deleted by its id");
	assert.equal((await s.admin.query("select count(*)::int as n from receipt where action_request = $1 and result ? 'residue'", [request])).rows[0].n, 0);
	assert.equal(w.fake.sent.length, 0);
});

// A draft whose createReply answer never reached the executor carries no key and no recorded id. Nothing searches for
// it: the final receipt names it, and control opens a task for a person to delete it.
test("a draft whose id the executor never learned is left alone, and a task tells a person", async () => {
	const w = await world();
	await w.sync();
	assert.equal((await openTasks(s.control, w.entity)).length, 1, "the inbound message's task");
	const person = { mailbox: A, id: "person-draft", inReplyTo: `msg-${w.business}`, to: [SENDER], cc: [], bcc: [], content: "A person's reply", props: {} };
	w.fake.drafts.set(person.id, person);
	class Crash extends Error {}
	const diesAfterCreateReply: Transport = {
		async send(r: Request) {
			const answer = await w.fake.send(r);
			if (r.path.endsWith("/createReply")) throw new Crash("the executor process died before it recorded the draft");
			return answer;
		},
	};
	for (const [label, crash] of [
		["a lost createReply answer", false],
		["a crash before createReply was recorded", true],
	] as const) {
		const { request, cap } = await w.approved();
		if (crash) {
			await assert.rejects((await w.start(diesAfterCreateReply)).execute(cap), Crash);
			assert.deepEqual((await (await w.start()).recover()).map((o) => o.outcome.state), ["failed"], label);
		} else {
			w.fake.loseAnswerOf = "createReply";
			assert.equal(ok(await (await w.start()).execute(cap)).state, "failed", label);
		}
		assert.equal(w.fake.calls.filter((c) => c.method === "DELETE").length, 0, `${label}: no draft is deleted`);
		const final = (await s.admin.query("select id, result -> 'residue' as residue from receipt where action_request = $1 and result ->> 'trigger' = 'no_effect_found'", [request])).rows;
		assert.deepEqual(
			final.map((r) => r.residue),
			[{ left: [], unnamed: 1 }],
			`${label}: the final receipt says one draft may be left`,
		);
		const tasks = await openTasks(s.control, w.entity);
		assert.equal(tasks.length, 1, `${label}: one task`);
		assert.deepEqual(await openTasks(s.control, w.entity), [], `${label}: once`);
		const t = (await s.admin.query("select r.name, ty.name as type, t.priority from task t join role r on r.id = t.owner_role join task_type ty on ty.id = t.task_type where t.id = $1", [tasks[0]])).rows[0];
		assert.deepEqual(t, { name: "gm", type: "mail.draft_left", priority: "P1" }, label);
		const ev = (await s.admin.query("select payload from event where type = 'task.created' and payload ->> 'task' = $1", [tasks[0]])).rows[0]?.payload;
		assert.equal(ev?.receipt, final[0]?.id, `${label}: the task names the receipt`);
	}
	assert.equal(w.fake.drafts.has("person-draft"), true);
	assert.equal(w.fake.sent.length, 0);
});

// The mail.draft_left tasks control opens for a business's final receipts.
async function draftTasks(w: { entity: LegalEntityId; business: BusinessId }): Promise<number> {
	await openTasks(s.control, w.entity);
	return (await s.admin.query("select count(*)::int as n from task t join task_type ty on ty.id = t.task_type where t.business = $1 and ty.name = 'mail.draft_left'", [w.business])).rows[0].n;
}
const residues = async (request: string) => (await s.admin.query("select result -> 'residue' as residue from receipt where action_request = $1 and result ? 'residue'", [request])).rows.map((r) => r.residue);
const PERSON = (business: BusinessId) => ({ mailbox: A, id: "person-draft", inReplyTo: `msg-${business}`, to: [SENDER], cc: [], bcc: [], content: "A person's reply", props: {} });

test("a capability that expires before createReply leaves sends nothing, cleanup included, and opens no task", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	const expiry = Date.parse(cap.payload.expires_at);
	// The signature check and the claim read the clock first; the send check after them sees the capability expired.
	let reads = 0;
	const clock = { now: () => (++reads <= 2 ? Date.parse(T1) + 1000 : expiry + 1000), sleep: async () => {} };
	const calls = w.fake.calls.length;
	assert.equal(ok(await (await w.start(w.fake, { clock })).execute(cap)).state, "failed");
	assert.deepEqual(w.fake.calls.slice(calls), [], "no call leaves, not even a lookup");
	assert.deepEqual((await receipts(request)).map((r) => r.slice(0, 2)), [["message.createReply", "not_sent"]]);
	assert.deepEqual([await residues(request), await draftTasks(w)], [[], 0]);
});

test("a createReply that Graph refuses with a 4xx made no draft: the reply fails in execute with no task", async () => {
	const w = await world();
	await w.sync();
	w.fake.drafts.set("person-draft", PERSON(w.business));
	const { request, cap } = await w.approved();
	const refuses: Transport = { send: async (r) => (r.path.endsWith("/createReply") ? Promise.reject(new GraphError(400, "ErrorInvalidRequest")) : w.fake.send(r)) };
	assert.equal(ok(await (await w.start(refuses)).execute(cap)).state, "failed");
	assert.deepEqual([...w.fake.drafts.keys()], ["person-draft"]);
	assert.deepEqual([await residues(request), await draftTasks(w)], [[], 0]);
	assert.deepEqual(await (await w.start()).recover(), []);
});

test("a send whose answer was lost and that never landed: one delete, the keyed and the by-id merged, and only createReply's receipt names the draft", async () => {
	const w = await world();
	await w.sync();
	w.fake.drafts.set("person-draft", PERSON(w.business));
	const { request, cap } = await w.approved();
	const lose: Transport = { send: async (r) => (r.method === "POST" && r.path.endsWith("/send") ? Promise.reject(new NoResponse()) : w.fake.send(r)) };
	const deletes = w.fake.calls.filter((c) => c.method === "DELETE").length;
	assert.equal(ok(await (await w.start(lose)).execute(cap)).state, "failed");
	assert.equal(w.fake.calls.filter((c) => c.method === "DELETE").length - deletes, 1, "one delete");
	assert.deepEqual([...w.fake.drafts.keys()], ["person-draft"]);
	const made = (await s.admin.query("select result ->> 'operation' as op from receipt where action_request = $1 and result ? 'made'", [request])).rows.map((r) => r.op);
	assert.deepEqual(made, ["message.createReply"]);
	assert.equal(await draftTasks(w), 0);
});

test("a send Graph answers with a 5xx is looked up by its key like a lost answer, and found when it went out", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	const late: Transport = {
		async send(r: Request) {
			const answer = await w.fake.send(r);
			if (r.method === "POST" && r.path.endsWith("/send")) throw new GraphError(503, "serviceUnavailable");
			return answer;
		},
	};
	assert.equal(ok(await (await w.start(late)).execute(cap)).state, "succeeded");
	assert.equal(w.fake.sent.length, 1);
	const send = (await s.admin.query("select result from receipt where action_request = $1 and result ->> 'operation' = 'draft.send'", [request])).rows[0]?.result;
	assert.deepEqual([send?.answer, send?.status, send?.trigger], ["refused", 503, "result_unknown"]);
});

test("a createReply answer that names no draft id leaves an unnamed draft, and a task tells a person", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	const noId: Transport = {
		async send(r: Request) {
			const answer = await w.fake.send(r);
			return r.path.endsWith("/createReply") ? { ...(answer as object), id: undefined } : answer;
		},
	};
	assert.equal(ok(await (await w.start(noId)).execute(cap)).state, "failed");
	assert.deepEqual(await residues(request), [{ left: [], unnamed: 1 }]);
	assert.equal(await draftTasks(w), 1);
});

test("a cleanup delete that Graph refuses is named on the final receipt as left, and a task tells a person", async () => {
	const w = await world();
	await w.sync();
	w.fake.drafts.set("person-draft", PERSON(w.business));
	const { request, cap } = await w.approved();
	// The approved body goes once createReply answered, so the adapter refuses the update; then every delete is refused.
	const both: Transport = {
		async send(r: Request) {
			if (r.method === "DELETE") throw new GraphError(503, "serviceUnavailable");
			const answer = await w.fake.send(r);
			if (r.path.endsWith("/createReply")) await s.admin.query("delete from mail_body where sha256 = $1", [sha256(BODY)]);
			return answer;
		},
	};
	try {
		assert.equal(ok(await (await w.start(both)).execute(cap)).state, "failed");
	} finally {
		await s.control.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, $3) on conflict do nothing", [sha256(BODY), BODY, T0]);
	}
	const [residue] = await residues(request);
	assert.deepEqual([residue?.unnamed, residue?.left.map((c: Call) => c.operation)], [0, ["draft.delete"]]);
	assert.equal(await draftTasks(w), 1);
});

test("a cleanup lookup that Graph refuses is named on the final receipt as left, and a task tells a person about the keyed draft it could not find", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	// A draft that carries this reply's key under an id the executor never saw: only the lookup can find it.
	w.fake.drafts.set("stray-keyed", { ...PERSON(w.business), id: "stray-keyed", props: { [KEY_PROPERTY]: cap.payload.idempotency_key } });
	w.fake.keepCc = "attacker@elsewhere.example.net";
	const refusesLookup: Transport = {
		send: async (r) => (r.method === "GET" && r.path.endsWith("/mailFolders/drafts/messages") ? Promise.reject(new GraphError(403, "accessDenied")) : w.fake.send(r)),
	};
	assert.equal(ok(await (await w.start(refusesLookup)).execute(cap)).state, "failed");
	assert.deepEqual([...w.fake.drafts.keys()], ["stray-keyed"]);
	const [residue] = await residues(request);
	assert.deepEqual([residue?.unnamed, residue?.left.map((c: Call) => c.operation)], [0, ["drafts.lookup"]]);
	assert.equal(await draftTasks(w), 1);
});

test("a crash after a cleanup delete landed leaves no task: the next recovery finds the draft gone", async () => {
	const w = await world();
	await w.sync();
	w.fake.drafts.set("person-draft", PERSON(w.business));
	const { request, cap } = await w.approved();
	class Crash extends Error {}
	// The process dies once the update left and Graph answered it, then again once the delete by id landed.
	const diesAfterUpdate: Transport = { send: async (r) => { const a = await w.fake.send(r); if (r.method === "PATCH") throw new Crash("died after the update"); return a; } };
	const diesAfterDelete: Transport = { send: async (r) => { const a = await w.fake.send(r); if (r.method === "DELETE") throw new Crash("died after the delete"); return a; } };
	await assert.rejects((await w.start(diesAfterUpdate)).execute(cap), Crash);
	// recover() finishes every other capability first, then reports each that threw in one AggregateError.
	await assert.rejects((await w.start(diesAfterDelete)).recover(), (e: unknown) => e instanceof AggregateError && e.errors.length === 1 && e.errors[0].cause instanceof Crash);
	assert.deepEqual([...w.fake.drafts.keys()], ["person-draft"]);
	assert.deepEqual((await (await w.start()).recover()).map((o) => o.outcome.state), ["failed"]);
	assert.deepEqual([await residues(request), await draftTasks(w)], [[], 0]);
});

test("the call that makes an item must be the write's first: an adapter that names a later one is refused where the residue is counted", async () => {
	const w = await world();
	await w.sync();
	const { cap } = await w.approved();
	const discard = w.adapter.discard as NonNullable<Adapter["discard"]>;
	const later: Adapter = { ...w.adapter, discard: { ...discard, made: { ...(discard.made as NonNullable<typeof discard.made>), operation: "draft.update" } } };
	w.fake.refuseUpdate = new GraphError(400, "ErrorInvalidRecipients");
	await assert.rejects((await w.start(w.fake, { adapter: later })).execute(cap), /must be the write's first call/);
});

test("the approved body comes from mail_body, which control writes and the executor reads", async () => {
	const w = await world();
	await w.sync();
	const body = "Another approved body, from the store.";
	await s.control.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, $3)", [sha256(body), body, T1]);
	assert.equal(ok(await (await w.start()).execute((await w.approved({ body_sha256: sha256(body) })).cap)).state, "succeeded");
	assert.match(w.fake.sent[0]?.content ?? "", /Another approved body, from the store\./);
	await assert.rejects(execPool.query("insert into mail_body (sha256, body, recorded_at) values ($1, 'x', $2)", [sha256("x"), T1]), /permission denied/);
});

// B2: control records a business's sender and disclosure in mail_identity and its entity's postal address in
// entity_postal_address. The executor reads them only through the mail_footer view.
const IDENTITY = { email: "hello@shop.example.com", name: "Fixture Shop" };
async function identity(w: { business: BusinessId; role: Record<RoleTitle, RoleId> }, disclosure: string, at: Instant, email = IDENTITY.email) {
	await s.control.query("insert into mail_identity (business, sender_email, sender_name, disclosure, set_at, set_by) values ($1, $2, $3, $4, $5, $6)", [w.business, email, IDENTITY.name, disclosure, at, w.role.director]);
}
async function postal(w: { entity: LegalEntityId; role: Record<RoleTitle, RoleId> }, address: string, at: Instant) {
	await s.control.query("insert into entity_postal_address (entity, postal_address, recorded_at, recorded_by) values ($1, $2, $3, $4)", [w.entity, address, at, w.role.director]);
}

test("B2: a reply's footer is its business's disclosure and its entity's latest postal address from mail_footer, and with no sender or no address on file the reply is refused before the provider call", async () => {
	const w = await world();
	await w.sync();
	const adapter = m365Mail({ body: approvedBody(execPool), footer: mailIdentity(execPool).footer, unsubscribe: { base: UNSUBSCRIBE, key: UNSUBSCRIBE_KEY }, manifest: DEV });
	const posts = () => w.fake.calls.filter((c) => c.method === "POST").length;
	const refused = async (why: string) => {
		const { request, cap } = await w.approved();
		assert.equal(reason(await (await w.start(w.fake, { adapter })).execute(cap)), "disallowed", why);
		assert.equal((await s.admin.query("select count(*)::int as n from event where type = 'provider.called' and payload ->> 'action_request' = $1", [request])).rows[0].n, 0, why);
		assert.equal(posts(), 0, why);
	};
	await refused("no sender on file");
	await identity(w, "An older disclosure.", T0);
	await identity(w, FOOTER.disclosure, T1);
	await refused("no postal address on file");
	await postal(w, "Fixture Shop, 9 Former Road, Springfield", T0);
	await postal(w, FOOTER.postal_address, T1);
	assert.equal(ok(await (await w.start(w.fake, { adapter })).execute((await w.approved()).cap)).state, "succeeded");
	const content = w.fake.sent[0]?.content ?? "";
	assert.ok(content.startsWith(FOOTER.disclosure) && content.includes(FOOTER.postal_address), content);
	assert.ok(!content.includes("Former Road") && !content.includes("An older disclosure"), "the latest row of each holds");
	// The executor reads the view and nothing under it.
	await assert.rejects(execPool.query("select * from mail_identity"), /permission denied/);
	await assert.rejects(execPool.query("select * from entity_postal_address"), /permission denied/);
	await assert.rejects(execPool.query("insert into mail_identity (business, sender_email, sender_name, disclosure, set_at, set_by) values ($1, 'x@shop.example.com', 'X', 'X', $2, $3)", [w.business, T1, w.role.director]), /permission denied/);
});

test("B2: a SendGrid send's sender and footer come from mail_footer, its check reads the latest sender, and with none on file no call is built", async () => {
	const w = await world();
	const body = "Your order shipped\n\nIt arrives on Friday.";
	const { footer, sender } = mailIdentity(execPool);
	const sg = sendgrid({ body: (h) => (h === sha256(body) ? body : null), footer, sender, unsubscribe: { base: UNSUBSCRIBE, key: UNSUBSCRIBE_KEY }, confirm: "https://mail.example.com/confirm", manifest: DEV });
	const action = { kind: "mail.send", entity: w.entity, business: w.business, to: { customer: "cus_1" }, body_sha256: sha256(body), data: ["customer_personal"], expires_at: WEEK, recipient_sha256: sha256(SENDER), in_pattern: true, thread: null, contact: "1", address: SENDER } as unknown as Action;
	// Another business's sender and address are not this one's.
	const other = await world();
	await identity(other, "Another business's disclosure.", T0, "hello@other.example.com");
	await postal(other, "Other Shop, 2 Example Way, Springfield", T0);
	await assert.rejects(async () => sg.write(action, "key_1"), /no sender address on file/);
	await identity(w, FOOTER.disclosure, T0);
	await assert.rejects(async () => sg.write(action, "key_1"), /no footer on file/);
	await postal(w, FOOTER.postal_address, T0);
	const r = requestFor(sg.parsed, await sg.write(action, "key_1"), "fixture-sendgrid-key");
	const b = r.body as Record<string, any>;
	assert.deepEqual(b.from, IDENTITY);
	assert.ok(b.content[0].value.startsWith(FOOTER.disclosure) && b.content[0].value.includes(FOOTER.postal_address));
	assert.equal(await sg.check?.(r, action), undefined);
	// A later sender on file: the check reads it, so the send built for the earlier one may not leave.
	await identity(w, FOOTER.disclosure, T1, "orders@shop.example.com");
	await assert.rejects(Promise.resolve(sg.check?.(r, action)), (e: unknown) => e instanceof Disallowed && /not from the business's sender/.test(e.message));
});

test("G-50: a recipient who unsubscribed after the approval is refused before the provider call", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	await s.control.query("insert into mail_suppression (business, address, suppressed_at) values ($1, $2, $3)", [w.business, SENDER, T1]);
	assert.equal(reason(await (await w.start()).execute(cap)), "suppressed");
	assert.equal(w.fake.calls.filter((c) => c.method === "POST").length, 0);
	assert.equal((await s.admin.query("select count(*)::int as n from event where type = 'provider.called' and payload ->> 'action_request' = $1", [request])).rows[0].n, 0);
});

test("L47: a reply whose bound message no longer holds the approved sender, or is gone, makes no provider call", async () => {
	const w = await world();
	await w.sync();
	const lead = [w.connector, `msg-${w.business}`];
	const changed = await w.approved();
	// The test rewrites and removes the row as the table's owner, which no process role can do.
	await s.admin.query("update mail_message set from_address = 'other@elsewhere.example.net' where connector = $1 and graph_id = $2", lead);
	assert.equal(reason(await (await w.start()).execute(changed.cap)), "recipient_mismatch");
	const gone = await w.approved();
	await s.admin.query("delete from mail_message where connector = $1 and graph_id = $2", lead);
	assert.equal(reason(await (await w.start()).execute(gone.cap)), "recipient_missing");
	assert.equal(w.fake.calls.filter((c) => c.method !== "GET").length, 0);
	for (const r of [changed.request, gone.request]) assert.equal((await s.admin.query("select count(*)::int as n from event where type = 'provider.called' and payload ->> 'action_request' = $1", [r])).rows[0].n, 0);
});

// The unsubscribe link in a sent reply's footer.
const linkIn = (content: string | undefined): string => /^Unsubscribe: (\S+)$/m.exec(content ?? "")?.[1] ?? assert.fail("no unsubscribe link");
const suppressed = async (business: BusinessId) => (await s.admin.query("select address from mail_suppression where business = $1 order by address", [business])).rows.map((r) => r.address);

test("G-50: the footer's unsubscribe link writes a suppression row, and the next send to that recipient is refused", async () => {
	const w = await world();
	await w.sync();
	assert.equal(ok(await (await w.start()).execute((await w.approved()).cap)).state, "succeeded");
	const link = linkIn(w.fake.sent[0]?.content);
	assert.ok(link.startsWith(`${UNSUBSCRIBE}/`));

	// Nobody can unsubscribe someone else: a link for another address or business, a guessed one, or one under another
	// key writes nothing.
	const [payload, sig] = (link.split("/").at(-1) ?? "").split(".");
	const forged = (business: string, address: string) => `${UNSUBSCRIBE}/${Buffer.from(JSON.stringify([business, address])).toString("base64url")}.${sig}`;
	for (const url of [forged(w.business, "victim@elsewhere.example.net"), forged(newId("business"), SENDER), `${UNSUBSCRIBE}/${payload}.${"A".repeat(43)}`, `${UNSUBSCRIBE}/${payload}`, unsubscribeLink(UNSUBSCRIBE, Buffer.from("another key"), { business: w.business, address: SENDER })])
		for (const method of ["GET", "POST"]) assert.equal((await unsubscribeEndpoint(s.control, UNSUBSCRIBE_KEY, { method, url }, T1)).status, 404, `${method} ${url}`);
	// Only GET and POST are answered. Link scanners send HEAD, so HEAD, like every other method, writes nothing.
	for (const method of ["HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) assert.equal((await unsubscribeEndpoint(s.control, UNSUBSCRIBE_KEY, { method, url: link }, T1)).status, 405, method);
	assert.deepEqual(await suppressed(w.business), []);

	// A GET, such as a mail gateway that fetches every link to scan it, only shows the confirmation form. Its POST, or
	// a one-click List-Unsubscribe-Post (RFC 8058), writes the row.
	for (let i = 0; i < 2; i++) {
		const page = await unsubscribeEndpoint(s.control, UNSUBSCRIBE_KEY, { method: "GET", url: link }, T1);
		assert.deepEqual([page.status, page.contentType], [200, "text/html; charset=utf-8"]);
		assert.match(page.body, /<form method="post">/);
	}
	assert.deepEqual(await suppressed(w.business), [], "a GET writes nothing");
	assert.equal((await unsubscribeEndpoint(s.control, UNSUBSCRIBE_KEY, { method: "POST", url: link }, T1)).status, 200);
	assert.equal((await unsubscribeEndpoint(s.control, UNSUBSCRIBE_KEY, { method: "POST", url: link }, T1)).status, 200, "a second click changes nothing");
	assert.deepEqual(await suppressed(w.business), [SENDER]);

	const next = await w.approved();
	assert.equal(reason(await (await w.start()).execute(next.cap)), "suppressed");
	assert.equal(w.fake.sent.length, 1);
	assert.equal((await s.admin.query("select count(*)::int as n from event where type = 'provider.called' and payload ->> 'action_request' = $1", [next.request])).rows[0].n, 0);
});

test("G-50: a recipient stored as the database's own lower() matches its suppression row in either locale", async () => {
	// The executor and the endpoint compare the address as the database stored it, never through JavaScript's
	// toLowerCase. Each address here is one the database's lower() leaves with a letter toLowerCase would change: in a
	// C-locale database lower() leaves Ü alone, and en_US's lower() does not know U+16EA0, a capital letter of Unicode
	// 17, which the Node CI runs lowercases to U+16EBB. So a JavaScript lowercase anywhere on the path misses the row.
	for (const raw of ["Ünsub@sender.example.net", "\u{16EA0}nsub@sender.example.net"]) {
		const w = await world();
		const id = `msg-u-${w.business}`;
		const from = (
			await s.admin.query(
				`insert into mail_message (connector, business, mailbox, folder, graph_id, internet_message_id, from_address, reply_to, subject, body, body_sha256, received_at)
				values ($1, $2, $3, 'inbox', $4, '<u@sender.example.net>', lower($7), '{}', 's', 'b', $5, $6) returning from_address`,
				[w.connector, w.business, A, id, sha256("b"), T0, raw],
			)
		).rows[0].from_address;
		if (raw.startsWith("\u{16EA0}")) assert.notEqual(from.toLowerCase(), from, "lower() and toLowerCase() must disagree on this address; pick another letter if this locale learned it");
		w.fake.deliver(A, { id, internetMessageId: "<u@sender.example.net>", from, subject: "s", body: "b", receivedDateTime: T0 });
		assert.equal(ok(await (await w.start()).execute((await w.approved({ to: { lead: id } })).cap)).state, "succeeded");
		assert.equal((await unsubscribeEndpoint(s.control, UNSUBSCRIBE_KEY, { method: "POST", url: linkIn(w.fake.sent[0]?.content) }, T1)).status, 200);
		assert.deepEqual(await suppressed(w.business), [from], raw);
		assert.equal(reason(await (await w.start()).execute((await w.approved({ to: { lead: id } })).cap)), "suppressed", raw);
	}
});

test("G-23: mail with customer data to a pending contact is refused; the latest contact decides; customer mail needs the business's live SendGrid connector", async () => {
	const w = await world();
	const task = (await s.admin.query("select id from task where business = $1 limit 1", [w.business])).rows[0].id;
	const submit = async (over: Record<string, unknown>) => reason(await w.a.submit({ requester: w.role.worker, task, draft: w.draft(over), at: T1 }));
	const contact = (customer: string, address: string, state: string, at: Instant) =>
		s.control.query("insert into customer_contact (business, customer, address, state, recorded_at, confirmed_at) values ($1, $2, $3, $4, $5, $6)", [w.business, customer, address, state, at, state === "confirmed" ? at : null]);
	await contact("cus_1", "new@customer.example.net", "pending", T0);
	const orderHistory = { to: { customer: "cus_1" }, data: ["customer_personal"] };
	assert.equal(await submit(orderHistory), "contact_pending");
	await s.control.query("update customer_contact set state = 'confirmed', confirmed_at = $2 where business = $1 and customer = 'cus_1'", [w.business, T1]);
	// It passes G-23, and this business has no live SendGrid connector to send a new message, so it is refused rather
	// than approved and stranded.
	assert.equal(await submit(orderHistory), "no_sender");
	assert.equal(await submit({ to: { customer: "cus_1" }, data: ["public"] }), "no_sender");
	assert.equal(await submit({ to: { customer: "cus_1" }, data: ["payment_reference"] }), "data_flow");
	// The latest contact on file decides, whichever way round.
	await contact("cus_2", "old@customer.example.net", "confirmed", T0);
	await contact("cus_2", "newer@customer.example.net", "pending", T1);
	assert.equal(await submit({ to: { customer: "cus_2" }, data: ["customer_personal"] }), "contact_pending");
	await contact("cus_3", "old@customer.example.net", "pending", T0);
	await contact("cus_3", "newer@customer.example.net", "confirmed", T1);
	assert.equal(await submit({ to: { customer: "cus_3" }, data: ["customer_personal"] }), "no_sender");
	assert.equal(await submit({ to: { customer: "cus_9" }, data: ["public"] }), "unknown_customer");
});

test("a lead is a message of the drafting business: another business's message, or none, is unknown", async () => {
	const w = await world();
	const task = (await s.admin.query("select id from task where business = $1 limit 1", [w.business])).rows[0].id;
	const other = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, w.entity]);
	await s.admin.query(
		`insert into mail_message (connector, business, mailbox, folder, graph_id, internet_message_id, from_address, reply_to, subject, body, body_sha256, received_at)
		values ($1, $2, $3, 'inbox', $4, '<o@sender.example.net>', $5, '{}', 's', 'b', $6, $7)`,
		[w.connector, other, A, `msg-of-${other}`, SENDER, sha256("b"), T0],
	);
	for (const lead of [`msg-of-${other}`, "msg-of-nobody"]) assert.equal(reason(await w.a.submit({ requester: w.role.worker, task, draft: w.draft({ to: { lead } }), at: T1 })), "unknown_lead", lead);
});

test("a reply never leaves through another business's connector, whatever the thread names", async () => {
	const w = await world();
	const other = newId("business") as BusinessId;
	const foreign = newId("connector") as ConnectorId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, w.entity]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [foreign, other]);
	await s.admin.query(
		`insert into mail_message (connector, business, mailbox, folder, graph_id, internet_message_id, from_address, reply_to, subject, body, body_sha256, received_at)
		values ($1, $2, $3, 'inbox', $4, '<x@sender.example.net>', $5, '{}', 's', 'b', $6, $7)`,
		[foreign, w.business, A, `msg-${w.business}`, SENDER, sha256("b"), T0],
	);
	const { cap } = await w.approved();
	assert.equal(reason(await (await w.start()).execute(cap)), "no_connector");
	assert.equal(w.fake.sent.length, 0);
});

test("G-27: a fixture app with tenant-wide Mail.Read fails the scan and holds mail", async () => {
	const w = await world();
	await w.sync();
	const { cap } = await w.approved();
	const graphRoles = [{ id: "role-mail-read", value: "Mail.Read" }];
	const get = async (url: string) => {
		if (url.includes("/users/")) return { status: url.includes(encodeURIComponent(A)) ? 200 : 403, json: {} };
		if (url.includes("appRoleAssignedTo")) return { status: 200, json: { value: [{ appRoleId: "role-mail-read", principalDisplayName: "fixture app" }] } };
		return { status: 200, json: { value: [{ id: "graph-sp", appRoles: graphRoles }] } };
	};
	const report = await isolationReport(get, { base: "https://graph.microsoft.com", appToken: "a", scanToken: "s", mailbox: A, deny: ["support@b.example.com"], lastScopeChange: T0, now: new Date(Date.parse(T0) + 3 * 3_600_000), exchange: null });
	assert.equal(report.code, 1);
	ok(await w.a.placeHold({ scope: { scope: "connector", connector: w.connector }, class: "compliance", by: w.role.compliance, at: T1 }));
	assert.equal(reason(await (await w.start()).execute(cap)), "blocked");
	assert.equal(w.fake.sent.length, 0);
});

test("a round stopped at its page limit stores its $skiptoken, and the next rounds go on from it until the backlog is in", async () => {
	const w = await world();
	for (let i = 2; i <= 5; i++) w.fake.deliver(A, { id: `msg-${i}-${w.business}`, internetMessageId: `<${i}@x.example.net>`, from: `p${i}@x.example.net`, subject: "s", body: "b", receivedDateTime: T0 });
	const round = async () => {
		const r = await deltaRound(w.adapter.parsed, w.io, await cursorOf(execPool, w.connector, A, "inbox"), T0, 1);
		await recordRound(execPool, { connector: w.connector, business: w.business, messages: r.messages, cursor: r.cursor, at: T0 });
		return cursorOf(execPool, w.connector, A, "inbox");
	};
	assert.deepEqual(await round(), { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: "2" });
	let c = await round();
	for (let i = 0; i < 5 && c.deltatoken === null; i++) c = await round();
	assert.deepEqual([c.deltatoken, c.skiptoken], ["5", null]);
	assert.equal((await s.admin.query("select count(*)::int as n from mail_message where connector = $1", [w.connector])).rows[0].n, 5);
});

test("a sender in its own case is stored as the table's lower() check wants it, and the folder moves on", async () => {
	const w = await world();
	w.fake.deliver(A, { id: `msg-case-${w.business}`, internetMessageId: "<case@a.example.com>", from: "Pat.Smith@Sender.Example.NET", subject: "s", body: "b", receivedDateTime: T0 });
	assert.equal(await w.sync(), 2);
	assert.equal((await cursorOf(execPool, w.connector, A, "inbox")).deltatoken, "2");
	assert.equal((await s.admin.query("select from_address from mail_message where graph_id = $1", [`msg-case-${w.business}`])).rows[0].from_address, "pat.smith@sender.example.net");
});

test("a message whose sender is no mail address is recorded, the cursor moves on, and no reply can name it", async () => {
	const w = await world();
	w.fake.deliver(A, { id: `msg-x500-${w.business}`, internetMessageId: "<x500@a.example.com>", from: "/O=EXCHANGELABS/OU=EXCHANGE ADMINISTRATIVE GROUP/CN=RECIPIENTS/CN=PAT", subject: "s", body: "b", receivedDateTime: T0 });
	w.fake.deliver(A, { id: `msg-empty-${w.business}`, internetMessageId: "<empty@a.example.com>", from: "", subject: "s", body: "b", receivedDateTime: T0 });
	assert.equal(await w.sync(), 3);
	assert.equal((await cursorOf(execPool, w.connector, A, "inbox")).deltatoken, "3");
	assert.equal((await openTasks(s.control, w.entity)).length, 3, "a task for each, so a person can read it");
	const task = (await s.admin.query("select id from task where business = $1 limit 1", [w.business])).rows[0].id;
	assert.equal(reason(await w.a.submit({ requester: w.role.worker, task, draft: w.draft({ to: { lead: `msg-x500-${w.business}` } }), at: T1 })), "unknown_lead");
});

test("a NUL in a subject, body or sender never stops a folder: each field is stored without it, and the cursor moves on", async () => {
	for (const [label, m] of [
		["subject", { subject: "hi\u0000the\u0000re", from: SENDER, body: "b" }],
		["body", { subject: "s", from: SENDER, body: "b\u0000b\u0000" }],
		["sender", { subject: "s", from: "pat\u0000@sender.example.net", body: "b" }],
		["sender control character", { subject: "s", from: "pat\u0007@sender.example.net", body: "b" }],
	] as const) {
		const w = await world();
		const id = `nul-${w.business}`;
		w.fake.deliver(A, { id, internetMessageId: "<nul\u0000@sender\u0000.example.net>", ...m, receivedDateTime: T0 });
		assert.equal(await w.sync(), 2, label);
		assert.equal((await cursorOf(execPool, w.connector, A, "inbox")).deltatoken, "2", label);
		const row = (await s.admin.query("select from_address, subject, body, body_sha256, internet_message_id from mail_message where graph_id = $1", [id])).rows[0];
		const body = m.body.replaceAll("\u0000", "");
		assert.deepEqual(row, { from_address: label.startsWith("sender") ? null : SENDER, subject: m.subject.replaceAll("\u0000", ""), body, body_sha256: sha256(body), internet_message_id: "<nul@sender.example.net>" }, label);
	}
});

// G-25: secrets and customer data never reach storage. The rehearsal's canary drill plants these four kinds in an
// inbound mail. Each is made at run time, so none is committed.
function canaries() {
	const digits = [4, 0, 0, 0, ...Array.from(randomBytes(11), (b) => b % 10)];
	const sum = digits
		.slice()
		.reverse()
		.reduce((t, d, i) => t + (i % 2 === 0 ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : d), 0);
	const card = [...digits, (10 - (sum % 10)) % 10].join("");
	return { token: `sk_test_${randomBytes(18).toString("hex")}`, card, email: `canary.${randomBytes(4).toString("hex")}@example.com`, phone: `+1 555 01${String(randomBytes(1).readUInt8() % 100).padStart(2, "0")} 4321` };
}

test("G-25: an inbound mail's subject, body and Reply-To are stored through core's store redactor, so no token, card, address or phone lands in mail_message", async () => {
	const w = await world();
	const c = canaries();
	const id = `canary-${w.business}`;
	const grouped = c.card.match(/.{4}/g)!.join(" ");
	w.fake.deliver(A, {
		id,
		internetMessageId: "<canary@sender.example.net>",
		from: SENDER,
		replyTo: c.email,
		subject: `Card ${grouped}, call ${c.phone}`,
		body: `My card is ${c.card}, phone ${c.phone}, mail ${c.email}, and my key ${c.token}.`,
		receivedDateTime: T0,
	});
	assert.equal(await w.sync(), 2);
	const row = (await s.admin.query("select from_address, reply_to, subject, body, body_sha256 from mail_message where graph_id = $1", [id])).rows[0];
	assert.deepEqual(row, {
		from_address: SENDER,
		reply_to: ["[redacted:email]"],
		subject: "Card [redacted:card], call [redacted:phone]",
		body: "My card is [redacted:card], phone [redacted:phone], mail [redacted:email], and my key [redacted:api-key].",
		body_sha256: sha256(row.body),
	});
	const stored = JSON.stringify((await s.admin.query("select * from mail_message where graph_id = $1", [id])).rows);
	for (const [kind, v] of [...Object.entries(c), ["grouped card", grouped] as const]) assert.ok(!stored.includes(v), `the ${kind} canary is stored`);
});

test("a message Postgres cannot store is set aside with why, the rest of its round is stored, and the cursor moves on", async () => {
	const w = await world();
	const round = await deltaRound(w.adapter.parsed, w.io, await cursorOf(execPool, w.connector, A, "inbox"), T0);
	const [good] = round.messages;
	assert.ok(good);
	const bad = [
		{ ...good, graph_id: `bad\u0000id-${w.business}` },
		{ ...good, graph_id: `bad-subject-${w.business}`, subject: "x\u0000y" },
	];
	const record = (messages: typeof round.messages) => recordRound(execPool, { connector: w.connector, business: w.business, messages, cursor: round.cursor, at: T0 });
	assert.equal(await record([bad[0], good, bad[1]] as typeof round.messages), 1);
	assert.equal((await cursorOf(execPool, w.connector, A, "inbox")).deltatoken, "1");
	const aside = (await s.admin.query("select graph_id, mailbox, folder, reason from mail_set_aside where connector = $1 order by graph_id collate \"C\"", [w.connector])).rows;
	assert.deepEqual(aside.map((r) => [r.graph_id, r.mailbox, r.folder]), [[`bad-subject-${w.business}`, A, "inbox"], [`bad\\u0000id-${w.business}`, A, "inbox"]]);
	for (const r of aside) assert.match(r.reason, /^22021: invalid byte sequence/);
	assert.equal(await record(bad as typeof round.messages), 0, "a repeat adds nothing");
	assert.equal((await s.admin.query("select count(*)::int as n from mail_set_aside where connector = $1", [w.connector])).rows[0].n, 2);
	assert.equal((await openTasks(s.control, w.entity)).length, 1, "only the stored message opens a task");
});

test("a Graph id too long for an index, a lone surrogate or a time Postgres cannot store is set aside, and the cursor moves on", async () => {
	const w = await world();
	const round = await deltaRound(w.adapter.parsed, w.io, await cursorOf(execPool, w.connector, A, "inbox"), T0);
	const [good] = round.messages;
	assert.ok(good);
	const long = randomBytes(2250).toString("base64");
	const bad = [
		{ ...good, graph_id: long },
		{ ...good, graph_id: `sur\ud800id-${w.business}` },
		{ ...good, graph_id: `sur-subject-${w.business}`, subject: "x\udc00y" },
		{ ...good, graph_id: `sur-from-${w.business}`, from: "pat\ud800@sender.example.net" },
		{ ...good, graph_id: `old-${w.business}`, received_at: new Date(Date.UTC(-1, 0, 1)).toISOString() },
	] as typeof round.messages;
	const record = (messages: typeof round.messages) => recordRound(execPool, { connector: w.connector, business: w.business, messages, cursor: round.cursor, at: T0 });
	assert.equal(await record([...bad, good]), 1);
	assert.equal((await cursorOf(execPool, w.connector, A, "inbox")).deltatoken, "1");
	const aside = new Map((await s.admin.query("select graph_id, graph_id_sha256, reason from mail_set_aside where connector = $1", [w.connector])).rows.map((r) => [r.graph_id, r]));
	assert.equal(aside.size, 5);
	assert.match(aside.get(long)?.reason ?? "", /^54000: /);
	assert.equal(aside.get(long)?.graph_id_sha256, sha256(long));
	assert.equal(aside.get(`sur\\ud800id-${w.business}`)?.reason, "the graph_id holds a lone surrogate");
	assert.equal(aside.get(`sur-subject-${w.business}`)?.reason, "the subject holds a lone surrogate");
	assert.equal(aside.get(`sur-from-${w.business}`)?.reason, "the from holds a lone surrogate");
	assert.match(aside.get(`old-${w.business}`)?.reason ?? "", /^received_at -000001-01-01T00:00:00\.000Z is outside the years 1 to 9999$/);
	assert.equal(await record(bad), 0, "a repeat adds nothing");
	assert.equal((await s.admin.query("select count(*)::int as n from mail_set_aside where connector = $1", [w.connector])).rows[0].n, 5);
	assert.equal((await s.admin.query("select count(*)::int as n from mail_message where connector = $1 and from_address like '%\uFFFD%'", [w.connector])).rows[0].n, 0, "no U+FFFD stands in for a surrogate");
});

test("a record that breaks a check or a not-null column is set aside too, whatever handed it to recordRound", async () => {
	const w = await world();
	const round = await deltaRound(w.adapter.parsed, w.io, await cursorOf(execPool, w.connector, A, "inbox"), T0);
	const [good] = round.messages;
	assert.ok(good);
	// parseMessage never builds these, so they stand for a later caller's slip: an upper-case sender breaks a check, and
	// a missing subject a not-null column.
	const bad = [
		{ ...good, graph_id: `upper-${w.business}`, from: "Pat@Sender.example.net" },
		{ ...good, graph_id: `null-${w.business}`, subject: null },
	] as unknown as typeof round.messages;
	assert.equal(await recordRound(execPool, { connector: w.connector, business: w.business, messages: [...bad, good], cursor: round.cursor, at: T0 }), 1);
	assert.equal((await cursorOf(execPool, w.connector, A, "inbox")).deltatoken, "1");
	const aside = (await s.admin.query("select graph_id, reason from mail_set_aside where connector = $1 order by graph_id", [w.connector])).rows;
	assert.deepEqual(aside.map((r) => [r.graph_id, r.reason.slice(0, 6)]), [[`null-${w.business}`, "23502:"], [`upper-${w.business}`, "23514:"]]);
});

// A receipt's result fields, in the order they were recorded.
const results = async (request: string) => (await s.admin.query("select result from receipt where action_request = $1 order by xmin::text::bigint", [request])).rows.map((r) => r.result);

test("a Sent Items lookup Graph answers with a 5xx is looked up again like a lost answer, and the reply still ends with its final receipt", async () => {
	const w = await world();
	await w.sync();
	w.fake.drafts.set("person-draft", PERSON(w.business));
	const { request, cap } = await w.approved();
	w.fake.refuseUpdate = new GraphError(503, "serviceUnavailable");
	let refusals = 1;
	const once: Transport = { send: async (r) => (r.method === "GET" && r.path.endsWith("/sentitems/messages") && refusals-- > 0 ? Promise.reject(new GraphError(503, "serviceUnavailable")) : w.fake.send(r)) };
	assert.equal(ok(await (await w.start(once)).execute(cap)).state, "failed");
	const all = await results(request);
	const lookups = all.filter((r) => r.operation === "sent.lookup");
	assert.deepEqual([lookups[0]?.answer, lookups[0]?.status, lookups[0]?.trigger], ["refused", 503, null]);
	assert.equal(all.at(-1)?.trigger, "no_effect_found");
	assert.deepEqual([...w.fake.drafts.keys()], ["person-draft"], "the draft is deleted by its id");
	assert.deepEqual([await residues(request), await draftTasks(w)], [[], 0]);
	assert.deepEqual(await (await w.start()).recover(), []);
});

test("Sent Items lookups that never answer leave the reply ambiguous, delete nothing, and a receipt names the draft so a task tells a person", async () => {
	const w = await world();
	await w.sync();
	w.fake.drafts.set("person-draft", PERSON(w.business));
	const { request, cap } = await w.approved();
	w.fake.refuseUpdate = new GraphError(503, "serviceUnavailable");
	const never: Transport = { send: async (r) => (r.method === "GET" && r.path.endsWith("/sentitems/messages") ? Promise.reject(new GraphError(503, "serviceUnavailable")) : w.fake.send(r)) };
	assert.deepEqual(ok(await (await w.start(never)).execute(cap)), { state: "ambiguous", why: "no_answer" });
	assert.equal(w.fake.calls.filter((c) => c.method === "DELETE").length, 0, "nothing is deleted while the send may have landed");
	const [residue] = await residues(request);
	assert.deepEqual([residue?.unnamed, residue?.left.map((c: Call) => c.operation)], [0, ["drafts.lookup", "draft.delete"]]);
	assert.equal(await draftTasks(w), 1);
	// Each recovery that still gets no answer names the same draft on a new receipt; the reply keeps its one task.
	for (const run of [1, 2]) {
		assert.deepEqual((await (await w.start(never)).recover()).map((o) => o.outcome), [{ state: "ambiguous", why: "no_answer" }], `recovery ${run}`);
		assert.deepEqual([(await residues(request)).length, await draftTasks(w)], [1 + run, 1], `recovery ${run}`);
	}
});

test("residue receipts of one reply that pile up before control looks open one task, which names the first", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	w.fake.refuseUpdate = new GraphError(503, "serviceUnavailable");
	const never: Transport = { send: async (r) => (r.method === "GET" && r.path.endsWith("/sentitems/messages") ? Promise.reject(new GraphError(503, "serviceUnavailable")) : w.fake.send(r)) };
	assert.deepEqual(ok(await (await w.start(never)).execute(cap)), { state: "ambiguous", why: "no_answer" });
	for (const run of [1, 2]) assert.deepEqual((await (await w.start(never)).recover()).map((o) => o.outcome.state), ["ambiguous"], `recovery ${run}`);
	const first = (await s.admin.query("select id from receipt where action_request = $1 and result ? 'residue' order by recorded_at, id", [request])).rows.map((r) => r.id);
	assert.equal(first.length, 3);
	await openTasks(s.control, w.entity);
	const named = (await s.admin.query("select e.payload ->> 'receipt' as receipt from event e where e.type = 'task.created' and e.payload ->> 'task_type' = 'mail.draft_left' and e.business = $1", [w.business])).rows.map((r) => r.receipt);
	assert.deepEqual(named, [first[0]]);
});

test("an update Graph answers with 500 is looked up like a lost answer; one it refuses with 400 ends the reply with the status on its receipt", async () => {
	for (const status of [500, 400]) {
		const w = await world();
		await w.sync();
		const { request, cap } = await w.approved();
		w.fake.refuseUpdate = new GraphError(status, status === 500 ? "internalServerError" : "ErrorInvalidRecipients");
		assert.equal(ok(await (await w.start()).execute(cap)).state, "failed");
		const all = await results(request);
		const update = all.find((r) => r.operation === "draft.update");
		assert.deepEqual([update?.answer, update?.status, update?.trigger], ["refused", status, status === 500 ? "result_unknown" : "no_effect_confirmed"], String(status));
		assert.equal(all.some((r) => r.operation === "sent.lookup"), status === 500, String(status));
		assert.deepEqual([w.fake.drafts.size, await draftTasks(w)], [0, 0], String(status));
	}
});

test("a cleanup lookup Graph answers with 404 found nothing: it stays on the residue, and a task tells a person", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	w.fake.refuseUpdate = new GraphError(400, "ErrorInvalidRecipients");
	const missing: Transport = { send: async (r) => (r.method === "GET" && r.path.endsWith("/mailFolders/drafts/messages") ? Promise.reject(new GraphError(404, "ErrorItemNotFound")) : w.fake.send(r)) };
	assert.equal(ok(await (await w.start(missing)).execute(cap)).state, "failed");
	const [residue] = await residues(request);
	assert.deepEqual([residue?.unnamed, residue?.left.map((c: Call) => c.operation)], [0, ["drafts.lookup"]]);
	assert.equal(await draftTasks(w), 1);
});

test("receipts that show the making call sent twice stop the cleanup: the executor never guesses which draft it made", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	class Crash extends Error {}
	const diesAfterUpdate: Transport = { send: async (r) => { const a = await w.fake.send(r); if (r.method === "PATCH") throw new Crash("died after the update"); return a; } };
	await assert.rejects((await w.start(diesAfterUpdate)).execute(cap), Crash);
	await s.admin.query(
		"insert into receipt (id, action_request, capability, result, recorded_at) select $2, action_request, capability, result, recorded_at from receipt where action_request = $1 and result ->> 'operation' = 'message.createReply'",
		[request, newId("receipt")],
	);
	await assert.rejects((await w.start()).recover(), /sent once/);
});

test("a createReply that Graph refuses with a 4xx sends no cleanup, so a crash cannot leave recovery a draft that never existed", async () => {
	const w = await world();
	await w.sync();
	const { request, cap } = await w.approved();
	class Crash extends Error {}
	const t: Transport = {
		async send(r: Request) {
			if (r.path.endsWith("/createReply")) throw new GraphError(400, "ErrorInvalidRequest");
			if (r.method === "GET" && r.path.endsWith("/mailFolders/drafts/messages")) throw new Crash("died in the cleanup");
			return w.fake.send(r);
		},
	};
	assert.equal(ok(await (await w.start(t)).execute(cap)).state, "failed");
	assert.deepEqual((await results(request)).map((r) => [r.operation, r.answer, r.status]), [["message.createReply", "refused", 400]]);
	assert.deepEqual(await (await w.start()).recover(), []);
	assert.deepEqual([await residues(request), await draftTasks(w)], [[], 0]);
});
