// The evaluation runner of gate G-36. It runs each case of an evaluation set through the runner, on the candidate's
// skill, task type, tier binding and tools, judges each result with the set's acceptance check, and records the stage's
// result under the candidate's evaluation key. The runner itself refuses a key without passing replay, shadow and canary
// records (run.ts), so this is the only way a changed COMMON.md, skill, tool list, binding or third-party pin reaches
// real work. The sets and their checks are task-type files (evals/README.md, build plan PR-12a); control writes the
// record.
import { bindingFor } from "./registry.ts";
import { type Deps, evaluationKey, noTaskTypeHash, type RunOutcome, type RunRequest, runAgent } from "./run.ts";
import type { Tool } from "./usage.ts";

export type Stage = "replay" | "shadow" | "canary";
// deps: what this case's run takes in place of the evaluation's own, such as its own tool server.
export type Case = { name: string; request: RunRequest; deps?: Partial<Pick<Deps, "mcp" | "files" | "sandbox">> };
export type Judged = { name: string; outcome: RunOutcome; accepted: boolean };
export type Evaluation = { key: string; stage: Stage; passed: boolean; cases: Judged[] };

export async function evaluate(x: {
	stage: Stage;
	tool: Tool;
	cases: readonly Case[];
	// The share of cases that must be accepted, in basis points.
	pass_bps: number;
	deps: Deps;
	accept(c: Case, o: RunOutcome): Promise<boolean>;
	record(e: Evaluation): Promise<void>;
}): Promise<Evaluation> {
	const first = x.cases[0]?.request;
	if (!first || x.cases.some((c) => c.request.skill !== first.skill || c.request.task_type !== first.task_type || c.request.task_type_sha256 !== first.task_type_sha256 || c.request.tier !== first.tier || c.request.tools.join() !== first.tools.join()))
		throw new Error("an evaluation set's cases share one skill, task type, task-type content hash, tier and tool list");
	const unhashed = noTaskTypeHash(first);
	if (unhashed) throw new Error(`no_task_type_hash: ${unhashed}`);
	const binding = bindingFor(x.deps.registry, first.tier, x.tool);
	if (!binding) throw new Error(`no ${first.tier} binding on ${x.tool}`);
	const key = evaluationKey(x.deps.rolesDir, first, binding);
	// The candidate has no passing record yet, by definition: its runs here are the evaluation.
	const deps: Deps = { ...x.deps, evaluated: async (k) => (k === key ? { ok: true, canaryRuns: null } : { ok: false, reason: "no_evaluation" }) };
	const cases: Judged[] = [];
	for (const c of x.cases) {
		const outcome = await runAgent(c.request, { ...deps, ...c.deps });
		cases.push({ name: c.name, outcome, accepted: outcome.kind === "finished" && outcome.outcome === "succeeded" && (await x.accept(c, outcome)) });
	}
	const e = { key, stage: x.stage, passed: cases.filter((c) => c.accepted).length * 10_000 >= x.pass_bps * cases.length, cases };
	await x.record(e);
	return e;
}
