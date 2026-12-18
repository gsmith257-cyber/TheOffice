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
import type pg from "pg";
import { type Brain, brain } from "../brain/brain.ts";
import { repo } from "../brain/repo.ts";
import { fakeWorker } from "../brain/worker.ts";
import { type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { toolServer, Unrecorded } from "./server.ts";
import { TOOL_NAMES, TOOLS } from "./tools.ts";

const now = () => new Date().toISOString() as Instant;
const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
let s: Scratch;
let home: string;
const runs = {} as Record<"ceo" | "gm", { run: string; key: string }>;
let server: ReturnType<typeof toolServer>;
let bare: ReturnType<typeof toolServer>;
let dir: string;
let b: Brain;

before(async () => {
	s = await scratch("claimtool");
	const entity = newId("legal_entity") as LegalEntityId;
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
		runs[t] = { run, key };
	}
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

// `pool`, whose transactions run each statement through `query`, given the client it would run on.
const through = (pool: pg.Pool, query: (c: pg.PoolClient, sql: string, p?: unknown[]) => Promise<unknown>) =>
	({
		query: (sql: string, p?: unknown[]) => pool.query(sql, p),
		connect: async () => {
			const c = await pool.connect();
			return new Proxy(c, { get: (t, k) => (k === "query" ? (sql: string, p?: unknown[]) => query(t, sql, p) : typeof (t as never)[k] === "function" ? ((t as never)[k] as (...a: unknown[]) => unknown).bind(t) : (t as never)[k]) });
		},
	}) as unknown as pg.Pool;

test("G-70: propose_claim's claim lands in the call's transaction, after its agent.tool_called row, or not at all", async () => {
	const git = repo(dir);
	const proposed = async (path: string) => Number((await s.admin.query("select count(*)::int as n from event where type = 'claim.proposed' and payload ->> 'path' = $1", [path])).rows[0].n);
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
	const failing = toolServer({ pool: through(s.control, (c, sql, p) => (sql === "commit" ? Promise.reject(new Error("fixture: the commit failed")) : c.query(sql, p))), authority: null, now, brain: b });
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

test("PR-17: a call to a tool outside the agent tools is refused as no tool, before any grant is read", async () => {
	const r = await server.call({ ...runs.ceo, tool: "delete_claims", input: {} });
	assert.deepEqual([r.ok, (r as { refused?: string }).refused], [false, "unknown_tool"]);
});
