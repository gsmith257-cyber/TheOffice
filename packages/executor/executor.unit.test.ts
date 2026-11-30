// The executor's pure checks: the manifest schema (G-24), the bank adapter's allowlist (G-57) and the start check
// (G-26).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { liveProblems, type Manifest, parseManifest } from "../core/connector/manifest.ts";
import { Disallowed, guard, requestFor } from "./connector.ts";
import { BANK_HOST, bankManifest, FakeBank, vendorManifest } from "./fake.ts";

const j = (...parts: string[]) => parts.join("");
const parsed = (raw: unknown): Manifest => {
	const m = parseManifest(raw);
	return m.ok ? m.value : assert.fail(m.errors.join("; "));
};
const errors = (raw: unknown) => {
	const m = parseManifest(raw);
	return m.ok ? [] : m.errors;
};

test("G-24: a connector with a null recovery date cannot go live", () => {
	assert.deepEqual(liveProblems(parsed(vendorManifest()), "development"), []);
	const unverified = parsed(vendorManifest({ account: { owner_login: "owner", recovery_email: "owner recovery address", owner_recoverable_verified_at: null } }));
	assert.deepEqual(liveProblems(unverified, "development"), ["the owner has not verified that the account is owner-recoverable"]);
	assert.deepEqual(liveProblems(parsed(vendorManifest()), "production"), ["the manifest is tagged development, and this process runs in production"]);
});

test("G-24: the manifest schema refuses a missing field, an unknown field and an operation off its endpoints", () => {
	const { account: _, ...missing } = vendorManifest();
	assert.ok(errors(missing).some((e) => e.startsWith("manifest.account")));
	assert.deepEqual(errors(vendorManifest({ extra: 1 })), ["manifest.extra is not a field"]);
	const off = vendorManifest({ operations: { ...(vendorManifest().operations as object), purchase: { effect: "write", method: "POST", host: "api.elsewhere.example", path: "/v1/purchases" } } });
	assert.deepEqual(errors(off), ["manifest.operations.purchase: api.elsewhere.example is not one of the endpoints"]);
});

test("G-16: a connector that writes needs a lookup by idempotency key, and a key that outlives the landing bound", () => {
	assert.ok(errors(vendorManifest({ retry: { idempotency: true, lookup: null, max_landing_seconds: 120, key_lifetime_seconds: 86_400 } }))[0]?.startsWith("manifest.retry: a connector that writes"));
	assert.ok(errors(vendorManifest({ retry: { idempotency: true, lookup: "lookup", max_landing_seconds: 120, key_lifetime_seconds: 60 } }))[0]?.startsWith("manifest.retry: the idempotency key must outlive"));
});

test("G-57: a call to a send-money endpoint never leaves the executor", () => {
	const bank = new FakeBank();
	const m = parsed(bankManifest());
	const send = { operation: "send_money", params: { account: "acct-1" }, body: { amount_cents: 100 }, key: "k" };
	assert.throws(() => requestFor(m, send, "token"), Disallowed, "an operation the manifest does not list");
	const declared = bankManifest({ operations: { ...(bankManifest().operations as object), send_money: { effect: "write", method: "POST", host: BANK_HOST, path: "/v1/account/{account}/transactions" } } });
	assert.deepEqual(errors(declared), ["manifest.operations.send_money: POST /v1/account/{account}/transactions moves money, which no connector may do (G-57)"]);
	// A manifest that slipped past the schema still cannot send it.
	const forged = { ...m, operations: { ...m.operations, send_money: { effect: "write" as const, method: "POST" as const, host: BANK_HOST, path: "/v1/account/{account}/transactions" } } };
	assert.throws(() => requestFor(forged, send, "token"), Disallowed);
	for (const path of ["/v1/transfer", "/v1/account/acct-1/request-send-money", "/v1/recipients", "/v1/payments"])
		assert.throws(() => guard(m, { method: "POST", host: BANK_HOST, path, body: null, key: null, credential: "token" }), Disallowed, path);
	assert.equal(bank.received.length, 0);
	const read = requestFor(m, { operation: "transactions", params: { account: "acct-1" }, body: null, key: null }, "token");
	assert.deepEqual([read.method, read.path], ["GET", "/v1/account/acct-1/transactions"], "the read feed is allowed");
});

test("G-26: a development executor with a live key exits, and names the key's reference, never the key", () => {
	const dir = mkdtempSync(join(tmpdir(), "executor-start-"));
	const live = j("sk", "_live_", "fixture0000000000000000");
	const run = (environment: string, credentials: unknown[]) => {
		const file = join(dir, "credentials.json");
		writeFileSync(file, JSON.stringify(credentials));
		return spawnSync(process.execPath, [new URL("./start.ts", import.meta.url).pathname], { env: { ...process.env, OFFICE_ENV: environment, EXECUTOR_CREDENTIALS: file }, encoding: "utf8" });
	};
	const bad = run("development", [{ ref: "vendor-api-key", environment: "development", secret: live }]);
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /vendor-api-key is a live-mode key/);
	assert.equal(bad.stderr.includes(live), false);
	assert.equal(run("development", [{ ref: "vendor-api-key", environment: "production", secret: j("sk", "_test_", "x") }]).status, 1, "a credential tagged for another environment");
	assert.equal(run("development", [{ ref: "vendor-api-key", environment: "development", secret: j("sk", "_test_", "x") }]).status, 0);
	assert.equal(run("production", [{ ref: "vendor-api-key", environment: "production", secret: live }]).status, 0, "production uses live keys");
	assert.equal(run("staging", []).status, 1);
});
