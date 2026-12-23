// The improvement backlog on Postgres, as office_control (build plan PR-15a, docs/spec/14-operating-loop.md#improvement-loop).
// An item is filed from one of the loop's sources, ranked and assigned to builders by the weekly review, and closed only
// with its pull request and its metric's value before and after. Each step is a row of its own, written with its event in
// one transaction; nothing here updates a row. The rules that need no database are in rank.ts.
import { createHash } from "node:crypto";
import type pg from "pg";
import { newId } from "../../core/ids.ts";
import type { OwnerSession } from "../authority/authority.ts";
import { TASK_ENTITY } from "../briefings/load.ts";
import type { Alert } from "../loop/watchdog.ts";
import { syncRegistry } from "../../core/metrics/registry.ts";
import { metricValue, type Reading, registered } from "./metric.ts";
import { alertChange, alertKey, type Budget, builderTask, METRICS, type Proposal, rank, type Source } from "./rank.ts";

export type Refusal = { ok: false; reason: string; message: string };
const refuse = (reason: string, message: string): Refusal => ({ ok: false, reason, message });
const DAY_MS = 86_400_000;
const iso = (t: unknown) => new Date(t as string).toISOString();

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

const event = (c: pg.ClientBase, type: string, w: { entity: string; business: string | null; role?: string; task?: string }, payload: object) =>
	c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6, $7)", [newId("event"), type, w.entity, w.business, payload, w.role ?? null, w.task ?? null]);

// What one source found. key: the problem's key, so a repeat while its item is open adds signals instead of an item; an
// agent's proposal has none. signals: the source records that show the problem, with the plan usage each cost.
export type Filing = {
	entity: string;
	business: string | null;
	source: Source;
	key: string | null;
	problem: string;
	evidence: Record<string, unknown>;
	proposed_change: string;
	// An agent's item names a registered metric; control's own sources move the metric METRICS names.
	metric?: string;
	task_type?: string | null;
	adhoc_key?: string;
	by?: { role: string; run: string; task: string };
	signals: readonly { ref: string; usage_bps: number }[];
	// More of the improvement.proposed payload, for the source's own fields.
	event?: Record<string, unknown>;
	at: string;
};

// Files an item, or adds the filing's signals to the open item of its key, in the caller's transaction. Every source
// files through here.
export async function file(c: pg.ClientBase, f: Filing): Promise<{ item: string; filed: boolean }> {
	const signals = async (item: string) =>
		c.query("insert into improvement_signal (item, entity, ref, usage_bps, at) select $1, $2, ref, usage_bps, $5 from unnest($3::text[], $4::bigint[]) as s(ref, usage_bps) on conflict do nothing", [
			item,
			f.entity,
			f.signals.map((s) => s.ref),
			f.signals.map((s) => s.usage_bps),
			f.at,
		]);
	if (f.key) {
		await c.query("select pg_advisory_xact_lock(hashtext('theoffice improvement'), hashtext($1))", [`${f.entity}/${f.key}`]);
		const open = (await c.query("select i.id from improvement_item i where i.entity = $1 and i.source_key = $2 and not exists (select from improvement_close x where x.item = i.id) order by i.filed_at, i.id limit 1", [f.entity, f.key])).rows[0];
		if (open) {
			await signals(open.id);
			return { item: open.id, filed: false };
		}
	}
	// The item's metric is the registry's, in the metric table through the registry's own writer.
	const metric = f.source === "agent" ? (f.metric ?? "") : METRICS[f.source];
	await syncRegistry(c, [metric]);
	const id = newId("improvement_item");
	await c.query(
		`insert into improvement_item (id, metric, entity, business, task_type, source, problem, evidence, proposed_change, adhoc_key, filed_at, source_key, proposed_by, run)
		values ($1, $2, $3, $4, (select id from task_type where name = $5), $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
		[id, metric, f.entity, f.business, f.task_type ?? null, f.source, f.problem.slice(0, 2000), f.evidence, f.proposed_change, f.adhoc_key ?? null, f.at, f.key, f.by?.role ?? null, f.by?.run ?? null],
	);
	await signals(id);
	await event(c, "improvement.proposed", { entity: f.entity, business: f.business, ...(f.by ? { role: f.by.role, task: f.by.task } : {}) }, { item: id, source: f.source, ...(f.key ? { key: f.key } : {}), ...f.event });
	return { item: id, filed: true };
}

// The watchdog's alerts as items, in the pass's own transaction: one item per problem a raised alert reports, and every
// alert of the pass a signal of it. Only newly raised alerts arrive here, so a raise is its key at the pass's time: an
// alert that clears and is raised again is a second signal.
export async function fileAlerts(c: pg.ClientBase, entity: string, alerts: readonly Alert[], at: string): Promise<void> {
	const byKey = new Map<string, Alert[]>();
	for (const a of alerts) {
		const k = alertKey(a);
		const group = byKey.get(k);
		if (group) group.push(a);
		else byKey.set(k, [a]);
	}
	for (const [key, group] of byKey) {
		const first = group[0]!;
		await file(c, {
			entity,
			business: first.to.find((r) => r.business)?.business ?? null,
			source: "watchdog_alert",
			key,
			problem: `The watchdog raised a ${first.check} alert: ${first.subject}`,
			evidence: { check: first.check, alerts: group.slice(0, 20).map((a) => a.key) },
			proposed_change: alertChange(first.check),
			signals: group.map((a) => ({ ref: `${a.key}@${at}`, usage_bps: 0 })),
			event: { check: first.check },
			at,
		});
	}
}

// The plan usage, by the runner's ledger, of the entity's runs that the ids name and of the runs of the tasks they name.
export const runsUsage = async (c: pg.ClientBase, entity: string, ids: readonly string[]): Promise<number> =>
	Number((await c.query("select coalesce(sum(coalesce(u.used_bps, u.estimate_bps, 0)), 0) as n from plan_usage u join agent_run r on r.id = u.run where r.entity = $2 and (r.id = any($1) or r.task = any($1))", [ids, entity])).rows[0].n);

// An agent's propose_improvement, in the tool call's transaction. Every evidence id names a task, run or event of the
// run's entity, and the item's usage is what the cited runs, and the runs of the cited tasks, cost.
export async function propose(c: pg.ClientBase, run: { id: string; role: string; task: string; entity: string }, p: Proposal, at: string): Promise<{ ok: true; value: { item: string } } | Refusal> {
	// A metric of the registry, so the item can close on its value: a row of the metric table alone has no query.
	if (!registered(p.metric)) return refuse("unregistered_metric", `no registered metric ${p.metric}`);
	const found = new Set(
		(
			await c.query(
				`select x.id from unnest($1::text[]) as x(id) where exists (select from task t left join business b on b.id = t.business where t.id = x.id and ${TASK_ENTITY} = $2)
				or exists (select from agent_run r where r.id = x.id and r.entity = $2) or exists (select from event e where e.id = x.id and e.entity = $2)`,
				[p.evidence, run.entity],
			)
		).rows.map((r) => r.id as string),
	);
	const missing = p.evidence.find((e) => !found.has(e));
	if (missing) return refuse("unknown_evidence", `no task, run or event ${missing} in this entity`);
	const usage = await runsUsage(c, run.entity, p.evidence);
	const business = (await c.query("select business from task where id = $1", [run.task])).rows[0]?.business ?? null;
	const r = await file(c, {
		entity: run.entity,
		business,
		source: "agent",
		key: null,
		problem: p.problem,
		evidence: { ids: p.evidence },
		proposed_change: p.proposed_change,
		metric: p.metric,
		by: { role: run.role, run: run.id, task: run.task },
		signals: [{ ref: run.id, usage_bps: usage }],
		at,
	});
	return { ok: true, value: { item: r.item } };
}

// The operating policy's loop.improvement.
export type ImprovementPolicy = Budget & { assign_per_review: number; rank_window_days: number };
export type Assignment = { item: string; rank: number; usage_bps: number; signals: number; task_sha256: string };

// The owner's close, from the console's Task types page (L138).
export type ImprovementPort = { close(x: { item: string; pull_request: string; merged_at: string; at: string; session?: OwnerSession }): Promise<{ ok: true; value: { before: Reading; after: Reading } } | Refusal> };

export function improvementControl(cfg: { pool: pg.Pool; policy: ImprovementPolicy }) {
	const { pool, policy } = cfg;

	// The weekly improvement review: the open, unassigned items of the entity ranked by usage saved in the policy's window,
	// and the top assign_per_review assigned to builders as /pstack:poteto-mode tasks. Run as the improvement.weekly_review
	// cycle. The review's own row records that it ran, so a second call for the same planned time returns what the first
	// assigned, none included.
	async function review(x: { entity: string; planned: string; at: string }): Promise<Assignment[]> {
		return tx(pool, async (c) => {
			await c.query("select lock_chain_heads()");
			await c.query("select pg_advisory_xact_lock(hashtext('theoffice improvement review'), hashtext($1))", [x.entity]);
			if ((await c.query("select from improvement_review where entity = $1 and review = $2", [x.entity, x.planned])).rowCount)
				return (await c.query("select item, rank, usage_bps, signals, task_sha256 from improvement_assignment where entity = $1 and review = $2 order by rank", [x.entity, x.planned])).rows.map(
					(r): Assignment => ({ item: String(r.item), rank: Number(r.rank), usage_bps: Number(r.usage_bps), signals: Number(r.signals), task_sha256: String(r.task_sha256) }),
				);
			await c.query("insert into improvement_review (entity, review, reviewed_at) values ($1, $2, $3)", [x.entity, x.planned, x.at]);
			const since = new Date(Date.parse(x.at) - policy.rank_window_days * DAY_MS).toISOString();
			const candidates = (
				await c.query(
					`select i.id, i.filed_at, i.problem, i.proposed_change, i.metric, i.evidence, i.business, t.name as task_type,
					coalesce(sum(s.usage_bps) filter (where s.at > $2), 0) as usage_bps, count(s.item) filter (where s.at > $2) as signals
					from improvement_item i left join task_type t on t.id = i.task_type left join improvement_signal s on s.item = i.id and s.at <= $3
					where i.entity = $1 and i.filed_at <= $3 and not exists (select from improvement_assignment a where a.item = i.id)
					and not exists (select from improvement_close x where x.item = i.id) group by i.id, t.name`,
					[x.entity, since, x.at],
				)
			).rows.map((r) => ({ item: String(r.id), filed_at: Date.parse(iso(r.filed_at)), usage_bps: Number(r.usage_bps), signals: Number(r.signals), row: r }));
			const picked = rank(candidates).slice(0, policy.assign_per_review);
			const out: Assignment[] = [];
			for (const [n, p] of picked.entries()) {
				const i = p.row;
				const task = builderTask({ id: p.item, problem: i.problem, proposed_change: i.proposed_change, metric: i.metric, evidence: i.evidence, business: i.business, task_type: i.task_type }, policy);
				const sha = createHash("sha256").update(task).digest("hex");
				await c.query("insert into improvement_assignment (item, entity, review, rank, usage_bps, signals, task, task_sha256, assigned_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [p.item, x.entity, x.planned, n + 1, p.usage_bps, p.signals, task, sha, x.at]);
				const a = { item: p.item, rank: n + 1, usage_bps: p.usage_bps, signals: p.signals, task_sha256: sha };
				await event(c, "improvement.decided", { entity: x.entity, business: i.business }, { ...a, decision: "assigned", review: x.planned });
				out.push(a);
			}
			return out;
		});
	}

	// An assigned item closes with the pull request that made its change, once it merged, and its metric's value over two
	// ranges of the same length, both read through metricValue: after, from the merge to the close; before, the same
	// length up to the assignment.
	async function close(x: { entity: string; item: string; pull_request: unknown; merged_at: string; by: string; at: string; session?: OwnerSession }): Promise<{ ok: true; value: { before: Reading; after: Reading } } | Refusal> {
		if (typeof x.pull_request !== "string" || !x.pull_request.trim() || x.pull_request.length > 200) return refuse("no_pull_request", "an item closes only with the pull request that made its change");
		if (!(Date.parse(x.merged_at) <= Date.parse(x.at))) return refuse("not_merged", "an item closes only after its pull request merged");
		return tx(pool, async (c) => {
			await c.query("select lock_chain_heads()");
			const i = (
				await c.query(
					"select i.metric, i.business, a.assigned_at, exists (select from improvement_close x where x.item = i.id) as closed from improvement_item i left join improvement_assignment a on a.item = i.id where i.id = $1 and i.entity = $2",
					[x.item, x.entity],
				)
			).rows[0];
			if (!i) return refuse("unknown_item", `no improvement item ${x.item} in ${x.entity}`);
			if (i.closed) return refuse("already_closed", `${x.item} is closed`);
			if (!i.assigned_at) return refuse("not_assigned", `${x.item} was never assigned to builders`);
			if (Date.parse(x.merged_at) < Date.parse(iso(i.assigned_at))) return refuse("not_merged", "the pull request merged before the item was assigned");
			if (!(await c.query("select from role where id = $1", [x.by])).rowCount) return refuse("unknown_role", `no role ${x.by}`);
			const scope = { metric: i.metric as string, entity: x.entity, business: i.business as string | null };
			// An item 0023 filed before the registry may name a metric with no definition, and so no value to read.
			if (!registered(scope.metric)) return refuse("unregistered_metric", `${scope.metric} is not a metric of the registry, so it has no value to read`);
			const span = Date.parse(x.at) - Date.parse(x.merged_at);
			if (span <= 0) return refuse("no_after_value", `${scope.metric} has no time since the pull request merged to read its after value over`);
			const assigned = Date.parse(iso(i.assigned_at));
			const before = await metricValue(c, { ...scope, from: iso(assigned - span), to: iso(assigned) });
			const after = await metricValue(c, { ...scope, from: iso(x.merged_at), to: iso(x.at) });
			await c.query(
				`insert into improvement_close (item, entity, pull_request, merged_at, metric, before_value, before_as_of, after_value, after_as_of, closed_by, closed_at)
				values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
				[x.item, x.entity, x.pull_request, x.merged_at, scope.metric, before.value, before.as_of, after.value, after.as_of, x.by, x.at],
			);
			await event(c, "improvement.decided", { entity: x.entity, business: scope.business, role: x.by }, { item: x.item, decision: "closed", pull_request: x.pull_request, before, after, ...(x.session ? { session: x.session } : {}) });
			return { ok: true as const, value: { before, after } };
		});
	}

	return { review, close };
}
