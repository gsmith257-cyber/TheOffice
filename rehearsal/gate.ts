// The deploy gate (lead decision L5; docs/spec/14-operating-loop.md#nightly-rehearsal: a failed rehearsal blocks
// deploys until it passes again). A control-plane deploy passes only when the latest completed nightly run on main
// succeeded and tested exactly the commit being deployed. There is no override: the way past a red night is a green
// one, the next scheduled night or a rerun of the red one. It fails closed: an API error, an answer it cannot read, no
// completed night, a red night or a night on another commit all refuse.
// The deploy step reads the runs with its own token through `gh`, so this file never handles a credential:
//   gh api "repos/$GITHUB_REPOSITORY/actions/workflows/nightly.yml/runs?branch=main&exclude_pull_requests=true&per_page=20" \
//     | node rehearsal/gate.ts --commit "$GITHUB_SHA"
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const RUNS_PATH = "actions/workflows/nightly.yml/runs?branch=main&exclude_pull_requests=true&per_page=20";
// A night is a run of the daily schedule, which nightly.yml's run-name titles NIGHT_TITLE. The weekly suites' runs,
// scheduled or dispatched, carry another title and run no night, so they never count.
export const NIGHT_TITLE = "Nightly rehearsal";

export type Decision = { pass: boolean; reason: string; run: number | null };
type Run = { id: number; head_sha: string; head_branch: string; event: string; status: string; conclusion: string | null; display_title?: string };

const isRun = (r: unknown): r is Run => {
	const x = r as Run;
	return !!x && typeof x.id === "number" && typeof x.head_sha === "string" && typeof x.head_branch === "string" && typeof x.event === "string" && typeof x.status === "string";
};

export function decide(answer: string, commit: string): Decision {
	const refuse = (reason: string, run: number | null = null): Decision => ({ pass: false, reason, run });
	if (!/^[0-9a-f]{40}$/.test(commit)) return refuse(`--commit must be a full 40-character commit id, not ${JSON.stringify(commit)}`);
	let body: unknown;
	try {
		body = JSON.parse(answer);
	} catch {
		return refuse(`the Actions API answer is not JSON: ${JSON.stringify(answer.slice(0, 200))}`);
	}
	const runs = (body as { workflow_runs?: unknown }).workflow_runs;
	if (!Array.isArray(runs) || !runs.every(isRun)) return refuse(`the Actions API answered without a list of runs: ${JSON.stringify(body).slice(0, 200)}`);
	const night = runs.find((r) => r.head_branch === "main" && r.event === "schedule" && r.display_title === NIGHT_TITLE && r.status === "completed");
	if (!night) return refuse("no completed nightly rehearsal on main");
	if (night.conclusion !== "success") return refuse(`the latest completed night, run ${night.id}, ended ${night.conclusion ?? "with no conclusion"}`, night.id);
	if (night.head_sha !== commit) return refuse(`the latest green night, run ${night.id}, tested ${night.head_sha}, not ${commit}`, night.id);
	return { pass: true, reason: `night ${night.id} passed on ${commit}`, run: night.id };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({ options: { commit: { type: "string" } } });
	let answer = "";
	try {
		answer = readFileSync(0, "utf8");
	} catch {}
	const d = decide(answer, values.commit ?? "");
	console.log(`${d.pass ? "pass" : "refused"}: ${d.reason}`);
	process.exitCode = d.pass ? 0 : 1;
}
