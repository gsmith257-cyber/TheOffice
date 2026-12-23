// The research pipeline against Postgres and the treasury (build plan PR-15). Each run creates its own database and
// drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/research/research.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { type BusinessId, type IdeaId, type LegalEntityId, newId, type PolicyVersionId, type RoleId } from "../../core/ids.ts";
import type { EventKey, Instant } from "../../core/treasury/keys.ts";
import { derive } from "../../core/treasury/treasury.ts";
import { after, before, test } from "../../db/db-test.ts";
import { close, fund, hoursAfter, type Scratch, scratch, type World, world } from "../treasury/fixture.ts";
import { within } from "../treasury/treasury.ts";
import { draftCapitalMemo, fileCapitalMemo, HOLD } from "./capital.ts";
import { ownerAnswers, venture as marketVenture } from "./market-fixture.ts";
import { designOf, type Memo } from "./memo.ts";
import { percent, POWER } from "./power.ts";
import { type Ctx, importMemo, moveIdea, registerExperiment, type ResearchPolicy } from "./research.ts";
import { fileModelRecord } from "./team.ts";
import { afford, digestModel, simulated, type Team, team } from "./team-fixture.ts";

const operating: ResearchPolicy = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
// The launch policy with other error-rate limits.
const limits = (fail: number, pass: number): ResearchPolicy => ({ ...operating, experiments: { ...operating.experiments, max_false_fail_bps: fail, max_false_pass_bps: pass } });
const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000).toISOString() as Instant;
const T1 = hoursAfter(T0, 30);
const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8");
const DIGEST = fixture("data-digest.md");
const BLOCK = /```research-memo\n[\s\S]*?\n```/;
// The digest memo with some of its fields changed, as another file would hold them.
function variant(change: (m: Record<string, any>) => void): string {
	const m = JSON.parse(DIGEST.match(BLOCK)![0].slice("```research-memo\n".length, -4));
	change(m);
	return DIGEST.replace(BLOCK, () => `\`\`\`research-memo\n${JSON.stringify(m, null, "\t")}\n\`\`\``);
}
// The digest memo with other good and bad acquisition costs, and its test's typed rates as control computes them.
const remodeled = (model: { good_cac_cents: number; bad_cac_cents: number }) =>
	variant((m) => {
		Object.assign(m.model, model);
		const r = POWER.paid_acquisition(designOf(m as Memo));
		[m.test.false_fail, m.test.false_pass] = [percent(r.falseFail), percent(r.falsePass)];
	});
const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string; field: string | null }): T => (r.ok ? r.value : assert.fail(`refused: ${r.reason} ${r.field}`));

let s: Scratch;
let w: Awaited<ReturnType<typeof world>>;
let lead: Ctx;
let ceo: Ctx;
let gm: Ctx;
before(async () => {
	s = await scratch("research");
	w = await world(s);
	const role = async (title: string): Promise<RoleId> => {
		const id = newId("role");
		await s.admin.query("insert into role values ($1, null, $2)", [id, title]);
		return id;
	};
	const base = { entity: w.entity, policyVersion: w.policyId as PolicyVersionId };
	lead = { ...base, role: await role("research_lead") };
	ceo = { ...base, role: await role("ceo") };
	gm = { ...base, role: w.role };
	crews.set(w.entity, await team(s, w));
});
after(async () => {
	await s.drop();
});

const count = async (sql: string, args: unknown[] = []) => Number((await s.admin.query(`select count(*) as n from ${sql}`, args)).rows[0].n);
const events = (type: string) => count("event where entity = $1 and type = $2", [w.entity, type]);
const researchBusinesses = async () => (await s.admin.query("select id, name, state from business where entity = $1 and research", [w.entity])).rows;
const stageOf = async (idea: IdeaId) => (await s.admin.query("select stage from idea where id = $1", [idea])).rows[0].stage;
let n = 0;
// Each entity's research workers, who file the model record and the simulation report a registration needs.
const crews = new Map<string, Team>();
// Import a memo under a new path and move it to Model.
async function inModel(markdown = DIGEST, by = lead): Promise<IdeaId> {
	const { idea } = ok(await importMemo(s.control, by, operating, { source: `research/idea-${++n}.md`, markdown, at: T0 }));
	await afford(s, crews.get(by.entity)!, idea, T0);
	ok(await moveIdea(s.control, by, operating, { idea, to: "model" }));
	return idea;
}
// Take a memo idea through Model into Simulate, with a model record whose test has the memo's good and bad acquisition
// costs and any other test fields given, and a report that passed. The registration takes that test.
async function modeled(markdown = DIGEST, by = lead, test: object = {}): Promise<IdeaId> {
	const idea = await inModel(markdown, by);
	const { model } = (await s.admin.query("select facts from idea where id = $1", [idea])).rows[0].facts;
	assert.equal(await simulated(s, crews.get(by.entity)!, idea, T0, { test: { good_cac_cents: model.good_cac_cents, bad_cac_cents: model.bad_cac_cents, ...test }, lead: by }), true);
	return idea;
}
// A capital option for an idea needs it in Pitch. The fixture puts it there; team.db.test.ts takes an idea through the
// owner's approval of its test into Pitch.
async function pitched(idea: IdeaId): Promise<IdeaId> {
	await s.admin.query("update idea set stage = 'pitch' where id = $1", [idea]);
	return idea;
}
// A venture in a lifecycle state, operating unless named. A capital option may expand only an operating venture.
async function venture(entity: LegalEntityId, state = "operating"): Promise<BusinessId> {
	const id = newId("business");
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, $3, $3)", [id, entity, state]);
	return id;
}
// Another entity, whose ideas and experiments meet only its own work-in-progress limits, with the same roles.
async function company() {
	const c = await world(s);
	const base = { entity: c.entity, policyVersion: c.policyId as PolicyVersionId };
	crews.set(c.entity, await team(s, c));
	return { w: c, lead: { ...base, role: lead.role }, ceo: { ...base, role: ceo.role } };
}
// Run body while one office_control session holds the chain heads, as another control transaction does. body gets a
// pool whose sessions give up on a lock after 10 s, and the holder, which it commits with release(). A body that fails
// still commits the holder, so the pool closes and the later tests do not wait behind it.
type Held = { c: pg.PoolClient; release(): Promise<void> };
async function whileHeld(body: (pool: pg.Pool, held: Held) => Promise<void>): Promise<void> {
	const u = new URL(s.url);
	u.username = "office_control";
	const pool = new pg.Pool({ connectionString: u.toString(), max: 8, options: "-c lock_timeout=10s" });
	const c = await pool.connect();
	let open = true;
	const release = async () => {
		if (!open) return;
		open = false;
		await c.query("commit");
		c.release();
	};
	try {
		await c.query("begin");
		await c.query("select lock_chain_heads()");
		await body(pool, { c, release });
	} finally {
		await release();
		await close(pool);
	}
}
// Wait until n office_control sessions wait on a lock in this database.
async function waiting(n: number): Promise<void> {
	for (const until = Date.now() + 10_000; Date.now() < until; await new Promise((r) => setTimeout(r, 20))) {
		const r = await s.admin.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and usename = 'office_control' and wait_event_type = 'Lock'");
		if (r.rows[0].n >= n) return;
	}
	assert.fail(`fewer than ${n} control sessions waited on a lock`);
}
// A registration takes its hypothesis, metric, pass rule, spend ceiling, window and refund policy from the latest model
// record's test.
const registration = (idea: IdeaId, change: Record<string, unknown> = {}) => ({ experiment: newId("experiment"), idea, ...change });
const pitch = (subject: string, commitment: number, low: number, base: number, high: number) => ({
	subject,
	commitment_cents: commitment,
	cases: { low: { cash_cents: low, probability_bps: 3_000 }, base: { cash_cents: base, probability_bps: 5_000 }, high: { cash_cents: high, probability_bps: 2_000 } },
	max_cash_at_risk_cents: commitment,
	next_evidence_days: 30,
});

test("Result: the research lead registers the example experiment, and the CEO receives a ranked memo that includes holding cash", async () => {
	await fund(w, 30_000, T0);
	const idea = await modeled();
	const biz = await venture(w.entity);
	const r = registration(idea);
	const reg = ok(await registerExperiment(s.control, lead, operating, r, T1));
	// The $280 test of six sales, $30 against $90: 9.7% and 9.6% in the research spec's table.
	assert.deepEqual([reg.false_fail_bps, reg.false_pass_bps], [969, 956]);
	assert.equal(await stageOf(idea), "test");
	// The idea has no business yet, so control opened the entity's research business for the experiment.
	assert.deepEqual(await researchBusinesses(), [{ id: reg.business, name: "Research", state: "incubating" }]);
	assert.equal(await events("research.business_opened"), 1);
	const x = (await s.admin.query("select idea, business, false_fail_bps, false_pass_bps, registered_by from experiment where id = $1", [r.experiment])).rows[0];
	assert.deepEqual(x, { idea, business: reg.business, false_fail_bps: 969, false_pass_bps: 956, registered_by: lead.role });
	const f = (await s.admin.query("select kind, made_by, prediction from forecast where subject = $1", [r.experiment])).rows;
	assert.deepEqual(f.map((row) => [row.kind, row.made_by, row.prediction.false_pass_bps]), [["experiment", lead.role, 956]]);
	// G-12: the loss cap is a treasury ceiling of the spend ceiling, set in the same transaction.
	const cel = (await s.admin.query("select id, business, kind, limit_cents, used_cents from ceiling where experiment = $1", [r.experiment])).rows;
	assert.deepEqual(cel, [{ id: reg.ceiling, business: reg.business, kind: "experiment_loss", limit_cents: "28000", used_cents: "0" }]);
	assert.equal(await events("experiment.registered"), 1);

	await pitched(idea);
	// The CEO's memo: a pitch for the digest, and expanding the operating venture at a loss. The digest expects
	// 0.3 x -$100 + 0.5 x $150 + 0.2 x $400 = $125 on $100 committed; the expansion -$62 on $50.
	const options = [pitch(biz, 5_000, -20_000, -2_000, 4_000), pitch(idea, 10_000, -10_000, 15_000, 40_000)];
	const memo = ok(await draftCapitalMemo(s.control, w.entity, operating, options, T1));
	assert.deepEqual(memo.ranking.map((o) => [o.subject, o.expected_cents]), [[idea, 12_500], [HOLD, 0], [biz, -6_200]]);
	const review = (await s.admin.query("select id from event where entity = $1 and type = 'treasury.reviewed' order by seq desc limit 1", [w.entity])).rows[0].id;
	assert.deepEqual(memo.review, { event: review, at: T0, age_hours: 30 });
	const t = await w.t.snapshot(T1);
	assert.equal(memo.treasury.free_cash_cents, derive(t.state, t.policy).freeCash);
	assert.equal(memo.treasury.limit_basis_cents, t.state.limitBasis);
	// The research business is not a venture: the memo neither lists it nor counts it as a live pilot.
	assert.equal(memo.ventures.some((v) => v.business === reg.business), false);
	assert.equal(memo.live_pilots.live, await count("business where entity = $1 and state = 'incubating' and not research", [w.entity]));
	const filed = ok(await fileCapitalMemo(s.control, ceo, operating, { options, ranking: memo.ranking.map((o) => o.subject), review }, T1));
	const payload = (await s.admin.query("select type, payload from event where id = $1", [filed.event])).rows[0];
	assert.equal(payload.type, "capital.memo");
	assert.deepEqual(payload.payload.ranking.map((o: { subject: string }) => o.subject), [idea, HOLD, biz]);
	const archived = await s.admin.query("select subject, prediction ->> 'expected_cents' as e from forecast where kind = 'capital' and subject = any($1)", [[idea, biz]]);
	assert.deepEqual(Object.fromEntries(archived.rows.map((f) => [f.subject, Number(f.e)])), { [idea]: 12_500, [biz]: -6_200 });
});

test("a capital memo names each option's subject once", async () => {
	const biz = await w.business();
	const options = [pitch(biz, 1_000, 0, 2_000, 0), pitch(biz, 1_000, 0, 4_000, 0)];
	assert.deepEqual(await draftCapitalMemo(s.control, w.entity, operating, options, T1), { ok: false, reason: "invalid_option", field: "options[1].subject" });
});

test("a capital memo whose options or ranking is not an array, or whose ranking holds a non-string, is refused, not thrown", async () => {
	const biz = await w.business();
	const options = [pitch(biz, 1_000, 0, 2_000, 0)];
	for (const bad of [null, {}, HOLD]) {
		assert.deepEqual(await draftCapitalMemo(s.control, w.entity, operating, bad as never, T1), { ok: false, reason: "invalid_option", field: "options" });
		assert.deepEqual(await fileCapitalMemo(s.control, ceo, operating, { options: bad as never, ranking: [HOLD, biz], review: null }, T1), { ok: false, reason: "invalid_option", field: "options" });
		assert.deepEqual(await fileCapitalMemo(s.control, ceo, operating, { options, ranking: bad as never, review: null }, T1), { ok: false, reason: "invalid_option", field: "ranking" });
	}
	// A JSON object has no string form, so joining it threw.
	const ranking = JSON.parse(`["${HOLD}", {"toString": 1}]`);
	assert.deepEqual(await fileCapitalMemo(s.control, ceo, operating, { options, ranking, review: null }, T1), { ok: false, reason: "invalid_option", field: "ranking" });
});

test("a capital option with an unknown field is refused, so neither the memo nor the forecast archive holds one", async () => {
	const { w: c, ceo: boss } = await company();
	const biz = await venture(c.entity);
	const good = pitch(biz, 1_000, 0, 2_000, 0);
	const memo = ok(await draftCapitalMemo(s.control, c.entity, operating, [good], T1));
	const filing = { ranking: memo.ranking.map((o) => o.subject), review: memo.review?.event ?? null };
	const junk = { note: "x".repeat(10_000) };
	// 20,000 nested arrays overflowed the stack when the filing serialized the option.
	const deep = JSON.parse(`${"[".repeat(20_000)}${"]".repeat(20_000)}`);
	for (const value of [junk, deep]) {
		const options = [{ ...good, junk: value }];
		assert.deepEqual(await draftCapitalMemo(s.control, c.entity, operating, options, T1), { ok: false, reason: "invalid_option", field: "options[0].junk" });
		assert.deepEqual(await fileCapitalMemo(s.control, boss, operating, { options, ...filing }, T1), { ok: false, reason: "invalid_option", field: "options[0].junk" });
	}
	assert.equal(await count("event where entity = $1 and type = 'capital.memo'", [c.entity]), 0);
	assert.equal(await count("forecast where entity = $1 and kind = 'capital'", [c.entity]), 0);
});

test("a capital option for an idea needs the idea in Pitch: options come from Pitch or from expanding a venture", async () => {
	const { w: c, lead: l } = await company();
	const screened = ok(await importMemo(s.control, l, operating, { source: `research/idea-${++n}.md`, markdown: DIGEST, at: T0 })).idea;
	const idea = await modeled(DIGEST, l);
	for (const subject of [screened, idea]) assert.deepEqual(await draftCapitalMemo(s.control, c.entity, operating, [pitch(subject, 1_000, 0, 0, 0)], T1), { ok: false, reason: "not_in_pitch", field: subject });
	await pitched(idea);
	assert.deepEqual(ok(await draftCapitalMemo(s.control, c.entity, operating, [pitch(idea, 1_000, 0, 0, 0)], T1)).options.map((o) => o.subject), [idea]);
});

test("a capital option for a venture needs it operating: expansion is a tranche release on an operating venture", async () => {
	const { w: c, ceo: boss } = await company();
	const biz = await venture(c.entity);
	const options = [pitch(biz, 1_000, 0, 2_000, 0)];
	const memo = ok(await draftCapitalMemo(s.control, c.entity, operating, options, T1));
	assert.deepEqual(memo.options.map((o) => o.subject), [biz]);
	for (const state of ["incubating", "watch", "turnaround", "winding_down", "commercially_closed", "financially_closed"]) {
		const other = await venture(c.entity, state);
		assert.deepEqual(await draftCapitalMemo(s.control, c.entity, operating, [pitch(other, 1_000, 0, 2_000, 0)], T1), { ok: false, reason: "not_current", field: other }, state);
	}
	// The filing drafts again, so a venture that moves to watch after the draft is refused there too.
	// The move control's watch trigger makes (packages/control/ventures): its evaluation and transition record first.
	await s.admin.query(`begin;
		insert into venture_evaluation (business, evaluated_at, verdict, reason, windows) values ('${biz}', '${T1}', 'watch', 'contribution', '[]');
		insert into venture_transition (business, from_state, event, to_state, evaluated_at, at) values ('${biz}', 'operating', 'watch_triggered', 'watch', '${T1}', '${T1}');
		update business set state = 'watch' where id = '${biz}';
		commit`);
	const filing = { options, ranking: memo.ranking.map((o) => o.subject), review: memo.review?.event ?? null };
	assert.deepEqual(await fileCapitalMemo(s.control, boss, operating, filing, T1), { ok: false, reason: "not_current", field: biz });
});

test("the CEO's memo is drafted inside the filing transaction, so a review committed meanwhile makes it stale", async () => {
	const { w: c, ceo: boss } = await company();
	await fund(c, 30_000, T0);
	const options = [pitch(await venture(c.entity), 1_000, 0, 2_000, 0)];
	const memo = ok(await draftCapitalMemo(s.control, c.entity, operating, options, T1));
	await whileHeld(async (pool, held) => {
		const filing = fileCapitalMemo(pool, boss, operating, { options, ranking: memo.ranking.map((o) => o.subject), review: memo.review!.event }, T1);
		await waiting(1);
		// Another control transaction, which holds the chain heads, reviews the treasury and commits.
		const review = await within(held.c, c.entity, c.role).post({ type: "treasury.reviewed", id: `${c.entity}/review-2` as EventKey, at: hoursAfter(T0, 1) });
		assert.equal(review.outcome.kind, "applied");
		await held.release();
		assert.deepEqual(await filing, { ok: false, reason: "stale_review", field: "review" });
	});
	// The memo now cites the newer review, the later of the two.
	const reviews = (await s.admin.query("select id from event where entity = $1 and type = 'treasury.reviewed' order by seq", [c.entity])).rows.map((r) => r.id);
	assert.equal(reviews.length, 2);
	assert.equal(ok(await draftCapitalMemo(s.control, c.entity, operating, options, T1)).review!.event, reviews[1]);
});

test("a registration under an experiment id that a bare treasury experiment holds is refused, not thrown", async () => {
	const { w: c, lead: l } = await company();
	const idea = await modeled(DIGEST, l);
	const bare = await c.experiment(await c.business());
	assert.deepEqual(await registerExperiment(s.control, l, operating, registration(idea, { experiment: bare }), T1), { ok: false, reason: "experiment_id_taken", field: bare });
});

test("V1: racing registrations each take the chain heads first, so the Test limit holds", async () => {
	const { w: c, lead: l } = await company();
	// The first registration opens the research business, so the race is over the limit alone.
	ok(await registerExperiment(s.control, l, operating, registration(await modeled(DIGEST, l)), T1));
	const ideas: IdeaId[] = [];
	for (let i = 0; i < 4; i++) ideas.push(await modeled(DIGEST, l));
	await whileHeld(async (pool, held) => {
		const racing = ideas.map((idea) => registerExperiment(pool, l, operating, registration(idea), T1));
		await waiting(ideas.length);
		await held.release();
		const results = await Promise.all(racing);
		assert.deepEqual(results.map((r) => (r.ok ? "ok" : `${r.reason} ${r.field}`)).sort(), ["ok", "ok", "stage_full test", "stage_full test"]);
	});
	assert.equal(await count("experiment x join idea i on i.id = x.idea where i.entity = $1", [c.entity]), operating.loop.wip.test);
});

// Revenue of $50 and acquisition of $12 for one venture, with $3 of shared overhead and the cash side of each, posted
// as one journal entry on the table owner's session. during runs in that transaction before it commits.
async function ledger(c: World, business: string, during: (k: pg.PoolClient) => Promise<void> = async () => {}) {
	const lines = [["1000", 5_000], ["4000", -5_000], ["5200", 1_200], ["1000", -1_200], ["6000", 300], ["1000", -300]] as const;
	const source = (await s.admin.query("select id from event where entity = $1 order by seq limit 1", [c.entity])).rows[0].id;
	const entry = newId("journal_entry");
	const k = await s.admin.connect();
	try {
		await k.query("begin");
		await k.query("insert into journal_entry (id, entity, effective_on, period, source_event, policy_version, memo) values ($1, $2, $3, $4, $5, $6, 'fixture')", [entry, c.entity, T0.slice(0, 10), T0.slice(0, 7), source, c.policyId]);
		for (const [i, [account, cents]] of lines.entries()) await k.query("insert into posting (entry, line, account, business, amount_cents) values ($1, $2, $3, $4, $5)", [entry, i + 1, account, business, cents]);
		await during(k);
		await k.query("commit");
	} finally {
		k.release();
	}
}

test("V4: a venture's contribution is its revenue less refunds and direct costs, accounts 4000 to 5400", async () => {
	const { w: c } = await company();
	await fund(c, 30_000, T0);
	const biz = await c.business();
	await ledger(c, biz);
	const memo = ok(await draftCapitalMemo(s.control, c.entity, operating, [], T1));
	assert.deepEqual(memo.ventures, [{ business: biz, state: "incubating", contribution_cents: 3_800 }]);
});

test("the memo gives the treasury review's age in whole hours, rounded down", async () => {
	const { w: c } = await company();
	await fund(c, 30_000, T0);
	const at = new Date(Date.parse(T1) + 40 * 60_000).toISOString() as Instant;
	assert.equal(ok(await draftCapitalMemo(s.control, c.entity, operating, [], at)).review!.age_hours, 30);
});

test("the draft reads in one snapshot, so a posting committed while it reads is not in it", async () => {
	const { w: c } = await company();
	await fund(c, 30_000, T0);
	const biz = await c.business();
	// The ledger's transaction locks the postings before it commits, so the draft, once started, waits to read them.
	let drafting: ReturnType<typeof draftCapitalMemo> | undefined;
	await ledger(c, biz, async (k) => {
		await k.query("lock table posting in access exclusive mode");
		drafting = draftCapitalMemo(s.control, c.entity, operating, [], T1);
		await waiting(1);
	});
	assert.deepEqual(ok(await drafting!).ventures, [{ business: biz, state: "incubating", contribution_cents: 0 }]);
	assert.deepEqual(ok(await draftCapitalMemo(s.control, c.entity, operating, [], T1)).ventures, [{ business: biz, state: "incubating", contribution_cents: 3_800 }]);
});

test("V5, L164: an open venture counts against the live-pilot limit only until its market test passes", async () => {
	const { w: c, lead: l } = await company();
	await fund(c, 30_000, T0);
	await venture(c.entity);
	const idea = await pitched(await modeled(DIGEST, l));
	const memo = ok(await draftCapitalMemo(s.control, c.entity, operating, [pitch(idea, 1_000, 0, 2_000, 0)], T1));
	assert.deepEqual(memo.live_pilots, { limit: operating.loop.wip.live_pilots, live: 0 });
	assert.deepEqual(memo.ranking.map((r) => [r.subject, r.flags]), [[idea, []], [HOLD, []]]);
	// A venture whose test runs, or failed, is still a pilot: it holds the room until it passes or winds down.
	const second = await modeled(DIGEST, l);
	const { experiment } = ok(await registerExperiment(s.control, l, operating, registration(second), T1));
	const owner = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, 'owner')", [owner]);
	assert.equal(await ownerAnswers(s, owner, second, T1), null);
	const pilot = await marketVenture(s, { entity: c.entity, idea: second });
	const live = async () => ok(await draftCapitalMemo(s.control, c.entity, operating, [pitch(idea, 1_000, 0, 2_000, 0)], T1)).live_pilots.live;
	const now = async (state: string, passed: boolean | null) => {
		const k = await s.admin.connect();
		try {
			await k.query("set session_replication_role = replica");
			await k.query("update business set state = $2 where id = $1", [pilot, state]);
			await k.query("update experiment set passed = $2, observed = case when $2::boolean is null then null else '{}'::jsonb end, graded_by = case when $2::boolean is null then null else $3 end, graded_at = case when $2::boolean is null then null else now() end where id = $1", [experiment, passed, l.role]);
			await k.query("reset session_replication_role");
		} finally {
			k.release();
		}
		return live();
	};
	const counted: [string, boolean | null, number][] = [
		["operating", null, 1],
		["watch", null, 1],
		["turnaround", false, 1],
		["operating", false, 1],
		["winding_down", false, 0],
		["operating", true, 0],
		["incubating", true, 1],
	];
	for (const [state, passed, n] of counted) assert.equal(await now(state, passed), n, `${state} ${passed}`);
});

test("V7: a memo filed archived needs no room in Screen", async () => {
	const { lead: l } = await company();
	const full = { ...operating, loop: { ...operating.loop, wip: { ...operating.loop.wip, screen: 0 } } };
	assert.deepEqual(await importMemo(s.control, l, full, { source: `research/idea-${++n}.md`, markdown: DIGEST, at: T0 }), { ok: false, reason: "stage_full", field: "screen" });
	assert.equal(ok(await importMemo(s.control, l, full, { source: `research/idea-${++n}.md`, markdown: fixture("phone-concierge.md"), at: T0 })).stage, "archived");
});

test("V9: control may move an idea but never rewrite its facts", async () => {
	const { lead: l } = await company();
	const idea = await modeled(DIGEST, l);
	const c = await s.control.connect();
	try {
		await assert.rejects(c.query("update idea set facts = '{}' where id = $1", [idea]), { code: "42501" });
	} finally {
		c.release();
	}
});

test("V10: an idea that needs exactly the owner's monthly minutes moves to Model", async () => {
	const { lead: l } = await company();
	const limit = operating.loop.owner_minutes_per_idea_per_month;
	const { idea } = ok(await importMemo(s.control, l, operating, { source: `research/idea-${++n}.md`, markdown: variant((m) => (m.owner_minutes_per_month = limit)), at: T0 }));
	await afford(s, crews.get(l.entity)!, idea, T0);
	ok(await moveIdea(s.control, l, operating, { idea, to: "model" }));
});

test("V11: a rate exactly at the policy's limit registers, and one basis point over it is refused", async () => {
	const { lead: l } = await company();
	const idea = await modeled(DIGEST, l);
	// The example design: 969 and 956 basis points.
	assert.deepEqual(await registerExperiment(s.control, l, limits(969, 955), registration(idea), T1), { ok: false, reason: "false_pass_above_limit", field: "956" });
	assert.deepEqual(await registerExperiment(s.control, l, limits(968, 956), registration(idea), T1), { ok: false, reason: "false_fail_above_limit", field: "969" });
	assert.deepEqual(ok(await registerExperiment(s.control, l, limits(969, 956), registration(idea), T1)).false_pass_bps, 956);
});

test("Unit: an experiment with a false-pass or false-fail rate above 20% is refused, at the limit the policy sets", async () => {
	// Five sales on $280 at $30 against $90: false pass 20.4%. Nine sales on $340: false fail 20.4%.
	const five = await modeled(DIGEST, lead, { pass_at_least: 5 });
	const nine = await modeled(DIGEST, lead, { pass_at_least: 9, spend_ceiling_cents: 34_000 });
	const before = [await count("experiment"), await count("forecast"), await count("ceiling")];
	assert.deepEqual(await registerExperiment(s.control, lead, operating, registration(five), T1), { ok: false, reason: "false_pass_above_limit", field: "2038" });
	assert.deepEqual(await registerExperiment(s.control, lead, operating, registration(nine), T1), { ok: false, reason: "false_fail_above_limit", field: "2038" });
	assert.deepEqual([await count("experiment"), await count("forecast"), await count("ceiling")], before);
	assert.equal(await stageOf(five), "simulate");
	// The limits are the policy's: under 25% each, the same test registers.
	const looser = limits(2_500, 2_500);
	assert.equal((await registerExperiment(s.control, lead, looser, registration(five), T1)).ok, true);
});

test("an agent-supplied rate is refused, and the computed rate decides", async () => {
	const idea = await modeled(DIGEST, lead, { pass_at_least: 4 });
	assert.deepEqual(await registerExperiment(s.control, lead, operating, { ...registration(idea), false_pass_bps: 0, false_fail_bps: 0 }, T1), { ok: false, reason: "rate_supplied", field: "false_pass_bps" });
	assert.deepEqual(await registerExperiment(s.control, lead, operating, registration(idea), T1), { ok: false, reason: "false_pass_above_limit", field: "3777" });
	assert.deepEqual(await registerExperiment(s.control, lead, operating, registration(idea, { metric: "conversion_rate" }), T1), { ok: false, reason: "no_power_function", field: "metric" });
});

test("a large mean is computed in log space, never as a 0% false-fail rate, and a design past 10,000 sales is refused", async () => {
	const { lead: l } = await company();
	const memo = remodeled({ good_cac_cents: 100, bad_cac_cents: 300 });
	// 1,000 sales expected of a good offer that must make 2,000: exp(-1000) is 0 in a double, which read as a 0% false-fail
	// rate. The exact rate is 100%.
	const big = await modeled(memo, l, { spend_ceiling_cents: 100_000, pass_at_least: 2_000 });
	assert.deepEqual(await registerExperiment(s.control, l, operating, registration(big), T1), { ok: false, reason: "false_fail_above_limit", field: "10000" });
	// 746 expected, 800 needed: 97.39% exactly, so 9,740 basis points rounded up, as the unit test's exact sum gives.
	const any = limits(10_000, 10_000);
	const r = registration(await modeled(memo, l, { spend_ceiling_cents: 74_600, pass_at_least: 800 }));
	const reg = ok(await registerExperiment(s.control, l, any, r, T1));
	assert.deepEqual([reg.false_fail_bps, reg.false_pass_bps], [9_740, 0]);
	assert.equal((await s.admin.query("select false_fail_bps from experiment where id = $1", [r.experiment])).rows[0].false_fail_bps, 9_740);
	// Past the largest design: a model record whose test expects more than 10,000 sales at the good acquisition cost, or
	// needs more than 10,000 to pass, and a registration that names such a pass rule.
	const idea = await inModel(memo, l);
	const file = (test: object) => fileModelRecord(s.control, crews.get(l.entity)!.quant, digestModel(idea, (m) => Object.assign(m.test, { good_cac_cents: 100, bad_cac_cents: 300 }, test)), T0);
	assert.deepEqual(await file({ spend_ceiling_cents: 1_000_100 }), { ok: false, reason: "design_out_of_range", field: "test.spend_ceiling_cents" });
	assert.deepEqual(await file({ pass_at_least: 10_001 }), { ok: false, reason: "invalid_record", field: "$.test.pass_at_least is above 10000" });
	assert.deepEqual(await registerExperiment(s.control, l, any, registration(idea, { pass_at_least: 10_001 }), T1), { ok: false, reason: "design_out_of_range", field: "pass_at_least" });
});

test("control computes the rates before it takes the chain heads, and refuses a registration whose idea changed meanwhile", async () => {
	const { lead: l } = await company();
	const idea = await modeled(DIGEST, l);
	await whileHeld(async (pool, held) => {
		const pending = registerExperiment(pool, l, operating, registration(idea), T1);
		await waiting(1);
		// The table's owner edits the model while the registration, its rates computed, waits for the chain heads.
		await s.admin.query("update idea set facts = jsonb_set(facts, '{model,good_cac_cents}', '2900') where id = $1", [idea]);
		await held.release();
		assert.deepEqual(await pending, { ok: false, reason: "memo_changed", field: idea });
	});
	assert.equal(await count("experiment where idea = $1", [idea]), 0);
});

test("L164: the Test limit counts each idea once, on its latest test, so a test that replaces another takes no second place", async () => {
	const { lead: l } = await company();
	const ideas: IdeaId[] = [];
	for (let i = 0; i <= operating.loop.wip.test; i++) ideas.push(await modeled(DIGEST, l));
	const next = ideas.pop()!;
	const register = (idea: IdeaId) => registerExperiment(s.control, l, operating, registration(idea), T1);
	// Three ideas in Test at launch. Each may register again, and the third still finds its place.
	for (const idea of ideas) for (let n = 0; n < 2; n++) ok(await register(idea));
	assert.deepEqual(await register(next), { ok: false, reason: "stage_full", field: "test" });
	assert.equal(await stageOf(next), "simulate");
	// A full stage does not stop an idea in it from replacing its own test.
	ok(await register(ideas[0]!));
	// No result is recorded yet, so an idea keeps its place until it leaves Test.
	ok(await moveIdea(s.control, l, operating, { idea: ideas[0]!, to: "archived", reason: "the digest is retested as another idea" }));
	ok(await register(next));
});

test("Unit: research cannot edit an archived forecast", async () => {
	const source = "research/archived.md";
	const memo = ok(await importMemo(s.control, lead, operating, { source, markdown: DIGEST, at: T0 }));
	await afford(s, crews.get(w.entity)!, memo.idea, T0);
	ok(await moveIdea(s.control, lead, operating, { idea: memo.idea, to: "model" }));
	assert.equal(await simulated(s, crews.get(w.entity)!, memo.idea, T0, { lead }), true);
	const r = registration(memo.idea);
	const reg = ok(await registerExperiment(s.control, lead, operating, r, T1));
	// A later registration finds the research business the first one opened.
	assert.deepEqual((await researchBusinesses()).map((b) => b.id), [reg.business]);
	assert.equal(await events("research.business_opened"), 1);
	const archived = async () => (await s.admin.query("select subject, kind, prediction, made_by, made_at from forecast where id = any($1) order by kind", [[memo.forecast, reg.forecast]])).rows;
	const was = await archived();
	assert.equal(was.length, 2);
	// No process role may update or delete a forecast, and the trigger refuses even the table's owner.
	const c = await s.control.connect();
	try {
		await assert.rejects(c.query("update forecast set prediction = '{}' where id = $1", [reg.forecast]), { code: "42501" });
		await assert.rejects(c.query("delete from forecast where id = $1", [reg.forecast]), { code: "42501" });
	} finally {
		c.release();
	}
	await assert.rejects(s.admin.query("update forecast set prediction = '{}' where id = $1", [reg.forecast]), { code: "55000" });
	await assert.rejects(s.admin.query("delete from forecast where id = $1", [memo.forecast]), { code: "55000" });
	// control has no path that rewrites one: the registration with a looser test or another hypothesis, its experiment id
	// for another idea, and a changed memo at the imported path, are all refused. The same registration and the same memo
	// change nothing.
	assert.deepEqual(await registerExperiment(s.control, lead, operating, { ...r, pass_at_least: 5 }, T1), { ok: false, reason: "test_changed", field: "pass_at_least" });
	assert.deepEqual(await registerExperiment(s.control, lead, operating, { ...r, hypothesis: "Shop owners buy the digest at any cost." }, T1), { ok: false, reason: "test_changed", field: "hypothesis" });
	assert.deepEqual(await registerExperiment(s.control, lead, operating, { ...r, idea: await modeled() }, T1), { ok: false, reason: "already_registered", field: r.experiment });
	assert.deepEqual(ok(await registerExperiment(s.control, lead, operating, r, T1)), { ...reg, created: false });
	const revised = variant((m) => (m.model.price_cents = 3_900));
	assert.deepEqual(await importMemo(s.control, lead, operating, { source, markdown: revised, at: T1 }), { ok: false, reason: "memo_changed", field: source });
	assert.deepEqual(await archived(), was);
});

test("G-41: no registered experiment exists without its forecast, checked at commit", async () => {
	const idea = await modeled();
	const biz = await w.business();
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("insert into experiment (id, business, hypothesis, idea, registration, false_fail_bps, false_pass_bps, registered_by, registered_at) values ($1, $2, 'h', $3, '{}', 0, 0, $4, $5)", [newId("experiment"), biz, idea, lead.role, T1]);
		await assert.rejects(c.query("commit"), { code: "23514" });
	} finally {
		c.release();
	}
	await assert.rejects(s.admin.query("insert into experiment (id, business, hypothesis, idea) values ($1, $2, 'h', $3)", [newId("experiment"), biz, idea]), { code: "23514" });
});

test("the database holds one research business per entity and keeps it out of the venture lifecycle", async () => {
	const [research] = await researchBusinesses();
	assert.ok(research, "an earlier test's registration opened the research business");
	await assert.rejects(s.admin.query("insert into business (id, entity, name, research) values ($1, $2, 'Research', true)", [newId("business"), w.entity]), { code: "23505" });
	// With a transition record, migration 0033's venture trigger lets the move through, so the refusal is the research check's.
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("insert into venture_transition (business, from_state, event, to_state, decided_by, verified_by, at) values ($1, 'incubating', 'launched', 'operating', $2, (select id from role where id <> $2 limit 1), now())", [research.id, lead.role]);
		await assert.rejects(c.query("update business set state = 'operating' where id = $1", [research.id]), { code: "23514", constraint: "business_research_not_venture" });
	} finally {
		await c.query("rollback");
		c.release();
	}
});

test("the importer: each fixture memo imports to the same records twice, and a memo missing a field is refused with it named", async () => {
	const tables = async () => [await count("idea"), await count("forecast"), await count("event where entity = $1", [w.entity])];
	const first = [];
	for (const name of ["data-digest.md", "phone-concierge.md"]) first.push(ok(await importMemo(s.control, lead, operating, { source: `research/${name}`, markdown: fixture(name), at: T0 })));
	assert.deepEqual(first.map((i) => [i.stage, i.created]), [["screen", true], ["archived", true]]);
	assert.equal((await s.admin.query("select archived_reason from idea where id = $1", [first[1]!.idea])).rows[0].archived_reason, "operability.no_person: callers expect a person on a live phone call");
	// G-40: an idea with a "no" on an operability line never moves on.
	assert.deepEqual(await moveIdea(s.control, lead, operating, { idea: first[1]!.idea, to: "model" }), { ok: false, reason: "wrong_stage", field: "archived" });
	const was = await tables();
	for (const [i, name] of ["data-digest.md", "phone-concierge.md"].entries()) assert.deepEqual(ok(await importMemo(s.control, lead, operating, { source: `research/${name}`, markdown: fixture(name), at: T1 })), { ...first[i]!, created: false });
	assert.deepEqual(await tables(), was);
	const noBuyer = variant((m) => delete m.buyer);
	assert.deepEqual(await importMemo(s.control, lead, operating, { source: "research/no-buyer.md", markdown: noBuyer, at: T1 }), { ok: false, reason: "missing_field", field: "buyer" });
	assert.deepEqual(await tables(), was);
});

test("stage guards: the operability test, the owner's minutes, work-in-progress limits and who may move an idea", async () => {
	const slow = ok(await importMemo(s.control, lead, operating, { source: "research/slow.md", markdown: variant((m) => (m.owner_minutes_per_month = 90)), at: T0 }));
	assert.deepEqual(await moveIdea(s.control, lead, operating, { idea: slow.idea, to: "model" }), { ok: false, reason: "owner_minutes_over_limit", field: "owner_minutes_per_month" });
	const fresh = ok(await importMemo(s.control, lead, operating, { source: "research/fresh.md", markdown: DIGEST, at: T0 }));
	assert.deepEqual(await moveIdea(s.control, gm, operating, { idea: fresh.idea, to: "model" }), { ok: false, reason: "not_permitted", field: gm.role });
	await afford(s, crews.get(w.entity)!, fresh.idea, T0);
	const full = { ...operating, loop: { ...operating.loop, wip: { ...operating.loop.wip, model: await count("idea where entity = $1 and stage = 'model'", [w.entity]) } } };
	assert.deepEqual(await moveIdea(s.control, lead, full, { idea: fresh.idea, to: "model" }), { ok: false, reason: "stage_full", field: "model" });
	const screenFull = { ...operating, loop: { ...operating.loop, wip: { ...operating.loop.wip, screen: await count("idea where entity = $1 and stage = 'screen'", [w.entity]) } } };
	assert.deepEqual(await importMemo(s.control, lead, screenFull, { source: "research/one-more.md", markdown: DIGEST, at: T0 }), { ok: false, reason: "stage_full", field: "screen" });
	assert.deepEqual(await moveIdea(s.control, lead, operating, { idea: slow.idea, to: "archived" }), { ok: false, reason: "reason_required", field: "reason" });
	ok(await moveIdea(s.control, lead, operating, { idea: slow.idea, to: "archived", reason: "needs 90 owner minutes a month" }));
	assert.deepEqual(await moveIdea(s.control, lead, operating, { idea: slow.idea, to: "model" }), { ok: false, reason: "wrong_stage", field: "archived" });
	// An idea in Screen cannot register: Test is entered from Simulate, with the latest model record's test.
	assert.deepEqual(await registerExperiment(s.control, lead, operating, registration(fresh.idea), T1), { ok: false, reason: "no_model_record", field: fresh.idea });
});

test("an idea belongs to its entity: another entity's Research lead can neither move nor archive it", async () => {
	const [a, b] = [await company(), await company()];
	const { idea } = ok(await importMemo(s.control, a.lead, operating, { source: `research/idea-${++n}.md`, markdown: DIGEST, at: T0 }));
	for (const to of ["model", "archived"] as const) assert.deepEqual(await moveIdea(s.control, b.lead, operating, { idea, to, reason: "not this entity's idea" }), { ok: false, reason: "unknown_idea", field: idea });
	assert.equal(await stageOf(idea), "screen");
});

test("only the Research lead or the owner imports a memo", async () => {
	const { w: c, lead: l, ceo: boss } = await company();
	const owner = newId("role");
	await s.admin.query("insert into role values ($1, null, 'owner')", [owner]);
	const markdown = fixture("phone-concierge.md");
	for (const by of [boss, { ...l, role: c.role }]) assert.deepEqual(await importMemo(s.control, by, operating, { source: `research/idea-${++n}.md`, markdown, at: T0 }), { ok: false, reason: "not_permitted", field: by.role });
	for (const by of [l, { ...l, role: owner }]) assert.equal(ok(await importMemo(s.control, by, operating, { source: `research/idea-${++n}.md`, markdown, at: T0 })).created, true);
});

test("a memo's source is one file directly in research/, refused as invalid_field before the database sees it", async () => {
	const { lead: l } = await company();
	for (const source of ["research/../escape.md", "research/sub/idea.md", "research/.hidden.md", "research/an idea.md", "notes/idea.md", "research/idea.txt"])
		assert.deepEqual(await importMemo(s.control, l, operating, { source, markdown: DIGEST, at: T0 }), { ok: false, reason: "invalid_field", field: "source" }, source);
	// A source is text of at most 200 characters, checked before the pattern, so 50 MB costs nothing.
	ok(await importMemo(s.control, l, operating, { source: `research/${"a".repeat(188)}.md`, markdown: DIGEST, at: T0 }));
	for (const source of [`research/${"a".repeat(189)}.md`, ["research/arr.md"], 5, null]) assert.deepEqual(await importMemo(s.control, l, operating, { source, markdown: DIGEST, at: T0 } as never), { ok: false, reason: "invalid_field", field: "source" }, JSON.stringify(source));
	const huge = `research/${"a".repeat(50 * 2 ** 20)}.md`;
	const start = performance.now();
	assert.deepEqual(await importMemo(s.control, l, operating, { source: huge, markdown: DIGEST, at: T0 }), { ok: false, reason: "invalid_field", field: "source" });
	assert.ok(performance.now() - start < 100, `${performance.now() - start} ms`);
	// So is the Markdown.
	for (const markdown of [5, ["```research-memo"], null]) assert.deepEqual(await importMemo(s.control, l, operating, { source: `research/idea-${++n}.md`, markdown, at: T0 } as never), { ok: false, reason: "invalid_field", field: "markdown" }, JSON.stringify(markdown));
});

test("memo text jsonb would refuse is refused by the importer, not thrown by Postgres", async () => {
	const { lead: l } = await company();
	const json = (markdown: string) => importMemo(s.control, l, operating, { source: `research/idea-${++n}.md`, markdown, at: T0 });
	assert.deepEqual(await json(variant((m) => (m.buyer = "\ud83d a buyer"))), { ok: false, reason: "invalid_field", field: "buyer" });
	assert.deepEqual(await json(variant((m) => (m.buyer = "a \u0000 buyer"))), { ok: false, reason: "invalid_field", field: "buyer" });
	// Nested 30,000 deep as the file holds it: JSON.stringify overflows the stack on it.
	assert.deepEqual(await json(variant((m) => (m.model.pad = "PAD")).replace('"PAD"', `${"[".repeat(30_000)}${"]".repeat(30_000)}`)), { ok: false, reason: "not_json", field: null });
	assert.deepEqual(await json(variant((m) => (m.model.notes = "\ud83d"))), { ok: false, reason: "not_json", field: null });
	assert.equal(await count("idea where entity = $1", [l.entity]), 0);
});

test("an archive needs a reason, and a blank or non-text reason is refused as invalid_field, not thrown", async () => {
	const { lead: l } = await company();
	const { idea } = ok(await importMemo(s.control, l, operating, { source: `research/idea-${++n}.md`, markdown: DIGEST, at: T0 }));
	await afford(s, crews.get(l.entity)!, idea, T0);
	assert.deepEqual(await moveIdea(s.control, l, operating, { idea, to: "archived" }), { ok: false, reason: "reason_required", field: "reason" });
	// A null reason, as JSON gives for one left out, is no reason.
	assert.deepEqual(await moveIdea(s.control, l, operating, { idea, to: "archived", reason: null } as never), { ok: false, reason: "reason_required", field: "reason" });
	// A reason is stored as given, so a lone surrogate or a NUL is refused with the blank and non-text ones.
	for (const reason of [" \t ", 5, {}, "a \ud83d reason", "a \u0000 reason"]) assert.deepEqual(await moveIdea(s.control, l, operating, { idea, to: "archived", reason } as never), { ok: false, reason: "invalid_field", field: "reason" }, JSON.stringify(reason));
	// A reason past 2,000 characters is refused before it is read, as memo text is.
	assert.deepEqual(await moveIdea(s.control, l, operating, { idea, to: "archived", reason: "x".repeat(2_001) }), { ok: false, reason: "invalid_field", field: "reason" });
	assert.equal(await stageOf(idea), "screen");
	// A move that needs no reason takes a null one.
	ok(await moveIdea(s.control, l, operating, { idea, to: "model", reason: null } as never));
	ok(await moveIdea(s.control, l, operating, { idea, to: "archived", reason: "  a buyer survey found no demand  " }));
	assert.equal((await s.admin.query("select archived_reason from idea where id = $1", [idea])).rows[0].archived_reason, "a buyer survey found no demand");
});

test("an archive reason is cut at 500 code points, so an emoji at the cut is kept whole, not split into a reason jsonb refuses", async () => {
	const { lead: l } = await company();
	const reasonOf = async (idea: IdeaId) => (await s.admin.query("select archived_reason from idea where id = $1", [idea])).rows[0].archived_reason;
	// The import's reason: an operability "no" whose evidence puts an emoji across UTF-16 units 499 and 500.
	const prefix = "operability.recurring_operations: ";
	const evidence = `${"a".repeat(499 - prefix.length)}😀 and more`;
	const markdown = variant((m) => (m.operability.recurring_operations = { answer: "no", evidence }));
	const filed = ok(await importMemo(s.control, l, operating, { source: `research/idea-${++n}.md`, markdown, at: T0 }));
	assert.equal(await reasonOf(filed.idea), `${prefix}${"a".repeat(499 - prefix.length)}😀`);
	// A move's reason: the same emoji at the cut, and 600 emoji, which are 1,200 units.
	for (const reason of [`${"a".repeat(499)}😀 and more`, "😀".repeat(600)]) {
		const { idea } = ok(await importMemo(s.control, l, operating, { source: `research/idea-${++n}.md`, markdown: DIGEST, at: T0 }));
		ok(await moveIdea(s.control, l, operating, { idea, to: "archived", reason }));
		assert.equal(await reasonOf(idea), Array.from(reason).slice(0, 500).join(""));
	}
});

test("Test is entered only by registering an experiment: a move names Screen, Model, Simulate, Pitch or archived", async () => {
	const { lead: l } = await company();
	const idea = await modeled(DIGEST, l);
	for (const to of ["test", "incubate", "source", "constructor"]) assert.deepEqual(await moveIdea(s.control, l, operating, { idea, to } as never), { ok: false, reason: "invalid_field", field: "to" });
	assert.equal(await stageOf(idea), "simulate");
});

test("the capital memo is filed only by the CEO, in the computed order, with holding cash and the latest treasury review", async () => {
	const idea = await pitched(await modeled());
	const biz = await venture(w.entity);
	const options = [pitch(idea, 10_000, -10_000, 15_000, 40_000), pitch(biz, 5_000, -20_000, -2_000, 4_000)];
	const memo = ok(await draftCapitalMemo(s.control, w.entity, operating, options, T1));
	const order = memo.ranking.map((o) => o.subject);
	const review = memo.review!.event;
	const memos = () => events("capital.memo");
	const was = await memos();
	assert.deepEqual(await fileCapitalMemo(s.control, ceo, operating, { options, ranking: [order[1]!, order[0]!, order[2]!], review }, T1), { ok: false, reason: "out_of_order", field: "ranking" });
	assert.deepEqual(await fileCapitalMemo(s.control, ceo, operating, { options, ranking: order.filter((o) => o !== HOLD), review }, T1), { ok: false, reason: "hold_cash_missing", field: "ranking" });
	// The ranking is compared subject by subject: two subjects in one string are not the order, though joined they read
	// the same. A third option ranks above holding cash, so two adjacent subjects can be merged and holding cash kept.
	const three = [...options, pitch(await venture(w.entity), 1_000, 0, 2_000, 4_000)];
	const order3 = ok(await draftCapitalMemo(s.control, w.entity, operating, three, T1)).ranking.map((o) => o.subject);
	const i = order3.findIndex((o, j) => o !== HOLD && order3[j + 1] !== undefined && order3[j + 1] !== HOLD);
	const merged = [...order3.slice(0, i), `${order3[i]},${order3[i + 1]}`, ...order3.slice(i + 2)];
	assert.equal(merged.join(), order3.join());
	assert.deepEqual(await fileCapitalMemo(s.control, ceo, operating, { options: three, ranking: merged, review }, T1), { ok: false, reason: "out_of_order", field: "ranking" });
	// A ranking longer than the options and holding cash is refused before the filing takes the chain heads.
	assert.deepEqual(await fileCapitalMemo(s.control, ceo, operating, { options, ranking: [...order, HOLD], review }, T1), { ok: false, reason: "invalid_option", field: "ranking" });
	assert.deepEqual(await fileCapitalMemo(s.control, ceo, operating, { options, ranking: order, review: null }, T1), { ok: false, reason: "stale_review", field: "review" });
	assert.deepEqual(await fileCapitalMemo(s.control, lead, operating, { options, ranking: order, review }, T1), { ok: false, reason: "not_permitted", field: lead.role });
	assert.deepEqual(await draftCapitalMemo(s.control, w.entity, operating, [pitch("idea_01JF0000000000000000000000", 1_000, 0, 0, 0)], T1), { ok: false, reason: "unknown_subject", field: "idea_01JF0000000000000000000000" });
	// The research business takes no tranche: it is not an option.
	const [research] = await researchBusinesses();
	assert.deepEqual(await draftCapitalMemo(s.control, w.entity, operating, [pitch(research.id, 1_000, 0, 0, 0)], T1), { ok: false, reason: "unknown_subject", field: research.id });
	assert.equal(await memos(), was);
});
