// The policy editor's side-by-side preview (build plan PR-09). Pure: it takes the treasury state the console read and
// returns core's derive() for each policy, so every number the page shows is one derive() computed.
import type { Parsed } from "../core/parse.ts";
import { APPROVAL_LADDER, type Approver, parsePolicy, type Policy } from "../core/treasury/policy.ts";
import { apply, type Derived, derive, type Reservation, routeApprover, type State } from "../core/treasury/treasury.ts";
import type { Instant, ReservationKey } from "../core/treasury/keys.ts";

// An open reservation whose approver could not approve it under the proposed policy, and the approver it would need,
// or null when nobody's limit covers it (docs/spec/05-treasury.md#recheck-before-execution).
export type Unapproved = Reservation & { reservation: ReservationKey; needs: Approver | null };

export type Preview = {
	current: Derived;
	// The proposed policy over the same state. Envelopes and the reserve share move only at a treasury review.
	proposed: Derived;
	// The proposed policy after the next treasury review, or why that review would be rejected now.
	reviewed: { ok: true; value: Derived } | { ok: false; reason: string };
	// The open reservations the proposed policy would not approve. The policy change cancels none of them.
	unapproved: Unapproved[];
};

// A standing authorization approves up to the owner's limit, so it ranks with the owner.
const rank = (a: Approver | null) => (a === null ? APPROVAL_LADDER.length : APPROVAL_LADDER.indexOf(a === "standing" ? "owner" : a));

// Route each open reservation again under `p`, as if it were requested now without itself: its approver's limit must
// still cover it with the related spend of its window.
function unapproved(state: State, p: Policy, at: Instant): Unapproved[] {
	return [...state.reservations].flatMap(([key, r]) => {
		const without = apply(state, p, { type: "reservation.released", id: `console/preview/${key}` as never, reservation: key, at }).state;
		const needs = routeApprover(without, p, { amount: r.amount, business: r.business, vendor: r.vendor, at: r.at });
		return rank(needs) > rank(r.approver) ? [{ ...r, reservation: key, needs }] : [];
	});
}

export function previewPolicy(state: State, current: Policy, raw: unknown, at: Instant): Parsed<Preview> {
	const p = parsePolicy(raw);
	if (!p.ok) return p;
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
