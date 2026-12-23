// control's side of library.publish (decision L106, docs/spec/19-company-library.md#design-and-code): the approval of a
// design or code version files the publish of exactly its commit with the reviewer's decision, in one transaction, and
// control's minute dispatch sends it to the executor only once authority issued its capability.
import assert from "node:assert/strict";
import { releaseDispatch } from "../delivery/release.ts";
import type { ActionRequestId, LibraryItemId } from "../../core/ids.ts";
import { newId } from "../../core/ids.ts";
import { tagFile } from "../../core/library/library.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { type Scratch, scratch } from "../treasury/fixture.ts";
import { AT, operating, tagged, taskTypesDir, world, type World } from "./fixture.ts";
import { library } from "./library.ts";

let s: Scratch;
let types: ReturnType<typeof taskTypesDir>;
before(async () => {
	s = await scratch("publish");
	types = taskTypesDir();
});
after(async () => {
	await s.drop();
	types.done();
});

const later = (h: number) => new Date(Date.parse(AT) + h * 3_600_000).toISOString() as Instant;
const okOf = <T>(r: { ok: true; value: T } | { ok: false; reason: string; errors?: string[] }): T => (r.ok ? r.value : assert.fail(`${r.reason} ${r.errors ?? ""}`));
const code = (w: World, slug: string, version = "1.0.0") => ({ role: w.role("developer@biz_a"), kind: "code", slug, business: null, version, title: `Starter ${version}`, description: "A starter.", owner_role: w.role("platform-lead"), license: "MIT", ...tagged(slug, version), provenance: { task: w.made, from: [] as string[] }, dependencies: [], at: AT });
const approval = (w: World, item: string, version = "1.0.0", role = "platform-lead", at: Instant = AT) => w.lib.approve({ role: w.role(role), item, version, at });
const requests = async (w: World) =>
	(await s.admin.query("select q.id, q.state, q.task, q.requester, q.action, array(select d.approver || ' ' || d.outcome from decision d where d.action_request = q.id) as decisions from action_request q where q.action ->> 'entity' = $1 order by q.id", [w.entity])).rows;
const eventsOf = async (w: World, types: string[]) => (await s.admin.query("select type from event where entity = $1 and type = any($2) order by seq", [w.entity, types])).rows.map((r) => r.type as string);
const status = async (item: string, version = "1.0.0") => (await s.admin.query("select status from library_version where item = $1 and version = $2", [item, version])).rows[0]?.status;
// control's minute dispatch, with the executor's port that takes each capability and claims it, as the executor does.
function minute(w: World) {
	const sent: { kind: string; request: string; digest: string }[] = [];
	const run = releaseDispatch({
		pool: s.control, entity: w.entity, authority: w.auth, execute: async () => assert.fail("a library.publish never goes to /execute"),
		publish: async (c) => {
			sent.push({ kind: c.payload.kind, request: c.payload.request, digest: c.payload.digest });
			await s.admin.query("update capability set claimed_at = now() where action_request = $1", [c.payload.request]);
			return { ok: true };
		},
	});
	return { sent, run };
}

test("L106: the approval of a code version files the publish of its commit, decided by its reviewer, and control's dispatch sends it to the executor once", async () => {
	const w = await world(s, types.dir);
	const { item } = okOf(await w.lib.submit(code(w, "site-starter")));
	assert.deepEqual(await requests(w), [], "a draft files nothing");
	const done = okOf(await approval(w, item));
	const [q, ...rest] = await requests(w);
	assert.deepEqual([rest.length, "publish" in done && done.publish], [0, q.id]);
	assert.deepEqual([q.state, q.task, q.requester, q.decisions], ["approved", w.made, w.role("developer@biz_a"), [`${w.role("platform-lead")} approved`]]);
	const { commit } = tagged("site-starter", "1.0.0");
	assert.deepEqual(q.action, { kind: "library.publish", entity: w.entity, business: w.biz.biz_a, item, version: "1.0.0", slug: "site-starter", commit, expires_at: later(7 * 24) });
	assert.deepEqual(await eventsOf(w, ["library.approved", "action.requested", "approval.requested", "approval.decided"]), ["library.approved", "action.requested", "approval.requested", "approval.decided"]);
	const m = minute(w);
	assert.deepEqual((await m.run(later(0.1))).map((d) => [d.kind, d.outcome]), [["library.publish", { ok: true }]]);
	assert.deepEqual(m.sent.map((x) => [x.kind, x.request]), [["library.publish", q.id]]);
	assert.deepEqual([await m.run(later(0.2)), m.sent.length], [[], 1], "a claimed capability is not sent again");
	// A brand item is no tag, so its approval files nothing.
	const kit = okOf(await w.lib.submit({ role: w.role("designer@biz_a"), kind: "brand", slug: "kit", business: null, version: "1.0.0", title: "Kit", description: "A kit.", owner_role: w.role("ceo"), license: "company-owned", files: [{ path: "BRAND.md", sha256: "a".repeat(64) }], provenance: { task: null, from: [] }, at: AT }));
	okOf(await approval(w, kit.item, "1.0.0", "ceo"));
	assert.equal((await requests(w)).length, 1);
});

test("L106: a publish with no granted capability is refused and records no publish event, for a reviewer with no live infra delegation at the approval or at the dispatch", async () => {
	const w = await world(s, types.dir);
	const revoke = (version: number, revoked: boolean) => s.admin.query("insert into delegation (id, role, kind, scope, limits, version, signature, revoked) values ($1, $2, 'infra', $3, '{}', $4, 'fixture', $5)", [newId("delegation"), w.role("platform-lead"), { entity: w.entity }, version, revoked]);
	const { item } = okOf(await w.lib.submit(code(w, "held")));
	const PUBLISH = ["action.requested", "approval.decided", "capability.issued", "library.approved", "provider.called"];
	// At the approval: neither the version's approval nor its publish stands.
	await revoke(2, true);
	assert.deepEqual(await approval(w, item), { ok: false, reason: "no_delegation" });
	assert.deepEqual([await status(item), await requests(w), await eventsOf(w, PUBLISH)], ["draft", [], []]);
	// At the dispatch: the approved publish stays with control, and nothing reaches the executor.
	await revoke(3, false);
	okOf(await approval(w, item));
	await revoke(4, true);
	const m = minute(w);
	assert.deepEqual((await m.run(later(0.1))).map((d) => d.outcome), [{ ok: false, reason: "blocked" }]);
	assert.deepEqual([m.sent, await eventsOf(w, ["capability.issued", "provider.called"])], [[], []]);
	await revoke(5, false);
	await m.run(later(0.2));
	assert.deepEqual([m.sent.length, await eventsOf(w, ["capability.issued"])], [1, ["capability.issued"]]);
	// With no authority wired, no design or code version is approved at all.
	const bare = library({ pool: s.control, entity: w.entity, allowed: operating.provisioning.open_source_allowed, policy: operating.library });
	const other = okOf(await w.lib.submit(code(w, "bare")));
	assert.deepEqual([await bare.approve({ role: w.role("platform-lead"), item: other.item, version: "1.0.0", at: AT }), await status(other.item)], [{ ok: false, reason: "no_publisher" }, "draft"]);
});

test("L106: only an approval files a library.publish: no agent requests one, and filePublish takes no draft, no item with no tag and no other entity's version", async () => {
	const w = await world(s, types.dir);
	const { item } = okOf(await w.lib.submit(code(w, "alone")));
	const draft = { kind: "library.publish", entity: w.entity, business: w.biz.biz_a, item, version: "1.0.0", expires_at: later(24) };
	const asked = await w.auth.submit({ requester: w.role("developer@biz_a"), task: w.made as never, draft, at: AT });
	assert.deepEqual(asked, { ok: false, reason: "not_filed" });
	const file = async (of: World, id: string, version = "1.0.0") => {
		const c = await s.control.connect();
		try {
			await c.query("begin");
			return await of.auth.filePublish({ item: id as LibraryItemId, version, reviewer: of.role("platform-lead"), at: AT }, c);
		} finally {
			await c.query("rollback");
			c.release();
		}
	};
	assert.deepEqual(await file(w, item), { ok: false, reason: "not_approved" });
	const kit = okOf(await w.lib.submit({ role: w.role("designer@biz_a"), kind: "brand", slug: "kit", business: null, version: "1.0.0", title: "Kit", description: "A kit.", owner_role: w.role("ceo"), license: "company-owned", files: [{ path: "BRAND.md", sha256: "a".repeat(64) }], provenance: { task: w.made, from: [] }, at: AT }));
	okOf(await approval(w, kit.item, "1.0.0", "ceo"));
	assert.deepEqual(await file(w, kit.item), { ok: false, reason: "not_approved" });
	okOf(await approval(w, item));
	assert.deepEqual(await file(await world(s, types.dir), item), { ok: false, reason: "not_approved" });
	assert.equal((await file(w, item)).ok, true);
});

test("L49: a version whose publish ended with no tag is approved again by a reviewer, which files a new publish and changes nothing else; a live or finished one is not", async () => {
	const w = await world(s, types.dir);
	const { item } = okOf(await w.lib.submit(code(w, "retried")));
	okOf(await approval(w, item));
	const first = (await requests(w))[0].id as ActionRequestId;
	const wrong = { ok: false, reason: "wrong_state" };
	for (const state of ["approved", "ready", "executing", "ambiguous", "succeeded"]) {
		await s.admin.query("update action_request set state = $2 where id = $1", [first, state]);
		assert.deepEqual(await approval(w, item), wrong, state);
	}
	for (const [n, state] of [[2, "failed"], [3, "expired"]] as const) {
		await s.admin.query("update action_request set state = $2 where action ->> 'item' = $1", [item, state]);
		assert.deepEqual(await approval(w, item, "1.0.0", "developer@biz_a"), { ok: false, reason: "self_approved" });
		assert.deepEqual(await approval(w, item, "1.0.0", "controller"), { ok: false, reason: "not_reviewer" });
		okOf(await approval(w, item, "1.0.0", "platform-lead", later(n)));
		const all = await requests(w);
		assert.deepEqual([all.length, all.filter((q) => q.state === "approved").map((q) => q.action.expires_at)], [n, [later(n + 7 * 24)]]);
	}
	assert.deepEqual([await status(item), await eventsOf(w, ["library.approved"])], ["approved", ["library.approved"]]);
	assert.equal((await s.admin.query("select approved_at from library_version where item = $1", [item])).rows[0].approved_at.toISOString(), AT);
});

test("L106: a venture's update waits for the new version's tag, and a withdrawn version's update opens at once without it", async () => {
	const w = await world(s, types.dir);
	const { item } = okOf(await w.lib.submit(code(w, "waits")));
	okOf(await approval(w, item));
	await w.published();
	const memo = await w.task("compliance.memo", w.biz.biz_b, "compliance");
	okOf(await w.lib.record({ role: w.role("gm@biz_b"), business: w.biz.biz_b, item, version: "1.0.0", variables: {}, task: memo, at: AT }));
	okOf(await w.lib.submit(code(w, "waits", "1.1.0")));
	okOf(await approval(w, item, "1.1.0"));
	assert.deepEqual(await w.lib.due(), [], "its tag is not made yet");
	await s.admin.query("update action_request set state = 'failed' where action ->> 'version' = '1.1.0' and action ->> 'item' = $1", [item]);
	assert.deepEqual((await w.lib.updates(AT)).opened, [], "nor after its publish failed");
	okOf(await w.lib.withdraw({ role: w.role("platform-lead"), item, version: "1.0.0", reason: "a dependency's license fails", at: AT }));
	assert.deepEqual((await w.lib.due()).map((u) => [u.to, u.due_days]), [[null, 0]]);
	okOf(await approval(w, item, "1.1.0"));
	await w.published();
	assert.deepEqual((await w.lib.updates(AT)).opened.map((u) => [u.from, u.to]), [["1.0.0", "1.1.0"]]);
});

test("L106: a design or code version names its commit, its tag pinned to it and the task that made it; no other kind names a commit, and no two items share a project", async () => {
	const w = await world(s, types.dir);
	const why = async (x: object) => {
		const r = await w.lib.submit({ ...code(w, "strict"), ...x } as never);
		return r.ok ? "ok" : r.reason;
	};
	const { commit } = tagged("strict", "1.0.0");
	assert.equal(await why({ commit: undefined }), "invalid_item");
	assert.equal(await why({ commit: "main" }), "invalid_item");
	assert.equal(await why({ commit: "0".repeat(40) }), "invalid_item", "another commit than the file pins");
	assert.equal(await why({ files: [tagFile("other", "1.0.0", commit)] }), "invalid_item", "another project's tag");
	assert.equal(await why({ files: [tagFile("strict", "1.0.1", commit)] }), "invalid_item", "another version's tag");
	assert.equal(await why({ files: [...tagged("strict", "1.0.0").files, { path: "extra.md", sha256: "a".repeat(64) }] }), "invalid_item");
	assert.equal(await why({ provenance: { task: null, from: [] } }), "unknown_task");
	assert.equal(await why({ provenance: { task: await w.task("compliance.memo", w.biz.biz_b, "compliance"), from: [] } }), "unknown_task", "another business's task");
	// A role of the company names no business, so only the task's own entity tells another entity's task apart.
	assert.equal(await why({ role: w.role("platform-lead"), provenance: { task: (await world(s, types.dir)).made, from: [] } }), "unknown_task", "another entity's task");
	assert.equal(await why({ role: w.role("platform-lead"), business: w.biz.biz_b, owner_role: w.role("gm@biz_b") }), "not_author");
	assert.equal(await why({}), "ok");
	assert.equal(await why({ role: w.role("designer@company"), kind: "design", dependencies: undefined, owner_role: w.role("designer@company") }), "slug_taken");
	const kit = await w.lib.submit({ role: w.role("designer@biz_a"), kind: "brand", slug: "kit", business: null, version: "1.0.0", title: "Kit", description: "A kit.", owner_role: w.role("ceo"), license: "company-owned", files: [{ path: "BRAND.md", sha256: "a".repeat(64) }], commit, provenance: { task: null, from: [] }, at: AT });
	assert.deepEqual(kit, { ok: false, reason: "invalid_item", errors: ["only a design or code version names a commit"] });
});

test("L106: the database refuses a tagged version that is not its tag, a changed commit, another kind's commit and a second item on one project", async () => {
	const w = await world(s, types.dir);
	const { item } = okOf(await w.lib.submit(code(w, "direct")));
	const refused = (sql: string, args: unknown[], want: RegExp) => assert.rejects(s.control.query(sql, args), want);
	const copy = (commit: string, version: string, path = `gitlab:library/direct@v${version}`): [string, unknown[]] =>
		[`insert into library_version (item, version, status, title, description, owner_role, author, license, files, provenance, submitted_at, dependencies, commit_sha)
		select item, $2::text, 'draft', title, description, owner_role, author, license, jsonb_build_array(jsonb_build_object('path', $4::text, 'sha256', encode(sha256(convert_to($5, 'UTF8')), 'hex'))), provenance, submitted_at, dependencies, $3::text from library_version where item = $1 and version = '1.0.0'`,
		[item, version, commit || null, path, commit]];
	const next = tagged("direct", "2.0.0").commit;
	await refused(...copy("", "2.0.0"), /not_its_tag/);
	await refused(...copy("v2.0.0", "2.0.0"), /not_its_tag/);
	await refused(...copy(next, "2.0.0", "gitlab:library/direct@v1.0.0"), /not_its_tag/);
	await s.control.query(...copy(next, "2.0.0"));
	await refused("update library_version set commit_sha = $2 where item = $1 and version = '1.0.0'", [item, next], /permission denied/);
	// The owner's own write meets the trigger too, here on the approval that would carry it.
	await assert.rejects(s.admin.query("update library_version set commit_sha = $2, status = 'approved', reviewer = $3, approved_at = now() where item = $1 and version = '1.0.0'", [item, next, w.role("platform-lead")]), /content never changes/);
	const kit = okOf(await w.lib.submit({ role: w.role("designer@biz_a"), kind: "brand", slug: "kit", business: null, version: "1.0.0", title: "Kit", description: "A kit.", owner_role: w.role("ceo"), license: "company-owned", files: [{ path: "BRAND.md", sha256: "a".repeat(64) }], provenance: { task: null, from: [] }, at: AT }));
	await refused(
		"insert into library_version (item, version, status, title, description, owner_role, author, license, files, provenance, submitted_at, commit_sha) select item, '2.0.0', 'draft', title, description, owner_role, author, license, files, provenance, submitted_at, $2 from library_version where item = $1",
		[kit.item, next], /not_its_tag/,
	);
	await refused("insert into library_item (id, name, entity, kind, business) values ($1, 'direct', $2, 'design', null)", [newId("library_item"), w.entity], /library_item_project/);
});
