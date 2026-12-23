// The vault binding (build plan PR-17, G-26): a file vault and a fake Key Vault on a local HTTP server. Each returns its
// scope's secret with its environment tag, and refuses another environment's credential, a live-mode key in
// development and another scope's secret, naming the reference and never the secret.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BusinessId, ConnectorId } from "../core/ids.ts";
import { secretName } from "../core/connector/secret-name.ts";
import { absentOf, fileVault, KeeperRefused, keyVault, keyVaultKeeper, PROCESS_SCOPE, RUNNER_TOKEN, type Vault, VaultMissing, VaultRefused } from "./vault.ts";

const SHOP = "con_shop_a" as ConnectorId;
const OTHER = "con_other_a" as ConnectorId;

const refused = async (p: Promise<unknown>, ref: string, secret: string) => {
	const e = await p.then(
		() => assert.fail("the vault answered"),
		(x: unknown) => x,
	);
	assert.ok(e instanceof VaultRefused, String(e));
	assert.equal(e.ref, ref);
	assert.ok(!e.message.includes(secret), "the refusal names the reference, never the secret");
	return e;
};

function file(entries: object[]): string {
	const path = join(mkdtempSync(join(tmpdir(), "vault-")), "vault.json");
	writeFileSync(path, JSON.stringify(entries));
	return path;
}

test("the file vault returns a scope's secret with its environment tag", async () => {
	const v = fileVault(file([{ connector: SHOP, ref: "sendgrid/api-key", environment: "development", secret: "fixture-key-a" }]), "development");
	assert.deepEqual(await v(SHOP, "sendgrid/api-key"), { ref: "sendgrid/api-key", environment: "development", secret: "fixture-key-a" });
	assert.ok((await refused(v(OTHER, "sendgrid/api-key"), "sendgrid/api-key", "fixture-key-a")) instanceof VaultMissing, "a secret the scope does not hold is missing");
});

test("the file vault refuses another environment's credential and a live key in development", async () => {
	const v = fileVault(
		file([
			{ connector: SHOP, ref: "sendgrid/api-key", environment: "production", secret: "fixture-key-b" },
			{ connector: SHOP, ref: "stripe-restricted-key", environment: "development", secret: "rk_live_fixture" },
		]),
		"development",
	);
	const tagged = await refused(v(SHOP, "sendgrid/api-key"), "sendgrid/api-key", "fixture-key-b");
	assert.match(tagged.message, /tagged for production/);
	const live = await refused(v(SHOP, "stripe-restricted-key"), "stripe-restricted-key", "rk_live_fixture");
	assert.match(live.message, /live-mode key/);
	// Neither is missing, so neither refuses its connector alone: each stops the executor's start (G-26).
	assert.ok(!(tagged instanceof VaultMissing) && !(live instanceof VaultMissing));
});

// A fake Key Vault: Get Secret by name, with the bearer token it expects, answering a SecretBundle or a KeyVaultError.
// Set Secret stores the body's value and tags and answers the bundle, which echoes the value as Key Vault's does. With
// `noSet`, Set Secret answers 403 with a message that echoes the value.
async function fakeKeyVault(secrets: Record<string, { value: string; tags?: Record<string, string> }>, token: string, o: { noSet?: boolean } = {}) {
	const seen: { path: string; auth: string | undefined; method?: string }[] = [];
	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://vault.invalid");
		let text = "";
		for await (const chunk of req) text += String(chunk);
		seen.push({ path: `${url.pathname}${url.search}`, auth: req.headers.authorization, ...(req.method === "GET" ? {} : { method: String(req.method) }) });
		const name = /^\/secrets\/([^/]+)$/.exec(url.pathname)?.[1];
		const answer = (status: number, body: object) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		if (req.headers.authorization !== `Bearer ${token}`) return answer(401, { error: { code: "Unauthorized", message: "no token" } });
		if (req.method === "PUT" && name && url.searchParams.get("api-version") === "2025-07-01") {
			const b = JSON.parse(text) as { value: string; tags?: Record<string, string> };
			if (o.noSet) return answer(403, { error: { code: "Forbidden", message: `The caller may not set ${b.value}` } });
			secrets[name] = { value: b.value, ...(b.tags ? { tags: b.tags } : {}) };
		}
		const s = name ? secrets[name] : undefined;
		if (!s || url.searchParams.get("api-version") !== "2025-07-01") return answer(404, { error: { code: "SecretNotFound", message: "not found" } });
		return answer(200, { value: s.value, id: `https://vault.invalid/secrets/${name}/1`, attributes: { enabled: true }, ...(s.tags ? { tags: s.tags } : {}) });
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { url, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("Key Vault answers a scope's secret by its name, with the identity's token", async () => {
	assert.equal(secretName(SHOP, "sendgrid/api-key"), "con-shop-a--sendgrid-api-key");
	assert.equal(secretName(SHOP, "a//b.c"), "con-shop-a--a--b-c", "each character Key Vault does not allow is one dash");
	const kv = await fakeKeyVault({ "con-shop-a--sendgrid-api-key": { value: "fixture-key-c", tags: { environment: "production" } } }, "kv-token-a");
	try {
		const v: Vault = keyVault({ url: `${kv.url}/`, token: async () => "kv-token-a", environment: "production" });
		assert.deepEqual(await v(SHOP, "sendgrid/api-key"), { ref: "sendgrid/api-key", environment: "production", secret: "fixture-key-c" });
		assert.deepEqual(kv.seen, [{ path: "/secrets/con-shop-a--sendgrid-api-key?api-version=2025-07-01", auth: "Bearer kv-token-a" }]);
		const missing = await refused(v(OTHER, "sendgrid/api-key"), "sendgrid/api-key", "fixture-key-c");
		assert.match(missing.message, /404 SecretNotFound for con-other-a--sendgrid-api-key$/, "the operator reads the name to store it under");
		assert.ok(missing instanceof VaultMissing, "Key Vault's 404 is a secret not written yet");
		const denied = await refused(keyVault({ url: kv.url, token: async () => "kv-token-b", environment: "production" })(SHOP, "sendgrid/api-key"), "sendgrid/api-key", "fixture-key-c");
		assert.ok(!(denied instanceof VaultMissing), "a refused token is not a missing secret");
	} finally {
		await kv.close();
	}
});

test("L67: absentOf names each reference the vault lacks or refuses in the connector's scope, holds none it cannot return, and throws a failure that is not the vault's", async () => {
	const v = fileVault(file([{ connector: SHOP, ref: "sendgrid/api-key", environment: "development", secret: "SG.fixture-held-a" }, { connector: SHOP, ref: "sendgrid/webhook-key", environment: "production", secret: "fixture-prod-a" }, { connector: OTHER, ref: "sendgrid/sender", environment: "development", secret: "fixture-other-a" }]), "development");
	assert.deepEqual(await absentOf(v, SHOP, ["sendgrid/api-key", "sendgrid/webhook-key", "sendgrid/sender"]), ["sendgrid/webhook-key", "sendgrid/sender"]);
	assert.deepEqual(await absentOf(v, OTHER, ["sendgrid/sender"]), []);
	await assert.rejects(absentOf(async () => Promise.reject(new Error("lost answer")), SHOP, ["sendgrid/api-key"]), /lost answer/);
});

// Whatever the process logs to its console while `f` runs. The output streams stay the test runner's.
async function logged(f: () => Promise<void>): Promise<string> {
	const out: string[] = [];
	const names = ["log", "info", "warn", "error", "debug"] as const;
	const saved = names.map((n) => console[n]);
	for (const n of names) console[n] = (...a: unknown[]) => void out.push(a.map(String).join(" "));
	try {
		await f();
	} finally {
		names.forEach((n, i) => (console[n] = saved[i]!));
	}
	return out.join("\n");
}

test("L17: the keeper sets a venture runner's token in Key Vault under its business's scope, tagged with the environment, says whether it holds one, and never writes the token into a log or an error", async () => {
	const BIZ = "biz_01KEEPER0000000000000000A" as BusinessId;
	const TOKEN = "glrt-runner-token-a";
	const name = "biz-01KEEPER0000000000000000A--gitlab-runner-token";
	const secrets: Record<string, { value: string; tags?: Record<string, string> }> = {};
	const kv = await fakeKeyVault(secrets, "kv-token-a");
	const denies = await fakeKeyVault({}, "kv-token-a", { noSet: true });
	try {
		const keeper = keyVaultKeeper({ url: `${kv.url}/`, token: async () => "kv-token-a", environment: "production" });
		const out = await logged(async () => {
			assert.equal(await keeper.held(BIZ), false, "Key Vault's 404: the keeper holds no token");
			await keeper.keep(BIZ, TOKEN);
			assert.equal(await keeper.held(BIZ), true);
			// Key Vault refuses: the keeper throws, naming the status and the code, never the token or Key Vault's message.
			for (const p of [
				() => keyVaultKeeper({ url: kv.url, token: async () => "kv-token-b", environment: "production" }).keep(BIZ, TOKEN),
				() => keyVaultKeeper({ url: denies.url, token: async () => "kv-token-a", environment: "production" }).keep(BIZ, TOKEN),
				() => keyVaultKeeper({ url: kv.url, token: async () => "kv-token-b", environment: "production" }).held(BIZ),
			]) {
				const e = await p().then(() => assert.fail("the keeper answered ok though Key Vault refused"), (x: unknown) => x);
				assert.ok(e instanceof KeeperRefused, String(e));
				assert.match(e.message, /answered (401 Unauthorized|403 Forbidden) to the (set|read) of biz_01KEEPER0000000000000000A's runner token/);
				assert.ok(!e.message.includes(TOKEN), "the refusal never names the token");
			}
		});
		assert.ok(!out.includes(TOKEN), "nothing the keeper did wrote the token to a log");
		assert.deepEqual(secrets, { [name]: { value: TOKEN, tags: { environment: "production" } } });
		assert.deepEqual(kv.seen.slice(0, 3), [
			{ path: `/secrets/${name}?api-version=2025-07-01`, auth: "Bearer kv-token-a" },
			{ path: `/secrets/${name}?api-version=2025-07-01`, auth: "Bearer kv-token-a", method: "PUT" },
			{ path: `/secrets/${name}?api-version=2025-07-01`, auth: "Bearer kv-token-a" },
		]);
		// The executor's own vault reads the kept token back under the business's scope: its environment tag passes.
		assert.equal((await keyVault({ url: kv.url, token: async () => "kv-token-a", environment: "production" })(BIZ as string as ConnectorId, RUNNER_TOKEN)).secret, TOKEN);
	} finally {
		await Promise.all([kv.close(), denies.close()]);
	}
});

test("Key Vault refuses another environment's credential and an untagged secret", async () => {
	const kv = await fakeKeyVault(
		{
			"con-shop-a--sendgrid-api-key": { value: "fixture-key-d", tags: { environment: "development" } },
			"con-shop-a--m365-mail-client-secret": { value: "fixture-key-e" },
		},
		"kv-token-a",
	);
	try {
		const v = keyVault({ url: kv.url, token: async () => "kv-token-a", environment: "production" });
		assert.match((await refused(v(SHOP, "sendgrid/api-key"), "sendgrid/api-key", "fixture-key-d")).message, /tagged for development/);
		assert.match((await refused(v(SHOP, "m365-mail/client-secret"), "m365-mail/client-secret", "fixture-key-e")).message, /^con-shop-a--m365-mail-client-secret has no environment tag$/);
	} finally {
		await kv.close();
	}
});

test("L165: a secret stored from a file loses the line break at the file's end and keeps those within it", async () => {
	const tags = { environment: "production" };
	const kv = await fakeKeyVault({ "executor--key": { value: "fixture-key-f\n", tags }, "executor--pem": { value: "-----BEGIN-----\nabc\n-----END-----\r\n", tags } }, "kv-token-a");
	try {
		const v = keyVault({ url: kv.url, token: async () => "kv-token-a", environment: "production" });
		assert.equal((await v(PROCESS_SCOPE, "key")).secret, "fixture-key-f");
		assert.equal((await v(PROCESS_SCOPE, "pem")).secret, "-----BEGIN-----\nabc\n-----END-----");
	} finally {
		await kv.close();
	}
});
