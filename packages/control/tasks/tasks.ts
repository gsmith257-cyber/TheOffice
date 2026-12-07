// control's side of the task-type registry (build plan PR-12a, docs/spec/14-operating-loop.md#task-types), as
// office_control. It opens tasks of registered types and adhoc tasks, builds the runner's request from a task's type,
// judges each finished run's result, and moves the task type on the automation ladder per business. Each change
// commits with its event in one transaction (G-70). The rules themselves are in packages/core/tasks.
import { randomInt } from "node:crypto";
import type pg from "pg";
import { newId } from "../../core/ids.ts";
import { judge, type Reviewer, SelfReview, type Verdict } from "../../core/tasks/accept.ts";
import { adhocKey, filesImprovement } from "../../core/tasks/adhoc.ts";
import { type Effect, initialLevel, type LadderEvent, type LadderPolicy, type Level, type Rung, step } from "../../core/tasks/ladder.ts";
import type { Registry, TaskType } from "../../core/tasks/registry.ts";
import { validate } from "../../core/tasks/schema.ts";
import type { RunRequest } from "../../runner/run.ts";
import type { Priority } from "../../runner/usage.ts";

export type Scope = { task_type: string; entity: string; business: string | null };
export type Refusal = { ok: false; reason: string; message: string };
const refuse = (reason: string, message: string): Refusal => ({ ok: false, reason, message });
type Who = { entity: string; business: string | null; task?: string | null; role?: string | null };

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

// A task type's state row in one business: $1 the task type's name, $2 the entity, $3 the business or null.
const STATE = "task_type = (select id from task_type where name = $1) and entity = $2 and coalesce(business, '') = coalesce($3, '')";

const event = (c: pg.ClientBase, type: string, w: Who, payload: Record<string, unknown>) =>
	c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6, $7)", [newId("event"), type, w.entity, w.business, payload, w.role ?? null, w.task ?? null]);

// The verdict a task_acceptance row records.
function recorded(x: { via: string; accepted: boolean; reason: string | null; reviewer: string | null; draw_bps: number | null }): Verdict {
	if (x.via === "reviewer") return { via: "reviewer", accepted: x.accepted, reason: x.reason, reviewer: x.reviewer!, draw: x.draw_bps };
	if (x.via === "sample") return { via: "sample", accepted: true, reason: null, draw: x.draw_bps! };
	return x.via === "schema" ? { via: "schema", accepted: false, reason: x.reason ?? "" } : { via: "check", accepted: x.accepted, reason: x.reason };
}

export function taskControl(cfg: { pool: pg.Pool; registry: Registry; policy: LadderPolicy; review: Reviewer; draw?: () => number }) {
	const { pool, registry, policy } = cfg;
	const draw = cfg.draw ?? (() => randomInt(10_000));
	const typeOf = (name: string, adhoc: { role: string; skill: string } | null): TaskType | null => (name === "adhoc" && adhoc ? registry.adhoc.type(adhoc) : (registry.types.get(name) ?? null));

	// The task-type row of each registered type and of adhoc, by name. A task names its type by this row.
	async function sync(): Promise<Map<string, string>> {
		const names = [...registry.types.keys(), "adhoc"];
		await pool.query("insert into task_type (id, name, automation_level) select id, name, 'per_business' from unnest($1::text[], $2::text[]) as x(id, name) on conflict (name) do nothing", [names.map(() => newId("task_type")), names]);
		return new Map((await pool.query("select id, name from task_type where name = any($1)", [names])).rows.map((r) => [r.name, r.id]));
	}

	// The task type's rung in one business, locked for this transaction. A first run there starts it at initialLevel.
	async function rung(c: pg.ClientBase, s: Scope, t: TaskType): Promise<Rung> {
		const read = async () => (await c.query(`select level, level_runs, level_accepted, held from task_type_state where ${STATE} for update`, [s.task_type, s.entity, s.business])).rows[0];
		let r = await read();
		if (!r) {
			const elsewhere = (await c.query("select level from task_type_state where task_type = (select id from task_type where name = $1) and entity = $2 and coalesce(business, '') <> coalesce($3, '')", [s.task_type, s.entity, s.business])).rows.map((x) => x.level as Level);
			await c.query("insert into task_type_state (task_type, entity, business, level) select id, $2, $3, $4 from task_type where name = $1 on conflict do nothing", [s.task_type, s.entity, s.business, initialLevel(t.touches, elsewhere)]);
			r = await read();
		}
		return { level: r.level, runs: r.level_runs, accepted: r.level_accepted, held: r.held };
	}

	async function save(c: pg.ClientBase, s: Scope, r: Rung, judged: { accepted: boolean; usage_bps: number } | null) {
		await c.query(
			`update task_type_state set level = $4, level_runs = $5, level_accepted = $6, held = $7, runs = runs + $8, accepted = accepted + $9, usage_bps = usage_bps + $10, changed_at = now()
			where ${STATE}`,
			[s.task_type, s.entity, s.business, r.level, r.runs, r.accepted, r.held, judged ? 1 : 0, judged?.accepted ? 1 : 0, judged?.usage_bps ?? 0],
		);
	}

	// Each ladder effect gets its event; entering L2 files the improvement item that turns the task type into code.
	async function apply(c: pg.ClientBase, s: Scope, effects: readonly Effect[], r: Rung) {
		const w = { entity: s.entity, business: s.business };
		for (const e of effects) {
			if (e.kind === "promoted") await event(c, "task_type.promoted", w, { task_type: s.task_type, business: s.business, from: e.from, to: e.to });
			else if (e.kind === "demoted") await event(c, "task_type.demoted", w, { task_type: s.task_type, business: s.business, from: e.from, to: e.to, incident: e.incident, held: r.held });
			else {
				const id = newId("improvement_item");
				await c.query(
					`insert into improvement_item (id, metric, entity, business, task_type, source, problem, evidence, proposed_change, filed_at)
					select $1, 'share of runs at L3', $2, $3, id, 'ladder_l2', $5, $6, $7, now() from task_type where name = $4`,
					[id, s.entity, s.business, s.task_type, `${s.task_type} reached L2: an agent still does work a reviewer now samples`, { level: "L2" }, "Turn it into code that passes the task type's evaluation set and replays its last runs with the same accepted outputs, so it can reach L3."],
				);
				await event(c, "improvement.proposed", w, { item: id, source: "ladder_l2", task_type: s.task_type });
			}
		}
	}

	// A task of a registered type, whose input its type's input schema accepts.
	async function open(x: { type: string; entity: string; business: string | null; owner: string; input: unknown; deadline: string }): Promise<{ ok: true; task: string } | Refusal> {
		const t = registry.types.get(x.type);
		if (!t) return refuse("unknown_task_type", `${x.type} is not a registered task type`);
		const bad = validate(t.input, x.input);
		if (bad.length) return refuse("bad_input", bad.join("; "));
		const task = newId("task");
		await tx(pool, async (c) => {
			await c.query("insert into task (id, business, task_type, owner_role, deadline, input) select $1, $2, id, $4, $5, $6 from task_type where name = $3", [task, x.business, x.type, x.owner, x.deadline, x.input]);
			await event(c, "task.created", { entity: x.entity, business: x.business, task, role: x.owner }, { task, task_type: x.type });
		});
		return { ok: true, task };
	}

	// Work no task type fits. The third time the same work is opened in an entity, control files an improvement item
	// proposing a task type for it, once.
	async function openAdhoc(x: { entity: string; business: string | null; owner: string; identity: string; skill: string; description: string; deadline: string }): Promise<{ ok: true; task: string; nth: number; improvement: string | null } | Refusal> {
		try {
			registry.adhoc.type({ role: x.identity, skill: x.skill });
		} catch (e) {
			return refuse("bad_adhoc", (e as Error).message);
		}
		if (!x.description.trim() || x.description.length > 500) return refuse("bad_input", "an adhoc task describes its work in 1 to 500 characters");
		const key = adhocKey(x.identity, x.skill, x.description);
		const task = newId("task");
		return tx(pool, async (c) => {
			const w = { entity: x.entity, business: x.business, task, role: x.owner };
			await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`adhoc:${x.entity}:${key}`]);
			await c.query("insert into task (id, business, task_type, owner_role, deadline, input) select $1, $2, id, $3, $4, $5 from task_type where name = 'adhoc'", [task, x.business, x.owner, x.deadline, { description: x.description }]);
			await c.query("insert into adhoc_work (task, entity, role, skill, key_sha256, description) values ($1, $2, $3, $4, $5, $6)", [task, x.entity, x.identity, x.skill, key, x.description]);
			await event(c, "task.created", w, { task, task_type: "adhoc", skill: x.skill, adhoc_key: key });
			const same = (await c.query("select task from adhoc_work where entity = $1 and key_sha256 = $2 order by recorded_at, task", [x.entity, key])).rows.map((r) => r.task as string);
			let improvement: string | null = null;
			if (filesImprovement(same.length)) {
				const id = newId("improvement_item");
				const r = await c.query(
					`insert into improvement_item (id, metric, entity, business, source, problem, evidence, proposed_change, adhoc_key, filed_at)
					values ($1, 'adhoc runs', $2, $3, 'adhoc_repeat', $4, $5, $6, $7, now()) on conflict do nothing returning id`,
					[id, x.entity, x.business, `The same adhoc work ran ${same.length} times as ${x.identity} with skill ${x.skill}: ${x.description}`, { tasks: same }, "Register a task type for this work, with its schemas, acceptance check, evaluation set and playbook.", key],
				);
				if (r.rowCount) {
					improvement = id;
					await event(c, "improvement.proposed", w, { item: id, source: "adhoc_repeat", adhoc_key: key, tasks: same });
				}
			}
			return { ok: true as const, task, nth: same.length, improvement };
		});
	}

	// The runner's request for a task, built from its registered type: skill, role, tier, tools, budget, sandbox and the
	// data classes its schemas declare, with the playbook and the task's input ahead of the briefing.
	async function request(task: string, x: { entity: string; priority: Priority; briefing: string }): Promise<RunRequest | Refusal> {
		const r = (await pool.query("select t.id, t.business, t.owner_role, t.input, tt.name, a.role, a.skill from task t join task_type tt on tt.id = t.task_type left join adhoc_work a on a.task = t.id where t.id = $1", [task])).rows[0];
		if (!r) return refuse("unknown_task", `no task ${task}`);
		const t = typeOf(r.name, r.role ? { role: r.role, skill: r.skill } : null);
		if (!t) return refuse("unknown_task_type", `${r.name} is not a registered task type`);
		return {
			task,
			task_type: t.name,
			role: r.owner_role,
			identity: t.role,
			entity: x.entity,
			business: r.business,
			skill: t.skill,
			tier: t.tier,
			priority: x.priority,
			estimate_bps: t.budget.usage_bps,
			sandbox: t.sandbox,
			tools: t.tools,
			data_classes: t.touches.data_classes,
			prompt: `${t.playbook.text}\n## Task ${task}\n\n${JSON.stringify(r.input)}\n\n${x.briefing}`,
			maxTurns: t.budget.calls,
		};
	}

	// Judges a finished run's result (G-34) and counts it on the ladder, in one transaction with task.judged. A result
	// that fails its output schema is rejected before any reviewer is asked. A run already judged returns its verdict.
	async function judgeRun(run: string): Promise<{ ok: true; verdict: Verdict; level: Level; effects: Effect[] } | Refusal> {
		const r = (
			await pool.query(
				`select a.role as claimant, a.finished_at, a.entity, t.id as task, t.business, t.input, tt.name, w.role, w.skill, coalesce(u.used_bps, u.estimate_bps, 0) as usage_bps,
					(select row_to_json(x) from task_acceptance x where x.run = a.id) as judged
				from agent_run a join task t on t.id = a.task join task_type tt on tt.id = t.task_type left join adhoc_work w on w.task = t.id left join plan_usage u on u.run = a.id where a.id = $1`,
				[run],
			)
		).rows[0];
		if (!r) return refuse("unknown_run", `no run ${run} with a task`);
		const t = typeOf(r.name, r.role ? { role: r.role, skill: r.skill } : null);
		if (!t) return refuse("unknown_task_type", `${r.name} is not a registered task type`);
		if (!r.finished_at) return refuse("run_open", `run ${run} has not finished`);
		const s: Scope = { task_type: r.name, entity: r.entity, business: r.business };
		if (r.judged) return { ok: true, verdict: recorded(r.judged), level: r.judged.level, effects: [] };
		const output = (await pool.query("select body from task_report where run = $1 and kind = $2 order by n desc limit 1", [run, t.output.kind])).rows[0]?.body;
		const level = await tx(pool, async (c) => (await rung(c, s, t)).level);
		let verdict: Verdict;
		try {
			verdict = output === undefined ? { via: "schema", accepted: false, reason: `the run attached no ${t.output.kind}` } : await judge({ type: t, level, input: r.input, output, claimant: r.claimant, policy, registry, draw, review: cfg.review });
		} catch (e) {
			if (e instanceof SelfReview) return refuse("self_review", e.message);
			throw e;
		}
		if (verdict.via === "person") return refuse("waiting_on_person", `${t.name} is accepted by ${verdict.waiting_on}`);
		const v = verdict;
		return tx(pool, async (c) => {
			const before = await rung(c, s, t);
			const draw_bps = v.via === "sample" || v.via === "reviewer" ? v.draw : null;
			await c.query(
				`insert into task_acceptance (run, task, task_type, claimant, via, accepted, reason, reviewer, draw_bps, level, usage_bps)
				select $1, $2, id, $4, $5, $6, $7, $8, $9, $10, $11 from task_type where name = $3`,
				[run, r.task, s.task_type, r.claimant, v.via, v.accepted, v.reason, v.via === "reviewer" ? v.reviewer : null, draw_bps, level, r.usage_bps],
			);
			const next = step(before, { kind: "judged", accepted: v.accepted }, policy);
			await save(c, s, next.rung, { accepted: v.accepted, usage_bps: Number(r.usage_bps) });
			await event(c, "task.judged", { entity: s.entity, business: s.business, task: r.task, role: r.claimant }, { run, task: r.task, task_type: s.task_type, via: v.via, accepted: v.accepted, level, ...(draw_bps === null ? {} : { draw_bps }), ...(v.reason ? { reason: v.reason.slice(0, 500) } : {}) });
			await apply(c, s, next.effects, next.rung);
			return { ok: true as const, verdict: v, level, effects: next.effects };
		});
	}

	// An incident, the incident review's decision, or a replay of the code built for an L2 task type.
	async function ladder(s: Scope, e: Exclude<LadderEvent, { kind: "judged" }>, by: string | null): Promise<{ ok: true; level: Level; effects: Effect[] } | Refusal> {
		const t = registry.types.get(s.task_type);
		if (!t) return refuse("unknown_task_type", `${s.task_type} is not a registered task type`);
		return tx(pool, async (c) => {
			const next = step(await rung(c, s, t), e, policy);
			await save(c, s, next.rung, null);
			if (e.kind === "incident_reviewed") await event(c, "task_type.incident_reviewed", { entity: s.entity, business: s.business, role: by }, { task_type: s.task_type, business: s.business, incident: e.ref });
			await apply(c, s, next.effects, next.rung);
			return { ok: true as const, level: next.rung.level, effects: next.effects };
		});
	}

	return { sync, open, openAdhoc, request, judgeRun, ladder };
}
