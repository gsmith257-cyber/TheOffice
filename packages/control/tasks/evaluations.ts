// G-36's stage records in production (docs/spec/06-agents-and-models.md#evaluation-stages). The runner starts a run only
// under an evaluation key these records allow (packages/runner/ledger.ts evaluated), and control writes every one:
//   replay  when control starts, for each key of each committed passing replay result of the content it serves
//           (evaluations/, replay.ts). The deployed commit is what vouches for it.
//   shadow  with it, on no cases, while no key of the task type ever passed a canary: there is no live version for the
//           candidate to run beside. A task type that has one gets none here, so the runner refuses its changed key.
//   canary  from the verdicts on the key's first `loop.canary.runs` runs (canary.ts), once they decide it.
// Each record commits with its evaluation.recorded event.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { newId } from "../../core/ids.ts";
import type { Registry } from "../../core/tasks/registry.ts";
import type { Stage } from "../../runner/eval.ts";
import { CANARY_SQL } from "./canary.ts";
import { noReplay, type ReplayResult, resultPath } from "./replay.ts";

export type CanaryPolicy = { runs: number; min_accepted_bps: number };
export type Recorded = { subject: string; key: string; stage: Stage; passed: boolean; cases: number };

// Writes a stage's record and its event, unless the key already holds a record of the stage. One lock makes two
// controls' records take turns.
async function record(pool: pg.Pool, entity: string, rows: readonly Recorded[]): Promise<Recorded[]> {
	if (!rows.length) return [];
	const c = await pool.connect();
	const out: Recorded[] = [];
	try {
		await c.query("begin");
		await c.query("select pg_advisory_xact_lock(hashtextextended('evaluation', 0))");
		for (const r of rows) {
			const wrote = await c.query(
				"insert into evaluation (id, subject, key_sha256, stage, passed, cases, recorded_at) select $1, $2, $3, $4, $5, $6, now() where not exists (select from evaluation where key_sha256 = $3 and stage = $4)",
				[newId("evaluation"), r.subject, r.key, r.stage, r.passed, r.cases],
			);
			if (!wrote.rowCount) continue;
			const payload = { task_type: r.subject, evaluation_key: r.key, stage: r.stage, passed: r.passed, cases: r.cases };
			await c.query("select append_event($1, 'evaluation.recorded', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3, null, null)", [newId("event"), entity, payload]);
			out.push(r);
		}
		await c.query("commit");
		return out;
	} catch (e) {
		await c.query("rollback").catch(() => {});
		throw e;
	} finally {
		c.release();
	}
}

// The replay and first-launch shadow records of the results committed at `repo`. `missing` says why each other
// registered type has none, so control's log names every type the runner will refuse.
export async function recordReplays(pool: pg.Pool, x: { entity: string; repo: string; registry: Registry }): Promise<{ recorded: Recorded[]; missing: string[] }> {
	const live = new Set((await pool.query("select distinct subject from evaluation where stage = 'canary' and passed")).rows.map((r) => String(r.subject)));
	const missing: string[] = [];
	const rows = [...x.registry.types.values()].flatMap((t): Recorded[] => {
		const why = noReplay(x.repo, t);
		if (why) {
			missing.push(why);
			return [];
		}
		const r = JSON.parse(readFileSync(join(x.repo, resultPath(t)), "utf8")) as ReplayResult;
		return r.evaluation_keys.flatMap((key) => [
			{ subject: t.name, key, stage: "replay", passed: true, cases: r.cases },
			...(live.has(t.name) ? [] : [{ subject: t.name, key, stage: "shadow" as const, passed: true, cases: 0 }]),
		]);
	});
	return { recorded: await record(pool, x.entity, rows), missing };
}

// The keys in their canary, with their runs' verdicts. A key's canary is decided once `runs` of its runs have a verdict,
// or sooner once too many were rejected for it to pass.
export async function recordCanaries(pool: pg.Pool, x: { entity: string; policy: CanaryPolicy }): Promise<Recorded[]> {
	const keys = (
		await pool.query(
			`select k.key_sha256 as key, k.subject, count(*) filter (where v.of = 'accepted')::int as accepted, count(*) filter (where v.of = 'rejected')::int as rejected
			from (select distinct e.key_sha256, e.subject from evaluation e where e.stage = 'replay' and e.passed and not exists (select from evaluation c where c.key_sha256 = e.key_sha256 and c.stage = 'canary')) k
			join agent_run a on a.evaluation_key = k.key_sha256 cross join lateral (select ${CANARY_SQL} as of) v
			group by k.key_sha256, k.subject order by k.subject, k.key_sha256`,
		)
	).rows;
	const { runs, min_accepted_bps } = x.policy;
	return record(
		pool,
		x.entity,
		keys.flatMap((k): Recorded[] => {
			const cases = k.accepted + k.rejected;
			const base = { subject: String(k.subject), key: String(k.key), stage: "canary" as const, cases };
			if ((runs - k.rejected) * 10_000 < min_accepted_bps * runs) return [{ ...base, passed: false }];
			return cases >= runs ? [{ ...base, passed: true }] : [];
		}),
	);
}

// Whether a run started under a key whose canary has not passed, so its result is reviewed whatever its type's rung.
export const inCanary = async (q: pg.Pool | pg.ClientBase, run: string): Promise<boolean> =>
	!!(await q.query("select from agent_run a where a.id = $1 and a.evaluation_key is not null and not exists (select from evaluation e where e.key_sha256 = a.evaluation_key and e.stage = 'canary' and e.passed)", [run])).rowCount;
