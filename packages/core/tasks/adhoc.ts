// The adhoc rules (docs/spec/14-operating-loop.md#task-types): when the same adhoc work happens three times, control
// proposes a new task type to the improvement backlog. The same work is the same role and skill with the same
// description once case, punctuation, and every word that holds a digit (ids, amounts, dates) are set aside. A hyphen
// joins the word it is in, so "e-mail" is "email"; other punctuation separates words.
import { createHash } from "node:crypto";
import type { TaskType } from "./registry.ts";

export const ADHOC_REPEATS = 3;

export const normalize = (description: string) =>
	description
		.toLowerCase()
		.replace(/\p{Pd}/gu, "")
		.split(/[^\p{L}\p{N}_]+/u)
		.filter(Boolean)
		.map((w) => (/\d/.test(w) ? "#" : w))
		.join(" ");

// The work's key, or null when the description is punctuation alone and so names no work.
export function adhocKey(role: string, skill: string, description: string): string | null {
	const words = normalize(description);
	return words ? createHash("sha256").update(JSON.stringify([role, skill, words])).digest("hex") : null;
}

// Whether the nth time this work happened files to the improvement backlog: the third files the item, and each later
// repeat files again, which adds a signal to the item while it is open.
export const filesImprovement = (nth: number) => nth >= ADHOC_REPEATS;

// adhoc has no evaluation set of its own (G-36). An adhoc run borrows the passing evaluation of a registered task type
// of the same skill that loads what the adhoc run loads: the same tier, so the same binding and its data terms, the same
// sandbox and opening command, every tool adhoc grants, and every data class adhoc's schemas declare. The runner
// recomputes each one's evaluation key with that type's name, content hash and tools (packages/runner/run.ts).
export const borrowable = (adhoc: TaskType, types: Iterable<TaskType>): TaskType[] =>
	[...types].filter(
		(t) =>
			!t.adhoc &&
			t.skill === adhoc.skill &&
			t.tier === adhoc.tier &&
			t.sandbox === adhoc.sandbox &&
			t.opens_with === adhoc.opens_with &&
			adhoc.tools.every((x) => t.tools.includes(x)) &&
			adhoc.touches.data_classes.every((c) => t.touches.data_classes.includes(c)),
	);
