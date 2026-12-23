// control's side of objectives, key results and tickets (build plan PR-12d, docs/spec/16-objectives-and-delivery.md),
// as office_control. Each change commits with its objective.transitioned or ticket.transitioned event in one
// transaction (G-70). The rules are in packages/core/objectives and packages/core/tickets; migration 0025's triggers
// refuse the same changes when a caller skips this module.
import type pg from "pg";
import { newId } from "../../core/ids.ts";
import { metricNamed, readMetric, readMetrics, syncRegistry, VIEWS } from "../../core/metrics/registry.ts";
import { approverOf, checkObjective, type Department, type KeyResultInput, type Level, setterOf, verdict } from "../../core/objectives/objectives.ts";
import { type Actor, type Breaks, checkSeverity, dueAt, holdsCheckout, type Kind, KINDS, may, mayFile, needsP0, p0Work, type Severity, SOURCES, type Source, type TicketEvent, type TicketPolicy, type TicketState, type TicketView } from "../../core/tickets/tickets.ts";
import type { OwnerSession } from "../authority/authority.ts";
import { supervisorOf, type taskControl } from "../tasks/tasks.ts";

export type Refusal = { ok: false; reason: string; message: string };
const refuse = (reason: string, message: string): Refusal => ({ ok: false, reason, message });
class Refused extends Error {
	readonly refusal: Refusal;
	constructor(refusal: Refusal) {
		super(refusal.message);
		this.refusal = refusal;
	}
}
export type DeliveryPolicy = { tickets: TicketPolicy; accountability: { kr_data_max_age_days: number } };
// A ticket to file, and the filed ticket.
export type Filing = { entity: string; business: string; by: string | null; kind: Kind; severity: Severity; breaks: Breaks[]; summary: string; source: Source; found_by: string; evidence: Record<string, unknown>; key_result: string | null; at: string };
export type Filed = { ok: true; ticket: string; p0_task: string | null; checkout_held: boolean };
type Tasks = Pick<ReturnType<typeof taskControl>, "open">;
// The registered task type of an S1's P0 task (task-types/developer/fix_s1_ticket.json).
export const P0_TASK_TYPE = "developer.fix_s1_ticket";
const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());
const CLOSED = ["commercially_closed", "financially_closed"];
const TERMINAL_TASK = ["done", "failed", "cancelled"];
// The task types of a ticket's stages (release-tasks.ts opens them), each with the states of the ticket it waits in.
const STAGE_TASKS: Readonly<Record<string, readonly TicketState[]>> = {
	"qa.triage_ticket": ["new"],
	"developer.fix_ticket": ["triaged", "in_progress", "in_review", "verifying"],
	"qa.review_fix": ["in_review"],
	"qa.verify_ticket": ["verifying"],
};
// A ticket's merge request in its venture's project, by GitLab's number: what a review and the executor's merge need.
const MERGE_REQUEST = /^!([1-9][0-9]{0,8})$/;

export function delivery(cfg: { pool: pg.Pool; tasks: Tasks; policy: DeliveryPolicy }) {
	const { pool } = cfg;

	async function tx<T>(body: (c: pg.PoolClient) => Promise<T>): Promise<T | Refusal> {
		const c = await pool.connect();
		try {
			await c.query("begin");
			const v = await body(c);
			await c.query("commit");
			return v;
		} catch (e) {
			await c.query("rollback").catch(() => {});
			if (e instanceof Refused) return e.refusal;
			throw e;
		} finally {
			c.release();
		}
	}
	// tx's body on a caller's open transaction, in a savepoint: the change commits with the caller's own rows, and a
	// refusal leaves none of it (the agent tools' ticket moves, packages/control/tools, G-70).
	async function txIn<T>(c: pg.PoolClient, body: (c: pg.PoolClient) => Promise<T>): Promise<T | Refusal> {
		await c.query("savepoint delivery_move");
		try {
			const v = await body(c);
			await c.query("release savepoint delivery_move");
			return v;
		} catch (e) {
			await c.query("rollback to savepoint delivery_move");
			if (e instanceof Refused) return e.refusal;
			throw e;
		}
	}
	// An objective's or a ticket's event names it in its payload: an event correlates only tasks and cases.
	const event = (c: pg.ClientBase, type: string, x: { entity: string; business: string | null; role: string | null; task?: string }, payload: Record<string, unknown>) =>
		c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6, $7)", [newId("event"), type, x.entity, x.business, payload, x.role, x.task ?? null]);

	// A role as an actor, refused unless it exists and any business it belongs to is the entity's.
	async function actor(q: pg.ClientBase, entity: string, role: string): Promise<NonNullable<Actor>> {
		const r = (await q.query("select r.id, r.name, r.business, b.entity from role r left join business b on b.id = r.business where r.id = $1", [role])).rows[0];
		if (!r) throw new Refused(refuse("unknown_role", `no role ${role}`));
		if (r.business && r.entity !== entity) throw new Refused(refuse("entity_mismatch", `role ${role} belongs to another entity`));
		return { role: r.id, title: r.name, business: r.business };
	}
	async function venture(q: pg.ClientBase, entity: string, business: string): Promise<void> {
		const r = (await q.query("select entity from business where id = $1", [business])).rows[0];
		if (!r) throw new Refused(refuse("unknown_business", `no business ${business}`));
		if (r.entity !== entity) throw new Refused(refuse("entity_mismatch", `business ${business} belongs to another entity`));
	}

	// A registered metric's reading as of a time, for a venture or, with no business, the whole company, which progress
	// and the verdict at the deadline read. The registry computes the value from its records, so nobody types it (G-44,
	// docs/spec/16-objectives-and-delivery.md).
	async function recordReading(x: { entity: string; business: string | null; metric: string; as_of: string }): Promise<{ ok: true; value: number } | Refusal> {
		if (!metricNamed(x.metric)) return refuse("unregistered_metric", `no registered metric ${x.metric}`);
		return tx(async (c) => {
			if (x.business) await venture(c, x.entity, x.business);
			await syncRegistry(c, [x.metric]);
			const { value } = await readMetric(c, x.metric, { entity: x.entity, business: x.business }, "-infinity", x.as_of);
			await c.query("insert into metric_reading (metric, entity, business, value, as_of) values ($1, $2, $3, $4, $5)", [x.metric, x.entity, x.business, value, x.as_of]);
			return { ok: true as const, value };
		});
	}

	// Objectives -----------------------------------------------------------------------------------------------------

	// G-53: the level's setter proposes a draft with its key results, in one transaction.
	async function propose(x: { entity: string; by: string; level: Level; department: Department | null; business: string | null; parent: string | null; statement: string; deadline: string; key_results: readonly KeyResultInput[]; at: string }): Promise<{ ok: true; objective: string; key_results: string[] } | Refusal> {
		return tx(async (c) => {
			if (x.business) await venture(c, x.entity, x.business);
			const by = await actor(c, x.entity, x.by);
			if (by.title !== setterOf(x.level, x.department) || (x.level === "venture" && by.business !== x.business)) throw new Refused(refuse("not_setter", `the ${setterOf(x.level, x.department)} sets a ${x.level} objective`));
			const parent = x.parent ? (await c.query("select deadline from objective where id = $1 and entity = $2", [x.parent, x.entity])).rows[0] : null;
			if (x.parent && !parent) throw new Refused(refuse("unknown_parent", `no objective ${x.parent}`));
			// A key result names a metric of the registry: a row of the metric table alone has no query to read it by.
			const bad = checkObjective(x, (m) => metricNamed(m) !== undefined, x.at, parent ? iso(parent.deadline) : null);
			if (bad) throw new Refused(refuse(bad.reason, bad.message));
			await syncRegistry(c, [...new Set(x.key_results.map((k) => k.metric))]);
			const id = newId("objective");
			await c.query(
				"insert into objective (id, entity, business, level, department, parent, statement, owner_role, deadline, proposed_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
				[id, x.entity, x.business, x.level, x.department, x.parent, x.statement, x.by, x.deadline, x.at],
			);
			const krs: string[] = [];
			for (const k of x.key_results) {
				const kr = newId("key_result");
				await c.query("insert into key_result (id, objective, metric, baseline, target, deadline) values ($1, $2, $3, $4, $5, $6)", [kr, id, k.metric, k.baseline, k.target, k.deadline]);
				krs.push(kr);
			}
			await event(c, "objective.transitioned", { entity: x.entity, business: x.business, role: x.by }, { objective: id, from: "none", to: "draft", key_results: krs });
			return { ok: true as const, objective: id, key_results: krs };
		});
	}

	type Objective = { id: string; entity: string; business: string | null; level: Level; state: string; deadline: Date; owner_role: string };
	async function objective(c: pg.ClientBase, entity: string, id: string): Promise<Objective> {
		const o = (await c.query("select id, entity, business, level, state, deadline, owner_role from objective where id = $1 for update", [id])).rows[0];
		if (!o || o.entity !== entity) throw new Refused(refuse("unknown_objective", `no objective ${id}`));
		return o;
	}
	// The level above: the owner for a company objective, the CEO for a department's, and for a venture's the director
	// whose staffing pool holds the venture (tasks.ts supervisorOf, C-1), or the CEO while no pool holds it.
	async function approver(c: pg.ClientBase, o: Objective, by: NonNullable<Actor>): Promise<void> {
		const above = o.level === "venture" ? await supervisorOf(c, o.owner_role, o.business) : null;
		const title = approverOf(o.level, above?.title === "director");
		if (by.title !== title || (title === "director" && by.role !== above?.role)) throw new Refused(refuse("not_approver", `the ${title} approves and drops a ${o.level} objective`));
	}

	async function approve(x: { entity: string; objective: string; by: string; at: string; session?: OwnerSession | undefined }): Promise<{ ok: true } | Refusal> {
		return tx(async (c) => {
			const o = await objective(c, x.entity, x.objective);
			if (o.state !== "draft") throw new Refused(refuse("wrong_state", `objective ${o.id} is ${o.state}`));
			await approver(c, o, await actor(c, x.entity, x.by));
			await c.query("update objective set state = 'active', approved_by = $2, started_at = $3 where id = $1", [o.id, x.by, x.at]);
			await event(c, "objective.transitioned", { entity: x.entity, business: o.business, role: x.by }, { objective: o.id, from: "draft", to: "active", ...(x.session ? { session: x.session } : {}) });
			return { ok: true as const };
		});
	}

	async function drop(x: { entity: string; objective: string; by: string; reason: string; at: string; session?: OwnerSession | undefined }): Promise<{ ok: true } | Refusal> {
		if (typeof x.reason !== "string" || !x.reason.trim() || x.reason.length > 2000) return refuse("no_reason", "a dropped objective states its reason");
		return tx(async (c) => {
			const o = await objective(c, x.entity, x.objective);
			if (o.state !== "active" && o.state !== "draft") throw new Refused(refuse("wrong_state", `objective ${o.id} is ${o.state}`));
			await approver(c, o, await actor(c, x.entity, x.by));
			await c.query("update objective set state = 'dropped', reason = $2, decided_at = $3 where id = $1", [o.id, x.reason, x.at]);
			await event(c, "objective.transitioned", { entity: x.entity, business: o.business, role: x.by }, { objective: o.id, from: o.state, to: "dropped", reason: x.reason, ...(x.session ? { session: x.session } : {}) });
			return { ok: true as const };
		});
	}

	// G-53: at the deadline control reads each key result's latest reading at or before its own deadline and records the
	// verdict. No caller names the outcome: there is no other way to reach achieved or missed.
	async function decide(x: { entity: string; objective: string; at: string }): Promise<{ ok: true; state: "achieved" | "missed" } | Refusal> {
		return tx(async (c) => {
			const o = await objective(c, x.entity, x.objective);
			if (o.state !== "active") throw new Refused(refuse("wrong_state", `objective ${o.id} is ${o.state}`));
			if (Date.parse(x.at) < o.deadline.getTime()) throw new Refused(refuse("before_deadline", `objective ${o.id} is due at ${iso(o.deadline)}`));
			const krs = (
				await c.query(
					`select k.id, k.metric, k.baseline, k.target, k.deadline, r.value, r.as_of from key_result k
					left join lateral (select value, as_of from metric_reading r where r.metric = k.metric and r.entity = $2 and r.business is not distinct from $3 and r.as_of <= k.deadline order by r.as_of desc, r.recorded_at desc limit 1) r on true
					where k.objective = $1 order by k.id`,
					[o.id, x.entity, o.business],
				)
			).rows.map((k) => ({ id: k.id, metric: k.metric, baseline: Number(k.baseline), target: Number(k.target), deadline: iso(k.deadline)!, reading: k.as_of ? { value: Number(k.value), as_of: iso(k.as_of)! } : null }));
			const v = verdict(krs, cfg.policy.accountability.kr_data_max_age_days);
			if (v === "no_data") throw new Refused(refuse("no_data", `objective ${o.id} has a key result with no reading within ${cfg.policy.accountability.kr_data_max_age_days} days of its deadline`));
			await c.query("update objective set state = $2, decided_at = $3 where id = $1", [o.id, v, x.at]);
			await event(c, "objective.transitioned", { entity: x.entity, business: o.business, role: null }, { objective: o.id, from: "active", to: v, key_results: krs });
			return { ok: true as const, state: v };
		});
	}

	// L129: control's daily pass. It stores a reading of every registered metric for the whole company and for each
	// venture that is not closed, each scope in one transaction, so a key result never reads half of one. Then it decides
	// each active objective past its deadline, with each key result read as of its own deadline.
	async function review(x: { entity: string; at: string }): Promise<{ read: number; decided: { objective: string; state: string }[]; refused: { objective: string; reason: string }[] }> {
		const ventures = (await pool.query("select id from business where entity = $1 and state <> all ($2) and not research order by id", [x.entity, CLOSED])).rows.map((r) => r.id as string);
		for (const business of [null, ...ventures])
			await tx(async (c) => {
				const readings = [];
				for (const view of VIEWS) readings.push(...(await readMetrics(c, { entity: x.entity, business }, x.at, view)));
				await syncRegistry(c, readings.map((r) => r.metric));
				await c.query("insert into metric_reading (metric, entity, business, value, as_of) select m, $1, $2, v, $3 from unnest($4::text[], $5::bigint[]) as r(m, v)", [x.entity, business, x.at, readings.map((r) => r.metric), readings.map((r) => r.value)]);
			});
		const due = (
			await pool.query(
				`select o.id, o.business, jsonb_agg(jsonb_build_object('metric', k.metric, 'as_of', k.deadline)) as krs from objective o join key_result k on k.objective = o.id
				where o.entity = $1 and o.state = 'active' and o.deadline <= $2 group by o.id order by o.id`,
				[x.entity, x.at],
			)
		).rows as { id: string; business: string | null; krs: { metric: string; as_of: string }[] }[];
		const out = { read: 1 + ventures.length, decided: [] as { objective: string; state: string }[], refused: [] as { objective: string; reason: string }[] };
		for (const o of due) {
			for (const k of o.krs) await recordReading({ entity: x.entity, business: o.business, ...k });
			const r = await decide({ entity: x.entity, objective: o.id, at: x.at });
			if (r.ok) out.decided.push({ objective: o.id, state: r.state });
			else out.refused.push({ objective: o.id, reason: r.reason });
		}
		return out;
	}

	// Tickets --------------------------------------------------------------------------------------------------------

	type Ticket = TicketView & { id: string; severity: Severity; breaks: Breaks[]; summary: string | null; filed_at: Date; due_at: Date | null; p0_task: string | null; p0_state: string | null };
	async function ticket(c: pg.ClientBase, entity: string, id: string): Promise<Ticket> {
		const t = (
			await c.query(
				`select t.id, t.business, t.state, t.severity, t.breaks, t.owner_role, t.claimed_by, t.fixers, t.released_in, t.summary, t.filed_at, t.due_at, t.p0_task, k.state as p0_state, b.entity
				from ticket t join business b on b.id = t.business left join task k on k.id = t.p0_task where t.id = $1 for update of t`,
				[id],
			)
		).rows[0];
		if (!t || t.entity !== entity) throw new Refused(refuse("unknown_ticket", `no ticket ${id}`));
		return t;
	}

	// An S1 between filing and its fix shipping is a P0 task's work: a developer.fix_s1_ticket task for the ticket's owner,
	// due when the ticket is, opened in the ticket's transaction (PR-12a's task registry). A live P0 task is kept, and
	// migration 0025 hands it to the owner that triage names.
	async function p0(c: pg.ClientBase, entity: string, t: { id: string; business: string; severity: Severity; state: TicketState; owner_role: string; due_at: string | null; p0_task: string | null; p0_state: string | null }): Promise<string | null> {
		if (!needsP0(t)) return t.p0_task;
		if (t.p0_task && !TERMINAL_TASK.includes(t.p0_state ?? "")) return t.p0_task;
		const r = await cfg.tasks.open({ type: P0_TASK_TYPE, entity, business: t.business, owner: t.owner_role, creator: null, input: { ticket: t.id, business: t.business }, deadline: t.due_at! }, c);
		if (!r.ok) throw new Refused(refuse("p0_task_refused", r.message));
		return r.task;
	}

	// Filing: a check (by null), QA, the GM, or the support worker for a support case files a ticket new. Its owner is the venture's GM until triage, and its due
	// time counts from filing. An S1 opens its P0 task and alerts the GM in the same transaction.
	async function file(x: Filing): Promise<Filed | Refusal> {
		return badFiling(x) ?? tx((c) => filing(c, x));
	}

	// file on a caller's open transaction, which commits the ticket with the caller's own rows (PR-12e: QA's release check
	// with its findings' tickets). A refusal comes back, and the caller rolls back.
	async function fileIn(c: pg.PoolClient, x: Filing): Promise<Filed | Refusal> {
		const bad = badFiling(x);
		if (bad) return bad;
		try {
			return await filing(c, x);
		} catch (e) {
			if (e instanceof Refused) return e.refusal;
			throw e;
		}
	}

	function badFiling(x: Filing): Refusal | null {
		const bad = checkSeverity(x.severity, x.breaks);
		if (bad) return refuse(bad.reason, bad.message);
		if (!KINDS.includes(x.kind)) return refuse("bad_kind", "a ticket is a bug, a feature or a chore");
		if ((x.kind === "feature") !== (x.key_result !== null)) return refuse("bad_kind", "a feature, and only a feature, names the key result it serves");
		if (!SOURCES.includes(x.source)) return refuse("bad_source", "a ticket comes from a synthetic check, error monitoring, a support case, a release check, a failed image build or the rehearsal");
		if (typeof x.summary !== "string" || !x.summary.trim() || x.summary.length > 200) return refuse("bad_summary", "a ticket summarizes the problem in 1 to 200 characters");
		if (typeof x.found_by !== "string" || !x.found_by.trim() || x.found_by.length > 200) return refuse("no_check", "a ticket names the check or report that found it");
		if (!x.evidence || typeof x.evidence !== "object" || !Object.keys(x.evidence).length) return refuse("no_evidence", "a ticket carries its evidence");
		return null;
	}

	async function filing(c: pg.PoolClient, x: Filing): Promise<Filed> {
		await venture(c, x.entity, x.business);
		const by = x.by === null ? null : await actor(c, x.entity, x.by);
		const no = mayFile(by, x.business, x.source);
		if (no) throw new Refused(refuse(no.reason, no.message));
		if (x.key_result && !(await c.query("select from key_result k join objective o on o.id = k.objective where k.id = $1 and o.entity = $2", [x.key_result, x.entity])).rowCount) throw new Refused(refuse("unknown_key_result", `no key result ${x.key_result}`));
		const gm = (await c.query("select id from role where business = $1 and name = 'gm' order by id limit 1", [x.business])).rows[0]?.id as string | undefined;
		if (!gm) throw new Refused(refuse("no_gm", `business ${x.business} has no GM to own its tickets`));
		const id = newId("ticket");
		const due = dueAt(x.severity, x.at, cfg.policy.tickets);
		const task = await p0(c, x.entity, { id, business: x.business, severity: x.severity, state: "new", owner_role: gm, due_at: due, p0_task: null, p0_state: null });
		await c.query(
			`insert into ticket (id, business, owner_role, severity, kind, breaks, summary, source, found_by, evidence, key_result, filed_by, filed_at, due_at, p0_task)
			values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
			[id, x.business, gm, x.severity, x.kind, x.breaks, x.summary, x.source, x.found_by, x.evidence, x.key_result, x.by, x.at, due, task],
		);
		const held = holdsCheckout({ severity: x.severity, state: "new", breaks: x.breaks });
		await event(c, "ticket.transitioned", { entity: x.entity, business: x.business, role: x.by }, {
			ticket: id, from: "none", to: "new", severity: x.severity, breaks: x.breaks, source: x.source, due_at: due, p0_task: task, checkout_held: held, ...(x.severity === "S1" ? { alert: { gm } } : {}),
		});
		return { ok: true as const, ticket: id, p0_task: task, checkout_held: held };
	}

	// One move along the ticket lifecycle: the core rule for the actor, then the row's change and its event. `within`
	// makes the move on the caller's open transaction (txIn).
	async function move(
		e: TicketEvent,
		x: { entity: string; ticket: string; by: string | null; at: string },
		change: (t: Ticket, c: pg.ClientBase) => Promise<Record<string, unknown>>,
		check?: { passed: boolean; on: string },
		detail: Record<string, unknown> = {},
		within?: pg.PoolClient,
	): Promise<{ ok: true; state: TicketState; checkout_held: boolean } | Refusal> {
		const body = async (c: pg.PoolClient) => {
			const t = await ticket(c, x.entity, x.ticket);
			const by = x.by === null ? null : await actor(c, x.entity, x.by);
			const no = may(e, t, by, check);
			if (no) throw new Refused(refuse(no.reason, no.message));
			const set = await change(t, c);
			const cols = Object.keys(set);
			const now = (await c.query(`update ticket set ${cols.map((k, i) => `${k} = $${i + 2}`).join(", ")} where id = $1 returning state, severity, breaks, p0_task`, [t.id, ...cols.map((k) => set[k])])).rows[0];
			const held = holdsCheckout(now);
			const { state: _, ...changed } = set;
			await event(c, "ticket.transitioned", { entity: x.entity, business: t.business, role: x.by }, { ticket: t.id, from: t.state, to: now.state, ...changed, ...detail, checkout_held: held, ...(check ? { check } : {}) });
			// A ticket that is no longer an open S1 ends its live P0 task, so no scheduler runs it as P0 work.
			if (now.p0_task && !p0Work(now)) {
				const ended = await c.query("update task set state = 'cancelled' where id = $1 and state <> all ($2)", [now.p0_task, TERMINAL_TASK]);
				if (ended.rowCount) await event(c, "task.cancelled", { entity: x.entity, business: t.business, role: x.by, task: now.p0_task }, { task: now.p0_task, task_type: P0_TASK_TYPE, ticket: t.id });
			}
			// The move ends each stage task the ticket has left behind, such as QA's triage when the GM triaged first. A task a
			// run took stays: its run may be the one making this move, and its result is judged as any other.
			const over = Object.keys(STAGE_TASKS).filter((k) => !STAGE_TASKS[k]!.includes(now.state));
			const left = await c.query(
				`update task k set state = 'cancelled' from task_type y where y.id = k.task_type and y.name = any ($3) and k.business = $2 and k.input ->> 'ticket' = $1 and k.state = 'open'
				and not exists (select from agent_run r where r.task = k.id and not (r.trial and r.finished_at is not null)) returning k.id, y.name`,
				[t.id, t.business, over],
			);
			for (const k of left.rows) await event(c, "task.cancelled", { entity: x.entity, business: t.business, role: x.by, task: k.id }, { task: k.id, task_type: k.name, ticket: t.id });
			return { ok: true as const, state: now.state as TicketState, checkout_held: held };
		};
		return within ? txIn(within, body) : tx(body);
	}

	// Back to its developer, who keeps the claim and the merge request. An S1's last P0 task ended when the fix went to
	// review, so it gets one again.
	const requestChanges = (x: { entity: string; ticket: string; by: string | null; detail: Record<string, unknown>; at: string }, within?: pg.PoolClient) =>
		move("request_changes", x, async (t, c) => ({ state: "in_progress", p0_task: await p0(c, x.entity, { ...t, state: "in_progress", due_at: iso(t.due_at) }) }), undefined, x.detail, within);

	// A QA worker's review of the fix of a ticket in review, on the commit it read (16's Development, L140): the
	// executor merges that commit and no other once it is approved, and a review that asks for changes sends the ticket
	// back in the same transaction. Each round of review takes one, and 0076 refuses the same rows.
	async function reviewFix(x: { entity: string; ticket: string; by: string; commit: string; approved: boolean; notes: string; at: string }, within?: pg.PoolClient): Promise<{ ok: true; review: string; state: TicketState } | Refusal> {
		const body = async (c: pg.PoolClient) => {
			const t = await ticket(c, x.entity, x.ticket);
			const no = may("request_changes", t, await actor(c, x.entity, x.by));
			if (no) throw new Refused(refuse(no.reason, no.message));
			const { round, pull_request } = (await c.query("select fix_review_round(id) as round, pull_request from ticket where id = $1", [t.id])).rows[0];
			const mr = MERGE_REQUEST.exec(pull_request ?? "")?.[1];
			if (!mr) throw new Refused(refuse("no_merge_request", `the ticket names ${JSON.stringify(pull_request)}, no merge request of its venture's project`));
			if ((await c.query("select from fix_review where round = $1", [round])).rowCount) throw new Refused(refuse("already_reviewed", "this merge request is reviewed already, and the next review waits for its next change"));
			const review = String((await c.query("insert into fix_review (business, ticket, round, merge_request, commit_sha, approved, notes, reviewer, reviewed_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id", [t.business, t.id, round, mr, x.commit, x.approved, x.notes, x.by, x.at])).rows[0].id);
			await event(c, "fix.reviewed", { entity: x.entity, business: t.business, role: x.by }, { review, ticket: t.id, merge_request: Number(mr), commit: x.commit, approved: x.approved });
			if (x.approved) return { ok: true as const, review, state: "in_review" as TicketState };
			const back = await requestChanges({ entity: x.entity, ticket: t.id, by: x.by, detail: { review }, at: x.at }, c);
			if (!back.ok) throw new Refused(back);
			return { ok: true as const, review, state: back.state };
		};
		return within ? txIn(within, body) : tx(body);
	}

	return {
		reviewFix,
		requestChanges,
		recordReading,
		review,
		propose,
		approve,
		drop,
		decide,
		file,
		fileIn,
		// The moves below take `within`, the caller's open transaction, as move does: an agent's ticket move commits with
		// its tool call (packages/control/tools).
		// QA or the GM sets severity and owner. The due time counts from filing; an S1 gets its P0 task.
		triage: (x: { entity: string; ticket: string; by: string; severity: Severity; breaks: Breaks[]; owner: string; at: string }, within?: pg.PoolClient) =>
			move("triage", x, async (t, c) => {
				const bad = checkSeverity(x.severity, x.breaks);
				if (bad) throw new Refused(refuse(bad.reason, bad.message));
				const owner = await actor(c, x.entity, x.owner);
				if (owner.business !== t.business) throw new Refused(refuse("bad_owner", "a ticket's owner is a role of its venture"));
				const due = dueAt(x.severity, iso(t.filed_at)!, cfg.policy.tickets);
				const task = await p0(c, x.entity, { ...t, severity: x.severity, state: "triaged", owner_role: x.owner, due_at: due });
				return { state: "triaged", severity: x.severity, breaks: x.breaks, owner_role: x.owner, due_at: due, p0_task: task };
			}, undefined, {}, within),
		duplicate: (x: { entity: string; ticket: string; by: string; of: string; at: string }, within?: pg.PoolClient) =>
			move("mark_duplicate", x, async (t, c) => {
				if (x.of === t.id) throw new Refused(refuse("bad_duplicate", "a ticket is not its own duplicate"));
				if (!(await c.query("select from ticket where id = $1 and business = $2", [x.of, t.business])).rowCount) throw new Refused(refuse("bad_duplicate", "a duplicate names a ticket of the same venture"));
				return { state: "duplicate", duplicate_of: x.of };
			}, undefined, {}, within),
		claim: (x: { entity: string; ticket: string; by: string; at: string }, within?: pg.PoolClient) => move("claim", x, async () => ({ state: "in_progress", claimed_by: x.by }), undefined, {}, within),
		openReview: (x: { entity: string; ticket: string; by: string; pull_request: string; at: string }, within?: pg.PoolClient) =>
			move("open_review", x, async () => {
				if (typeof x.pull_request !== "string" || !x.pull_request.trim() || x.pull_request.length > 200) throw new Refused(refuse("no_pull_request", "the fix's pull request is named"));
				return { state: "in_review", pull_request: x.pull_request };
			}, undefined, {}, within),
		// The fix is merged and released: control records the release, which ends an S1's checkout hold. A role that
		// names itself as `by` is refused not_control by may(): only control ships.
		ship: (x: { entity: string; ticket: string; release: string; at: string; by?: string }, within?: pg.PoolClient) =>
			move("ship", { by: null, ...x }, async () => {
				if (typeof x.release !== "string" || !x.release.trim() || x.release.length > 200) throw new Refused(refuse("no_release", "the release is named"));
				return { state: "verifying", released_in: x.release };
			}, undefined, {}, within),
		// G-54 and SOD-11: QA, who wrote no part of the fix, closes the ticket when the check that found it passes on the
		// released code.
		verify: (x: { entity: string; ticket: string; by: string; check: { passed: boolean; on: string }; at: string }, within?: pg.PoolClient) =>
			move("verify", x, async () => ({ state: "closed", verified_by: x.by, verified_on: x.check.on }), x.check, {}, within),
		// The check fails again: back to triaged, with the claim and the fix cleared and the due time counted afresh. An
		// S1 holds checkout again and gets a P0 task if its last one ended.
		reopen: (x: { entity: string; ticket: string; by: string | null; evidence: Record<string, unknown>; at: string }, within?: pg.PoolClient) =>
			move(
				"reopen",
				x,
				async (t, c) => {
					if (!x.evidence || typeof x.evidence !== "object" || !Object.keys(x.evidence).length) throw new Refused(refuse("no_evidence", "a reopened ticket carries the failing check's evidence"));
					const due = dueAt(t.severity, x.at, cfg.policy.tickets);
					return { state: "triaged", due_at: due, p0_task: await p0(c, x.entity, { ...t, state: "triaged", due_at: due }) };
				},
				undefined,
				{ evidence: x.evidence },
				within,
			),
		wontFix: (x: { entity: string; ticket: string; by: string; reason: string; at: string }, within?: pg.PoolClient) =>
			move("wont_fix", x, async () => {
				if (typeof x.reason !== "string" || !x.reason.trim() || x.reason.length > 2000) throw new Refused(refuse("no_reason", "the GM states why the ticket will not be fixed"));
				return { state: "wont_fix", reason: x.reason };
			}, undefined, {}, within),
		checkoutHeld: async (business: string): Promise<boolean> => (await pool.query("select checkout_held($1) as held", [business])).rows[0].held,
	};
}
export type Delivery = ReturnType<typeof delivery>;

// The owner's decision on a company objective, from the console's weekly batch (L144): approve the CEO's draft, turn it
// down, or drop the one in force. `approve` and `drop` refuse the owner at any other level.
export type ObjectivePort = { decide(x: { objective: string; outcome: string; reason: string; at: string; session?: OwnerSession }): Promise<{ ok: true } | Refusal> };
export const objectivePort = (d: Pick<Delivery, "approve" | "drop">, entity: string, owner: string): ObjectivePort => ({
	decide: async ({ outcome, reason, ...x }) =>
		outcome === "approved" ? d.approve({ ...x, entity, by: owner }) : outcome === "dropped" ? d.drop({ ...x, entity, by: owner, reason }) : refuse("bad_outcome", "an objective is approved or dropped"),
});
