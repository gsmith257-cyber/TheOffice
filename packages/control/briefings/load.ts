// The briefing's loader (build plan PR-12b, docs/spec/14-operating-loop.md#briefings): sections 2 to 6 of one run's
// briefing, read from control's rows as office_control. The run's role is the task's owner role. A role over a
// business sees what is addressed to its title in that business; a director, over no business, sees what is addressed
// to its title in the ventures its staffing pool holds, as they stand when the briefing loads, and nothing while its
// pool holds none (docs/spec/06-agents-and-models.md#staffing-allowances); any other role over the whole entity sees
// what is addressed to its title anywhere in the entity.
import type pg from "pg";
import type { Instant } from "../../core/treasury/keys.ts";
import { readAccounts, readHire } from "../../runner/ledger.ts";
import { usedBps } from "../../runner/usage.ts";
import { type InboxConfig, waitingNow } from "../tasks/inbox.ts";
import type { Projections } from "./briefing.ts";
import { claimsFor, type Reads } from "./claims.ts";

export type Db = pg.Pool | pg.ClientBase;

// What control adds to its own rows: which records wait on whom, the brain's reads, and the share of a route's week at
// which its P2 and P3 work moves on. One left out leaves its lines out, and a missing brain says so.
export type BriefingSources = { inbox?: InboxConfig; brain?: () => Reads | null; switchAtBps?: number };

// How many records beside the requests a briefing names, those due first.
const WAITING = 20;

// How long work capped for a role stays in its briefings: the watchdog's lookback.
const CAPPED_MS = 8 * 86_400_000;
const iso = (t: unknown) => new Date(t as string).toISOString();
// A task's entity, with `t` the task and `b` its business: the business's entity, or for work outside any business the
// entity whose task.created event opened it. control's task scope uses it too.
export const TASK_ENTITY = "coalesce(b.entity, (select e.entity from event e where e.type = 'task.created' and e.correlation = t.id limit 1))";

export async function projections(db: Db, x: { entity: string; task: string; role: string; budget: Projections["budget"]["task"]; now: number }, from: BriefingSources = {}, counted = true): Promise<Projections> {
	// scope: the businesses the role's briefing covers, or null for the whole entity.
	const role = (
		await db.query(
			`select r.name, r.business, (select w.department from worker w where w.role = r.id) as department, case when r.business is not null then array[r.business] when r.name = 'director'
			then array(select distinct a.business from staffing_allowance a where a.entity = $2 and a.holder = 'venture' and a.pool = r.id) end as scope
			from role r where r.id = $1`,
			[x.role, x.entity],
		)
	).rows[0];
	if (!role) throw new Error(`no role ${x.role}`);
	// The role's tasks in this entity (TASK_ENTITY), and only its business's when it has one.
	const tasks = (
		await db.query(
			`select t.id, tt.name as type, t.priority, t.deadline from task t join task_type tt on tt.id = t.task_type left join business b on b.id = t.business
			where t.owner_role = $1 and t.id <> $2 and t.state in ('open', 'claimed', 'waiting')
			and ${TASK_ENTITY} = $3 and ($4::text is null or t.business = $4)
			order by t.priority nulls last, t.deadline, t.id collate "C"`,
			[x.role, x.task, x.entity, role.business],
		)
	).rows.map((t) => ({ id: String(t.id), type: String(t.type), priority: (t.priority as string | null) ?? null, deadline: iso(t.deadline) }));
	// $2 the role's title, $3 its scope: addressed to the title, in a business of its scope unless it covers the entity.
	const decisions = (
		await db.query(
			`select r.id, r.action ->> 'kind' as kind, r.action ->> 'business' as business, h.hop from action_request r
			cross join lateral (select hop, approvers from approval_hop x where x.action_request = r.id order by hop desc limit 1) h
			where r.state = 'pending_approval' and r.action ->> 'entity' = $1 and $2 = any (h.approvers) and ($3::text[] is null or r.action ->> 'business' = any ($3))
			and not exists (select from decision d where d.action_request = r.id and d.digest = r.digest and d.approver = $4 and d.outcome = 'approved')
			order by r.action ->> 'expires_at', r.id collate "C"`,
			[x.entity, role.name, role.scope, x.role],
		)
	).rows.map((r) => ({ request: String(r.id), kind: String(r.kind), business: (r.business as string | null) ?? null, hop: Number(r.hop) }));
	const watchdog = (
		await db.query(
			`select payload ->> 'key' as key, payload ->> 'subject' as subject, at from (
				select distinct on (payload ->> 'key') payload, at from event where entity = $1 and type = 'watchdog.alert' order by payload ->> 'key', seq desc
			) latest
			where payload ->> 'state' = 'open' and exists (select from jsonb_array_elements(payload -> 'to') r where r ->> 'title' = $2 and ($3::text[] is null or r ->> 'business' = any ($3)))
			order by at, payload ->> 'key' collate "C"`,
			[x.entity, role.name, role.scope],
		)
	).rows.map((a) => ({ key: String(a.key), subject: String(a.subject), at: iso(a.at) }));
	const capped = (
		await db.query(
			`select payload - 'to' as payload, at from event where entity = $1 and type = 'task.capped' and at >= $4
			and payload -> 'to' ->> 'title' = $2 and ($3::text[] is null or payload -> 'to' ->> 'business' = any ($3)) order by seq`,
			[x.entity, role.name, role.scope, new Date(x.now - CAPPED_MS)],
		)
	).rows.map((c) => ({ ...c.payload, at: iso(c.at) }));
	// The open holds that cover a business of the role's scope, or every open hold in the entity for a role over it: a
	// hold's business is the one its scope names, directly or through its connector. A hold on the entity or the
	// portfolio covers every business.
	const holds = (
		await db.query(
			`select h.id, h.scope, h.scope_ref, h.class, h.placed_at from hold h
			left join connector c on h.scope = 'connector' and c.id = h.scope_ref
			left join business b on b.id = case when h.scope in ('action_class', 'business') then h.scope_ref else c.business end
			where h.released_at is null and (h.scope = 'portfolio' or (h.scope = 'entity' and h.scope_ref = $1) or b.entity = $1) and ($2::text[] is null or b.id is null or b.id = any ($2))
			order by h.placed_at, h.id collate "C"`,
			[x.entity, role.scope],
		)
	).rows.map((h) => ({ hold: String(h.id), scope: String(h.scope), scope_ref: (h.scope_ref as string | null) ?? null, class: String(h.class), at: iso(h.placed_at) }));
	// The open owner exceptions of the businesses of the role's scope, or of the whole entity for a role over it. An
	// exception outside any business is the entity's whose owner.exception_opened event opened it.
	const exceptions = (
		await db.query(
			`select x.id, x.business, x.act, x.deadline from owner_exception x left join business b on b.id = x.business
			where x.cleared_at is null and coalesce(b.entity, (select e.entity from event e where e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id limit 1)) = $1
			and ($2::text[] is null or x.business = any ($2)) order by x.deadline, x.id collate "C"`,
			[x.entity, role.scope],
		)
	).rows.map((o) => ({ owner_exception: String(o.id), business: (o.business as string | null) ?? null, act: String(o.act), deadline: iso(o.deadline) }));
	// Every other record that waits on the role: a pitch, a change plan, a memory claim, a question (14's inbox).
	const at = new Date(x.now).toISOString() as Instant;
	const waits = from.inbox ? (await waitingNow(db, from.inbox, at)).filter((w) => w.role === x.role && w.kind !== "request").sort((a, b) => (a.due_at?.getTime() ?? Infinity) - (b.due_at?.getTime() ?? Infinity) || (a.item < b.item ? -1 : 1)) : [];
	const waiting = waits.slice(0, WAITING).map((w) => ({ kind: w.kind as string, item: w.item, business: w.business, due_at: w.due_at?.toISOString() ?? null }));
	// 3: each metric of the role's scope that changed since the reading before it, and each one an active objective of
	// the scope, or the role's own, aims at. control's daily pass stores the readings (delivery's review), so the change
	// is since the last cycle. A role over the whole entity reads the company's own figures, and a venture's only where
	// an objective aims at them.
	const metrics = (
		await db.query(
			`with aims as (
				select k.metric, o.business, jsonb_agg(jsonb_build_object('objective', o.id, 'target', k.target, 'baseline', k.baseline, 'deadline', k.deadline) order by k.deadline, o.id collate "C") as targets
				from objective o join key_result k on k.objective = o.id
				where o.entity = $1 and o.state = 'active' and ($2::text[] is null or o.business = any ($2) or o.owner_role = $3) group by k.metric, o.business
			), scope as (
				select m.name as metric, b as business from metric m cross join unnest(case when $2::text[] is null then array[null::text] else $2 end) as b
				union select metric, business from aims
			)
			select s.metric, s.business, l.value, l.as_of, l.value - p.value as change, p.as_of as since, coalesce(a.targets, '[]') as targets
			from scope s left join aims a on a.metric = s.metric and a.business is not distinct from s.business
			left join lateral (select value, as_of from metric_reading r where r.metric = s.metric and r.entity = $1 and coalesce(r.business, '') = coalesce(s.business, '') and r.as_of <= $4
				order by r.as_of desc, r.recorded_at desc limit 1) l on true
			left join lateral (select value, as_of from metric_reading r where r.metric = s.metric and r.entity = $1 and coalesce(r.business, '') = coalesce(s.business, '') and r.as_of < l.as_of
				order by r.as_of desc, r.recorded_at desc limit 1) p on true
			where a.targets is not null or l.value <> p.value order by s.business nulls first, s.metric`,
			[x.entity, role.scope, x.role, at],
		)
	).rows.map((m) => ({
		metric: String(m.metric),
		business: (m.business as string | null) ?? null,
		value: m.value === null ? null : Number(m.value),
		as_of: m.as_of === null ? null : iso(m.as_of),
		change: m.change === null ? null : Number(m.change),
		since: m.since === null ? null : iso(m.since),
		targets: m.targets as Projections["metrics"][number]["targets"],
	}));
	// 6: what a hired worker's allowance has left this week on its route, and the room each route the role may run on has
	// before the switch threshold.
	const hire = await readHire(db, x.role, x.now);
	const routes = (from.switchAtBps === undefined ? [] : await readAccounts(db, x.now, hire ? [hire.route] : null)).map((a) => {
		const used = usedBps(a, x.now);
		const resets = a.reported && a.reported.week_resets_at > x.now ? new Date(a.reported.week_resets_at).toISOString() : null;
		return { route: a.id as string, state: a.state.kind, used_bps: used, left_before_switch_bps: Math.max(0, from.switchAtBps! - used), week_resets_at: resets };
	});
	const asked = (await db.query("select t.business, t.input, tt.name from task t join task_type tt on tt.id = t.task_type where t.id = $1", [x.task])).rows[0];
	const claims = await claimsFor(from.brain?.() ?? null, { role: x.role, title: role.name, business: role.business, department: role.department ?? null, about: asked?.business ?? null }, { type: asked?.name ?? "", input: asked?.input, at, counted });
	return {
		work: { tasks, decisions, waiting, more: waits.length - waiting.length },
		metrics,
		alerts: { watchdog, capped, holds, exceptions },
		claims,
		budget: { task: x.budget, role: hire ? { route: hire.route as string, allowance_bps: hire.allowance_bps, used_bps: hire.used_bps, left_bps: Math.max(0, hire.allowance_bps - hire.used_bps) } : null, routes },
	};
}
