// The review board (docs/spec/16-objectives-and-delivery.md#infrastructure-changes): the Platform lead, the
// Controller and the independent reviewer. A plan needs two approvals, and its requester is never one of them
// (SOD-10). In an S1 incident the CEO may approve a plan alone, and the board reviews it within one business day.
import type { BusinessId, ChangePlanId, RoleId, TicketId } from "../ids.ts";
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
// plan, approves it alone. A venture's plan cites a ticket of its own venture, and company hosting's a ticket of any
// venture of the entity (decision D5). The board's review of it is due one business day later.
export type Incident = { ticket: TicketId; business: BusinessId; severity: string; open: boolean };
export type BoardReview = { plan: ChangePlanId; ticket: TicketId; approved_by: RoleId; opened_at: Instant; due_at: Instant };
export type S1Refusal = "not_ceo" | "requester" | "other_incident" | "other_business" | "not_s1" | "incident_closed";

export function approveS1(plan: ChangePlan, by: Actor, incident: Incident, at: Instant, tz: string): { ok: true; review: BoardReview } | { ok: false; reason: S1Refusal } {
	const refuse = (reason: S1Refusal) => ({ ok: false as const, reason });
	if (by.title !== "ceo") return refuse("not_ceo");
	if (by.role === plan.requester.role) return refuse("requester");
	if (plan.body.incident !== incident.ticket) return refuse("other_incident");
	if (plan.body.business !== null && plan.body.business !== incident.business) return refuse("other_business");
	if (incident.severity !== "S1") return refuse("not_s1");
	if (!incident.open) return refuse("incident_closed");
	return { ok: true, review: { plan: plan.id, ticket: incident.ticket, approved_by: by.role, opened_at: at, due_at: oneBusinessDayAfter(at, tz) } };
}

// The wall clock of instant t in time zone tz, as the parts of a UTC date.
function wall(t: number, tz: string): Date {
	const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(t);
	const p = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((x) => x.type === type)?.value);
	return new Date(Date.UTC(p("year"), p("month") - 1, p("day"), p("hour"), p("minute"), p("second"), new Date(t).getUTCMilliseconds()));
}

const DAY = 86_400_000;

// One business day after `at` (docs/spec/16-objectives-and-delivery.md#infrastructure-changes): the same local time
// on the next Monday-to-Friday day in the control plane's time zone, an IANA name such as "Asia/Tokyo", as the
// operating loop takes it. Public holidays are not counted out. Across a daylight saving change the local time stays.
// A local time the change repeats is its earlier instant, and one the change skips moves forward by the gap.
export function oneBusinessDayAfter(at: Instant, tz: string): Instant {
	const local = wall(Date.parse(at), tz);
	do local.setUTCDate(local.getUTCDate() + 1);
	while (local.getUTCDay() === 0 || local.getUTCDay() === 6);
	const due = local.getTime();
	const offset = (t: number) => wall(t, tz).getTime() - t;
	// The instants of that local time under the offsets a day either side: one offset, or the two a change switches
	// between. The offset before a skipped time moves it forward by the gap.
	const [before, after] = [due - offset(due - DAY), due - offset(due + DAY)];
	const found = [before, after].filter((t) => wall(t, tz).getTime() === due);
	return new Date(found.length ? Math.min(...found) : before).toISOString() as Instant;
}
