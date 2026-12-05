// The policy editor's side-by-side preview (build plan PR-09). Pure: it takes the treasury state the console read and
// returns core's derive() for each policy, so every number the page shows is one derive() computed.
import type { Parsed } from "../core/parse.ts";
import { parsePolicy, type Policy, unknownPolicyKeys } from "../core/treasury/policy.ts";
import { apply, type Derived, derive, type State } from "../core/treasury/treasury.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { type Unapproved, unapproved } from "../control/treasury/treasury.ts";

export type Preview = {
	current: Derived;
	// The proposed policy over the same state. Envelopes and the reserve share move only at a treasury review.
	proposed: Derived;
	// The proposed policy after the next treasury review, or why that review would be rejected now.
	reviewed: { ok: true; value: Derived } | { ok: false; reason: string };
	// The open reservations the proposed policy would not approve, by the rule control's release checks. The policy
	// change cancels none of them.
	unapproved: Unapproved[];
};

export function previewPolicy(state: State, current: Policy, raw: unknown, at: Instant): Parsed<Preview> {
	const p = parsePolicy(raw);
	if (!p.ok) return p;
	const unknown = unknownPolicyKeys(raw, p.value);
	if (unknown.length) return { ok: false, errors: unknown.map((k) => `${k} is not a policy key`) };
	const review = apply(state, p.value, { type: "treasury.reviewed", id: "console/preview" as never, at });
	return {
		ok: true,
		value: {
			current: derive(state, current),
			proposed: derive(state, p.value),
			reviewed: review.outcome.kind === "applied" ? { ok: true, value: derive(review.state, p.value) } : { ok: false, reason: review.outcome.kind === "rejected" ? review.outcome.reason : review.outcome.kind },
			unapproved: unapproved(state, p.value, at),
		},
	};
}
