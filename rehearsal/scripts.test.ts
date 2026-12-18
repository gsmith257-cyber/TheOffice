// The night's scripted agents: each agent cycle's task type gets a script whose report carries every field its output
// schema requires, of the schema's kind and from the task's input; a run's prompt gains the script only after control's
// briefing; and a task type with no script, or an input the briefing does not carry, runs unchanged.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { RunRequest } from "../packages/runner/run.ts";
import { inputOf, SCRIPTS, scripted } from "./scripts.ts";

// The agent cycles control opens a task for (packages/control/loop/main.ts agents), by task-type file.
const CYCLE_TYPES: Readonly<Record<string, string>> = {
	"gm.daily_review": "gm/daily_review",
	"research.weekly_review": "research/weekly_review",
	"ceo.capital_review": "ceo/capital_review",
	"controller.monthly_close": "controller/monthly_close",
	"reviewer.monthly_scoring": "reviewer/monthly_scoring",
};
const INPUT = { business: "biz_a", day: "2027-01-05", state: "operating", week: "2027-01-04", treasury_review: "none", period: "2026-12", month: "2026-12" };
const request = (task_type: string, prompt: string) => ({ task: "task_a", task_type, prompt }) as RunRequest;
const fakeSteps = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf("FAKE:") + 5).split("\n", 1)[0]!) as { tool: string; input: { kind: string; body: Record<string, unknown> } }[];

test("each agent cycle's script reports its task type's kind with every field its output schema requires", () => {
	for (const [name, file] of Object.entries(CYCLE_TYPES)) {
		const type = JSON.parse(readFileSync(new URL(`../task-types/${file}.json`, import.meta.url), "utf8")) as { name: string; tools: string[]; output: { kind: string; schema: { required: string[] } } };
		assert.equal(type.name, name);
		const script = SCRIPTS[name];
		assert.ok(script, `${name} has a script`);
		const steps = script(INPUT);
		assert.deepEqual(
			steps.map((s) => s.tool),
			["report"],
		);
		assert.ok(type.tools.includes("report"), `${name} may report`);
		const { kind, body } = steps[0]!.input as { kind: string; body: Record<string, unknown> };
		assert.equal(kind, type.output.kind);
		assert.deepEqual(type.output.schema.required.filter((k) => body[k] === undefined), [], `${name} reports every required field`);
	}
});

test("a run's prompt gains its script after control's briefing, filled from the task's input", () => {
	const prompt = `playbook\n\npol_a\n\n## Task task_a\n\n${JSON.stringify(INPUT)}\n\n## Inbox\n\nnothing`;
	assert.deepEqual(inputOf(prompt, "task_a"), INPUT);
	const r = scripted(request("gm.daily_review", prompt));
	assert.ok(r.prompt.startsWith(prompt), "control's briefing is kept whole");
	const [report] = fakeSteps(r.prompt);
	assert.equal(report!.input.body.state, "operating");
	assert.equal(report!.input.body.feed_as_of, "2027-01-05T00:00:00Z");
});

test("a task type with no script, or a briefing without the task's input, runs unchanged", () => {
	const unscripted = request("mail.inbound", "## Task task_a\n\n{}");
	assert.equal(scripted(unscripted), unscripted);
	const unread = request("gm.daily_review", "## Task task_b\n\n{}");
	assert.equal(scripted(unread), unread);
	assert.equal(inputOf("## Task task_a\n\nnot json", "task_a"), null);
});
