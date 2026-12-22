// The brain's cycles on Postgres (cycles.ts): the weekly re-verification sample, the monthly sweep, the nightly rebuild's
// stats and the nightly bundle's round trip through the write-once store. Each run creates its own database and
// repositories and drops them, and uses the fake worker.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/brain/cycles.db.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileStore, Refused } from "../../audit/store.ts";
import { type BusinessId, type LegalEntityId, type MemoryClaimId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { type Scratch, scratch, world } from "../treasury/fixture.ts";
import { type Brain, brain, type Draft } from "./brain.ts";
import { type BrainCycleConfig, type BundleStore, bundle, rebuild, restoreBrain, reverify, sweep } from "./cycles.ts";
import { repo } from "./repo.ts";
import { fakeWorker } from "./worker.ts";

// Months from the wall clock, so a cycle that read the wall clock instead of `at` would count another week.
const T0 = "2026-06-10T12:00:00.000Z" as Instant;
const at = (days: number) => new Date(Date.parse(T0) + days * 86_400_000).toISOString() as Instant;

let s: Scratch;
let entity: LegalEntityId;
const biz = newId("business") as BusinessId;
const role = { gm: newId("role") as RoleId, director: newId("role") as RoleId, ceo: newId("role") as RoleId, reviewer: newId("role") as RoleId };
const V = `ventures/${biz}`;
const cleanup: string[] = [];

before(async () => {
	s = await scratch("brain_cycles");
	entity = (await world(s)).entity as LegalEntityId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Candles')", [biz, entity]);
	for (const r of [[role.gm, biz, "gm"], [role.director, biz, "director"], [role.ceo, null, "ceo"], [role.reviewer, null, "independent_reviewer"]]) await s.admin.query("insert into role values ($1, $2, $3)", r);
});
after(async () => {
	for (const d of cleanup) rmSync(d, { recursive: true, force: true });
	await s.drop();
});

const value = <T>(r: { ok: true; value: T } | { ok: false; reason: string; errors?: string[] }): T => (r.ok ? r.value : assert.fail(`${r.reason} ${r.errors?.join("; ") ?? ""}`));
const draft = (path: string, scope: string, title: string, over: Partial<Draft> = {}): Draft => ({
	path,
	scope,
	title,
	description: `${title}.`,
	kind: "other",
	data_class: "business_internal",
	source: "evt_01JF0000000000000000000000",
	observed_at: "2026-06-01",
	confidence: "medium",
	review_by: "2026-11-30",
	body: `${title}, as the fixture says.`,
	...over,
});
const tmp = (name: string) => {
	const d = mkdtempSync(join(tmpdir(), `${name}-`));
	cleanup.push(d);
	return d;
};

// A brain on a new repository, with the cycles' config. The bundle store is the audit store's fileStore, one container.
async function setup(): Promise<BrainCycleConfig & { store: ReturnType<typeof fileStore> }> {
	const dir = join(tmp("brain-repo"), "brain.git");
	const worker = fakeWorker(dir);
	const b = brain({ pool: s.control, entity, dir, worker });
	await b.open(T0);
	const store = fileStore(tmp("bundles"), { accounting: 1, general: 1, "insights-activity-logs": 1, runs: 1 }, () => new Date(T0));
	const bundles: BundleStore = { create: (n, body) => store.create("general", n, body), get: (n) => store.get("general", n), list: (p) => store.list("general", p) };
	return { brain: b, pool: s.control, entity, dir, worker, bundles, store };
}
async function publish(b: Brain, author: RoleId, verifier: RoleId, d: Draft, when = T0): Promise<MemoryClaimId> {
	const p = value(await b.propose({ role: author, draft: d, at: when }));
	value(await b.transition({ role: verifier, claim: p.claim as MemoryClaimId, act: "verify", at: when }));
	return p.claim as MemoryClaimId;
}
const statusOf = async (b: Brain, path: string, role_: RoleId) => value(await b.read({ role: role_, path, mode: "historical", at: at(0) })).claim.status;

test("Unit: the weekly sample ranks current claims by retrieval in the last 7 days, not by age, and leaves expired claims to revalidation", async () => {
	const c = await setup();
	const b = c.brain;
	// Proposed in age order: the oldest first.
	const oldest = await publish(b, role.gm, role.director, draft(`${V}/offer/oldest.md`, V, "Oldest claim"));
	const middle = await publish(b, role.gm, role.director, draft(`${V}/offer/middle.md`, V, "Middle claim"));
	const newest = await publish(b, role.gm, role.director, draft(`${V}/offer/newest.md`, V, "Newest claim"));
	const stale = await publish(b, role.gm, role.director, draft(`${V}/offer/stale.md`, V, "Stale claim", { review_by: "2026-06-20" }));
	const read = (path: string, days: number, mode: "current" | "historical" = "current") => b.read({ role: role.gm, path, mode, at: at(days) });
	// The newest is returned most this week, the middle next. The oldest was read only in historical mode, which counts
	// for nothing, and returned often eight days ago, outside the week.
	for (let i = 0; i < 3; i++) value(await read(`${V}/offer/newest.md`, 6));
	value(await b.search({ role: role.gm, scopes: [V], query: "middle claim", limit: 1, mode: "current", at: at(5) }));
	value(await read(`${V}/offer/middle.md`, 7));
	for (let i = 0; i < 4; i++) value(await b.search({ role: role.gm, scopes: [V], query: "oldest claim", limit: 1, mode: "current", at: at(5), counted: false }));
	value(await read(`${V}/offer/oldest.md`, 7, "historical"));
	for (let i = 0; i < 5; i++) value(await read(`${V}/offer/oldest.md`, -1));
	// The stale claim is the most retrieved, then passes its review_by day.
	for (let i = 0; i < 9; i++) value(await read(`${V}/offer/stale.md`, 3));

	const r = await reverify({ ...c, sample: 2 })(at(12));
	assert.deepEqual(r.sampled, [newest, middle], "the sample is the most-retrieved current claims of the week, most first");
	assert.deepEqual(r.expired, [stale], "a claim past its review_by is expired, not sampled");
	assert.equal(await statusOf(b, `${V}/offer/stale.md`, role.gm), "expired");
	const counted = (await s.admin.query("select claim, day::text, retrievals from claim_retrieval where entity = $1 order by day, claim", [entity])).rows;
	assert.deepEqual(counted.filter((x) => x.claim === oldest).map((x) => [x.day, x.retrievals]), [["2026-06-09", 5]], "a historical read is not a retrieval");
	assert.deepEqual(counted.filter((x) => x.claim === newest).map((x) => [x.day, x.retrievals]), [["2026-06-16", 3]], "retrievals count on the day of the caller's clock");
	// With room for every claim, the sample still holds only the ones retrieved this week.
	assert.deepEqual((await reverify(c)(at(12))).sampled, [newest, middle]);
});

test("Unit: the monthly sweep contests a claim that a current claim supersedes, once, and lists stale links", async () => {
	const c = await setup();
	const b = c.brain;
	const old = await publish(b, role.ceo, role.reviewer, draft("portfolio/refunds.md", "portfolio", "Refunds arrive in two days"));
	const replacement = await publish(b, role.ceo, role.reviewer, draft("portfolio/refunds-v2.md", "portfolio", "Refunds arrive in three days", { supersedes: old }));
	const linker = await publish(b, role.ceo, role.reviewer, draft("portfolio/links.md", "portfolio", "Links", { body: "See [the old](refunds.md), [the new](refunds-v2.md#why), [gone](missing.md) and [web](https://example.com/x.md)." }));

	const r = await sweep(c)(at(1));
	assert.deepEqual(
		r.contested.map((x) => [x.claim, x.by, x.cited_by]),
		[[old, replacement, []]],
		"the superseded claim is contested, with the claim that supersedes it",
	);
	assert.equal(await statusOf(b, "portfolio/refunds.md", role.ceo), "contested");
	const ev = (await s.admin.query("select actor, payload from event where type = 'claim.transitioned' and payload ->> 'act' = 'contest' and payload ->> 'claim' = $1", [old])).rows;
	assert.deepEqual(ev.map((e) => [e.payload.to, e.actor]), [["contested", "office_control"]], "the contest is recorded as control's own, with no role");
	assert.deepEqual(
		r.stale.map((x) => [x.claim, x.link]).sort(),
		[[linker, "portfolio/missing.md"], [linker, "portfolio/refunds.md"]],
		"links to a missing claim and to the contested one are stale",
	);
	assert.deepEqual((await sweep(c)(at(2))).contested, [], "a second sweep contests nothing more");
	// A reviewer still cannot be stood in for: a role's contest stays a verifier's act.
	const own = await publish(b, role.ceo, role.reviewer, draft("portfolio/own.md", "portfolio", "Own"));
	assert.equal((await b.transition({ role: role.ceo, claim: own, act: "contest", at: at(1) })).ok, false);
});

test("Unit: the nightly rebuild expires what passed its review_by, then records each scope's chunk count, build time and p95", async () => {
	const c = await setup();
	await publish(c.brain, role.gm, role.director, draft(`${V}/offer/a.md`, V, "A"));
	await publish(c.brain, role.gm, role.director, draft(`${V}/vendors/b.md`, V, "B"));
	await publish(c.brain, role.ceo, role.reviewer, draft("portfolio/c.md", "portfolio", "C"));
	// A claim whose review_by day has passed by the run: G-45's daily job commits it expired before the indexes are built.
	const stale = await publish(c.brain, role.gm, role.director, draft(`${V}/offer/stale.md`, V, "Stale claim", { review_by: "2026-06-11" }));
	const r = await rebuild(c)(at(3));
	assert.deepEqual(r.expired, [stale]);
	assert.equal(await statusOf(c.brain, `${V}/offer/stale.md`, role.gm), "expired");
	const head = await repo(c.dir).head();
	assert.equal(r.commit, head);
	const rows = (await s.admin.query("select at, commit, scope, chunks, seconds from brain_rebuild where entity = $1 order by scope", [entity])).rows;
	assert.deepEqual(
		rows.map((x) => [x.at.toISOString(), x.commit, x.scope, x.chunks, x.seconds]),
		[
			[at(3), head, "portfolio", 1, 0],
			[at(3), head, V, 3, 0],
		],
		"one row per scope, at the caller's time",
	);
	// G-47: the worker's p95 of a scope is kept, and is null for a scope nothing searched.
	await rebuild({ ...c, worker: { ...c.worker, rebuild: async () => ({ commit: head, scopes: { portfolio: { chunks: 1, seconds: 2, p95_ms: 41.5 }, [V]: { chunks: 3, seconds: 1, p95_ms: null } } }) } })(at(4));
	assert.deepEqual((await s.admin.query("select scope, p95_ms from brain_rebuild where entity = $1 and at = $2 order by scope", [entity, at(4)])).rows, [{ scope: "portfolio", p95_ms: 41.5 }, { scope: V, p95_ms: null }]);
});

test("Unit: the nightly bundle holds the latest commit, round-trips through the write-once store, and restores with the replay", async () => {
	const c = await setup();
	await publish(c.brain, role.ceo, role.reviewer, draft("portfolio/first.md", "portfolio", "First"));
	const first = await bundle(c)(at(1));
	assert.equal(first.blob, `brain/${entity}/20260611T120000Z-${first.commit}.bundle`, "the blob is named by the caller's time and the commit");
	assert.deepEqual(await bundle(c)(at(2)), first, "a head already bundled is not bundled again");
	await assert.rejects(c.store.create("general", first.blob, Buffer.from("x")), (e) => e instanceof Refused && e.code === "exists", "a bundle is never overwritten");
	await publish(c.brain, role.ceo, role.reviewer, draft("portfolio/second.md", "portfolio", "Second"));
	const latest = await repo(c.dir).head();
	const second = await bundle(c)(at(3));
	assert.deepEqual([second.blob, second.commit], [`brain/${entity}/20260613T120000Z-${latest}.bundle`, latest], "the night's bundle is a new blob that holds the latest commit");

	const dir = join(tmp("brain-restored"), "brain.git");
	const r = await restoreBrain({ ...c, dir }, at(4));
	assert.deepEqual([r.blob, r.commit], [second.blob, latest], "the restore takes the latest bundle");
	assert.deepEqual([...(await repo(dir).files(r.commit)).keys()], [...(await repo(c.dir).files(latest)).keys()]);
	assert.deepEqual([r.events, r.malformed], [[], []], "the replay finds every commit's event already in the database");
});
