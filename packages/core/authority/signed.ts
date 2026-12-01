// Owner-signed documents: canonical JSON of the body plus a base64 Ed25519 signature over the body's canonical JSON,
// as policy versions are signed (packages/core/treasury/signed-policy.ts). Owner decisions and delegations use it.
import { type KeyObject, sign, verify } from "node:crypto";
import type { Parsed } from "../parse.ts";
import { canonical } from "./digest.ts";

export function signDocument(body: Record<string, unknown>, key: KeyObject): string {
	return canonical({ ...body, signature: sign(null, Buffer.from(canonical(body)), key).toString("base64") });
}

// The body of a document signed by `ownerKey` whose keys are exactly `keys` plus `signature`.
export function verifyDocument(text: string, ownerKey: KeyObject, keys: readonly string[]): Parsed<Record<string, unknown>> {
	const refuse = (why: string): Parsed<never> => ({ ok: false, errors: [why] });
	if (ownerKey.type !== "public" || ownerKey.asymmetricKeyType !== "ed25519") return refuse("the owner key must be an Ed25519 public key");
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
	const sig = typeof signature === "string" ? Buffer.from(signature, "base64") : Buffer.alloc(0);
	if (sig.length !== 64 || !verify(null, Buffer.from(canonical(body)), ownerKey, sig)) return refuse("the signature does not verify under the owner key");
	return { ok: true, value: body };
}
