// control's side of the task-type registry (build plan PR-12a, docs/spec/14-operating-loop.md#task-types), as
// office_control. It opens tasks of registered types and adhoc tasks, builds the runner's request from a task's type,
// judges each finished run's result, and moves the task type on the automation ladder per business. Each change
// commits with its event in one transaction (G-70). The rules themselves are in packages/core/tasks.
import { type KeyObject, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { type AgentRunId, type LegalEntityId, newId, type TaskId } from "../../core/ids.ts";
import { judge, REVIEW_TYPE, type ReviewInput, type Reviewer, type ReviewVerdict, SelfReview, type Verdict } from "../../core/tasks/accept.ts";
import { adhocKey, borrowable, filesImprovement } from "../../core/tasks/adhoc.ts";
import { type Effect, initialLevel, type LadderEvent, type LadderPolicy, type Level, type Rung, step } from "../../core/tasks/ladder.ts";
import { type Priority, type Registry, type TaskType, taskClass, type Tier, typeNamed } from "../../core/tasks/registry.ts";
import { validate } from "../../core/tasks/schema.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { reuseProblem, updateProblem } from "../library/library.ts";
import type { RunRequest } from "../../runner/run.ts";
import type { OwnerSession } from "../authority/authority.ts";
import { compose, fixedPart, sections } from "../briefings/briefing.ts";
import { type BriefingSources, TASK_ENTITY as ENTITY, projections } from "../briefings/load.ts";
import { type Filing, file, runsUsage } from "../improvement/improvement.ts";
import { addDays, dayOf, type Owner, supervisor, zoned } from "../loop/cycles.ts";
import { reviewMissed } from "../loop/store.ts";
import { RESEARCH_SKILLS, researchSection } from "../research/constraints.ts";
import { DUE_SQL, RUNS_SQL as RUNS, SPENT_SQL as SPENT } from "./due.ts";
import { inCanary } from "./evaluations.ts";

export type Scope = { task_type: string; entity: string; business: string | null };
export type Refusal = { ok: false; reason: string; message: string };
const refuse = (reason: string, message: string): Refusal => ({ ok: false, reason, message });
type Who = { entity: string; business: string | null; task?: string | null; role?: string | null };
type Q = pg.Pool | pg.ClientBase;

async function tx<T>(pool: pg.Pool, body: (c: pg.PoolClient) => Promise<T>): Promise<T> {
	const c = await pool.connect();
	try {
		await c.query("begin");
		const v = await body(c);
		await c.query("commit");
		return v;
	} catch (e) {
		await c.query("rollback").catch(() => {});
		throw e;
	} finally {
		c.release();
	}
}

// Why a ticket task's result is not met, by migration 0066's ticket_task_problem: the reason the next run reads.
const UNMOVED: Record<string, string> = {
	unknown_ticket: "the task names no ticket of its venture",
	not_triaged: "the ticket is still new: move it with submit, record kind ticket.triage or ticket.mark_duplicate, before you report",
	not_in_review: "the ticket is not in review: claim it with submit, record kind ticket.claim, and name its merge request with ticket.open_review, before you report",
	not_reviewed: "the merge request has no review from you: sign it with decide on the ticket's tkt_ id, approved or changes, naming the commit you read, before you report",
	not_verified: "the ticket is still verifying: close it with submit, record kind ticket.verify, or send it back with ticket.reopen, before you report",
};

// The runs one task gets, `loop.max_runs_per_task` in the owner's operating policy (14's redo rule).
export const MAX_RUNS: number = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).loop.max_runs_per_task;

// The task's runs so far when it is due its next run now, or null when it is not: due.ts's rule, which control's request
// answers the runner with and the sandbox mint checks (L76). A spent task is due.ts's too, and control's judging pass
// fails it.
export const dueRuns = async (q: pg.Pool | pg.ClientBase, task: string): Promise<number | null> => (await q.query(`select ${RUNS}::int as runs from task t where t.id = $1 and ${DUE_SQL}`, [task, MAX_RUNS])).rows[0]?.runs ?? null;
export const isDue = async (q: pg.Pool | pg.ClientBase, task: string): Promise<boolean> => (await dueRuns(q, task)) !== null;

// A task type's state row in one business: $1 the task type's name, $2 the entity, $3 the business or null.
const STATE = "task_type = (select id from task_type where name = $1) and entity = $2 and coalesce(business, '') = coalesce($3, '')";

// A caller's scope: the entity it names exists, and owns the business or the task the call acts on, or the call is
// refused before it writes anything. A task's entity is the loader's TASK_ENTITY.
async function scoped(q: Q, entity: string, on: { business: string | null } | { task: string }): Promise<Refusal | null> {
	const [what, id, owner] =
		"task" in on ? [`task ${on.task}`, on.task, `select ${ENTITY} from task t left join business b on b.id = t.business where t.id = $2`] : [`business ${on.business}`, on.business, "select entity from business where id = $2"];
	const r = (await q.query(`select exists (select from entity where id = $1) as known, (${owner}) as owner`, [entity, id])).rows[0];
	if (!r.known) return refuse("unknown_entity", `no entity ${entity}`);
	if (id === null) return null;
	if (!r.owner) return "task" in on ? refuse("no_entity", `${what} has no business and no task.created event`) : refuse("unknown_business", `no ${what}`);
	return r.owner === entity ? null : refuse("entity_mismatch", `${what} belongs to ${r.owner}, not ${entity}`);
}

// The roles a task names, its owner and its creator, exist and are of the task's entity. A role over a business is its
// business's entity's, and owns or creates only that business's tasks. A role over no business has no entity of
// record, so it passes: the briefing loader and the watchdog scope its work by the entity that opened each task. A
// director's scope is the ventures its staffing pool holds (C-1), so of the businesses it owns and creates tasks of
// only those; its tasks outside every business stay its own.
const ROLES = `select r.id, r.business, b.entity, r.name = 'director' and $2::text is not null
	and not exists (select from staffing_allowance a where a.business = $2 and a.holder = 'venture' and a.pool = r.id) as outside
	from role r left join business b on b.id = r.business where r.id = any($1)`;
async function rolesIn(q: Q, x: { entity: string; business: string | null }, roles: readonly (string | null)[]): Promise<Refusal | null> {
	const ids = roles.filter((r): r is string => r !== null);
	const found = new Map((await q.query(ROLES, [ids, x.business])).rows.map((r) => [r.id as string, r]));
	for (const id of ids) {
		const r = found.get(id);
		if (!r) return refuse("unknown_role", `no role ${id}`);
		if (r.entity && r.entity !== x.entity) return refuse("entity_mismatch", `role ${id} belongs to ${r.entity}, not ${x.entity}`);
		if (r.business && r.business !== x.business) return refuse("business_mismatch", `role ${id} is over ${r.business}, so it owns and creates no task ${x.business ? `of ${x.business}` : "outside any business"}`);
		if (r.outside) return refuse("business_mismatch", `director ${id}'s staffing pool does not hold ${x.business}, so it owns and creates no task of it`);
	}
	return null;
}

// A child task's parent is of its entity, and of its business unless the parent is outside every business, such as a
// CEO's task: so a role fills only its own business's fan-out. A task's business never changes, so the check holds.
async function under(q: Q, x: { entity: string; business: string | null }, parent: string): Promise<Refusal | null> {
	const wrong = await scoped(q, x.entity, { task: parent });
	if (wrong) return wrong;
	const p = (await q.query("select business from task where id = $1", [parent])).rows[0]!;
	return p.business && p.business !== x.business ? refuse("business_mismatch", `task ${parent} is of ${p.business}, so no task ${x.business ? `of ${x.business}` : "outside any business"} goes under it`) : null;
}

const event = (c: pg.ClientBase, type: string, w: Who, payload: Record<string, unknown>) =>
	c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6, $7)", [newId("event"), type, w.entity, w.business, payload, w.role ?? null, w.task ?? null]);

// A rejected result, by a check, a reviewer or a person, as an improvement item's signal (14's improvement loop): one
// open item per task type and business, each rejection a signal with the usage its run cost.
const rejection = (s: Scope, ref: string, by: string, reason: string | null, usage_bps: number, at: string): Filing => ({
	entity: s.entity,
	business: s.business,
	source: "rejected_result",
	key: `rejected/${s.task_type}/${s.business ?? "-"}`,
	task_type: s.task_type,
	problem: `A ${s.task_type} result was rejected by ${by}${reason ? `: ${reason}` : ""}`,
	evidence: { task_type: s.task_type, rejected: ref },
	proposed_change: "Find why its results fail their acceptance, and change the task type's playbook, schemas or check so they pass.",
	signals: [{ ref, usage_bps }],
	event: { task_type: s.task_type },
	at,
});

// The verdict a task_acceptance row records.
function recorded(x: { via: string; accepted: boolean; reason: string | null; reviewer: string | null; draw_bps: number | null }): Verdict {
	if (x.via === "reviewer") return { via: "reviewer", accepted: x.accepted, reason: x.reason, reviewer: x.reviewer!, draw: x.draw_bps };
	if (x.via === "sample") return { via: "sample", accepted: true, reason: null, draw: x.draw_bps! };
	if (x.via === "schema" || x.via === "library") return { via: x.via, accepted: false, reason: x.reason ?? "" };
	return { via: "check", accepted: x.accepted, reason: x.reason };
}

// The venture's director, as a scalar subquery for the business that `business` names, or null for a venture in the CEO
// pool: the one lookup of it, which supervisorOf and packages/control/ventures run.
export const directorOfSql = (business: string) => `(select a.pool from staffing_allowance a where a.business = ${business} and a.holder = 'venture' and a.pool is not null limit 1)`;

// Where work goes up from a role: the supervisor of the role (cycles.ts supervisor()), in the business the work is for.
// A venture's director is the role whose staffing pool holds it: the pool its venture rows name, at most one
// (docs/spec/06-agents-and-models.md#staffing-allowances, C-1). A venture in the CEO pool has none. Work at a cap goes
// here, and packages/control/accountability reads each GM's director from it.
export async function supervisorOf(c: pg.ClientBase | pg.Pool, role: string, business: string | null) {
	const r = (await c.query(`select name, ${directorOfSql("$2")} as director from role where id = $1`, [role, business])).rows[0];
	const title = supervisor(r.name as Owner, r.director !== null);
	return { title, business, ...(title === "director" ? { role: r.director as string } : {}) };
}

// The per-role caps, from the operating policy's loop.fan_out.tasks_per_role_per_day and loop.wip.open_tasks_per_role.
export type RoleCaps = { tasks_per_role_per_day: number; open_tasks_per_role: number };
type Hit = { cap: keyof RoleCaps; role: string; day: string };

// What control does when it accepts a task's result, by the task type's name: the monthly close closes its input's
// month (close.ts). It runs inside the acceptance's transaction, after task.judged, only for an accepted run or person
// acceptance, so its writes commit with the acceptance or not at all, and a throw rolls the acceptance back. `run` is
// null for a person's acceptance with no run.
export type OnAccept = (c: pg.ClientBase, x: { task: TaskId; task_type: string; input: unknown; run: AgentRunId | null }) => Promise<void>;

// Why control rejects a result its type's check accepts, by the task type's name, or null: an inbox report that calls an
// item done while the records say it still waits (inbox.ts).
export type Settled = (x: { task: TaskId; output: unknown }) => Promise<string | null>;

const DAY_MS = 86_400_000;

// tz: the control plane's time zone, an IANA name, whose day the daily cap and G-33 count: the entity's, the same as the
// loop's LoopConfig.tz. now: the clock, for tests. ownerKey: the owner's public key, which a research run's
// constraints read G-18's owner settings under; without it they say the limits are not recorded. review: a reviewer
// model as a port, which tests give. Production gives none: a result a reviewer must judge then waits for a reviewer
// run on a REVIEW_TYPE task, and that run's accepted verdict records it.
export function taskControl(cfg: {
	pool: pg.Pool;
	registry: Registry;
	policy: LadderPolicy;
	briefingCap: number;
	// What a run's briefing reads beside control's own rows (packages/control/briefings).
	briefing?: BriefingSources;
	review?: Reviewer;
	tz: string;
	caps: RoleCaps;
	draw?: () => number;
	now?: () => number;
	ownerKey?: KeyObject;
	onAccept?: Record<string, OnAccept>;
	settled?: Record<string, Settled>;
}) {
	const { pool, registry, policy } = cfg;
	const draw = cfg.draw ?? (() => randomInt(10_000));
	const now = cfg.now ?? Date.now;
	// The tasks whose briefing this process has built, so a queued task's next one counts no claim as read again.
	const briefed = new Set<string>();
	const stamp = () => new Date(now()).toISOString();
	const typeOf = (name: string, adhoc: { role: string; skill: string } | null) => typeNamed(registry, name, adhoc);

	// The task-type row of each registered type and of adhoc, by name. A task names its type by this row.
	async function sync(): Promise<Map<string, string>> {
		const names = [...registry.types.keys(), "adhoc"];
		// A type whose output the library holds carries its kind, and every type its output's report kind, which the
		// database's G-81 check reads as the type's result.
		const kinds = names.map((n) => registry.types.get(n)?.reusable_kind ?? null);
		const results = names.map((n) => registry.types.get(n)?.output.kind ?? null);
		await pool.query(
			`insert into task_type (id, name, automation_level, reusable_kind, result_kind) select id, name, 'per_business', kind, result from unnest($1::text[], $2::text[], $3::text[], $4::text[]) as x(id, name, kind, result)
			on conflict (name) do update set reusable_kind = excluded.reusable_kind, result_kind = excluded.result_kind
			where (task_type.reusable_kind, task_type.result_kind) is distinct from (excluded.reusable_kind, excluded.result_kind)`,
			[names.map(() => newId("task_type")), names, kinds, results],
		);
		return new Map((await pool.query("select id, name from task_type where name = any($1)", [names])).rows.map((r) => [r.name, r.id]));
	}

	// The task type's rung in one business, locked for this transaction. A first run there starts it at initialLevel.
	async function rung(c: pg.ClientBase, s: Scope, t: TaskType): Promise<Rung> {
		const read = async () => (await c.query(`select level, level_runs, level_accepted, incident from task_type_state where ${STATE} for update`, [s.task_type, s.entity, s.business])).rows[0];
		let r = await read();
		if (!r) {
			const elsewhere = (await c.query("select level from task_type_state where task_type = (select id from task_type where name = $1) and entity = $2 and coalesce(business, '') <> coalesce($3, '')", [s.task_type, s.entity, s.business])).rows.map((x) => x.level as Level);
			await c.query("insert into task_type_state (task_type, entity, business, level) select id, $2, $3, $4 from task_type where name = $1 on conflict do nothing", [s.task_type, s.entity, s.business, initialLevel(t.touches, elsewhere)]);
			r = await read();
		}
		return { level: r.level, runs: r.level_runs, accepted: r.level_accepted, incident: r.incident };
	}

	async function save(c: pg.ClientBase, s: Scope, r: Rung, judged: { accepted: boolean; usage_bps: number } | null) {
		await c.query(
			`update task_type_state set level = $4, level_runs = $5, level_accepted = $6, incident = $7, runs = runs + $8, accepted = accepted + $9, usage_bps = usage_bps + $10, changed_at = now()
			where ${STATE}`,
			[s.task_type, s.entity, s.business, r.level, r.runs, r.accepted, r.incident, judged ? 1 : 0, judged?.accepted ? 1 : 0, judged?.usage_bps ?? 0],
		);
	}

	// Each ladder effect gets its event; entering L2 files the improvement item that turns the task type into code.
	async function apply(c: pg.ClientBase, s: Scope, effects: readonly Effect[], r: Rung) {
		const w = { entity: s.entity, business: s.business };
		for (const e of effects) {
			if (e.kind === "promoted") await event(c, "task_type.promoted", w, { task_type: s.task_type, business: s.business, from: e.from, to: e.to });
			else if (e.kind === "demoted") await event(c, "task_type.demoted", w, { task_type: s.task_type, business: s.business, from: e.from, to: e.to, incident: e.incident, held: r.incident !== null });
			else {
				// The usage the agent has spent on the task type here is what code would save.
				const usage = Number((await c.query(`select usage_bps from task_type_state where ${STATE}`, [s.task_type, s.entity, s.business])).rows[0]?.usage_bps ?? 0);
				const at = stamp();
				await file(c, {
					...w,
					source: "ladder_l2",
					key: `ladder_l2/${s.task_type}/${s.business ?? "-"}`,
					task_type: s.task_type,
					problem: `${s.task_type} reached L2: an agent still does work a reviewer now samples`,
					evidence: { level: "L2" },
					proposed_change: "Turn it into code that passes the task type's evaluation set and replays its last runs with the same accepted outputs, so it can reach L3.",
					signals: [{ ref: `L2/${at}`, usage_bps: usage }],
					event: { task_type: s.task_type },
					at,
				});
			}
		}
	}

	// A child task past a fan-out cap: the database refused it, and the work goes to the supervisor of the parent's owner
	// as task.capped. The caps watchdog check reads the event and alerts the Platform lead.
	async function capped(x: { entity: string; type: string; owner: string; parent: string }, message: string): Promise<Refusal> {
		const p = (await pool.query("select business, owner_role from task where id = $1", [x.parent])).rows[0];
		const cap = /fan_out_cap (\w+)/.exec(message)![1]!;
		const to = await supervisorOf(pool, p.owner_role, p.business);
		await tx(pool, (c) => event(c, "task.capped", { entity: x.entity, business: p.business, task: x.parent, role: x.owner }, { parent: x.parent, cap, role: p.owner_role, task_type: x.type, owner: x.owner, to }));
		return refuse("fan_out_cap", `${message.slice(message.indexOf("fan_out_cap"))}; the work goes to the ${to.title}`);
	}

	// The per-role caps (docs/spec/14-operating-loop.md#scheduling-and-usage): a role creates at most
	// tasks_per_role_per_day tasks in the control plane's day, counted from the task.created events that name it as `by`,
	// and an owner holds at most open_tasks_per_role open tasks, whoever opened them. A lock per role, taken in one order,
	// makes one role's opens take turns. The caps the new task would pass, each named with the role at it.
	async function roleCaps(c: pg.ClientBase, x: { entity: string; owner: string; creator: string | null }): Promise<Hit[]> {
		const day = dayOf(now(), cfg.tz);
		for (const k of [`task.open ${x.owner}`, ...(x.creator ? [`task.by ${x.creator}`] : [])].sort()) await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [k]);
		const n = (
			await c.query(
				`select (select count(*) from task where owner_role = $1 and state in ('open', 'claimed', 'waiting'))::int as open,
				(select count(*) from event where entity = $2 and type = 'task.created' and payload ->> 'by' = $3 and at >= $4 and at < $5)::int as created`,
				[x.owner, x.entity, x.creator, ...[day, addDays(day, 1)].map((d) => new Date(zoned(d, "00:00", cfg.tz)).toISOString())],
			)
		).rows[0];
		const hits: Hit[] = [];
		if (x.creator && n.created >= cfg.caps.tasks_per_role_per_day) hits.push({ cap: "tasks_per_role_per_day", role: x.creator, day });
		if (n.open >= cfg.caps.open_tasks_per_role) hits.push({ cap: "open_tasks_per_role", role: x.owner, day });
		return hits;
	}

	// A task at a per-role cap goes to the supervisor of the role at it as task.capped, naming the task when it opened
	// anyway: P0 work, which only a P0 task type opens, and work no role created, are never refused by these caps.
	async function roleCapped(c: pg.ClientBase, x: { entity: string; business: string | null; owner: string; creator: string | null; type: string }, hits: readonly Hit[], task: string | null) {
		for (const h of hits) {
			const to = await supervisorOf(c, h.role, x.business);
			await event(c, "task.capped", { entity: x.entity, business: x.business, task, role: h.role }, { cap: h.cap, role: h.role, task_type: x.type, owner: x.owner, creator: x.creator, day: h.day, to, ...(task ? { task } : {}) });
		}
	}
	const exempt = (x: { priority: Priority; creator: string | null }) => x.priority === "P0" || x.creator === null;

	// G-53 (docs/spec/16-objectives-and-delivery.md#objectives): a task a role creates is planned, and cites the key result
	// it serves, one of an active objective of its own entity and business (lead decision L98 D19). P0 work and
	// maintenance, the work control opens itself with no creator (lead decision L94 D16 a), are exempt, as they are from
	// the role caps. A key result one cites is checked all the same.
	async function keyResult(q: Q, x: { entity: string; business: string | null; creator: string | null; priority: Priority; key_result?: string }): Promise<Refusal | null> {
		if (x.key_result === undefined) return exempt(x) ? null : refuse("no_key_result", `a planned ${x.priority} task cites the key result it serves (G-53)`);
		const kr = await q.query("select from key_result k join objective o on o.id = k.objective where k.id = $1 and o.state = 'active' and o.entity = $2 and o.business is not distinct from $3", [x.key_result, x.entity, x.business]);
		return kr.rowCount ? null : refuse("unknown_key_result", `${x.key_result} is not a key result of an active objective of ${x.business ?? "the company"} (G-53)`);
	}

	// G-33: a GM whose daily review of the business is recorded missed today creates no P1 to P3 task for it that day.
	async function missedReview(q: Q, x: { entity: string; business: string | null; creator: string | null; priority: Priority }): Promise<Refusal | null> {
		if (x.priority === "P0" || !x.business || !x.creator) return null;
		if (!(await q.query("select from role where id = $1 and business = $2 and name = 'gm'", [x.creator, x.business])).rowCount) return null;
		if (!(await reviewMissed(q, { entity: x.entity, business: x.business, tz: cfg.tz, at: now() }))) return null;
		return refuse("daily_review_missed", `the GM's daily review of ${x.business} is missed today, so it creates no ${x.priority} task for it until tomorrow`);
	}
	const roleRefusal = (hits: readonly Hit[]): Refusal =>
		refuse(hits[0]!.cap === "tasks_per_role_per_day" ? "fan_out_cap" : "wip_cap", hits.map((h) => `${h.role} is at its ${h.cap} cap for ${h.day}`).join("; ") + "; the work goes to its supervisor");

	// A task of a registered type, whose input its type's input schema accepts, in its type's priority class or a lower
	// one the caller asks for. A child task names its parent, and the database refuses one past a fan-out cap. creator is
	// the role that creates it, or null for work no role creates, such as control's own. `within` opens the task in the
	// caller's transaction, reading and writing through it, so the change that needs the task commits with it: an S1
	// ticket and its P0 task (packages/control/delivery).
	async function open(o: { type: string; entity: string; business: string | null; owner: string; creator: string | null; input: unknown; deadline: string; priority?: Priority; parent?: string; key_result?: string }, within?: pg.ClientBase): Promise<{ ok: true; task: string } | Refusal> {
		const t = registry.types.get(o.type);
		if (!t) return refuse("unknown_task_type", `${o.type} is not a registered task type`);
		const cls = taskClass(t, o.priority);
		if (!cls.ok) return cls;
		const x = { ...o, priority: cls.priority };
		const bad = validate(t.input, x.input);
		if (bad.length) return refuse("bad_input", bad.join("; "));
		const q = within ?? pool;
		const wrong = (await scoped(q, x.entity, { business: x.business })) ?? (x.parent ? await under(q, x, x.parent) : null) ?? (await rolesIn(q, x, [x.owner, x.creator])) ?? (await missedReview(q, x)) ?? (await keyResult(q, x));
		if (wrong) return wrong;
		const task = newId("task");
		const body = async (c: pg.ClientBase): Promise<Hit[]> => {
			const at = await roleCaps(c, x);
			if (at.length && !exempt(x)) {
				await roleCapped(c, x, at, null);
				return at;
			}
			await c.query("insert into task (id, business, task_type, owner_role, deadline, input, priority, parent, key_result) select $1, $2, id, $4, $5, $6, $7, $8, $9 from task_type where name = $3", [task, x.business, x.type, x.owner, x.deadline, x.input, x.priority, x.parent ?? null, x.key_result ?? null]);
			await event(c, "task.created", { entity: x.entity, business: x.business, task, role: x.owner }, { task, task_type: x.type, priority: x.priority, ...(x.creator ? { by: x.creator } : {}), ...(x.parent ? { parent: x.parent } : {}) });
			await roleCapped(c, x, at, task);
			return [];
		};
		let hits: Hit[];
		try {
			hits = await (within ? body(within) : tx(pool, body));
		} catch (e) {
			const m = (e as { message?: string }).message ?? "";
			if (x.parent && (e as { code?: string }).code === "23514" && m.includes("fan_out_cap")) return capped({ ...x, parent: x.parent }, m);
			throw e;
		}
		return hits.length ? roleRefusal(hits) : { ok: true, task };
	}

	// Work no task type fits. The third time the same work is opened in an entity, control files an improvement item
	// proposing a task type for it, once.
	async function openAdhoc(o: { entity: string; business: string | null; owner: string; creator: string | null; identity: string; skill: string; description: string; deadline: string; priority?: Priority; key_result?: string }): Promise<{ ok: true; task: string; nth: number; improvement: string | null } | Refusal> {
		let t: TaskType;
		try {
			t = registry.adhoc.type({ role: o.identity, skill: o.skill });
		} catch (e) {
			return refuse("bad_adhoc", (e as Error).message);
		}
		const cls = taskClass(t, o.priority);
		if (!cls.ok) return cls;
		const x = { ...o, priority: cls.priority };
		const key = x.description.length <= 500 ? adhocKey(x.identity, x.skill, x.description) : null;
		if (!key) return refuse("bad_input", "an adhoc task describes its work in words, in at most 500 characters");
		const wrong = (await scoped(pool, x.entity, { business: x.business })) ?? (await rolesIn(pool, x, [x.owner, x.creator])) ?? (await missedReview(pool, x)) ?? (await keyResult(pool, x));
		if (wrong) return wrong;
		const task = newId("task");
		const at = { ...x, type: "adhoc" };
		const out = await tx(pool, async (c) => {
			const w = { entity: x.entity, business: x.business, task, role: x.owner };
			const hits = await roleCaps(c, x);
			if (hits.length && !exempt(x)) {
				await roleCapped(c, at, hits, null);
				return hits;
			}
			await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`adhoc:${x.entity}:${key}`]);
			await c.query("insert into task (id, business, task_type, owner_role, deadline, input, priority, key_result) select $1, $2, id, $3, $4, $5, $6, $7 from task_type where name = 'adhoc'", [task, x.business, x.owner, x.deadline, { description: x.description }, x.priority, x.key_result ?? null]);
			await c.query("insert into adhoc_work (task, entity, role, skill, key_sha256, description) values ($1, $2, $3, $4, $5, $6)", [task, x.entity, x.identity, x.skill, key, x.description]);
			await event(c, "task.created", w, { task, task_type: "adhoc", skill: x.skill, adhoc_key: key, priority: x.priority, ...(x.creator ? { by: x.creator } : {}) });
			await roleCapped(c, at, hits, task);
			const same = (await c.query("select task from adhoc_work where entity = $1 and key_sha256 = $2 order by recorded_at, task", [x.entity, key])).rows.map((r) => r.task as string);
			let improvement: string | null = null;
			if (filesImprovement(same.length)) {
				const r = await file(c, {
					entity: x.entity,
					business: x.business,
					source: "adhoc_repeat",
					key: `adhoc/${key}`,
					adhoc_key: key,
					problem: `The same adhoc work ran ${same.length} times as ${x.identity} with skill ${x.skill}: ${x.description}`,
					evidence: { tasks: same },
					proposed_change: "Register a task type for this work, with its schemas, acceptance check, evaluation set and playbook.",
					signals: same.map((t) => ({ ref: t, usage_bps: 0 })),
					event: { adhoc_key: key, tasks: same },
					at: stamp(),
				});
				if (r.filed) improvement = r.item;
			}
			return { ok: true as const, task, nth: same.length, improvement };
		});
		return Array.isArray(out) ? roleRefusal(out) : out;
	}

	// The runner's request for a task, built from its registered type: skill, role, tier, tools, budget, sandbox and the
	// data classes its schemas declare, at the task's priority class. The prompt is the briefing: the playbook, the policy
	// summary and the task's input, then the sections control loads for the task's owner role, under the cap
	// (packages/control/briefings). The run is the task's entity's: a caller of another entity is refused.
	async function request(task: string, x: { entity: string; policy: string }): Promise<RunRequest | Refusal> {
		const r = (await pool.query("select t.id, t.business, t.owner_role, t.input, t.priority, tt.name, a.role, a.skill from task t join task_type tt on tt.id = t.task_type left join adhoc_work a on a.task = t.id where t.id = $1", [task])).rows[0];
		if (!r) return refuse("unknown_task", `no task ${task}`);
		const t = typeOf(r.name, r.role ? { role: r.role, skill: r.skill } : null);
		if (!t) return refuse("unknown_task_type", `${r.name} is not a registered task type`);
		const wrong = await scoped(pool, x.entity, { task });
		if (wrong) return wrong;
		if (!r.priority) return refuse("no_priority", `task ${task} has no priority class`);
		// The runner reads no verdicts, so it asks here whether the task is due a run, before any briefing is built.
		if (!(await isDue(pool, task)))
			return refuse("not_due", `task ${task} is due no run: it is closed, a run of it is going, waits for its verdict or was accepted, its S1 ticket waits for triage, or it has used its ${MAX_RUNS} runs`);
		const loaded = await projections(pool, { entity: x.entity, task, role: r.owner_role, budget: t.budget, now: now() }, cfg.briefing, !briefed.has(task));
		briefed.add(task);
		// A research team run carries the company's budget and resource constraints in the fixed part (G-84).
		const research = RESEARCH_SKILLS.includes(t.skill) ? await researchSection(pool, x.entity as LegalEntityId, new Date(now()).toISOString() as Instant, cfg.briefingCap, cfg.ownerKey ?? null) : null;
		if (research && !research.ok) return refuse("constraints_over_share", `the research constraints are ${research.tokens} tokens, over their share of ${research.share}`);
		const b = compose({ fixed: fixedPart(t, { id: task, input: r.input }, [x.policy, research?.text ?? ""]), sections: sections(loaded), cap: cfg.briefingCap });
		if (!b.ok) return refuse("briefing_over_cap", `the briefing's fixed part is ${b.fixed} tokens${b.tokens > b.fixed ? `, and ${b.tokens} with the note naming the sections left out` : ""}, over the cap of ${cfg.briefingCap}`);
		return {
			task,
			task_type: t.name,
			task_type_sha256: t.sha256,
			role: r.owner_role,
			identity: t.role,
			entity: x.entity,
			business: r.business,
			skill: t.skill,
			tier: t.tier,
			priority: r.priority,
			estimate_bps: t.budget.usage_bps,
			sandbox: t.sandbox,
			tools: t.tools,
			data_classes: t.touches.data_classes,
			prompt: b.briefing.text,
			maxTurns: t.budget.calls,
			...(t.adhoc ? { borrowed: borrowable(t, registry.types.values()).map((x) => ({ task_type: x.name, task_type_sha256: x.sha256, tools: x.tools })) } : {}),
		};
	}

	// Judges a finished run's result (G-34) and counts it on the ladder, in one transaction with task.judged. A result
	// that fails its output schema is rejected before any reviewer is asked. The verdict is recorded only at the level
	// the rung holds when it is written: a level that changed since the read drops the verdict, and the run is judged
	// again, once. A run already judged, also by a concurrent call that recorded first, returns its recorded verdict.
	// One verdict, written with its rung under the level it was judged at: task_acceptance, the ladder's count,
	// task.judged, then for an accepted result the type's onAccept, and for an accepted review the reviewed run's own
	// verdict; for a rejected one the improvement item; then the ladder's effects. Null when a concurrent call recorded
	// the run first. `failedReview` names the spent review task when the verdict is its `review_failed` rejection (L81).
	// That is no verdict on the work, so the reviewed type's ladder neither moves nor counts it, and the improvement item
	// goes to the review type, against the review task.
	type Judged = { run: string; task: string; claimant: string; input: unknown; output: unknown; usage_bps: number };
	async function record(c: pg.ClientBase, s: Scope, t: TaskType, before: Rung, j: Judged, v: Exclude<Verdict, { via: "person" } | { via: "awaiting_review" }>, level: Level, failedReview?: string): Promise<Effect[] | null> {
		const draw_bps = v.via === "sample" || v.via === "reviewer" ? v.draw : null;
		const inserted = await c.query(
			`insert into task_acceptance (run, task, task_type, claimant, via, accepted, reason, reviewer, draw_bps, level, usage_bps)
			select $1, $2, id, $4, $5, $6, $7, $8, $9, $10, $11 from task_type where name = $3 on conflict (run) do nothing`,
			[j.run, j.task, s.task_type, j.claimant, v.via, v.accepted, v.reason, v.via === "reviewer" ? v.reviewer : null, draw_bps, level, j.usage_bps],
		);
		if (!inserted.rowCount) return null;
		const w = { entity: s.entity, business: s.business, task: j.task, role: j.claimant };
		const closed = v.accepted && (await close(c, j.task));
		// adhoc never steps the ladder: a reviewer accepts every adhoc result, whatever its stats.
		const next = t.adhoc || failedReview ? { rung: before, effects: [] } : step(before, { kind: "judged", accepted: v.accepted }, policy);
		if (!failedReview) await save(c, s, next.rung, { accepted: v.accepted, usage_bps: j.usage_bps });
		await event(c, "task.judged", w, { run: j.run, task: j.task, task_type: s.task_type, via: v.via, accepted: v.accepted, level, ...(draw_bps === null ? {} : { draw_bps }), ...(v.reason ? { reason: v.reason.slice(0, 500) } : {}) });
		if (closed) await event(c, "task.done", w, { task: j.task, run: j.run });
		if (v.accepted && s.task_type === REVIEW_TYPE) await reviewed(c, { reviewer: j.claimant, input: j.input as ReviewInput, verdict: j.output as ReviewVerdict });
		if (v.accepted) await cfg.onAccept?.[s.task_type]?.(c, { task: j.task as TaskId, task_type: s.task_type, input: j.input, run: j.run as AgentRunId });
		if (failedReview) await file(c, rejection({ ...s, task_type: REVIEW_TYPE }, failedReview, "control's judging pass", v.reason, await runsUsage(c, s.entity, [failedReview]), stamp()));
		else if (!v.accepted) await file(c, rejection(s, j.run, `its ${v.via}`, v.reason, j.usage_bps, stamp()));
		await apply(c, s, next.effects, next.rung);
		return next.effects;
	}

	// A task reaches done on its first accepted result (14's acceptance): an open, claimed or waiting task moves, before
	// the acceptance's events take the chain heads, so the row lock comes first as on every path that locks both. True
	// when it moved; the caller then records task.done after task.judged (G-70). A rejection never calls it.
	const close = async (c: pg.ClientBase, task: string) => ((await c.query("update task set state = 'done' where id = $1 and state in ('open', 'claimed', 'waiting')", [task])).rowCount ?? 0) > 0;

	// A run and its task, as judging reads them.
	const runRow = async (q: Q, run: string) =>
		(
			await q.query(
				`select a.role as claimant, a.finished_at, a.entity as run_entity, ${ENTITY} as entity, t.id as task, t.business, t.input, tt.name, w.role, w.skill, coalesce(u.used_bps, u.estimate_bps, 0) as usage_bps
				from agent_run a join task t on t.id = a.task join task_type tt on tt.id = t.task_type left join business b on b.id = t.business left join adhoc_work w on w.task = t.id left join plan_usage u on u.run = a.id where a.id = $1`,
				[run],
			)
		).rows[0];

	// An accepted review's verdict, recorded as the reviewed run's acceptance in the review's own transaction: via
	// reviewer, by the review run's role, at the level the reviewed type holds now, with the draw that sent it to
	// review. A reviewer who is the claimant is refused, and a run already judged records nothing again.
	async function reviewed(c: pg.ClientBase, x: { reviewer: string; input: ReviewInput; verdict: ReviewVerdict }, failedReview?: string) {
		const r = await runRow(c, x.input.run);
		const t = r && typeOf(r.name, r.role ? { role: r.role, skill: r.skill } : null);
		if (!r || !t) throw new Error(`the review names ${x.input.run}, which is no run of a registered task type`);
		if (r.claimant === x.reviewer) throw new SelfReview(`${x.reviewer} may not accept its own result`);
		const s: Scope = { task_type: r.name, entity: r.entity, business: r.business };
		const before = await rung(c, s, t);
		const v = { via: "reviewer" as const, accepted: x.verdict.accepted, reason: x.verdict.reason, reviewer: x.reviewer, draw: x.input.draw_bps ?? null };
		await record(c, s, t, before, { run: x.input.run, task: r.task, claimant: r.claimant, input: r.input, output: null, usage_bps: Number(r.usage_bps) }, v, before.level, failedReview);
	}

	// A run a reviewer must judge, where no reviewer port is given: one REVIEW_TYPE task per run, opened in the reviewed
	// task's business for an independent reviewer that is not the claimant, with the reviewed input and result. A second
	// call finds the first. The run stays unjudged until the review run's verdict is accepted, or the review fails (L80).
	async function park(s: Scope, t: TaskType, x: { run: string; claimant: string; input: unknown; output: unknown; tier: Tier; draw: number | null }): Promise<{ ok: true; review: string } | Refusal> {
		const rt = registry.types.get(REVIEW_TYPE);
		if (!rt) return refuse("no_review_type", `${REVIEW_TYPE} is not a registered task type`);
		if (rt.tier !== x.tier) return refuse("no_review_tier", `${t.name} is reviewed at ${x.tier}, and ${REVIEW_TYPE} runs at ${rt.tier}`);
		const wider = t.touches.data_classes.filter((d) => !rt.touches.data_classes.includes(d));
		if (wider.length) return refuse("review_data_class", `${t.name} touches ${wider.join(", ")}, which ${REVIEW_TYPE} does not`);
		return tx(pool, async (c) => {
			await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`review:${x.run}`]);
			const had = (await c.query("select t.id from task t join task_type y on y.id = t.task_type where y.name = $1 and t.input ->> 'run' = $2", [REVIEW_TYPE, x.run])).rows[0];
			if (had) return { ok: true as const, review: String(had.id) };
			const owner = (await c.query("select id from role where business is null and name = 'independent_reviewer' and id <> $1 order by id limit 1", [x.claimant])).rows[0]?.id;
			if (!owner) return refuse("no_reviewer", `no independent reviewer but ${x.claimant}, whose run it is, can review run ${x.run}`);
			const input: ReviewInput = { run: x.run, task_type: t.name, tier: x.tier, ...(x.draw === null ? {} : { draw_bps: x.draw }), input: JSON.stringify(x.input), output: JSON.stringify(x.output) };
			const o = await open({ type: REVIEW_TYPE, entity: s.entity, business: s.business, owner: String(owner), creator: null, input, deadline: new Date(now() + DAY_MS).toISOString() }, c);
			return o.ok ? { ok: true as const, review: o.task } : o;
		});
	}

	const resultOf = async (run: string, t: TaskType) => (await pool.query("select body from task_report where run = $1 and kind = $2 order by n desc limit 1", [run, t.output.kind])).rows[0]?.body;

	// Why the records a result answers for do not bear it out, though it passed its schema, or null. It comes before the
	// task type's own check and before any reviewer is asked.
	async function unmetOf(entity: string, r: { name: string; task: string }, run: string, t: TaskType, output: unknown): Promise<Verdict | null> {
		// G-81: a result of a kind the library holds needs its search record. G-83: an update task's result is met only once
		// the venture records the new version, as the database's own check decides.
		const held = (t.reusable_kind ? await reuseProblem(pool, entity, { run, task: r.task, result: t.output.kind }) : null) ?? (await updateProblem(pool, r.name, r.task));
		if (held) return { via: "library", accepted: false, reason: held };
		// G-54: a ticket task's result is met only once its ticket moved, as migration 0066's trigger holds the acceptance.
		const unmoved = (await pool.query("select ticket_task_problem($1) as p", [r.task])).rows[0]?.p ?? null;
		if (unmoved) return { via: "check", accepted: false, reason: UNMOVED[unmoved] ?? unmoved };
		const open = (await cfg.settled?.[r.name]?.({ task: r.task as TaskId, output })) ?? null;
		return open ? { via: "check", accepted: false, reason: open } : null;
	}

	// What a trial's result comes to (G-36's shadow stage, L157): its schema, the records it answers for as the trial's own
	// calls left them, and its type's check. A reviewer's or a person's judgment waits for the canary. Null for a run that
	// attached no result of its type's kind. control/tools/trial.ts asks it before it rolls the trial's work back.
	async function judgeTrial(run: string): Promise<{ accepted: boolean; reason: string | null } | null> {
		const r = await runRow(pool, run);
		const t = r && registry.types.get(r.name);
		const output = t && (await resultOf(run, t));
		if (!t || output === undefined) return null;
		const unmet = validate(t.output.schema, output).length ? null : await unmetOf(r.entity, r, run, t, output);
		const v = unmet ?? (await judge({ type: t, level: "L1", input: r.input, output, claimant: r.claimant, policy, registry, draw, review: null }));
		return v.via === "awaiting_review" || v.via === "person" || v.accepted ? { accepted: true, reason: null } : { accepted: false, reason: v.reason };
	}

	async function judgeRun(run: string): Promise<{ ok: true; verdict: Verdict; level: Level; effects: Effect[]; review?: string } | Refusal> {
		const judged = async () => {
			const x = (await pool.query("select row_to_json(x) as v from task_acceptance x where x.run = $1", [run])).rows[0]?.v;
			return x && { ok: true as const, verdict: recorded(x), level: x.level as Level, effects: [] };
		};
		const r = await runRow(pool, run);
		if (!r) return refuse("unknown_run", `no run ${run} with a task`);
		const t = typeOf(r.name, r.role ? { role: r.role, skill: r.skill } : null);
		if (!t) return refuse("unknown_task_type", `${r.name} is not a registered task type`);
		if (!r.finished_at) return refuse("run_open", `run ${run} has not finished`);
		const earlier = await judged();
		if (earlier) return earlier;
		// The ladder's scope is the task's entity, and the run must have been recorded under it.
		if (!r.run_entity) return refuse("run_without_entity", `run ${run} names no entity`);
		if (r.run_entity !== r.entity) return refuse("entity_mismatch", `run ${run} was recorded under ${r.run_entity}, and its task belongs to ${r.entity ?? "no entity"}`);
		const s: Scope = { task_type: r.name, entity: r.entity, business: r.business };
		const output = await resultOf(run, t);
		const unmet = output === undefined || validate(t.output.schema, output).length ? null : await unmetOf(s.entity, r, run, t, output);
		// G-36: a run of a key still in its canary is reviewed as at L1, whatever rung its type holds.
		const canary = await inCanary(pool, run);
		for (let round = 0; round < 2; round++) {
			const level = await tx(pool, async (c) => (await rung(c, s, t)).level);
			let verdict: Verdict;
			try {
				verdict =
					output === undefined
						? { via: "schema", accepted: false, reason: `the run attached no ${t.output.kind}` }
						: (unmet ?? (await judge({ type: t, level: canary ? "L1" : level, input: r.input, output, claimant: r.claimant, policy, registry, draw, review: cfg.review ?? null })));
			} catch (e) {
				if (e instanceof SelfReview) return refuse("self_review", e.message);
				throw e;
			}
			if (verdict.via === "person") return refuse("waiting_on_person", `${t.name} is accepted by ${verdict.waiting_on}`);
			if (verdict.via === "awaiting_review") {
				const p = await park(s, t, { run, claimant: r.claimant, input: r.input, output, tier: verdict.tier, draw: verdict.draw });
				return p.ok ? { ok: true, verdict, level, effects: [], review: p.review } : p;
			}
			const v = verdict;
			let out: { ok: true; verdict: Verdict; level: Level; effects: Effect[] } | Refusal | "level_changed" | "lost";
			try {
				out = await tx(pool, async (c) => {
					const before = await rung(c, s, t);
					if (before.level !== level) return "level_changed" as const;
					if (v.via === "reviewer" && !(await c.query("select from role where id = $1", [v.reviewer])).rowCount) return refuse("unknown_reviewer", `the reviewer ${v.reviewer} is not a role id`);
					const effects = await record(c, s, t, before, { run, task: r.task, claimant: r.claimant, input: r.input, output, usage_bps: Number(r.usage_bps) }, v, level);
					return effects ? { ok: true as const, verdict: v, level, effects } : ("lost" as const);
				});
			} catch (e) {
				// A review run whose role is the reviewed run's claimant: nothing of the review is recorded.
				if (e instanceof SelfReview) return refuse("self_review", e.message);
				throw e;
			}
			if (out === "lost") return (await judged())!;
			if (out !== "level_changed") return out;
		}
		return refuse("level_changed", `${t.name} changed level twice while run ${run} was judged; judge it again`);
	}

	// control's judging pass (G-34): each finished run of the entity that attached its type's result, with no verdict and
	// no review task yet, judged once, oldest first. A person accepts the types whose file names one, so their runs wait
	// for that person. Each refusal comes back for the caller to log, and its run is judged again on the next pass.
	async function judgeFinished(entity: string, limit = 50): Promise<{ judged: string[]; awaiting: string[]; refused: { run: string; reason: string }[]; failed: string[] }> {
		const person = [...registry.types.values()].filter((t) => t.acceptance.kind === "person").map((t) => t.name);
		const runs = (
			await pool.query(
				`select a.id from agent_run a join task t on t.id = a.task join task_type y on y.id = t.task_type
				where a.entity = $1 and a.finished_at is not null and y.name <> all($2::text[])
				and exists (select from task_report p where p.run = a.id and p.kind = y.result_kind)
				and not exists (select from task_acceptance x where x.run = a.id)
				and not exists (select from task v join task_type vy on vy.id = v.task_type where vy.name = $3 and v.input ->> 'run' = a.id)
				order by a.finished_at, a.id limit $4`,
				[entity, person, REVIEW_TYPE, limit],
			)
		).rows.map((r) => String(r.id));
		const out = { judged: [] as string[], awaiting: [] as string[], refused: [] as { run: string; reason: string }[], failed: [] as string[] };
		for (const run of runs) {
			const j = await judgeRun(run);
			if (!j.ok) out.refused.push({ run, reason: j.reason });
			else (j.verdict.via === "awaiting_review" ? out.awaiting : out.judged).push(run);
		}
		// Then 14's redo rule ends each spent task: its runs used, none accepted, its newest failed or rejected. The task's
		// `failed` state and task.failed commit together, once (L72); the rejection's improvement item was filed when it was
		// judged. A spent review rejects the run it reviews as it fails (L80), so no run waits on a failed review.
		const spent = (await pool.query(`select t.id from task t left join business b on b.id = t.business where ${ENTITY} = $1 and ${SPENT}`, [entity, MAX_RUNS])).rows.map((r) => String(r.id));
		for (const task of spent) out.failed.push(...(await fail(task)));
		return out;
	}

	// A spent task fails, under its row's lock, taken alone so the check after it reads what committed meanwhile. A spent
	// review also rejects the run it reviews, `review_failed` by the review's owner, in the same transaction (L80), so 14's
	// redo rule runs that run's task again, or fails it here once the rejection spends it. Both rows lock before any event.
	// The tasks it failed.
	async function fail(task: string): Promise<string[]> {
		return tx(pool, async (c) => {
			const lock = (id: string) => c.query("select from task where id = $1 for no key update", [id]);
			const spent = async (id: string) =>
				(await c.query(`select t.business, t.owner_role, t.input, tt.name, ${ENTITY} as entity, ${RUNS}::int as runs from task t join task_type tt on tt.id = t.task_type left join business b on b.id = t.business where t.id = $1 and ${SPENT}`, [id, MAX_RUNS])).rows[0];
			const end = async (id: string, t: { business: string | null; owner_role: string; name: string; entity: string; runs: number }) => {
				await c.query("update task set state = 'failed' where id = $1", [id]);
				await event(c, "task.failed", { entity: t.entity, business: t.business, task: id, role: t.owner_role }, { task: id, task_type: t.name, runs: t.runs });
			};
			await lock(task);
			const t = await spent(task);
			if (!t) return [];
			const review: ReviewInput | null = t.name === REVIEW_TYPE ? t.input : null;
			const of: string | undefined = review ? (await c.query("select task from agent_run where id = $1", [review.run])).rows[0]?.task : undefined;
			if (of) await lock(of);
			await end(task, t);
			if (!review || !of) return [task];
			await reviewed(c, { reviewer: t.owner_role, input: review, verdict: { run: review.run, accepted: false, reason: "review_failed" } }, task);
			const u = await spent(of);
			if (!u) return [task];
			await end(of, u);
			return [task, of];
		});
	}

	// A person's acceptance of a task (G-34): for a task type whose file says a person accepts it, and for a task of a
	// type outside the registry, which the owner accepts. It names no run and moves no ladder. The person is never the
	// task's owner role, and belongs to the entity or to the task's business. The owner's console session, when the owner
	// decides in the console, goes on task.judged as on every console command's event (docs/spec/17-audit-and-transcripts.md).
	// `run` names the run whose result the person judged, as the console's form does; without it, the task's newest
	// result is judged. The task row is locked for the decision, so of two decisions on one result the second is refused
	// `already_judged`, and a decision on a result a newer run replaced is refused `stale_result`.
	async function acceptByPerson(x: { task: string; run?: string; by: string; accepted: boolean; reason: string | null; session?: OwnerSession }): Promise<{ ok: true } | Refusal> {
		const r = (
			await pool.query(
				`select t.owner_role, t.business, t.input, tt.name, ${ENTITY} as entity, exists (select from adhoc_work w where w.task = t.id) as adhoc
				from task t join task_type tt on tt.id = t.task_type left join business b on b.id = t.business where t.id = $1`,
				[x.task],
			)
		).rows[0];
		if (!r) return refuse("unknown_task", `no task ${x.task}`);
		const t = registry.types.get(r.name);
		if (r.adhoc || (t && t.acceptance.kind !== "person")) return refuse("not_person_accepted", `a person does not accept ${r.name} results`);
		if (!r.entity) return refuse("no_entity", `task ${x.task} has no business and no task.created event`);
		const person = t && t.acceptance.kind === "person" ? t.acceptance.role : "owner";
		const by = (await pool.query("select r.name, r.business, b.entity from role r left join business b on b.id = r.business where r.id = $1", [x.by])).rows[0];
		if (!by) return refuse("unknown_reviewer", `${x.by} is not a role id`);
		if (x.by === r.owner_role) return refuse("self_review", `${x.by} owns task ${x.task} and may not accept it`);
		// A role over a business is its business's entity's, as rolesIn reads it; a role over none has no entity of record.
		if (by.entity && by.entity !== r.entity) return refuse("entity_mismatch", `role ${x.by} belongs to ${by.entity}, not ${r.entity}`);
		if (by.name !== person || (by.business !== null && by.business !== r.business)) return refuse("wrong_person", `${r.name} is accepted by the ${person}`);
		// G-81: a person accepts a result the library holds only with the task's search record.
		const reuse = x.accepted && t?.reusable_kind ? await reuseProblem(pool, r.entity, { run: null, task: x.task, result: t.output.kind }) : null;
		if (reuse) return refuse(reuse, `a ${t!.reusable_kind} result is accepted only with a library search record (G-81)`);
		return tx(pool, async (c): Promise<{ ok: true } | Refusal> => {
			// The task's row first, alone: a read in the locking statement keeps the snapshot it took before the wait, and would
			// miss a decision that committed meanwhile. Then the task's newest result, the run that reported it, and whether
			// an acceptance was recorded since it: a result of the type's kind, or for a type outside the registry any report
			// but a library search record.
			await c.query("select from task where id = $1 for no key update", [x.task]);
			const now = (
				await c.query(
					`select t.state, n.run, exists (select from task_acceptance a where a.task = t.id and a.recorded_at >= n.recorded_at) as judged
					from task t join task_type y on y.id = t.task_type
					left join lateral (select p.run, p.recorded_at from task_report p where p.task = t.id and p.kind <> 'library.search' and p.kind = coalesce(y.result_kind, p.kind) order by p.recorded_at desc, p.run desc, p.n desc limit 1) n on true
					where t.id = $1`,
					[x.task],
				)
			).rows[0];
			if (now.state === "done") return refuse("already_judged", `task ${x.task} is done: an acceptance already covers its result`);
			if (!["open", "claimed", "waiting"].includes(now.state)) return refuse("not_open", `task ${x.task} is ${now.state}`);
			if (x.run !== undefined && x.run !== now.run) return refuse("stale_result", now.run ? `task ${x.task}'s newest result is run ${now.run}'s, not ${x.run}'s` : `task ${x.task} has no result of run ${x.run}`);
			if (now.run && now.judged) return refuse("already_judged", `an acceptance of task ${x.task} already covers run ${now.run}'s result`);
			await c.query("insert into task_acceptance (task, task_type, claimant, via, accepted, reason, reviewer, usage_bps) select $1, id, $3, 'person', $4, $5, $6, 0 from task_type where name = $2", [x.task, r.name, r.owner_role, x.accepted, x.reason, x.by]);
			const closed = x.accepted && (await close(c, x.task));
			const w = { entity: r.entity, business: r.business, task: x.task, role: x.by };
			await event(c, "task.judged", w, { task: x.task, task_type: r.name, via: "person", accepted: x.accepted, by: x.by, ...(x.reason ? { reason: x.reason.slice(0, 500) } : {}), ...(x.session ? { session: x.session } : {}) });
			if (closed) await event(c, "task.done", w, { task: x.task });
			if (x.accepted) await cfg.onAccept?.[r.name]?.(c, { task: x.task as TaskId, task_type: r.name, input: r.input, run: null });
			// A person's rejection, the owner's included, is an owner correction of the work, and saves what the task's runs cost.
			if (!x.accepted) await file(c, rejection({ task_type: r.name, entity: r.entity, business: r.business }, x.task, `the ${by.name}`, x.reason, await runsUsage(c, r.entity, [x.task]), stamp()));
			return { ok: true };
		});
	}

	// An incident, the incident review's decision, or a replay of the code built for an L2 task type. Only a review of the
	// incident that holds the task type releases it, by a role that has never claimed one of its runs. One incident moves a
	// task type once in a business.
	async function ladder(s: Scope, e: Exclude<LadderEvent, { kind: "judged" }>, by: string | null, finding?: string): Promise<{ ok: true; level: Level; effects: Effect[] } | Refusal> {
		const t = registry.types.get(s.task_type);
		if (!t) return refuse("unknown_task_type", `${s.task_type} is not a registered task type`);
		if (e.kind === "incident_reviewed" && !by) return refuse("no_reviewer", "an incident review names its reviewer");
		const wrong = await scoped(pool, s.entity, { business: s.business });
		if (wrong) return wrong;
		return tx(pool, async (c) => {
			const before = await rung(c, s, t);
			if (e.kind === "incident_reviewed") {
				if (e.ref !== before.incident) return refuse("wrong_incident", before.incident ? `${s.task_type} is held by incident ${before.incident}` : `${s.task_type} is not held`);
				if (!(await c.query("select from role where id = $1", [by])).rowCount) return refuse("unknown_reviewer", `${by} is not a role id`);
				const claimed = await c.query(
					`select from agent_run a join task t on t.id = a.task where t.task_type = (select id from task_type where name = $1) and a.role = $2
					union all select from task_acceptance where task_type = (select id from task_type where name = $1) and claimant = $2 limit 1`,
					[s.task_type, by],
				);
				if (claimed.rowCount) return refuse("self_review", `${by} has claimed runs of ${s.task_type} and may not review its incident`);
			}
			if (e.kind === "incident" && (e.ref === before.incident || (await c.query("select from event where entity = $1 and type = 'task_type.incident_reviewed' and payload ->> 'task_type' = $2 and payload ->> 'incident' = $3 and business is not distinct from $4", [s.entity, s.task_type, e.ref, s.business])).rowCount))
				return refuse("already_recorded", `incident ${e.ref} already moved ${s.task_type} here`);
			const next = step(before, e, policy);
			await save(c, s, next.rung, null);
			if (e.kind === "incident_reviewed") await event(c, "task_type.incident_reviewed", { entity: s.entity, business: s.business, role: by }, { task_type: s.task_type, business: s.business, incident: e.ref, ...(finding ? { finding } : {}) });
			if (e.kind === "incident")
				await file(c, {
					entity: s.entity,
					business: s.business,
					source: "incident",
					key: `incident/${s.task_type}/${s.business ?? "-"}`,
					task_type: s.task_type,
					problem: `${s.task_type} had a ${e.class} incident, ${e.ref}`,
					evidence: { task_type: s.task_type, incident: e.ref, class: e.class },
					proposed_change: "Find the incident's cause, and change the task type's playbook, schemas, check or code so it cannot happen again.",
					signals: [{ ref: e.ref, usage_bps: 0 }],
					event: { task_type: s.task_type, incident: e.ref },
					at: stamp(),
				});
			await apply(c, s, next.effects, next.rung);
			return { ok: true as const, level: next.rung.level, effects: next.effects };
		});
	}

	return { sync, open, openAdhoc, request, judgeRun, judgeTrial, judgeFinished, acceptByPerson, ladder };
}
