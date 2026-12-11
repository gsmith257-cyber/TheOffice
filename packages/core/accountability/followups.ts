// The accountability chain (docs/spec/14-operating-loop.md#accountability, gate G-61): which work is not getting done,
// who must act on it, and who acts when they do not. The port of the reference model spec/loop/followups.ts: every
// case in spec/loop/check.ts runs against this file (followups.test.ts), so a rule changes in both or in neither.
// Pure: control's snapshot (packages/control/accountability) supplies the rows and the clock.

export type Priority = "P0" | "P1" | "P2" | "P3";
export type Kind = "unassigned" | "stalled" | "overdue_ticket" | "objective_at_risk" | "objective_no_data" | "capacity" | "undecided_renewal";

// The record each kind's item is, which a follow-up names as its `source`. A new source of follow-ups adds its kind
// here with its record, its rule to `detect`, and its rows to control's snapshot, as PR-12g's undecided renewal did;
// opening, escalating and closing treat every kind alike.
export const SOURCES = {
	unassigned: "task",
	stalled: "task",
	capacity: "business",
	overdue_ticket: "ticket",
	objective_at_risk: "key_result",
	objective_no_data: "key_result",
	undecided_renewal: "subscription",
} as const satisfies Record<Kind, string>;
export type Source = (typeof SOURCES)[Kind];

export interface Org {
	gmOf: Record<string, string>; // business -> GM role
	directorOf: Record<string, string | null>; // business -> director role, or null while no director exists
	deptLead: Record<string, string>; // department -> lead role
	ceo: string;
	owner: string;
}

export interface Task {
	id: string;
	// The company's own work, outside every business and department, is the CEO's.
	scope: { business: string } | { department: string } | { company: true };
	priority: Priority;
	state: "open" | "claimed" | "waiting" | "done" | "failed" | "cancelled";
	createdAt: string;
	deadline: string;
	lastProgressAt: string | null;
	leaseMinutes: number;
}

export interface Ticket {
	id: string;
	business: string;
	state: "new" | "triaged" | "in_progress" | "in_review" | "verifying" | "closed" | "wont_fix" | "duplicate";
	dueAt: string;
}

export interface KeyResult {
	id: string;
	owner: string; // the role that owns the objective
	baseline: number;
	target: number;
	current: number;
	startAt: string; // the objective's start
	deadline: string;
	objectiveDeadline: string;
	lastDataAt: string;
}

// A subscription's latest renewal decision (docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses): by its
// accountable role, or by the notice deadline, which applies on_no_decision when nobody decided. A later cancellation
// is a decision too. above: the role above the subscription's accountable role, which control reads from staffing's
// supervisorOf, as it reads each GM's director.
export interface Renewal {
	id: string;
	above: string;
	by: "role" | "deadline";
	decision: "renew" | "cancel";
}

export interface FollowUp {
	id: string;
	kind: Kind;
	item: string;
	accountable: string;
	level: number; // 0 for the first accountable role, one more for each escalation
	openedAt: string;
	dueAt: string;
	acted: boolean; // a typed action was recorded
}

export interface Policy {
	unclaimed_minutes: Record<Priority, number>;
	stalled_lease_multiple: number;
	kr_grace_bps: number; // no at-risk call before this share of the objective's time has passed
	kr_pace_tolerance_bps: number; // how far behind its pace line a key result may fall
	kr_data_max_age_days: number;
	capacity_unclaimed_tasks: number;
	followup_due_hours: Record<Priority, number>;
	repeat_window_days: number;
	repeat_limit: number; // follow-ups on the same item inside the window before the next one opens a level up
}

export const hours = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 3_600_000;
export const addHours = (at: string, h: number) => new Date(Date.parse(at) + h * 3_600_000).toISOString();
const OPEN_TICKET = new Set(["new", "triaged", "in_progress", "in_review", "verifying"]);

// The role accountable for a scope's work. Control's org names a role for every business and department it loads.
export function accountableFor(scope: Task["scope"], org: Org): string {
	return ("business" in scope ? org.gmOf[scope.business] : "department" in scope ? org.deptLead[scope.department] : org.ceo) as string;
}

// The role above. A missing director collapses to the CEO, and the CEO answers to the owner.
export function above(role: string, org: Org): string {
	if (role === org.owner) return org.owner;
	if (role === org.ceo) return org.owner;
	const biz = Object.keys(org.gmOf).find((b) => org.gmOf[b] === role);
	if (biz !== undefined) return org.directorOf[biz] ?? org.ceo;
	return org.ceo; // directors and department leads
}

export function climb(role: string, levels: number, org: Org): string {
	let r = role;
	for (let i = 0; i < levels; i++) r = above(r, org);
	return r;
}

// The share of the time from `from` to `to` that has passed by `now`. A span that ended before it began has passed whole.
const share = (from: string, to: string, now: string) => (hours(from, to) <= 0 ? 1 : Math.min(1, Math.max(0, hours(from, now) / hours(from, to))));

// Fraction of the planned change achieved, and fraction of time elapsed. Works for targets above or below the baseline.
// Progress is not clamped: a metric that moved away from its target is further behind its pace line.
export function pace(kr: KeyResult, now: string): { progress: number; elapsed: number } {
	const planned = kr.target - kr.baseline;
	const progress = planned === 0 ? 1 : (kr.current - kr.baseline) / planned;
	return { progress, elapsed: share(kr.startAt, kr.deadline, now) };
}

// What a key result's numbers say now: no data for too long, behind its pace line once the grace share of its
// objective's time has passed, or neither. The venture board labels each key result with this, as detection does.
export function judge(kr: KeyResult, p: Policy, now: string): "objective_no_data" | "objective_at_risk" | null {
	if (hours(kr.lastDataAt, now) > p.kr_data_max_age_days * 24) return "objective_no_data";
	const { progress, elapsed } = pace(kr, now);
	return share(kr.startAt, kr.objectiveDeadline, now) * 10_000 >= p.kr_grace_bps && (elapsed - progress) * 10_000 > p.kr_pace_tolerance_bps ? "objective_at_risk" : null;
}

export interface Finding {
	kind: Kind;
	item: string;
	accountable: string;
	priority: Priority;
}

// Everything not getting done right now, with the role that must act on it.
export function detect(snap: { tasks: readonly Task[]; tickets: readonly Ticket[]; keyResults: readonly KeyResult[]; renewals: readonly Renewal[] }, org: Org, p: Policy, now: string): Finding[] {
	const out: Finding[] = [];
	const unclaimedByBusiness: Record<string, number> = {};
	for (const t of snap.tasks) {
		const who = accountableFor(t.scope, org);
		if (t.state === "open" && hours(t.createdAt, now) * 60 > p.unclaimed_minutes[t.priority]) {
			out.push({ kind: "unassigned", item: t.id, accountable: who, priority: t.priority });
			if ("business" in t.scope && (t.priority === "P1" || t.priority === "P2"))
				unclaimedByBusiness[t.scope.business] = (unclaimedByBusiness[t.scope.business] ?? 0) + 1;
		}
		const idle = t.lastProgressAt === null ? hours(t.createdAt, now) : hours(t.lastProgressAt, now);
		if (t.state === "claimed" && (idle * 60 > t.leaseMinutes * p.stalled_lease_multiple || now > t.deadline))
			out.push({ kind: "stalled", item: t.id, accountable: who, priority: t.priority });
	}
	for (const [business, n] of Object.entries(unclaimedByBusiness))
		if (n >= p.capacity_unclaimed_tasks) out.push({ kind: "capacity", item: business, accountable: org.gmOf[business] as string, priority: "P1" });
	for (const k of snap.tickets)
		if (OPEN_TICKET.has(k.state) && now > k.dueAt) out.push({ kind: "overdue_ticket", item: k.id, accountable: org.gmOf[k.business] as string, priority: "P1" });
	for (const kr of snap.keyResults) {
		const kind = judge(kr, p, now);
		if (kind) out.push({ kind, item: kr.id, accountable: kr.owner, priority: "P2" });
	}
	// A renewal the notice deadline renewed is the role above's until a role decides on it. A default cancellation stands.
	for (const r of snap.renewals)
		if (r.by === "deadline" && r.decision === "renew") out.push({ kind: "undecided_renewal", item: r.id, accountable: r.above, priority: "P2" });
	return out;
}

// Open a follow-up for a finding. Repeated stalls on the same item start one level higher.
export function open(f: Finding, history: readonly Pick<FollowUp, "item" | "openedAt">[], org: Org, p: Policy, now: string, id: string): FollowUp {
	const recent = history.filter((h) => h.item === f.item && hours(h.openedAt, now) <= p.repeat_window_days * 24).length;
	const level = recent >= p.repeat_limit ? 1 : 0;
	return { id, kind: f.kind, item: f.item, accountable: climb(f.accountable, level, org), level, openedAt: now, dueAt: addHours(now, p.followup_due_hours[f.priority]), acted: false };
}

// A follow-up past its due time with no recorded action moves to the role above, with a fresh due time.
// At the owner it stops climbing and becomes an owner exception.
export function escalate(fu: FollowUp, org: Org, p: Policy, now: string, priority: Priority): FollowUp | "owner_exception" | null {
	if (fu.acted || now <= fu.dueAt) return null;
	if (fu.accountable === org.owner) return "owner_exception";
	const next = above(fu.accountable, org);
	return { ...fu, accountable: next, level: fu.level + 1, openedAt: now, dueAt: addHours(now, p.followup_due_hours[priority]) };
}
