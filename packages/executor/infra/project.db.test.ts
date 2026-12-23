// A14 and A12 against Postgres and the fake GitLab: an approved gitlab.create_project makes the venture's project and
// runner once and installs the CI template with the action's exceptions (contracts L2).
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/executor/infra/project.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import pg from "pg";
import type { ActionOf } from "../../core/authority/action.ts";
import { signCapability } from "../../core/authority/capability.ts";
import { digestOf } from "../../core/authority/digest.ts";
import { type ActionRequestId, type BusinessId, type CapabilityId, type LegalEntityId, newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { close, type Scratch, scratch, vectors } from "../../control/treasury/fixture.ts";
import { after, before, test } from "../../db/db-test.ts";
import { FakeGitLab } from "../../connectors/gitlab/fake.ts";
import { checkRetire, GitLabError, gitlab } from "../../connectors/gitlab/gitlab.ts";
import type { Request } from "../connector.ts";
import { TEMPLATE } from "../deploy/ci.ts";
import { deliveryRecord } from "../deploy/record.ts";
import { projectArchiver, projectMaker } from "./project.ts";
import { runnerJob } from "../../core/infra/runner-job.ts";
import { headReads } from "./runners.ts";
import { direct } from "./send.ts";

const signing = generateKeyPairSync("ed25519");
const TOKEN = "fixture-automation-token";
const ALLOWED = ["MIT", "Apache-2.0"];

let s: Scratch;
let execPool: pg.Pool;
before(async () => {
	s = await scratch("project");
	const u = new URL(s.url);
	u.username = "office_executor";
	execPool = new pg.Pool({ connectionString: u.toString(), max: 4 });
});
after(async () => {
	await close(execPool);
	await s.drop();
});

type CreateProject = ActionOf<"gitlab.create_project">;
const iso = (ms: number) => new Date(ms).toISOString() as Instant;

// One business with a task, and a gitlab.create_project request control left ready, with its capability.
async function world(keep: boolean = true) {
	const entity = newId("legal_entity") as LegalEntityId;
	const business = newId("business") as BusinessId;
	const gm = newId("role");
	const tty = newId("task_type");
	const task = newId("task");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, gm]);
	const fake = new FakeGitLab({ automationToken: TOKEN });
	const adapter = gitlab({ now: Date.now });
	const kept: [BusinessId, string][] = [];
	// GitLab's 503 for the next `n` requests to a route, keyed "METHOD path", as an instance under load answers them.
	const outage = new Map<string, number>();
	const transport = {
		send: async (r: Request) => {
			const k = `${r.method} ${r.path}`;
			const n = outage.get(k) ?? 0;
			if (n > 0) {
				outage.set(k, n - 1);
				throw new GitLabError(503, "503 Service Unavailable");
			}
			return fake.send(r);
		},
	};
	const create = projectMaker({
		pool: execPool,
		entity,
		controlKey: signing.publicKey,
		now: Date.now,
		namespace: fake.group.id,
		gitlab: (record, action) => direct(adapter.parsed, transport, { credential: () => TOKEN, stopped: () => false, check: (r) => adapter.check?.(r, action), record }),
		allowed: ALLOWED,
		keep: keep ? async (b, t) => void kept.push([b, t]) : null,
		held: async (b) => kept.some(([x]) => x === b),
	});
	const action = (over: Partial<CreateProject> = {}): CreateProject => ({ kind: "gitlab.create_project", entity, business, expires_at: iso(Date.now() + 86_400_000), project: business.toLowerCase(), exceptions: ["left-pad@1.3.0", "is-odd@3.0.1"], ...over });
	// control's ready request and its capability, signed over the action's digest.
	async function approved(a: CreateProject) {
		const request = newId("action_request") as ActionRequestId;
		const capability = newId("capability") as CapabilityId;
		const now = Date.now();
		await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'ready')", [request, task, gm, digestOf(a), a]);
		const payload = { capability, request, digest: digestOf(a), kind: "gitlab.create_project" as const, entity, business, reservation: null, nonce: randomBytes(16).toString("hex"), idempotency_key: request, issued_at: iso(now), expires_at: iso(now + 9 * 60_000) };
		const signed = signCapability(payload, signing.privateKey);
		await s.admin.query("insert into capability (id, action_request, nonce, issued_at, expires_at, payload, signature) values ($1, $2, $3, $4, $5, $6, $7)", [capability, request, payload.nonce, payload.issued_at, payload.expires_at, payload, signed.signature]);
		return { request, capability, signed };
	}
	const rows = async (request: string) => (await s.admin.query("select type, payload from event where payload ->> 'action_request' = $1 order by chain, seq", [request])).rows as { type: string; payload: Record<string, unknown> }[];
	const claimed = async (capability: string) => (await s.admin.query("select claimed_at is not null as claimed from capability where id = $1", [capability])).rows[0].claimed;
	const archive = projectArchiver({ pool: execPool, gitlab: (b) => direct(adapter.parsed, transport, { credential: () => TOKEN, stopped: () => false, check: (r) => checkRetire(r, b) }), record: deliveryRecord({ pool: execPool, entity }), now: Date.now });
	// The plan step that made the repository, as control leaves it at each point of the venture's teardown.
	async function step(state: string, teardown: string, o: { kind?: string; creates?: string } = {}) {
		// Its state is put directly: ventures' own tests walk a venture there.
		const c = await s.admin.connect();
		await c.query("set session_replication_role = replica");
		await c.query("update business set state = $2 where id = $1", [business, state]);
		await c.query("reset session_replication_role");
		c.release();
		await s.admin.query("delete from provisioning_step where plan in (select id from provisioning_plan where business = $1)", [business]);
		await s.admin.query("delete from provisioning_plan where business = $1", [business]);
		const plan = newId("provisioning_plan");
		await s.admin.query("insert into provisioning_plan (id, business, entity, label, body, state, accepted_at) values ($1, $2, $3, 'launch', $4, 'tearing_down', now())", [plan, business, entity, { steps: [{ id: "other", creates: { kind: "repository" } }, { id: "repo", creates: { kind: o.creates ?? "repository" } }] }]);
		await s.admin.query("insert into provisioning_step (plan, step, kind, owner_role, state, teardown) values ($1, 'repo', $2, $3, 'done', $4)", [plan, o.kind ?? "configure", gm, teardown]);
	}
	const archived = async () => (await s.admin.query("select payload from event where business = $1 and type = 'repository.archived' order by seq", [business])).rows.map(({ payload: { at: _, ...p } }) => p);
	return { entity, business, fake, kept, outage, create, action, approved, rows, claimed, archive, step, archived };
}

test("A14: an approved gitlab.create_project makes the venture's private project and its locked runner once, keeps the runner's token, and installs the CI template with exactly the action's exceptions", async () => {
	const w = await world();
	const a = w.action();
	const { request, signed } = await w.approved(a);
	const made = await w.create(signed, a);
	assert.ok(made.ok, JSON.stringify(made));
	const [project] = [...w.fake.projects.values()];
	assert.deepEqual([w.fake.projects.size, project?.id, project?.path, project?.visibility, project?.namespace], [1, made.project, w.business.toLowerCase(), "private", w.fake.group.id]);
	assert.deepEqual(w.fake.runners.map((r) => [r.id, r.projects, r.locked]), [[made.runner, [made.project], true]]);
	assert.deepEqual(w.kept, [[w.business, w.fake.runners[0]?.token]]);
	assert.equal(project?.branches.get("main")?.[".gitlab-ci.yml"], TEMPLATE);
	assert.equal(project?.variables?.get("OFFICE_LICENSE_EXCEPTIONS"), JSON.stringify(["is-odd@3.0.1", "left-pad@1.3.0"]));
	assert.equal(project?.variables?.get("OFFICE_LICENSES_ALLOWED"), ALLOWED.join(","));
	// Every call has its provider.called row under the request, the first with the claim, then the outcome.
	const ev = await w.rows(request);
	const calls = ev.filter((e) => e.type === "provider.called");
	assert.equal(calls.length, w.fake.received.length);
	assert.deepEqual([calls[0]?.payload.operation, calls[0]?.payload.capability, calls.slice(1).some((e) => "nonce" in e.payload)], ["projects.create", signed.payload.capability, false]);
	assert.deepEqual(ev.map((e) => e.type).slice(-1), ["action.executed"]);
	// A replay is refused at its claim and sends nothing.
	const sent = w.fake.received.length;
	assert.deepEqual(await w.create(signed, a), { ok: false, reason: "already_claimed" });
	assert.equal(w.fake.received.length, sent);
	assert.equal(w.fake.projects.size, 1);
});

test("A14: a create_project for another project, with exceptions the digest does not cover, or with no token keeper sends nothing and claims nothing", async () => {
	const w = await world();
	const wrong = w.action({ project: "another-project" });
	const x = await w.approved(wrong);
	assert.deepEqual(await w.create(x.signed, wrong), { ok: false, reason: "wrong_project", detail: `another-project is not ${w.business.toLowerCase()}` });
	const a = w.action();
	const y = await w.approved(a);
	assert.deepEqual(await w.create(y.signed, { ...a, exceptions: [] }), { ok: false, reason: "not_this_action" });
	const none = await world(false);
	const b = none.action();
	const z = await none.approved(b);
	assert.deepEqual(await none.create(z.signed, b), { ok: false, reason: "no_token_store" });
	assert.equal(w.fake.received.length + none.fake.received.length, 0);
	assert.deepEqual([await w.claimed(x.capability), await w.claimed(y.capability), await none.claimed(z.capability)], [false, false, false]);
	assert.deepEqual(await w.rows(y.request), []);
});

test("L45: the dispatch minute reads the heads of the ventures whose gitlab.create_project the executor ran with effect_confirmed, and of no refused or failed one, as office_executor", async () => {
	const w = await world();
	const entityOf = async (business: BusinessId) => (await s.admin.query("select entity from business where id = $1", [business])).rows[0].entity as LegalEntityId;
	const read: string[] = [];
	const heads = async (business: BusinessId) => headReads({ pool: execPool, entity: await entityOf(business), head: async (b) => (read.push(b), "a".repeat(40)), readCi: async () => null })();
	const none = { read: [], unread: [] };
	// A refused create claims nothing, so its venture has no project to read.
	const wrong = w.action({ project: "another-project" });
	const x = await w.approved(wrong);
	assert.equal((await w.create(x.signed, wrong)).ok, false);
	assert.deepEqual([await heads(w.business), read], [none, []]);
	// A create that claimed its capability and then failed made no venture project to read either.
	const f = await world();
	let answered = 0;
	f.fake.reachable = () => answered++ < 1;
	const fa = f.action();
	const fx = await f.approved(fa);
	// Its receipt records no effect, as a run cut off after its claim records it (L49).
	assert.deepEqual(await f.create(fx.signed, fa), { ok: false, reason: "failed", detail: "gitlab: the VM does not answer" });
	assert.equal(await f.claimed(fx.capability), true);
	assert.deepEqual([await heads(f.business), read], [none, []]);
	// control never moves the request past ready here: the executor's own effect_confirmed record is what it reads.
	const a = w.action();
	const { request, signed } = await w.approved(a);
	assert.ok((await w.create(signed, a)).ok);
	assert.equal((await s.admin.query("select state from action_request where id = $1", [request])).rows[0].state, "ready");
	assert.deepEqual([await heads(w.business), read], [{ read: [{ business: w.business, commit: "a".repeat(40) }], unread: [] }, [w.business]]);
});

const receipts = async (request: string) => (await s.admin.query("select result from receipt where action_request = $1 order by recorded_at, id", [request])).rows.map((r) => r.result as Record<string, unknown>);
const operations = (ev: { type: string; payload: Record<string, unknown> }[]) => ev.filter((e) => e.type === "provider.called").map((e) => e.payload.operation);

test("L49: a create cut off by GitLab's 503 on its runner after its project was made ends failed with its receipt, and a second approved request converges on that project with one runner", async () => {
	const w = await world();
	const a = w.action();
	const first = await w.approved(a);
	w.outage.set("POST /api/v4/user/runners", 1);
	assert.deepEqual(await w.create(first.signed, a), { ok: false, reason: "failed", detail: "gitlab: 503 503 Service Unavailable" });
	const [project] = [...w.fake.projects.values()];
	assert.deepEqual([w.fake.projects.size, w.fake.runners.length, w.kept.length], [1, 0, 0]);
	// The request ends with an outcome: a receipt naming what the run left, and action.executed, which control's tick
	// applies (L46).
	const ev = await w.rows(first.request);
	assert.deepEqual(operations(ev), ["projects.create", "runners.create"]);
	assert.deepEqual([ev.at(-1)?.type, ev.at(-1)?.payload.trigger], ["action.executed", "no_effect_confirmed"]);
	assert.deepEqual(
		(await receipts(first.request)).map((r) => [r.trigger, r.answer, r.status, r.left]),
		[["no_effect_confirmed", "refused", 503, { project: project?.id, runner: null }]],
	);
	// G-70: a replay of the same capability is still refused at its claim and sends nothing.
	const sent = w.fake.received.length;
	assert.deepEqual(await w.create(first.signed, a), { ok: false, reason: "already_claimed" });
	assert.equal(w.fake.received.length, sent);
	// Under a new approval the run reads the project first, reuses it, makes the runner the keeper lacks, and installs CI.
	const second = await w.approved(a);
	const made = await w.create(second.signed, a);
	assert.deepEqual(made, { ok: true, project: project?.id, runner: w.fake.runners[0]?.id });
	assert.deepEqual([w.fake.projects.size, w.fake.runners.map((r) => [r.projects, r.locked]), w.kept], [1, [[[project?.id], true]], [[w.business, w.fake.runners[0]?.token]]]);
	assert.equal(project?.branches.get("main")?.[".gitlab-ci.yml"], TEMPLATE);
	assert.equal(project?.variables?.get("OFFICE_LICENSE_EXCEPTIONS"), JSON.stringify(["is-odd@3.0.1", "left-pad@1.3.0"]));
	assert.equal(project?.variables?.get("OFFICE_LICENSES_ALLOWED"), ALLOWED.join(","));
	const ev2 = await w.rows(second.request);
	assert.deepEqual(operations(ev2).slice(0, 3), ["projects.get", "runners.list", "runners.create"]);
	assert.ok(!operations(ev2).includes("projects.create"), "no second project is asked for");
	assert.deepEqual([ev2[0]?.payload.capability, ev2.at(-1)?.type, ev2.at(-1)?.payload.trigger], [second.signed.payload.capability, "action.executed", "effect_confirmed"]);
	assert.deepEqual((await receipts(second.request)).map((r) => [r.project, r.runner, r.reused]), [[project?.id, w.fake.runners[0]?.id, true]]);
});

test("L49: a create cut off after its runner's token was kept makes no second runner under a new approval, and updates the CI it had installed", async () => {
	const w = await world();
	const a = w.action();
	const first = await w.approved(a);
	// GitLab refuses the CI's license variable once, after the project, the runner and the template.
	w.outage.set(`POST /api/v4/projects/${encodeURIComponent(`ventures/${w.business.toLowerCase()}`)}/variables`, 1);
	assert.equal((await w.create(first.signed, a)).ok, false);
	const [project] = [...w.fake.projects.values()];
	assert.deepEqual((await receipts(first.request)).map((r) => [r.trigger, r.left]), [["no_effect_confirmed", { project: project?.id, runner: w.fake.runners[0]?.id }]]);
	const second = await w.approved(a);
	assert.deepEqual(await w.create(second.signed, a), { ok: true, project: project?.id, runner: null });
	assert.deepEqual([w.fake.projects.size, w.fake.runners.length, w.kept.length], [1, 1, 1]);
	assert.ok(!operations(await w.rows(second.request)).includes("runners.create"), "the keeper's token stands for the runner");
	assert.equal(project?.branches.get("main")?.[".gitlab-ci.yml"], TEMPLATE);
	assert.equal(project?.variables?.get("OFFICE_LICENSE_EXCEPTIONS"), JSON.stringify(["is-odd@3.0.1", "left-pad@1.3.0"]));
	assert.equal(project?.variables?.get("OFFICE_LICENSES_ALLOWED"), ALLOWED.join(","));
});

test("L49: a project at the business's path that no earlier request asked GitLab for is never reused: the create is refused, and the request ends failed", async () => {
	// Another venture's project was made through its own request, which names no project of this business.
	const other = await world();
	const oa = other.action();
	assert.ok((await other.create((await other.approved(oa)).signed, oa)).ok);
	// And another venture's run claimed its capability and was cut off by a crash before its receipt.
	const crashed = await other.approved(oa);
	await s.admin.query("update capability set claimed_at = now() where id = $1", [crashed.capability]);
	const w = await world();
	const a = w.action();
	// Someone made the path outside the office: no request of the business has a projects.create row.
	const path = w.business.toLowerCase();
	await w.fake.api(TOKEN, "POST", "/api/v4/projects", {}, { name: path, path, namespace_id: w.fake.group.id, visibility: "private" });
	const { request, signed } = await w.approved(a);
	const out = await w.create(signed, a);
	assert.deepEqual([out.ok, !out.ok && out.reason], [false, "failed"]);
	assert.deepEqual(operations(await w.rows(request)), ["projects.create"]);
	assert.deepEqual((await receipts(request)).map((r) => [r.trigger, r.status, r.left]), [["no_effect_confirmed", 400, { project: null, runner: null }]]);
	assert.deepEqual([w.fake.projects.size, w.fake.runners.length, w.kept.length], [1, 0, 0]);
});

test("L56: a create that GitLab refused as taken by a project made outside the office leaves no claim on it: a second approval asks for the project again, is refused, and never reuses the outside project", async () => {
	const w = await world();
	const a = w.action();
	const path = w.business.toLowerCase();
	await w.fake.api(TOKEN, "POST", "/api/v4/projects", {}, { name: path, path, namespace_id: w.fake.group.id, visibility: "private" });
	const first = await w.approved(a);
	assert.deepEqual([(await w.create(first.signed, a)).ok, await w.claimed(first.capability)], [false, true]);
	// The first request claimed its capability and its receipt names no project, so nothing the office made is at the path.
	const second = await w.approved(a);
	const out = await w.create(second.signed, a);
	assert.deepEqual([out.ok, !out.ok && out.reason], [false, "failed"]);
	assert.deepEqual(operations(await w.rows(second.request)), ["projects.create"]);
	assert.deepEqual((await receipts(second.request)).map((r) => [r.trigger, r.status, r.left]), [["no_effect_confirmed", 400, { project: null, runner: null }]]);
	assert.deepEqual([w.fake.projects.size, w.fake.runners.length, w.kept.length], [1, 0, 0]);
});

test("L56: a project at the path that is not the one an earlier receipt names, made outside the office after the office's was deleted, is never reused", async () => {
	const w = await world();
	const a = w.action();
	const first = await w.approved(a);
	w.outage.set("POST /api/v4/user/runners", 1);
	assert.equal((await w.create(first.signed, a)).ok, false);
	const [made] = [...w.fake.projects.values()];
	assert.deepEqual((await receipts(first.request)).map((r) => (r.left as { project: number }).project), [made?.id]);
	w.fake.projects.delete(made?.id ?? 0);
	const path = w.business.toLowerCase();
	await w.fake.api(TOKEN, "POST", "/api/v4/projects", {}, { name: path, path, namespace_id: w.fake.group.id, visibility: "private" });
	const second = await w.approved(a);
	const out = await w.create(second.signed, a);
	assert.deepEqual([out.ok, !out.ok && out.reason], [false, "failed"]);
	assert.deepEqual(operations(await w.rows(second.request)), ["projects.get", "projects.create"]);
	assert.deepEqual([w.fake.projects.size, w.fake.runners.length, w.kept.length], [1, 0, 0]);
});

test("L56: a second approval updates each CI license input in place and never deletes one, so no pipeline finds it missing", async () => {
	const w = await world();
	const first = w.action();
	assert.ok((await w.create((await w.approved(first)).signed, first)).ok);
	const [project] = [...w.fake.projects.values()];
	// The GM approves again with a decided exception fewer, as a later compliance case leaves it.
	const a = w.action({ exceptions: ["left-pad@1.3.0"] });
	const second = await w.approved(a);
	assert.deepEqual(await w.create(second.signed, a), { ok: true, project: project?.id, runner: null });
	const ops = operations(await w.rows(second.request));
	assert.deepEqual([ops.filter((o) => o === "variables.update").length, ops.includes("variables.delete")], [2, false]);
	assert.equal(project?.variables?.get("OFFICE_LICENSE_EXCEPTIONS"), JSON.stringify(["left-pad@1.3.0"]));
	assert.equal(project?.variables?.get("OFFICE_LICENSES_ALLOWED"), ALLOWED.join(","));
});

test("L56: a project an earlier run of the business made, but whose receipt is missing, is reused under a new approval", async () => {
	const w = await world();
	const a = w.action();
	// A run that claimed its capability and made the project, then stopped before any receipt, as a crashed executor does.
	const first = await w.approved(a);
	await s.admin.query("update capability set claimed_at = now() where id = $1", [first.capability]);
	const path = w.business.toLowerCase();
	await w.fake.api(TOKEN, "POST", "/api/v4/projects", {}, { name: path, path, namespace_id: w.fake.group.id, visibility: "private" });
	const [project] = [...w.fake.projects.values()];
	const second = await w.approved(a);
	assert.deepEqual(await w.create(second.signed, a), { ok: true, project: project?.id, runner: w.fake.runners[0]?.id });
	assert.deepEqual(operations(await w.rows(second.request)).slice(0, 3), ["projects.get", "runners.list", "runners.create"]);
	assert.equal(w.fake.projects.size, 1);
});

test("L56: a runner a crashed run registered before its keeper stored the token is deleted before the new one, and a runner the office did not make is left alone", async () => {
	const w = await world();
	const a = w.action();
	// A run that claimed its capability, made the project and registered its runner, then stopped before the keeper
	// stored the token, as a crashed executor does.
	const first = await w.approved(a);
	await s.admin.query("update capability set claimed_at = now() where id = $1", [first.capability]);
	const path = w.business.toLowerCase();
	const project = (await w.fake.api(TOKEN, "POST", "/api/v4/projects", {}, { name: path, path, namespace_id: w.fake.group.id, visibility: "private" })) as { id: number };
	const runner = async (description: string) => (await w.fake.api(TOKEN, "POST", "/api/v4/user/runners", {}, { runner_type: "project_type", project_id: project.id, description, locked: true, run_untagged: true })) as { id: number };
	const orphan = await runner(runnerJob(w.business));
	const outside = await runner("the owner's own runner");
	const second = await w.approved(a);
	const made = await w.create(second.signed, a);
	const fresh = w.fake.runners.find((r) => r.id !== outside.id);
	assert.deepEqual(made, { ok: true, project: project.id, runner: fresh?.id });
	assert.notEqual(fresh?.id, orphan.id, "the orphan is gone, and the runner is a new one");
	assert.deepEqual(new Set(w.fake.runners.map((r) => r.id)), new Set([outside.id, fresh?.id]));
	assert.deepEqual(w.kept, [[w.business, fresh?.token]]);
	assert.deepEqual(operations(await w.rows(second.request)).slice(0, 4), ["projects.get", "runners.list", "runners.delete", "runners.create"]);
});

test("L147: the executor removes the office's runner from a closing venture's project and archives it once the teardown reached it, once, and its minute then leaves the project alone", async () => {
	const w = await world();
	const a = w.action();
	const { signed } = await w.approved(a);
	const made = await w.create(signed, a);
	assert.ok(made.ok);
	const outside = (await w.fake.api(TOKEN, "POST", "/api/v4/user/runners", {}, { runner_type: "project_type", project_id: made.project, description: "the owner's own runner", locked: true, run_untagged: true })) as { id: number };
	const project = w.fake.projects.get(made.project)!;
	const read: string[] = [];
	const heads = () => headReads({ pool: execPool, entity: w.entity, head: async (b) => (read.push(b), "a".repeat(40)), readCi: async () => null })();
	const sent = w.fake.received.length;
	// No word of control's is enough: the database says whether the teardown reached the repository.
	for (const [state, teardown, o] of [["operating", "started", {}], ["winding_down", "none", {}], ["winding_down", "waiting", {}], ["winding_down", "done", {}], ["winding_down", "started", { creates: "setting" }], ["winding_down", "started", { kind: "owner_exception" }]] as const) {
		await w.step(state, teardown, o);
		await assert.rejects(w.archive(w.business), /is not due to be archived/, `${state} ${teardown} ${JSON.stringify(o)}`);
	}
	assert.equal(w.fake.received.length, sent, "GitLab is asked nothing");
	// GitLab fails after the runner went: nothing is recorded, and the next minute finishes it.
	await w.step("commercially_closed", "started");
	w.outage.set(`POST /api/v4/projects/${encodeURIComponent(`ventures/${w.business.toLowerCase()}`)}/archive`, 1);
	await assert.rejects(w.archive(w.business), /503/);
	assert.deepEqual([w.fake.runners.map((r) => r.id), project.archived, await w.archived()], [[outside.id], false, []], "a runner the office did not make stays");
	assert.deepEqual((await heads()).read.length, 1);
	await w.archive(w.business);
	assert.deepEqual([project.archived, await w.archived()], [true, [{ project: made.project, runners: [] }]]);
	await assert.rejects(w.archive(w.business), /is not due to be archived/, "once");
	read.length = 0;
	assert.deepEqual([await heads(), read], [{ read: [], unread: [] }, []], "an archived project's main branch is not read again");
});

test("L147: a venture the office made no project for has none to archive, and one whose project GitLab no longer finds is named, not recorded", async () => {
	const none = await world();
	await none.step("financially_closed", "started");
	await none.archive(none.business);
	assert.deepEqual(await none.archived(), [{ project: null, runners: [] }]);
	const w = await world();
	const a = w.action();
	const made = await w.create((await w.approved(a)).signed, a);
	assert.ok(made.ok);
	w.fake.projects.delete(made.project);
	await w.step("winding_down", "started");
	await assert.rejects(w.archive(w.business), /finds no project at the path of the one the office made/);
	// A run cut off after its claim may have made one too.
	const cut = await world();
	const x = await cut.approved(cut.action());
	await s.admin.query("update capability set claimed_at = now() where id = $1", [x.capability]);
	await cut.step("winding_down", "started");
	await assert.rejects(cut.archive(cut.business), /finds no project at the path/);
	assert.deepEqual([await w.archived(), await cut.archived()], [[], []]);
	// The office's runner goes with the project it served.
	const v = await world();
	const b = v.action();
	const m = await v.create((await v.approved(b)).signed, b);
	assert.ok(m.ok);
	await v.step("winding_down", "started");
	await v.archive(v.business);
	assert.deepEqual([v.fake.runners.length, await v.archived()], [0, [{ project: m.project, runners: [m.runner] }]]);
});
