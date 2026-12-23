// Build plan PR-12e's sandbox items against the fake GitLab: a developer sandbox holds one venture's repository and a
// token scoped to it, and cannot read another venture's; G-80's PR-12e part: impeccable runs with live mode off, from the
// engine the image baked.
//   node --test packages/runner/sandbox/sandbox.unit.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeGitLab, GitLabError } from "../../connectors/gitlab/fake.ts";
import { calls, gitlab, MANIFEST, projectPath } from "../../connectors/gitlab/gitlab.ts";
import { parseManifest } from "../../core/connector/manifest.ts";
import { type BusinessId, newId } from "../../core/ids.ts";
import { direct } from "../../executor/infra/send.ts";
import { checkSandbox, openSandbox, type SandboxToken, sandboxFor } from "./sandbox.ts";

const NOW = Date.parse("2026-12-11T09:00:00Z");
const clock = () => NOW;
const AUTOMATION = "glpat-automation-a";

function venturesOnGitLab() {
	const gl = new FakeGitLab({ automationToken: AUTOMATION });
	const m = parseManifest(MANIFEST);
	if (!m.ok) throw new Error(m.errors.join("; "));
	const send = direct(m.value, gl, { credential: () => AUTOMATION, stopped: () => false, check: gitlab({ now: () => NOW }).check });
	const a = newId("business") as BusinessId;
	const b = newId("business") as BusinessId;
	// The executor mints a sandbox token on the venture's own project, as PR-12h's tokens.create allows.
	const mint = async (business: BusinessId): Promise<SandboxToken> => {
		const t = (await send(calls.sandboxToken(business, `sandbox-${business.slice(-6)}`, "2026-12-15"))) as { token: string; expires_at: string };
		return { project: projectPath(business), value: t.token, expires_at: t.expires_at };
	};
	return { gl, send, a, b, mint };
}

test("a developer sandbox clones and pushes to its venture's repository and cannot read another venture's", async () => {
	const w = venturesOnGitLab();
	for (const v of [w.a, w.b]) await w.send(calls.createProject(v, w.gl.group.id));
	const s = await openSandbox(w.mint, { kind: "developer", business: w.a }, clock);
	assert.equal(s.repository, projectPath(w.a));
	const token = s.env.GITLAB_TOKEN!;
	assert.ok(w.gl.clone(token, s.repository).has("main"));
	w.gl.push(token, s.repository, "fix", { "README.md": "fixed\n" });
	assert.throws(() => w.gl.clone(token, projectPath(w.b)), (e: unknown) => e instanceof GitLabError && e.status === 404);
	assert.throws(() => w.gl.push(token, projectPath(w.b), "x", { a: "b" }), (e: unknown) => e instanceof GitLabError && e.status === 404);
	await assert.rejects(w.gl.api(token, "GET", `/api/v4/projects/${encodeURIComponent(projectPath(w.b))}`), (e: unknown) => e instanceof GitLabError && e.status === 404);
});

test("checkSandbox refuses another venture's repository, any other credential, another host, a token outside its expiry and impeccable switched on", async () => {
	const w = venturesOnGitLab();
	await w.send(calls.createProject(w.a, w.gl.group.id));
	const token = await w.mint(w.a);
	const good = sandboxFor({ kind: "designer", business: w.a, token });
	assert.deepEqual(checkSandbox(good, token, clock), []);
	const reasons = (s: typeof good, t: SandboxToken = token) => checkSandbox(s, t, clock).map((p) => p.reason);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, GITLAB_HOST: "gitlab.com" } }), ["gitlab_host"]);
	// The token has expired, outlives the sandbox's week, or has no expiry GitLab would accept.
	for (const expires_at of ["2026-12-11", "2026-12-19", "", "never", "2026-12-15T00:00:00Z"]) assert.deepEqual(reasons(good, { ...token, expires_at }), ["token_expiry"], expires_at);
	assert.deepEqual(reasons(good, { ...token, expires_at: "2026-12-18" }), []);
	assert.deepEqual(reasons({ ...good, repository: projectPath(w.b), env: { ...good.env, CI_PROJECT_PATH: projectPath(w.b) } }), ["other_venture", "token_scope"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, CI_PROJECT_PATH: projectPath(w.b) } }), ["other_venture"]);
	assert.deepEqual(reasons(good, { ...token, project: projectPath(w.b) }), ["token_scope"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, GITLAB_TOKEN: AUTOMATION } }), ["token_scope"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, AZURE_CLIENT_SECRET: "x" } }), ["extra_env"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, STRIPE_SECRET_KEY: "sk_live_x" } }), ["extra_env"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, IMPECCABLE_LIVE_COPY_AGENT: "claude" } }), ["impeccable_switch"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, DO_NOT_TRACK: "0" } }), ["impeccable_switch"]);
	// The engine the image baked, never one the sandbox could fetch or write.
	assert.deepEqual(reasons({ ...good, env: { ...good.env, IMPECCABLE_BIN: "/work/.impeccable/bin/impeccable" } }), ["impeccable_switch"]);
	const { IMPECCABLE_BIN: _, ...unbaked } = good.env;
	assert.deepEqual(reasons({ ...good, env: unbaked }), ["impeccable_switch"]);
	await assert.rejects(openSandbox(async () => ({ ...token, project: projectPath(w.b) }), { kind: "developer", business: w.a }, clock), /sandbox refused/);
	await assert.rejects(openSandbox(w.mint, { kind: "developer", business: w.a }, () => Date.parse("2026-12-15T00:00:00Z")), /sandbox refused: .*expires/);
});

test("every sandbox runs impeccable with live mode, telemetry and the update check off, from the baked engine (G-80)", async () => {
	const w = venturesOnGitLab();
	await w.send(calls.createProject(w.a, w.gl.group.id));
	for (const kind of ["developer", "designer", "qa"] as const) {
		const s = await openSandbox(w.mint, { kind, business: w.a }, clock);
		assert.equal(s.env.IMPECCABLE_LIVE_COPY_AGENT, "off");
		assert.equal(s.env.DO_NOT_TRACK, "1");
		assert.equal(s.env.IMPECCABLE_NO_TELEMETRY, "1");
		assert.equal(s.env.IMPECCABLE_NO_UPDATE_CHECK, "1");
		assert.equal(s.env.IMPECCABLE_BIN, "/opt/impeccable/bin/impeccable");
	}
});
