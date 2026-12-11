// The briefing's loader (build plan PR-12b, docs/spec/14-operating-loop.md#briefings): sections 2 to 6 of one run's
// briefing, read from control's rows as office_control. The run's role is the task's owner role. A role over a
// business sees what is addressed to its title in that business; a director, over no business, sees what is addressed
// to its title in the ventures its staffing pool holds, as they stand when the briefing loads, and nothing while its
// pool holds none (docs/spec/06-agents-and-models.md#staffing-allowances); any other role over the whole entity sees
// what is addressed to its title anywhere in the entity. Metrics, claims and the role's and route's budget have no
// store yet, so their sections name the entry that adds them.
import type { Missing, Projections } from "./briefing.ts";

// A pool or a connection: anything that runs a query.
export type Db = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, any>[] }> };

export const MISSING: Readonly<Record<"metrics" | "claims" | "role" | "route", Missing>> = {
	metrics: { missing: "the metric registry comes with PR-15b" },
	claims: { missing: "claims come with the brain, PR-13" },
	role: { missing: "a role's usage allowance comes with staffing, PR-12c" },
	route: { missing: "a route's share by use is G-30's use-class reservation, which no build-plan entry builds yet" },
};

// How long work capped for a role stays in its briefings: the watchdog's lookback.
const CAPPED_MS = 8 * 86_400_000;
const iso = (t: unknown) => new Date(t as string).toISOString();
// A task's entity, with `t` the task and `b` its business: the business's entity, or for work outside any business the
// entity whose task.created event opened it. control's task scope uses it too.
export const TASK_ENTITY = "coalesce(b.entity, (select e.entity from event e where e.type = 'task.created' and e.correlation = t.id limit 1))";

export async function projections(db: Db, x: { entity: string; task: string; role: string; budget: Projections["budget"]["task"]; now: number }): Promise<Projections> {
	// scope: the businesses the role's briefing covers, or null for the whole entity.
	const role = (
		await db.query(
			`select r.name, r.business, case when r.business is not null then array[r.business] when r.name = 'director'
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
			order by r.action ->> 'expires_at', r.id collate "C"`,
			[x.entity, role.name, role.scope],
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
	return { work: { tasks, decisions }, metrics: MISSING.metrics, alerts: { watchdog, capped, holds, exceptions }, claims: MISSING.claims, budget: { task: x.budget, role: MISSING.role, route: MISSING.route } };
}
