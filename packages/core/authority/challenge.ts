// Gate G-28: a material decision gets an independent challenge before it is signed
// (docs/spec/04-authority.md#independent-challenge). The thresholds are the `challenge` section of
// spec/policy/operating.launch.json.
import type { Cents } from "../cents.ts";
import type { RoleId } from "../ids.ts";
import type { Instant } from "../treasury/keys.ts";
import { ACTION_KINDS, type ActionKind } from "./kinds.ts";

export type ChallengePolicy = { funding_share_of_limit_basis_bps: number; wind_down: boolean; connector_data_class_change: boolean };

export type Challenge = {
	challenger: RoleId;
	// When the challenger received the evidence, and when the proposer's conclusion became visible to it.
	evidence_at: Instant;
	conclusion_at: Instant;
	challenger_route: string;
	proposer_route: string;
	// How many provider routes were available. With two or more, the challenge runs on another route.
	routes_available: number;
	changed_outcome: boolean;
};

// A funding decision is material above the share of the limit basis from the last treasury review. Research's funding
// decision on a pitch, which has no action request, uses it too.
export const fundingIsMaterial = (amount_cents: number, limit_basis_cents: number, p: ChallengePolicy): boolean => amount_cents * 10_000 > limit_basis_cents * p.funding_share_of_limit_basis_bps;

// Whether a decision on this request is material.
export function requiresChallenge(d: { kind: ActionKind; amount_cents: Cents | null; limit_basis_cents: Cents }, p: ChallengePolicy): boolean {
	switch (ACTION_KINDS[d.kind].challenge) {
		case "funding":
			return fundingIsMaterial(d.amount_cents ?? 0, d.limit_basis_cents, p);
		case "wind_down":
			return p.wind_down;
		case "connector_data_class_change":
			return p.connector_data_class_change;
		case null:
			return false;
	}
}

export type ChallengeRefusal = "challenge_missing" | "challenger_is_proposer" | "challenger_is_approver" | "evidence_after_conclusion" | "same_route";

export function challengeRefusal(c: Challenge | null, proposer: RoleId, approver: RoleId): ChallengeRefusal | null {
	if (!c) return "challenge_missing";
	if (c.challenger === proposer) return "challenger_is_proposer";
	if (c.challenger === approver) return "challenger_is_approver";
	return challengeFault(c);
}

// The rules a challenge breaks on its own, whoever proposed and approved: its timing and its route.
export function challengeFault(c: Omit<Challenge, "challenger">): "evidence_after_conclusion" | "same_route" | null {
	if (Date.parse(c.evidence_at) >= Date.parse(c.conclusion_at)) return "evidence_after_conclusion";
	if (c.routes_available >= 2 && c.challenger_route === c.proposer_route) return "same_route";
	return null;
}
