// Build plan PR-12a Unit items on the automation ladder, with its thresholds read from the operating policy (G-35), and
// G-34's L2 sampling.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { initialLevel, type LadderEvent, type LadderPolicy, type Rung, sampled, step } from "./ladder.ts";

const policy: LadderPolicy = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).loop.ladder;
const L1: Rung = { level: "L1", runs: 0, accepted: 0, incident: null };
function run(r: Rung, events: LadderEvent[], p = policy) {
	const effects = [];
	for (const e of events) {
		const s = step(r, e, p);
		r = s.rung;
		effects.push(...s.effects);
	}
	return { rung: r, effects };
}
const judged = (n: number, accepted = true): LadderEvent[] => Array.from({ length: n }, () => ({ kind: "judged", accepted }));

test("the launch policy's ladder is 20 runs at 95% accepted, a 10% sample at L2, and a 50-run replay", () => {
	assert.deepEqual(policy, { l2_min_runs: 20, l2_min_accepted_bps: 9500, l2_sample_bps: 1000, l3_replay_runs: 50 });
});

test("Unit: a task type reaches L2 only after 20 runs at 95% accepted with no incident", () => {
	assert.equal(run(L1, judged(19)).rung.level, "L1");
	const at20 = run(L1, judged(20));
	assert.equal(at20.rung.level, "L2");
	// Entering L2 files an improvement item to turn the task type into code.
	assert.deepEqual(at20.effects, [{ kind: "promoted", from: "L1", to: "L2" }, { kind: "file_improvement", why: "turn_into_code" }]);
	// 19 of 20 is exactly 95%; 18 of 20 is not.
	assert.equal(run(L1, [...judged(19), ...judged(1, false)]).rung.level, "L2");
	assert.equal(run(L1, [...judged(18), ...judged(2, false)]).rung.level, "L1");
	// 38 of 40 is 95%, so a slow start still gets there.
	assert.equal(run(L1, [...judged(2, false), ...judged(18), ...judged(19)]).rung.level, "L1");
	assert.equal(run(L1, [...judged(2, false), ...judged(38)]).rung.level, "L2");
	// An incident at L1 holds it there until the incident review decides, whatever the runs after.
	const held = run(L1, [...judged(10), { kind: "incident", class: "data", ref: "inc-1" }, ...judged(40)]);
	assert.equal(held.rung.level, "L1");
	assert.equal(held.rung.incident, "inc-1");
	assert.equal(run(held.rung, [{ kind: "incident_reviewed", ref: "inc-1" }, ...judged(20)]).rung.level, "L2");
});

test("the thresholds come from the operating policy, not from code", () => {
	const strict = { ...policy, l2_min_runs: 5, l2_min_accepted_bps: 10_000 };
	assert.equal(run(L1, judged(5), strict).rung.level, "L2");
	assert.equal(run(L1, [...judged(4), ...judged(1, false), ...judged(100)], strict).rung.level, "L1");
});

test("Unit: an incident moves a task type back one level, and only the incident review lets it move up again", () => {
	const l2 = run(L1, judged(20)).rung;
	const down = run(l2, [{ kind: "incident", class: "money", ref: "inc-2" }]);
	assert.equal(down.rung.level, "L1");
	assert.deepEqual(down.effects, [{ kind: "demoted", from: "L2", to: "L1", incident: "inc-2" }]);
	const l3 = run(l2, [{ kind: "replayed", runs: 50, matched: 50, eval_passed: true }]).rung;
	assert.equal(l3.level, "L3");
	assert.equal(run(l3, [{ kind: "incident", class: "data", ref: "inc-3" }]).rung.level, "L2");
	// Held at L2 after a demotion from L3: the replay does not move it up until the review.
	const heldL2 = run(l3, [{ kind: "incident", class: "data", ref: "inc-3" }]).rung;
	assert.equal(run(heldL2, [{ kind: "replayed", runs: 50, matched: 50, eval_passed: true }]).rung.level, "L2");
	assert.equal(run(heldL2, [{ kind: "incident_reviewed", ref: "inc-3" }, { kind: "replayed", runs: 50, matched: 50, eval_passed: true }]).rung.level, "L3");
});

test("only the review of the incident that holds a task type releases it (probe PL3)", () => {
	const held = run(run(L1, judged(20)).rung, [{ kind: "incident", class: "money", ref: "inc-real" }]).rung;
	assert.equal(held.incident, "inc-real");
	assert.equal(run(held, [{ kind: "incident_reviewed", ref: "inc-unrelated" }, ...judged(20)]).rung.level, "L1");
	assert.equal(run(held, [{ kind: "incident_reviewed", ref: "inc-real" }, ...judged(20)]).rung.level, "L2");
});

test("L3 needs the evaluation set and a replay of the last 50 runs with the same accepted outputs", () => {
	const l2 = run(L1, judged(20)).rung;
	assert.equal(run(l2, [{ kind: "replayed", runs: 49, matched: 49, eval_passed: true }]).rung.level, "L2");
	assert.equal(run(l2, [{ kind: "replayed", runs: 50, matched: 49, eval_passed: true }]).rung.level, "L2");
	assert.equal(run(l2, [{ kind: "replayed", runs: 50, matched: 50, eval_passed: false }]).rung.level, "L2");
	assert.equal(run(L1, [{ kind: "replayed", runs: 50, matched: 50, eval_passed: true }]).rung.level, "L1");
});

test("Unit: a task type that touches money or customer data starts at L1, whatever its history elsewhere", () => {
	assert.equal(initialLevel({ money: true, customer_data: false }, ["L2", "L3"]), "L1");
	assert.equal(initialLevel({ money: false, customer_data: true }, ["L2"]), "L1");
	assert.equal(initialLevel({ money: false, customer_data: false }, ["L3", "L2"]), "L2");
	assert.equal(initialLevel({ money: false, customer_data: false }, []), "L1");
});

test("at L1 every run goes to the reviewer; at L2 about 10% of 1,000 runs are sampled (G-34)", () => {
	let seed = 7;
	const draw = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31), seed % 10_000);
	assert.equal(Array.from({ length: 1000 }, () => sampled("L1", draw(), policy)).filter(Boolean).length, 1000);
	const n = Array.from({ length: 1000 }, () => sampled("L2", draw(), policy)).filter(Boolean).length;
	assert.ok(n >= 70 && n <= 130, `${n} of 1,000 sampled`);
});
