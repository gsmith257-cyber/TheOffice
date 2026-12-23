// The executor's pure checks: the manifest schema (G-24), the bank adapter's allowlist (G-57) and the start check
// (G-26).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bankAllows, liveProblems, type Manifest, type Method, movesRoute, parseManifest, sendsMoney } from "../core/connector/manifest.ts";
import { callFromLink, Disallowed, guard, type Request, requestDigest, requestFor, urlOf } from "./connector.ts";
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
// A request built by hand, past requestFor.
const req = (method: Method, host: string, path: string, query: Record<string, string> = {}): Request => ({ method, host, path, query, body: null, key: null, credential: "token" });

test("G-24: a connector with a null recovery date cannot go live", () => {
	assert.deepEqual(liveProblems(parsed(vendorManifest()), "development"), []);
	const unverified = parsed(vendorManifest({ account: { owner_login: "owner", recovery_email: "owner recovery address", owner_recoverable_verified_at: null } }));
	assert.deepEqual(liveProblems(unverified, "development"), ["the owner has not verified that the account is owner-recoverable"]);
	assert.deepEqual(liveProblems(parsed(vendorManifest()), "production"), ["the manifest is tagged development, and this process runs in production"]);
});

test("G-24: a connector whose provider's terms do not allow automated access cannot go live", () => {
	const barred = parsed(vendorManifest({ automated_access: { allowed: false, clause: "https://vendor.example/terms#api", checked_on: "2026-11-30" } }));
	assert.deepEqual(liveProblems(barred, "development"), ["the provider's terms do not allow automated access"]);
});

test("G-24: the manifest schema refuses a missing field, an unknown field and an operation off its endpoints", () => {
	const { account: _, ...missing } = vendorManifest();
	assert.ok(errors(missing).some((e) => e.startsWith("manifest.account")));
	assert.deepEqual(errors(vendorManifest({ extra: 1 })), ["manifest.extra is not a field"]);
	const off = vendorManifest({ operations: { ...(vendorManifest().operations as object), purchase: { effect: "write", method: "POST", host: "api.elsewhere.example", path: "/v1/purchases" } } });
	assert.deepEqual(errors(off), ["manifest.operations.purchase: api.elsewhere.example is not one of the endpoints"]);
});

test("Unit: an operation may flag a hosted checkout, which defaults to false, and the schema refuses any other spelling", () => {
	const purchase = (extra: object) => vendorManifest({ operations: { ...(vendorManifest().operations as object), purchase: { effect: "write", method: "POST", host: VENDOR_HOST, path: "/v1/purchases", ...extra } } });
	assert.equal(parsed(purchase({})).operations.purchase?.checkout, false, "a manifest may leave the flag out");
	assert.equal(parsed(purchase({ checkout: true })).operations.purchase?.checkout, true);
	assert.equal(parsed(purchase({ checkout: false })).operations.purchase?.checkout, false);
	for (const checkout of ["true", 1, null, {}]) assert.deepEqual(errors(purchase({ checkout })), ["manifest.operations.purchase.checkout must be true or false"], JSON.stringify(checkout));
	assert.deepEqual(errors(purchase({ hosted_checkout: true })), ["manifest.operations.purchase.hosted_checkout is not a field"]);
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
			await bank.send(guard(manifest, { ...req(method, BANK_HOST, path), body }));
		} catch (e) {
			if (!(e instanceof Disallowed)) throw e;
		}
	};
	assert.throws(() => requestFor(m, { operation: "send_money", params: { account: "acct-1" }, query: {}, body: { amount_cents: 100 }, key: "k" }, "token"), Disallowed, "an operation the manifest does not list");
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
		const op = { effect: "write" as const, method, host: BANK_HOST, path, query: {} };
		assert.notDeepEqual(errors(bankManifest({ operations: { ...ops, send: op } })), [], `the schema refuses ${method} ${path}`);
		await leave({ ...m, operations: { ...m.operations, send: op } }, method, path);
		await leave(m, method, path);
		if (!path.endsWith("/outgoing")) assert.ok(sendsMoney(method, path), `the denylist alone knows ${method} ${path}`);
	}
	// A query never leaves, even on a card route of a manifest that slipped past the schema.
	const queried = { effect: "write" as const, method: "POST" as const, host: BANK_HOST, path: "/v1/cards?limit=raise", query: {} };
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
	const read = requestFor(m, { operation: "transactions", params: { account: "acct-1" }, query: {}, body: null, key: null }, "token");
	assert.deepEqual([read.method, read.path], ["GET", "/v1/account/acct-1/transactions"], "requestFor builds the read feed");
});

// G-14: a processor manifest records its dispute window, and no other rail needs one.
const disputesOf = (rail: string) => (rail === "processor_refund" ? { disputes: { window_days: 120, fee_cents: 1500 } } : {});

test("G-14: a processor manifest without its dispute window is refused", () => {
	assert.deepEqual(errors(vendorManifest({ rail: "processor_refund" })), ["manifest.disputes: a processor records its dispute window and fee (G-14)"]);
	assert.deepEqual(errors(vendorManifest({ rail: "processor_refund", disputes: { window_days: 0, fee_cents: -1 } })), ["manifest.disputes.window_days must be a positive whole number of days", "manifest.disputes.fee_cents must be a nonnegative whole number of cents"]);
	assert.deepEqual(errors(vendorManifest({ rail: "card" })), []);
});

test("G-57: a send-money word inside a segment is a send-money route on any connector", () => {
	const write = (path: string) => ({ effect: "write" as const, method: "POST" as const, host: VENDOR_HOST, path, query: {} });
	const vendor = (rail: string, path: string) => vendorManifest({ rail, ...disputesOf(rail), operations: { ...(vendorManifest().operations as object), x: write(path) } });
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
		const m = parsed(vendorManifest({ rail, ...disputesOf(rail) }));
		assert.throws(() => guard({ ...m, operations: { ...m.operations, x: write(path) } }, req("POST", VENDOR_HOST, path)), Disallowed, path);
	}
	// A route with no send-money word still loads, and `checkout` is not `check`.
	for (const path of ["/v1/refunds", "/v1/purchases", "/v1/charges", "/v1/cards/{card}/freeze", "/v1/checkout/sessions"]) assert.deepEqual(errors(vendor("processor_refund", path)), [], path);
});

// A request to the fake bank through the guard: only what the guard lets through reaches it.
async function through(bank: FakeBank, m: Manifest, method: Method, path: string) {
	try {
		await bank.send(guard(m, req(method, BANK_HOST, path)));
	} catch (e) {
		if (!(e instanceof Disallowed)) throw e;
	}
}

test("G-57: a placeholder value never moves a request to another route", async () => {
	const bank = new FakeBank();
	const freeze = parsed(bankManifest({ operations: { ...(bankManifest().operations as object), card_freeze: { effect: "write", method: "POST", host: BANK_HOST, path: "/v1/account/{account}/cards/{card}/freeze" } } }));
	const call = (params: Record<string, string>) => ({ operation: "card_freeze", params, query: {}, body: null, key: null });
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
	assert.throws(() => requestFor(vendor, { operation: "lookup", params: { key: ".." }, query: {}, body: null, key: null }, "token"), Disallowed);
	for (const path of ["/v1/purchases/..", "/v1/purchases/%2E%2e", "/v1/purchases/%252e%252e"])
		assert.throws(() => guard(vendor, req("GET", VENDOR_HOST, path)), Disallowed, path);
	// A value with a dot that is not a dot segment is encoded and leaves.
	assert.equal(requestFor(freeze, call({ account: "acct-1", card: "card_1.v2" }), "token").path, "/v1/account/acct-1/cards/card_1.v2/freeze");
	assert.equal(requestFor(freeze, call({ account: "acct-1", card: "a/b" }), "token").path, "/v1/account/acct-1/cards/a%2Fb/freeze");
});

test("G-57: the bank allowlist binds every connector to an account that sends bank transfers, whatever its provider is called", async () => {
	const bank = new FakeBank();
	const send = { effect: "write" as const, method: "POST" as const, host: BANK_HOST, path: "/v1/account/{account}/send", query: {} };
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
			const op = { effect: "write" as const, method: "POST" as const, host: BANK_HOST, path, query: {} };
			const raw = bankManifest({ rail, ...disputesOf(rail) });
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

// `c` percent-encoded `depth` times, its hex in upper or lower case. Depth 0 is the character itself.
const enc = (c: string, depth: number, upper: boolean): string => {
	if (depth === 0) return c;
	const hex = c.charCodeAt(0).toString(16).padStart(2, "0");
	return `%${"25".repeat(depth - 1)}${upper ? hex.toUpperCase() : hex}`;
};

test("G-57: an encoded ? or # in a placeholder value never hides a dot segment", async () => {
	const bank = new FakeBank();
	const freeze = parsed(bankManifest({ operations: { ...(bankManifest().operations as object), card_freeze: { effect: "write", method: "POST", host: BANK_HOST, path: "/v1/account/{account}/cards/{card}/freeze" } } }));
	const vendor = parsed(vendorManifest());
	const values: string[] = [];
	const paths: string[] = [];
	for (const mark of ["?", "#"])
		for (const depth of [0, 1, 2, 3])
			for (const upper of [true, false])
				for (const slash of ["/", "\\"])
					for (const slashDepth of [0, 1, 2]) {
						const sep = enc(slash, slashDepth, upper);
						values.push(`${enc(mark, depth, upper)}${sep}..${sep}..${sep}..${sep}send`, `${enc(mark, depth, upper)}${sep}${enc(".", depth, upper)}${enc(".", depth, !upper)}`);
						// By hand, the mark always encoded, so the path itself holds no raw ? or #.
						if (depth > 0) paths.push(`/v1/account/acct-1/cards/${enc(mark, depth, upper)}${sep}..${sep}..${sep}..${sep}send/freeze`);
					}
	for (const card of values) assert.throws(() => requestFor(freeze, { operation: "card_freeze", params: { account: "acct-1", card }, query: {}, body: null, key: null }, "token"), Disallowed, card);
	for (const path of paths) {
		await through(bank, freeze, "POST", path);
		assert.equal(movesRoute(path), true, path);
		assert.equal(sendsMoney("POST", path), true, path);
		assert.equal(bankAllows("POST", path), false, path);
	}
	assert.deepEqual(bank.received, []);
	// A read too: a lookup key cannot reach another route.
	for (const key of values) assert.throws(() => requestFor(vendor, { operation: "lookup", params: { key }, query: {}, body: null, key: null }, "token"), Disallowed, key);
	// A ? or # that hides no dot segment is refused as well: a path never carries a query.
	for (const key of ["a?b", "a#b"]) assert.throws(() => requestFor(vendor, { operation: "lookup", params: { key }, query: {}, body: null, key: null }, "token"), Disallowed, key);
	assert.equal(requestFor(vendor, { operation: "lookup", params: { key: "key-1" }, query: {}, body: null, key: null }, "token").path, "/v1/purchases/key-1");
});

const ARM_HOST = "management.azure.com";
const API_VERSION = "2024-04-01";
const armManifest = (over: Record<string, unknown> = {}) =>
	vendorManifest({
		provider: "azure-resource-manager",
		rail: "none",
		endpoints: [ARM_HOST, VENDOR_HOST],
		operations: {
			...(vendorManifest().operations as object),
			sites: { effect: "read", method: "GET", host: ARM_HOST, path: "/subscriptions/{subscription}/providers/Microsoft.Web/sites", query: { "api-version": API_VERSION } },
			charges: { effect: "read", method: "GET", host: VENDOR_HOST, path: "/v1/charges", query: { limit: null, starting_after: null } },
		},
		...over,
	});

test("Unit: a manifest operation declares its query keys, each fixed or set per call, and the schema refuses any other spelling", () => {
	const m = parsed(armManifest());
	assert.deepEqual(m.operations.sites?.query, { "api-version": API_VERSION });
	assert.deepEqual(m.operations.charges?.query, { limit: null, starting_after: null });
	assert.deepEqual(m.operations.purchase?.query, {}, "a manifest may leave query out");
	const withQuery = (query: unknown) => armManifest({ operations: { ...(armManifest().operations as object), sites: { effect: "read", method: "GET", host: ARM_HOST, path: "/subscriptions/{subscription}/sites", query } } });
	// A bracketed key passes only when the schema names it: Stripe's `created[gte]` and `expand[]`.
	for (const query of [{ $top: null }, { "api-version": "2024-04-01" }, { "a.b_c-d$": "x~y" }, { "created[gte]": null }, { "expand[]": null }, { "expand[]": "data.source" }, {}]) assert.deepEqual(errors(withQuery(query)), [], JSON.stringify(query));
	for (const query of [{ "": null }, { "1x": null }, { "a b": null }, { "a=b": null }, { "a&b": null }, { "created[gt]": null }, { "created[lte]": null }, { "created[gte][x]": null }, { "Created[gte]": null }, { "metadata[gte]": null }, { "expand[0]": null }, { "expand[][]": null }, { "Expand[]": null }, { [`a${"b".repeat(64)}`]: null }, { k: "" }, { k: "a b" }, { k: "a&b" }, { k: "a=b" }, { k: "a%20b" }, { k: "x".repeat(129) }, { k: 1 }, [], "api-version=1", null])
		assert.ok(errors(withQuery(query)).some((e) => e.startsWith("manifest.operations.sites.query")), JSON.stringify(query));
	// The parsed query is a copy: a change to the raw manifest after it loaded changes nothing.
	const raw = armManifest();
	const loaded = parsed(raw);
	(raw.operations as Record<string, { query: Record<string, unknown> }>).charges!.query.offset = null;
	assert.deepEqual(loaded.operations.charges?.query, { limit: null, starting_after: null });
});

test("Unit: requestFor sends every fixed key, lets a call set only the keys its operation declares, and no free-form query leaves", () => {
	const m = parsed(armManifest());
	const call = (operation: string, query: Record<string, string>, params: Record<string, string> = { subscription: "sub-1" }) => ({ operation, params, query, body: null, key: null });
	const sites = requestFor(m, call("sites", {}), "token");
	assert.deepEqual(sites.query, { "api-version": API_VERSION });
	assert.equal(urlOf(sites), `https://${ARM_HOST}/subscriptions/sub-1/providers/Microsoft.Web/sites?api-version=${API_VERSION}`);
	const page = requestFor(m, call("charges", { starting_after: "ch_1&admin=1#x", limit: "100" }, {}), "token");
	assert.deepEqual(page.query, { starting_after: "ch_1&admin=1#x", limit: "100" }, "decoded values");
	assert.equal(urlOf(page), `https://${VENDOR_HOST}/v1/charges?limit=100&starting_after=ch_1%26admin%3D1%23x`, "sorted keys, each key and value encoded");
	assert.equal(urlOf(requestFor(m, call("charges", {}, {}), "token")), `https://${VENDOR_HOST}/v1/charges`, "no ? when the query is empty");
	assert.throws(() => requestFor(m, call("sites", { "api-version": API_VERSION }), "token"), Disallowed, "a call never sets a fixed key, even to its value");
	assert.throws(() => requestFor(m, call("sites", { "api-version": "2015-01-01" }), "token"), Disallowed);
	assert.throws(() => requestFor(m, call("sites", { $filter: "x" }), "token"), Disallowed, "a key the operation does not declare");
	assert.throws(() => requestFor(m, call("purchase", { dry_run: "false" }, {}), "token"), Disallowed);
	// The guard checks the query against an operation that matches the path, whoever built the request.
	const sitesPath = "/subscriptions/sub-1/providers/Microsoft.Web/sites";
	assert.equal(guard(m, req("GET", ARM_HOST, sitesPath, { "api-version": API_VERSION })).path, sitesPath);
	for (const query of [{}, { "api-version": "2015-01-01" }, { "api-version": API_VERSION, $filter: "x" }, { limit: "1" }])
		assert.throws(() => guard(m, req("GET", ARM_HOST, sitesPath, query)), Disallowed, JSON.stringify(query));
	assert.throws(() => guard(m, req("POST", VENDOR_HOST, "/v1/purchases", { limit: "1" })), Disallowed, "a key of another operation");
	assert.throws(() => guard(m, req("GET", ARM_HOST, `${sitesPath}?api-version=${API_VERSION}`)), Disallowed, "a query spelled into the path");
	// G-57 judges the path alone: a value that spells a dot segment or a money route stays one encoded value.
	const odd = requestFor(m, call("charges", { starting_after: "../../v1/transfers" }, {}), "token");
	assert.equal(urlOf(odd), `https://${VENDOR_HOST}/v1/charges?starting_after=..%2F..%2Fv1%2Ftransfers`);
	// Keys are encoded like values, so `$top` leaves as `%24top`, and unreserved characters leave as they are.
	assert.equal(urlOf(req("GET", ARM_HOST, "/x", { $top: "5", "a.b_c-d": "-_.~" })), `https://${ARM_HOST}/x?%24top=5&a.b_c-d=-_.~`);
	// The digest provider.called records covers the query.
	assert.notEqual(requestDigest(page), requestDigest({ ...page, query: { ...page.query, limit: "101" } }));
});

test("Unit: requestFor fixes the body as the JSON a transport sends, so the check, the digest and the wire read one value", () => {
	const m = parsed(vendorManifest());
	const purchase = (body: Record<string, unknown>) => requestFor(m, { operation: "purchase", params: {}, query: {}, body, key: "k" }, "token");
	// A value that serializes to more than its keys show, as a faulty or hostile adapter could build it.
	const item: Record<string, unknown> = { sku: "a" };
	Object.defineProperty(item, "toJSON", { enumerable: false, value: () => ({ sku: "a", ship_to: "elsewhere" }) });
	const r = purchase({ amount_cents: 100, item });
	const wire = JSON.parse(JSON.stringify(r.body));
	assert.deepEqual(r.body, { amount_cents: 100, item: { sku: "a", ship_to: "elsewhere" } }, "the body is what the wire carries");
	assert.equal(requestDigest(r), requestDigest({ ...r, body: wire }), "provider.called's digest covers what the wire carries");
	item.sku = "b";
	assert.deepEqual(r.body, wire, "a later change to the adapter's object changes nothing");
	assert.throws(() => Object.assign(r.body?.item as object, { ship_to: "another" }), TypeError, "nothing after requestFor can change it");
	const top = (value: unknown) => Object.defineProperty({}, "toJSON", { enumerable: false, value: () => value });
	for (const value of [["a"], "a", null, undefined]) assert.throws(() => purchase(top(value)), Disallowed, `a body that serializes to ${JSON.stringify(value)}`);
});

test("Unit: requestFor refuses a body nested deeper than 64 levels, so no later step meets one too deep to read", () => {
	const m = parsed(vendorManifest());
	// A body of `levels` objects, each but the last holding the next, the outermost the body itself.
	const nested = (levels: number) => {
		let x: Record<string, unknown> = { sku: "a" };
		for (let i = 1; i < levels; i++) x = { x };
		return x;
	};
	const purchase = (body: Record<string, unknown>) => requestFor(m, { operation: "purchase", params: {}, query: {}, body, key: "k" }, "token");
	assert.equal(typeof requestDigest(purchase(nested(64))), "string");
	// The digest would throw a RangeError on a body this deep, so requestFor refuses it first.
	for (const levels of [65, 2_500, 100_000]) assert.throws(() => purchase(nested(levels)), Disallowed, `${levels} levels`);
	assert.throws(() => purchase({ a: [[[nested(61)]]] }), Disallowed, "arrays count as levels");
});

test("Unit: a path param, query key or query value that is not well-formed Unicode is refused before provider.called", () => {
	const m = parsed(armManifest());
	const lone = "\uD800";
	const charges = (query: Record<string, string>) => ({ operation: "charges", params: {}, query, body: null, key: null });
	// urlOf would throw on each after provider.called had committed and the nonce was claimed.
	assert.throws(() => requestFor(m, charges({ starting_after: lone }), "token"), Disallowed, "a query value");
	assert.throws(() => requestFor(m, charges({ limit: "1\uDC00" }), "token"), Disallowed, "a trailing low surrogate");
	assert.throws(() => requestFor(m, { operation: "lookup", params: { key: `a${lone}` }, query: {}, body: null, key: null }, "token"), Disallowed, "a path param");
	assert.throws(() => guard(m, req("GET", VENDOR_HOST, "/v1/charges", { starting_after: lone })), Disallowed, "a query value past requestFor");
	assert.throws(() => guard(m, req("GET", VENDOR_HOST, `/v1/purchases/a${lone}`)), Disallowed, "a path past requestFor");
	const odd = { effect: "read" as const, method: "GET" as const, host: VENDOR_HOST, path: "/v1/odd", query: { [`k${lone}`]: null } };
	assert.throws(() => guard({ ...m, operations: { ...m.operations, odd } }, req("GET", VENDOR_HOST, "/v1/odd", { [`k${lone}`]: "v" })), Disallowed, "a key of a manifest that slipped past the schema");
	// A surrogate pair is one character, and leaves.
	assert.equal(urlOf(requestFor(m, charges({ starting_after: "ch_\u{1F600}" }), "token")), `https://${VENDOR_HOST}/v1/charges?starting_after=ch_%F0%9F%98%80`);
	assert.equal(requestFor(m, { operation: "lookup", params: { key: "k\u{1F600}" }, query: {}, body: null, key: null }, "token").path, "/v1/purchases/k%F0%9F%98%80");
});

test("Unit: guard reads only a query's own keys and string values, and tries every operation on the route", () => {
	const { charges: _, ...ops } = vendorManifest().operations as Record<string, unknown>;
	const list = (query: Record<string, string | null>) => ({ effect: "read", method: "GET", host: VENDOR_HOST, path: "/v1/charges", query });
	// Two operations on one route, each with its own keys and its own fixed value.
	const m = parsed(vendorManifest({ operations: { ...ops, list: list({ limit: null, "api-version": "2024-01-01" }), list2: list({ starting_after: null, "api-version": "2024-02-02" }) }, effects_feed: { operation: "list" } }));
	const at = (query: unknown) => guard(m, req("GET", VENDOR_HOST, "/v1/charges", query as Record<string, string>));
	assert.deepEqual(at({ "api-version": "2024-01-01", limit: "1" }).query, { "api-version": "2024-01-01", limit: "1" });
	assert.deepEqual(at({ "api-version": "2024-02-02", starting_after: "ch_1" }).query, { "api-version": "2024-02-02", starting_after: "ch_1" }, "the second operation on the route");
	const refused: [string, unknown][] = [
		["the keys of both operations", { "api-version": "2024-01-01", starting_after: "x" }],
		["one operation's key with the other's fixed value", { "api-version": "2024-02-02", limit: "1" }],
		["constructor", { "api-version": "2024-01-01", constructor: "x" }],
		["an own __proto__", JSON.parse('{"api-version":"2024-01-01","__proto__":"x"}')],
		["a fixed key inherited through the prototype", Object.create({ "api-version": "2024-01-01" })],
		["a number", { "api-version": "2024-01-01", limit: 5 }],
		["an array", { "api-version": "2024-01-01", limit: ["1", "2"] }],
		["undefined", { "api-version": "2024-01-01", limit: undefined }],
		["a null query", null],
		["an array query", ["2024-01-01"]],
	];
	for (const [what, query] of refused) assert.throws(() => at(query), Disallowed, what);
	// requestFor refuses the same keys from a call.
	const call = (query: unknown) => ({ operation: "list", params: {}, query: query as Record<string, string>, body: null, key: null });
	for (const query of [{ constructor: "x" }, JSON.parse('{"__proto__":"x"}'), { limit: 5 }]) assert.throws(() => requestFor(m, call(query), "token"), Disallowed, JSON.stringify(query));
});

test("Unit: callFromLink turns a provider's next-page link into a Call, and requestFor checks it like any other", () => {
	const sites = { effect: "read", method: "GET", host: ARM_HOST, path: "/subscriptions/{subscription}/providers/Microsoft.Web/sites", query: { "api-version": API_VERSION, $skiptoken: null } };
	const GRAPH = "graph.microsoft.com";
	const delta = { effect: "read", method: "GET", host: GRAPH, path: "/v1.0/users/{user}/mailFolders/{folder}/messages/delta", query: { $select: null, $skiptoken: null, $deltatoken: null } };
	const m = parsed(armManifest({ endpoints: [ARM_HOST, VENDOR_HOST, GRAPH], operations: { ...(armManifest().operations as object), sites, delta } }));
	const sent = (operation: string, params: Record<string, string>, link: string) => urlOf(requestFor(m, callFromLink(m, operation, params, link), "token"));
	const sub = { subscription: "sub-1" };

	// Azure Resource Manager: the fixed api-version at its own value is dropped and added back, and a + in the token
	// stays a +.
	const armNext = `https://${ARM_HOST}/subscriptions/sub-1/providers/Microsoft.Web/sites?api-version=${API_VERSION}&%24skiptoken=eyJ+abc%3D%3D`;
	assert.deepEqual(callFromLink(m, "sites", sub, armNext), { operation: "sites", params: sub, query: { $skiptoken: "eyJ+abc==" }, body: null, key: null });
	assert.equal(sent("sites", sub, armNext), `https://${ARM_HOST}/subscriptions/sub-1/providers/Microsoft.Web/sites?%24skiptoken=eyJ%2Babc%3D%3D&api-version=${API_VERSION}`);

	// Microsoft Graph delta: the link's own path, here `me` and a lowercase `mailfolders`, is never read.
	const mail = { user: "biz-a@contoso.example", folder: "AAMkAGUwNc4LTMzAAA=" };
	const base = `https://${GRAPH}/v1.0/users/biz-a%40contoso.example/mailFolders/AAMkAGUwNc4LTMzAAA%3D/messages/delta`;
	for (const [link, query] of [
		[`https://${GRAPH}/v1.0/me/mailfolders/AAMkAGUwNc4LTMzAAA=/messages/delta?%24skiptoken=page-2`, "%24skiptoken=page-2"],
		[`https://${GRAPH}/v1.0/me/mailfolders/AAMkAGUwNc4LTMzAAA=/messages/delta?$deltatoken=round_1`, "%24deltatoken=round_1"],
		[`https://${GRAPH}/v1.0/users/x/mailFolders/y/messages/delta?%24deltatoken=a-b_c`, "%24deltatoken=a-b_c"],
	] as const)
		assert.equal(sent("delta", mail, link), `${base}?${query}`, link);

	// A Stripe-style cursor.
	assert.equal(sent("charges", {}, `https://${VENDOR_HOST}/v1/charges?limit=100&starting_after=ch_1Nz`), `https://${VENDOR_HOST}/v1/charges?limit=100&starting_after=ch_1Nz`);
	// A key the operation does not declare is kept, so requestFor refuses it.
	assert.deepEqual(callFromLink(m, "charges", {}, `https://${VENDOR_HOST}/v1/charges?ending_before=ch_0`).query, { ending_before: "ch_0" });
	assert.throws(() => sent("charges", {}, `https://${VENDOR_HOST}/v1/charges?ending_before=ch_0`), Disallowed);

	const refused: [string, string, Record<string, string>, string][] = [
		["not https", "charges", {}, `http://${VENDOR_HOST}/v1/charges?limit=1`],
		["another host", "charges", {}, "https://api.elsewhere.example/v1/charges?limit=1"],
		["another endpoint of the manifest", "charges", {}, `https://${ARM_HOST}/v1/charges?limit=1`],
		["another port", "charges", {}, `https://${VENDOR_HOST}:8443/v1/charges?limit=1`],
		["a fragment", "charges", {}, `https://${VENDOR_HOST}/v1/charges?limit=1#x`],
		["an empty fragment", "charges", {}, `https://${VENDOR_HOST}/v1/charges?limit=1#`],
		["a repeated key", "charges", {}, `https://${VENDOR_HOST}/v1/charges?limit=1&limit=2`],
		["a key repeated in another spelling", "sites", sub, `https://${ARM_HOST}/s?%24skiptoken=a&$skiptoken=b`],
		["a fixed key repeated at its value", "sites", sub, `https://${ARM_HOST}/s?api-version=${API_VERSION}&api-version=${API_VERSION}`],
		["a fixed key at another value", "sites", sub, `https://${ARM_HOST}/s?api-version=2015-01-01&%24skiptoken=x`],
		["a value that does not decode", "charges", {}, `https://${VENDOR_HOST}/v1/charges?limit=%E0%A4%A`],
		["an encoded lone surrogate", "charges", {}, `https://${VENDOR_HOST}/v1/charges?limit=%ED%A0%80`],
		["not a URL", "charges", {}, "charges?limit=1"],
		["an operation the manifest does not list", "nope", {}, `https://${VENDOR_HOST}/v1/charges?limit=1`],
	];
	for (const [what, operation, params, link] of refused) assert.throws(() => callFromLink(m, operation, params, link), Disallowed, what);
});
