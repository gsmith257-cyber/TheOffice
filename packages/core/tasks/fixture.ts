// Task-type fixtures for the core tests: a registry context with three skills, and builders for task-type files.
import type { Context, TaskTypeFile } from "./registry.ts";

export const TOOLS = ["query", "submit", "decide", "request_action", "consult", "propose_claim", "propose_improvement", "report", "read_message"];

const SKILLS: Record<string, { runs_as: string[]; uses: string[]; tier: string }> = {
	gm: { runs_as: ["gm"], uses: [], tier: "strong" },
	developer: { runs_as: ["worker"], uses: ["pstack", "impeccable"], tier: "strong" },
	"accounting-clerk": { runs_as: ["worker"], uses: [], tier: "fast" },
	qa: { runs_as: ["worker"], uses: [], tier: "fast" },
	support: { runs_as: ["worker"], uses: [], tier: "fast" },
};

export const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
// A business-internal string field that is not money, with any other keywords.
export const text = (extra: Record<string, unknown> = {}) => ({ type: "string", "x-data-class": "business_internal", "x-money": false, ...extra });

export function taskType(name: string, o: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		name,
		role: "gm",
		skill: "gm",
		opens_with: null,
		sandbox: false,
		reusable_kind: null,
		tier: "strong",
		budget: { calls: 20, tokens: 60000, usage_bps: 20 },
		tools: ["query", "report"],
		input: object({ business: text({ pattern: "^biz_[0-9A-HJKMNP-TV-Z]{26}$" }) }),
		output: { kind: "fixture.result", schema: object({ summary: text({ maxLength: 200 }) }) },
		acceptance: { kind: "reviewer", tier: "strong" },
		eval_set: `${name.replace(".", "/")}.eval.json`,
		playbook: `${name.replace(".", "/")}.md`,
		...o,
	};
}

export const ADHOC = {
	name: "adhoc",
	usual_budget: { calls: 20, tokens: 60000, usage_bps: 20 },
	tools: ["query", "report", "propose_improvement"],
	acceptance: { kind: "reviewer", tier: "strong" },
	output: { kind: "adhoc.result", schema: object({ summary: text({ maxLength: 2000 }) }) },
	playbook: "adhoc.md",
};

const BIZ = "biz_01JF0000000000000000000000";
export const evalSet = (cases: unknown[] = [{ name: "one", input: { business: BIZ }, output: { summary: "ok" }, accepted: true }]) => JSON.stringify({ pass_bps: 10000, cases });

// A context whose files are the given ones plus a playbook and an evaluation set for every task type.
export function context(files: readonly TaskTypeFile[], extra: Record<string, string> = {}): Context {
	const texts: Record<string, string> = { "adhoc.md": "# Ad hoc work\n", ...extra };
	// Only at the default paths, so a test can name a file that does not exist.
	for (const f of files) {
		const base = String((JSON.parse(f.text) as { name?: unknown }).name).replace(".", "/");
		texts[`${base}.md`] ??= "# Playbook\n";
		texts[`${base}.eval.json`] ??= evalSet();
	}
	return {
		skill: (name) => (SKILLS[name] ? { name, ...SKILLS[name] } : null),
		agents: [...new Set(Object.values(SKILLS).flatMap((s) => s.runs_as))],
		invoke: (thirdParty) => ({ pstack: "/pstack:poteto-mode", impeccable: "/impeccable" })[thirdParty] ?? null,
		tools: TOOLS,
		read: (path) => texts[path] ?? null,
	};
}

export const fileOf = (raw: Record<string, unknown>, path = `${String(raw.name).replace(".", "/")}.json`): TaskTypeFile => ({ path, text: JSON.stringify(raw) });
export const files = (...raws: Record<string, unknown>[]): TaskTypeFile[] => [fileOf(ADHOC, "adhoc.json"), ...raws.map((r) => fileOf(r))];
