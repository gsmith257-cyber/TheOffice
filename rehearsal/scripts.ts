// The night's scripted agents (build plan PR-17). Every agent in the night runs packages/runner/fake-cli.ts, which acts
// out the JSON steps after a `FAKE:` marker in its prompt. The runner wrapper (mains/runner.ts) appends the steps this
// file gives for a run's task type to control's briefing, after control composed and signed it, so control's code
// path is the production one. A task type with no script runs with no steps and reports nothing.
//
// The agent cycles (docs/spec/14-operating-loop.md#cycles) complete when the owning role's report of the cycle's kind
// lands by the deadline, so each script reports exactly its task type's output schema (task-types/<dept>/<name>.json),
// filled from the task's input. A report says nothing the night has not done: no metric moved, no exception, no
// decision asked for.
import type { RunRequest } from "../packages/runner/run.ts";

export type FakeStep = { tool: string; input: Record<string, unknown> };
type Input = Record<string, unknown>;

const report = (kind: string, body: Record<string, unknown>): FakeStep => ({ tool: "report", input: { kind, body } });

// Each scripted task type, from its input to the steps its agent acts out.
export const SCRIPTS: Readonly<Record<string, (input: Input) => FakeStep[]>> = {
	"gm.daily_review": (i) => [
		report("venture.daily_report", {
			state: i.state,
			feed_as_of: `${String(i.day)}T00:00:00Z`,
			metric_changes: [],
			exceptions: [],
			tasks_planned: [],
			hires: [],
			retirements: [],
			staffing_requests: [],
			decisions_requested: [],
			key_results: [],
		}),
	],
	"research.weekly_review": (i) => [report("research.ranking", { week: i.week, ranking: [], registrations: [], archived: [] })],
	"ceo.capital_review": (i) => [report("capital.memo", { treasury_review: i.treasury_review, ranking: [], limit_changes: [], memo: "No venture asks for capital this week." })],
	"controller.monthly_close": (i) => [report("close.package", { period: i.period, package: `close package for ${String(i.period)}`, open_items: [] })],
	"reviewer.monthly_scoring": (i) => [report("scoring.monthly", { month: i.month, forecast_scores: [] })],
};

// The task's input, as control's briefing carries it: `## Task <id>`, a blank line, then the input's JSON.
export function inputOf(prompt: string, task: string): Input | null {
	const at = prompt.indexOf(`## Task ${task}\n\n`);
	if (at < 0) return null;
	const line = prompt.slice(at + `## Task ${task}\n\n`.length).split("\n", 1)[0]!;
	try {
		const v = JSON.parse(line) as unknown;
		return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Input) : null;
	} catch {
		return null;
	}
}

// The run's prompt with its script appended, or unchanged when its task type has none or its input cannot be read.
export function scripted(r: RunRequest): RunRequest {
	const script = SCRIPTS[r.task_type];
	const input = script ? inputOf(r.prompt, r.task) : null;
	return script && input ? { ...r, prompt: `${r.prompt}\n\nFAKE:${JSON.stringify(script(input))}` } : r;
}
