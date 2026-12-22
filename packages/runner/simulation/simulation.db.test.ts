// The research team end to end with real simulation runs (build plan PR-15c): control files the records, and the runner,
// as office_runner, runs each submitted run in the sandbox and records it once.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/runner/simulation/simulation.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { type IdeaId, newId, type SimulationRunId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { moveIdea, registerExperiment } from "../../control/research/research.ts";
import { fileEvidencePack, fileIdeaCard, fileModelRecord, filePatternCard, fileSimulationReport, gradeExperiment, simulateRule, submitSimulation } from "../../control/research/team.ts";
import { afford, digestModel, holdbacks, ok, operating, review, type Team, team } from "../../control/research/team-fixture.ts";
import { close, hoursAfter, type Scratch, scratch, type World, world } from "../../control/treasury/fixture.ts";
import { after, before, test } from "../../db/db-test.ts";
import { startRunner } from "../main.ts";
import { inputsOf, runSubmitted } from "./run.ts";
import { codeVersion, runSandboxed } from "./sandbox.ts";

const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000).toISOString() as Instant;
const T1 = hoursAfter(T0, 30);
const example = (name: string) => JSON.parse(readFileSync(new URL(`../../../task-types/research/${name}.eval.json`, import.meta.url), "utf8")).cases[0].output;
const PATTERN = example("pattern_card");
const CLAIM = "clm_01JF6Q3M8V0000000000000001";

let s: Scratch;
let w: World;
let t: Team;
let runner: pg.Pool;
before(async () => {
	s = await scratch("simulation");
	w = await world(s);
	t = await team(s, w);
	const u = new URL(s.url);
	u.username = "office_runner";
	runner = new pg.Pool({ connectionString: u.toString(), max: 4 });
});
after(async () => {
	await close(runner);
	await s.drop();
});

const card = (buyer: string, problem: string) => ({ buyer, problem, offer: "a weekly digest of permit and code filings for their county", why_now: "counties now publish filings as open data (observed)", evidence: ["ev_open_data_2026"], lens: "trade filings" });
const runRow = async (id: string) => (await s.admin.query("select * from simulation_run where id = $1", [id])).rows[0];
// Submit a run as the simulation analyst, and run it as the runner does.
async function run(idea: IdeaId, model: string, sub: object): Promise<SimulationRunId> {
	const { run: id } = ok(await submitSimulation(s.control, t.sims, operating, holdbacks, { idea, model, ...sub } as never, T0));
	assert.ok(await runSubmitted(runner, id));
	return id;
}

test("Result: two creatives and a pattern analyst file ideas, duplicates merge, and one idea reaches Pitch with its evidence pack, model and simulation report", async () => {
	// Source: three filers, four cards, two ideas. The second creative's card and the pattern analyst's idea card have the
	// first card's buyer and problem, so they merge into it.
	const permits = ok(await fileIdeaCard(s.control, t.creative, card("Small HVAC contractors", "missing local permit and code changes"), T0));
	const other = ok(await fileIdeaCard(s.control, t.creative2, card("independent bookkeepers", "chasing clients for missing receipts"), T0));
	const dup = ok(await fileIdeaCard(s.control, t.creative2, card("small HVAC contractors.", "Missing local-permit and code changes"), T0));
	const pattern = ok(await filePatternCard(s.control, t.patterns, PATTERN, T0));
	assert.deepEqual([other.merged, dup.merged, dup.idea, pattern.merged, pattern.idea], [false, true, permits.idea, true, permits.idea]);
	assert.equal(Number((await s.admin.query("select count(*) from idea where entity = $1", [w.entity])).rows[0].count), 2);
	const idea = permits.idea;
	// Screen: the evidence pack, and Compliance's review of the pattern card.
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "screen" }));
	const pack = structuredClone(example("evidence_pack"));
	pack.idea = idea;
	pack.operability.compliance_path = { answer: "yes", evidence: [CLAIM] };
	ok(await fileEvidencePack(s.control, t.market, pack, T0));
	await review(s, t, pattern.pattern_card, "allow", T0);
	await afford(s, t, idea, T0);
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "model" }));
	// Model and Simulate: the digest's record, a base run, its rerun on the recorded seed, and the four acquisition-cost
	// and price sensitivity runs on that seed, each run by the runner in the sandbox.
	const model = ok(await fileModelRecord(s.control, t.quant, digestModel(idea), T0));
	await afford(s, t, idea, T0);
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "simulate" }));
	const base = await run(idea, model, { kind: "base" });
	const rerun = await run(idea, model, { kind: "rerun", of: base });
	const sensitivity = [];
	for (const assumption of ["cac_cents", "price_cents"]) for (const at of ["low", "high"]) sensitivity.push(await run(idea, model, { kind: "sensitivity", base, assumption, at }));
	const b = await runRow(base);
	assert.equal(b.state, "succeeded");
	const reported = ok(await fileSimulationReport(s.control, t.sims, operating, { idea, model, base_run: base, rerun, sensitivity, most_sensitive: "cac_cents", notes: "the acquisition cost moves the loss most" }, T0));
	// The digest's test loses about $100 on the cash path, within its $280 spend ceiling, and reaches its six paid orders
	// about 76% of the time. The report holds the test's error rates.
	assert.equal(reported.passes, true, JSON.stringify(reported));
	assert.deepEqual(reported, { report: reported.report, ...simulateRule(b.result, 28_000, 5_000), false_fail_bps: 969, false_pass_bps: 956 });
	// Test and Pitch: the registration takes the record's test, and the independent reviewer grades the raw orders.
	const r = { experiment: newId("experiment"), idea };
	const reg = ok(await registerExperiment(s.control, t.lead, operating, r, T1));
	assert.deepEqual([reg.false_fail_bps, reg.false_pass_bps], [969, 956]);
	assert.deepEqual(ok(await gradeExperiment(s.control, t.reviewer, { experiment: r.experiment as never, paid_orders: 7, spend_cents: 25_000, notes: "seven paid orders in the window" }, T1)), { passed: true });
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "pitch" }));
	const at = (await s.admin.query("select i.stage, (select count(*)::int from evidence_pack where idea = i.id) as packs, (select id from model_record where idea = i.id) as model, (select id from simulation_report where idea = i.id) as report from idea i where i.id = $1", [idea])).rows[0];
	assert.deepEqual(at, { stage: "pitch", packs: 1, model, report: reported.report });
	const moves = (await s.admin.query("select payload ->> 'to' as to from event where type = 'idea.moved' and payload ->> 'idea' = $1 order by seq", [idea])).rows.map((m) => m.to);
	assert.deepEqual(moves, ["screen", "model", "simulate", "test", "pitch"]);
	assert.equal((await s.admin.query("select stage from idea where id = $1", [other.idea])).rows[0].stage, "source");
});

test("Unit: a simulation rerun with its recorded seed reproduces its report, from inputs the runner read from the model record", async () => {
	const idea = await simulating();
	const model = (await s.admin.query("select id, record from model_record where idea = $1", [idea])).rows[0];
	const base = await run(idea, model.id, { kind: "base" });
	const rerun = await run(idea, model.id, { kind: "rerun", of: base });
	const reported = ok(await fileSimulationReport(s.control, t.sims, operating, { idea, model: model.id, base_run: base, rerun, sensitivity: [], most_sensitive: "cac_cents", notes: "base and rerun" }, T0));
	// A later rerun on the recorded seed gives the stored report's numbers again, under the same code version.
	const again = await runRow(await run(idea, model.id, { kind: "rerun", of: base }));
	const b = await runRow(base);
	assert.equal(again.seed, b.seed);
	assert.deepEqual([again.code_version, again.inputs, again.result], [b.code_version, b.inputs, b.result]);
	const stored = (await s.admin.query("select expected_loss_cents, loss_cap_cents, signal_chance_bps, min_signal_chance_bps, passes, false_fail_bps, false_pass_bps from simulation_report where id = $1", [reported.report])).rows[0];
	const rule = simulateRule(again.result, 28_000, 5_000);
	assert.deepEqual(stored, { ...rule, expected_loss_cents: String(rule.expected_loss_cents), loss_cap_cents: String(rule.loss_cap_cents), false_fail_bps: 969, false_pass_bps: 956 });
	// The runner recorded the code version it ran and the inputs it built from the record by id.
	assert.equal(b.code_version, codeVersion());
	assert.deepEqual(b.inputs, inputsOf(model.record, { kind: "base" }, Number(b.seed), operating.research_team.simulation.runs, holdbacks));
	assert.deepEqual([b.runs, b.cpu_seconds_max], [operating.research_team.simulation.runs, operating.research_team.simulation.cpu_seconds_max]);
	// The runner writes only the outcome, once.
	await assert.rejects(runner.query("update simulation_run set seed = 1 where id = $1", [base]), { code: "42501" });
	await assert.rejects(runner.query("update simulation_run set result = '{}' where id = $1", [base]), { code: "55000" });
	assert.equal(await runSubmitted(runner, base), null);
	const events = (await s.admin.query("select actor, payload from event where type = 'simulation.finished' and payload ->> 'run' = $1", [base])).rows;
	assert.deepEqual(events, [{ actor: `${t.sims.role}@office_runner`, payload: { run: base, state: "succeeded", code_version: b.code_version, cpu_ms: b.cpu_ms } }]);
});

test("L126: the runner process runs each submitted simulation of its entity within its poll, oldest first, with no run setup", async () => {
	const submit = async (at: string) => {
		const idea = await simulating();
		const model = (await s.admin.query("select id from model_record where idea = $1", [idea])).rows[0].id;
		const { run: id } = ok(await submitSimulation(s.control, t.sims, operating, holdbacks, { idea, model, kind: "base" }, T0));
		await s.admin.query("update simulation_run set submitted_at = $2 where id = $1", [id, at]);
		return id;
	};
	const [second, first] = [await submit("2026-12-02T00:00:00.000Z"), await submit("2026-12-01T00:00:00.000Z")];
	const u = new URL(s.url);
	u.username = "office_runner";
	const ticks: { ms: number; f: () => void }[] = [];
	const log: string[] = [];
	const began: string[] = [];
	const r = await startRunner({ OFFICE_ENV: "development", DATABASE_URL: u.toString(), ENTITY: w.entity }, { clock: { now: () => T0, every: (ms, f) => (ticks.push({ ms, f }), () => undefined) }, cli: "unused", simulate: (pool, id) => (began.push(id), runSubmitted(pool, id)), log: (l) => void log.push(l) });
	try {
		const tick = ticks.find((x) => x.ms === 10_000)!;
		// Two ticks while the first pass runs start no second one.
		tick.f();
		tick.f();
		await r.settled();
		assert.deepEqual(began, [first, second], "each run started once");
		assert.deepEqual(await Promise.all([first, second].map(async (id) => (await runRow(id)).state)), ["succeeded", "succeeded"]);
		assert.deepEqual(log.filter((l) => l.startsWith("runner: simulation")), [`runner: simulation ${first} succeeded`, `runner: simulation ${second} succeeded`]);
		// A run submitted later waits for the next tick, and a finished one is not run again.
		const third = await submit("2026-12-03T00:00:00.000Z");
		tick.f();
		await r.settled();
		assert.equal((await runRow(third)).state, "succeeded");
		assert.equal(log.filter((l) => l.startsWith("runner: simulation")).length, 3);
	} finally {
		await r.stop();
	}
});

test("Unit: a simulation past the CPU cap is stopped and recorded as failed", async () => {
	const idea = await simulating();
	const model = (await s.admin.query("select id from model_record where idea = $1", [idea])).rows[0].id;
	// Ten million runs need far more than the one CPU second this policy allows.
	const tight = { ...operating, research_team: { ...operating.research_team, simulation: { ...operating.research_team.simulation, runs: 10_000_000, cpu_seconds_max: 1 } } };
	const { run: id } = ok(await submitSimulation(s.control, t.sims, tight, holdbacks, { idea, model, kind: "base" }, T0));
	const started = Date.now();
	const done = await runSubmitted(runner, id);
	assert.ok(done && !done.outcome.ok && done.outcome.failure === "cpu_cap", JSON.stringify(done?.outcome));
	assert.ok(Date.now() - started < 12_000);
	const row = await runRow(id);
	assert.deepEqual([row.state, row.failure, row.result, row.cpu_seconds_max, row.finished_at !== null], ["failed", "cpu_cap", null, 1, true]);
	const event = (await s.admin.query("select payload from event where type = 'simulation.finished' and payload ->> 'run' = $1", [id])).rows[0].payload;
	assert.deepEqual([event.state, event.failure], ["failed", "cpu_cap"]);
	// A failed run is final, and no report reads it.
	assert.equal(await runSubmitted(runner, id), null);
	const rerun = ok(await submitSimulation(s.control, t.sims, tight, holdbacks, { idea, model, kind: "rerun", of: id }, T0)).run;
	assert.deepEqual(await fileSimulationReport(s.control, t.sims, operating, { idea, model, base_run: id, rerun, sensitivity: [], most_sensitive: "cac_cents", notes: "the base run failed" }, T0), { ok: false, reason: "run_not_succeeded", field: id });
});

test("a run on a host without the sandbox's namespaces is recorded failed, sandbox_unavailable", async () => {
	const idea = await simulating();
	const model = (await s.admin.query("select id from model_record where idea = $1", [idea])).rows[0].id;
	const { run: id } = ok(await submitSimulation(s.control, t.sims, operating, holdbacks, { idea, model, kind: "base" }, T0));
	const done = await runSubmitted(runner, id, (inputs, cap) => runSandboxed(inputs, cap, { unshare: "false" }));
	assert.ok(done && !done.outcome.ok && done.outcome.failure === "sandbox_unavailable", JSON.stringify(done?.outcome));
	const row = await runRow(id);
	assert.deepEqual([row.state, row.failure, row.result], ["failed", "sandbox_unavailable", null]);
});

// A card idea in Simulate with the digest's model record, filed by a creative and moved by the Research lead.
let n = 0;
async function simulating(): Promise<IdeaId> {
	const { idea } = ok(await fileIdeaCard(s.control, t.creative, card(`county contractors ${++n}`, "missing permit changes"), T0));
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "screen" }));
	const pack = structuredClone(example("evidence_pack"));
	pack.idea = idea;
	pack.operability.compliance_path = { answer: "yes", evidence: [CLAIM] };
	ok(await fileEvidencePack(s.control, t.market, pack, T0));
	await afford(s, t, idea, T0);
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "model" }));
	ok(await fileModelRecord(s.control, t.quant, digestModel(idea), T0));
	await afford(s, t, idea, T0);
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "simulate" }));
	return idea;
}
