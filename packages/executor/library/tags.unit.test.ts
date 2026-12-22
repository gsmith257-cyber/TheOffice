// The library group's tags (build plan PR-13a, Unit: moving or deleting a published tag is refused; gate G-82). Every
// call goes through `direct`, the executor's request path, with the GitLab connector's check and the library group's
// own token. Our code refuses first; the fake GitLab, which keeps GitLab's protected-tag rules, refuses again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeGitLab } from "../../connectors/gitlab/fake.ts";
import { calls, check, gitlab, HOST, libraryCalls, libraryPath } from "../../connectors/gitlab/gitlab.ts";
import { newId } from "../../core/ids.ts";
import { Disallowed, guard, type Request } from "../connector.ts";
import { direct } from "../infra/send.ts";
import { librarySend, libraryTags, tagFile } from "./tags.ts";

const AUTOMATION = "glpat-automation-a";
const LIBRARY = "glpat-library-a";
const adapter = gitlab({ now: () => Date.parse("2026-12-12T09:00:00Z") });
const m = adapter.parsed;
const enc = (p: string) => encodeURIComponent(p);

function world() {
	const gl = new FakeGitLab({ automationToken: AUTOMATION, libraryToken: LIBRARY });
	const send = librarySend(adapter, gl, { vault: async (ref) => ({ ref, secret: ref === "platform/gitlab-library-token" ? LIBRARY : AUTOMATION }), stopped: () => false });
	const starter = gl.libraryProject("site-starter", { "index.html": "<h1>{{business_name}}</h1>\n" });
	const repo = gl.repos.get(starter.id)!;
	const writes = () => gl.received.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path}`);
	// A sandbox's git token on the project: a Developer that may push (build plan PR-12e's sandboxes).
	const developer = async () =>
		String(((await gl.api(LIBRARY, "POST", `/api/v4/projects/${enc("library/site-starter")}/access_tokens`, {}, { name: "sandbox-a", scopes: ["read_repository", "write_repository"], access_level: 30, expires_at: "2026-12-19" })) as { token: string }).token);
	return { gl, send, tags: libraryTags(send), starter, repo, writes, developer };
}
const raw = (method: Request["method"], path: string, body: Record<string, unknown> | null = null): Request => ({ method, host: HOST, path, query: {}, body, key: null, credential: LIBRARY });

test("publish tags a library project's commit, protects the tag so nobody may create, move or delete it, and a retry sends no write", async () => {
	const { tags, starter, repo, writes } = world();
	const r = await tags.publish({ slug: "site-starter", version: "1.0.0", commit: starter.commit });
	assert.deepEqual(r, { ok: true, value: { project: "library/site-starter", tag: "v1.0.0", commit: starter.commit, file: tagFile("site-starter", "1.0.0", starter.commit) } });
	assert.match(r.ok ? r.value.file.sha256 : "", /^[0-9a-f]{64}$/);
	assert.equal(repo.tags.get("v1.0.0"), starter.commit);
	assert.equal(repo.protectedTags.get("v1.0.0"), 0);
	const sent = writes();
	assert.deepEqual(sent, [`POST /api/v4/projects/${enc("library/site-starter")}/repository/tags`, `POST /api/v4/projects/${enc("library/site-starter")}/protected_tags`]);
	assert.deepEqual(await tags.publish({ slug: "site-starter", version: "1.0.0", commit: starter.commit }), r);
	assert.deepEqual(writes(), sent, "a second publish of the same tag at the same commit writes nothing");
});

test("a publish cut off between the tag and its protection protects it on the retry", async () => {
	const { send, tags, starter, repo } = world();
	await send(libraryCalls.createTag("site-starter", "v1.0.0", starter.commit));
	assert.equal(repo.protectedTags.has("v1.0.0"), false);
	assert.ok((await tags.publish({ slug: "site-starter", version: "1.0.0", commit: starter.commit })).ok);
	assert.equal(repo.protectedTags.get("v1.0.0"), 0);
});

test("a retried publish reads its own tag's protection, so a project with 25 protected tags, more than one page of GitLab's list, protects nothing twice", async () => {
	const { gl, tags, starter, writes } = world();
	for (let i = 0; i < 25; i++) assert.ok((await tags.publish({ slug: "site-starter", version: `1.${i}.0`, commit: starter.commit })).ok);
	const path = `/api/v4/projects/${enc("library/site-starter")}/protected_tags`;
	assert.equal(((await gl.api(LIBRARY, "GET", path)) as unknown[]).length, 20, "GitLab's list holds 20 a page");
	assert.equal(((await gl.api(LIBRARY, "GET", path, { page: "2" })) as unknown[]).length, 5);
	const before = writes();
	assert.ok((await tags.publish({ slug: "site-starter", version: "1.24.0", commit: starter.commit })).ok);
	assert.deepEqual(writes(), before);
});

test("an existing protection is accepted only when nobody may create the tag: a weaker one is refused, and the executor never changes it", async () => {
	const { gl, tags, starter, writes } = world();
	const path = `/api/v4/projects/${enc("library/site-starter")}`;
	await gl.api(LIBRARY, "POST", `${path}/repository/tags`, {}, { tag_name: "v1.0.0", ref: starter.commit });
	await gl.api(LIBRARY, "POST", `${path}/protected_tags`, {}, { name: "v1.0.0", create_access_level: 40 });
	const before = writes();
	assert.deepEqual(await tags.publish({ slug: "site-starter", version: "1.0.0", commit: starter.commit }), { ok: false, reason: "weak_protection", commit: starter.commit });
	assert.deepEqual(writes(), before);
});

test("an existing protection means nobody may create only as one rule at level 0 that names no user, group or deploy key (p38, p39)", async () => {
	const { send, starter } = world();
	// GitLab's answer for the tag's protection, as its API lists the rules.
	const answering = (levels: object[]): typeof send => async (call) => (call.operation === "library.protected_tags.get" ? { name: "v", create_access_levels: levels } : send(call));
	const publish = (levels: object[], version: string) => libraryTags(answering(levels)).publish({ slug: "site-starter", version, commit: starter.commit });
	const nobody = { access_level: 0, user_id: null, group_id: null, deploy_key_id: null };
	assert.ok((await publish([nobody], "1.0.0")).ok);
	const weak = [[{ ...nobody, user_id: 7 }], [{ ...nobody, group_id: 7 }], [{ ...nobody, deploy_key_id: 7 }], [nobody, { ...nobody, access_level: 40 }]];
	for (const [i, levels] of weak.entries()) assert.deepEqual(await publish(levels, `1.${i + 1}.0`), { ok: false, reason: "weak_protection", commit: starter.commit }, JSON.stringify(levels));
});

test("a tag created between the read and the create answers 400 or 405; the publish reads it again, protects it at the same commit and refuses another commit as tag_exists", async () => {
	for (const status of [400, 405]) {
		const { gl, send, starter, repo, developer } = world();
		const path = `/api/v4/projects/${enc("library/site-starter")}`;
		const dev = await developer();
		gl.push(dev, "library/site-starter", "main", { "index.html": "<h1>other</h1>\n" });
		const other = repo.heads.get("main")!;
		// Another publisher's create lands first; GitLab answers ours with `status`.
		const racing = (at: string): typeof send => async (call) => {
			if (call.operation !== "library.tags.create") return send(call);
			await gl.api(LIBRARY, "POST", `${path}/repository/tags`, {}, { tag_name: (call.body as { tag_name: string }).tag_name, ref: at });
			throw Object.assign(new Error(`gitlab: ${status}`), { status });
		};
		assert.ok((await libraryTags(racing(starter.commit)).publish({ slug: "site-starter", version: "1.0.0", commit: starter.commit })).ok, `${status}`);
		assert.equal(repo.protectedTags.get("v1.0.0"), 0);
		assert.deepEqual(await libraryTags(racing(other)).publish({ slug: "site-starter", version: "1.1.0", commit: starter.commit }), { ok: false, reason: "tag_exists", commit: other });
	}
});

test("moving a published tag is refused: our code answers tag_exists and sends nothing, and GitLab refuses the move too", async () => {
	const { gl, tags, starter, repo, writes, developer } = world();
	assert.ok((await tags.publish({ slug: "site-starter", version: "1.0.0", commit: starter.commit })).ok);
	const dev = await developer();
	gl.push(dev, "library/site-starter", "main", { "index.html": "<h1>changed</h1>\n" });
	const moved = repo.heads.get("main")!;
	assert.notEqual(moved, starter.commit);
	const before = writes();
	assert.deepEqual(await tags.publish({ slug: "site-starter", version: "1.0.0", commit: moved }), { ok: false, reason: "tag_exists", commit: starter.commit });
	assert.deepEqual(writes(), before, "nothing is written after the read");
	// The second wall: GitLab itself, reached without our code.
	const path = `/api/v4/projects/${enc("library/site-starter")}`;
	await assert.rejects(gl.api(LIBRARY, "POST", `${path}/repository/tags`, {}, { tag_name: "v1.0.0", ref: moved }), { status: 400 });
	assert.throws(() => gl.pushTag(dev, "library/site-starter", "v1.0.0", moved), /not allowed to change existing tags/);
	assert.equal(repo.tags.get("v1.0.0"), starter.commit);
});

test("deleting a published tag is refused: the manifest lists no DELETE, the check refuses one, and GitLab refuses it under create_access_level 0", async () => {
	const { gl, tags, starter, repo, developer } = world();
	assert.ok((await tags.publish({ slug: "site-starter", version: "1.0.0", commit: starter.commit })).ok);
	const path = `/api/v4/projects/${enc("library/site-starter")}`;
	for (const p of [`${path}/repository/tags/v1.0.0`, `${path}/protected_tags/v1.0.0`]) {
		assert.throws(() => guard(m, raw("DELETE", p)), Disallowed, "the manifest lists no such route");
		assert.throws(() => adapter.check!(raw("DELETE", p), null), /never deleted/);
	}
	assert.ok(!Object.values(m.operations).some((op) => op.method === "DELETE" && /tags/.test(op.path)));
	await assert.rejects(gl.api(LIBRARY, "DELETE", `${path}/repository/tags/v1.0.0`), /not allowed to delete this protected tag/);
	const dev = await developer();
	assert.throws(() => gl.pushTag(dev, "library/site-starter", "v1.0.0", null), /only delete protected tags using the web interface/);
	assert.equal(repo.tags.get("v1.0.0"), starter.commit);
});

test("a tag that is not v<semver>, a tag made from a branch, and a protection anyone may create under are refused before anything leaves", async () => {
	const { gl, send, tags, starter } = world();
	for (const version of ["1.0", "01.0.0", "1.0.0-beta", "latest"]) await assert.rejects(tags.publish({ slug: "site-starter", version, commit: starter.commit }), /v<semver>/);
	await assert.rejects(send(libraryCalls.createTag("site-starter", "v1.0.0", "main")), /commit id/);
	await assert.rejects(send({ ...libraryCalls.protectTag("site-starter", "v1.0.0"), body: { name: "v1.0.0", create_access_level: 40 } }), /create_access_level 0/);
	await assert.rejects(send({ ...libraryCalls.protectTag("site-starter", "v1.0.0"), body: { name: "v*", create_access_level: 0 } }), /v<semver>/);
	assert.deepEqual(gl.received, []);
});

test("a library call sent with any secret but platform/gitlab-library-token is refused before anything leaves (PROBE-T2)", async () => {
	const { gl, starter } = world();
	const automation = "platform/gitlab-automation-token";
	for (const credential of [() => AUTOMATION, () => LIBRARY, () => ({ ref: automation, secret: AUTOMATION }), () => ({ ref: automation, secret: LIBRARY })]) {
		const tags = libraryTags(direct(m, gl, { credential, stopped: () => false, check: adapter.check }));
		await assert.rejects(tags.publish({ slug: "site-starter", version: "1.0.0", commit: starter.commit }), /platform\/gitlab-library-token/);
	}
	assert.deepEqual(gl.received, []);
});

test("a tag on a non-library project is refused, and each group's token reaches only its own group's projects", async () => {
	const { gl, send } = world();
	const b = newId("business");
	const venture = `/api/v4/projects/${enc(`ventures/${b.toLowerCase()}`)}`;
	assert.throws(() => adapter.check!(raw("POST", `${venture}/repository/tags`, { tag_name: "v1.0.0", ref: "a".repeat(40) }), null), /only in the library group/);
	assert.throws(() => adapter.check!(raw("POST", `${venture}/protected_tags`, { name: "v1.0.0", create_access_level: 0 }), null), /only in the library group/);
	await assert.rejects(send({ ...libraryCalls.tag("site-starter", "v1.0.0"), params: { project: `ventures/${b.toLowerCase()}`, tag: "v1.0.0" } }), /only in the library group/);
	// A venture call never names a library project, so the ventures token's calls never reach one.
	await assert.rejects(send({ ...calls.project(b), params: { project: libraryPath("site-starter") } }), /not a venture's project path/);
	assert.deepEqual(gl.received, []);
	// And GitLab keeps the two groups apart: neither token sees the other group's projects.
	await gl.api(AUTOMATION, "POST", "/api/v4/projects", {}, { name: b.toLowerCase(), path: b.toLowerCase(), namespace_id: gl.group.id, visibility: "private" });
	await assert.rejects(gl.api(AUTOMATION, "GET", `/api/v4/projects/${enc("library/site-starter")}`), { status: 404 });
	await assert.rejects(gl.api(LIBRARY, "GET", venture), { status: 404 });
});

// Join f (PR-12e x PR-13a): a session reads a library item as files, which the executor reads with the library's token.
test("L139: read lists a version's tree, reads one file or every one, each at the commit its card pins and never at its tag, and has null for a file that is not text", async () => {
	const { gl, tags } = world();
	const files = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`src/part-${String(i).padStart(3, "0")}.css`, `.p${i} {}\n`]));
	const kit = gl.libraryProject("quiet-kit", { ...files, "logo.png": "\ufffdPNG" });
	const at = { slug: "quiet-kit", commit: kit.commit };
	const listed = await tags.read(at);
	assert.deepEqual(listed.ok && Object.entries(listed.files).filter(([, text]) => text !== null), []);
	assert.deepEqual(listed.ok && Object.keys(listed.files).sort(), ["logo.png", ...Object.keys(files)].sort());
	assert.equal(gl.received.filter((r) => r.path.includes("/repository/files/")).length, 0, "a list reads no file");
	assert.deepEqual(await tags.read({ ...at, path: "src/part-007.css" }), { ok: true, files: { "src/part-007.css": ".p7 {}\n" } });
	assert.equal(gl.received.length, 3, "two pages of the tree, then one file");
	assert.deepEqual(await tags.read({ ...at, path: "*" }), { ok: true, files: { ...files, "logo.png": null } });
	assert.ok(gl.received.every((r) => r.query.ref === kit.commit && r.credential === LIBRARY), "each read names the commit id and carries the library token");
	for (const lost of [{ ...at, path: "src/none.css" }, { ...at, slug: "no-kit" }, { ...at, commit: "0".repeat(40) }]) assert.deepEqual(await tags.read(lost), { ok: false, reason: "not_in_library" });
	await assert.rejects(tags.read({ ...at, commit: "main" }), /names a commit id/);
});

test("a library tree or file is read only at a commit id and with the library token, before anything leaves", async () => {
	const { gl, send } = world();
	const tree = `/api/v4/projects/${enc("library/site-starter")}/repository/tree`;
	const read = (ref: string | undefined): Request => ({ ...raw("GET", tree), query: ref === undefined ? {} : { ref } });
	const cfg = { now: Date.now };
	for (const ref of [undefined, "main", "v1.0.0"]) assert.throws(() => check(read(ref), null, cfg, "platform/gitlab-library-token"), /names a commit id/, String(ref));
	assert.throws(() => check(read("a".repeat(40)), null, cfg, "platform/gitlab-automation-token"), /carries platform\/gitlab-library-token/);
	assert.throws(() => check({ ...raw("POST", `/api/v4/projects/${enc("library/site-starter")}/repository/files/a/raw`), query: { ref: "a".repeat(40) } }, null, cfg, "platform/gitlab-library-token"), /only read/);
	await assert.rejects(send(libraryCalls.tree("site-starter", "main", 1)), /names a commit id/);
	// A file's path, decoded once, is relative and stays in the item's tree, by the rule a sandbox input's files meet. The
	// executor's route guard (G-57) refuses a dot segment before check() runs; check() holds the rule whatever built the
	// request.
	const file = (path: string): Request => ({ ...raw("GET", `/api/v4/projects/${enc("library/site-starter")}/repository/files/${enc(path)}/raw`), query: { ref: "a".repeat(40) } });
	check(file("src/index.html"), null, cfg, "platform/gitlab-library-token");
	// "%41" is sent as "%2541": decoded once it still holds "%", decoded twice it would read "A".
	for (const path of ["../../x", "/etc/passwd", "src/./a", "src//a", "src/", "src\\a", "%2e%2e/x", "%41", "a\0b"]) assert.throws(() => check(file(path), null, cfg, "platform/gitlab-library-token"), /a library file's path/, JSON.stringify(path));
	assert.throws(() => check({ ...file("x"), path: `/api/v4/projects/${enc("library/site-starter")}/repository/files/%E0%A4%A/raw` }, null, cfg, "platform/gitlab-library-token"), /a library file's path/);
	assert.deepEqual(gl.received, []);
});
