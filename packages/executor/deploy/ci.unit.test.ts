// Build plan PR-12e's CI and runner items against the fake GitLab and the fake Azure: a dependency under a license
// outside provisioning.open_source_allowed fails CI until a decided compliance case allows it (G-78); CI is green only
// on the installed template with every job passed; a runner job refuses a public repository, runs one CI job per
// execution, and its definition holds no production secret and grants no one but the executor a start (G-77).
//   node --test packages/executor/deploy/ci.unit.test.ts
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { calls, check, projectPath } from "../../connectors/gitlab/gitlab.ts";
import type { BusinessId } from "../../core/ids.ts";
import { type Call, Disallowed, type Request } from "../connector.ts";
import { GITLAB_BOOT_MS, jobOf, registerRunner, world } from "../infra/world.ts";
import { ciCalls, ciStatus, installCi, JOBS, setExceptions, TEMPLATE } from "./ci.ts";
import { ciImage, type Ran } from "./fake.ts";
import { allowedLicense } from "../../core/provisioning/license.ts";
import { checkLicenses, licenseInputs } from "./license.ts";
import { checkRunnerJob, runnerJobProblems, type Template } from "../../core/infra/runner-job.ts";

const ALLOWED: readonly string[] = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).provisioning.open_source_allowed;
const listed = (deps: Record<string, string>) => {
	const out: Record<string, { name: string; versions: string[] }[]> = {};
	for (const [dep, license] of Object.entries(deps)) (out[license] ??= []).push({ name: dep.split("@")[0]!, versions: [dep.split("@")[1]!] });
	return JSON.stringify(out);
};

test("the license check passes allowed licenses and SPDX expressions, and refuses others unless excepted", () => {
	assert.ok(allowedLicense("MIT", ALLOWED));
	assert.ok(allowedLicense("(MIT OR GPL-3.0-only)", ALLOWED));
	assert.ok(!allowedLicense("MIT AND GPL-3.0-only", ALLOWED));
	assert.ok(!allowedLicense("UNKNOWN", ALLOWED));
	// Valid allowed expressions pass: nested groups, AND over OR, and identifiers in any case, as SPDX matches them.
	for (const good of ["MIT AND (ISC OR GPL-3.0-only)", "(MIT OR GPL-3.0-only) AND ISC", "((MIT))", "mit", "apache-2.0 OR GPL-3.0-only", "(BSD-3-Clause AND (ISC OR (GPL-2.0-only AND MIT)))"])
		assert.ok(allowedLicense(good, ALLOWED), good);
	for (const bad of ["MIT AND (GPL-3.0-only OR (ISC AND GPL-2.0-only))", "(MIT", "MIT)", "MIT ISC", "MIT and ISC", "MIT OR", "(MIT OR GPL-3.0-only) AND GPL-3.0-only"]) assert.ok(!allowedLicense(bad, ALLOWED), bad);
	// SPDX 2.3 Annex D's precedence: AND binds tighter than OR, so this is MIT OR (GPL-3.0-only AND GPL-2.0-only).
	assert.ok(allowedLicense("MIT OR GPL-3.0-only AND GPL-2.0-only", ALLOWED));
	// WITH binds tighter than AND, so this is (Apache-2.0 WITH LLVM-exception) AND MIT.
	assert.ok(allowedLicense("Apache-2.0 WITH LLVM-exception AND MIT", ALLOWED, ["LLVM-exception"]));
	// WITH needs its exception on a list that starts empty, so an exception fails until it is listed.
	assert.ok(!allowedLicense("Apache-2.0 WITH LLVM-exception", ALLOWED));
	assert.ok(allowedLicense("Apache-2.0 WITH LLVM-exception", ALLOWED, ["LLVM-exception"]));
	assert.ok(!allowedLicense("GPL-3.0-only WITH LLVM-exception", ALLOWED, ["LLVM-exception"]));
	assert.ok(!allowedLicense("MIT WITH", ALLOWED, ["LLVM-exception"]));
	// A missing license and an id that only starts with an allowed one are refused.
	for (const missing of ["", "  ", "()", "MIT OR ", "AND MIT"]) assert.ok(!allowedLicense(missing, ALLOWED), JSON.stringify(missing));
	for (const near of ["MITX", "MIT-Modern-Variant", "ISC-like", "Apache-2.0-with-patent-retaliation", "LicenseRef-MIT", "BSD-3-Clause-Clear"]) assert.ok(!allowedLicense(near, ALLOWED), near);
	const deps = JSON.parse(listed({ "left-pad@1.3.0": "MIT", "readline-gpl@2.0.0": "GPL-3.0-only", "odd@0.1.0": "SEE LICENSE IN LICENSE" }));
	assert.deepEqual(checkLicenses(deps, ALLOWED, []), [{ dependency: "odd@0.1.0", license: "SEE LICENSE IN LICENSE" }, { dependency: "readline-gpl@2.0.0", license: "GPL-3.0-only" }]);
	assert.deepEqual(checkLicenses(deps, ALLOWED, ["readline-gpl@2.0.0", "odd@0.1.0"]), []);
	assert.deepEqual(checkLicenses(deps, ALLOWED, ["readline-gpl@2.0.1"]).length, 2, "an exception names the exact version");
});

test("the license check's inputs refuse an exceptions value that is not a list of names", () => {
	for (const bad of [JSON.stringify("evil@1.0.0 x"), "{}", "[1]", '[["evil@1.0.0"]]', "null"])
		assert.throws(() => licenseInputs({ OFFICE_LICENSES_ALLOWED: "MIT", OFFICE_LICENSE_EXCEPTIONS: bad }), /OFFICE_LICENSE_EXCEPTIONS/, bad);
	assert.deepEqual(licenseInputs({ OFFICE_LICENSES_ALLOWED: "MIT", OFFICE_LICENSE_EXCEPTIONS: '["evil@1.0.0"]' }).exceptions, ["evil@1.0.0"]);
	assert.deepEqual(licenseInputs({ OFFICE_LICENSES_ALLOWED: "MIT" }).exceptions, []);
});

// A venture with its project, the installed template and its runner, in a world whose GitLab VM runs.
async function venture() {
	const w = world({ vm: "running" });
	w.clock.advance(GITLAB_BOOT_MS);
	const business = w.newVenture() as BusinessId;
	const tokens = new Map<string, string>();
	const ran: Ran[] = [];
	await w.tool.use("setup-a", async () => {
		await w.glSend(calls.createProject(business, w.gl.group.id));
		await installCi(w.glSend, business, ALLOWED, []);
		const r = await registerRunner(w.glSend, business, `runner-${business.toLowerCase()}`);
		tokens.set(`job-${business.toLowerCase()}`, r.token);
		w.ventures.push({ business, project: r.project, job: jobOf(`job-${business.toLowerCase()}`) });
	});
	w.azure.onExecution = ciImage(w.gl, tokens, ran);
	const path = projectPath(business);
	const token = ((await w.glSend(calls.sandboxToken(business, "sandbox-dev-a", "2026-12-15"))) as { token: string }).token;
	// A developer's change: a branch from main with these files, and its merge request's pipeline, run to its end by
	// the runner jobs the executor's poll starts, one CI job per execution.
	let n = 0;
	const change = async (files: Record<string, string>) => {
		const branch = `change-${++n}`;
		w.gl.push(token, path, branch, { ...w.gl.clone(token, path).get("main"), ...files });
		await w.gl.api(token, "POST", `/api/v4/projects/${encodeURIComponent(path)}/merge_requests`, {}, { source_branch: branch, target_branch: "main", title: `Change ${n}` });
		for (let i = 0; i < 10 && w.gl.jobs.some((j) => j.status === "pending" || j.status === "running"); i++) {
			await w.tool.use("ci-a", () => w.ci.dispatch());
			await new Promise((r) => setImmediate(r));
		}
		return w.gl.pipelines.at(-1)!.sha!;
	};
	return { w, business, path, ran, change };
}

test("a GPL dependency fails CI until a decided compliance case allows it, and CI is green only on the template with every job passed", async () => {
	const v = await venture();
	assert.equal(v.w.gl.clone(((await v.w.glSend(calls.sandboxToken(v.business, "sandbox-qa-a", "2026-12-15"))) as { token: string }).token, v.path).get("main")![".gitlab-ci.yml"], TEMPLATE);
	const files = { "licenses.json": listed({ "left-pad@1.3.0": "MIT", "readline-gpl@2.0.0": "GPL-3.0-only" }), "index.html": "<h1>Hi</h1>" };
	const red = await v.change(files);
	const s = await ciStatus(v.w.glSend, v.business, red);
	assert.equal(s.green, false);
	assert.equal(s.status, "failed");
	assert.deepEqual(s.jobs.map((j) => [j.name, j.status]).sort(), [["office:detect", "success"], ["office:license", "failed"], ["office:test", "success"]]);
	assert.equal(v.ran.length, 3, "three CI jobs, three executions");
	assert.ok(v.w.azure.executions.length >= 3);

	// The compliance case is decided: the executor sets the exception, and the same commit's next pipeline passes.
	await v.w.tool.use("ci-a", () => setExceptions(v.w.glSend, v.business, ["readline-gpl@2.0.0"]));
	const green = await v.change(files);
	assert.equal(green, red, "the same tree is the same commit");
	assert.deepEqual(await ciStatus(v.w.glSend, v.business, green), { ...(await ciStatus(v.w.glSend, v.business, green)), green: true, template: true, status: "success" });

	// A change that drops the license job runs a pipeline that succeeds, and is still not green.
	const dropped = await v.change({ ...files, "licenses.json": listed({ "readline-gpl@3.0.0": "GPL-3.0-only" }), ".gitlab-ci.yml": TEMPLATE.replace(/\noffice:license:[\s\S]*?\n\n/, "\n") });
	const d = await ciStatus(v.w.glSend, v.business, dropped);
	assert.equal(d.status, "success");
	assert.deepEqual([d.template, d.green], [false, false]);
	assert.deepEqual(JOBS.filter((j) => !d.jobs.some((x) => x.name === j)), ["office:license"]);

	// A change that edits the template and keeps its three jobs passing is not green either.
	const edited = await v.change({ ...files, ".gitlab-ci.yml": `${TEMPLATE}\n# edited\n` });
	const e = await ciStatus(v.w.glSend, v.business, edited);
	assert.deepEqual([e.status, e.jobs.every((j) => j.status === "success"), e.template, e.green], ["success", true, false, false]);
});

test("a runner job refuses a public repository before any call to Azure (G-77)", async () => {
	const v = await venture();
	await v.change({ "index.html": "<h1>Hi</h1>" });
	const project = [...v.w.gl.projects.values()].find((p) => `${v.w.gl.group.path}/${p.path}` === v.path)!;
	await v.change({ "index.html": "<h1>Hello</h1>" }).catch(() => null);
	project.visibility = "public";
	const pending = { id: 1, status: "pending", pipeline: { id: 1, project_id: project.id } };
	const before = v.w.azure.received.length;
	const r = await v.w.tool.use("ci-a", () => v.w.ci.startRunner(v.w.ventures[0]!, pending));
	assert.deepEqual(r, { ok: false, business: v.business, ci_job: 1, reason: "public_repository" });
	assert.equal(v.w.azure.received.length, before);
});

test("the executor commits only the CI template and sets only the license variables", () => {
	const v = "biz_01jt0000000000000000000000" as BusinessId;
	const req = (method: Request["method"], path: string, body: Record<string, unknown>): Request => ({ method, host: "gitlab.office.internal", path, query: {}, body, key: null, credential: "x" });
	const p = `/api/v4/projects/${encodeURIComponent(projectPath(v))}`;
	assert.doesNotThrow(() => check(req("POST", `${p}/repository/commits`, ciCalls.install(v, "create").body!), null));
	assert.throws(() => check(req("POST", `${p}/repository/commits`, { branch: "main", commit_message: "x", actions: [{ action: "create", file_path: "deploy.sh", content: "x" }] }), null), Disallowed);
	assert.throws(() => check(req("POST", `${p}/repository/commits`, { branch: "feature", commit_message: "x", actions: [{ action: "update", file_path: ".gitlab-ci.yml", content: "x" }] }), null), Disallowed);
	assert.doesNotThrow(() => check(req("POST", `${p}/variables`, { key: "OFFICE_LICENSE_EXCEPTIONS", value: "[]" }), null));
	assert.doesNotThrow(() => check(req("POST", `${p}/variables`, ciCalls.createVariable(v, "OFFICE_LICENSES_ALLOWED", "MIT").body!), null));
	// A license input's body holds its key, value, protected and masked, and nothing that would widen or move it.
	for (const extra of [{ environment_scope: "review/*" }, { variable_type: "file" }, { raw: false }, { description: "x" }, { hidden: true }])
		assert.throws(() => check(req("POST", `${p}/variables`, { key: "OFFICE_LICENSE_EXCEPTIONS", value: "[]", ...extra }), null), Disallowed, JSON.stringify(extra));
	assert.throws(() => check(req("POST", `${p}/variables`, { key: "STRIPE_SECRET_KEY", value: "sk" }), null), Disallowed);
	assert.throws(() => check(req("DELETE", `${p}/variables/AZURE_CLIENT_SECRET`, {}), null), Disallowed);
});

test("installCi first lets no one run a pipeline with variables, and stops on a GitLab that does not keep that setting", async () => {
	const w = world({ vm: "running" });
	w.clock.advance(GITLAB_BOOT_MS);
	const role = async (b: BusinessId) => ((await w.glSend(calls.project(b))) as { ci_pipeline_variables_minimum_override_role?: string }).ci_pipeline_variables_minimum_override_role;
	const install = async (b: BusinessId, answer: (c: Call, got: unknown) => unknown = (_, got) => got) => {
		const sent: string[] = [];
		await w.glSend(calls.createProject(b, w.gl.group.id));
		const send = async (c: Call) => {
			sent.push(c.operation);
			return answer(c, await w.glSend(c));
		};
		const done = await installCi(send, b, ALLOWED, []).then(() => "installed", (e: Error) => e.message);
		return { done, sent };
	};
	await w.tool.use("setup-a", async () => {
		// GitLab Self-Managed's default lets a Maintainer pass pipeline variables, which override project variables.
		const b = w.newVenture() as BusinessId;
		const fresh = w.newVenture() as BusinessId;
		await w.glSend(calls.createProject(fresh, w.gl.group.id));
		assert.equal(await role(fresh), "maintainer");
		const ok = await install(b);
		assert.equal(ok.done, "installed");
		assert.equal(ok.sent[0], "projects.update", "before the template, so no pipeline of it runs with variables");
		assert.equal(await role(b), "no_one_allowed");
		// A GitLab before 17.1 ignores the key and answers without it: installCi stops before the template.
		const old = await install(w.newVenture() as BusinessId, (c, got) => (c.operation === "projects.update" ? { ...(got as object), ci_pipeline_variables_minimum_override_role: undefined } : got));
		assert.match(old.done, /pipeline variables/);
		assert.deepEqual(old.sent, ["projects.update"]);
		// The role binds only while restrict_user_defined_variables is on: a GitLab that answers it off gets no template.
		const loose = await install(w.newVenture() as BusinessId, (c, got) => (c.operation === "projects.update" ? { ...(got as object), restrict_user_defined_variables: false } : got));
		assert.match(loose.done, /restrict_user_defined_variables/);
		assert.deepEqual(loose.sent, ["projects.update"]);
		// L140: a default branch that a role below Maintainer may push or merge to, or that takes a forced push, gets none.
		const level = (access_level: number, over = {}) => [{ id: 1, access_level, ...over }];
		for (const over of [{ merge_access_levels: level(30) }, { push_access_levels: level(30) }, { merge_access_levels: [...level(40), ...level(40, { user_id: 7 })] }, { push_access_levels: level(40, { deploy_key_id: 7 }) }, { merge_access_levels: [] }, { allow_force_push: true }]) {
			const open = await install(w.newVenture() as BusinessId, (c, got) => (c.operation === "protected_branches.get" ? { ...(got as object), ...over } : got));
			assert.match(open.done, /'s main lets a role below Maintainer push or merge/, JSON.stringify(over));
			assert.deepEqual(open.sent, ["projects.update", "protected_branches.get"]);
		}
		assert.equal((await install(w.newVenture() as BusinessId, (c, got) => (c.operation === "protected_branches.get" ? { ...(got as object), push_access_levels: level(0) } : got))).done, "installed", "nobody pushes, and a Maintainer merges");
	});
});

test("the runner job definition runs one CI job, holds only its runner token, gives its container no identity, and grants no start right (G-77, L142)", () => {
	const t = JSON.parse(readFileSync(new URL("../../control/infra/stack/runner-job.json", import.meta.url), "utf8")) as Template;
	assert.deepEqual([checkRunnerJob(t), runnerJobProblems(t)], [[], []]);
	const bad = (f: (job: Record<string, any>, t: Template) => void) => {
		const c = structuredClone(t);
		f(c.resources.find((r) => r.type === "Microsoft.App/jobs")!, c);
		return checkRunnerJob(c).join("\n");
	};
	assert.match(bad((j) => j.properties.configuration.secrets.push({ name: "stripe-key", value: "x" })), /only secret/);
	assert.match(bad((j) => j.properties.template.containers[0].env.push({ name: "PROD_DB", secretRef: "db" })), /reads the secret db/);
	// A plan's values are read by every board seat, so no secret's value stands in the template or comes from a parameter.
	for (const over of [{ value: "glrt-x" }, { keyVaultUrl: undefined, value: "[parameters('token')]" }, { identity: "/subscriptions/0/id-executor" }]) assert.match(bad((j) => void Object.assign(j.properties.configuration.secrets[0], over)), /reads its secrets from the Key Vault/, JSON.stringify(over));
	assert.match(bad((j) => j.properties.template.containers[0].env.push({ name: "STRIPE_SECRET_KEY", value: "sk_live" })), /plain text/);
	assert.match(bad((j) => void j.properties.template.containers[0].args.splice(j.properties.template.containers[0].args.indexOf("--max-builds"), 2)), /one CI job/);
	assert.match(bad((j) => void (j.properties.configuration.triggerType = "Event")), /Manual/);
	assert.match(bad((j) => void (j.properties.configuration.manualTriggerConfig.parallelism = 3)), /one replica/);
	// Its one identity pulls the image, and no code in the container can use it.
	const PULL = "[parameters('identity')]";
	assert.match(bad((j) => void (j.identity = { type: "SystemAssigned" })), /lifecycle is None/);
	assert.match(bad((j) => void (j.identity.type = "SystemAssigned,UserAssigned")), /lifecycle is None/);
	assert.match(bad((j) => void (j.identity.userAssignedIdentities["/subscriptions/0/id-executor"] = {})), /lifecycle is None/);
	for (const over of [undefined, [], [{ identity: PULL, lifecycle: "Main" }], [{ identity: "/subscriptions/0/id-executor", lifecycle: "None" }]]) assert.match(bad((j) => void (j.properties.configuration.identitySettings = over)), /lifecycle is None/, JSON.stringify(over));
	assert.match(bad((j) => void (j.properties.configuration.registries[0].identity = "/subscriptions/0/id-executor")), /no registry credential/);
	// GitLab signs its own certificate, so the runner trusts it by the file the job mounts, which is the only file.
	assert.match(bad((j) => void j.properties.template.containers[0].args.splice(j.properties.template.containers[0].args.indexOf("--tls-ca-file"), 2)), /--tls-ca-file \/run\/office\/gitlab-ca\.pem/);
	assert.match(bad((j) => void (j.properties.template.containers[0].volumeMounts[0].mountPath = "/etc/ssl")), /--tls-ca-file/);
	assert.match(bad((j) => void delete j.properties.template.containers[0].volumeMounts), /--tls-ca-file/);
	assert.match(bad((j) => void j.properties.template.volumes[0].secrets.push({ secretRef: "runner-token", path: "token" })), /only file/);
	assert.match(bad((j) => void j.properties.template.volumes.push({ name: "shared", storageType: "AzureFile", storageName: "accounts" })), /only file/);
	assert.match(bad((_, c) => void c.resources.push({ type: "Microsoft.Authorization/roleAssignments", name: "dev-start", properties: { scope: "[resourceId('Microsoft.App/jobs', 'job-x')]" } })), /grants a role/);
	// A retry, a registry credential, a command or init container that runs something else, and a second --max-builds.
	assert.match(bad((j) => void (j.properties.configuration.replicaRetryLimit = 1)), /not retried/);
	assert.match(bad((j) => void (j.properties.configuration.registries = [{ server: "registry.office.internal", username: "pull", passwordSecretRef: "runner-token" }])), /no registry credential/);
	assert.match(bad((j) => void (j.properties.template.containers[0].command = ["/bin/sh", "-c", "gitlab-runner run"])), /no command/);
	assert.match(bad((j) => void (j.properties.template.initContainers = [{ name: "x", image: "busybox", env: [{ name: "CI_SERVER_TOKEN", secretRef: "runner-token" }] }])), /no init container/);
	for (const extra of [["--max-builds", "100"], ["--max-builds=1"], ["--max-builds", "1"]]) assert.match(bad((j) => void j.properties.template.containers[0].args.push(...extra)), /one --max-builds 1/, extra.join(" "));
	// Plain-text environment: only the allowlist, and never a credential, a URL or a DSN.
	for (const e of [{ name: "DATABASE_URL", value: "postgres://office_control:pw@prod/office" }, { name: "SENTRY_DSN", value: "https://k@o.example/1" }, { name: "OFFICE_CONTROL", value: "https://control.office.internal" }])
		assert.match(bad((j) => void j.properties.template.containers[0].env.push(e)), /plain text/, e.name);
	assert.equal(bad((j) => void j.properties.template.containers[0].env.push({ name: "TZ", value: "UTC" })), "");
	// A role on a runner job or on any scope it inherits from, however the template writes the scope.
	const role = (r: Record<string, unknown>) => bad((_, c) => void c.resources.push({ type: "Microsoft.Authorization/roleAssignments", name: "dev-start", properties: { principalId: "x" }, ...r } as never));
	for (const scope of [undefined, "[resourceGroup().id]", "[subscription().id]", "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/rg-gitlab", "[format('Microsoft.App/jobs/{0}', 'job-x')]", "/subscriptions/0/resourceGroups/rg/providers/Microsoft.App/jobs/job-x", "[variables('somewhere')]"])
		assert.match(role(scope === undefined ? {} : { scope }), /grants a role/, String(scope));
	assert.match(bad((j, c) => void c.resources.push({ type: "Microsoft.App/jobs/providers/roleAssignments", name: `${j.name}/Microsoft.Authorization/x`, properties: { principalId: "x" } })), /grants a role/);
	assert.equal(role({ scope: "[concat('Microsoft.KeyVault/vaults/', 'kv-x')]" }), "", "a role on another resource is not one on a runner job");
	assert.equal(bad((_, c) => void c.resources.push({ type: "Microsoft.KeyVault/vaults/providers/roleAssignments", name: "kv-x/Microsoft.Authorization/y", properties: { principalId: "x" } } as never)), "", "nor is one written as another resource's child");
});

// The office:detect job's own script, run by sh in a real repository whose last commit changes `files`, with a stand-in
// detector that adds its arguments NUL-separated to a file, prints one finding naming how many files it got, and exits
// 2. The diff base is the commit before, or `base`. Every run's arguments in turn, the job's detect.json, and the folder
// each run wrote its findings into, which the job made with `mktemp -d` under the test's own TMPDIR.
function detect(files: readonly string[], base?: string): { args: string[]; out: string; parts: string[]; dir: string } {
	const job = /\noffice:detect:\n {2}script:\n((?: {4}- .*\n)+)/.exec(TEMPLATE);
	assert.ok(job, "the template has the office:detect job");
	const dir = mkdtempSync(join(tmpdir(), "office-detect-"));
	try {
		const repo = join(dir, "repo");
		const detector = join(dir, "detector");
		const argsFile = join(dir, "args.bin");
		const partsFile = join(dir, "parts.txt");
		writeFileSync(detector, `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done >> ${JSON.stringify(argsFile)}\nprintf '%s\\n' "$PARTS" >> ${JSON.stringify(partsFile)}\necho "[{\\"files\\":$(($# - 2))}]"\nexit 2\n`, { mode: 0o755 });
		// No global or system git config: a signing or quoting setting there must not change the run. The job's temporary
		// folders go in the test's folder, which the test removes.
		const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", TMPDIR: dir };
		const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...a], { cwd: repo, encoding: "utf8", env });
		mkdirSync(join(repo, "pages"), { recursive: true });
		git("init", "-q");
		writeFileSync(join(repo, "index.html"), "<p>a</p>\n");
		git("add", "-A");
		git("commit", "-q", "-m", "base");
		const before = git("rev-parse", "HEAD").trim();
		for (const f of files) {
			mkdirSync(dirname(join(repo, f)), { recursive: true });
			writeFileSync(join(repo, f), "changed\n");
		}
		git("add", "-A");
		git("commit", "-q", "-m", "change");
		const script = job[1]!
			.split("\n")
			.filter(Boolean)
			.map((l) => l.slice("    - ".length).replaceAll("/opt/skills/impeccable/scripts/impeccable", detector));
		const run = spawnSync("sh", ["-ec", script.join("\n")], { cwd: repo, encoding: "utf8", env: { ...env, CI_MERGE_REQUEST_DIFF_BASE_SHA: base ?? before } });
		assert.equal(run.status, 0, run.stderr);
		const parts = existsSync(partsFile) ? [...new Set(readFileSync(partsFile, "utf8").split("\n").filter(Boolean))] : [];
		return { args: existsSync(argsFile) ? readFileSync(argsFile, "utf8").split("\0").slice(0, -1) : [], out: readFileSync(join(repo, "detect.json"), "utf8"), parts, dir };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("the detect job passes each changed UI file to the detector whole, as a path, whatever its name holds", () => {
	const ui = ["pages/about us.html", "café.css", "index.html", "-n.html", "--json.html", 'say "hi".html', "back\\slash.css", "a\tb.css", "two\nlines.html", " lead.css", "trail /edge.html"];
	const { args, out } = detect([...ui, "app.ts"]);
	assert.deepEqual(args.slice(0, 2), ["detect", "--json"]);
	assert.deepEqual(args.slice(2).sort(), ui.map((f) => `./${f}`).sort(), "app.ts is not a UI file, and no name reads as an option");
	assert.deepEqual(JSON.parse(out), [{ files: ui.length }], "exit 2 means findings, and the job goes on");
});

test("nit 2: more UI files than one detector run takes give one detect.json holding every run's findings", () => {
	const ui = Array.from({ length: 2500 }, (_, i) => `pages/${"a-long-page-name-".repeat(4)}${i}.html`);
	const { args, out } = detect(ui);
	const runs = JSON.parse(out) as { files: number }[];
	assert.ok(runs.length > 1, "xargs split the list into several runs");
	assert.equal(runs.reduce((n, r) => n + r.files, 0), ui.length, "each run's findings are in the one document");
	assert.equal(args.filter((a) => a.startsWith("./")).length, ui.length);
});

test("a change with no UI file gives a detect.json with no findings, and the detector does not run", () => {
	const { args, out } = detect(["app.ts"]);
	assert.deepEqual(args, []);
	assert.deepEqual(JSON.parse(out), []);
});

test("the merge reads only the detector's own runs, not a file of the clone that shares their name", () => {
	const { out } = detect(["detect-part.txt", "detect-part.abcdef", "about.html"]);
	assert.deepEqual(JSON.parse(out), [{ files: 1 }]);
});

test("N3: the job's mktemp -d folder is made under the test's own folder, so a run leaves none in the system temp folder", () => {
	const { parts, dir } = detect(["about.html"]);
	assert.equal(parts.length, 1, "one detector run, into one folder");
	assert.ok(parts[0]!.startsWith(`${dir}/`), `${parts[0]} is under the test's folder`);
	assert.equal(existsSync(parts[0]!), false, "and is gone with it");
});

test("nit 9: without the diff base in the clone, detect.json says the job skipped detection and why", () => {
	for (const base of ["0".repeat(40), ""]) {
		const { args, out } = detect(["about.html"], base);
		assert.deepEqual(args, [], "the detector does not run");
		assert.deepEqual(JSON.parse(out), { skipped: "no_diff_base", base });
	}
});
