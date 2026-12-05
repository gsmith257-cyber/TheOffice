// The owner's signature on a signed document: policy versions, standing authorizations, delegations and the owner
// decision record. It is one of two forms over the same canonical body:
//   - a raw Ed25519 signature, base64, under the owner key. Records signed before the console's passkey use it. Any
//     spelling that decodes to its 64 bytes verifies, as it always did; a signed policy also requires the canonical one.
//   - "webauthn." and three base64url parts, authenticatorData.clientDataJSON.signature: a WebAuthn assertion from
//     the owner's passkey whose challenge is the SHA-256 digest of the canonical body.
// A private key never reaches the console: the passkey signs inside the owner's authenticator.
import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";
import type { Parsed } from "../parse.ts";

// The passkey the owner created in the console, as the operator records it beside the owner key. ES256 (P-256) or
// Ed25519.
export type Passkey = { credentialId: string; publicKey: KeyObject; rpId: string; origin: string };
// `key` is the owner's Ed25519 public key. `passkey` is null until the operator records the owner's passkey.
export type OwnerKeys = { key: KeyObject; passkey: Passkey | null };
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
	if (signature.startsWith(PASSKEY_SIGNATURE)) return verifyAssertion(body, signature.slice(PASSKEY_SIGNATURE.length), owner.passkey);
	const sig = Buffer.from(signature, "base64");
	if (sig.length !== 64) return "bad_signature_encoding";
	return verify(null, Buffer.from(body), owner.key, sig) ? null : "bad_signature";
}

// The checks of the WebAuthn Level 3 recommendation's "Verifying an Authentication Assertion" that apply here: the
// client data's type, challenge and origin, the RP ID hash, user presence and verification, and the signature over
// authenticatorData followed by the SHA-256 of clientDataJSON. control keeps no signature counter.
function verifyAssertion(body: string, encoded: string, passkey: Passkey | null): SignatureRefusal | null {
	const parts = encoded.split(".");
	const [authData, clientDataJSON, sig] = parts.map(base64url);
	if (parts.length !== 3 || !authData || !clientDataJSON || !sig) return "bad_signature_encoding";
	if (!passkey) return "bad_signature";
	let client: unknown;
	try {
		client = JSON.parse(clientDataJSON.toString("utf8"));
	} catch {
		return "bad_signature_encoding";
	}
	if (typeof client !== "object" || client === null || Array.isArray(client)) return "bad_signature_encoding";
	const c = client as Record<string, unknown>;
	if (c.type !== "webauthn.get" || c.challenge !== challengeOf(body) || c.origin !== passkey.origin || c.crossOrigin === true) return "bad_signature";
	if (authData.length < 37 || !authData.subarray(0, 32).equals(sha256(passkey.rpId))) return "bad_signature";
	if (((authData[32] ?? 0) & (UP | UV)) !== (UP | UV)) return "bad_signature";
	const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
	try {
		const k = passkey.publicKey;
		return (k.asymmetricKeyType === "ed25519" ? verify(null, signed, k, sig) : verify("sha256", signed, { key: k, dsaEncoding: "der" }, sig)) ? null : "bad_signature";
	} catch {
		return "bad_signature";
	}
}

// The record the console's passkey page shows once the owner creates a passkey, which the operator saves as the
// OWNER_PASSKEY file: { credential_id, public_key, rp_id, origin }. public_key is the SPKI DER, base64.
export function parsePasskey(raw: unknown): Parsed<Passkey> {
	const no = (why: string): Parsed<never> => ({ ok: false, errors: [why] });
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return no("the passkey record must be an object");
	const r = raw as Record<string, unknown>;
	if (Object.keys(r).sort().join() !== "credential_id,origin,public_key,rp_id") return no("the passkey record must hold exactly credential_id, origin, public_key and rp_id");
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
