import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parsePolicy } from "./policy.ts";
import { SIGNED_POLICY_REFUSALS, canonical, verifySignedPolicy } from "./signed-policy.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const launch = (JSON.parse(read("../../../spec/treasury/vectors.json")) as { policy: Record<string, unknown> }).policy;
const owner = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const body = (policy: unknown = launch) => ({ policy, editor: "owner", effective_at: "2026-12-01T00:00:00.000Z" });
const signed = (b: Record<string, unknown>, key: KeyObject = owner.privateKey) =>
	canonical({ ...b, signature: sign(null, Buffer.from(canonical(b)), key).toString("base64") });
const refusal = (text: string, key: KeyObject = owner.publicKey) => {
	const r = verifySignedPolicy(text, { key, passkeys: [] });
	return r.ok ? "accepted" : r.errors;
};

const fixtures: { name: string; path: string[]; value: unknown; error: string }[] = [
	{ name: "shares sum to 9900", path: ["free_cash_shares_bps", "tools"], value: 1_400, error: "free_cash_shares_bps must sum to 10000" },
	{ name: "shrink order drops pilot", path: ["shrink_order"], value: ["unallocated", "research", "tools"], error: "shrink_order must list each category exactly once" },
	{
		name: "GM share above director share",
		path: ["single_action_limits", "gm", "share_of_free_cash_bps"],
		value: 9_000,
		error: "single_action_limits.gm must not exceed single_action_limits.director",
	},
	{ name: "a share above 10000", path: ["reserve", "share_bps"], value: 12_000, error: "reserve.share_bps must be at most 10000 basis points" },
	{ name: "a negative floor", path: ["reserve", "floor_cents"], value: -1, error: "reserve.floor_cents must be a nonnegative integer" },
	{ name: "a zero feed age", path: ["bank_feed_max_age_hours"], value: 0, error: "bank_feed_max_age_hours must be a positive integer" },
];

const changed = (path: string[], value: unknown) => {
	const copy = structuredClone(launch);
	const parent = path.slice(0, -1).reduce((o, k) => o[k] as Record<string, unknown>, copy);
	parent[path[path.length - 1] as string] = value;
	return copy;
};

test("the fixtures are the reference model's invalid policies", () => {
	const model = read("../../../spec/treasury/vectors.ts");
	const section = model.slice(model.indexOf("const invalidPolicies"), model.indexOf("for (const bad of invalidPolicies)"));
	assert.deepEqual(fixtures.map((f) => f.error), [...section.matchAll(/error: "([^"]+)" \}/g)].map((m) => m[1]));
});

for (const f of fixtures)
	test(`G-08: ${f.name} is refused with its reason, signed or not`, () => {
		const r = parsePolicy(changed(f.path, f.value));
		assert.ok(!r.ok && r.errors.includes(f.error), r.ok ? "accepted" : r.errors.join("; "));
		const s = refusal(signed(body(changed(f.path, f.value))));
		assert.ok(s !== "accepted" && s.includes(f.error), String(s));
	});

test("G-30: a signed split summing to 9,900 is refused", () => {
	assert.deepEqual(refusal(signed(body(changed(["free_cash_shares_bps", "research"], 1_900)))), ["free_cash_shares_bps must sum to 10000"]);
});

test("a policy signed by the owner verifies to the parsed policy", () => {
	const r = verifySignedPolicy(signed(body()), { key: owner.publicKey, passkeys: [] });
	const p = parsePolicy(launch);
	assert.ok(r.ok && p.ok);
	assert.deepEqual(r.value, { policy: p.value, editor: "owner", effective_at: "2026-12-01T00:00:00.000Z" });
});

test("G-08: a signed new version with a key the policy does not define is refused, and a stored one reads without it", () => {
	const proto = JSON.parse(JSON.stringify(launch).replace("{", `{"__proto__":1,`));
	for (const extra of [{ ...launch, burst_cents: 1 }, changed(["velocity_cap", "burst_cents"], 1), proto])
		assert.deepEqual(refusal(signed(body(extra))), [SIGNED_POLICY_REFUSALS.unknown_key], JSON.stringify(extra).slice(-60));
	const stored = parsePolicy(changed(["velocity_cap", "burst_cents"], 1));
	assert.ok(stored.ok);
	assert.deepEqual(stored.value, (parsePolicy(launch) as { ok: true; value: unknown }).value);
});

test("changing the input after parsing leaves the parsed policy unchanged", () => {
	const raw = structuredClone(launch) as { shrink_order: string[]; reserve: { floor_cents: number } };
	const p = parsePolicy(raw);
	assert.ok(p.ok);
	const before = structuredClone(p.value);
	raw.shrink_order.reverse();
	raw.reserve.floor_cents = 0;
	assert.deepEqual(p.value, before);
	assert.throws(() => (p.value.shrink_order as string[]).reverse(), TypeError);
});

test("a policy whose fields are inherited rather than its own is refused", () => {
	assert.ok(!parsePolicy(Object.create(launch)).ok);
});

test("a signature by another key is refused", () => {
	assert.deepEqual(refusal(signed(body(), stranger.privateKey)), [SIGNED_POLICY_REFUSALS.bad_signature]);
});

test("verifying under the wrong owner key is refused", () => {
	assert.deepEqual(refusal(signed(body()), stranger.publicKey), [SIGNED_POLICY_REFUSALS.bad_signature]);
});

test("a tampered body is refused", () => {
	const doc = JSON.parse(signed(body())) as { policy: { reserve: { floor_cents: number } } };
	doc.policy.reserve.floor_cents = 0;
	assert.deepEqual(refusal(canonical(doc)), [SIGNED_POLICY_REFUSALS.bad_signature]);
});

test("a bad signature is refused", () => {
	const doc = JSON.parse(signed(body())) as Record<string, unknown>;
	assert.deepEqual(refusal(canonical({ ...doc, signature: randomBytes(64).toString("base64") })), [SIGNED_POLICY_REFUSALS.bad_signature]);
	assert.deepEqual(refusal(canonical({ ...doc, signature: "c2lnbmF0dXJl" })), [SIGNED_POLICY_REFUSALS.bad_signature_encoding]);
	assert.deepEqual(refusal(canonical({ ...doc, signature: 7 })), [SIGNED_POLICY_REFUSALS.bad_signature_encoding]);
	assert.deepEqual(refusal(canonical({ ...doc, signature: (doc.signature as string).replace(/=+$/, "") })), [SIGNED_POLICY_REFUSALS.bad_signature_encoding]);
});

test("non-canonical input is refused before its signature is checked", () => {
	const text = signed(body());
	for (const bad of [
		JSON.stringify(JSON.parse(text), null, 2),
		`{"signature":${JSON.stringify((JSON.parse(text) as { signature: string }).signature)},${text.slice(1).replace(/,"signature":"[^"]+"/, "")}`,
		text.replace('"share_bps":2000', '"share_bps":2000.0'),
		text.replace('"share_bps":2000', '"share_bps":2000.5'),
		text.replace('"share_bps":2000', '"share_bps":2e3'),
	]) {
		assert.notEqual(bad, text);
		assert.deepEqual(refusal(bad), [SIGNED_POLICY_REFUSALS.not_canonical], bad.slice(0, 80));
	}
});

test("a document that is not JSON, has the wrong fields or a wrong key type is refused", () => {
	assert.deepEqual(refusal("{"), [SIGNED_POLICY_REFUSALS.not_json]);
	assert.deepEqual(refusal(signed({ ...body(), version: 2 })), [SIGNED_POLICY_REFUSALS.bad_shape]);
	assert.deepEqual(refusal(canonical(body())), [SIGNED_POLICY_REFUSALS.bad_shape]);
	assert.deepEqual(refusal(signed(body()), owner.privateKey), [SIGNED_POLICY_REFUSALS.not_ed25519]);
});

test("a signed policy with no editor or a bad effective time is refused", () => {
	assert.deepEqual(refusal(signed({ ...body(), editor: "", effective_at: "next week" })), [
		"editor must be a nonempty string",
		"effective_at must be an ISO 8601 UTC time",
	]);
});
