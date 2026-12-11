// The office's read side (build plan PR-16). It runs as office_console, which may only SELECT. It folds the entity's
// office events into one projection per console process, reading only what committed after its cursor on each refresh,
// and renders each version of the office once per desk and minute, however many pages poll it.
import type pg from "pg";
import type { BusinessId, LegalEntityId, RoleId, TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { type Known, known, regions, type Rendered } from "./page.ts";
import { type Chain, type EventRow, type Facts, formatCursor, initial, OFFICE_TYPES, type Office, parseEvent, replay, type TaskFacts, view } from "./project.ts";

// Events of the office's types after the cursor. The left join names the task of the request an action or approval
// event carries, since those events correlate to no task. replay() puts each chain in seq order.
const EVENTS = `select e.id, e.chain, e.seq, e.type, e.at, e.entity, e.business, e.actor, e.correlation, e.payload, q.task as request_task
	from event e left join action_request q on q.id = e.payload ->> 'action_request'
	where e.entity = $1 and e.type = any($2) and ((e.chain = 'general' and e.seq > $3) or (e.chain = 'accounting' and e.seq > $4))`;
// How many rendered regions the feed remembers. A page asks about the regions its previous poll got, about 500 ms
// earlier. Each render adds at most five, so 128 lasts over a second even with 16 pages polling on 16 desks. A page
// whose region was forgotten gets the whole region, as on its first poll.
const SEEN = 128;

export function officeFeed(pool: pg.Pool, entity: LegalEntityId) {
	const s = initial();
	const tasks = new Map<TaskId, TaskFacts>();
	const roles = new Map<RoleId, string>();
	let businesses = new Map<BusinessId, string>();
	let research = new Set<BusinessId>();
	let running: Promise<void> | null = null;
	// Moves when a refresh moves the cursor or the entity's businesses change: nothing else changes what the office shows.
	let version = 0;
	// The office of the current version, and its renders of the current minute by desk.
	let shown: { version: number; office: Office; minute: string; rendered: Map<string, Rendered> } | null = null;
	// The latest regions rendered, by hash, so a poll from a page that shows one gets only what changed since.
	const seen = new Map<string, Known>();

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
		// The research business is no venture (03): it gets no floor, and its tasks sit in the shared Research room.
		const owned = (await pool.query("select id, name, research from business where entity = $1", [entity])).rows;
		const mark = () => `${formatCursor(s.cursor)} ${JSON.stringify([...businesses])} ${JSON.stringify([...research])}`;
		const before = mark();
		businesses = new Map(owned.filter((b) => !b.research).map((b) => [b.id, b.name]));
		research = new Set(owned.filter((b) => b.research).map((b) => b.id));
		replay(events, s);
		// A row parseEvent refused still moves the cursor, so it is read once.
		for (const r of rows) s.cursor[r.chain as Chain] = Math.max(s.cursor[r.chain as Chain], Number(r.seq));
		if (mark() !== before) version++;
	}

	return {
		// Folds what committed since the last refresh. Callers that arrive while one runs share it.
		refresh(): Promise<void> {
			running ??= pull().finally(() => {
				running = null;
			});
			return running;
		},
		// The office as of the last refresh, and its regions rendered for a desk. A region that shows the time is right
		// to the minute.
		office(desk: string | null, now: Instant): { office: Office; rendered: Rendered } {
			const minute = now.slice(0, 16);
			if (shown?.version !== version) {
				const facts: Facts = { tasks, roles, businesses, research };
				shown = { version, office: view(s, facts), minute, rendered: new Map() };
			}
			// A render is right for its minute only, so a new minute empties the memo, as an office event does.
			if (shown.minute !== minute) {
				shown.minute = minute;
				shown.rendered.clear();
			}
			const key = desk ?? "";
			let rendered = shown.rendered.get(key);
			if (!rendered) {
				if (shown.rendered.size >= 32) shown.rendered.clear();
				rendered = regions(shown.office, desk, now);
				shown.rendered.set(key, rendered);
				for (const p of Object.values(rendered)) {
					seen.delete(p.hash);
					seen.set(p.hash, known(p));
					if (seen.size > SEEN) seen.delete(seen.keys().next().value as string);
				}
			}
			return { office: shown.office, rendered };
		},
		// What the server rendered under a region hash a page sent, while it still remembers it.
		known: (hash: string | null): Known | undefined => seen.get(hash ?? ""),
	};
}
export type OfficeFeed = ReturnType<typeof officeFeed>;
