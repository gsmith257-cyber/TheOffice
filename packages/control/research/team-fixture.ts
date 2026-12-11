// The research team for database tests (build plan PR-15c): the leads and reviewers by title, and research workers
// hired for one task type each on a research department allowance, inserted directly as the staffing tables hold them.
// Also the digest example's model record, and a helper that takes an idea in Model through Simulate with runs whose
// results the test gives, so control's tests need no runner.
import { readFileSync } from "node:fs";
import { type IdeaId, newId, type PolicyVersionId, type RoleId, type SimulationRunId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Scratch, World } from "../treasury/fixture.ts";
import { type Ctx, moveIdea, type ResearchPolicy } from "./research.ts";
import { fileModelRecord, fileSimulationReport, type Holdbacks, submitSimulation } from "./team.ts";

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
	const [lead, lead2, ceo, reviewer, compliance] = [await role("research_lead"), await role("research_lead"), await role("ceo"), await role("independent_reviewer"), await role("compliance")];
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
		lead2,
		ceo,
		reviewer,
		compliance,
		worker,
		creative: await worker("research.idea_card", "creative"),
		creative2: await worker("research.idea_card", "creative"),
		patterns: await worker("research.pattern_card", "pattern-analyst"),
		market: await worker("research.evidence_pack", "market-researcher"),
		quant: await worker("research.model_record", "quant-analyst"),
		sims: await worker("research.simulation_report", "simulation-analyst"),
	};
}

// Compliance's review of a pattern card: a case whose opening cites the card, open, or decided with the outcome given.
// The compliance module opens a case on a business, and an idea in Screen has none yet, so the fixture records the case
// and its events as office_control would.
export async function reviewed(s: Scratch, t: Team, card: string, outcome: "allow" | "allow_with_conditions" | "block" | null): Promise<string> {
	const id = newId("compliance_case");
	await s.admin.query("insert into compliance_case (id, business, state) values ($1, null, $2)", [id, outcome ? "decided" : "open"]);
	const event = (type: string, payload: object) =>
		s.control.query("select append_event($1, $2, $3, null, $4, $5, $6)", [newId("event"), type, t.compliance.entity, t.compliance.policyVersion, payload, t.compliance.role]);
	await event("case.opened", { case: id, reason: "pattern_card", activity: "pattern card review", authorities: [], affected: null, review_on: "2027-06-01", pattern_card: card });
	if (outcome) await event("case.decided", { case: id, outcome, conditions: [], review_on: "2027-06-01", playbooks: [] });
	return id;
}

// The digest example's model record (task-types/research/model_record.eval.json), for one idea.
export const digestModel = (idea: IdeaId, change: (m: any) => void = () => {}) => {
	const m = {
		idea,
		shape: "subscription",
		simulation: {
			price_cents: { low: 3900, base: 4900, high: 5900, source: "forecast" },
			variable_cost_cents: { low: 700, base: 900, high: 1200, source: "forecast" },
			cac_cents: { low: 3000, base: 6000, high: 12000, source: "forecast" },
			monthly_churn_bps: { low: 1500, base: 2500, high: 4000, source: "forecast" },
			first_month_refund_bps: { low: 500, base: 1000, high: 2000, source: "forecast" },
			monthly_spend_cents: 14000,
			months: 3,
			signal_sales: 5,
			refund_window_days: 30,
			dispute_fee_cents: 1500,
		},
		test: { hypothesis: "buyers pay $49 a month for at most $30 of acquisition each", metric: "paid_acquisition", good_cac_cents: 3000, bad_cac_cents: 9000, pass_at_least: 6, spend_ceiling_cents: 28000, loss_cap_cents: 28000, window_days: 60, refund_policy: "full refund within 30 days" },
		downside: { max_loss_cents: 28000, wind_down_cents: 2000, notes: "the low case loses the test spend" },
		sensitive: ["cac_cents", "monthly_churn_bps"],
	};
	change(m);
	return m;
};

// A result that passes the launch Simulate rule against the digest's loss cap.
export const PASSING = { mean_net: -20, p10_net: -150, p50_net: -10, p90_net: 90, p_break_even: 0.4, p_signal: 0.72, expected_loss: -97.5, mean_held: 40 };

// Record a submitted run as the runner would, with the result given.
export async function finish(s: Scratch, run: SimulationRunId, result: object, code = "c".repeat(64)): Promise<void> {
	await s.admin.query("update simulation_run set state = 'succeeded', code_version = $2, inputs = '{}', result = $3, cpu_ms = 5, finished_at = now() where id = $1", [run, code, result]);
}

// Take an idea in Model through Simulate: a model record whose test has the good and bad acquisition costs given, a base
// run and its rerun with the result given, and the report. Returns whether the report passed.
export async function simulated(s: Scratch, t: Team, idea: IdeaId, at: Instant, x: { good?: number; bad?: number; result?: object; replaces?: string; lead?: Ctx } = {}): Promise<boolean> {
	const model = ok(
		await fileModelRecord(
			s.control,
			t.quant,
			digestModel(idea, (m) => {
				if (x.good) m.test.good_cac_cents = x.good;
				if (x.bad) m.test.bad_cac_cents = x.bad;
				if (x.replaces) m.replaces = x.replaces;
			}),
			at,
		),
	);
	ok(await moveIdea(s.control, x.lead ?? t.lead, operating, { idea, to: "simulate" }));
	const base = ok(await submitSimulation(s.control, t.sims, operating, holdbacks, { idea, model: model as never, kind: "base" }, at)).run;
	const rerun = ok(await submitSimulation(s.control, t.sims, operating, holdbacks, { idea, model: model as never, kind: "rerun", of: base }, at)).run;
	for (const r of [base, rerun]) await finish(s, r, x.result ?? PASSING);
	return ok(await fileSimulationReport(s.control, t.sims, operating, { idea, model, base_run: base, rerun, sensitivity: [], most_sensitive: "cac_cents", notes: "base and rerun match" }, at)).passes;
}
