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
	assert.deepEqual(under(lines, "on", 0).filter((l) => /^ {2}\S/.test(l)), ["  workflow_dispatch:"], "no trigger but a run by hand");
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

// The deploy's repository variables, set as the owner sets them (docs/runbooks/first-pilot.md), the digests the build
// step hands the update step, and an az and a docker that record their calls. The fake push prints a digest of e's for
// the office image, b's for the brain's, c's for the runner's and a's for the CI image, or none for the repository in
// FAKE_NO_DIGEST.
const VARS = {
	AZURE_TENANT_ID: "00000000-0000-0000-0000-00000000000a",
	AZURE_SUBSCRIPTION_ID: "00000000-0000-0000-0000-00000000000b",
	AZURE_RESOURCE_GROUP: "rg-a",
	IMAGE_REPOSITORY: "reg.azurecr.io/office",
	BRAIN_IMAGE_REPOSITORY: "reg.azurecr.io/brain",
	RUNNER_IMAGE_REPOSITORY: "reg.azurecr.io/runner",
	CI_IMAGE_REPOSITORY: "reg.azurecr.io/ci",
	CONTAINER_APPS: "control-a executor-a console-a",
	BRAIN_APP: "brain-a",
	RUNNER_APP: "runner-a",
	SANDBOX_APP: "/subscriptions/s-a/resourceGroups/gitlab-a/providers/Microsoft.App/containerApps/sandbox",
	AUDIT_JOB: ["segments", "verify"].map((t) => `/subscriptions/s-a/resourceGroups/audit-a/providers/Microsoft.App/jobs/audit-${t}`).join(" "),
};
const DIGEST = { office: `sha256:${"e".repeat(64)}`, brain: `sha256:${"b".repeat(64)}`, runner: `sha256:${"c".repeat(64)}`, ci: `sha256:${"a".repeat(64)}` };
const DIGESTS = { IMAGE_DIGEST: DIGEST.office, BRAIN_DIGEST: DIGEST.brain, RUNNER_DIGEST: DIGEST.runner };
function fakes() {
	const dir = mkdtempSync(join(tmpdir(), "deploy-fakes-"));
	writeFileSync(join(dir, "az"), '#!/bin/sh\nprintf "az %s\\n" "$*" >> "$FAKE_DIR/calls"\n');
	writeFileSync(
		join(dir, "docker"),
		'#!/bin/sh\nprintf "docker %s\\n" "$*" >> "$FAKE_DIR/calls"\nif [ "$1" = push ]; then\n  echo "The push refers to repository [${2%:*}]"\n  case "$2" in *office:*) d=e ;; *brain:*) d=b ;; *runner:*) d=c ;; *) d=a ;; esac\n  [ "${2%:*}" = "$FAKE_NO_DIGEST" ] || echo "${2##*:}: digest: sha256:$(printf "%064d" 0 | tr 0 $d) size: 1234"\nfi\nexit 0\n',
	);
	for (const f of ["az", "docker"]) chmodSync(join(dir, f), 0o755);
	writeFileSync(join(dir, "calls"), "");
	writeFileSync(join(dir, "output"), "");
	const env = { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, FAKE_NO_DIGEST: "", GITHUB_SHA: A, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "output") };
	return { dir, env, calls: () => readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean) };
}
// The names a step's `env:` block gives its script.
const envOf = (step: readonly string[]) => step.flatMap((l) => /^ {10}([A-Z_]+): \$\{\{ .+ \}\}$/.exec(l)?.[1] ?? []);

test("deploy.yml signs in with azure/login pinned by commit, then updates the office apps, the brain app, the runner app, the sandbox app and the audit jobs once each, by their own image's digest (PR-18a, L108, L139)", () => {
	const all = steps(under(workflow("deploy.yml").split("\n"), "deploy", 2));
	const login = all.findIndex((s) => s.some((l) => /^ {6}[- ] uses: azure\/login@/.test(l)));
	assert.ok(login > 0, "a sign-in step follows the checkout");
	assert.deepEqual(all[login]!.filter((l) => / uses: /.test(l)), ["        uses: azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906 # v3.1.0"]);
	const update = all.findIndex((s) => (script(s) ?? "").includes("az containerapp update"));
	assert.ok(update > login, "the update runs after the sign-in");
	for (const [name, image] of [["IMAGE_DIGEST", "office"], ["BRAIN_DIGEST", "brain"], ["RUNNER_DIGEST", "runner"]]) {
		assert.match(all[update]!.join("\n"), new RegExp(`^ {10}${name}: \\$\\{\\{ steps\\.image\\.outputs\\.${image} \\}\\}$`, "m"), `${name} is the digest the ${image} image's push printed`);
	}
	const f = fakes();
	try {
		const r = bash(script(all[update]!)!, { ...f.env, ...VARS, ...DIGESTS });
		assert.equal(r.status, 0, r.stdout + r.stderr);
		const query = "--query {name:name, revision:properties.latestRevisionName} --output tsv";
		const app = (name: string, image: string) => `az containerapp update --name ${name} --resource-group rg-a --image reg.azurecr.io/${image}`;
		const office = (name: string) => `${app(name, `office@${DIGEST.office}`)} --set-env-vars COMMIT=${A} IMAGE_DIGEST=${DIGEST.office} ${query}`;
		const job = (task: string) => `az containerapp job update --ids /subscriptions/s-a/resourceGroups/audit-a/providers/Microsoft.App/jobs/${task} --image reg.azurecr.io/office@${DIGEST.office} --query name --output tsv`;
		assert.deepEqual(f.calls(), [
			office("control-a"),
			office("executor-a"),
			office("console-a"),
			`${app("brain-a", `brain@${DIGEST.brain}`)} ${query}`,
			`${app("runner-a", `runner@${DIGEST.runner}`)} ${query}`,
			`az containerapp update --ids ${VARS.SANDBOX_APP} --image reg.azurecr.io/runner@${DIGEST.runner} ${query}`,
			job("audit-segments"),
			job("audit-verify"),
		]);
		const all7 = f.calls();
		writeFileSync(join(f.dir, "calls"), "");
		assert.equal(bash(script(all[update]!)!, { ...f.env, ...VARS, ...DIGESTS, SANDBOX_APP: "" }).status, 0);
		assert.deepEqual(f.calls(), all7.filter((c) => !c.includes(VARS.SANDBOX_APP)), "with no sandbox app yet, the rest still deploys");
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
	}
});

test("deploy.yml refuses before any az or docker call when a variable it reads is empty, the brain's, the runner's and the audit job's among them (L108)", () => {
	const all = steps(under(workflow("deploy.yml").split("\n"), "deploy", 2)).filter((s) => script(s) !== null);
	const check = all.findIndex((s) => script(s)!.includes("these repository variables are empty"));
	assert.ok(check > 1, "the variables are checked after the gate and the client id");
	assert.deepEqual(envOf(all[check]!).sort(), Object.keys(VARS).sort(), "the check reads every repository variable the deploy needs");
	const later = all.slice(check);
	assert.ok(later.some((s) => script(s)!.includes("docker build")) && later.some((s) => script(s)!.includes("az containerapp job update")));
	for (const s of later) {
		const names = envOf(s);
		assert.ok(names.length, s[0]);
		// The first deploy comes before the template that makes the sandbox's app.
		for (const name of names.filter((n) => n !== "SANDBOX_APP")) {
			const f = fakes();
			try {
				const r = bash(script(s)!, { ...f.env, ...VARS, ...DIGESTS, [name]: "" });
				assert.notEqual(r.status, 0, `${s[0]!.trim()} with ${name} empty`);
				assert.deepEqual(f.calls(), [], `${s[0]!.trim()} with ${name} empty calls nothing`);
			} finally {
				rmSync(f.dir, { recursive: true, force: true });
			}
		}
	}
	const configured = bash(script(all[check]!)!, VARS);
	assert.equal(configured.status, 0, configured.stdout + configured.stderr);
	for (const name of ["IMAGE_REPOSITORY", "BRAIN_IMAGE_REPOSITORY", "RUNNER_IMAGE_REPOSITORY", "CI_IMAGE_REPOSITORY"]) {
		const r = bash(script(all[check]!)!, { ...VARS, [name]: "docker.io/someone/image" });
		assert.notEqual(r.status, 0, name);
		assert.match(r.stdout, new RegExp(`refused: the repository variable ${name} must be <registry>\\.azurecr\\.io/<name>`));
	}
	const bare = bash(script(all[check]!)!, { ...VARS, SANDBOX_APP: "sandbox" });
	assert.notEqual(bare.status, 0, "a bare app name names no resource group");
	assert.match(bare.stdout, /refused: the repository variable SANDBOX_APP must be the sandbox app's resource id/);
	const none = bash(script(all[check]!)!, { ...VARS, SANDBOX_APP: "" });
	assert.equal(none.status, 0);
	assert.match(none.stdout, /no sandbox: the repository variable SANDBOX_APP is empty, so no developer, designer or QA session can run/);
	const named = bash(script(all[check]!)!, { ...VARS, AUDIT_JOB: `${VARS.AUDIT_JOB} audit-purge` });
	assert.notEqual(named.status, 0, "a bare job name names no resource group");
	assert.match(named.stdout, /refused: the repository variable AUDIT_JOB must hold the audit jobs' resource ids/);
});

test("deploy.yml refuses before it signs in unless its input migrated_through is the highest migration at the deployed commit (D14 a, D-1 a, L117)", () => {
	const lines = workflow("deploy.yml").split("\n");
	const input = entries(under(under(under(lines, "on", 0), "workflow_dispatch", 2), "inputs", 4));
	assert.equal(input[0], "migrated_through:");
	assert.ok(input.includes("required: true") && input.includes("type: string"), input.join("\n"));
	const all = steps(under(lines, "deploy", 2));
	const guard = all.findIndex((s) => s.includes("          MIGRATED_THROUGH: ${{ inputs.migrated_through }}"));
	const login = all.findIndex((s) => s.some((l) => / uses: azure\/login@/.test(l)));
	assert.ok(guard > 0 && guard < login, `the check ${guard} runs before the sign-in ${login}`);
	const numbers = readdirSync(join(ROOT, "packages", "db", "migrations")).flatMap((f) => /^(\d{4})_.*\.sql$/.exec(f)?.[1] ?? []);
	const highest = numbers.sort().at(-1)!;
	const at = (n: number) => String(n).padStart(4, "0");
	const check = (v: string) => bash(script(all[guard]!)!, { MIGRATED_THROUGH: v, GITHUB_SHA: A });
	const ok = check(highest);
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	for (const v of ["", at(Number(highest) - 1), at(Number(highest) + 1), String(Number(highest)), ` ${highest}`, `${highest}x`, "latest"]) {
		const r = check(v);
		assert.notEqual(r.status, 0, `migrated_through "${v}" against ${highest}`);
		assert.match(r.stdout, new RegExp(`^refused: migrated_through is "${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}", and ${A}'s highest migration is ${highest}\\.`, "m"));
	}
});

test("deploy.yml builds the office, brain, runner and CI images from this commit after the gate and the sign-in, pushes each tagged with the commit, and hands on the digest each push printed (PR-18a, L108, L142)", () => {
	const text = workflow("deploy.yml");
	const all = steps(under(text.split("\n"), "deploy", 2));
	const at = (re: RegExp) => all.findIndex((s) => re.test(s.join("\n")));
	const [gate, login, build, update] = [at(/node rehearsal\/gate\.ts/), at(/uses: azure\/login@/), at(/docker build /), at(/az containerapp update/)];
	assert.ok(gate >= 0 && gate < login && login < build && build < update, `the gate ${gate}, then the sign-in ${login}, the build ${build} and the update ${update}`);
	assert.match(all[build]!.join("\n"), /^ {8}id: image$/m);
	assert.doesNotMatch(text, /vars\.[A-Z_]*DIGEST/, "no repository variable holds a digest");
	const built = (image: string) => [
		"az acr login --name reg",
		`docker build -f images/${image}.Dockerfile --build-arg REVISION=${A} -t reg.azurecr.io/${image}:${A} .`,
		`docker push reg.azurecr.io/${image}:${A}`,
	];
	const images = ["office", "brain", "runner", "ci"] as const;
	assert.deepEqual(
		readdirSync(join(ROOT, "images")).filter((f) => f.endsWith(".Dockerfile")).sort(),
		images.map((i) => `${i}.Dockerfile`).sort(),
		"the deploy builds every image definition",
	);
	const f = fakes();
	try {
		const ok = bash(script(all[build]!)!, { ...f.env, ...VARS });
		assert.equal(ok.status, 0, ok.stdout + ok.stderr);
		assert.deepEqual(f.calls(), images.flatMap(built));
		assert.match(ok.stdout, new RegExp(`^for infra/gitlab/main\\.json's ciImage: reg\\.azurecr\\.io/ci@${DIGEST.ci}$`, "m"), "no app runs the CI image, so the owner reads its digest here");
		assert.equal(readFileSync(f.env.GITHUB_OUTPUT, "utf8"), images.map((i) => `${i}=${DIGEST[i]}\n`).join(""), "the update step gets the digest each push printed");
		// A push that prints no digest stops the deploy there, and hands on no digest for it or a later image.
		for (const [k, image] of images.entries()) {
			writeFileSync(join(f.dir, "calls"), "");
			writeFileSync(f.env.GITHUB_OUTPUT, "");
			const none = bash(script(all[build]!)!, { ...f.env, ...VARS, FAKE_NO_DIGEST: `reg.azurecr.io/${image}` });
			assert.notEqual(none.status, 0, `a push of the ${image} image that printed no digest deploys nothing`);
			assert.match(none.stdout, new RegExp(`the push of reg\\.azurecr\\.io/${image}:${A} printed no digest`));
			assert.deepEqual(f.calls(), images.slice(0, k + 1).flatMap(built));
			assert.equal(readFileSync(f.env.GITHUB_OUTPUT, "utf8"), images.slice(0, k).map((i) => `${i}=${DIGEST[i]}\n`).join(""));
		}
	} finally {
		rmSync(f.dir, { recursive: true, force: true });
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
	assert.deepEqual(g.foreign, IMPORTED_FOREIGN, "no main imports a test, a fake or anything under rehearsal/ (F8)");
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
