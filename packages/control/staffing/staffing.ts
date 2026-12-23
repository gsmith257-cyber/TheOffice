// Staffing on Postgres (build plan PR-12c, docs/spec/06-agents-and-models.md#hiring-workers, gate G-38).
// packages/core/staffing decides every rule. This module loads what a rule needs under the chain heads, runs it, and
// writes the outcome and its event in one transaction, as office_control. A request beyond the hiring manager's own
// authority is an authority action request of kind `staffing.request`, routed, decided and escalated by
// packages/control/authority like any other; this module files it and applies an approval in the decision's transaction.
//
// Lock order: every transaction calls lock_chain_heads() before it locks or writes a row, as authority does.
import { createHash } from "node:crypto";
import type pg from "pg";
import { canonical } from "../../core/authority/digest.ts";
import { ROLE_TITLES, type RoleTitle } from "../../core/authority/kinds.ts";
import { type ActionRequestId, type LegalEntityId, newId, type RoleId, type StaffingRequestId, type TaskId } from "../../core/ids.ts";
import {
	amountOf,
	type ApplyRefusal,
	type AssignRefusal,
	assignRefusal,
	capOf,
	type Decider,
	type Department,
	forecastBps,
	type Holder,
	type HireRefusal,
	hireRefusal,
	hiredTitle,
	holderKey,
	isIdle,
	type Layers,
	managerTitle,
	moves,
	needOf,
	nextWorkerState,
	type Policy,
	parseInput,
	poolOf,
	raiseFor,
	type RouteRefusal,
	routeRequest,
	type StaffingFacts,
	type StaffingTerms,
	type Target,
	type WorkerState,
	tierOf,
} from "../../core/staffing/staffing.ts";
import { checkHire, type Registry, type Tier } from "../../core/tasks/registry.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { readAccounts } from "../../runner/ledger.ts";
import { usedBps, weekStart } from "../../runner/usage.ts";
import { type Authority, type Refusal as AuthorityRefusal, type DecisionMade, type OwnerSession, withSession } from "../authority/authority.ts";

export type Refusal =
	| "unknown_role"
	| "unknown_route"
	| "wrong_entity"
	| "unknown_worker"
	| "unknown_request"
	| "wrong_state"
	| "not_controller"
	| "already_answered"
	| "facts_mismatch"
	| "invalid_input"
	| "not_manager"
	| "pool_short"
	| "no_task_types"
	| "unknown_task_type"
	| "skill_mismatch"
	| HireRefusal
	| RouteRefusal
	| AssignRefusal;
export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: Refusal | AuthorityRefusal };

export type Config = {
	pool: pg.Pool;
	entity: LegalEntityId;
	authority: Authority;
	// The task-type registry: a hire's task types must name its skill, and its tier is their highest.
	registry: Registry;
	// The operating policy's staffing section and the route's Workers share (parsePolicy).
	policy: Policy;
};

class Refused extends Error {
	readonly reason: Refusal | AuthorityRefusal;
	constructor(reason: Refusal | AuthorityRefusal) {
		super(reason);
		this.reason = reason;
	}
}
const refuse = (reason: Refusal | AuthorityRefusal): never => {
	throw new Refused(reason);
};

type Db = pg.PoolClient;
const iso = (t: number | Date) => new Date(t).toISOString() as Instant;
const sha256 = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex");
const holderOf = (r: { business: string | null; department: string | null }): Holder => (r.business ? { kind: "venture", business: r.business } : { kind: "department", department: r.department as Department });
const columns = (h: Holder) => (h.kind === "venture" ? { business: h.business, department: null } : { business: null, department: h.department });
// The week a route's usage counts in, as the runner's ledger reads it: to the reset its tool last reported, or the
// last seven days with no report.
const WEEK_START = "case when a.week_resets_at is null then $2::timestamptz - interval '7 days' when a.week_resets_at > $2 then a.week_resets_at - interval '7 days' else a.week_resets_at end";
// A worker's open tasks, and when its last task was created.
const WORK = `(select count(*) from task t where t.owner_role = w.role and t.state in ('open', 'claimed', 'waiting'))::integer as open_tasks,
	(select max(e.at) from task t join event e on e.correlation = t.id and e.type = 'task.created' where t.owner_role = w.role) as last_created`;

async function event(c: pg.ClientBase, entity: LegalEntityId, type: string, business: string | null, payload: object, role: string | null): Promise<void> {
	await c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6)", [newId("event"), type, entity, business, payload, role]);
}

// Every non-retired worker with what decides whether it is idle: it has an open task, or the time of its last task or,
// with none, of its hire.
async function workRows(c: pg.Pool | pg.ClientBase, entity: LegalEntityId): Promise<{ role: RoleId; business: string | null; state: WorkerState; allowance_bps: number; open_tasks: number; last_task: number }[]> {
	const rows = (await c.query(`select w.role, w.business, w.state, w.allowance_bps, w.hired_at, ${WORK} from worker w where w.entity = $1 and w.state <> 'retired' order by w.role collate "C"`, [entity])).rows;
	return rows.map((r) => ({ role: r.role, business: r.business, state: r.state, allowance_bps: r.allowance_bps, open_tasks: r.open_tasks, last_task: Math.max(r.hired_at.getTime(), r.last_created ? r.last_created.getTime() : 0) }));
}

// Automatic retirement: each non-retired worker with no open task and no task for `days` days of elapsed time on
// control's clock (`at`, an instant, so no time zone enters) retires, and its allowance returns to its holder, since
// retired workers leave every allowance sum. `only` limits it to the roles the watchdog named. The caller holds the
// chain heads in its transaction.
export async function retireIdle(c: pg.ClientBase, entity: LegalEntityId, at: Instant, days: number, only?: readonly string[]): Promise<RoleId[]> {
	const out: RoleId[] = [];
	for (const w of await workRows(c, entity)) {
		if ((only && !only.includes(w.role)) || !isIdle(w, Date.parse(at), days)) continue;
		const to = nextWorkerState(w.state, "idle");
		if (!to) continue;
		await c.query("update worker set state = $3, retired_at = $2, retired_reason = 'idle' where role = $1 and state = $4", [w.role, at, to, w.state]);
		await event(c, entity, "worker.retired", w.business, { worker: w.role, reason: "idle", returned_bps: w.allowance_bps, last_task: iso(w.last_task) }, null);
		out.push(w.role);
	}
	return out;
}

// What the watchdog's staffing check reads (docs/spec/14-operating-loop.md#watchdog): each worker's last task, now for one
// with an open task, and each routed request waiting on the CEO or the owner with whether the Controller answered.
export async function watchStaffing(c: pg.Pool | pg.ClientBase, entity: LegalEntityId, at: Instant) {
	const workers = (await workRows(c, entity)).map((w) => ({ role: w.role as string, business: w.business, last_task: w.open_tasks > 0 ? Date.parse(at) : w.last_task }));
	const requests = (
		await c.query(
			`select r.id, r.filed_at, exists (select from staffing_input i where i.staffing_request = r.id) as answered from staffing_request r join action_request q on q.id = r.action_request
			where r.entity = $1 and q.state = 'pending_approval' and (select h.approvers from approval_hop h where h.action_request = q.id order by h.hop desc limit 1) && array['ceo', 'owner']
			order by r.id collate "C"`,
			[entity],
		)
	).rows.map((r) => ({ id: String(r.id), opened: (r.filed_at as Date).getTime(), answered: r.answered === true }));
	return { workers, requests };
}

export function staffing(cfg: Config) {
	const { pool, entity, policy } = cfg;

	async function tx<T>(body: (c: Db) => Promise<T>, db?: Db): Promise<Outcome<T>> {
		const c = db ?? (await pool.connect());
		// Its own transaction runs under READ COMMITTED whatever the session's default, since the staffing triggers
		// refuse a write under any other level.
		const [open, keep, undo] = db ? ["savepoint staffing", "release savepoint staffing", "rollback to savepoint staffing"] : ["begin isolation level read committed", "commit", "rollback"];
		try {
			await c.query(open);
			await c.query("select lock_chain_heads()");
			const value = await body(c);
			await c.query(keep);
			return { ok: true, value };
		} catch (e) {
			await c.query(undo);
			if (e instanceof Refused) return { ok: false, reason: e.reason };
			throw e;
		} finally {
			if (!db) c.release();
		}
	}

	async function who(c: Db, role: RoleId): Promise<{ title: RoleTitle; business: string | null }> {
		const r = (await c.query("select name, business from role where id = $1", [role])).rows[0];
		if (!r || !(ROLE_TITLES as readonly unknown[]).includes(r.name)) return refuse("unknown_role");
		return { title: r.name, business: r.business };
	}

	async function ownVenture(c: Db, business: string): Promise<void> {
		if ((await c.query("select entity from business where id = $1", [business])).rows[0]?.entity !== entity) refuse("wrong_entity");
	}

	// The holder is this entity's, and the role acts for it: its venture's GM, or its department's lead.
	async function managerOf(c: Db, role: RoleId, h: Holder): Promise<void> {
		if (h.kind === "venture") await ownVenture(c, h.business);
		const w = await who(c, role);
		const own = w.title === managerTitle(h) && w.business === (h.kind === "venture" ? h.business : null);
		if (!own) refuse("not_manager");
	}

	async function routeOpen(c: Db, route: string): Promise<void> {
		if (!(await c.query("select from plan_account where id = $1 and removed is null", [route])).rowCount) refuse("unknown_route");
	}

	async function layersOf(c: Db, route: string): Promise<Layers> {
		const a = (await c.query("select holder, business, department, director, pool, amount_bps from staffing_allowance where entity = $1 and route = $2", [entity, route])).rows;
		const w = (await c.query("select role, business, department, allowance_bps from worker where entity = $1 and route = $2 and state <> 'retired'", [entity, route])).rows;
		// Each supervised venture's director, on any route: the CEO pool is no supervisor.
		const s = (await c.query("select distinct business, pool from staffing_allowance where entity = $1 and holder = 'venture' and pool is not null", [entity])).rows;
		return {
			route,
			share_bps: policy.workers_share_bps,
			directors: a.filter((r) => r.holder === "director").map((r) => ({ director: r.director, amount_bps: r.amount_bps })),
			ventures: a.filter((r) => r.holder === "venture").map((r) => ({ business: r.business, pool: r.pool, amount_bps: r.amount_bps })),
			departments: a.filter((r) => r.holder === "department").map((r) => ({ department: r.department, amount_bps: r.amount_bps })),
			workers: w.map((r) => ({ role: r.role, holder: holderOf(r), allowance_bps: r.allowance_bps })),
			supervisors: s.map((r) => ({ business: r.business, director: r.pool })),
		};
	}

	async function workersOf(c: Db, h: Holder): Promise<number> {
		const k = columns(h);
		return (await c.query("select count(*)::integer as n from worker where entity = $1 and state <> 'retired' and business is not distinct from $2 and department is not distinct from $3", [entity, k.business, k.department])).rows[0].n;
	}

	// A hire's skill and task types, and its tier: the highest its task types name.
	function hireTerms(x: { skill: string; task_types: readonly string[] }): Tier {
		const fit = checkHire(cfg.registry, x);
		if (!fit.ok) return refuse(fit.reason);
		return tierOf(x.task_types.map((t) => cfg.registry.types.get(t)!.tier)) as Tier;
	}

	// Set a holder's allowance on a route, and a venture's pool.
	async function setAllowance(c: Db, t: Target, route: string, amount: number, by: RoleId, at: Instant): Promise<void> {
		const k = t.kind === "venture" ? [t.business, null, null, t.pool] : t.kind === "department" ? [null, t.department, null, null] : [null, null, t.director, null];
		await c.query(
			`insert into staffing_allowance (entity, route, holder, business, department, director, pool, amount_bps, set_by, set_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
			on conflict (entity, route, holder, (coalesce(business, department, director))) do update set pool = excluded.pool, amount_bps = excluded.amount_bps, set_by = excluded.set_by, set_at = excluded.set_at`,
			[entity, route, t.kind, ...k, amount, by, at],
		);
	}

	type Filed = Partial<Omit<StaffingTerms, "holder" | "request" | "act">> & { act: StaffingTerms["act"] | "resize" | "retire" | "assign"; requester: RoleId; at: Instant; holder: Holder | null; director?: string | null; worker?: RoleId; facts?: StaffingFacts; action_request?: ActionRequestId };
	async function file(c: Db, id: StaffingRequestId, f: Filed): Promise<void> {
		const k = f.holder ? columns(f.holder) : { business: null, department: null };
		await c.query(
			`insert into staffing_request (id, business, requester, entity, department, director, act, worker, skill, task_types, tier, allowance_bps, route, justification, decider, need_bps, facts, action_request, filed_at)
			values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
			[id, k.business, f.requester, entity, k.department, f.director ?? null, f.act, f.worker ?? null, f.skill ?? null, f.task_types ?? null, f.tier ?? null, f.allowance_bps ?? null, f.route ?? null, f.justification ?? null, f.decider ?? "self", f.need_bps ?? null, f.facts ?? null, f.action_request ?? null, f.at],
		);
	}

	async function hireWorker(c: Db, x: { holder: Holder; skill: string; task_types: readonly string[]; tier: Tier; route: string; allowance_bps: number; manager: RoleId; request: StaffingRequestId; by: RoleId; at: Instant; session?: OwnerSession | undefined }): Promise<RoleId> {
		const k = columns(x.holder);
		const role = newId("role") as RoleId;
		// Every hired worker runs as its own identity (roles/README.md).
		await c.query("insert into role (id, business, name) values ($1, $2, $3)", [role, k.business, hiredTitle(x.skill)]);
		await c.query(
			`insert into worker (role, entity, business, department, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at)
			values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $13, $10, $11, $12)`,
			[role, entity, k.business, k.department, x.skill, x.task_types, x.tier, x.route, x.allowance_bps, x.manager, x.request, x.at, nextWorkerState("none", "hired")],
		);
		await event(c, entity, "worker.hired", k.business, { worker: role, staffing_request: x.request, holder: holderKey(x.holder), skill: x.skill, task_types: x.task_types, tier: x.tier, route: x.route, allowance_bps: x.allowance_bps, ...withSession(x.session) }, x.by);
		return role;
	}

	const decided = (c: Db, business: string | null, payload: Record<string, unknown>, by: RoleId) => event(c, entity, "staffing.decided", business, payload, by);

	// The CEO's and a director's allocations: a director pool, a venture's or a department's staffing allowance, each
	// inside the unassigned part of the layer above and never below what the layer under it holds.
	// A venture's `pool` names the director whose pool it joins, or null for the CEO pool, which only the CEO may change.
	// A move takes the venture's allowance on every route it holds one into that pool, in this transaction.
	async function assign(x: { by: RoleId; target: { kind: "director"; director: RoleId } | { kind: "venture"; business: string; pool?: RoleId | null } | { kind: "department"; department: Department }; route: string; amount_bps: number; at: Instant }): Promise<Outcome<StaffingRequestId>> {
		return tx(async (c) => {
			await routeOpen(c, x.route);
			const w = await who(c, x.by);
			const layers = await layersOf(c, x.route);
			const t = x.target;
			if (t.kind === "venture") await ownVenture(c, t.business);
			const named = t.kind === "director" ? t.director : t.kind === "venture" ? t.pool : null;
			if (named && (await who(c, named)).title !== "director") refuse("unknown_role");
			// Without a pool named, a venture stays in the pool it is in (poolOf), or the CEO pool on its first assignment.
			const target: Target = t.kind === "venture" ? { kind: "venture", business: t.business, pool: t.pool === undefined ? poolOf(layers, t.business) : t.pool } : t;
			const others = t.kind === "venture" ? (await c.query("select route from staffing_allowance where entity = $1 and business = $2 and route <> $3 order by route collate \"C\"", [entity, t.business, x.route])).rows : [];
			const elsewhere = await Promise.all(others.map((r) => layersOf(c, r.route)));
			const why = assignRefusal({ by: w.title, role: x.by, target, amount_bps: x.amount_bps, layers, elsewhere });
			if (why) refuse(why);
			await setAllowance(c, target, x.route, x.amount_bps, x.by, x.at);
			const carried = elsewhere.filter((l) => moves(l, target)).map((l) => ({ route: l.route, amount_bps: amountOf(l, target) }));
			for (const m of carried) await setAllowance(c, target, m.route, m.amount_bps, x.by, x.at);
			const id = newId("staffing_request") as StaffingRequestId;
			const holder: Holder | null = t.kind === "director" ? null : t.kind === "venture" ? { kind: "venture", business: t.business } : t;
			// The director a director pool names, or the pool a venture is in after the assignment.
			const director = target.kind === "director" ? target.director : target.kind === "venture" ? target.pool : null;
			await file(c, id, { act: "assign", requester: x.by, holder, director, allowance_bps: x.amount_bps, route: x.route, at: x.at });
			const key = t.kind === "director" ? `director:${t.director}` : holderKey(holder as Holder);
			await decided(c, holder ? columns(holder).business : null, { staffing_request: id, act: "assign", decider: "self", by: x.by, holder: key, route: x.route, amount_bps: x.amount_bps, ...(target.kind === "venture" ? { pool: target.pool, carried } : {}) }, x.by);
			return id;
		});
	}

	// A hire the hiring manager decides alone: inside the holder's unassigned allowance, the worker cap and the tier cap.
	// The decision record names the manager (docs/spec/06-agents-and-models.md#who-decides-a-hire).
	async function hire(x: { by: RoleId; holder: Holder; skill: string; task_types: readonly string[]; route: string; allowance_bps: number; at: Instant }): Promise<Outcome<{ request: StaffingRequestId; worker: RoleId }>> {
		return tx(async (c) => {
			const tier = hireTerms(x);
			await routeOpen(c, x.route);
			await managerOf(c, x.by, x.holder);
			const why = hireRefusal({ holder: x.holder, tier, allowance_bps: x.allowance_bps, workers: await workersOf(c, x.holder), layers: await layersOf(c, x.route), policy: policy.staffing });
			if (why) refuse(why);
			const id = newId("staffing_request") as StaffingRequestId;
			await file(c, id, { act: "hire", requester: x.by, holder: x.holder, skill: x.skill, task_types: x.task_types, tier, allowance_bps: x.allowance_bps, route: x.route, at: x.at });
			await decided(c, columns(x.holder).business, { staffing_request: id, act: "hire", decider: "self", by: x.by, holder: holderKey(x.holder), route: x.route, allowance_bps: x.allowance_bps }, x.by);
			const worker = await hireWorker(c, { ...x, tier, manager: x.by, request: id });
			return { request: id, worker };
		});
	}

	// The worker's row, and its holder's manager acting on it.
	async function own(c: Db, by: RoleId, worker: RoleId) {
		const w = (await c.query("select * from worker where role = $1 and entity = $2 for update", [worker, entity])).rows[0];
		if (!w) return refuse("unknown_worker");
		if (w.state === "retired") return refuse("wrong_state");
		const holder = holderOf(w);
		await managerOf(c, by, holder);
		return { w, holder };
	}

	async function resize(x: { by: RoleId; worker: RoleId; allowance_bps: number; at: Instant }): Promise<Outcome<StaffingRequestId>> {
		return tx(async (c) => {
			const { w, holder } = await own(c, x.by, x.worker);
			const why = hireRefusal({ holder, tier: w.tier, allowance_bps: x.allowance_bps, replaces_bps: w.allowance_bps, workers: 0, layers: await layersOf(c, w.route), policy: policy.staffing });
			if (why) refuse(why);
			// A paused worker whose allowance rises is active again (docs/spec/03-domain-model.md#worker-lifecycle).
			const state = (x.allowance_bps > w.allowance_bps && nextWorkerState(w.state, "allowance_raised")) || w.state;
			await c.query("update worker set allowance_bps = $2, state = $3 where role = $1", [x.worker, x.allowance_bps, state]);
			const id = newId("staffing_request") as StaffingRequestId;
			await file(c, id, { act: "resize", requester: x.by, holder, worker: x.worker, allowance_bps: x.allowance_bps, route: w.route, at: x.at });
			await decided(c, w.business, { staffing_request: id, act: "resize", decider: "self", by: x.by, worker: x.worker }, x.by);
			await event(c, entity, "worker.resized", w.business, { worker: x.worker, staffing_request: id, from_bps: w.allowance_bps, to_bps: x.allowance_bps }, x.by);
			return id;
		});
	}

	// The hiring manager retires a worker. Its allowance returns to the venture's or department's.
	async function retire(x: { by: RoleId; worker: RoleId; at: Instant }): Promise<Outcome<StaffingRequestId>> {
		return tx(async (c) => {
			const { w, holder } = await own(c, x.by, x.worker);
			const to = nextWorkerState(w.state, "retired_by_manager") ?? refuse("wrong_state");
			await c.query("update worker set state = $3, retired_at = $2, retired_reason = 'manager' where role = $1", [x.worker, x.at, to]);
			const id = newId("staffing_request") as StaffingRequestId;
			await file(c, id, { act: "retire", requester: x.by, holder, worker: x.worker, route: w.route, at: x.at });
			await decided(c, w.business, { staffing_request: id, act: "retire", decider: "self", by: x.by, worker: x.worker }, x.by);
			await event(c, entity, "worker.retired", w.business, { worker: x.worker, staffing_request: id, reason: "manager", returned_bps: w.allowance_bps }, x.by);
			return id;
		});
	}

	// G-38: the numbers the CEO decides on, from the usage ledger and the staffing tables, read in the filing's
	// transaction under the chain heads.
	async function factsOf(c: Db, request: StaffingRequestId, h: Holder, at: Instant): Promise<StaffingFacts> {
		const now = Date.parse(at);
		const ids = (await c.query("select id from plan_account where removed is null")).rows.map((r) => r.id);
		const routes = (await readAccounts(c, now, ids)).map((a) => {
			const used = usedBps(a, now);
			// A reset more than seven days ahead names no week, as with no report (usage.ts weekStart).
			const resets = weekStart(a, now) === null ? null : a.reported!.week_resets_at;
			return { route: a.id as string, used_bps: used, forecast_bps: forecastBps(used, resets, now), week_resets_at: resets === null ? null : iso(resets), workers_share_bps: policy.workers_share_bps };
		});
		const rows = (
			await c.query(
				`select s.route, s.holder, s.business, s.department, s.director, s.pool, s.amount_bps,
				coalesce((select sum(w.allowance_bps) from worker w where w.entity = s.entity and w.route = s.route and w.state <> 'retired'
					and w.business is not distinct from s.business and w.department is not distinct from s.department), 0)::integer as assigned,
				coalesce((select sum(coalesce(p.used_bps, p.estimate_bps)) from plan_usage p join agent_run r on r.id = p.run join worker w on w.role = r.role join plan_account a on a.id = p.account
					where p.account = s.route and w.entity = s.entity and w.business is not distinct from s.business and w.department is not distinct from s.department and p.reserved_at > ${WEEK_START}), 0)::integer as used
				from staffing_allowance s where s.entity = $1`,
				[entity, new Date(now)],
			)
		).rows;
		const ventures = (d: string, route: string) => rows.filter((r) => r.holder === "venture" && r.pool === d && r.route === route);
		const allowances = rows
			.map((r) => {
				const holder = r.holder === "director" ? `director:${r.director}` : holderKey(holderOf(r));
				const under = r.holder === "director" ? ventures(r.director, r.route) : [];
				const assigned = r.holder === "director" ? under.reduce((a, v) => a + v.amount_bps, 0) : r.assigned;
				const used = r.holder === "director" ? under.reduce((a, v) => a + v.used, 0) : r.used;
				return { route: String(r.route), holder, amount_bps: r.amount_bps as number, assigned_bps: assigned as number, used_bps: used as number };
			})
			.sort((a, b) => (a.route + "\u0000" + a.holder < b.route + "\u0000" + b.holder ? -1 : 1));
		const k = columns(h);
		const workers = (
			await c.query(
				`select w.role, count(*) filter (where a.accepted)::integer as accepted, coalesce(sum(a.usage_bps), 0)::integer as usage
				from worker w left join task_acceptance a on a.claimant = w.role
				where w.entity = $1 and w.state <> 'retired' and w.business is not distinct from $2 and w.department is not distinct from $3 group by w.role order by w.role collate "C"`,
				[entity, k.business, k.department],
			)
		).rows.map((r) => ({ worker: String(r.role), accepted: r.accepted as number, usage_bps: r.usage as number }));
		// Zero while paid overage is off: the most the treasury policy in force lets inference cost in cash.
		const cash = (await c.query("select document ->> 'paid_inference_overage_cents_per_month' as cap from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0]?.cap;
		return { request, as_of: at, routes, allowances, workers, cash_cost_cents: cash ? Number(cash) : 0 };
	}

	// A request beyond the manager's own authority: more allowance, or a hire it cannot decide alone. control computes
	// its decider and its StaffingFacts under the chain heads and files it as an authority action request in the same
	// transaction, so it is routed, decided and escalated on authority's one path.
	async function request(x: {
		by: RoleId;
		task: TaskId;
		act: "hire" | "allowance";
		holder: Holder;
		skill?: string | undefined;
		task_types?: readonly string[] | undefined;
		route: string;
		allowance_bps: number;
		justification: { accepted_per_month: number; queued_tasks: number };
		expires_at: Instant;
		at: Instant;
	}): Promise<Outcome<{ request: StaffingRequestId; action_request: ActionRequestId; decider: Decider }>> {
		return tx(async (c) => {
			const hiring = x.act === "hire" ? { skill: x.skill ?? "", task_types: x.task_types ?? [] } : null;
			const tier = hiring ? hireTerms(hiring) : null;
			await routeOpen(c, x.route);
			await managerOf(c, x.by, x.holder);
			const layers = await layersOf(c, x.route);
			const need = needOf({ act: x.act, holder: x.holder, allowance_bps: x.allowance_bps, layers });
			const routed = routeRequest({ holder: x.holder, tier, need_bps: need, hire: hiring !== null, workers: await workersOf(c, x.holder), layers, policy: policy.staffing });
			if (!routed.ok) return refuse(routed.reason);
			const id = newId("staffing_request") as StaffingRequestId;
			const facts = await factsOf(c, id, x.holder, x.at);
			// The venture's pool director, the only director who may decide it, is stored on the request and in its terms.
			const director = x.holder.kind === "venture" ? poolOf(layers, x.holder.business) : null;
			const terms: StaffingTerms = { request: id, act: x.act, holder: x.holder, requester: x.by, skill: hiring?.skill ?? null, task_types: hiring?.task_types ?? [], tier, allowance_bps: x.allowance_bps, route: x.route, need_bps: need, decider: routed.decider, director, justification: x.justification, facts_sha256: sha256(facts) };
			const business = columns(x.holder).business;
			const ready = await cfg.authority.prepare({ requester: x.by, task: x.task, draft: { kind: "staffing.request", entity, business, expires_at: x.expires_at, staffing: id }, at: x.at }, undefined, terms);
			if (!ready.ok) return refuse(ready.reason);
			const sub = await ready.value(c);
			if (!sub.ok) return refuse(sub.reason);
			await file(c, id, { act: x.act, requester: x.by, holder: x.holder, ...(hiring ? { skill: hiring.skill, task_types: hiring.task_types } : {}), tier, allowance_bps: x.allowance_bps, route: x.route, justification: x.justification, decider: routed.decider, director, need_bps: need, facts, action_request: sub.value.request, at: x.at });
			await event(c, entity, "staffing.requested", business, { staffing_request: id, action_request: sub.value.request, act: x.act, decider: routed.decider, need_bps: need, holder: holderKey(x.holder), route: x.route, approvers: sub.value.approvers }, x.by);
			return { request: id, action_request: sub.value.request, decider: routed.decider };
		});
	}

	// The Controller's input (G-38): the snapshot's numbers, unchanged, and a recommendation. A trigger compares them too.
	async function input(x: { by: RoleId; request: StaffingRequestId; input: unknown; at: Instant }): Promise<Outcome<null>> {
		const p = parseInput(x.input);
		if (!p.ok) return { ok: false, reason: "invalid_input" };
		return tx(async (c) => {
			if ((await who(c, x.by)).title !== "controller") refuse("not_controller");
			const r = (await c.query("select r.facts, r.business, q.state from staffing_request r join action_request q on q.id = r.action_request where r.id = $1 and r.entity = $2", [x.request, entity])).rows[0];
			if (!r) return refuse("unknown_request");
			if (r.state !== "pending_approval") refuse("wrong_state");
			if ((await c.query("select from staffing_input where staffing_request = $1", [x.request])).rowCount) refuse("already_answered");
			if (canonical(p.value.facts) !== canonical(r.facts)) refuse("facts_mismatch");
			await c.query("insert into staffing_input (staffing_request, controller, facts, recommendation, reason, recorded_at) values ($1, $2, $3, $4, $5, $6)", [x.request, x.by, p.value.facts, p.value.recommendation, p.value.reason, x.at]);
			await event(c, entity, "specialist.consulted", r.business, { staffing_request: x.request, consult: "controller_input", recommendation: p.value.recommendation }, x.by);
			return null;
		});
	}

	// An approved request moves the allowances by what it needs now and hires, or, approved by the owner on its own
	// route, waits for the policy change. The title that decided moves the pools, not the one filed: a director's request
	// escalated to the CEO is topped up from the CEO pool, and the owner deciding one escalated to it acts as the CEO
	// would. Every refusal is typed, so the trigger's sums never meet a write past them.
	type Applied = { applied: "hired" | "raised" | "policy_change" | null; worker: RoleId | null };
	async function apply(c: Db, t: StaffingTerms, d: DecisionMade<"staffing.request">): Promise<{ ok: true; value: Applied } | { ok: false; reason: ApplyRefusal }> {
		// The apply writes in the decider's transaction, so it is refused, typed, where the staffing triggers would refuse.
		if ((await c.query("select current_setting('transaction_isolation') as level")).rows[0].level !== "read committed") return { ok: false, reason: "not_read_committed" };
		const layers = await layersOf(c, t.route);
		const decider: Decider = d.title === "director" ? "director" : d.title === "owner" && t.decider === "owner" ? "owner" : "ceo";
		const raise = raiseFor({ decider, terms: t, layers });
		if (!raise.ok) return raise.reason === "policy_change" ? { ok: true, value: { applied: "policy_change", worker: null } } : { ok: false, reason: raise.reason };
		if (raise.value.director) await setAllowance(c, { kind: "director", director: raise.value.director.director }, t.route, raise.value.director.to, d.approver, d.at);
		if (raise.value.need_bps > 0) await setAllowance(c, t.holder.kind === "venture" ? { kind: "venture", business: t.holder.business, pool: poolOf(layers, t.holder.business) } : t.holder, t.route, raise.value.holder_to, d.approver, d.at);
		if (t.act !== "hire") return { ok: true, value: { applied: "raised", worker: null } };
		if ((await workersOf(c, t.holder)) + 1 > capOf(t.holder, policy.staffing)) return { ok: false, reason: "worker_cap" };
		const worker = await hireWorker(c, { holder: t.holder, skill: t.skill as string, task_types: t.task_types, tier: t.tier as Tier, route: t.route, allowance_bps: t.allowance_bps, manager: t.requester as RoleId, request: t.request as StaffingRequestId, by: d.approver, at: d.at, session: d.session });
		return { ok: true, value: { applied: "hired", worker } };
	}

	// authority runs this in the transaction of every decision on a staffing request, whatever path decided it: the
	// agents' decide tool, the owner's Approvals page, or a direct call. An approval applies first, and a refused apply
	// undoes the decision, so the request stays open for a rejection. Each decision records staffing.decided, with the
	// owner's console session when the owner decided.
	cfg.authority.onDecision("staffing.request", async (c, d) => {
		const done = d.state === "approved" ? await apply(c, d.action.terms, d) : { ok: true as const, value: { applied: null, worker: null } };
		if (done.ok) await decided(c, d.action.business, { staffing_request: d.action.staffing, action_request: d.request, outcome: d.state, by: d.approver, ...done.value, ...withSession(d.session) }, d.approver);
		return done;
	});

	return {
		assign,
		hire,
		resize,
		retire,
		request,
		input,
		retireIdle: (x: { at: Instant }, db?: Db) => tx((c) => retireIdle(c, entity, x.at, policy.staffing.idle_days_before_retirement), db).then((r) => (r.ok ? r.value : [])),
	};
}

export type Staffing = ReturnType<typeof staffing>;
