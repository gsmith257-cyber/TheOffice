// The research team for database tests (build plan PR-15c): the leads and reviewers by title, and research workers
// hired for one task type each on a research department allowance, inserted directly as the staffing tables hold them.
// Also the digest example's model record, and a helper that takes an idea in Model through Simulate with runs whose
// results the test gives, so control's tests need no runner.
import { readFileSync } from "node:fs";
import { type IdeaId, newId, type PolicyVersionId, type RoleId, type SimulationRunId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { caseState, tx as caseTx, decideCase, type Outcome, referCase, reopenCase } from "../compliance/cases.ts";
import type { Scratch, World } from "../treasury/fixture.ts";
import { costRecord, type Ctx, moveIdea, type ResearchPolicy } from "./research.ts";
import { fileModelRecord, fileSimulationReport, type Holdbacks, overrideBudget, submitSimulation } from "./team.ts";

export const operating: ResearchPolicy = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
export const holdbacks: Holdbacks = JSON.parse(readFileSync(new URL("../../../spec/treasury/policy.launch.json", import.meta.url), "utf8")).holdbacks;
export const ok = <T>(r: { ok: true; value: T } | { ok: false; reason: string; field: string | null }): T => {
	if (r.ok) return r.value;
	throw new Error(`refused: ${r.reason} ${r.field}`);
};

export type Team = Awaited<ReturnType<typeof team>>;
let routes = 0;
export async function team(s: Scratch, w: World) {
	const base = { entity: w.entity, policyVersion: w.policyId as PolicyVersionId };
	const role = async (title: string): Promise<Ctx> => {
		const id = newId("role");
		await s.admin.query("insert into role values ($1, null, $2)", [id, title]);
		return { ...base, role: id as RoleId };
	};
	const [lead, ceo, reviewer, compliance, owner] = [await role("research_lead"), await role("ceo"), await role("independent_reviewer"), await role("compliance"), await role("owner")];
	const route = `research-${process.pid}-${++routes}`;
	await s.admin.query("insert into plan_account (id, tool, route_order) values ($1, 'claude-code', $2)", [route, 1_000_000 + (process.pid % 100_000) * 1_000 + routes]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, department, amount_bps, set_by, set_at) values ($1, $2, 'department', 'research', 10000, $3, now())", [w.entity, route, ceo.role]);
	const request = newId("staffing_request");
	await s.admin.query("insert into staffing_request (id, business, requester) values ($1, null, $2)", [request, lead.role]);
	// A research worker whose hire names one task type, or a retired one.
	const worker = async (taskType: string, skill: string, state: "active" | "retired" = "active"): Promise<Ctx> => {
		const c = await role("worker");
		await s.admin.query(
			`insert into worker (role, entity, department, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at, retired_at, retired_reason)
			values ($1, $2, 'research', $3, $4, 'strong', $5, 1, 'active', $6, $7, now(), null, null)`,
			[c.role, w.entity, skill, [taskType], route, lead.role, request],
		);
		if (state === "retired") await s.admin.query("update worker set state = 'retired', retired_at = now(), retired_reason = 'manager' where role = $1", [c.role]);
		return c;
	};
	return {
		lead,
		ceo,
		reviewer,
		compliance,
		owner,
		worker,
		creative: await worker("research.idea_card", "creative"),
		creative2: await worker("research.idea_card", "creative"),
		patterns: await worker("research.pattern_card", "pattern-analyst"),
		market: await worker("research.evidence_pack", "market-researcher"),
		quant: await worker("research.model_record", "quant-analyst"),
		sims: await worker("research.simulation_report", "simulation-analyst"),
	};
}

// The compliance case a pattern card's filing opened, by the card.
export async function caseOf(s: Scratch, card: string): Promise<string> {
	const r = await s.admin.query("select payload ->> 'case' as id from event where type = 'case.opened' and payload ->> 'pattern_card' = $1", [card]);
	if (r.rows.length !== 1) throw new Error(`${r.rows.length} compliance cases cite ${card}`);
	return r.rows[0].id;
}

// Compliance's review of a pattern card through the compliance module. No reviewed case playbook decides a pattern card,
// so Compliance refers its case to counsel and the owner records counsel's decision, with any conditions given. A
// decided case is reopened first, and with no outcome the case is left referred.
export async function review(s: Scratch, t: Team, card: string, outcome: Outcome | null, at: Instant, conditions: string[] = []): Promise<string> {
	const id = await caseOf(s, card);
	const cx = { ...t.compliance, tz: "UTC" };
	await caseTx(s.control, async (c) => {
		const state = await caseState(c, cx.entity, id);
		if (state === "decided") await reopenCase(c, cx, id, "a new review", at);
		if (state !== "referred") await referCase(c, cx, id, { to: "counsel", reason: "whether the card copies any expression" }, at);
	});
	const human = { by: "counsel" as const, name: "counsel of record", decided_on: at.slice(0, 10) };
	if (outcome) await caseTx(s.control, (c) => decideCase(c, { ...t.owner, tz: "UTC" }, id, { outcome, conditions, review_on: "2027-06-01", human }, at));
	return id;
}

// The digest example's model record (task-types/research/model_record.eval.json), for one idea. It simulates the test
// it proposes: two months of $140 is the $280 spend ceiling, which is the loss cap, and the signal is its pass rule of
// six paid orders, at an acquisition cost centred on the test's good value of $30.
export const digestModel = (idea: IdeaId, change: (m: any) => void = () => {}) => {
	const m = {
		idea,
		shape: "subscription",
		simulation: {
			price_cents: { low: 3900, base: 4900, high: 5900, source: "forecast" },
			variable_cost_cents: { low: 700, base: 900, high: 1200, source: "forecast" },
			cac_cents: { low: 2000, base: 3000, high: 6000, source: "forecast" },
			monthly_churn_bps: { low: 1500, base: 2500, high: 4000, source: "forecast" },
			first_month_refund_bps: { low: 500, base: 1000, high: 2000, source: "forecast" },
			monthly_spend_cents: 14000,
			months: 2,
			refund_window_days: 30,
			dispute_fee_cents: 1500,
		},
		test: { hypothesis: "buyers pay $49 a month for at most $30 of acquisition each", metric: "paid_acquisition", good_cac_cents: 3000, bad_cac_cents: 9000, pass_at_least: 6, spend_ceiling_cents: 28000, window_days: 60, refund_policy: "full refund within 30 days" },
		downside: { max_loss_cents: 28000, wind_down_cents: 2000, notes: "the low case loses the test spend" },
		sensitive: ["cac_cents", "monthly_churn_bps"],
		launch_cost: { stack_cents: 15000, basis: "the provisioning example's commitments to the forecast horizon" },
	};
	change(m);
	return m;
};

// G-84: the CEO's override of the launch cost of the idea's current record, at Screen, Model or Simulate, for tests
// about other rules whose worlds hold no cash.
export async function afford(s: Scratch, t: Team, idea: IdeaId, at: Instant): Promise<void> {
	const record = await costRecord(s.control, (await s.admin.query("select id, stage, card_key from idea where id = $1", [idea])).rows[0]);
	ok(await overrideBudget(s.control, t.ceo, { idea, record: record!, up_to_cents: 100_000_000, reason: "a fixture world with no cash" }, at));
}

// A result that passes the launch Simulate rule against the digest's loss cap.
export const PASSING = { mean_net: -20, p10_net: -150, p50_net: -10, p90_net: 90, p_break_even: 0.4, p_signal: 0.72, expected_loss: -97.5, mean_held: 40 };

// The digest's test at a fourteenth of its price, $20, with the same error rates and a result that passes its loss cap: one
// that a venture's first tranche holds in a world funded with a few hundred dollars.
export const CHEAP = {
	test: { spend_ceiling_cents: 2_000, good_cac_cents: 214, bad_cac_cents: 643 },
	simulation: { monthly_spend_cents: 1_000, cac_cents: { low: 143, base: 214, high: 429, source: "forecast" } },
	result: { ...PASSING, expected_loss: -7.5 },
};

// Record a submitted run as the runner would, with the result given.
export async function finish(s: Scratch, run: SimulationRunId, result: object, code = "c".repeat(64)): Promise<void> {
	await s.admin.query("update simulation_run set state = 'succeeded', code_version = $2, inputs = '{}', result = $3, cpu_ms = 5, finished_at = now() where id = $1", [run, code, result]);
}

// Record a submitted run as failed, as the runner does when the host refuses the sandbox or the process crashes.
export async function fail(s: Scratch, run: SimulationRunId, failure = "crashed"): Promise<void> {
	await s.admin.query("update simulation_run set state = 'failed', failure = $2, finished_at = now() where id = $1", [run, failure]);
}

// Take an idea in Model through Simulate: a model record whose test and stack have the values given, a base run and its
// rerun with the result given, and the report. Returns whether the report passed. The CEO overrides the record's launch
// cost unless `afford` is false.
export async function simulated(
	s: Scratch,
	t: Team,
	idea: IdeaId,
	at: Instant,
	x: { test?: object; simulation?: object; stack_cents?: number; afford?: boolean; result?: object; replaces?: string; lead?: Ctx } = {},
): Promise<boolean> {
	const model = ok(
		await fileModelRecord(
			s.control,
			t.quant,
			digestModel(idea, (m) => {
				Object.assign(m.test, x.test);
				Object.assign(m.simulation, x.simulation);
				if (x.stack_cents !== undefined) m.launch_cost.stack_cents = x.stack_cents;
				if (x.replaces) m.replaces = x.replaces;
			}),
			at,
		),
	);
	if (x.afford !== false) await afford(s, t, idea, at);
	ok(await moveIdea(s.control, x.lead ?? t.lead, operating, { idea, to: "simulate" }));
	return simulate(s, t, idea, model, at, x.result);
}

// Simulate an idea's model record while the idea is in Simulate: a base run and its rerun with the result given, and the
// report. Returns whether the report passed.
export async function simulate(s: Scratch, t: Team, idea: IdeaId, model: string, at: Instant, result: object = PASSING): Promise<boolean> {
	const base = ok(await submitSimulation(s.control, t.sims, operating, holdbacks, { idea, model: model as never, kind: "base" }, at)).run;
	const rerun = ok(await submitSimulation(s.control, t.sims, operating, holdbacks, { idea, model: model as never, kind: "rerun", of: base }, at)).run;
	for (const r of [base, rerun]) await finish(s, r, result);
	return ok(await fileSimulationReport(s.control, t.sims, operating, { idea, model, base_run: base, rerun, sensitivity: [], most_sensitive: "cac_cents", notes: "base and rerun match" }, at)).passes;
}
