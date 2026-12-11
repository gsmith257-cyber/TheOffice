// Decisions, routing and escalation (docs/spec/04-authority.md#routing-a-decision and #escalating-a-question).
import type { ActionRequestId, DecisionId, MemoryClaimId, PolicyVersionId, RoleId, StandingAuthorizationId } from "../ids.ts";
import type { Instant } from "../treasury/keys.ts";
import type { Approver } from "../treasury/policy.ts";
import type { ReturnableField } from "./action.ts";
import type { Digest } from "./digest.ts";
import { ACTION_KINDS, type ActionKind, type RoleTitle } from "./kinds.ts";

// Who signed. PR-07a adds approvals under a standing authorization: the owner's role signed the sta_ record, and the
// decision cites it. Treasury counts such an approval as `standing`.
export type DecidedBy = { via: "role"; role: RoleId; title: RoleTitle } | { via: "standing"; role: RoleId; standing: StandingAuthorizationId };

export type DecisionOutcome =
	| { outcome: "approved"; expires_at: Instant }
	| { outcome: "rejected"; reason: string }
	| { outcome: "returned"; fields: readonly [ReturnableField, ...ReturnableField[]] };

export type Decision = DecisionOutcome & {
	id: DecisionId;
	request: ActionRequestId;
	requester: RoleId;
	// The digest the decision signs. It covers that digest and no other.
	digest: Digest;
	by: DecidedBy;
	policy_version: PolicyVersionId;
	decided_at: Instant;
	// G-28: the independent challenge a material decision rests on.
	challenger: RoleId | null;
	// G-29: the claims the decision cites.
	citations: readonly MemoryClaimId[];
};

// The treasury approver a decision counts as, for the approver limit and the velocity cap.
export function treasuryApprover(by: DecidedBy): Approver | null {
	if (by.via === "standing") return "standing";
	return by.title === "gm" || by.title === "director" || by.title === "ceo" || by.title === "owner" ? by.title : null;
}

// Where a request goes. `approvers` all sign the digest, the routed kinds' one approver included.
export type Route =
	| { route: "approvers"; titles: readonly [RoleTitle, ...RoleTitle[]] }
	| { route: "owner_exception"; reason: "no_approver" | "hop_cap" | "reached_owner" }
	| { route: "refused"; reason: "requester_is_fixed_approver" };

export type RouteInput = {
	kind: ActionKind;
	requester: RoleTitle;
	// Active titles. An inactive role collapses upward. The owner is always active.
	active: readonly RoleTitle[];
	// A routed spend: what treasury's routeApprover returned for the aggregate amount, given the requester.
	spend: Approver | null;
	// A routed data or scope action: whether it stays inside the connector's reviewed pattern.
	inPattern: boolean;
	// A staffing request: the decider control computed from the staffing allowances when it filed the request
	// (packages/core/staffing routeRequest). Null for any other kind.
	staff?: "director" | "ceo" | "owner" | null;
};

// The ladder a question climbs, one level at a time. A title off the ladder escalates to the owner.
const LADDER: readonly RoleTitle[] = ["gm", "director", "ceo", "owner"];

export function nextUp(from: RoleTitle, requester: RoleTitle, active: readonly RoleTitle[]): RoleTitle {
	const i = LADDER.indexOf(from);
	if (i < 0) return "owner";
	return LADDER.slice(i + 1).find((t) => t === "owner" || (active.includes(t) && t !== requester)) ?? "owner";
}

export function route(r: RouteInput): Route {
	const rule = ACTION_KINDS[r.kind];
	const a = rule.approval;
	if (a.mode === "all") return a.titles.includes(r.requester) ? { route: "refused", reason: "requester_is_fixed_approver" } : { route: "approvers", titles: a.titles };
	if (a.mode === "first") {
		const t = a.titles.find((x) => x !== r.requester && (x === "owner" || r.active.includes(x)));
		return t ? { route: "approvers", titles: [t] } : { route: "owner_exception", reason: "no_approver" };
	}
	if (rule.permission === "spend") {
		if (r.spend === null) return { route: "owner_exception", reason: "no_approver" };
		// A standing authorization's cover is decided after routing, by PR-07a.
		return { route: "approvers", titles: [r.spend === "standing" ? "owner" : r.spend] };
	}
	if (rule.permission === "data" || rule.permission === "scope") {
		if (!r.inPattern) return { route: "approvers", titles: ["owner"] };
		return { route: "approvers", titles: [r.requester === "gm" || !r.active.includes("gm") ? nextUp("gm", r.requester, r.active) : "gm"] };
	}
	// `staff` goes to the director, then the CEO with the Controller's input, then the owner. An inactive director
	// collapses to the CEO (docs/spec/04-authority.md#routing-a-decision).
	if (rule.permission === "staff") {
		if (!r.staff) return { route: "owner_exception", reason: "no_approver" };
		return { route: "approvers", titles: [r.staff === "director" && !r.active.includes("director") ? "ceo" : r.staff] };
	}
	return { route: "approvers", titles: ["owner"] };
}

// The approval state of one request: approved once every routed title has approved this digest and none rejected or
// returned it. An approval of another digest covers nothing.
export type ApprovalState =
	| { state: "pending"; missing: readonly RoleTitle[] }
	| { state: "approved"; expires_at: Instant }
	| { state: "rejected"; decision: DecisionId }
	| { state: "returned"; decision: DecisionId; fields: readonly ReturnableField[] };

const titleOf = (by: DecidedBy): RoleTitle => (by.via === "role" ? by.title : "owner");

export function approvalState(titles: readonly RoleTitle[], digest: Digest, decisions: readonly Decision[]): ApprovalState {
	const own = decisions.filter((d) => d.digest === digest);
	const stop = own.find((d) => d.outcome !== "approved");
	if (stop?.outcome === "rejected") return { state: "rejected", decision: stop.id };
	if (stop?.outcome === "returned") return { state: "returned", decision: stop.id, fields: stop.fields };
	const approvals = own.filter((d): d is Decision & { outcome: "approved" } => d.outcome === "approved");
	const missing = titles.filter((t) => !approvals.some((d) => titleOf(d.by) === t));
	if (missing.length) return { state: "pending", missing };
	const expires = approvals.map((d) => d.expires_at).sort()[0];
	return expires ? { state: "approved", expires_at: expires } : { state: "pending", missing: titles };
}

// Each request has a hop cap of 4, counting its first routing as hop 1.
export const HOP_CAP = 4;

// A kind whose approvers are fixed (a card action, a wind-down, an owner act). Only they may decide it, so it never
// escalates: no one above them could.
const fixedApproval = (k: ActionKind): boolean => ACTION_KINDS[k].approval.mode === "all";

export type ReturnStep = { kind: "return" } | { kind: "escalate"; repeated: readonly ReturnableField[] } | { kind: "reject"; reason: "returned_twice"; repeated: readonly ReturnableField[] };

// A return names fields. A second return of one request chain for the same field is not a return: the approver must
// answer or escalate, so control escalates it. A kind with fixed approvers cannot escalate, so the request is rejected
// back to its requester instead.
export function returnOrEscalate(k: ActionKind, earlier: readonly (readonly ReturnableField[])[], fields: readonly ReturnableField[]): ReturnStep {
	const seen = new Set(earlier.flat());
	const repeated = fields.filter((f) => seen.has(f));
	if (!repeated.length) return { kind: "return" };
	return fixedApproval(k) ? { kind: "reject", reason: "returned_twice", repeated } : { kind: "escalate", repeated };
}

export type Escalation = Exclude<Route, { route: "refused" }> | { route: "refused"; reason: "owner_must_answer" | "fixed_approver" };

// One escalation: the next hop's approver, or an owner exception at the hop cap or when the question reaches the owner.
// Nothing is above the owner, so the owner, who holds every request at the cap, answers instead. A kind with fixed
// approvers never escalates.
export function escalate(k: ActionKind, hops: number, from: RoleTitle, requester: RoleTitle, active: readonly RoleTitle[]): Escalation {
	if (fixedApproval(k)) return { route: "refused", reason: "fixed_approver" };
	if (from === "owner" || hops >= HOP_CAP) return { route: "refused", reason: "owner_must_answer" };
	if (hops + 1 >= HOP_CAP) return { route: "owner_exception", reason: "hop_cap" };
	const next = nextUp(from, requester, active);
	return next === "owner" ? { route: "owner_exception", reason: "reached_owner" } : { route: "approvers", titles: [next] };
}
