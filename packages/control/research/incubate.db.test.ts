// G-40's last guards against Postgres: the pitch, its challenge (G-28), the CEO's funding decision, the readiness
// reviews (G-59) and the move into Incubate, which opens the venture through the lifecycle's funded row. Each test has
// its own entity, funded with $300: free cash $200 after the $100 reserve floor, a $100 pilot envelope, and a $200
// limit basis, so a tranche above $50 is material.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/research/incubate.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { type IdeaId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { close, fund, hoursAfter, type Scratch, scratch, type World, world } from "../treasury/fixture.ts";
import { tx as caseTx, decideCase, openCase, referCase, reopenCase } from "../compliance/cases.ts";
import { openVenture, ventures } from "../ventures/ventures.ts";
import { draftCapitalMemo, fileCapitalMemo } from "./capital.ts";
import { challengePitch, decideFunding, filePitch, incubate, type IncubatePolicy, type ManifestOf, READINESS, reviewReadiness } from "./incubate.ts";
import { ownerAnswers } from "./market-fixture.ts";
import { OPERABILITY } from "./memo.ts";
import { type Ctx, latestModel, moveIdea, registerExperiment } from "./research.ts";
import { afford, CHEAP, ok, operating, simulated, type Team, team } from "./team-fixture.ts";
import { fileEvidencePack, fileIdeaCard } from "./team.ts";
import { ACCOUNT_READ } from "../../core/connector/account.ts";

const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000).toISOString() as Instant;
const T1 = hoursAfter(T0, 30);
const T2 = hoursAfter(T0, 40);
const refusal = (reason: string, field: string | null) => ({ ok: false, reason, field });
const PACK = JSON.parse(readFileSync(new URL("../../../task-types/research/evidence_pack.eval.json", import.meta.url), "utf8")).cases[0].output;
const manifest = (name: string) => JSON.parse(readFileSync(new URL(`../../connectors/${name}/manifest.json`, import.meta.url), "utf8"));
const VERIFIED = "2026-11-30T00:00:00.000Z";
// The registry's manifests with the owner's recovery date set, as the owner command sets it.
const recoverable = (m: any, at: string = VERIFIED) => ({ ...m, account: { ...m.account, owner_recoverable_verified_at: at } });
const MANIFESTS: Record<string, unknown> = { stripe: recoverable(manifest("processor")), sendgrid: recoverable(manifest("sendgrid")) };
const registry: ManifestOf = (p) => MANIFESTS[p];
const READY = Object.fromEntries(READINESS.map((k) => [k, `the ${k.replace("_", " ")} part of the plan, priced`]));

let s: Scratch;
before(async () => {
	s = await scratch("incubate");
});
after(async () => {
	await s.drop();
});

type Crew = { w: World; t: Team };
let n = 0;
// An entity funded with $300, with its team.
async function crew(): Promise<Crew> {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 30_000, T0);
	return { w, t };
}
// An idea of the entity's own taken to Pitch: a card, its evidence pack, a passing simulation and a registered test the
// owner approved. With no crew, a new entity's. The test spends at most $20, so a tranche of $40 holds it.
async function pitched(x?: Crew, stack_cents?: number): Promise<Crew & { idea: IdeaId }> {
	const { w, t } = x ?? (await crew());
	const card = { buyer: `independent bookkeepers, practice ${++n}`, problem: "chasing clients for receipts", offer: "a receipt-chasing service", why_now: "complaints doubled (observed)", evidence: ["ev_forum"], lens: "a manual service the agents could automate" };
	const { idea } = ok(await fileIdeaCard(s.control, t.creative, card, T0));
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "screen" }));
	const pack = structuredClone(PACK);
	pack.idea = idea;
	for (const line of OPERABILITY) pack.operability[line] = { answer: "yes", evidence: ["clm_01JF6Q3M8V0000000000000001"] };
	ok(await fileEvidencePack(s.control, t.market, pack, T0));
	// G-84: the CEO argues for the pack's launch cost at Screen; simulated() does the same for the model record.
	await afford(s, t, idea, T0);
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "model" }));
	assert.equal(await simulated(s, t, idea, T0, { ...CHEAP, ...(stack_cents === undefined ? {} : { stack_cents }) }), true);
	const experiment = newId("experiment");
	ok(await registerExperiment(s.control, t.lead, operating, { experiment, idea }, T0));
	assert.equal(await ownerAnswers(s, t.owner.role, idea, T0), null);
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "pitch" }));
	return { w, t, idea };
}
const pitchOf = (idea: IdeaId, change: object = {}) => ({ idea, name: "Receipt chaser", stack_budget_cents: 1_000, offer_kind: "digital", partners: ["stripe", "sendgrid"], owner_minutes: 0, ...change });
// A vendor the company has never used: no connector ships its manifest, so its pitch carries an onboarding packet, the
// owner exception step of spec/provisioning/example.json with the parts of 18's packet and a draft manifest.
const NEW = "acme-data";
const DRAFT = { ...manifest("sendgrid"), provider: NEW };
// L82 D1 (a): a plan's owner exception names the provider whose manifest has an account read. The registry holds no
// manifest for the new vendor, so its packet's draft manifest is its reader when it declares the read (L87, L89): the
// draft is sendgrid's, which declares one. The move reads the registry's readers itself, as the night's does.
const policy = operating as IncubatePolicy;
const { [ACCOUNT_READ]: _read, ...UNREAD } = DRAFT.operations as Record<string, unknown>;
const packetOf = (termsCase: string, change: object = {}, packet: object = {}) => ({
	kind: "owner_exception",
	title: "Account at the data provider",
	needs: [],
	creates: { kind: "account", name: "data provider account" },
	setup_cents: 0,
	monthly_cents: 100,
	min_term_months: 1,
	owner_minutes: 15,
	owner_role: "gm",
	cancellation: "billing_page",
	teardown: "close the account after the plan ends",
	packet: {
		vendor: "an example data API",
		provider: NEW,
		quote_cents: 100,
		cancellation: "billing page, no notice period",
		terms_case: termsCase,
		steps: ["sign up with the owner's login", "enroll MFA with recovery to the owner", "attach the card"],
		plan: "starter",
		quoted_on: "2026-12-01",
		why_new: "no vendor in use sells this data",
		manifest: DRAFT,
		verify: "control reads the account's plan at the provider",
		...packet,
	},
	...change,
});
// The CEO files a capital memo with one option per idea, each committing its tranche, and returns the memo's event.
async function memo(x: Crew, tranches: Record<string, number>, at = T1): Promise<string> {
	const options = Object.entries(tranches).map(([subject, cents]) => ({ subject, commitment_cents: cents, cases: { low: { cash_cents: -cents, probability_bps: 3000 }, base: { cash_cents: cents, probability_bps: 5000 }, high: { cash_cents: 3 * cents, probability_bps: 2000 } }, max_cash_at_risk_cents: cents, next_evidence_days: 30 }));
	const draft = ok(await draftCapitalMemo(s.control, x.w.entity, operating, options, at));
	return ok(await fileCapitalMemo(s.control, x.t.ceo, operating, { options, ranking: draft.ranking.map((o) => o.subject), review: draft.review?.event ?? null }, at)).event;
}
const decide = (x: Crew, idea: IdeaId, memoId: string, outcome = "fund", more: object = {}, by = x.t.ceo) => decideFunding(s.control, by, policy, { idea, outcome, memo: memoId, reason: "the best use of the pilot envelope", ...more }, T1);
const challenge = (x: Crew, idea: IdeaId, more: object = {}, by = x.t.reviewer) =>
	challengePitch(s.control, by, { idea, evidence_at: T0, conclusion_at: T1, challenger_route: "codex-a", proposer_route: "claude-a", routes_available: 2, changed_outcome: false, ...more }, T1);
const move = (x: Crew, idea: IdeaId, manifests = registry, by = x.t.ceo) => incubate(s.control, by, policy, { idea }, manifests, T2);
const stageOf = async (idea: IdeaId) => (await s.admin.query("select stage, business from idea where id = $1", [idea])).rows[0];
// A role with a title, for this entity.
const role = async (x: Crew, title: string): Promise<Ctx> => {
	const id = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, $2)", [id, title]);
	return { ...x.t.ceo, role: id };
};

test("G-40 funding decision: the CEO signs a pitch in Pitch against the latest capital memo that ranks it, and a decline archives the idea", async () => {
	const x = await pitched();
	const { idea } = x;
	const m = await memo(x, { [idea]: 4_000 });
	// No pitch yet, and only the Research lead files one, for an idea in Pitch.
	assert.deepEqual(await decide(x, idea, m), refusal("no_pitch", idea));
	assert.deepEqual(await filePitch(s.control, x.t.ceo, pitchOf(idea), T1), refusal("not_permitted", x.t.ceo.role));
	assert.deepEqual(await filePitch(s.control, x.t.lead, pitchOf(idea, { offer_kind: "physical" }), T1), refusal("invalid_field", "readiness"));
	assert.deepEqual(await filePitch(s.control, x.t.lead, pitchOf(idea, { partners: ["stripe", "stripe"] }), T1), refusal("invalid_field", "partners"));
	assert.deepEqual(await filePitch(s.control, x.t.lead, pitchOf(idea, { tranche_cents: 5 }), T1), refusal("unknown_field", "tranche_cents"));
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea), T1));
	// Only the CEO signs, against the latest memo, which must rank this idea.
	assert.deepEqual(await decide(x, idea, m, "fund", {}, x.t.lead), refusal("not_permitted", x.t.lead.role));
	assert.deepEqual(await decide(x, idea, m, "approve"), refusal("invalid_field", "outcome"));
	const other = await memo(x, {});
	assert.deepEqual(await decide(x, idea, m), refusal("stale_memo", "memo"));
	assert.deepEqual(await decide(x, idea, other), refusal("not_in_memo", idea));
	// The latest memo ranks another idea of the entity first.
	const second = (await pitched(x)).idea;
	const latest = await memo(x, { [second]: 5_000, [idea]: 4_000 });
	// Another entity's memo, filed later, is not this entity's latest: citing it is stale, and it leaves this one current.
	const foreign = await memo(await crew(), {});
	assert.deepEqual(await decide(x, idea, foreign), refusal("stale_memo", "memo"));
	// The tranche holds the stack's share and the $20 test, exactly at most (L164).
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea, { stack_budget_cents: 4_001 }), T1));
	assert.deepEqual(await decide(x, idea, latest), refusal("stack_over_tranche", "stack_budget_cents"));
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea, { stack_budget_cents: 2_001 }), T1));
	assert.deepEqual(await decide(x, idea, latest), refusal("test_over_tranche", "4001"));
	ok(await decide(x, idea, latest, "defer"));
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea, { stack_budget_cents: 2_000 }), T1));
	// A fund within the threshold needs no challenge. Each decision keeps its own option's forecast and tranche.
	const funded = ok(await decide(x, idea, latest));
	ok(await filePitch(s.control, x.t.lead, pitchOf(second), T1));
	const fundedSecond = ok(await decide(x, second, latest));
	assert.equal(funded.material, false);
	assert.equal(funded.tranche_cents, 4_000);
	assert.equal(fundedSecond.tranche_cents, 5_000);
	const forecast = async (id: string) => (await s.admin.query("select subject, kind, prediction ->> 'commitment_cents' as cents from forecast where id = $1", [id])).rows[0];
	assert.deepEqual(await forecast(funded.forecast), { subject: idea, kind: "capital", cents: "4000" });
	assert.deepEqual(await forecast(fundedSecond.forecast), { subject: second, kind: "capital", cents: "5000" });
	assert.equal((await stageOf(idea)).stage, "pitch");
	// Nothing changes a decision.
	const cc = await s.control.connect();
	try {
		await assert.rejects(cc.query("update funding_decision set outcome = 'decline' where id = $1", [funded.decision]), { code: "42501" });
	} finally {
		cc.release();
	}
	// A decline archives the idea with its reason, and nothing more can be decided on it.
	ok(await decide(x, idea, latest, "decline"));
	assert.deepEqual(await stageOf(idea), { stage: "archived", business: null });
	assert.equal((await s.admin.query("select archived_reason from idea where id = $1", [idea])).rows[0].archived_reason, "declined: the best use of the pilot envelope");
	const moved = (await s.admin.query("select payload from event where entity = $1 and type = 'idea.moved' and payload ->> 'idea' = $2 and payload ->> 'to' = 'archived'", [x.w.entity, idea])).rows;
	assert.deepEqual(moved, [{ payload: { idea, from: "pitch", to: "archived", reason: "declined: the best use of the pilot envelope" } }]);
	assert.deepEqual(await decide(x, idea, latest), refusal("wrong_stage", "archived"));
});

test("L164: a fund commits at most what the owner approved for the idea's test and its stack, and a retest sends the idea back to Model", async () => {
	const x = await pitched(undefined, 3_000);
	const { idea } = x;
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea), T1));
	// The owner approved $50: $20 of advertising and the record's $30 stack.
	const over = await memo(x, { [idea]: 5_001 });
	assert.deepEqual(await decide(x, idea, over, "fund", { challenger: x.t.reviewer.role }), refusal("tranche_over_test", "5000"));
	const back = () => moveIdea(s.control, x.t.lead, operating, { idea, to: "model" });
	assert.deepEqual(await back(), refusal("no_retest", idea));
	const m = await memo(x, { [idea]: 5_000 });
	ok(await decide(x, idea, m));
	assert.deepEqual(await back(), refusal("no_retest", idea));
	// The CEO's latest decision on the latest pitch counts, not an earlier one's.
	ok(await decide(x, idea, m, "retest"));
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea), T1));
	assert.deepEqual(await back(), refusal("no_retest", idea));
	ok(await decide(x, idea, m, "retest"));
	ok(await back());
	assert.equal((await stageOf(idea)).stage, "model");
});

test("L164: no idea is funded whose test the owner did not approve", async () => {
	const x = await pitched();
	const { idea } = x;
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea), T1));
	const m = await memo(x, { [idea]: 4_000 });
	const ofIt = "where experiment in (select id from experiment where idea = $1)";
	await s.admin.query(`update test_approval set outcome = 'declined', reason = 'fixture' ${ofIt}`, [idea]);
	assert.deepEqual(await decide(x, idea, m), refusal("test_not_approved", idea));
	await s.admin.query(`delete from test_approval ${ofIt}`, [idea]);
	assert.deepEqual(await decide(x, idea, m), refusal("test_not_approved", idea));
});

test("G-40 x G-84: a pitch's stack budget is at most the stack its idea's latest model record states at the forecast horizon", async () => {
	const x = await pitched();
	const { idea } = x;
	// The team fixture's model record states a stack of $150, counted to the forecast horizon.
	const model = (await latestModel(s.admin, idea))!;
	assert.equal(model.record.launch_cost.stack_cents, 15_000);
	assert.deepEqual(await filePitch(s.control, x.t.lead, pitchOf(idea, { stack_budget_cents: 15_001 }), T1), refusal("stack_over_model", "stack_budget_cents"));
	assert.equal((await s.admin.query("select from pitch where idea = $1", [idea])).rowCount, 0);
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea, { stack_budget_cents: 15_000 }), T1));
	// A model record stored with no launch cost states no stack to hold a pitch to.
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session_replication_role = replica");
		await c.query("update model_record set record = record - 'launch_cost' where id = $1", [model.id]);
		await c.query("commit");
	} finally {
		c.release();
	}
	assert.deepEqual(await filePitch(s.control, x.t.lead, pitchOf(idea), T1), refusal("no_launch_cost", model.id));
	assert.equal((await s.admin.query("select from pitch where idea = $1", [idea])).rowCount, 1);
});

test("G-28 on funding: a fund above the threshold needs the independent reviewer's challenge on this pitch, named by the CEO", async () => {
	const x = await pitched();
	const { idea } = x;
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea), T1));
	// $50 of a $200 limit basis is 25%, not above it.
	assert.equal(ok(await decide(x, idea, await memo(x, { [idea]: 5_000 }))).material, false);
	const m = await memo(x, { [idea]: 8_000 });
	// $80 is above 25%: material.
	assert.deepEqual(await decide(x, idea, m), refusal("challenge_missing", "challenger"));
	assert.deepEqual(await decide(x, idea, m, "fund", { challenger: x.t.reviewer.role }), refusal("challenge_missing", "challenger"));
	// Only the independent reviewer files a challenge, with its evidence before the conclusion, on another route.
	assert.deepEqual(await challenge(x, idea, {}, x.t.lead), refusal("not_permitted", x.t.lead.role));
	assert.deepEqual(await challenge(x, idea, { evidence_at: T1 }), refusal("evidence_after_conclusion", "evidence_at"));
	assert.deepEqual(await challenge(x, idea, { challenger_route: "claude-a" }), refusal("same_route", "challenger_route"));
	const pitch = ok(await challenge(x, idea)).pitch;
	assert.deepEqual(await challenge(x, idea), refusal("already_challenged", pitch));
	// A defer is never material, so it stores no challenger even when it names one, and a fund names the challenger.
	const deferred = ok(await decide(x, idea, m, "defer", { challenger: x.t.reviewer.role }));
	assert.deepEqual((await s.admin.query("select material, challenger from funding_decision where id = $1", [deferred.decision])).rows[0], { material: false, challenger: null });
	const funded = ok(await decide(x, idea, m, "fund", { challenger: x.t.reviewer.role }));
	assert.equal(funded.material, true);
	assert.deepEqual((await s.admin.query("select material, challenger from funding_decision where id = $1", [funded.decision])).rows[0], { material: true, challenger: x.t.reviewer.role });
	// A new pitch needs its own challenge: the old one was on the pitch it superseded.
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea, { name: "Receipt chaser, revised" }), T1));
	assert.deepEqual(await decide(x, idea, m, "fund", { challenger: x.t.reviewer.role }), refusal("challenge_missing", "challenger"));
	// The database holds a material decision to its challenger.
	await assert.rejects(
		s.admin.query("insert into funding_decision (pitch, idea, outcome, memo, forecast, tranche_cents, limit_basis_cents, material, challenger, reason, decided_by, decided_at) select pitch, idea, outcome, memo, forecast, tranche_cents, limit_basis_cents, true, null, reason, decided_by, decided_at from funding_decision where id = $1", [funded.decision]),
		{ code: "23514" },
	);
});

test("G-28 on funding: materiality reads the limit basis of the last treasury review, not today's free cash", async () => {
	const x = await pitched();
	const { idea } = x;
	// A deposit after the review: free cash is $500, and the limit basis stays the review's $200.
	assert.equal((await x.w.t.post({ type: "deposit.cleared", id: `${x.w.entity}/later`, amount: 30_000, at: T0 } as never)).kind, "applied");
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea), T1));
	// $80 is above 25% of $200, though not of $500.
	const m = await memo(x, { [idea]: 8_000 });
	assert.deepEqual(await decide(x, idea, m), refusal("challenge_missing", "challenger"));
	ok(await challenge(x, idea));
	const { decision } = ok(await decide(x, idea, m, "fund", { challenger: x.t.reviewer.role }));
	assert.deepEqual((await s.admin.query("select material, limit_basis_cents from funding_decision where id = $1", [decision])).rows[0], { material: true, limit_basis_cents: "20000" });
});

test("G-40 into Incubate: each guard refuses by name, in the move's transaction", async () => {
	const x = await pitched();
	const { idea } = x;
	const m = await memo(x, { [idea]: 4_000 });
	assert.deepEqual(await move(x, idea, registry, x.t.lead), refusal("not_permitted", x.t.lead.role));
	assert.deepEqual(await move(x, idea), refusal("no_pitch", idea));
	const { pitch } = ok(await filePitch(s.control, x.t.lead, pitchOf(idea), T1));
	assert.deepEqual(await move(x, idea), refusal("no_funding_decision", pitch));
	ok(await decide(x, idea, m, "retest"));
	assert.deepEqual(await move(x, idea), refusal("not_funded", "retest"));
	ok(await decide(x, idea, m, "defer"));
	assert.deepEqual(await move(x, idea), refusal("not_funded", "defer"));
	ok(await decide(x, idea, m));
	// A partner with no connector and no onboarding packet, with an invalid manifest, or one the owner has not verified
	// recoverable.
	assert.deepEqual(await move(x, idea, (p) => (p === "sendgrid" ? undefined : MANIFESTS[p])), refusal("partner_no_packet", "sendgrid"));
	assert.deepEqual(await move(x, idea, (p) => (p === "stripe" ? { ...(MANIFESTS.stripe as object), recovery: undefined } : MANIFESTS[p])), refusal("partner_manifest_invalid", "stripe"));
	assert.deepEqual(await move(x, idea, (p) => (p === "stripe" ? MANIFESTS.sendgrid : MANIFESTS[p])), refusal("partner_manifest_invalid", "stripe"));
	assert.deepEqual(await move(x, idea, (p) => (p === "sendgrid" ? manifest("sendgrid") : MANIFESTS[p])), refusal("partner_unrecoverable", "sendgrid"));
	// The owner verified the account before the move, not after it.
	assert.deepEqual(await move(x, idea, (p) => (p === "sendgrid" ? recoverable(manifest("sendgrid"), hoursAfter(T2, 1)) : MANIFESTS[p])), refusal("recovery_after_move", "sendgrid"));
	// A pitch whose bill names no partner has no recovery inventory.
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea, { partners: [] }), T1));
	ok(await decide(x, idea, m));
	assert.deepEqual(await move(x, idea), refusal("no_recovery_inventory", "partners"));
	// A tranche above the pilot envelope is the owner's, so the CEO cannot set its ceiling.
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea), T1));
	const big = await memo(x, { [idea]: 10_001 });
	ok(await challenge(x, idea));
	ok(await decide(x, idea, big, "fund", { challenger: x.t.reviewer.role }));
	assert.deepEqual(await move(x, idea), refusal("tranche_over_pilot", "tranche_cents"));
	// Every refusal left nothing behind: no venture, and the idea in Pitch.
	assert.deepEqual(await stageOf(idea), { stage: "pitch", business: null });
	assert.equal(Number((await s.admin.query("select count(*) as n from business where entity = $1 and not research", [x.w.entity])).rows[0].n), 0);
	// A tranche of exactly the pilot envelope is within it, and an owner date equal to the move is before it.
	ok(await decide(x, idea, await memo(x, { [idea]: 10_000 }), "fund", { challenger: x.t.reviewer.role }));
	ok(await move(x, idea, (p) => (p === "sendgrid" ? recoverable(manifest("sendgrid"), T2) : MANIFESTS[p])));
});

test("G-40 into Incubate: the live-pilot limit, 1 at launch, counts incubating ventures", async () => {
	const x = await pitched();
	const { idea } = x;
	// Another venture of the entity is still a live pilot.
	const first = newId("business");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Live pilot')", [first, x.w.entity]);
	const m = await memo(x, { [idea]: 4_000 });
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea), T1));
	ok(await decide(x, idea, m));
	assert.deepEqual(await move(x, idea), refusal("stage_full", "live_pilots"));
	// Once that pilot operates, Incubate has room.
	await s.admin.query(`begin;
		insert into venture_transition (business, from_state, event, to_state, decided_by, verified_by, at) values ('${first}', 'incubating', 'launched', 'operating', '${x.t.ceo.role}', '${x.t.reviewer.role}', now());
		update business set state = 'operating' where id = '${first}';
		commit;`);
	ok(await move(x, idea));
});

test("G-40 into Incubate: two funded ideas moved at once on two connections open one live pilot", async () => {
	const x = await pitched();
	const ideas = [x.idea, (await pitched(x)).idea];
	const m = await memo(x, Object.fromEntries(ideas.map((i) => [i, 4_000])));
	for (const i of ideas) {
		ok(await filePitch(s.control, x.t.lead, pitchOf(i), T1));
		ok(await decide(x, i, m));
	}
	const timed = new pg.Pool({ connectionString: (s.control as unknown as { options: { connectionString: string } }).options.connectionString, max: 2, options: "-c lock_timeout=20000" });
	try {
		const results = await Promise.all(ideas.map((i) => incubate(timed, x.t.ceo, policy, { idea: i }, registry, T2)));
		assert.equal(results.filter((r) => r.ok).length, 1);
		assert.deepEqual(results.find((r) => !r.ok), refusal("stage_full", "live_pilots"));
	} finally {
		await close(timed);
	}
	assert.equal(Number((await s.admin.query("select count(*) as n from business where entity = $1 and not research", [x.w.entity])).rows[0].n), 1);
});

test("G-59: a physical pitch incubates only after Compliance's review with counsel and the Controller's with the accountant approve it", async () => {
	const x = await pitched();
	const { idea } = x;
	const m = await memo(x, { [idea]: 4_000 });
	const controller = await role(x, "controller");
	const review = (by: Ctx, outcome: "approved" | "rejected", advisor = "counsel of record") => reviewReadiness(s.control, by, { idea, outcome, advisor, notes: "each part of the plan read with the advisor" }, T1);
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea), T1));
	assert.deepEqual(await review(x.t.compliance, "approved"), refusal("not_physical", (await s.admin.query("select max(id)::text as id from pitch where idea = $1", [idea])).rows[0].id));
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea, { offer_kind: "physical", readiness: READY }), T1));
	ok(await decide(x, idea, m));
	assert.deepEqual(await review(x.t.lead, "approved"), refusal("not_permitted", x.t.lead.role));
	assert.deepEqual(await move(x, idea), refusal("readiness_unapproved", "compliance"));
	ok(await review(x.t.compliance, "approved"));
	assert.deepEqual(await move(x, idea), refusal("readiness_unapproved", "controller"));
	ok(await review(controller, "rejected", "the accountant"));
	assert.deepEqual(await move(x, idea), refusal("readiness_unapproved", "controller"));
	ok(await review(controller, "approved", "the accountant"));
	// The latest review counts: Compliance withdrawing its approval refuses the move again.
	ok(await review(x.t.compliance, "rejected"));
	assert.deepEqual(await move(x, idea), refusal("readiness_unapproved", "compliance"));
	ok(await review(x.t.compliance, "approved"));
	ok(await move(x, idea));
	assert.equal((await stageOf(idea)).stage, "incubate");
});

test("G-40 Result: a funded idea moves into Incubate and opens its venture through the lifecycle's funded row, with its tranche ceiling and recovery inventory", async () => {
	const x = await pitched();
	const { idea } = x;
	const m = await memo(x, { [idea]: 4_000 });
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea), T1));
	ok(await decide(x, idea, m));
	// An entity hold or a portfolio hold stops the lifecycle's funded row, as it stops every move but a wind-down.
	for (const [scope, ref] of [["entity", x.w.entity], ["portfolio", null]]) {
		const hold = newId("hold");
		await s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by) values ($1, $2, $3, 'compliance', 'compliance')", [hold, scope, ref]);
		assert.deepEqual(await move(x, idea), refusal("held", null));
		await s.admin.query("update hold set released_at = now(), released_by = $2 where id = $1", [hold, x.t.compliance.role]);
	}
	const { business, ceiling } = ok(await move(x, idea));
	assert.deepEqual(await stageOf(idea), { stage: "incubate", business });
	assert.deepEqual((await s.admin.query("select name, state, research from business where id = $1", [business])).rows[0], { name: "Receipt chaser", state: "incubating", research: false });
	assert.deepEqual((await s.admin.query("select from_state, event, to_state, decided_by from venture_transition where business = $1", [business])).rows, [{ from_state: "none", event: "funded", to_state: "incubating", decided_by: x.t.ceo.role }]);
	assert.deepEqual((await s.admin.query("select kind, business, limit_cents from ceiling where id = $1", [ceiling])).rows[0], { kind: "tranche", business, limit_cents: "4000" });
	// The treasury set the ceiling, under its own rules, and recorded it.
	const set = (await s.admin.query("select payload ->> 'limit' as limit, actor from event where entity = $1 and type = 'ceiling.set' and payload ->> 'ceiling' = $2", [x.w.entity, ceiling])).rows;
	assert.deepEqual(set, [{ limit: "4000", actor: `${x.t.ceo.role}@office_control` }]);
	const inventory = (await s.admin.query("select provider, verified_at from recovery_inventory where business = $1 order by provider", [business])).rows;
	assert.deepEqual(inventory.map((r) => [r.provider, r.verified_at.toISOString()]), [["sendgrid", VERIFIED], ["stripe", VERIFIED]]);
	// The move is made once.
	assert.deepEqual(await move(x, idea), refusal("wrong_stage", "incubate"));
});

// What a terms review that allows an onboarding packet found: 18's four facts.
const ALLOWS = { data_classes: ["customer_contact"], automated_access: true, agent_use: true, commercial_use: true };
// Compliance's terms review of a new vendor: a case on the entity's research business, referred to counsel, whose
// decision the owner records with what it found.
const COUNSEL = { by: "counsel" as const, name: "counsel of record", decided_on: T0.slice(0, 10) };
async function termsReview(x: Crew, found: object | null): Promise<string> {
	const research = (await s.admin.query("select id from business where entity = $1 and research", [x.w.entity])).rows[0].id;
	const cx = { ...x.t.compliance, tz: "UTC" };
	const id = await caseTx(s.control, async (c) => (await openCase(c, cx, research, { reason: "vendor_terms", activity: "an account at a new data vendor", authorities: [], affected: null, review_on: "2027-06-01" }, T0)).case);
	await caseTx(s.control, (c) => referCase(c, cx, id, { to: "counsel", reason: "whether the terms allow automated access and agent use" }, T0));
	if (found) await caseTx(s.control, (c) => decideCase(c, { ...x.t.owner, tz: "UTC" }, id, { outcome: "allow", conditions: [], review_on: "2027-06-01", human: COUNSEL, ...found }, T0));
	return id;
}

test("G-40 option (a): a partner at a new vendor enters Incubate on a complete onboarding packet, and the venture launches only once the owner verifies the account", async () => {
	const x = await pitched();
	const { idea } = x;
	const m = await memo(x, { [idea]: 4_000 });
	const allowed = await termsReview(x, ALLOWS);
	// Each pitch is filed and funded, and the move refuses it by name. A re-filed pitch needs its packets again.
	const refused = async (change: object, reason: string, field: string) => {
		ok(await filePitch(s.control, x.t.lead, pitchOf(idea, { partners: ["stripe", NEW], ...change }), T1));
		ok(await decide(x, idea, m));
		assert.deepEqual(await move(x, idea), refusal(reason, field));
	};
	await refused({}, "partner_no_packet", NEW);
	await refused({ packets: { [NEW]: packetOf(allowed, { kind: "configure" }) } }, "partner_no_packet", NEW);
	for (const part of ["plan", "quoted_on", "why_new", "manifest", "verify"]) await refused({ packets: { [NEW]: packetOf(allowed, {}, { [part]: part === "quoted_on" ? "1 December" : undefined }) } }, "incomplete_packet", `${NEW}.${part}`);
	await refused({ packets: { [NEW]: packetOf(allowed, {}, { vendor: "" }) } }, "incomplete_packet", NEW);
	// L82 D1 (a): the exception names a provider with an account read, which control verifies once the owner makes it.
	await refused({ packets: { [NEW]: packetOf(allowed, {}, { provider: undefined }) } }, "no_account_reader", NEW);
	await refused({ packets: { [NEW]: packetOf(allowed, {}, { provider: "acme-unread" }) } }, "no_account_reader", NEW);
	// L87, L89: a draft manifest is the new vendor's reader only when it declares the account read.
	await refused({ packets: { [NEW]: packetOf(allowed, {}, { manifest: { ...DRAFT, operations: UNREAD } }) } }, "no_account_reader", NEW);
	await refused({ packets: { [NEW]: packetOf(allowed, { owner_minutes: 0 }) } }, "owner_exception_without_minutes", NEW);
	// The packets' owner minutes with the pitch's fit the launch cap, and their commitments the stack's share.
	await refused({ owner_minutes: 46, packets: { [NEW]: packetOf(allowed) } }, "owner_minutes_over_cap", "packets");
	await refused({ packets: { [NEW]: packetOf(allowed, { monthly_cents: 1_001 }) } }, "over_stack_budget", "packets");
	// The terms review is a decided case of this entity that records 18's four facts, each allowing: the data classes,
	// automated access, agent use and commercial use.
	await refused({ packets: { [NEW]: packetOf(await termsReview(x, null)) } }, "packet_terms_not_allowed", NEW);
	for (const found of [{ agent_use: false }, { automated_access: false }, { commercial_use: false }, { data_classes: undefined }, { data_classes: "customer_contact" }, { data_classes: [42] }, { data_classes: [""] }, { data_classes: [" "] }, { agent_use: "true" }, { commercial_use: undefined }, { outcome: "block" }])
		await refused({ packets: { [NEW]: packetOf(await termsReview(x, { ...ALLOWS, ...found })) } }, "packet_terms_not_allowed", NEW);
	// Another entity's review allows nothing here. Nor does a review reopened after its allow, or decided again as block:
	// the case's state and its latest decision count.
	await refused({ packets: { [NEW]: packetOf(await termsReview(await pitched(), ALLOWS)) } }, "packet_terms_not_allowed", NEW);
	const changed = await termsReview(x, ALLOWS);
	const cx = { ...x.t.compliance, tz: "UTC" };
	await caseTx(s.control, (c) => reopenCase(c, cx, changed, "the vendor changed its terms", T0));
	await refused({ packets: { [NEW]: packetOf(changed) } }, "packet_terms_not_allowed", NEW);
	await caseTx(s.control, (c) => referCase(c, cx, changed, { to: "counsel", reason: "the vendor's new terms" }, T0));
	await caseTx(s.control, (c) => decideCase(c, { ...x.t.owner, tz: "UTC" }, changed, { outcome: "block", conditions: [], review_on: "2027-06-01", human: COUNSEL, ...ALLOWS }, T0));
	await refused({ packets: { [NEW]: packetOf(changed) } }, "packet_terms_not_allowed", NEW);
	// In spec 10's order, every new vendor's packet is judged before any partner's recovery date, here stripe's missing one.
	const unverified: ManifestOf = (p) => (p === "stripe" ? manifest("processor") : MANIFESTS[p]);
	assert.deepEqual(await move(x, idea, unverified), refusal("packet_terms_not_allowed", NEW));
	// So is the second of two new vendors, here blocked.
	const maps = packetOf(await termsReview(x, { ...ALLOWS, outcome: "block" }), { title: "Account at the maps provider" }, { vendor: "an example maps API", manifest: { ...DRAFT, provider: "acme-maps" } });
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea, { partners: ["stripe", NEW, "acme-maps"], owner_minutes: 30, packets: { [NEW]: packetOf(allowed), "acme-maps": maps } }), T1));
	ok(await decide(x, idea, m));
	assert.deepEqual(await move(x, idea, unverified), refusal("packet_terms_not_allowed", "acme-maps"));
	// The draft manifest passes the core schema for this partner, and only the owner's command dates its recovery.
	await refused({ packets: { [NEW]: packetOf(allowed, {}, { manifest: manifest("sendgrid") }) } }, "partner_manifest_invalid", NEW);
	await refused({ packets: { [NEW]: packetOf(allowed, {}, { manifest: { ...DRAFT, recovery: undefined } }) } }, "partner_manifest_invalid", `${NEW}: manifest.recovery must be a nonempty string`);
	await refused({ packets: { [NEW]: packetOf(allowed, {}, { manifest: recoverable(DRAFT) }) } }, "draft_claims_recovery", NEW);
	assert.deepEqual(await stageOf(idea), { stage: "pitch", business: null });
	// A complete packet: the venture opens, the partner with a connector keeps its date, and the new one is pending. Its
	// terms review allows with conditions, and shares no data class with the vendor, an empty list.
	const shared = await termsReview(x, { ...ALLOWS, outcome: "allow_with_conditions", conditions: ["no resale of the data"], data_classes: [] });
	ok(await filePitch(s.control, x.t.lead, pitchOf(idea, { partners: ["stripe", NEW], owner_minutes: 45, packets: { [NEW]: packetOf(shared) } }), T1));
	ok(await decide(x, idea, m));
	const { business } = ok(await move(x, idea));
	// The venture has its GM from its first moment, and one only.
	const gms = (await s.admin.query("select id, name from role where business = $1", [business])).rows;
	assert.deepEqual(gms.map((r) => r.name), ["gm"]);
	assert.deepEqual((await s.admin.query("select kind from environment where business = $1 order by kind", [business])).rows.map((r) => r.kind), ["dev", "prod"]);
	const gm = gms[0].id as RoleId;
	const inventory = (await s.admin.query("select provider, owner_login, verified_at from recovery_inventory where business = $1 order by provider", [business])).rows;
	assert.deepEqual(inventory.map((r) => [r.provider, r.owner_login, r.verified_at?.toISOString() ?? null]), [[NEW, DRAFT.account.owner_login, null], ["stripe", (MANIFESTS.stripe as any).account.owner_login, VERIFIED]]);
	// The launch waits for the owner's date: G-24's live connector for this business at the new vendor.
	const v = ventures({ pool: s.control, policy: (operating as any).ventures, sources: { launchUntested: async () => 0 } });
	const launch = () => v.move({ entity: x.w.entity, business, event: "launched", by: gm, verifiedBy: x.t.ceo.role, at: T2 });
	assert.deepEqual(await launch(), { ok: false, reason: "partner_unrecoverable" });
	// Another venture's live connector at that provider verifies nothing for this one.
	const another = newId("business");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Another venture')", [another, x.w.entity]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, $3, 'live')", [newId("connector"), another, NEW]);
	assert.deepEqual(await launch(), { ok: false, reason: "partner_unrecoverable" });
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, $3, 'tested')", [newId("connector"), business, NEW]);
	assert.deepEqual(await launch(), { ok: false, reason: "partner_unrecoverable" });
	await s.admin.query("update connector set state = 'live' where business = $1 and provider = $2", [business, NEW]);
	// The recovery guard passes, and the next guard, the first paid order, refuses.
	assert.deepEqual(await launch(), { ok: false, reason: "no_paid_order" });
});

test("G-40 database: control opens a venture only with its funded transition and the idea that moved into Incubate", async () => {
	const x = await pitched();
	const c = await s.control.connect();
	try {
		// A business control inserts alone is refused at commit.
		await assert.rejects(c.query("insert into business (id, entity, name) values ($1, $2, 'Side door')", [newId("business"), x.w.entity]), { code: "23514" });
		// So is one with a funded transition but no idea naming it.
		await c.query("begin");
		const b = newId("business");
		await c.query("insert into business (id, entity, name) values ($1, $2, 'Half door')", [b, x.w.entity]);
		await c.query("insert into venture_transition (business, from_state, event, to_state, decided_by, at) values ($1, 'none', 'funded', 'incubating', $2, now())", [b, x.t.ceo.role]);
		await assert.rejects(c.query("commit"), { code: "23514" });
	} finally {
		c.release();
	}
	// An idea in Incubate names its venture.
	await assert.rejects(s.admin.query("update idea set stage = 'incubate' where id = $1", [x.idea]), { code: "23514" });
	// openVenture itself signs only for the CEO.
	assert.deepEqual(await openVenture(s.control as never, { entity: x.w.entity, name: "Side door", by: x.t.lead.role, at: T2 }), { ok: false, reason: "not_decider" });
	// A venture with its funded transition and an idea in Incubate naming it, but no fund on the idea's latest pitch:
	// refused with no decision, with a defer as the latest decision, and with a fund only on a superseded pitch.
	const m = await memo(x, { [x.idea]: 4_000 });
	const sideDoor = async (stage = "incubate") => {
		const c2 = await s.control.connect();
		try {
			await c2.query("begin");
			const b2 = newId("business");
			await c2.query("insert into business (id, entity, name) values ($1, $2, 'Side door')", [b2, x.w.entity]);
			await c2.query("insert into venture_transition (business, from_state, event, to_state, decided_by, at) values ($1, 'none', 'funded', 'incubating', $2, now())", [b2, x.t.ceo.role]);
			await c2.query("update idea set stage = $3, business = $2 where id = $1", [x.idea, b2, stage]);
			await c2.query("commit");
		} catch (e) {
			await c2.query("rollback");
			throw e;
		} finally {
			c2.release();
		}
	};
	ok(await filePitch(s.control, x.t.lead, pitchOf(x.idea), T1));
	await assert.rejects(sideDoor(), { code: "23514" });
	ok(await decide(x, x.idea, m));
	ok(await decide(x, x.idea, m, "defer"));
	await assert.rejects(sideDoor(), { code: "23514" });
	ok(await decide(x, x.idea, m));
	// A fund on the latest pitch, but the idea naming the venture is still in Pitch.
	await assert.rejects(sideDoor("pitch"), { code: "23514" });
	ok(await filePitch(s.control, x.t.lead, pitchOf(x.idea, { name: "Receipt chaser, revised" }), T1));
	await assert.rejects(sideDoor(), { code: "23514" });
	assert.deepEqual(await stageOf(x.idea), { stage: "pitch", business: null });
	// A material decision names a challenge filed on its pitch, not just a challenger.
	const latest = (await s.admin.query("select max(id) as id from pitch where idea = $1", [x.idea])).rows[0].id;
	await assert.rejects(
		s.admin.query(
			"insert into funding_decision (pitch, idea, outcome, memo, forecast, tranche_cents, limit_basis_cents, material, challenger, reason, decided_by, decided_at) select $2, idea, 'fund', memo, forecast, tranche_cents, limit_basis_cents, true, $3, reason, decided_by, decided_at from funding_decision where idea = $1 limit 1",
			[x.idea, latest, x.t.reviewer.role],
		),
		{ code: "23503" },
	);
});
