// propose_claim against Postgres and a brain repository (docs/spec/09-memory.md#writing): an agent's proposal goes
// through control's brain publisher as the run's role, so the claim lands proposed and authored by that role, a role
// that may not write in the claim's scope is refused, and control without a brain refuses the tool as unavailable.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/claim.db.test.ts
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import pg from "pg";
import { type Brain, brain, type Draft } from "../brain/brain.ts";
import { repo } from "../brain/repo.ts";
import { fakeWorker } from "../brain/worker.ts";
import { close, failingCommit, type Scratch, scratch, through, vectors } from "../treasury/fixture.ts";
import { toolServer, Unrecorded } from "./server.ts";
import { type Answer, TOOL_NAMES, TOOLS } from "./tools.ts";

const now = () => new Date().toISOString() as Instant;
const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
let s: Scratch;
let home: string;
let entity: LegalEntityId;
const runs = {} as Record<"ceo" | "gm", { run: string; key: string; role: RoleId }>;
// The portfolio's verifier, which no run here acts as.
let reviewer: RoleId;
let server: ReturnType<typeof toolServer>;
let bare: ReturnType<typeof toolServer>;
let dir: string;
let b: Brain;

before(async () => {
	s = await scratch("claimtool");
	entity = newId("legal_entity") as LegalEntityId;
	const business = newId("business") as BusinessId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	const tty = newId("task_type");
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	for (const t of ["ceo", "gm"] as const) {
		const role = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, $2, $3)", [role, t === "gm" ? business : null, t]);
		const [task, run, key] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex")];
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, role]);
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, task, role, entity, createHash("sha256").update(key).digest("hex"), TOOL_NAMES]);
		runs[t] = { run, key, role };
	}
	reviewer = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, 'independent_reviewer')", [reviewer]);
	home = mkdtempSync(join(tmpdir(), "claim-tool-"));
	dir = join(home, "brain.git");
	b = brain({ pool: s.control, entity, dir, worker: fakeWorker(dir) });
	await b.open(now());
	server = toolServer({ pool: s.control, authority: null, now, brain: b });
	bare = toolServer({ pool: s.control, authority: null, now });
});
after(async () => {
	await s.drop();
	rmSync(home, { recursive: true, force: true });
});

const draft = (path: string) => ({ path, scope: "portfolio", title: "Refunds arrive early", description: "Refunds arrive early.", kind: "other", data_class: "business_internal", source: `evt_${"0".repeat(26)}`, observed_at: day(0), confidence: "medium", review_by: day(9), body: "Most refund requests arrive within two days of the first charge." });
const proposed = async (path: string) => Number((await s.admin.query("select count(*)::int as n from event where type = 'claim.proposed' and payload ->> 'path' = $1", [path])).rows[0].n);
const stalled = (ms: number) => new Promise<"stalled">((r) => setTimeout(() => r("stalled"), ms).unref());
// office_control sessions on the scratch database that give up a lock wait after 10 s, so calls that wait on each
// other end in an error instead of a hang.
function controlPool(max: number): pg.Pool {
	const u = new URL(s.url);
	u.username = "office_control";
	return new pg.Pool({ connectionString: u.toString(), max, options: "-c lock_timeout=10000" });
}
// Returns once a session of the scratch database waits on a lock, or after 10 s.
async function lockWaiter(): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if ((await s.admin.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0].n) return;
		await new Promise((r) => setTimeout(r, 25));
	}
}

test("PR-17: propose_claim proposes the claim through control's brain publisher, as the run's role", async () => {
	const r = await server.call({ ...runs.ceo, tool: "propose_claim", input: draft("portfolio/refunds-early.md") });
	assert.equal(r.ok, true, JSON.stringify(r));
	const { claim, status } = (r as { ok: true; result: { claim: string; status: string } }).result;
	assert.equal(status, "proposed");
	const ev = (await s.admin.query("select payload from event where type = 'claim.proposed' and payload ->> 'claim' = $1", [claim])).rows;
	assert.equal(ev.length, 1, "the publisher appended the claim's event");
	assert.equal(ev[0].payload.path, "portfolio/refunds-early.md");

	const gm = await server.call({ ...runs.gm, tool: "propose_claim", input: draft("portfolio/gm-guess.md") });
	assert.deepEqual([gm.ok, (gm as { refused?: string }).refused], [false, "not_author"], "a GM may not write in the portfolio scope");
	const extra = await server.call({ ...runs.ceo, tool: "propose_claim", input: { ...draft("portfolio/extra.md"), status: "verified" } });
	assert.deepEqual([extra.ok, (extra as { refused?: string }).refused], [false, "bad_input"], "control sets the status, not the agent");
	const none = await bare.call({ ...runs.ceo, tool: "propose_claim", input: draft("portfolio/none.md") });
	assert.deepEqual([none.ok, (none as { refused?: string }).refused], [false, "unavailable"]);
});

test("PR-17: propose_claim's MCP schema is the claim control takes: its required fields alone propose a claim, and control takes each of its other fields", async () => {
	const { properties, required } = TOOLS.propose_claim.inputSchema;
	const full: Record<string, string> = draft("portfolio/schema-required.md");
	const input = Object.fromEntries(required.map((k) => [k, full[k]]));
	const r = await server.call({ ...runs.ceo, tool: "propose_claim", input });
	assert.equal(r.ok, true, JSON.stringify(r));
	for (const k of Object.keys(properties).filter((k) => !required.includes(k))) {
		const x = await server.call({ ...runs.ceo, tool: "propose_claim", input: { ...input, path: `portfolio/schema-${k.replaceAll("_", "-")}.md`, [k]: "x" } });
		assert.ok(x.ok || x.refused !== "bad_input" || !x.message.startsWith(`${k}: `), `control refuses the schema's field ${k}: ${JSON.stringify(x)}`);
	}
});

test("G-70: propose_claim's claim lands in the call's transaction, after its agent.tool_called row, or not at all", async () => {
	const git = repo(dir);
	const head = await git.head();
	// The database refuses control's agent.tool_called row, as it would any append that cannot commit: no claim lands.
	await s.admin.query("update event_type set inserter = 'office_runner' where type = 'agent.tool_called'");
	try {
		await assert.rejects(server.call({ ...runs.ceo, tool: "propose_claim", input: draft("portfolio/unrecorded.md") }), Unrecorded);
	} finally {
		await s.admin.query("update event_type set inserter = 'office_control' where type = 'agent.tool_called'");
	}
	assert.equal(await git.head(), head, "a call whose row did not commit moved the branch");
	assert.equal(await proposed("portfolio/unrecorded.md"), 0);
	// The call's transaction takes every statement, the claim's commit lands, and then the transaction fails to commit:
	// the branch moves back, so the replay finds no commit without its event.
	const failing = toolServer({ pool: failingCommit(s.control), authority: null, now, brain: b });
	await assert.rejects(failing.call({ ...runs.ceo, tool: "propose_claim", input: draft("portfolio/uncommitted.md") }), Unrecorded);
	assert.equal(await git.head(), head, "a call that did not commit left its claim on the branch");
	await b.open(now());
	assert.equal(await proposed("portfolio/uncommitted.md"), 0, "the replay appended the event of a call that did not commit");
	// With the row able to commit, the same proposal lands with its row, so both paths above were live.
	const r = await server.call({ ...runs.ceo, tool: "propose_claim", input: draft("portfolio/uncommitted.md") });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(await proposed("portfolio/uncommitted.md"), 1);
	assert.notEqual(await git.head(), head);
});

test("G-70: a propose_claim call reads the database only on its own connection, so it finishes on a pool of one", async () => {
	const one = controlPool(1);
	const srv = toolServer({ pool: one, authority: null, now, brain: brain({ pool: one, entity, dir, worker: fakeWorker(dir) }) });
	// The draft names its owner, so both of the publisher's role reads run inside the call.
	const r = await Promise.race([srv.call({ ...runs.ceo, tool: "propose_claim", input: { ...draft("portfolio/one-connection.md"), owner: runs.ceo.role } }), stalled(10_000)]);
	assert.notEqual(r, "stalled", "the call waited for a second connection while its transaction held the chain heads");
	assert.equal((r as Answer).ok, true, JSON.stringify(r));
	await close(one);
});

// A publisher and a tool server on one pool. The call's transaction starts another write of the same publisher once:
// after the call's agent.tool_called row (`called`), or in place of its commit, which then fails (`commit`).
type Written = { ok: true } | { ok: false; reason: string };
const proposing = (path: string) => (pub: Brain) => pub.propose({ role: runs.ceo.role, draft: draft(path) as Draft, at: now() });
function withOtherWrite(at: "called" | "commit", write: (pub: Brain) => Promise<Written>) {
	const pool = controlPool(8);
	const pub = brain({ pool, entity, dir, worker: fakeWorker(dir) });
	let other: Promise<string> | null = null;
	// Another write of the same publisher, outside any call: its commit lands on the branch, then its event waits on
	// the chain heads the call's transaction holds.
	const start = async () => {
		other = write(pub).then((x) => (x.ok ? "ok" : x.reason), (e: Error) => `threw: ${e.message}`);
		await lockWaiter();
	};
	const srv = toolServer({
		pool: through(pool, async (c, sql, p) => {
			if (at === "commit" && sql === "commit" && !other) {
				await start();
				throw new Error("fixture: the commit failed");
			}
			const r = await c.query(sql, p);
			if (at === "called" && p?.[1] === "agent.tool_called" && !other) await start();
			return r;
		}),
		authority: null,
		now,
		brain: pub,
	});
	return { srv, pub, other: () => other ?? "never started", end: () => close(pool) };
}

test("G-70: a propose_claim call does not wait behind its publisher's other write, which waits on the call's chain heads", async () => {
	const w = withOtherWrite("called", proposing("portfolio/queued.md"));
	const r = await w.srv.call({ ...runs.ceo, tool: "propose_claim", input: draft("portfolio/in-call.md") });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(await w.other(), "ok", "the other write waited on the call while the call waited on it");
	await w.end();
});

test("G-70: a propose_claim call that does not commit after another write landed on its claim leaves neither the claim nor its event, before or after a replay", async () => {
	const git = repo(dir);
	const w = withOtherWrite("commit", proposing("portfolio/on-top.md"));
	await assert.rejects(w.srv.call({ ...runs.ceo, tool: "propose_claim", input: draft("portfolio/under.md") }), Unrecorded);
	assert.equal(await w.other(), "ok");
	const files = await git.files(await git.head());
	assert.equal(files.has("portfolio/under.md"), false, "the claim of a call that did not commit stayed on the branch");
	assert.equal(files.has("portfolio/on-top.md"), true, "the write on top of it came off the branch");
	assert.equal(await proposed("portfolio/under.md"), 0);
	await w.pub.open(now());
	assert.equal(await proposed("portfolio/under.md"), 0, "the replay appended the event of a call that did not commit");
	assert.equal(await proposed("portfolio/on-top.md"), 1);
	await w.end();
});

test("G-70: a propose_claim call's claim that a reviewer verified before the call failed comes off the branch and out of its folder's README", async () => {
	const git = repo(dir);
	const path = "portfolio/verified-under.md";
	// The independent reviewer verifies the call's claim from the branch, so its README lists it, before the call ends.
	const w = withOtherWrite("commit", async (pub) => {
		const text = (await git.blobs([(await git.files(await git.head())).get(path) ?? ""])).values().next().value ?? "";
		const claim = /^id: (\S+)$/m.exec(text)?.[1] ?? assert.fail(`no claim at ${path}`);
		return pub.transition({ role: reviewer, claim: claim as never, act: "verify", at: now() });
	});
	await assert.rejects(w.srv.call({ ...runs.ceo, tool: "propose_claim", input: draft(path) }), Unrecorded);
	assert.equal(await w.other(), "ok");
	const files = await git.files(await git.head());
	assert.equal(files.has(path), false, "the claim of a call that did not commit stayed on the branch");
	const listing = (await git.blobs([files.get("portfolio/README.md") ?? ""])).get(files.get("portfolio/README.md") ?? "") ?? "";
	assert.match(listing, /^# portfolio$/m);
	assert.ok(!listing.includes("verified-under.md"), "the folder's README still lists the claim it took off");
	assert.equal(await proposed(path), 0);
	await w.end();
});

// A tool server whose call's COMMIT reaches the server and commits, after which the answer is lost, as a dropped
// connection loses it: the call cannot tell whether it landed. With `top`, another write of the publisher lands on the
// branch first, on the call's claim, and its event waits on the call's chain heads.
function lostAnswer(pool: pg.Pool, pub: Brain, top: string | null) {
	let other: Promise<unknown> = Promise.resolve();
	const srv = toolServer({
		pool: through(pool, async (c, sql, p) => {
			if (sql !== "commit") return c.query(sql, p);
			if (top) {
				const git = repo(dir);
				const head = await git.head();
				other = pub.propose({ role: runs.ceo.role, draft: draft(top) as Draft, at: now() });
				for (let i = 0; i < 400 && (await git.head()) === head; i++) await new Promise((r) => setTimeout(r, 25));
			}
			await c.query("commit");
			throw new Error("fixture: the connection dropped after COMMIT");
		}),
		authority: null,
		now,
		brain: pub,
	});
	return { srv, other: () => other };
}

test("G-70: a propose_claim call whose COMMIT landed but whose answer was lost keeps its claim and event, alone or under another write, before and after a replay", async () => {
	const git = repo(dir);
	for (const [path, top] of [["portfolio/in-doubt-alone.md", null], ["portfolio/in-doubt-under.md", "portfolio/in-doubt-top.md"]] as const) {
		const w = lostAnswer(s.control, b, top);
		await assert.rejects(w.srv.call({ ...runs.ceo, tool: "propose_claim", input: draft(path) }), Unrecorded);
		await w.other();
		assert.equal(await proposed(path), 1, `${path}: the call's claim event did not commit`);
		assert.equal((await git.files(await git.head())).has(path), true, `${path}: the undo took off the claim of a call that committed`);
		await b.open(now());
		assert.equal((await git.files(await git.head())).has(path), true, `${path}: the replay took off the claim of a call that committed`);
		assert.equal(await proposed(path), 1);
		if (top) assert.equal(await proposed(top), 1);
	}
});

test("G-70: a propose_claim call whose COMMIT answer was lost finishes on a pool of one, with its claim", async () => {
	const one = controlPool(1);
	try {
		const w = lostAnswer(one, brain({ pool: one, entity, dir, worker: fakeWorker(dir) }), null);
		const r = await Promise.race([w.srv.call({ ...runs.ceo, tool: "propose_claim", input: draft("portfolio/in-doubt-one.md") }).catch((e: Error) => e), stalled(10_000)]);
		assert.notEqual(r, "stalled", "the call's undo waited for a second connection while the call held the only one");
		assert.ok(r instanceof Unrecorded, String(r));
		assert.equal((await repo(dir).files(await repo(dir).head())).has("portfolio/in-doubt-one.md"), true, "the undo took off the claim of a call that committed");
	} finally {
		await close(one);
	}
});

test("PR-17: a call to a tool outside the agent tools is refused as no tool, before any grant is read", async () => {
	const r = await server.call({ ...runs.ceo, tool: "delete_claims", input: {} });
	assert.deepEqual([r.ok, (r as { refused?: string }).refused], [false, "unknown_tool"]);
});
