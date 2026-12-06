// The owner's signature: a passkey assertion over the SHA-256 of the canonical body, checked step by step, and the
// raw Ed25519 signature every record signed before the passkey carries.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { canonical } from "./digest.ts";
import { type OwnerKeys, parsePasskey, verifyOwnerSignature } from "./owner-key.ts";
import { passkeysOf, signDocument, verifyDocument } from "./signed.ts";
import { softPasskey } from "./soft-passkey.ts";

const RP = "console.example.com";
const ORIGIN = "https://console.example.com";
const E = "ent_01jfixture0000000000000000";
const ed = generateKeyPairSync("ed25519");
const body = canonical({ editor: "owner", effective_at: "2026-12-04T00:00:00.000Z", policy: { note: "née" } });

for (const alg of ["ES256", "Ed25519"] as const) {
	test(`a ${alg} passkey assertion whose challenge is the body's digest verifies, and each check refuses a change`, () => {
		const a = softPasskey(RP, ORIGIN, E, alg);
		const owner: OwnerKeys = { key: ed.publicKey, passkeys: [a.passkey] };
		assert.equal(verifyOwnerSignature(body, a.sign(body), owner), null);
		const refused: [string, string][] = [
			["another body", a.sign(canonical({ other: 1 }))],
			["a create, not a get", a.sign(body, { type: "webauthn.create" })],
			["another challenge", a.sign(body, { challenge: "AAAA" })],
			["another origin", a.sign(body, { origin: "https://evil.example" })],
			["an origin that only starts with the passkey's", a.sign(body, { origin: `${ORIGIN}.evil.example` })],
			["a cross-origin frame", a.sign(body, { crossOrigin: true })],
			["another relying party", a.sign(body, { rpId: "evil.example" })],
			["user not verified", a.sign(body, { flags: 0x01 })],
			["user not present", a.sign(body, { flags: 0x04 })],
			["another authenticator", softPasskey(RP, ORIGIN, E, alg).sign(body)],
		];
		for (const [why, sig] of refused) assert.equal(verifyOwnerSignature(body, sig, owner), "bad_signature", why);
		const [prefix, auth, client, sig] = a.sign(body).split(".") as [string, string, string, string];
		assert.equal(verifyOwnerSignature(body, [prefix, auth, client, `${sig.slice(0, -4)}AAAA`].join("."), owner), "bad_signature", "a changed signature");
		assert.equal(verifyOwnerSignature(body, [prefix, auth, client].join("."), owner), "bad_signature_encoding");
		assert.equal(verifyOwnerSignature(body, [prefix, auth, client, `${sig}=`].join("."), owner), "bad_signature_encoding");
		for (const json of ["null", "1", '"webauthn.get"', "[]"]) {
			const notObject = Buffer.from(json).toString("base64url");
			assert.equal(verifyOwnerSignature(body, [prefix, auth, notObject, sig].join("."), owner), "bad_signature_encoding", `clientDataJSON ${json}`);
		}
		assert.equal(verifyOwnerSignature(body, a.sign(body), { key: ed.publicKey, passkeys: [] }), "bad_signature", "no passkey recorded");
	});
}

test("the raw Ed25519 owner signature still verifies, so every record signed before the passkey stays verifiable", () => {
	const a = softPasskey(RP, ORIGIN, E);
	const doc = signDocument({ decisions: {}, editor: "owner", effective_at: "2026-11-30T00:00:00.000Z" }, ed.privateKey);
	assert.ok(verifyDocument(doc, { key: ed.publicKey, passkeys: [a.passkey] }, ["decisions", "editor", "effective_at"]).ok);
	// verifyDocument always took any base64 spelling of the 64 bytes, and a standing authorization's replay relies on it.
	const { signature, ...terms } = JSON.parse(doc);
	const respelled = canonical({ ...terms, signature: Buffer.from(signature, "base64").toString("base64url") });
	assert.ok(verifyDocument(respelled, { key: ed.publicKey, passkeys: [a.passkey] }, ["decisions", "editor", "effective_at"]).ok, "a base64url spelling");
	const other = signDocument({ decisions: {}, editor: "owner", effective_at: "2026-11-30T00:00:00.000Z" }, generateKeyPairSync("ed25519").privateKey);
	assert.deepEqual(verifyDocument(other, { key: ed.publicKey, passkeys: [a.passkey] }, ["decisions", "editor", "effective_at"]), { ok: false, errors: ["the signature does not verify under the owner key"] });
	const byPasskey = canonical({ ...JSON.parse(body), signature: a.sign(body) });
	assert.ok(verifyDocument(byPasskey, { key: ed.publicKey, passkeys: [a.passkey] }, ["editor", "effective_at", "policy"]).ok);
});

test("the passkey record the console shows parses, and a malformed one is refused", () => {
	const a = softPasskey(RP, ORIGIN, E);
	const p = parsePasskey(a.record);
	assert.ok(p.ok);
	assert.equal(verifyOwnerSignature(body, a.sign(body), { key: ed.publicKey, passkeys: [p.value] }), null);
	assert.ok(parsePasskey({ ...softPasskey("localhost", "http://localhost:5173", E, "Ed25519").record }).ok);
	const bad: Record<string, unknown>[] = [
		{ ...a.record, origin: "http://console.example.com" },
		{ ...a.record, origin: "https://console.example.com/path" },
		{ ...a.record, rp_id: "example.org" },
		{ ...a.record, rp_id: "https://console.example.com" },
		{ ...a.record, credential_id: "not base64url!" },
		{ ...a.record, public_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64") },
		{ ...a.record, extra: 1 },
	];
	for (const r of bad) assert.equal(parsePasskey(r).ok, false, JSON.stringify(r).slice(0, 80));
});

test("The owner's passkeys: the owner key or an enrolled passkey binds each new one, and a removal withdraws one from every check", () => {
	const [a, b, c] = [softPasskey(RP, ORIGIN, E), softPasskey(RP, ORIGIN, E, "Ed25519"), softPasskey(RP, ORIGIN, E)];
	const record = (p: typeof a) => canonical(p.record);
	const by = (p: typeof a, doc: string) => canonical({ ...JSON.parse(doc), signature: p.sign(doc) });
	const ids = (docs: string[]) => passkeysOf(ed.publicKey, E, docs).map((p) => p.credentialId);
	const enrollA = signDocument(a.record, ed.privateKey);
	assert.deepEqual(ids([canonical({ ...a.record, signature: a.sign(record(a)) })]), [], "a passkey cannot enroll itself");
	assert.deepEqual(ids([signDocument(a.record, generateKeyPairSync("ed25519").privateKey)]), [], "another key cannot enroll one");
	assert.deepEqual(ids([enrollA]), [a.passkey.credentialId], "the operator's step: the owner key signs the first");
	const enrollB = by(a, record(b));
	assert.deepEqual(ids([enrollB]), [], "a passkey not yet enrolled binds nothing");
	assert.deepEqual(ids([enrollA, enrollB]), [a.passkey.credentialId, b.passkey.credentialId]);
	const owner = { key: ed.publicKey, passkeys: passkeysOf(ed.publicKey, E, [enrollA, enrollB]) };
	assert.equal(verifyOwnerSignature(body, a.sign(body), owner), null, "a record A signed still verifies once B is enrolled");
	assert.equal(verifyOwnerSignature(body, b.sign(body), owner), null);
	assert.equal(verifyOwnerSignature(body, c.sign(body), owner), "bad_signature");
	const removeA = by(b, canonical({ credential_id: a.passkey.credentialId, entity: E, removed_at: "2026-12-05T00:00:00.000Z" }));
	assert.deepEqual(ids([enrollA, enrollB, removeA]), [b.passkey.credentialId]);
	assert.equal(verifyOwnerSignature(body, a.sign(body), { key: ed.publicKey, passkeys: passkeysOf(ed.publicKey, E, [enrollA, enrollB, removeA]) }), "bad_signature", "a removed passkey verifies nothing, even what it signed before");
	assert.deepEqual(ids([enrollA, enrollB, removeA, signDocument(a.record, ed.privateKey)]), [b.passkey.credentialId], "a removed passkey never returns");
	assert.deepEqual(ids([enrollA, by(c, canonical({ credential_id: a.passkey.credentialId, entity: E, removed_at: "2026-12-05T00:00:00.000Z" }))]), [a.passkey.credentialId], "a stranger cannot remove one");
});

test("A passkey document counts only for the entity it names: one signed for another entity, or naming none, changes nothing", () => {
	const OTHER = "ent_01jother000000000000000000";
	const at = "2026-12-05T00:00:00.000Z";
	const a = softPasskey(RP, ORIGIN, E);
	const ids = (entity: string, docs: string[]) => passkeysOf(ed.publicKey, entity, docs).map((p) => p.credentialId);
	const enrollA = signDocument(a.record, ed.privateKey);
	assert.deepEqual(ids(E, [enrollA]), [a.passkey.credentialId]);
	assert.deepEqual(ids(OTHER, [enrollA]), [], "an enrollment copied into another entity's rows adds nothing there");
	const removeElsewhere = signDocument({ credential_id: a.passkey.credentialId, entity: OTHER, removed_at: at }, ed.privateKey);
	assert.deepEqual(ids(E, [enrollA, removeElsewhere]), [a.passkey.credentialId], "a removal signed for another entity hides nothing here");
	const { entity: _, ...unbound } = a.record;
	assert.equal(parsePasskey(unbound).ok, false, "a record must name its entity");
	assert.deepEqual(ids(E, [signDocument(unbound, ed.privateKey)]), [], "an enrollment that names no entity counts for nothing");
	assert.deepEqual(ids(E, [enrollA, signDocument({ credential_id: a.passkey.credentialId, removed_at: at }, ed.privateKey)]), [a.passkey.credentialId], "nor does a removal that names none");
});
