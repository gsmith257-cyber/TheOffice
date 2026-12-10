// The briefing's loader (build plan PR-12b, docs/spec/14-operating-loop.md#briefings): sections 2 to 6 of one run's
// briefing, read from control's rows as office_control. The run's role is the task's owner role. A role over a
// business sees what is addressed to its title in that business; a role over the whole entity, with no business, sees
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

export async function projections(db: Db, x: { entity: string; task: string; role: string; budget: Projections["budget"]["task"]; now: number }): Promise<Projections> {
	const role = (await db.query("select name, business from role where id = $1", [x.role])).rows[0];
	if (!role) throw new Error(`no role ${x.role}`);
	// The role's tasks in this entity: a task's entity is its business's, or for work outside any business the one whose
	// task.created event opened it.
	const tasks = (
		await db.query(
			`select t.id, tt.name as type, t.priority, t.deadline from task t join task_type tt on tt.id = t.task_type left join business b on b.id = t.business
			where t.owner_role = $1 and t.id <> $2 and t.state in ('open', 'claimed', 'waiting')
			and coalesce(b.entity, (select e.entity from event e where e.type = 'task.created' and e.correlation = t.id limit 1)) = $3
			order by t.priority nulls last, t.deadline, t.id collate "C"`,
			[x.role, x.task, x.entity],
		)
	).rows.map((t) => ({ id: String(t.id), type: String(t.type), priority: (t.priority as string | null) ?? null, deadline: iso(t.deadline) }));
	// $2 the role's title, $3 its business or null: addressed to the title, in that business unless the role has none.
	const decisions = (
		await db.query(
			`select r.id, r.action ->> 'kind' as kind, r.action ->> 'business' as business, h.hop from action_request r
			cross join lateral (select hop, approvers from approval_hop x where x.action_request = r.id order by hop desc limit 1) h
			where r.state = 'pending_approval' and r.action ->> 'entity' = $1 and $2 = any (h.approvers) and ($3::text is null or r.action ->> 'business' = $3)
			order by r.action ->> 'expires_at', r.id collate "C"`,
			[x.entity, role.name, role.business],
		)
	).rows.map((r) => ({ request: String(r.id), kind: String(r.kind), business: (r.business as string | null) ?? null, hop: Number(r.hop) }));
	const watchdog = (
		await db.query(
			`select payload ->> 'key' as key, payload ->> 'subject' as subject, at from (
				select distinct on (payload ->> 'key') payload, at from event where entity = $1 and type = 'watchdog.alert' order by payload ->> 'key', seq desc
			) latest
			where payload ->> 'state' = 'open' and exists (select from jsonb_array_elements(payload -> 'to') r where r ->> 'title' = $2 and ($3::text is null or r ->> 'business' = $3))
			order by at, payload ->> 'key' collate "C"`,
			[x.entity, role.name, role.business],
		)
	).rows.map((a) => ({ key: String(a.key), subject: String(a.subject), at: iso(a.at) }));
	const capped = (
		await db.query(
			`select payload - 'to' as payload, at from event where entity = $1 and type = 'task.capped' and at >= $4
			and payload -> 'to' ->> 'title' = $2 and ($3::text is null or payload -> 'to' ->> 'business' = $3) order by seq`,
			[x.entity, role.name, role.business, new Date(x.now - CAPPED_MS)],
		)
	).rows.map((c) => ({ ...c.payload, at: iso(c.at) }));
	return { work: { tasks, decisions }, metrics: MISSING.metrics, alerts: { watchdog, capped }, claims: MISSING.claims, budget: { task: x.budget, role: MISSING.role, route: MISSING.route } };
}
