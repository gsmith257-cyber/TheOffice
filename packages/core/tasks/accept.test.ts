// Build plan PR-12a's Unit item on output schemas, and G-34: how a result is accepted.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CHECKS, judge, type Reviewer, SelfReview } from "./accept.ts";
import type { LadderPolicy } from "./ladder.ts";
import { loadRegistry } from "./registry.ts";
import { parseSchema, validate } from "./schema.ts";
import { context, files, object, taskType, text } from "./fixture.ts";

const policy: LadderPolicy = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).loop.ladder;
const report = taskType("gm.daily_review", {
	input: object({ business: text(), state: text({ enum: ["operating", "watch"] }) }),
	output: { kind: "venture.daily_report", schema: object({ state: text({ enum: ["operating", "watch"] }), tasks_planned: { type: "array", items: object({ task_type: text() }) } }) },
	acceptance: { kind: "check", check: "venture.daily_report" },
	eval_set: "report.eval.json",
});
const reviewed = taskType("support.reply", { role: "worker", skill: "support" });
const all = files(report, reviewed);
const loaded = loadRegistry(all, context(all, { "report.eval.json": JSON.stringify({ pass_bps: 10000, cases: [{ name: "same state", input: { business: "b", state: "operating" }, output: { state: "operating", tasks_planned: [] }, accepted: true }, { name: "wrong state", input: { business: "b", state: "operating" }, output: { state: "watch", tasks_planned: [] }, accepted: false }] }) }));
assert.ok(loaded.ok, loaded.ok ? "" : loaded.errors.join("\n"));
const registry = loaded.registry;

function spy(accepted = true) {
	const calls: unknown[] = [];
	const review: Reviewer = async (x) => (calls.push(x), { reviewer: "role_reviewer", accepted, reason: accepted ? null : "wrong" });
	return { calls, review };
}
const base = { registry, policy, claimant: "role_worker", draw: () => 0 };

test("Unit: a result that fails its output schema is rejected without a reviewer call", async () => {
	const s = spy();
	const v = await judge({ ...base, type: registry.types.get("support.reply")!, level: "L1", input: { business: "biz_01JF0000000000000000000000" }, output: { summary: 42 }, review: s.review });
	assert.deepEqual(v, { via: "schema", accepted: false, reason: "$.summary is not a string" });
	assert.equal(s.calls.length, 0);
	// The same holds for an extra field, a missing one, and a deterministic check's type.
	for (const output of [{ summary: "ok", extra: 1 }, {}]) assert.equal((await judge({ ...base, type: registry.types.get("support.reply")!, level: "L1", input: {}, output, review: s.review })).via, "schema");
	assert.equal((await judge({ ...base, type: registry.types.get("gm.daily_review")!, level: "L1", input: { business: "b", state: "operating" }, output: { state: "closed", tasks_planned: [] }, review: s.review })).via, "schema");
	assert.equal(s.calls.length, 0);
	// A conforming result does reach the reviewer at L1.
	assert.equal((await judge({ ...base, type: registry.types.get("support.reply")!, level: "L1", input: {}, output: { summary: "ok" }, review: s.review })).via, "reviewer");
	assert.equal(s.calls.length, 1);
});

test("a deterministic check decides without a reviewer, and the evaluation set's cases pin it", async () => {
	const s = spy();
	const t = registry.types.get("gm.daily_review")!;
	assert.deepEqual(await judge({ ...base, type: t, level: "L1", input: { business: "b", state: "operating" }, output: { state: "operating", tasks_planned: [{ task_type: "support.reply" }] }, review: s.review }), { via: "check", accepted: true, reason: null });
	const wrong = await judge({ ...base, type: t, level: "L1", input: { business: "b", state: "operating" }, output: { state: "watch", tasks_planned: [] }, review: s.review });
	assert.deepEqual(wrong, { via: "check", accepted: false, reason: "the report's state is watch, and the business is operating" });
	const unknown = await judge({ ...base, type: t, level: "L1", input: { business: "b", state: "operating" }, output: { state: "operating", tasks_planned: [{ task_type: "made.up" }] }, review: s.review });
	assert.deepEqual(unknown, { via: "check", accepted: false, reason: "the report plans unregistered task types: made.up" });
	assert.equal(s.calls.length, 0);
});

test("a claimant accepting its own result is refused (G-34)", async () => {
	const self: Reviewer = async () => ({ reviewer: "role_worker", accepted: true, reason: null });
	await assert.rejects(judge({ ...base, type: registry.types.get("support.reply")!, level: "L1", input: {}, output: { summary: "ok" }, review: self }), SelfReview);
});

test("at L2 an unsampled run that passed its schema is accepted with its draw recorded, and a sampled one goes to the reviewer (G-34)", async () => {
	const s = spy(false);
	const t = registry.types.get("support.reply")!;
	assert.deepEqual(await judge({ ...base, type: t, level: "L2", input: {}, output: { summary: "ok" }, review: s.review, draw: () => 4321 }), { via: "sample", accepted: true, reason: null, draw: 4321 });
	assert.equal(s.calls.length, 0);
	assert.deepEqual(await judge({ ...base, type: t, level: "L2", input: {}, output: { summary: "ok" }, review: s.review, draw: () => 999 }), { via: "reviewer", accepted: false, reason: "wrong", reviewer: "role_reviewer", draw: 999 });
	// An adhoc result always goes to the reviewer, whatever the draw.
	const adhoc = registry.adhoc.type({ role: "worker", skill: "support" });
	assert.equal((await judge({ ...base, type: adhoc, level: "L2", input: { description: "x" }, output: { summary: "ok" }, review: s.review, draw: () => 9999 })).via, "reviewer");
});

test("an output key named like an Object.prototype member is rejected on its schema, never thrown (probes S1, S3)", async () => {
	const s = spy();
	const t = registry.types.get("support.reply")!;
	for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
		const output = JSON.parse(`{"summary": "ok", "${key}": 1}`);
		assert.deepEqual(await judge({ ...base, type: t, level: "L1", input: {}, output, review: s.review }), { via: "schema", accepted: false, reason: `$.${key} is not allowed` }, key);
	}
	assert.equal(s.calls.length, 0);
	// A required key is the value's own: an inherited toString does not satisfy it.
	const own = parseSchema(object({ toString: text() }));
	assert.deepEqual(validate(own, {}), ["$.toString is missing"]);
});

test("each committed task type with a deterministic check agrees with every case of its evaluation set", () => {
	const root = new URL("../../../task-types/", import.meta.url);
	for (const name of ["developer/fix_s1_ticket", "developer/fix_ticket", "qa/review_fix", "qa/triage_ticket", "qa/verify_ticket", "reviewer/acceptance"]) {
		const type = JSON.parse(readFileSync(new URL(`${name}.json`, root), "utf8"));
		const set = JSON.parse(readFileSync(new URL(`${name}.eval.json`, root), "utf8")) as { cases: { name: string; input: unknown; output: unknown; accepted: boolean }[] };
		const check = CHECKS[type.acceptance.check];
		assert.ok(check, `${name} names no check`);
		for (const c of set.cases) assert.equal(check(c.input, c.output, registry) === null, c.accepted, `${name}: ${c.name}`);
	}
});

test("L33: with no reviewer port, a result a reviewer must judge waits on a review, after its schema and the sample", async () => {
	const t = registry.types.get("support.reply")!;
	const output = { summary: "ok" };
	// Every L1 run, and an L2 run inside the sample, waits on a review at the type's reviewer tier.
	assert.deepEqual(await judge({ ...base, type: t, level: "L1", input: {}, output, review: null }), { via: "awaiting_review", accepted: null, tier: "strong", draw: null });
	assert.deepEqual(await judge({ ...base, type: t, level: "L2", input: {}, output, draw: () => policy.l2_sample_bps - 1, review: null }), { via: "awaiting_review", accepted: null, tier: "strong", draw: policy.l2_sample_bps - 1 });
	// An unsampled L2 run is accepted by the sample, and a result its schema refuses never waits.
	assert.deepEqual(await judge({ ...base, type: t, level: "L2", input: {}, output, draw: () => policy.l2_sample_bps, review: null }), { via: "sample", accepted: true, reason: null, draw: policy.l2_sample_bps });
	assert.equal((await judge({ ...base, type: t, level: "L1", input: {}, output: { summary: 1 }, review: null })).via, "schema");
	// A deterministic check still decides with no reviewer.
	assert.equal((await judge({ ...base, type: registry.types.get("gm.daily_review")!, level: "L1", input: { business: "b", state: "operating" }, output: { state: "operating", tasks_planned: [] }, review: null })).via, "check");
});

test("L131: an inbox report answers for each item its task named, once, and for no other", () => {
	const check = (done: string[], left: string[] = []) => CHECKS.inbox!({ items: ["a", "b"] }, { done, left: left.map((item) => ({ item, reason: "waits on a quote" })) }, registry);
	assert.equal(check(["a"], ["b"]), null);
	assert.equal(check(["a"]), "the report says nothing of b");
	assert.equal(check(["a", "b"], ["b"]), "the report names b twice");
	assert.equal(check(["a", "b", "c"]), "the task never named c");
});

test("L33: a review's verdict is on the run its task reviews, and no other", () => {
	const input = { run: "run_01JF6Q3M8V0000000000000001", task_type: "support.reply", tier: "strong", input: "{}", output: "{}" };
	assert.equal(CHECKS["review.verdict"]!(input, { run: input.run, accepted: false, reason: "wrong month" }, registry), null);
	assert.match(String(CHECKS["review.verdict"]!(input, { run: "run_01JF6Q3M8V0000000000000002", accepted: true, reason: "fine" }, registry)), /the task reviews run_01JF6Q3M8V0000000000000001/);
});
