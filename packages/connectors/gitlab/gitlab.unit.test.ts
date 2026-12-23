// The GitLab connector's rules (build plan PR-12h, Unit; G-77), through the executor's own request path: requestFor,
// then the adapter's check, then the transport, as executor.ts's request() and send() run every call. The fake GitLab
// keeps GitLab's access rules, so a rule the connector drops shows up as a request the fake answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Action } from "../../core/authority/action.ts";
import { newId } from "../../core/ids.ts";
import { read } from "../../core/tar.ts";
import { type Call, Disallowed, requestFor } from "../../executor/connector.ts";
import { ciCalls } from "../../executor/deploy/ci.ts";
import { FakeGitLab } from "./fake.ts";
import { businessOf, calls, checkRetire, gitlab, NO_PIPELINE_VARIABLES, projectPath, SANDBOX_TOKEN_DAYS } from "./gitlab.ts";

const NOW = Date.parse("2026-12-11T09:00:00Z");
const AUTOMATION = "glpat-automation-a";
const adapter = gitlab({ now: () => NOW });
const m = adapter.parsed;
const day = (days: number) => new Date(NOW + days * 86_400_000).toISOString().slice(0, 10);

function world() {
	const gl = new FakeGitLab({ automationToken: AUTOMATION });
	// The executor's path for one call: the request as built, the adapter's check, then the transport.
	const send = async (c: Call, action: Action | null = null) => {
		const r = requestFor(m, c, AUTOMATION);
		adapter.check?.(r, action);
		return gl.send(r);
	};
	return { gl, send };
}

test("the manifest parses, lists one project edit, and every venture path round-trips", () => {
	assert.equal(m.provider, "gitlab");
	// PR-12e: projects.update, whose only body is the pipeline variables setting (check() below).
	// L56: variables.update changes a license input in place. L140: merge_requests.merge names the reviewed commit alone.
	assert.deepEqual(Object.entries(m.operations).filter(([, op]) => op.method === "PUT").map(([name, op]) => [name, op.path]), [
		["variables.update", "/api/v4/projects/{project}/variables/{key}"],
		["merge_requests.merge", "/api/v4/projects/{project}/merge_requests/{merge_request}/merge"],
		["projects.update", "/api/v4/projects/{project}"],
	]);
	const b = newId("business");
	assert.equal(businessOf(projectPath(b)), b);
	assert.equal(businessOf("ventures/42"), null);
});

test("a project is created private, and the executor refuses any other visibility (G-77)", async () => {
	const { gl, send } = world();
	const b = newId("business");
	const p = (await send(calls.createProject(b, gl.group.id))) as { visibility: string };
	assert.equal(p.visibility, "private");
	for (const visibility of ["public", "internal", undefined]) {
		const c = calls.createProject(newId("business"), gl.group.id);
		const { visibility: _, ...rest } = c.body ?? {};
		await assert.rejects(send({ ...c, body: visibility === undefined ? rest : { ...rest, visibility } }), Disallowed, String(visibility));
	}
	assert.equal(gl.projects.size, 1, "no refused project reached GitLab");
});

test("changing a project's visibility is refused by the executor, by route and by body (G-77)", async () => {
	const { gl, send } = world();
	const b = newId("business");
	await send(calls.createProject(b, gl.group.id));
	// GitLab's own route for it, PUT /projects/:id, is the manifest's projects.update, and check() lets it set only the
	// pipeline variables setting: a visibility, alone or beside that setting, is refused.
	const update = (body: Record<string, unknown>): Call => ({ operation: "projects.update", params: { project: projectPath(b) }, query: {}, body, key: null });
	await assert.rejects(send(update({ visibility: "public" })), Disallowed);
	await assert.rejects(send(update({ ...NO_PIPELINE_VARIABLES, visibility: "public" })), Disallowed);
	// A visibility key smuggled into another write is refused too.
	await assert.rejects(send({ ...calls.archive(b), body: { visibility: "public" } }), Disallowed);
	assert.equal([...gl.projects.values()][0]!.visibility, "private");
});

test("the one project edit sets no one as the role that may run a pipeline with variables, and nothing else (PR-12e)", async () => {
	const { gl, send } = world();
	const b = newId("business");
	await send(calls.createProject(b, gl.group.id));
	const update = (body: Record<string, unknown>): Call => ({ operation: "projects.update", params: { project: projectPath(b) }, query: {}, body, key: null });
	for (const body of [
		{},
		{ ci_pipeline_variables_minimum_override_role: "no_one_allowed" },
		{ ...NO_PIPELINE_VARIABLES, ci_pipeline_variables_minimum_override_role: "developer" },
		{ ...NO_PIPELINE_VARIABLES, restrict_user_defined_variables: false },
		{ ...NO_PIPELINE_VARIABLES, name: "renamed" },
		{ ...NO_PIPELINE_VARIABLES, default_branch: "dev" },
	]) {
		await assert.rejects(send(update(body)), Disallowed, JSON.stringify(body));
	}
	assert.equal(((await send(calls.project(b))) as Record<string, unknown>).ci_pipeline_variables_minimum_override_role, "maintainer", "nothing refused reached GitLab");
	const set = (await send(calls.pipelineVariables(b))) as Record<string, unknown>;
	assert.equal(set.ci_pipeline_variables_minimum_override_role, "no_one_allowed");
	assert.equal(((await send(calls.project(b))) as Record<string, unknown>).ci_pipeline_variables_minimum_override_role, "no_one_allowed");
});

test("L140: a merge names the commit that was reviewed and nothing else, a venture's project alone, and GitLab refuses it from a Developer, at another head and with a conflict", async () => {
	const { gl, send } = world();
	const b = newId("business");
	await send(calls.createProject(b, gl.group.id));
	const path = `/api/v4/projects/${encodeURIComponent(projectPath(b))}/merge_requests`;
	const { token } = (await send(calls.sandboxToken(b, "sandbox-b", day(1)))) as { token: string };
	gl.push(token, projectPath(b), "fix", { "README.md": "fixed\n" }, "7".repeat(40));
	await gl.api(token, "POST", path, {}, { source_branch: "fix", target_branch: "main", title: "Fix" });
	const read = async () => (await gl.api(token, "GET", `${path}/1`)) as { sha: string; state: string };
	assert.deepEqual([(await read()).sha, (await read()).state], ["7".repeat(40), "opened"], "the pushed commit keeps the id git gave it");
	const merge = (body: Record<string, unknown> | null, project = projectPath(b)): Call => ({ operation: "merge_requests.merge", params: { project, merge_request: "1" }, query: {}, body, key: null });
	const sha = "7".repeat(40);
	for (const body of [null, {}, { sha: "7777777" }, { sha: "fix" }, { sha, auto_merge: true }, { sha, squash: true }, { sha, should_remove_source_branch: true }]) await assert.rejects(send(merge(body)), Disallowed, JSON.stringify(body));
	await assert.rejects(send(merge({ sha }, "library/starter")), Disallowed);
	await assert.rejects(gl.api(token, "PUT", `${path}/1/merge`, {}, { sha }), { status: 401 }, "a sandbox's own token merges nothing");
	await assert.rejects(send(merge({ sha: "8".repeat(40) })), { status: 409 });
	gl.mergeRequests[0]!.conflict = true;
	await assert.rejects(send(merge({ sha })), { status: 405 });
	gl.mergeRequests[0]!.conflict = false;
	await send(merge({ sha }));
	assert.deepEqual([(await read()).state, ((await gl.api(token, "GET", `/api/v4/projects/${encodeURIComponent(projectPath(b))}/repository/branches/main`)) as { commit: { id: string } }).commit.id], ["merged", sha]);
	await assert.rejects(send(merge({ sha })), { status: 405 }, "merged once");
});

test("a sandbox token for one project cannot read another project", async () => {
	const { gl, send } = world();
	const [a, other] = [newId("business"), newId("business")];
	await send(calls.createProject(a, gl.group.id));
	await send(calls.createProject(other, gl.group.id));
	const minted = (await send(calls.sandboxToken(a, "sandbox-a", day(SANDBOX_TOKEN_DAYS)))) as { token: string; scopes: string[]; access_level: number };
	assert.equal(minted.access_level, 30);
	// Its own project: clone and read.
	assert.ok(gl.clone(minted.token, projectPath(a)).has("main"));
	assert.equal(((await gl.api(minted.token, "GET", `/api/v4/projects/${encodeURIComponent(projectPath(a))}`)) as { path: string }).path, a.toLowerCase());
	// The other venture's project: neither the API nor git sees it.
	await assert.rejects(gl.api(minted.token, "GET", `/api/v4/projects/${encodeURIComponent(projectPath(other))}`), { status: 404 });
	assert.throws(() => gl.clone(minted.token, projectPath(other)), { status: 404 });
});

test("L40: a fake GitLab loaded from another's save keeps its projects, tokens, runners and branches, and its ids go on", async () => {
	const { gl, send } = world();
	const b = newId("business");
	const project = ((await send(calls.createProject(b, gl.group.id))) as { id: number }).id;
	const runner = (await send(calls.projectRunner(project, "runner-b"))) as { id: number };
	const minted = (await send(calls.sandboxToken(b, "sandbox-b", day(1)))) as { token: string };
	gl.push(minted.token, projectPath(b), "change-b", { "index.html": "<p>b</p>" });
	// The executor restarts: a new process makes a new fake from the saved text, as GitLab itself keeps its data.
	const again = new FakeGitLab({ automationToken: AUTOMATION }).load(gl.save());
	assert.equal(((await again.api(AUTOMATION, "GET", `/api/v4/projects/${encodeURIComponent(projectPath(b))}`)) as { id: number }).id, project);
	assert.deepEqual(again.clone(minted.token, projectPath(b)).get("change-b"), { "index.html": "<p>b</p>" });
	assert.deepEqual(again.runners.map((r) => r.id), [runner.id]);
	// A new object takes an id no saved one has.
	const other = ((await again.send(requestFor(m, calls.createProject(newId("business"), again.group.id), AUTOMATION))) as { id: number }).id;
	assert.ok(other > Math.max(project, runner.id), `${other} reuses a saved id`);
});

test("the executor mints only a project token within the sandbox's scope, role and expiry", async () => {
	const { gl, send } = world();
	const b = newId("business");
	await send(calls.createProject(b, gl.group.id));
	const base = calls.sandboxToken(b, "sandbox-b", day(1));
	const refused: [string, Record<string, unknown>][] = [
		["an admin scope", { ...base.body, scopes: ["api", "sudo"] }],
		["a runner scope", { ...base.body, scopes: ["create_runner"] }],
		["Maintainer", { ...base.body, access_level: 40 }],
		["Owner", { ...base.body, access_level: 50 }],
		["no expiry", { name: "sandbox-b", scopes: ["api"], access_level: 30 }],
		["a year", { ...base.body, expires_at: day(365) }],
		["yesterday", { ...base.body, expires_at: day(-1) }],
		["another field", { ...base.body, user_id: 1 }],
	];
	for (const [why, body] of refused) await assert.rejects(send({ ...base, body }), Disallowed, why);
	// A group token, which would reach every venture's project, has no route at all.
	assert.throws(() => requestFor(m, { operation: "group_tokens.create", params: {}, query: {}, body: {}, key: null }, AUTOMATION), Disallowed);
	assert.equal(gl.tokens.length, 1, "only the automation token exists");
});

test("a call names its venture's project by path, and an action's call only its own business's", async () => {
	const { gl, send } = world();
	const [a, other] = [newId("business"), newId("business")];
	await send(calls.createProject(a, gl.group.id));
	const asNumber: Call = { ...calls.project(a), params: { project: String([...gl.projects.keys()][0]) } };
	await assert.rejects(send(asNumber), Disallowed);
	const action = { kind: "mail.send", business: other } as unknown as Action;
	await assert.rejects(send(calls.sandboxToken(a, "sandbox-c", day(1)), action), Disallowed);
	await assert.rejects(send(calls.createProject(newId("business"), gl.group.id), action), Disallowed);
});

test("the fake answers each project with its own group's path: a venture's under ventures/, a library item's under library/", async () => {
	const gl = new FakeGitLab({ automationToken: AUTOMATION, libraryToken: "glpat-library-a" });
	const b = newId("business");
	const venture = (await gl.send(requestFor(m, calls.createProject(b, gl.group.id), AUTOMATION))) as { id: number; path_with_namespace: string };
	assert.equal(venture.path_with_namespace, projectPath(b));
	const item = gl.libraryProject("brand-kit-a", { "README.md": "# kit\n" });
	const read = (await gl.api("glpat-library-a", "GET", `/api/v4/projects/${encodeURIComponent("library/brand-kit-a")}`)) as { id: number; path_with_namespace: string };
	assert.deepEqual([read.id, read.path_with_namespace], [item.id, "library/brand-kit-a"]);
});

test("a runner is a project runner locked to its project, and no route moves it to another", async () => {
	const { gl, send } = world();
	const b = newId("business");
	const p = (await send(calls.createProject(b, gl.group.id))) as { id: number };
	await send(calls.projectRunner(p.id, "runner-b"));
	assert.deepEqual(gl.runners.map((r) => [r.projects, r.locked]), [[[p.id], true]]);
	const base = calls.projectRunner(p.id, "runner-x");
	for (const body of [{ ...base.body, runner_type: "instance_type" }, { ...base.body, runner_type: "group_type" }, { ...base.body, locked: false }, { ...base.body, maintenance_note: "x" }]) await assert.rejects(send({ ...base, body }), Disallowed);
	assert.throws(() => requestFor(m, { operation: "runners.enable", params: { project: projectPath(b) }, query: {}, body: { runner_id: 1 }, key: null }, AUTOMATION), Disallowed);
	assert.equal(gl.runners.length, 1);
});

test("L56: a runner is deleted by its id only under a gitlab.create_project, and the fake deletes it once", async () => {
	const { gl, send } = world();
	const b = newId("business");
	const p = (await send(calls.createProject(b, gl.group.id))) as { id: number };
	const made = (await send(calls.projectRunner(p.id, "runner-b"))) as { id: number };
	assert.deepEqual(((await send(calls.projectRunners(b))) as { id: number; description: string; runner_type: string }[]).map((r) => [r.id, r.description, r.runner_type]), [[made.id, "runner-b", "project_type"]]);
	for (const action of [null, { kind: "gitlab.sandbox_token", business: b } as unknown as Action]) await assert.rejects(send(calls.deleteRunner(made.id), action), /deleted only by its business's gitlab.create_project/);
	assert.equal(gl.runners.length, 1);
	const create = { kind: "gitlab.create_project", business: b } as unknown as Action;
	await send(calls.deleteRunner(made.id), create);
	assert.equal(gl.runners.length, 0);
	await assert.rejects(send(calls.deleteRunner(made.id), create), /404/);
});

test("L56: a license input is created, then updated in place with only its value, protected and masked, and never deleted", async () => {
	const { gl, send } = world();
	const b = newId("business");
	await send(calls.createProject(b, gl.group.id));
	const variables = () => gl.projects.get([...gl.projects.keys()][0]!)?.variables;
	const at = (key: string, method: "PUT" | "DELETE", body: Record<string, unknown> | null): Call => ({ operation: method === "PUT" ? "variables.update" : "variables.delete", params: { project: projectPath(b), key }, query: {}, body, key: null });
	await send({ operation: "variables.create", params: { project: projectPath(b) }, query: {}, body: { key: "OFFICE_LICENSE_EXCEPTIONS", value: "[]", protected: false, masked: false }, key: null });
	await send(at("OFFICE_LICENSE_EXCEPTIONS", "PUT", { value: '["left-pad@1.3.0"]', protected: false, masked: false }));
	assert.equal(variables()?.get("OFFICE_LICENSE_EXCEPTIONS"), '["left-pad@1.3.0"]');
	assert.equal(m.operations["variables.update"]?.method, "PUT");
	assert.equal(m.operations["variables.delete"], undefined, "the manifest lists no variable delete");
	const r = (method: "PUT" | "DELETE", key: string, body: Record<string, unknown> | null) => requestFor({ ...m, operations: { ...m.operations, "variables.delete": { effect: "write", method: "DELETE", host: "gitlab.office.internal", path: "/api/v4/projects/{project}/variables/{key}", query: {} } } }, at(key, method, body), AUTOMATION);
	assert.throws(() => adapter.check?.(r("DELETE", "OFFICE_LICENSE_EXCEPTIONS", null), null), /never deletes a CI variable/);
	for (const extra of [{ environment_scope: "review/*" }, { variable_type: "file" }, { key: "OFFICE_LICENSES_ALLOWED" }])
		assert.throws(() => adapter.check?.(r("PUT", "OFFICE_LICENSE_EXCEPTIONS", { value: "[]", ...extra }), null), Disallowed, JSON.stringify(extra));
	assert.throws(() => adapter.check?.(r("PUT", "STRIPE_SECRET_KEY", { value: "sk" }), null), Disallowed);
	assert.throws(() => adapter.check?.(r("PUT", "OFFICE_LICENSE_EXCEPTIONS", { value: 1 }), null), Disallowed);
	await assert.rejects(gl.send(requestFor(m, at("OFFICE_LICENSES_ALLOWED", "PUT", { value: "MIT" }), AUTOMATION)), /404/, "the fake updates only a variable that exists");
});

test("the adapter sends no action's write: no action kind maps to GitLab yet", () => {
	assert.throws(() => adapter.write({ kind: "mail.send", business: newId("business") } as unknown as Action, "k"), Disallowed);
	assert.equal(adapter.writesWithoutCapability, undefined);
});

test("L147: only a venture's teardown archives its project and removes its runner, and it reads and changes no other project", async () => {
	const { gl, send } = world();
	const [b, other] = [newId("business"), newId("business")];
	const p = (await send(calls.createProject(b, gl.group.id))) as { id: number };
	const runner = (await send(calls.projectRunner(p.id, "job-a"))) as { id: number };
	await assert.rejects(send(calls.archive(b)), Disallowed, "no other sender archives a project");
	await assert.rejects(send(calls.deleteRunner(runner.id)), Disallowed);
	const of = (c: Call) => requestFor(m, c, AUTOMATION);
	for (const c of [calls.project(b), calls.projectRunners(b), calls.deleteRunner(runner.id), calls.archive(b)]) assert.doesNotThrow(() => checkRetire(of(c), b), c.operation);
	for (const c of [calls.project(other), calls.projectRunners(other), calls.archive(other), { ...calls.archive(b), body: { visibility: "public" } }, calls.pipelineVariables(b), calls.jobs(b, "pending"), calls.projectRunner(p.id, "job-a"), ciCalls.archive(b, "a".repeat(40))]) assert.throws(() => checkRetire(of(c), b), Disallowed, c.operation);
});

test("L141: an archive names a commit id, never a branch, and holds that commit's files in one folder", async () => {
	const { gl, send } = world();
	const b = newId("business");
	const p = (await send(calls.createProject(b, gl.group.id))) as { id: number };
	const [commit, files] = [...gl.projects.get(p.id)!.commits!][0]!;
	const { entries } = read((await send(ciCalls.archive(b, commit))) as Buffer);
	const root = `${b.toLowerCase()}-${commit}-${commit}`;
	assert.deepEqual(entries.map((e) => [e.path, e.body.toString()]), Object.entries(files).map(([path, body]) => [`${root}/${path}`, body]));
	for (const sha of ["main", commit.slice(0, 12), "", `${commit}0`]) await assert.rejects(send(ciCalls.archive(b, sha)), Disallowed, sha);
	const { query: _, ...none } = ciCalls.archive(b, commit);
	await assert.rejects(send({ ...none, query: {} }), Disallowed);
});
