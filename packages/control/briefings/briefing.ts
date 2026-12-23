// Computed briefings (build plan PR-12b, docs/spec/14-operating-loop.md#briefings). Code builds a run's briefing from
// the projections, under the operating policy's loop.briefing_max_tokens. The fixed part, the task type's playbook, the
// policy summary and the task itself, comes first and is never dropped. Sections 2 to 6 follow in the spec's order. A
// briefing over the cap drops whole sections, lowest priority first, and says which, so the agent can call `query`.
// Pure: the caller loads the projections.

// Sections 2 to 6 of 14's list, in its order.
export const SECTIONS = ["work", "metrics", "alerts", "claims", "budget"] as const;
export type SectionName = (typeof SECTIONS)[number];
// Lowest priority first: the order a briefing over its cap drops them. Claims and metrics are a `query` away; open
// work, alerts and the budget left shape what the run may do, and the budget is the smallest.
export const DROP_ORDER: readonly SectionName[] = ["claims", "metrics", "work", "alerts", "budget"];
const TITLE: Readonly<Record<SectionName, string>> = { work: "Work", metrics: "Metrics", alerts: "Alerts", claims: "Claims", budget: "Budget" };

export type Section = { name: SectionName; text: string };
export type Briefing = { text: string; tokens: number; kept: SectionName[]; dropped: SectionName[] };

// The token count: one per three UTF-8 bytes, rounded up. It is a pure function of the bytes, so it needs no
// vocabulary file and no network and gives the same answer on every machine. It estimates; the provider's own count
// differs, and PR-17's Live run records the two side by side.
export const tokens = (text: string): number => Math.ceil(Buffer.byteLength(text, "utf8") / 3);

// The part no briefing drops: the playbook, what the company adds for the run, the task with its input, and the report
// it ends with. A replayed case has the same parts, less the company's (packages/runner/replay.ts).
export function fixedPart(t: { playbook: { text: string }; output: { kind: string; text: string } }, task: { id: string; input: unknown }, company: readonly string[] = []): string[] {
	const report = `## Your report\n\nYour result is one \`report\` of kind \`${t.output.kind}\`. Its body fits this JSON schema, or control refuses it as \`bad_report\` and says why:\n\n${t.output.text}`;
	return [t.playbook.text, ...company.filter((c) => c !== ""), `## Task ${task.id}\n\n${JSON.stringify(task.input)}`, report];
}

const note = (dropped: readonly SectionName[]) => `Left out to fit the briefing cap: ${dropped.join(", ")}. Call query for them.`;

// The count of parts joined by a blank line: each part's tokens, and one more for each blank line, whose two bytes no
// part counts. So the count is never below tokens() of the joined text.
const joined = (parts: readonly string[]) => parts.reduce((n, p) => n + tokens(p), 0) + Math.max(0, parts.length - 1);

// tokens: the briefing's count with every section it could drop dropped; fixed: the fixed part's own.
export function compose(x: { fixed: readonly string[]; sections: readonly Section[]; cap: number }): { ok: true; briefing: Briefing } | { ok: false; reason: "briefing_over_cap"; tokens: number; fixed: number } {
	const names = x.sections.map((s) => s.name);
	if (new Set(names).size !== names.length) throw new Error(`a briefing names a section twice: ${names.join(", ")}`);
	const blocks = SECTIONS.flatMap((n) => x.sections.filter((s) => s.name === n).map((s) => ({ name: n, text: `## ${TITLE[n]}\n\n${s.text}` })));
	const dropped: SectionName[] = [];
	const parts = () => [...x.fixed, ...blocks.filter((b) => !dropped.includes(b.name)).map((b) => b.text), ...(dropped.length ? [note(dropped)] : [])];
	for (const name of DROP_ORDER) {
		if (joined(parts()) <= x.cap) break;
		if (names.includes(name)) dropped.push(name);
	}
	const out = parts();
	const total = joined(out);
	if (total > x.cap) return { ok: false, reason: "briefing_over_cap", tokens: total, fixed: joined(x.fixed) };
	return { ok: true, briefing: { text: out.join("\n\n"), tokens: total, kept: blocks.map((b) => b.name).filter((n) => !dropped.includes(n)), dropped } };
}

// A projection control could not read: its section says why.
export type Missing = { missing: string };

// What sections 2 to 6 show, as control's projections hold it (load.ts reads them).
export type Projections = {
	// The role's open tasks other than this one, the requests whose latest hop waits on its title, and every other record
	// that waits on the role (tasks/inbox.ts), those due first, with how many more there are.
	work: {
		tasks: readonly { id: string; type: string; priority: string | null; deadline: string }[];
		decisions: readonly { request: string; kind: string; business: string | null; hop: number }[];
		waiting: readonly { kind: string; item: string; business: string | null; due_at: string | null }[];
		more: number;
	};
	metrics: readonly MetricLine[];
	// The open watchdog alerts addressed to the role, the task.capped events that send it work refused at a cap, and the
	// exceptions in its scope: open holds and open owner exceptions.
	alerts: {
		watchdog: readonly { key: string; subject: string; at: string }[];
		capped: readonly ({ at: string } & Record<string, unknown>)[];
		holds: readonly { hold: string; scope: string; scope_ref: string | null; class: string; at: string }[];
		exceptions: readonly { owner_exception: string; business: string | null; act: string; deadline: string }[];
	};
	claims: Claims | Missing;
	budget: { task: { calls: number; tokens: number; usage_bps: number }; role: RoleBudget | null; routes: readonly RouteBudget[] };
};
// A metric that changed since the reading before it, or that an active objective aims at. A target with no reading yet
// has no value. Money is in cents and a share in basis points, as the metric's name says.
export type MetricLine = { metric: string; business: string | null; value: number | null; as_of: string | null; change: number | null; since: string | null; targets: readonly { objective: string; target: number; baseline: number; deadline: string }[] };
// The claims ranked for the task, and the README.md of the role's main scope unless it is too long for a briefing.
export type Claims = { index: { scope: string; readme: string } | null; verified: readonly { claim: string; path: string; title: string; passage: string }[] };
// A hired worker's week on its route, and each route the role may run on.
export type RoleBudget = { route: string; allowance_bps: number; used_bps: number; left_bps: number };
export type RouteBudget = { route: string; state: "active" | "paused" | "removed"; used_bps: number; left_before_switch_bps: number; week_resets_at: string | null };

const lines = (xs: readonly unknown[]) => xs.map((x) => JSON.stringify(x)).join("\n");
const unavailable = (m: Missing) => `Not available: ${m.missing}.`;
const claimed = (c: Claims | Missing) => ("missing" in c ? unavailable(c) : [lines(c.verified.map((v) => ({ claim: v }))), c.index ? `The index of ${c.index.scope}:\n\n${c.index.readme.trim()}` : ""].filter((t) => t !== "").join("\n\n"));

// One section per projection that holds anything, each item on its own line.
export function sections(p: Projections): Section[] {
	const all: Section[] = [
		{ name: "work", text: lines([...p.work.tasks.map((t) => ({ open_task: t })), ...p.work.decisions.map((d) => ({ decision: d })), ...p.work.waiting.map((w) => ({ waiting: w })), ...(p.work.more ? [{ more_waiting: p.work.more, call: "query view inbox" }] : [])]) },
		{ name: "metrics", text: lines(p.metrics) },
		{ name: "alerts", text: lines([...p.alerts.watchdog.map((a) => ({ alert: a })), ...p.alerts.capped.map((c) => ({ capped: c })), ...p.alerts.holds.map((h) => ({ hold: h })), ...p.alerts.exceptions.map((x) => ({ exception: x }))]) },
		{ name: "claims", text: claimed(p.claims) },
		{ name: "budget", text: lines([{ task: p.budget.task }, { role: p.budget.role ?? "no allowance of its own: the routes' room is its limit" }, ...p.budget.routes.map((r) => ({ route: r }))]) },
	];
	return all.filter((s) => s.text !== "");
}
