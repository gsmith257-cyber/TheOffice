// The review board (docs/spec/16-objectives-and-delivery.md#infrastructure-changes): the Platform lead, the
// Controller and the independent reviewer. A plan needs two approvals, and its requester is never one of them
// (SOD-10). In an S1 incident the CEO may approve a plan alone, and the board reviews it within one business day.
import type { ChangePlanId, RoleId, TicketId } from "../ids.ts";
import type { Parsed } from "../parse.ts";
import { ROLE_TITLES, type RoleTitle } from "../authority/kinds.ts";
import type { Digest } from "../authority/digest.ts";
import type { Instant } from "../treasury/keys.ts";
import type { Actor, ChangePlan, PlanField } from "./plan.ts";

// The `review_board` section of the operating policy.
export type BoardPolicy = { members: readonly RoleTitle[]; approvals_required: number };

export function parseBoardPolicy(raw: unknown): Parsed<BoardPolicy> {
	const r = (typeof raw === "object" && raw !== null ? raw : {}) as { members?: unknown; approvals_required?: unknown };
	const members = Array.isArray(r.members) ? r.members : [];
	if (members.length < 2 || new Set(members).size !== members.length || !members.every((m) => (ROLE_TITLES as readonly unknown[]).includes(m)))
		return { ok: false, errors: ["review_board.members must list at least two distinct role titles"] };
	const n = r.approvals_required;
	if (!Number.isSafeInteger(n) || (n as number) < 2 || (n as number) > members.length)
		return { ok: false, errors: ["review_board.approvals_required must be at least 2 and at most the number of members"] };
	return { ok: true, value: { members: members as RoleTitle[], approvals_required: n as number } };
}

// One seat's vote on one digest: approve; reject, naming each check that failed; or return, naming each missing field.
export type Vote = Actor & { plan: ChangePlanId; digest: Digest; at: Instant } & (
		| { vote: "approve" }
		| { vote: "reject"; checks: readonly [string, ...string[]] }
		| { vote: "return"; fields: readonly [PlanField, ...PlanField[]] }
	);

export type VoteRefusal = "other_plan" | "requester" | "not_member" | "already_voted";

// control's check of one vote, given the votes it already holds for the plan.
export function voteRefusal(plan: ChangePlan, v: Vote, earlier: readonly Vote[], policy: BoardPolicy): VoteRefusal | null {
	if (v.plan !== plan.id || v.digest !== plan.digest) return "other_plan";
	if (v.role === plan.requester.role || v.title === plan.requester.title) return "requester";
	if (!policy.members.includes(v.title)) return "not_member";
	if (earlier.some((e) => e.plan === plan.id && e.digest === plan.digest && (e.title === v.title || e.role === v.role))) return "already_voted";
	return null;
}

export type BoardState =
	| { state: "pending"; waiting: readonly RoleTitle[] }
	| { state: "approved"; votes: readonly Vote[] }
	| { state: "rejected"; votes: readonly Vote[] }
	| { state: "returned"; fields: readonly PlanField[] };

// Approved once `approvals_required` seats approved this digest. Each seat counts once, in the order given; a vote
// the board check refuses counts for nothing. Once the seats left cannot reach the count, the plan is returned when
// any seat returned it, so the requester can fix the fields, and rejected otherwise.
export function boardState(plan: ChangePlan, votes: readonly Vote[], policy: BoardPolicy): BoardState {
	// The requester's seat never votes on its own plan.
	const seats = policy.members.filter((s) => s !== plan.requester.title);
	const counted: Vote[] = [];
	for (const v of votes) if (voteRefusal(plan, v, counted, policy) === null) counted.push(v);
	const approvals = counted.filter((v) => v.vote === "approve");
	if (approvals.length >= policy.approvals_required) return { state: "approved", votes: approvals };
	const waiting = seats.filter((s) => !counted.some((v) => v.title === s));
	if (approvals.length + waiting.length >= policy.approvals_required) return { state: "pending", waiting };
	const fields = [...new Set(counted.flatMap((v) => (v.vote === "return" ? v.fields : [])))];
	return fields.length ? { state: "returned", fields } : { state: "rejected", votes: counted.filter((v) => v.vote !== "approve") };
}

// The S1 path. The plan cites the incident's ticket, the ticket is an open S1, and the CEO, who did not request the
// plan, approves it alone. The board's review of it is due one business day later.
export type Incident = { ticket: TicketId; severity: string; open: boolean };
export type BoardReview = { plan: ChangePlanId; ticket: TicketId; approved_by: RoleId; opened_at: Instant; due_at: Instant };
export type S1Refusal = "not_ceo" | "requester" | "other_incident" | "not_s1" | "incident_closed";

export function approveS1(plan: ChangePlan, by: Actor, incident: Incident, at: Instant): { ok: true; review: BoardReview } | { ok: false; reason: S1Refusal } {
	const refuse = (reason: S1Refusal) => ({ ok: false as const, reason });
	if (by.title !== "ceo") return refuse("not_ceo");
	if (by.role === plan.requester.role) return refuse("requester");
	if (plan.body.incident !== incident.ticket) return refuse("other_incident");
	if (incident.severity !== "S1") return refuse("not_s1");
	if (!incident.open) return refuse("incident_closed");
	return { ok: true, review: { plan: plan.id, ticket: incident.ticket, approved_by: by.role, opened_at: at, due_at: oneBusinessDayAfter(at) } };
}

// The same time of day on the next weekday, in UTC. The spec names no holiday calendar.
export function oneBusinessDayAfter(at: Instant): Instant {
	const d = new Date(at);
	do d.setUTCDate(d.getUTCDate() + 1);
	while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
	return d.toISOString() as Instant;
}
