// The executor entry (build plan PR-09a) against Postgres and the fake Graph tenant: each inbound call's provider.called
// row commits before its send (G-70), the subscription writes record without a capability once 0020 drops their
// capability_operation rows, the start runs recover() before any capability, and the mail host serves the webhook and
// the unsubscribe endpoint together.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/executor/entry.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { after, before, test } from "../db/db-test.ts";
import type { RoleTitle } from "../core/authority/kinds.ts";
import { signDocument } from "../core/authority/signed.ts";
import { type BusinessId, type ConnectorId, type LegalEntityId, newId, type RoleId, type TaskId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { authority } from "../control/authority/authority.ts";
import { keepSubscriptions } from "../control/loop/mail.ts";
import { close, fund, hoursAfter, type Scratch, scratch, vectors, type World } from "../control/treasury/fixture.ts";
import { openTreasury, treasury } from "../control/treasury/treasury.ts";
import { FakeGraph } from "../connectors/m365-mail/fake.ts";
import { MANIFEST, m365Mail, sha256 } from "../connectors/m365-mail/mail.ts";
import { approvedBody } from "../connectors/m365-mail/store.ts";
import { unsubscribeEndpoint, unsubscribeLink } from "../connectors/m365-mail/unsubscribe.ts";
import { type Request, requestDigest, type Transport } from "./connector.ts";
import { mailInbound, start, withInboundWrites } from "./entry.ts";
import { Unsent } from "./executor.ts";
import { virtualClock } from "./fake.ts";
import { mailHost } from "./host.ts";

const operating = JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 86_400_000).toISOString() as Instant;
const T1 = hoursAfter(T0, 1);
const WEEK = hoursAfter(T0, 24 * 7);
const A = "support@a.example.com";
const TOKEN = "fixture-token-a";
const BODY = "Thanks for writing. Your order ships tomorrow.";
const NOTIFY = "https://hooks.example.com/graph/notify";
const UNSUBSCRIBE = "https://hooks.example.com/unsubscribe";
const KEY = Buffer.from("fixture unsubscribe key, never a real one");
const DEV = { environment: "development", account: { ...(MANIFEST.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } };
const TITLES: RoleTitle[] = ["owner", "ceo", "director", "gm", "worker", "controller", "compliance", "independent_reviewer"];
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason}`));

let s: Scratch;
let execPool: pg.Pool;
let execUrl: string;
before(async () => {
	s = await scratch("entry");
	const u = new URL(s.url);
	u.username = "office_executor";
	execUrl = u.toString();
	execPool = new pg.Pool({ connectionString: execUrl, max: 4 });
});
after(async () => {
	await close(execPool);
	await s.drop();
});

async function world() {
	const entity = newId("legal_entity") as LegalEntityId;
	const business = newId("business") as BusinessId;
	const task = newId("task") as TaskId;
	const tty = newId("task_type");
	// Each world's fake tenant numbers its subscriptions from one, and the host reads every stored subscription.
	await s.admin.query("delete from mail_subscription");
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
	await s.control.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, $3) on conflict do nothing", [sha256(BODY), BODY, T0]);
	const fake = new FakeGraph(new Map([[TOKEN, [A]]]));
	fake.deliver(A, { id: `msg-${business}`, internetMessageId: "<1@sender.example.net>", from: "pat@sender.example.net", subject: "Where is my order?", body: "Hello", receivedDateTime: T0 });
	const adapter = withInboundWrites(m365Mail({ body: approvedBody(execPool), footer: () => ({ disclosure: "Written by an AI agent.", postal_address: "1 Example Way" }), unsubscribe: { base: UNSUBSCRIBE, key: KEY }, manifest: DEV }));

	// The executor process as the entry starts it: its connectors, then recover().
	const boot = (transport: Transport = fake, pool: pg.Pool = execPool) =>
		start({
			pool,
			entity,
			environment: "development",
			controlKey: signing.publicKey,
			adapters: new Map([["m365-mail", adapter]]),
			vault: async (_c, ref) => ({ ref, environment: "development", secret: TOKEN }),
			transport,
			clock: virtualClock(new Date(Date.parse(T1) + 1000).toISOString()),
			lookupEveryMs: 60_000,
		});
	const inbound = (ex: Awaited<ReturnType<typeof boot>>["executor"], pool: pg.Pool = execPool) => mailInbound({ pool, executor: ex, manifest: adapter.parsed, notificationUrl: NOTIFY, now: () => T1, mailboxes: async () => [{ connector, mailbox: A }] });

	async function approved(lead = `msg-${business}`) {
		const draft = { kind: "mail.send", entity, business, to: { lead }, body_sha256: sha256(BODY), data: ["business_internal"], expires_at: WEEK };
		const sub = ok(await a.submit({ requester: role.worker, task, draft, at: T1 }));
		const title = (sub.approvers[0] ?? "gm") as RoleTitle;
		ok(await a.decide({ request: sub.request, approver: role[title], outcome: { outcome: "approved", expires_at: WEEK }, at: T1 }));
		ok(await a.reserve({ request: sub.request, at: T1 }));
		return { request: sub.request, cap: ok(await a.issue({ request: sub.request, at: T1 })) };
	}
	return { entity, business, role, a, connector, fake, adapter, boot, inbound, approved };
}

// A transport that, as each request leaves, reads whether its provider.called row has committed: the admin pool sees
// only committed rows.
function witnessing(fake: FakeGraph, seen: string[]): Transport {
	return {
		async send(r: Request) {
			const row = (await s.admin.query("select payload ->> 'operation' as op from event where type = 'provider.called' and payload ->> 'request_sha256' = $1", [requestDigest(r)])).rows[0];
			seen.push(row ? `${row.op} recorded` : `${r.method} ${r.path} unrecorded`);
			return fake.send(r);
		},
	};
}

test("G-70: each inbound call, the delta reads and both subscription writes, commits its provider.called row before it is sent", async () => {
	const w = await world();
	const seen: string[] = [];
	const { executor } = await w.boot(witnessing(w.fake, seen));
	const io = w.inbound(executor);
	const sub = await io.subscribe({ connector: w.connector, mailbox: A, folder: "inbox" });
	assert.equal((await io.subscriptions()).length, 1);
	assert.equal(sub.client_state_sha256, sha256(w.fake.subscriptions.get(sub.id)?.clientState ?? ""), "only the clientState's SHA-256 is stored");
	assert.equal(await io.resync({ connector: w.connector, mailbox: A, folder: "inbox" }), 1);
	await io.renew(sub);
	assert.deepEqual(seen, ["subscription.create recorded", "messages.delta recorded", "subscription.renew recorded"]);
	// The subscription writes record without an action request: 0020 dropped their capability_operation rows.
	const called = (await s.admin.query("select payload from event where entity = $1 and type = 'provider.called' order by seq", [w.entity])).rows.map((r) => r.payload);
	assert.deepEqual(called.map((p) => [p.operation, p.action_request ?? null]), [["subscription.create", null], ["messages.delta", null], ["subscription.renew", null]]);
	assert.ok(Date.parse((await io.subscriptions())[0]?.expires_at ?? "") > Date.parse(sub.expires_at) - 1, "the renewal stored Graph's new expiry");
	// Any other mail write still needs a capability.
	assert.deepEqual(await executor.call(w.connector, { operation: "draft.delete", params: { mailbox: A, message: "m" }, query: {}, body: null, key: null }), { ok: false, reason: "disallowed" });
});

// L75: subscriptions() reads every stored subscription and names each with its own connector's business, by the join on
// the connector, so the cycle's `skipped` names the right venture. It refuses none: a connector of another business, or
// of another entity's business, is named with that business, and keepSubscriptions then skips it as unserved.
test("L75: the entry names each subscription with its own connector's business, a connector of another entity's business included", async () => {
	const w = await world();
	const { executor } = await w.boot();
	const io = w.inbound(executor);
	await io.subscribe({ connector: w.connector, mailbox: A, folder: "inbox" });
	const [otherEntity, other, theirs] = [newId("legal_entity"), newId("business"), newId("connector")];
	await s.admin.query("insert into entity values ($1, 'Other LLC')", [otherEntity]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other')", [other, otherEntity]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [theirs, other]);
	await s.admin.query("insert into mail_subscription values ('sub-other-a', $1, $2, 'inbox', $3, $4)", [theirs, A, WEEK, "c".repeat(64)]);
	const named = new Map((await io.subscriptions()).map((x) => [x.connector as string, x.business]));
	assert.deepEqual(named, new Map([[w.connector as string, w.business as string], [theirs, other]]));
});

test("the entry's start runs recover() before any capability: a reply a crash left claimed is resolved and its draft deleted", async () => {
	const w = await world();
	const { executor } = await w.boot();
	await w.inbound(executor).resync({ connector: w.connector, mailbox: A, folder: "inbox" });
	const { cap } = await w.approved();
	class Crash extends Error {}
	// The process dies once Graph's reply draft is recorded, before the draft's update leaves.
	const crashing: Transport = {
		async send(r: Request) {
			if (r.method === "PATCH") throw new Crash("the executor process died");
			return w.fake.send(r);
		},
	};
	await assert.rejects((await w.boot(crashing)).executor.execute(cap), Crash);
	assert.equal(w.fake.drafts.size, 1);
	const started = await w.boot();
	assert.deepEqual(started.recovered.map((o) => o.outcome.state), ["failed"]);
	assert.deepEqual(started.failed, []);
	assert.equal(w.fake.drafts.size, 0, "the draft the crash left is deleted");
	assert.equal(w.fake.sent.length, 0);
	assert.deepEqual((await w.boot()).recovered, [], "the next start finds nothing to recover");
});

test("the entry's start keeps the capabilities that did recover when another's recovery throws", async () => {
	const w = await world();
	const second = `msg-2-${w.business}`;
	w.fake.deliver(A, { id: second, internetMessageId: "<2@sender.example.net>", from: "lee@sender.example.net", subject: "A refund?", body: "Hi", receivedDateTime: T0 });
	await w.inbound((await w.boot()).executor).resync({ connector: w.connector, mailbox: A, folder: "inbox" });
	class Crash extends Error {}
	const crashing: Transport = { send: async (r: Request) => (r.method === "PATCH" ? Promise.reject(new Crash("the executor process died")) : w.fake.send(r)) };
	const crashed = (await w.boot(crashing)).executor;
	for (const { cap } of [await w.approved(), await w.approved(second)]) await assert.rejects(crashed.execute(cap), Crash);
	assert.equal(w.fake.drafts.size, 2);
	// The first draft's delete fails with an error the executor cannot classify; the other capability recovers.
	let thrown = false;
	const flaky: Transport = { send: async (r: Request) => (r.method === "DELETE" && !thrown ? ((thrown = true), Promise.reject(new Error("socket closed"))) : w.fake.send(r)) };
	const started = await w.boot(flaky);
	assert.deepEqual([started.recovered.map((o) => o.outcome.state), started.failed.length], [["failed"], 1]);
	assert.match(started.failed[0]?.message ?? "", /socket closed/);
	assert.equal(w.fake.drafts.size, 1);
	// The one that threw stays claimed, and the next start recovers it.
	assert.deepEqual((await w.boot()).recovered.map((o) => o.outcome.state), ["failed"]);
	assert.equal(w.fake.drafts.size, 0);
});

test("the mail host serves the webhook and the unsubscribe endpoint together: a verified notification runs a delta round after its answer", async () => {
	const w = await world();
	const { executor } = await w.boot();
	const io = w.inbound(executor);
	const sub = await io.subscribe({ connector: w.connector, mailbox: A, folder: "inbox" });
	const failures: unknown[] = [];
	const host = mailHost({
		notifyPath: "/graph/notify",
		unsubscribePath: "/unsubscribe",
		subscriptions: io.subscriptions,
		wake: io.wake,
		unsubscribe: (req, at) => unsubscribeEndpoint(s.control, KEY, req, at),
		now: () => T1,
		failed: (e) => failures.push(e),
	});
	const validation = await host({ method: "POST", url: "/graph/notify?validationToken=abc%20123", body: "" });
	assert.deepEqual(validation.page, { status: 200, contentType: "text/plain", body: "abc 123" });
	const clientState = w.fake.subscriptions.get(sub.id)?.clientState;
	const forged = await host({ method: "POST", url: "/graph/notify", body: JSON.stringify({ value: [{ subscriptionId: sub.id, clientState: "guess" }] }) });
	assert.equal(forged.page.status, 202);
	const calls = w.fake.calls.length;
	await forged.after();
	assert.equal(w.fake.calls.length, calls, "a forged notification wakes nothing");
	const real = await host({ method: "POST", url: "/graph/notify", body: JSON.stringify({ value: [{ subscriptionId: sub.id, clientState }] }) });
	assert.equal(real.page.status, 202);
	assert.equal((await s.admin.query("select count(*)::int as n from mail_message where connector = $1", [w.connector])).rows[0].n, 0, "answered before the round");
	await real.after();
	assert.equal((await s.admin.query("select count(*)::int as n from mail_message where connector = $1", [w.connector])).rows[0].n, 1);
	// A removed subscription is replaced and the folder resynced.
	await (await host({ method: "POST", url: "/graph/notify", body: JSON.stringify({ value: [{ subscriptionId: sub.id, clientState, lifecycleEvent: "subscriptionRemoved" }] }) })).after();
	assert.equal((await io.subscriptions()).length, 2);
	assert.deepEqual(failures, []);
	// The unsubscribe link: a GET shows the form and writes nothing; the POST writes mail_suppression as office_control.
	const path = new URL(unsubscribeLink(UNSUBSCRIBE, KEY, { business: w.business, address: "pat@sender.example.net" })).pathname;
	assert.equal((await host({ method: "GET", url: path, body: "" })).page.status, 200);
	assert.equal((await s.admin.query("select count(*)::int as n from mail_suppression where business = $1", [w.business])).rows[0].n, 0);
	assert.equal((await host({ method: "POST", url: path, body: "List-Unsubscribe=One-Click" })).page.status, 200);
	assert.equal((await s.admin.query("select count(*)::int as n from mail_suppression where business = $1", [w.business])).rows[0].n, 1);
	assert.equal((await host({ method: "GET", url: "/elsewhere", body: "" })).page.status, 404);
});

test("the mail.subscriptions cycle renews a subscription due for renewal and replaces an expired one, through the entry", async () => {
	const w = await world();
	const { executor } = await w.boot();
	const io = w.inbound(executor);
	const sub = await io.subscribe({ connector: w.connector, mailbox: A, folder: "inbox" });
	assert.deepEqual(await keepSubscriptions(io, T1), { renewed: 0, created: 0 });
	assert.deepEqual(await keepSubscriptions(io, hoursAfter(sub.expires_at, -2)), { renewed: 1, created: 0 });
	const renewed = (await io.subscriptions())[0];
	assert.deepEqual(await keepSubscriptions(io, hoursAfter(renewed?.expires_at ?? T1, 1)), { renewed: 0, created: 1 });
	assert.equal((await io.subscriptions()).length, 2);
});

// Last: the owner stop it places covers the whole portfolio in this scratch database.
test("G-70: graph().send sends a call only after its record, and once", async () => {
	const w = await world();
	const { executor } = await w.boot();
	const g = executor.graph(w.connector);
	const delta = () => ({ operation: "messages.delta", params: { mailbox: A, folder: "inbox" }, query: {}, body: null, key: null });
	const before = w.fake.calls.length;
	const unrecorded = (e: unknown) => e instanceof Unsent && e.reason === "not_recorded";
	await assert.rejects(g.send(delta()), unrecorded);
	assert.equal(w.fake.calls.length, before, "a call with no record is not sent");
	const call = delta();
	await g.record(call);
	await g.send(call);
	assert.equal(w.fake.calls.length, before + 1);
	await assert.rejects(g.send(call), unrecorded);
	assert.equal(w.fake.calls.length, before + 1, "a recorded call is sent once");
	// Each record allows one send: an equal call that was not itself recorded is not sent.
	await assert.rejects(g.send(delta()), unrecorded);
	assert.equal(w.fake.calls.length, before + 1);
});

test("G-70: with the database unreachable, or under an owner stop, the executor entry sends no inbound call", async () => {
	const w = await world();
	const { executor } = await w.boot();
	const io = w.inbound(executor);
	const sub = await io.subscribe({ connector: w.connector, mailbox: A, folder: "inbox" });
	const before = w.fake.calls.length;
	// An executor whose own connection to the database is gone cannot commit a record, so it sends nothing.
	const own = new pg.Pool({ connectionString: execUrl, max: 1 });
	const cut = w.inbound((await w.boot(w.fake, own)).executor);
	await own.end();
	await assert.rejects(cut.renew(sub));
	await assert.rejects(cut.resync({ connector: w.connector, mailbox: A, folder: "inbox" }));
	assert.equal(w.fake.calls.length, before, "no call left without its record");
	ok(await w.a.stop({ scope: { scope: "portfolio" }, owner: w.role.owner, at: T1 }));
	await assert.rejects(io.renew(sub), (e: unknown) => e instanceof Unsent && e.reason === "blocked");
	await assert.rejects(io.resync({ connector: w.connector, mailbox: A, folder: "inbox" }), (e: unknown) => e instanceof Unsent && e.reason === "blocked");
	assert.equal(w.fake.calls.length, before);
});
