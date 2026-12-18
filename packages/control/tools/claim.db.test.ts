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
import { brain } from "../brain/brain.ts";
import { fakeWorker } from "../brain/worker.ts";
import { type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { toolServer } from "./server.ts";
import { TOOL_NAMES, TOOLS } from "./tools.ts";

const now = () => new Date().toISOString() as Instant;
const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
let s: Scratch;
let home: string;
const runs = {} as Record<"ceo" | "gm", { run: string; key: string }>;
let server: ReturnType<typeof toolServer>;
let bare: ReturnType<typeof toolServer>;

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
	const dir = join(home, "brain.git");
	const b = brain({ pool: s.control, entity, dir, worker: fakeWorker(dir) });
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

test("PR-17: a call to a tool outside the agent tools is refused as no tool, before any grant is read", async () => {
	const r = await server.call({ ...runs.ceo, tool: "delete_claims", input: {} });
	assert.deepEqual([r.ok, (r as { refused?: string }).refused], [false, "unknown_tool"]);
});
