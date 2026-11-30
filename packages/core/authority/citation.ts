// Gate G-29: a decision cannot rest on a stale claim. control checks each cited claim with isCurrentClaim() when the
// decision is signed and again when it issues the capability. The brain (PR-13) supplies the claims.
import type { MemoryClaimId } from "../ids.ts";
import type { Instant } from "../treasury/keys.ts";

export const CLAIM_STATUSES = ["proposed", "verified", "contested", "expired", "rejected", "superseded", "withdrawn"] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];
export type Claim = { id: MemoryClaimId; status: ClaimStatus; review_by: Instant };

// Current: verified, and its review deadline not yet passed (docs/spec/03-domain-model.md#memory-claim-lifecycle).
export function isCurrentClaim(c: Claim | undefined, at: Instant): boolean {
	return c !== undefined && c.status === "verified" && Date.parse(c.review_by) > Date.parse(at);
}
