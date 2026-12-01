// The executor's pure checks: the manifest schema (G-24), the bank adapter's allowlist (G-57) and the start check
// (G-26).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bankAllows, liveProblems, type Manifest, type Method, parseManifest, sendsMoney } from "../core/connector/manifest.ts";
import { Disallowed, guard, requestFor } from "./connector.ts";
import { BANK_HOST, bankManifest, FakeBank, VENDOR_HOST, vendorManifest } from "./fake.ts";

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

test("G-57: a call to a send-money endpoint never leaves the executor", async () => {
	const bank = new FakeBank();
	const m = parsed(bankManifest());
	const ops = bankManifest().operations as Record<string, unknown>;
	// Every request below goes to the fake bank through the guard, so only what the guard lets through reaches it.
	const leave = async (manifest: Manifest, method: Method, path: string, body: Record<string, unknown> | null = null) => {
		try {
			await bank.send(guard(manifest, { method, host: BANK_HOST, path, body, key: null, credential: "token" }));
		} catch (e) {
			if (!(e instanceof Disallowed)) throw e;
		}
	};
	assert.throws(() => requestFor(m, { operation: "send_money", params: { account: "acct-1" }, body: { amount_cents: 100 }, key: "k" }, "token"), Disallowed, "an operation the manifest does not list");
	const declared = bankManifest({ operations: { ...ops, send_money: { effect: "write", method: "POST", host: BANK_HOST, path: "/v1/account/{account}/transactions" } } });
	assert.deepEqual(errors(declared), ["manifest.operations.send_money: POST /v1/account/{account}/transactions moves money, which no connector may do (G-57)"]);
	// Each spelling of a send-money route: the schema refuses it, and a manifest that slipped past the schema still
	// cannot send it.
	const shapes: [Method, string][] = [
		["POST", "/v1/account/acct-1/transactions"],
		["POST", "/v1/account/acct-1/transactions?dry_run=false"],
		["POST", "/v1/account/acct-1/transactions#x"],
		["POST", "/v1/account/acct-1/Transactions"],
		["POST", "/v1/account/acct-1/transactions%2F"],
		["POST", "/v1/account/acct-1/transactions%252F"],
		["PUT", "/v1/account/acct-1/transactions"],
		["PATCH", "/v1/account/acct-1/TRANSFERS"],
		["POST", "/v1/account/acct-1/request-send-money?x=1"],
		["POST", "/v1/account/acct-1/transactions/"],
		["POST", "/v1/transfer"],
		["POST", "/v1/recipients"],
		["POST", "/v1/payments"],
		// A route by a name no denylist knows: the bank's allowlist holds only reads and card operations.
		["POST", "/v1/account/acct-1/outgoing"],
	];
	for (const [method, path] of shapes) {
		const op = { effect: "write" as const, method, host: BANK_HOST, path };
		assert.notDeepEqual(errors(bankManifest({ operations: { ...ops, send: op } })), [], `the schema refuses ${method} ${path}`);
		await leave({ ...m, operations: { ...m.operations, send: op } }, method, path);
		await leave(m, method, path);
		if (!path.endsWith("/outgoing")) assert.ok(sendsMoney(method, path), `the denylist alone knows ${method} ${path}`);
	}
	// A query never leaves, even on a card route of a manifest that slipped past the schema.
	const queried = { effect: "write" as const, method: "POST" as const, host: BANK_HOST, path: "/v1/cards?limit=raise" };
	await leave({ ...m, operations: { ...m.operations, queried } }, "POST", queried.path);
	const payout = { effect: "write", method: "POST", host: VENDOR_HOST, path: "/v1/Payouts" };
	assert.ok(errors(vendorManifest({ operations: { ...(vendorManifest().operations as object), payout } })).some((e) => e.includes("moves money")), "any connector, not only the bank");
	// An operation's path has one spelling: no query, fragment or percent-encoding, on a read too.
	for (const path of ["/v1/purchases/{key}?expand=charge", "/v1/purchases/{key}#charge", "/v1/purchases/%7Bkey%7D"])
		assert.ok(errors(vendorManifest({ operations: { ...(vendorManifest().operations as object), lookup: { effect: "read", method: "GET", host: VENDOR_HOST, path } } })).some((e) => e.startsWith("manifest.operations.lookup.path")), path);
	// Only the manifest's own operations leave, reads included.
	await leave(m, "GET", "/v1/account/acct-1/statements");
	// The read feed and a card operation do reach the bank, and nothing else did.
	await leave(m, "GET", "/v1/account/acct-1/transactions");
	await leave(m, "POST", "/v1/cards", { limit_cents: 100 });
	assert.deepEqual(
		bank.received.map((r) => `${r.method} ${r.path}`),
		["GET /v1/account/acct-1/transactions", "POST /v1/cards"],
	);
	const read = requestFor(m, { operation: "transactions", params: { account: "acct-1" }, body: null, key: null }, "token");
	assert.deepEqual([read.method, read.path], ["GET", "/v1/account/acct-1/transactions"], "requestFor builds the read feed");
});

test("G-57: a send-money word inside a segment is a send-money route on any connector", () => {
	const write = (path: string) => ({ effect: "write" as const, method: "POST" as const, host: VENDOR_HOST, path });
	const vendor = (rail: string, path: string) => vendorManifest({ rail, operations: { ...(vendorManifest().operations as object), x: write(path) } });
	const routes: [string, string][] = [
		["card", "/v1/book-transfers"],
		["card", "/v1/wire-transfers"],
		["card", "/v1/ach-transfers"],
		["processor_refund", "/v1/treasury/outbound_payments"],
		["processor_refund", "/v1/treasury/outbound_transfers"],
		["card", "/v1/send-money"],
		["card", "/v1/checks"],
		["card", "/v1/withdrawals"],
		["card", "/v1/disbursements"],
		["none", "/v1/Payment.Orders"],
	];
	for (const [rail, path] of routes) {
		assert.ok(errors(vendor(rail, path)).some((e) => e.includes("moves money")), `the schema refuses ${rail} POST ${path}`);
		const m = parsed(vendorManifest({ rail }));
		assert.throws(() => guard({ ...m, operations: { ...m.operations, x: write(path) } }, { method: "POST", host: VENDOR_HOST, path, body: null, key: null, credential: "token" }), Disallowed, path);
	}
	// A route with no send-money word still loads, and `checkout` is not `check`.
	for (const path of ["/v1/refunds", "/v1/purchases", "/v1/charges", "/v1/cards/{card}/freeze", "/v1/checkout/sessions"]) assert.deepEqual(errors(vendor("processor_refund", path)), [], path);
});

// A request to the fake bank through the guard: only what the guard lets through reaches it.
async function through(bank: FakeBank, m: Manifest, method: Method, path: string) {
	try {
		await bank.send(guard(m, { method, host: BANK_HOST, path, body: null, key: null, credential: "token" }));
	} catch (e) {
		if (!(e instanceof Disallowed)) throw e;
	}
}

test("G-57: a placeholder value never moves a request to another route", async () => {
	const bank = new FakeBank();
	const freeze = parsed(bankManifest({ operations: { ...(bankManifest().operations as object), card_freeze: { effect: "write", method: "POST", host: BANK_HOST, path: "/v1/account/{account}/cards/{card}/freeze" } } }));
	const call = (params: Record<string, string>) => ({ operation: "card_freeze", params, body: null, key: null });
	// Each would leave as a path that URL normalization turns into a bank write off the card routes.
	for (const params of [{ account: "acct-1", card: ".." }, { account: "..", card: ".." }, { account: "acct-1", card: "." }, { account: "acct-1", card: "" }, { account: "acct-1", card: "%2e%2e" }, { account: "acct-1", card: "../.." }, { account: "acct-1", card: "..\\.." }])
		assert.throws(() => requestFor(freeze, call(params), "token"), Disallowed, JSON.stringify(params));
	// The same paths built by hand, past requestFor, never reach the bank.
	for (const path of ["/v1/account/acct-1/cards/../freeze", "/v1/account/../cards/../freeze", "/v1/account/acct-1/cards/./freeze", "/v1/account/acct-1/cards/%2E%2E/freeze", "/v1/account/acct-1/cards/.%2e/freeze"])
		await through(bank, freeze, "POST", path);
	assert.deepEqual(bank.received, []);
	// The bank's allowlist reads the route a server reaches, after its dot segments.
	assert.equal(bankAllows("POST", "/v1/account/acct-1/cards/../freeze"), false);
	assert.equal(bankAllows("POST", "/v1/account/acct-1/cards/card-1/freeze"), true);
	// Any connector, a read included: a key of ".." would read another route.
	const vendor = parsed(vendorManifest());
	assert.throws(() => requestFor(vendor, { operation: "lookup", params: { key: ".." }, body: null, key: null }, "token"), Disallowed);
	for (const path of ["/v1/purchases/..", "/v1/purchases/%2E%2e", "/v1/purchases/%252e%252e"])
		assert.throws(() => guard(vendor, { method: "GET", host: VENDOR_HOST, path, body: null, key: null, credential: "token" }), Disallowed, path);
	// A value with a dot that is not a dot segment is encoded and leaves.
	assert.equal(requestFor(freeze, call({ account: "acct-1", card: "card_1.v2" }), "token").path, "/v1/account/acct-1/cards/card_1.v2/freeze");
	assert.equal(requestFor(freeze, call({ account: "acct-1", card: "a/b" }), "token").path, "/v1/account/acct-1/cards/a%2Fb/freeze");
});

test("G-57: the bank allowlist binds every connector to an account that sends bank transfers, whatever its provider is called", async () => {
	const bank = new FakeBank();
	const send = { effect: "write" as const, method: "POST" as const, host: BANK_HOST, path: "/v1/account/{account}/send" };
	for (const provider of ["bank", "mercury", "operating-account"]) {
		// A key outside the treasury vault scope, so the rail alone binds it.
		const raw = bankManifest({ provider, auth: { method: "api_key", secrets: ["bank-feed-key"], scopes: ["transactions:read"] } });
		assert.deepEqual(errors({ ...raw, operations: { ...(raw.operations as object), send } }), ["manifest.operations.send: the bank connector allows reads and card operations only, not POST /v1/account/{account}/send (G-57)"], provider);
		const m = parsed(raw);
		await through(bank, { ...m, operations: { ...m.operations, send } }, "POST", "/v1/account/acct-1/send");
	}
	assert.deepEqual(bank.received, []);
	// Every manifest names its rail, so a bank cannot leave it out.
	const { rail: _, ...unnamed } = bankManifest();
	assert.deepEqual(errors(unnamed), ["manifest.rail must be one of card, processor_refund, bank_transfer, none"]);
});

test("G-57: a connector that holds the bank token gets the bank allowlist, whatever rail it declares", async () => {
	const bank = new FakeBank();
	for (const rail of ["card", "processor_refund", "none"])
		for (const [name, path] of [["close", "/v1/account/{account}/close"], ["send", "/v1/account/{account}/send"], ["book", "/v1/book-entries"]] as const) {
			const op = { effect: "write" as const, method: "POST" as const, host: BANK_HOST, path };
			const raw = bankManifest({ rail });
			assert.deepEqual(errors({ ...raw, operations: { ...(raw.operations as object), [name]: op } }), [`manifest.operations.${name}: the bank connector allows reads and card operations only, not POST ${path} (G-57)`], `${rail} ${path}`);
			const m = parsed(raw);
			await through(bank, { ...m, operations: { ...m.operations, [name]: op } }, "POST", path.replace("{account}", "acct-1"));
		}
	// Only the bank's own card operation leaves.
	await through(bank, parsed(bankManifest({ rail: "card" })), "POST", "/v1/cards");
	assert.deepEqual(bank.received.map((r) => `${r.method} ${r.path}`), ["POST /v1/cards"]);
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
