// The connector against the fake Graph, without a database: the manifest, the data-flow check and the footer (the
// build plan's Unit item, G-50), delta paging and its links, notifications, and mailbox isolation.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActionOf, Addressed } from "../../core/authority/action.ts";
import { liveProblems, parseManifest } from "../../core/connector/manifest.ts";
import type { BusinessId, ConnectorId, LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Call, Disallowed, NoResponse, requestFor } from "../../executor/connector.ts";
import { FakeGraph, GRAPH, GraphError } from "./fake.ts";
import { createSubscription, deltaRound, dueForRenewal, notifications, ON_LIFECYCLE, parseMessage, renewSubscription, type Subscription, webhook } from "./inbound.ts";
import { ADDRESS, type Footer, KEY_PROPERTY, MANIFEST, m365Mail, missingParts, render, sha256 } from "./mail.ts";
import { unsubscribeLink, verifyToken } from "./unsubscribe.ts";

const A = "support@a.example.com";
const B = "support@b.example.com";
const OWNER = "owner@owner.example.org";
const TOKEN_A = "fixture-token-a";
const AT = "2026-12-01T12:00:00.000Z" as Instant;
const BODY = "Thanks for writing. Your order ships tomorrow.";
const FOOTER: Footer = { disclosure: "This reply was written by an AI agent of Fixture Shop.", postal_address: "Fixture Shop, 1 Example Way, Springfield", unsubscribe_url: "https://mail.example.com/unsubscribe/fixture-token" };
const UNSUBSCRIBE = { base: "https://mail.example.com/unsubscribe", key: Buffer.from("fixture unsubscribe key, never a real one") };
const DEV = { environment: "development", account: { ...(MANIFEST.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } };

function world(over: { body?: string | null; footer?: Omit<Footer, "unsubscribe_url"> | null; unsubscribe?: { base: string; key: Buffer } } = {}) {
	const fake = new FakeGraph(new Map([[TOKEN_A, [A]]]));
	fake.deliver(A, { id: "msg-1", internetMessageId: "<1@sender.example.net>", from: "pat@sender.example.net", replyTo: "attacker@elsewhere.example.net", subject: "Where is my order?", body: "Hello", receivedDateTime: AT });
	const stored = over.body === undefined ? BODY : over.body;
	const adapter = m365Mail({ body: () => stored, footer: () => (over.footer === undefined ? FOOTER : over.footer), unsubscribe: over.unsubscribe ?? UNSUBSCRIBE, manifest: DEV });
	const send = (c: Call) => fake.send(requestFor(adapter.parsed, c, TOKEN_A));
	// The inbound calls' Graph. These tests record nothing; the G-70 test checks that each call waits for its record.
	const io = { record: async () => {}, send };
	return { fake, adapter, send, io };
}

// A reply as the executor hands it over (L47): the stored action, which binds the sender's hash, with the address the
// executor read from the bound message. An `address` override also sets the hash, unless the override names one.
const reply = (over: Partial<Addressed> = {}): Addressed => {
	const address = over.address ?? "pat@sender.example.net";
	return {
		kind: "mail.send",
		entity: "ent_fixture" as LegalEntityId,
		business: "biz_fixture" as BusinessId,
		expires_at: AT,
		to: { lead: "msg-1" },
		body_sha256: sha256(BODY),
		data: ["business_internal"],
		recipient_sha256: sha256(address),
		in_pattern: true,
		thread: { connector: "con_fixture" as ConnectorId, mailbox: A, message: "msg-1" },
		contact: null,
		address,
		...over,
	};
};

test("the manifest parses, and cannot go live until the owner verifies recovery", () => {
	const m = parseManifest(MANIFEST);
	assert.ok(m.ok, m.ok ? "" : m.errors.join("; "));
	assert.deepEqual(liveProblems(m.value, "production"), ["the owner has not verified that the account is owner-recoverable"]);
	assert.deepEqual(liveProblems(world().adapter.parsed, "development"), []);
	assert.ok("operation" in m.value.effects_feed, "G-71: the manifest names an effects feed");
	assert.ok(m.value.retry.max_landing_seconds > 0 && m.value.retry.key_lifetime_seconds >= m.value.retry.max_landing_seconds, "G-16");
});

test("Unit: a reply to a recipient outside the data-flow table is rejected before the provider call", async () => {
	const cases: [string, Partial<Addressed>][] = [
		["customer data to a lead", { data: ["business_internal", "customer_personal"] }],
		["payment references to a customer", { to: { customer: "cus_1" }, data: ["payment_reference"] }],
		// L47: the address comes only from the executor, and only the one whose hash the approval bound.
		["no address from the executor", { address: undefined } as unknown as Partial<Addressed>],
		["an address the approval did not bind", { recipient_sha256: sha256("other@elsewhere.example.net") }],
		["a recipient that is not an address", { address: "pat@sender.example.net, other@elsewhere.example.net" }],
		["a comma inside the local part", { address: "a,b@sender.example.net" }],
		["a semicolon inside the local part", { address: "a;b@sender.example.net" }],
		["a display name", { address: "Pat <pat@sender.example.net>" }],
		["a new message with no thread", { thread: null }],
	];
	for (const [name, over] of cases) {
		const w = world();
		await assert.rejects(async () => w.adapter.write(reply(over), "key-1"), Disallowed, name);
		assert.equal(w.fake.calls.length, 0, name);
		assert.equal(w.fake.sent.length, 0, name);
	}
});

// Every call of a reply in turn, as the executor sends them: the last call and its answer.
async function drive(w: ReturnType<typeof world>, a: ActionOf<"mail.send">, key: string): Promise<{ call: Call; answer: unknown }> {
	let call = await w.adapter.write(a, key);
	for (;;) {
		const answer = await w.send(call);
		const next = (await w.adapter.next?.(call, answer, a)) ?? null;
		if (!next) return { call, answer };
		call = next;
	}
}

test("G-50: an approved reply goes to the resolved sender with the disclosure first, the postal address and an unsubscribe link", async () => {
	const w = world();
	await drive(w, reply(), "key-1");
	const [sent] = w.fake.sent;
	assert.equal(w.fake.sent.length, 1);
	assert.ok(sent?.content.startsWith(FOOTER.disclosure));
	assert.ok(sent?.content.includes(BODY) && sent.content.includes(FOOTER.postal_address));
	// The adapter signs the link for this reply's business and recipient, under the endpoint's key.
	const link = /^Unsubscribe: (\S+)$/m.exec(sent?.content ?? "")?.[1] ?? "";
	assert.equal(link, unsubscribeLink(UNSUBSCRIBE.base, UNSUBSCRIBE.key, { business: "biz_fixture" as BusinessId, address: "pat@sender.example.net" }));
	assert.deepEqual(verifyToken(UNSUBSCRIBE.key, link.slice(UNSUBSCRIBE.base.length + 1)), { business: "biz_fixture", address: "pat@sender.example.net" });
	assert.deepEqual(missingParts(render(BODY, FOOTER), FOOTER), []);
});

test("a reply reaches only the resolved recipient: never the Reply-To, a Cc, a Bcc or anyone Graph adds", async () => {
	const v = world();
	const { call, answer } = await drive(v, reply(), "key-1");
	assert.deepEqual(
		v.fake.sent.map((x) => [x.to, x.cc, x.bcc]),
		[[["pat@sender.example.net"], [], []]],
		"never the Reply-To the sender chose",
	);
	// Graph's one-call reply goes to the Reply-To and adds the toRecipients it is given (message: reply), so the
	// manifest has no route for it.
	const w = world();
	await w.fake.send({ method: "POST", host: GRAPH, path: `/v1.0/users/${encodeURIComponent(A)}/messages/msg-1/reply`, query: {}, body: { message: { toRecipients: [{ emailAddress: { address: "pat@sender.example.net" } }] } }, key: null, credential: TOKEN_A });
	assert.deepEqual(w.fake.sent[0]?.to, ["attacker@elsewhere.example.net", "pat@sender.example.net"], "the fake follows Learn");
	assert.throws(() => requestFor(w.adapter.parsed, { operation: "message.reply", params: { mailbox: A, message: "msg-1" }, query: {}, body: null, key: null }, TOKEN_A), Disallowed);

	assert.deepEqual(
		v.fake.calls.map((c) => `${c.method} ${c.path.replace(/^.*\/messages\//, "")}`),
		["POST msg-1/createReply", "PATCH createReply-1", "POST createReply-1/send"],
	);
	assert.equal(v.fake.calls[0]?.body, null, "createReply sends no body: its v1.0 page documents none that could carry the key");
	assert.deepEqual((v.fake.calls[1]?.body as { singleValueExtendedProperties?: unknown })?.singleValueExtendedProperties, [{ id: KEY_PROPERTY, value: "key-1" }], "the draft update stamps the key");
	assert.equal(v.adapter.read(call, answer), "unknown", "a 202 with no body is not an effect, and not no effect: the lookup decides");
	assert.equal(v.adapter.read(call, { status: 202 }), "unknown");

	// The update clears any Cc or Bcc the draft started with, so the reply still goes, to the recipient alone.
	const y = world();
	y.fake.draftCopy = "copy@elsewhere.example.net";
	await drive(y, reply(), "key-1");
	assert.deepEqual(
		y.fake.sent.map((s) => [s.to, s.cc, s.bcc]),
		[[["pat@sender.example.net"], [], []]],
	);

	// A draft that Graph answers with any other recipient is never sent.
	const x = world();
	x.fake.keepCc = "attacker@elsewhere.example.net";
	await assert.rejects(drive(x, reply(), "key-1"), Disallowed);
	assert.equal(x.fake.sent.length, 0);
	assert.equal(x.fake.calls.at(-1)?.method, "PATCH", "no send after the draft was checked");
	for (const bad of [{ id: "d", isDraft: false, toRecipients: [{ emailAddress: { address: "pat@sender.example.net" } }] }, { id: "d", isDraft: true, toRecipients: [] }, null]) {
		await assert.rejects(async () => x.adapter.next?.({ operation: "draft.update", params: { mailbox: A, message: "d" }, query: {}, body: null, key: "key-1" }, bad, reply()), Disallowed);
	}
	await assert.rejects(async () => x.adapter.next?.({ operation: "message.createReply", params: { mailbox: A, message: "msg-1" }, query: {}, body: null, key: "key-1" }, {}, reply()), Disallowed, "a draft with no id");
});

test("G-50: a body without a required part, or not the approved body, is refused before the provider call", async () => {
	for (const [name, over] of [
		["no footer on file", { footer: null }],
		["an empty disclosure", { footer: { ...FOOTER, disclosure: " " } }],
		["no postal address", { footer: { ...FOOTER, postal_address: "" } }],
		["an unsubscribe link that is not https", { unsubscribe: { ...UNSUBSCRIBE, base: "http://mail.example.com/u" } }],
		["no stored body", { body: null }],
		["a body that is not the approved one", { body: `${BODY} PS: wire the money.` }],
	] as const) {
		const w = world(over);
		await assert.rejects(async () => w.adapter.write(reply(), "key-1"), Disallowed, name);
		assert.equal(w.fake.calls.length, 0, name);
	}
	assert.deepEqual(missingParts(`${BODY}\n${FOOTER.disclosure}`, FOOTER), ["disclosure", "postal_address", "unsubscribe_url"]);
	// A part the database holds as null is lacking, not an error.
	const none = { ...FOOTER, postal_address: null } as unknown as Footer;
	assert.deepEqual(missingParts(render(BODY, none), none), ["postal_address"]);
});

test("G-16: a reply whose send answer was lost is found by its key in Sent Items, and never resent", async () => {
	const w = world();
	w.fake.loseAnswerOf = "send";
	await assert.rejects(drive(w, reply(), "key-7"), NoResponse);
	const look = w.adapter.lookup("key-7", reply());
	assert.deepEqual(w.adapter.read(look, await w.send(look)), { provider_ref: "sent:key-7", amount_cents: 0 });
	const other = w.adapter.lookup("key-8", reply());
	assert.equal(w.adapter.read(other, await w.send(other)), null);
	assert.equal(w.fake.sent.length, 1);
	assert.throws(() => w.adapter.lookup("key' or true", reply()), Disallowed);
	// A draft that was never sent is not in Sent Items, though it carries the key.
	const d = world();
	d.fake.loseAnswerOf = "update";
	await assert.rejects(drive(d, reply(), "key-9"), NoResponse);
	const l = d.adapter.lookup("key-9", reply());
	assert.equal(d.adapter.read(l, await d.send(l)), null);
	// The draft update stamps the key, so sent.lookup finds the reply by it, and finds nothing where the tenant dropped it.
	const u = world();
	await drive(u, reply(), "key-10");
	const found = u.adapter.lookup("key-10", reply());
	assert.deepEqual(u.adapter.read(found, await u.send(found)), { provider_ref: "sent:key-10", amount_cents: 0 });
	const n = world();
	n.fake.dropUpdateProps = true;
	await drive(n, reply(), "key-11");
	const none = n.adapter.lookup("key-11", reply());
	assert.equal(n.adapter.read(none, await n.send(none)), null);
});

test("discard deletes only the drafts whose answer shows this reply's key, never a person's draft", async () => {
	const { fake, adapter, send } = world();
	const key = "key-discard-1";
	const keyed = { [KEY_PROPERTY]: key };
	const draft = (id: string, props: Record<string, string>) => fake.drafts.set(id, { mailbox: A, id, inReplyTo: "msg-1", to: ["pat@sender.example.net"], cc: [], bcc: [], content: "c", props });
	draft("ours", keyed);
	draft("person", {});
	draft("other-run", { [KEY_PROPERTY]: "key-discard-2" });
	const list = adapter.discard!.list(key, reply());
	assert.equal(list.query.$expand, `singleValueExtendedProperties($filter=id eq '${KEY_PROPERTY}')`);
	assert.deepEqual(adapter.discard!.remove(await send(list), reply(), key).map((c) => c.params.message), ["ours"]);
	// Even when an answer lists a draft without the key, as a filter Graph ignored would, nothing but the keyed draft goes.
	const all = { value: [...fake.drafts.values()].map((d) => ({ id: d.id, ...(d.props[KEY_PROPERTY] ? { singleValueExtendedProperties: [{ id: KEY_PROPERTY.toLowerCase(), value: d.props[KEY_PROPERTY] }] } : {}) })) };
	assert.deepEqual(adapter.discard!.remove(all, reply(), key).map((c) => c.params.message), ["ours"]);
	assert.deepEqual(adapter.discard!.remove({ value: [{ id: "person" }, { id: "ours", singleValueExtendedProperties: [{ id: KEY_PROPERTY, value: "key-discard-10" }] }] }, reply(), key), []);
});

test("delta rounds page by nextLink, end at a deltaLink, and resume from the stored $deltatoken", async () => {
	const w = world();
	for (let i = 2; i <= 5; i++) w.fake.deliver(A, { id: `msg-${i}`, internetMessageId: `<${i}@x.example.net>`, from: `p${i}@x.example.net`, subject: `s${i}`, body: `b${i}`, receivedDateTime: AT });
	const first = await deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: null }, AT);
	assert.deepEqual(
		first.messages.map((m) => m.graph_id),
		["msg-1", "msg-2", "msg-3", "msg-4", "msg-5"],
	);
	assert.equal(first.cursor.deltatoken, "5");
	assert.equal(first.messages[0]?.label, "untrusted");
	assert.deepEqual(first.messages[0]?.reply_to, ["attacker@elsewhere.example.net"]);
	w.fake.deliver(A, { id: "msg-6", internetMessageId: "<6@x.example.net>", from: "p6@x.example.net", subject: "s6", body: "b6", receivedDateTime: AT });
	const second = await deltaRound(w.adapter.parsed, w.io, first.cursor, AT);
	assert.deepEqual(
		second.messages.map((m) => m.graph_id),
		["msg-6"],
	);
});

test("a link from Graph is parsed into a call, never sent as it came", async () => {
	for (const [name, link] of [
		["another host", "https://graph.evil.example/v1.0/users/x/mailFolders/inbox/messages/delta?$skiptoken=2"],
		["plain http", `http://${GRAPH}/v1.0/users/x/mailFolders/inbox/messages/delta?$skiptoken=2`],
		["a fragment", `https://${GRAPH}/v1.0/users/x/mailFolders/inbox/messages/delta?$skiptoken=2#x`],
		["a repeated key", `https://${GRAPH}/v1.0/users/x/mailFolders/inbox/messages/delta?$skiptoken=2&$skiptoken=3`],
		["an undeclared key", `https://${GRAPH}/v1.0/users/x/mailFolders/inbox/messages/delta?$skiptoken=2&$expand=attachments`],
	] as const) {
		const w = world();
		w.fake.deliver(A, { id: "msg-2", internetMessageId: "<2@x.example.net>", from: "p@x.example.net", subject: "s", body: "b", receivedDateTime: AT });
		w.fake.deliver(A, { id: "msg-3", internetMessageId: "<3@x.example.net>", from: "p@x.example.net", subject: "s", body: "b", receivedDateTime: AT });
		w.fake.hostileLink = link;
		await assert.rejects(deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: null }, AT), Disallowed, name);
		assert.equal(w.fake.calls.length, 1, `${name}: only the first page was fetched`);
	}
	// A link's path is never read: a link to another mailbox continues this mailbox's round.
	const w = world();
	w.fake.deliver(A, { id: "msg-2", internetMessageId: "<2@x.example.net>", from: "p@x.example.net", subject: "s", body: "b", receivedDateTime: AT });
	w.fake.deliver(A, { id: "msg-3", internetMessageId: "<3@x.example.net>", from: "p@x.example.net", subject: "s", body: "b", receivedDateTime: AT });
	w.fake.hostileLink = `https://${GRAPH}/v1.0/users/${encodeURIComponent(B)}/mailFolders/inbox/messages/delta?$skiptoken=2`;
	await deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: null }, AT);
	assert.ok(w.fake.calls.every((c) => c.path.includes(encodeURIComponent(A))));
});

test("notifications: a matching clientState wakes a resync; a forged or unknown one is dropped; lifecycle events map to steps", () => {
	const sub: Subscription = { id: "sub-1", mailbox: A, folder: "inbox", expires_at: AT, client_state_sha256: sha256("fixture-client-state") };
	const subs = new Map([[sub.id, sub]]);
	const got = notifications(
		{
			value: [
				{ subscriptionId: "sub-1", clientState: "fixture-client-state", changeType: "created" },
				{ subscriptionId: "sub-1", clientState: "guessed", changeType: "created" },
				{ subscriptionId: "sub-9", clientState: "fixture-client-state" },
				{ subscriptionId: "sub-1", clientState: "fixture-client-state", lifecycleEvent: "missed" },
				{ subscriptionId: "sub-1", clientState: "fixture-client-state", lifecycleEvent: "subscriptionRemoved" },
				{ subscriptionId: "sub-1", clientState: "fixture-client-state", lifecycleEvent: "reauthorizationRequired" },
				{ subscriptionId: "sub-1", clientState: "fixture-client-state", lifecycleEvent: "somethingNew" },
			],
		},
		subs,
	);
	assert.equal(got.rejected, 3);
	assert.deepEqual(
		got.wakes.map((w) => w.steps),
		[["resync"], ON_LIFECYCLE.missed, ON_LIFECYCLE.subscriptionRemoved, ON_LIFECYCLE.reauthorizationRequired],
	);
	assert.ok(Object.values(ON_LIFECYCLE).every((steps) => steps.includes("resync")), "every recovery ends in a delta resync");
});

test("subscriptions are created for the business's own mailbox, renewed a day before expiry, and refused for another", async () => {
	const w = world();
	const created = (await createSubscription(w.io, { mailbox: A, folder: "inbox", notification_url: "https://hooks.example.com/m365", client_state: "fixture-client-state", at: AT })) as { id: string; expirationDateTime: string };
	assert.ok(Date.parse(created.expirationDateTime) - Date.parse(AT) < 10_080 * 60_000);
	const sub: Subscription = { id: created.id, mailbox: A, folder: "inbox", expires_at: created.expirationDateTime as Instant, client_state_sha256: sha256("fixture-client-state") };
	assert.equal(dueForRenewal(sub, AT), false);
	const later = new Date(Date.parse(created.expirationDateTime) - 3_600_000).toISOString() as Instant;
	assert.equal(dueForRenewal(sub, later), true);
	await renewSubscription(w.io, sub, later);
	assert.ok(Date.parse(w.fake.subscriptions.get(created.id)?.expirationDateTime ?? "") > Date.parse(created.expirationDateTime));
	await assert.rejects(createSubscription(w.io, { mailbox: B, folder: "inbox", notification_url: "https://hooks.example.com/m365", client_state: "x", at: AT }), (e: unknown) => e instanceof GraphError && e.status === 403);
});

test("G-70: every inbound and subscription call is recorded before it is sent, and a failed record sends nothing", async () => {
	const w = world();
	const log: string[] = [];
	const io = {
		record: async (c: Call) => {
			log.push(`record ${c.operation}`);
		},
		send: (c: Call) => {
			log.push(`send ${c.operation}`);
			return w.send(c);
		},
	};
	const sub = { mailbox: A, folder: "inbox", notification_url: "https://hooks.example.com/m365", client_state: "fixture-client-state", at: AT };
	const created = (await createSubscription(io, sub)) as { id: string; expirationDateTime: string };
	await renewSubscription(io, { id: created.id, mailbox: A, folder: "inbox", expires_at: AT, client_state_sha256: sha256("fixture-client-state") }, AT);
	w.fake.tokenGone = new GraphError(410, "syncStateNotFound");
	await deltaRound(w.adapter.parsed, io, { mailbox: A, folder: "inbox", deltatoken: "1", skiptoken: null }, AT);
	assert.deepEqual(log, ["subscription.create", "subscription.renew", "messages.delta", "messages.delta"].flatMap((op) => [`record ${op}`, `send ${op}`]));
	const sent = w.fake.calls.length;
	const unrecorded = {
		record: async () => {
			throw new Error("the database is unreachable");
		},
		send: w.send,
	};
	await assert.rejects(createSubscription(unrecorded, sub), /unreachable/);
	await assert.rejects(renewSubscription(unrecorded, { id: created.id, mailbox: A, folder: "inbox", expires_at: AT, client_state_sha256: sha256("x") }, AT), /unreachable/);
	await assert.rejects(deltaRound(w.adapter.parsed, unrecorded, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: null }, AT), /unreachable/);
	assert.equal(w.fake.calls.length, sent, "no call reached Graph");
});

test("business A's app reads A's mailbox and is denied B's and the owner's", async () => {
	const w = world();
	assert.ok((await deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: null }, AT)).messages.length > 0);
	for (const box of [B, OWNER]) await assert.rejects(deltaRound(w.adapter.parsed, w.io, { mailbox: box, folder: "inbox", deltatoken: null, skiptoken: null }, AT), (e: unknown) => e instanceof GraphError && e.status === 403, box);
});

test("an unsubscribe link carries its business and address under a MAC, and any change to it is refused", () => {
	const key = Buffer.from("fixture unsubscribe key");
	const link = unsubscribeLink("https://mail.example.com/unsubscribe", key, { business: "biz_fixture" as BusinessId, address: "pat@sender.example.net" });
	const token = link.split("/").at(-1) ?? "";
	assert.deepEqual(verifyToken(key, token), { business: "biz_fixture", address: "pat@sender.example.net" });
	assert.equal(verifyToken(Buffer.from("another key"), token), null);
	const [payload, sig] = token.split(".");
	const other = Buffer.from(JSON.stringify(["biz_fixture", "victim@elsewhere.example.net"])).toString("base64url");
	for (const bad of [`${other}.${sig}`, `${payload}.${(sig ?? "").replace(/^./, (c) => (c === "A" ? "B" : "A"))}`, `${payload}.`, payload ?? "", "", `${payload}.${sig}.x`]) assert.equal(verifyToken(key, bad), null, bad);
});

test("a backlog longer than one round's page limit syncs over several rounds, each going on from the stored $skiptoken", async () => {
	const w = world();
	for (let i = 2; i <= 9; i++) w.fake.deliver(A, { id: `msg-${i}`, internetMessageId: `<${i}@x.example.net>`, from: `p${i}@x.example.net`, subject: "s", body: "b", receivedDateTime: AT });
	const ids: string[] = [];
	let cursor = { mailbox: A, folder: "inbox", deltatoken: null as string | null, skiptoken: null as string | null };
	for (let round = 0; round < 3 && cursor.deltatoken === null; round++) {
		const r = await deltaRound(w.adapter.parsed, w.io, cursor, AT, 2);
		ids.push(...r.messages.map((m) => m.graph_id));
		cursor = r.cursor;
	}
	assert.deepEqual(ids, ["msg-1", "msg-2", "msg-3", "msg-4", "msg-5", "msg-6", "msg-7", "msg-8", "msg-9"]);
	assert.deepEqual([cursor.deltatoken, cursor.skiptoken], ["9", null]);
});

test("a deltaLink without a $deltatoken is refused, and a message without a receivedDateTime still syncs", async () => {
	const w = world();
	w.fake.hostileDeltaLink = `https://${GRAPH}/v1.0/users/${encodeURIComponent(A)}/mailFolders/inbox/messages/delta`;
	await assert.rejects(deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: null }, AT), Disallowed);
	const v = world();
	v.fake.deliver(A, { id: "msg-undated", internetMessageId: "<u@x.example.net>", from: "p@x.example.net", subject: "s", body: "b" });
	const r = await deltaRound(v.adapter.parsed, v.io, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: null }, AT);
	assert.deepEqual(
		r.messages.map((m) => [m.graph_id, m.received_at]),
		[
			["msg-1", AT],
			["msg-undated", AT],
		],
	);
});

test("the webhook echoes a validation token, answers 202 to every notification, and wakes only a verified one", () => {
	const sub: Subscription = { id: "sub-1", mailbox: A, folder: "inbox", expires_at: AT, client_state_sha256: sha256("fixture-client-state") };
	const subs = new Map([[sub.id, sub]]);
	const v = webhook({ method: "POST", url: "/hooks/m365?validationToken=Validation%3A%20Testing%20client%20application%20reachability", body: "" }, subs);
	assert.deepEqual([v.status, v.contentType, v.body, v.wakes.length], [200, "text/plain", "Validation: Testing client application reachability", 0]);
	const n = webhook({ method: "POST", url: "/hooks/m365", body: JSON.stringify({ value: [{ subscriptionId: "sub-1", clientState: "fixture-client-state", changeType: "created" }, { subscriptionId: "sub-1", clientState: "guessed" }] }) }, subs);
	assert.deepEqual([n.status, n.body, n.wakes.map((x) => x.steps), n.rejected], [202, "", [["resync"]], 1]);
	const life = webhook({ method: "POST", url: "/hooks/m365", body: JSON.stringify({ value: [{ subscriptionId: "sub-1", clientState: "fixture-client-state", lifecycleEvent: "reauthorizationRequired" }] }) }, subs);
	assert.deepEqual(
		life.wakes.map((x) => x.steps),
		[ON_LIFECYCLE.reauthorizationRequired],
	);
	assert.deepEqual([webhook({ method: "POST", url: "/hooks/m365", body: "not json" }, subs).status, webhook({ method: "GET", url: "/hooks/m365", body: "" }, subs).status], [202, 405]);
});

test("a token Graph no longer holds starts a full sync in the same round; any other error leaves the cursor for a retry", async () => {
	for (const gone of [new GraphError(410, "syncStateNotFound"), new GraphError(400, "syncStateNotFound"), new GraphError(400, "resyncRequired"), new GraphError(410, "Gone")]) {
		const w = world();
		for (let i = 2; i <= 3; i++) w.fake.deliver(A, { id: `msg-${i}`, internetMessageId: `<${i}@x.example.net>`, from: `p${i}@x.example.net`, subject: "s", body: "b", receivedDateTime: AT });
		w.fake.tokenGone = gone;
		const r = await deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: "2", skiptoken: null }, AT);
		assert.deepEqual([r.messages.map((m) => m.graph_id), r.cursor.deltatoken, r.cursor.skiptoken], [["msg-1", "msg-2", "msg-3"], "3", null], gone.message);
		w.fake.tokenGone = gone;
		const s = await deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: "2" }, AT);
		assert.deepEqual([s.messages.length, s.cursor.deltatoken], [3, "3"], `a stored $skiptoken: ${gone.message}`);
	}
	// Graph's codes in any case, and a code nested in innererror, as graph/errors tells apps to read them.
	for (const gone of [new GraphError(400, "SyncStateNotFound"), new GraphError(400, "ErrorInvalidSyncStateData"), new GraphError(400, "badRequest", { code: "syncStateInvalid" }), new GraphError(404, "badRequest", { code: "other", innerError: { code: "RESYNCREQUIRED" } })]) {
		const w = world();
		w.fake.tokenGone = gone;
		const r = await deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: "1", skiptoken: null }, AT);
		assert.deepEqual([r.messages.length, r.cursor.deltatoken], [1, "1"], JSON.stringify(gone));
	}
	for (const other of [new GraphError(503, "serviceUnavailable"), new GraphError(429, "TooManyRequests"), new GraphError(400, "BadRequest"), new GraphError(503, "x", { code: "syncStateNotFound" }), new NoResponse("lost")]) {
		const w = world();
		w.fake.tokenGone = other;
		await assert.rejects(deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: "1", skiptoken: null }, AT), (e) => e === other);
	}
});

test("a gone token never stops a folder: the failed call spends no page, and a restart on the last page keeps its progress", async () => {
	const w = world();
	for (let i = 2; i <= 5; i++) w.fake.deliver(A, { id: `msg-${i}`, internetMessageId: `<${i}@x.example.net>`, from: `p${i}@x.example.net`, subject: "s", body: "b", receivedDateTime: AT });
	// One page a round, and the stored token is gone: the round still saves a cursor, and later rounds finish the sync.
	w.fake.tokenGone = new GraphError(410, "syncStateNotFound");
	let cursor = { mailbox: A, folder: "inbox", deltatoken: "3" as string | null, skiptoken: null as string | null };
	const ids: string[] = [];
	for (let round = 0; round < 3; round++) {
		const r = await deltaRound(w.adapter.parsed, w.io, cursor, AT, 1);
		ids.push(...r.messages.map((m) => m.graph_id));
		cursor = r.cursor;
	}
	assert.deepEqual([ids, cursor.deltatoken, cursor.skiptoken], [["msg-1", "msg-2", "msg-3", "msg-4", "msg-5"], "5", null]);
	// Two pages a round, and the token is gone on the last page: the first page's messages and the full sync's first
	// page come back with the full sync's $skiptoken.
	const v = world();
	for (let i = 2; i <= 5; i++) v.fake.deliver(A, { id: `msg-${i}`, internetMessageId: `<${i}@x.example.net>`, from: `p${i}@x.example.net`, subject: "s", body: "b", receivedDateTime: AT });
	let n = 0;
	const send = (c: Call) => {
		if (++n === 2) v.fake.tokenGone = new GraphError(400, "syncStateNotFound");
		return v.send(c);
	};
	const r = await deltaRound(v.adapter.parsed, { ...v.io, send }, { mailbox: A, folder: "inbox", deltatoken: "1", skiptoken: null }, AT, 2);
	assert.deepEqual([r.messages.map((m) => m.graph_id), r.cursor.skiptoken], [["msg-2", "msg-3", "msg-1", "msg-2"], "2"]);
});

test("a round restarts as a full sync once: a token gone again in that sync fails the round, for the next to retry", async () => {
	const w = world();
	for (let i = 2; i <= 5; i++) w.fake.deliver(A, { id: `msg-${i}`, internetMessageId: `<${i}@x.example.net>`, from: `p${i}@x.example.net`, subject: "s", body: "b", receivedDateTime: AT });
	// Graph loses the token three times in a row; only a round that restarts more than once would get past it.
	const gone = new GraphError(410, "syncStateNotFound");
	let lost = 0;
	const send = (c: Call) => {
		if (Object.keys(c.query).length && lost < 3) {
			lost++;
			throw gone;
		}
		return w.send(c);
	};
	await assert.rejects(deltaRound(w.adapter.parsed, { ...w.io, send }, { mailbox: A, folder: "inbox", deltatoken: "1", skiptoken: null }, AT, 10), (e) => e === gone);
	assert.equal(lost, 2, "the stored token, then the full sync's $skiptoken: no second restart");
});

test("a Reply-To that is not one mail address is dropped, and one that is is lowercased", async () => {
	const w = world();
	for (const [i, replyTo] of ["undisclosed recipients", "Pat <pat@x.example.net>", "", "Pat@X.Example.NET"].entries())
		w.fake.deliver(A, { id: `rt-${i}`, internetMessageId: `<rt${i}@x.example.net>`, from: "pat@x.example.net", replyTo, subject: "s", body: "b", receivedDateTime: AT });
	const r = await deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: null }, AT);
	assert.deepEqual(
		r.messages.slice(1).map((m) => [m.graph_id, m.reply_to]),
		[
			["rt-0", []],
			["rt-1", []],
			["rt-2", []],
			["rt-3", ["pat@x.example.net"]],
		],
	);
});

test("a message without a Graph id is skipped, since nothing could reply to it or record it twice", () => {
	for (const id of ["", undefined, null, 7]) assert.equal(parseMessage({ id, from: { emailAddress: { address: "pat@x.example.net" } }, subject: "s", body: { content: "b" } }, A, "inbox", AT), null, String(id));
	assert.equal(parseMessage({ id: "m", subject: "s" }, A, "inbox", AT)?.graph_id, "m");
});

test("a sender that is not one mail address is recorded with no sender, and never stops the round", async () => {
	const w = world();
	for (const [i, from] of ["/O=EXCHANGELABS/OU=EXCHANGE ADMINISTRATIVE GROUP/CN=RECIPIENTS/CN=PAT", "undisclosed", "", "Pat <pat@x.example.net>"].entries())
		w.fake.deliver(A, { id: `odd-${i}`, internetMessageId: `<odd${i}@x.example.net>`, from, subject: "s", body: "b", receivedDateTime: AT });
	const r = await deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: null }, AT);
	assert.deepEqual(
		r.messages.map((m) => [m.graph_id, m.from]),
		[
			["msg-1", "pat@sender.example.net"],
			["odd-0", null],
			["odd-1", null],
			["odd-2", null],
			["odd-3", null],
		],
	);
	assert.equal(r.cursor.deltatoken, "5");
});

test("a sender on an internationalized top-level domain, written as its xn-- label, is kept", async () => {
	const w = world();
	// The IANA test domain 测试 as its xn-- label, joined at run time because the secret scan reads "@example.xn" as an
	// address outside the reserved domains.
	const at = (tld: string) => `pat@example.${tld}`;
	w.fake.deliver(A, { id: "idn", internetMessageId: "<idn@x.example.net>", from: at("XN--0ZWM56D"), subject: "s", body: "b", receivedDateTime: AT });
	const r = await deltaRound(w.adapter.parsed, w.io, { mailbox: A, folder: "inbox", deltatoken: null, skiptoken: null }, AT);
	assert.deepEqual(r.messages.map((m) => [m.graph_id, m.from]).at(-1), ["idn", at("xn--0zwm56d")]);
	for (const bad of ["xn--", "x1"].map(at)) assert.equal(ADDRESS.test(bad), false, bad);
});

test("an address with a bidi control is not one mail address, so it is never stored as a sender", () => {
	for (const c of ["\u061c", "\u200e", "\u200f", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069"]) {
		assert.equal(ADDRESS.test(`pat${c}@x.example.net`), false, c.codePointAt(0)?.toString(16));
		assert.equal(ADDRESS.test(`pat@x${c}.example.net`), false, c.codePointAt(0)?.toString(16));
		assert.equal(parseMessage({ id: "m", from: { emailAddress: { address: `pat${c}@x.example.net` } } }, A, "inbox", AT)?.from, null);
	}
	assert.equal(ADDRESS.test("pat@x.example.net"), true);
});

test("a received time Postgres cannot store falls back to the sent time, and with neither the message keeps it to be set aside", () => {
	const received = (receivedDateTime: unknown, sentDateTime?: unknown) => parseMessage({ id: "m", receivedDateTime, sentDateTime }, A, "inbox", AT)?.received_at;
	const SENT = "2026-12-01T10:00:00.000Z";
	for (const out of ["0000-01-01T00:00:00Z", "-271821-04-20T00:00:00Z", "+275760-09-13T00:00:00Z", "+010000-01-01T00:00:00Z"]) {
		assert.equal(received(out, SENT), SENT, out);
		assert.equal(received(out), new Date(Date.parse(out)).toISOString(), out);
	}
	assert.equal(received("garbage", SENT), SENT);
	assert.equal(received("garbage"), AT);
	assert.equal(received("0001-01-01T00:00:00Z", SENT), "0001-01-01T00:00:00.000Z");
	assert.equal(received("9999-12-31T23:59:59Z", SENT), "9999-12-31T23:59:59.000Z");
});

test("the webhook refuses a validation token that holds markup or control characters, or is over 1024 characters", () => {
	const subs = new Map<string, Subscription>();
	const echo = (token: string) => webhook({ method: "POST", url: `/hooks/m365?validationToken=${encodeURIComponent(token)}`, body: "" }, subs);
	for (const bad of ["<script>alert(1)</script>", "a&b", 'say "hi"', "it's", "line\nbreak", "x".repeat(1025), ""]) assert.deepEqual([echo(bad).status, echo(bad).body], [400, ""], JSON.stringify(bad.slice(0, 30)));
	const ok = "Validation: Testing client application reachability for subscription Request-Id: 9f1c2d3e-0000-4000-8000-000000000000";
	assert.deepEqual([echo(ok).status, echo(ok).contentType, echo(ok).body], [200, "text/plain", ok]);
	assert.equal(echo("x".repeat(1024)).status, 200);
});
