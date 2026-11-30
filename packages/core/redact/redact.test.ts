import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PROFILES, RULES, redact, type Profile, type Rule } from "./redact.ts";

const j = (...parts: string[]) => parts.join("");
const TOKENS: Record<string, string> = {
	github_token: j("gh", "p_", "N4x7Qb2Lm9".repeat(4)),
	aws_key: j("AK", "IA", "Q7W2E9R4T6Y1U3I8"),
	anthropic_key: j("sk-", "ant-", "api03-", "Zx8Kq2Lm5N".repeat(4)),
	stripe_key: j("sk", "_live_", "51Hq8Lm2Np".repeat(3)),
	slack_token: j("xo", "xb-", "2048-4096-", "Kq2Lm5Np".repeat(2)),
	jwt: j("ey", "JhbGciOiJIUzI1NiJ9", ".", "ey", "JzdWIiOiJ0ZXN0LXVzZXIifQ", ".", "Zm9vYmFy".repeat(3)),
	bearer: "Rk3Lq8Np".repeat(4),
	private_key: j("-----BEGIN ", "PRIVATE KEY-----\n", "MIIBVgIBADANBgkqhkiG".repeat(3), "\n-----END ", "PRIVATE KEY-----"),
	db_password: j("hunt", "er2-", "staple"),
	password: j("correct", "-horse-", "battery"),
	azure_key: j("Zm9vYmFy".repeat(11), "=="),
	azure_client_secret: j("Qx8~kL2m", "N5pR7tV9", "wY1zA3bC"),
	aws_secret: j("wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYzEXAMPLEKEY"),
	refresh_token: j("1//0g", "L2mN5pR7tV9wY1zA3bC", "dEfGhIjKlMnOp"),
	sas_sig: j("Zm9vYmFy".repeat(5), "%3D"),
};

interface Vector {
	name: string;
	input: string;
	store: string;
	transcript: string;
}

const vectors = (JSON.parse(readFileSync(new URL("./vectors.json", import.meta.url), "utf8")) as { vectors: Vector[] }).vectors;
const profiles = Object.keys(PROFILES) as Profile[];
const fill = (text: string) =>
	text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
		const token = TOKENS[name];
		assert.ok(token, `no token named ${name}`);
		return token;
	});
const mismatches = (rules: readonly Rule[]) => vectors.flatMap((v) => profiles.filter((p) => redact(fill(v.input), p, rules) !== fill(v[p])).map((p) => `${v.name} (${p})`));

test("every golden vector matches under every profile", () => {
	for (const v of vectors) for (const p of profiles) assert.equal(redact(fill(v.input), p), fill(v[p]), `${v.name} (${p})`);
});

test("near misses pass through both profiles unchanged", () => {
	const near = vectors.filter((v) => v.name.startsWith("near miss"));
	assert.ok(near.length >= 5);
	for (const v of near) for (const p of profiles) assert.equal(redact(fill(v.input), p), fill(v.input), `${v.name} (${p})`);
});

test("deleting any one rule fails the vectors", () => {
	for (const rule of RULES) assert.notDeepEqual(mismatches(RULES.filter((r) => r !== rule)), [], `no vector needs ${rule.name}`);
});

test("every token placeholder appears in a vector", () => {
	const used = new Set(vectors.flatMap((v) => [...v.input.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1])));
	assert.deepEqual([...used].sort(), Object.keys(TOKENS).sort());
});
