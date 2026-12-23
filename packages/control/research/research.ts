// The research pipeline on Postgres, as office_control (build plan PR-15, docs/spec/10-research-and-ventures.md): the
// import of R-01 memos, idea stage moves, and experiment registration with its forecast and its loss cap.
//
// Lock order: every transaction calls lock_chain_heads() first (docs/spec/17-audit-and-transcripts.md), then locks the
// idea row, then takes the treasury's own locks when a registration sets its loss cap.
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { type BusinessId, type ExperimentId, type ForecastId, type IdeaId, type LegalEntityId, type ModelRecordId, newId, parseId, type PolicyVersionId, type RoleId } from "../../core/ids.ts";
import type { CeilingKey, EventKey, Instant } from "../../core/treasury/keys.ts";
import { within } from "../treasury/treasury.ts";
import { withinBudget } from "./constraints.ts";
import { answered, askTest, LIVE_PILOT, withdrawTests } from "./market-test.ts";
import { archiveReason, cut, designOf, digestOf, type Line, type Memo, type MemoReason, OPERABILITY, parseMemo, text } from "./memo.ts";
import { type Design, hasPower, MAX_SALES, type Metric, ratesBps } from "./power.ts";

export type Db = pg.PoolClient;
export type Ctx = { entity: LegalEntityId; policyVersion: PolicyVersionId; role: RoleId };
// The sections of spec/policy/operating.launch.json the pipeline reads.
export type ResearchPolicy = {
	experiments: { max_false_fail_bps: number; max_false_pass_bps: number };
	loop: { wip: { screen: number; model: number; test: number; live_pilots: number }; owner_minutes_per_idea_per_month: number };
	research_team: { simulation: { runs: number; cpu_seconds_max: number; min_signal_chance_bps: number } };
};

// A memo's path: one file directly in research/. R-01's check in memos.unit.test.ts holds research/'s files to it.
export const SOURCE = /^research\/[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

export type Stage = "source" | "screen" | "model" | "simulate" | "test" | "pitch" | "incubate" | "scale" | "archived";
export type Reason =
	| MemoReason
	| "not_permitted"
	| "memo_changed"
	| "unknown_idea"
	| "wrong_stage"
	| "stage_full"
	| "owner_minutes_over_limit"
	| "reason_required"
	| "unknown_field"
	| "rate_supplied"
	| "already_registered"
	| "experiment_id_taken"
	| "false_fail_above_limit"
	| "false_pass_above_limit"
	| "ceiling_refused"
	| "own_idea"
	| "invalid_record"
	| "no_evidence_pack"
	| "excluded_category"
	| "launch_constraints_failed"
	| "operability_no"
	| "operability_open"
	| "pattern_card_unreviewed"
	| "no_model_record"
	| "no_simulation_code"
	| "model_already_simulated"
	| "model_changed"
	| "no_simulation_report"
	| "simulate_rule_failed"
	| "test_not_approved"
	| "test_not_declined"
	| "no_retest"
	| "test_not_run"
	| "window_open"
	| "sales_not_read"
	| "unknown_run"
	| "run_not_succeeded"
	| "rerun_mismatch"
	| "unknown_experiment"
	| "already_graded"
	| "test_changed"
	| "base_run_exists"
	| "over_budget"
	| "no_launch_cost";
export type Result<T, R extends string = Reason> = { ok: true; value: T } | { ok: false; reason: R; field: string | null };

export class Refusal<R extends string = Reason> extends Error {
	readonly reason: R;
	readonly field: string | null;
	constructor(reason: R, field: string | null = null) {
		super(field ? `${reason}: ${field}` : reason);
		this.reason = reason;
		this.field = field;
	}
}

// One transaction that holds the chain heads, or for a read, one read-only snapshot that holds nothing. A Refusal rolls
// it back and becomes the result.
export async function tx<T, R extends string>(pool: pg.Pool, body: (c: Db) => Promise<T>, mode: "write" | "read" = "write"): Promise<Result<T, R>> {
	const c = await pool.connect();
	try {
		if (mode === "read") await c.query("begin isolation level repeatable read read only");
		else {
			await c.query("begin");
			await c.query("select lock_chain_heads()");
		}
		const value = await body(c);
		await c.query("commit");
		return { ok: true, value };
	} catch (e) {
		await c.query("rollback");
		if (e instanceof Refusal) return { ok: false, reason: e.reason as R, field: e.field };
		throw e;
	} finally {
		c.release();
	}
}

export async function append(c: Db, ctx: Ctx, type: string, business: BusinessId | null, payload: object): Promise<string> {
	const r = await c.query("select (append_event($1, $2, $3, $4, $5, $6::jsonb, $7)).id", [newId("event"), type, ctx.entity, business, ctx.policyVersion, JSON.stringify(payload), ctx.role]);
	return r.rows[0].id;
}

// The acting role's title, refused unless it is one of these. Roles carry no entity, so the title is the whole check.
export async function actingAs(c: Db, ctx: Ctx, titles: readonly string[]): Promise<string> {
	const r = await c.query("select name from role where id = $1", [ctx.role]);
	if (!titles.includes(r.rows[0]?.name)) throw new Refusal("not_permitted", ctx.role);
	return r.rows[0].name;
}

// The Controller's archive: a forecast is written once, in the transaction that makes it.
export async function archive(c: Db, ctx: Ctx, subject: string, kind: "memo" | "experiment" | "capital", prediction: object, at: Instant): Promise<ForecastId> {
	const id = newId("forecast");
	await c.query("insert into forecast (id, entity, subject, kind, prediction, made_by, made_at) values ($1, $2, $3, $4, $5, $6, $7)", [id, ctx.entity, subject, kind, prediction, ctx.role, at]);
	await append(c, ctx, "forecast.archived", null, { forecast: id, subject, kind });
	return id;
}

// G-40: each stage's work-in-progress limit, and what it counts (docs/spec/14-operating-loop.md#scheduling-and-usage):
// ideas in Screen, Model and Test, where an idea has one test that stands, its latest (L164), and live pilots, which the
// capital memo counts too: the incubating ventures, and the open ones whose market test has not passed. A new idea or
// venture enters a full stage only when another leaves it.
export const IN_STAGE = {
	screen: "select count(*)::int as n from idea where entity = $1 and stage = 'screen'",
	model: "select count(*)::int as n from idea where entity = $1 and stage = 'model'",
	test: "select count(*)::int as n from idea where entity = $1 and stage = 'test'",
	live_pilots: `select count(*)::int as n from business b where b.entity = $1 and ${LIVE_PILOT("b")}`,
} as const;
type Limited = keyof typeof IN_STAGE;
export async function room(c: Db, entity: LegalEntityId, stage: Limited, policy: ResearchPolicy): Promise<void> {
	const r = await c.query(IN_STAGE[stage], [entity]);
	if (r.rows[0].n >= policy.loop.wip[stage]) throw new Refusal("stage_full", stage);
}

// The owner's minutes within policy, unless the CEO overrode the estimate (G-40).
function screened(m: { owner_minutes_per_month: number }, policy: ResearchPolicy, override: RoleId | null): void {
	if (override) return;
	if (m.owner_minutes_per_month > policy.loop.owner_minutes_per_idea_per_month) throw new Refusal("owner_minutes_over_limit", "owner_minutes_per_month");
}

type Pack = {
	launch_constraints: { passes: boolean; excluded_category: string };
	owner_minutes_per_month: number;
	operability: Record<Line, { answer: "yes" | "no" | "open" }>;
	launch_cost: { first_test_cents: number; stack_cents: number };
};

// An idea's latest evidence pack.
async function latestPack(c: Db | pg.Pool, idea: IdeaId): Promise<{ id: string; pack: Pack } | undefined> {
	return (await c.query("select p.id, p.pack from evidence_pack p join event e on e.type = 'evidence_pack.filed' and e.payload ->> 'evidence_pack' = p.id where p.idea = $1 order by e.seq desc limit 1", [idea])).rows[0];
}

// G-84: the record an idea's launch cost comes from in Screen, Model or Simulate, which a CEO's override names: at
// Screen a card idea's latest evidence pack or a memo idea's own memo (the idea, since a memo never changes), and
// after it the latest model record, whose test a registration takes.
export async function costRecord(c: Db | pg.Pool, idea: Pick<IdeaRow, "id" | "stage" | "card_key">): Promise<string | null> {
	if (idea.stage === "model" || idea.stage === "simulate") return (await latestModel(c, idea.id))?.id ?? null;
	return idea.card_key === null ? idea.id : ((await latestPack(c, idea.id))?.id ?? null);
}

// Screen's exit. A memo idea with a "no" operability line or a failed launch-constraint check never reaches Screen: the
// import archives it. A card idea needs its latest evidence pack to pass the launch constraints in no excluded
// category, with every operability line yes, at a launch cost within the constraints (G-84). A memo states no stack, so
// its test's spend ceiling is the lower bound checked. Its pattern cards are `move`'s check.
async function leavesScreen(c: Db, policy: ResearchPolicy, idea: IdeaRow): Promise<void> {
	if (idea.card_key === null) {
		screened(idea.facts, policy, idea.owner_minutes_override);
		return withinBudget(c, idea.id, idea.facts.test.spend_ceiling_cents, idea.id);
	}
	const latest = await latestPack(c, idea.id);
	if (!latest) throw new Refusal("no_evidence_pack", idea.id);
	const { pack } = latest;
	if (pack.launch_constraints.excluded_category !== "none") throw new Refusal("excluded_category", pack.launch_constraints.excluded_category);
	if (!pack.launch_constraints.passes) throw new Refusal("launch_constraints_failed", "launch_constraints");
	for (const line of OPERABILITY) {
		const answer = pack.operability[line].answer;
		if (answer !== "yes") throw new Refusal(answer === "no" ? "operability_no" : "operability_open", line);
	}
	screened(pack, policy, idea.owner_minutes_override);
	// A pack filed before packs stated a launch cost has none to check: it needs a new pack.
	if (!pack.launch_cost) throw new Refusal("no_launch_cost", latest.id);
	await withinBudget(c, idea.id, pack.launch_cost.first_test_cents + pack.launch_cost.stack_cents, latest.id);
}

// G-64: each of the idea's pattern cards reviewed in a decided compliance case on the entity's research business that
// does not block it. A card merges into an idea at any live stage, so every forward move out of Screen or later checks
// it, and so does every registration. It returns those decisions' conditions, which a move records. Code does not
// check that they are met.
async function patternCardsReviewed(c: Db, idea: IdeaId): Promise<string[]> {
	const unreviewed = await c.query(
		`select p.id from pattern_card p where p.idea = $1 and not exists (
			select from compliance_case k join business b on b.id = k.business join event o on o.type = 'case.opened' and o.payload ->> 'case' = k.id
			where b.entity = p.entity and b.research and o.payload ->> 'pattern_card' = p.id and k.state = 'decided'
			and (select d.payload ->> 'outcome' from event d where d.type = 'case.decided' and d.payload ->> 'case' = k.id order by d.seq desc limit 1) <> 'block'
		) order by p.id limit 1`,
		[idea],
	);
	if (unreviewed.rows[0]) throw new Refusal("pattern_card_unreviewed", unreviewed.rows[0].id);
	const decided = await c.query(
		`select d.payload -> 'conditions' as conditions from pattern_card p join event o on o.type = 'case.opened' and o.payload ->> 'pattern_card' = p.id
		cross join lateral (select e.payload from event e where e.type = 'case.decided' and e.payload ->> 'case' = o.payload ->> 'case' order by e.seq desc limit 1) d
		where p.idea = $1 order by p.id`,
		[idea],
	);
	return decided.rows.flatMap((r) => r.conditions ?? []);
}

// The test a model record proposes (task-types/research/model_record.json). It is the one source for the test: the
// Simulate rule reads its spend ceiling as the loss cap and its pass rule as the signal, the report holds its error
// rates, and a registration takes its hypothesis, metric, pass rule, spend ceiling, window and refund policy.
export type ModelTest = { hypothesis: string; metric: Metric; good_cac_cents: number; bad_cac_cents: number; pass_at_least: number; spend_ceiling_cents: number; window_days: number; refund_policy: string };
export const testDesign = (t: ModelTest): Design => ({ metric: t.metric, spend_cents: t.spend_ceiling_cents, pass_at_least: t.pass_at_least, good_cac_cents: t.good_cac_cents, bad_cac_cents: t.bad_cac_cents });

// An idea's latest model record, the one no record replaces, and whether a simulation report on it passed the Simulate
// rule (null: no report yet).
export async function latestModel(
	c: Db | pg.Pool,
	idea: IdeaId,
): Promise<{ id: ModelRecordId; record: { shape: string; test: ModelTest; launch_cost: { stack_cents: number } }; passes: boolean | null } | null> {
	const r = await c.query("select m.id, m.record, s.passes from model_record m left join simulation_report s on s.model = m.id where m.idea = $1 and not exists (select from model_record n where n.replaces = m.id)", [idea]);
	return r.rows[0] ?? null;
}

// Into Simulate: a model record with simulation code that no report has read yet, so an idea sent back needs a new one,
// at a launch cost within the constraints: its test's spend ceiling and its stack (G-84).
async function modeledForSimulate(c: Db, _policy: ResearchPolicy, idea: IdeaRow): Promise<void> {
	const m = await latestModel(c, idea.id);
	if (!m) throw new Refusal("no_model_record", idea.id);
	if (m.record.shape !== "subscription") throw new Refusal("no_simulation_code", m.record.shape);
	if (m.passes !== null) throw new Refusal("model_already_simulated", m.id);
	if (!m.record.launch_cost) throw new Refusal("no_launch_cost", m.id);
	await withinBudget(c, idea.id, m.record.test.spend_ceiling_cents + m.record.launch_cost.stack_cents, m.id);
}
// Out of Simulate: back to Model with the report, or into Test, by registration, only with a report that passed (G-66).
async function reported(c: Db, _policy: ResearchPolicy, idea: IdeaRow): Promise<void> {
	if ((await latestModel(c, idea.id))?.passes == null) throw new Refusal("no_simulation_report", idea.id);
}
async function simulatedPass(c: Db, _policy: ResearchPolicy, idea: IdeaRow): Promise<void> {
	const passes = (await latestModel(c, idea.id))?.passes;
	if (passes == null) throw new Refusal("no_simulation_report", idea.id);
	if (!passes) throw new Refusal("simulate_rule_failed", idea.id);
}
// Into Pitch: the owner approved the idea's test (G-40, L164). Its result comes later, from the venture that runs it.
async function approved(c: Db, _policy: ResearchPolicy, idea: IdeaRow): Promise<void> {
	if ((await answered(c, idea.id))?.outcome !== "approved") throw new Refusal("test_not_approved", idea.id);
}
// Back to Model for a record that proposes another test: from Test once the owner turned this one down, and from Pitch
// once the CEO's latest decision on the latest pitch asks for a retest.
async function declined(c: Db, _policy: ResearchPolicy, idea: IdeaRow): Promise<void> {
	if ((await answered(c, idea.id))?.outcome !== "declined") throw new Refusal("test_not_declined", idea.id);
}
async function retested(c: Db, _policy: ResearchPolicy, idea: IdeaRow): Promise<void> {
	const d = await c.query("select outcome from funding_decision where pitch = (select id from pitch where idea = $1 order by id desc limit 1) order by id desc limit 1", [idea.id]);
	if (d.rows[0]?.outcome !== "retest") throw new Refusal("no_retest", idea.id);
}
const none = async () => {};

const LIVE: readonly Stage[] = ["source", "screen", "model", "simulate", "test", "pitch", "incubate", "scale"];
// The research stage table (G-40, G-66): each move's sources, the stage limit it needs room in, and its guard. Test is
// entered only by registering an experiment, which checks Test's room itself, since every registration adds an
// experiment there. Into Incubate is incubate.ts's, which opens the venture.
type Guard = (c: Db, policy: ResearchPolicy, idea: IdeaRow) => Promise<void>;
const MOVES: Record<"screen" | "model" | "simulate" | "test" | "pitch" | "archived", readonly { from: readonly Stage[]; wip: Limited | null; guard: Guard }[]> = {
	screen: [{ from: ["source"], wip: "screen", guard: none }],
	model: [
		{ from: ["screen"], wip: "model", guard: leavesScreen },
		{ from: ["simulate"], wip: "model", guard: reported },
		{ from: ["test"], wip: "model", guard: declined },
		{ from: ["pitch"], wip: "model", guard: retested },
	],
	simulate: [{ from: ["model"], wip: null, guard: modeledForSimulate }],
	test: [{ from: ["simulate"], wip: null, guard: simulatedPass }],
	pitch: [{ from: ["test"], wip: null, guard: approved }],
	archived: [{ from: LIVE, wip: null, guard: none }],
};
// What moveIdea takes: every move but into Test.
export type Movable = Exclude<keyof typeof MOVES, "test">;
const MOVABLE: readonly string[] = Object.keys(MOVES).filter((k) => k !== "test");

export type IdeaRow = { id: IdeaId; stage: Stage; facts: Memo; card_key: string | null; owner_minutes_override: RoleId | null };
export async function lockIdea(c: Db, entity: LegalEntityId, id: unknown): Promise<IdeaRow> {
	const r = parseId("idea", id).ok ? await c.query("select id, stage, facts, card_key, owner_minutes_override from idea where id = $1 and entity = $2 for update", [id, entity]) : { rows: [] };
	if (!r.rows[0]) throw new Refusal("unknown_idea", typeof id === "string" ? id : null);
	return r.rows[0];
}

// G-66: nobody advances an idea they filed a card for, merged cards included, whatever their title. Sending an idea
// back to Model or archiving it is not advancing it.
export async function notAuthor(c: Db, ctx: Ctx, idea: IdeaId): Promise<void> {
	if ((await c.query("select from idea_card where idea = $1 and author = $2", [idea, ctx.role])).rowCount) throw new Refusal("own_idea", ctx.role);
}

export async function move(c: Db, ctx: Ctx, policy: ResearchPolicy, idea: IdeaRow, to: keyof typeof MOVES, reason: string | null): Promise<void> {
	const m = MOVES[to].find((x) => x.from.includes(idea.stage));
	if (!m) throw new Refusal("wrong_stage", idea.stage);
	const forward = LIVE.indexOf(to as Stage) > LIVE.indexOf(idea.stage);
	if (forward) await notAuthor(c, ctx, idea.id);
	await m.guard(c, policy, idea);
	const conditions = forward && idea.stage !== "source" ? await patternCardsReviewed(c, idea.id) : [];
	if (m.wip) await room(c, ctx.entity, m.wip, policy);
	await c.query("update idea set stage = $2, archived_reason = $3 where id = $1", [idea.id, to, to === "archived" ? reason : null]);
	await append(c, ctx, "idea.moved", null, { idea: idea.id, from: idea.stage, to, reason, ...(conditions.length ? { conditions } : {}) });
	if (idea.stage === "test") await withdrawTests(c, idea.id, (type, payload) => append(c, ctx, type, null, payload));
}

export type Imported = { idea: IdeaId; forecast: ForecastId; stage: Stage; created: boolean };

// Import one memo. A memo is keyed by its path: importing the same file again changes nothing and returns the same
// records, and a changed file at an imported path is refused, since its forecast is archived.
export async function importMemo(pool: pg.Pool, ctx: Ctx, policy: ResearchPolicy, m: { source: string; markdown: string; at: Instant }): Promise<Result<Imported>> {
	// The type is not enough for a caller that parses JSON, and the length cap comes before the pattern.
	if (typeof m.source !== "string" || m.source.length > 200 || !SOURCE.test(m.source)) return { ok: false, reason: "invalid_field", field: "source" };
	if (typeof m.markdown !== "string") return { ok: false, reason: "invalid_field", field: "markdown" };
	const parsed = parseMemo(m.markdown);
	if (!parsed.ok) return parsed;
	const memo = parsed.value;
	const digest = digestOf(m.markdown);
	const design = designOf(memo);
	const rates = ratesBps(design);
	return tx(pool, async (c) => {
		await actingAs(c, ctx, ["research_lead", "owner"]);
		const was = await c.query("select i.id, i.digest, i.stage, f.id as forecast from idea i join forecast f on f.subject = i.id and f.kind = 'memo' where i.entity = $1 and i.source = $2", [ctx.entity, m.source]);
		const w = was.rows[0];
		if (w) {
			if (w.digest !== digest) throw new Refusal("memo_changed", m.source);
			return { idea: w.id, forecast: w.forecast, stage: w.stage, created: false };
		}
		const archived = archiveReason(memo);
		if (!archived) await room(c, ctx.entity, "screen", policy);
		const idea = newId("idea");
		const stage: Stage = archived ? "archived" : "screen";
		await c.query("insert into idea (id, entity, source, digest, facts, stage, archived_reason, filed_by, filed_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [idea, ctx.entity, m.source, digest, memo, stage, archived, ctx.role, m.at]);
		await append(c, ctx, "idea.filed", null, { idea, source: m.source, digest, stage, archived_reason: archived });
		const forecast = await archive(c, ctx, idea, "memo", { model: memo.model, design, rates }, m.at);
		return { idea, forecast, stage, created: true };
	});
}

// The Research lead moves an idea along the stage table, or archives it with a reason. Its author never does (G-66).
export async function moveIdea(pool: pg.Pool, ctx: Ctx, policy: ResearchPolicy, r: { idea: IdeaId; to: Movable; reason?: string }): Promise<Result<Stage>> {
	// The type is not enough for a caller that parses JSON: Test is entered only by a registration.
	if (!MOVABLE.includes(r.to)) return { ok: false, reason: "invalid_field", field: "to" };
	// A null reason is absent. A given one is memo text: at most 2,000 characters, checked before it is read, that
	// Postgres stores as given.
	if (r.reason != null && !text(r.reason)) return { ok: false, reason: "invalid_field", field: "reason" };
	const reason = r.reason == null ? null : cut(r.reason.trim(), 500);
	if (r.to === "archived" && !reason) return { ok: false, reason: "reason_required", field: "reason" };
	return tx(pool, async (c) => {
		const idea = await lockIdea(c, ctx.entity, r.idea);
		await actingAs(c, ctx, ["research_lead"]);
		await move(c, ctx, policy, idea, r.to, reason);
		return r.to;
	});
}

// An idea has no business until Incubate creates the venture's, so its experiment and its pattern cards' compliance
// cases sit under its entity's research business. control opens it at the entity's first registration or pattern card,
// and no role names or creates it. It holds no money of its own: the research and pilot envelopes pay for tests, and
// each experiment's loss cap is its own ceiling.
export async function researchBusiness(c: Db, ctx: Ctx): Promise<BusinessId> {
	const r = await c.query("select id from business where entity = $1 and research", [ctx.entity]);
	if (r.rows[0]) return r.rows[0].id;
	const id = newId("business");
	await c.query("insert into business (id, entity, name, research) values ($1, $2, 'Research', true)", [id, ctx.entity]);
	await append(c, ctx, "research.business_opened", id, { business: id });
	return id;
}

// An experiment's registration (docs/spec/10-research-and-ventures.md#registering-an-experiment). The hypothesis, the
// metric, the pass rule, the spend ceiling, the window and the refund policy are the latest model record's test, which
// Simulate evaluated: the Research lead may leave them out, and one given with another value is refused
// (`test_changed`). The metric's good and bad values come from that test too, and control computes both error rates, so
// neither is a field. Nor is the business: control picks the research business.
export type Registration = {
	experiment: ExperimentId;
	idea: IdeaId;
	hypothesis: string;
	metric: Metric;
	pass_at_least: number;
	spend_ceiling_cents: number;
	window_days: number;
	refund_policy: string;
};
const FROM_TEST = ["hypothesis", "metric", "pass_at_least", "spend_ceiling_cents", "window_days", "refund_policy"] as const;
type Submitted = Omit<Registration, (typeof FROM_TEST)[number]> & Partial<Pick<Registration, (typeof FROM_TEST)[number]>>;
const positive = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0;
const REGISTRATION: { readonly [K in keyof Registration]: (v: unknown) => boolean } = {
	experiment: (v) => parseId("experiment", v).ok,
	idea: (v) => parseId("idea", v).ok,
	hypothesis: text,
	metric: (v) => typeof v === "string" && hasPower(v),
	pass_at_least: positive,
	spend_ceiling_cents: positive,
	window_days: positive,
	refund_policy: text,
};
const RATE = /rate|false_fail|false_pass/;

export function parseRegistration(raw: unknown): Result<Submitted> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, reason: "invalid_field", field: null };
	for (const k of Object.keys(raw)) {
		if (RATE.test(k)) return { ok: false, reason: "rate_supplied", field: k };
		if (!Object.hasOwn(REGISTRATION, k)) return { ok: false, reason: "unknown_field", field: k };
	}
	const r = raw as Record<string, unknown>;
	for (const [k, valid] of Object.entries(REGISTRATION)) {
		if (r[k] === undefined || r[k] === null) {
			if ((FROM_TEST as readonly string[]).includes(k)) continue;
			return { ok: false, reason: "missing_field", field: k };
		}
		if (!valid(r[k])) return { ok: false, reason: k === "metric" ? "no_power_function" : "invalid_field", field: k };
	}
	if ((r.pass_at_least as number) > MAX_SALES) return { ok: false, reason: "design_out_of_range", field: "pass_at_least" };
	return { ok: true, value: r as Submitted };
}

export type Registered = { experiment: ExperimentId; business: BusinessId; forecast: ForecastId; ceiling: string; false_fail_bps: number; false_pass_bps: number; created: boolean };

// G-41 and G-12: register an experiment for an idea in Simulate with a report that passed, or in Test. The test is the
// latest model record's, and control computes its rates before it takes the chain heads. Then, in one transaction, it
// refuses a registrar who filed a card for the idea (G-66), a registration whose idea's facts or latest model record
// changed since, with either rate above its policy limit, or with Test full. It moves the idea into Test, inserts the
// experiment under the research business, archives its forecast and sets its loss cap, a treasury ceiling of the spend
// ceiling, and asks the owner on the Weekly batch whether the test may run (L164). The same registration again returns the
// same records; a different one under the same experiment id is refused.
export async function registerExperiment(pool: pg.Pool, ctx: Ctx, policy: ResearchPolicy, raw: unknown, at: Instant): Promise<Result<Registered>> {
	const parsed = parseRegistration(raw);
	if (!parsed.ok) return parsed;
	const given = parsed.value;
	const facts: Memo | undefined = (await pool.query("select facts from idea where id = $1 and entity = $2", [given.idea, ctx.entity])).rows[0]?.facts;
	if (!facts) return { ok: false, reason: "unknown_idea", field: given.idea };
	// The test is the latest model record's: the Model stage's output, which Simulate evaluated. fileModelRecord keeps
	// its design within the largest one control computes rates for.
	const model = await latestModel(pool, given.idea);
	if (!model) return { ok: false, reason: "no_model_record", field: given.idea };
	const { test } = model.record;
	const changed = FROM_TEST.find((k) => given[k] !== undefined && given[k] !== test[k]);
	if (changed) return { ok: false, reason: "test_changed", field: changed };
	const g: Registration = {
		...given,
		hypothesis: test.hypothesis,
		metric: test.metric,
		pass_at_least: test.pass_at_least,
		spend_ceiling_cents: test.spend_ceiling_cents,
		window_days: test.window_days,
		refund_policy: test.refund_policy,
	};
	const design = testDesign(test);
	const rates = ratesBps(design);
	return tx(pool, async (c) => {
		await actingAs(c, ctx, ["research_lead"]);
		const idea = await lockIdea(c, ctx.entity, g.idea);
		await notAuthor(c, ctx, idea.id);
		if (!isDeepStrictEqual(idea.facts, facts)) throw new Refusal("memo_changed", g.idea);
		if ((await latestModel(c, idea.id))?.id !== model.id) throw new Refusal("model_changed", g.idea);
		const was = (
			await c.query(
				`select x.registration is null as bare, x.registration = $2::jsonb as same, x.business, x.false_fail_bps, x.false_pass_bps, f.id as forecast, l.id as ceiling
				from experiment x left join forecast f on f.subject = x.id and f.kind = 'experiment' left join ceiling l on l.experiment = x.id where x.id = $1`,
				[g.experiment, g],
			)
		).rows[0];
		if (was) {
			// A bare experiment, as the treasury's own rows are, holds the id without a registration.
			if (was.bare) throw new Refusal("experiment_id_taken", g.experiment);
			if (!was.same) throw new Refusal("already_registered", g.experiment);
			return { experiment: g.experiment, business: was.business, forecast: was.forecast, ceiling: was.ceiling, false_fail_bps: was.false_fail_bps, false_pass_bps: was.false_pass_bps, created: false };
		}
		if (idea.stage !== "simulate" && idea.stage !== "test") throw new Refusal("wrong_stage", idea.stage);
		// From Simulate, the move into Test checks the pattern cards. A second registration in Test moves nothing.
		if (idea.stage === "test") await patternCardsReviewed(c, idea.id);
		if (rates.false_fail_bps > policy.experiments.max_false_fail_bps) throw new Refusal("false_fail_above_limit", String(rates.false_fail_bps));
		if (rates.false_pass_bps > policy.experiments.max_false_pass_bps) throw new Refusal("false_pass_above_limit", String(rates.false_pass_bps));
		// A second registration in Test replaces the idea's test, so it takes no second place.
		if (idea.stage === "simulate") await room(c, ctx.entity, "test", policy);
		// G-84: the test's spend ceiling within what the constraints allow now, or the CEO's override of its model record.
		await withinBudget(c, idea.id, g.spend_ceiling_cents, model.id);
		if (idea.stage === "simulate") await move(c, ctx, policy, idea, "test", null);
		const business = await researchBusiness(c, ctx);
		await c.query(
			"insert into experiment (id, business, hypothesis, idea, registration, false_fail_bps, false_pass_bps, registered_by, registered_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
			[g.experiment, business, g.hypothesis, g.idea, g, rates.false_fail_bps, rates.false_pass_bps, ctx.role, at],
		);
		const forecast = await archive(c, ctx, g.experiment, "experiment", { design, ...rates, pass_rule: `at least ${g.pass_at_least} paid orders`, window_days: g.window_days }, at);
		await append(c, ctx, "experiment.registered", business, { experiment: g.experiment, idea: g.idea, design, ...rates, forecast });
		const ceiling = newId("ceiling");
		const set = await within(c, ctx.entity, ctx.role).post({
			type: "ceiling.set",
			id: `${g.experiment}/loss_cap` as EventKey,
			ceiling: ceiling as unknown as CeilingKey,
			limit: g.spend_ceiling_cents,
			at,
			links: { business, kind: "experiment_loss", experiment: g.experiment },
		});
		if (set.outcome.kind !== "applied") throw new Refusal("ceiling_refused", set.outcome.kind === "rejected" ? set.outcome.reason : set.outcome.kind);
		const { stack_cents } = model.record.launch_cost;
		await askTest(
			c,
			{
				experiment: g.experiment,
				idea: g.idea,
				hypothesis: g.hypothesis,
				pass_at_least: g.pass_at_least,
				window_days: g.window_days,
				refund_policy: g.refund_policy,
				spend_ceiling_cents: g.spend_ceiling_cents,
				stack_cents,
				max_cents: g.spend_ceiling_cents + stack_cents,
				...rates,
			},
			at,
			(type, payload) => append(c, ctx, type, null, payload),
		);
		return { experiment: g.experiment, business, forecast, ceiling, ...rates, created: true };
	});
}
