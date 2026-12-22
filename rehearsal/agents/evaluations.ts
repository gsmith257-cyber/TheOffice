// G-36 in the night: the runner starts a run only under an evaluation key that passed replay and shadow
// (packages/runner/ledger.ts evaluated), and the gate stays as it is. In production control writes those two records from
// the committed replay results in evaluations/, which name the keys of real bindings. The night's bindings are fakes and
// its CLI is packages/runner/fake-cli.ts acting out the scripts in scripts.ts, so the night records them itself, as
// control, for each task type it scripts, under the key the runner computes for that type's request on the night's
// binding. It records no canary: control earns that from the verdicts on the night's own runs. An unscripted task type
// gets no record, so the runner still refuses it as no_evaluation.
import type pg from "pg";
import { loadTaskTypes } from "../../packages/control/tasks/load.ts";
import { newId } from "../../packages/core/ids.ts";
import type { Evaluation, Stage } from "../../packages/runner/eval.ts";
import { bindingFor, parseRegistry } from "../../packages/runner/registry.ts";
import { evaluationKey } from "../../packages/runner/run.ts";
import type { Tool } from "../../packages/runner/usage.ts";
import { SCRIPTS } from "./scripts.ts";

const STAGES: readonly Stage[] = ["replay", "shadow"];

// One passing record per stage for each scripted task type, on the binding of its tier for `tool`.
export function nightEvaluations(rolesDir: string, registry: unknown, tool: Tool): { subject: string; evaluation: Evaluation }[] {
	const types = loadTaskTypes(undefined, rolesDir).types;
	const bindings = parseRegistry(registry);
	return Object.keys(SCRIPTS).flatMap((name) => {
		const t = types.get(name);
		const b = t ? bindingFor(bindings, t.tier, tool) : null;
		if (!t || !b) throw new Error(`the night scripts ${name}, which has no task type or no ${tool} binding`);
		const key = evaluationKey(rolesDir, { skill: t.skill, task_type: t.name, task_type_sha256: t.sha256, tier: t.tier, tools: t.tools, sandbox: t.sandbox }, b);
		return STAGES.map((stage) => ({ subject: name, evaluation: { key, stage, passed: true, cases: [] } }));
	});
}

export async function recordEvaluations(control: pg.Pool, records: ReturnType<typeof nightEvaluations>): Promise<void> {
	for (const { subject, evaluation: e } of records)
		await control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, $2, $3, $4, $5, now())", [newId("evaluation"), subject, e.key, e.stage, e.passed]);
}
