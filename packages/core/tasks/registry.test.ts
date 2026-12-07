// Build plan PR-12a Unit items on registry load and hires, and G-35's and G-67's load-time rules.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkHire, loadRegistry, type Registry } from "./registry.ts";
import { context, files, object, taskType } from "./fixture.ts";

const load = (...raws: Record<string, unknown>[]) => loadRegistry(files(...raws), context(files(...raws)));
const errors = (...raws: Record<string, unknown>[]) => {
	const r = load(...raws);
	assert.equal(r.ok, false, "the registry loaded");
	return (r as { errors: string[] }).errors.join("\n");
};
const registry = (...raws: Record<string, unknown>[]): Registry => {
	const r = load(...raws);
	assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
	return r.registry;
};
const dev = (o: Record<string, unknown> = {}) => taskType("developer.fix", { role: "worker", skill: "developer", sandbox: true, opens_with: "/pstack:poteto-mode", ...o });

test("Unit: registry load rejects a task type that names no skill, or a skill missing from roles/", () => {
	const { skill: _, ...noSkill } = taskType("gm.daily_review");
	assert.match(errors(noSkill), /gm\.daily_review: skill is missing/);
	assert.match(errors(taskType("gm.daily_review", { skill: "" })), /gm\.daily_review: skill/);
	assert.match(errors(taskType("gm.daily_review", { skill: "no-such-role" })), /gm\.daily_review: skill no-such-role is not in roles\//);
	// One bad file fails the whole load, so no run uses a half-loaded registry.
	assert.match(errors(taskType("gm.daily_review"), taskType("gm.weekly", { skill: "no-such-role" })), /gm\.weekly/);
});

test("Unit: registry load rejects a developer task type whose opens_with is not /pstack:poteto-mode (G-80)", () => {
	assert.ok(registry(dev()).types.get("developer.fix"));
	assert.match(errors(dev({ opens_with: null })), /developer\.fix: a development task type opens with \/pstack:poteto-mode/);
	assert.match(errors(dev({ opens_with: "/pstack:other" })), /developer\.fix: a development task type opens with \/pstack:poteto-mode/);
	// opens_with names only a command of a third-party skill the skill uses.
	assert.match(errors(taskType("gm.daily_review", { opens_with: "/pstack:poteto-mode" })), /gm\.daily_review: opens_with/);
});

test("registry load rejects a role outside the skill's runs_as, and a tool that is not an agent tool (G-67)", () => {
	assert.match(errors(taskType("gm.daily_review", { role: "worker" })), /worker is not in the runs_as of gm/);
	assert.match(errors(taskType("gm.daily_review", { tools: ["query", "shell"] })), /shell is not an agent tool/);
});

test("a task-type file that declares its level or stats fails to load: control holds them per business (G-35)", () => {
	assert.match(errors(taskType("gm.daily_review", { level: "L3" })), /gm\.daily_review: level is not a task-type field/);
	assert.match(errors(taskType("gm.daily_review", { stats: { runs: 100 } })), /gm\.daily_review: stats is not a task-type field/);
});

test("registry load checks the schemas, the playbook, the evaluation set against both schemas, and the name against the path", () => {
	assert.match(errors(taskType("gm.daily_review", { input: { type: "object", properties: {}, additionalProperties: true } })), /additionalProperties: false/);
	assert.match(errors(taskType("gm.daily_review", { input: { type: "object", properties: {}, additionalProperties: false, oneOf: [] } })), /oneOf is not in the task-type schema subset/);
	assert.match(errors(taskType("gm.daily_review", { playbook: "missing.md" })), /playbook missing\.md does not exist/);
	const bad = taskType("gm.daily_review", { eval_set: "bad.eval.json" });
	const r = loadRegistry(files(bad), context(files(bad), { "bad.eval.json": JSON.stringify({ pass_bps: 10000, cases: [{ name: "x", input: { business: "nope" }, accepted: true }] }) }));
	assert.ok(!r.ok && r.errors.some((e) => /case x: \$\.business does not match its pattern/.test(e)), JSON.stringify(r));
	const moved = loadRegistry([{ path: "gm/other.json", raw: taskType("gm.daily_review") }], context(files(taskType("gm.daily_review"))));
	assert.ok(!moved.ok && moved.errors.some((e) => /gm\/other\.json must be named gm\.other/.test(e)));
});

test("Unit: a hire whose task types name different skills is refused", () => {
	const r = registry(dev(), taskType("developer.review", { role: "worker", skill: "developer", sandbox: true, opens_with: "/pstack:poteto-mode" }), taskType("support.reply", { role: "worker", skill: "support" }));
	assert.deepEqual(checkHire(r, { skill: "developer", task_types: ["developer.fix", "developer.review"] }), { ok: true });
	const mixed = checkHire(r, { skill: "developer", task_types: ["developer.fix", "support.reply"] });
	assert.equal(mixed.ok, false);
	assert.equal((mixed as { reason: string }).reason, "skill_mismatch");
	assert.equal((checkHire(r, { skill: "support", task_types: ["support.reply", "nope.nope"] }) as { reason: string }).reason, "unknown_task_type");
	assert.equal((checkHire(r, { skill: "support", task_types: [] }) as { reason: string }).reason, "no_task_types");
});

test("whether a task type touches money or customer data comes from its schemas", () => {
	const refund = taskType("support.refund", {
		role: "worker",
		skill: "support",
		input: object({ business: { type: "string", pattern: "^biz_[0-9A-HJKMNP-TV-Z]{26}$" }, customer_email: { type: "string", "x-data-class": "customer_personal" } }),
		output: { kind: "refund.draft", schema: object({ amount_cents: { type: "integer", minimum: 1, "x-money": true } }) },
		eval_set: "refund.eval.json",
	});
	const ctx = context(files(refund), { "refund.eval.json": JSON.stringify({ pass_bps: 10000, cases: [{ name: "one", input: { business: "biz_01JF0000000000000000000000", customer_email: "a@example.com" }, output: { amount_cents: 500 }, accepted: true }] }) });
	const r = loadRegistry(files(refund), ctx);
	assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
	assert.deepEqual(r.registry.types.get("support.refund")!.touches, { money: true, customer_data: true, data_classes: ["customer_personal"] });
	assert.deepEqual(registry(taskType("gm.daily_review")).types.get("gm.daily_review")!.touches, { money: false, customer_data: false, data_classes: [] });
});

test("an adhoc task gets half the usual budget, and a reviewer model must accept it", () => {
	const r = registry(taskType("gm.daily_review"));
	assert.deepEqual(r.adhoc.budget, { calls: 10, tokens: 30000, usage_bps: 10 });
	assert.match(loadRegistry([{ path: "adhoc.json", raw: { ...files()[0]!.raw as object, acceptance: { kind: "check", check: "venture.daily_report" } } }], context([])).ok ? "" : "refused", /refused/);
});
