// What a `report` comes to, against Postgres: its result is checked against the task type's schema, and a result control
// keeps as a record is filed with it (records.ts FILINGS, L125 and L126). Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/report.db.test.ts
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { digestModel, afford, ok, operating, type Team, team } from "../research/team-fixture.ts";
import { type Ctx, moveIdea } from "../research/research.ts";
import { fileEvidencePack, fileIdeaCard } from "../research/team.ts";
import { loadTaskTypes } from "../tasks/load.ts";
import { type Scratch, scratch, type World, world } from "../treasury/fixture.ts";
import { joinable } from "./joined.ts";
import { FILINGS, records } from "./records.ts";
import { toolServer } from "./server.ts";

const now = () => new Date().toISOString() as Instant;
const registry = loadTaskTypes();
const PACK = JSON.parse(readFileSync(new URL("../../../task-types/research/evidence_pack.eval.json", import.meta.url), "utf8")).cases[0].output;

let s: Scratch;
let w: World;
let t: Team;
let server: ReturnType<typeof toolServer>;
before(async () => {
	s = await scratch("reporttool");
	w = await world(s);
	t = await team(s, w);
	const joined = joinable(s.control);
	server = toolServer({ pool: joined.pool, authority: null, now, records: records({ joined, entity: w.entity, registry, research: { policy: operating } } as never) });
});
after(async () => {
	await s.drop();
});

type Reply = { ok: boolean; result?: any; refused?: string; message?: string };
// A live run of a task type for a role, which answers `report`.
async function running(by: Ctx, type: string, input: object = {}) {
	const [task, run, key] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex")];
	await s.admin.query("insert into task_type (id, name, automation_level) values ($1, $2, 'per_business') on conflict (name) do nothing", [newId("task_type"), type]);
	await s.admin.query("insert into task (id, task_type, owner_role, deadline, input) select $1, id, $3, now() + interval '1 day', $4 from task_type where name = $2", [task, type, by.role, input]);
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{report}')", [run, task, by.role, w.entity, createHash("sha256").update(key).digest("hex")]);
	return async (kind: string, body: object): Promise<Reply> => (await server.call({ run, key, tool: "report", input: { kind, body } })) as Reply;
}
const count = async (table: string) => Number((await s.admin.query(`select count(*) as n from ${table}`)).rows[0].n);
let n = 0;
const card = (change: object = {}) => ({ buyer: `independent bookkeepers, practice ${++n}`, problem: "chasing clients each month for missing receipts", offer: "a receipt-chasing service", why_now: "complaints doubled this year (observed)", evidence: ["ev_forum_2026_11"], lens: "manual services", ...change });

test("L125: a result that does not fit its task type's schema is refused with every problem and attaches nothing, and any other report is attached", async () => {
	const report = await running(t.creative, "research.idea_card", { lens: "manual services" });
	const { offer: _, ...bare } = card();
	const refused = await report("research.idea_cards", { cards: [bare], extra: 1 });
	assert.deepEqual([refused.ok, refused.refused], [false, "bad_report"]);
	for (const part of ["$.cards[0].offer is missing", "$.dropped is missing", "$.extra is not allowed"]) assert.ok(refused.message!.includes(part), `${refused.message} names ${part}`);
	assert.deepEqual([await count("task_report"), await count("idea_card")], [0, 0]);
	const note = await report("challenge.evidence", { any: "shape" });
	assert.deepEqual([note.ok, note.result?.report, "filed" in note.result], [true, 1, false]);
	// A type outside the registry has no schema here, and the judge has none either.
	assert.equal((await (await running(t.lead, "mail.draft_left"))("research.idea_cards", {})).ok, true);
});

test("L126: a report files each of its cards or none, once per run", async () => {
	const report = await running(t.creative, "research.idea_card", { lens: "manual services" });
	const before = [await count("idea"), await count("idea_card"), await count("task_report")];
	const refused = await report("research.idea_cards", { cards: [card(), card({ evidence: [] })], dropped: [] });
	assert.deepEqual([refused.refused, refused.message], ["invalid_record", "control refused research.idea_cards: invalid_record (item 2; $.evidence is empty)"]);
	assert.deepEqual([await count("idea"), await count("idea_card"), await count("task_report")], before, "the first card is not filed either");
	const [one, two] = [card(), card()];
	const filed = await report("research.idea_cards", { cards: [one, two, { ...one }], dropped: [{ idea: "a bank", constraint: "regulated_financial_services" }] });
	assert.equal(filed.ok, true, filed.message);
	assert.deepEqual(filed.result.filed.map((f: { merged: boolean }) => f.merged), [false, false, true]);
	assert.equal(filed.result.filed[2].idea, filed.result.filed[0].idea);
	assert.equal(await count("idea_card"), before[1]! + 3);
	assert.equal((await report("research.idea_cards", { cards: [card()], dropped: [] })).refused, "already_reported");
	assert.equal(await count("idea_card"), before[1]! + 3);
	// The filing keeps its own rules: another title's report files nothing and attaches nothing.
	assert.equal((await (await running(t.lead, "research.idea_card"))("research.idea_cards", { cards: [card()], dropped: [] })).refused, "not_permitted");
});

test("L126: a record a report files is about its task's own idea", async () => {
	const at = now();
	const ideas = [ok(await fileIdeaCard(s.control, t.creative, card(), at)).idea, ok(await fileIdeaCard(s.control, t.creative, card(), at)).idea];
	for (const idea of ideas) ok(await moveIdea(s.control, t.lead, operating, { idea, to: "screen" }));
	const pack = (idea: string) => ({ ...PACK, idea });
	const report = await running(t.market, "research.evidence_pack", { idea: ideas[0] });
	const other = await report("research.evidence_pack", pack(ideas[1]!));
	assert.deepEqual([other.refused, other.message!.includes(ideas[0]!)], ["not_your_task", true]);
	assert.equal(await count("evidence_pack"), 0);
	assert.equal((await report("research.evidence_pack", pack(ideas[0]!))).ok, true);
	assert.deepEqual((await s.admin.query("select idea, author from evidence_pack")).rows, [{ idea: ideas[0], author: t.market.role }]);
	// The model record of an idea in Model, whose id the answer gives.
	const yes = { ...pack(ideas[1]!), operability: Object.fromEntries(Object.keys(PACK.operability).map((k) => [k, { answer: "yes", evidence: ["clm_01JF6Q3M8V0000000000000001"] }])) };
	ok(await fileEvidencePack(s.control, t.market, yes, at));
	await afford(s, t, ideas[1]!, at);
	ok(await moveIdea(s.control, t.lead, operating, { idea: ideas[1]!, to: "model" }));
	const model = await (await running(t.quant, "research.model_record", { idea: ideas[1] }))("research.model_record", digestModel(ideas[1]!));
	assert.equal(model.ok, true, model.message);
	assert.equal(model.result.filed, (await s.admin.query("select id from model_record")).rows[0].id);
});

test("L126: the CEO's capital memo is the one control computes from its options, and a memo that differs is refused by name", async () => {
	const report = await running(t.ceo, "ceo.capital_review", { week: "2026-12-21", treasury_review: "none" });
	const memo = (change: object = {}) => ({ treasury_review: "none", options: [], ranking: ["hold_cash"], limit_changes: [], memo: "No option this week.", ...change });
	assert.equal((await report("capital.memo", memo({ ranking: [] }))).refused, "hold_cash_missing");
	assert.equal((await report("capital.memo", memo({ treasury_review: newId("event") }))).refused, "stale_review");
	const filed = await report("capital.memo", memo());
	assert.equal(filed.ok, true, filed.message);
	assert.equal(filed.result.filed.event, (await s.admin.query("select id from event where type = 'capital.memo'")).rows[0].id);
});

test("L126: every filing is of a registered task type, whose schema has each field the record takes from its task", () => {
	for (const [name, f] of Object.entries(FILINGS)) {
		const type = registry.types.get(name);
		assert.ok(type && type.tools.includes("report"), name);
		for (const k of f.about) for (const x of [type.input, type.output.schema]) assert.ok(x.type === "object" && x.required.includes(k), `${name} ${k}`);
	}
});
