// The office's read side (build plan PR-16). It runs as office_console, which may only SELECT. It folds the entity's
// office events into one projection per console process, reading only what committed after its cursor on each refresh.
import type pg from "pg";
import type { BusinessId, LegalEntityId, RoleId, TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { apply, type Chain, type EventRow, type Facts, initial, OFFICE_TYPES, type Office, parseEvent, type TaskFacts, view } from "./project.ts";

// Events of the office's types after the cursor, oldest first. The left join names the task of the request an
// action or approval event carries, since those events correlate to no task.
const EVENTS = `select e.id, e.chain, e.seq, e.type, e.at, e.entity, e.business, e.actor, e.correlation, e.payload, q.task as request_task
	from event e left join action_request q on q.id = e.payload ->> 'action_request'
	where e.entity = $1 and e.type = any($2) and ((e.chain = 'general' and e.seq > $3) or (e.chain = 'accounting' and e.seq > $4))
	order by e.at, e.chain desc, e.seq`;

export function officeFeed(pool: pg.Pool, entity: LegalEntityId) {
	const s = initial();
	const tasks = new Map<TaskId, TaskFacts>();
	const roles = new Map<RoleId, string>();
	let businesses = new Map<BusinessId, string>();
	let running: Promise<void> | null = null;

	async function pull() {
		const rows: EventRow[] = (await pool.query(EVENTS, [entity, OFFICE_TYPES, s.cursor.general, s.cursor.accounting])).rows;
		const events = rows.map((r) => parseEvent(r, entity)).filter((e) => e !== null);
		const newTasks = [...new Set(events.map((e) => e.task).filter((t): t is TaskId => t !== null && !tasks.has(t)))];
		if (newTasks.length) {
			const r = await pool.query(
				`select t.id, t.owner_role, t.deadline, t.parent, tt.name as type from task t join task_type tt on tt.id = t.task_type left join business b on b.id = t.business
				where t.id = any($1) and (t.business is null or b.entity = $2)`,
				[newTasks, entity],
			);
			for (const t of r.rows) tasks.set(t.id, { owner: t.owner_role, type: t.type, deadline: new Date(t.deadline).toISOString() as Instant, parent: t.parent });
		}
		const newRoles = [...new Set([...events.map((e) => e.role), ...newTasks.map((t) => tasks.get(t)?.owner)].filter((r): r is RoleId => !!r && !roles.has(r)))];
		if (newRoles.length) for (const r of (await pool.query("select id, name from role where id = any($1)", [newRoles])).rows) roles.set(r.id, r.name);
		businesses = new Map((await pool.query("select id, name from business where entity = $1", [entity])).rows.map((b) => [b.id, b.name]));
		for (const e of events) apply(s, e);
		// A row parseEvent refused still moves the cursor, so it is read once.
		for (const r of rows) s.cursor[r.chain as Chain] = Math.max(s.cursor[r.chain as Chain], Number(r.seq));
	}

	return {
		// Folds what committed since the last refresh. Callers that arrive while one runs share it.
		refresh(): Promise<void> {
			running ??= pull().finally(() => {
				running = null;
			});
			return running;
		},
		view(): Office {
			const facts: Facts = { tasks, roles, businesses };
			return view(s, facts);
		},
	};
}
export type OfficeFeed = ReturnType<typeof officeFeed>;
