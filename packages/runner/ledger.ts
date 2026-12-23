// The usage ledger and the run rows on Postgres, as office_runner. Each start is one transaction: the agent_run row,
// the run's reservation in plan_usage and agent_run.started. Each finish is one: the run's end, its usage, what the tool
// reported about the account, and agent_run.finished. The rule that picks an account is usage.ts.
import type pg from "pg";
import { MICROS_PER_CENT } from "../core/cents.ts";
import { newId } from "../core/ids.ts";
import { CANARY_SQL, TRIAL_SQL } from "../control/tasks/canary.ts";
import type { CanaryPolicy, ShadowPolicy } from "../control/tasks/evaluations.ts";
import type { Deps, LiveStage } from "./run.ts";
import type { SignIn } from "./session.ts";
import { type Account, type AccountId, applySignal, type Priority, type Signal, type Tool, type Trouble } from "./usage.ts";

// An account the owner configured: a plan's signed-in folder, or a file that holds an API key, billed by the token.
export type AccountConfig = { id: string; tool: Tool; order: number } & SignIn;

export type Started = {
	run: string;
	task: string;
	role: string;
	entity: string;
	business: string | null;
	keySha256: string;
	// The evaluation key the run starts under, and the stage of it the run is part of, if any (run.ts Evaluated).
	evaluationKey: string;
	stage: LiveStage | null;
	sandbox: boolean;
	tools: readonly string[];
	account: AccountId;
	priority: Priority;
	estimate_bps: number;
	// The most the run may cost where an API key pays for it, in millionths of a dollar, or null on a plan.
	ceiling_micros: number | null;
	payload: Record<string, unknown>;
};

export type Finished = {
	run: string;
	role: string;
	entity: string;
	business: string | null;
	task: string;
	account: AccountId;
	transcript_sha256: string | null;
	// The run's end, which 14's redo rule reads (control/tasks/due.ts).
	outcome: "succeeded" | "failed";
	used_bps: number;
	// What the run cost, where it had a ceiling.
	cost_micros: number | null;
	// Whether the model answered, so the account's sign-in works and it has credit.
	answered: boolean;
	signals: readonly Signal[];
	payload: Record<string, unknown>;
};

export interface Ledger {
	accounts(now: number): Promise<Account[]>;
	// The run's role's hire, or null for a role that is no hired worker.
	hire(role: string, now: number): Promise<Hire | null>;
	// Starts the run only if its placement still holds on the accounts as they stand under a lock, a worker's run still
	// fits its allowance, and a stage's run its key's stage, so two runs placed at once never take an account past its cap,
	// a worker past its allowance or a stage past its runs. False means nothing was written, and the run can be placed again.
	start(s: Started, now: number, holds: (accounts: Account[]) => boolean): Promise<boolean>;
	finish(f: Finished): Promise<void>;
}

const ms = (t: Date | null) => (t ? t.getTime() : null);

export function accountOf(r: Record<string, unknown>): Account {
	const paused = ms(r.paused_until as Date | null);
	return {
		id: r.id as AccountId,
		tool: r.tool as Tool,
		order: r.route_order as number,
		state: r.removed ? { kind: "removed", reason: r.removed as "warned" | "suspended" } : paused ? { kind: "paused", until: paused } : { kind: "active" },
		reported: r.used_bps === null ? null : { used_bps: r.used_bps as number, week_resets_at: ms(r.week_resets_at as Date)! },
		since_report_bps: Number(r.since_report_bps),
		agent_bps: Number(r.agent_bps),
		...(r.billing === "api_key" ? { cash: { week: Math.floor((Number(r.cap_cents) * MICROS_PER_CENT * 12) / 52), left: Number(r.cap_cents) * MICROS_PER_CENT - Number(r.month_micros) } } : {}),
		...(r.trouble ? { trouble: r.trouble as Trouble } : {}),
	};
}

// When account `a`'s week began, at the instant $2: seven days before the reset its tool last reported, or that reset
// once it has passed; with no report, or a reset more than seven days ahead, which names no week (usage.ts weekStart),
// seven days ago. A key's week is the calendar's.
export const WEEK_FROM = `case when a.billing = 'api_key' then date_trunc('week', $2::timestamptz at time zone 'UTC') at time zone 'UTC'
	when a.week_resets_at is null or a.week_resets_at > $2::timestamptz + interval '7 days' then $2::timestamptz - interval '7 days'
	when a.week_resets_at > $2 then a.week_resets_at - interval '7 days' else a.week_resets_at end`;

// Each account with what the ledger holds for agent runs in its week, and for the runs the tool's last report may not
// cover: those still running when it came, or started since. Every API key draws on the one cap treasury holds money for
// this month, on which each run counts with its cost, or its ceiling until it ends.
export const ACCOUNTS = `select a.*, coalesce(u.agent_bps, 0) as agent_bps, coalesce(u.since_report_bps, 0) as since_report_bps,
		(select coalesce(sum(b.cap_cents), 0) from inference_budget b where b.month = to_char($2::timestamptz at time zone 'UTC', 'YYYY-MM')) as cap_cents,
		(select coalesce(sum(coalesce(p.cost_micros, p.ceiling_micros)), 0) from plan_usage p where p.ceiling_micros is not null and p.reserved_at >= date_trunc('month', $2::timestamptz at time zone 'UTC') at time zone 'UTC') as month_micros
	from plan_account a left join lateral (
		select sum(coalesce(p.used_bps, p.estimate_bps)) as agent_bps,
			sum(coalesce(p.used_bps, p.estimate_bps)) filter (where a.reported_at is null or r.finished_at is null or r.finished_at > a.reported_at) as since_report_bps
		from plan_usage p join agent_run r on r.id = p.run where p.account = a.id and p.reserved_at > ${WEEK_FROM}
	) u on true
	where $1::text[] is null or a.id = any($1) order by a.route_order`;

// A hired worker's terms for its runs (G-37, docs/spec/06-agents-and-models.md#staffing-allowances): the task types it
// runs, the route it runs on, its weekly allowance, and what its runs on that route used in the route's week, counted
// as ACCOUNTS counts the week, and its lifecycle state (03's worker lifecycle). A role with no worker row is no hire.
export type Hire = { task_types: readonly string[]; route: AccountId; allowance_bps: number; used_bps: number; state: "active" | "paused" | "retired" };
const HIRE = `select w.task_types, w.route, w.allowance_bps, w.state, coalesce((select sum(coalesce(p.used_bps, p.estimate_bps)) from plan_usage p join agent_run r on r.id = p.run
	where r.role = w.role and p.account = a.id and p.reserved_at > ${WEEK_FROM}), 0)::integer as used_bps
	from worker w join plan_account a on a.id = w.route where w.role = $1`;
export async function readHire(db: pg.Pool | pg.ClientBase, role: string, now: number): Promise<Hire | null> {
	const r = (await db.query(HIRE, [role, new Date(now)])).rows[0];
	return r ? { task_types: r.task_types, route: r.route, allowance_bps: r.allowance_bps, used_bps: r.used_bps, state: r.state } : null;
}
// The run would pass its worker's allowance on the hire's route this week: its tasks wait (06's limits and retirement).
export const spent = (h: Hire, estimate_bps: number) => h.used_bps + estimate_bps > h.allowance_bps;
// Only an active worker starts a run: a paused one waits for control to make it active, and a retired one runs nothing.
const mayStart =(h: Hire | null, estimate_bps: number) => !h || (h.state === "active" && !spent(h, estimate_bps));

// The accounts named, or every plan account with null, as usage.ts counts them. The loop's watchdog reads them all, as
// office_control, so its routes check counts each account as the runner places on it.
export const readAccounts = async (db: pg.Pool | pg.ClientBase, now: number, ids: readonly string[] | null = null): Promise<Account[]> => (await db.query(ACCOUNTS, [ids, new Date(now)])).rows.map(accountOf);

const event = (c: pg.ClientBase, type: string, x: { entity: string; business: string | null; task: string; role: string }, payload: Record<string, unknown>) =>
	c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6, $7)", [newId("event"), type, x.entity, x.business, payload, x.role, x.task]);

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

export async function dbLedger(pool: pg.Pool, configured: readonly AccountConfig[], stages: Stages): Promise<Ledger> {
	for (const a of configured) {
		const billing = "key_file" in a ? "api_key" : "plan";
		await pool.query("insert into plan_account (id, tool, route_order, billing) values ($1, $2, $3, $4) on conflict (id) do nothing", [a.id, a.tool, a.order, billing]);
		// Its runs so far were counted as usage of a plan, or as cash. A new kind of sign-in is a new account.
		const kept = (await pool.query("select tool, billing from plan_account where id = $1", [a.id])).rows[0];
		if (kept.tool !== a.tool || kept.billing !== billing) throw new Error(`account ${a.id} is a ${kept.tool} account billed as ${kept.billing}: give the ${a.tool} ${billing === "plan" ? "plan login" : "API key"} an id of its own`);
	}
	const ids = configured.map((a) => a.id);
	return {
		async accounts(now) {
			return readAccounts(pool, now, ids);
		},
		hire: (role, now) => readHire(pool, role, now),
		async start(s, now, holds) {
			return tx(pool, async (c) => {
				// Starts take every account in one order, so each sees the reservations of the ones before it.
				await c.query("select from plan_account where id = any($1) order by id for update", [ids]);
				if (!holds(await readAccounts(c, now, ids))) return false;
				if (!mayStart(await readHire(c, s.role, now), s.estimate_bps)) return false;
				if (s.stage && !(await room(c, s.evaluationKey, s.stage, stages))) return false;
				await c.query("insert into agent_run (id, task, role, entity, tool_key_sha256, evaluation_key, sandbox, trial, tools) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [s.run, s.task, s.role, s.entity, s.keySha256, s.evaluationKey, s.sandbox, s.stage === "shadow", s.tools]);
				await c.query("insert into plan_usage (run, account, priority, estimate_bps, ceiling_micros) values ($1, $2, $3, $4, $5)", [s.run, s.account, s.priority, s.estimate_bps, s.ceiling_micros]);
				await event(c, "agent_run.started", s, s.payload);
				return true;
			});
		},
		async finish(f) {
			await tx(pool, async (c) => {
				await c.query("update agent_run set finished_at = now(), transcript_sha256 = $2, outcome = $3 where id = $1", [f.run, f.transcript_sha256, f.outcome]);
				await c.query("update plan_usage set used_bps = $2, cost_micros = $3 where run = $1", [f.run, f.used_bps, f.cost_micros]);
				if (f.answered) await c.query("update plan_account set trouble = null where id = $1 and trouble is not null", [f.account]);
				if (f.signals.length) {
					const r = (await c.query("select a.*, 0 as agent_bps, 0 as since_report_bps, 0 as cap_cents, 0 as month_micros, now() as at from plan_account a where id = $1 for update", [f.account])).rows[0];
					const a = f.signals.reduce((x, y) => applySignal(x, y, (r.at as Date).getTime()), accountOf(r));
					// A provider that turned the session away reported nothing about the account's usage.
					const reported = f.signals.some((x) => x.kind !== "refused");
					await c.query("update plan_account set used_bps = $2, week_resets_at = $3, paused_until = $4, removed = $5, reported_at = case when $6 then now() else reported_at end, trouble = $7 where id = $1", [
						f.account,
						a.reported?.used_bps ?? null,
						a.reported ? new Date(a.reported.week_resets_at) : null,
						a.state.kind === "paused" ? new Date(a.state.until) : null,
						a.state.kind === "removed" ? a.state.reason : null,
						reported,
						a.trouble ?? null,
					]);
				}
				await event(c, "agent_run.finished", f, f.payload);
			});
		},
	};
}

// The operating policy's `loop`, whose settings say how many runs each stage takes.
export type Stages = { shadow: ShadowPolicy; canary: CanaryPolicy };
// Whether an evaluation key's stage takes one more run. A canary holds its runs with a verdict and those that wait for
// one. A shadow holds the trials that were accepted and the one that goes, and stops once it has failed (evaluations.ts).
async function room(db: pg.Pool | pg.ClientBase, key: string, stage: LiveStage, p: Stages): Promise<boolean> {
	const trial = stage === "shadow";
	const r = (
		await db.query(
			`select count(*) filter (where v.of in ('accepted', 'pending'))::int as held, count(*) filter (where v.of = 'rejected')::int as rejected
			from agent_run a cross join lateral (select ${trial ? TRIAL_SQL : CANARY_SQL} as of) v where a.evaluation_key = $1 and a.trial = $2`,
			[key, trial],
		)
	).rows[0];
	return trial ? r.held < p.shadow.runs && r.rejected <= p.shadow.max_runs - p.shadow.runs : r.held + r.rejected < p.canary.runs;
}

// G-36, from control's evaluation records (packages/control/tasks/evaluations.ts). A run starts only under a key that
// passed replay. Until the key's shadow has a record its runs are trials, and until its canary has one they are the
// canary's, each reviewed. A stage takes only so many, and the next waits for what they come to. A stage that failed
// stops the key.
export const evaluated =
	(pool: pg.Pool, stages: Stages): Deps["evaluated"] =>
	async (key) => {
		const r = (
			await pool.query("select bool_or(passed) filter (where stage = 'replay') as replay, bool_or(passed) filter (where stage = 'shadow') as shadow, bool_or(passed) filter (where stage = 'canary') as canary from evaluation where key_sha256 = $1", [key])
		).rows[0] as Record<"replay" | LiveStage, boolean | null>;
		if (!r.replay) return { ok: false, reason: "no_evaluation" };
		for (const stage of ["shadow", "canary"] as const) {
			if (r[stage] === false) return { ok: false, reason: `${stage}_failed` };
			if (r[stage] === null) return (await room(pool, key, stage, stages)) ? { ok: true, stage } : { ok: false, reason: `${stage}_full` };
		}
		return { ok: true, stage: null };
	};
