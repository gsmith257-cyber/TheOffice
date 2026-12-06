// The runbook's live reply test against the fake Graph: a reply to a mail with a Reply-To reaches only its sender,
// sent.lookup finds it by its key, and the report says how long it took to land.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request } from "../../executor/connector.ts";
import { virtualClock } from "../../executor/fake.ts";
import { FakeGraph } from "./fake.ts";
import { liveReply } from "./live-reply.ts";
import { KEY_PROPERTY } from "./mail.ts";

const A = "support@a.example.com";
const TOKEN = "fixture-token-a";
const SENDER = "operator-test@outside.example.net";
const REPLY_TO = "operator-reply-to@outside.example.net";

function tenant() {
	const fake = new FakeGraph(new Map([[TOKEN, [A]]]));
	fake.deliver(A, { id: "test-1", internetMessageId: "<t1@outside.example.net>", from: SENDER, replyTo: REPLY_TO, subject: "live reply test", body: "please reply", receivedDateTime: "2026-12-04T12:00:00.000Z" });
	return fake;
}
const opts = { mailbox: A, message: "test-1", to: SENDER, key: "live-test-1", token: TOKEN };

test("the live reply goes to the sender alone, and the lookup finds it by its key", async () => {
	const fake = tenant();
	const r = await liveReply((q) => fake.send(q), opts, virtualClock("2026-12-04T12:00:00.000Z"));
	assert.deepEqual(r, { calls: ["message.createReply", "draft.update", "drafts.lookup", "draft.send", "sent.lookup"], found_after_seconds: 0, sent_to: [SENDER], sent_cc: [], sent_bcc: [], error: null, code: 0 });
	assert.deepEqual(fake.sent.map((s) => [s.to, s.cc, s.bcc]), [[[SENDER], [], []]]);
});

test("each run signs its reply's unsubscribe link with a fresh throwaway key, so the link unsubscribes nobody", async () => {
	const links = [];
	for (let i = 0; i < 2; i++) {
		const fake = tenant();
		await liveReply((q) => fake.send(q), opts, virtualClock("2026-12-04T12:00:00.000Z"));
		links.push(/https:\/\/example\.com\/unsubscribe\/\S+/.exec(fake.sent[0]?.content ?? "")?.[0]);
	}
	assert.ok(links[0] && links[1], "the reply carries the link");
	assert.notEqual(links[0], links[1], "two runs, same time and recipient: a fixed key would sign the same link");
});

test("the report measures the landing time, and fails a reply that never lands or reached anyone else", async () => {
	// Sent Items shows the copy only after 45 seconds.
	const late = tenant();
	const clock = virtualClock("2026-12-04T12:00:00.000Z");
	let sentAt = 0;
	const slow = async (q: Request) => {
		if (q.path.endsWith("/send")) sentAt = clock.now();
		if (q.path.endsWith("/sentitems/messages") && clock.now() - sentAt < 45_000) return { value: [] };
		return late.send(q);
	};
	const r = await liveReply(slow, opts, clock);
	assert.equal(r.found_after_seconds, 45);
	assert.equal(r.code, 0);

	const never = tenant();
	const lost = await liveReply(async (q) => (q.path.endsWith("/sentitems/messages") ? { value: [] } : never.send(q)), opts, virtualClock("2026-12-04T12:00:00.000Z"));
	assert.deepEqual([lost.found_after_seconds, lost.code], [null, 1]);

	const wide = tenant();
	const copied = await liveReply(async (q) => {
		const a = (await wide.send(q)) as { value?: { ccRecipients?: unknown[] }[] } | undefined;
		if (q.path.endsWith("/sentitems/messages")) for (const m of a?.value ?? []) m.ccRecipients = [{ emailAddress: { address: REPLY_TO } }];
		return a;
	}, opts, virtualClock("2026-12-04T12:00:00.000Z"));
	assert.deepEqual([copied.sent_cc, copied.code], [[REPLY_TO], 1]);
});

// A transport that rewrites what the Sent Items lookup answers.
const rewritten = (fake: FakeGraph, change: (copies: Record<string, unknown>[]) => Record<string, unknown>[]) => async (q: Request) => {
	const a = (await fake.send(q)) as { value?: Record<string, unknown>[] } | undefined;
	return q.path.endsWith("/sentitems/messages") && a?.value?.length ? { value: change(a.value) } : a;
};

test("the report fails two copies of the reply, or a copy to anyone but the sender", async () => {
	const twice = await liveReply(rewritten(tenant(), (v) => [...v, ...v]), opts, virtualClock("2026-12-04T12:00:00.000Z"));
	assert.deepEqual([twice.sent_to, twice.code], [[SENDER], 1]);
	const elsewhere = await liveReply(rewritten(tenant(), (v) => v.map((m) => ({ ...m, toRecipients: [{ emailAddress: { address: REPLY_TO } }] }))), opts, virtualClock("2026-12-04T12:00:00.000Z"));
	assert.deepEqual([elsewhere.sent_to, elsewhere.code], [[REPLY_TO], 1]);
});

test("a refused draft or an HTTP error ends in the JSON report with code 1, not a stack", async () => {
	const widened = tenant();
	widened.keepCc = REPLY_TO;
	const refused = await liveReply((q) => widened.send(q), opts, virtualClock("2026-12-04T12:00:00.000Z"));
	assert.deepEqual([refused.calls, refused.code], [["message.createReply", "draft.update", "drafts.lookup", "drafts.lookup", "draft.delete"], 1]);
	assert.match(refused.error ?? "", /the draft goes to/);
	assert.equal(widened.sent.length, 0);
	assert.equal(widened.drafts.size, 0, "the refused draft, keyed, is deleted");

	// A tenant that drops the key the draft update stamps fails the test, and the draft goes by its id.
	const dropped = tenant();
	dropped.dropUpdateProps = true;
	const unkeyed = await liveReply((q) => dropped.send(q), opts, virtualClock("2026-12-04T12:00:00.000Z"));
	assert.deepEqual([unkeyed.calls, unkeyed.code], [["message.createReply", "draft.update", "drafts.lookup", "drafts.lookup", "draft.delete"], 1]);
	assert.match(unkeyed.error ?? "", /kept the key on 0 drafts/);
	assert.deepEqual([dropped.sent.length, dropped.drafts.size], [0, 0]);

	// Another draft that carries the same key, such as one left by an earlier run with it, fails the test too.
	const twice = tenant();
	twice.drafts.set("stale", { mailbox: A, id: "stale", inReplyTo: "test-1", to: [REPLY_TO], cc: [], bcc: [], content: "c", props: { [KEY_PROPERTY]: opts.key } });
	const several = await liveReply((q) => twice.send(q), opts, virtualClock("2026-12-04T12:00:00.000Z"));
	assert.equal(several.code, 1);
	assert.match(several.error ?? "", /kept the key on 2 drafts/);
	assert.deepEqual([twice.sent.length, twice.drafts.size], [0, 0]);

	// One keyed draft is not enough: on a tenant that dropped the stamp, the one draft with the key is a stale one, not
	// the reply's, so the test fails and sends nothing.
	const stale = tenant();
	stale.dropUpdateProps = true;
	stale.drafts.set("stale", { mailbox: A, id: "stale", inReplyTo: "test-1", to: [REPLY_TO], cc: [], bcc: [], content: "c", props: { [KEY_PROPERTY]: opts.key } });
	const elsewhere = await liveReply((q) => stale.send(q), opts, virtualClock("2026-12-04T12:00:00.000Z"));
	assert.equal(elsewhere.code, 1);
	assert.match(elsewhere.error ?? "", /kept the key on 1 drafts, not on the reply draft alone/);
	assert.equal(elsewhere.calls.includes("draft.send"), false);
	assert.deepEqual([stale.sent.length, stale.drafts.size], [0, 0]);

	const missing = await liveReply((q) => tenant().send(q), { ...opts, message: "no-such-message" }, virtualClock("2026-12-04T12:00:00.000Z"));
	assert.deepEqual([missing.calls, missing.error, missing.code], [["message.createReply", "drafts.lookup"], "404 ErrorItemNotFound", 1], "nothing to update, and no keyed draft to delete");
});

// Graph keeps no idempotency key, so a second createReply would make a second draft that no receipt names. The
// transport sends each request once: an error answer or a lost one is the caller's to resolve, never a resend.
test("the live transport sends a createReply or a send once, even when Graph answers 503", async () => {
	const { fetchSend } = (await import("./live-reply.ts")) as { fetchSend?: (token: string, f: typeof fetch) => (r: Request) => Promise<unknown> };
	assert.equal(typeof fetchSend, "function", "live-reply.ts exports its transport");
	for (const path of [`/v1.0/users/${A}/messages/test-1/createReply`, `/v1.0/users/${A}/messages/draft-1/send`]) {
		let calls = 0;
		const unavailable = (async () => {
			calls++;
			return new Response('{"error":{"code":"serviceUnavailable"}}', { status: 503 });
		}) as typeof fetch;
		const r: Request = { method: "POST", host: "graph.microsoft.com", path, query: {}, body: null, key: null, credential: TOKEN };
		await assert.rejects(fetchSend?.(TOKEN, unavailable)(r) ?? Promise.reject(new Error("none")), /HTTP 503/);
		assert.equal(calls, 1, path);
	}
});
