// The research team's records on Postgres, as office_control (build plan PR-15c,
// docs/spec/10-research-and-ventures.md#the-research-team): idea and pattern cards, evidence packs, model records,
// simulation runs submitted for the runner, simulation reports with the Simulate rule, the CEO's override of an
// owner-time estimate, and the independent reviewer's grade of a market test.
//
// Each record's shape is its task type's output schema in task-types/research/, read here, so the file the runner checks
// a report against is the one control files from. control adds the rules a schema cannot state. Lock order is
// research.ts's: the chain heads, then the idea row.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { type ExperimentId, type IdeaCardId, type IdeaId, type ModelRecordId, newId, parseId, type PatternCardId, type SimulationReportId, type SimulationRunId } from "../../core/ids.ts";
import { parseSchema, type Schema, validate } from "../../core/tasks/schema.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { MONTH_DAYS } from "../../runner/simulation/subscription.ts";
import { openCase } from "../compliance/cases.ts";
import { resultsOf } from "./market-test.ts";
import { OPERABILITY, text } from "./memo.ts";
import { expectedSales, MAX_SALES, ratesBps } from "./power.ts";
import { actingAs, append, costRecord, type Ctx, type Db, latestModel, lockIdea, type ModelTest, Refusal, type ResearchPolicy, type Result, researchBusiness, testDesign, tx } from "./research.ts";

const output = (name: string): Schema => parseSchema(JSON.parse(readFileSync(new URL(`../../../task-types/research/${name}.json`, import.meta.url), "utf8")).output.schema);
const field = (s: Schema, key: string): Schema => (s.type === "object" ? s.properties[key]! : assert(`${key} is not in an object schema`));
const items = (s: Schema): Schema => (s.type === "array" ? s.items : assert("not a list schema"));
function assert(message: string): never {
	throw new Error(message);
}
export const SHAPES = {
	card: items(field(output("idea_card"), "cards")),
	pattern: output("pattern_card"),
	pack: output("evidence_pack"),
	model: output("model_record"),
	report: output("simulation_report"),
};

// A body the schema refuses is refused with the first way it breaks it.
function parse<T>(s: Schema, raw: unknown): T {
	const bad = validate(s, raw);
	if (bad.length) throw new Refusal("invalid_record", bad[0]!);
	return raw as T;
}
// Checks a body before its transaction, so a refused one takes no lock: a Refusal is the result.
function checked<T>(f: () => T): Result<T> {
	try {
		return { ok: true, value: f() };
	} catch (e) {
		if (e instanceof Refusal) return { ok: false, reason: e.reason, field: e.field };
		throw e;
	}
}

// Filing needs a research worker whose hire names the task type (docs/spec/06-agents-and-models.md#hiring-workers). The
// Research lead files no card, since an author never moves the idea (G-66) and the lead is the one role that does.
async function mayFile(c: Db, ctx: Ctx, taskType: string): Promise<void> {
	const r = await c.query("select exists (select from worker where role = $1 and entity = $2 and department = 'research' and state = 'active' and $3 = any(task_types)) as hired", [ctx.role, ctx.entity, taskType]);
	if (!r.rows[0].hired) throw new Refusal("not_permitted", ctx.role);
}

export type Card = { buyer: string; problem: string; offer: string; why_now: string; evidence: string[]; lens: string };
// Duplicates are the same buyer and problem (docs/spec/10-research-and-ventures.md#the-research-team): compared after
// Unicode normalization and case folding, with every run of characters that are not letters or digits read as one space.
const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export function cardKey(card: Pick<Card, "buyer" | "problem">): string {
	const [buyer, problem] = [norm(card.buyer), norm(card.problem)];
	if (!buyer) throw new Refusal("invalid_record", "$.buyer has no letter or digit");
	if (!problem) throw new Refusal("invalid_record", "$.problem has no letter or digit");
	return `${buyer}\n${problem}`;
}
function parseCard(raw: unknown): Card & { key: string } {
	const card = parse<Card>(SHAPES.card, raw);
	if (!card.evidence.length) throw new Refusal("invalid_record", "$.evidence is empty");
	return { ...card, key: cardKey(card) };
}

export type Filed = { idea: IdeaId; card: IdeaCardId; merged: boolean };
// A card with the buyer and problem of an idea that is not archived merges into it. Any other card files a new idea in
// Source, which the Research lead moves into Screen when it has room.
async function fileCard(c: Db, ctx: Ctx, card: Card & { key: string }, at: Instant): Promise<Filed> {
	const { key, ...body } = card;
	const id = newId("idea_card");
	const live = (await c.query("select id from idea where entity = $1 and card_key = $2 and stage <> 'archived' for update", [ctx.entity, key])).rows[0];
	if (live) {
		await c.query("insert into idea_card (id, entity, idea, author, card, merged, filed_at) values ($1, $2, $3, $4, $5, true, $6)", [id, ctx.entity, live.id, ctx.role, body, at]);
		await append(c, ctx, "idea.card_merged", null, { idea: live.id, card: id });
		return { idea: live.id, card: id, merged: true };
	}
	const idea = newId("idea");
	await c.query("insert into idea (id, entity, card_key, facts, stage, filed_by, filed_at) values ($1, $2, $3, $4, 'source', $5, $6)", [idea, ctx.entity, key, body, ctx.role, at]);
	await c.query("insert into idea_card (id, entity, idea, author, card, merged, filed_at) values ($1, $2, $3, $4, $5, false, $6)", [id, ctx.entity, idea, ctx.role, body, at]);
	await append(c, ctx, "idea.filed", null, { idea, card: id, stage: "source" });
	return { idea, card: id, merged: false };
}

// A creative's idea card.
export async function fileIdeaCard(pool: pg.Pool, ctx: Ctx, raw: unknown, at: Instant): Promise<Result<Filed>> {
	const card = checked(() => parseCard(raw));
	if (!card.ok) return card;
	return tx(pool, async (c) => {
		await mayFile(c, ctx, "research.idea_card");
		return fileCard(c, ctx, card.value, at);
	});
}

// G-64: a pattern card and the idea card for the agents' version. The schema requires every not-copied item, and the
// database refuses a card without all seven. Filing opens the card's compliance case through the compliance module, on
// the entity's research business, since the idea has no business before Incubate. The case is due at once: its review
// date is the filing's day until Compliance's decision sets the next one, so openCase reads no time zone.
export async function filePatternCard(pool: pg.Pool, ctx: Ctx, raw: unknown, at: Instant): Promise<Result<Filed & { pattern_card: PatternCardId }>> {
	const parsed = checked(() => {
		const body = parse<{ pattern_card: { evidence: string[] }; idea_card: unknown }>(SHAPES.pattern, raw);
		if (!body.pattern_card.evidence.length) throw new Refusal("invalid_record", "$.pattern_card.evidence is empty");
		return { body, card: parseCard(body.idea_card) };
	});
	if (!parsed.ok) return parsed;
	const { body, card } = parsed.value;
	return tx(pool, async (c) => {
		await mayFile(c, ctx, "research.pattern_card");
		const filed = await fileCard(c, ctx, card, at);
		const id = newId("pattern_card");
		await c.query("insert into pattern_card (id, entity, idea, author, card, filed_at) values ($1, $2, $3, $4, $5, $6)", [id, ctx.entity, filed.idea, ctx.role, body.pattern_card, at]);
		await append(c, ctx, "pattern_card.filed", null, { pattern_card: id, idea: filed.idea });
		const review = { reason: "pattern_card", activity: "pattern card review", authorities: [], affected: null, review_on: at.slice(0, 10), pattern_card: id, idea: filed.idea };
		await openCase(c, { ...ctx, tz: "UTC" }, await researchBusiness(c, ctx), review, at);
		return { ...filed, pattern_card: id };
	});
}

// A record about one idea, filed by the worker the task type names while the idea is in the stage that needs it.
async function fileAbout<T extends { idea: string }>(pool: pg.Pool, ctx: Ctx, x: { shape: Schema; raw: unknown; taskType: string; stage: string; check?: (body: T) => void }, body: (c: Db, b: T) => Promise<string>): Promise<Result<string>> {
	const parsed = checked(() => {
		const b = parse<T>(x.shape, x.raw);
		x.check?.(b);
		return b;
	});
	if (!parsed.ok) return parsed;
	const b = parsed.value;
	return tx(pool, async (c) => {
		await mayFile(c, ctx, x.taskType);
		const idea = await lockIdea(c, ctx.entity, b.idea);
		if (idea.stage !== x.stage) throw new Refusal("wrong_stage", idea.stage);
		return body(c, b);
	});
}

type Pack = { idea: IdeaId; operability: Record<string, { answer: string; evidence: string[] }> };
// A market researcher's evidence pack for an idea in Screen. A yes or a no needs its evidence.
export const fileEvidencePack = (pool: pg.Pool, ctx: Ctx, raw: unknown, at: Instant) =>
	fileAbout<Pack>(
		pool,
		ctx,
		{
			shape: SHAPES.pack,
			raw,
			taskType: "research.evidence_pack",
			stage: "screen",
			check: (p) => {
				for (const line of OPERABILITY) if (p.operability[line]!.answer !== "open" && !p.operability[line]!.evidence.length) throw new Refusal("invalid_record", `$.operability.${line}.evidence is empty`);
			},
		},
		async (c, p) => {
			const id = newId("evidence_pack");
			await c.query("insert into evidence_pack (id, entity, idea, author, pack, filed_at) values ($1, $2, $3, $4, $5, $6)", [id, ctx.entity, p.idea, ctx.role, p, at]);
			await append(c, ctx, "evidence_pack.filed", null, { evidence_pack: id, idea: p.idea });
			return id;
		},
	);

// The simulation inputs a model record holds. Each assumption is a low, base and high value with its source.
export const ASSUMPTIONS = ["price_cents", "variable_cost_cents", "cac_cents", "monthly_churn_bps", "first_month_refund_bps"] as const;
export type Assumption = (typeof ASSUMPTIONS)[number];
export type Range = { low: number; base: number; high: number; source: string };
export type ModelSimulation = Record<Assumption, Range> & { monthly_spend_cents: number; months: number; refund_window_days: number; dispute_fee_cents: number };
type Model = { idea: IdeaId; replaces?: ModelRecordId; shape: string; simulation: ModelSimulation; test: ModelTest };
// The reference model draws each month's sales from a Poisson sampler that starts from e to the minus the mean, which is
// exact only while that is far above the smallest double. So a month may expect at most 700 sales at the lowest
// acquisition cost.
export const MAX_MONTHLY_SALES = 700;

// A quant analyst's model record for an idea in Model. Each range is ordered, the good acquisition cost is below the
// bad, the simulation spends at most the test's spend ceiling within its window, since Simulate evaluates the test's
// signal and loss cap, the test's design is one control computes error rates for, and a record that follows another
// names it in `replaces`, since a record a report cites never changes.
export const fileModelRecord = (pool: pg.Pool, ctx: Ctx, raw: unknown, at: Instant) =>
	fileAbout<Model>(
		pool,
		ctx,
		{
			shape: SHAPES.model,
			raw,
			taskType: "research.model_record",
			stage: "model",
			check: (m) => {
				for (const a of ASSUMPTIONS) if (!(m.simulation[a].low <= m.simulation[a].base && m.simulation[a].base <= m.simulation[a].high)) throw new Refusal("invalid_record", `$.simulation.${a} is not low <= base <= high`);
				if (m.test.good_cac_cents >= m.test.bad_cac_cents) throw new Refusal("invalid_record", "$.test.good_cac_cents is not below bad_cac_cents");
				if (m.simulation.monthly_spend_cents / m.simulation.cac_cents.low > MAX_MONTHLY_SALES) throw new Refusal("design_out_of_range", "simulation.monthly_spend_cents");
				if (expectedSales(testDesign(m.test)) > MAX_SALES) throw new Refusal("design_out_of_range", "test.spend_ceiling_cents");
				if (m.simulation.months * m.simulation.monthly_spend_cents > m.test.spend_ceiling_cents) throw new Refusal("design_out_of_range", "simulation.monthly_spend_cents");
				if (m.simulation.months * MONTH_DAYS > m.test.window_days) throw new Refusal("design_out_of_range", "simulation.months");
			},
		},
		async (c, m) => {
			const latest = await latestModel(c, m.idea);
			if ((m.replaces ?? null) !== (latest?.id ?? null)) throw new Refusal("invalid_record", latest ? `$.replaces must name ${latest.id}` : "$.replaces names no record of this idea");
			const id = newId("model_record");
			await c.query("insert into model_record (id, entity, idea, author, record, replaces, filed_at) values ($1, $2, $3, $4, $5, $6, $7)", [id, ctx.entity, m.idea, ctx.role, m, m.replaces ?? null, at]);
			await append(c, ctx, "model_record.filed", null, { model_record: id, idea: m.idea, replaces: m.replaces ?? null });
			return id;
		},
	);

// The treasury's holdback policy in force, which the runner adds to the cash path (docs/spec/05-treasury.md#receipts-and-holdbacks).
export type Holdbacks = { refund_window_share_bps: number; dispute_share_bps: number; dispute_days: number };
export type Variant = { kind: "base" } | { kind: "sensitivity"; assumption: Assumption; at: "low" | "high" };
export type Submission = { idea: IdeaId; model: ModelRecordId } & ({ kind: "base" } | { kind: "rerun"; of: SimulationRunId } | { kind: "sensitivity"; base: SimulationRunId; assumption: Assumption; at: "low" | "high" });
type RunRow = { id: SimulationRunId; idea: IdeaId; model: ModelRecordId; variant: Variant; rerun_of: SimulationRunId | null; seed: string; runs: number; cpu_seconds_max: number; holdbacks: Holdbacks; state: string; code_version: string | null; inputs: unknown; result: Record<string, number> | null };
async function runOf(c: Db, ctx: Ctx, id: unknown, model: ModelRecordId): Promise<RunRow> {
	const r = parseId("simulation_run", id).ok ? await c.query("select * from simulation_run where id = $1 and entity = $2 and model = $3", [id, ctx.entity, model]) : { rows: [] };
	if (!r.rows[0]) throw new Refusal("unknown_run", typeof id === "string" ? id : null);
	return r.rows[0];
}
const seedOf = () => crypto.getRandomValues(new Uint32Array(1))[0]!;
// The simulation analyst's idea, locked in Simulate, and its latest model record, which must be the one named.
async function simulating(c: Db, ctx: Ctx, ideaId: IdeaId, modelId: ModelRecordId) {
	await mayFile(c, ctx, "research.simulation_report");
	const idea = await lockIdea(c, ctx.entity, ideaId);
	if (idea.stage !== "simulate") throw new Refusal("wrong_stage", idea.stage);
	const model = await latestModel(c, idea.id);
	if (model?.id !== modelId) throw new Refusal("model_changed", modelId);
	return { idea, model };
}
// A base run, as simulation_run_one_base in migration 0034 reads it: a rerun of one has its variant too.
const BASE_RUN = "variant ->> 'kind' = 'base' and rerun_of is null";

// G-65: the simulation analyst submits a run of the idea's latest model record, which must have simulation code. A base
// run gets a fresh seed, and the policy's run count and CPU cap. A record has one base run: another is refused while
// one is submitted or succeeded, so a marginal result cannot be drawn again on new seeds until it passes, and a failed
// one may be retried. A rerun repeats a run exactly: its variant, seed, run count, CPU cap and holdbacks. A sensitivity run moves one assumption to its low or high on a base run's seed. The
// runner executes it (packages/runner/simulation).
export async function submitSimulation(pool: pg.Pool, ctx: Ctx, policy: ResearchPolicy, holdbacks: Holdbacks, s: Submission, at: Instant): Promise<Result<{ run: SimulationRunId; seed: number }>> {
	if (!["base", "rerun", "sensitivity"].includes(s.kind) || (s.kind === "sensitivity" && (!ASSUMPTIONS.includes(s.assumption) || (s.at !== "low" && s.at !== "high")))) return { ok: false, reason: "invalid_field", field: "kind" };
	return tx(pool, async (c) => {
		const { idea, model } = await simulating(c, ctx, s.idea, s.model);
		if (model.record.shape !== "subscription") throw new Refusal("no_simulation_code", model.record.shape);
		const sim = policy.research_team.simulation;
		let run: Omit<RunRow, "id" | "idea" | "model" | "state" | "code_version" | "inputs" | "result"> = { variant: { kind: "base" }, rerun_of: null, seed: String(seedOf()), runs: sim.runs, cpu_seconds_max: sim.cpu_seconds_max, holdbacks };
		if (s.kind === "base") {
			const live = (await c.query(`select id from simulation_run where model = $1 and ${BASE_RUN} and state <> 'failed'`, [model.id])).rows[0];
			if (live) throw new Refusal("base_run_exists", live.id);
		}
		if (s.kind === "rerun") {
			const of = await runOf(c, ctx, s.of, model.id);
			run = { variant: of.variant, rerun_of: of.id, seed: of.seed, runs: of.runs, cpu_seconds_max: of.cpu_seconds_max, holdbacks: of.holdbacks };
		}
		if (s.kind === "sensitivity") {
			const base = await runOf(c, ctx, s.base, model.id);
			if (base.variant.kind !== "base") throw new Refusal("invalid_field", "base");
			run = { variant: { kind: "sensitivity", assumption: s.assumption, at: s.at }, rerun_of: null, seed: base.seed, runs: base.runs, cpu_seconds_max: base.cpu_seconds_max, holdbacks: base.holdbacks };
		}
		const id = newId("simulation_run");
		await c.query(
			"insert into simulation_run (id, entity, idea, model, variant, rerun_of, seed, runs, cpu_seconds_max, holdbacks, submitted_by, submitted_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
			[id, ctx.entity, idea.id, model.id, run.variant, run.rerun_of, run.seed, run.runs, run.cpu_seconds_max, run.holdbacks, ctx.role, at],
		);
		await append(c, ctx, "simulation.submitted", null, { run: id, idea: idea.id, model: model.id, variant: run.variant, rerun_of: run.rerun_of, seed: Number(run.seed) });
		return { run: id, seed: Number(run.seed) };
	});
}

// The Simulate rule (docs/spec/10-research-and-ventures.md#the-research-team, G-66), from the base run's result: its
// expected loss, rounded up to the cent, within the loss cap of the test the model record proposes, which is its spend
// ceiling, and its chance of reaching the signal, the test's pass rule, rounded down to the basis point, at least the
// policy's minimum.
export function simulateRule(result: { expected_loss: number; p_signal: number }, lossCapCents: number, minSignalBps: number) {
	const expected_loss_cents = Math.max(0, Math.ceil(-result.expected_loss * 100 - 1e-9));
	const signal_chance_bps = Math.floor(result.p_signal * 10_000 + 1e-9);
	return { expected_loss_cents, loss_cap_cents: lossCapCents, signal_chance_bps, min_signal_chance_bps: minSignalBps, passes: expected_loss_cents <= lossCapCents && signal_chance_bps >= minSignalBps };
}

type Report = { idea: IdeaId; model: ModelRecordId; base_run: SimulationRunId; rerun: SimulationRunId; sensitivity: SimulationRunId[] };
export type Reported = { report: SimulationReportId } & ReturnType<typeof simulateRule> & ReturnType<typeof ratesBps>;
function succeeded(r: RunRow): RunRow {
	if (r.state !== "succeeded") throw new Refusal("run_not_succeeded", r.id);
	return r;
}

// The simulation analyst's report on the idea's latest model record. Its base run and a rerun of it on the recorded seed
// must have succeeded with the same code version, inputs and result (G-65), and each sensitivity run is on the base run's
// seed. control computes the Simulate rule and the test's error rates with power.ts's sum; the report holds no number
// the analyst typed.
export async function fileSimulationReport(pool: pg.Pool, ctx: Ctx, policy: ResearchPolicy, raw: unknown, at: Instant): Promise<Result<Reported>> {
	const parsed = checked(() => parse<Report>(SHAPES.report, raw));
	if (!parsed.ok) return parsed;
	const r = parsed.value;
	return tx(pool, async (c) => {
		const { idea, model } = await simulating(c, ctx, r.idea, r.model);
		if (model.passes !== null) throw new Refusal("model_already_simulated", model.id);
		const base = succeeded(await runOf(c, ctx, r.base_run, model.id));
		if (base.variant.kind !== "base" || base.rerun_of !== null) throw new Refusal("invalid_record", "$.base_run is not a base run");
		const rerun = succeeded(await runOf(c, ctx, r.rerun, model.id));
		if (rerun.rerun_of !== base.id) throw new Refusal("invalid_record", "$.rerun is not a rerun of the base run");
		if (rerun.seed !== base.seed || rerun.code_version !== base.code_version || !isDeepStrictEqual(rerun.inputs, base.inputs) || !isDeepStrictEqual(rerun.result, base.result)) throw new Refusal("rerun_mismatch", rerun.id);
		for (const id of r.sensitivity) {
			const s = succeeded(await runOf(c, ctx, id, model.id));
			if (s.variant.kind !== "sensitivity" || s.seed !== base.seed) throw new Refusal("invalid_record", `$.sensitivity ${id} is not a sensitivity run on the base run's seed`);
		}
		const { test } = model.record;
		const rule = simulateRule(base.result as { expected_loss: number; p_signal: number }, test.spend_ceiling_cents, policy.research_team.simulation.min_signal_chance_bps);
		const rates = ratesBps(testDesign(test));
		const id = newId("simulation_report");
		await c.query(
			`insert into simulation_report (id, entity, idea, model, base_run, rerun, author, report, expected_loss_cents, loss_cap_cents, signal_chance_bps, min_signal_chance_bps, passes, false_fail_bps, false_pass_bps, filed_at)
			values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
			[id, ctx.entity, idea.id, model.id, base.id, rerun.id, ctx.role, r, rule.expected_loss_cents, rule.loss_cap_cents, rule.signal_chance_bps, rule.min_signal_chance_bps, rule.passes, rates.false_fail_bps, rates.false_pass_bps, at],
		);
		await append(c, ctx, "simulation.reported", null, { report: id, idea: idea.id, model: model.id, ...rule, ...rates });
		return { report: id, ...rule, ...rates };
	});
}

// G-40: the CEO argues for an idea whose owner-time estimate is over the limit, with a reason, while it is in Screen.
export async function overrideOwnerMinutes(pool: pg.Pool, ctx: Ctx, r: { idea: IdeaId; reason: string }, _at: Instant): Promise<Result<IdeaId>> {
	if (!text(r.reason)) return { ok: false, reason: "invalid_field", field: "reason" };
	return tx(pool, async (c) => {
		await actingAs(c, ctx, ["ceo"]);
		const idea = await lockIdea(c, ctx.entity, r.idea);
		if (idea.stage !== "screen") throw new Refusal("wrong_stage", idea.stage);
		await c.query("update idea set owner_minutes_override = $2 where id = $1", [idea.id, ctx.role]);
		await append(c, ctx, "idea.owner_minutes_overridden", null, { idea: idea.id, reason: r.reason });
		return idea.id;
	});
}

// G-40, L164: the independent reviewer grades a market test once, after its window. control counts the paid orders and the
// spend from its own records and applies the registered pass rule. The reviewer checks them and says what they show, and
// types no figure in. A grade needs the processor's sales read past the window's end.
export async function gradeExperiment(pool: pg.Pool, ctx: Ctx, g: { experiment: ExperimentId; notes: string }, at: Instant): Promise<Result<{ passed: boolean; paid_orders: number; spend_cents: number }>> {
	if (!text(g.notes)) return { ok: false, reason: "invalid_field", field: "notes" };
	return tx(pool, async (c) => {
		await actingAs(c, ctx, ["independent_reviewer"]);
		const x = parseId("experiment", g.experiment).ok
			? (await c.query("select x.idea, x.registration, x.graded_by, i.business from experiment x join idea i on i.id = x.idea where x.id = $1 and i.entity = $2 for update of x", [g.experiment, ctx.entity])).rows[0]
			: undefined;
		if (!x) throw new Refusal("unknown_experiment", typeof g.experiment === "string" ? g.experiment : null);
		if (x.graded_by) throw new Refusal("already_graded", g.experiment);
		const r = (await resultsOf(c, ctx.entity, g.experiment))!;
		if (!r.started_at || !r.ends_at) throw new Refusal("test_not_run", g.experiment);
		if (Date.parse(at) < Date.parse(r.ends_at)) throw new Refusal("window_open", r.ends_at);
		if (!r.sales_read_at || Date.parse(r.sales_read_at) < Date.parse(r.ends_at)) throw new Refusal("sales_not_read", r.sales_read_at);
		const passed = r.paid_orders >= x.registration.pass_at_least;
		const observed = { paid_orders: r.paid_orders, spend_cents: r.spend_cents, started_at: r.started_at, ends_at: r.ends_at, notes: g.notes };
		await c.query("update experiment set graded_by = $2, observed = $3, passed = $4, graded_at = $5 where id = $1", [g.experiment, ctx.role, observed, passed, at]);
		await append(c, ctx, "experiment.graded", x.business, { experiment: g.experiment, idea: x.idea, observed, passed });
		return { passed, paid_orders: r.paid_orders, spend_cents: r.spend_cents };
	});
}

// G-84: the CEO argues for an idea whose launch cost is over what the constraints allow, with a reason and the most it
// allows, while the idea is in Screen, Model or Simulate. The override names the record the cost came from, which must
// be the idea's current one (`costRecord`), and counts only for that record; the latest for it counts.
export async function overrideBudget(pool: pg.Pool, ctx: Ctx, r: { idea: IdeaId; record: string; up_to_cents: number; reason: string }, _at: Instant): Promise<Result<IdeaId>> {
	if (!Number.isSafeInteger(r.up_to_cents) || r.up_to_cents < 0) return { ok: false, reason: "invalid_field", field: "up_to_cents" };
	if (!text(r.reason)) return { ok: false, reason: "invalid_field", field: "reason" };
	return tx(pool, async (c) => {
		await actingAs(c, ctx, ["ceo"]);
		const idea = await lockIdea(c, ctx.entity, r.idea);
		if (idea.stage !== "screen" && idea.stage !== "model" && idea.stage !== "simulate") throw new Refusal("wrong_stage", idea.stage);
		const record = await costRecord(c, idea);
		if (!record) throw new Refusal(idea.stage === "screen" ? "no_evidence_pack" : "no_model_record", idea.id);
		if (r.record !== record) throw new Refusal("invalid_field", "record");
		await append(c, ctx, "idea.budget_overridden", null, { idea: idea.id, stage: idea.stage, record, up_to_cents: r.up_to_cents, reason: r.reason });
		return idea.id;
	});
}
