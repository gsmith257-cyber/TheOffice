// The deploy gate on recorded Actions API answers (the list-workflow-runs shape): it passes only for a green night that
// tested exactly the commit, and refuses everything else, an API error included.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decide } from "./gate.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const run = (id: number, head_sha: string, o: Partial<{ status: string; conclusion: string | null; event: string; head_branch: string; display_title: string }> = {}) => ({
	id,
	name: "nightly",
	display_title: "Nightly rehearsal",
	head_branch: "main",
	head_sha,
	event: "schedule",
	status: "completed",
	conclusion: "success",
	html_url: `https://github.com/o/r/actions/runs/${id}`,
	...o,
});
const answer = (...runs: object[]) => JSON.stringify({ total_count: runs.length, workflow_runs: runs });

test("a green night on exactly the commit passes, and every other answer refuses", () => {
	assert.deepEqual(decide(answer(run(3, A), run(2, B)), A), { pass: true, reason: `night 3 passed on ${A}`, run: 3 });
	const cases: [string, string, string, RegExp][] = [
		["the weekly suites' scheduled run on the commit", answer(run(4, A, { display_title: "Mutation suites" })), A, /no completed nightly rehearsal on main/],
		["the suites' dispatched run on the commit", answer(run(4, A, { event: "workflow_dispatch", display_title: "Mutation suites" })), A, /no completed nightly rehearsal on main/],
		["green on another commit", answer(run(3, B), run(2, A)), A, /run 3, tested b+, not a+/],
		["red", answer(run(3, A, { conclusion: "failure" }), run(2, A)), A, /run 3, ended failure/],
		["cancelled", answer(run(3, A, { conclusion: "cancelled" })), A, /ended cancelled/],
		["none", answer(), A, /no completed nightly rehearsal on main/],
		["only a run in progress", answer(run(4, A, { status: "in_progress", conclusion: null })), A, /no completed nightly/],
		["in progress on the commit, green before it on another", answer(run(4, A, { status: "in_progress", conclusion: null }), run(3, B)), A, /run 3, tested b+/],
		["a pull request's run", answer(run(5, A, { event: "pull_request", head_branch: "w/pr17" })), A, /no completed nightly/],
		["a branch's dispatched run", answer(run(5, A, { event: "workflow_dispatch", head_branch: "w/pr17" })), A, /no completed nightly/],
		["a night titled and scheduled on a branch", answer(run(5, A, { head_branch: "w/pr17" })), A, /no completed nightly/],
		["an API error", JSON.stringify({ message: "Bad credentials", documentation_url: "https://docs.github.com/rest", status: "401" }), A, /without a list of runs/],
		["a rate limit page", "<html>rate limited</html>", A, /not JSON/],
		["no answer", "", A, /not JSON/],
		["a run missing its fields", answer({ id: 3, conclusion: "success" }), A, /without a list of runs/],
		["a short commit", answer(run(3, A)), "aaaaaaa", /full 40-character commit/],
	];
	for (const [name, body, commit, why] of cases) {
		const d = decide(body, commit);
		assert.equal(d.pass, false, name);
		assert.match(d.reason, why, name);
	}
});

test("the command exits 0 only on a pass, reading the runs from its input", () => {
	const gate = fileURLToPath(new URL("./gate.ts", import.meta.url));
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	const exec = (input: string, commit: string) => spawnSync(process.execPath, [gate, "--commit", commit], { input, encoding: "utf8", env });
	const ok = exec(answer(run(3, A)), A);
	assert.equal(ok.status, 0, ok.stderr);
	assert.match(ok.stdout, /^pass: night 3/);
	const red = exec(answer(run(3, A, { conclusion: "failure" })), A);
	assert.equal(red.status, 1);
	assert.match(red.stdout, /^refused: /);
	assert.equal(exec("", A).status, 1, "no input refuses");
});
