// Capabilities (docs/spec/07-security.md#capabilities): control signs one approved digest with Ed25519, for at most
// 10 minutes. The executor verifies the signature, recomputes the digest from the request, and records the nonce
// before the provider call, so a capability runs once.
import { type KeyObject, sign, verify } from "node:crypto";
import type { ActionRequestId, BusinessId, CapabilityId, LegalEntityId, ReservationId } from "../ids.ts";
import type { Parsed } from "../parse.ts";
import type { Instant } from "../treasury/keys.ts";
import { canonical, type Digest } from "./digest.ts";
import type { ActionKind } from "./kinds.ts";

// Gate G-20. Migration 0007 holds the same cap as a check on capability.
export const CAPABILITY_MAX_MINUTES = 10;

export interface CapabilityPayload {
	capability: CapabilityId;
	request: ActionRequestId;
	digest: Digest;
	kind: ActionKind;
	entity: LegalEntityId;
	business: BusinessId | null;
	reservation: ReservationId | null;
	nonce: string;
	// The key the executor sends the provider: the reservation id for a one-off purchase, else the request id.
	idempotency_key: string;
	issued_at: Instant;
	expires_at: Instant;
}

export type SignedCapability = { payload: CapabilityPayload; signature: string };

export function lifetimeProblem(p: Pick<CapabilityPayload, "issued_at" | "expires_at">): string | null {
	const ms = Date.parse(p.expires_at) - Date.parse(p.issued_at);
	if (!(ms > 0)) return "a capability must expire after it is issued";
	if (ms > CAPABILITY_MAX_MINUTES * 60_000) return `a capability may live at most ${CAPABILITY_MAX_MINUTES} minutes`;
	return null;
}

export function signCapability(payload: CapabilityPayload, key: KeyObject): SignedCapability {
	const problem = lifetimeProblem(payload);
	if (problem) throw new Error(problem);
	return { payload, signature: sign(null, Buffer.from(canonical(payload)), key).toString("base64") };
}

export const CAPABILITY_REFUSALS = ["bad_signature", "bad_lifetime", "expired"] as const;
export type CapabilityRefusal = (typeof CAPABILITY_REFUSALS)[number];

export function verifyCapability(c: SignedCapability, key: KeyObject, now: Instant): Parsed<CapabilityPayload> & { reason?: CapabilityRefusal } {
	const refuse = (reason: CapabilityRefusal) => ({ ok: false as const, errors: [reason], reason });
	let good = false;
	try {
		good = verify(null, Buffer.from(canonical(c.payload)), key, Buffer.from(c.signature, "base64"));
	} catch {
		good = false;
	}
	if (!good) return refuse("bad_signature");
	if (lifetimeProblem(c.payload)) return refuse("bad_lifetime");
	if (Date.parse(c.payload.expires_at) <= Date.parse(now)) return refuse("expired");
	return { ok: true, value: c.payload };
}
