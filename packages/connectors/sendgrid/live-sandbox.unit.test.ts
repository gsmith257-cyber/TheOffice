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
	assert.deepEqual([report.code, report.error, report.sent.map((s) => [s.operation, s.answer])], [0, null, [["mail.send", { status: 200 }], ["mail.send", { status: 200 }]]]);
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

test("Live: the report records each request as it left, without the credential, and SendGrid's answer to it", async () => {
	const seen: RequestInit[] = [];
	const answers = ['{"note":"validated"}', ""];
	const fetchFn = async (_url: string | URL | Request, init?: RequestInit) => (seen.push(init ?? {}), new Response(answers.shift() || null, { status: 200 }));
	const report = await liveSandbox(sendgridTransport({ environment: "development", fetchFn }), o);
	assert.equal(report.code, 0);
	assert.deepEqual(
		report.sent.map((s) => [s.request.method, s.request.host, s.request.path, s.request.body, s.answer]),
		seen.map((init, i) => ["POST", "api.sendgrid.com", "/v3/mail/send", JSON.parse(String(init.body)), i ? { status: 200 } : { note: "validated", status: 200 }]),
	);
	assert.ok(!JSON.stringify(report).includes(CREDENTIAL) && report.sent.every((s) => !("credential" in s.request)), "no credential in the report");
	const refused = await liveSandbox(sendgridTransport({ environment: "development", fetchFn: async () => new Response('{"errors":[{"message":"bad sender"}]}', { status: 403 }) }), o);
	assert.deepEqual(refused.sent.map((s) => s.answer), [{ status: 403, errors: [{ message: "bad sender" }] }], "a refusal is an answer too");
});

test("against the fake, both sends validate and nothing is delivered", async () => {
	const fake = new FakeSendGrid(CREDENTIAL);
	assert.equal((await liveSandbox(fake, o)).code, 0);
	assert.deepEqual([fake.validated.length, fake.delivered.length], [2, 0]);
});

test("the check fails on a refused send, and on a 202 that says SendGrid ignored sandbox mode", async () => {
	const refused = await liveSandbox(sendgridTransport({ environment: "development", fetchFn: async () => new Response('{"errors":[{"message":"The from address does not match a verified Sender Identity."}]}', { status: 403 }) }), o);
	assert.deepEqual([refused.code, refused.sent.length], [1, 1]);
	assert.match(refused.error ?? "", /403/);
	const delivered = await liveSandbox(sendgridTransport({ environment: "development", fetchFn: async () => new Response(null, { status: 202 }) }), o);
	assert.deepEqual([delivered.code, delivered.sent.map((s) => s.answer)], [1, [{ status: 202 }]]);
	assert.match(delivered.error ?? "", /not a sandbox validation/);
});
