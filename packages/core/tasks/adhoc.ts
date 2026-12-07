// The adhoc rules (docs/spec/14-operating-loop.md#task-types): when the same adhoc work happens three times, control
// proposes a new task type to the improvement backlog. The same work is the same role and skill with the same
// description once case, punctuation, and every word that holds a digit (ids, amounts, dates) are set aside.
import { createHash } from "node:crypto";

export const ADHOC_REPEATS = 3;

export const normalize = (description: string) =>
	description
		.toLowerCase()
		.split(/[^\p{L}\p{N}_]+/u)
		.filter(Boolean)
		.map((w) => (/\d/.test(w) ? "#" : w))
		.join(" ");

export const adhocKey = (role: string, skill: string, description: string) => createHash("sha256").update(JSON.stringify([role, skill, normalize(description)])).digest("hex");

// Whether the nth time this work happened files the improvement item. Only the third does, so a fourth adds none.
export const filesImprovement = (nth: number) => nth === ADHOC_REPEATS;
