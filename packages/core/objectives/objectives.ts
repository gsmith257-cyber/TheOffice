// Objectives and key results (build plan PR-12d, docs/spec/16-objectives-and-delivery.md#objectives): the lifecycle,
// who sets and approves each level, the key-result rules of G-53, the verdict at the deadline, and the progress the
// venture board shows. Pure: packages/control/delivery applies it, and migration 0025's triggers refuse the same
// changes when a caller skips control.
import type { Lifecycle } from "../lifecycle/lifecycle.ts";

export const OBJECTIVE_STATES = ["draft", "active", "achieved", "missed", "dropped"] as const;
export type ObjectiveState = (typeof OBJECTIVE_STATES)[number];
export type ObjectiveEvent = "propose" | "approve" | "meet" | "miss" | "drop";
export const LEVELS = ["company", "venture", "department"] as const;
export type Level = (typeof LEVELS)[number];
export const DEPARTMENTS = ["research", "finance", "compliance", "platform"] as const;
export type Department = (typeof DEPARTMENTS)[number];

// The objective table of docs/spec/16. `control` is the only actor of meet and miss: nobody marks them by hand.
export const objectiveLifecycle: Lifecycle<ObjectiveState, ObjectiveEvent> = {
	name: "objective",
	states: { draft: { terminal: false }, active: { terminal: false }, achieved: { terminal: true }, missed: { terminal: true }, dropped: { terminal: true } },
	events: ["propose", "approve", "meet", "miss", "drop"],
	rows: [
		{ from: "none", event: "propose", to: "draft", actor: "setter", guard: "one to three key results, each on a registered metric with a numeric target and a deadline" },
		{ from: "draft", event: "approve", to: "active", actor: "approver", guard: "the level above approves" },
		{ from: "active", event: "meet", to: "achieved", actor: "control", guard: "at the deadline, every key result's metric meets its target" },
		{ from: "active", event: "miss", to: "missed", actor: "control", guard: "at the deadline, a key result's metric misses its target" },
		{ from: "active", event: "drop", to: "dropped", actor: "approver", guard: "a decision with a reason" },
	],
};

// The role title that sets an objective at each level, and the titles that approve it: 16's level table. A venture
// objective is approved by its venture's director, or by the CEO while the venture has none.
const LEADS: Record<Department, string> = { research: "research_lead", finance: "controller", compliance: "compliance", platform: "platform_lead" };
export function setterOf(level: Level, department: Department | null): string {
	return level === "company" ? "ceo" : level === "venture" ? "gm" : LEADS[department ?? "research"];
}
export function approverOf(level: Level, hasDirector: boolean): string {
	return level === "company" ? "owner" : level === "venture" && hasDirector ? "director" : "ceo";
}

export type KeyResultInput = { metric: string; baseline: number; target: number; deadline: string };
export type ObjectiveInput = { level: Level; department: Department | null; business: string | null; statement: string; deadline: string; key_results: readonly KeyResultInput[] };
export type Problem = { reason: string; message: string };
const problem = (reason: string, message: string): Problem => ({ reason, message });
const time = (s: unknown) => (typeof s === "string" && /^\d{4}-\d\d-\d\dT/.test(s) ? Date.parse(s) : Number.NaN);

// G-53: an objective has a statement, a deadline after `at` and no later than its parent's, and one to three key
// results. Each names a registered metric, an integer baseline and an integer target that differs from it, and a
// deadline no later than the objective's.
export function checkObjective(x: ObjectiveInput, registered: (metric: string) => boolean, at: string, parentDeadline: string | null): Problem | null {
	if (!LEVELS.includes(x.level)) return problem("bad_level", `no objective level ${x.level}`);
	if ((x.level === "venture") !== (x.business !== null)) return problem("bad_level", "a venture objective, and only one, names its business");
	if ((x.level === "department") !== (x.department !== null && DEPARTMENTS.includes(x.department))) return problem("bad_level", "a department objective, and only one, names a department");
	if (typeof x.statement !== "string" || x.statement.trim().length === 0 || x.statement.length > 500) return problem("bad_statement", "an objective states what it will achieve in 1 to 500 characters");
	const deadline = time(x.deadline);
	if (!(deadline > time(at))) return problem("no_deadline", "an objective has a deadline after now");
	if (parentDeadline !== null && deadline > time(parentDeadline)) return problem("after_parent", "an objective's deadline is no later than its parent's");
	if (!Array.isArray(x.key_results) || x.key_results.length < 1 || x.key_results.length > 3) return problem("key_results", "an objective has one to three key results");
	for (const [i, k] of x.key_results.entries()) {
		if (typeof k.metric !== "string" || !registered(k.metric)) return problem("unregistered_metric", `key result ${i + 1} names no registered metric`);
		if (!Number.isSafeInteger(k.target)) return problem("no_numeric_target", `key result ${i + 1} has no numeric target`);
		if (!Number.isSafeInteger(k.baseline)) return problem("no_baseline", `key result ${i + 1} has no numeric baseline`);
		if (k.target === k.baseline) return problem("no_change", `key result ${i + 1}'s target is its baseline`);
		const due = time(k.deadline);
		if (Number.isNaN(due)) return problem("no_deadline", `key result ${i + 1} has no deadline`);
		if (due > deadline) return problem("after_objective", `key result ${i + 1}'s deadline is after the objective's`);
	}
	return null;
}

// A key result's target lies above or below its baseline, and the metric meets it on that side.
export type KeyResult = { baseline: number; target: number; deadline: string };
export type Reading = { value: number; as_of: string };
export const meets = (k: KeyResult, value: number) => (k.target > k.baseline ? value >= k.target : value <= k.target);

// The verdict at the deadline, from each key result's latest reading at or before its own deadline: achieved when every
// key result meets its target, missed when one does not. A key result whose latest reading is older than the policy's
// maximum data age has no verdict yet: accountability's objective_no_data covers it (14-operating-loop.md).
export function verdict(krs: readonly (KeyResult & { reading: Reading | null })[], maxAgeDays: number): "achieved" | "missed" | "no_data" {
	if (krs.length === 0) return "no_data";
	for (const k of krs) if (!k.reading || time(k.reading.as_of) < time(k.deadline) - maxAgeDays * 86_400_000 || time(k.reading.as_of) > time(k.deadline)) return "no_data";
	return krs.every((k) => meets(k, k.reading!.value)) ? "achieved" : "missed";
}

// Progress toward a target in basis points of the way from the baseline, clamped to 0..10000, and the pace line: the
// share of the time from start to deadline that has passed. Accountability's objective_at_risk (14-operating-loop.md):
// once the grace share of the objective's time has passed (`elapsed`), a key result behind its own pace line by more
// than the tolerance is at risk. Both numbers are the operating policy's `accountability` section.
export function progressBps(k: KeyResult, value: number | null): number {
	if (value === null) return 0;
	return Math.max(0, Math.min(10_000, Math.round(((value - k.baseline) * 10_000) / (k.target - k.baseline))));
}
export function paceBps(start: string, deadline: string, at: string): number {
	const span = time(deadline) - time(start);
	return span <= 0 ? 10_000 : Math.max(0, Math.min(10_000, Math.round(((time(at) - time(start)) * 10_000) / span)));
}
export type AtRiskPolicy = { kr_grace_bps: number; kr_pace_tolerance_bps: number };
export const atRisk = (k: { progress: number; pace: number; elapsed: number }, p: AtRiskPolicy) => k.elapsed >= p.kr_grace_bps && k.pace - k.progress > p.kr_pace_tolerance_bps;
