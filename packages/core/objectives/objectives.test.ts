import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkLifecycle } from "../lifecycle/lifecycle.ts";
import { approverOf, atRisk, checkObjective, type ObjectiveInput, objectiveLifecycle, paceBps, progressBps, setterOf, verdict } from "./objectives.ts";

const spec = readFileSync(new URL("../../../docs/spec/16-objectives-and-delivery.md", import.meta.url), "utf8");

test("the objective lifecycle is the objective table of docs/spec/16, and it checks", () => {
	const section = spec.split("## Objectives")[1]?.split("\n## ")[0] ?? "";
	const table = [...section.matchAll(/^\| `?(\w+)`? \| [^|]+ \| `(\w+)` \|$/gm)].map((m) => `${m[1]} -> ${m[2]}`);
	assert.deepEqual(objectiveLifecycle.rows.map((r) => `${r.from} -> ${r.to}`), table);
	assert.deepEqual(checkLifecycle(objectiveLifecycle), []);
});

test("each level's setter and approver are the level table's", () => {
	assert.deepEqual([setterOf("company", null), approverOf("company", true)], ["ceo", "owner"]);
	assert.deepEqual([setterOf("venture", null), approverOf("venture", true), approverOf("venture", false)], ["gm", "director", "ceo"]);
	assert.deepEqual((["research", "finance", "compliance", "platform"] as const).map((d) => setterOf("department", d)), ["research_lead", "controller", "compliance", "platform_lead"]);
	assert.equal(approverOf("department", true), "ceo");
});

const at = "2026-12-01T00:00:00.000Z";
const good: ObjectiveInput = {
	level: "venture", department: null, business: "biz_x", statement: "Reach 40 paying customers", deadline: "2026-12-31T00:00:00.000Z",
	key_results: [{ metric: "paying_customers", baseline: 12, target: 40, deadline: "2026-12-31T00:00:00.000Z" }],
};
const registered = (m: string) => m === "paying_customers" || m === "refund_rate_bps";
const reason = (x: Partial<ObjectiveInput>, kr: Record<string, unknown> = {}, parent: string | null = null) =>
	checkObjective({ ...good, ...x, key_results: x.key_results ?? [{ ...good.key_results[0]!, ...kr }] }, registered, at, parent)?.reason ?? null;

test("G-53: a key result without a registered metric, a numeric target or a deadline is refused", () => {
	assert.equal(reason({}), null);
	assert.equal(reason({}, { metric: "vibes" }), "unregistered_metric");
	assert.equal(reason({}, { metric: undefined }), "unregistered_metric");
	assert.equal(reason({}, { target: undefined }), "no_numeric_target");
	assert.equal(reason({}, { target: "40" }), "no_numeric_target");
	assert.equal(reason({}, { target: 40.5 }), "no_numeric_target");
	assert.equal(reason({}, { deadline: undefined }), "no_deadline");
	assert.equal(reason({}, { deadline: "next month" }), "no_deadline");
	assert.equal(reason({}, { baseline: 40 }), "no_change");
	assert.equal(reason({}, { deadline: "2027-01-02T00:00:00.000Z" }), "after_objective");
	assert.equal(reason({ key_results: [] }), "key_results");
	assert.equal(reason({ key_results: Array(4).fill(good.key_results[0]) }), "key_results");
});

test("G-53: an objective's deadline is no later than its parent's, and the level names its scope", () => {
	assert.equal(reason({}, {}, "2026-12-31T00:00:00.000Z"), null);
	assert.equal(reason({}, {}, "2026-12-30T00:00:00.000Z"), "after_parent");
	assert.equal(reason({ deadline: "2026-11-30T00:00:00.000Z" }), "no_deadline");
	assert.equal(reason({ business: null }), "bad_level");
	assert.equal(reason({ level: "department", business: null, department: null }), "bad_level");
	assert.equal(reason({ level: "department", business: null, department: "finance" }), null);
	assert.equal(reason({ statement: "" }), "bad_statement");
});

test("G-53: an objective cannot be marked achieved by hand: only control meets or misses it, from the metric at the deadline", () => {
	for (const r of objectiveLifecycle.rows) assert.equal(r.event === "meet" || r.event === "miss", r.actor === "control", `${r.from} ${r.event}`);
	const kr = { baseline: 12, target: 40, deadline: "2026-12-31T00:00:00.000Z" };
	const read = (value: number, as_of = "2026-12-30T00:00:00.000Z") => ({ value, as_of });
	assert.equal(verdict([{ ...kr, reading: read(41) }], 7), "achieved");
	assert.equal(verdict([{ ...kr, reading: read(40) }], 7), "achieved");
	assert.equal(verdict([{ ...kr, reading: read(39) }], 7), "missed");
	assert.equal(verdict([{ ...kr, reading: read(41) }, { baseline: 300, target: 100, deadline: kr.deadline, reading: read(120) }], 7), "missed");
	assert.equal(verdict([{ ...kr, reading: read(41) }, { baseline: 300, target: 100, deadline: kr.deadline, reading: read(90) }], 7), "achieved");
	// No reading, or one older than the policy's data age, decides nothing.
	assert.equal(verdict([{ ...kr, reading: null }], 7), "no_data");
	assert.equal(verdict([{ ...kr, reading: read(41, "2026-12-20T00:00:00.000Z") }], 7), "no_data");
	assert.equal(verdict([], 7), "no_data");
});

test("progress runs from the baseline to the target, and a key result behind its pace line is at risk", () => {
	const kr = { baseline: 12, target: 40, deadline: "2026-12-31T00:00:00.000Z" };
	assert.deepEqual([progressBps(kr, null), progressBps(kr, 12), progressBps(kr, 26), progressBps(kr, 50), progressBps(kr, 0)], [0, 0, 5000, 10000, 0]);
	assert.equal(progressBps({ baseline: 300, target: 100, deadline: kr.deadline }, 200), 5000);
	assert.equal(paceBps("2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z", "2026-12-16T00:00:00.000Z"), 5000);
	assert.equal(paceBps("2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z", "2027-01-16T00:00:00.000Z"), 10000);
	const p = { kr_grace_bps: 2500, kr_pace_tolerance_bps: 1500 };
	const risk = (progress: number, pace: number, elapsed = pace) => atRisk({ progress, pace, elapsed }, p);
	assert.deepEqual([risk(3000, 5000), risk(4000, 5000), risk(3500, 5000)], [true, false, false]);
	// Within the grace share of the objective's time nothing is at risk, however far behind.
	assert.deepEqual([risk(0, 2499), risk(0, 2500)], [false, true]);
	// The grace counts on the objective's time, not the key result's: one due before its objective ends is not at risk
	// while less than a quarter of the objective's time has passed, though its own pace line is at 75%.
	assert.deepEqual([risk(0, 7500, 1500), risk(0, 7500, 2500)], [false, true]);
});
