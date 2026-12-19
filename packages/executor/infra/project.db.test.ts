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
import { gitlab } from "../../connectors/gitlab/gitlab.ts";
import { TEMPLATE } from "../deploy/ci.ts";
import { projectMaker } from "./project.ts";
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
	const create = projectMaker({
		pool: execPool,
		entity,
		controlKey: signing.publicKey,
		now: Date.now,
		namespace: fake.group.id,
		gitlab: (record, action) => direct(adapter.parsed, fake, { credential: () => TOKEN, stopped: () => false, check: (r) => adapter.check?.(r, action), record }),
		allowed: ALLOWED,
		keep: keep ? async (b, t) => void kept.push([b, t]) : null,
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
	return { business, fake, kept, create, action, approved, rows, claimed };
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
	await assert.rejects(f.create(fx.signed, fa), /does not answer/);
	assert.equal(await f.claimed(fx.capability), true);
	assert.deepEqual([await heads(f.business), read], [none, []]);
	// Nor did one whose receipt records no effect, as a run refused after its claim records it.
	await s.admin.query("insert into receipt (id, action_request, capability, result) values ($1, $2, $3, $4)", [newId("receipt"), fx.request, fx.capability, { operation: "projects.create", answer: "refused", effect: null, trigger: "no_effect_confirmed" }]);
	assert.deepEqual([await heads(f.business), read], [none, []]);
	// control never moves the request past ready here: the executor's own effect_confirmed record is what it reads.
	const a = w.action();
	const { request, signed } = await w.approved(a);
	assert.ok((await w.create(signed, a)).ok);
	assert.equal((await s.admin.query("select state from action_request where id = $1", [request])).rows[0].state, "ready");
	assert.deepEqual([await heads(w.business), read], [{ read: [{ business: w.business, commit: "a".repeat(40) }], unread: [] }, [w.business]]);
});
