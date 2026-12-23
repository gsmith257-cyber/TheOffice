// The research team against Postgres: idea and pattern cards, duplicates, Screen's exit, Model, Simulate and its
// send-back, and the independent reviewer's grade into Pitch. The fixture finishes runs here;
// packages/runner/simulation runs real ones. Each test has its own entity, so no stage limit carries over.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/research/team.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type IdeaId, type ModelRecordId, newId, type SimulationRunId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { tx as caseTx, reopenCase } from "../compliance/cases.ts";
import { hoursAfter, type Scratch, scratch, type World, world } from "../treasury/fixture.ts";
import { bought, ownerAnswers, salesRead, sold, tested, venture } from "./market-fixture.ts";
import { resultsOf, unproven } from "./market-test.ts";
import { OPERABILITY } from "./memo.ts";
import { latestModel, moveIdea, registerExperiment } from "./research.ts";
import { afford, caseOf, digestModel, fail, finish, holdbacks, ok, operating, PASSING, review, simulated, type Team, team } from "./team-fixture.ts";
import { fileEvidencePack, fileIdeaCard, fileModelRecord, filePatternCard, fileSimulationReport, gradeExperiment, overrideOwnerMinutes, submitSimulation } from "./team.ts";

const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000).toISOString() as Instant;
const T1 = hoursAfter(T0, 30);
const T2 = hoursAfter(T0, 40);
const example = (name: string) => JSON.parse(readFileSync(new URL(`../../../task-types/research/${name}.eval.json`, import.meta.url), "utf8")).cases[0].output;
const PATTERN = example("pattern_card");
const PACK = example("evidence_pack");
const CLAIM = "clm_01JF6Q3M8V0000000000000001";
const NOT_COPIED = ["names", "trademarks", "logos", "text", "images", "designs", "data"];
const refusal = (reason: string, field: string | null) => ({ ok: false, reason, field });

let s: Scratch;
before(async () => {
	s = await scratch("team");
});
after(async () => {
	await s.drop();
});

type Crew = { w: World; t: Team };
const fresh = async (): Promise<Crew> => {
	const w = await world(s);
	return { w, t: await team(s, w) };
};
const count = async (sql: string, args: unknown[] = []) => Number((await s.admin.query(`select count(*) as n from ${sql}`, args)).rows[0].n);
const stageOf = async (idea: IdeaId) => (await s.admin.query("select stage from idea where id = $1", [idea])).rows[0].stage;
let n = 0;
// An idea card with its own buyer and problem unless given.
const card = (buyer = `independent bookkeepers, practice ${++n}`, problem = "chasing clients each month for missing receipts") => ({
	buyer,
	problem,
	offer: "a receipt-chasing service that sends reminders and files what comes back",
	why_now: "complaints about receipt chasing doubled in two bookkeeping forums this year (observed)",
	evidence: ["ev_forum_2026_11"],
	lens: "a manual service the agents could automate",
});
// The evidence pack example for an idea, with every operability line yes.
const pack = (idea: IdeaId, change: (p: any) => void = () => {}) => {
	const p = structuredClone(PACK);
	p.idea = idea;
	for (const line of OPERABILITY) p.operability[line] = { answer: "yes", evidence: [CLAIM] };
	change(p);
	return p;
};
// A registration takes its hypothesis, metric, pass rule, spend ceiling, window and refund policy from the latest model
// record's test.
const registration = (idea: IdeaId, change: object = {}) => ({ experiment: newId("experiment"), idea, ...change });
// A card idea moved through Screen into Model by `by`, with a pack that passes.
async function modeling(x: Crew, by = x.t.lead): Promise<IdeaId> {
	const { idea } = ok(await fileIdeaCard(s.control, x.t.creative, card(), T0));
	ok(await moveIdea(s.control, by, operating, { idea, to: "screen" }));
	ok(await fileEvidencePack(s.control, x.t.market, pack(idea), T0));
	await afford(s, x.t, idea, T0);
	ok(await moveIdea(s.control, by, operating, { idea, to: "model" }));
	return idea;
}

test("G-64 Unit: a pattern card without its full not-copied list is refused, by control and by the database", async () => {
	const x = await fresh();
	const tally = async () => [await count("idea where entity = $1", [x.w.entity]), await count("idea_card where entity = $1", [x.w.entity]), await count("pattern_card where entity = $1", [x.w.entity])];
	for (const item of NOT_COPIED) {
		const missing = structuredClone(PATTERN);
		delete missing.pattern_card.not_copied[item];
		assert.deepEqual(await filePatternCard(s.control, x.t.patterns, missing, T0), refusal("invalid_record", `$.pattern_card.not_copied.${item} is missing`));
		const blank = structuredClone(PATTERN);
		blank.pattern_card.not_copied[item] = " \t";
		assert.deepEqual(await filePatternCard(s.control, x.t.patterns, blank, T0), refusal("invalid_record", `$.pattern_card.not_copied.${item} does not match its pattern`));
	}
	const none = structuredClone(PATTERN);
	delete none.pattern_card.not_copied;
	assert.deepEqual(await filePatternCard(s.control, x.t.patterns, none, T0), refusal("invalid_record", "$.pattern_card.not_copied is missing"));
	assert.deepEqual(await tally(), [0, 0, 0]);
	// The database refuses the same cards from office_control, so no path around control files one.
	const { idea } = ok(await fileIdeaCard(s.control, x.t.creative, card(), T0));
	const insert = (body: object) => s.control.query("insert into pattern_card (id, entity, idea, author, card, filed_at) values ($1, $2, $3, $4, $5, $6)", [newId("pattern_card"), x.w.entity, idea, x.t.patterns.role, body, T0]);
	for (const item of NOT_COPIED) {
		const body = structuredClone(PATTERN.pattern_card);
		delete body.not_copied[item];
		await assert.rejects(insert(body), { code: "23514" }, item);
		body.not_copied[item] = "  ";
		await assert.rejects(insert(body), { code: "23514" }, item);
		body.not_copied[item] = 7;
		await assert.rejects(insert(body), { code: "23514" }, item);
	}
	// Only a pattern analyst files one. The full card files the pattern card and an idea in Source for the agents' version.
	assert.deepEqual(await filePatternCard(s.control, x.t.creative, PATTERN, T0), refusal("not_permitted", x.t.creative.role));
	const filed = ok(await filePatternCard(s.control, x.t.patterns, PATTERN, T0));
	assert.equal(filed.merged, false);
	assert.equal(await stageOf(filed.idea), "source");
	assert.deepEqual((await s.admin.query("select idea, author, card from pattern_card where id = $1", [filed.pattern_card])).rows, [{ idea: filed.idea, author: x.t.patterns.role, card: PATTERN.pattern_card }]);
	assert.deepEqual(await tally(), [2, 2, 1]);
	// Filing it opened its compliance case, through the compliance module, on the entity's research business: an idea
	// before Incubate has no business of its own.
	const opened = await s.admin.query(
		"select b.entity, b.research, k.state, e.payload ->> 'reason' as reason, e.payload ->> 'idea' as idea from compliance_case k join business b on b.id = k.business join event e on e.type = 'case.opened' and e.payload ->> 'case' = k.id where k.id = $1",
		[await caseOf(s, filed.pattern_card)],
	);
	assert.deepEqual(opened.rows, [{ entity: x.w.entity, research: true, state: "open", reason: "pattern_card", idea: filed.idea }]);
});

test("G-66 Unit: the Research lead files no idea card, and an idea's author cannot advance it, a merged card's filer included, whatever the title", async () => {
	const x = await fresh();
	// The launch has one Research lead, who alone moves ideas, so a card from the lead, new or a duplicate, is refused.
	// A creative moves no idea.
	assert.deepEqual(await fileIdeaCard(s.control, x.t.lead, card(), T0), refusal("not_permitted", x.t.lead.role));
	const c = card();
	const theirs = ok(await fileIdeaCard(s.control, x.t.creative, c, T0));
	assert.deepEqual(await fileIdeaCard(s.control, x.t.lead, { ...card(), buyer: c.buyer.toUpperCase(), problem: c.problem }, T0), refusal("not_permitted", x.t.lead.role));
	assert.equal(await count("idea_card where idea = $1", [theirs.idea]), 1);
	assert.deepEqual(await moveIdea(s.control, x.t.creative, operating, { idea: theirs.idea, to: "screen" }), refusal("not_permitted", x.t.creative.role));
	// So the lead takes the creative's idea through Simulate into Test.
	ok(await moveIdea(s.control, x.t.lead, operating, { idea: theirs.idea, to: "screen" }));
	ok(await fileEvidencePack(s.control, x.t.market, pack(theirs.idea), T0));
	await afford(s, x.t, theirs.idea, T0);
	ok(await moveIdea(s.control, x.t.lead, operating, { idea: theirs.idea, to: "model" }));
	assert.equal(await simulated(s, x.t, theirs.idea, T0), true);
	const r = registration(theirs.idea);
	ok(await registerExperiment(s.control, x.t.lead, operating, r, T1));
	assert.equal(await ownerAnswers(s, x.t.owner.role, theirs.idea, T1), null);
	// A card the lead filed before this rule, merged into the idea, makes the lead an author: the lead can neither
	// register another experiment for it nor move it to Pitch, but may archive it.
	await s.admin.query("insert into idea_card (id, entity, idea, author, card, merged, filed_at) values ($1, $2, $3, $4, $5, true, $6)", [newId("idea_card"), x.w.entity, theirs.idea, x.t.lead.role, c, T0]);
	assert.deepEqual(await registerExperiment(s.control, x.t.lead, operating, registration(theirs.idea), T1), refusal("own_idea", x.t.lead.role));
	assert.equal(await count("experiment where idea = $1", [theirs.idea]), 1);
	assert.deepEqual(await moveIdea(s.control, x.t.lead, operating, { idea: theirs.idea, to: "pitch" }), refusal("own_idea", x.t.lead.role));
	assert.equal(await stageOf(theirs.idea), "test");
	ok(await moveIdea(s.control, x.t.lead, operating, { idea: theirs.idea, to: "archived", reason: "its author cannot pitch it" }));
});

test("duplicates merge: cards with one buyer and problem, after case, width, spacing and punctuation, file one idea", async () => {
	const x = await fresh();
	const a = ok(await fileIdeaCard(s.control, x.t.creative, card("Small HVAC contractors", "missing local permit and code changes"), T0));
	const b = ok(await fileIdeaCard(s.control, x.t.creative2, card("  small  ＨＶＡＣ contractors.", "Missing local-permit and code changes!"), T0));
	assert.deepEqual([b.idea, b.merged], [a.idea, true]);
	// The pattern analyst's idea card for the agents' version is the same idea, so its pattern card joins it.
	const p = ok(await filePatternCard(s.control, x.t.patterns, PATTERN, T0));
	assert.deepEqual([p.idea, p.merged], [a.idea, true]);
	const other = ok(await fileIdeaCard(s.control, x.t.creative, card("Small HVAC contractors", "finding licensed helpers in peak season"), T0));
	assert.equal(other.merged, false);
	assert.equal(await count("idea where entity = $1", [x.w.entity]), 2);
	assert.equal(await count("idea_card where idea = $1 and merged", [a.idea]), 2);
	assert.equal(await count("idea_card where idea = $1 and not merged", [a.idea]), 1);
	assert.equal(await count("event where entity = $1 and type = 'idea.card_merged'", [x.w.entity]), 2);
	// An archived idea takes no more cards: the same buyer and problem file a new idea.
	ok(await moveIdea(s.control, x.t.lead, operating, { idea: a.idea, to: "archived", reason: "the county feeds stopped" }));
	const again = ok(await fileIdeaCard(s.control, x.t.creative2, card("small hvac contractors", "missing local permit and code changes"), T0));
	assert.equal(again.merged, false);
	assert.notEqual(again.idea, a.idea);
	// The database holds one live idea per key.
	const key = (await s.admin.query("select card_key from idea where id = $1", [again.idea])).rows[0].card_key;
	assert.equal(key, "small hvac contractors\nmissing local permit and code changes");
	await assert.rejects(s.admin.query("insert into idea (id, entity, card_key, facts, stage, filed_by, filed_at) values ($1, $2, $3, '{}', 'source', $4, now())", [newId("idea"), x.w.entity, key, x.t.creative.role]), { code: "23505" });
	// A buyer with no letter or digit has no key.
	assert.deepEqual(await fileIdeaCard(s.control, x.t.creative, card("-- !!", "anything"), T0), refusal("invalid_record", "$.buyer has no letter or digit"));
	// Only a creative, a pattern analyst or the Research lead files an idea card, and a retired creative no longer does.
	const retired = await x.t.worker("research.idea_card", "creative", "retired");
	assert.deepEqual(await fileIdeaCard(s.control, retired, card(), T0), refusal("not_permitted", retired.role));
	assert.deepEqual(await fileIdeaCard(s.control, x.t.market, card(), T0), refusal("not_permitted", x.t.market.role));
});

test("G-40: a card idea leaves Screen with an evidence pack in no excluded category, every line yes, the owner's minutes or the CEO's override, and its pattern card reviewed", async () => {
	const x = await fresh();
	const { idea, pattern_card } = ok(await filePatternCard(s.control, x.t.patterns, PATTERN, T0));
	const out = () => moveIdea(s.control, x.t.lead, operating, { idea, to: "model" });
	assert.deepEqual(await fileEvidencePack(s.control, x.t.market, pack(idea), T0), refusal("wrong_stage", "source"));
	assert.deepEqual(await out(), refusal("wrong_stage", "source"));
	ok(await moveIdea(s.control, x.t.lead, operating, { idea, to: "screen" }));
	assert.deepEqual(await out(), refusal("no_evidence_pack", idea));
	// Who files a pack, and its evidence.
	assert.deepEqual(await fileEvidencePack(s.control, x.t.creative, pack(idea), T0), refusal("not_permitted", x.t.creative.role));
	assert.deepEqual(await fileEvidencePack(s.control, x.t.market, pack(idea, (p) => (p.operability.no_person.evidence = [])), T0), refusal("invalid_record", "$.operability.no_person.evidence is empty"));
	// The latest pack decides, and code checks each line, whatever the pack's own verdict says.
	const cases: [(p: any) => void, string, string][] = [
		[(p) => (p.launch_constraints.excluded_category = "gambling"), "excluded_category", "gambling"],
		[(p) => (p.launch_constraints.passes = false), "launch_constraints_failed", "launch_constraints"],
		[(p) => (p.operability.compliance_path = { answer: "open", evidence: [] }), "operability_open", "compliance_path"],
		[(p) => (p.operability.partners_api.answer = "no"), "operability_no", "partners_api"],
		[(p) => (p.owner_minutes_per_month = operating.loop.owner_minutes_per_idea_per_month + 1), "owner_minutes_over_limit", "owner_minutes_per_month"],
	];
	for (const [change, reason, field] of cases) {
		ok(await fileEvidencePack(s.control, x.t.market, pack(idea, change), T0));
		assert.deepEqual(await out(), refusal(reason, field));
	}
	// The CEO may argue for the estimate over the limit, with a reason, while the idea is in Screen.
	assert.deepEqual(await overrideOwnerMinutes(s.control, x.t.lead, { idea, reason: "the payout review is the only touch" }, T0), refusal("not_permitted", x.t.lead.role));
	assert.deepEqual(await overrideOwnerMinutes(s.control, x.t.ceo, { idea, reason: "  " }, T0), refusal("invalid_field", "reason"));
	ok(await overrideOwnerMinutes(s.control, x.t.ceo, { idea, reason: "the payout review is the only touch" }, T0));
	assert.equal(await count("event where entity = $1 and type = 'idea.owner_minutes_overridden'", [x.w.entity]), 1);
	await afford(s, x.t, idea, T0);
	// Compliance reviews the pattern card in the case its filing opened. Open, referred to counsel, or decided block, the
	// case keeps the idea in Screen. Reopened and decided allow, it lets the idea out.
	assert.deepEqual(await out(), refusal("pattern_card_unreviewed", pattern_card));
	await review(s, x.t, pattern_card, null, T0);
	assert.deepEqual(await out(), refusal("pattern_card_unreviewed", pattern_card));
	await review(s, x.t, pattern_card, "block", T0);
	assert.deepEqual(await out(), refusal("pattern_card_unreviewed", pattern_card));
	const k = await review(s, x.t, pattern_card, "allow", T0);
	// A case reopened after an allow, as at its review date, is under review again.
	await caseTx(s.control, (c) => reopenCase(c, { ...x.t.compliance, tz: "UTC" }, k, "review_date", T0));
	assert.deepEqual(await out(), refusal("pattern_card_unreviewed", pattern_card));
	// Decided allow with conditions, it lets the idea out, and the move records the conditions. Code does not check
	// that they are met.
	await review(s, x.t, pattern_card, "allow_with_conditions", T0, ["the offer page names no competitor"]);
	ok(await out());
	assert.equal(await stageOf(idea), "model");
	const moved = await s.admin.query("select payload -> 'conditions' as conditions from event where type = 'idea.moved' and payload ->> 'idea' = $1 and payload ->> 'to' = 'model'", [idea]);
	assert.deepEqual(moved.rows, [{ conditions: ["the offer page names no competitor"] }]);
	assert.deepEqual(await overrideOwnerMinutes(s.control, x.t.ceo, { idea, reason: "late" }, T0), refusal("wrong_stage", "model"));
});

test("G-64: a pattern card that merges into an idea past Screen is reviewed before the idea moves on, registers, or registers again", async () => {
	const x = await fresh();
	const c = card();
	const { idea } = ok(await fileIdeaCard(s.control, x.t.creative, c, T0));
	ok(await moveIdea(s.control, x.t.lead, operating, { idea, to: "screen" }));
	ok(await fileEvidencePack(s.control, x.t.market, pack(idea), T0));
	await afford(s, x.t, idea, T0);
	ok(await moveIdea(s.control, x.t.lead, operating, { idea, to: "model" }));
	// A pattern analyst's card for the idea's buyer and problem merges into it at any live stage, and opens its case.
	const late = async () => {
		const p = structuredClone(PATTERN);
		p.idea_card = { ...card(), buyer: c.buyer, problem: c.problem };
		const filed = ok(await filePatternCard(s.control, x.t.patterns, p, T0));
		assert.deepEqual([filed.idea, filed.merged], [idea, true]);
		return filed.pattern_card;
	};
	const inModel = await late();
	const model = ok(await fileModelRecord(s.control, x.t.quant, digestModel(idea), T0)) as ModelRecordId;
	await afford(s, x.t, idea, T0);
	assert.deepEqual(await moveIdea(s.control, x.t.lead, operating, { idea, to: "simulate" }), refusal("pattern_card_unreviewed", inModel));
	await review(s, x.t, inModel, "allow", T0);
	ok(await moveIdea(s.control, x.t.lead, operating, { idea, to: "simulate" }));
	const base = ok(await submitSimulation(s.control, x.t.sims, operating, holdbacks, { idea, model, kind: "base" }, T0)).run;
	const rerun = ok(await submitSimulation(s.control, x.t.sims, operating, holdbacks, { idea, model, kind: "rerun", of: base }, T0)).run;
	for (const r of [base, rerun]) await finish(s, r, PASSING);
	ok(await fileSimulationReport(s.control, x.t.sims, operating, { idea, model, base_run: base, rerun, sensitivity: [], most_sensitive: "cac_cents", notes: "base and rerun match" }, T0));
	// Into Test by registration.
	const inSimulate = await late();
	const first = registration(idea);
	assert.deepEqual(await registerExperiment(s.control, x.t.lead, operating, first, T1), refusal("pattern_card_unreviewed", inSimulate));
	await review(s, x.t, inSimulate, "allow", T0);
	ok(await registerExperiment(s.control, x.t.lead, operating, first, T1));
	// A second registration while in Test, and the move into Pitch.
	const inTest = await late();
	assert.deepEqual(await registerExperiment(s.control, x.t.lead, operating, registration(idea), T1), refusal("pattern_card_unreviewed", inTest));
	assert.equal(await ownerAnswers(s, x.t.owner.role, idea, T1), null);
	assert.deepEqual(await moveIdea(s.control, x.t.lead, operating, { idea, to: "pitch" }), refusal("pattern_card_unreviewed", inTest));
	await review(s, x.t, inTest, "block", T0);
	assert.deepEqual(await moveIdea(s.control, x.t.lead, operating, { idea, to: "pitch" }), refusal("pattern_card_unreviewed", inTest));
	await review(s, x.t, inTest, "allow", T0);
	ok(await registerExperiment(s.control, x.t.lead, operating, registration(idea), T1));
	assert.equal(await ownerAnswers(s, x.t.owner.role, idea, T1), null);
	ok(await moveIdea(s.control, x.t.lead, operating, { idea, to: "pitch" }));
	// Sending an idea back or archiving it is not moving it on, so an unreviewed card never holds those.
	const archived = await modeling(x);
	const p = structuredClone(PATTERN);
	p.idea_card = (await s.admin.query("select facts from idea where id = $1", [archived])).rows[0].facts;
	const stuck = ok(await filePatternCard(s.control, x.t.patterns, p, T0));
	assert.equal(stuck.idea, archived);
	ok(await moveIdea(s.control, x.t.lead, operating, { idea: archived, to: "archived", reason: "the card's pattern needs a licence" }));
});

test("Model into Simulate: a model record with ordered ranges and simulation code, each later record naming the one it replaces", async () => {
	const x = await fresh();
	const idea = await modeling(x);
	const file = (change: (m: any) => void) => fileModelRecord(s.control, x.t.quant, digestModel(idea, change), T0);
	const into = () => moveIdea(s.control, x.t.lead, operating, { idea, to: "simulate" });
	assert.deepEqual(await into(), refusal("no_model_record", idea));
	assert.deepEqual(await fileModelRecord(s.control, x.t.creative, digestModel(idea), T0), refusal("not_permitted", x.t.creative.role));
	assert.deepEqual(await file((m) => (m.simulation.cac_cents.low = 7_000)), refusal("invalid_record", "$.simulation.cac_cents is not low <= base <= high"));
	assert.deepEqual(await file((m) => (m.test.good_cac_cents = 9_000)), refusal("invalid_record", "$.test.good_cac_cents is not below bad_cac_cents"));
	// The reference sampler is exact to 700 sales a month: $140 a month at 20 cents is 700, at 19 cents 737.
	assert.deepEqual(await file((m) => (m.simulation.cac_cents.low = 19)), refusal("design_out_of_range", "simulation.monthly_spend_cents"));
	// The simulation runs the test the record proposes, so it spends at most the test's ceiling within its window: two
	// months of $140.01 is past the $280 ceiling, and three 30-day months are past the 60-day window. So is the smallest
	// step past each: two months of $140 against $279.99, and two 30-day months against 59 days.
	assert.deepEqual(await file((m) => (m.simulation.monthly_spend_cents = 14_001)), refusal("design_out_of_range", "simulation.monthly_spend_cents"));
	assert.deepEqual(await file((m) => (m.test.spend_ceiling_cents = 27_999)), refusal("design_out_of_range", "simulation.monthly_spend_cents"));
	assert.deepEqual(await file((m) => Object.assign(m.simulation, { months: 3, monthly_spend_cents: 9_000 })), refusal("design_out_of_range", "simulation.months"));
	assert.deepEqual(await file((m) => (m.test.window_days = 59)), refusal("design_out_of_range", "simulation.months"));
	const other = ok(await file((m) => (m.shape = "other")));
	assert.deepEqual(await into(), refusal("no_simulation_code", "other"));
	assert.deepEqual(await file(() => {}), refusal("invalid_record", `$.replaces must name ${other}`));
	// The largest test control computes rates for expects 10,000 sales, $300,000 at $30, and simulating less than its
	// ceiling is allowed.
	const largest = ok(await file((m) => ((m.replaces = other), (m.test.spend_ceiling_cents = 30_000_000))));
	const model = ok(await file((m) => ((m.replaces = largest), (m.simulation.cac_cents.low = 20))));
	await afford(s, x.t, idea, T0);
	ok(await into());
	assert.deepEqual(await file((m) => (m.replaces = model)), refusal("wrong_stage", "simulate"));
	assert.deepEqual((await latestModel(s.admin, idea))?.id, model);
	// A record never changes.
	const c = await s.control.connect();
	try {
		await assert.rejects(c.query("update model_record set record = '{}' where id = $1", [model]), { code: "42501" });
	} finally {
		c.release();
	}
});

test("G-65: a run is submitted with a fresh seed and the policy's runs and cap, a rerun repeats it exactly, and the report needs both to agree", async () => {
	const x = await fresh();
	const idea = await modeling(x);
	const model = ok(await fileModelRecord(s.control, x.t.quant, digestModel(idea), T0));
	const submit = (sub: object, by = x.t.sims) => submitSimulation(s.control, by, operating, holdbacks, { idea, model, ...sub } as never, T0);
	assert.deepEqual(await submit({ kind: "base" }), refusal("wrong_stage", "model"));
	await afford(s, x.t, idea, T0);
	ok(await moveIdea(s.control, x.t.lead, operating, { idea, to: "simulate" }));
	assert.deepEqual(await submit({ kind: "base" }, x.t.quant), refusal("not_permitted", x.t.quant.role));
	const base = ok(await submit({ kind: "base" }));
	const row = async (id: SimulationRunId) => (await s.admin.query("select variant, rerun_of, seed, runs, cpu_seconds_max, holdbacks, state, submitted_by from simulation_run where id = $1", [id])).rows[0];
	assert.deepEqual(await row(base.run), { variant: { kind: "base" }, rerun_of: null, seed: String(base.seed), runs: 20_000, cpu_seconds_max: 60, holdbacks, state: "submitted", submitted_by: x.t.sims.role });
	const rerun = ok(await submit({ kind: "rerun", of: base.run }));
	assert.deepEqual(await row(rerun.run), { ...(await row(base.run)), rerun_of: base.run });
	// A rerun keeps the base run's seed and holdbacks whatever the call carries: a seed of its own, or the holdback
	// policy in force now.
	const later = { ...holdbacks, dispute_share_bps: holdbacks.dispute_share_bps + 500 };
	const pinned = ok(await submitSimulation(s.control, x.t.sims, operating, later, { idea, model, kind: "rerun", of: base.run, seed: (base.seed + 1) % 4_294_967_296 } as never, T0));
	assert.deepEqual(await row(pinned.run), { ...(await row(base.run)), rerun_of: base.run });
	const low = ok(await submit({ kind: "sensitivity", base: base.run, assumption: "cac_cents", at: "low" }));
	assert.deepEqual((await row(low.run)).variant, { kind: "sensitivity", assumption: "cac_cents", at: "low" });
	assert.equal(low.seed, base.seed);
	assert.deepEqual(await submit({ kind: "sensitivity", base: base.run, assumption: "price", at: "low" }), refusal("invalid_field", "kind"));
	const report = (runs: { base_run: string; rerun: string; sensitivity?: string[] }) =>
		fileSimulationReport(s.control, x.t.sims, operating, { idea, model, sensitivity: [], most_sensitive: "cac_cents", notes: "the base run and its rerun", ...runs }, T0);
	assert.deepEqual(await report({ base_run: base.run, rerun: rerun.run }), refusal("run_not_succeeded", base.run));
	await finish(s, base.run, PASSING);
	// A rerun that differs in its result, its code version or its seed does not reproduce the base run.
	await finish(s, rerun.run, { ...PASSING, p_signal: 0.7201 });
	assert.deepEqual(await report({ base_run: base.run, rerun: rerun.run }), refusal("rerun_mismatch", rerun.run));
	const code = ok(await submit({ kind: "rerun", of: base.run }));
	await finish(s, code.run, PASSING, "d".repeat(64));
	assert.deepEqual(await report({ base_run: base.run, rerun: code.run }), refusal("rerun_mismatch", code.run));
	const seeded = newId("simulation_run");
	await s.admin.query(
		"insert into simulation_run (id, entity, idea, model, variant, rerun_of, seed, runs, cpu_seconds_max, holdbacks, submitted_by, submitted_at) select $1, entity, idea, model, variant, id, (seed + 1) % 4294967296, runs, cpu_seconds_max, holdbacks, submitted_by, submitted_at from simulation_run where id = $2",
		[seeded, base.run],
	);
	await finish(s, seeded as SimulationRunId, PASSING);
	assert.deepEqual(await report({ base_run: base.run, rerun: seeded }), refusal("rerun_mismatch", seeded));
	// A report names a base run, a rerun of it, and sensitivity runs on its seed.
	const same = ok(await submit({ kind: "rerun", of: base.run }));
	await finish(s, same.run, PASSING);
	assert.deepEqual(await report({ base_run: same.run, rerun: base.run }), refusal("invalid_record", "$.base_run is not a base run"));
	assert.deepEqual(await report({ base_run: base.run, rerun: same.run, sensitivity: [low.run] }), refusal("run_not_succeeded", low.run));
	await finish(s, low.run, { ...PASSING, expected_loss: -40 });
	assert.deepEqual(await report({ base_run: base.run, rerun: same.run, sensitivity: [same.run] }), refusal("invalid_record", `$.sensitivity ${same.run} is not a sensitivity run on the base run's seed`));
	// control computes the rule from the base run: $97.50 expected against the $280 cap, and 72% against 50%, and the
	// test's error rates: six sales on $280 at $30 against $90, 9.7% and 9.6% in the research spec's table.
	const filed = ok(await report({ base_run: base.run, rerun: same.run, sensitivity: [low.run] }));
	assert.deepEqual({ ...filed, report: null }, { report: null, expected_loss_cents: 9_750, loss_cap_cents: 28_000, signal_chance_bps: 7_200, min_signal_chance_bps: 5_000, passes: true, false_fail_bps: 969, false_pass_bps: 956 });
	assert.deepEqual(await report({ base_run: base.run, rerun: same.run }), refusal("model_already_simulated", model));
	// A finished run never changes, even for the table's owner.
	await assert.rejects(s.admin.query("update simulation_run set result = '{}' where id = $1", [base.run]), { code: "55000" });
	// The report's numbers are held to the rule.
	await assert.rejects(s.admin.query("update simulation_report set passes = false where id = $1", [filed.report]), { code: "23514" });
});

test("G-65: a model record has one base run, so a marginal result is not rerun on fresh seeds until it passes, and a failed run is retried", async () => {
	const x = await fresh();
	const into = async () => {
		const idea = await modeling(x);
		const model = ok(await fileModelRecord(s.control, x.t.quant, digestModel(idea), T0)) as ModelRecordId;
		await afford(s, x.t, idea, T0);
		ok(await moveIdea(s.control, x.t.lead, operating, { idea, to: "simulate" }));
		return (sub: object) => submitSimulation(s.control, x.t.sims, operating, holdbacks, { idea, model, ...sub } as never, T0);
	};
	const submit = await into();
	const first = ok(await submit({ kind: "base" }));
	// A second base run on a fresh seed is refused while the first is submitted, and once it succeeded, even at 49.99%,
	// one run count's noise under the 50% minimum.
	assert.deepEqual(await submit({ kind: "base" }), refusal("base_run_exists", first.run));
	await finish(s, first.run, { ...PASSING, p_signal: 0.4999 });
	assert.deepEqual(await submit({ kind: "base" }), refusal("base_run_exists", first.run));
	// The database holds it too, and a rerun or a sensitivity run on its seed is still taken.
	const copy = "insert into simulation_run (id, entity, idea, model, variant, rerun_of, seed, runs, cpu_seconds_max, holdbacks, submitted_by, submitted_at) select $1, entity, idea, model, variant, null, seed + 1, runs, cpu_seconds_max, holdbacks, submitted_by, submitted_at from simulation_run where id = $2";
	await assert.rejects(s.admin.query(copy, [newId("simulation_run"), first.run]), { code: "23505" });
	ok(await submit({ kind: "rerun", of: first.run }));
	ok(await submit({ kind: "sensitivity", base: first.run, assumption: "cac_cents", at: "low" }));
	// A base run the runner recorded failed, as when the host refused the sandbox, may be submitted again.
	const other = await into();
	const lost = ok(await other({ kind: "base" }));
	await fail(s, lost.run, "sandbox_unavailable");
	const again = ok(await other({ kind: "base" }));
	assert.notEqual(again.run, lost.run);
	assert.deepEqual(await other({ kind: "base" }), refusal("base_run_exists", again.run));
});

test("G-66 Simulate: a report that fails the rule never registers, and the lead sends the idea back to Model for a new record or archives it", async () => {
	const x = await fresh();
	const idea = await modeling(x);
	// 49.99% chance of the signal is under the 50% minimum.
	assert.equal(await simulated(s, x.t, idea, T0, { result: { ...PASSING, p_signal: 0.4999 } }), false);
	const first = (await latestModel(s.admin, idea))!.id;
	assert.deepEqual(await registerExperiment(s.control, x.t.lead, operating, registration(idea), T1), refusal("simulate_rule_failed", idea));
	assert.equal(await stageOf(idea), "simulate");
	ok(await moveIdea(s.control, x.t.lead, operating, { idea, to: "model" }));
	// The same record goes back into Simulate only with a new one that replaces it.
	assert.deepEqual(await moveIdea(s.control, x.t.lead, operating, { idea, to: "simulate" }), refusal("model_already_simulated", first));
	// An expected loss a tenth of a cent over the cap fails too: the loss rounds up to the cent.
	assert.equal(await simulated(s, x.t, idea, T0, { replaces: first, result: { ...PASSING, expected_loss: -280.001 } }), false);
	ok(await moveIdea(s.control, x.t.lead, operating, { idea, to: "model" }));
	const second = (await latestModel(s.admin, idea))!.id;
	assert.equal(await simulated(s, x.t, idea, T0, { replaces: second, result: { ...PASSING, expected_loss: -280 } }), true);
	ok(await registerExperiment(s.control, x.t.lead, operating, registration(idea), T1));
	assert.equal(await stageOf(idea), "test");
	// An idea in Simulate with no report yet neither registers nor goes back.
	const other = await modeling(x);
	ok(await fileModelRecord(s.control, x.t.quant, digestModel(other), T0));
	await afford(s, x.t, other, T0);
	ok(await moveIdea(s.control, x.t.lead, operating, { idea: other, to: "simulate" }));
	assert.deepEqual(await moveIdea(s.control, x.t.lead, operating, { idea: other, to: "model" }), refusal("no_simulation_report", other));
	assert.deepEqual(await registerExperiment(s.control, x.t.lead, operating, registration(other), T1), refusal("no_simulation_report", other));
	ok(await moveIdea(s.control, x.t.lead, operating, { idea: other, to: "archived", reason: "the sensitivity runs showed no margin" }));
});

test("Simulate: the model record's test is the one source for the rule, the report's error rates and the registration", async () => {
	const x = await fresh();
	const idea = await modeling(x);
	// The simulation's signal is the test's pass rule and the loss cap its spend ceiling, so a record states neither twice.
	assert.deepEqual(await fileModelRecord(s.control, x.t.quant, digestModel(idea, (m) => (m.simulation.signal_sales = 1)), T0), refusal("invalid_record", "$.simulation.signal_sales is not allowed"));
	assert.deepEqual(await fileModelRecord(s.control, x.t.quant, digestModel(idea, (m) => (m.test.loss_cap_cents = 100_000_000)), T0), refusal("invalid_record", "$.test.loss_cap_cents is not allowed"));
	// A test that expects more than 10,000 sales at its good acquisition cost has no rates control computes: $300,001 at $30.
	assert.deepEqual(await fileModelRecord(s.control, x.t.quant, digestModel(idea, (m) => (m.test.spend_ceiling_cents = 30_000_100)), T0), refusal("design_out_of_range", "test.spend_ceiling_cents"));
	// An expected loss of $5,000 is far past the $280 the test may spend, whatever the signal chance.
	assert.equal(await simulated(s, x.t, idea, T0, { result: { ...PASSING, expected_loss: -5_000, p_signal: 1 } }), false);
	const failed = (await s.admin.query("select expected_loss_cents, loss_cap_cents, false_fail_bps, false_pass_bps, passes from simulation_report where idea = $1", [idea])).rows;
	assert.deepEqual(failed, [{ expected_loss_cents: "500000", loss_cap_cents: "28000", false_fail_bps: 969, false_pass_bps: 956, passes: false }]);
	ok(await moveIdea(s.control, x.t.lead, operating, { idea, to: "model" }));
	// A new record with five sales to pass: the report holds its rates, 50.1% and 20.4% wide at $60 against $90.
	const first = (await latestModel(s.admin, idea))!.id;
	assert.equal(await simulated(s, x.t, idea, T0, { replaces: first, test: { pass_at_least: 5, good_cac_cents: 6_000 } }), true);
	const passed = (await s.admin.query("select false_fail_bps, false_pass_bps from simulation_report where idea = $1 and passes", [idea])).rows;
	assert.deepEqual(passed, [{ false_fail_bps: 5_008, false_pass_bps: 2_038 }]);
	// The registration is the record's test: any of its six fields with another value is refused, before the rates. The
	// refund policy shapes the cash path Simulate ran, so it is the test's too.
	const fields = [["hypothesis", "Bookkeepers buy at any cost."], ["metric", "conversion_rate"], ["pass_at_least", 6], ["spend_ceiling_cents", 28_001], ["window_days", 30], ["refund_policy", "no refunds"]] as const;
	for (const [k, v] of fields) {
		const want = k === "metric" ? refusal("no_power_function", "metric") : refusal("test_changed", k);
		assert.deepEqual(await registerExperiment(s.control, x.t.lead, operating, registration(idea, { [k]: v }), T1), want);
	}
	// Given as the record has them, or left out, they register that test, whose rates the policy then refuses.
	const theTest = { hypothesis: "buyers pay $49 a month for at most $30 of acquisition each", metric: "paid_acquisition", pass_at_least: 5, spend_ceiling_cents: 28_000, window_days: 60, refund_policy: "full refund within 30 days" };
	const same = registration(idea, theTest);
	assert.deepEqual(await registerExperiment(s.control, x.t.lead, operating, same, T1), refusal("false_fail_above_limit", "5008"));
	const loose = { ...operating, experiments: { max_false_fail_bps: 10_000, max_false_pass_bps: 10_000 } };
	const r = registration(idea);
	const reg = ok(await registerExperiment(s.control, x.t.lead, loose, r, T1));
	assert.deepEqual([reg.false_fail_bps, reg.false_pass_bps], [5_008, 2_038]);
	const stored = (await s.admin.query("select registration from experiment where id = $1", [r.experiment])).rows[0].registration;
	assert.deepEqual(stored, { ...r, ...theTest });
});

// A test the owner approved, of an idea whose venture is open: the state the funding and the launch leave.
async function live(x: Crew) {
	const idea = await modeling(x);
	assert.equal(await simulated(s, x.t, idea, T0), true);
	const r = registration(idea);
	ok(await registerExperiment(s.control, x.t.lead, operating, r, T1));
	assert.equal(await ownerAnswers(s, x.t.owner.role, idea, T1), null);
	const business = await venture(s, { entity: x.w.entity, idea });
	const connector = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector, business]);
	const entity = x.w.entity as string;
	const day = (n: number) => hoursAfter(T1, 24 * n);
	const grade = (at: Instant, by = x.t.reviewer, experiment: unknown = r.experiment, notes = "no other purchase in the window brought these orders") => gradeExperiment(s.control, by, { experiment: experiment as never, notes }, at);
	const sale = (payer: number, at: Instant, then?: "refunded" | "part" | "disputed") => sold(s, { entity, business, connector, payer, at, ...(then ? { then } : {}) });
	return { idea, entity, business, experiment: r.experiment as string, day, grade, sale, buy: (at: Instant, more: object = {}) => bought(s, { entity, business, experiment: r.experiment as string, at, ...more }) };
}

test("the owner answers each test once, a decline sends its idea back to Model, and only an approved one reaches Pitch", async () => {
	const x = await fresh();
	const idea = await modeling(x);
	assert.equal(await simulated(s, x.t, idea, T0), true);
	const r = registration(idea);
	ok(await registerExperiment(s.control, x.t.lead, operating, r, T1));
	// The owner reads the test as registered and the most it can cost, and that nobody has bought anything is the page's to
	// say. The registration opens the item once, however often it is sent.
	ok(await registerExperiment(s.control, x.t.lead, operating, r, T1));
	const items = () => s.admin.query("select o.id, o.act, o.business, o.cleared_at, o.deadline, e.payload -> 'market_test' as ask from event e join owner_exception o on o.id = e.payload ->> 'owner_exception' where e.payload -> 'market_test' ->> 'idea' = $1 order by e.seq", [idea]).then((q) => q.rows);
	const [asked, ...others] = await items();
	assert.deepEqual(others, []);
	assert.deepEqual(asked, {
		id: asked.id,
		act: "Decide whether to test an idea on real customers, for up to $430.00",
		business: null,
		cleared_at: null,
		deadline: new Date(hoursAfter(T1, 168)),
		ask: { experiment: r.experiment, idea, hypothesis: "buyers pay $49 a month for at most $30 of acquisition each", pass_at_least: 6, window_days: 60, refund_policy: "full refund within 30 days", spend_ceiling_cents: 28_000, stack_cents: 15_000, max_cents: 43_000, false_fail_bps: 969, false_pass_bps: 956 },
	});
	// Until the owner answers, the idea can neither go on nor go back.
	const to = (stage: "pitch" | "model") => moveIdea(s.control, x.t.lead, operating, { idea, to: stage });
	assert.deepEqual(await to("pitch"), refusal("test_not_approved", idea));
	assert.deepEqual(await to("model"), refusal("test_not_declined", idea));
	const answer = (a: object) => ownerAnswers(s, x.t.owner.role, idea, T1, a as never);
	assert.equal(await answer({ outcome: "maybe" }), "test_decision_required");
	assert.equal(await answer({ outcome: "declined", reason: " " }), "test_reason_required");
	assert.equal(await answer({ outcome: "declined", reason: "x".repeat(501) }), "test_reason_required");
	assert.equal(await count("test_approval where experiment = $1", [r.experiment]), 0);
	assert.equal(await answer({ outcome: "declined", reason: " try it for $50 first " }), null);
	assert.deepEqual((await s.admin.query("select outcome, max_cents, reason, decided_by from test_approval where experiment = $1", [r.experiment])).rows, [{ outcome: "declined", max_cents: "43000", reason: "try it for $50 first", decided_by: x.t.owner.role }]);
	assert.deepEqual(await to("pitch"), refusal("test_not_approved", idea));
	ok(await to("model"));
	assert.equal(await stageOf(idea), "model");
	// The cheaper test is the owner's to answer afresh: the first answer says nothing of it.
	assert.equal(await simulated(s, x.t, idea, T1, { replaces: (await s.admin.query("select id from model_record where idea = $1", [idea])).rows[0].id }), true);
	ok(await registerExperiment(s.control, x.t.lead, operating, registration(idea), T2));
	assert.deepEqual(await to("model"), refusal("test_not_declined", idea));
	assert.deepEqual(await to("pitch"), refusal("test_not_approved", idea));
	assert.equal(await ownerAnswers(s, x.t.owner.role, idea, T2), null);
	assert.deepEqual(await to("model"), refusal("test_not_declined", idea));
	ok(await to("pitch"));
	assert.equal(await stageOf(idea), "pitch");
	assert.deepEqual((await items()).map((i) => i.cleared_at !== null), [true, true]);
});

test("a test that another replaces, or whose idea is archived, takes back what it asked the owner", async () => {
	const x = await fresh();
	const idea = await modeling(x);
	assert.equal(await simulated(s, x.t, idea, T0), true);
	const [first, second] = [registration(idea), registration(idea)];
	ok(await registerExperiment(s.control, x.t.lead, operating, first, T1));
	ok(await registerExperiment(s.control, x.t.lead, operating, second, T2));
	const open = () => s.admin.query("select e.payload -> 'market_test' ->> 'experiment' as x from event e join owner_exception o on o.id = e.payload ->> 'owner_exception' where e.payload -> 'market_test' ->> 'idea' = $1 and o.cleared_at is null", [idea]).then((q) => q.rows.map((o) => o.x));
	assert.deepEqual(await open(), [second.experiment]);
	ok(await moveIdea(s.control, x.t.lead, operating, { idea, to: "archived", reason: "the licence costs too much" }));
	assert.deepEqual(await open(), []);
	const withdrawn = await s.admin.query("select count(*)::int as n from event e where e.type = 'owner.exception_cleared' and e.entity = $1 and (e.payload ->> 'withdrawn')::boolean", [x.w.entity]);
	assert.equal(withdrawn.rows[0].n, 2);
	assert.equal(await count("test_approval where experiment = any ($1)", [[first.experiment, second.experiment]]), 0);
});

test("control counts a test's paid orders and spend from its own records, once its window ended and the sales were read past it, and the registered rule grades them, never the role that proposed the test (SOD-07)", async () => {
	const x = await fresh();
	const v = await live(x);
	const unknown = newId("experiment");
	assert.deepEqual(await v.grade(v.day(61), x.t.lead), refusal("not_permitted", x.t.lead.role));
	assert.deepEqual(await v.grade(v.day(61), x.t.reviewer, unknown), refusal("unknown_experiment", unknown));
	assert.deepEqual(await v.grade(v.day(61), x.t.reviewer, v.experiment, " "), refusal("invalid_field", "notes"));
	// No purchase has been made for it: one of another test, one that names none, one still running and one of another kind
	// begin nothing.
	await v.buy(v.day(-3), { experiment: newId("experiment") });
	await v.buy(v.day(-3), { experiment: undefined, vendor: "hosting", cents: 900 });
	await v.buy(v.day(-2), { to: "failed" });
	await v.buy(v.day(-2), { kind: "refund" });
	await v.buy(v.day(-2), { business: await x.w.business() });
	const none = (await resultsOf(s.control, v.entity, v.experiment))!;
	assert.deepEqual([none.started_at, none.ends_at, none.paid_orders, none.spend_cents, none.purchases], [null, null, 0, 0, []]);
	assert.deepEqual(await v.grade(v.day(61)), refusal("test_not_run", v.experiment));
	// The first advert starts the window of 60 days, and a second one adds to its spend.
	const first = await v.buy(v.day(0), { cents: 20_000 });
	const second = await v.buy(v.day(10), { cents: 6_000 });
	const other = await v.buy(v.day(12), { experiment: undefined, vendor: "newsletter", cents: 1_500 });
	// Five customers count: one who paid twice, one refunded in part, one who paid again after a full refund, and two more.
	await v.sale(1, v.day(1));
	await v.sale(1, v.day(2));
	await v.sale(2, v.day(3), "part");
	await v.sale(3, v.day(4), "refunded");
	await v.sale(3, v.day(5));
	await v.sale(4, v.day(0));
	await v.sale(5, hoursAfter(v.day(60), -1));
	// None of these do: refunded in full, disputed, a customer from before the test, one after it, and one refunded in the
	// window who paid again after it.
	await v.sale(6, v.day(6), "refunded");
	await v.sale(7, v.day(6), "disputed");
	await v.sale(8, v.day(-1));
	await v.sale(8, v.day(7));
	await v.sale(9, v.day(60));
	await v.sale(10, v.day(8), "refunded");
	await v.sale(10, v.day(61));
	// The window is open to its last instant, and a grade waits for a completed read of the sales at or past its end.
	assert.deepEqual(await v.grade(hoursAfter(v.day(60), -1)), refusal("window_open", v.day(60)));
	assert.deepEqual(await v.grade(v.day(60)), refusal("sales_not_read", null));
	await salesRead(s, v.entity, hoursAfter(v.day(60), -1));
	await salesRead(s, v.entity, hoursAfter(v.day(60), 1), "missed");
	await salesRead(s, (await fresh()).w.entity, v.day(60));
	assert.deepEqual(await v.grade(v.day(60)), refusal("sales_not_read", hoursAfter(v.day(60), -1)));
	await salesRead(s, v.entity, v.day(60));
	assert.deepEqual(await resultsOf(s.control, v.entity, v.experiment), {
		started_at: v.day(0),
		ends_at: v.day(60),
		sales_read_at: v.day(60),
		paid_orders: 5,
		spend_cents: 26_000,
		purchases: [
			{ request: first, vendor: "ads", amount_cents: 20_000, for_test: true, made_at: v.day(0) },
			{ request: second, vendor: "ads", amount_cents: 6_000, for_test: true, made_at: v.day(10) },
			{ request: other, vendor: "newsletter", amount_cents: 1_500, for_test: false, made_at: v.day(12) },
		],
	});
	assert.equal(await resultsOf(s.control, (await fresh()).w.entity, v.experiment), null, "another entity's reader");
	// Five orders against a rule of six fails, whatever the reviewer's notes say, and the grade is final.
	assert.equal(await unproven(s.control, v.business), true);
	assert.deepEqual(ok(await v.grade(v.day(60))), { passed: false, paid_orders: 5, spend_cents: 26_000 });
	assert.equal(await unproven(s.control, v.business), true);
	assert.deepEqual(await v.grade(v.day(61)), refusal("already_graded", v.experiment));
	const observed = { paid_orders: 5, spend_cents: 26_000, started_at: v.day(0), ends_at: v.day(60), notes: "no other purchase in the window brought these orders" };
	assert.deepEqual((await s.admin.query("select graded_by, observed, passed from experiment where id = $1", [v.experiment])).rows[0], { graded_by: x.t.reviewer.role, observed, passed: false });
	assert.deepEqual((await s.admin.query("select business, payload from event where type = 'experiment.graded' and payload ->> 'experiment' = $1", [v.experiment])).rows, [{ business: v.business, payload: { experiment: v.experiment, idea: v.idea, observed, passed: false } }]);
	await assert.rejects(s.admin.query("update experiment set passed = true where id = $1", [v.experiment]), { code: "55000" });
	const c = await s.control.connect();
	try {
		await assert.rejects(c.query("update experiment set hypothesis = 'h' where id = $1", [v.experiment]), { code: "42501" });
	} finally {
		c.release();
	}
	// Six pass, and the venture is proven.
	const y = await fresh();
	const good = await live(y);
	const end = await tested(s, { entity: good.entity, business: good.business, experiment: good.experiment, at: good.day(0), orders: 6 });
	assert.deepEqual(ok(await good.grade(end, y.t.reviewer)), { passed: true, paid_orders: 6, spend_cents: 8_000 });
	assert.equal(await unproven(s.control, good.business), false);
	assert.equal(await unproven(s.control, await x.w.business()), false, "a venture no idea became has no test to pass");
});
