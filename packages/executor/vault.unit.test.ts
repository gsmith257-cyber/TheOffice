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
import type { ConnectorId } from "../core/ids.ts";
import { fileVault, keyVault, secretName, type Vault, VaultRefused } from "./vault.ts";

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
	await refused(v(OTHER, "sendgrid/api-key"), "sendgrid/api-key", "fixture-key-a");
});

test("the file vault refuses another environment's credential and a live key in development", async () => {
	const v = fileVault(
		file([
			{ connector: SHOP, ref: "sendgrid/api-key", environment: "production", secret: "fixture-key-b" },
			{ connector: SHOP, ref: "stripe-restricted-key", environment: "development", secret: "rk_live_fixture" },
		]),
		"development",
	);
	assert.match((await refused(v(SHOP, "sendgrid/api-key"), "sendgrid/api-key", "fixture-key-b")).message, /tagged for production/);
	assert.match((await refused(v(SHOP, "stripe-restricted-key"), "stripe-restricted-key", "rk_live_fixture")).message, /live-mode key/);
});

// A fake Key Vault: Get Secret by name, with the bearer token it expects, answering a SecretBundle or a KeyVaultError.
async function fakeKeyVault(secrets: Record<string, { value: string; tags?: Record<string, string> }>, token: string) {
	const seen: { path: string; auth: string | undefined }[] = [];
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://vault.invalid");
		seen.push({ path: `${url.pathname}${url.search}`, auth: req.headers.authorization });
		const name = /^\/secrets\/([^/]+)$/.exec(url.pathname)?.[1];
		const answer = (status: number, body: object) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		if (req.headers.authorization !== `Bearer ${token}`) return answer(401, { error: { code: "Unauthorized", message: "no token" } });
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
		assert.match((await refused(v(OTHER, "sendgrid/api-key"), "sendgrid/api-key", "fixture-key-c")).message, /404 SecretNotFound/);
	} finally {
		await kv.close();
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
		assert.match((await refused(v(SHOP, "m365-mail/client-secret"), "m365-mail/client-secret", "fixture-key-e")).message, /no environment tag/);
	} finally {
		await kv.close();
	}
});
