// The SendGrid connector end to end against Postgres and a fake SendGrid: control resolves and approves a new message
// to a customer, and the executor sends it (build plan PR-11a). Gates G-16, G-23 and G-50.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/connectors/sendgrid/sendgrid.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { digestOf } from "../../core/authority/digest.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import type { Environment } from "../../core/connector/manifest.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BusinessId, type ConnectorId, type LegalEntityId, newId, type RoleId, type TaskId, ulid } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { authority, SERVED } from "../../control/authority/authority.ts";
import { close, fund, hoursAfter, type Scratch, scratch, vectors, type World } from "../../control/treasury/fixture.ts";
import { openTreasury, treasury } from "../../control/treasury/treasury.ts";
import { after, before, test } from "../../db/db-test.ts";
import type { Adapter, Call, Transport } from "../../executor/connector.ts";
import { executor, SERVES } from "../../executor/executor.ts";
import { virtualClock } from "../../executor/fake.ts";
import { mailHost } from "../../executor/host.ts";
import { m365Mail, MANIFEST as M365, sha256 } from "../m365-mail/mail.ts";
import { approvedBody } from "../m365-mail/store.ts";
import { unsubscribeEndpoint } from "../m365-mail/unsubscribe.ts";
import { confirmationBody, confirmEndpoint, confirmLink, recordContact } from "./contact.ts";
import { FakeSendGrid } from "./fake.ts";
import { BYPASS, type Config, MANIFEST, sendgrid } from "./sendgrid.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");

let s: Scratch;
let execPool: pg.Pool;
before(async () => {
	s = await scratch("sendgrid");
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
const OLD = "pat@customer.example.net";
const NEW = "pat.new@customer.example.net";
const CREDENTIAL = "fixture-sendgrid-key";
const BODY = "Your order shipped\n\nIt arrives on Friday.";
const UNSUBSCRIBE = "https://mail.example.com/unsubscribe";
const CONFIRM = "https://mail.example.com/confirm";
const LINK_KEY = Buffer.from("fixture link key, never a real one");
const FOOTER = { disclosure: "This message was written by an AI agent of Fixture Shop.", postal_address: "Fixture Shop, 1 Example Way, Springfield" };
const SENDER = { email: "hello@shop.example.com", name: "Fixture Shop" };
const VERIFIED = { account: { ...(MANIFEST.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } };
const TITLES: RoleTitle[] = ["owner", "ceo", "director", "gm", "worker", "controller", "compliance", "independent_reviewer"];
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);

// One entity, a business with the given SendGrid connector state (none when null), a role per title with an
// owner-signed delegation for each agent approver, and customer cus_1 on file at OLD. The launch gate answers
// `gate.blockers` for every business it is asked about, and remembers each ask. The executor, the manifest and the
// vault's credential all run in `environment`.
async function world(state: string | null = "live", environment: Environment = "production") {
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
	const gate = { blockers: [] as string[], asked: [] as BusinessId[] };
	const launch = async (b: BusinessId) => (gate.asked.push(b), gate.blockers);
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map(), launch });
	for (const x of TITLES) if (x !== "owner") for (const k of ["spend", "data", "scope"]) ok(await a.delegate(signDocument({ role: role[x], kind: k, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	const connector = newId("connector") as ConnectorId;
	if (state) await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'sendgrid', $3)", [connector, business, state]);
	assert.deepEqual(await recordContact(s.control, { business, customer: "cus_1", address: OLD, at: T0 }), { address: OLD, state: "confirmed", confirmation_sha256: null });
	// The approved body, which control stores when the message is submitted.
	await s.control.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, $3) on conflict do nothing", [sha256(BODY), BODY, T0]);

	const fake = new FakeSendGrid(CREDENTIAL);
	const config: Config = { body: approvedBody(execPool), footer: () => FOOTER, sender: () => SENDER, unsubscribe: { base: UNSUBSCRIBE, key: LINK_KEY }, confirm: CONFIRM, manifest: { ...VERIFIED, environment } };
	const adapter = sendgrid(config);
	const draft = (over: Record<string, unknown> = {}) => ({ kind: "mail.send", entity, business, to: { customer: "cus_1" }, body_sha256: sha256(BODY), data: ["customer_personal"], expires_at: WEEK, ...over });
	const submit = async (over: Record<string, unknown> = {}) => reason(await a.submit({ requester: role.worker, task, draft: draft(over), at: T1 }));

	// A message approved by the routed approver, with its capability issued at T1.
	async function approved(over: Record<string, unknown> = {}) {
		const sub = ok(await a.submit({ requester: role.worker, task, draft: draft(over), at: T1 }));
		const title = (sub.approvers[0] ?? "gm") as RoleTitle;
		ok(await a.decide({ request: sub.request, approver: role[title], outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
		ok(await a.reserve({ request: sub.request, at: T1 }));
		return { request: sub.request, cap: ok(await a.issue({ request: sub.request, at: T1 })) };
	}

	async function start(transport: Transport = fake, over: { adapter?: Adapter; others?: [string, Adapter][] } = {}) {
		const ex = executor({
			pool: execPool,
			entity,
			environment,
			controlKey: signing.publicKey,
			adapters: new Map([["sendgrid", over.adapter ?? adapter], ...(over.others ?? [])]),
			vault: async (_c, ref) => ({ ref, environment, secret: CREDENTIAL }),
			transport,
			clock: virtualClock(new Date(Date.parse(T1) + 1000).toISOString()),
			lookupEveryMs: 60_000,
		});
		assert.deepEqual((await ex.load()).refused, []);
		return ex;
	}

	return { entity, business, role, connector, a, gate, fake, config, adapter, draft, submit, approved, start };
}

// What each receipt of a request records, in order: the operation, the answer and the lifecycle trigger.
async function receipts(request: string): Promise<[string, string, string | null][]> {
	return (await s.admin.query("select result from receipt where action_request = $1 order by xmin::text::bigint", [request])).rows.map((r) => [r.result.operation, r.result.answer, r.result.trigger]);
}
const calls = async (request: string): Promise<number> => (await s.admin.query("select count(*)::int as n from event where type = 'provider.called' and payload ->> 'action_request' = $1", [request])).rows[0].n;
const actionOf = async (request: string) => (await s.admin.query("select action from action_request where id = $1", [request])).rows[0].action;
// L47: where a request's mail.send goes. Its stored action holds no address: it binds a contact row by its seq, whose
// address must hash to the action's recipient_sha256.
const boundOf = async (request: string): Promise<{ recipients: string[] }> => {
	const a = await actionOf(request);
	assert.equal(JSON.stringify(a).includes("@"), false, "no address in the stored action");
	const row = (await s.admin.query("select address from customer_contact where business = $1 and customer = $2 and seq = $3", [a.business, a.to.customer, a.contact])).rows[0];
	assert.equal(sha256(String(row?.address)), a.recipient_sha256, "the bound row holds the address the approval hashed");
	return { recipients: [row.address] };
};
const contacts = async (business: BusinessId) => (await s.admin.query("select address, state from customer_contact where business = $1 and customer = 'cus_1' order by recorded_at, seq", [business])).rows.map((r) => [r.address, r.state]);
const linkIn = (content: string | undefined, base: string): string => new RegExp(`(${base.replaceAll(".", "\\.")}/\\S+)`).exec(content ?? "")?.[1] ?? assert.fail(`no link under ${base}`);

test("Result: a new message to a customer sends through SendGrid with PR-11's footer, its one-click headers and its key", async () => {
	const w = await world();
	const { request, cap } = await w.approved();
	assert.deepEqual((await boundOf(request)).recipients, [OLD]);
	assert.deepEqual(w.gate.asked.slice(0, 1), [w.business], "the launch gate was asked");
	const out = ok(await (await w.start()).execute(cap));
	assert.equal(out.state, "succeeded");
	assert.equal(w.fake.delivered.length, 1);
	const [sent] = w.fake.delivered;
	const link = linkIn(sent?.content, UNSUBSCRIBE);
	assert.deepEqual([sent?.to, sent?.from, sent?.subject], [[OLD], SENDER.email, "Your order shipped"]);
	assert.ok(sent?.content.startsWith(FOOTER.disclosure) && sent.content.includes("It arrives on Friday.") && sent.content.includes(FOOTER.postal_address));
	assert.deepEqual(sent?.headers, { "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
	assert.equal(sent?.key, cap.payload.idempotency_key, "the send carries its capability's idempotency key");
	assert.deepEqual(w.fake.validated, [], "not in sandbox mode");
	assert.deepEqual(await receipts(request), [["mail.send", "effect", "effect_confirmed"]]);
	assert.equal(await calls(request), 1);
});

test("Result: a new contact's confirmation link reaches the old address, and only its POST confirms the new one", async () => {
	const w = await world();
	const pending = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T1 });
	assert.equal(pending.state, "pending");
	const stored = await approvedBody(s.control)(pending.confirmation_sha256 ?? "");
	assert.ok(stored !== null && sha256(stored) === pending.confirmation_sha256, "control stored the confirmation body under its hash");
	// L58 (G-25): the stored body names the new address only masked, never in clear.
	assert.ok(stored.includes("p***@c***.net") && !stored.includes(NEW), "the stored body names the new address only masked");
	assert.equal((await s.admin.query("select count(*)::int as n from mail_body where position($1 in body) > 0", [NEW])).rows[0].n, 0, "no stored body holds the new address");
	assert.deepEqual(await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW.toUpperCase(), at: T1 }), pending, "the same address again changes nothing");
	// Another business of the entity whose customer has the same id and the same pending address.
	const sibling = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Sibling')", [sibling, w.entity]);
	await recordContact(s.control, { business: sibling, customer: "cus_1", address: OLD, at: T0 });
	assert.equal((await recordContact(s.control, { business: sibling, customer: "cus_1", address: NEW, at: T1 })).state, "pending");
	// And another customer of this business, recorded later. Neither is this customer's latest contact.
	await recordContact(s.control, { business: w.business, customer: "cus_2", address: "sam@customer.example.net", at: hoursAfter(T1, 1) });
	const asked = w.gate.asked.length;
	const { request, cap } = await w.approved({ body_sha256: pending.confirmation_sha256 });
	assert.deepEqual((await boundOf(request)).recipients, [OLD], "the link goes to the confirmed address on file, never the new one");
	assert.equal(w.gate.asked.length, asked, "a confirmation link is no campaign: the launch gate is not asked");
	assert.equal(ok(await (await w.start()).execute(cap)).state, "succeeded");
	const [sent] = w.fake.delivered;
	assert.deepEqual([sent?.to, sent?.subject], [[OLD], "Confirm your new email address"]);
	assert.ok(sent?.content.includes("p***@c***.net") && !sent.content.includes(NEW), "the sent message names the new address only masked (L58)");
	const link = linkIn(sent?.content, CONFIRM);
	assert.equal(link, confirmLink(CONFIRM, LINK_KEY, { business: w.business, customer: "cus_1", sha256: pending.confirmation_sha256 ?? "" }));

	// The link is served on the mail host, beside the unsubscribe route, and goes to control's endpoint.
	const host = mailHost({
		notifyPath: "/graph/notify",
		unsubscribePath: "/unsubscribe",
		subscriptions: async () => [],
		wake: async () => {},
		unsubscribe: (req, at) => unsubscribeEndpoint(s.control, LINK_KEY, req, at),
		confirm: { path: "/confirm", handle: (req, at) => confirmEndpoint(s.control, LINK_KEY, req, at) },
		now: () => T1,
		failed: (e) => assert.fail(String(e)),
	});
	const path = new URL(link).pathname;
	const at = async (method: string, url = path) => (await host({ method, url, body: "" })).page;
	// A mail gateway that fetches the link to scan it sees the form, and confirms nothing; nor does any other method, a
	// link for another customer, or one under another key.
	assert.deepEqual([(await at("GET")).status, (await at("GET")).body.includes('<form method="post">')], [200, true]);
	for (const m of ["HEAD", "PUT", "DELETE", "OPTIONS"]) assert.equal((await at(m)).status, 405, m);
	const other = new URL(confirmLink(CONFIRM, LINK_KEY, { business: w.business, customer: "cus_2", sha256: pending.confirmation_sha256 ?? "" })).pathname;
	const otherKey = new URL(confirmLink(CONFIRM, Buffer.from("another key"), { business: w.business, customer: "cus_1", sha256: pending.confirmation_sha256 ?? "" })).pathname;
	for (const url of [other, otherKey, `${path}x`]) assert.equal((await at("POST", url)).status, 404, url);
	assert.equal((await at("POST", path.replace("/confirm/", "/unsubscribe/"))).status, 404, "a confirmation link unsubscribes nobody");
	assert.deepEqual(await contacts(w.business), [[OLD, "confirmed"], [NEW, "pending"]]);
	assert.equal(await w.submit(), "contact_pending");

	assert.equal((await at("POST")).status, 200);
	assert.equal((await at("POST")).status, 200, "a second click changes nothing");
	assert.equal(await confirmByPost(w.business, "cus_1", pending, hoursAfter(T1, 1)), 200, "nor does a later one");
	const confirmedAt = await s.admin.query("select confirmed_at from customer_contact where business = $1 and address = $2", [w.business, NEW]);
	assert.deepEqual(confirmedAt.rows.map((r) => r.confirmed_at.toISOString()), [T1], "confirmed_at stays the first POST's");
	assert.deepEqual(await contacts(w.business), [[OLD, "confirmed"], [NEW, "confirmed"]]);
	assert.deepEqual(await contacts(sibling), [[OLD, "confirmed"], [NEW, "pending"]], "the link confirms its own business's contact alone");
	const next = await w.approved();
	assert.deepEqual((await boundOf(next.request)).recipients, [NEW], "mail goes to the new address once it is confirmed");
	const gated = w.gate.asked.length;
	assert.equal(await w.submit({ body_sha256: pending.confirmation_sha256 }), "ok");
	assert.equal(w.gate.asked.length, gated + 1, "nor is the old link's body a confirmation any longer: it asks the launch gate");
});

test("sandbox mode follows the environment: a development executor's send validates and delivers nothing, and a production one's is delivered", async () => {
	for (const environment of ["development", "production"] as const) {
		const w = await world("live", environment);
		const { request, cap } = await w.approved();
		assert.equal(reason(await (await w.start()).execute(cap)), "ok", environment);
		const sandbox = environment === "development";
		const settings = (w.fake.received[0]?.body as Record<string, any> | undefined)?.mail_settings;
		assert.deepEqual([settings?.sandbox_mode, w.fake.validated.length, w.fake.delivered.length], [{ enable: sandbox }, sandbox ? 1 : 0, sandbox ? 0 : 1], environment);
		assert.deepEqual(await receipts(request), [["mail.send", "effect", "effect_confirmed"]], environment);
	}
});

test("Unit: a message to a pending contact other than its confirmation link is refused", async () => {
	const w = await world();
	const pending = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T1 });
	const elsewhere = confirmationBody("someone@elsewhere.example.net", "fixture-reference");
	await s.control.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, $3) on conflict do nothing", [sha256(elsewhere), elsewhere, T1]);
	for (const over of [{}, { data: ["public"] }, { data: ["business_internal"] }, { body_sha256: sha256(elsewhere) }]) assert.equal(await w.submit(over), "contact_pending", JSON.stringify(over));
	assert.equal(await w.submit({ body_sha256: pending.confirmation_sha256 }), "ok");
	// A pending contact with no confirmed one before it has no old address to confirm through: nothing goes.
	await s.control.query("insert into customer_contact (business, customer, address, state, recorded_at, confirmation_sha256) values ($1, 'cus_2', $2, 'pending', $3, $4)", [w.business, NEW, T1, sha256(elsewhere)]);
	assert.equal(await w.submit({ to: { customer: "cus_2" }, body_sha256: sha256(elsewhere) }), "contact_pending");
	// The latest contact decides: a confirmed one recorded after the pending one takes the mail.
	await s.control.query("insert into customer_contact (business, customer, address, state, recorded_at, confirmed_at) values ($1, 'cus_1', 'pat.newer@customer.example.net', 'confirmed', $2, $2)", [w.business, hoursAfter(T1, 1)]);
	assert.equal(await w.submit(), "ok");
	assert.equal(w.fake.received.length, 0);
});

// The confirmation endpoint's answer to a POST of the link a customer's contact was recorded with.
const confirmByPost = async (business: BusinessId, customer: string, recorded: { confirmation_sha256: string | null }, at: Instant, pool: pg.Pool = s.control) =>
	(await confirmEndpoint(pool, LINK_KEY, { method: "POST", url: new URL(confirmLink(CONFIRM, LINK_KEY, { business, customer, sha256: recorded.confirmation_sha256 ?? "" })).pathname }, at)).status;

// A race's own control pool, whose lock waits end, so a lost race fails rather than hangs.
const racingPool = () => {
	const u = new URL(s.url);
	u.username = "office_control";
	return new pg.Pool({ connectionString: u.toString(), max: 4, options: "-c lock_timeout=10s" });
};
// Waits until n control sessions wait on a lock.
async function untilWaiting(n: number, what: string): Promise<void> {
	for (let i = 0; ; i++) {
		if ((await s.admin.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and usename = 'office_control' and wait_event_type = 'Lock'")).rows[0].n >= n) return;
		if (i === 500) assert.fail(`${what} never waited`);
		await new Promise((r) => setTimeout(r, 20));
	}
}

test("G-23: a pending contact's link goes to the latest confirmed address, not an older one", async () => {
	const w = await world();
	const NEWER = "pat.newer@customer.example.net";
	assert.equal(await confirmByPost(w.business, "cus_1", await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T1 }), T1), 200);
	const pending = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEWER, at: hoursAfter(T1, 1) });
	assert.deepEqual(await contacts(w.business), [[OLD, "confirmed"], [NEW, "confirmed"], [NEWER, "pending"]]);
	const { request } = await w.approved({ body_sha256: pending.confirmation_sha256 });
	assert.deepEqual((await boundOf(request)).recipients, [NEW]);
});

test("G-23: a return to an address already on file is a contact change like any other", async () => {
	const w = await world();
	const first = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T1 });
	assert.equal(await confirmByPost(w.business, "cus_1", first, T1), 200);
	const T2 = hoursAfter(T1, 1);
	const back = await recordContact(s.control, { business: w.business, customer: "cus_1", address: OLD, at: T2 });
	assert.equal(back.state, "pending");
	assert.equal(await w.submit(), "contact_pending", "nothing but the link while the return is pending");
	assert.deepEqual((await boundOf((await w.approved({ body_sha256: back.confirmation_sha256 })).request)).recipients, [NEW], "the link goes to the latest confirmed address");
	assert.equal(await confirmByPost(w.business, "cus_1", back, T2), 200);
	assert.deepEqual((await boundOf((await w.approved()).request)).recipients, [OLD]);
	// And back again: an address confirmed twice is confirmed by its newest link, which is not its first one.
	const T3 = hoursAfter(T1, 2);
	const again = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T3 });
	assert.equal(again.state, "pending");
	assert.notEqual(again.confirmation_sha256, first.confirmation_sha256, "each change has its own confirmation");
	assert.equal(await confirmByPost(w.business, "cus_1", again, T3), 200);
	assert.deepEqual((await boundOf((await w.approved()).request)).recipients, [NEW]);
});

// rv1's H1, end to end through authority, the executor and the fake.
test("G-23: a link mailed for an earlier change confirms no later change to the same address", async () => {
	const w = await world();
	const X = "x@elsewhere.example.net";
	// Change 1 asks for X. Its link goes to OLD, and nobody posts it.
	const first = await recordContact(s.control, { business: w.business, customer: "cus_1", address: X, at: T1 });
	const one = await w.approved({ body_sha256: first.confirmation_sha256 });
	assert.equal(ok(await (await w.start()).execute(one.cap)).state, "succeeded");
	assert.deepEqual(w.fake.delivered[0]?.to, [OLD]);
	const mailedToOld = linkIn(w.fake.delivered[0]?.content, CONFIRM);
	// The customer moves to NEW, through OLD.
	assert.equal(await confirmByPost(w.business, "cus_1", await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: hoursAfter(T1, 1) }), hoursAfter(T1, 1)), 200);
	// Change 2 asks for X again. Its link goes to NEW.
	const again = await recordContact(s.control, { business: w.business, customer: "cus_1", address: X, at: hoursAfter(T1, 2) });
	assert.deepEqual((await boundOf((await w.approved({ body_sha256: again.confirmation_sha256 })).request)).recipients, [NEW]);
	// Change 1's link, mailed to OLD, is posted: change 2 stays pending, and only its own link, to NEW, goes.
	const before = await contacts(w.business);
	assert.equal((await confirmEndpoint(s.control, LINK_KEY, { method: "POST", url: new URL(mailedToOld).pathname }, hoursAfter(T1, 3))).status, 409);
	assert.deepEqual(await contacts(w.business), before, "nothing written");
	assert.equal(await w.submit(), "contact_pending");
	assert.deepEqual((await boundOf((await w.approved({ body_sha256: again.confirmation_sha256 })).request)).recipients, [NEW]);
});

// rv1's H2 and H3: the endpoint and control agree on the latest contact, so the POST never says mail goes to an address
// that control does not send to.
test("G-23: only the latest contact's link confirms; an earlier change's link answers that a newer change replaced it, and writes nothing", async () => {
	const B = "b@customer.example.net";
	const C = "c@customer.example.net";
	const T2 = hoursAfter(T1, 1);
	const T5 = hoursAfter(T1, 4);
	// H2: B, then C, both pending. B's link is posted.
	const h2 = await world();
	const b = await recordContact(s.control, { business: h2.business, customer: "cus_1", address: B, at: T1 });
	const c = await recordContact(s.control, { business: h2.business, customer: "cus_1", address: C, at: T2 });
	assert.equal(await h2.submit({ body_sha256: b.confirmation_sha256 }), "contact_pending", "B's body is no message once C is the latest");
	assert.equal(await confirmByPost(h2.business, "cus_1", b, T5), 409, "a newer change replaced B's");
	assert.deepEqual(await contacts(h2.business), [[OLD, "confirmed"], [B, "pending"], [C, "pending"]]);
	assert.equal(await h2.submit(), "contact_pending");
	assert.deepEqual((await boundOf((await h2.approved({ body_sha256: c.confirmation_sha256 })).request)).recipients, [OLD]);
	assert.equal(await confirmByPost(h2.business, "cus_1", c, T5), 200);
	assert.deepEqual((await boundOf((await h2.approved()).request)).recipients, [C]);
	// H3: B pending, then a return to OLD at the same instant, which is the latest. B's link is posted.
	const h3 = await world();
	const b3 = await recordContact(s.control, { business: h3.business, customer: "cus_1", address: B, at: T1 });
	const back = await recordContact(s.control, { business: h3.business, customer: "cus_1", address: OLD, at: T1 });
	assert.equal(await confirmByPost(h3.business, "cus_1", b3, T5), 409);
	assert.deepEqual(await contacts(h3.business), [[OLD, "confirmed"], [B, "pending"], [OLD, "pending"]]);
	assert.deepEqual((await boundOf((await h3.approved({ body_sha256: back.confirmation_sha256 })).request)).recipients, [OLD]);
	assert.equal(await confirmByPost(h3.business, "cus_1", back, T5), 200);
	assert.deepEqual((await boundOf((await h3.approved()).request)).recipients, [OLD]);
});

test("G-23: one confirmation names one contact: control cannot record a second contact under a confirmation on file", async () => {
	const w = await world();
	const pending = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T1 });
	await assert.rejects(
		s.control.query("insert into customer_contact (business, customer, address, state, recorded_at, confirmation_sha256) values ($1, 'cus_2', $2, 'pending', $3, $4)", [w.business, NEW, T1, pending.confirmation_sha256]),
		(e: { code?: string }) => e.code === "23505",
	);
});

// rv1's G1: a seq control chose could fail a later recordContact on the key, or win a tie at the latest instant.
test("G-23: the database numbers each contact; control cannot choose its seq", async () => {
	const w = await world();
	await assert.rejects(
		s.control.query("insert into customer_contact (seq, business, customer, address, state, recorded_at, confirmed_at) values (9000000000000000, $1, 'cus_1', 'z@customer.example.net', 'confirmed', $2, $2)", [w.business, T1]),
		(e: { code?: string }) => e.code === "42501",
	);
	assert.equal((await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T1 })).state, "pending");
});

test("G-23: of two contacts recorded at the same instant, the one recorded second is the latest", async () => {
	const w = await world();
	// An address that sorts after OLD, so neither the addresses' order nor an index on them decides.
	const pending = await recordContact(s.control, { business: w.business, customer: "cus_1", address: "zoe@customer.example.net", at: T0 });
	assert.equal(pending.state, "pending");
	assert.equal(await w.submit(), "contact_pending");
	assert.deepEqual((await boundOf((await w.approved({ body_sha256: pending.confirmation_sha256 })).request)).recipients, [OLD]);
});

// rv1's H4 and f1's F10: contact.ts and authority each write the order out, so this checks they agree where the order
// matters, at one instant and out of recorded_at order.
test("G-23: recordContact answers the latest contact as control routes mail, at one instant and out of order", async () => {
	const w = await world();
	const routes = async (answer: { address?: string; state: string; confirmation_sha256: string | null }, why: string) => {
		if (answer.state === "confirmed") return assert.deepEqual((await boundOf((await w.approved()).request)).recipients, [answer.address], why);
		assert.equal(await w.submit(), "contact_pending", why);
		assert.equal(await w.submit({ body_sha256: answer.confirmation_sha256 }), "ok", why);
	};
	// NEW at OLD's instant is the latest, and giving it again changes nothing.
	const tie = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T0 });
	await routes(tie, "at one instant");
	assert.deepEqual(await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T0 }), tie, "the latest contact given again");
	assert.equal(await confirmByPost(w.business, "cus_1", tie, T1), 200);
	// B, given before every contact on file, stays history: NEW is still the latest.
	const early = await recordContact(s.control, { business: w.business, customer: "cus_1", address: "b@customer.example.net", at: hoursAfter(T0, -1) });
	await routes(early, "out of order");
	assert.deepEqual((await boundOf((await w.approved()).request)).recipients, [NEW]);
	assert.deepEqual(await contacts(w.business), [["b@customer.example.net", "pending"], [OLD, "confirmed"], [NEW, "confirmed"]], "B is kept, as history");
});

test("G-23: two first contacts given at once: one is the contact on file, and the other waits for its link", async () => {
	const w = await world();
	const racing = racingPool();
	// SHARE on customer_contact lets a call read the table but not insert, so neither call can insert before both have
	// had their chance to read it.
	const hold = await s.admin.connect();
	try {
		await hold.query("begin");
		await hold.query("lock table customer_contact in share mode");
		const both = Promise.all(["a@customer.example.net", "b@customer.example.net"].map((address) => recordContact(racing, { business: w.business, customer: "cus_2", address, at: T1 })));
		await untilWaiting(2, "the two calls");
		await hold.query("commit");
		assert.deepEqual((await both).map((r) => r.state).sort(), ["confirmed", "pending"]);
	} finally {
		hold.release();
		await close(racing);
	}
});

// rv2's E2: the update confirms only a pending row, so a second POST that read the row before the first committed
// cannot rewrite confirmed_at, with or without the chain heads' lock.
test("G-23: two POSTs of one link confirm its contact once, at the first POST's time", async () => {
	const w = await world();
	const pending = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T1 });
	const racing = racingPool();
	// A row lock on the pending contact holds the first POST's update, and the second POST queues behind the first.
	const hold = await s.admin.connect();
	try {
		await hold.query("begin");
		await hold.query("select from customer_contact where business = $1 and address = $2 for update", [w.business, NEW]);
		const first = confirmByPost(w.business, "cus_1", pending, hoursAfter(T1, 1), racing);
		await untilWaiting(1, "the first POST");
		const second = confirmByPost(w.business, "cus_1", pending, hoursAfter(T1, 2), racing);
		await untilWaiting(2, "the second POST");
		await hold.query("commit");
		assert.deepEqual(await Promise.all([first, second]), [200, 200]);
	} finally {
		hold.release();
		await close(racing);
	}
	const rows = (await s.admin.query("select state, confirmed_at from customer_contact where business = $1 and address = $2", [w.business, NEW])).rows;
	assert.deepEqual(rows.map((r) => [r.state, r.confirmed_at.toISOString()]), [["confirmed", hoursAfter(T1, 1)]]);
});

// The chain heads' lock also carries the write freeze around a restore: no external write goes until verification passes.
test("G-23: a POST while writes are frozen confirms nothing", async () => {
	const w = await world();
	const pending = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T1 });
	await s.admin.query("update write_freeze set frozen = true");
	try {
		await assert.rejects(confirmByPost(w.business, "cus_1", pending, T1), /writes are frozen/);
	} finally {
		await s.admin.query("update write_freeze set frozen = false");
	}
	assert.deepEqual(await contacts(w.business), [[OLD, "confirmed"], [NEW, "pending"]]);
});

// The adapter with its write's body changed after it was built, as a faulty or hostile adapter change would.
const tampered = (a: Adapter, edit: (b: Record<string, any>) => void): Adapter => ({
	...a,
	async write(action, key): Promise<Call> {
		const c = await a.write(action, key);
		const body = structuredClone(c.body) as Record<string, any>;
		edit(body);
		return { ...c, body };
	},
});

test("Unit: a send that sets any suppression bypass flag is refused before the provider call", async () => {
	const w = await world();
	for (const [k, enable] of [...BYPASS.map((k) => [k, true] as const), ["bypass_list_management", false] as const, ["bypass_some_new_filter", true] as const]) {
		const { request, cap } = await w.approved();
		const ex = await w.start(w.fake, { adapter: tampered(w.adapter, (b) => (b.mail_settings[k] = { enable })) });
		assert.equal(reason(await ex.execute(cap)), "disallowed", `${k} ${enable}`);
		assert.equal(await calls(request), 0, "no provider.called");
	}
	// A confirmation link is checked like any other send.
	const pending = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T1 });
	const { request, cap } = await w.approved({ body_sha256: pending.confirmation_sha256 });
	const ex = await w.start(w.fake, { adapter: tampered(w.adapter, (b) => (b.mail_settings.bypass_list_management = { enable: true })) });
	assert.equal(reason(await ex.execute(cap)), "disallowed", "a confirmation link");
	assert.equal(await calls(request), 0, "no provider.called");
	assert.equal(w.fake.received.length, 0, "nothing reached SendGrid");
});

test("Unit: a body without the footer or the unsubscribe link is refused before the provider call", async () => {
	const w = await world();
	const link = (b: Record<string, any>) => /^Unsubscribe: (\S+)$/m.exec(b.content[0].value)?.[1] ?? "";
	const edits: [string, (b: Record<string, any>) => void][] = [
		["no unsubscribe link", (b) => (b.content[0].value = b.content[0].value.replace(link(b), "https://mail.example.com/elsewhere"))],
		["no disclosure", (b) => (b.content[0].value = b.content[0].value.replace(FOOTER.disclosure, ""))],
		["no postal address", (b) => (b.content[0].value = b.content[0].value.replace(FOOTER.postal_address, ""))],
		["no one-click header", (b) => delete b.headers["List-Unsubscribe-Post"]],
		["an html part without them", (b) => b.content.push({ type: "text/html", value: "<p>It arrives on Friday.</p>" })],
	];
	for (const [why, edit] of edits) {
		const { request, cap } = await w.approved();
		assert.equal(reason(await (await w.start(w.fake, { adapter: tampered(w.adapter, edit) })).execute(cap)), "disallowed", why);
		assert.equal(await calls(request), 0, why);
	}
	const noFooter = sendgrid({ ...w.config, footer: () => null });
	const { request, cap } = await w.approved();
	assert.equal(reason(await (await w.start(w.fake, { adapter: noFooter })).execute(cap)), "disallowed");
	assert.equal(await calls(request), 0);
	assert.equal(w.fake.received.length, 0, "nothing reached SendGrid");
});

// The business's state alone, past the venture transition trigger, which these tests are not about.
async function moveTo(business: BusinessId, state: string) {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session_replication_role = replica");
		await c.query("update business set state = $1 where id = $2", [state, business]);
		await c.query("commit");
	} finally {
		c.release();
	}
}

test("L69: an incubating venture's approved or tested SendGrid connector, which the executor serves, sends its transactional mail, and a campaign still asks the launch gate", async () => {
	const w = await world("approved");
	const customer = newId("customer");
	await recordContact(s.control, { business: w.business, customer, address: OLD, at: T0 });
	const stripe = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'approved')", [stripe, w.business]);
	await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at, customer, order_ref) values ($1, 'evt_L69a', $2, $3, 'charge.succeeded', 'ch_L69a', 2900, $4, $5, 'ord-L69-a')", [stripe, w.entity, w.business, T0, customer]);
	const delivery = { to: { customer }, purpose: { transactional: { order: "ord-L69-a" } } };
	w.gate.blockers.push("terms");
	assert.equal(await w.submit(delivery), "ok", "the venture's first message is its delivery, which no launch blocker stops");
	assert.equal(await w.submit({ to: { customer }, purpose: "campaign" }), "launch_gate");
	assert.deepEqual(w.gate.asked, [w.business], "only the campaign asked the gate");
	await s.admin.query("update connector set state = 'tested' where id = $1", [w.connector]);
	assert.equal(await w.submit(delivery), "ok");
	// Once the venture launches, only a live connector sends.
	await moveTo(w.business, "operating");
	assert.equal(await w.submit(delivery), "no_sender");
	assert.equal(SERVED, SERVES, "control's sender rule reads the connectors the executor serves");
});

test("no_sender: refused while the business has no live SendGrid connector, and not once it has one", async () => {
	const w = await world(null);
	assert.equal(await w.submit(), "no_sender");
	assert.equal(await w.submit({ data: ["public"] }), "no_sender");
	// A confirmation link too: approved without a sender, it would wait at the executor with no connector to leave by.
	await recordContact(s.control, { business: w.business, customer: "cus_2", address: OLD, at: T0 });
	const pending = await recordContact(s.control, { business: w.business, customer: "cus_2", address: NEW, at: T1 });
	assert.equal(await w.submit({ to: { customer: "cus_2" }, body_sha256: pending.confirmation_sha256 }), "no_sender");
	// A connector of another provider, another business's live SendGrid connector, or one not yet live is no sender.
	const mail = newId("connector") as ConnectorId;
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [mail, w.business]);
	const other = await world();
	assert.equal(await other.submit(), "ok");
	assert.equal(await w.submit(), "no_sender");
	// A live venture's connector that is not yet live sends nothing (L69: only an incubating venture's launch test may).
	await moveTo(w.business, "operating");
	const connector = newId("connector") as ConnectorId;
	for (const state of ["proposed", "approved", "tested"]) {
		await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'sendgrid', $3) on conflict (id) do update set state = $3", [connector, w.business, state]);
		assert.equal(await w.submit(), "no_sender", state);
	}
	await s.admin.query("update connector set state = 'live' where id = $1", [connector]);
	// This executor has no Microsoft 365 adapter to load.
	await s.admin.query("update connector set state = 'revoked' where id = $1", [mail]);
	const { cap } = await w.approved();
	assert.equal(await w.submit(), "ok");
	// Revoked after its capability was issued: the executor has no connector to send it through.
	await s.admin.query("update connector set state = 'revoked' where id = $1", [connector]);
	assert.equal(await w.submit(), "no_sender");
	assert.equal(reason(await (await w.start()).execute(cap)), "no_connector");
	await s.admin.query("update connector set state = 'live' where id = $1", [connector]);
	assert.equal(ok(await (await w.start()).execute(cap)).state, "succeeded");
	assert.deepEqual(w.fake.delivered.map((m) => m.to), [[OLD]]);
});

test("a new message leaves only through its own business's SendGrid connector, never another business's of the entity", async () => {
	const w = await world(null);
	const sibling = newId("business") as BusinessId;
	const theirs = newId("connector") as ConnectorId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Sibling')", [sibling, w.entity]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'sendgrid', 'live')", [theirs, sibling]);
	assert.equal(await w.submit(), "no_sender", "the sibling's sender is not this business's");
	const ours = newId("connector") as ConnectorId;
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'sendgrid', 'live')", [ours, w.business]);
	const { request, cap } = await w.approved();
	await s.admin.query("update connector set state = 'revoked' where id = $1", [ours]);
	assert.equal(reason(await (await w.start()).execute(cap)), "no_connector");
	await s.admin.query("update connector set state = 'live' where id = $1", [ours]);
	assert.equal(ok(await (await w.start()).execute(cap)).state, "succeeded");
	assert.deepEqual((await s.admin.query("select result ->> 'connector' as c from receipt where action_request = $1", [request])).rows.map((r) => r.c), [ours]);
});

test("a new message leaves through its business's SendGrid connector, not the business's live Microsoft 365 connector that loads first", async () => {
	const w = await world(null);
	// A minute older, so its id sorts first and the executor loads it first.
	const mail = newId("connector").replace(/_.*/, `_${ulid(Date.now() - 60_000)}`) as ConnectorId;
	const ours = newId("connector") as ConnectorId;
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live'), ($3, $2, 'sendgrid', 'live')", [mail, w.business, ours]);
	const m365 = m365Mail({ body: approvedBody(execPool), footer: () => FOOTER, unsubscribe: { base: UNSUBSCRIBE, key: LINK_KEY }, manifest: { account: { ...(M365.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } } });
	const ex = await w.start(w.fake, { others: [["m365-mail", m365]] });
	assert.deepEqual((await ex.load()).loaded, [mail, ours]);
	const { request, cap } = await w.approved();
	assert.equal(ok(await ex.execute(cap)).state, "succeeded");
	assert.deepEqual(w.fake.delivered.map((m) => m.to), [[OLD]]);
	assert.deepEqual((await s.admin.query("select result ->> 'connector' as c from receipt where action_request = $1", [request])).rows.map((r) => r.c), [ours]);
});

test("the launch gate: a new message other than a confirmation link is refused while the gate names a blocker, or when control has no gate", async () => {
	const w = await world();
	w.gate.blockers = ["no_pass:refund_policy"];
	assert.equal(await w.submit(), "launch_gate");
	w.gate.blockers = [];
	assert.equal(await w.submit(), "ok");
	const noGate = authority({ pool: s.control, entity: w.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	const task = (await s.admin.query("select id from task where business = $1 limit 1", [w.business])).rows[0].id;
	assert.equal(reason(await noGate.submit({ requester: w.role.worker, task, draft: w.draft(), at: T1 })), "launch_gate");
	const pending = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: T1 });
	assert.equal(reason(await noGate.submit({ requester: w.role.worker, task, draft: w.draft({ body_sha256: pending.confirmation_sha256 }), at: T1 })), "ok", "a confirmation link needs no gate");
});

test("G-50: a new message's one-click unsubscribe link writes a suppression row, and the next send is refused before the provider call", async () => {
	const w = await world();
	assert.equal(ok(await (await w.start()).execute((await w.approved()).cap)).state, "succeeded");
	const header = w.fake.delivered[0]?.headers["List-Unsubscribe"] ?? "";
	const link = header.slice(1, -1);
	assert.equal(link, linkIn(w.fake.delivered[0]?.content, UNSUBSCRIBE));
	// The RFC 8058 one-click POST a mailbox provider sends to the header's URL.
	assert.equal((await unsubscribeEndpoint(s.control, LINK_KEY, { method: "POST", url: link }, T1)).status, 200);
	assert.deepEqual((await s.admin.query("select address from mail_suppression where business = $1", [w.business])).rows.map((r) => r.address), [OLD]);
	const next = await w.approved();
	const received = w.fake.received.length;
	assert.equal(reason(await (await w.start()).execute(next.cap)), "suppressed");
	assert.deepEqual([w.fake.received.length, await calls(next.request)], [received, 0]);
});

test("G-16: a send whose answer was lost, and whose activity shows late, is found by its key exactly once, and never resent", async () => {
	const w = await world();
	const { request, cap } = await w.approved();
	w.fake.lose = 1;
	w.fake.hidden = 2;
	assert.equal(ok(await (await w.start()).execute(cap)).state, "succeeded");
	assert.equal(w.fake.delivered.length, 1);
	assert.deepEqual(
		w.fake.received.map((r) => r.method),
		["POST", "GET", "GET", "GET"],
	);
	assert.deepEqual(await receipts(request), [
		["mail.send", "no_response", "result_unknown"],
		["messages.lookup", "no_effect", null],
		["messages.lookup", "no_effect", null],
		["messages.lookup", "effect", "effect_found"],
	]);
	assert.equal(await calls(request), 4, "one provider.called per call, each committed before it");
});

test("a send SendGrid answers with a 5xx is looked up by its key; one it refuses with a 4xx ends with no effect and is never resent", async () => {
	const w = await world();
	const late = await w.approved();
	const fails: Transport = {
		async send(r) {
			const answer = await w.fake.send(r);
			if (r.method === "POST") throw Object.assign(new Error("service unavailable"), { status: 503 });
			return answer;
		},
	};
	assert.equal(ok(await (await w.start(fails)).execute(late.cap)).state, "succeeded");
	const sent = (await s.admin.query("select result from receipt where action_request = $1 and result ->> 'operation' = 'mail.send'", [late.request])).rows[0]?.result;
	assert.deepEqual([sent?.answer, sent?.status, sent?.trigger], ["refused", 503, "result_unknown"]);
	assert.deepEqual((await receipts(late.request)).at(-1), ["messages.lookup", "effect", "effect_found"]);

	const refused = await w.approved();
	w.fake.refuse = 400;
	assert.equal(ok(await (await w.start()).execute(refused.cap)).state, "failed");
	assert.deepEqual(await receipts(refused.request), [["mail.send", "refused", "no_effect_confirmed"]]);
	assert.equal(w.fake.delivered.length, 1);
	assert.equal(w.fake.received.filter((r) => r.method === "POST").length, 2, "never resent");
});

test("L47 (G-25): a new message's stored action binds the contact row control chose and its address's SHA-256, which the digest covers", async () => {
	const w = await world();
	const { request } = await w.approved();
	const q = (await s.admin.query("select digest, action from action_request where id = $1", [request])).rows[0];
	const row = (await s.admin.query("select seq::text as seq from customer_contact where business = $1 and customer = 'cus_1'", [w.business])).rows[0];
	assert.deepEqual([q.action.contact, q.action.recipient_sha256, q.action.thread], [row.seq, sha256(OLD), null]);
	assert.equal("recipients" in q.action, false);
	assert.equal(q.digest, digestOf(q.action));
	assert.notEqual(digestOf({ ...q.action, recipient_sha256: sha256(NEW) }), q.digest, "another address is another digest");
	assert.notEqual(digestOf({ ...q.action, contact: String(Number(row.seq) + 1) }), q.digest, "another row is another digest");
});

test("L47 (G-23): a contact change after the approval leaves the approved message bound to the approved address, and while it is pending only its confirmation leaves, to the confirmed address", async () => {
	const w = await world();
	const earlier = await w.approved();
	const pending = await recordContact(s.control, { business: w.business, customer: "cus_1", address: NEW, at: hoursAfter(T1, 1) });
	assert.equal(await w.submit(), "contact_pending", "no other message while the change is pending");
	const confirmation = await w.approved({ body_sha256: pending.confirmation_sha256 });
	assert.deepEqual((await boundOf(confirmation.request)).recipients, [OLD]);
	const ex = await w.start();
	assert.equal(ok(await ex.execute(confirmation.cap)).state, "succeeded");
	// The customer confirms the new address. The message approved before the change still goes where its approver
	// approved: its row never changes, since no row is ever removed or rewritten.
	assert.equal(await confirmByPost(w.business, "cus_1", pending, hoursAfter(T1, 2)), 200);
	assert.deepEqual(await contacts(w.business), [[OLD, "confirmed"], [NEW, "confirmed"]]);
	assert.equal(ok(await ex.execute(earlier.cap)).state, "succeeded");
	assert.deepEqual(w.fake.delivered.map((m) => m.to), [[OLD], [OLD]]);
	assert.deepEqual((await boundOf((await w.approved()).request)).recipients, [NEW], "a message approved after the change binds the new row");
});

test("L47: a contact row that no longer holds the approved address, or is gone, makes no provider call", async () => {
	const w = await world();
	const changed = await w.approved();
	// The test rewrites and removes the row as the table's owner, which no process role can do.
	await s.admin.query("update customer_contact set address = 'other@customer.example.net' where seq = $1", [(await actionOf(changed.request)).contact]);
	assert.equal(reason(await (await w.start()).execute(changed.cap)), "recipient_mismatch");
	const gone = await w.approved();
	await s.admin.query("delete from customer_contact where seq = $1", [(await actionOf(gone.request)).contact]);
	assert.equal(reason(await (await w.start()).execute(gone.cap)), "recipient_missing");
	assert.deepEqual([w.fake.received.length, await calls(changed.request), await calls(gone.request)], [0, 0, 0]);
});

test("L51: the executor's role reads only a contact row's business, customer, seq and address, and changes none", async () => {
	const w = await world();
	const seq = (await actionOf((await w.approved()).request)).contact;
	const read = await execPool.query("select business, customer, seq::text as seq, address from customer_contact where business = $1 and seq = $2", [w.business, seq]);
	assert.deepEqual(read.rows, [{ business: w.business, customer: "cus_1", seq, address: OLD }]);
	for (const column of ["state", "recorded_at", "confirmed_at", "confirmation_sha256"])
		await assert.rejects(execPool.query(`select ${column} from customer_contact where business = $1`, [w.business]), /permission denied/, column);
	await assert.rejects(execPool.query("update customer_contact set address = $1 where business = $2", [NEW, w.business]), /permission denied/);
	await assert.rejects(execPool.query("delete from customer_contact where business = $1", [w.business]), /permission denied/);
});
