// The runbook's live reply test against the fake Graph: a reply to a mail with a Reply-To reaches only its sender,
// sent.lookup finds it by its key, and the report says how long it took to land.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request } from "../../executor/connector.ts";
import { virtualClock } from "../../executor/fake.ts";
import { FakeGraph } from "./fake.ts";
import { liveReply } from "./live-reply.ts";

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
	assert.deepEqual(r, { calls: ["message.createReply", "draft.update", "draft.send", "sent.lookup"], found_after_seconds: 0, sent_to: [SENDER], sent_cc: [], sent_bcc: [], code: 0 });
	assert.deepEqual(fake.sent.map((s) => [s.to, s.cc, s.bcc]), [[[SENDER], [], []]]);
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
