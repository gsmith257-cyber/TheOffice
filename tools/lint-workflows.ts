// Gate G-89: a stranger's pull request runs with no right of the owner's, and no workflow can hand it one.
//   node tools/lint-workflows.ts              check every file in .github/workflows
//   node tools/lint-workflows.ts --self-test  plant defects in the real workflows and fail unless each is caught
// It reads lines, not YAML, so it refuses any layout it cannot read, such as `on: [push]` or a folded `run:`.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../.github/workflows", import.meta.url));
// pull_request gives a fork's run a read-only token and no secret. pull_request_target, workflow_run and the comment
// events run with the repository's own rights on text a stranger wrote, so none is here.
const TRIGGERS = ["pull_request", "push", "schedule", "workflow_dispatch"];
const RUNNERS = ["ubuntu-24.04"];
// More than reading the code, only in a workflow that no pull request starts.
const MORE: Record<string, string[]> = { "deploy.yml": ["actions: read", "id-token: write"], "nightly.yml": ["actions: read", "issues: write"] };
// What a script may take straight from an expression. A title, a body, a branch name or an input is text a person
// typed, so a script reads it from an environment variable, where the shell does not run it.
const IN_SCRIPT = /^(matrix\.\w+|github\.event_name [!=]= '\w+' && '[\w-]*' \|\| '[\w-]*')$/;

const indent = (line: string) => line.length - line.trimStart().length;

export function lint(file: string, text: string): string[] {
	const failures: string[] = [];
	const lines = text.split("\n");
	const fail = (at: number, why: string) => failures.push(`${file}:${at + 1}: ${why}`);
	const isCode = (l: string) => l.trim() !== "" && !l.trim().startsWith("#");
	// The lines under the key at `at`, up to the next line no deeper than it, comments and blank lines left out.
	const under = (at: number) => {
		const out: number[] = [];
		for (let i = at + 1; i < lines.length; i++) {
			if (!isCode(lines[i]!)) continue;
			if (indent(lines[i]!) <= indent(lines[at]!)) break;
			out.push(i);
		}
		return out;
	};
	const key = (name: string) => lines.findIndex((l) => l === `${name}:`);

	const on = key("on");
	const triggers = on < 0 ? [] : under(on).filter((i) => indent(lines[i]!) === 2);
	if (!triggers.length) fail(Math.max(on, 0), "needs an `on:` block with one trigger a line");
	for (const i of triggers) {
		const name = lines[i]!.trim().split(":")[0]!;
		if (!TRIGGERS.includes(name)) fail(i, `trigger ${name} is not one of ${TRIGGERS.join(", ")}`);
	}

	if (MORE[file]) for (const i of triggers) if (lines[i]!.trim().startsWith("pull_request")) fail(i, "this workflow holds more than read rights, so no pull request may start it");

	if (key("permissions") < 0) fail(0, "needs a top-level `permissions:` block, or its token gets the repository's default rights");
	lines.forEach((l, i) => {
		if (!isCode(l)) return;
		const t = l.trim();
		if (/^permissions:/.test(t)) {
			if (t !== "permissions:") fail(i, "list each permission on its own line");
			for (const p of under(i).filter((p) => !["contents: read", ...(MORE[file] ?? [])].includes(lines[p]!.trim()))) fail(p, `permission ${lines[p]!.trim()} is not allowed here`);
		}
		if (/\bsecrets\b/.test(t)) fail(i, "a workflow reads no secret: sign in with OpenID Connect");
		const uses = /^(?:- )?uses:\s*(.*)$/.exec(t)?.[1];
		if (uses !== undefined) {
			if (!/^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d[\w.]*$/.test(uses)) fail(i, `${uses} is not pinned to a full commit with its version in a comment`);
			if (uses.startsWith("actions/checkout@")) {
				const step = t.startsWith("- ") ? i : lines.findLastIndex((x, j) => j < i && x.trim().startsWith("- ") && indent(x) === indent(l) - 2);
				if (!under(step).some((j) => lines[j]!.trim() === "persist-credentials: false")) fail(i, "a checkout needs `persist-credentials: false`, or the token stays in .git/config for later steps to read");
			}
		}
		const runsOn = /^runs-on:\s*(.*)$/.exec(t)?.[1];
		if (runsOn !== undefined && !RUNNERS.includes(runsOn)) fail(i, `runs-on ${runsOn} is not one of ${RUNNERS.join(", ")}: a stranger's code never runs on a machine of the owner's or on a paid runner`);
		const run = /^(?:- )?run:\s*(.*)$/.exec(t)?.[1];
		if (run !== undefined) {
			if (/^[>&*]|^\|./.test(run)) fail(i, "write a script as one line or as a `|` block");
			for (const j of run === "|" ? scriptLines(i) : [i])
				for (const m of lines[j]!.matchAll(/\$\{\{\s*(.*?)\s*\}\}/g)) if (!IN_SCRIPT.test(m[1]!)) fail(j, `\${{ ${m[1]} }} inside a script runs as shell: pass it through env`);
		}
	});
	// A `|` block, its comment lines included: an expression in a shell comment is still replaced, newlines and all.
	function scriptLines(at: number): number[] {
		const depth = indent(lines[at]!) + (lines[at]!.trim().startsWith("- ") ? 2 : 0);
		const out: number[] = [];
		for (let i = at + 1; i < lines.length && (lines[i]!.trim() === "" || indent(lines[i]!) > depth); i++) out.push(i);
		return out;
	}

	const jobs = key("jobs");
	for (const i of jobs < 0 ? [] : under(jobs).filter((i) => indent(lines[i]!) === 2))
		for (const need of ["runs-on:", "timeout-minutes:"]) if (!under(i).some((j) => indent(lines[j]!) === 4 && lines[j]!.trim().startsWith(need))) fail(i, `job ${lines[i]!.trim()} has no ${need}`);
	return failures;
}

const workflows = () => readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, readFileSync(join(DIR, f), "utf8")] as const);

function selfTest(): string[] {
	const failures: string[] = [];
	const real = new Map(workflows());
	const plant = (name: string, file: string, from: string, to: string, want: RegExp) => {
		const text = real.get(file) ?? "";
		if (!text.includes(from)) return void failures.push(`self-test: "${name}": ${file} no longer holds ${JSON.stringify(from)}`);
		const got = lint(file, text.replace(from, () => to));
		if (!got.some((g) => want.test(g))) failures.push(`self-test: "${name}" was not caught: ${JSON.stringify(got)}`);
	};
	plant("a pull request runs with the owner's rights", "ci.yml", "  pull_request:\n", "  pull_request_target:\n", /trigger pull_request_target/);
	plant("a comment starts a run", "ci.yml", "  workflow_dispatch:\n", "  issue_comment:\n", /trigger issue_comment/);
	plant("triggers on one line", "images.yml", "on:\n", "on: [pull_request_target]\nx:\n", /needs an `on:` block/);
	plant("no permissions", "ci.yml", "permissions:\n  contents: read\n", "", /top-level `permissions:`/);
	plant("write-all", "ci.yml", "permissions:\n", "permissions: write-all\n", /own line/);
	plant("a pull request's run may push", "ci.yml", "  contents: read\n", "  contents: write\n", /permission contents: write/);
	plant("a pull request starts the deploy", "deploy.yml", "  workflow_dispatch:\n", "  workflow_dispatch:\n  pull_request:\n", /no pull request may start it/);
	plant("a job raises its own rights", "pr-body.yml", "    timeout-minutes: 5\n", "    timeout-minutes: 5\n    permissions:\n      pull-requests: write\n", /permission pull-requests: write/);
	plant("a secret", "ci.yml", "  NODE_VERSION: 22.23.5\n", "  NODE_VERSION: 22.23.5\n  KEY: ${{ secrets.KEY }}\n", /reads no secret/);
	plant("an action by tag", "ci.yml", "actions/setup-java@d1374f8ac74474200d16ef8ecee22c7ae7a51880 # v6.3.0", "actions/setup-java@v6", /not pinned/);
	plant("a checkout keeps the token", "nightly.yml", "        with:\n          persist-credentials: false\n", "", /persist-credentials/);
	plant("a named checkout keeps the token", "ci.yml", "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with:\n          persist-credentials: false\n", "      - name: x\n        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n", /persist-credentials/);
	plant("a self-hosted runner", "images.yml", "runs-on: ubuntu-24.04", "runs-on: self-hosted", /runs-on self-hosted/);
	plant("a branch name in a script", "ci.yml", "node tools/check-links.ts", "echo ${{ github.head_ref }}", /github\.head_ref/);
	plant("a title in a script's comment", "images.yml", "          node images/images.ts lint\n", "          node images/images.ts lint\n          # ${{ github.event.pull_request.title }}\n", /pull_request\.title/);
	plant("a job with no time limit", "ci.yml", "    timeout-minutes: 5\n", "", /has no timeout-minutes/);
	return failures;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const mode = process.argv[2];
	const files = workflows();
	const failures = mode === "--self-test" ? selfTest() : mode ? [`unknown flag ${mode}`] : files.flatMap(([f, text]) => lint(f, text));
	for (const f of failures) console.log(`FAIL ${f}`);
	if (!failures.length) console.log(mode ? "ok: lint-workflows self-test caught every planted defect" : `ok: ${files.length} workflows run a stranger's pull request with read-only rights and no secret`);
	process.exit(failures.length ? 1 : 0);
}
