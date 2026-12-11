// The usage ledger and the run rows on Postgres, as office_runner. Each start is one transaction: the agent_run row,
// the run's reservation in plan_usage and agent_run.started. Each finish is one: the run's end, its usage, what the tool
// reported about the account, and agent_run.finished. The rule that picks an account is usage.ts.
import type pg from "pg";
import { newId } from "../core/ids.ts";
import { type Account, type AccountId, applySignal, type Priority, type Signal, type Tool } from "./usage.ts";

export type AccountConfig = { id: string; tool: Tool; order: number; home: string };

export type Started = {
	run: string;
	task: string;
	role: string;
	entity: string;
	business: string | null;
	keySha256: string;
	sandbox: boolean;
	tools: readonly string[];
	account: AccountId;
	priority: Priority;
	estimate_bps: number;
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
	used_bps: number;
	signals: readonly Signal[];
	payload: Record<string, unknown>;
};

export interface Ledger {
	accounts(now: number): Promise<Account[]>;
	// Starts the run only if its placement still holds on the accounts as they stand under a lock, so two runs placed at
	// once never take an account past its cap. False means nothing was written, and the run can be placed again.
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
	};
}

// Each account with what the ledger holds for agent runs in its week, and for the runs the tool's last report may not
// cover: those still running when it came, or started since. The week runs to week_resets_at as the tool last reported
// it; with no report, or a reset more than seven days ahead, which names no week (usage.ts weekStart), the last seven
// days.
export const ACCOUNTS = `select a.*, coalesce(u.agent_bps, 0) as agent_bps, coalesce(u.since_report_bps, 0) as since_report_bps
	from plan_account a left join lateral (
		select sum(coalesce(p.used_bps, p.estimate_bps)) as agent_bps,
			sum(coalesce(p.used_bps, p.estimate_bps)) filter (where a.reported_at is null or r.finished_at is null or r.finished_at > a.reported_at) as since_report_bps
		from plan_usage p join agent_run r on r.id = p.run where p.account = a.id and p.reserved_at >
			case when a.week_resets_at is null or a.week_resets_at > $2::timestamptz + interval '7 days' then $2::timestamptz - interval '7 days'
			when a.week_resets_at > $2 then a.week_resets_at - interval '7 days' else a.week_resets_at end
	) u on true
	where $1::text[] is null or a.id = any($1) order by a.route_order`;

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

export async function dbLedger(pool: pg.Pool, configured: readonly AccountConfig[]): Promise<Ledger> {
	for (const a of configured) await pool.query("insert into plan_account (id, tool, route_order) values ($1, $2, $3) on conflict (id) do nothing", [a.id, a.tool, a.order]);
	const ids = configured.map((a) => a.id);
	return {
		async accounts(now) {
			return readAccounts(pool, now, ids);
		},
		async start(s, now, holds) {
			return tx(pool, async (c) => {
				// Starts take every account in one order, so each sees the reservations of the ones before it.
				await c.query("select from plan_account where id = any($1) order by id for update", [ids]);
				if (!holds(await readAccounts(c, now, ids))) return false;
				await c.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, $6, $7)", [s.run, s.task, s.role, s.entity, s.keySha256, s.sandbox, s.tools]);
				await c.query("insert into plan_usage (run, account, priority, estimate_bps) values ($1, $2, $3, $4)", [s.run, s.account, s.priority, s.estimate_bps]);
				await event(c, "agent_run.started", s, s.payload);
				return true;
			});
		},
		async finish(f) {
			await tx(pool, async (c) => {
				await c.query("update agent_run set finished_at = now(), transcript_sha256 = $2 where id = $1", [f.run, f.transcript_sha256]);
				await c.query("update plan_usage set used_bps = $2 where run = $1", [f.run, f.used_bps]);
				if (f.signals.length) {
					const r = (await c.query("select a.*, 0 as agent_bps, 0 as since_report_bps from plan_account a where id = $1 for update", [f.account])).rows[0];
					const a = f.signals.reduce(applySignal, accountOf(r));
					await c.query("update plan_account set used_bps = $2, week_resets_at = $3, paused_until = $4, removed = $5, reported_at = now() where id = $1", [
						f.account,
						a.reported?.used_bps ?? null,
						a.reported ? new Date(a.reported.week_resets_at) : null,
						a.state.kind === "paused" ? new Date(a.state.until) : null,
						a.state.kind === "removed" ? a.state.reason : null,
					]);
				}
				await event(c, "agent_run.finished", f, f.payload);
			});
		},
	};
}

// G-36: a run starts only when its evaluation key passed replay, shadow and canary.
export const passedEvaluation = (pool: pg.Pool) => async (key: string): Promise<boolean> =>
	Number((await pool.query("select count(distinct stage) as n from evaluation where key_sha256 = $1 and passed", [key])).rows[0].n) === 3;
