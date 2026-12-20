// The account verify (verify.ts, L82 D1 a): each provider's account read is sent once through its source, and only an
// answer that names the account verifies it.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BusinessId } from "../core/ids.ts";
import type { Call } from "./connector.ts";
import { type AccountSource, accountVerifier } from "./verify.ts";

const biz = "biz_a" as BusinessId;
// A fake provider: what it answers each read, and every call it was sent.
const fake = (answer: (c: Call) => unknown, params: Record<string, string> = {}) => {
	const calls: Call[] = [];
	const src: AccountSource = { send: async (c) => (calls.push(c), answer(c)), params };
	return { calls, src };
};

test("each provider's account read is sent once, and its answer names the account and the merchant", async () => {
	const cases: [string, unknown, Record<string, string>, { id: string; merchant: string }][] = [
		["azure", { value: [{ subscriptionId: "sub-off", state: "Disabled" }, { subscriptionId: "sub-a", state: "Enabled" }] }, {}, { id: "sub-a", merchant: "Microsoft Azure" }],
		["stripe", { id: "acct_a", object: "account" }, {}, { id: "acct_a", merchant: "Stripe" }],
		["sendgrid", { username: "venture-a", user_id: 4242 }, {}, { id: "4242", merchant: "Twilio SendGrid" }],
		["m365-mail", { id: "AAMkInbox", displayName: "Inbox" }, { mailbox: "support@a.example" }, { id: "support@a.example", merchant: "Microsoft 365" }],
	];
	for (const [provider, answer, params, want] of cases) {
		const f = fake(() => answer, params);
		const asked: [string, BusinessId | null][] = [];
		const verify = accountVerifier(async (p, b) => (asked.push([p, b]), f.src));
		assert.deepEqual(await verify({ provider, business: biz }), { ok: true, account: { provider, ...want } }, provider);
		assert.deepEqual(asked, [[provider, biz]], `${provider}: the source is the business's`);
		assert.deepEqual(f.calls, [{ operation: "account.read", params, query: {}, body: null, key: null }], `${provider}: one account read`);
	}
});

test("an answer that names no account, an absent account and no source are not_found, and a provider with no reader reads nothing", async () => {
	const none = [
		["azure", { value: [{ subscriptionId: "sub-off", state: "Disabled" }] }],
		["stripe", { id: "cus_not_an_account" }],
		["sendgrid", {}],
		["m365-mail", { id: "AAMkInbox" }],
	] as const;
	for (const [provider, answer] of none) {
		const f = fake(() => answer);
		assert.deepEqual(await accountVerifier(async () => f.src)({ provider, business: biz }), { ok: false, reason: "not_found" }, provider);
		assert.equal(f.calls.length, 1, `${provider}: the read was sent`);
	}
	for (const status of [401, 403, 404]) {
		const f = fake(() => {
			throw Object.assign(new Error(`provider answered ${status}`), { status });
		});
		assert.deepEqual(await accountVerifier(async () => f.src)({ provider: "stripe", business: biz }), { ok: false, reason: "not_found" }, String(status));
	}
	assert.deepEqual(await accountVerifier(async () => null)({ provider: "stripe", business: null }), { ok: false, reason: "not_found" });
	// A provider error that does not say the account is absent is no answer: control's port reads it as executor_unavailable.
	const down = fake(() => {
		throw Object.assign(new Error("provider answered 503"), { status: 503 });
	});
	await assert.rejects(accountVerifier(async () => down.src)({ provider: "azure", business: null }), /503/);
	for (const provider of ["data-api", "gitlab", "constructor"]) {
		let asked = 0;
		assert.deepEqual(await accountVerifier(async () => (asked++, fake(() => ({ id: "x" })).src))({ provider, business: biz }), { ok: false, reason: "no_reader" }, provider);
		assert.equal(asked, 0, `${provider}: no source is asked`);
	}
	assert.deepEqual(await accountVerifier(async () => "no_reader")({ provider: "stripe", business: biz }), { ok: false, reason: "no_reader" });
});
