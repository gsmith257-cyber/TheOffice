// The ventures' image builds as rows (docs/spec/18-venture-infrastructure.md#images, L141, migration 0077): which
// commit is due, what each state may become, and what a build's events say, on a scratch database as office_executor.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/executor/deploy/image.db.test.ts
import assert from "node:assert/strict";
import pg from "pg";
import { type BusinessId, type LegalEntityId, newId } from "../../core/ids.ts";
import { type Scratch, scratch, vectors } from "../../control/treasury/fixture.ts";
import { after, before, test } from "../../db/db-test.ts";
import { LOST_MS, repositoryOf } from "./image.ts";
import { buildRecord, imageOf } from "./record.ts";

let s: Scratch;
let executor: pg.Pool;
before(async () => {
	s = await scratch("image");
	const u = new URL(s.url);
	u.username = "office_executor";
	executor = new pg.Pool({ connectionString: u.toString(), max: 4 });
});
after(async () => {
	await executor.end();
	await s.drop();
});

const sha = (n: number) => String(n).repeat(40);
const digest = (business: BusinessId, n = 1) => `officeventures.azurecr.io/${repositoryOf(business)}@sha256:${String(n).repeat(64)}`;
let clock = Date.parse("2026-12-22T09:00:00Z");
async function world() {
	const entity = newId("legal_entity") as LegalEntityId;
	await s.admin.query("insert into entity values ($1, 'Image LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	const venture = async (state = "operating") => {
		const b = newId("business") as BusinessId;
		await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, $1, $3)", [b, entity, state]);
		return b;
	};
	const ci = (b: BusinessId, commit: string, green: boolean) => executor.query("insert into ci_result (business, commit_sha, pipeline, status, green, jobs, read_at) values ($1, $2, 1, $3, $4, '[]', now())", [b, commit, green ? "success" : "failed", green]);
	const builds = buildRecord({ pool: executor, entity, now: () => clock });
	const due = async () => (await builds.due()).map((x) => [x.business, x.commit]);
	const events = async (b: BusinessId) => (await s.admin.query("select type, payload from event where business = $1 order by seq", [b])).rows.map((r) => [r.type, r.payload]);
	return { entity, venture, ci, builds, due, events };
}
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code);

test("a venture's newest green commit is due once, and a red, an older, a closing venture's or another entity's never", async () => {
	const [w, other] = [await world(), await world()];
	const [a, b, closing, theirs] = [await w.venture(), await w.venture("incubating"), await w.venture("winding_down"), await other.venture()];
	for (const [v, x] of [[a, w], [closing, w], [theirs, other]] as const) await x.ci(v, sha(1), true);
	await w.ci(b, sha(1), false);
	assert.deepEqual(await w.due(), [[a, sha(1)]]);
	// A newer commit takes its place, and reading the older one's CI again, as its release does, does not take it back.
	await w.ci(a, sha(2), true);
	await w.ci(a, sha(1), true);
	assert.deepEqual(await w.due(), [[a, sha(2)]]);
	// Its pipeline ran again and failed.
	await w.ci(a, sha(2), false);
	assert.deepEqual(await w.due(), []);
	await w.ci(a, sha(2), true);
	const id = await w.builds.queue(a, sha(2));
	assert.deepEqual(await w.due(), [], "it has a build");
	await w.builds.running(id, "ca1");
	assert.deepEqual(await w.due(), []);
	assert.deepEqual(await w.builds.open(), [{ id, business: a, commit: sha(2), run: "ca1", queued_at: new Date(clock).toISOString(), tries: 1 }]);
	assert.deepEqual(await other.builds.open(), []);
	assert.equal(await imageOf(executor, a, sha(2)), null);
	await w.builds.end(id, { state: "built", image: digest(a) });
	assert.deepEqual([await w.due(), await w.builds.open()], [[], []]);
	assert.deepEqual([await imageOf(executor, a, sha(2)), await imageOf(executor, a, sha(1)), await imageOf(executor, b, sha(2))], [digest(a), null, null]);
	const at = new Date(clock).toISOString();
	assert.deepEqual(await w.events(a), [
		["image_build.queued", { build: id, commit: sha(2), at }],
		["image_build.ended", { build: id, commit: sha(2), run: "ca1", state: "built", image: digest(a), at }],
	]);
});

test("a failed build is final, an interrupted one is due again at once and counts, and a refused one is due again after ten minutes and does not", async () => {
	const w = await world();
	const a = await w.venture();
	await w.ci(a, sha(1), true);
	const again = async (ended: Parameters<typeof w.builds.end>[1]) => {
		const id = await w.builds.queue(a, sha(1));
		const tries = (await w.builds.open())[0]!.tries;
		await w.builds.end(id, ended);
		return tries;
	};
	assert.equal(await again({ state: "refused", detail: "Azure took no build: 403" }), 1);
	assert.deepEqual(await w.due(), []);
	clock += LOST_MS;
	assert.deepEqual(await w.due(), [[a, sha(1)]]);
	assert.equal(await again({ state: "interrupted", detail: "Run ca1 ended Canceled." }), 1);
	assert.deepEqual(await w.due(), [[a, sha(1)]]);
	assert.equal(await again({ state: "failed", detail: `the log's end ${"x".repeat(5_000)}` }), 2);
	assert.deepEqual(await w.due(), []);
	const last = (await s.admin.query("select detail from image_build where business = $1 order by id desc limit 1", [a])).rows[0];
	assert.equal(last.detail.length, 4_000);
	// The log is what the venture's own code printed, so no event carries it.
	assert.ok(!JSON.stringify(await w.events(a)).includes("the log's end"));
});

test("the database takes a build only of a green commit, one at a time, each state only from the one before it, and an image only in the venture's own repository", async () => {
	const w = await world();
	const [a, b] = [await w.venture(), await w.venture()];
	await w.ci(a, sha(1), true);
	await w.ci(a, sha(2), false);
	const put = (commit: string, state = "queued", run: string | null = null) => code(executor.query("insert into image_build (business, commit_sha, queued_at, state, run) values ($1, $2, now(), $3, $4)", [a, commit, state, run]));
	assert.deepEqual([await put(sha(2)), await put(sha(3)), await put(sha(1), "running", "ca1")], ["23514", "23514", "23514"], "a red commit, one never read, and a build that did not start queued");
	assert.deepEqual([await put(sha(1)), await put(sha(1))], ["ok", "23505"]);
	const id = (await s.admin.query("select id from image_build where business = $1", [a])).rows[0].id;
	const set = (sql: string) => code(executor.query(`update image_build set ${sql} where id = $1`, [id]));
	assert.equal(await set(`state = 'built', image = '${digest(a)}', ended_at = now()`), "23514", "no run built it");
	assert.equal(await set("state = 'running'"), "23514", "no run is named");
	assert.equal(await set("state = 'running', run = 'ca1'"), "ok");
	assert.equal(await set(`state = 'built', image = '${digest(b)}', ended_at = now()`), "23514", "another venture's repository");
	assert.equal(await set(`state = 'built', image = 'officeventures.azurecr.io/${repositoryOf(a)}:latest', ended_at = now()`), "23514", "a tag is no digest");
	assert.equal(await set(`state = 'built', image = 'docker.io/${repositoryOf(a)}@sha256:${"1".repeat(64)}', ended_at = now()`), "23514");
	assert.equal(await set(`state = 'built', run = 'ca2', image = '${digest(a)}', ended_at = now()`), "23514", "another run");
	assert.equal(await set(`state = 'built', image = '${digest(a)}'`), "23514", "no end");
	assert.equal(await set("state = 'refused', detail = 'x', ended_at = now()"), "23514", "a running build was taken");
	assert.equal(await set(`state = 'built', image = '${digest(a)}', ended_at = now()`), "ok");
	assert.equal(await set("state = 'failed', image = null, detail = 'x'"), "23514", "an end is final");
	assert.equal(await code(executor.query("update image_build set commit_sha = $2 where id = $1", [id, sha(3)])), "42501", "a build's commit never changes");
	assert.equal(await code(executor.query("delete from image_build where id = $1", [id])), "42501");
	assert.equal(await code(s.control.query("insert into image_build (business, commit_sha, queued_at) values ($1, $2, now())", [a, sha(1)])), "42501", "control builds nothing");
});
