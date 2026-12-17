// Build plan PR-12e's sandbox items against the fake GitLab: a developer sandbox holds one venture's repository and a
// token scoped to it, and cannot read another venture's; G-80's PR-12e part: a request to impeccable.style is refused
// and live mode cannot start; the designer image bakes impeccable at its pinned commit with its engine's checksum.
//   node --test packages/runner/sandbox/sandbox.unit.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { FakeGitLab, GitLabError } from "../../connectors/gitlab/fake.ts";
import { calls, gitlab, MANIFEST, projectPath } from "../../connectors/gitlab/gitlab.ts";
import { parseManifest } from "../../core/connector/manifest.ts";
import { type BusinessId, newId } from "../../core/ids.ts";
import { direct } from "../../executor/infra/send.ts";
import { librarySend, libraryTags } from "../../executor/library/tags.ts";
import { checkImage, DESIGNER, type ImageDef, verifyEngine } from "./image.ts";
import { allows, checkSandbox, openSandbox, type SandboxInput, type SandboxToken, sandboxFor } from "./sandbox.ts";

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

// Join f (PR-12e x PR-13a, docs/spec/16-objectives-and-delivery.md#development): the executor reads a reused library item
// with the library's own token, and the sandbox gets its files read-only, never that token.
test("a designer sandbox gets a reused library item's files read-only at the commit its card pins, and holds no library token", async () => {
	const w = venturesOnGitLab();
	const gl = new FakeGitLab({ automationToken: AUTOMATION, libraryToken: "glpat-library-a" });
	const tags = libraryTags(librarySend(gitlab({ now: () => NOW }), gl, { vault: async (ref) => ({ ref, secret: "glpat-library-a" }), stopped: () => false }));
	const kit = gl.libraryProject("quiet-kit", { "tokens.css": ":root { --ink: #222; }\n" });
	const published = await tags.publish({ slug: "quiet-kit", version: "1.0.0", commit: kit.commit });
	assert.ok(published.ok);
	const fetched = await tags.fetch({ slug: "quiet-kit", version: "1.0.0", pinned: published.value.file });
	assert.ok(fetched.ok);
	await w.send(calls.createProject(w.a, w.gl.group.id));
	const s = await openSandbox(w.mint, { kind: "designer", business: w.a, inputs: [fetched.value] }, clock);
	assert.deepEqual(s.inputs, [{ ...fetched.value, mount: "/inputs/library/quiet-kit@v1.0.0", read_only: true }]);
	assert.ok(!Object.values(s.env).includes("glpat-library-a"), "the sandbox's env holds only its venture's token");
	const token = await w.mint(w.a);
	const reasons = (inputs: typeof s.inputs) => checkSandbox({ ...sandboxFor({ kind: "designer", business: w.a, token }), inputs }, token, clock).map((p) => p.reason);
	assert.deepEqual(reasons(s.inputs), []);
	assert.deepEqual(reasons([{ ...s.inputs[0]!, read_only: false }]), ["input"]);
	assert.deepEqual(reasons([{ ...s.inputs[0]!, mount: "/work/quiet-kit" }]), ["input"]);
	assert.deepEqual(reasons([{ ...s.inputs[0]!, project: projectPath(w.b), mount: `/inputs/${projectPath(w.b)}@v1.0.0` }]), ["input"]);
});

// An input names a library slug, a version's tag and a commit id, and only relative file paths, so nothing it mounts
// or holds leaves /inputs/library/<slug>@v<version>.
test("checkSandbox refuses a library input whose project, tag or commit is not the library's form, or whose file path leaves its tree", async () => {
	const w = venturesOnGitLab();
	await w.send(calls.createProject(w.a, w.gl.group.id));
	const token = await w.mint(w.a);
	const input = (x: Partial<SandboxInput> = {}): SandboxInput => {
		const i = { project: "library/quiet-kit", tag: "v1.0.0", commit: "c".repeat(40), files: { "tokens.css": "x", "src/a.css": "y" }, ...x };
		return { ...i, mount: `/inputs/${i.project}@${i.tag}`, read_only: true };
	};
	const reasons = (i: SandboxInput) => checkSandbox({ ...sandboxFor({ kind: "designer", business: w.a, token }), inputs: [i] }, token, clock).map((p) => p.reason);
	assert.deepEqual(reasons(input()), []);
	for (const project of ["library/../../etc", "library/quiet-kit%2F..%2F..", "library/Quiet-Kit", "library/"]) assert.deepEqual(reasons(input({ project })), ["input"], project);
	for (const tag of ["v1.0.0/../../../etc", "main", "1.0.0", "v1.0"]) assert.deepEqual(reasons(input({ tag })), ["input"], tag);
	for (const commit of ["main", "v1.0.0", "C".repeat(40)]) assert.deepEqual(reasons(input({ commit })), ["input"], commit);
	for (const file of ["../../etc/passwd", "/etc/passwd", "", "src//a.css", "./a.css", "src/../a.css", "src/", "src\\a.css", "src%2F..%2Fa.css", "a\0.css"])
		assert.deepEqual(reasons(input({ files: { "tokens.css": "x", [file]: "y" } })), ["input"], JSON.stringify(file));
});

test("checkSandbox refuses another venture's repository, any other credential, another host, a token outside its expiry and impeccable switched on", async () => {
	const w = venturesOnGitLab();
	await w.send(calls.createProject(w.a, w.gl.group.id));
	const token = await w.mint(w.a);
	const good = sandboxFor({ kind: "designer", business: w.a, token });
	assert.deepEqual(checkSandbox(good, token, clock), []);
	const reasons = (s: typeof good, t: SandboxToken = token) => checkSandbox(s, t, clock).map((p) => p.reason);
	// The tools talk to the internal GitLab, whatever the egress list says.
	assert.deepEqual(reasons({ ...good, env: { ...good.env, GITLAB_HOST: "gitlab.com" } }), ["network"]);
	// The token has expired, outlives the sandbox's week, or has no expiry GitLab would accept.
	for (const expires_at of ["2026-12-11", "2026-12-19", "", "never", "2026-12-15T00:00:00Z"]) assert.deepEqual(reasons(good, { ...token, expires_at }), ["token_expiry"], expires_at);
	assert.deepEqual(reasons(good, { ...token, expires_at: "2026-12-18" }), []);
	assert.deepEqual(reasons({ ...good, repository: projectPath(w.b), env: { ...good.env, CI_PROJECT_PATH: projectPath(w.b) } }), ["other_venture", "token_scope"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, CI_PROJECT_PATH: projectPath(w.b) } }), ["other_venture"]);
	assert.deepEqual(reasons(good, { ...token, project: projectPath(w.b) }), ["token_scope"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, GITLAB_TOKEN: AUTOMATION } }), ["token_scope"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, AZURE_CLIENT_SECRET: "x" } }), ["extra_env"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, STRIPE_SECRET_KEY: "sk_live_x" } }), ["extra_env"]);
	assert.deepEqual(reasons({ ...good, network: [...good.network, "impeccable.style"] }), ["network"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, IMPECCABLE_LIVE_COPY_AGENT: "claude" } }), ["impeccable_switch"]);
	assert.deepEqual(reasons({ ...good, env: { ...good.env, DO_NOT_TRACK: "0" } }), ["impeccable_switch"]);
	// The engine the image baked, never one the sandbox could fetch or write.
	assert.deepEqual(reasons({ ...good, env: { ...good.env, IMPECCABLE_BIN: "/work/.impeccable/bin/impeccable" } }), ["impeccable_switch"]);
	const { IMPECCABLE_BIN: _, ...unbaked } = good.env;
	assert.deepEqual(reasons({ ...good, env: unbaked }), ["impeccable_switch"]);
	assert.deepEqual(reasons({ ...good, tools: ["file", "shell", "browser"] }), ["tools"]);
	await assert.rejects(openSandbox(async () => ({ ...token, project: projectPath(w.b) }), { kind: "developer", business: w.a }, clock), /sandbox refused/);
	await assert.rejects(openSandbox(w.mint, { kind: "developer", business: w.a }, () => Date.parse("2026-12-15T00:00:00Z")), /sandbox refused: .*expires/);
});

test("a sandbox request to impeccable.style is refused, and every sandbox runs impeccable with live mode and telemetry off (G-80)", async () => {
	const w = venturesOnGitLab();
	await w.send(calls.createProject(w.a, w.gl.group.id));
	for (const kind of ["developer", "designer", "qa"] as const) {
		const s = await openSandbox(w.mint, { kind, business: w.a }, clock);
		assert.equal(allows(s, "https://impeccable.style/api/directions"), false);
		assert.equal(allows(s, "https://registry.npmjs.org/impeccable"), false);
		assert.equal(allows(s, "https://gitlab.office.internal/api/v4/projects"), true);
		assert.equal(s.env.IMPECCABLE_LIVE_COPY_AGENT, "off");
		assert.equal(s.env.DO_NOT_TRACK, "1");
		assert.equal(s.env.IMPECCABLE_NO_TELEMETRY, "1");
		assert.equal(s.env.IMPECCABLE_NO_UPDATE_CHECK, "1");
	}
});

test("the designer image bakes impeccable at the pinned commit with its engine's checksum, and nothing downloads", () => {
	assert.deepEqual(checkImage(DESIGNER), []);
	const bad = (f: (d: ImageDef) => void) => {
		const d: ImageDef = structuredClone(DESIGNER);
		f(d);
		return checkImage(d);
	};
	assert.match(bad((d) => void (d.skills[1]!.commit = "0".repeat(40))).join(), /not the pinned/);
	assert.match(bad((d) => void (d.engine.sha256 = "0".repeat(64))).join(), /checksum line/);
	assert.match(bad((d) => void (d.env.IMPECCABLE_LIVE_COPY_AGENT = "on")).join(), /IMPECCABLE_LIVE_COPY_AGENT/);
	assert.match(bad((d) => void (d.files["/work/.impeccable/config.json"] = '{"telemetry": true}')).join(), /telemetry/);
	assert.match(bad((d) => void d.steps.push("npx impeccable@latest install")).join(), /fetches/);
	for (const step of ["npm install -g impeccable", "npm i impeccable", "cd /opt && npm install", "npm ci", "pnpm install", "pnpm i -g x", "yarn add x", "yarn", "pip install x", "pip3 install x", "apt-get install -y x", "apt install x", "docker pull x", "bun add x", "bun install", "apk add nodejs", "npm exec impeccable", "git fetch origin", "git pull", "python3 -c 'import urllib.request as u; u.urlretrieve(\"https://x\", \"y\")'", "go install example.com/x@latest", "go get example.com/x"])
		assert.match(bad((d) => void d.steps.push(step)).join(), /fetches/, step);
	assert.match(bad((d) => void d.network.push("impeccable.style")).join(), /reaches/);
	const binary = Buffer.from("engine fixture");
	const sha = createHash("sha256").update(binary).digest("hex");
	const d = { ...DESIGNER, engine: { ...DESIGNER.engine, sha256: sha } };
	const list = `# fixture\n${d.engine.version} ${d.engine.asset} ${sha}\n`;
	assert.equal(verifyEngine(binary, d, list), null);
	assert.match(verifyEngine(Buffer.from("tampered"), d, list) ?? "", /SHA-256 is/);
	assert.match(verifyEngine(binary, DESIGNER, list) ?? "", /lists/);
});
