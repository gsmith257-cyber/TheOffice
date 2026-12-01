// The connector against the fake Graph, without a database: the manifest, the data-flow check and the footer (the
// build plan's Unit item, G-50), delta paging and its links, notifications, and mailbox isolation.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActionOf } from "../../core/authority/action.ts";
import { liveProblems, parseManifest } from "../../core/connector/manifest.ts";
import type { BusinessId, ConnectorId, LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Call, Disallowed, NoResponse, requestFor } from "../../executor/connector.ts";
import { FakeGraph, GRAPH, GraphError } from "./fake.ts";
import { createSubscription, deltaRound, dueForRenewal, notifications, ON_LIFECYCLE, renewSubscription, type Subscription } from "./inbound.ts";
import { type Footer, MANIFEST, m365Mail, missingParts, render, sha256 } from "./mail.ts";

const A = "support@a.example.com";
const B = "support@b.example.com";
const OWNER = "owner@owner.example.org";
const TOKEN_A = "fixture-token-a";
const AT = "2026-12-01T12:00:00.000Z" as Instant;
const BODY = "Thanks for writing. Your order ships tomorrow.";
const FOOTER: Footer = { disclosure: "This reply was written by an AI agent of Fixture Shop.", postal_address: "Fixture Shop, 1 Example Way, Springfield", unsubscribe_url: "https://mail.example.com/unsubscribe/fixture-token" };
const DEV = { environment: "development", account: { ...(MANIFEST.account as object), owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } };

function world(over: { body?: string | null; footer?: Footer | null } = {}) {
	const fake = new FakeGraph(new Map([[TOKEN_A, [A]]]));
	fake.deliver(A, { id: "msg-1", internetMessageId: "<1@sender.example.net>", from: "pat@sender.example.net", replyTo: "attacker@elsewhere.example.net", subject: "Where is my order?", body: "Hello", receivedDateTime: AT });
	const stored = over.body === undefined ? BODY : over.body;
	const adapter = m365Mail({ body: () => stored, footer: () => (over.footer === undefined ? FOOTER : over.footer), manifest: DEV });
	const send = (c: Call) => fake.send(requestFor(adapter.parsed, c, TOKEN_A));
	return { fake, adapter, send };
}

const reply = (over: Partial<ActionOf<"mail.send">> = {}): ActionOf<"mail.send"> => ({
	kind: "mail.send",
	entity: "ent_fixture" as LegalEntityId,
	business: "biz_fixture" as BusinessId,
	expires_at: AT,
	to: { lead: "msg-1" },
	body_sha256: sha256(BODY),
	data: ["business_internal"],
	recipients: ["pat@sender.example.net"],
	in_pattern: true,
	thread: { connector: "con_fixture" as ConnectorId, mailbox: A, message: "msg-1" },
	...over,
});

test("the manifest parses, and cannot go live until the owner verifies recovery", () => {
	const m = parseManifest(MANIFEST);
	assert.ok(m.ok, m.ok ? "" : m.errors.join("; "));
	assert.deepEqual(liveProblems(m.value, "production"), ["the owner has not verified that the account is owner-recoverable"]);
	assert.deepEqual(liveProblems(world().adapter.parsed, "development"), []);
	assert.ok("operation" in m.value.effects_feed, "G-71: the manifest names an effects feed");
	assert.ok(m.value.retry.max_landing_seconds > 0 && m.value.retry.key_lifetime_seconds >= m.value.retry.max_landing_seconds, "G-16");
});

test("Unit: a reply to a recipient outside the data-flow table is rejected before the provider call", async () => {
	const cases: [string, Partial<ActionOf<"mail.send">>][] = [
		["customer data to a lead", { data: ["business_internal", "customer_personal"] }],
		["payment references to a customer", { to: { customer: "cus_1" }, data: ["payment_reference"] }],
		["a second recipient", { recipients: ["pat@sender.example.net", "other@elsewhere.example.net"] }],
		["no recipient", { recipients: [] }],
		["a recipient that is not an address", { recipients: ["pat@sender.example.net, other@elsewhere.example.net"] }],
		["a new message with no thread", { thread: null }],
	];
	for (const [name, over] of cases) {
		const w = world();
		assert.throws(() => w.adapter.write(reply(over), "key-1"), Disallowed, name);
		assert.equal(w.fake.calls.length, 0, name);
		assert.equal(w.fake.sent.length, 0, name);
	}
});

test("G-50: an approved reply goes to the resolved sender with the disclosure first, the postal address and an unsubscribe link", async () => {
	const w = world();
	const call = w.adapter.write(reply(), "key-1");
	const answer = await w.send(call);
	assert.deepEqual(w.adapter.read(call, answer), { provider_ref: "sent:key-1", amount_cents: 0 });
	const [sent] = w.fake.sent;
	assert.deepEqual(sent?.to, ["pat@sender.example.net"], "never the Reply-To the sender chose");
	assert.ok(sent?.content.startsWith(FOOTER.disclosure));
	assert.ok(sent?.content.includes(BODY) && sent.content.includes(FOOTER.postal_address) && sent.content.includes(FOOTER.unsubscribe_url));
	assert.deepEqual(missingParts(render(BODY, FOOTER), FOOTER), []);
});

test("G-50: a body without a required part, or not the approved body, is refused before the provider call", () => {
	for (const [name, over] of [
		["no footer on file", { footer: null }],
		["an empty disclosure", { footer: { ...FOOTER, disclosure: " " } }],
		["no postal address", { footer: { ...FOOTER, postal_address: "" } }],
		["an unsubscribe link that is not https", { footer: { ...FOOTER, unsubscribe_url: "http://mail.example.com/u" } }],
		["no stored body", { body: null }],
		["a body that is not the approved one", { body: `${BODY} PS: wire the money.` }],
	] as const) {
		const w = world(over);
		assert.throws(() => w.adapter.write(reply(), "key-1"), Disallowed, name);
		assert.equal(w.fake.calls.length, 0, name);
	}
	assert.deepEqual(missingParts(`${BODY}\n${FOOTER.disclosure}`, FOOTER), ["disclosure", "postal_address", "unsubscribe_url"]);
});

test("G-16: a reply whose answer was lost is found by its key in Sent Items, and never resent", async () => {
	const w = world();
	w.fake.loseNextReplyAnswer = true;
	const call = w.adapter.write(reply(), "key-7");
	await assert.rejects(w.send(call), NoResponse);
	const look = w.adapter.lookup("key-7", reply());
	assert.deepEqual(w.adapter.read(look, await w.send(look)), { provider_ref: "sent:key-7", amount_cents: 0 });
	const other = w.adapter.lookup("key-8", reply());
	assert.equal(w.adapter.read(other, await w.send(other)), null);
	assert.equal(w.fake.sent.length, 1);
	assert.throws(() => w.adapter.lookup("key' or true", reply()), Disallowed);
});

test("delta rounds page by nextLink, end at a deltaLink, and resume from the stored $deltatoken", async () => {
	const w = world();
	for (let i = 2; i <= 5; i++) w.fake.deliver(A, { id: `msg-${i}`, internetMessageId: `<${i}@x.example.net>`, from: `p${i}@x.example.net`, subject: `s${i}`, body: `b${i}`, receivedDateTime: AT });
	const first = await deltaRound(w.adapter.parsed, w.send, { mailbox: A, folder: "inbox", deltatoken: null });
	assert.deepEqual(
		first.messages.map((m) => m.graph_id),
		["msg-1", "msg-2", "msg-3", "msg-4", "msg-5"],
	);
	assert.equal(first.cursor.deltatoken, "5");
	assert.equal(first.messages[0]?.label, "untrusted");
	assert.deepEqual(first.messages[0]?.reply_to, ["attacker@elsewhere.example.net"]);
	w.fake.deliver(A, { id: "msg-6", internetMessageId: "<6@x.example.net>", from: "p6@x.example.net", subject: "s6", body: "b6", receivedDateTime: AT });
	const second = await deltaRound(w.adapter.parsed, w.send, first.cursor);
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
		await assert.rejects(deltaRound(w.adapter.parsed, w.send, { mailbox: A, folder: "inbox", deltatoken: null }), Disallowed, name);
		assert.equal(w.fake.calls.length, 1, `${name}: only the first page was fetched`);
	}
	// A link's path is never read: a link to another mailbox continues this mailbox's round.
	const w = world();
	w.fake.deliver(A, { id: "msg-2", internetMessageId: "<2@x.example.net>", from: "p@x.example.net", subject: "s", body: "b", receivedDateTime: AT });
	w.fake.deliver(A, { id: "msg-3", internetMessageId: "<3@x.example.net>", from: "p@x.example.net", subject: "s", body: "b", receivedDateTime: AT });
	w.fake.hostileLink = `https://${GRAPH}/v1.0/users/${encodeURIComponent(B)}/mailFolders/inbox/messages/delta?$skiptoken=2`;
	await deltaRound(w.adapter.parsed, w.send, { mailbox: A, folder: "inbox", deltatoken: null });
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
	const created = (await w.send(createSubscription({ mailbox: A, folder: "inbox", notification_url: "https://hooks.example.com/m365", client_state: "fixture-client-state", at: AT }))) as { id: string; expirationDateTime: string };
	assert.ok(Date.parse(created.expirationDateTime) - Date.parse(AT) < 10_080 * 60_000);
	const sub: Subscription = { id: created.id, mailbox: A, folder: "inbox", expires_at: created.expirationDateTime as Instant, client_state_sha256: sha256("fixture-client-state") };
	assert.equal(dueForRenewal(sub, AT), false);
	const later = new Date(Date.parse(created.expirationDateTime) - 3_600_000).toISOString() as Instant;
	assert.equal(dueForRenewal(sub, later), true);
	await w.send(renewSubscription(sub, later));
	assert.ok(Date.parse(w.fake.subscriptions.get(created.id)?.expirationDateTime ?? "") > Date.parse(created.expirationDateTime));
	await assert.rejects(w.send(createSubscription({ mailbox: B, folder: "inbox", notification_url: "https://hooks.example.com/m365", client_state: "x", at: AT })), (e: unknown) => e instanceof GraphError && e.status === 403);
});

test("business A's app reads A's mailbox and is denied B's and the owner's", async () => {
	const w = world();
	assert.ok((await deltaRound(w.adapter.parsed, w.send, { mailbox: A, folder: "inbox", deltatoken: null })).messages.length > 0);
	for (const box of [B, OWNER]) await assert.rejects(deltaRound(w.adapter.parsed, w.send, { mailbox: box, folder: "inbox", deltatoken: null }), (e: unknown) => e instanceof GraphError && e.status === 403, box);
});
