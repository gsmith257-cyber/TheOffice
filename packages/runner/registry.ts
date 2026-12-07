// The model registry: each tier bound to a model per tool, per docs/spec/06-agents-and-models.md#model-tiers. The
// owner's deploy supplies it as JSON from outside the repository, so no model id is committed (G-06). The API-key route
// is in the shape and stays off: parseRegistry refuses a registry that turns it on, so a move to API keys is a policy
// change with a paid overage cap, not a config edit (ADR 0004, G-32).
import { DATA_CLASSES, type DataClass } from "../core/authority/kinds.ts";
import type { Tool } from "./usage.ts";

export const TIERS = ["small", "fast", "strong", "frontier"] as const;
export type Tier = (typeof TIERS)[number];

export type Binding = {
	tier: Tier;
	tool: Tool;
	// The model the CLI's --model or -m takes.
	model: string;
	// What pstack's Agent tool takes for subagents of this tier, and the reasoning effort, for pstack's model settings.
	agent_model: string;
	effort: "low" | "medium" | "high" | "xhigh";
	// The provider's published per-token prices with the day they were read, for the books' economic profit. Plan usage
	// charges no cash, so they are informational.
	prices: { input_per_mtok_cents: number; output_per_mtok_cents: number; checked_on: string };
	context_tokens: number;
	// The data classes the binding's data-handling terms allow in a session's input (G-37).
	data_classes: readonly DataClass[];
};

export type Registry = { bindings: readonly Binding[]; api_key_route: { enabled: false } };

export class BadRegistry extends Error {}

const obj = (v: unknown, at: string): Record<string, unknown> => {
	if (typeof v !== "object" || v === null || Array.isArray(v)) throw new BadRegistry(`${at} is not an object`);
	return v as Record<string, unknown>;
};
const str = (v: unknown, at: string): string => {
	if (typeof v !== "string" || !/^[A-Za-z0-9._:\[\]-]{1,128}$/.test(v)) throw new BadRegistry(`${at} is not a plain name`);
	return v;
};
const int = (v: unknown, at: string): number => {
	if (!Number.isSafeInteger(v) || (v as number) < 0) throw new BadRegistry(`${at} is not a whole number`);
	return v as number;
};
const oneOf = <T extends string>(v: unknown, all: readonly T[], at: string): T => {
	if (!all.includes(v as T)) throw new BadRegistry(`${at} must be one of ${all.join(", ")}`);
	return v as T;
};

export function parseRegistry(raw: unknown): Registry {
	const r = obj(raw, "registry");
	if (obj(r.api_key_route, "api_key_route").enabled !== false) throw new BadRegistry("api_key_route must stay off: turning it on is a policy change (ADR 0004, G-32)");
	if (!Array.isArray(r.bindings)) throw new BadRegistry("bindings is not a list");
	const seen = new Set<string>();
	const bindings = r.bindings.map((b0, i): Binding => {
		const b = obj(b0, `bindings[${i}]`);
		const p = obj(b.prices, `bindings[${i}].prices`);
		const tier = oneOf(b.tier, TIERS, `bindings[${i}].tier`);
		const tool = oneOf(b.tool, ["claude-code", "codex"] as const, `bindings[${i}].tool`);
		if (seen.has(`${tier}/${tool}`)) throw new BadRegistry(`bindings[${i}] binds ${tier} on ${tool} twice`);
		seen.add(`${tier}/${tool}`);
		if (!Array.isArray(b.data_classes)) throw new BadRegistry(`bindings[${i}].data_classes is not a list`);
		const checked = str(p.checked_on, `bindings[${i}].prices.checked_on`);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(checked)) throw new BadRegistry(`bindings[${i}].prices.checked_on is not a date`);
		return {
			tier,
			tool,
			model: str(b.model, `bindings[${i}].model`),
			agent_model: str(b.agent_model, `bindings[${i}].agent_model`),
			effort: oneOf(b.effort, ["low", "medium", "high", "xhigh"] as const, `bindings[${i}].effort`),
			prices: { input_per_mtok_cents: int(p.input_per_mtok_cents, "input price"), output_per_mtok_cents: int(p.output_per_mtok_cents, "output price"), checked_on: checked },
			context_tokens: int(b.context_tokens, `bindings[${i}].context_tokens`),
			data_classes: b.data_classes.map((d, j) => oneOf(d, DATA_CLASSES, `bindings[${i}].data_classes[${j}]`)),
		};
	});
	return { bindings, api_key_route: { enabled: false } };
}

export const bindingFor = (r: Registry, tier: Tier, tool: Tool): Binding | null => r.bindings.find((b) => b.tier === tier && b.tool === tool) ?? null;

// pstack's model settings for one development session, in the format its setup skill writes: every role runs its
// subagents on the session's own tier binding, so no model id enters the venture's repository (G-80).
const PSTACK_ROLES = ["feature, refactoring", "bug-fix", "perf-issue", "hillclimb", "judgment and prose", "arena runners", "arena cross-judge pool", "swarm workers", "interrogate reviewers"];
export const pstackModels = (b: Binding): string =>
	["# pstack model configuration, written by the runner from the model registry at session start.", "# defaults: 3", `# budget: ${b.effort}`, ...PSTACK_ROLES.map((role) => `${role}: ${b.agent_model} ${b.effort}`), ""].join("\n");
