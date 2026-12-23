// The research team's budget and resource constraints against Postgres (G-84): the projection from records, the
// research briefing that carries it at any cap, and Screen's exit and a model record refused over budget unless the
// CEO argues for the idea.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/research/constraints.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { signDocument } from "../../core/authority/signed.ts";
import { type BusinessId, type IdeaId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { compose, fixedPart, sections, tokens } from "../briefings/briefing.ts";
import { projections } from "../briefings/load.ts";
import { loadTaskTypes, REPO } from "../tasks/load.ts";
import { taskControl } from "../tasks/tasks.ts";
import { fund, hoursAfter, type Scratch, scratch, type World, world } from "../treasury/fixture.ts";
import { ownerCapitalLimits } from "../ventures/limits.ts";
import { type Constraints, type ConstraintsPolicy, OPERATING, RESEARCH_SKILLS, render, researchConstraints, researchSection, SHARE_BPS } from "./constraints.ts";
import { OPERABILITY } from "./memo.ts";
import { latestModel, moveIdea, registerExperiment } from "./research.ts";
import { digestModel, ok, operating, simulate, simulated, type Team, team } from "./team-fixture.ts";
import { fileEvidencePack, fileIdeaCard, fileModelRecord, overrideBudget } from "./team.ts";

const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000).toISOString() as Instant;
const DAY = 24;
const CLAIM = "clm_01JF6Q3M8V0000000000000001";
const PACK = JSON.parse(readFileSync(new URL("../../../task-types/research/evidence_pack.eval.json", import.meta.url), "utf8")).cases[0].output;
const LADDER = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).loop.ladder;
const refusal = (reason: string, field: string | null) => ({ ok: false, reason, field });
const CAP = OPERATING.loop.briefing_max_tokens;
// The owner's key pair: control reads G-18's owner settings under the public key.
const owner = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
// G-18's defaults (docs/spec/01-charter.md, O-22): a $500 downside and a 60% concentration limit.
const DEFAULT_LIMITS = { downside_limit_cents: { value: 50_000, source: "default", at: null }, concentration_limit_bps: { value: 6_000, source: "default", at: null } };
const LIMITS_SOURCE = "owner_capital_limit, G-18's limits in force: each field's owner's latest value, else the CEO's latest, else ventures.owner_capital's default";

let s: Scratch;
before(async () => {
	s = await scratch("constraints");
});
after(async () => {
	await s.drop();
});

const read = async (entity: string, at: Instant, policy: ConstraintsPolicy = OPERATING): Promise<Constraints> => {
	const c = await s.control.connect();
	try {
		return await researchConstraints(c, entity as LegalEntityId, policy, at, owner.publicKey);
	} finally {
		c.release();
	}
};
const value = <T>(f: { value: T } | { not_recorded: string }): T => {
	if (!("value" in f)) throw new Error(`not recorded: ${f.not_recorded}`);
	return f.value;
};
// An idea inserted as an imported memo would hold it, at the stage given. An idea in Incubate or Scale names its
// venture (0041).
const idea = async (w: World, stage: string, facts: object = {}, business: BusinessId | null = null): Promise<IdeaId> => {
	const id = newId("idea") as IdeaId;
	await s.admin.query("insert into idea (id, entity, source, digest, facts, stage, filed_by, filed_at, business) values ($1, $2, $3, $4, $5, $6, $7, now(), $8)", [
		id,
		w.entity,
		`research/${id}.md`,
		"a".repeat(64),
		facts,
		stage,
		w.role,
		business,
	]);
	return id;
};
// A row written past the triggers, which want the records of a whole lifecycle: a venture's transitions, an
// experiment's archived forecast.
const bypass = async (sql: string, args: unknown[]) => {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session_replication_role = replica");
		await c.query(sql, args);
		await c.query("commit");
	} finally {
		c.release();
	}
};
const venture = async (w: World, state: string): Promise<BusinessId> => {
	const b = await w.business();
	await bypass("update business set state = $2 where id = $1", [b, state]);
	return b;
};
const ceiling = (business: string, kind: string, limit: number, used = 0, experiment: string | null = null) =>
	s.admin.query("insert into ceiling (id, business, kind, experiment, limit_cents, used_cents) values ($1, $2, $3, $4, $5, $6)", [newId("ceiling"), business, kind, experiment, limit, used]);
const envelopes = async (w: World) => Object.fromEntries((await s.admin.query("select category, remaining_cents from envelope where entity = $1", [w.entity])).rows.map((r) => [r.category, Number(r.remaining_cents)]));

test("G-84 projection: an entity with no treasury, no review, no allowance and no route says what would record each figure", async () => {
	const entity = newId("legal_entity");
	await s.admin.query("insert into entity values ($1, 'Bare LLC')", [entity]);
	const bare = await read(entity, T0);
	for (const k of ["review", "limit_basis_cents", "free_cash_cents", "reserve_cents", "research_envelope_cents", "pilot_envelope_cents", "fundable_cents", "staffing", "usage", "research_usage_share"] as const)
		assert.ok("not_recorded" in bare[k], `${k} should be not recorded`);
	// With no setting recorded, G-18's limits in force are the policy's defaults.
	assert.deepEqual(bare.owner_capital_limits, { value: DEFAULT_LIMITS, source: LIMITS_SOURCE, as_of: null });
	// An open treasury with no review yet: the envelopes are records, the review and its limit basis are not.
	const w = await world(s);
	const unreviewed = await read(w.entity, T0);
	assert.match((unreviewed.review as { not_recorded: string }).not_recorded, /no treasury review yet/);
	assert.ok("not_recorded" in unreviewed.limit_basis_cents);
	assert.equal(value(unreviewed.fundable_cents), 0);
	assert.equal(value(unreviewed.research_envelope_cents), 0);
	// More promised than the envelopes hold: the figure is a deficit, not zero.
	await ceiling(await venture(w, "incubating"), "tranche", 5_000);
	assert.equal(value((await read(w.entity, T0)).fundable_cents), -5_000);
});

test("G-84 projection: the latest treasury review and its age, the envelopes, the promised room, the stages, the owner's minutes and the research routes", async () => {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	// A second deposit and a second review two days later: the projection cites that review, not the first.
	const T2 = hoursAfter(T0, 2 * DAY);
	assert.equal((await w.t.post({ type: "deposit.cleared", id: `${w.entity}/deposit2`, amount: 30_000, at: hoursAfter(T0, DAY) } as never)).kind, "applied");
	assert.equal((await w.t.review({ key: `${w.entity}/review2`, at: T2 })).kind, "applied");
	const second = (await s.admin.query("select id from event where entity = $1 and type = 'treasury.reviewed' order by seq desc limit 1", [w.entity])).rows[0].id;
	const basis = Number((await s.admin.query("select limit_basis_cents from treasury where entity = $1", [w.entity])).rows[0].limit_basis_cents);
	// A receipt after the review moves free cash and the reserve, not the limit basis.
	assert.equal((await w.t.post({ type: "deposit.cleared", id: `${w.entity}/deposit3`, amount: 10_000, at: hoursAfter(T2, 1) } as never)).kind, "applied");
	// Promised room: a live pilot's tranche and the loss cap of an idea's latest test count while the idea is in Test
	// or Pitch; a closed venture's tranche, a test that another replaced, and an archived idea's do not.
	const pilot = await venture(w, "incubating");
	await ceiling(pilot, "tranche", 10_000, 2_500);
	await ceiling(await venture(w, "financially_closed"), "tranche", 9_000);
	await ceiling(await venture(w, "commercially_closed"), "tranche", 8_000);
	// An operating venture is no live pilot.
	await venture(w, "operating");
	const research = (await s.admin.query("insert into business (id, entity, name, research) values ($1, $2, 'Research', true) returning id", [newId("business"), w.entity])).rows[0].id;
	for (const [stage, limit, replaced] of [["test", 4_000, 6_000], ["pitch", 3_500, null], ["archived", 7_000, null]] as const) {
		const i = await idea(w, "test");
		for (const [cap, days] of [[replaced, 1], [limit, 0]] as const) {
			if (cap === null) continue;
			const x = newId("experiment");
			await bypass(
				"insert into experiment (id, business, idea, hypothesis, registration, false_fail_bps, false_pass_bps, registered_by, registered_at) values ($1, $2, $3, 'fixture', '{}', 0, 0, $4, now() - make_interval(days => $5))",
				[x, research, i, t.lead.role, days],
			);
			await ceiling(research, "experiment_loss", cap, 1_000, x);
		}
		if (stage !== "test") await bypass("update idea set stage = $2, archived_reason = $3 where id = $1", [i, stage, stage === "archived" ? "fixture" : null]);
	}
	// Owner minutes: a memo idea in Incubate with its estimate, and an idea in Scale with none. Each names an operating
	// venture, so the live pilots stay as counted above.
	await idea(w, "incubate", { owner_minutes_per_month: 25 }, await venture(w, "operating"));
	await idea(w, "scale", {}, await venture(w, "operating"));
	// A card idea in Incubate counts its latest evidence pack's estimate, not an older one's.
	const card = await screened(t, { first_test_cents: 1, stack_cents: 1 }, 10);
	await filePack(t, card, { first_test_cents: 1, stack_cents: 1 }, 40);
	await bypass("update idea set stage = 'incubate', business = $2 where id = $1", [card, await venture(w, "operating")]);
	// A retired worker's allowance went back to Research's: one on the allowance's route counts as unassigned, and
	// another's own route is no research route.
	await t.worker("research.idea_card", "creative", "retired");
	const retired = await t.worker("research.idea_card", "creative", "retired");
	const own = `research-${process.pid}-retired`;
	await s.admin.query("insert into plan_account (id, tool, route_order) values ($1, 'codex', $2)", [own, 200_000_000 + (process.pid % 100_000)]);
	await bypass("update worker set route = $2 where role = $1", [retired.role, own]);
	// One idea in Screen against a policy whose Screen holds one: the stage shows no room.
	await idea(w, "screen");
	const tight = { ...OPERATING, loop: { ...OPERATING.loop, wip: { ...OPERATING.loop.wip, screen: 1 } } };

	const p = await read(w.entity, hoursAfter(T2, 7 * DAY), tight);
	assert.deepEqual(p.review, { value: { event: second, age_days: 7, stale: false }, source: "treasury.reviewed", as_of: T2 });
	assert.deepEqual(p.limit_basis_cents, { value: basis, source: "treasury.limit_basis_cents, set by that review", as_of: T2 });
	assert.equal(basis, 64_000);
	assert.deepEqual(value((await read(w.entity, hoursAfter(T2, 7 * DAY + 1))).review).stale, true);
	const env = await envelopes(w);
	assert.equal(value(p.research_envelope_cents), env.research);
	assert.equal(value(p.pilot_envelope_cents), env.pilot);
	assert.deepEqual(value(p.open_tranches), { ceilings: 1, room_cents: 7_500 });
	assert.deepEqual(value(p.open_test_loss_caps), { ceilings: 2, room_cents: 5_500 });
	assert.equal(value(p.fundable_cents), env.research! + env.pilot! - 7_500 - 5_500);
	assert.equal(value(p.free_cash_cents), 72_000);
	assert.equal(value(p.reserve_cents), 18_000);
	assert.deepEqual(value(p.stages.screen), { count: 1, limit: 1, free: 0 });
	assert.deepEqual(value(p.stages.test), { count: 1, limit: OPERATING.loop.wip.test, free: OPERATING.loop.wip.test - 1 });
	assert.deepEqual(value(p.stages.live_pilots), { count: 1, limit: 1, free: 0 });
	assert.deepEqual(value(p.owner_minutes), { committed_per_month: 25 + 40, ideas: 3, unestimated: 1 });
	// The owner's whole time is the charter's one weekly batch of about 30 minutes, which no policy key holds.
	assert.deepEqual(p.owner_time_total, { value: { minutes_per_week: 30, minutes_per_month_about: 130 }, source: "docs/spec/01-charter.md, owner time: one weekly batch of about 30 minutes; no policy key holds it", as_of: null });
	const [route] = value(p.staffing);
	assert.deepEqual(route, { route: route!.route, amount_bps: 10_000, assigned_bps: 6, unassigned_bps: 9_994 });
	// The route's tool never reported, so its usage is not recorded, not zero, and the figure has no date.
	assert.deepEqual(p.usage, {
		value: [{ route: route!.route, not_recorded: "no usage report from its tool yet: the runner records the next one" }],
		source: "plan_usage and each route's last report, plan_usage.switch_at_bps; as of the oldest report, undated while a route has none",
		as_of: null,
	});
	assert.equal(p.policy["loop.owner_minutes_per_idea_per_month"], OPERATING.loop.owner_minutes_per_idea_per_month);
	assert.equal(p.policy["plan_usage.p3_after_week_bps"], OPERATING.plan_usage.p3_after_week_bps);
	assert.equal(p.policy.stack, "each stack item starts on the free or lowest tier that does the job");
	assert.match(p.policy.launch_cost as string, /^first test plus the stack: set-up plus each charge over the longer of forecast_horizon_months and its minimum term;/);
	assert.equal(p.policy.forecast_horizon_months, 3);
	assert.ok((p.policy.excluded_categories as string[]).includes("gambling"));
});

test("G-84 Unit: the section fits its share of the cap with launch-sized lists, and names each figure", async () => {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	// The launch's three plan accounts, each with a research allowance.
	for (const k of ["b", "c"]) {
		const route = `research-${process.pid}-${k}`;
		await s.admin.query("insert into plan_account (id, tool, route_order) values ($1, 'codex', $2)", [route, 2_000_000 + (process.pid % 100_000) * 10 + k.charCodeAt(0)]);
		await s.admin.query("insert into staffing_allowance (entity, route, holder, department, amount_bps, set_by, set_at) values ($1, $2, 'department', 'research', 5000, $3, now())", [w.entity, route, t.ceo.role]);
	}
	const text = render(await read(w.entity, T0));
	assert.match(text, /^## Research constraints/);
	for (const k of ["fundable_cents", "stage_screen", "staffing", "usage", "owner_minutes", "policy"]) assert.match(text, new RegExp(`"${k}"`));
	const n = Math.ceil(Buffer.byteLength(text) / 3);
	console.log(`the research constraints section: ${n} tokens`);
	assert.equal(value((await read(w.entity, T0)).usage).length, 3);
	assert.ok(n <= (OPERATING.loop.briefing_max_tokens * SHARE_BPS) / 10_000, `${n} tokens`);
	assert.deepEqual(await researchSection(s.control, w.entity as LegalEntityId, T0, CAP, owner.publicKey), { ok: true, text });
	// A section exactly at its share, a quarter of the cap, is used whole; one token over it folds.
	assert.deepEqual(await researchSection(s.control, w.entity as LegalEntityId, T0, 4 * tokens(text), owner.publicKey), { ok: true, text });
	const over = await researchSection(s.control, w.entity as LegalEntityId, T0, 4 * tokens(text) - 1, owner.publicKey);
	assert.ok(over.ok && over.text !== text && over.text.includes('"per_route"'), JSON.stringify(over));
	// Fifteen routes no longer fit as lists. The section folds them into totals, keeps the money and stage figures, and
	// says the lists are left out: no `query` view lists them, so the totals are what research has.
	for (const k of "defghijklmno") {
		const route = `research-${process.pid}-${k}`;
		await s.admin.query("insert into plan_account (id, tool, route_order, used_bps, week_resets_at, reported_at) values ($1, 'codex', $2, $3, $4, $5)", [
			route,
			2_000_000 + (process.pid % 100_000) * 10 + k.charCodeAt(0),
			k === "o" ? 7_000 : null,
			k === "o" ? hoursAfter(T0, 3 * DAY) : null,
			k === "o" ? T0 : null,
		]);
		await s.admin.query("insert into staffing_allowance (entity, route, holder, department, amount_bps, set_by, set_at) values ($1, $2, 'department', 'research', 5000, $3, now())", [w.entity, route, t.ceo.role]);
	}
	const share = (OPERATING.loop.briefing_max_tokens * SHARE_BPS) / 10_000;
	const p = await read(w.entity, T0);
	const [staffing, usage] = [value(p.staffing), value(p.usage)];
	assert.equal(staffing.length, 15);
	assert.ok(tokens(render(p)) > share, `${tokens(render(p))} tokens`);
	const folded = await researchSection(s.control, w.entity as LegalEntityId, T0, CAP, owner.publicKey);
	assert.ok(folded.ok, JSON.stringify(folded));
	assert.ok(tokens(folded.text) <= share);
	const line = (key: string) => JSON.parse(folded.text.split("\n").find((l) => l.startsWith(`{"${key}"`))!)[key];
	assert.deepEqual(line("staffing").value, { routes: 15, amount_bps: staffing.reduce((a, r) => a + r.amount_bps, 0), unassigned_bps: staffing.reduce((a, r) => a + r.unassigned_bps, 0) });
	assert.deepEqual(line("usage").value, { routes: 15, not_reported: 14, least_left_before_switch_bps: OPERATING.plan_usage.switch_at_bps - 7_000, earliest_week_resets_at: hoursAfter(T0, 3 * DAY) });
	assert.equal(usage.length, 15);
	assert.match(line("per_route"), /^the per-route staffing and usage lists are left out to fit the share; these totals are what research has of them$/);
	assert.doesNotMatch(folded.text, /query/);
	assert.deepEqual(line("fundable_cents"), p.fundable_cents);
	assert.deepEqual(line("stage_screen"), p.stages.screen);
	assert.doesNotMatch(folded.text, new RegExp(`research-${process.pid}-o`));
	// Over its share even folded, the section refuses the run rather than drop a figure: the share of the cap in force,
	// here a fifth of the policy's.
	assert.deepEqual(await researchSection(s.control, w.entity as LegalEntityId, T0, CAP / 5, owner.publicKey), { ok: false, tokens: tokens(folded.text), share: Math.floor((CAP / 5) * SHARE_BPS / 10_000) });
	// Fourteen routes never reported, so the usage figure has no date. A report from a past week counts nothing used.
	assert.equal((p.usage as { as_of: string | null }).as_of, null);
	await s.admin.query("update plan_account set reported_at = $2, week_resets_at = $3 where id = $1", [`research-${process.pid}-o`, hoursAfter(T0, -8 * DAY), hoursAfter(T0, -DAY)]);
	const stale = value((await read(w.entity, T0)).usage).find((r) => r.route === `research-${process.pid}-o`);
	assert.deepEqual(stale, { route: `research-${process.pid}-o`, used_bps: 0, left_before_switch_bps: OPERATING.plan_usage.switch_at_bps, week_resets_at: null });
});

test("G-84 Unit: research usage is as of the oldest route report once every route has one, and folds to the least left and the earliest reset", async () => {
	const w = await world(s);
	const t = await team(s, w);
	const a = value((await read(w.entity, T0)).staffing)[0]!.route;
	const b = `research-${process.pid}-usage-b`;
	await s.admin.query("insert into plan_account (id, tool, route_order) values ($1, 'codex', $2)", [b, 300_000_000 + (process.pid % 100_000)]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, department, amount_bps, set_by, set_at) values ($1, $2, 'department', 'research', 5000, $3, now())", [w.entity, b, t.ceo.role]);
	const report = (route: string, used: number, resetsIn: number, ago: number) =>
		s.admin.query("update plan_account set used_bps = $2, week_resets_at = $3, reported_at = $4 where id = $1", [route, used, hoursAfter(T0, resetsIn), hoursAfter(T0, -ago)]);
	const usage = async () => (await read(w.entity, T0)).usage as { value: readonly object[]; as_of: string | null };
	const fold = (x: Constraints) => JSON.parse(render(x, true).split("\n").find((l) => l.startsWith('{"usage"'))!).usage;
	// No route has reported: folded, nothing is left to name as the least, and no reset is known.
	assert.deepEqual(fold(await read(w.entity, T0)).value, { routes: 2, not_reported: 2, least_left_before_switch_bps: null, earliest_week_resets_at: null });
	// Only a has reported: b, which sorts after it, reads not recorded, and the figure has no date.
	await report(a, 1_000, 5 * DAY, 5);
	const one = await usage();
	assert.equal(one.as_of, null);
	assert.deepEqual(one.value, [
		{ route: a, used_bps: 1_000, left_before_switch_bps: OPERATING.plan_usage.switch_at_bps - 1_000, week_resets_at: hoursAfter(T0, 5 * DAY) },
		{ route: b, not_recorded: "no usage report from its tool yet: the runner records the next one" },
	]);
	// Both have reported: the figure is as of the older report, a's five hours ago, not b's an hour ago.
	await report(b, 3_000, 2 * DAY, 1);
	const both = await read(w.entity, T0);
	assert.equal((both.usage as { as_of: string | null }).as_of, hoursAfter(T0, -5));
	// Folded, the totals keep b's smaller room before the switch and b's reset, the earlier.
	assert.deepEqual(fold(both), {
		value: { routes: 2, not_reported: 0, least_left_before_switch_bps: OPERATING.plan_usage.switch_at_bps - 3_000, earliest_week_resets_at: hoursAfter(T0, 2 * DAY) },
		source: (both.usage as { source: string }).source,
		as_of: hoursAfter(T0, -5),
	});
});

test("G-84 Unit: a research route an API key pays for reads its share of the month's cap and the calendar week's end, with no report", async () => {
	const w = await world(s);
	const t = await team(s, w);
	const a = value((await read(w.entity, T0)).staffing)[0]!.route;
	await s.admin.query("update plan_account set billing = 'api_key' where id = $1", [a]);
	const usage = async () => (await read(w.entity, T0)).usage as { value: readonly { left_before_switch_bps: number; week_resets_at: string }[]; as_of: string | null };
	assert.equal((await usage()).value[0]!.left_before_switch_bps, 0, "nothing is held for the month, so nothing may start");
	await s.admin.query("insert into inference_budget (entity, month, cap_cents, signed_cents, updated_at) values ($1, $2, 52000, 52000, now())", [w.entity, T0.slice(0, 7)]);
	const { value: [route], as_of } = await usage();
	assert.deepEqual(route, { route: a, used_bps: 0, left_before_switch_bps: OPERATING.plan_usage.switch_at_bps, week_resets_at: route!.week_resets_at });
	assert.equal(as_of, T0);
	const ends = new Date(route!.week_resets_at);
	assert.deepEqual([ends.getUTCDay(), route!.week_resets_at.slice(11)], [1, "00:00:00.000Z"]);
	assert.ok(ends.getTime() > Date.parse(T0) && ends.getTime() - Date.parse(T0) <= 7 * 86_400_000);
	await s.admin.query("delete from inference_budget");
	void t;
});

// An evidence pack for the idea whose launch cost is the one given, every operability line yes.
type Cost = { first_test_cents: number; stack_cents: number };
const filePack = async (t: Team, i: IdeaId, cost: Cost, minutes?: number) => {
	const p = structuredClone(PACK);
	p.idea = i;
	if (minutes !== undefined) p.owner_minutes_per_month = minutes;
	for (const line of OPERABILITY) p.operability[line] = { answer: "yes", evidence: [CLAIM] };
	p.launch_cost = { ...cost, basis: "fixture" };
	ok(await fileEvidencePack(s.control, t.market, p, T0));
};
// A card idea in Screen with a pack whose launch cost is the one given.
const screened = async (t: Team, cost: Cost, minutes?: number) => {
	const { idea: i } = ok(await fileIdeaCard(s.control, t.creative, { buyer: `buyers ${newId("idea")}`, problem: "a problem", offer: "an offer", why_now: "now", evidence: ["ev"], lens: "a lens" }, T0));
	ok(await moveIdea(s.control, t.lead, operating, { idea: i, to: "screen" }));
	await filePack(t, i, cost, minutes);
	return i;
};
// The ids of an idea's latest evidence pack and latest model record.
const packOf = async (i: IdeaId): Promise<string> =>
	(await s.admin.query("select p.id from evidence_pack p join event e on e.type = 'evidence_pack.filed' and e.payload ->> 'evidence_pack' = p.id where p.idea = $1 order by e.seq desc limit 1", [i])).rows[0].id;
const modelOf = async (i: IdeaId): Promise<string> => (await latestModel(s.admin, i))!.id;

test("G-84 Unit: Screen's exit refuses a launch cost above what the constraints allow, unless the CEO argues for it", async () => {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	const env = await envelopes(w);
	const room = env.research! + env.pilot!;
	// Free cash is larger than what research may spend: the check compares the research and pilot envelopes.
	assert.ok(room < 40_000);
	const exact = await screened(t, { first_test_cents: room - 9_000, stack_cents: 9_000 });
	ok(await moveIdea(s.control, t.lead, operating, { idea: exact, to: "model" }));
	const over = await screened(t, { first_test_cents: room - 9_000 + 1, stack_cents: 9_000 });
	const out = () => moveIdea(s.control, t.lead, operating, { idea: over, to: "model" });
	assert.deepEqual(await out(), refusal("over_budget", "launch_cost"));
	// Only the CEO argues for it, with a reason, and an override short of the cost does not cover it.
	const record = await packOf(over);
	assert.deepEqual(await overrideBudget(s.control, t.lead, { idea: over, record, up_to_cents: room + 1, reason: "worth it" }, T0), refusal("not_permitted", t.lead.role));
	assert.deepEqual(await overrideBudget(s.control, t.ceo, { idea: over, record, up_to_cents: room + 1, reason: " " }, T0), refusal("invalid_field", "reason"));
	assert.deepEqual(await overrideBudget(s.control, t.ceo, { idea: over, record, up_to_cents: -1, reason: "below nothing" }, T0), refusal("invalid_field", "up_to_cents"));
	ok(await overrideBudget(s.control, t.ceo, { idea: over, record, up_to_cents: room, reason: "close to the room" }, T0));
	assert.deepEqual(await out(), refusal("over_budget", "launch_cost"));
	ok(await overrideBudget(s.control, t.ceo, { idea: over, record, up_to_cents: room + 1, reason: "the stack is shared with the live pilot" }, T0));
	ok(await out());
	assert.equal(Number((await s.admin.query("select count(*) from event where entity = $1 and type = 'idea.budget_overridden'", [w.entity])).rows[0].count), 2);
	// Promised room counts: a live pilot's open tranche leaves less for a new launch.
	await ceiling(await venture(w, "incubating"), "tranche", 1_000);
	const after = await screened(t, { first_test_cents: room - 9_000, stack_cents: 9_000 });
	assert.deepEqual(await moveIdea(s.control, t.lead, operating, { idea: after, to: "model" }), refusal("over_budget", "launch_cost"));
});

test("G-84 Unit: Model's exit refuses a model record whose test spend and stack exceed what the constraints allow, unless the CEO argues for it", async () => {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	const env = await envelopes(w);
	const room = env.research! + env.pilot!;
	const i = await screened(t, { first_test_cents: 1_000, stack_cents: 1_000 });
	ok(await moveIdea(s.control, t.lead, operating, { idea: i, to: "model" }));
	// Before any model record the CEO has nothing at Model to argue against.
	assert.deepEqual(await overrideBudget(s.control, t.ceo, { idea: i, record: "none", up_to_cents: room + 1, reason: "early" }, T0), refusal("no_model_record", i));
	// The digest's test spends 28,000: with the stack, the launch costs one cent more than the room. The record is filed,
	// and the idea stays in Model.
	ok(await fileModelRecord(s.control, t.quant, digestModel(i, (m) => (m.launch_cost.stack_cents = room - 28_000 + 1)), T0));
	const record = await modelOf(i);
	const into = () => moveIdea(s.control, t.lead, operating, { idea: i, to: "simulate" });
	assert.deepEqual(await into(), refusal("over_budget", "launch_cost"));
	assert.deepEqual(await overrideBudget(s.control, t.quant, { idea: i, record, up_to_cents: room + 1, reason: "mine" }, T0), refusal("not_permitted", t.quant.role));
	ok(await overrideBudget(s.control, t.ceo, { idea: i, record, up_to_cents: room + 1, reason: "the stack is already paid for" }, T0));
	ok(await into());
	// A record at exactly the room leaves Model with no override. Its downside's max loss, the test spend plus the
	// wind-down, is above the test spend: the check counts the test's spend ceiling.
	const j = await screened(t, { first_test_cents: 1_000, stack_cents: 1_000 });
	ok(await moveIdea(s.control, t.lead, operating, { idea: j, to: "model" }));
	ok(
		await fileModelRecord(
			s.control,
			t.quant,
			digestModel(j, (m) => {
				m.launch_cost.stack_cents = room - 28_000;
				m.downside.max_loss_cents = 30_000;
			}),
			T0,
		),
	);
	ok(await moveIdea(s.control, t.lead, operating, { idea: j, to: "simulate" }));
	// In Source an idea has no launch cost to argue for.
	const { idea: early } = ok(await fileIdeaCard(s.control, t.creative, { buyer: `buyers ${newId("idea")}`, problem: "a problem", offer: "an offer", why_now: "now", evidence: ["ev"], lens: "a lens" }, T0));
	assert.deepEqual(await overrideBudget(s.control, t.ceo, { idea: early, record: "none", up_to_cents: 1, reason: "early" }, T0), refusal("wrong_stage", "source"));
});

test("G-84 Unit: a stored evidence pack or model record with no launch cost is refused by name, and a deficit funds nothing", async () => {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	const i = await screened(t, { first_test_cents: 1_000, stack_cents: 1_000 });
	const pack = await packOf(i);
	await bypass("update evidence_pack set pack = pack - 'launch_cost' where id = $1", [pack]);
	assert.deepEqual(await moveIdea(s.control, t.lead, operating, { idea: i, to: "model" }), refusal("no_launch_cost", pack));
	const j = await screened(t, { first_test_cents: 1_000, stack_cents: 1_000 });
	ok(await moveIdea(s.control, t.lead, operating, { idea: j, to: "model" }));
	ok(await fileModelRecord(s.control, t.quant, digestModel(j), T0));
	const model = await modelOf(j);
	await bypass("update model_record set record = record - 'launch_cost' where id = $1", [model]);
	assert.deepEqual(await moveIdea(s.control, t.lead, operating, { idea: j, to: "simulate" }), refusal("no_launch_cost", model));
	// More promised than the envelopes hold: the figure is a deficit, shown as one, and nothing is fundable.
	const env = await envelopes(w);
	const over = env.research! + env.pilot! + 5_000;
	await ceiling(await venture(w, "incubating"), "tranche", over);
	const short = await read(w.entity, T0);
	assert.equal(value(short.fundable_cents), -5_000);
	assert.match((short.fundable_cents as { source: string }).source, /deficit/);
	const k = await screened(t, { first_test_cents: 1, stack_cents: 1 });
	assert.deepEqual(await moveIdea(s.control, t.lead, operating, { idea: k, to: "model" }), refusal("over_budget", "launch_cost"));
	// While the deficit lasts, even a launch that costs nothing is refused.
	const free = await screened(t, { first_test_cents: 0, stack_cents: 0 });
	assert.deepEqual(await moveIdea(s.control, t.lead, operating, { idea: free, to: "model" }), refusal("over_budget", "launch_cost"));
	// An override is the most the CEO allows, so one of 0 covers the launch that costs nothing, and no launch that costs more.
	ok(await overrideBudget(s.control, t.ceo, { idea: free, record: await packOf(free), up_to_cents: 0, reason: "it costs nothing" }, T0));
	ok(await moveIdea(s.control, t.lead, operating, { idea: free, to: "model" }));
	ok(await overrideBudget(s.control, t.ceo, { idea: k, record: await packOf(k), up_to_cents: 0, reason: "two cents short" }, T0));
	assert.deepEqual(await moveIdea(s.control, t.lead, operating, { idea: k, to: "model" }), refusal("over_budget", "launch_cost"));
});

test("G-84 Unit: an overdrawn ceiling holds no room, and its overdraft frees none of another ceiling's", async () => {
	const w = await world(s);
	await fund(w, 50_000, T0);
	const env = await envelopes(w);
	// A settlement above its reservation leaves one tranche 3,000 over its limit; another still has 2,000 of room.
	await ceiling(await venture(w, "incubating"), "tranche", 10_000, 13_000);
	await ceiling(await venture(w, "incubating"), "tranche", 5_000, 3_000);
	const x = await read(w.entity, T0);
	assert.deepEqual(value(x.open_tranches), { ceilings: 2, room_cents: 2_000 });
	assert.equal(value(x.fundable_cents), env.research! + env.pilot! - 2_000);
});

test("G-84 Unit: the research skills are the research lead and the roles that report to it", () => {
	const dir = join(REPO, "roles");
	const reports = readdirSync(dir).filter((d) => existsSync(join(dir, d, "SKILL.md")) && /^reports_to: research-lead$/m.test(readFileSync(join(dir, d, "SKILL.md"), "utf8")));
	assert.deepEqual([...RESEARCH_SKILLS].sort(), ["research-lead", ...reports].sort());
});

test("G-84 Unit: the section reads one snapshot: a treasury review committed between two of its reads does not show", async () => {
	const w = await world(s);
	await fund(w, 50_000, T0);
	const latest = async () => (await s.admin.query("select id from event where entity = $1 and type = 'treasury.reviewed' order by seq desc limit 1", [w.entity])).rows[0].id as string;
	const first = await latest();
	// A pool whose client commits a deposit and a new review right after the section's first read.
	let fired = false;
	const pool = {
		connect: async () => {
			const c = await s.control.connect();
			const [query, release] = [c.query, c.release];
			c.query = (async (...a: [string, unknown[]?]) => {
				const r = await query.apply(c, a as never);
				if (!fired && typeof a[0] === "string" && a[0].startsWith("select limit_basis_cents from treasury")) {
					fired = true;
					assert.equal((await w.t.post({ type: "deposit.cleared", id: `${w.entity}/deposit-between`, amount: 30_000, at: hoursAfter(T0, DAY) } as never)).kind, "applied");
					assert.equal((await w.t.review({ key: `${w.entity}/review-between`, at: hoursAfter(T0, 2 * DAY) })).kind, "applied");
				}
				return r;
			}) as never;
			c.release = ((e?: Error) => {
				c.query = query;
				c.release = release;
				return release.call(c, e);
			}) as never;
			return c;
		},
	} as unknown as Parameters<typeof researchSection>[0];
	const r = await researchSection(pool, w.entity as LegalEntityId, hoursAfter(T0, 3 * DAY), CAP, owner.publicKey);
	assert.ok(fired && r.ok);
	const second = await latest();
	assert.notEqual(second, first);
	assert.match(r.text, new RegExp(first));
	assert.doesNotMatch(r.text, new RegExp(second));
});

test("G-84 Unit: an override counts only for the stage and record it was argued against, and the latest one for that record counts", async () => {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	const env = await envelopes(w);
	const room = env.research! + env.pilot!;
	// The CEO argues for a launch 1 cent over the room at Screen, against the idea's evidence pack.
	const i = await screened(t, { first_test_cents: room, stack_cents: 1 });
	const first = await packOf(i);
	ok(await overrideBudget(s.control, t.ceo, { idea: i, record: first, up_to_cents: room + 20_000, reason: "argued at Screen" }, T0));
	// A newer pack is another record: the override for the first does not cover it, and no longer names the current one.
	await filePack(t, i, { first_test_cents: room, stack_cents: 1 });
	const pack = await packOf(i);
	assert.deepEqual(await moveIdea(s.control, t.lead, operating, { idea: i, to: "model" }), refusal("over_budget", "launch_cost"));
	assert.deepEqual(await overrideBudget(s.control, t.ceo, { idea: i, record: first, up_to_cents: room + 20_000, reason: "the older pack" }, T0), refusal("invalid_field", "record"));
	ok(await overrideBudget(s.control, t.ceo, { idea: i, record: pack, up_to_cents: room + 20_000, reason: "argued at Screen" }, T0));
	ok(await moveIdea(s.control, t.lead, operating, { idea: i, to: "model" }));
	// A live pilot's tranche now holds 25,000 of room, so the fundable figure falls to a few dollars.
	await ceiling(await venture(w, "incubating"), "tranche", 25_000);
	const cost = room + 20_000;
	ok(await fileModelRecord(s.control, t.quant, digestModel(i, (m) => (m.launch_cost.stack_cents = cost - 28_000)), T0));
	const model = await modelOf(i);
	const into = () => moveIdea(s.control, t.lead, operating, { idea: i, to: "simulate" });
	// The Screen override covered the evidence pack, not the model record: Model's exit is refused.
	assert.deepEqual(await into(), refusal("over_budget", "launch_cost"));
	// An override names the idea's current record: at Model the latest model record, not the evidence pack.
	assert.deepEqual(await overrideBudget(s.control, t.ceo, { idea: i, record: pack, up_to_cents: cost, reason: "the pack again" }, T0), refusal("invalid_field", "record"));
	ok(await overrideBudget(s.control, t.ceo, { idea: i, record: model, up_to_cents: cost, reason: "argued at Model" }, T0));
	// A later, lower override for the same record replaces it.
	ok(await overrideBudget(s.control, t.ceo, { idea: i, record: model, up_to_cents: cost - 1, reason: "less than before" }, T0));
	assert.deepEqual(await into(), refusal("over_budget", "launch_cost"));
	ok(await overrideBudget(s.control, t.ceo, { idea: i, record: model, up_to_cents: cost, reason: "the full cost after all" }, T0));
	ok(await into());
	const payloads = (await s.admin.query("select payload from event where entity = $1 and type = 'idea.budget_overridden' order by seq", [w.entity])).rows.map((r) => [r.payload.stage, r.payload.record]);
	assert.deepEqual(payloads, [["screen", first], ["screen", pack], ["model", model], ["model", model], ["model", model]]);
});

test("G-84 Unit: a memo idea leaves Screen only with its test's spend ceiling, a lower bound of its launch cost, within the constraints", async () => {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	const env = await envelopes(w);
	const room = env.research! + env.pilot!;
	const memo = (spend: number) => idea(w, "screen", { owner_minutes_per_month: 10, test: { spend_ceiling_cents: spend } });
	const exact = await memo(room);
	ok(await moveIdea(s.control, t.lead, operating, { idea: exact, to: "model" }));
	const over = await memo(room + 1);
	const out = () => moveIdea(s.control, t.lead, operating, { idea: over, to: "model" });
	assert.deepEqual(await out(), refusal("over_budget", "launch_cost"));
	// A memo never changes, so the record the CEO argues against is the memo idea itself.
	ok(await overrideBudget(s.control, t.ceo, { idea: over, record: over, up_to_cents: room + 1, reason: "the memo's test is most of the launch" }, T0));
	ok(await out());
});

test("G-84 Unit: a registration into Test re-checks its spend ceiling, so two ideas that each fit cannot both register", async () => {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	const env = await envelopes(w);
	const room = env.research! + env.pilot!;
	// The digest's 28,000 test with no stack fits the room once, not twice.
	assert.ok(room >= 28_000 && room < 56_000, `room ${room}`);
	const modeled = async () => {
		const i = await screened(t, { first_test_cents: 1_000, stack_cents: 0 });
		ok(await moveIdea(s.control, t.lead, operating, { idea: i, to: "model" }));
		return i;
	};
	const [a, b, c] = [await modeled(), await modeled(), await modeled()];
	// a and b each leave Model against the same fundable figure with no override; the CEO argues for c's record at Model.
	assert.equal(await simulated(s, t, a, T0, { stack_cents: 0, afford: false }), true);
	assert.equal(await simulated(s, t, b, T0, { stack_cents: 0, afford: false }), true);
	assert.equal(await simulated(s, t, c, T0, { stack_cents: 0 }), true);
	const register = (i: IdeaId) => registerExperiment(s.control, t.lead, operating, { experiment: newId("experiment"), idea: i }, T0);
	ok(await register(a));
	// a's loss cap is now promised room, so a second test of a, now in Test, no longer fits either.
	assert.equal(value((await read(w.entity, T0)).fundable_cents), room - 28_000);
	assert.deepEqual(await register(a), refusal("over_budget", "launch_cost"));
	// b's test does not fit, and b stays in Simulate.
	assert.deepEqual(await register(b), refusal("over_budget", "launch_cost"));
	assert.equal((await s.admin.query("select stage from idea where id = $1", [b])).rows[0].stage, "simulate");
	ok(await register(c));
});

// An idea in Simulate with the digest's 28,000 test and no stack, a live pilot's tranche leaving 1,000 fundable, and the
// CEO's override at Model up to the amount given; with its registration, under a new experiment id unless one is given.
async function overridden(up_to_cents: number) {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	const env = await envelopes(w);
	const idea = await screened(t, { first_test_cents: 1_000, stack_cents: 0 });
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "model" }));
	ok(await fileModelRecord(s.control, t.quant, digestModel(idea, (m) => (m.launch_cost.stack_cents = 0)), T0));
	await ceiling(await venture(w, "incubating"), "tranche", env.research! + env.pilot! - 1_000);
	ok(await overrideBudget(s.control, t.ceo, { idea, record: await modelOf(idea), up_to_cents, reason: `argued ${up_to_cents}` }, T0));
	ok(await moveIdea(s.control, t.lead, operating, { idea, to: "simulate" }));
	assert.equal(await simulate(s, t, idea, await modelOf(idea), T0), true);
	return { idea, register: (experiment: string = newId("experiment")) => registerExperiment(s.control, t.lead, operating, { experiment, idea }, T0) };
}

test("G-84 Unit: one override bounds the loss caps its idea holds in Test, not each registration alone", async () => {
	// The CEO argues at Model for two of the digest's 28,000 tests.
	const { idea: i, register } = await overridden(56_000);
	ok(await register());
	// The second test with the first's 28,000 loss cap holds 56,000 under the override; a third would hold 84,000.
	ok(await register());
	assert.deepEqual(await register(), refusal("over_budget", "launch_cost"));
	assert.equal(Number((await s.admin.query("select count(*) from experiment where idea = $1", [i])).rows[0].count), 2);
});

test("G-84 Unit: an override counts only its own idea's loss caps in Test, not another idea's", async () => {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	const env = await envelopes(w);
	// A live pilot's tranche leaves 28,000 fundable: the digest's test with no stack, once.
	await ceiling(await venture(w, "incubating"), "tranche", env.research! + env.pilot! - 28_000);
	const modeled = async () => {
		const i = await screened(t, { first_test_cents: 1_000, stack_cents: 0 });
		ok(await moveIdea(s.control, t.lead, operating, { idea: i, to: "model" }));
		return i;
	};
	const [a, b] = [await modeled(), await modeled()];
	assert.equal(await simulated(s, t, a, T0, { stack_cents: 0, afford: false }), true);
	ok(await fileModelRecord(s.control, t.quant, digestModel(b, (m) => (m.launch_cost.stack_cents = 0)), T0));
	ok(await overrideBudget(s.control, t.ceo, { idea: b, record: await modelOf(b), up_to_cents: 28_000, reason: "b's test alone" }, T0));
	ok(await moveIdea(s.control, t.lead, operating, { idea: b, to: "simulate" }));
	assert.equal(await simulate(s, t, b, await modelOf(b), T0), true);
	const register = (i: IdeaId) => registerExperiment(s.control, t.lead, operating, { experiment: newId("experiment"), idea: i }, T0);
	ok(await register(a));
	// a's 28,000 loss cap in Test leaves nothing fundable, and b's override covers b's test without it.
	assert.equal(value((await read(w.entity, T0)).fundable_cents), 0);
	ok(await register(b));
});

test("G-84 Unit: a loss cap counts against the override at its limit or what it spent, if more, so spending or lowering it frees nothing", async () => {
	// Registers a first test under the override given, then writes to its loss cap what a reservation of `spent` writes
	// and, if `lowerTo`, what a ceiling.set lowering it writes (packages/control/treasury/treasury.ts); returns the
	// registration for the next test.
	const firstSpent = async (up_to_cents: number, spent: number, lowerTo?: number) => {
		const { register } = await overridden(up_to_cents);
		const first = newId("experiment");
		ok(await register(first));
		const used = await s.admin.query("update ceiling set used_cents = used_cents + $2 where experiment = $1 and kind = 'experiment_loss' and used_cents + $2 <= limit_cents", [first, spent]);
		assert.equal(used.rowCount, 1);
		if (lowerTo !== undefined) await s.admin.query("update ceiling set limit_cents = $2 where experiment = $1 and kind = 'experiment_loss'", [first, lowerTo]);
		return register;
	};
	// Under 28,000, the first test spends its whole cap: the override still holds it, so no second test.
	assert.deepEqual(await (await firstSpent(28_000, 28_000))(), refusal("over_budget", "launch_cost"));
	// Under 56,000, with the first test spent, a second goes in and a third does not.
	const two = await firstSpent(56_000, 28_000);
	ok(await two());
	assert.deepEqual(await two(), refusal("over_budget", "launch_cost"));
	// A cap lowered to 10,000 below the 14,000 it spent still holds the 14,000: 41,999 does not cover a second test,
	// and 42,000 does.
	assert.deepEqual(await (await firstSpent(41_999, 14_000, 10_000))(), refusal("over_budget", "launch_cost"));
	ok(await (await firstSpent(42_000, 14_000, 10_000))());
});

test("G-84 Unit: the CEO argues in Simulate against the latest model record, and an override of an older record covers no registration", async () => {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	const env = await envelopes(w);
	const i = await screened(t, { first_test_cents: 1_000, stack_cents: 0 });
	ok(await moveIdea(s.control, t.lead, operating, { idea: i, to: "model" }));
	// The first record fits at Model's exit. In Simulate the CEO argues for it, then the lead sends the idea back to Model.
	assert.equal(await simulated(s, t, i, T0, { stack_cents: 0, afford: false }), true);
	const first = await modelOf(i);
	ok(await overrideBudget(s.control, t.ceo, { idea: i, record: first, up_to_cents: 100_000, reason: "argued in Simulate" }, T0));
	ok(await moveIdea(s.control, t.lead, operating, { idea: i, to: "model" }));
	// A newer record fits too, and reaches Simulate with no override.
	assert.equal(await simulated(s, t, i, T0, { stack_cents: 0, afford: false, replaces: first }), true);
	const second = await modelOf(i);
	// A live pilot's tranche now leaves 1,000 fundable: the override of the older record covers no registration.
	await ceiling(await venture(w, "incubating"), "tranche", env.research! + env.pilot! - 1_000);
	const register = () => registerExperiment(s.control, t.lead, operating, { experiment: newId("experiment"), idea: i }, T0);
	assert.deepEqual(await register(), refusal("over_budget", "launch_cost"));
	assert.deepEqual(await overrideBudget(s.control, t.ceo, { idea: i, record: first, up_to_cents: 100_000, reason: "the older record" }, T0), refusal("invalid_field", "record"));
	// An override in Simulate of the latest record does.
	ok(await overrideBudget(s.control, t.ceo, { idea: i, record: second, up_to_cents: 28_000, reason: "argued in Simulate" }, T0));
	ok(await register());
	// In Test the CEO no longer overrides.
	assert.deepEqual(await overrideBudget(s.control, t.ceo, { idea: i, record: second, up_to_cents: 56_000, reason: "late" }, T0), refusal("wrong_stage", "test"));
	const argued = (await s.admin.query("select payload from event where entity = $1 and type = 'idea.budget_overridden' order by seq", [w.entity])).rows.map((r) => [r.payload.stage, r.payload.record]);
	assert.deepEqual(argued, [["simulate", first], ["simulate", second]]);
});

test("G-84 briefing: a research run's briefing carries the constraints in its fixed part at any cap; a non-research briefing is unchanged", async () => {
	const w = await world(s);
	const t = await team(s, w);
	await fund(w, 50_000, T0);
	const registry = loadTaskTypes(join(REPO, "task-types"));
	const config = (briefingCap: number) => ({
		pool: s.control,
		registry,
		policy: LADDER,
		briefingCap,
		review: async () => ({ reviewer: t.ceo.role, accepted: true, reason: null }),
		tz: "UTC",
		caps: { tasks_per_role_per_day: Number.MAX_SAFE_INTEGER, open_tasks_per_role: Number.MAX_SAFE_INTEGER },
		ownerKey: owner.publicKey,
	});
	const tc = taskControl(config(OPERATING.loop.briefing_max_tokens));
	await tc.sync();
	const i = await screened(t, { first_test_cents: 1_000, stack_cents: 1_000 });
	const deadline = hoursAfter(T0, 48);
	const open = async (type: string, owner: string, input: object) => {
		const o = await tc.open({ creator: null, type, entity: w.entity, business: null, owner, input, deadline });
		if (!o.ok) throw new Error(JSON.stringify(o));
		return o.task;
	};
	const task = await open("research.model_record", t.quant.role, { idea: i });
	// Open work for the analyst, so the briefing has sections it can drop.
	for (let k = 0; k < 3; k++) await open("research.model_record", t.quant.role, { idea: i });
	const request = (cap: number) => taskControl(config(cap)).request(task, { entity: w.entity, policy: "Policy summary." });
	const full = await request(OPERATING.loop.briefing_max_tokens);
	assert.ok("prompt" in full, JSON.stringify(full));
	// After the cached playbook and policy summary, before the task.
	assert.ok(full.prompt.indexOf("Policy summary.") < full.prompt.indexOf("## Research constraints"));
	assert.ok(full.prompt.indexOf("## Research constraints") < full.prompt.indexOf(`## Task ${task}`));
	assert.match(full.prompt, /## Work/);
	// G-18's limits in force, read under the owner's key that control was given.
	assert.ok(full.prompt.includes(JSON.stringify({ owner_capital_limits: { value: DEFAULT_LIMITS, source: LIMITS_SOURCE, as_of: null } })));
	// The smallest cap that admits the briefing still carries the constraints, within their share of that cap: the share
	// is of the cap in force. One token less refuses the run by name.
	let [lo, hi] = [1, OPERATING.loop.briefing_max_tokens];
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if ("prompt" in (await request(mid))) hi = mid;
		else lo = mid + 1;
	}
	const least = await request(lo);
	assert.ok("prompt" in least);
	const section = least.prompt.slice(least.prompt.indexOf("## Research constraints"), least.prompt.indexOf(`## Task ${task}`)).trim();
	assert.match(section, /^## Research constraints/);
	assert.ok(tokens(section) <= Math.floor((lo * SHARE_BPS) / 10_000), `${tokens(section)} tokens at a cap of ${lo}`);
	const below = await request(lo - 1);
	assert.ok("reason" in below && ["constraints_over_share", "briefing_over_cap"].includes(below.reason as string), JSON.stringify(below));

	// A CEO task: no constraints, and the briefing is the one control built before.
	const ceoTask = await open("ceo.review_manager", t.ceo.role, { manager: t.lead.role, month: T0.slice(0, 7), lapses: 3 });
	const plain = await tc.request(ceoTask, { entity: w.entity, policy: "Policy summary." });
	assert.ok("prompt" in plain);
	assert.doesNotMatch(plain.prompt, /Research constraints/);
	const type = registry.types.get("ceo.review_manager")!;
	const loaded = await projections(s.control, { entity: w.entity, task: ceoTask, role: t.ceo.role, budget: type.budget, now: Date.now() });
	const input = (await s.admin.query("select input from task where id = $1", [ceoTask])).rows[0].input;
	const expected = compose({ fixed: fixedPart(type, { id: ceoTask, input }, ["Policy summary."]), sections: sections(loaded), cap: OPERATING.loop.briefing_max_tokens });
	assert.ok(expected.ok);
	assert.equal(plain.prompt, expected.briefing.text);
});

test("G-84 x G-18: the owner-capital limits are G-18's limits in force, each naming its setter; a CEO setting and an owner setting each move the briefing's figure, and the owner's wins", async () => {
	const w = await world(s);
	const entity = w.entity as LegalEntityId;
	const roles = { owner: newId("role") as RoleId, ceo: newId("role") as RoleId };
	for (const [title, id] of Object.entries(roles)) await s.admin.query("insert into role values ($1, null, $2)", [id, title]);
	const limits = ownerCapitalLimits({ pool: s.control, entity, ownerKey: owner.publicKey });
	const set = (r: { ok: boolean }) => assert.equal(r.ok, true, JSON.stringify(r));
	// Each change dated by the clock: the database takes a setting at most five minutes ahead of it.
	const at = () => new Date().toISOString();
	const byCeo = (field: string, value: number) => limits.setByCeo({ role: roles.ceo, run: { id: newId("agent_run"), task_type: "ceo.capital_review" }, field, value, reason: "the CEO's figure", at: at() });
	const ownerDoc = (field: string, value: number, key = owner.privateKey) => signDocument({ entity, field, owner: roles.owner, reason: "the owner's figure", signed_at: at(), value }, key);
	// The figure research reads in its briefing.
	const briefed = async (key: KeyObject | null = owner.publicKey) => {
		const r = await researchSection(s.control, entity, T0, CAP, key);
		assert.ok(r.ok, JSON.stringify(r));
		return JSON.parse(r.text.split("\n").find((l) => l.startsWith('{"owner_capital_limits"'))!).owner_capital_limits;
	};
	const pair = (f: { value: Record<string, { value: number | null; source: string }> }) => Object.values(f.value).map((l) => [l.value, l.source]);

	assert.deepEqual((await read(entity, T0)).owner_capital_limits, { value: DEFAULT_LIMITS, source: LIMITS_SOURCE, as_of: null });
	assert.deepEqual(await briefed(), { value: DEFAULT_LIMITS, source: LIMITS_SOURCE, as_of: null });
	// The CEO's setting moves the downside limit off the default, named the CEO's.
	set(await byCeo("downside_limit_cents", 40_000));
	assert.deepEqual(pair(await briefed()), [[40_000, "ceo"], [6_000, "default"]]);
	// The owner's signed setting overrides it, and a later CEO setting of the same field does not move it back.
	set(await limits.setByOwner(ownerDoc("downside_limit_cents", 30_000)));
	assert.deepEqual(pair(await briefed()), [[30_000, "owner"], [6_000, "default"]]);
	set(await byCeo("downside_limit_cents", 45_000));
	set(await byCeo("concentration_limit_bps", 7_000));
	const both = await briefed();
	assert.deepEqual(pair(both), [[30_000, "owner"], [7_000, "ceo"]]);
	// The figure is as of the latest setting in force.
	assert.equal(both.as_of, both.value.concentration_limit_bps.at);
	assert.deepEqual(both, { value: value((await read(entity, T0)).owner_capital_limits), source: LIMITS_SOURCE, as_of: both.as_of });
	// An owner row the database took that no longer verifies holds its field for the owner to sign again, as G-18's
	// proposal check does: no limit, not the CEO's value or the default.
	const forged = ownerDoc("concentration_limit_bps", 9_000, stranger.privateKey);
	const d = JSON.parse(forged);
	await s.control.query("insert into owner_capital_limit (entity, field, value, set_by, title, set_at, reason, document) values ($1, $2, $3, $4, 'owner', $5, $6, $7)", [entity, d.field, d.value, d.owner, d.signed_at, d.reason, forged]);
	assert.deepEqual(pair(await briefed()), [[30_000, "owner"], [null, "owner_resign_required"]]);
	// Without the owner's key control cannot tell which owner rows verify, so the figure says what would record it.
	assert.deepEqual(await briefed(null), { not_recorded: "G-18's limits in force: control reads the owner's settings under the owner's public key, and this control was given none" });
});
