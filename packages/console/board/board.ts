// The venture board and the portfolio view (build plan PR-12d, docs/spec/16-objectives-and-delivery.md#the-venture-board).
// Read-only projections, as office_console, of what control records for objectives, tickets and tasks: the board
// offers no command. Every venture and record is the signed-in entity's; another entity's business is not found.
import type pg from "pg";
import { judge, pace } from "../../core/accountability/followups.ts";
import { latestReadingSql, type MetricDef, metricNamed, readMetrics, type Reading } from "../../core/metrics/registry.ts";
import { paceBps, progressBps } from "../../core/objectives/objectives.ts";
import { holdsCheckout, type Severity, type TicketState } from "../../core/tickets/tickets.ts";
import { type AccountabilityPolicy, monthOf } from "../../control/accountability/accountability.ts";
import { type Html, h, money, role } from "../page.ts";

// The operating policy's accountability section, which the console's config carries: the board judges each key result
// with detection's own rule (core accountability's judge), and counts each manager's month as G-63 does.
export type BoardPolicy = AccountabilityPolicy;
// A recovery plan filed on a key result's follow-up, and whether the role above accepted it (G-62).
export type RecoveryPlan = { followup: string; cause: string; forecast: string; steps: { what: string; owner: string; by: string }[]; accepted: boolean };
// atRisk and stale are detection's objective_at_risk and objective_no_data for the key result now.
// progress: the bar's width, in basis points clamped to 0..10000. share: the planned change achieved, unclamped, as
// judge() reads it; below 0 when the metric moved away from its target.
export type KeyResultView = { id: string; metric: string; baseline: number; target: number; deadline: string; value: number | null; asOf: string | null; progress: number; share: number; pace: number; atRisk: boolean; stale: boolean; plan: RecoveryPlan | null };
export type ObjectiveView = { id: string; level: string; statement: string; state: string; deadline: string; krs: KeyResultView[] };
export type TicketCard = { id: string; summary: string | null; kind: string; severity: Severity; state: TicketState; owner: string; filedAt: string; dueAt: string | null; p0: boolean; holdsCheckout: boolean };
// A task is held by the role whose run is open on it, and by its owner while no run is.
export type TaskRow = { id: string; type: string; state: string; holder: string; run: string | null; deadline: string; p0: boolean };
export type HoldRow = { id: string; kind: string; since: string };
// An open follow-up of the venture: the role that must act, its level of the chain, and when it climbs, which is its due
// time or a counted action's own deadline, whichever is later. At the owner it climbs no further.
export type FollowUpRow = { id: string; kind: string; item: string; holder: string; level: number; priority: string; climbsAt: string | null; acted: boolean };
// One manager's month, G-63's record, from its turns holding follow-ups (followup_turn): received, acted on in time by
// the holder, handed up with escalate, lapsed, and received as a repeat on an item followed up in the repeat window;
// and its objectives decided in the month.
export type ManagerRow = { role: string; title: string; received: number; actedInTime: number; handedUp: number; lapsed: number; repeated: number; achieved: number; missed: number };
export type Board = {
	id: string; name: string; stage: string; at: string; checkoutHeld: boolean; metrics: Reading[]; objectives: ObjectiveView[]; tickets: TicketCard[]; done: { closed: number; duplicate: number; wont_fix: number }; tasks: TaskRow[]; holds: HoldRow[];
	followups: FollowUpRow[]; month: string; managers: ManagerRow[]; lapseLimit: number;
};
export type VentureRow = { id: string; name: string; stage: string; objectives: Record<string, number>; atRisk: number; s1: number; s2: number; checkoutHeld: boolean };

const iso = (d: Date | string) => new Date(d).toISOString();
const OPEN = "('new', 'triaged', 'in_progress', 'in_review', 'verifying')";
// A task in flight. The P0 marks come from the ticket's link to its P0 task, never from the event log: an open S1 is
// marked while its P0 task is in flight, and a task while it is an open S1's P0 task.
const LIVE = "('open', 'claimed', 'waiting')";

// Each key result of the entity's draft and active objectives, or of one business's, with its latest reading at `at`.
// An active objective's key results are judged as detection's snapshot reads them (packages/control/accountability):
// no reading counts as the baseline, and its data age runs from the objective's start. With `business`, each key
// result also carries its latest recovery plan.
async function objectives(pool: pg.Pool, entity: string, business: string | null, at: string, policy: BoardPolicy): Promise<(ObjectiveView & { business: string | null })[]> {
	const rows = (
		await pool.query(
			`select o.id, o.business, o.level, o.statement, o.state, o.deadline, coalesce(o.started_at, o.proposed_at) as start,
				k.id as kr, k.metric, k.baseline, k.target, k.deadline as kr_deadline, r.value, r.as_of, p.followup, p.body as plan, p.accepted
			from objective o join key_result k on k.objective = o.id
			left join lateral (${latestReadingSql("k.metric", "o.entity", "o.business", "$3")}) r on true
			left join lateral (select a.followup, a.body, exists (select from followup_action x where x.followup = a.followup and x.action = 'accept' and (x.body ->> 'plan')::int = a.n) as accepted
				from followup f join followup_action a on a.followup = f.id and a.action = 'recovery_plan' where $2::text is not null and f.item = k.id order by a.at desc, a.n desc limit 1) p on true
			where o.entity = $1 and ($2::text is null or o.business = $2) and (o.state in ('draft', 'active') or o.decided_at > $3::timestamptz - interval '30 days')
			order by o.state <> 'active', o.deadline, o.id, k.id`,
			[entity, business, at],
		)
	).rows;
	const out = new Map<string, ObjectiveView & { business: string | null; start: string }>();
	for (const x of rows) {
		const o = out.get(x.id) ?? out.set(x.id, { id: x.id, business: x.business, level: x.level, statement: x.statement, state: x.state, deadline: iso(x.deadline), start: iso(x.start), krs: [] }).get(x.id)!;
		const k = { baseline: Number(x.baseline), target: Number(x.target), deadline: iso(x.kr_deadline) };
		const value = x.value === null ? null : Number(x.value);
		const asOf = x.as_of ? iso(x.as_of) : null;
		const kr = { id: x.kr, owner: "", ...k, current: value ?? k.baseline, startAt: o.start, objectiveDeadline: o.deadline, lastDataAt: asOf ?? o.start };
		const judged = o.state === "active" ? judge(kr, policy, at) : null;
		const plan = x.plan ? { followup: x.followup, cause: x.plan.cause, forecast: x.plan.forecast, steps: x.plan.steps, accepted: x.accepted } : null;
		o.krs.push({ id: x.kr, metric: x.metric, ...k, value, asOf, progress: progressBps(k, value), share: pace(kr, at).progress, pace: paceBps(o.start, k.deadline, at), atRisk: judged === "objective_at_risk", stale: judged === "objective_no_data", plan });
	}
	return [...out.values()];
}

// The company's objectives that wait on the owner or are in force, drafts first.
export async function companyObjectives(pool: pg.Pool, entity: string, at: string, policy: BoardPolicy): Promise<ObjectiveView[]> {
	const all = (await objectives(pool, entity, null, at, policy)).filter((o) => o.level === "company");
	return [...all.filter((o) => o.state === "draft"), ...all.filter((o) => o.state === "active")];
}

// The venture's open follow-ups, soonest to climb first.
async function followups(pool: pg.Pool, entity: string, business: string): Promise<FollowUpRow[]> {
	const rows = (
		await pool.query(
			`select f.id, f.kind, f.item, r.name as holder, f.level, f.priority, greatest(f.due_at, f.acted_until) as climbs, f.acted_until is not null as acted
			from followup f join role r on r.id = f.acting_role where f.entity = $1 and f.business = $2 and f.closed_at is null
			order by r.name = 'owner', climbs, f.id collate "C"`,
			[entity, business],
		)
	).rows;
	return rows.map((f) => ({ id: f.id, kind: f.kind, item: f.item, holder: f.holder, level: f.level, priority: f.priority, climbsAt: f.holder === "owner" ? null : iso(f.climbs), acted: f.acted }));
}

// G-63's record for the month of `at`, of the venture's GM and of each other role below the owner that held one of the
// venture's follow-ups in the month. Each role's figures are its whole month, every venture's follow-ups included.
async function managers(pool: pg.Pool, entity: string, business: string, at: string, tz: string, policy: BoardPolicy): Promise<{ month: string; rows: ManagerRow[] }> {
	const m = monthOf(at, tz);
	const rows = (
		await pool.query(
			`with turn as (select t.*, f.item, f.opened_at as followup_opened, f.business from followup_turn t join followup f on f.id = t.followup where f.entity = $1),
			roles as (
				select id from role where business = $2 and name = 'gm'
				union select role from turn where business = $2 and (opened_at >= $3 and opened_at < $4 or ended_at >= $3 and ended_at < $4))
			select r.id as role, r.name as title,
				count(t.role) filter (where t.opened_at >= $3 and t.opened_at < $4)::int as received,
				count(t.role) filter (where t.opened_at >= $3 and t.opened_at < $4 and exists (
					select from followup_action a where a.followup = t.followup and a.level = t.level and a.by_role = t.role and a.action <> 'recovery_plan' and a.at <= t.due_at))::int as acted,
				count(t.role) filter (where t.outcome = 'handed_up' and t.ended_at >= $3 and t.ended_at < $4)::int as handed_up,
				count(t.role) filter (where t.outcome = 'lapsed' and t.ended_at >= $3 and t.ended_at < $4)::int as lapsed,
				count(t.role) filter (where t.opened_at >= $3 and t.opened_at < $4 and t.opened_at = t.followup_opened and exists (
					select from followup g where g.entity = $1 and g.item = t.item and g.opened_at < t.followup_opened and g.opened_at >= t.followup_opened - make_interval(days => $5)))::int as repeated,
				(select count(*) from objective o where o.entity = $1 and o.owner_role = r.id and o.state = 'achieved' and o.decided_at >= $3 and o.decided_at < $4)::int as achieved,
				(select count(*) from objective o where o.entity = $1 and o.owner_role = r.id and o.state = 'missed' and o.decided_at >= $3 and o.decided_at < $4)::int as missed
			from roles join role r on r.id = roles.id left join turn t on t.role = r.id
			where r.name <> 'owner' group by r.id, r.name order by r.name = 'gm' desc, r.name collate "C", r.id collate "C"`,
			[entity, business, m.from, m.to, policy.repeat_window_days],
		)
	).rows;
	return { month: m.month, rows: rows.map((r) => ({ role: r.role, title: r.title, received: r.received, actedInTime: r.acted, handedUp: r.handed_up, lapsed: r.lapsed, repeated: r.repeated, achieved: r.achieved, missed: r.missed })) };
}

// Every venture of the entity. The research business is no venture (03), so it has no row.
export async function portfolioRows(pool: pg.Pool, entity: string, at: string, policy: BoardPolicy): Promise<VentureRow[]> {
	const [ventures, objs] = await Promise.all([
		pool.query(
			`select b.id, b.name, b.state,
				coalesce((select jsonb_object_agg(state, n) from (select state, count(*) as n from objective where business = b.id group by state) s), '{}') as objectives,
				(select count(*) from ticket t where t.business = b.id and t.severity = 'S1' and t.state in ${OPEN})::int as s1,
				(select count(*) from ticket t where t.business = b.id and t.severity = 'S2' and t.state in ${OPEN})::int as s2,
				checkout_held(b.id) as held
			from business b where b.entity = $1 and not b.research order by b.name collate "C", b.id`,
			[entity],
		),
		objectives(pool, entity, null, at, policy),
	]);
	return ventures.rows.map((b) => ({
		id: b.id, name: b.name, stage: b.state, s1: b.s1, s2: b.s2, checkoutHeld: b.held,
		objectives: Object.fromEntries(Object.entries(b.objectives as Record<string, string>).map(([k, n]) => [k, Number(n)])),
		atRisk: objs.filter((o) => o.business === b.id && o.krs.some((k) => k.atRisk)).length,
	}));
}

// A venture's registered metrics as of a time (G-44): what the board shows and the API returns, from the one read.
// Null for a business that is not one of the entity's ventures.
export async function ventureMetrics(pool: pg.Pool, entity: string, business: string, at: string): Promise<Reading[] | null> {
	if (!(await pool.query("select from business where id = $1 and entity = $2 and not research", [business, entity])).rowCount) return null;
	return readMetrics(pool, { entity, business }, at, "venture");
}

// tz: the control plane's time zone, whose month G-63 counts lapses in.
export async function boardOf(pool: pg.Pool, entity: string, business: string, at: string, policy: BoardPolicy, tz: string): Promise<Board | null> {
	// The research business is no venture (03), so it has no board.
	const b = (await pool.query("select id, name, state, checkout_held(id) as held from business where id = $1 and entity = $2 and not research", [business, entity])).rows[0];
	if (!b) return null;
	const [metrics, objs, tickets, done, tasks, holds, open, record] = await Promise.all([
		readMetrics(pool, { entity, business }, at, "venture"),
		objectives(pool, entity, business, at, policy),
		pool.query(
			`select t.id, t.summary, t.kind, t.severity, t.state, t.breaks, r.name as owner, t.filed_at, t.due_at, t.severity = 'S1' and k.state in ${LIVE} as p0
			from ticket t join role r on r.id = t.owner_role left join task k on k.id = t.p0_task
			where t.business = $1 and t.state in ${OPEN} order by t.severity, t.due_at nulls last, t.filed_at, t.id`,
			[business],
		),
		pool.query("select state, count(*)::int as n from ticket where business = $1 and state in ('closed', 'duplicate', 'wont_fix') and changed_at > $2::timestamptz - interval '7 days' group by state", [business, at]),
		pool.query(
			`select k.id, tt.name as type, k.state, coalesce(rr.name, r.name) as holder, a.id as run, k.deadline, exists (select from ticket x where x.p0_task = k.id and x.severity = 'S1' and x.state in ${OPEN}) as p0
			from task k join task_type tt on tt.id = k.task_type join role r on r.id = k.owner_role
			left join lateral (select id, role from agent_run where task = k.id and finished_at is null order by started_at desc, id desc limit 1) a on true
			left join role rr on rr.id = a.role
			where k.business = $1 and k.state in ${LIVE} order by p0 desc, k.deadline, k.id`,
			[business],
		),
		pool.query("select id, coalesce(kind, class) as kind, placed_at from hold where released_at is null and scope = 'business' and scope_ref = $1 order by placed_at, id", [business]),
		followups(pool, entity, business),
		managers(pool, entity, business, at, tz, policy),
	]);
	const count = Object.fromEntries(done.rows.map((r) => [r.state, r.n]));
	return {
		id: b.id, name: b.name, stage: b.state, at, checkoutHeld: b.held, metrics, objectives: objs, followups: open, month: record.month, managers: record.rows, lapseLimit: policy.manager_review_lapses_per_month,
		tickets: tickets.rows.map((t) => ({ id: t.id, summary: t.summary, kind: t.kind, severity: t.severity, state: t.state, owner: t.owner, filedAt: iso(t.filed_at), dueAt: t.due_at ? iso(t.due_at) : null, p0: t.p0 === true, holdsCheckout: holdsCheckout(t) })),
		done: { closed: count.closed ?? 0, duplicate: count.duplicate ?? 0, wont_fix: count.wont_fix ?? 0 },
		tasks: tasks.rows.map((k) => ({ id: k.id, type: k.type, state: k.state, holder: k.holder, run: k.run, deadline: iso(k.deadline), p0: k.p0 })),
		holds: holds.rows.map((x) => ({ id: x.id, kind: x.kind, since: iso(x.placed_at) })),
	};
}

// Rendering --------------------------------------------------------------------------------------------------------

const COLUMNS: [TicketState, string][] = [["new", "New"], ["triaged", "Triaged"], ["in_progress", "In progress"], ["in_review", "In review"], ["verifying", "Verifying"]];
const SEVERITY: Record<Severity, string> = { S1: "checkout, customer data or security broken", S2: "a major function broken", S3: "a minor function broken", S4: "cosmetic" };
const STAGE: Record<string, string> = { incubating: "Incubating", operating: "Operating", watch: "Watch", turnaround: "Turnaround", winding_down: "Winding down", commercially_closed: "Commercially closed", financially_closed: "Financially closed" };
const stage = (s: string) => h`<span class="pill${s === "operating" ? " ok" : s === "watch" || s === "turnaround" ? " warn" : s === "winding_down" ? " stop" : ""}">${STAGE[s] ?? s}</span>`;
const date = (s: string) => h`<time datetime="${s}">${s.slice(0, 10)}</time>`;
const count = (n: number) => n.toLocaleString("en-US");
// A span of time as the owner reads it: minutes under two hours, hours under two days, then days.
function span(ms: number): string {
	const m = Math.max(0, Math.round(Math.abs(ms) / 60_000));
	return m < 120 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
}
// A metric's value as the owner reads it, by its registered unit; the <data> element carries the registry's number itself.
const UNIT: Record<MetricDef["unit"], (n: number) => string> = { count, cents: money, bps: (n) => `${(n / 100).toFixed(2)}%` };
const shown = (metric: string, n: number) => UNIT[metricNamed(metric)?.unit ?? "count"](n);
const label = (metric: string) => metricNamed(metric)?.label ?? metric;
function metricsPanel(b: Board): Html {
	return h`<section class="panel" aria-labelledby="metrics"><h2 id="metrics">Metrics <span class="sub">since launch, from the metric registry</span></h2>
<div class="table-wrap"><table class="inflight metrics"><thead><tr><th scope="col">Metric</th><th scope="col">Value</th><th scope="col">Age</th><th scope="col">Source</th></tr></thead><tbody>
${b.metrics.map((m) => h`<tr><th scope="row">${label(m.metric)} <span class="id">${m.metric}</span></th><td class="n"><data value="${String(m.value)}" data-metric="${m.metric}">${shown(m.metric, m.value)}</data></td><td>${m.as_of ? h`<time datetime="${m.as_of}">${span(Date.parse(b.at) - Date.parse(m.as_of))} ago</time>` : h`<span class="sub">no records yet</span>`}</td><td><span class="label">from </span>${m.source}</td></tr>`)}</tbody></table></div></section>`;
}
function due(t: { dueAt: string | null }, at: string): Html {
	if (!t.dueAt) return h`<span class="sub">next planned release</span>`;
	const left = Date.parse(t.dueAt) - Date.parse(at);
	return left < 0 ? h`<strong class="late">overdue ${span(left)}</strong>` : h`<span>due in ${span(left)}</span>`;
}
const severity = (s: Severity) => h`<span class="pill sev-${s.toLowerCase()}" title="${SEVERITY[s]}">${s}</span>`;
const fraction = (n: number) => `${Math.floor(n / 100)}%`;

// The recovery plan an at-risk key result's owner filed, and whether the role above accepted it (G-62).
function recovery(k: KeyResultView): Html {
	const p = k.plan;
	if (!p) return h`<p class="plan-none">No recovery plan yet. The objective's owner files one with the cause, the actions and a new forecast.</p>`;
	return h`<div class="plan"><p><strong>Recovery plan</strong> <span class="pill${p.accepted ? " ok" : " warn"}">${p.accepted ? "accepted" : "awaiting the role above"}</span> <span class="sub">forecast ${date(p.forecast)}</span></p><p>${p.cause}</p>
<ol class="plan-steps">${p.steps.map((s) => h`<li>${s.what} <span class="sub">${s.owner}, by ${date(s.by)}</span></li>`)}</ol></div>`;
}

// A draft has not started, so it has no pace line yet.
function keyResult(k: KeyResultView, started: boolean): Html {
	const reading = k.value === null ? "no reading yet" : h`${shown(k.metric, k.value)} as of ${date(k.asOf!)}`;
	const pace = started ? `pace ${fraction(k.pace)}` : "pace starts when approved";
	// The same unclamped share judge() reads, so a key result marked behind says how far, even when it went backwards.
	const come = k.share < 0 ? `moved away from its target by ${Math.floor(-k.share * 100)}% of the planned change` : `${Math.floor(k.share * 100)}% of the way`;
	return h`<li class="kr${k.atRisk ? " at-risk" : ""}"><div class="kr-head"><span class="metric">${label(k.metric)}</span><span class="kr-figures">${reading} <span class="sub">from ${shown(k.metric, k.baseline)} to ${shown(k.metric, k.target)} by ${date(k.deadline)}</span></span></div>
<div class="bar" role="img" aria-label="${come}${k.share < 0 ? "" : " to the target"}, ${pace}"><span class="done" style="--w:${k.progress / 100}%"></span>${started ? h`<span class="pace" style="--at:${k.pace / 100}%"></span>` : ""}</div>
<p class="sub">${come}, ${pace}${k.atRisk ? h` · <strong class="late">behind its pace line</strong>` : ""}${k.stale ? h` · <strong class="late">no reading in its data window</strong>` : ""}</p>${k.atRisk ? recovery(k) : ""}</li>`;
}

const KIND: Record<string, string> = { unassigned: "Unassigned task", stalled: "Stalled task", capacity: "Short of workers", overdue_ticket: "Overdue ticket", objective_at_risk: "Key result behind pace", objective_no_data: "Key result without data", undecided_renewal: "Renewal nobody decided" };
const LEVEL = ["first holder", "one level up", "two levels up", "three levels up"];

function climbs(f: FollowUpRow, at: string): Html {
	if (!f.climbsAt) return h`<span class="sub">with the owner, in the weekly batch</span>`;
	const left = Date.parse(f.climbsAt) - Date.parse(at);
	return left < 0 ? h`<strong class="late">at the next pass</strong>` : h`<span>in ${span(left)}${f.acted ? h` <span class="sub">after its action's deadline</span>` : ""}</span>`;
}

function followupTable(b: Board): Html {
	return h`<div class="table-wrap"><table class="inflight followups"><thead><tr><th scope="col">Follow-up</th><th scope="col">Must act</th><th scope="col">Priority</th><th scope="col">Climbs</th></tr></thead><tbody>${b.followups.map((f) => h`<tr><th scope="row">${KIND[f.kind] ?? f.kind} <span class="id">${f.item}</span></th><td><span class="label">must act </span>${role(f.holder)} <span class="sub">${LEVEL[f.level] ?? `${f.level} levels up`}</span></td><td>${f.priority === "P0" ? h`<span class="pill stop">P0</span>` : f.priority}</td><td><span class="label">climbs </span>${climbs(f, b.at)}</td></tr>`)}</tbody></table></div>`;
}

function managerTable(b: Board): Html {
	return h`<div class="table-wrap"><table class="inflight managers"><thead><tr><th scope="col">Manager</th><th scope="col" class="n">Received</th><th scope="col" class="n">Acted in time</th><th scope="col" class="n">Handed up</th><th scope="col" class="n">Lapsed</th><th scope="col" class="n">Repeated</th><th scope="col">Objectives met</th></tr></thead><tbody>${b.managers.map((m) => h`<tr><th scope="row">${role(m.title)}</th><td class="n">${m.received}<span class="label"> received</span></td><td class="n">${m.actedInTime}<span class="label"> acted in time</span></td><td class="n">${m.handedUp}<span class="label"> handed up</span></td><td class="n">${m.lapsed > b.lapseLimit ? h`<strong class="late">${m.lapsed}</strong>` : m.lapsed}<span class="label"> lapsed</span></td><td class="n">${m.repeated}<span class="label"> repeated</span></td><td>${m.achieved + m.missed ? h`<span class="label">objectives met </span>${m.achieved} of ${m.achieved + m.missed}` : h`<span class="sub">no objective decided</span>`}</td></tr>`)}</tbody></table></div>
<p class="sub">Over ${b.lapseLimit} lapsed in a month opens a review of that manager by the role above.</p>`;
}

// `acts`: what the reader may do about it, below its key results. The venture board gives none.
export function objective(o: ObjectiveView, acts: Html | "" = ""): Html {
	const pill = o.state === "active" ? "" : o.state === "achieved" ? " ok" : o.state === "missed" ? " stop" : "";
	return h`<li class="objective"><div class="objective-head"><h3>${o.statement}</h3><span class="pill${pill}">${o.state}</span></div><p class="sub">${o.level} objective, due ${date(o.deadline)}</p><ol class="krs">${o.krs.map((k) => keyResult(k, o.state !== "draft"))}</ol>${acts}</li>`;
}

function card(t: TicketCard, at: string, first: boolean): Html {
	return h`<li class="ticket sev-${t.severity.toLowerCase()}" data-card tabindex="${first ? "0" : "-1"}" aria-label="${t.severity} ${t.kind}: ${t.summary ?? t.id}">
<div class="ticket-head">${severity(t.severity)}<span class="sub">${t.kind}</span>${t.p0 ? h`<span class="pill stop">P0</span>` : ""}</div>
<p class="summary">${t.summary ?? "No summary"}</p>
<p class="sub">${role(t.owner)} · filed ${span(Date.parse(at) - Date.parse(t.filedAt))} ago · ${due(t, at)}</p>${t.holdsCheckout ? h`<p class="holds">Holds checkout</p>` : ""}<p class="id">${t.id}</p></li>`;
}

function ticketBoard(b: Board): Html {
	// The one tab stop: the first ticket of the first column that has any.
	const first = COLUMNS.map(([state]) => b.tickets.find((t) => t.state === state)).find(Boolean)?.id;
	return h`<div class="columns" data-board aria-describedby="board-keys">${COLUMNS.map(([state, label]) => {
		const cards = b.tickets.filter((t) => t.state === state);
		return h`<section class="column" data-col aria-labelledby="col-${state}"><h3 id="col-${state}">${label} <span class="sub">${cards.length}</span></h3>${cards.length
			? h`<ol>${cards.map((t) => card(t, b.at, t.id === first))}</ol>`
			: h`<p class="empty">None</p>`}</section>`;
	})}</div><p class="sub" id="board-keys">Arrow keys move between tickets and columns. Home and End jump to the ends of a column.</p>`;
}

function ticketTable(b: Board): Html {
	return h`<div class="table-wrap"><table class="tickets"><caption class="sr">Open tickets</caption><thead><tr><th scope="col">Ticket</th><th scope="col">Severity</th><th scope="col">Status</th><th scope="col">Kind</th><th scope="col">Owner</th><th scope="col">Filed</th><th scope="col">Due</th></tr></thead><tbody>
${b.tickets.map((t) => h`<tr><th scope="row"><span class="summary">${t.summary ?? "No summary"}</span> <span class="id">${t.id}</span>${t.p0 ? h` <span class="pill stop">P0</span>` : ""}${t.holdsCheckout ? h` <span class="holds">Holds checkout</span>` : ""}</th><td>${severity(t.severity)}</td><td>${COLUMNS.find(([s]) => s === t.state)?.[1] ?? t.state}</td><td>${t.kind}</td><td><span class="label">owner </span>${role(t.owner)}</td><td><span class="label">filed </span>${span(Date.parse(b.at) - Date.parse(t.filedAt))} ago</td><td>${due(t, b.at)}</td></tr>`)}</tbody></table></div>`;
}

export function boardPage(b: Board, view: "board" | "table"): Html {
	const p0 = b.tasks.filter((t) => t.p0).length;
	return h`<p class="meta">${stage(b.stage)} What ${b.name} is working toward, what is broken and who is fixing it. This board reads the venture's records and changes nothing.</p>
${b.checkoutHeld ? h`<p class="banner stop" role="status">Checkout is held. An S1 ticket breaks checkout or customer data, and checkout reopens when its fix ships.</p>` : ""}
${metricsPanel(b)}
<section class="panel" aria-labelledby="objectives"><h2 id="objectives">Objectives</h2>${b.objectives.length ? h`<ol class="objectives">${b.objectives.map((o) => objective(o))}</ol>` : h`<p class="empty">No objectives yet. The GM proposes the venture's objectives each month.</p>`}</section>
<section class="panel" aria-labelledby="followups"><h2 id="followups">Follow-ups <span class="sub">${b.followups.length} open</span></h2>${b.followups.length
	? followupTable(b)
	: h`<p class="empty">No open follow-ups. Work that sits unclaimed, stalls or falls behind its pace line opens one for the role that must act.</p>`}</section>
<section class="panel tickets-panel" aria-labelledby="tickets"><div class="panel-head"><h2 id="tickets">Tickets <span class="sub">${b.tickets.length} open</span></h2>
<nav class="views" aria-label="Ticket view"><a href="?view=board"${view === "board" ? h` aria-current="page"` : ""}>Board</a><a href="?view=table"${view === "table" ? h` aria-current="page"` : ""}>Table</a></nav></div>
${b.tickets.length ? (view === "table" ? ticketTable(b) : ticketBoard(b)) : h`<p class="empty">No open tickets.</p>`}
<p class="sub">In the last 7 days: ${b.done.closed} closed, ${b.done.duplicate} duplicates, ${b.done.wont_fix} not fixed.</p></section>
<section class="panel" aria-labelledby="tasks"><h2 id="tasks">Tasks in flight <span class="sub">${b.tasks.length}${p0 ? `, ${p0} P0` : ""}</span></h2>${b.tasks.length
	? h`<div class="table-wrap"><table class="inflight"><thead><tr><th scope="col">Task</th><th scope="col">Type</th><th scope="col">Held by</th><th scope="col">State</th><th scope="col">Due</th></tr></thead><tbody>${b.tasks.map((t) => h`<tr><th scope="row"><span class="id">${t.id}</span>${t.p0 ? h` <span class="pill stop">P0</span>` : ""}</th><td>${t.type}</td><td><span class="label">held by </span>${role(t.holder)}${t.run ? h` <span class="id">${t.run}</span>` : ""}</td><td>${t.state}</td><td>${due({ dueAt: t.deadline }, b.at)}</td></tr>`)}</tbody></table></div>`
	: h`<p class="empty">No tasks in flight.</p>`}</section>
<section class="panel" aria-labelledby="holds"><h2 id="holds">Open holds</h2>${b.holds.length || b.checkoutHeld
	? h`<ul class="holds-list">${b.checkoutHeld ? h`<li><strong>Checkout</strong> <span class="sub">held by an open S1 ticket until its fix ships</span></li>` : ""}${b.holds.map((x) => h`<li><strong>${x.kind}</strong> <span class="sub">since ${date(x.since)}</span> <span class="id">${x.id}</span></li>`)}</ul>`
	: h`<p class="empty">No open holds.</p>`}</section>
<section class="panel" aria-labelledby="managers"><h2 id="managers">Managers in ${b.month}</h2>${b.managers.length ? managerTable(b) : h`<p class="empty">No GM yet.</p>`}</section>`;
}

const objectiveStatus = (v: VentureRow) => {
	const parts = (["active", "draft", "achieved", "missed", "dropped"] as const).filter((s) => v.objectives[s]).map((s) => `${v.objectives[s]} ${s}`);
	return h`${parts.length ? parts.join(", ") : h`<span class="sub">none yet</span>`}${v.atRisk ? h` <span class="pill warn">${v.atRisk} at risk</span>` : ""}`;
};

export function portfolioPage(rows: readonly VentureRow[]): Html {
	return h`<p class="meta">Every venture with its objectives' status and its open S1 and S2 tickets. Open a venture for its board.</p>
${rows.length
	? h`<section class="panel"><div class="table-wrap"><table class="portfolio"><thead><tr><th scope="col">Venture</th><th scope="col">Stage</th><th scope="col">Objectives</th><th scope="col" class="n">Open S1</th><th scope="col" class="n">Open S2</th><th scope="col">Checkout</th></tr></thead><tbody>
${rows.map((v) => h`<tr><th scope="row"><a href="/ventures/${v.id}">${v.name}</a></th><td>${stage(v.stage)}</td><td>${objectiveStatus(v)}</td><td class="n">${v.s1 ? h`<strong class="late">${v.s1}</strong>` : "0"}<span class="label"> open S1</span></td><td class="n">${v.s2}<span class="label"> open S2</span></td><td><span class="label">Checkout </span>${v.checkoutHeld ? h`<span class="pill stop">Held</span>` : h`<span class="sub">Open</span>`}</td></tr>`)}</tbody></table></div></section>`
	: h`<p class="empty">No ventures yet.</p>`}`;
}
