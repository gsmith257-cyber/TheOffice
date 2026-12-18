// A hold release through the agent tools, against Postgres: `decide` on a hold's id releases it as the run's role,
// through authority's releaseHold in the call's transaction (docs/spec/06-agents-and-models.md, `decide`: "a hold
// release"; docs/spec/04-authority.md: `hold.release` goes to the Controller for treasury holds). The Controller's
// unexplained-effect playbook ends this way. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/hold.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { authority } from "../authority/authority.ts";
import { type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { toolServer } from "./server.ts";
import { TOOL_NAMES } from "./tools.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const now = () => new Date().toISOString() as Instant;
const TITLES: RoleTitle[] = ["controller", "gm"];

let s: Scratch;
let entity: LegalEntityId;
const role = {} as Record<RoleTitle, RoleId>;
const runs = {} as Record<RoleTitle, { run: string; key: string }>;
let a: ReturnType<typeof authority>;
let server: ReturnType<typeof toolServer>;
before(async () => {
	s = await scratch("holdtool");
	entity = newId("legal_entity") as LegalEntityId;
	const business = newId("business") as BusinessId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	const tty = newId("task_type");
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	for (const t of TITLES) {
		role[t] = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "gm" ? business : null, t]);
		const [task, run, key] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex")];
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, t === "gm" ? business : null, tty, role[t]]);
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, task, role[t], entity, createHash("sha256").update(key).digest("hex"), TOOL_NAMES]);
		runs[t] = { run, key };
	}
	a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	server = toolServer({ pool: s.control, authority: a, now });
});
after(async () => {
	await s.drop();
});

const call = (t: RoleTitle, input: unknown) => server.call({ ...runs[t], tool: "decide", input });
const refused = (r: { ok: boolean }) => [r.ok, (r as { refused?: string }).refused];
const place = async (cls: "treasury" | "audit") => {
	const r = await a.placeHold({ scope: { scope: "entity", entity }, class: cls, by: role.controller, at: now() });
	return r.ok ? r.value : assert.fail(JSON.stringify(r));
};

test("spec 06 decide: the Controller's run releases the entity's treasury hold on its id, and a GM, an audit hold or a decision that is no release is refused", async () => {
	const treasury = await place("treasury");
	const audit = await place("audit");
	const release = { outcome: "released" };

	assert.deepEqual(refused(await call("controller", { request: treasury, decision: { outcome: "approved", expires_at: now() } })), [false, "bad_input"], "a hold takes a release, not an approval");
	assert.deepEqual(refused(await call("gm", { request: treasury, decision: release })), [false, "not_a_releaser"], "a GM releases no treasury hold");
	assert.deepEqual(refused(await call("controller", { request: audit, decision: release })), [false, "not_a_releaser"], "only the owner releases an audit hold");

	const r = await call("controller", { request: treasury, decision: release });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.deepEqual((r as { ok: true; result: unknown }).result, { hold: treasury, released: true });
	const row = (await s.admin.query("select released_by, released_at from hold where id = $1", [treasury])).rows[0];
	assert.equal(row.released_by, role.controller);
	assert.ok(row.released_at, "the hold is released");
	const ev = (await s.admin.query("select actor from event where type = 'hold.released' and payload ->> 'hold' = $1", [treasury])).rows;
	assert.equal(ev.length, 1, "one hold.released names the hold");
	assert.equal((await s.admin.query("select from hold where id = $1 and released_at is null", [audit])).rowCount, 1, "the audit hold stays");

	assert.deepEqual(refused(await call("controller", { request: treasury, decision: release })), [false, "wrong_state"], "a released hold is not released twice");
	assert.deepEqual(refused(await call("controller", { request: `hold_${"0".repeat(26)}`, decision: release })), [false, "wrong_state"]);
});
