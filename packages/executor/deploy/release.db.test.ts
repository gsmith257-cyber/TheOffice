// Build plan PR-12e's Result and its release items against Postgres, the fake GitLab and the fake Container Apps: a
// fixture bug a synthetic check finds becomes a ticket, a developer fixes it with a regression test, QA verifies it,
// and the release ships; a release with red CI, no QA pass, an open S1 or no rollback is refused (G-60), through
// control and by release_refusal() in the database; and a failed synthetic check after a release rolls it back and
// opens an S1.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/executor/deploy/release.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { calls, projectPath } from "../../connectors/gitlab/gitlab.ts";
import type { ActionOf } from "../../core/authority/action.ts";
import type { SignedCapability } from "../../core/authority/capability.ts";
import { revisionOf } from "../../core/authority/release.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { authority } from "../../control/authority/authority.ts";
import { delivery } from "../../control/delivery/delivery.ts";
import { type Finding, releases, type Rollback } from "../../control/delivery/release.ts";
import { loadTaskTypes, REPO } from "../../control/tasks/load.ts";
import { taskControl } from "../../control/tasks/tasks.ts";
import { close, type Scratch, scratch, vectors } from "../../control/treasury/fixture.ts";
import { openTreasury } from "../../control/treasury/treasury.ts";
import { after, before, test } from "../../db/db-test.ts";
import { CHECKS, runChecks, serveFiles, siteFiles } from "../../../rehearsal/checks/run.ts";
import { NoResponse } from "../connector.ts";
import { ArmError } from "../infra/fake.ts";
import { ARM_TOKEN, AUTOMATION, GITLAB_BOOT_MS, jobOf, registerRunner, world } from "../infra/world.ts";
import { direct } from "../infra/send.ts";
import { installCi } from "./ci.ts";
import { CONTAINER_APPS, deployer, VENTURE_TAG } from "./deploy.ts";
import { ciImage, FakeContainerApps } from "./fake.ts";
import { deliveryCalled, deliveryRecord, deployedOf, reviewedOf } from "./record.ts";

const operating = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8"));
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const APP = "qha-web";
const PULL = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/rg-qha/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-ventures-pull";
let s: Scratch;
let executor: pg.Pool;

before(async () => {
	s = await scratch("release");
	const u = new URL(s.url);
	u.username = "office_executor";
	executor = new pg.Pool({ connectionString: u.toString(), max: 2 });
});
after(async () => {
	await close(executor);
	await s.drop();
});

function ok<T>(r: { ok: true; value: T } | { ok: false; reason: string }): T {
	if (!r.ok) assert.fail(`refused: ${r.reason}`);
	return r.value;
}
function done<T>(r: T | { ok: false; reason: string; message: string }): T {
	if (r && typeof r === "object" && "ok" in r && r.ok === false) assert.fail(`refused: ${(r as { reason: string }).reason}`);
	return r as T;
}
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
// A fixture write by the superuser with the triggers off: event is append-only, and these tests move a release's
// recorded instant, which the database stamps, to stand for the database's clock passing.
const raw = async (sql: string, params: unknown[]) => {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session_replication_role = replica");
		await c.query(sql, params);
		await c.query("commit");
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
};

// A venture whose product runs as a Container Apps app, its GitLab project with the CI template, its people, and
// control's authority, delivery and releases over one scratch database.
async function venture() {
	const w = world({ vm: "running" });
	// The capability claim reads the database's clock, as executor.ts's does, so the world's clock starts at real time.
	w.clock.advance(Math.max(0, Date.now() - w.clock.now()) + GITLAB_BOOT_MS);
	const now = () => new Date(w.clock.now()).toISOString() as Instant;
	const days = (n: number) => new Date(w.clock.now() + n * 86_400_000).toISOString();
	const entity = newId("legal_entity") as LegalEntityId;
	const business = w.newVenture() as BusinessId;
	const role = { owner: newId("role") as RoleId, ceo: newId("role") as RoleId, gm: newId("role") as RoleId, qa: newId("role") as RoleId, dev: newId("role") as RoleId };
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Quiet Hours Audio', 'operating')", [business, entity]);
	await s.admin.query("insert into role values ($1, null, 'owner'), ($2, null, 'ceo'), ($3, $6, 'gm'), ($4, $6, 'qa'), ($5, $6, 'worker')", [role.owner, role.ceo, role.gm, role.qa, role.dev, business]);
	const task = newId("task") as TaskId;
	const tty = newId("task_type");
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '30 days')", [task, business, tty, role.dev]);
	await openTreasury(s.control, entity);
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	for (const k of ["infra", "data", "scope"]) ok(await a.delegate(signDocument({ role: role.gm, kind: k, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
	const tasks = taskControl({
		pool: s.control, registry: loadTaskTypes(), policy: operating.loop.ladder, briefingCap: operating.loop.briefing_max_tokens, review: async () => ({ reviewer: role.qa, accepted: true, reason: null }), tz: "UTC",
		caps: { tasks_per_role_per_day: operating.loop.fan_out.tasks_per_role_per_day, open_tasks_per_role: operating.loop.wip.open_tasks_per_role },
	});
	await tasks.sync();
	const d = delivery({ pool: s.control, tasks, policy: operating });

	// GitLab: the project with the template, its runner, and a developer's sandbox token.
	const tokens = new Map<string, string>();
	await w.tool.use("setup-a", async () => {
		await w.glSend(calls.createProject(business, w.gl.group.id));
		await installCi(w.glSend, business, operating.provisioning.open_source_allowed, []);
		const r = await registerRunner(w.glSend, business, `runner-${business.toLowerCase()}`);
		tokens.set(`job-${business.toLowerCase()}`, r.token);
		w.ventures.push({ business, project: r.project, job: jobOf(`job-${business.toLowerCase()}`) });
	});
	w.azure.onExecution = ciImage(w.gl, tokens);
	const path = projectPath(business);
	const token = ((await w.glSend(calls.sandboxToken(business, "sandbox-dev-a", days(4).slice(0, 10)))) as { token: string }).token;
	let n = 0;
	const change = async (files: Record<string, string>): Promise<string> => {
		const branch = `fix-${++n}`;
		w.gl.push(token, path, branch, { ...w.gl.clone(token, path).get("main"), ...files });
		await w.gl.api(token, "POST", `/api/v4/projects/${encodeURIComponent(path)}/merge_requests`, {}, { source_branch: branch, target_branch: "main", title: `Fix ${n}` });
		for (let i = 0; i < 10 && w.gl.jobs.some((j) => j.status === "pending" || j.status === "running"); i++) {
			await w.tool.use("ci-a", () => w.ci.dispatch());
			await new Promise((r) => setImmediate(r));
		}
		return w.gl.pipelines.at(-1)!.sha!;
	};
	// The change's merge request !iid merged into main, a minute later, on the world's clock.
	w.gl.now = w.clock.now;
	const merge = (iid: number) => {
		w.clock.advance(60_000);
		return w.gl.api(AUTOMATION, "PUT", `/api/v4/projects/${encodeURIComponent(path)}/merge_requests/${iid}/merge`, {}, {});
	};

	// Container Apps: the app's live revision serves the site with the fixture bug, a checkout page without its price.
	const apps = new FakeContainerApps(ARM_TOKEN, w.clock.now);
	const site = siteFiles();
	const buggy = { ...site, "checkout.html": site["checkout.html"]!.replace("Pay $49", "Pay") };
	apps.sites.set("registry.office.internal/qha:base", buggy);
	apps.addApp(APP, "registry.office.internal/qha:base", "base", { [VENTURE_TAG]: business });
	const arm = direct(CONTAINER_APPS, apps, { credential: () => ARM_TOKEN, stopped: () => false });
	// The image the executor built from each commit, by the commit.
	const images = new Map<string, string>();
	// The venture's Container Apps connector, which a preview's provider.called rows name.
	const connector = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'azure-containerapps', 'live')", [connector, business]);
	const dep = deployer({
		arm, gitlab: w.glSend, app: () => ({ subscription: "00000000-0000-4000-8000-000000000001", group: "rg-qha", app: APP }), connector: () => connector, controlKey: signing.publicKey, now: w.clock.now,
		// control's G-60 rule on the signed action itself, right before the switch.
		recheck: async (x, request) => (await s.control.query("select release_refusal($1::jsonb, $2) as why", [x, request])).rows[0].why,
		deployedOf: (r) => deployedOf(executor, r), called: deliveryCalled({ pool: executor, entity }), record: deliveryRecord({ pool: executor, entity }), reviewed: (review) => reviewedOf(executor, entity, review), image: async (_, commit) => images.get(commit) ?? null, pullIdentity: PULL,
	});
	// The preview of a commit whose image is built.
	const preview = (x: { business: BusinessId; app: string; commit: string }, image: string) => {
		images.set(x.commit, image);
		return dep.preview(x);
	};
	const rel = releases({ pool: s.control, delivery: d, checks: CHECKS, rollback: (r) => dep.rollback(r) });
	const live = (label?: string) => runChecks(`https://${APP}.example`, serveFiles(apps.serve(APP, label)));
	const hourly = () => rel.hourly({ entity, at: now(), sites: async () => [{ business, results: await live() }] });
	const draft = (x: { commit: string; rollback: string | null; fixes: string[] }) => ({ kind: "deploy.release", entity, business, expires_at: days(7), app: APP, ...x });
	// Submit, the GM's approval, the reservation step and the capability; the release's resolved action.
	const approve = async (x: Parameters<typeof draft>[0]) => {
		const sub = ok(await a.submit({ requester: role.dev, task, draft: draft(x), at: now() }));
		ok(await a.decide({ request: sub.request, approver: role.gm, outcome: { outcome: "approved", expires_at: days(7) as Instant }, at: now() }));
		ok(await a.reserve({ request: sub.request, at: now() }));
		const cap: SignedCapability = ok(await a.issue({ request: sub.request, at: now() }));
		const action = (await s.admin.query("select action from action_request where id = $1", [sub.request])).rows[0].action as ActionOf<"deploy.release">;
		return { request: sub.request, cap, action };
	};
	// The app updates the fake received: each preview's two and each traffic switch.
	const switches = () => apps.received.filter((q) => q.method === "PATCH").length;
	// Time passes on both clocks: the world's, which control's runs name, and the database's, which stamps each release
	// and which the within-the-hour rule reads.
	const age = async (ms: number) => {
		w.clock.advance(ms);
		await raw("update event set at = at - make_interval(secs => $2::double precision / 1000) where business = $1 and type = 'release.deployed'", [business, ms]);
	};
	return { w, now, entity, business, role, task, a, d, dep, preview, images, rel, apps, site, change, merge, live, hourly, draft, approve, switches, age, connector };
}

test("Result: a fixture bug a synthetic check finds becomes a ticket, a developer fixes it with a regression test, QA verifies it, and the release ships", async () => {
	const v = await venture();
	const { entity, business, role } = v;

	// The hourly checks find the checkout page without its price: an S1 ticket that holds checkout, with its P0 task.
	const found = await v.hourly();
	assert.deepEqual(found.failed, [`${business}/checkout`]);
	assert.equal(found.tickets.length, 1);
	const ticket = found.tickets[0]!;
	const t = (await s.admin.query("select severity, breaks, source, state, p0_task from ticket where id = $1", [ticket])).rows[0];
	assert.deepEqual([t.severity, t.breaks, t.source, t.state, t.p0_task !== null], ["S1", ["checkout"], "synthetic_check", "new", true]);
	assert.equal(await v.d.checkoutHeld(business), true);
	assert.deepEqual((await v.hourly()).tickets, [], "the next hour's failure records the run against the open ticket");

	done(await v.d.triage({ entity, ticket, by: role.qa, severity: "S1", breaks: ["checkout"], owner: role.dev, at: v.now() }));
	done(await v.d.claim({ entity, ticket, by: role.dev, at: v.now() }));

	// The developer's regression test fails on the buggy page, then passes with the fix.
	const regression = { "tests/checkout.json": JSON.stringify({ file: "checkout.html", contains: ["Pay $49"] }) };
	const red = await v.change({ ...regression, "checkout.html": v.site["checkout.html"]!.replace("Pay $49", "Pay") });
	const fix = await v.change({ ...regression, "checkout.html": v.site["checkout.html"]! });
	assert.notEqual(red, fix);
	const fixRev = revisionOf("qha-web", fix);
	const base = "qha-web--base";

	// G-60: red CI, a fix under review that names no ticket, no QA pass and no rollback are refused at submission.
	v.apps.sites.set("registry.office.internal/qha:red", v.site);
	assert.deepEqual((await v.preview({ business, app: "qha-web", commit: red }, "registry.office.internal/qha:red")), { ok: false, reason: "ci_not_green" });
	const sub = async (x: Parameters<typeof v.draft>[0]) => reason(await v.a.submit({ requester: role.dev, task: v.task, draft: v.draft(x), at: v.now() }));
	assert.equal(await sub({ commit: red, rollback: base, fixes: [ticket] }), "ci_not_green");
	v.apps.sites.set("registry.office.internal/qha:fix", v.site);
	assert.deepEqual(await v.preview({ business, app: "qha-web", commit: fix }, "registry.office.internal/qha:fix"), { ok: true, revision: fixRev });
	assert.equal(v.apps.live("qha-web"), base, "a preview takes no traffic");
	assert.equal(await sub({ commit: fix, rollback: base, fixes: [ticket] }), "no_preview_pass");

	// QA runs the journeys against the preview's own URL and records the pass.
	const preview = await v.live("preview");
	assert.ok(preview.every((r) => r.passed));
	done(await v.rel.checkPreview({ entity, business, commit: fix, revision: fixRev, by: role.qa, passed: true, findings: [], at: v.now() }));
	// Only the venture's QA checks, and only a preview the executor made of a CI-green commit, on its own revision: in
	// control, and in the database for a row written past it.
	const entityQa = newId("role");
	await s.admin.query("insert into role values ($1, null, 'qa')", [entityQa]);
	const qaCheck = (x: { commit?: string; revision?: string; by?: string }) => v.rel.checkPreview({ entity, business, commit: fix, revision: fixRev, by: role.qa, passed: true, findings: [], at: v.now(), ...x }).then(reason);
	assert.deepEqual(
		[await qaCheck({ by: role.dev }), await qaCheck({ by: entityQa }), await qaCheck({ revision: "qha-web--elsewhere" }), await qaCheck({ commit: red, revision: revisionOf("qha-web", red) }), await qaCheck({ commit: "b".repeat(40), revision: revisionOf("qha-web", "b".repeat(40)) })],
		["not_qa", "not_qa", "not_previewed", "not_previewed", "not_previewed"],
	);
	const row = (x: { commit?: string; revision?: string; by?: string }) =>
		s.control
			.query("insert into preview_check (business, commit_sha, revision, qa_role, passed, findings, checked_at) values ($1, $2, $3, $4, true, '[]', now())", [business, x.commit ?? fix, x.revision ?? fixRev, x.by ?? role.qa])
			.then(() => "inserted", (e: { code: string }) => e.code);
	assert.deepEqual(
		[await row({ by: role.dev }), await row({ by: entityQa }), await row({ revision: "qha-web--elsewhere" }), await row({ commit: red, revision: revisionOf("qha-web", red) })],
		["23514", "23514", "23514", "23514"],
	);
	// A later CI read that is not green takes the preview's standing away until CI reads green again.
	const ciRead = (green: boolean) => s.admin.query("insert into ci_result (business, commit_sha, pipeline, status, green, jobs, read_at) values ($1, $2, 99, $3, $4, '{}', now())", [business, fix, green ? "success" : "failed", green]);
	await ciRead(false);
	assert.deepEqual([await qaCheck({}), await row({})], ["not_previewed", "23514"]);
	await ciRead(true);
	assert.equal(await sub({ commit: fix, rollback: base, fixes: [ticket] }), "open_ticket", "the S1 is still in progress");
	done(await v.d.openReview({ entity, ticket, by: role.dev, pull_request: "!2", at: v.now() }));
	assert.equal(await sub({ commit: fix, rollback: base, fixes: [] }), "open_ticket", "a release that does not name the S1 waits for it");

	// Naming the S1 ships past it only once its merge request !2 is merged into the release commit, as the executor read:
	// in control at submission, and in the database's release_refusal() for a decision written by any path.
	const why = async (x: Record<string, unknown>) => (await s.control.query("select release_refusal($1::jsonb) as why", [{ kind: "deploy.release", business, app: APP, commit: fix, revision: fixRev, rollback: base, fixes: [ticket], ...x }])).rows[0].why;
	const named = async () => [await sub({ commit: fix, rollback: base, fixes: [ticket] }), await why({})];
	const blocked = ["open_ticket", "open_ticket"];
	assert.deepEqual(await named(), blocked, "no read of its merge request");
	assert.deepEqual(await v.dep.readFix({ business, ticket, merge_request: 2, commit: fix }), { fixed: false, merge_commit: null });
	assert.deepEqual(await named(), blocked, "its merge request is not merged");
	await v.merge(2);
	assert.deepEqual(await v.dep.readFix({ business, ticket, merge_request: 2, commit: red }), { fixed: false, merge_commit: fix });
	assert.deepEqual(await named(), blocked, "merged, but the read was of another commit, which the merge is not in");
	const read = (mr: number, commit: string) => s.admin.query("insert into fix_merge (business, ticket, merge_request, release_commit, merge_commit, merged_at, fixed, read_at) values ($1, $2, $3, $4, $4, $5, true, now())", [business, ticket, mr, commit, v.now()]);
	await read(3, fix);
	assert.deepEqual(await named(), blocked, "a merged read of a merge request other than the ticket's !2");
	await read(2, red);
	assert.deepEqual(await named(), blocked, "a merged read of !2 for another release commit");
	assert.deepEqual(await v.dep.readFix({ business, ticket, merge_request: 2, commit: fix }), { fixed: true, merge_commit: fix });
	assert.equal(await sub({ commit: fix, rollback: null, fixes: [ticket] }), "no_rollback");
	assert.equal(await sub({ commit: fix, rollback: fixRev, fixes: [ticket] }), "no_rollback", "a release is not its own rollback");

	// The same rule in the database, for a decision written by any path.
	assert.deepEqual([await why({}), await why({ commit: red }), await why({ fixes: [] }), await why({ rollback: null }), await why({ commit: "f".repeat(40) })], [null, "ci_not_green", "open_ticket", "no_rollback", "ci_not_green"]);

	// decision_release_gate: an approval written straight into decision, past control, is refused for each reason. Each
	// request is a copy of a submitted release with one field changed; a green commit with no QA pass is a ci_result row.
	const good = ok(await v.a.submit({ requester: role.dev, task: v.task, draft: v.draft({ commit: fix, rollback: base, fixes: [ticket] }), at: v.now() })).request;
	const unchecked = "a".repeat(40);
	await s.admin.query("insert into ci_result (business, commit_sha, pipeline, status, green, jobs, read_at) values ($1, $2, 1, 'success', true, '{}', now())", [business, unchecked]);
	const direct = async (patch: Record<string, unknown>) => {
		const copy = newId("action_request");
		await s.admin.query("insert into action_request (id, task, requester, digest, action) select $1, task, requester, digest, action || $2::jsonb from action_request where id = $3", [copy, patch, good]);
		return s.control
			.query("insert into decision (id, action_request, requester, digest, approver, outcome, expires_at, policy_version) select $1, q.id, q.requester, q.digest, $2, 'approved', now() + interval '1 day', (select id from policy_version where entity = $3) from action_request q where q.id = $4", [newId("decision"), role.gm, entity, copy])
			.then(() => "approved", (e: { code: string; message: string }) => `${e.code} ${/release refused, (\w+)/.exec(e.message)?.[1]}`);
	};
	assert.deepEqual(
		[await direct({}), await direct({ commit: red }), await direct({ commit: unchecked }), await direct({ fixes: [] }), await direct({ rollback: null }), await direct({ rollback: fixRev })],
		["approved", "23514 ci_not_green", "23514 no_preview_pass", "23514 open_ticket", "23514 no_rollback", "23514 no_rollback"],
	);
	// The database derives the revision from the app and the commit, whatever revision the row stores. Another app's
	// release of the commit has no preview pass on its own revision.
	assert.deepEqual(
		[await direct({ revision: "qha-web--elsewhere" }), await direct({ rollback: fixRev, revision: "qha-web--elsewhere" }), await direct({ app: "qha-other" })],
		["23514 bad_revision", "23514 no_rollback", "23514 no_preview_pass"],
	);

	// The GM approves, control issues the capability, and the executor moves all traffic to the fix.
	const r = await v.approve({ commit: fix, rollback: base, fixes: [ticket] });
	assert.deepEqual([r.action.revision, r.action.rollback], [fixRev, base]);
	assert.deepEqual(await v.dep.release(r.cap, r.action), { ok: true, revision: fixRev });
	assert.equal(v.apps.live("qha-web"), fixRev);
	assert.deepEqual(await v.dep.release(r.cap, { ...r.action, rollback: "qha-web--other" }), { ok: false, reason: "not_this_action" });

	// The switch claimed the capability with its provider.called row, so a replay of the release sends no switch.
	const sent = v.switches();
	assert.deepEqual(await v.dep.release(r.cap, r.action), { ok: false, reason: "already_claimed" });
	assert.equal(v.switches(), sent, "a replayed release sends nothing");
	const called = (await s.admin.query("select payload from event where type = 'provider.called' and payload ->> 'action_request' = $1", [r.request])).rows.map((x) => x.payload);
	assert.deepEqual(called.map((p) => [p.capability, p.operation]), [[r.cap.payload.capability, "app.update"]]);
	ok(await v.a.claimed({ request: r.request }));
	done(await v.d.ship({ entity, ticket, release: r.request, at: v.now() }));
	assert.equal(await v.d.checkoutHeld(business), false, "the shipped fix ends the S1's checkout hold");
	// The shipped fix's ticket is verifying, still open and no longer in review, so it blocks the next release until QA
	// closes it, in control and in the database, whatever the release names.
	assert.deepEqual(await named(), blocked);

	// The next hourly run passes on the released code, and QA, who wrote no part of the fix, closes the ticket.
	await v.age(10 * 60_000);
	assert.deepEqual((await v.hourly()).failed, []);
	assert.deepEqual(done(await v.d.verify({ entity, ticket, by: role.qa, check: { passed: true, on: r.request }, at: v.now() })), { ok: true, state: "closed", checkout_held: false });
	assert.equal(await why({ fixes: [] }), null, "a closed ticket blocks nothing");
	assert.equal(v.apps.live("qha-web"), fixRev, "no rollback after a passing run");
});

test("L140: the executor, as its own role, merges the commit an approved review names once its CI is green, and records what came of it once, and a review that asks for changes, one with its outcome and another entity's merge nothing", async () => {
	const v = await venture();
	const { entity, business, role } = v;
	const inReview = async (pull_request: string, commit: string, approved = true) => {
		const { ticket } = done(await v.d.file({ entity, business, by: role.gm, kind: "bug", severity: "S2", breaks: [], summary: "The plan page returns a 500", source: "support_case", found_by: "a case", evidence: { case: 1 }, key_result: null, at: v.now() })) as { ticket: string };
		done(await v.d.triage({ entity, ticket, by: role.qa, severity: "S2", breaks: [], owner: role.dev, at: v.now() }));
		done(await v.d.claim({ entity, ticket, by: role.dev, at: v.now() }));
		done(await v.d.openReview({ entity, ticket, by: role.dev, pull_request, at: v.now() }));
		return { ticket, review: (done(await v.d.reviewFix({ entity, ticket, by: role.qa, commit, approved, notes: "read", at: v.now() })) as { review: string }).review };
	};
	const outcome = async (review: string) => (await s.admin.query("select merged, merge_commit, reason, detail from fix_review_merge where review = $1", [review])).rows;
	const told = async (review: string) => (await s.admin.query("select type, actor, payload from event where business = $1 and type in ('fix.merged', 'fix.merge_refused') and payload ->> 'review' = $2", [business, review])).rows;

	const fix = await v.change({ "index.html": "<h1>Fixed</h1>" });
	const a = await inReview("!1", fix);
	assert.equal(await reviewedOf(executor, newId("legal_entity") as LegalEntityId, a.review), null, "another entity's executor finds no such review");
	assert.deepEqual(await v.dep.mergeFix(a.review), { state: "merged", merge_commit: fix });
	assert.deepEqual(await outcome(a.review), [{ merged: true, merge_commit: fix, reason: null, detail: null }]);
	const named = { review: a.review, ticket: a.ticket, merge_request: 1, commit: fix, merge_commit: fix };
	const [first, ...more] = await told(a.review);
	assert.deepEqual([first.type, { ...first.payload, at: null }, more], ["fix.merged", { ...named, at: null }, []]);
	assert.equal(first.actor, "office_executor");
	assert.deepEqual(await v.dep.mergeFix(a.review), { state: "no_review" });
	// Two executors that merged it at once record one outcome.
	await deliveryRecord({ pool: executor, entity })({ type: "fix.merged", business, payload: { ...named, at: v.now() } });
	assert.equal((await told(a.review)).length, 1);

	const red = await v.change({ "tests/checkout.json": JSON.stringify({ file: "checkout.html", contains: ["no page says this"] }) });
	const b = await inReview("!2", red);
	const back = { state: "refused", reason: "ci_not_green", detail: "the pipeline is failed: office:test failed" };
	assert.deepEqual(await v.dep.mergeFix(b.review), back);
	assert.deepEqual(await outcome(b.review), [{ merged: false, merge_commit: null, reason: back.reason, detail: back.detail }]);
	assert.deepEqual((await told(b.review)).map((e) => [e.type, e.payload.reason]), [["fix.merge_refused", "ci_not_green"]]);
	const c = await inReview("!2", red, false);
	assert.deepEqual(await v.dep.mergeFix(c.review), { state: "no_review" }, "QA asked for changes");
	assert.deepEqual(await outcome(c.review), []);
});

test("Unit: a failed synthetic check within an hour after a release rolls it back and opens an S1", async () => {
	// The buggy base is first fixed and released, so the venture has no open S1. Then a release whose checkout form
	// posts to the wrong place passes CI and QA's preview check, and fails in the hour.
	const { v, fix, bad, badSite, r2 } = await broken(await fixed());
	const { business } = v;
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	assert.equal(v.apps.live("qha-web"), revisionOf("qha-web", bad));

	await v.age(20 * 60_000);
	const out = await v.hourly();
	assert.deepEqual(out.rolled_back, [r2.request]);
	assert.equal(v.apps.live("qha-web"), revisionOf("qha-web", fix), "all traffic back on the named rollback");
	const sent = v.switches();
	assert.deepEqual(await v.dep.rollback({ business, release: r2.request, check: "checkout", at: v.now() }), { revision: revisionOf("qha-web", fix) });
	assert.equal(v.switches(), sent, "a replayed rollback sends nothing");
	const t = (await s.admin.query("select severity, breaks, p0_task, evidence from ticket where id = $1", [out.tickets[0]])).rows[0];
	assert.deepEqual([t.severity, t.breaks, t.p0_task !== null], ["S1", ["checkout"], true]);
	assert.equal(await v.d.checkoutHeld(business), true);
	const ev = (await s.admin.query("select payload from event where type = 'release.rolled_back' and business = $1", [business])).rows.map((x) => x.payload);
	assert.deepEqual(ev.map((p) => [p.action_request, p.from, p.to, p.check]), [[r2.request, revisionOf("qha-web", bad), revisionOf("qha-web", fix), "checkout"]]);

	// A failure more than an hour after a release rolls nothing back: the first release, now live again, is 2 hours and
	// 21 minutes old when its own revision starts failing.
	v.apps.sites.set("registry.office.internal/qha:fix", badSite);
	await v.age(60_000);
	const late = await v.hourly();
	assert.deepEqual([late.failed, late.rolled_back], [[`${business}/checkout`], []]);
	assert.equal(v.apps.live("qha-web"), revisionOf("qha-web", fix));
});

test("Unit: the first hourly run after a release rolls it back when it fails, even when that run comes more than an hour late", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	// The next run is missed: the first check of the release comes 90 minutes after it.
	await v.age(90 * 60_000);
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request]);
	assert.equal(v.apps.live("qha-web"), revisionOf("qha-web", fix));
});

test("Unit: a run whose checks fail twice rolls back only the latest unchecked release, and the next run judges the one before it", async () => {
	const { v, fix, bad, badSite, r2 } = await broken(await fixed());
	const { entity, business, role } = v;
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	// A second release on top, before any run: its home page loses its heading as well, so two checks fail.
	const worseSite = { ...badSite, "index.html": v.site["index.html"]!.replace(/<h1>/g, "<h2>") };
	const worse = await v.change(worseSite);
	v.apps.sites.set("registry.office.internal/qha:worse", worseSite);
	assert.equal((await v.preview({ business, app: APP, commit: worse }, "registry.office.internal/qha:worse")).ok, true);
	done(await v.rel.checkPreview({ entity, business, commit: worse, revision: revisionOf(APP, worse), by: role.qa, passed: true, findings: [], at: v.now() }));
	const r3 = await v.approve({ commit: worse, rollback: revisionOf(APP, bad), fixes: [] });
	assert.equal((await v.dep.release(r3.cap, r3.action)).ok, true);

	await v.age(20 * 60_000);
	const first = await v.hourly();
	assert.deepEqual(first.failed, [`${business}/page_loads`, `${business}/checkout`]);
	assert.deepEqual(first.rolled_back, [r3.request], "one rollback a run: the latest release only");
	assert.equal(v.apps.live(APP), revisionOf(APP, bad), "traffic on the revision before it");

	// The next run is more than an hour after r2, but no run checked r2 while it was live, so this run judges it.
	await v.age(60 * 60_000);
	const next = await v.hourly();
	assert.deepEqual([next.failed, next.rolled_back], [[`${business}/checkout`], [r2.request]]);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
	const ev = (await s.admin.query("select payload from event where type = 'release.rolled_back' and business = $1 order by seq", [business])).rows.map((x) => x.payload);
	assert.deepEqual(
		ev.map((p) => [p.action_request, p.from, p.to]),
		[
			[r3.request, revisionOf(APP, worse), revisionOf(APP, bad)],
			[r2.request, revisionOf(APP, bad), revisionOf(APP, fix)],
		],
	);

	// r1, live again, was checked while it served before r2, so a later failure rolls nothing back.
	v.apps.sites.set("registry.office.internal/qha:fix", badSite);
	await v.age(60 * 60_000);
	assert.deepEqual((await v.hourly()).rolled_back, []);
});

test("Unit: QA's release-check findings become tickets by severity, one per open finding, and a repeat keeps its ticket", async () => {
	const v = await venture();
	const { entity, business, role } = v;
	const commit = await v.change({ "checkout.html": v.site["checkout.html"]! });
	v.apps.sites.set("registry.office.internal/qha:ui", v.site);
	assert.equal((await v.preview({ business, app: APP, commit }, "registry.office.internal/qha:ui")).ok, true);
	const check = (findings: Finding[], rel = v.rel) => rel.checkPreview({ entity, business, commit, revision: revisionOf(APP, commit), by: role.qa, passed: true, findings, at: v.now() });
	// The detector's finding on the fixture site's checkout page, and an audit's.
	const detector = { rule: "cream-palette", severity: "warning", where: "checkout.html", summary: "cream/beige page background rgb(248, 245, 238)" };
	const audit = { rule: "focus-visible", severity: "P1", where: "checkout.html form", summary: "the pay button shows no focus ring" };
	const first = await check([detector, audit]);
	assert.ok(first.ok);
	const rows = async (ids: string[]) => (await s.admin.query("select severity, source, kind, found_by, evidence ->> 'finding' as finding from ticket where id = any($1) order by severity", [ids])).rows.map((t) => [t.severity, t.source, t.kind, t.finding]);
	assert.deepEqual(await rows(first.tickets), [["S2", "release_check", "bug", "focus-visible in checkout.html form"], ["S4", "release_check", "bug", "cream-palette in checkout.html"]]);

	// The next check with the same findings keeps their tickets, and a new finding files its own.
	const again = await check([audit, detector, { rule: "tap-target", severity: "P2", where: "index.html", summary: "the nav links are 18px tall" }]);
	assert.ok(again.ok);
	assert.deepEqual(again.tickets.slice(0, 2), [first.tickets[1], first.tickets[0]]);
	assert.deepEqual(await rows(again.tickets.slice(2)), [["S3", "release_check", "bug", "tap-target in index.html"]]);
	assert.equal(Number((await s.admin.query("select count(*) from ticket where business = $1 and source = 'release_check'", [business])).rows[0].count), 3);

	// The detector's WCAG AA rule is the audit's P1, "WCAG AA violation. Fix before release": S2 at a warning too.
	const wcag = await check([{ rule: "low-contrast", severity: "warning", where: "index.html", summary: "body text at 3.9:1" }, { rule: "low-contrast", severity: "P2", where: "signup.html", summary: "labels at 4.1:1" }]);
	assert.ok(wcag.ok);
	assert.deepEqual(await rows(wcag.tickets), [["S2", "release_check", "bug", "low-contrast in index.html"], ["S2", "release_check", "bug", "low-contrast in signup.html"]]);

	// A finding the GM closed as won't fix stays closed for the same rule and place: a later check files nothing new.
	const count = async () => Number((await s.admin.query("select count(*) from ticket where business = $1", [business])).rows[0].count);
	done(await v.d.wontFix({ entity, ticket: first.tickets[0]!, by: role.gm, reason: "the palette is the brand's", at: v.now() }));
	const before = await count();
	const later = await check([detector, { ...detector, severity: "advisory" }]);
	assert.ok(later.ok);
	assert.deepEqual(later.tickets, [first.tickets[0], first.tickets[0]]);
	assert.equal(await count(), before);
	// Until its severity rises: the same finding as a detector error, S3, files a new ticket, which the next check keeps.
	const risen = await check([{ ...detector, severity: "error" }]);
	assert.ok(risen.ok);
	assert.notEqual(risen.tickets[0], first.tickets[0]);
	assert.deepEqual(await rows(risen.tickets), [["S3", "release_check", "bug", "cream-palette in checkout.html"]]);
	const kept = await check([{ ...detector, severity: "error" }, detector]);
	assert.ok(kept.ok);
	assert.deepEqual(kept.tickets, [risen.tickets[0], risen.tickets[0]]);
	assert.equal(await count(), before + 1);

	// A severity outside the table is refused before anything is recorded.
	const checks = Number((await s.admin.query("select count(*) from preview_check where business = $1", [business])).rows[0].count);
	assert.equal(reason(await check([{ ...detector, severity: "critical" }])), "bad_finding");
	assert.equal(Number((await s.admin.query("select count(*) from preview_check where business = $1", [business])).rows[0].count), checks);

	// The check and its findings' tickets commit together: control dying while it files the second ticket leaves neither
	// the check nor the first ticket.
	const tickets = Number((await s.admin.query("select count(*) from ticket where business = $1", [business])).rows[0].count);
	let filed = 0;
	const dying = { ...v.d, fileIn: async (...a: Parameters<typeof v.d.fileIn>) => (++filed === 2 ? Promise.reject(new Error("control died")) : v.d.fileIn(...a)) };
	const rel = releases({ pool: s.control, delivery: dying, checks: CHECKS, rollback: (r) => v.dep.rollback(r) });
	await assert.rejects(check([{ ...audit, where: "index.html" }, { ...audit, where: "signup.html" }], rel), /control died/);
	assert.equal(filed, 2);
	assert.deepEqual([Number((await s.admin.query("select count(*) from preview_check where business = $1", [business])).rows[0].count), Number((await s.admin.query("select count(*) from ticket where business = $1", [business])).rows[0].count)], [checks, tickets]);
});

test("S3: a release's switch and its rollback each record action.executed with a receipt, so the release leaves executing", async () => {
	const x = await broken(await fixed());
	const { v, r1, r2 } = x;
	const outcomes = async (request: string) => (await s.admin.query("select e.payload ->> 'trigger' as trigger, r.capability from event e join receipt r on r.id = e.payload ->> 'receipt' where e.type = 'action.executed' and e.payload ->> 'action_request' = $1 order by e.seq", [request])).rows.map((o) => [o.trigger, o.capability]);
	ok(await v.a.claimed({ request: r1.request }));
	assert.deepEqual(await v.a.finish({ request: r1.request, at: v.now() }), { ok: true, value: { state: "succeeded" } }, "the fix's release");
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	ok(await v.a.claimed({ request: r2.request }));
	assert.deepEqual(await v.a.finish({ request: r2.request, at: v.now() }), { ok: true, value: { state: "succeeded" } });
	await v.age(20 * 60_000);
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request]);
	assert.deepEqual(await outcomes(r2.request), [["effect_confirmed", r2.cap.payload.capability], ["effect_confirmed", r2.cap.payload.capability]], "the switch's and the rollback's");
	assert.deepEqual(await v.a.finish({ request: r2.request, at: v.now() }), { ok: true, value: { state: "succeeded" } });
});

test("S4: control dying between a rollback and its S1 still ends with one S1, filed from the recorded rollback", async () => {
	const x = await broken(await fixed());
	const { v, r2 } = x;
	const { entity, business } = v;
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	await v.age(20 * 60_000);
	let dead = false;
	const dying = { ...v.d, fileIn: async (...y: Parameters<typeof v.d.fileIn>) => (dead ? v.d.fileIn(...y) : ((dead = true), Promise.reject(new Error("control died after the rollback")))) };
	const rel = releases({ pool: s.control, delivery: dying, checks: CHECKS, rollback: (r) => v.dep.rollback(r) });
	await assert.rejects(rel.hourly({ entity, at: v.now(), sites: async () => [{ business, results: await v.live() }] }), /control died/);
	assert.equal(v.apps.live(APP), revisionOf(APP, x.fix), "the rollback went out before the crash");
	const s1 = async () => (await s.admin.query("select id, evidence ->> 'rolled_back' as release from ticket where business = $1 and severity = 'S1' and state <> 'closed'", [business])).rows.map((t) => t.release);
	assert.deepEqual(await s1(), []);
	// The next hour passes on the rolled-back site, and files the rollback's S1; the hour after files nothing more.
	await v.age(60 * 60_000);
	const next = await v.hourly();
	assert.deepEqual([next.failed, next.tickets.length], [[], 1]);
	assert.deepEqual(await s1(), [r2.request]);
	await v.age(60 * 60_000);
	assert.deepEqual((await v.hourly()).tickets, []);
	assert.deepEqual(await s1(), [r2.request]);
});

test("one venture's failing hourly run stops no other venture's checks, and the run fails naming that venture", async () => {
	const v = await venture();
	// A venture that control cannot file for comes first; the fixture venture's checkout bug comes after it.
	const other = newId("business");
	const sites = async () => [{ business: other, results: [{ check: "checkout", passed: false, evidence: {} }] }, { business: v.business, results: await v.live() }];
	await assert.rejects(v.rel.hourly({ entity: v.entity, at: v.now(), sites }), (e: unknown) => e instanceof Error && e.message.includes(other) && !e.message.includes(v.business));
	const runs = (await s.admin.query("select check_name, passed, ticket from synthetic_run where business = $1", [v.business])).rows;
	assert.ok(runs.some((r) => r.check_name === "checkout" && !r.passed && r.ticket !== null), "the second venture's failure filed its ticket");
});

test("S6: a release whose rollback is no revision of its app is refused before the switch", async () => {
	const { v, r1 } = await fixed("qha-web--nonexistent");
	const sent = v.switches();
	assert.deepEqual(await v.dep.release(r1.cap, r1.action), { ok: false, reason: "no_rollback_revision", detail: "qha-web--nonexistent is no revision of qha-web" });
	assert.equal(v.switches(), sent);
});

// A venture whose first S1 is fixed by release r1, approved and not yet sent, as the Unit test's prologue builds it.
async function fixed(rollback = "qha-web--base") {
	const v = await venture();
	const { entity, business, role } = v;
	await v.hourly();
	const first = (await s.admin.query("select id from ticket where business = $1", [business])).rows[0].id as string;
	done(await v.d.triage({ entity, ticket: first, by: role.qa, severity: "S1", breaks: ["checkout"], owner: role.dev, at: v.now() }));
	done(await v.d.claim({ entity, ticket: first, by: role.dev, at: v.now() }));
	const fix = await v.change({ "checkout.html": v.site["checkout.html"]! });
	v.apps.sites.set("registry.office.internal/qha:fix", v.site);
	assert.equal((await v.preview({ business, app: APP, commit: fix }, "registry.office.internal/qha:fix")).ok, true);
	done(await v.rel.checkPreview({ entity, business, commit: fix, revision: revisionOf(APP, fix), by: role.qa, passed: true, findings: [], at: v.now() }));
	done(await v.d.openReview({ entity, ticket: first, by: role.dev, pull_request: "!1", at: v.now() }));
	await v.merge(1);
	assert.equal((await v.dep.readFix({ business, ticket: first, merge_request: 1, commit: fix })).fixed, true);
	const r1 = await v.approve({ commit: fix, rollback, fixes: [first] });
	return { v, first, fix, r1 };
}

// Then r1 released and its ticket closed, and a broken commit previewed, passed by QA and approved with the fix as its
// rollback, not yet released.
async function broken(x: Awaited<ReturnType<typeof fixed>>) {
	const { v, fix } = x;
	const { entity, business, role } = v;
	assert.equal((await v.dep.release(x.r1.cap, x.r1.action)).ok, true);
	done(await v.d.ship({ entity, ticket: x.first, release: x.r1.request, at: v.now() }));
	await v.age(2 * 60 * 60_000);
	await v.hourly();
	done(await v.d.verify({ entity, ticket: x.first, by: role.qa, check: { passed: true, on: x.r1.request }, at: v.now() }));
	const badSite = { ...v.site, "checkout.html": v.site["checkout.html"]!.replace('action="/checkout/session"', 'action="/checkout"') };
	const bad = await v.change(badSite);
	v.apps.sites.set("registry.office.internal/qha:bad", badSite);
	assert.equal((await v.preview({ business, app: APP, commit: bad }, "registry.office.internal/qha:bad")).ok, true);
	done(await v.rel.checkPreview({ entity, business, commit: bad, revision: revisionOf(APP, bad), by: role.qa, passed: true, findings: [], at: v.now() }));
	const r2 = await v.approve({ commit: bad, rollback: revisionOf(APP, fix), fixes: [] });
	return { ...x, bad, badSite, r2 };
}

// The executor's deployer over the venture's fakes, with `gitlab` in front of the fake GitLab.
type Recheck = Parameters<typeof deployer>[0]["recheck"];
const deployerOf = (v: Awaited<ReturnType<typeof venture>>, gitlab: typeof v.w.glSend, recheck?: Recheck, over: Partial<Parameters<typeof deployer>[0]> = {}) =>
	deployer({
		arm: direct(CONTAINER_APPS, v.apps, { credential: () => ARM_TOKEN, stopped: () => false }), gitlab, app: () => ({ subscription: "00000000-0000-4000-8000-000000000001", group: "rg-qha", app: APP }), connector: () => v.connector, controlKey: signing.publicKey, now: v.w.clock.now,
		recheck: recheck ?? (async (y, request) => (await s.control.query("select release_refusal($1::jsonb, $2) as why", [y, request])).rows[0].why),
		deployedOf: (r) => deployedOf(executor, r), called: deliveryCalled({ pool: executor, entity: v.entity }), record: deliveryRecord({ pool: executor, entity: v.entity }), reviewed: (review) => reviewedOf(executor, v.entity, review), image: async (_, commit) => v.images.get(commit) ?? null, pullIdentity: PULL,
		...over,
	});

test("G-60 at the claim: an S1 filed after the executor's recheck and before the switch stops the release", async () => {
	const x = await broken(await fixed());
	const { v } = x;
	const { entity, business } = v;
	// The S1 is filed while the executor reads CI, after its recheck through control passed.
	let filed = false;
	const dep = deployerOf(v, async (c) => {
		if (!filed && c.operation === "commits.get") {
			filed = true;
			assert.equal((await v.d.file({ entity, business, by: null, kind: "bug", severity: "S1", breaks: ["checkout"], summary: "checkout fails", source: "synthetic_check", found_by: "fixture", evidence: { fixture: true }, key_result: null, at: v.now() })).ok, true);
		}
		return v.w.glSend(c);
	});
	const sent = v.switches();
	assert.deepEqual(await dep.release(x.r2.cap, x.r2.action), { ok: false, reason: "open_ticket" });
	assert.equal(v.switches(), sent, "nothing switched");
	assert.equal(v.apps.live(APP), revisionOf(APP, x.fix));
	assert.equal(Number((await s.admin.query("select count(*) from event where type = 'provider.called' and payload ->> 'action_request' = $1", [x.r2.request])).rows[0].count), 0, "the refused claim committed nothing");
});

const calledRows = async (request: string) => Number((await s.admin.query("select count(*) from event where type = 'provider.called' and payload ->> 'action_request' = $1", [request])).rows[0].count);

test("the claim: a request control expired, or a capability past its expiry by the database's clock, switches nothing", async () => {
	const x = await fixed();
	const { v } = x;
	const sent = v.switches();
	// control expires the request once its capability's expiry passes unclaimed, and the executor's clock lags.
	assert.equal(reason(await v.a.issue({ request: x.r1.request, at: new Date(v.w.clock.now() + 11 * 60_000).toISOString() as Instant })), "capability_expired");
	assert.deepEqual(await v.dep.release(x.r1.cap, x.r1.action), { ok: false, reason: "not_ready" });
	// The database's clock passed a ready request's capability expiry.
	await v.age(60_000);
	const r = await v.approve({ commit: x.fix, rollback: "qha-web--base", fixes: [x.first] });
	await s.admin.query("update capability set issued_at = clock_timestamp() - interval '11 minutes', expires_at = clock_timestamp() - interval '1 minute' where id = $1", [r.cap.payload.capability]);
	assert.deepEqual(await v.dep.release(r.cap, r.action), { ok: false, reason: "expired" });
	assert.equal(v.switches(), sent, "nothing switched");
	assert.equal(v.apps.live(APP), "qha-web--base");
	assert.deepEqual([await calledRows(x.r1.request), await calledRows(r.request)], [0, 0], "a refused claim commits no provider.called row");
});

test("the executor's own checks before the switch: control's recheck, CI read again from GitLab, and the previewed revision and its image", async () => {
	const x = await fixed();
	const { v } = x;
	const sent = v.switches();
	// control refuses at the recheck for a reason only it knows, an owner stop here: nothing is read or claimed.
	const stopped = deployerOf(v, v.w.glSend, async () => "owner_stop");
	assert.deepEqual(await stopped.release(x.r1.cap, x.r1.action), { ok: false, reason: "refused_by_control", detail: "owner_stop" });
	// The revision runs another image than the one QA passed, which is the one its preview recorded (L141).
	const app = v.apps.apps.get(APP)!;
	const fix = app.revisions.find((q) => q.name === revisionOf(APP, x.fix))!;
	const ran = fix.image;
	assert.equal(x.r1.action.image, ran);
	fix.image = `${ran.split("@")[0]}@sha256:${"0".repeat(64)}`;
	assert.deepEqual(await v.dep.release(x.r1.cap, x.r1.action), { ok: false, reason: "revision_image_conflict", detail: `${fix.name} runs another image than the one QA passed` });
	fix.image = ran;
	// The previewed revision is gone from the app: the release is refused before any claim.
	const revisions = app.revisions;
	app.revisions = revisions.filter((q) => q.name !== revisionOf(APP, x.fix));
	assert.deepEqual(await v.dep.release(x.r1.cap, x.r1.action), { ok: false, reason: "no_preview", detail: `${revisionOf(APP, x.fix)} was never previewed` });
	app.revisions = revisions;
	// GitLab now reports the commit's pipeline failed, while the database's last read was green: the executor's own read
	// refuses it.
	const pipeline = v.w.gl.pipelines.filter((q) => q.sha === x.fix).at(-1)!;
	pipeline.status = "failed";
	assert.deepEqual(await v.dep.release(x.r1.cap, x.r1.action), { ok: false, reason: "ci_not_green" });
	assert.equal(v.switches(), sent, "nothing switched");
	assert.equal(await calledRows(x.r1.request), 0, "nothing was claimed");
});

test("a synthetic check failing again while its ticket is verifying keeps that ticket", async () => {
	const x = await fixed();
	const { v } = x;
	const { entity, business } = v;
	assert.equal((await v.dep.release(x.r1.cap, x.r1.action)).ok, true);
	done(await v.d.ship({ entity, ticket: x.first, release: x.r1.request, at: v.now() }));
	assert.equal((await s.admin.query("select state from ticket where id = $1", [x.first])).rows[0].state, "verifying");
	// The next run passes on the release. Hours later, outside its rollback window, the released site loses its price again.
	await v.age(20 * 60_000);
	assert.deepEqual((await v.hourly()).failed, []);
	await v.age(2 * 60 * 60_000);
	v.apps.sites.set("registry.office.internal/qha:fix", { ...v.site, "checkout.html": v.site["checkout.html"]!.replace("Pay $49", "Pay") });
	const tickets = Number((await s.admin.query("select count(*) from ticket where business = $1", [business])).rows[0].count);
	const run = await v.hourly();
	assert.ok(run.failed.length > 0);
	assert.deepEqual([run.tickets, run.rolled_back], [[], []]);
	assert.equal(Number((await s.admin.query("select count(*) from ticket where business = $1", [business])).rows[0].count), tickets);
	assert.equal((await s.admin.query("select ticket from synthetic_run where business = $1 and not passed order by id desc limit 1", [business])).rows[0].ticket, x.first);
});

// The re-verifier's findings N1 to N4 and the nits on releases (build plan PR-12e, G-60).
const armOf = (v: Awaited<ReturnType<typeof venture>>) => direct(CONTAINER_APPS, v.apps, { credential: () => ARM_TOKEN, stopped: () => false });
const ranAt =async (business: string, at: string) => Number((await s.admin.query("select count(*) from synthetic_run where business = $1 and ran_at = $2", [business, at])).rows[0].count);

test("N1: a run whose rollback throws records no synthetic_run row, so the next run judges the release and rolls it back", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	const { entity, business } = v;
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	await v.age(50 * 60_000);
	const at = v.now();
	const down = releases({ pool: s.control, delivery: v.d, checks: CHECKS, rollback: async () => Promise.reject(new Error("executor unreachable")) });
	await assert.rejects(down.hourly({ entity, at, sites: async () => [{ business, results: await v.live() }] }), /executor unreachable/);
	assert.equal(await ranAt(business, at), 0, "the run whose rollback failed records none of its checks");
	// The next run, 70 minutes after the release: no run checked it, so this one judges it.
	await v.age(20 * 60_000);
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request]);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
});

test("N1: a run that stops after filing one check's ticket records no row, and the next run keeps that ticket", async () => {
	const v = await venture();
	const { entity, business } = v;
	// The live site's home page loses its heading as well, so page_loads fails before checkout.
	const base = v.apps.sites.get("registry.office.internal/qha:base")!;
	v.apps.sites.set("registry.office.internal/qha:base", { ...base, "index.html": base["index.html"]!.replace(/<h1>/g, "<h2>") });
	let filed = 0;
	const dying = { ...v.d, fileIn: async (...y: Parameters<typeof v.d.fileIn>) => (++filed === 2 ? Promise.reject(new Error("control died")) : v.d.fileIn(...y)) };
	const at = v.now();
	await assert.rejects(releases({ pool: s.control, delivery: dying, checks: CHECKS, rollback: (r) => v.dep.rollback(r) }).hourly({ entity, at, sites: async () => [{ business, results: await v.live() }] }), /control died/);
	assert.equal(await ranAt(business, at), 0);
	await v.age(60 * 60_000);
	const next = await v.hourly();
	assert.deepEqual(next.failed, [`${business}/page_loads`, `${business}/checkout`]);
	assert.equal(next.tickets.length, 1, "page_loads keeps the ticket the stopped run filed; checkout files its own");
	assert.equal(Number((await s.admin.query("select count(*) from ticket where business = $1", [business])).rows[0].count), 2);
});

test("N2: the live release is the latest one recorded and not rolled back, whatever instant the run names", async () => {
	const x = await fixed();
	const { v, fix } = x;
	const { entity, business, role } = v;
	assert.equal((await v.dep.release(x.r1.cap, x.r1.action)).ok, true);
	done(await v.d.ship({ entity, ticket: x.first, release: x.r1.request, at: v.now() }));
	await v.age(60_000);
	assert.deepEqual((await v.hourly()).failed, []);
	done(await v.d.verify({ entity, ticket: x.first, by: role.qa, check: { passed: true, on: x.r1.request }, at: v.now() }));
	const badSite = { ...v.site, "checkout.html": v.site["checkout.html"]!.replace('action="/checkout/session"', 'action="/checkout"') };
	const bad = await v.change(badSite);
	v.apps.sites.set("registry.office.internal/qha:bad", badSite);
	assert.equal((await v.preview({ business, app: APP, commit: bad }, "registry.office.internal/qha:bad")).ok, true);
	done(await v.rel.checkPreview({ entity, business, commit: bad, revision: revisionOf(APP, bad), by: role.qa, passed: true, findings: [], at: v.now() }));
	const r2 = await v.approve({ commit: bad, rollback: revisionOf(APP, fix), fixes: [] });
	await v.age(5 * 60_000);
	// control's clock is a minute behind the executor's: the run names an instant before r2's record, and its checks see
	// r2's site.
	const runAt = new Date(v.w.clock.now() - 60_000).toISOString();
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const out = await v.rel.hourly({ entity, at: runAt, sites: async () => [{ business, results: await v.live() }] });
	assert.deepEqual(out.rolled_back, [r2.request], "r2 serves, so the run judges r2, not r1");
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
});

test("N2: a run recorded after a release checks it, even at the release's own instant, so a failure more than an hour later rolls nothing back", async () => {
	const x = await fixed();
	const { v } = x;
	assert.equal((await v.dep.release(x.r1.cap, x.r1.action)).ok, true);
	assert.equal((await s.admin.query("select payload ->> 'at' as at from event where type = 'release.deployed' and payload ->> 'action_request' = $1", [x.r1.request])).rows[0].at, v.now(), "the run's instant is the release's");
	assert.deepEqual((await v.hourly()).failed, []);
	v.apps.sites.set("registry.office.internal/qha:fix", { ...v.site, "checkout.html": v.site["checkout.html"]!.replace('action="/checkout/session"', 'action="/checkout"') });
	await v.age(61 * 60_000);
	const late = await v.hourly();
	assert.deepEqual([late.failed, late.rolled_back], [[`${v.business}/checkout`], []]);
});

test("N2: the executor's rollback refuses not_live unless the release's revision takes the app's traffic, and sends nothing", async () => {
	const { v, r1, r2, bad } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const sent = v.switches();
	await assert.rejects(v.dep.rollback({ business: v.business, release: r1.request, check: "checkout", at: v.now() }), /not_live/);
	assert.equal(v.switches(), sent);
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
	assert.equal(Number((await s.admin.query("select count(*) from event where type = 'release.rolled_back' and payload ->> 'action_request' = $1", [r1.request])).rows[0].count), 0);
});

test("N2: a rollback that finds its release already rolled back when it records its call sends nothing and answers with the revision", async () => {
	const { v, fix, bad, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const stale = await deployedOf(executor, r2.request);
	assert.deepEqual(await v.dep.rollback({ business: v.business, release: r2.request, check: "checkout", at: v.now() }), { revision: revisionOf(APP, fix) });
	// A second rollback read the release before the first recorded it, and finds the release's revision serving.
	v.apps.apps.get(APP)!.traffic = [{ revisionName: revisionOf(APP, bad), weight: 100 }];
	const sent = v.switches();
	const late = deployerOf(v, v.w.glSend, undefined, { deployedOf: async () => stale });
	assert.deepEqual(await late.rollback({ business: v.business, release: r2.request, check: "checkout", at: v.now() }), { revision: revisionOf(APP, fix) });
	assert.equal(v.switches(), sent, "the second rollback sends nothing");
	assert.equal(Number((await s.admin.query("select count(*) from event where type = 'release.rolled_back' and payload ->> 'action_request' = $1", [r2.request])).rows[0].count), 1);
});

test("N3: a release whose rollback is not the revision serving is refused by control, by the database and by the executor", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	const { role } = v;
	// r1 serves. A release that names the first revision, whose checkout bug r1 fixed, as its rollback.
	const older = { commit: r2.action.commit, rollback: "qha-web--base", fixes: [] };
	assert.equal(reason(await v.a.submit({ requester: role.dev, task: v.task, draft: v.draft(older), at: v.now() })), "bad_rollback_revision");
	assert.equal((await s.control.query("select release_refusal($1::jsonb) as why", [{ ...r2.action, rollback: "qha-web--base" }])).rows[0].why, "bad_rollback_revision");
	assert.equal((await s.control.query("select release_refusal($1::jsonb) as why", [r2.action])).rows[0].why, null);
	// The executor reads the app's traffic itself: on the first revision, not the r1 that r2 names, it refuses r2.
	v.apps.apps.get(APP)!.traffic = [{ revisionName: "qha-web--base", weight: 100 }];
	const sent = v.switches();
	assert.deepEqual(await v.dep.release(r2.cap, r2.action), { ok: false, reason: "bad_rollback_revision", detail: `${revisionOf(APP, fix)} is not the revision serving ${APP}, qha-web--base` });
	assert.equal(v.switches(), sent);
	assert.equal(await calledRows(r2.request), 0, "nothing was claimed");
});

test("N4: a merge request merged before its ticket was filed fixes nothing, and readFix trusts no compare that timed out", async () => {
	const v = await venture();
	const { entity, business, role } = v;
	// An unrelated change, merged as !1 a minute before the checkout bug is found.
	const other = await v.change({ "about.html": "<p>About</p>\n" });
	await v.merge(1);
	await v.age(60_000);
	await v.hourly();
	const t = (await s.admin.query("select id from ticket where business = $1", [business])).rows[0].id as string;
	done(await v.d.triage({ entity, ticket: t, by: role.qa, severity: "S1", breaks: ["checkout"], owner: role.dev, at: v.now() }));
	done(await v.d.claim({ entity, ticket: t, by: role.dev, at: v.now() }));
	done(await v.d.openReview({ entity, ticket: t, by: role.dev, pull_request: "!1", at: v.now() }));
	assert.equal((await v.dep.readFix({ business, ticket: t, merge_request: 1, commit: other })).fixed, true, "merged into the release commit");
	v.apps.sites.set("registry.office.internal/qha:other", { ...v.site, "checkout.html": v.site["checkout.html"]!.replace("Pay $49", "Pay") });
	assert.equal((await v.preview({ business, app: APP, commit: other }, "registry.office.internal/qha:other")).ok, true);
	done(await v.rel.checkPreview({ entity, business, commit: other, revision: revisionOf(APP, other), by: role.qa, passed: true, findings: [], at: v.now() }));
	const draft = { commit: other, rollback: "qha-web--base", fixes: [t] };
	assert.equal(reason(await v.a.submit({ requester: role.dev, task: v.task, draft: v.draft(draft), at: v.now() })), "fix_predates_ticket");
	assert.equal((await s.control.query("select release_refusal($1::jsonb) as why", [{ ...v.draft(draft), revision: revisionOf(APP, other) }])).rows[0].why, "fix_predates_ticket");

	// GitLab's compare stopped early: its commits list may be partial, so the read finds nothing fixed.
	const timedOut = deployerOf(v, async (c) => {
		const got = await v.w.glSend(c);
		return c.operation === "repository.compare" ? { ...(got as object), compare_timeout: true } : got;
	});
	assert.equal((await timedOut.readFix({ business, ticket: t, merge_request: 1, commit: other })).fixed, false);
});

test("a release whose switch answer is lost after the claim is recorded when its revision serves; one that never switched claims nothing again", async () => {
	const x = await broken(await fixed());
	const { v, bad, r2 } = x;
	const arm = armOf(v);
	// The switch lands and its answer is lost: the executor reads the traffic, finds r2's revision serving and records it.
	const lost = deployerOf(v, v.w.glSend, undefined, {
		arm: async (c) => {
			const got = await arm(c);
			if (c.key === r2.cap.payload.idempotency_key) throw new Error("connection reset");
			return got;
		},
	});
	assert.deepEqual(await lost.release(r2.cap, r2.action), { ok: true, revision: revisionOf(APP, bad) });
	assert.equal(Number((await s.admin.query("select count(*) from event where type = 'release.deployed' and payload ->> 'action_request' = $1", [r2.request])).rows[0].count), 1);
	await v.age(20 * 60_000);
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request], "a recorded release is judged and rolled back");

	// A switch that never reached Container Apps: nothing is recorded, and the claim stays spent.
	const y = await broken(await fixed());
	const sent = y.v.switches();
	const down = deployerOf(y.v, y.v.w.glSend, undefined, {
		arm: async (c) => (c.key === y.r2.cap.payload.idempotency_key ? Promise.reject(new Error("connection refused")) : armOf(y.v)(c)),
	});
	await assert.rejects(down.release(y.r2.cap, y.r2.action), /connection refused/);
	assert.equal(y.v.switches(), sent);
	assert.deepEqual(await y.v.dep.release(y.r2.cap, y.r2.action), { ok: false, reason: "already_claimed" });
	assert.equal(Number((await s.admin.query("select count(*) from event where type = 'release.deployed' and payload ->> 'action_request' = $1", [y.r2.request])).rows[0].count), 0);
});

test("a release's preview is of its own app: QA's pass on another app's revision is no preview pass", async () => {
	const x = await fixed();
	const { v, fix, first } = x;
	const draft = { app: "qha-api", commit: fix, rollback: "qha-api--base", fixes: [first] };
	assert.equal(reason(await v.a.submit({ requester: v.role.dev, task: v.task, draft: v.draft(draft), at: v.now() })), "no_preview_pass");
	assert.equal((await s.control.query("select release_refusal($1::jsonb) as why", [{ ...v.draft(draft), revision: revisionOf("qha-api", fix) }])).rows[0].why, "no_preview_pass");
});

test("a venture the checks' port lists twice is checked once a run", async () => {
	const v = await venture();
	const results = await v.live();
	await v.rel.hourly({ entity: v.entity, at: v.now(), sites: async () => [{ business: v.business, results }, { business: v.business, results }] });
	assert.equal(await ranAt(v.business, v.now()), results.length);
});

// The third verifier's findings and nits (build plan PR-12e, G-60).

// r1, the fix, serves and was checked two hours ago, and its site then breaks on its own; r2 is made good and released
// while the run's checks run, after the run read its horizon. Judging r2 by r1's failures would roll a good release back
// onto the broken one.
async function releasedDuringRun(accountingAhead: boolean) {
	const x = await broken(await fixed());
	const { v, r2 } = x;
	v.apps.sites.set("registry.office.internal/qha:bad", v.site);
	v.apps.sites.set("registry.office.internal/qha:fix", { ...v.site, "checkout.html": v.site["checkout.html"]!.replace("Pay $49", "Pay") });
	// event.seq counts each chain on its own: an accounting event far ahead of the general chain, where releases are.
	if (accountingAhead)
		await s.admin.query(
			"insert into event (id, chain, seq, prev_hash, hash, type, at, entity, actor, policy_version, payload) select $1, 'accounting', (select max(seq) from event) + 100000, repeat('0', 64), repeat('1', 64), (select type from event_type where accounting limit 1), now(), $2, 'fixture', (select id from policy_version where entity = $2 limit 1), '{}'::jsonb",
			[newId("event"), v.entity],
		);
	const out = await v.rel.hourly({
		entity: v.entity, at: v.now(),
		sites: async () => {
			const results = await v.live();
			assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
			return [{ business: v.business, results }];
		},
	});
	return { ...x, out };
}

test("A: a release recorded while a run's checks run is not judged by that run, whichever chain's seq is ahead", async () => {
	for (const accountingAhead of [false, true]) {
		const { v, bad, r2, out } = await releasedDuringRun(accountingAhead);
		assert.deepEqual(out.rolled_back, [], `accounting chain ahead: ${accountingAhead}`);
		assert.equal(v.apps.live(APP), revisionOf(APP, bad));
		// The next run judges r2, which now passes.
		await v.age(10 * 60_000);
		assert.deepEqual((await v.hourly()).rolled_back, []);
		assert.equal((await s.admin.query("select release from synthetic_run where business = $1 order by id desc limit 1", [v.business])).rows[0].release, r2.request);
	}
});

test("nit 1: the within-the-hour rule reads one clock, the database's, whatever instant control's run names", async () => {
	const x = await fixed();
	const { v } = x;
	assert.equal((await v.dep.release(x.r1.cap, x.r1.action)).ok, true);
	assert.deepEqual((await v.hourly()).failed, [], "a run checks r1");
	v.apps.sites.set("registry.office.internal/qha:fix", { ...v.site, "checkout.html": v.site["checkout.html"]!.replace('action="/checkout/session"', 'action="/checkout"') });
	const recordedAgo = (ago: string) => raw("update event set at = date_trunc('second', now()) - $2::interval where type = 'release.deployed' and payload ->> 'action_request' = $1", [x.r1.request, ago]);
	// Just past the hour by the database's clock, while control's run names r1's own instant: nothing rolls back.
	await recordedAgo("1 hour 1 second");
	assert.deepEqual((await v.rel.hourly({ entity: v.entity, at: v.now(), sites: async () => [{ business: v.business, results: await v.live() }] })).rolled_back, []);
	// Inside the hour by the database's clock, while control's run names an instant two hours later: r1 rolls back.
	await recordedAgo("59 minutes");
	const late = new Date(v.w.clock.now() + 2 * 60 * 60_000).toISOString();
	assert.deepEqual((await v.rel.hourly({ entity: v.entity, at: late, sites: async () => [{ business: v.business, results: await v.live() }] })).rolled_back, [x.r1.request]);
	assert.equal(v.apps.live(APP), "qha-web--base");
});

// A gate that holds one write of the fake's until it is opened: `reached` settles when the write is sent.
function holdWrite(v: Awaited<ReturnType<typeof venture>>, key: string) {
	let open!: () => void;
	let reach!: () => void;
	const gate = new Promise<void>((r) => (open = r));
	const reached = new Promise<void>((r) => (reach = r));
	const arm = armOf(v);
	return { open, reached, arm: async (c: Parameters<typeof arm>[0]) => (c.key === key ? (reach(), gate.then(() => arm(c))) : arm(c)) };
}
// A good commit c, previewed by the executor and passed by QA, unless `previewed` is false.
async function goodCommit(v: Awaited<ReturnType<typeof venture>>, n: string, previewed = true) {
	const site = { ...v.site, "index.html": v.site["index.html"]!.replace("</body>", `<p>${n}</p></body>`) };
	const commit = await v.change(site);
	const image = `registry.office.internal/qha:${n}`;
	v.apps.sites.set(image, site);
	v.images.set(commit, image);
	if (previewed) {
		assert.equal((await v.dep.preview({ business: v.business, app: APP, commit })).ok, true);
		done(await v.rel.checkPreview({ entity: v.entity, business: v.business, commit, revision: revisionOf(APP, commit), by: v.role.qa, passed: true, findings: [], at: v.now() }));
	}
	return { commit, image };
}

test("C: a release is refused release_in_flight while another release of its app has a switch row and no outcome", async () => {
	const { v, fix, bad, r2 } = await broken(await fixed());
	const c3 = await goodCommit(v, "c3");
	const r3 = await v.approve({ commit: c3.commit, rollback: revisionOf(APP, fix), fixes: [] });
	// r2 claims, and its switch is held.
	const held = holdWrite(v, r2.cap.payload.idempotency_key);
	const first = deployerOf(v, v.w.glSend, undefined, { arm: held.arm }).release(r2.cap, r2.action);
	await held.reached;
	const sent = v.switches();
	// control refuses r3 at its recheck and at a new submission, and the database at r3's claim when the recheck passed.
	assert.deepEqual(await v.dep.release(r3.cap, r3.action), { ok: false, reason: "refused_by_control", detail: "release_in_flight" });
	assert.equal(reason(await v.a.submit({ requester: v.role.dev, task: v.task, draft: v.draft({ commit: c3.commit, rollback: revisionOf(APP, fix), fixes: [] }), at: v.now() })), "release_in_flight");
	assert.deepEqual(await deployerOf(v, v.w.glSend, async () => null).release(r3.cap, r3.action), { ok: false, reason: "release_in_flight" });
	assert.equal(v.switches(), sent, "r3 switched nothing");
	assert.equal(await calledRows(r3.request), 0, "the refused claim committed nothing");
	held.open();
	assert.equal((await first).ok, true);
	// Azure and the database agree on r2, which rolls back; r3, which named r1's revision, now names no serving one.
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
	assert.deepEqual(await deployerOf(v, v.w.glSend, async () => null).release(r3.cap, r3.action), { ok: false, reason: "bad_rollback_revision", detail: `${revisionOf(APP, fix)} is not the revision serving ${APP}, ${revisionOf(APP, bad)}` });
	assert.deepEqual(await v.dep.rollback({ business: v.business, release: r2.request, check: "checkout", at: v.now() }), { revision: revisionOf(APP, fix) });
});

test("C: a preview and a release of one app wait for each other: each is refused release_in_flight while the other is held", async () => {
	const { v, fix, bad, r2 } = await broken(await fixed());
	const { business } = v;
	// A preview held at its traffic write: r2's claim is refused, and r2 switches nothing.
	const c3 = await goodCommit(v, "c3", false);
	const label = holdWrite(v, `${revisionOf(APP, c3.commit)}:preview`);
	const preview = deployerOf(v, v.w.glSend, undefined, { arm: label.arm }).preview({ business, app: APP, ...c3 });
	await label.reached;
	const sent = v.switches();
	assert.deepEqual(await deployerOf(v, v.w.glSend, async () => null).release(r2.cap, r2.action), { ok: false, reason: "release_in_flight" });
	assert.equal(v.switches(), sent);
	label.open();
	assert.deepEqual(await preview, { ok: true, revision: revisionOf(APP, c3.commit) });
	assert.equal(v.apps.live(APP), revisionOf(APP, fix), "the preview kept the serving revision at 100");
	// The reverse: r2's switch held, a preview of another commit is refused before any write.
	const c4 = await goodCommit(v, "c4", false);
	const sw = holdWrite(v, r2.cap.payload.idempotency_key);
	const release = deployerOf(v, v.w.glSend, undefined, { arm: sw.arm }).release(r2.cap, r2.action);
	await sw.reached;
	const before = v.switches();
	assert.deepEqual(await v.dep.preview({ business, app: APP, ...c4 }), { ok: false, reason: "release_in_flight" });
	assert.equal(v.switches(), before, "the refused preview wrote nothing");
	sw.open();
	assert.equal((await release).ok, true);
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
	// Once r2 is recorded, the preview goes, and keeps r2's revision serving.
	assert.equal((await v.dep.preview({ business, app: APP, ...c4 })).ok, true);
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
});

test("B: a rollback whose record was lost after its switch is recorded by the next run, which files its S1, and the next release goes", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	const { entity, business } = v;
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const rec = deliveryRecord({ pool: executor, entity });
	const lost = deployerOf(v, v.w.glSend, undefined, { record: async (r) => (r.type === "release.rolled_back" ? Promise.reject(new Error("control died")) : rec(r)) });
	await assert.rejects(lost.rollback({ business, release: r2.request, check: "checkout", at: v.now() }), /control died/);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
	// Until it is recorded, the rollback is a write in flight: the app's next preview waits, and so would a release.
	const c3 = await goodCommit(v, "c3", false);
	assert.deepEqual(await v.dep.preview({ business, app: APP, ...c3 }), { ok: false, reason: "release_in_flight" });
	const draft = { commit: c3.commit, rollback: revisionOf(APP, fix), fixes: [] };
	// The next run's checks pass on the rolled-back site; it records the rollback and files its S1, once.
	await v.age(10 * 60_000);
	const run = await v.hourly();
	assert.deepEqual([run.failed, run.rolled_back, run.tickets.length], [[], [], 1]);
	const ev = (await s.admin.query("select payload from event where type = 'release.rolled_back' and payload ->> 'action_request' = $1", [r2.request])).rows.map((x) => x.payload);
	assert.deepEqual(ev.map((p) => [p.from, p.to, p.check]), [[revisionOf(APP, r2.action.commit), revisionOf(APP, fix), "checkout"]]);
	assert.deepEqual((await v.hourly()).tickets, []);
	// The next release goes once the GM settles that S1; a fixture write stands for the GM's won't-fix here.
	await raw("update ticket set state = 'wont_fix', reason = $2 where id = $1", [run.tickets[0], "fixture: the GM's won't-fix"]);
	assert.equal((await v.dep.preview({ business, app: APP, ...c3 })).ok, true);
	done(await v.rel.checkPreview({ entity, business, commit: c3.commit, revision: revisionOf(APP, c3.commit), by: v.role.qa, passed: true, findings: [], at: v.now() }));
	const r3 = await v.approve(draft);
	assert.deepEqual(await v.dep.release(r3.cap, r3.action), { ok: true, revision: revisionOf(APP, c3.commit) });
});

test("B: a release whose record was lost after its switch is recorded when it is sent again, and sends nothing", async () => {
	const { v, bad, r2 } = await broken(await fixed());
	const rec = deliveryRecord({ pool: executor, entity: v.entity });
	const lost = deployerOf(v, v.w.glSend, undefined, { record: async (r) => (r.type === "release.deployed" ? Promise.reject(new Error("control died")) : rec(r)) });
	await assert.rejects(lost.release(r2.cap, r2.action), /control died/);
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
	const sent = v.switches();
	assert.deepEqual(await v.dep.release(r2.cap, r2.action), { ok: true, revision: revisionOf(APP, bad) });
	assert.equal(v.switches(), sent, "the retry sends nothing");
	assert.equal(Number((await s.admin.query("select count(*) from event where type = 'release.deployed' and payload ->> 'action_request' = $1", [r2.request])).rows[0].count), 1);
	assert.deepEqual(await v.dep.release(r2.cap, r2.action), { ok: false, reason: "already_claimed" }, "a recorded release is a replay");
	await v.age(20 * 60_000);
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request], "the recorded release is judged");
});

// The sixth fix round: overlapping runs and the third verifier's test gaps (build plan PR-12e).

// Two hourly runs that overlap, a late one and the next on-time one, which the loop's lock per planned time allows.
// Each filing waits up to 300 ms for the other run's next filing, so without the venture's lock both runs read no
// ticket before either files. The pool's lock_timeout bounds the wait on that lock.
test("nit 5: two overlapping hourly runs file a check's ticket once and a rollback's S1 once", async () => {
	const { v, fix, badSite, r2 } = await broken(await fixed());
	const { entity, business } = v;
	// r2's home page loses its heading as well: page_loads fails first and rolls r2 back, and checkout files its ticket.
	v.apps.sites.set("registry.office.internal/qha:bad", { ...badSite, "index.html": v.site["index.html"]!.replace(/<h1>/g, "<h2>") });
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	await v.age(20 * 60_000);
	const results = await v.live();
	let other: (() => void) | null = null;
	const meet = () =>
		new Promise<void>((resolve) => {
			if (other) return (other(), (other = null), resolve());
			const t = setTimeout(() => ((other = null), resolve()), 300);
			other = () => (clearTimeout(t), resolve());
		});
	const d = { ...v.d, fileIn: async (...y: Parameters<typeof v.d.fileIn>) => (await meet(), v.d.fileIn(...y)) };
	// The executor's rollbacks go one at a time, so the second finds the first's recorded.
	let turn: Promise<unknown> = Promise.resolve();
	const rollback: Rollback = (r) => {
		const next = turn.then(() => v.dep.rollback(r));
		turn = next.catch(() => null);
		return next;
	};
	const timed = new pg.Pool({ connectionString: (s.control as unknown as { options: { connectionString: string } }).options.connectionString, max: 4, options: "-c lock_timeout=5000" });
	try {
		const rel = releases({ pool: timed, delivery: d, checks: CHECKS, rollback });
		const runs = await Promise.all([0, 1].map(() => rel.hourly({ entity, at: v.now(), sites: async () => [{ business, results }] })));
		// The tickets these runs filed; fixed() closed the base's checkout ticket before.
		const count = async (where: string, p: string) => Number((await s.admin.query(`select count(*) from ticket where business = $1 and source = 'synthetic_check' and state = 'new' and ${where}`, [business, p])).rows[0].count);
		assert.deepEqual([await count("evidence ->> 'rolled_back' = $2", r2.request), await count("found_by = $2", "synthetic check checkout")], [1, 1]);
		assert.equal(runs.flatMap((r) => r.tickets).length, 2, "each ticket is filed by one run");
		assert.equal(v.apps.live(APP), revisionOf(APP, fix), "r2 is rolled back");
	} finally {
		await timed.end();
	}
});

test("nit 7: a check failing again after its ticket closed opens a new ticket", async () => {
	const { v, first } = await broken(await fixed());
	assert.equal((await s.admin.query("select state from ticket where id = $1", [first])).rows[0].state, "closed");
	// Hours after r1 was checked, the released site loses its price again: no rollback, and the closed ticket stays closed.
	await v.age(2 * 60 * 60_000);
	v.apps.sites.set("registry.office.internal/qha:fix", { ...v.site, "checkout.html": v.site["checkout.html"]!.replace("Pay $49", "Pay") });
	const run = await v.hourly();
	assert.deepEqual([run.failed, run.rolled_back, run.tickets.length], [[`${v.business}/checkout`], [], 1]);
	assert.notEqual(run.tickets[0], first);
	assert.equal((await s.admin.query("select state from ticket where id = $1", [run.tickets[0]])).rows[0].state, "new");
});

test("nit 7: a rollback and the retry that settles it both reach their record, and the rollback is recorded once", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	// The first rollback's switch lands, and its record waits; the retry finds the rollback revision serving and records it.
	const rec = deliveryRecord({ pool: executor, entity: v.entity });
	let reached = () => {};
	const atRecord = new Promise<void>((r) => (reached = r));
	let open = () => {};
	const gate = new Promise<void>((r) => (open = r));
	const slow = deployerOf(v, v.w.glSend, undefined, { record: async (r) => (r.type === "release.rolled_back" ? (reached(), await gate, rec(r)) : rec(r)) });
	const firstRollback = slow.rollback({ business: v.business, release: r2.request, check: "checkout", at: v.now() });
	await atRecord;
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
	assert.deepEqual(await v.dep.rollback({ business: v.business, release: r2.request, check: "checkout", at: v.now() }), { revision: revisionOf(APP, fix) });
	open();
	assert.deepEqual(await firstRollback, { revision: revisionOf(APP, fix) });
	const count = async (type: string) => Number((await s.admin.query("select count(*) from event where type = $1 and payload ->> 'action_request' = $2", [type, r2.request])).rows[0].count);
	assert.deepEqual([await count("release.rolled_back"), await count("action.executed")], [1, 2], "the release's switch and one rollback");
});

test("nit 7: in a venture with two apps, the revision serving is the release's own app's, in control and in the database", async () => {
	const { v } = await broken(await fixed());
	const { business, role } = v;
	// r1 serves qha-web. The venture's second app serves its first revision, which a release of that app names.
	const API = "qha-api";
	v.apps.addApp(API, "registry.office.internal/qha:base", "base", { [VENTURE_TAG]: business });
	const site = { ...v.site, "index.html": v.site["index.html"]!.replace("</body>", "<p>api</p></body>") };
	const commit = await v.change(site);
	const image = "registry.office.internal/qha:api";
	v.apps.sites.set(image, site);
	assert.equal((await v.preview({ business, app: API, commit }, image)).ok, true);
	done(await v.rel.checkPreview({ entity: v.entity, business, commit, revision: revisionOf(API, commit), by: role.qa, passed: true, findings: [], at: v.now() }));
	const sub = ok(await v.a.submit({ requester: role.dev, task: v.task, draft: v.draft({ app: API, commit, rollback: `${API}--base`, fixes: [] } as Parameters<typeof v.draft>[0]), at: v.now() }));
	const action = (await s.admin.query("select action from action_request where id = $1", [sub.request])).rows[0].action;
	assert.equal((await s.control.query("select release_refusal($1::jsonb, $2) as why", [action, sub.request])).rows[0].why, null);
});

test("nit 7: split traffic has no serving revision, so a release whose rollback takes only part of it is refused", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	v.apps.apps.get(APP)!.traffic = [{ revisionName: "qha-web--base", weight: 50 }, { revisionName: revisionOf(APP, fix), weight: 50 }];
	const sent = v.switches();
	assert.deepEqual(await v.dep.release(r2.cap, r2.action), { ok: false, reason: "bad_rollback_revision", detail: `${revisionOf(APP, fix)} is not the revision serving ${APP}, none (traffic is split)` });
	assert.equal(v.switches(), sent);
});

// The seventh fix round: the fourth verifier's findings (build plan PR-12e).

test("D: a run judges the release live when it began, so an overlapping run's rollback during its checks leaves it nothing to send", async () => {
	const { v, fix, r1, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	// r1 inside the hour by the database's clock, r2 five minutes old.
	await raw("update event set at = now() - interval '30 minutes' where type = 'release.deployed' and payload ->> 'action_request' = $1", [r1.request]);
	await raw("update event set at = now() - interval '5 minutes' where type = 'release.deployed' and payload ->> 'action_request' = $1", [r2.request]);
	let sent = 0;
	const run = await v.rel.hourly({
		entity: v.entity, at: v.now(),
		sites: async () => {
			const results = await v.live();
			// An overlapping run rolls r2 back onto r1 while this run's checks run on r2.
			assert.deepEqual((await v.hourly()).rolled_back, [r2.request]);
			sent = v.switches();
			return [{ business: v.business, results }];
		},
	});
	assert.deepEqual(run.rolled_back, [r2.request], "this run judges r2, which it checked, not r1");
	assert.equal(v.switches(), sent, "r2 is already rolled back, so this run sends nothing");
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
	const rolled = (await s.admin.query("select payload ->> 'action_request' as r from event where type = 'release.rolled_back' and business = $1", [v.business])).rows.map((x) => x.r);
	assert.deepEqual(rolled, [r2.request]);
});

// A deployer whose writes with these keys the provider answers 400, doing nothing.
const refusing = (v: Awaited<ReturnType<typeof venture>>, keys: readonly string[]) => {
	const arm = armOf(v);
	return deployerOf(v, v.w.glSend, undefined, { arm: async (c) => (keys.includes(c.key ?? "") ? Promise.reject(new ArmError(400, "InvalidParameterValue")) : arm(c)) });
};
const writeFailed = async (business: string) => (await s.admin.query("select payload from event where type = 'release.write_failed' and business = $1 order by seq", [business])).rows.map((x) => x.payload);
// How long a Container Apps write may still land after it was sent, which bounds how long a preview's row holds the app.
const LANDING_S = CONTAINER_APPS.retry.max_landing_seconds;
// A preview's provider.called rows, stamped `secs` seconds before the database's clock now.
const agePreview = (business: string, revision: string, secs: number) =>
	raw("update event set at = now() - make_interval(secs => $3) where business = $1 and type = 'provider.called' and payload ->> 'preview' = $2", [business, revision, secs]);

test("E: a preview write the provider refused and that did nothing is settled, so the app's next preview goes and the hourly run rolls back", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	const { business } = v;
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	// c3's revision write and c4's label write are each refused, and a read-back shows each did nothing.
	const c3 = await goodCommit(v, "c3", false);
	const c4 = await goodCommit(v, "c4", false);
	const deny = refusing(v, [`${revisionOf(APP, c3.commit)}:revision`, `${revisionOf(APP, c4.commit)}:preview`]);
	await assert.rejects(deny.preview({ business, app: APP, ...c3 }), /400/);
	await assert.rejects(deny.preview({ business, app: APP, ...c4 }), /400/);
	assert.deepEqual((await writeFailed(business)).map((p) => [p.preview, p.status]), [[revisionOf(APP, c3.commit), 400], [revisionOf(APP, c4.commit), 400]]);
	// The app is free: the hourly run rolls back the broken r2, and c3's preview goes when run again.
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request]);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
	assert.deepEqual(await v.dep.preview({ business, app: APP, ...c3 }), { ok: true, revision: revisionOf(APP, c3.commit) });
});

test("E: a release switch the provider refused and that did not land is settled as failed, so the hourly run rolls back the live release", async () => {
	const { v, r1, r2 } = await broken(await fixed());
	await raw("update event set at = now() - interval '30 minutes' where type = 'release.deployed' and payload ->> 'action_request' = $1", [r1.request]);
	await assert.rejects(refusing(v, [r2.cap.payload.idempotency_key]).release(r2.cap, r2.action), /400/);
	assert.deepEqual((await writeFailed(v.business)).map((p) => [p.action_request, p.status]), [[r2.request, 400]]);
	// Its request ends failed, with a refused receipt, and its capability stays spent.
	ok(await v.a.claimed({ request: r2.request }));
	assert.deepEqual(await v.a.finish({ request: r2.request, at: v.now() }), { ok: true, value: { state: "failed" } });
	assert.deepEqual((await s.admin.query("select result ->> 'answer' as answer from receipt where action_request = $1", [r2.request])).rows, [{ answer: "refused" }]);
	assert.deepEqual(await v.dep.release(r2.cap, r2.action), { ok: false, reason: "already_claimed" });
	// r1, live inside the hour, fails its checks and is rolled back.
	v.apps.sites.set("registry.office.internal/qha:fix", { ...v.site, "checkout.html": v.site["checkout.html"]!.replace('action="/checkout/session"', 'action="/checkout"') });
	assert.deepEqual((await v.hourly()).rolled_back, [r1.request]);
	assert.equal(v.apps.live(APP), "qha-web--base");
});

test("E: a preview write whose answer is lost stays in flight, so the app's rollback waits for the watchdog and sends nothing", async () => {
	const { v, bad, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const c3 = await goodCommit(v, "c3", false);
	const arm = armOf(v);
	const lost = deployerOf(v, v.w.glSend, undefined, { arm: async (c) => (c.key === `${revisionOf(APP, c3.commit)}:preview` ? Promise.reject(new NoResponse("timeout")) : arm(c)) });
	await assert.rejects(lost.preview({ business: v.business, app: APP, ...c3 }), NoResponse);
	assert.deepEqual(await writeFailed(v.business), []);
	const sent = v.switches();
	await assert.rejects(v.hourly(), /release_in_flight/);
	assert.equal(v.switches(), sent);
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
});

test("E: a rollback refused release_in_flight while a preview of its app has a lost record sends nothing, and goes once the preview is run again", async () => {
	const { v, fix, bad, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const c3 = await goodCommit(v, "c3", false);
	const rec = deliveryRecord({ pool: executor, entity: v.entity });
	const lost = deployerOf(v, v.w.glSend, undefined, { record: async (r) => (r.type === "release.previewed" ? Promise.reject(new Error("control died")) : rec(r)) });
	await assert.rejects(lost.preview({ business: v.business, app: APP, ...c3 }), /control died/);
	const sent = v.switches();
	await assert.rejects(v.dep.rollback({ business: v.business, release: r2.request, check: "checkout", at: v.now() }), /^Error: release_in_flight/);
	assert.equal(v.switches(), sent);
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
	// A rerun waits until the stopped run's writes can no longer land.
	await agePreview(v.business, revisionOf(APP, c3.commit), LANDING_S + 3);
	assert.equal((await v.dep.preview({ business: v.business, app: APP, ...c3 })).ok, true);
	assert.deepEqual(await v.dep.rollback({ business: v.business, release: r2.request, check: "checkout", at: v.now() }), { revision: revisionOf(APP, fix) });
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
});

test("E: a repeated preview of one revision whose record is lost keeps the app in flight until it is run again", async () => {
	const { v, bad, r2 } = await broken(await fixed());
	const c3 = await goodCommit(v, "c3", false);
	assert.equal((await v.dep.preview({ business: v.business, app: APP, ...c3 })).ok, true);
	const rec = deliveryRecord({ pool: executor, entity: v.entity });
	const lost = deployerOf(v, v.w.glSend, undefined, { record: async (r) => (r.type === "release.previewed" ? Promise.reject(new Error("control died")) : rec(r)) });
	await assert.rejects(lost.preview({ business: v.business, app: APP, ...c3 }), /control died/);
	assert.deepEqual(await deployerOf(v, v.w.glSend, async () => null).release(r2.cap, r2.action), { ok: false, reason: "release_in_flight" });
	await agePreview(v.business, revisionOf(APP, c3.commit), LANDING_S + 3);
	assert.equal((await v.dep.preview({ business: v.business, app: APP, ...c3 })).ok, true);
	assert.deepEqual(await v.dep.release(r2.cap, r2.action), { ok: true, revision: revisionOf(APP, bad) });
});

test("F: two resends of a release whose record was lost record it once, the first held at its record while the second records", async () => {
	const { v, bad, r2 } = await broken(await fixed());
	const rec = deliveryRecord({ pool: executor, entity: v.entity });
	const lost = deployerOf(v, v.w.glSend, undefined, { record: async (r) => (r.type === "release.deployed" ? Promise.reject(new Error("control died")) : rec(r)) });
	await assert.rejects(lost.release(r2.cap, r2.action), /control died/);
	let open!: () => void;
	const gate = new Promise<void>((r) => (open = r));
	let reach!: () => void;
	const reached = new Promise<void>((r) => (reach = r));
	const slow = deployerOf(v, v.w.glSend, undefined, { record: async (r) => (r.type === "release.deployed" ? (reach(), gate.then(() => rec(r))) : rec(r)) });
	const first = slow.release(r2.cap, r2.action);
	await reached;
	assert.deepEqual(await v.dep.release(r2.cap, r2.action), { ok: true, revision: revisionOf(APP, bad) });
	open();
	assert.deepEqual(await first, { ok: true, revision: revisionOf(APP, bad) });
	const n = async (type: string) => Number((await s.admin.query("select count(*) from event where type = $2 and payload ->> 'action_request' = $1", [r2.request, type])).rows[0].count);
	const receipts = Number((await s.admin.query("select count(*) from receipt where action_request = $1", [r2.request])).rows[0].count);
	assert.deepEqual({ deployed: await n("release.deployed"), executed: await n("action.executed"), receipts }, { deployed: 1, executed: 1, receipts: 1 });
});

test("G: a rollback whose switch did not land is sent again by the next run, recorded once, and leaves Azure on the rollback revision", async () => {
	const { v, fix, bad, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	// The rollback's switch is refused and r2 still serves; its row stays in flight.
	await assert.rejects(refusing(v, [`${r2.request}:rollback`]).rollback({ business: v.business, release: r2.request, check: "checkout", at: v.now() }), /400/);
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
	const sent = v.switches();
	await v.age(10 * 60_000);
	const run = await v.hourly();
	assert.deepEqual(run.rolled_back, [r2.request]);
	assert.equal(v.switches(), sent + 1, "the run sends the rollback once");
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
	const rolled = (await s.admin.query("select payload ->> 'to' as to from event where type = 'release.rolled_back' and payload ->> 'action_request' = $1", [r2.request])).rows;
	assert.deepEqual(rolled, [{ to: revisionOf(APP, fix) }]);
});

// The eighth fix round: the fifth verifier's findings (build plan PR-12e).

const rolledBack = async (business: string) => (await s.admin.query("select payload ->> 'action_request' as r from event where type = 'release.rolled_back' and business = $1 order by seq", [business])).rows.map((x) => x.r);

// Run Y of c3's preview is held at its label write while run X of the same preview starts: X, whose label write the
// provider would refuse or apply, is refused before it writes, and the hourly rollback of r2 waits for Y.
async function samePreviewTwice(xRefused: boolean) {
	const { v, fix, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const c3 = await goodCommit(v, "c3", false);
	const rev = revisionOf(APP, c3.commit);
	const hold = holdWrite(v, `${rev}:preview`);
	const y = deployerOf(v, v.w.glSend, undefined, { arm: hold.arm }).preview({ business: v.business, app: APP, ...c3 });
	await hold.reached;
	const sent = v.switches();
	const x = xRefused ? refusing(v, [`${rev}:preview`]) : v.dep;
	assert.deepEqual(await x.preview({ business: v.business, app: APP, ...c3 }), { ok: false, reason: "release_in_flight" });
	assert.deepEqual(await writeFailed(v.business), []);
	await assert.rejects(v.hourly(), /release_in_flight/);
	assert.equal(v.switches(), sent, "nothing is written while Y's label write is in flight");
	// Y's write lands with the revision it read, r2's; the rollback of r2 goes after it, and stands.
	hold.open();
	assert.deepEqual(await y, { ok: true, revision: rev });
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request]);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
	assert.deepEqual(await rolledBack(v.business), [r2.request]);
}

test("SF1: a second run of a preview whose label write is refused waits for the first run's write in flight, and the rollback is not undone", async () => {
	await samePreviewTwice(true);
});

test("SF1: a second run of a preview that would succeed waits for the first run's write in flight, and the rollback is not undone", async () => {
	await samePreviewTwice(false);
});

test("SF1: a preview run whose answer was lost holds the app; a rerun goes once its rows are older than the landing bound, and settles them", async () => {
	const { v, fix, bad, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const c3 = await goodCommit(v, "c3", false);
	const rev = revisionOf(APP, c3.commit);
	const arm = armOf(v);
	const lost = deployerOf(v, v.w.glSend, undefined, { arm: async (c) => (c.key === `${rev}:preview` ? Promise.reject(new NoResponse("timeout")) : arm(c)) });
	await assert.rejects(lost.preview({ business: v.business, app: APP, ...c3 }), NoResponse);
	// 0038 mirrors containerapps.json's bound.
	assert.match((await s.admin.query("select pg_get_functiondef('app_in_flight'::regproc) as d")).rows[0].d, new RegExp(`interval '${LANDING_S} seconds'`));
	// Inside the bound, by the database's clock, the label write may still land: a rerun and the rollback are refused.
	await agePreview(v.business, rev, LANDING_S - 3);
	assert.deepEqual(await v.dep.preview({ business: v.business, app: APP, ...c3 }), { ok: false, reason: "release_in_flight" });
	await assert.rejects(v.hourly(), /release_in_flight/);
	// Past the bound it can no longer land, but nothing has settled it: the rollback still waits.
	await agePreview(v.business, rev, LANDING_S + 3);
	await assert.rejects(v.hourly(), /release_in_flight/);
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
	// The rerun goes, and its outcome settles the lost run's rows, so the rollback goes.
	assert.deepEqual(await v.dep.preview({ business: v.business, app: APP, ...c3 }), { ok: true, revision: rev });
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request]);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
});

test("SF1: a rerun whose write is refused and did nothing settles a lost run's rows older than the landing bound, so the rollback goes", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const c3 = await goodCommit(v, "c3", false);
	const rev = revisionOf(APP, c3.commit);
	const arm = armOf(v);
	const lost = deployerOf(v, v.w.glSend, undefined, { arm: async (c) => (c.key === `${rev}:preview` ? Promise.reject(new NoResponse("timeout")) : arm(c)) });
	await assert.rejects(lost.preview({ business: v.business, app: APP, ...c3 }), NoResponse);
	await agePreview(v.business, rev, LANDING_S + 3);
	// The rerun's label write is refused 400 and its label is absent: its release.write_failed settles its own rows, and
	// the lost run's, which were past the bound when it was recorded.
	await assert.rejects(refusing(v, [`${rev}:preview`]).preview({ business: v.business, app: APP, ...c3 }), /400/);
	assert.deepEqual((await writeFailed(v.business)).map((p) => [p.preview, p.status]), [[rev, 400]]);
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request]);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
});

// Whether another run of the preview `revision` is held, with that preview's rows stamped `secs` before the database's
// clock truncated to the second, as append_event stamps event.at. The stamp and the check share one transaction, so
// both read one now().
async function rerunHeldAt(business: string, revision: string, secs: number): Promise<boolean> {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session_replication_role = replica");
		await c.query("update event set at = date_trunc('second', now()) - make_interval(secs => $3) where business = $1 and type = 'provider.called' and payload ->> 'preview' = $2", [business, revision, secs]);
		return (await c.query("select app_in_flight($1, $2, null, $3, 'another-run') as busy", [business, APP, revision])).rows[0].busy;
	} finally {
		await c.query("rollback");
		c.release();
	}
}

test("SF1: a row stamped a whole landing bound ago may hold a write sent less than the bound ago, so it still holds a rerun", async () => {
	const v = await venture();
	const c3 = await goodCommit(v, "c3", false);
	const rev = revisionOf(APP, c3.commit);
	const arm = armOf(v);
	const lost = deployerOf(v, v.w.glSend, undefined, { arm: async (c) => (c.key === `${rev}:preview` ? Promise.reject(new NoResponse("timeout")) : arm(c)) });
	await assert.rejects(lost.preview({ business: v.business, app: APP, ...c3 }), NoResponse);
	// Stamped LANDING_S whole seconds ago, the row's write went out up to a second after its stamp, so less than the bound
	// ago: it may still land. Stamped a second earlier, it cannot.
	assert.equal(await rerunHeldAt(v.business, rev, LANDING_S), true);
	assert.equal(await rerunHeldAt(v.business, rev, LANDING_S + 1), false);
});

const previewRows = async (business: string, revision: string) => Number((await s.admin.query("select count(*) from event where type = 'provider.called' and business = $1 and payload ->> 'preview' = $2", [business, revision])).rows[0].count);

test("SF2: a preview of a commit whose revision exists with another image is refused by name, with no row and no write, and the rollback goes", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const c3 = await goodCommit(v, "c3");
	const rev = revisionOf(APP, c3.commit);
	const rows = await previewRows(v.business, rev);
	const sent = v.switches();
	assert.deepEqual(await v.preview({ business: v.business, app: APP, commit: c3.commit }, `${c3.image}-rebuilt`), { ok: false, reason: "revision_image_conflict", detail: `${rev} exists with another image` });
	assert.equal(await previewRows(v.business, rev), rows, "no provider.called row");
	assert.equal(v.switches(), sent, "no write");
	await v.age(10 * 60_000);
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request]);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
});

test("SF2: a revision write refused as a suffix conflict, made after the preview read the revisions, is settled because no revision has its image", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const c3 = await goodCommit(v, "c3", false);
	const rev = revisionOf(APP, c3.commit);
	// Another image takes the revision's name between the preview's read and its write, so the provider answers 400.
	const arm = armOf(v);
	const raced = deployerOf(v, v.w.glSend, undefined, {
		arm: async (c) => {
			if (c.key === `${rev}:revision`) v.apps.apps.get(APP)!.revisions.push({ name: rev, image: `${c3.image}-other`, at: v.w.clock.now(), containers: [] });
			return arm(c);
		},
	});
	await assert.rejects(raced.preview({ business: v.business, app: APP, ...c3 }), /400/);
	assert.deepEqual((await writeFailed(v.business)).map((p) => [p.preview, p.status]), [[rev, 400]]);
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request]);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
});

// SF3: what leaves a write in flight, and what settles only its own rows.

// r2 released and c3 built, not previewed; `arm` stands in front of the fake Container Apps for c3's preview.
async function previewOverR2(arm: (v: Awaited<ReturnType<typeof venture>>, rev: string, fake: ReturnType<typeof armOf>) => ReturnType<typeof armOf>) {
	const { v, bad, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const c3 = await goodCommit(v, "c3", false);
	const rev = revisionOf(APP, c3.commit);
	return { v, bad, c3, rev, dep: deployerOf(v, v.w.glSend, undefined, { arm: arm(v, rev, armOf(v)) }) };
}
// The app is held: no release.write_failed, the hourly rollback of r2 is refused and sends nothing, and r2 serves.
async function stillHeld(v: Awaited<ReturnType<typeof venture>>, bad: string) {
	assert.deepEqual(await writeFailed(v.business), []);
	const sent = v.switches();
	await assert.rejects(v.hourly(), /release_in_flight/);
	assert.equal(v.switches(), sent);
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
}

for (const [write, key] of [["revision", "revision"], ["label", "preview"]] as const)
	test(`SF3: a ${write} write the provider applies and answers 400 stays in flight`, async () => {
		const { v, bad, c3, rev, dep } = await previewOverR2((_, rev, arm) => async (c) => (c.key === `${rev}:${key}` ? arm(c).then(() => Promise.reject(new ArmError(400, "InvalidParameterValue"))) : arm(c)));
		await assert.rejects(dep.preview({ business: v.business, app: APP, ...c3 }), /400/);
		if (write === "revision") assert.ok(v.apps.apps.get(APP)!.revisions.some((x) => x.name === rev && x.image === c3.image), "the revision write landed");
		else assert.equal(v.apps.apps.get(APP)!.labels.get("preview"), rev, "the label write landed");
		await stillHeld(v, bad);
	});

test("SF3: a refused revision write whose read-back fails stays in flight", async () => {
	let reads = true;
	const { v, bad, c3, dep } = await previewOverR2((_, rev, arm) => async (c) => {
		if (c.key === `${rev}:revision`) return ((reads = false), Promise.reject(new ArmError(400, "InvalidParameterValue")));
		if (!reads && c.operation === "revisions.list") return ((reads = true), Promise.reject(new NoResponse("timeout")));
		return arm(c);
	});
	await assert.rejects(dep.preview({ business: v.business, app: APP, ...c3 }), /400/);
	await stillHeld(v, bad);
});

test("SF3: a revision write answered 500 stays in flight", async () => {
	const { v, bad, c3, dep } = await previewOverR2((_, rev, arm) => async (c) => (c.key === `${rev}:revision` ? Promise.reject(new ArmError(500, "InternalServerError")) : arm(c)));
	await assert.rejects(dep.preview({ business: v.business, app: APP, ...c3 }), /500/);
	await stillHeld(v, bad);
});

// r2's switch fails as `fail` answers it, with r1 live inside the hour and failing its checks: the switch stays in
// flight, its request gets no receipt, and the hourly run, which would roll r1 back, is refused.
async function switchStaysInFlight(fail: (arm: ReturnType<typeof armOf>) => ReturnType<typeof armOf>, status: RegExp) {
	const { v, fix, r1, r2 } = await broken(await fixed());
	await raw("update event set at = now() - interval '30 minutes' where type = 'release.deployed' and payload ->> 'action_request' = $1", [r1.request]);
	await assert.rejects(deployerOf(v, v.w.glSend, undefined, { arm: fail(armOf(v)) }).release(r2.cap, r2.action), status);
	assert.deepEqual(await writeFailed(v.business), []);
	assert.deepEqual((await s.admin.query("select count(*)::int as n from receipt where action_request = $1", [r2.request])).rows, [{ n: 0 }]);
	v.apps.sites.set("registry.office.internal/qha:fix", { ...v.site, "checkout.html": v.site["checkout.html"]!.replace('action="/checkout/session"', 'action="/checkout"') });
	await assert.rejects(v.hourly(), /release_in_flight/);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
}

test("SF3: a refused switch whose read-back fails stays in flight, and its request is not failed", async () => {
	let reads = true;
	await switchStaysInFlight((arm) => async (c) => {
		if (c.operation === "app.update") return ((reads = false), Promise.reject(new ArmError(400, "ContainerAppInvalidTraffic")));
		if (!reads && c.operation === "revisions.list") return ((reads = true), Promise.reject(new NoResponse("timeout")));
		return arm(c);
	}, /400/);
});

test("SF3: a switch answered 503 stays in flight", async () => {
	await switchStaysInFlight((arm) => async (c) => (c.operation === "app.update" ? Promise.reject(new ArmError(503, "ServiceUnavailable")) : arm(c)), /503/);
});

test("SF3: a run's refused write settles only its own rows, not a later run's lost write of the same preview", async () => {
	const { v, bad, c3, rev } = await previewOverR2((_, __, arm) => arm);
	await assert.rejects(refusing(v, [`${rev}:preview`]).preview({ business: v.business, app: APP, ...c3 }), /400/);
	assert.equal((await writeFailed(v.business)).length, 1);
	const arm = armOf(v);
	const lost = deployerOf(v, v.w.glSend, undefined, { arm: async (c) => (c.key === `${rev}:preview` ? Promise.reject(new NoResponse("timeout")) : arm(c)) });
	await assert.rejects(lost.preview({ business: v.business, app: APP, ...c3 }), NoResponse);
	const sent = v.switches();
	await assert.rejects(v.hourly(), /release_in_flight/);
	assert.equal(v.switches(), sent);
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
});

test("SF3: one preview's refused write does not settle another preview's lost write", async () => {
	const { v, bad, c3, rev, dep } = await previewOverR2((_, rev, arm) => async (c) => (c.key === `${rev}:preview` ? Promise.reject(new NoResponse("timeout")) : arm(c)));
	await assert.rejects(dep.preview({ business: v.business, app: APP, ...c3 }), NoResponse);
	// Even past the landing bound, c3's rows wait for an outcome of c3: c4's preview is refused release_in_flight before
	// any write, and a refused write of c4 records its own outcome only.
	await agePreview(v.business, rev, LANDING_S + 3);
	const c4 = await goodCommit(v, "c4", false);
	assert.deepEqual(await v.dep.preview({ business: v.business, app: APP, ...c4 }), { ok: false, reason: "release_in_flight" });
	await deliveryRecord({ pool: executor, entity: v.entity })({ type: "release.write_failed", business: v.business, payload: { app: APP, preview: revisionOf(APP, c4.commit), run: "c4-run", operation: "app.update", call_sha256: "x", status: 400, at: v.now() } });
	const sent = v.switches();
	await assert.rejects(v.hourly(), /release_in_flight/);
	assert.equal(v.switches(), sent);
	assert.equal(v.apps.live(APP), revisionOf(APP, bad));
});

test("SF3: a preview's release.write_failed does not settle a release's switch whose answer was lost", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	const c3 = await goodCommit(v, "c3");
	// c4's revision write is refused and settled as release.write_failed.
	const c4 = await goodCommit(v, "c4", false);
	await assert.rejects(refusing(v, [`${revisionOf(APP, c4.commit)}:revision`]).preview({ business: v.business, app: APP, ...c4 }), /400/);
	assert.equal((await writeFailed(v.business)).length, 1);
	// r2's switch answer is lost and its revision does not serve: its row has no outcome.
	const arm = armOf(v);
	await assert.rejects(deployerOf(v, v.w.glSend, undefined, { arm: async (c) => (c.key === r2.cap.payload.idempotency_key ? Promise.reject(new NoResponse("timeout")) : arm(c)) }).release(r2.cap, r2.action), NoResponse);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
	// A release r4 of c3 is still refused while r2's switch is in flight.
	assert.equal(reason(await v.a.submit({ requester: v.role.dev, task: v.task, draft: v.draft({ commit: c3.commit, rollback: revisionOf(APP, fix), fixes: [] }), at: v.now() })), "release_in_flight");
});

test("N1: a preview write that an owner stop keeps from being sent commits no row, so the rollback goes once the stop is lifted", async () => {
	const { v, fix, r2 } = await broken(await fixed());
	assert.equal((await v.dep.release(r2.cap, r2.action)).ok, true);
	const c3 = await goodCommit(v, "c3", false);
	// The executor's own request path refuses every call while a stop is in force.
	const send = direct(CONTAINER_APPS, v.apps, { credential: () => ARM_TOKEN, stopped: async () => Boolean((await s.admin.query("select from hold where class = 'stop' and released_at is null")).rowCount) });
	// The owner stops the venture while the preview reads the app's revisions, before its first row.
	let stop: string | null = null;
	const placing = async (c: Parameters<typeof send>[0]) => {
		const got = await send(c);
		if (stop === null && c.operation === "revisions.list") stop = ok(await v.a.stop({ scope: { scope: "business", business: v.business, except: [] }, owner: v.role.owner, at: v.now() }));
		return got;
	};
	const sent = v.switches();
	assert.deepEqual(await deployerOf(v, v.w.glSend, undefined, { arm: placing }).preview({ business: v.business, app: APP, ...c3 }), { ok: false, reason: "owner_stop" });
	assert.equal(await previewRows(v.business, revisionOf(APP, c3.commit)), 0, "no row for a write that is never sent");
	assert.equal(v.switches(), sent);
	ok(await v.a.releaseHold({ hold: stop as never, by: v.role.owner, at: v.now() }));
	assert.deepEqual((await v.hourly()).rolled_back, [r2.request]);
	assert.equal(v.apps.live(APP), revisionOf(APP, fix));
});

test("N1: an owner stop on deploy.release alone refuses a release's row and lets a preview's write go", async () => {
	const { v, bad, r2 } = await broken(await fixed());
	const stop = ok(await v.a.stop({ scope: { scope: "action_class", business: v.business, kind: "deploy.release" }, owner: v.role.owner, at: v.now() }));
	const sent = v.switches();
	assert.deepEqual(await v.dep.release(r2.cap, r2.action), { ok: false, reason: "owner_stop" });
	assert.equal(await calledRows(r2.request), 0, "no row for a switch that is never sent");
	assert.equal(v.switches(), sent);
	// A preview's write is a write no request covers, which a stop on one action class does not reach.
	const c3 = await goodCommit(v, "c3", false);
	assert.deepEqual(await v.dep.preview({ business: v.business, app: APP, ...c3 }), { ok: true, revision: revisionOf(APP, c3.commit) });
	// The refused row claimed nothing: once the stop is lifted, r2 goes.
	ok(await v.a.releaseHold({ hold: stop, by: v.role.owner, at: v.now() }));
	assert.deepEqual(await v.dep.release(r2.cap, r2.action), { ok: true, revision: revisionOf(APP, bad) });
});
