// The research team's budget and resource constraints (docs/spec/10-research-and-ventures.md#budget-and-resource-constraints,
// G-84): a projection control computes from its records when a research run's briefing loads, so no agent types a
// figure. Each figure names its source record or policy key and its date, or says it is not recorded and what would
// record it. The briefing carries it in its fixed part, and Screen's and Model's exits and each registration are
// checked against the same fundable figure.
import type { KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import type { IdeaId, LegalEntityId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { derive } from "../../core/treasury/treasury.ts";
import { LIMIT_FIELDS, type LimitField, type Limits } from "../../core/ventures/capital.ts";
import { readAccounts } from "../../runner/ledger.ts";
import { roomBps, usedBps, weekEnds } from "../../runner/usage.ts";
import { ownerKeys } from "../authority/authority.ts";
import { tokens } from "../briefings/briefing.ts";
import { stateOn } from "../treasury/treasury.ts";
import { limitsInForce } from "../ventures/limits.ts";
import { LATEST_TEST } from "./market-test.ts";
import { IN_STAGE, Refusal, type ResearchPolicy } from "./research.ts";

// The skills of the research team, whose runs carry the section (docs/spec/10-research-and-ventures.md#the-research-team).
export const RESEARCH_SKILLS: readonly string[] = ["research-lead", "creative", "market-researcher", "pattern-analyst", "quant-analyst", "simulation-analyst"];
// The section's share of the briefing cap in force: 2,000 tokens of launch's loop.briefing_max_tokens.
export const SHARE_BPS = 2500;
// A treasury review runs weekly (docs/spec/05-treasury.md#treasury-review), so one older than this is stale.
export const REVIEW_STALE_DAYS = 7;
// The owner's whole time: the charter's one weekly batch of about 30 minutes, which no policy key holds
// (docs/spec/01-charter.md), and about 130 minutes in a month of 52/12 weeks.
const OWNER_TIME = { minutes_per_week: 30, minutes_per_month_about: 130 };

// The sections of spec/policy/operating.launch.json the projection reads.
export type ConstraintsPolicy = ResearchPolicy & {
	loop: ResearchPolicy["loop"] & { briefing_max_tokens: number };
	challenge: { funding_share_of_limit_basis_bps: number };
	provisioning: { max_owner_minutes_per_launch: number; open_source_allowed: readonly string[] };
	plan_usage: { switch_at_bps: number; p3_after_week_bps: number };
	ventures: { owner_capital: Record<LimitField, number> };
};
// The operating policy: the launch file is the version in force, since a signed policy version holds only the treasury's
// keys (G-08).
export const OPERATING: ConstraintsPolicy = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
// The categories control refuses at Screen, from the evidence pack's schema.
const EXCLUDED: readonly string[] = JSON.parse(readFileSync(new URL("../../../task-types/research/evidence_pack.json", import.meta.url), "utf8"))
	.output.schema.properties.launch_constraints.properties.excluded_category.enum.filter((c: string) => c !== "none");

export type Figure<T> = { value: T; source: string; as_of: string | null } | { not_recorded: string };
type Room = { ceilings: number; room_cents: number };
type Stage = { count: number; limit: number; free: number };
export type Fundable = { fundable_cents: number; research_cents: number; pilot_cents: number; tranches: Room; test_loss_caps: Room };
type Usage = { route: string; used_bps: number; left_before_switch_bps: number; week_resets_at: string | null } | { route: string; not_recorded: string };

export type Constraints = {
	at: Instant;
	review: Figure<{ event: string; age_days: number; stale: boolean }>;
	limit_basis_cents: Figure<number>;
	free_cash_cents: Figure<number>;
	reserve_cents: Figure<number>;
	research_envelope_cents: Figure<number>;
	pilot_envelope_cents: Figure<number>;
	open_tranches: Figure<Room>;
	open_test_loss_caps: Figure<Room>;
	fundable_cents: Figure<number>;
	stages: Record<"screen" | "model" | "test" | "live_pilots", Figure<Stage>>;
	owner_minutes: Figure<{ committed_per_month: number; ideas: number; unestimated: number }>;
	owner_time_total: Figure<{ minutes_per_week: number; minutes_per_month_about: number }>;
	staffing: Figure<readonly { route: string; amount_bps: number; assigned_bps: number; unassigned_bps: number }[]>;
	usage: Figure<readonly Usage[]>;
	research_usage_share: Figure<number>;
	owner_capital_limits: Figure<Limits>;
	policy: Record<string, unknown>;
};

const NO_TREASURY = "no treasury for the entity: control opens one when the entity is set up (docs/spec/05-treasury.md)";
const iso = (t: number) => new Date(t).toISOString();

// The room still open on the entity's ceilings of a kind that match `open`: each one's limit less what it used.
async function room(c: pg.ClientBase, entity: LegalEntityId, kind: string, open: string): Promise<Room> {
	const r = (
		await c.query(
			`select count(*)::int as n, coalesce(sum(greatest(0, x.limit_cents - x.used_cents)), 0)::bigint as room from ceiling x join business b on b.id = x.business
			where b.entity = $1 and x.kind = $2 and ${open}`,
			[entity, kind],
		)
	).rows[0];
	return { ceilings: r.n, room_cents: Number(r.room) };
}

// What a launch may cost: the research and pilot envelopes left, less the room still open on the tranche ceilings of
// ventures that are not closed and on the loss caps of the tests of ideas in Test and Pitch, since that authority is
// already promised: once an idea's venture opens, its tranche holds its test's money.
export async function fundable(c: pg.ClientBase, entity: LegalEntityId): Promise<Figure<Fundable>> {
	const env = (await c.query("select category, remaining_cents from envelope where entity = $1 and category in ('research', 'pilot')", [entity])).rows;
	if (env.length !== 2) return { not_recorded: NO_TREASURY };
	const left = (k: string) => Number(env.find((r) => r.category === k)!.remaining_cents);
	const tranches = await room(c, entity, "tranche", "not b.research and b.state not in ('commercially_closed', 'financially_closed')");
	const test_loss_caps = await room(c, entity, "experiment_loss", `exists (select from experiment e join idea i on i.id = e.idea where e.id = x.experiment and i.stage in ('test', 'pitch') and e.id = ${LATEST_TEST("i.id")})`);
	const [research_cents, pilot_cents] = [left("research"), left("pilot")];
	return {
		value: { fundable_cents: research_cents + pilot_cents - tranches.room_cents - test_loss_caps.room_cents, research_cents, pilot_cents, tranches, test_loss_caps },
		source: "envelope research and pilot, less open tranche ceilings and the loss caps of tests not yet a venture's",
		as_of: null,
	};
}

// G-84: a launch cost above what the constraints allow is refused `over_budget`, unless the CEO's latest override for
// the record the cost came from (`costRecord`) covers it together with the loss caps the idea's experiments in Test
// already hold, each at its limit or at what it has spent if more, so spending or lowering a cap frees nothing and one
// override is not spent again on each registration. An evidence pack belongs to Screen, so an override argued at Screen
// never covers Model. A treasury with no figure allows nothing.
export async function withinBudget(c: pg.ClientBase, idea: IdeaId, costCents: number, record: string): Promise<void> {
	const entity = (await c.query("select entity from idea where id = $1", [idea])).rows[0].entity as LegalEntityId;
	const f = await fundable(c, entity);
	const allowed = "value" in f ? f.value.fundable_cents : 0;
	if (costCents <= allowed) return;
	const o = await c.query(
		"select (payload ->> 'up_to_cents')::bigint as up_to from event where entity = $1 and type = 'idea.budget_overridden' and payload ->> 'idea' = $2 and payload ->> 'record' = $3 order by seq desc limit 1",
		[entity, idea, record],
	);
	if (!o.rows[0]) throw new Refusal("over_budget", "launch_cost");
	const held = Number(
		(await c.query("select coalesce(sum(greatest(x.limit_cents, x.used_cents)), 0)::bigint as held from ceiling x join experiment e on e.id = x.experiment join idea i on i.id = e.idea where x.kind = 'experiment_loss' and i.stage = 'test' and e.idea = $1", [idea])).rows[0].held,
	);
	if (costCents + held <= Number(o.rows[0].up_to)) return;
	throw new Refusal("over_budget", "launch_cost");
}

// The projection, read on c, which should be a read-only snapshot. ownerKey is the owner's public key, which G-18's
// owner settings verify under; without it the owner-capital limits are not recorded.
export async function researchConstraints(c: pg.ClientBase, entity: LegalEntityId, policy: ConstraintsPolicy, at: Instant, ownerKey: KeyObject | null): Promise<Constraints> {
	const now = Date.parse(at);
	// G-18's limits in force, as its proposal check reads them: each field's owner's latest value, else the CEO's latest,
	// else the default, and a field whose latest owner row no longer verifies holds none until the owner signs again.
	const limits = ownerKey ? await limitsInForce(c, entity, policy.ventures.owner_capital, await ownerKeys(c, ownerKey, entity)) : null;
	const limitsSetAt = limits ? LIMIT_FIELDS.flatMap((k) => limits[k].at ?? []).sort().at(-1) ?? null : null;
	const opened = (await c.query("select limit_basis_cents from treasury where entity = $1", [entity])).rows[0];
	const review = (await c.query("select id, payload ->> 'at' as at from event where entity = $1 and type = 'treasury.reviewed' order by seq desc limit 1", [entity])).rows[0];
	const money = opened ? await stateOn(c, entity, at) : null;
	const d = money ? derive(money.state, money.policy) : null;
	const f = await fundable(c, entity);
	const fig = <T>(value: T, source: string, as_of: string | null = at): Figure<T> => ({ value, source, as_of });
	const none = { not_recorded: NO_TREASURY };
	const noReview = { not_recorded: "no treasury review yet: the weekly capital review records treasury.reviewed (docs/spec/05-treasury.md#treasury-review)" };

	const stage = async (name: keyof typeof IN_STAGE, source = `idea stages, loop.wip.${name}`): Promise<Figure<Stage>> => {
		const count = (await c.query(IN_STAGE[name], [entity])).rows[0].n as number;
		const limit = policy.loop.wip[name];
		return fig({ count, limit, free: Math.max(0, limit - count) }, source);
	};

	// The owner minutes a month that ideas now in Incubate or Scale were estimated to need at Screen.
	const minutes = (
		await c.query(
			`select coalesce((select (p.pack ->> 'owner_minutes_per_month')::int from evidence_pack p join event e on e.type = 'evidence_pack.filed' and e.payload ->> 'evidence_pack' = p.id
			where p.idea = i.id order by e.seq desc limit 1), (i.facts ->> 'owner_minutes_per_month')::int) as m from idea i where i.entity = $1 and i.stage in ('incubate', 'scale')`,
			[entity],
		)
	).rows.map((r) => r.m as number | null);

	const allowances = (
		await c.query(
			`select s.route, s.amount_bps, s.set_at, coalesce((select sum(w.allowance_bps) from worker w where w.entity = s.entity and w.route = s.route and w.department = 'research' and w.state <> 'retired'), 0)::int as assigned
			from staffing_allowance s where s.entity = $1 and s.holder = 'department' and s.department = 'research' order by s.route collate "C"`,
			[entity],
		)
	).rows;
	const routes = (
		await c.query("select route from staffing_allowance where entity = $1 and department = 'research' union select route from worker where entity = $1 and department = 'research' and state <> 'retired' order by 1", [entity])
	).rows.map((r) => r.route as string);
	const accounts = routes.length ? await readAccounts(c, now, routes) : [];
	// When each route's tool last reported its usage. The usage figure is as of the oldest report, so a route that never
	// reported leaves it undated.
	const reportedAt = new Map<string, Date | null>((await c.query("select id, reported_at from plan_account where id = any($1)", [routes])).rows.map((r) => [r.id, r.reported_at]));
	const dates = accounts.map((a) => (a.cash ? now : a.reported ? (reportedAt.get(a.id)?.getTime() ?? null) : null));

	return {
		at,
		review: review
			? fig({ event: review.id, age_days: Math.floor((now - Date.parse(review.at)) / 86_400_000), stale: now - Date.parse(review.at) > REVIEW_STALE_DAYS * 86_400_000 }, "treasury.reviewed", review.at)
			: noReview,
		limit_basis_cents: review && money ? fig(money.state.limitBasis, "treasury.limit_basis_cents, set by that review", review.at) : noReview,
		free_cash_cents: d ? fig(d.freeCash, "treasury state") : none,
		reserve_cents: d ? fig(d.reserveTarget, "treasury state, reserve.floor_cents and reserve.share_bps") : none,
		research_envelope_cents: "value" in f ? fig(f.value.research_cents, "envelope research") : f,
		pilot_envelope_cents: "value" in f ? fig(f.value.pilot_cents, "envelope pilot") : f,
		open_tranches: "value" in f ? fig(f.value.tranches, "ceiling kind tranche of ventures not closed") : f,
		open_test_loss_caps: "value" in f ? fig(f.value.test_loss_caps, "ceiling kind experiment_loss of ideas in Test and Pitch") : f,
		fundable_cents: "value" in f ? fig(f.value.fundable_cents, f.value.fundable_cents < 0 ? `${f.source}; negative: a deficit, more is promised than the envelopes hold, so nothing is fundable` : f.source) : f,
		stages: { screen: await stage("screen"), model: await stage("model"), test: await stage("test"), live_pilots: await stage("live_pilots", "ventures incubating or whose market test has not passed, loop.wip.live_pilots") },
		owner_minutes: fig({ committed_per_month: minutes.reduce<number>((a, m) => a + (m ?? 0), 0), ideas: minutes.length, unestimated: minutes.filter((m) => m === null).length }, "ideas in Incubate or Scale, their latest evidence pack or memo"),
		owner_time_total: fig(OWNER_TIME, "docs/spec/01-charter.md, owner time: one weekly batch of about 30 minutes; no policy key holds it", null),
		staffing: allowances.length
			? fig(
					allowances.map((r) => ({ route: r.route as string, amount_bps: r.amount_bps as number, assigned_bps: r.assigned as number, unassigned_bps: (r.amount_bps as number) - (r.assigned as number) })),
					"staffing_allowance department research",
					iso(Math.max(...allowances.map((r) => Date.parse(r.set_at)))),
				)
			: { not_recorded: "no research department allowance: the CEO assigns one at the weekly capital review (docs/spec/06-agents-and-models.md#staffing-allowances)" },
		usage: accounts.length
			? fig(
					accounts.map((a): Usage => {
						// The ledger prices each run on an API key, so such a route needs no report.
						if (!a.reported && !a.cash) return { route: a.id, not_recorded: "no usage report from its tool yet: the runner records the next one" };
						const resets = weekEnds(a, now);
						return { route: a.id, used_bps: usedBps(a, now), left_before_switch_bps: roomBps(a, policy.plan_usage.switch_at_bps, now), week_resets_at: resets === null ? null : iso(resets) };
					}),
					"plan_usage and each route's last report, plan_usage.switch_at_bps; as of the oldest report, undated while a route has none",
					dates.every((d) => d !== null) ? iso(Math.min(...(dates as number[]))) : null,
				)
			: { not_recorded: "no research route: a research allowance or worker names one" },
		research_usage_share: { not_recorded: `Research's inference_split_bps.research of each route is G-30's use-class reservation, which is not built` },
		owner_capital_limits: limits
			? fig(limits, "owner_capital_limit, G-18's limits in force: each field's owner's latest value, else the CEO's latest, else ventures.owner_capital's default", limitsSetAt)
			: { not_recorded: "G-18's limits in force: control reads the owner's settings under the owner's public key, and this control was given none" },
		policy: {
			excluded_categories: EXCLUDED,
			"loop.owner_minutes_per_idea_per_month": policy.loop.owner_minutes_per_idea_per_month,
			"provisioning.max_owner_minutes_per_launch": policy.provisioning.max_owner_minutes_per_launch,
			"research_team.simulation.min_signal_chance_bps": policy.research_team.simulation.min_signal_chance_bps,
			"experiments.max_false_fail_bps": policy.experiments.max_false_fail_bps,
			"experiments.max_false_pass_bps": policy.experiments.max_false_pass_bps,
			"challenge.funding_share_of_limit_basis_bps": policy.challenge.funding_share_of_limit_basis_bps,
			"provisioning.open_source_allowed": policy.provisioning.open_source_allowed,
			"ventures.owner_capital": policy.ventures.owner_capital,
			"plan_usage.p3_after_week_bps": policy.plan_usage.p3_after_week_bps,
			forecast_horizon_months: money ? money.policy.forecast_horizon_months : NO_TREASURY,
			loss_cap: "a test's spend_ceiling_cents is its loss cap; an expected loss above it goes back to Model or is archived",
			stack: "each stack item starts on the free or lowest tier that does the job",
			launch_cost: "first test plus the stack: set-up plus each charge over the longer of forecast_horizon_months and its minimum term; above fundable_cents is refused over_budget unless the CEO overrides",
		},
	};
}

const HEADER = "## Research constraints\n\nComputed by control from its records. Each figure names its source and date; not_recorded says what would record it.";

// The per-route staffing and usage lists folded into totals, for a section over its share: the routes, the unassigned
// allowance summed, the routes with no usage report, and of those with one the least left before the switch and the
// earliest reset. The money and stage figures stay whole.
function folded(x: Constraints) {
	const staffing = "value" in x.staffing ? { ...x.staffing, value: { routes: x.staffing.value.length, amount_bps: sum(x.staffing.value.map((r) => r.amount_bps)), unassigned_bps: sum(x.staffing.value.map((r) => r.unassigned_bps)) } } : x.staffing;
	const reported = "value" in x.usage ? x.usage.value.flatMap((r) => ("used_bps" in r ? [r] : [])) : [];
	const resets = reported.flatMap((r) => (r.week_resets_at ? [r.week_resets_at] : [])).sort();
	const usage =
		"value" in x.usage
			? {
					...x.usage,
					value: {
						routes: x.usage.value.length,
						not_reported: x.usage.value.length - reported.length,
						least_left_before_switch_bps: reported.length ? Math.min(...reported.map((r) => r.left_before_switch_bps)) : null,
						earliest_week_resets_at: resets[0] ?? null,
					},
				}
			: x.usage;
	return { ...x, staffing, usage, per_route: "the per-route staffing and usage lists are left out to fit the share; these totals are what research has of them" };
}
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// The section's text: one figure a line, the per-route lists folded into totals if `fold`.
export function render(x: Constraints, fold = false): string {
	const { stages, policy, ...rest } = fold ? folded(x) : x;
	const lines = [...Object.entries(rest).map(([k, v]) => ({ [k]: v })), ...Object.entries(stages).map(([k, v]) => ({ [`stage_${k}`]: v })), { policy }];
	return [HEADER, lines.map((l) => JSON.stringify(l)).join("\n")].join("\n\n");
}

// The section for a research run's briefing, read in one read-only snapshot, within its share of the cap in force: whole
// if it fits, else folded, else refused. ownerKey is as researchConstraints takes it.
export async function researchSection(
	pool: pg.Pool,
	entity: LegalEntityId,
	at: Instant,
	cap: number,
	ownerKey: KeyObject | null,
	policy: ConstraintsPolicy = OPERATING,
): Promise<{ ok: true; text: string } | { ok: false; tokens: number; share: number }> {
	const c = await pool.connect();
	try {
		await c.query("begin isolation level repeatable read read only");
		const x = await researchConstraints(c, entity, policy, at, ownerKey);
		await c.query("commit");
		const share = Math.floor((cap * SHARE_BPS) / 10_000);
		const whole = render(x);
		if (tokens(whole) <= share) return { ok: true, text: whole };
		const fold = render(x, true);
		return tokens(fold) <= share ? { ok: true, text: fold } : { ok: false, tokens: tokens(fold), share };
	} catch (e) {
		await c.query("rollback").catch(() => {});
		throw e;
	} finally {
		c.release();
	}
}
