// The brain's replay after the audit job purges the general chain (docs/spec/09-memory.md#writing, and
// docs/spec/17-audit-and-transcripts.md#two-chains-two-retentions). The purge deletes claim events and alerts with the
// rest of the chain, so a missing event no longer means a write that never landed. These tests purge through the real
// purge_general_events(), on a database of their own, since a purge deletes every other test's events too.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/brain/purge.db.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LegalEntityId, type MemoryClaimId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import type pg from "pg";
import { type Scratch, scratch, through, vectors } from "../treasury/fixture.ts";
import { brain, type Draft } from "./brain.ts";
import { repo } from "./repo.ts";
import { fakeWorker } from "./worker.ts";

const HOUR = 3_600_000;
// Times on the database's own clock, which stamps each event and so sets the purge's cut.
const later = (ms: number) => new Date(Date.now() + ms).toISOString() as Instant;
let s: Scratch;
let home: string;
let entity: LegalEntityId;
const ceo = newId("role") as RoleId;
const reviewer = newId("role") as RoleId;

before(async () => {
	s = await scratch("brainpurge");
	entity = newId("legal_entity") as LegalEntityId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into role values ($1, null, 'ceo'), ($2, null, 'independent_reviewer')", [ceo, reviewer]);
	home = mkdtempSync(join(tmpdir(), "brain-purge-"));
});
after(async () => {
	await s.drop();
	rmSync(home, { recursive: true, force: true });
});

const draft = (path: string, at: Instant): Draft => ({
	path,
	scope: "portfolio",
	title: `Refunds note ${path.slice(10, -3)}`,
	description: "Refunds arrive early.",
	kind: "other",
	data_class: "business_internal",
	source: `evt_${"0".repeat(26)}`,
	observed_at: at.slice(0, 10),
	confidence: "medium",
	review_by: new Date(Date.parse(at) + 9 * 24 * HOUR).toISOString().slice(0, 10),
	body: "Most refund requests arrive within two days of the first charge.",
});
const value = <T>(r: { ok: true; value: T } | { ok: false; reason: string; errors?: string[] }): T => (r.ok ? r.value : assert.fail(`${r.reason} ${r.errors?.join("; ") ?? ""}`));
// The events that name a claim path, and the alerts that name a commit.
const events = async (path: string) => Number((await s.admin.query("select count(*)::int as n from event where type like 'claim.%' and payload ->> 'path' = $1", [path])).rows[0].n);
const alerts = async (commit: string) => Number((await s.admin.query("select count(*)::int as n from event where type = 'brain.commit_malformed' and payload ->> 'commit' = $1", [commit])).rows[0].n);
const publisher = (dir: string, afterCommit?: () => Promise<void>) => brain({ pool: s.control, entity, dir, worker: fakeWorker(dir), ...(afterCommit ? { afterCommit } : {}) });

// The audit job's general purge (packages/audit/trail.ts): a written general segment that ends at the chain's head,
// then purge_general_events() up to it, each as office_audit. Returns how many events it deleted.
async function purge(): Promise<number> {
	const head = (await s.admin.query("select seq, hash from event where chain = 'general' order by seq desc limit 1")).rows[0] as { seq: string; hash: string };
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session authorization office_audit");
		await c.query("select append_event($1, 'audit.segment_written', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [newId("event"), entity, { chain: "general", from_seq: 1, to_seq: Number(head.seq), head_hash: head.hash, blob: "fixture", sha256: "0".repeat(64) }]);
		await c.query("commit");
		await c.query("begin");
		await c.query("set local session authorization office_audit");
		const n = Number((await c.query("select purge_general_events($1, $2) as n", [head.seq, head.hash])).rows[0].n);
		await c.query("commit");
		return n;
	} catch (e) {
		await c.query("rollback").catch(() => {});
		throw e;
	} finally {
		c.release();
	}
}

// An agent's proposal in its call's transaction, which then commits, or ends with control stopped before any undo.
async function called(dir: string, path: string, at: Instant, end: "commit" | "rollback") {
	const c = await s.control.connect();
	try {
		await c.query("begin");
		const r = value(await publisher(dir).propose({ role: ceo, draft: draft(path, at), at }, { db: c, onRollback: () => {} }));
		await c.query(end);
		return r;
	} finally {
		c.release();
	}
}

test("spec 17: after the audit job purges the general chain, the replay keeps a call's verified claim and a plain claim whose events it purged, and appends no purged event or alert again", async () => {
	const dir = join(home, "kept.git");
	const git = repo(dir);
	await publisher(dir).open(later(0));
	// control's clock runs an hour ahead of the database's when the agent's claim is proposed and verified.
	const ahead = later(HOUR);
	const call = await called(dir, "portfolio/agent-claim.md", ahead, "commit");
	value(await publisher(dir).transition({ role: reviewer, claim: call.claim as MemoryClaimId, act: "verify", at: ahead }));
	value(await publisher(dir).propose({ role: ceo, draft: draft("portfolio/plain-claim.md", later(0)), at: later(0) }));
	// A malformed commit, whose alert a replay raises before the purge.
	const junk = (await git.write(await git.head(), { "junk.txt": "x" }, "a commit with no trailers\n", later(0))) as string;
	assert.deepEqual((await publisher(dir).open(later(0))).malformed, [junk]);
	assert.deepEqual([await events("portfolio/agent-claim.md"), await events("portfolio/plain-claim.md"), await alerts(junk)], [2, 1, 1]);

	assert.ok((await purge()) > 0);
	assert.deepEqual([await events("portfolio/agent-claim.md"), await events("portfolio/plain-claim.md"), await alerts(junk)], [0, 0, 0], "the purge left an event");
	const head = await git.head();
	// control starts again, a day later: its brain's open() replays.
	assert.deepEqual(await publisher(dir).open(later(24 * HOUR)), { events: [], malformed: [] }, "the replay appended a purged event or alert again");
	assert.equal(await git.head(), head, "the replay wrote a commit");
	const files = await git.files(head);
	assert.deepEqual([files.has("portfolio/agent-claim.md"), files.has("portfolio/plain-claim.md")], [true, true], "the replay took a claim off");
	assert.deepEqual([await events("portfolio/agent-claim.md"), await events("portfolio/plain-claim.md"), await alerts(junk)], [0, 0, 0]);
});

test("spec 17: a purge that commits while the replay runs, after it read the horizon, leaves a call's verified claim and a plain claim on the branch, and the replay appends no purged event", async () => {
	const dir = join(home, "racing.git");
	const git = repo(dir);
	// Two days past the first test's purge cut, as in the next test, so only the purge inside the replay reaches them.
	const t = later(48 * HOUR);
	await publisher(dir).open(t);
	const call = await called(dir, "portfolio/raced-agent.md", t, "commit");
	value(await publisher(dir).transition({ role: reviewer, claim: call.claim as MemoryClaimId, act: "verify", at: t }));
	value(await publisher(dir).propose({ role: ceo, draft: draft("portfolio/raced-plain.md", t), at: t }));
	assert.deepEqual([await events("portfolio/raced-agent.md"), await events("portfolio/raced-plain.md")], [2, 1]);
	// control's pool runs the audit job's purge once, as soon as the replay's read of the horizon returns.
	let purged = -1;
	const purgeOnce = async <T>(r: T, sql: string): Promise<T> => {
		if (purged < 0 && sql.startsWith("select seq, at from event where chain = 'general'")) purged = await purge();
		return r;
	};
	const racing = { ...through(s.control, async (c, sql, p) => purgeOnce(await c.query(sql, p), sql)), query: async (sql: string, p?: unknown[]) => purgeOnce(await s.control.query(sql, p), sql) } as unknown as pg.Pool;
	const head = await git.head();
	const r = await brain({ pool: racing, entity, dir, worker: fakeWorker(dir) }).open(later(72 * HOUR));
	assert.ok(purged > 0, "the purge did not run inside the replay");
	assert.deepEqual(r, { events: [], malformed: [] }, "the replay appended a purged event again");
	assert.equal(await git.head(), head, "the replay wrote a commit");
	const files = await git.files(head);
	assert.deepEqual([files.has("portfolio/raced-agent.md"), files.has("portfolio/raced-plain.md")], [true, true], "the replay took a claim off");
	assert.deepEqual([await events("portfolio/raced-agent.md"), await events("portfolio/raced-plain.md")], [0, 0]);
});

test("spec 17: after a purge, the replay still takes off a later call's claim whose event is missing, and appends a later write's missing event", async () => {
	const dir = join(home, "later.git");
	const git = repo(dir);
	await publisher(dir).open(later(0));
	assert.ok((await purge()) > 0);
	// Two days past the purge's cut, beyond any gap between control's clock and the database's: a call whose control
	// stopped before its transaction committed, and a write whose control stopped between its commit and its event.
	const t = later(48 * HOUR);
	await called(dir, "portfolio/stopped-call.md", t, "rollback");
	const stop = async () => {
		throw new Error("fixture: control stopped");
	};
	await assert.rejects(publisher(dir, stop).propose({ role: ceo, draft: draft("portfolio/stopped-write.md", t), at: t }), /control stopped/);
	assert.deepEqual([await events("portfolio/stopped-call.md"), await events("portfolio/stopped-write.md")], [0, 0]);

	const r = await publisher(dir).open(t);
	assert.equal(r.events.length, 1, "the replay did not append the later write's event");
	assert.equal(await events("portfolio/stopped-write.md"), 1);
	const files = await git.files(await git.head());
	assert.deepEqual([files.has("portfolio/stopped-call.md"), files.has("portfolio/stopped-write.md")], [false, true], "the later call's claim stayed on the branch");
	assert.equal(await events("portfolio/stopped-call.md"), 0);
	assert.match((await git.log()).at(-1)?.message ?? "", /^brain: undo [0-9a-f]{40}\n$/);
});
