// The deploy gate on recorded Actions API answers (the list-workflow-runs shape): it passes only for a green night that
// tested exactly the commit, and refuses everything else, an API error included.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { graph, IMPORTED_FOREIGN, lint, MAINS, problemsOf } from "../images/images.ts";
import { decide, RUNS_PATH } from "./gate.ts";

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

// The workflows that hold the gate and the red-night notice, read line by line in the layout they are written in. These
// checks do not prove a file is valid YAML, and an invalid workflow file runs none of its jobs, so load a changed
// workflow with a YAML parser before it lands.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const workflow = (name: string) => readFileSync(join(ROOT, ".github", "workflows", name), "utf8");
const indent = (l: string) => l.length - l.trimStart().length;

// The lines under `key:` at `at` spaces, up to the next line indented as little, comments dropped.
function under(lines: readonly string[], key: string, at: number): string[] {
	const start = lines.findIndex((l) => l === `${" ".repeat(at)}${key}:`);
	if (start < 0) return [];
	const out: string[] = [];
	for (const l of lines.slice(start + 1).filter((l) => !l.trimStart().startsWith("#"))) {
		if (l.trim() && indent(l) <= at) break;
		out.push(l);
	}
	return out;
}
const entries = (lines: readonly string[]) => lines.filter((l) => l.trim()).map((l) => l.trim());
// A job's steps, each as its lines, from `steps:` at four spaces.
function steps(job: readonly string[]): string[][] {
	const out: string[][] = [];
	for (const l of under(job, "steps", 4)) {
		if (/^ {6}- /.test(l)) out.push([]);
		if (l.trim()) out.at(-1)?.push(l);
	}
	return out;
}
// A step's `run:` script, its block dedented, or null when it runs none.
function script(step: readonly string[]): string | null {
	const at = step.findIndex((l) => /^ {6}[- ] run:/.test(l));
	if (at < 0) return null;
	const inline = step[at]!.replace(/^ {6}[- ] run:\s*/, "");
	if (inline !== "|") return `${inline}\n`;
	const body: string[] = [];
	for (const l of step.slice(at + 1)) {
		if (indent(l) <= 8) break;
		body.push(l.slice(10));
	}
	return `${body.join("\n")}\n`;
}
// A script as the runner runs it under `shell: bash`, from the repository's root.
function bash(code: string, env: Record<string, string>) {
	const e: Record<string, string | undefined> = { ...process.env, ...env };
	delete e.NODE_TEST_CONTEXT;
	return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", code], { cwd: ROOT, encoding: "utf8", env: e, timeout: 60_000 });
}

test("deploy.yml runs only by hand, in the production environment, with no secret and no write but the OIDC token", () => {
	const text = workflow("deploy.yml");
	const lines = text.split("\n");
	assert.deepEqual(entries(under(lines, "on", 0)), ["workflow_dispatch:"]);
	assert.deepEqual(entries(under(lines, "permissions", 0)), ["contents: read", "actions: read", "id-token: write"]);
	assert.equal(text.match(/^\s*permissions:/gm)?.length, 1, "no job sets its own permissions");
	assert.deepEqual(entries(under(lines, "defaults", 0)), ["run:", "shell: bash"], "every step runs under bash -eo pipefail, so a failed gh fails the step");
	assert.deepEqual(entries(under(lines, "jobs", 0)).filter((l) => /^[a-z-]+:$/.test(l) && lines.includes(`  ${l}`)), ["deploy:"]);
	assert.ok(under(lines, "deploy", 2).includes("    environment: production"), "the job waits on the production environment's reviewers");
	assert.doesNotMatch(text, /secrets\./);
	assert.doesNotMatch(text, /GITHUB_TOKEN/);
});

test("deploy.yml's first command is the deploy gate, so nothing deploys past a red night or onto an untested commit", () => {
	const all = steps(under(workflow("deploy.yml").split("\n"), "deploy", 2));
	const first = all.findIndex((s) => script(s) !== null);
	assert.ok(first > 0, "the gate needs the checkout and Node before it");
	for (const s of all.slice(0, first)) assert.match(s.join("\n"), /^ {6}- uses: actions\/(checkout|setup-node)@[0-9a-f]{40} # v[\d.]+(\n {8}with:\n {10}node-version: \$\{\{ env\.NODE_VERSION \}\})?$/);
	const gate = script(all[first]!)!;
	assert.match(all[first]!.join("\n"), /^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/m);
	assert.equal(gate, `gh api "repos/$GITHUB_REPOSITORY/${RUNS_PATH}" \\\n  | node rehearsal/gate.ts --commit "$GITHUB_SHA"\n`);
	// The step itself, with a gh that answers from a file and records what it was asked.
	const dir = mkdtempSync(join(tmpdir(), "deploy-gate-"));
	try {
		writeFileSync(join(dir, "gh"), '#!/bin/sh\necho "$*" > "$FAKE_DIR/asked"\n[ -n "$FAKE_FAIL" ] && { echo \'{"message":"Bad credentials"}\'; exit 1; }\ncat "$FAKE_DIR/runs.json"\n');
		chmodSync(join(dir, "gh"), 0o755);
		writeFileSync(join(dir, "runs.json"), answer(run(3, A), run(2, B)));
		const at = (commit: string, fail = "") => bash(gate, { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, FAKE_FAIL: fail, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: commit });
		const ok = at(A);
		assert.equal(ok.status, 0, ok.stdout + ok.stderr);
		assert.match(ok.stdout, /^pass: night 3/);
		assert.equal(readFileSync(join(dir, "asked"), "utf8"), `api repos/o/r/${RUNS_PATH}\n`);
		assert.notEqual(at(B).status, 0, "a commit the latest green night did not test is refused");
		assert.notEqual(at(A, "1").status, 0, "an API error is refused");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("deploy.yml stops as not configured without the owner's Azure client id, and every later step fails closed", () => {
	const all = steps(under(workflow("deploy.yml").split("\n"), "deploy", 2)).filter((s) => script(s) !== null);
	const [, configured, ...later] = all;
	assert.ok(configured && later.length, "a configuration check and at least one deploy step follow the gate");
	assert.match(configured.join("\n"), /^ {10}AZURE_CLIENT_ID: \$\{\{ vars\.AZURE_CLIENT_ID \}\}$/m);
	const empty = bash(script(configured)!, { AZURE_CLIENT_ID: "" });
	assert.notEqual(empty.status, 0);
	assert.match(empty.stdout, /not configured/);
	assert.equal(bash(script(configured)!, { AZURE_CLIENT_ID: "00000000-0000-0000-0000-000000000000" }).status, 0);
	for (const s of later) {
		assert.ok(!s.some((l) => /^ {6}[- ] uses:/.test(l)), "a step that runs a script uses no action");
		assert.notEqual(bash(script(s)!, { AZURE_CLIENT_ID: "00000000-0000-0000-0000-000000000000" }).status, 0, s[0]);
	}
});

test("deploy.yml signs in with azure/login pinned by commit, then updates each app once, by digest, with COMMIT and IMAGE_DIGEST (PR-18a)", () => {
	const all = steps(under(workflow("deploy.yml").split("\n"), "deploy", 2));
	const login = all.findIndex((s) => s.some((l) => /^ {6}[- ] uses: azure\/login@/.test(l)));
	assert.ok(login > 0, "a sign-in step follows the checkout");
	assert.deepEqual(all[login]!.filter((l) => / uses: /.test(l)), ["        uses: azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906 # v3.1.0"]);
	const update = all.findIndex((s) => (script(s) ?? "").includes("az containerapp update"));
	assert.ok(update > login, "the update runs after the sign-in");
	const dir = mkdtempSync(join(tmpdir(), "deploy-update-"));
	try {
		writeFileSync(join(dir, "az"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$FAKE_DIR/calls"\n');
		chmodSync(join(dir, "az"), 0o755);
		const digest = `sha256:${"c".repeat(64)}`;
		const r = bash(script(all[update]!)!, { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, AZURE_RESOURCE_GROUP: "rg-a", IMAGE_REPOSITORY: "reg.example.com/office", CONTAINER_APPS: "control-a executor-a", IMAGE_DIGEST: digest, GITHUB_SHA: A });
		assert.equal(r.status, 0, r.stdout + r.stderr);
		const call = (app: string) => `containerapp update --name ${app} --resource-group rg-a --image reg.example.com/office@${digest} --set-env-vars COMMIT=${A} IMAGE_DIGEST=${digest} --query {name:name, revision:properties.latestRevisionName} --output tsv`;
		assert.deepEqual(readFileSync(join(dir, "calls"), "utf8").trim().split("\n"), [call("control-a"), call("executor-a")]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("deploy.yml builds this commit's image after the gate and the sign-in, pushes it tagged with the commit, and each app gets the digest that push printed (PR-18a)", () => {
	const text = workflow("deploy.yml");
	const all = steps(under(text.split("\n"), "deploy", 2));
	const at = (re: RegExp) => all.findIndex((s) => re.test(s.join("\n")));
	const [gate, login, build, update] = [at(/node rehearsal\/gate\.ts/), at(/uses: azure\/login@/), at(/docker build /), at(/az containerapp update/)];
	assert.ok(gate >= 0 && gate < login && login < build && build < update, `the gate ${gate}, then the sign-in ${login}, the build ${build} and the update ${update}`);
	assert.match(all[build]!.join("\n"), /^ {8}id: image$/m);
	assert.match(all[update]!.join("\n"), /^ {10}IMAGE_DIGEST: \$\{\{ steps\.image\.outputs\.digest \}\}$/m);
	assert.doesNotMatch(text, /vars\.IMAGE_DIGEST/, "no repository variable holds a digest");
	// The step itself, with an az and a docker that record their calls, and a push that prints a digest or none.
	const dir = mkdtempSync(join(tmpdir(), "deploy-build-"));
	try {
		writeFileSync(join(dir, "az"), '#!/bin/sh\nprintf "az %s\\n" "$*" >> "$FAKE_DIR/calls"\n');
		writeFileSync(join(dir, "docker"), '#!/bin/sh\nprintf "docker %s\\n" "$*" >> "$FAKE_DIR/calls"\nif [ "$1" = push ]; then\n  echo "The push refers to repository [${2%:*}]"\n  [ -n "$FAKE_DIGEST" ] && echo "${2##*:}: digest: $FAKE_DIGEST size: 1234"\nfi\nexit 0\n');
		for (const f of ["az", "docker"]) chmodSync(join(dir, f), 0o755);
		const digest = `sha256:${"e".repeat(64)}`;
		const push = (printed: string) => {
			writeFileSync(join(dir, "calls"), "");
			writeFileSync(join(dir, "output"), "");
			return bash(script(all[build]!)!, { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, FAKE_DIGEST: printed, IMAGE_REPOSITORY: "reg.azurecr.io/office", GITHUB_SHA: A, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "output") });
		};
		const ok = push(digest);
		assert.equal(ok.status, 0, ok.stdout + ok.stderr);
		assert.deepEqual(readFileSync(join(dir, "calls"), "utf8").trim().split("\n"), ["az acr login --name reg", `docker build -f images/office.Dockerfile --build-arg REVISION=${A} -t reg.azurecr.io/office:${A} .`, `docker push reg.azurecr.io/office:${A}`]);
		assert.equal(readFileSync(join(dir, "output"), "utf8"), `digest=${digest}\n`, "the update step gets the digest the push printed");
		const none = push("");
		assert.notEqual(none.status, 0, "a push that printed no digest deploys nothing");
		assert.match(none.stdout, /printed no digest/);
		assert.equal(readFileSync(join(dir, "output"), "utf8"), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("images.yml builds and checks every image on each pull request, pushes nothing, and pins each action by commit", () => {
	const text = workflow("images.yml");
	const lines = text.split("\n");
	assert.deepEqual(entries(under(lines, "on", 0)), ["pull_request:"]);
	assert.deepEqual(entries(under(lines, "permissions", 0)), ["contents: read"]);
	assert.equal(text.match(/^\s*permissions:/gm)?.length, 1, "no job sets its own permissions");
	for (const l of lines.filter((l) => / uses: /.test(l))) assert.match(l, / uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v[\d.]+$/, l);
	assert.doesNotMatch(text, /docker push|--push|docker login|acr login|secrets\.|id-token/);
	for (const f of readdirSync(join(ROOT, "images")).filter((f) => f.endsWith(".Dockerfile"))) assert.ok(text.includes(`-f images/${f} `), `images.yml builds images/${f}`);
	assert.match(text, /node images\/images\.ts inspect /);
	assert.match(text, /node images\/images\.ts starts /);
});

// The images the deploy builds (images/README.md). images.yml builds each one on every pull request and runs
// `images.ts inspect` and `starts` on it; these checks read the definitions and the import graph without Docker.
test("every image definition pins an mcr.microsoft.com base by digest, runs its final stage as a user other than root, names its commit, and keeps no proxy or CA", () => {
	const dir = join(ROOT, "images");
	const files = readdirSync(dir).filter((f) => f.endsWith(".Dockerfile"));
	assert.ok(files.includes("office.Dockerfile"), "the office image is defined");
	for (const f of files) assert.deepEqual(lint(readFileSync(join(dir, f), "utf8")), [], f);
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	const self = spawnSync(process.execPath, [join(dir, "images.ts"), "--self-test"], { encoding: "utf8", env });
	assert.equal(self.status, 0, self.stdout + self.stderr);
});

test("the office image holds its mains' import graph, every import resolved, and no test, fake or rehearsal file but those a main imports", () => {
	const mains = Object.values(MAINS).map((m) => m.main);
	const g = graph(ROOT, mains);
	assert.deepEqual(problemsOf(g), []);
	for (const m of mains) assert.ok(g.files.includes(m), m);
	assert.deepEqual(g.foreign, IMPORTED_FOREIGN, "control's main imports rehearsal/checks/run.ts and rehearsal/clock.ts, and the executor's imports the clock");
	assert.deepEqual(g.files.filter((f) => /\.(test|fake)\.ts$/.test(f)), []);
});

test("nightly.yml: only the notify job writes, only issues, after every scheduled night, with the workflow's own token", () => {
	const text = workflow("nightly.yml");
	const lines = text.split("\n");
	assert.deepEqual(entries(under(lines, "permissions", 0)), ["contents: read", "actions: read"]);
	const notify = under(lines, "notify", 2);
	assert.ok(notify.includes("    needs: rehearsal"));
	assert.ok(notify.includes("    if: always() && github.event.schedule == '17 3 * * *'"));
	assert.deepEqual(entries(under(notify, "permissions", 4)), ["contents: read", "actions: read", "issues: write"]);
	assert.deepEqual(entries(lines.filter((l) => /:\s*write\s*$/.test(l))), ["issues: write"], "no other job writes");
	assert.match(notify.join("\n"), /^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/m);
	assert.doesNotMatch(text, /secrets\./);
	assert.doesNotMatch(text, /GITHUB_TOKEN/);
});
