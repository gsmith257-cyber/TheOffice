// G-36's committed replay result (docs/spec/15-gates.md, lead decision L88 D13). The runtime gate is the authority: the
// runner refuses a key with no passing replay, shadow and canary records (packages/runner/run.ts). This file is the
// repository's side of it, which CI's `tools/check-replay.ts --pr` reads: a replay result committed at
// `evaluations/<task type>/<content sha256>.json`, keyed by the content hash the registry computes when it loads, and
// holding the hash of each role file the evaluation key reads. The format is in task-types/README.md.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EvalCase, Registry, TaskType } from "../../core/tasks/registry.ts";
import type { Evaluation } from "../../runner/eval.ts";

export type ReplayResult = {
	task_type: string;
	// TaskType.sha256, as loadTaskTypes computes it: never computed here.
	task_type_sha256: string;
	stage: "replay";
	passed: boolean;
	// The number of cases the replay ran: each of the evaluation set's that a session can replay.
	cases: number;
	recorded_at: string;
	// Each evaluation key a replay of this content passed under, one per binding it ran on (runner/run.ts evaluationKey).
	// control records a passing replay for each (evaluations.ts).
	evaluation_keys: string[];
	// Each role file by its path in the repository, with the SHA-256 of its text when the replay ran.
	roles: Record<string, string>;
};

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
// The role files a task type's evaluation key reads (runner/run.ts evaluationKey): its skill, roles/COMMON.md and, for a
// sandboxed type, roles/SANDBOX.md.
export const roleFiles = (t: Pick<TaskType, "skill" | "sandbox">): string[] => [`roles/${t.skill}/SKILL.md`, "roles/COMMON.md", ...(t.sandbox ? ["roles/SANDBOX.md"] : [])];
// The files the task type's content hash covers, by their path in the repository: its own file, which holds both
// schemas, its playbook and its evaluation set.
export const typeFiles = (t: TaskType): string[] => [`task-types/${t.name.replace(".", "/")}.json`, `task-types/${t.playbook.file}`, `task-types/${t.eval_set.file}`];
export const resultPath = (t: Pick<TaskType, "name" | "sha256">): string => `evaluations/${t.name}/${t.sha256}.json`;
const roleHashes = (repo: string, t: TaskType) => Object.fromEntries(roleFiles(t).map((f) => [f, sha256(readFileSync(join(repo, f), "utf8"))]));

// The cases of a type's evaluation set that a session can replay: those that state its world and the result it must have.
export const replayable = (t: Pick<TaskType, "eval_set">): EvalCase[] => t.eval_set.cases.filter((c) => c.replay !== null);

// The replay command's way to commit a result (packages/runner/replay.ts), for a task type from the registry loaded at
// `repo`. It writes the file and returns its path in the repository. A result of the same content that still holds keeps
// its keys, so a replay on another binding adds to it.
export function writeReplayResult(repo: string, t: TaskType, e: Pick<Evaluation, "key" | "stage" | "passed"> & { cases: readonly unknown[] }, at: Date): string {
	if (e.stage !== "replay") throw new Error(`only a replay result is committed, not a ${e.stage} result`);
	const path = resultPath(t);
	const had = noReplay(repo, t) === null ? (JSON.parse(readFileSync(join(repo, path), "utf8")) as ReplayResult).evaluation_keys : [];
	const r: ReplayResult = { task_type: t.name, task_type_sha256: t.sha256, stage: "replay", passed: e.passed, cases: e.cases.length, recorded_at: at.toISOString(), evaluation_keys: [...new Set([...had, e.key])].sort(), roles: roleHashes(repo, t) };
	mkdirSync(dirname(join(repo, path)), { recursive: true });
	writeFileSync(join(repo, path), `${JSON.stringify(r, null, "\t")}\n`);
	return path;
}

// The task types whose hashed files are among `changed`, a list of paths in the repository.
export const changedTypes = (registry: Registry, changed: readonly string[]): TaskType[] => {
	const touched = new Set(changed);
	return [...registry.types.values()].filter((t) => [...typeFiles(t), ...roleFiles(t)].some((f) => touched.has(f)));
};

// Why the task type has no committed passing replay result for its files as they are at `repo`, or null when it has one.
export function noReplay(repo: string, t: TaskType): string | null {
	const path = resultPath(t);
	if (!existsSync(join(repo, path))) return `${t.name}: no replay result ${path} for its new content hash`;
	let r: Partial<ReplayResult>;
	try {
		r = JSON.parse(readFileSync(join(repo, path), "utf8"));
	} catch {
		return `${t.name}: ${path} is not JSON`;
	}
	if (r.task_type !== t.name || r.task_type_sha256 !== t.sha256) return `${t.name}: ${path} is the result of ${String(r.task_type)} at ${String(r.task_type_sha256)}`;
	if (r.stage !== "replay" || r.passed !== true) return `${t.name}: ${path} is not a passing replay`;
	const cases = replayable(t).length;
	if (!cases || r.cases !== cases) return `${t.name}: ${path} ran ${String(r.cases)} cases, and its evaluation set holds ${cases} a session can replay`;
	if (!Array.isArray(r.evaluation_keys) || !r.evaluation_keys.length || !r.evaluation_keys.every((k) => typeof k === "string" && /^[0-9a-f]{64}$/.test(k))) return `${t.name}: ${path} names no evaluation key`;
	if (typeof r.recorded_at !== "string" || Number.isNaN(Date.parse(r.recorded_at))) return `${t.name}: ${path} has no recorded time`;
	const now = roleHashes(repo, t);
	const stale = Object.keys(now).filter((f) => r.roles?.[f] !== now[f]);
	return stale.length ? `${t.name}: ${path} was recorded with another ${stale.join(" and ")}` : null;
}
