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
import { delivery } from "./delivery.ts";
import { fileFailedBuilds, openReleaseTasks, shipFixes } from "./release-tasks.ts";
import { noProjects } from "../loop/store.ts";
import { sandboxTokens } from "./sandbox.ts";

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
// One build of the commit's image, as the executor records it (0077), ended as `state` says: its id.
async function built(b: BusinessId, commit: string, state: "queued" | "built" | "failed" | "interrupted", detail = "the build said no"): Promise<string> {
	const id = (await executor.query("insert into image_build (business, commit_sha, queued_at) values ($1, $2, now()) returning id::text", [b, commit])).rows[0].id;
	if (state === "queued") return id;
	await executor.query("update image_build set state = 'running', run = 'ca' || id where id = $1", [id]);
	await executor.query("update image_build set state = $2, image = $3, detail = $4, ended_at = now() where id = $1", [id, state, state === "built" ? `officeventures.azurecr.io/ventures/${b.toLowerCase()}@sha256:${"a".repeat(64)}` : null, state === "built" ? null : detail]);
	return id;
}
// The venture's tasks of `type`, each as [owner, input].
const tasks = async (type: string) =>
	(await s.admin.query("select t.owner_role, t.input from task t join task_type y on y.id = t.task_type where y.name = $1 and t.business = $2 order by t.input ? 'preview_check', t.input::text", [type, business])).rows.map((r) => [r.owner_role, r.input]);

test("A15: an incubating venture's GM gets gm.launch_plan once", async () => {
	assert.equal(await open(), 1);
	assert.deepEqual(await tasks("gm.launch_plan"), [[role.gm, { business }]]);
	assert.equal(await open(), 0, "a second call opens nothing");
});

test("A15: a green commit whose image is built, without a preview, opens developer.release, release.previewed opens qa.release_check once, a QA pass opens developer.release again, and a deploy.release waiting on the GM opens gm.release_approval", async () => {
	await s.admin.query("insert into ci_result (business, commit_sha, pipeline, status, green, jobs, read_at) values ($1, $2, 7, 'success', true, '[]', now())", [business, COMMIT]);
	assert.equal(await open(), 0, "no build yet: a preview would be refused (L141)");
	await built(business, COMMIT, "interrupted");
	assert.equal(await open(), 0);
	await built(business, COMMIT, "built");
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
	await built(business, commit, "built");
	await executor.query("select append_event($1, 'release.previewed', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [newId("event"), entity, business, { app: "pilot-web", commit, image: "img", revision: `pilot-web--${commit.slice(0, 12)}`, run: "r2", at: at() }]);
	await open();
	assert.deepEqual(
		(await tasks("developer.release")).filter(([, input]) => input.commit === commit),
		[],
		"the commit already has its preview",
	);
});

// 16's ship row (G-54): control ships what a release fixed once the executor deployed it, and an S1 stops holding checkout.
test("G-54: a deployed release ships the tickets in review it names in its fixes and carries the merge of, ending an S1's checkout hold; one it does not name, does not carry, or was rolled back or deployed before their review ships none", async () => {
	const d = delivery({ pool: s.control, tasks: tc, policy: operating });
	const b = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Shipping Lane', 'operating')", [b, entity]);
	const [gm, dev] = [newId("role"), newId("role")];
	for (const [id, name] of [[gm, "gm"], [dev, "worker"]]) await s.admin.query("insert into role values ($1, $2, $3)", [id, b, name]);
	const task = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, $2, id, $3, now() + interval '1 day' from task_type where name = 'developer.release'", [task, b, dev]);
	const say = (type: string, payload: Record<string, unknown>) => executor.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5)", [newId("event"), type, entity, b, payload]);
	const review = async (pr: number, severity: "S1" | "S3") => {
		const f = await d.file({ entity, business: b, by: gm, kind: "bug", severity, breaks: severity === "S1" ? ["checkout"] : [], summary: "Checkout answers an error", source: "support_case", found_by: "a case", evidence: { case: pr }, key_result: null, at: at() });
		const ticket = (f as { ticket: string }).ticket;
		await d.triage({ entity, ticket, by: gm, severity, breaks: severity === "S1" ? ["checkout"] : [], owner: dev, at: at() });
		await toReview(ticket, pr);
		return ticket;
	};
	const toReview = async (ticket: string, pr: number) => {
		await d.claim({ entity, ticket, by: dev, at: at() });
		assert.equal((await d.openReview({ entity, ticket, by: dev, pull_request: `!${pr}`, at: at() })).ok, true);
	};
	// A release of `commit` that names `fixes`, with the executor's read that it carries each merge in `carries`.
	const release = async (commit: string, fixes: string[], carries: [string, number][]) => {
		const id = newId("action_request");
		await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'succeeded')", [id, task, dev, "0".repeat(64), { kind: "deploy.release", entity, business: b, commit, app: "shipping", image: "img", rollback: null, fixes, expires_at: at() }]);
		for (const [ticket, mr] of carries) await s.admin.query("insert into fix_merge (business, ticket, merge_request, release_commit, merge_commit, merged_at, fixed, read_at) values ($1, $2, $3, $4, $4, now(), true, now())", [b, ticket, mr, commit]);
		return id;
	};
	const deploy = (id: string, commit: string) => say("release.deployed", { action_request: id, business: b, app: "shipping", commit, revision: `shipping--${commit.slice(0, 12)}`, at: at() });
	const states = async (...ids: string[]) => Promise.all(ids.map(async (id) => (await s.admin.query("select state, released_in from ticket where id = $1", [id])).rows[0]));
	const ship = async () => (await shipFixes(s.control, d, entity, at())).shipped;

	const [s1, unnamed, uncarried] = [await review(1, "S1"), await review(2, "S3"), await review(3, "S3")];
	const first = await release("a".repeat(40), [s1, uncarried], [[s1, 1], [unnamed, 2]]);
	assert.deepEqual(await ship(), [], "an approved release that is not deployed ships nothing");
	assert.equal(await d.checkoutHeld(b), true);
	await deploy(first, "a".repeat(40));
	assert.deepEqual(await ship(), [s1]);
	assert.equal(await d.checkoutHeld(b), false, "the S1's fix is live, so checkout opens again");
	assert.deepEqual(await states(s1, unnamed, uncarried), [{ state: "verifying", released_in: first }, { state: "in_review", released_in: null }, { state: "in_review", released_in: null }]);
	assert.deepEqual(await ship(), [], "a second pass ships nothing");
	// Its check fails again: the reopened ticket's next review waits for the next release, not the one that shipped before.
	assert.equal((await d.reopen({ entity, ticket: s1, by: gm, evidence: { seen: "the error again" }, at: at() })).ok, true);
	await toReview(s1, 1);
	assert.deepEqual(await ship(), []);
	assert.equal(await d.checkoutHeld(b), true);
	// A release rolled back carries no fix to anyone.
	const second = await release("b".repeat(40), [s1], [[s1, 1]]);
	await deploy(second, "b".repeat(40));
	await say("release.rolled_back", { action_request: second, check: "checkout", from: "shipping--bbbbbbbbbbbb", to: "shipping--aaaaaaaaaaaa", at: at() });
	assert.deepEqual(await ship(), []);
	assert.equal(await d.checkoutHeld(b), true);
});

// A sale of business b at its connector, posted by control with journal.posted, as the ledger's postOne posts it.
async function posted(b: BusinessId, connector: string, charge: string) {
	const id = `evt_${charge.replace(/_/g, "")}`;
	await s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at, customer) values ($1, $2, $3, $4, 'charge.succeeded', $5, 2900, now() - interval '1 hour', $6)", [connector, id, entity, b, charge, newId("customer")]);
	const event = newId("event");
	await s.control.query("select append_event($1, 'journal.posted', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [event, entity, { entry: newId("journal_entry"), memo: `stripe sale: ${charge}`, processor_event: `${connector}/${id}` }]);
	return event;
}
// An executed refund of a charge of the business, by its action.executed event.
async function refunded(charge: string) {
	const [request, event] = [newId("action_request"), newId("event")];
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) select $1, t.id, $2, $3, $4, 'succeeded' from task t where t.business = $5 order by t.id limit 1", [
		request,
		role.gm,
		"0".repeat(64),
		{ kind: "refund", entity, business, charge, amount_cents: 2900, expires_at: at() },
		business,
	]);
	await executor.query("select append_event($1, 'action.executed', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [event, entity, business, { action_request: request, capability: "cap_fixture", receipt: newId("receipt"), trigger: "effect" }]);
	return event;
}

test("L24: gm.launch_tests opens for an incubating venture's GM once it has a posted sale, names the newest evidence of an area not on file, and opens again only for newer evidence, never beside an open one", async () => {
	const opened = async () => (await tasks("gm.launch_tests")).map(([, input]) => input.evidence).sort();
	const end = () => s.admin.query("update task set state = 'cancelled' where task_type = (select id from task_type where name = 'gm.launch_tests') and business = $1 and state = 'open'", [business]);
	const file = (area: string, evidence: string) => s.admin.query("insert into launch_test (business, area, evidence, recorded_at, recorded_by) values ($1, $2, $3, now(), $4)", [business, area, evidence, role.gm]);
	const connector = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'approved')", [connector, business]);
	// An operating venture's sale opens nothing: the launch tests are an incubating venture's.
	const operating = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Operating', 'operating')", [operating, entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm')", [newId("role"), operating]);
	const theirs = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [theirs, operating]);
	await posted(operating, theirs, "ch_Operating1");
	// A refund before any sale opens nothing: the task waits for a posted sale.
	const early = await refunded("ch_Early1");
	assert.equal(await open(), 0);
	const sale = await posted(business, connector, "ch_Launch1");
	assert.equal(await open(), 1);
	assert.deepEqual(await opened(), [sale], "the sale is the newest evidence");
	const refund = await refunded("ch_Launch1");
	assert.equal(await open(), 0, "one task at a time");
	// The GM records the checkout and its task ends: the refund opens the next one.
	await file("checkout", sale);
	await end();
	assert.equal(await open(), 1);
	assert.deepEqual(await opened(), [sale, refund].sort());
	assert.ok(!(await opened()).includes(early), "the newest evidence, not the oldest");
	// A task that ends with nothing recorded opens no other until newer evidence comes.
	await end();
	assert.equal(await open(), 0);
	// A second sale is evidence of checkout only, which is on file.
	await posted(business, connector, "ch_Launch2");
	assert.equal(await open(), 0);
	assert.deepEqual((await s.admin.query("select t.id from task t join task_type y on y.id = t.task_type where y.name = 'gm.launch_tests' and t.business = $1", [operating])).rows, [], "the operating venture's GM has none");
});

// L76: a sandboxed task redone under 14's redo rule gets its token by control's due rule, and each run's token is minted once.
const sandboxed = async (revision: string) => {
	const minted: { business: BusinessId; task: string }[] = [];
	const down = { now: false };
	const mint = sandboxTokens({
		pool: s.control,
		entity,
		mint: async (x) => {
			minted.push(x);
			if (down.now) throw new Error("the executor is down");
			return { project: `ventures/${x.business.toLowerCase()}`, value: `glpat-sandbox-${minted.length}`, expires_at: "2026-12-31" };
		},
	});
	const r = await tc.open({ type: "qa.release_check", entity, business, owner: role.qa, creator: null, input: { business, commit: COMMIT, revision }, deadline: new Date(Date.now() + 86_400_000).toISOString() });
	assert.ok(r.ok, JSON.stringify(r));
	const task = r.task as string;
	// A run of the task, going until it finishes. It reports nothing, so it finished with no result of its type's kind.
	const run = async () => {
		const id = newId("agent_run");
		await s.admin.query("insert into agent_run (id, task, role, entity) values ($1, $2, $3, $4)", [id, task, role.qa, entity]);
		return { finish: () => s.admin.query("update agent_run set finished_at = now() where id = $1", [id]) };
	};
	const token = (n: number) => ({ project: `ventures/${business.toLowerCase()}`, value: `glpat-sandbox-${n}`, expires_at: "2026-12-31" });
	return { minted, down, mint: () => mint(task), task, run, token };
};

test("L76: a sandboxed task gets a token for its next run while control's due rule says it is due: after a run that finished with no result, never while a run goes, and never at the cap", async () => {
	const x = await sandboxed("sandbox-web--0123456789ad");
	assert.deepEqual(await x.mint(), x.token(1), "the first run");
	const first = await x.run();
	assert.equal(((await x.mint()) as { reason: string }).reason, "not_due", "a run is going");
	await first.finish();
	assert.deepEqual(await x.mint(), x.token(2), "the second run, after a first that finished with no result");
	await (await x.run()).finish();
	assert.deepEqual(await x.mint(), x.token(3), "the third run");
	await (await x.run()).finish();
	assert.equal(((await x.mint()) as { reason: string }).reason, "not_due", "the task has used loop.max_runs_per_task runs");
	assert.equal(x.minted.length, 3);
});

test("L76: two asks for one run reach the executor once and get the same token; the next run mints again", async () => {
	const x = await sandboxed("sandbox-web--0123456789ae");
	assert.deepEqual(await Promise.all([x.mint(), x.mint()]), [x.token(1), x.token(1)]);
	assert.deepEqual(await x.mint(), x.token(1), "a retry of the same run, whose sandbox did not open");
	assert.deepEqual(x.minted, [{ business, task: x.task }]);
	await (await x.run()).finish();
	assert.deepEqual(await x.mint(), x.token(2));
	assert.deepEqual(await x.mint(), x.token(2));
	assert.equal(x.minted.length, 2);
	// A mint the executor failed made no token, so the run's next ask reaches the executor again.
	await (await x.run()).finish();
	x.down.now = true;
	await assert.rejects(x.mint(), /the executor is down/);
	x.down.now = false;
	assert.deepEqual(await x.mint(), x.token(4));
	assert.equal(x.minted.length, 4);
});

test("L30: control asks the executor for a sandbox token only for an open sandboxed task of its own entity that is due its next run", async () => {
	const minted: { business: BusinessId; task: string }[] = [];
	const mint = sandboxTokens({ pool: s.control, entity, mint: async (x) => (minted.push(x), { project: `ventures/${x.business.toLowerCase()}`, value: "glpat-sandbox-a", expires_at: "2026-12-31" }) });
	const opened = async (type: string, owner: RoleId, input: object) => {
		const r = await tc.open({ type, entity, business, owner, creator: null, input, deadline: new Date(Date.now() + 86_400_000).toISOString() });
		assert.ok(r.ok, JSON.stringify(r));
		return r.task as string;
	};
	const qa = await opened("qa.release_check", role.qa, { business, commit: COMMIT, revision: "sandbox-web--0123456789ab" });
	assert.deepEqual(await mint(qa), { project: `ventures/${business.toLowerCase()}`, value: "glpat-sandbox-a", expires_at: "2026-12-31" });
	assert.deepEqual(minted, [{ business, task: qa }]);
	// The GM's tasks run outside a sandbox.
	const plan = (await s.admin.query("select t.id from task t join task_type y on y.id = t.task_type where y.name = 'gm.launch_plan' and t.business = $1 limit 1", [business])).rows[0]!.id;
	assert.equal(((await mint(plan)) as { reason: string }).reason, "not_sandboxed");
	// A task another entity's runner names, and a task that is not open, get nothing.
	assert.equal(((await sandboxTokens({ pool: s.control, entity: newId("legal_entity") as LegalEntityId, mint: async () => assert.fail("minted") })(qa)) as { reason: string }).reason, "unknown_task");
	await s.admin.query("update task set state = 'cancelled' where id = $1", [qa]);
	assert.equal(((await mint(qa)) as { reason: string }).reason, "not_due");
	assert.equal(((await sandboxTokens({ pool: s.control, entity, mint: undefined })(await opened("qa.release_check", role.qa, { business, commit: COMMIT, revision: "sandbox-web--0123456789ac" }))) as { reason: string }).reason, "no_mint");
	assert.equal(minted.length, 1);
});

// Last in the file: it leaves the business recorded with no project.
test("L79: a venture the executor finds no GitLab project for is recorded once and alerts the Platform lead once, and control asks the executor for none of its tokens again", async () => {
	const asked: string[] = [];
	const mint = sandboxTokens({ pool: s.control, entity, mint: async (x) => (asked.push(x.task), { ok: false, reason: "no_project" }) });
	const opened = async (revision: string) => {
		const r = await tc.open({ type: "qa.release_check", entity, business, owner: role.qa, creator: null, input: { business, commit: COMMIT, revision }, deadline: new Date(Date.now() + 86_400_000).toISOString() });
		assert.ok(r.ok, JSON.stringify(r));
		return r.task as string;
	};
	const [a, b] = [await opened("sandbox-web--0123456789b1"), await opened("sandbox-web--0123456789b2")];
	// Three minutes of asks for two tasks of the venture.
	const answers = [];
	for (let minute = 0; minute < 3; minute++) answers.push(await mint(a), await mint(b));
	assert.deepEqual(new Set(answers.map((r) => (r as { reason: string }).reason)), new Set(["no_project"]));
	assert.deepEqual(asked, [a], "the executor is asked once for the venture");
	const alerts = (await s.admin.query("select payload from event where entity = $1 and type = 'watchdog.alert' order by seq", [entity])).rows.map((r) => r.payload);
	assert.deepEqual(
		alerts.map((p) => [p.key, p.state, p.check, p.to]),
		[[`sandbox/no_project/${business}`, "open", "sandbox", [{ title: "platform_lead", business: null }]]],
	);
	const items = (await s.admin.query("select count(*)::int as n from improvement_item where entity = $1 and source = 'watchdog_alert'", [entity])).rows[0].n;
	assert.equal(items, 1, "one improvement item for the venture's missing project");
	assert.deepEqual(await noProjects(s.control, entity), [business]);
});

test("L141: the venture's latest failed image build files one S2 bug with the build's log, not again while an earlier build's ticket waits for its fix, and none for a venture that is closing or has no GM", async () => {
	const d = delivery({ pool: s.control, tasks: tc, policy: operating });
	const venture = async (state: string, ...names: string[]) => {
		const b = newId("business") as BusinessId;
		await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, $1, $3)", [b, entity, state]);
		const ids: Record<string, string> = {};
		for (const name of names) await s.admin.query("insert into role values ($1, $2, $3)", [(ids[name] = newId("role")), b, name]);
		return { b, ids };
	};
	const green = async (b: BusinessId, n: number) => {
		const commit = String(n).repeat(40);
		await executor.query("insert into ci_result (business, commit_sha, pipeline, status, green, jobs, read_at) values ($1, $2, 1, 'success', true, '[]', now())", [b, commit]);
		return commit;
	};
	const file = async () => (await fileFailedBuilds(s.control, d, entity, at())).filed;
	const { b, ids } = await venture("operating", "gm", "worker");
	const [closing, headless] = [await venture("winding_down", "gm"), await venture("operating", "worker")];
	for (const x of [closing, headless]) await built(x.b, await green(x.b, 1), "failed");
	assert.deepEqual(await file(), []);

	// A build that runs, was interrupted or is followed by a newer one says nothing about the code.
	await built(b, await green(b, 1), "failed");
	await built(b, await green(b, 2), "interrupted");
	assert.deepEqual(await file(), []);
	const commit = await green(b, 3);
	const build = await built(b, commit, "failed", "Run ca1 ended Failed. The end of its log:\nerror: no script named build");
	const [ticket, ...more] = await file();
	assert.deepEqual(more, []);
	const row = (await s.admin.query("select business, kind, severity, state, source, found_by, summary, evidence from ticket where id = $1", [ticket])).rows[0];
	assert.deepEqual(row, {
		business: b, kind: "bug", severity: "S2", state: "new", source: "image_build", found_by: `image build ${build}`, summary: `The container image of commit ${commit.slice(0, 12)} does not build`,
		evidence: { build, commit, run: `ca${build}`, log: "Run ca1 ended Failed. The end of its log:\nerror: no script named build" },
	});
	assert.deepEqual(await file(), [], "once per build");

	// The next failure belongs to the ticket whose fix is still to come. Once that fix merged, a failure is new.
	const at4 = await green(b, 4);
	await built(b, at4, "failed");
	assert.deepEqual(await file(), []);
	const owner = ids.worker as RoleId;
	await d.triage({ entity, ticket: ticket!, by: ids.gm as RoleId, severity: "S2", breaks: [], owner, at: at() });
	assert.deepEqual(await file(), []);
	await d.claim({ entity, ticket: ticket!, by: owner, at: at() });
	assert.deepEqual(await file(), []);
	assert.equal((await d.openReview({ entity, ticket: ticket!, by: owner, pull_request: "!9", at: at() })).ok, true);
	assert.deepEqual(await file(), [], "its merge request still waits");
	const qa = newId("role");
	await s.admin.query("insert into role values ($1, $2, 'qa')", [qa, b]);
	const review = (await s.admin.query("insert into fix_review (business, ticket, round, merge_request, reviewer, commit_sha, approved, notes, reviewed_at) values ($1, $2, fix_review_round($2), 9, $3, $4, true, 'ok', now()) returning id", [b, ticket, qa, "9".repeat(40)])).rows[0].id;
	assert.deepEqual(await file(), [], "approved, not merged");
	await executor.query("insert into fix_review_merge (review, merged, merge_commit, at) values ($1, true, $2, now())", [review, at4]);
	const second = await file();
	assert.equal(second.length, 1);
	assert.equal((await s.admin.query("select evidence ->> 'commit' as commit from ticket where id = $1", [second[0]])).rows[0].commit, at4);
	// Once its ticket is decided, the same build files no other.
	assert.equal((await d.triage({ entity, ticket: second[0]!, by: ids.gm as RoleId, severity: "S2", breaks: [], owner, at: at() })).ok, true);
	assert.equal((await d.wontFix({ entity, ticket: second[0]!, by: ids.gm as RoleId, reason: "the venture stops here", at: at() })).ok, true);
	assert.deepEqual(await file(), []);
	// A newer build that succeeds leaves nothing to file.
	await built(b, await green(b, 5), "built");
	assert.deepEqual(await file(), []);
});
