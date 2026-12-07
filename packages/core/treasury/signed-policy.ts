import { type OwnerKeys, PASSKEY_SIGNATURE, verifyOwnerSignature } from "../authority/owner-key.ts";
import type { Parsed } from "../parse.ts";
import { parseInstant, parseKey, type EditorKey, type Instant } from "./keys.ts";
import { parsePolicy, type Policy, unknownPolicyKeys } from "./policy.ts";

export interface SignedPolicy {
	policy: Policy;
	editor: EditorKey;
	effective_at: Instant;
}

export const SIGNED_POLICY_REFUSALS = {
	not_json: "the signed policy is not JSON",
	not_canonical: "the signed policy is not canonical JSON",
	bad_shape: "the signed policy must hold exactly editor, effective_at, policy and signature",
	bad_signature_encoding: "signature must be 64 bytes of base64 or a passkey assertion",
	not_ed25519: "the owner key must be an Ed25519 public key",
	bad_signature: "signature does not verify under the owner key",
	unknown_key: "the policy holds a key the policy does not define",
} as const;

const DOCUMENT_KEYS = ["editor", "effective_at", "policy", "signature"];

export function canonical(v: unknown): string {
	if (v === null) return "null";
	if (typeof v === "boolean") return v ? "true" : "false";
	if (typeof v === "string") return JSON.stringify(v);
	if (typeof v === "number") {
		if (!Number.isSafeInteger(v)) throw new Error(`canonical: ${v} is not a safe integer`);
		return String(v);
	}
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (typeof v === "object") {
		const o = v as Record<string, unknown>;
		return `{${Object.keys(o)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
			.join(",")}}`;
	}
	throw new Error(`canonical: unsupported value of type ${typeof v}`);
}

const refuse = (reason: keyof typeof SIGNED_POLICY_REFUSALS): Parsed<never> => ({ ok: false, errors: [SIGNED_POLICY_REFUSALS[reason]] });

export function verifySignedPolicy(text: string, owner: OwnerKeys): Parsed<SignedPolicy> {
	if (owner.key.type !== "public" || owner.key.asymmetricKeyType !== "ed25519") return refuse("not_ed25519");
	let doc: unknown;
	try {
		doc = JSON.parse(text);
	} catch {
		return refuse("not_json");
	}
	try {
		if (canonical(doc) !== text) return refuse("not_canonical");
	} catch {
		return refuse("not_canonical");
	}
	if (typeof doc !== "object" || doc === null || Array.isArray(doc) || Object.keys(doc).join() !== DOCUMENT_KEYS.join())
		return refuse("bad_shape");
	const { signature, ...body } = doc as Record<string, unknown>;
	// A raw signature is in its one canonical base64 spelling, so a policy version has exactly one signed form.
	if (typeof signature === "string" && !signature.startsWith(PASSKEY_SIGNATURE) && Buffer.from(signature, "base64").toString("base64") !== signature) return refuse("bad_signature_encoding");
	const why = verifyOwnerSignature(canonical(body), signature, owner);
	if (why) return refuse(why);

	const editor = parseKey<"editor">(body.editor, "editor");
	const effectiveAt = parseInstant(body.effective_at, "effective_at");
	const policy = parsePolicy(body.policy);
	if (!editor.ok || !effectiveAt.ok || !policy.ok)
		return { ok: false, errors: [editor, effectiveAt, policy].flatMap((r) => (r.ok ? [] : r.errors)) };
	if (unknownPolicyKeys(body.policy, policy.value).length) return refuse("unknown_key");
	return { ok: true, value: { policy: policy.value, editor: editor.value, effective_at: effectiveAt.value } };
}
