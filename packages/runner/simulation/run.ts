// The simulation runner on Postgres, as office_runner (build plan PR-15c, gate G-65). It reads a submitted run and its
// model record by id, builds the inputs from the record, never from anything retyped, runs them in the sandbox under the
// run's CPU cap, and records the run once: the code version, the inputs as run, the CPU time and the result, or why it
// failed. A run past the CPU cap is recorded failed, `cpu_cap`. A finished run never changes, so a second runner that
// reaches the same run records nothing.
import type pg from "pg";
import type { Assumption, Holdbacks, ModelSimulation, Variant } from "../../control/research/team.ts";
import { newId, type SimulationRunId } from "../../core/ids.ts";
import { codeVersion, type Outcome, runSandboxed } from "./sandbox.ts";
import type { Inputs } from "./subscription.ts";

// A model record's simulation inputs as the code reads them: cents to dollars and basis points to shares, with the
// test's pass rule as the signal. The base run draws the acquisition cost from the record's low, base and high; a
// sensitivity run holds one assumption at its low or high, the acquisition cost included, and every other at its base.
export function inputsOf(record: { simulation: ModelSimulation; test: { pass_at_least: number } }, variant: Variant, seed: number, runs: number, holdbacks: Holdbacks): Inputs {
	const sim = record.simulation;
	const pick = (a: Assumption) => (variant.kind === "sensitivity" && variant.assumption === a ? sim[a][variant.at] : sim[a].base);
	const cac = variant.kind === "sensitivity" && variant.assumption === "cac_cents" ? { low: pick("cac_cents"), mode: pick("cac_cents"), high: pick("cac_cents") } : { low: sim.cac_cents.low, mode: sim.cac_cents.base, high: sim.cac_cents.high };
	return {
		price: pick("price_cents") / 100,
		variable_cost: pick("variable_cost_cents") / 100,
		monthly_spend: sim.monthly_spend_cents / 100,
		months: sim.months,
		cac: { low: cac.low / 100, mode: cac.mode / 100, high: cac.high / 100 },
		monthly_churn: pick("monthly_churn_bps") / 10_000,
		first_month_refund: pick("first_month_refund_bps") / 10_000,
		signal_sales: record.test.pass_at_least,
		runs,
		seed,
		holdbacks: { refund_window_days: sim.refund_window_days, ...holdbacks, dispute_fee_cents: sim.dispute_fee_cents, price_cents: pick("price_cents") },
	};
}

export type Finished = { run: SimulationRunId; outcome: Outcome; code_version: string; inputs: Inputs };

// Run one submitted run, or return null when it is unknown or already finished.
export async function runSubmitted(pool: pg.Pool, id: SimulationRunId, sandbox = runSandboxed): Promise<Finished | null> {
	const r = (
		await pool.query(
			"select r.entity, r.variant, r.seed, r.runs, r.cpu_seconds_max, r.holdbacks, r.submitted_by, r.state, m.record from simulation_run r join model_record m on m.id = r.model where r.id = $1",
			[id],
		)
	).rows[0];
	if (!r || r.state !== "submitted") return null;
	const inputs = inputsOf(r.record, r.variant, Number(r.seed), r.runs, r.holdbacks);
	const code_version = codeVersion();
	const outcome = await sandbox(inputs, r.cpu_seconds_max);
	const c = await pool.connect();
	try {
		await c.query("begin");
		const done = outcome.ok
			? await c.query("update simulation_run set state = 'succeeded', code_version = $2, inputs = $3, result = $4, cpu_ms = $5, finished_at = now() where id = $1 and state = 'submitted'", [id, code_version, inputs, outcome.result, outcome.cpu_ms])
			: await c.query("update simulation_run set state = 'failed', code_version = $2, inputs = $3, failure = $4, finished_at = now() where id = $1 and state = 'submitted'", [id, code_version, inputs, outcome.failure]);
		if (done.rowCount) {
			const payload = { run: id, state: outcome.ok ? "succeeded" : "failed", code_version, ...(outcome.ok ? { cpu_ms: outcome.cpu_ms } : { failure: outcome.failure, detail: outcome.detail }) };
			await c.query("select append_event($1, 'simulation.finished', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3, $4, null)", [newId("event"), r.entity, payload, r.submitted_by]);
		}
		await c.query("commit");
		return done.rowCount ? { run: id, outcome, code_version, inputs } : null;
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
}
