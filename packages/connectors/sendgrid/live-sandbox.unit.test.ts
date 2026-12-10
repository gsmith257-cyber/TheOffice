// The runbook's sandbox check against fakes: the requests it sends are the adapter's own, in sandbox mode, and it
// passes only when SendGrid validates both.
//   node --test packages/connectors/sendgrid/live-sandbox.unit.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeSendGrid } from "./fake.ts";
import { liveSandbox } from "./live-sandbox.ts";
import { sendgridTransport } from "./transport.ts";

const CREDENTIAL = "fixture-sendgrid-key";
const o = { from: "hello@shop.example.com", to: "check@test.example.net", credential: CREDENTIAL, now: Date.parse("2026-12-10T12:00:00.000Z") };

test("the check sends a new message and a confirmation link in sandbox mode, as the adapter builds them, and passes on two 200s", async () => {
	const seen: { url: string; init: RequestInit }[] = [];
	const fetchFn = async (url: string | URL | Request, init?: RequestInit) => (seen.push({ url: String(url), init: init ?? {} }), new Response(null, { status: 200 }));
	const report = await liveSandbox(sendgridTransport({ environment: "development", fetchFn }), o);
	assert.deepEqual(report, { sent: [{ operation: "mail.send", status: 200 }, { operation: "mail.send", status: 200 }], error: null, code: 0 });
	assert.equal(seen.length, 2);
	for (const { url, init } of seen) {
		assert.equal(url, "https://api.sendgrid.com/v3/mail/send");
		assert.deepEqual([init.method, (init.headers as Record<string, string>).authorization], ["POST", `Bearer ${CREDENTIAL}`]);
		const body = JSON.parse(String(init.body));
		assert.deepEqual(body.mail_settings, { sandbox_mode: { enable: true }, footer: { enable: false } });
		assert.deepEqual(body.personalizations[0].to, [{ email: o.to }]);
		assert.equal(body.from.email, o.from);
	}
	assert.match(JSON.parse(String(seen[1]?.init.body)).content[0].value, /^https:\/\/example\.com\/confirm\/\S+$/m);
});

test("against the fake, both sends validate and nothing is delivered", async () => {
	const fake = new FakeSendGrid(CREDENTIAL);
	assert.equal((await liveSandbox(fake, o)).code, 0);
	assert.deepEqual([fake.validated.length, fake.delivered.length], [2, 0]);
});

test("the check fails on a refused send, and on a 202 that says SendGrid ignored sandbox mode", async () => {
	const refused = await liveSandbox(sendgridTransport({ environment: "development", fetchFn: async () => new Response('{"errors":[{"message":"The from address does not match a verified Sender Identity."}]}', { status: 403 }) }), o);
	assert.deepEqual([refused.code, refused.sent], [1, []]);
	assert.match(refused.error ?? "", /403/);
	const delivered = await liveSandbox(sendgridTransport({ environment: "development", fetchFn: async () => new Response(null, { status: 202 }) }), o);
	assert.deepEqual([delivered.code, delivered.sent], [1, [{ operation: "mail.send", status: 202 }]]);
	assert.match(delivered.error ?? "", /not a sandbox validation/);
});
