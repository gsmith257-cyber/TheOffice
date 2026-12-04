// Owner-signed documents: canonical JSON of the body plus the owner's signature over the body's canonical JSON, as
// policy versions are signed (packages/core/treasury/signed-policy.ts). Owner decisions, delegations and standing
// authorizations use it. The signature is either form owner-key.ts verifies.
import { type KeyObject, sign } from "node:crypto";
import type { Parsed } from "../parse.ts";
import { canonical } from "./digest.ts";
import { type OwnerKeys, verifyOwnerSignature } from "./owner-key.ts";

export function signDocument(body: Record<string, unknown>, key: KeyObject): string {
	return canonical({ ...body, signature: sign(null, Buffer.from(canonical(body)), key).toString("base64") });
}

const REFUSALS = {
	not_ed25519: "the owner key must be an Ed25519 public key",
	bad_signature_encoding: "the signature is neither 64 bytes of base64 nor a passkey assertion",
	bad_signature: "the signature does not verify under the owner key",
} as const;

// The body of a document the owner signed whose keys are exactly `keys` plus `signature`.
export function verifyDocument(text: string, owner: OwnerKeys, keys: readonly string[]): Parsed<Record<string, unknown>> {
	const refuse = (why: string): Parsed<never> => ({ ok: false, errors: [why] });
	if (owner.key.type !== "public" || owner.key.asymmetricKeyType !== "ed25519") return refuse(REFUSALS.not_ed25519);
	let doc: unknown;
	try {
		doc = JSON.parse(text);
		if (canonical(doc) !== text) return refuse("the document is not canonical JSON");
	} catch {
		return refuse("the document is not canonical JSON");
	}
	const want = [...keys, "signature"].sort();
	if (typeof doc !== "object" || doc === null || Array.isArray(doc) || Object.keys(doc).join() !== want.join()) return refuse(`the document must hold exactly ${want.join(", ")}`);
	const { signature, ...body } = doc as Record<string, unknown>;
	const why = verifyOwnerSignature(canonical(body), signature, owner);
	return why ? refuse(REFUSALS[why]) : { ok: true, value: body };
}
