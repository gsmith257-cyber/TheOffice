// G-36's CI check (docs/spec/15-gates.md, lead decision L88 D13). A pull request that changes a task type's hashed
// files, its own file with both schemas, its playbook, its evaluation set, its skill's SKILL.md, roles/COMMON.md or, for a
// sandboxed type, roles/SANDBOX.md, needs a committed passing replay result for the task type's new content hash
// (packages/control/tasks/replay.ts). It reads the repository variable REPLAY_GATE: only `on` fails the PR. Until the
// operator sets it, the check prints what would fail and exits 0. It runs git on the local checkout only.
//   node tools/check-replay.ts --pr         the diff from BASE_SHA to HEAD_SHA, or to the working tree without HEAD_SHA
//   node tools/check-replay.ts --self-test  plant defects in a temporary repository and fail unless each is caught, with
//                                           REPLAY_GATE on and off
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTaskTypes } from "../packages/control/tasks/load.ts";
import { changedTypes, noReplay, replayable, roleFiles, writeReplayResult } from "../packages/control/tasks/replay.ts";

const self = fileURLToPath(import.meta.url);
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).split("\n").filter(Boolean);
const registryAt = (repo: string) => loadTaskTypes(join(repo, "task-types"), join(repo, "roles"));

function changedFiles(repo: string): string[] {
	const base = process.env.BASE_SHA;
	if (!base) throw new Error("BASE_SHA is not set");
	const head = process.env.HEAD_SHA;
	if (head) return git(repo, "diff", "--name-only", "--no-renames", `${base}...${head}`);
	return [...git(repo, "diff", "--name-only", "--no-renames", base), ...git(repo, "ls-files", "--others", "--exclude-standard")];
}

// One line for each changed task type with no committed passing replay result for its files as they are at `repo`.
export function check(repo: string, changed: readonly string[]): string[] {
	return changedTypes(registryAt(repo), changed)
		.map((t) => noReplay(repo, t))
		.filter((x): x is string => x !== null);
}

function pr(): number {
	const on = process.env.REPLAY_GATE === "on";
	let failures: string[];
	try {
		const repo = git(process.cwd(), "rev-parse", "--show-toplevel")[0]!;
		failures = check(repo, changedFiles(repo));
	} catch (e) {
		failures = [(e as Error).message];
	}
	for (const f of failures) console.log(`${on ? "FAIL" : "would fail:"} ${f}`);
	if (!failures.length) console.log("ok: every task type this PR changes has a committed passing replay result for its new content hash");
	else if (!on) console.log(`ok: REPLAY_GATE is not on, so the ${failures.length} above do not fail this PR (L88 D13)`);
	return on && failures.length ? 1 : 0;
}

function selfTest(): string[] {
	const failures: string[] = [];
	const repo = fileURLToPath(new URL("..", import.meta.url));
	const dir = mkdtempSync(join(tmpdir(), "check-replay-self-test-"));
	const g = (...args: string[]) => git(dir, "-c", "user.name=self-test", "-c", "user.email=self-test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args);
	try {
		for (const d of ["task-types", "roles"]) cpSync(join(repo, d), join(dir, d), { recursive: true });
		g("init", "-q");
		g("add", "-A");
		g("commit", "-q", "-m", "base");
		const base = g("rev-parse", "HEAD")[0]!;
		const t = [...registryAt(dir).types.values()][0]!;
		const kin = [...registryAt(dir).types.values()].filter((x) => x.skill === t.skill).map((x) => x.name);
		const all = [...registryAt(dir).types.keys()];
		const replay = (passed: boolean, names = [t.name]) => {
			for (const x of registryAt(dir).types.values()) if (names.includes(x.name)) writeReplayResult(dir, x, { key: "0".repeat(64), stage: "replay", passed, cases: replayable(x) }, new Date());
		};
		// Each case starts from the base commit, makes its change, and runs this tool as CI does, in both modes.
		const scenario = (name: string, change: () => void, failing: readonly string[]) => {
			g("reset", "-q", "--hard", base);
			g("clean", "-q", "-f", "-d", "-x");
			change();
			for (const gate of ["on", undefined, "off"]) {
				const env: NodeJS.ProcessEnv = { ...process.env, BASE_SHA: base };
				delete env.HEAD_SHA;
				delete env.REPLAY_GATE;
				if (gate) env.REPLAY_GATE = gate;
				const r = spawnSync(process.execPath, [self, "--pr"], { cwd: dir, encoding: "utf8", env });
				const lines = r.stdout.split("\n").filter((l) => l.startsWith("FAIL") || l.startsWith("would fail:"));
				const named = (n: string) => lines.some((l) => l.includes(` ${n}: `));
				const code = gate === "on" && failing.length ? 1 : 0;
				if (r.status !== code) failures.push(`${name}, REPLAY_GATE=${gate}: exit ${r.status}, want ${code}\n${r.stdout}${r.stderr}`);
				else if (lines.length !== failing.length || !failing.every(named)) failures.push(`${name}, REPLAY_GATE=${gate}: want ${JSON.stringify(failing)}, got ${JSON.stringify(lines)}`);
				else if (failing.length && !lines.every((l) => l.startsWith(gate === "on" ? "FAIL " : "would fail: "))) failures.push(`${name}, REPLAY_GATE=${gate}: ${JSON.stringify(lines)}`);
			}
		};
		const edit = (path: string) => appendFileSync(join(dir, path), "\nOne more line.\n");
		scenario("an unchanged tree", () => {}, []);
		scenario("a changed playbook with no result", () => edit(`task-types/${t.playbook.file}`), [t.name]);
		scenario("a changed playbook with a passing result for its new hash", () => {
			edit(`task-types/${t.playbook.file}`);
			replay(true);
		}, []);
		scenario("a changed playbook with a result for the old hash", () => {
			replay(true);
			edit(`task-types/${t.playbook.file}`);
		}, [t.name]);
		scenario("a changed playbook with a failed result", () => {
			edit(`task-types/${t.playbook.file}`);
			replay(false);
		}, [t.name]);
		scenario(`a changed ${roleFiles(t)[0]} with results from before it`, () => {
			replay(true, kin);
			edit(roleFiles(t)[0]!);
		}, kin);
		scenario("a changed roles/COMMON.md with no results", () => edit("roles/COMMON.md"), all);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return failures;
}

const mode = process.argv[2];
if (mode === "--pr") process.exit(pr());
const failures = mode === "--self-test" ? selfTest() : [`unknown flag ${String(mode)}: use --pr or --self-test`];
for (const f of failures) console.log(`FAIL ${f}`);
if (!failures.length) console.log("ok: check-replay self-test caught every planted defect, with REPLAY_GATE on and off");
process.exit(failures.length ? 1 : 0);
