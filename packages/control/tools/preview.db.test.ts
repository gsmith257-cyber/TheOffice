// A11 deploy-path/preview through the agent tools, against Postgres: the venture's developer asks for a preview of a
// commit with `submit`, record kind release.preview, and control calls the executor's preview port for the run's own
// venture. The port is a fake that answers as the executor's deployer does: a revision for a green commit, ci_not_green
// for a red one. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/preview.db.test.ts
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { joinable } from "./joined.ts";
import { type Preview, toolServer } from "./server.ts";

const now = () => new Date().toISOString() as Instant;
const GREEN = "0123456789abcdef0123456789abcdef01234567";
const RED = "fedcba9876543210fedcba9876543210fedcba98";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

let s: Scratch;
let entity: LegalEntityId;
let business: BusinessId;
const previews: Parameters<Preview>[0][] = [];
let server: ReturnType<typeof toolServer>;
before(async () => {
	s = await scratch("toolpreview");
	entity = newId("legal_entity") as LegalEntityId;
	business = newId("business") as BusinessId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	const joined = joinable(s.control);
	server = toolServer({
		pool: joined.pool,
		trials: { within: joined.within, judge: async () => null },
		authority: null,
		now,
		delivery: {
			checkPreview: async () => assert.fail("no release check here"),
			preview: async (r) => (previews.push(r), r.commit === GREEN ? { ok: true, revision: `${r.app}--${r.commit.slice(0, 12)}` } : { ok: false, reason: "ci_not_green" }),
		},
	});
});
after(async () => {
	await s.drop();
});

// A live run of a role of the venture named `name`, hired as a worker with `skill` when one is given.
async function runOf(name: string, skill: string | null, trial = false) {
	const [role, task, run, key, tty] = [newId("role") as RoleId, newId("task"), newId("agent_run"), randomBytes(16).toString("hex"), newId("task_type")];
	await s.admin.query("insert into role values ($1, $2, $3)", [role, business, name]);
	if (skill) {
		const [gm, stf, route] = [newId("role"), newId("staffing_request"), `route-${role.slice(-6).toLowerCase()}`];
		await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
		await s.admin.query("insert into plan_account (id, tool, route_order) select $1, 'claude-code', coalesce(max(route_order), 0) + 1 from plan_account", [route]);
		await s.admin.query("insert into staffing_request (id, business, requester) values ($1, $2, $3)", [stf, business, gm]);
		await s.admin.query("insert into staffing_allowance (entity, route, holder, business, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, 100, $4, now())", [entity, route, business, gm]);
		await s.admin.query(
			"insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at) values ($1, $2, $3, $4, '{developer.release}', 'strong', $5, 50, 'active', $6, $7, now())",
			[role, entity, business, skill, route, gm, stf],
		);
	}
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, role]);
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools, evaluation_key, trial) values ($1, $2, $3, $4, $5, true, '{query,submit,request_action,report}', $6, $7)", [run, task, role, entity, sha256(key), "6".repeat(64), trial]);
	return (record: unknown) => server.call({ run, key, tool: "submit", input: { record } });
}
const preview = (commit: string) => ({ kind: "release.preview", app: "pilot-web", commit });
const answer = (r: { ok: boolean; refused?: string; result?: unknown }) => (r.ok ? r.result : r.refused);

test("A11: the developer's release.preview of a green commit reaches the executor's preview for its own venture and answers the revision", async () => {
	const submit = await runOf("worker", "developer");
	assert.deepEqual(answer(await submit(preview(GREEN))), { revision: `pilot-web--${GREEN.slice(0, 12)}` });
	assert.deepEqual(previews.at(-1), { business, app: "pilot-web", commit: GREEN });
});

test("A11: a red commit is refused with the executor's ci_not_green, and a malformed record reaches no port", async () => {
	const submit = await runOf("worker", "developer");
	assert.equal(answer(await submit(preview(RED))), "ci_not_green");
	const before = previews.length;
	assert.equal(answer(await submit({ ...preview(GREEN), commit: "main" })), "bad_input");
	assert.equal(answer(await submit({ ...preview(GREEN), business: "biz_other" })), "bad_input");
	assert.equal(answer(await submit({ ...preview(GREEN), image: "registry.example/pilot-web:latest" })), "bad_input", "the executor finds the image it built");
	assert.equal(previews.length, before);
});

test("A11: a QA run, and a worker hired with another skill, may not submit release.preview, and reach no port", async () => {
	const before = previews.length;
	assert.equal(answer(await (await runOf("qa", null))(preview(GREEN))), "not_developer");
	assert.equal(answer(await (await runOf("worker", "support"))(preview(GREEN))), "not_developer");
	assert.equal(previews.length, before);
	const refused = (await s.admin.query("select payload ->> 'reason' as reason from event where type = 'agent.tool_called' and payload ->> 'allowed' = 'false' order by seq")).rows.map((r) => r.reason);
	assert.deepEqual(refused.slice(-2), ["not_developer", "not_developer"]);
});

test("L157: a trial previews nothing, since no rollback would take the preview back", async () => {
	const submit = await runOf("worker", "developer", true);
	const before = previews.length;
	assert.equal(answer(await submit(preview(GREEN))), "trial");
	assert.equal(previews.length, before);
});
