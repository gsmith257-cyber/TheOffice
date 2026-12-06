// The owner's signature on a signed document: policy versions, standing authorizations, delegations and the owner
// decision record. It is one of two forms over the same canonical body:
//   - a raw Ed25519 signature, base64, under the owner key. Records signed before the console's passkey use it. Any
//     spelling that decodes to its 64 bytes verifies, as it always did; a signed policy also requires the canonical one.
//   - "webauthn." and three base64url parts, authenticatorData.clientDataJSON.signature: a WebAuthn assertion from
//     the owner's passkey whose challenge is the SHA-256 digest of the canonical body.
// A private key never reaches the console: the passkey signs inside the owner's authenticator.
import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";
import type { Parsed } from "../parse.ts";

// A passkey the owner created in the console, ES256 (P-256) or Ed25519.
export type Passkey = { credentialId: string; publicKey: KeyObject; rpId: string; origin: string };
// `key` is the owner's Ed25519 public key. `passkeys` are those enrolled and not removed (passkeysOf in signed.ts).
export type OwnerKeys = { key: KeyObject; passkeys: readonly Passkey[] };
export type SignatureRefusal = "not_ed25519" | "bad_signature_encoding" | "bad_signature";

export const PASSKEY_SIGNATURE = "webauthn.";
// authenticatorData's flags: user present and user verified.
const UP = 0x01;
const UV = 0x04;

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest();
// The base64url bytes of s, or null unless s is their one spelling.
function base64url(s: string | undefined): Buffer | null {
	if (!s || !/^[A-Za-z0-9_-]+$/.test(s)) return null;
	const b = Buffer.from(s, "base64url");
	return b.toString("base64url") === s ? b : null;
}

// The challenge the browser passes to navigator.credentials.get for a body: base64url of its SHA-256 digest.
export const challengeOf = (body: string) => sha256(body).toString("base64url");

// Why `signature` is not the owner's over `body`, or null when it is.
export function verifyOwnerSignature(body: string, signature: unknown, owner: OwnerKeys): SignatureRefusal | null {
	if (owner.key.type !== "public" || owner.key.asymmetricKeyType !== "ed25519") return "not_ed25519";
	if (typeof signature !== "string") return "bad_signature_encoding";
	if (signature.startsWith(PASSKEY_SIGNATURE)) return verifyAssertion(body, signature.slice(PASSKEY_SIGNATURE.length), owner.passkeys);
	const sig = Buffer.from(signature, "base64");
	if (sig.length !== 64) return "bad_signature_encoding";
	return verify(null, Buffer.from(body), owner.key, sig) ? null : "bad_signature";
}

// The checks of the WebAuthn Level 3 recommendation's "Verifying an Authentication Assertion" that apply here: the
// client data's type, challenge and origin, the RP ID hash, user presence and verification, and the signature over
// authenticatorData followed by the SHA-256 of clientDataJSON, under one of the owner's passkeys. control keeps no
// signature counter.
function verifyAssertion(body: string, encoded: string, passkeys: readonly Passkey[]): SignatureRefusal | null {
	const parts = encoded.split(".");
	const [authData, clientDataJSON, sig] = parts.map(base64url);
	if (parts.length !== 3 || !authData || !clientDataJSON || !sig) return "bad_signature_encoding";
	let client: unknown;
	try {
		client = JSON.parse(clientDataJSON.toString("utf8"));
	} catch {
		return "bad_signature_encoding";
	}
	if (typeof client !== "object" || client === null || Array.isArray(client)) return "bad_signature_encoding";
	const c = client as Record<string, unknown>;
	if (c.type !== "webauthn.get" || c.challenge !== challengeOf(body) || c.crossOrigin === true) return "bad_signature";
	if (authData.length < 37 || ((authData[32] ?? 0) & (UP | UV)) !== (UP | UV)) return "bad_signature";
	const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
	const verifies = (p: Passkey) => {
		if (c.origin !== p.origin || !authData.subarray(0, 32).equals(sha256(p.rpId))) return false;
		try {
			const k = p.publicKey;
			return k.asymmetricKeyType === "ed25519" ? verify(null, signed, k, sig) : verify("sha256", signed, { key: k, dsaEncoding: "der" }, sig);
		} catch {
			return false;
		}
	};
	return passkeys.some(verifies) ? null : "bad_signature";
}

// The keys of the two owner-signed documents that change the owner's passkeys: an enrollment, which is the record
// parsePasskey reads, and a removal. owner_passkey keeps each entity's passkeys apart, so each document names the
// entity it belongs to, and one copied into another entity's rows counts for nothing there (passkeysOf in signed.ts).
export const ENROLLMENT_KEYS = ["credential_id", "entity", "origin", "public_key", "rp_id"] as const;
export const REMOVAL_KEYS = ["credential_id", "entity", "removed_at"] as const;

// The record the console's passkey page makes once the owner creates a passkey: { credential_id, entity, origin,
// public_key, rp_id }. public_key is the SPKI DER, base64. The owner key or an enrolled passkey signs it to enroll it.
export function parsePasskey(raw: unknown): Parsed<Passkey> {
	const no = (why: string): Parsed<never> => ({ ok: false, errors: [why] });
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return no("the passkey record must be an object");
	const r = raw as Record<string, unknown>;
	if (Object.keys(r).sort().join() !== ENROLLMENT_KEYS.join()) return no(`the passkey record must hold exactly ${ENROLLMENT_KEYS.join(", ")}`);
	if (typeof r.entity !== "string" || !r.entity) return no("entity must name the legal entity the passkey signs for");
	if (typeof r.credential_id !== "string" || !base64url(r.credential_id)) return no("credential_id must be base64url");
	if (typeof r.rp_id !== "string" || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(r.rp_id)) return no("rp_id must be a lowercase host name");
	let origin: URL;
	try {
		origin = new URL(String(r.origin));
	} catch {
		return no("origin must be a URL");
	}
	const local = origin.hostname === "localhost";
	if (origin.origin !== r.origin || (origin.protocol !== "https:" && !(local && origin.protocol === "http:"))) return no("origin must be an https origin, or http on localhost");
	if (origin.hostname !== r.rp_id && !origin.hostname.endsWith(`.${r.rp_id}`)) return no("rp_id must be the origin's host or a suffix of it");
	let publicKey: KeyObject;
	try {
		publicKey = createPublicKey({ key: Buffer.from(String(r.public_key), "base64"), format: "der", type: "spki" });
	} catch {
		return no("public_key must be a base64 SPKI public key");
	}
	const curve = publicKey.asymmetricKeyDetails?.namedCurve;
	if (publicKey.asymmetricKeyType !== "ed25519" && !(publicKey.asymmetricKeyType === "ec" && curve === "prime256v1")) return no("public_key must be ES256 (P-256) or Ed25519");
	return { ok: true, value: { credentialId: r.credential_id, publicKey, rpId: r.rp_id, origin: origin.origin } };
}
