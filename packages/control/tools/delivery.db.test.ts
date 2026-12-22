// PR-17's two tool paths, against Postgres: QA's release check of a preview revision, signed with `decide`, reaches
// releases.checkPreview for the run's own venture, and the GM's launch provisioning plan, filed with `submit`, reaches
// provisioning.accept as the run's role. Both are fakes here but for G-70's test of a release check, which runs the real
// checkPreview: delivery.db.test.ts and the provisioning suite test what each does with the call. Each run creates its
// own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/tools/delivery.db.test.ts
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { releases } from "../delivery/release.ts";
import { close, failingCommit, poolAs, type Scratch, scratch, vectors } from "../treasury/fixture.ts";
import { type DeliveryTools, toolServer, Unrecorded } from "./server.ts";
import { SUBMIT_KINDS, TOOL_NAMES, TOOLS } from "./tools.ts";

const now = () => new Date().toISOString() as Instant;
const TITLES: RoleTitle[] = ["ceo", "gm", "qa"];
const REVISION = "pilot-web--0123456789ab";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

let s: Scratch;
let entity: LegalEntityId;
let business: BusinessId;
const role = {} as Record<RoleTitle, RoleId>;
const runs = {} as Record<RoleTitle, { run: string; key: string }>;
const checks: Parameters<DeliveryTools["checkPreview"]>[0][] = [];
const plans: { by: RoleId; plan: unknown }[] = [];
const steps: unknown[] = [];
let checkAnswer: Awaited<ReturnType<DeliveryTools["checkPreview"]>> = { ok: true, preview_check: "pchk_fixture", tickets: ["tkt_fixture"] };
let server: ReturnType<typeof toolServer>;
before(async () => {
	s = await scratch("tooldelivery");
	entity = newId("legal_entity") as LegalEntityId;
	business = newId("business") as BusinessId;
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), entity, vectors.policy]);
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture')", [business, entity]);
	const tty = newId("task_type");
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	for (const t of TITLES) {
		role[t] = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, $2, $3)", [role[t], t === "ceo" ? null : business, t]);
		const [task, run, key] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex")];
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, t === "ceo" ? null : business, tty, role[t]]);
		await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, task, role[t], entity, createHash("sha256").update(key).digest("hex"), TOOL_NAMES]);
		runs[t] = { run, key };
	}
	server = toolServer({
		pool: s.control,
		authority: null,
		now,
		delivery: { checkPreview: async (x) => (checks.push(x), checkAnswer) },
		provisioning: {
			accept: async (r) => (plans.push({ by: r.by, plan: r.plan }), r.plan === "bad" ? { ok: false, reason: "plan_rejected", problems: [{ step: "s1", code: "no_teardown" }] } : { ok: true, value: { plan: "prov_fixture" as never, committed_cents: 1200, owner_minutes: 30 } }),
			configured: async (r) => (steps.push(r), r.step === "mail" && !r.sender ? { ok: false, reason: "sender_required" } : { ok: true, value: null }),
		},
	});
});
after(async () => {
	await s.drop();
});

const call = (t: RoleTitle, tool: string, input: unknown) => server.call({ ...runs[t], tool, input });
const answers = async (t: RoleTitle) => (await s.admin.query("select payload->>'allowed' as allowed, payload->>'reason' as reason from event where type = 'agent.tool_called' and payload->>'run' = $1 order by seq", [runs[t].run])).rows.map((r) => `${r.allowed}${r.reason ? ` ${r.reason}` : ""}`);

test("PR-17: QA's release check with decide reaches checkPreview for its own venture; an entity-wide role or a bad decision reaches nothing", async () => {
	const findings = [{ rule: "low-contrast", where: "/signup", summary: "grey on grey", severity: "S2" }];
	assert.deepEqual(await call("qa", "decide", { request: REVISION, decision: { outcome: "fail", commit: COMMIT, findings } }), { ok: true, result: { preview_check: "pchk_fixture", tickets: ["tkt_fixture"] } });
	assert.equal(checks.length, 1);
	const { at, ...sent } = checks[0] ?? assert.fail("no check reached checkPreview");
	assert.ok(at);
	assert.deepEqual(sent, { entity, business, commit: COMMIT, revision: REVISION, by: role.qa, passed: false, findings });
	checkAnswer = { ok: false, reason: "not_previewed", message: "no preview" };
	assert.deepEqual(await call("qa", "decide", { request: REVISION, decision: { outcome: "pass", commit: COMMIT } }), { ok: false, refused: "not_previewed", message: "control refused the check: no preview" });
	assert.equal(checks[1]?.passed, true);
	assert.deepEqual(checks[1]?.findings, []);
	assert.equal((await call("ceo", "decide", { request: REVISION, decision: { outcome: "pass", commit: COMMIT } }) as { refused?: string }).refused, "not_venture_role");
	const bad = [{ outcome: "approved", commit: COMMIT }, { outcome: "pass" }, { outcome: "pass", commit: COMMIT, findings: "none" }, { outcome: "pass", commit: COMMIT, revision: REVISION }, "pass"];
	for (const decision of bad) assert.equal((await call("qa", "decide", { request: REVISION, decision }) as { refused?: string }).refused, "bad_input", JSON.stringify(decision));
	assert.equal(checks.length, 2);
	// checkPreview runs after the call's row, so its refusal is the answer of an allowed call.
	assert.deepEqual(await answers("qa"), ["true", "true", ...bad.map(() => "false bad_input")]);
});

test("PR-17: the GM's provisioning plan with submit reaches accept as the run's role, and a refused plan names its problems", async () => {
	assert.deepEqual(await call("gm", "submit", { record: { kind: "provisioning.plan", plan: { steps: [] } } }), { ok: true, result: { plan: "prov_fixture", committed_cents: 1200, owner_minutes: 30 } });
	assert.deepEqual(plans, [{ by: role.gm, plan: { business, steps: [] } }], "control names the GM's own venture (L152)");
	assert.deepEqual(await call("gm", "submit", { record: { kind: "provisioning.plan", plan: "bad" } }), { ok: false, refused: "plan_rejected", message: "control refused the plan: s1: no_teardown" });
	assert.deepEqual(await answers("gm"), ["true", "true"]);
});

// B2 (docs/spec/08-connectors.md#microsoft-365-mail): the GM reports a configure step done with submit, and the sending
// step names the business's sender. provisioning.configured checks both as the run's role.
test("B2: the GM's configure step report with submit reaches configured as the run's role with its sender, and control's refusal is the call's answer", async () => {
	const sender = { email: "hello@pilot.example.com", name: "Pilot" };
	assert.deepEqual(await call("gm", "submit", { record: { kind: "provisioning.configured", plan: "prov_a", step: "mail", sender } }), { ok: true, result: { plan: "prov_a", step: "mail", configured: true } });
	assert.deepEqual(await call("gm", "submit", { record: { kind: "provisioning.configured", plan: "prov_a", step: "mail" } }), { ok: false, refused: "sender_required", message: "control refused the step: sender_required" });
	assert.deepEqual(await call("gm", "submit", { record: { kind: "provisioning.configured", plan: "prov_a", step: "repo" } }), { ok: true, result: { plan: "prov_a", step: "repo", configured: true } });
	const strip = (r: unknown) => {
		const { at, ...rest } = r as { at: string };
		assert.ok(at);
		return rest;
	};
	assert.deepEqual(steps.map(strip), [
		{ plan: "prov_a", step: "mail", by: role.gm, sender },
		{ plan: "prov_a", step: "mail", by: role.gm },
		{ plan: "prov_a", step: "repo", by: role.gm },
	]);
	for (const bad of [{ plan: "prov_a" }, { plan: "prov_a", step: "mail", sender: "hello@pilot.example.com" }, { plan: "prov_a", step: "mail", sender: { email: "hello@pilot.example.com" } }, { plan: "prov_a", step: "mail", to: "x" }])
		assert.equal((await call("gm", "submit", { record: { kind: "provisioning.configured", ...bad } }) as { refused?: string }).refused, "bad_input");
	assert.equal(steps.length, 3, "a malformed report reaches nothing");
});

test("G-70: QA's release check lands in the call's transaction, after its agent.tool_called row, or not at all", async () => {
	// The executor's green CI read of a commit and its preview on the app's revision, as the executor records them.
	const commit = "fedcba9876543210fedcba9876543210fedcba98";
	const revision = `pilot-web--${commit.slice(0, 12)}`;
	const executor = poolAs(s, "office_executor", 1);
	await executor.query("insert into ci_result (business, commit_sha, pipeline, status, green, jobs, read_at) values ($1, $2, 1, 'success', true, '[]', now())", [business, commit]);
	await executor.query("select append_event($1, 'release.previewed', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4)", [newId("event"), entity, business, { app: "pilot-web", commit, revision }]);
	await close(executor);
	const real = (pool: typeof s.control) => releases({ pool, delivery: { fileIn: async () => assert.fail("a check with no findings files no ticket") }, checks: [], rollback: async () => assert.fail("a release check rolls nothing back") });
	const checked = async () => (await s.admin.query("select (select count(*)::int from preview_check where commit_sha = $1) + (select count(*)::int from event where type = 'release.checked' and payload ->> 'commit' = $1) as n", [commit])).rows[0].n;
	const input = { request: revision, decision: { outcome: "pass", commit, findings: [] } };
	// The check runs and then the call's transaction fails to commit: neither the check nor its event is left.
	const calls = (await answers("qa")).length;
	await assert.rejects(toolServer({ pool: failingCommit(s.control), authority: null, now, delivery: real(s.control) }).call({ ...runs.qa, tool: "decide", input }), Unrecorded);
	assert.equal(await checked(), 0, "a release check committed without its call");
	assert.equal((await answers("qa")).length, calls);
	// The same check commits with its call, so the path above was live.
	const r = await toolServer({ pool: s.control, authority: null, now, delivery: real(s.control) }).call({ ...runs.qa, tool: "decide", input });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(await checked(), 2);
});

test("PR-17: submit's MCP description names every record kind control's submit takes, and control takes no kind it does not name", async () => {
	// Without provisioning or limits behind it, a kind control takes is refused for what it lacks, never as unknown_kind.
	const bare = toolServer({ pool: s.control, authority: null, now });
	for (const kind of SUBMIT_KINDS) {
		assert.ok(TOOLS.submit.description.includes(`kind ${kind},`), `the description does not name ${kind}`);
		const r = await bare.call({ ...runs.gm, tool: "submit", input: { record: { kind } } });
		assert.notEqual((r as { refused?: string }).refused, "unknown_kind", `control does not take ${kind}`);
	}
	const named = [...TOOLS.submit.description.matchAll(/\bkind ([a-z_.]+),/g)].map((m) => m[1]);
	assert.deepEqual(named, [...SUBMIT_KINDS], "the description names a kind control does not take");
	for (const kind of ["provisioning.planned", "owner_capital.proposal", "task", undefined]) {
		const r = await bare.call({ ...runs.ceo, tool: "submit", input: { record: { kind, field: "downside_limit_cents", value: null, reason: "x" } } });
		assert.equal((r as { refused?: string }).refused, "unknown_kind", `control takes ${String(kind)}`);
	}
});
