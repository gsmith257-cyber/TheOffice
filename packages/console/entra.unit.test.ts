// Owner sign-in against the fake Entra tenant: the code flow with PKCE signs the owner in, and an ID token with any
// checked claim wrong, a forged signature, a replayed state or another user is refused.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { entra, type Entra, verifyIdToken } from "./entra.ts";
import { type FakeEntra, fakeEntra } from "./fake-entra.ts";

const OWNER = { oid: "00000000-0000-4000-8000-0000000000aa", name: "Fixture Owner" };
const REDIRECT = "http://127.0.0.1:9/auth/callback";
let f: FakeEntra;
let e: Entra;
before(async () => {
	f = await fakeEntra(OWNER);
	e = entra({ authority: f.authority, tenantId: f.tenantId, clientId: f.clientId, clientSecret: f.clientSecret, redirectUri: REDIRECT, ownerObjectId: OWNER.oid });
});
after(() => f.close());

// The browser's part: follow the authorize redirect and read the callback's query.
async function signIn(tamper: Record<string, unknown> | null = null, user = OWNER) {
	f.tamper = tamper;
	f.user = user;
	const { url, pending } = await e.begin();
	const r = await fetch(url, { redirect: "manual" });
	const back = new URL(r.headers.get("location") ?? "");
	return { pending, query: back.searchParams };
}

test("the owner signs in with the code flow and PKCE", async () => {
	const { pending, query } = await signIn();
	assert.deepEqual(await e.finish(pending, query, Date.now()), { ok: true, value: OWNER });
});

test("a callback whose state does not match, or a second use of the code, is refused", async () => {
	const { pending, query } = await signIn();
	assert.deepEqual(await e.finish({ ...pending, state: "other" }, query, Date.now()), { ok: false, errors: ["state"] });
	assert.deepEqual(await e.finish(undefined, query, Date.now()), { ok: false, errors: ["state"] });
	assert.deepEqual(await e.finish(pending, query, Date.now()), { ok: true, value: OWNER });
	assert.deepEqual(await e.finish(pending, query, Date.now()), { ok: false, errors: ["token_endpoint"] }, "the code is spent");
});

test("a wrong verifier is refused by the token endpoint", async () => {
	const { pending, query } = await signIn();
	assert.deepEqual(await e.finish({ ...pending, verifier: "x".repeat(43) }, query, Date.now()), { ok: false, errors: ["token_endpoint"] });
});

for (const [claim, value] of [
	["iss", "https://login.example.com/other/v2.0"],
	["aud", "another-app"],
	["tid", "00000000-0000-4000-8000-000000000000"],
	["nonce", "replayed"],
	["exp", 1],
	["iat", 4_000_000_000],
	["nbf", 4_000_000_000],
] as const)
	test(`an ID token with a wrong ${claim} is refused`, async () => {
		const { pending, query } = await signIn({ [claim]: value });
		assert.deepEqual(await e.finish(pending, query, Date.now()), { ok: false, errors: [claim] });
	});

test("someone other than the owner is refused", async () => {
	const { pending, query } = await signIn(null, { oid: "00000000-0000-4000-8000-0000000000bb", name: "Someone" });
	assert.deepEqual(await e.finish(pending, query, Date.now()), { ok: false, errors: ["not_owner"] });
});

test("a token with a forged signature, an unknown key or another algorithm is refused", () => {
	const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const forger = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const jwk = { ...key.publicKey.export({ format: "jwk" }), kid: "k1" };
	const now = Math.floor(Date.now() / 1000);
	const claims = { iss: "https://issuer.example.com/v2.0", aud: "app", tid: "t", nonce: "n", iat: now, exp: now + 60 };
	const want = { issuer: claims.iss, audience: "app", tenantId: "t", nonce: "n", now: Date.now() };
	const token = (header: object, signer = key.privateKey) => {
		const hp = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
		return `${hp}.${sign("RSA-SHA256", Buffer.from(hp), signer).toString("base64url")}`;
	};
	assert.equal(verifyIdToken(token({ alg: "RS256", kid: "k1" }), [jwk], want).ok, true);
	assert.deepEqual(verifyIdToken(token({ alg: "RS256", kid: "k1" }, forger.privateKey), [jwk], want), { ok: false, errors: ["signature"] });
	assert.deepEqual(verifyIdToken(token({ alg: "RS256", kid: "k2" }), [jwk], want), { ok: false, errors: ["unknown_key"] });
	assert.deepEqual(verifyIdToken(token({ alg: "none", kid: "k1" }), [jwk], want), { ok: false, errors: ["alg"] });
});

test("a failed discovery fetch is not kept: the next sign-in fetches the metadata again", async () => {
	let calls = 0;
	const flaky: typeof fetch = async (input, init) => {
		calls++;
		if (calls === 1) throw new Error("network blip");
		return fetch(input, init);
	};
	const e2 = entra({ authority: f.authority, tenantId: f.tenantId, clientId: f.clientId, clientSecret: f.clientSecret, redirectUri: REDIRECT, ownerObjectId: OWNER.oid }, flaky);
	await assert.rejects(e2.begin(), /network blip/);
	assert.match((await e2.begin()).url, /\/authorize\?/);
	await e2.begin();
	assert.equal(calls, 2, "one failed fetch, then one that is kept");
});
