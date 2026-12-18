// The night's agents: what packages/runner/fake-cli.ts acts out for a task type the night's steps need. The night's
// runner appends a task's script to the briefing control built, after the `FAKE:` marker the fake CLI reads, so the
// session calls control's tools as a role's agent would. A task type with no script runs a session that does nothing.
type Step = { tool: string; input: Record<string, unknown> };
type Request = { task_type: string; prompt: string };

// The task's input, which control's briefing writes as JSON under its `## Task <id>` heading.
export function taskInput(prompt: string): Record<string, unknown> {
	const m = /^## Task \S+\n\n(.*)$/m.exec(prompt);
	return m ? (JSON.parse(m[1]!) as Record<string, unknown>) : {};
}

const ideas = (prompt: string) => [...new Set(prompt.match(/\bidea_[0-9A-HJKMNP-TV-Z]{26}\b/g) ?? [])].slice(0, 50);

export const SCRIPTS: Readonly<Record<string, (r: Request) => Step[]>> = {
	// The Research lead's weekly review: it reads its task and reports the week's ranking of the ideas its briefing names.
	"research.weekly_review": (r) => [
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "research.ranking", body: { week: taskInput(r.prompt).week, ranking: ideas(r.prompt), registrations: [], archived: [] } } },
	],
	// The GM's daily review (venture.daily_review): the business's state as control gave it, and nothing to change.
	"gm.daily_review": (r) => {
		const i = taskInput(r.prompt);
		return [
			{ tool: "query", input: { view: "task" } },
			{ tool: "report", input: { kind: "venture.daily_report", body: { state: i.state, feed_as_of: `${String(i.day)}T00:00:00Z`, metric_changes: [], exceptions: [], tasks_planned: [], hires: [], retirements: [], staffing_requests: [], decisions_requested: [], key_results: [] } } },
		];
	},
	// The CEO's weekly capital review (capital.weekly_review): the memo starts from the treasury review control named.
	"ceo.capital_review": (r) => [
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "capital.memo", body: { treasury_review: taskInput(r.prompt).treasury_review, ranking: [], limit_changes: [], memo: "No option changes this week: the night holds cash." } } },
	],
	// The Controller's monthly close (close.monthly): the month's package, with nothing left in suspense.
	"controller.monthly_close": (r) => [
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "close.package", body: { period: taskInput(r.prompt).period, package: "The month's trial balance and reconciliations, as the night's ledger holds them.", open_items: [] } } },
	],
	// The independent reviewer's monthly scoring (scoring.monthly): no archived forecast has an outcome yet.
	"reviewer.monthly_scoring": (r) => [
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "scoring.monthly", body: { month: taskInput(r.prompt).month, forecast_scores: [] } } },
	],
	// The Controller's P0 task on an unexplained effect: the dashboard charge, made by a person outside the trail. The
	// playbook's last step releases the treasury hold the task names, once the cause is reported, so the entity's
	// commitments, its venture moves and its mail subscriptions resume.
	"controller.unexplained_effect": (r) => [
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "effect.explained", body: { ref: taskInput(r.prompt).ref, cause: "a charge made by hand in the processor's dashboard, outside the trail", evidence: `the effect.unexplained event for ${String(taskInput(r.prompt).ref)}`, owner_told: true } } },
		{ tool: "decide", input: { request: taskInput(r.prompt).hold, decision: { outcome: "released" } } },
	],
};

// What a Claude Code session reports first: its account's seven-day limit, how much of the week is used and when it
// resets (packages/runner/stream.ts reads it). The night's account resets each Tuesday at 00:00 UTC, so it has a known
// week, and the Monday research review, P3, falls in the late part of that week, where spec 14's off-peak rule puts P3.
const WEEK_MS = 7 * 86_400_000;
const RESET_ANCHOR = Date.UTC(2026, 11, 22);
export function weekReport(now: number): { rate_limit: Record<string, unknown> } {
	const resets = RESET_ANCHOR + Math.ceil((now + 1 - RESET_ANCHOR) / WEEK_MS) * WEEK_MS;
	return { rate_limit: { status: "allowed", rateLimitType: "seven_day", utilization: 0.1, resetsAt: Math.floor(resets / 1000) } };
}

export function scripted<T>(r: T, now: number): T {
	const x = r as T & Partial<Request>;
	const script = typeof x.task_type === "string" && typeof x.prompt === "string" ? SCRIPTS[x.task_type] : undefined;
	return script ? { ...x, prompt: `${x.prompt}\n\nFAKE:${JSON.stringify([weekReport(now), ...script(x as Request)])}` } : r;
}
