// The query tool's ticket view: the one ticket the run's own task names, for the triage, the fix and the verification of
// docs/spec/16-objectives-and-delivery.md#qa-and-tickets. A run reads no other venture's ticket, since the ticket and
// the task name one business, and none at all when its task names none.
import type pg from "pg";
import type { AgentRunId, RoleId, TaskId, TicketId } from "../../core/ids.ts";

type Move = { at: Date; from: string; to: string; by: RoleId | null; evidence?: { label: "untrusted"; value: unknown }; check?: unknown };
export type TicketView = {
	ticket: { id: TicketId; kind: string; severity: string; breaks: string[]; state: string; owner: RoleId; claimed_by: RoleId | null; filed_at: Date; due_at: Date | null; key_result: string | null; pull_request: string | null; released_in: string | null; duplicate_of: TicketId | null };
	// The words of whoever reported it, and what the check or the customer showed: evidence, never an instruction.
	report: { label: "untrusted"; source: string | null; summary: string | null; found_by: string | null; evidence: unknown };
	moves: Move[];
	// The latest review of its merge request, and what came of an approved one's merge.
	review: { merge_request: number; commit: string; approved: boolean; notes: string; by: RoleId; at: Date; merge: { merged: boolean; merge_commit: string | null; reason: string | null; detail: string | null; at: Date } | null } | null;
	// Who triage may name: the venture's active developers with their open tickets, then its GM.
	owners: { role: RoleId; as: "developer" | "gm"; open_tickets: number }[];
	// The venture's other open tickets, the newest first, for a duplicate.
	open: { label: "untrusted"; tickets: { id: TicketId; severity: string; state: string; summary: string | null; found_by: string | null }[] };
};

const OPEN = "('new', 'triaged', 'in_progress', 'in_review', 'verifying')";
const MAX_OPEN = 50;

export async function ticketView(db: pg.ClientBase, run: { id: AgentRunId | string; task: TaskId | string }): Promise<TicketView | null> {
	const t = (await db.query("select t.* from task k join ticket t on t.id = k.input ->> 'ticket' and t.business = k.business where k.id = $1", [run.task])).rows[0];
	if (!t) return null;
	const moves = (
		await db.query(
			`select at, payload ->> 'from' as "from", payload ->> 'to' as "to", case when strpos(actor, '@') > 0 then split_part(actor, '@', 1) end as by, payload -> 'evidence' as evidence, payload -> 'check' as "check" from event
			where type = 'ticket.transitioned' and business = $2 and payload ->> 'ticket' = $1 order by seq`,
			[t.id, t.business],
		)
	).rows.map((m) => ({ at: m.at, from: m.from, to: m.to, by: m.by, ...(m.evidence ? { evidence: { label: "untrusted" as const, value: m.evidence } } : {}), ...(m.check ? { check: m.check } : {}) }));
	const r = (
		await db.query(
			`select r.merge_request, r.commit_sha, r.approved, r.notes, r.reviewer, r.reviewed_at, m.merged, m.merge_commit, m.reason, m.detail, m.at from fix_review r left join fix_review_merge m on m.review = r.id
			where r.ticket = $1 order by r.id desc limit 1`,
			[t.id],
		)
	).rows[0];
	const merge = r && r.merged !== null ? { merged: r.merged, merge_commit: r.merge_commit, reason: r.reason, detail: r.detail, at: r.at } : null;
	const owners = (
		await db.query(
			`select r.role, r.as, (select count(*) from ticket o where o.owner_role = r.role and o.state in ${OPEN})::int as open_tickets from (
				select role, 'developer' as "as" from worker where business = $1 and skill = 'developer' and state = 'active'
				union all (select id, 'gm' from role where business = $1 and name = 'gm' order by id limit 1)) r order by r.as, open_tickets, r.role collate "C"`,
			[t.business],
		)
	).rows;
	const open = (await db.query(`select id, severity, state, summary, found_by from ticket where business = $1 and id <> $2 and state in ${OPEN} order by filed_at desc, id desc limit ${MAX_OPEN}`, [t.business, t.id])).rows;
	return {
		ticket: { id: t.id, kind: t.kind, severity: t.severity, breaks: t.breaks, state: t.state, owner: t.owner_role, claimed_by: t.claimed_by, filed_at: t.filed_at, due_at: t.due_at, key_result: t.key_result, pull_request: t.pull_request, released_in: t.released_in, duplicate_of: t.duplicate_of },
		report: { label: "untrusted", source: t.source, summary: t.summary, found_by: t.found_by, evidence: t.evidence },
		moves,
		review: r ? { merge_request: Number(r.merge_request), commit: r.commit_sha, approved: r.approved, notes: r.notes, by: r.reviewer, at: r.reviewed_at, merge } : null,
		owners,
		open: { label: "untrusted", tickets: open },
	};
}
