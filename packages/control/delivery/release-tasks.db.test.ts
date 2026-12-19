// A15 deploy-path/release-tasks against Postgres: openReleaseTasks opens the GM's launch plan for an incubating venture,
// the developer's release task for a green commit without a preview, QA's release check for each preview, the developer's
// release task again once QA passes, and the GM's approval task for a deploy.release that waits on the GM. Each task
// opens once however often it runs. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/delivery/release-tasks.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { loadTaskTypes, REPO } from "../tasks/load.ts";
import { taskControl } from "../tasks/tasks.ts";
import { close, type Scratch, scratch } from "../treasury/fixture.ts";
import { openReleaseTasks } from "./release-tasks.ts";

const operating = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8"));
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REVISION = `pilot-web--${COMMIT.slice(0, 12)}`;
const at = () => new Date().toISOString() as Instant;

let s: Scratch;
let executor: pg.Pool;
let entity: LegalEntityId;
let business: BusinessId;
const role = { gm: "", qa: "", developer: "" } as Record<"gm" | "qa" | "developer", RoleId>;
let tc: ReturnType<typeof taskControl>;
before(async () => {
	s = await scratch("releasetasks");
	const u = new URL(s.url);
	u.username = "office_executor";
	executor = new pg.Pool({ connectionString: u.toString(), max: 1 });
	entity = newId("legal_entity") as LegalEntityId;
	business = newId("business") as BusinessId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, operating]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Pilot')", [business, entity]);
	for (const k of ["gm", "qa", "developer"] as const) {
		role[k] = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, $2, $3)", [role[k], business, k === "developer" ? "worker" : k]);
	}
	// The developer is a worker hired with the developer skill.
	const [stf, route] = [newId("staffing_request"), "route-release-a"];
	await s.admin.query("insert into plan_account (id, tool, route_order) select $1, 'claude-code', coalesce(max(route_order), 0) + 1 from plan_account", [route]);
	await s.admin.query("insert into staffing_request (id, business, requester) values ($1, $2, $3)", [stf, business, role.gm]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, business, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, 100, $4, now())", [entity, route, business, role.gm]);
	await s.admin.query(
		"insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at) values ($1, $2, $3, 'developer', '{developer.release}', 'strong', $4, 50, 'active', $5, $6, now())",
		[role.developer, entity, business, route, role.gm, stf],
	);
	tc = taskControl({
		pool: s.control,
		registry: loadTaskTypes(),
		policy: operating.loop.ladder,
		briefingCap: operating.loop.briefing_max_tokens,
		review: async () => assert.fail("no review here"),
		tz: "UTC",
		caps: { tasks_per_role_per_day: Number.MAX_SAFE_INTEGER, open_tasks_per_role: Number.MAX_SAFE_INTEGER },
	});
	await tc.sync();
});
after(async () => {
	await close(executor);
	await s.drop();
});

const open = async () => (await openReleaseTasks(s.control, tc, at())).opened;
// The venture's tasks of `type`, each as [owner, input].
const tasks = async (type: string) =>
	(await s.admin.query("select t.owner_role, t.input from task t join task_type y on y.id = t.task_type where y.name = $1 and t.business = $2 order by t.input ? 'preview_check', t.input::text", [type, business])).rows.map((r) => [r.owner_role, r.input]);

test("A15: an incubating venture's GM gets gm.launch_plan once", async () => {
	assert.equal(await open(), 1);
	assert.deepEqual(await tasks("gm.launch_plan"), [[role.gm, { business }]]);
	assert.equal(await open(), 0, "a second call opens nothing");
});

test("A15: a green commit without a preview opens developer.release, release.previewed opens qa.release_check once, a QA pass opens developer.release again, and a deploy.release waiting on the GM opens gm.release_approval", async () => {
	await s.admin.query("insert into ci_result (business, commit_sha, pipeline, status, green, jobs, read_at) values ($1, $2, 7, 'success', true, '[]', now())", [business, COMMIT]);
	assert.equal(await open(), 1);
	assert.deepEqual(await tasks("developer.release"), [[role.developer, { business, commit: COMMIT }]]);
	assert.equal(await open(), 0);
	await executor.query("select append_event($1, 'release.previewed', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [newId("event"), entity, business, { app: "pilot-web", commit: COMMIT, image: "img", revision: REVISION, run: "r1", at: at() }]);
	assert.equal(await open(), 1);
	assert.deepEqual(await tasks("qa.release_check"), [[role.qa, { business, commit: COMMIT, revision: REVISION }]]);
	assert.equal(await open(), 0, "the preview's check opens once");
	const check = (await s.admin.query("insert into preview_check (business, commit_sha, revision, qa_role, passed, findings, checked_at) values ($1, $2, $3, $4, true, '[]', now()) returning id", [business, COMMIT, REVISION, role.qa])).rows[0].id;
	assert.equal(await open(), 1);
	assert.deepEqual(await tasks("developer.release"), [[role.developer, { business, commit: COMMIT }], [role.developer, { business, commit: COMMIT, preview_check: String(check) }]]);
	assert.equal(await open(), 0);
	const request = newId("action_request");
	await s.admin.query("insert into action_request (id, task, requester, digest, action) select $1, t.id, $2, $3, $4 from task t join task_type y on y.id = t.task_type where y.name = 'developer.release' and t.input ? 'preview_check'", [
		request,
		role.developer,
		"0".repeat(64),
		{ kind: "deploy.release", entity, business, commit: COMMIT, app: "pilot-web", image: "img", rollback: null, fixes: [], expires_at: at() },
	]);
	await s.admin.query("insert into approval_hop values ($1, 1, '{gm}', 'routed')", [request]);
	assert.equal(await open(), 1);
	assert.deepEqual(await tasks("gm.release_approval"), [[role.gm, { business, request }]]);
	assert.equal(await open(), 0);
	// The requested commit opens no further developer.release.
	assert.equal((await tasks("developer.release")).length, 2);
});

test("A15: a green commit previewed outside any task opens no developer.release", async () => {
	const commit = "fedcba9876543210fedcba9876543210fedcba98";
	await s.admin.query("insert into ci_result (business, commit_sha, pipeline, status, green, jobs, read_at) values ($1, $2, 8, 'success', true, '[]', now())", [business, commit]);
	await executor.query("select append_event($1, 'release.previewed', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [newId("event"), entity, business, { app: "pilot-web", commit, image: "img", revision: `pilot-web--${commit.slice(0, 12)}`, run: "r2", at: at() }]);
	await open();
	assert.deepEqual(
		(await tasks("developer.release")).filter(([, input]) => input.commit === commit),
		[],
		"the commit already has its preview",
	);
});
