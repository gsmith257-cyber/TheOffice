// control's side of accountability (build plan PR-12f, docs/spec/14-operating-loop.md#accountability, gates G-61 to
// G-63), as office_control. Each watchdog pass reads one snapshot in its own transaction and runs detection on it
// (`pass`); a follow-up's holder records typed actions (`act`). The rules are in packages/core/accountability; this file
// loads their input and writes what they decide, each change with its followup.* event. Migration 0030's triggers
// refuse what a caller that skips this module could do, and move a task's owner or deadline for assign and extend.
import type pg from "pg";
import { type Action, checkAction, type Held, type PassStep, parseAction, reviews, step } from "../../core/accountability/actions.ts";
import { addHours, detect, type FollowUp, type KeyResult, type Org, type Policy, type Priority, type Renewal, type Task, type Ticket } from "../../core/accountability/followups.ts";
import { newId } from "../../core/ids.ts";
import { DEPARTMENTS, type Department, LEADS } from "../../core/staffing/staffing.ts";
import { dayOf, zoned } from "../loop/cycles.ts";
import { supervisorOf, type taskControl } from "../tasks/tasks.ts";

export type AccountabilityPolicy = Policy & { manager_review_lapses_per_month: number };
// The entity's company roles: a role over no business has no entity of record, so the deployment names the entity's
// CEO, its owner and each department's lead. A department with no lead is the CEO's.
export type CompanyRoles = { ceo: string; owner: string; leads: Partial<Record<Department, string>> };
// tz: the control plane's time zone, whose month G-63 counts lapses in. open_tasks_per_role: the operating policy's
// loop.wip cap, which `assign` checks the worker's room against. tasks: control's task registry, which opens the review.
export type AccountabilityConfig = { pool: pg.Pool; entity: string; roles: CompanyRoles; tz: string; policy: AccountabilityPolicy; open_tasks_per_role: number; tasks: Pick<ReturnType<typeof taskControl>, "open"> };
export type Refusal = { ok: false; reason: string; message: string };
type Q = pg.ClientBase | pg.Pool;

const refuse = (reason: string, message: string): Refusal => ({ ok: false, reason, message });
const iso = (d: Date | string) => new Date(d).toISOString();
// Progress on a task: its claim, its wait, and its runs starting and finishing (docs/spec/14-operating-loop.md#what-counts-as-not-getting-done).
const PROGRESS = ["task.claimed", "task.waiting", "agent_run.started", "agent_run.finished"];
const OPEN_TICKET = ["new", "triaged", "in_progress", "in_review", "verifying"];
// The task types of G-63's review, one per role that reviews a manager. The owner reviews the CEO in the batch.
const REVIEW_TYPE: Readonly<Record<string, string>> = { ceo: "ceo.review_manager", director: "director.review_manager" };
const REVIEW_DAYS = 7;
const DEPARTMENT_OF: Readonly<Record<string, string>> = Object.fromEntries(DEPARTMENTS.map((d) => [LEADS[d], d]));
// A subscription's latest renewal decision, as a query for its event's payload: by its role, or by the notice deadline
// with `by` null. A cancellation is final, so a cancelled subscription's last decision is its cancellation. All these
// events are on one chain, so seq orders them. Provisioning writes them and reads the same row to decide who may act.
export const LATEST_DECISION = (sub: string) => `select e.payload from event e where e.type = 'subscription.renewal_decided' and e.payload ->> 'subscription' = ${sub} order by e.seq desc limit 1`;

// The month of `at` in the control plane's time zone, as its first and next first instants.
export function monthOf(at: string, tz: string): { month: string; from: string; to: string } {
	const month = dayOf(Date.parse(at), tz).slice(0, 7);
	const [y, m] = month.split("-").map(Number) as [number, number];
	const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
	return { month, from: iso(new Date(zoned(`${month}-01`, "00:00", tz))), to: iso(new Date(zoned(`${next}-01`, "00:00", tz))) };
}

// The chain (docs/spec/14-operating-loop.md#the-chain) as role ids: each business's GM and the director whose staffing
// pool holds it (tasks.ts supervisorOf, C-1), each department's lead, the CEO and the owner. A business with no GM yet
// is the CEO's.
export async function orgOf(c: Q, entity: string, roles: CompanyRoles): Promise<Org> {
	const org: Org = { gmOf: {}, directorOf: {}, deptLead: {}, ceo: roles.ceo, owner: roles.owner };
	const rows = (await c.query(`select b.id, (select r.id from role r where r.business = b.id and r.name = 'gm' order by r.id collate "C" limit 1) as gm from business b where b.entity = $1 order by b.id collate "C"`, [entity])).rows;
	for (const { id, gm } of rows) {
		org.gmOf[id] = gm ?? roles.ceo;
		org.directorOf[id] = gm ? ((await supervisorOf(c, gm, id)).role ?? null) : null;
	}
	for (const d of DEPARTMENTS) org.deptLead[d] = roles.leads[d] ?? roles.ceo;
	return org;
}

// The open follow-ups, as core's Held: actedAtLevel when its holder recorded a counted action at its level by its due
// time, answered when any level did at any time, and held
// while its latest hire's request is still live and no worker that request hired has claimed a task.
async function openFollowUps(c: Q, entity: string): Promise<Held[]> {
	const rows = (
		await c.query(
			`select f.id, f.kind, f.item, f.source, f.acting_role, f.level, f.opened_at, f.due_at, f.priority, f.acted_until,
				exists (select from followup_action a where a.followup = f.id and a.level = f.level and a.action <> 'recovery_plan' and a.at <= f.due_at) as acted_at_level,
				exists (select from followup_action a where a.followup = f.id and a.action <> 'recovery_plan') as answered,
				exists (
					select from followup_action a join staffing_request s on s.id = a.body ->> 'request' left join action_request q on q.id = s.action_request
					where a.followup = f.id and a.action = 'hire' and a.n = (select max(n) from followup_action h where h.followup = f.id and h.action = 'hire')
						and coalesce(q.state, 'approved') not in ('rejected', 'expired', 'returned')
						and not exists (
							select from worker w join event e on e.entity = f.entity and e.type = 'task.claimed' and split_part(e.actor, '@', 1) = w.role
							where w.request = s.id and w.state = 'active'
						)
				) as held
			from followup f where f.entity = $1 and f.closed_at is null`,
			[entity],
		)
	).rows;
	return rows.map((r) => ({
		id: r.id, kind: r.kind, item: r.item, source: r.source, accountable: r.acting_role, level: r.level, openedAt: iso(r.opened_at), dueAt: iso(r.due_at), acted: false,
		priority: r.priority, actedUntil: r.acted_until ? iso(r.acted_until) : null, actedAtLevel: r.acted_at_level, answered: r.answered, held: r.held,
	}));
}

// Everything detection reads, from one snapshot. A task's age runs from its task.created event, so a task with none,
// such as the mail connector's, is left to the watchdog's own checks. A task with no priority class opened before
// PR-12b, and counts as P2, the registry's default class. Its lease is what its latest claim recorded, and a claim
// that recorded none is judged by its deadline alone.
async function snapshot(c: Q, entity: string, at: string, org: Org): Promise<{ tasks: Task[]; tickets: Ticket[]; keyResults: KeyResult[]; renewals: Renewal[]; business: Map<string, string | null> }> {
	const tasks = (
		await c.query(
			`select t.id, t.business, t.priority, t.state, t.deadline, r.name as owner, w.department, cr.at as created, pr.at as progress, cl.lease
			from task t join role r on r.id = t.owner_role left join business b on b.id = t.business left join worker w on w.role = t.owner_role
			join (select payload ->> 'task' as task, min(at) as at from event where entity = $1 and type = 'task.created' group by 1) cr on cr.task = t.id
			left join (select correlation as task, max(at) as at from event where entity = $1 and type = any($2) and correlation is not null group by 1) pr on pr.task = t.id
			left join (select distinct on (correlation) correlation as task, payload ->> 'lease_minutes' as lease from event where entity = $1 and type = 'task.claimed' and correlation is not null order by correlation, seq desc) cl on cl.task = t.id
			where t.state in ('open', 'claimed') and (b.entity = $1 or t.business is null)`,
			[entity, PROGRESS],
		)
	).rows.map((t): Task => {
		const department = t.business ? null : (DEPARTMENT_OF[t.owner] ?? t.department);
		return {
			id: t.id, scope: t.business ? { business: t.business } : department ? { department } : { company: true },
			priority: (t.priority ?? "P2") as Priority, state: t.state, createdAt: iso(t.created), deadline: iso(t.deadline),
			lastProgressAt: t.progress ? iso(t.progress) : null, leaseMinutes: Number(t.lease) > 0 ? Number(t.lease) : Number.POSITIVE_INFINITY,
		};
	});
	const tickets = (
		await c.query(`select k.id, k.business, k.state, k.due_at from ticket k join business b on b.id = k.business where b.entity = $1 and k.state = any($2) and k.due_at is not null`, [entity, OPEN_TICKET])
	).rows.map((k): Ticket => ({ id: k.id, business: k.business, state: k.state, dueAt: iso(k.due_at) }));
	const krs = (
		await c.query(
			`select k.id, o.business, o.owner_role, k.baseline, k.target, k.deadline, coalesce(o.started_at, o.proposed_at) as start, o.deadline as objective_deadline, r.value, r.as_of
			from objective o join key_result k on k.objective = o.id
			left join lateral (select value, as_of from metric_reading r where r.metric = k.metric and r.entity = o.entity and r.business is not distinct from o.business and r.as_of <= $2
				order by r.as_of desc, r.recorded_at desc limit 1) r on true
			where o.entity = $1 and o.state = 'active'`,
			[entity, at],
		)
	).rows;
	const keyResults = krs.map((k): KeyResult => ({
		id: k.id, owner: k.owner_role, baseline: Number(k.baseline), target: Number(k.target), current: k.value === null ? Number(k.baseline) : Number(k.value),
		startAt: iso(k.start), deadline: iso(k.deadline), objectiveDeadline: iso(k.objective_deadline), lastDataAt: iso(k.as_of ?? k.start),
	}));
	// Each subscription that may renew with nobody deciding, and its latest decision: the role's, or the notice deadline's
	// (by null), or a cancellation, which is final (packages/control/provisioning). Its role above is staffing's
	// supervisorOf of its accountable role, in its business: a worker answers to its GM, a GM to its director or the CEO.
	const subs = (
		await c.query(
			`select s.id, s.business, s.owner_role, d.payload ->> 'by' as by, case when s.state = 'cancelled' then 'cancel' else d.payload ->> 'decision' end as decision
			from subscription s left join business b on b.id = s.business
			join lateral (${LATEST_DECISION("s.id")}) d on true
			where coalesce(s.entity, b.entity) = $1 and s.on_no_decision = 'renew' and s.state <> 'ended'`,
			[entity],
		)
	).rows;
	const renewals: Renewal[] = [];
	for (const s of subs) {
		const up: { title: string; role?: string } = await supervisorOf(c, s.owner_role, s.business);
		const named: Record<string, string | undefined> = { gm: s.business ? org.gmOf[s.business] : undefined, owner: org.owner, platform_lead: org.deptLead[DEPARTMENT_OF.platform_lead as string] };
		renewals.push({ id: s.id, above: up.role ?? named[up.title] ?? org.ceo, by: s.by === null ? "deadline" : "role", decision: s.decision });
	}
	// Each item's business, which its follow-up records.
	const business = new Map<string, string | null>([
		...tasks.map((t) => [t.id, "business" in t.scope ? t.scope.business : null] as const),
		...tickets.map((k) => [k.id, k.business] as const),
		...krs.map((k) => [k.id, k.business as string | null] as const),
		...subs.map((s) => [s.id, s.business as string | null] as const),
	]);
	return { tasks, tickets, keyResults, renewals, business };
}

// G-63 counts each role's lapsed turns in the month: a turn ends at the pass instant, or the escalate, that moved it on.
async function lapsesIn(c: Q, entity: string, month: { from: string; to: string }): Promise<Map<string, number>> {
	const rows = (await c.query("select t.role, count(*)::int as n from followup_turn t join followup f on f.id = t.followup where f.entity = $1 and t.outcome = 'lapsed' and t.ended_at >= $2 and t.ended_at < $3 group by 1", [entity, month.from, month.to])).rows;
	return new Map(rows.map((r) => [r.role as string, r.n as number]));
}

type Pending = { type: string; business: string | null; payload: object };

export function accountability(cfg: AccountabilityConfig) {
	const { pool, entity, policy: p } = cfg;
	const policyOf = async (c: Q) => (await c.query("select id from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0]?.id;

	async function appendAll(c: pg.ClientBase, events: readonly Pending[]): Promise<void> {
		if (!events.length) return;
		await c.query("select count(*) from append_events($1, $2, $3, $4, $5, $6::jsonb[])", [entity, await policyOf(c), events.map(() => newId("event")), events.map((e) => e.type), events.map((e) => e.business), events.map((e) => JSON.stringify(e.payload))]);
	}

	// The follow-ups that reach the owner stop climbing and go into the owner's weekly batch as owner exceptions
	// (docs/spec/14-operating-loop.md#when-the-accountable-role-does-not-act): P0 work due within its hour, other work
	// within the week, as the batch's other exceptions are. One insert for all of them.
	async function toOwner(c: pg.ClientBase, fus: readonly { id: string; kind: string; item: string; priority: Priority; business: string | null }[], at: string, events: Pending[]) {
		if (!fus.length) return;
		const rows = fus.map((fu) => ({
			id: newId("owner_exception"), business: fu.business, followup: fu.id,
			act: `act on follow-up ${fu.id}: ${fu.kind.replaceAll("_", " ")} on ${fu.item}${fu.priority === "P0" ? ", P0 work" : ""}, which the CEO left unanswered`,
			deadline: addHours(at, fu.priority === "P0" ? p.followup_due_hours.P0 : REVIEW_DAYS * 24),
		}));
		await c.query("insert into owner_exception (id, business, deadline, act, opened_at) select *, $5 from unnest($1::text[], $2::text[], $3::timestamptz[], $4::text[])", [rows.map((r) => r.id), rows.map((r) => r.business), rows.map((r) => r.deadline), rows.map((r) => r.act), at]);
		for (const r of rows) events.push({ type: "owner.exception_opened", business: r.business, payload: { owner_exception: r.id, act: r.act, followup: r.followup } });
	}

	// One detection pass, in the watchdog pass's transaction `c`, which holds the entity's watchdog lock and the chain
	// heads (packages/control/loop/store.ts watch). It closes what cleared, opens one follow-up per new finding, moves
	// what passed its due time with no action up the chain, and opens the review of a manager past the month's lapses.
	async function pass(c: pg.ClientBase, at: string): Promise<PassStep> {
		const org = await orgOf(c, entity, cfg.roles);
		const snap = await snapshot(c, entity, at, org);
		const window = addHours(at, -p.repeat_window_days * 24);
		const history = (await c.query("select item, opened_at from followup where entity = $1 and opened_at > $2", [entity, window])).rows.map((r) => ({ item: r.item as string, openedAt: iso(r.opened_at) }));
		const month = monthOf(at, cfg.tz);
		const lapses = await lapsesIn(c, entity, month);
		const open = await openFollowUps(c, entity);
		const s = step({ findings: detect(snap, org, p, at), open, history, lapses }, org, p, at, () => newId("follow_up"));
		const businessOf = new Map(open.map((f) => [f.id, null as string | null]));
		if (open.length) for (const r of (await c.query("select id, business from followup where id = any($1)", [open.map((f) => f.id)])).rows) businessOf.set(r.id, r.business);
		const events: Pending[] = [];
		if (s.close.length) {
			await c.query("update followup set closed_at = $2 where id = any($1)", [s.close.map((f) => f.id), at]);
			for (const f of s.close) events.push({ type: "followup.closed", business: businessOf.get(f.id) ?? null, payload: { followup: f.id, kind: f.kind, item: f.item, reason: "cleared", at } });
		}
		if (s.open.length) {
			const biz = (f: FollowUp) => (f.kind === "capacity" ? f.item : (snap.business.get(f.item) ?? null));
			await c.query(
				`insert into followup (id, task, acting_role, entity, business, kind, source, item, priority, level, opened_at, held_since, due_at)
				select id, case when source = 'task' then item end, role, $1, business, kind, source, item, priority, level, $2, $2, due from
				unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::int[], $11::timestamptz[]) as x(id, role, business, kind, source, item, priority, level, due)`,
				[entity, at, ...(["id", "accountable"] as const).map((k) => s.open.map((f) => f[k])), s.open.map(biz), ...(["kind", "source", "item", "priority", "level", "dueAt"] as const).map((k) => s.open.map((f) => f[k]))],
			);
			for (const f of s.open) events.push({ type: "followup.opened", business: biz(f), payload: { followup: f.id, kind: f.kind, source: f.source, item: f.item, accountable: f.accountable, level: f.level, due_at: f.dueAt, priority: f.priority, repeat: f.level > 0, at } });
			await toOwner(c, s.open.filter((f) => f.accountable === org.owner).map((f) => ({ ...f, business: biz(f) })), at, events);
		}
		if (s.escalate.length)
			await c.query(
				"update followup f set acting_role = x.role, level = x.level, held_since = $5, due_at = x.due, acted_until = null from unnest($1::text[], $2::text[], $3::int[], $4::timestamptz[]) as x(id, role, level, due) where f.id = x.id",
				[s.escalate.map((e) => e.from.id), s.escalate.map((e) => e.to.accountable), s.escalate.map((e) => e.to.level), s.escalate.map((e) => e.to.dueAt), at],
			);
		for (const e of s.escalate)
			events.push({ type: "followup.escalated", business: businessOf.get(e.from.id) ?? null, payload: { followup: e.from.id, from: e.from.accountable, to: e.to.accountable, level: e.to.level, due_at: e.to.dueAt, lapsed: e.lapsed, at } });
		await toOwner(c, s.escalate.filter((e) => e.to.accountable === org.owner).map((e) => ({ ...e.from, business: businessOf.get(e.from.id) ?? null })), at, events);
		await appendAll(c, events);
		for (const r of s.review) await review(c, org, r, month.month, at);
		return s;
	}

	// G-63: the review of a manager whose lapses passed the month's limit, by the role above it. The CEO's goes to the
	// owner's batch. The task is control's own work, opened by no role, so no per-role cap refuses it. It is company work
	// of no business: the reviewer answers for it to the CEO, not to the manager it reviews.
	async function review(c: pg.ClientBase, org: Org, r: PassStep["review"][number], month: string, at: string) {
		const reviewer = (await c.query("select name from role where id = $1", [r.reviewer])).rows[0]?.name as string;
		if (r.reviewer === org.owner) {
			const ox = newId("owner_exception");
			const act = `review the CEO: ${r.lapses} follow-ups passed their due time in ${month}`;
			await c.query("insert into owner_exception (id, business, deadline, act, opened_at) values ($1, null, $2, $3, $4)", [ox, addHours(at, REVIEW_DAYS * 24), act, at]);
			await appendAll(c, [{ type: "owner.exception_opened", business: null, payload: { owner_exception: ox, act, manager: r.manager, month } }]);
			return;
		}
		const type = REVIEW_TYPE[reviewer];
		if (!type) throw new Error(`no review task type for a ${reviewer}`);
		const opened = await cfg.tasks.open({ type, entity, business: null, owner: r.reviewer, creator: null, input: { manager: r.manager, month, lapses: r.lapses }, deadline: addHours(at, REVIEW_DAYS * 24) }, c);
		if (!opened.ok) throw new Error(`the review of ${r.manager} was refused: ${opened.reason}: ${opened.message}`);
	}

	// G-62: a typed action by the follow-up's holder or the role above, recorded with its followup.acted event. Anything
	// that is no typed action, a comment included, is refused and records nothing. On its own it takes the entity's
	// watchdog lock, then the chain heads, the pass's order, so it and a pass take turns. In `db`, the transaction of an
	// agent's `decide` call (packages/control/tools), it takes the chain heads alone: the call already holds them, and
	// the pass reads follow-ups only under them, so the turns hold, and the watchdog lock after the heads could deadlock.
	async function act(x: { followup: string; by: string; action: unknown; at: string }, db?: pg.ClientBase): Promise<{ ok: true; n: number; until: string | null } | Refusal> {
		const parsed = parseAction(x.action);
		if (!parsed.ok) return refuse(parsed.reason ?? "bad_action", parsed.errors.join("; "));
		const a = parsed.value;
		if (db) {
			await db.query("select lock_chain_heads()");
			return record(db, x.followup, x.by, a, x.at);
		}
		const c = await pool.connect();
		try {
			await c.query("begin");
			await c.query("select pg_advisory_xact_lock(hashtext('theoffice watchdog'), hashtext($1))", [entity]);
			await c.query("select lock_chain_heads()");
			const r = await record(c, x.followup, x.by, a, x.at);
			await c.query(r.ok ? "commit" : "rollback");
			return r;
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	}

	async function record(c: pg.ClientBase, id: string, by: string, a: Action, at: string): Promise<{ ok: true; n: number; until: string | null } | Refusal> {
		const f = (await c.query("select * from followup where id = $1 and entity = $2 for update", [id, entity])).rows[0];
		if (!f) return refuse("unknown_followup", `no follow-up ${id}`);
		if (f.closed_at) return refuse("closed", `follow-up ${id} is closed`);
		const org = await orgOf(c, entity, cfg.roles);
		const fu: Held = { id, kind: f.kind, item: f.item, source: f.source, accountable: f.acting_role, level: f.level, openedAt: iso(f.opened_at), dueAt: iso(f.due_at), acted: false, priority: f.priority, actedUntil: null, actedAtLevel: false, answered: false, held: false };
		const actions = (await c.query("select a.followup, a.n, a.action, a.body from followup_action a join followup g on g.id = a.followup where g.item = $1 order by a.at, a.n", [f.item])).rows;
		const extends_ = actions.filter((r) => r.action === "extend");
		let item: { created: string; deadline: string; original: string } | null = null;
		if (f.source === "task") {
			const t = (await c.query("select t.deadline, (select min(at) from event e where e.type = 'task.created' and e.payload ->> 'task' = t.id) as created from task t where t.id = $1", [f.item])).rows[0];
			item = { created: iso(t.created), deadline: iso(t.deadline), original: extends_.length ? iso(extends_[0].body.from) : iso(t.deadline) };
		} else if (f.source === "key_result") {
			const k = (await c.query("select k.deadline, coalesce(o.started_at, o.proposed_at) as start from key_result k join objective o on o.id = k.objective where k.id = $1", [f.item])).rows[0];
			item = { created: iso(k.start), deadline: iso(k.deadline), original: iso(k.deadline) };
		}
		const named = a.action === "accept" ? a.plan : null;
		const plan = actions.find((r) => r.followup === id && r.n === named && r.action === "recovery_plan");
		const accepted = actions.some((r) => r.followup === id && r.action === "accept" && r.body.plan === named);
		const v = checkAction(fu, a, { by, org, p, now: at, item, extensions: extends_.length, plan: plan ? { accepted } : null });
		if (!v.ok) return refuse(v.reason, v.message);
		const wrong = await references(c, f, a);
		if (wrong) return wrong;
		const n = (await c.query("select coalesce(max(n), 0) + 1 as n from followup_action where followup = $1", [id])).rows[0].n as number;
		const body = a.action === "extend" ? { ...a, from: item!.deadline } : a;
		await c.query("insert into followup_action (followup, n, action, by_role, level, body, until, at) values ($1, $2, $3, $4, $5, $6, $7, $8)", [id, n, a.action, by, f.level, body, v.until, at]);
		const events: Pending[] = [{ type: "followup.acted", business: f.business, payload: { followup: id, n, action: a.action, by, level: f.level, until: v.until, counts: v.acts, in_time: at <= iso(f.due_at), at } }];
		if (a.action === "replan" && a.cancel !== null) {
			await c.query("update task set state = 'cancelled' where id = $1 and state in ('open', 'claimed', 'waiting')", [f.task]);
			events.push({ type: "task.cancelled", business: f.business, payload: { task: f.task, reason: a.cancel, by, followup: id } });
		}
		// G-63: an escalate after the due time, with no counted action at the level by then, is the holder's lapse, as the
		// turn it ends records, and may be the one that opens the holder's review.
		const late = v.handUp !== null && Date.parse(at) > Date.parse(iso(f.due_at)) && !(await c.query("select exists (select from followup_action where followup = $1 and level = $2 and action <> 'recovery_plan' and at <= $3) as x", [id, f.level, f.due_at])).rows[0].x;
		const month = monthOf(at, cfg.tz);
		const before = late ? await lapsesIn(c, entity, month) : null;
		if (v.handUp) {
			await c.query("update followup set acting_role = $2, level = $3, held_since = $5, due_at = $4, acted_until = null where id = $1", [id, v.handUp.accountable, v.handUp.level, v.handUp.dueAt, at]);
			events.push({ type: "followup.escalated", business: f.business, payload: { followup: id, from: f.acting_role, to: v.handUp.accountable, level: v.handUp.level, due_at: v.handUp.dueAt, lapsed: late, reason: (a as { reason: string }).reason, at } });
			if (v.handUp.accountable === org.owner) await toOwner(c, [{ ...fu, business: f.business }], at, events);
		} else if (v.acts && v.until) await c.query("update followup set acted_until = greatest(coalesce(acted_until, $2), $2) where id = $1", [id, v.until]);
		await appendAll(c, events);
		if (before) for (const r of reviews(before, [f.acting_role], org, p)) await review(c, org, r, month.month, at);
		return { ok: true, n, until: v.until };
	}

	// What an action names must fit the follow-up: an assigned worker is active, of the work's business or department,
	// and has room; a hire names a hire filed for the same holder; a replan's tasks are new tasks of the same business,
	// and only a task can be cancelled.
	async function references(c: pg.ClientBase, f: { id: string; task: string | null; business: string | null; item: string; kind: string; opened_at: Date }, a: Action): Promise<Refusal | null> {
		const department = f.business ? null : ((await c.query("select coalesce((select department from worker where role = t.owner_role), (select name from role where id = t.owner_role)) as d from task t where t.id = $1", [f.task])).rows[0]?.d ?? null);
		const dept = department ? (DEPARTMENT_OF[department] ?? department) : null;
		if (a.action === "assign") {
			const w = (await c.query("select business, department, state, (select count(*) from task where owner_role = w.role and state in ('open', 'claimed', 'waiting'))::int as open from worker w where role = $1 and entity = $2", [a.worker, entity])).rows[0];
			if (!w || w.state !== "active") return refuse("not_a_worker", `${a.worker} is no active worker`);
			if (w.business !== f.business || (!f.business && w.department !== dept)) return refuse("wrong_worker", `${a.worker} works for another holder`);
			if (w.open >= cfg.open_tasks_per_role) return refuse("no_room", `${a.worker} holds ${w.open} open tasks, the most a role may`);
		}
		if (a.action === "hire") {
			const s = (await c.query("select business, department, act from staffing_request where id = $1 and entity = $2", [a.request, entity])).rows[0];
			const business = f.kind === "capacity" ? f.item : f.business;
			if (!s || s.act !== "hire" || s.business !== business || (!business && s.department !== dept)) return refuse("wrong_request", `${a.request} is no hire for this work's holder`);
		}
		if (a.action === "replan") {
			if (a.cancel !== null && !f.task) return refuse("wrong_item", "only a task is cancelled");
			const found = (
				await c.query(
					`select count(*)::int as n from task t where t.id = any($1) and t.business is not distinct from $2
					and exists (select from event e where e.entity = $3 and e.type = 'task.created' and e.payload ->> 'task' = t.id and e.at >= $4)`,
					[a.tasks, f.business, entity, f.opened_at],
				)
			).rows[0].n;
			if (found !== a.tasks.length) return refuse("wrong_task", "a replan names tasks opened for this work's business since the follow-up opened");
		}
		return null;
	}

	return { pass, act };
}

export type Accountability = ReturnType<typeof accountability>;
