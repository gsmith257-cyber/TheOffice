// Build plan PR-17: a new venture's deploy path in the running executor, against Postgres, the fake GitLab and the
// fake Container Apps. The executor's internal port previews a CI-green commit on the venture's own app, reads a fix and
// sets the license exceptions control names on its minute, and runs an approved deploy.release capability; each answers
// only for the venture's own app and its live Container Apps connector.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/executor/deploy/pilot.db.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { calls, projectPath } from "../../connectors/gitlab/gitlab.ts";
import { OWNER_DECISION_IDS } from "../../core/authority/owner-decisions.ts";
import { revisionOf } from "../../core/authority/release.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { authority } from "../../control/authority/authority.ts";
import { gitlabWork } from "../../control/delivery/gitlab-work.ts";
import { TOOL_NAMES } from "../../control/tools/tools.ts";
import { type Scratch, scratch, world as treasuryWorld, vectors } from "../../control/treasury/fixture.ts";
import { after, before, test } from "../../db/db-test.ts";
import { ARM_TOKEN, AUTOMATION, GITLAB_BOOT_MS, jobOf, registerRunner, world } from "../infra/world.ts";
import { runnerJob } from "../../core/infra/runner-job.ts";
import { CONTROL_KEY, executorPorts, GITLAB_AUTOMATION, INTERNAL_KEY, type MainClock, PAYER_KEY, startExecutor, UNSUBSCRIBE_KEY } from "../main.ts";
import type { Request } from "../connector.ts";
import { PROCESS_SCOPE } from "../vault.ts";
import { installCi } from "./ci.ts";
import { VENTURE_TAG } from "./deploy.ts";
import { ciImage, FakeContainerApps, FakeRegistry } from "./fake.ts";

const signing = generateKeyPairSync("ed25519");
const OPEN_SOURCE_ALLOWED: string[] = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).provisioning.open_source_allowed;
const GITLAB_VM = "/subscriptions/00000000-0000-4000-8000-00000000000a/resourceGroups/rg-office-tools/providers/Microsoft.Compute/virtualMachines/vm-gitlab";
const INTERNAL = "internal-key-pilot-a";
const APPS = "00000000-0000-4000-8000-000000000001/rg-ventures";
const REGISTRY = "officeventures";
const PULL = "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/rg-ventures/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-ventures-pull";
// The executor's settings for the ventures' apps and the images it builds for them, and the company GitLab's VM.
const VENTURES = { VENTURE_APPS: APPS, VENTURE_REGISTRY: `${APPS}/${REGISTRY}`, VENTURE_PULL_IDENTITY: PULL, GITLAB_VM, GITLAB_LOCATION: "eastus" };

let s: Scratch;
let execUrl: string;
before(async () => {
	s = await scratch("pilot");
	const u = new URL(s.url);
	u.username = "office_executor";
	execUrl = u.toString();
});
after(async () => {
	await s.drop();
});

// A clock that never fires its timers, so each test is decided by the calls it makes.
const quiet = (now: () => number): MainClock => ({ now, sleep: async () => {}, every: () => () => {} });

// The executor's file vault: its own keys, control's capability key and the company GitLab's automation token.
function vaultFile(): string {
	const own = (ref: string, secret: string) => ({ connector: PROCESS_SCOPE, ref, environment: "development", secret });
	const path = join(mkdtempSync(join(tmpdir(), "pilot-vault-")), "vault.json");
	writeFileSync(path, JSON.stringify([own(INTERNAL_KEY, INTERNAL), own(CONTROL_KEY, signing.publicKey.export({ type: "spki", format: "pem" }).toString()), own(UNSUBSCRIBE_KEY, "unsubscribe-key-a"), own(PAYER_KEY, "payer-key-a"), own(GITLAB_AUTOMATION, AUTOMATION)]));
	return path;
}

// A venture with its business row, its project on the internal GitLab with its runner, its app on Container Apps in
// multiple revision mode serving a base revision, and, unless `connector` is false, its live Container Apps connector.
// `change` pushes files on a merge request and runs its pipeline to its end through the venture's runner job.
export async function ventureWorld(entity: LegalEntityId, o: { connector?: boolean; state?: string } = {}) {
	const w = world({ vm: "running" });
	w.clock.advance(Math.max(0, Date.now() - w.clock.now()) + GITLAB_BOOT_MS);
	const business = w.newVenture() as BusinessId;
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Pilot Venture', $3)", [business, entity, o.state ?? "incubating"]);
	const connector = newId("connector");
	if (o.connector !== false) await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'azure-containerapps', 'live')", [connector, business]);
	const tokens = new Map<string, string>();
	await w.tool.use("setup-a", async () => {
		await w.glSend(calls.createProject(business, w.gl.group.id));
		const r = await registerRunner(w.glSend, business, `runner-${runnerJob(business)}`);
		tokens.set(runnerJob(business), r.token);
		w.ventures.push({ business, project: r.project, job: jobOf(runnerJob(business)) });
	});
	w.azure.onExecution = ciImage(w.gl, tokens);
	const path = projectPath(business);
	const token = ((await w.glSend(calls.sandboxToken(business, "sandbox-dev-a", new Date(w.clock.now() + 4 * 86_400_000).toISOString().slice(0, 10)))) as { token: string }).token;
	let n = 0;
	const change = async (files: Record<string, string>): Promise<string> => {
		const branch = `change-${++n}`;
		w.gl.push(token, path, branch, { ...w.gl.clone(token, path).get("main"), ...files });
		await w.gl.api(token, "POST", `/api/v4/projects/${encodeURIComponent(path)}/merge_requests`, {}, { source_branch: branch, target_branch: "main", title: `Change ${n}` });
		for (let i = 0; i < 10 && w.gl.jobs.some((j) => j.status === "pending" || j.status === "running"); i++) {
			await w.tool.use("ci-a", () => w.ci.dispatch());
			await new Promise((r) => setImmediate(r));
		}
		return w.gl.pipelines.at(-1)!.sha!;
	};
	const app = "pilot-web";
	const apps = new FakeContainerApps(ARM_TOKEN, w.clock.now);
	apps.addApp(app, "registry.office.internal/pilot:base", "base", { [VENTURE_TAG]: business });
	// The managed identity's token for Resource Manager, which the fake Container Apps takes.
	const identity: typeof fetch = async () => new Response(JSON.stringify({ access_token: ARM_TOKEN, expires_on: String(Math.floor(w.clock.now() / 1000) + 3600) }), { status: 200, headers: { "content-type": "application/json" } });
	// CI on its project, as gitlab.create_project leaves it.
	const ci = () => w.tool.use("setup-ci", () => installCi(w.glSend, business, OPEN_SOURCE_ALLOWED, []));
	const registry = new FakeRegistry({ token: ARM_TOKEN, now: w.clock.now, sites: apps.sites, name: REGISTRY });
	// One Resource Manager: builds go to the fake registry, the VM and the runner jobs to the fake Azure, and the rest to
	// the fake Container Apps.
	const arm = { send: (r: Request) => (/Microsoft\.ContainerRegistry/.test(r.path) ? registry : /Microsoft\.Compute|\/jobs\//.test(r.path) ? w.azure : apps).send(r) };
	const deps = { clock: quiet(w.clock.now), fetchFn: identity, blobs: registry.blobs, transports: { "gitlab.office.internal": w.gl, "gitlab.com": { send: async () => [{ tag_name: "v17.6.0", released_at: "2026-12-10T00:00:00.000Z" }] }, "management.azure.com": arm } };
	// Two of control's dispatch minutes, one build apart: the first starts the image of the venture's newest green commit,
	// and the second reads that it is built.
	const build = async (ports: ReturnType<typeof executorPorts>) => {
		await ports.versions();
		for (const ms of [0, registry.buildMs]) {
			w.clock.advance(ms);
			const out = await ports.dispatch({ fixes: [], merges: [], exceptions: [], archives: [], sandboxed: false });
			assert.deepEqual([out.running, (out as { unread?: unknown }).unread], [true, undefined]);
		}
	};
	return { w, business, connector, app, apps, registry, change, ci, build, identity, deps };
}

async function entityRow(): Promise<LegalEntityId> {
	const id = newId("legal_entity") as LegalEntityId;
	await s.admin.query("insert into entity values ($1, 'Pilot LLC')", [id]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), id, vectors.policy]);
	return id;
}

function withIdentity<T>(body: () => Promise<T>): Promise<T> {
	process.env.AZURE_CLIENT_ID = "00000000-0000-4000-8000-0000000000c1";
	process.env.IDENTITY_ENDPOINT = "http://identity.local/msi/token";
	return body().finally(() => {
		delete process.env.AZURE_CLIENT_ID;
		delete process.env.IDENTITY_ENDPOINT;
	});
}

// What a venture's repository holds for its image (18's images): package.json, whose main is the server, and a test.
const regression = { "package.json": JSON.stringify({ name: "pilot", main: "server.js" }), "server.js": "// serves index.html", "tests/home.json": JSON.stringify({ file: "index.html", contains: ["Pilot"] }) };

test("PR-17: the executor's port previews a CI-green commit on the venture's own app, each CI read recorded, and refuses a venture with no Container Apps connector", () =>
	withIdentity(async () => {
		const entity = await entityRow();
		const v = await ventureWorld(entity);
		// A venture of the entity with no live Container Apps connector.
		const bare = newId("business") as BusinessId;
		await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Pilot Bare')", [bare, entity]);
		await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'azure-containerapps', 'revoked')", [newId("connector"), bare]);
		const x = await startExecutor(
			{ OFFICE_ENV: "development", DATABASE_URL: execUrl, ENTITY: entity, VAULT: vaultFile(), HOST_PORT: 0, INTERNAL_PORT: 0, PUBLIC_BASE: "https://hooks.example.com", CONTROL_URL: "http://127.0.0.1:9", ...VENTURES },
			v.deps,
		);
		const ports = executorPorts(x.internal, async () => INTERNAL);
		try {
			await v.ci();
			const red = await v.change({ ...regression, "index.html": "<p>nothing</p>" });
			const green = await v.change({ ...regression, "index.html": "<p>Pilot</p>" });
			// A preview only of a green commit, on the venture's own app, with no traffic and the preview label.
			assert.deepEqual(await ports.preview({ business: v.business, app: v.app, commit: red }), { ok: false, reason: "ci_not_green" });
			assert.deepEqual(await ports.preview({ business: v.business, app: v.app, commit: green }), { ok: false, reason: "no_image", detail: `no image of ${green} is built` });
			await v.build(ports);
			assert.deepEqual(await ports.preview({ business: v.business, app: v.app, commit: green }), { ok: true, revision: revisionOf(v.app, green) });
			assert.deepEqual((await s.admin.query("select commit_sha, green from ci_result where business = $1 order by id", [v.business])).rows, [{ commit_sha: red, green: false }, { commit_sha: green, green: true }, { commit_sha: green, green: true }], "each CI read is recorded");
			// The preview runs the image the executor built from the commit's own files, by its digest.
			assert.equal(v.apps.serve(v.app, "preview")["index.html"], "<p>Pilot</p>");
			assert.match(v.apps.apps.get(v.app)!.revisions.at(-1)!.image, new RegExp(`^${REGISTRY}\\.azurecr\\.io/ventures/${v.business.toLowerCase()}@sha256:[0-9a-f]{64}$`));
			assert.equal(v.apps.live(v.app), `${v.app}--base`, "a preview takes no traffic");
			assert.equal(v.apps.apps.get(v.app)?.labels.get("preview"), revisionOf(v.app, green));
			const rows = (await s.admin.query("select type, payload from event where business = $1 and type in ('provider.called', 'release.previewed') order by seq", [v.business])).rows;
			assert.deepEqual(rows.map((r) => [r.type, r.payload.connector ?? null, r.payload.app]), [["provider.called", v.connector, v.app], ["provider.called", v.connector, v.app], ["release.previewed", null, v.app]]);
			// A venture with no live Container Apps connector gets no preview, and nothing is written to its app.
			const sent = v.apps.received.length;
			assert.equal(reasonOf(await ports.preview({ business: bare, app: v.app, commit: green })), "no_connector");
			assert.equal(v.apps.received.length, sent, "no call reached Container Apps");
			// A capability of a kind the executor's core runs goes to the core (L42), which refuses one control did not sign;
			// a deploy.release runs only for a request control stored.
			assert.deepEqual(await ports.execute({ payload: { kind: "refund" } as never, signature: "" }), { ok: false, reason: "bad_signature" });
			assert.deepEqual(await ports.execute({ payload: { kind: "deploy.release", request: "req_none" } as never, signature: "" }), { ok: false, reason: "unknown_capability" });
		} finally {
			await x.stop();
		}
	}));

test("L138: control's minute asks the executor whether a ticket's merge request reached the commit a release would ship, and sets the license exceptions its decided cases allow, and each is asked for once", () =>
	withIdentity(async () => {
		const entity = await entityRow();
		const v = await ventureWorld(entity);
		await v.ci();
		const b = v.business;
		const role = { gm: newId("role"), compliance: newId("role") };
		await s.admin.query("insert into role values ($1, $3, 'gm'), ($2, null, 'compliance')", [role.gm, role.compliance, b]);
		// Its project's executed request, as gitlab.create_project leaves it, with no exception.
		const [type, task, request] = [newId("task_type"), newId("task"), newId("action_request")];
		await s.admin.query("insert into task_type values ($1, $1, 'manual')", [type]);
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '30 days')", [task, b, type, role.gm]);
		await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'succeeded')", [request, task, role.gm, "0".repeat(64), { kind: "gitlab.create_project", entity, business: b, project: b.toLowerCase(), exceptions: [] }]);
		await s.admin.query("insert into capability (id, action_request, nonce, issued_at, expires_at, payload, signature) values ($1, $2, $1, now(), now() + interval '5 minutes', '{}', 'x')", [newId("capability"), request]);
		await s.admin.query("insert into receipt (id, action_request, capability, result, recorded_at) select $1, $2, id, '{\"trigger\": \"effect_confirmed\"}', now() from capability where action_request = $2", [newId("receipt"), request]);
		const ticket = async (state: string, pr: string) => {
			const id = newId("ticket");
			// Put at its state directly: delivery's own tests walk a ticket there, and this one is about what is read of it.
			const c = await s.admin.connect();
			await c.query("set session_replication_role = replica");
			await c.query("insert into ticket (id, business, owner_role, severity, summary, state, pull_request, claimed_by, due_at) values ($1, $2, $3, 'S2', 'the receipt mail names no price', $4, $5, $3, now() + interval '1 day')", [id, b, role.gm, state, pr]);
			await c.query("reset session_replication_role");
			c.release();
			return id;
		};
		const x = await startExecutor(
			{ OFFICE_ENV: "development", DATABASE_URL: execUrl, ENTITY: entity, VAULT: vaultFile(), HOST_PORT: 0, INTERNAL_PORT: 0, PUBLIC_BASE: "https://hooks.example.com", CONTROL_URL: "http://127.0.0.1:9", ...VENTURES },
			v.deps,
		);
		const ports = executorPorts(x.internal, async () => INTERNAL);
		const at = () => new Date(v.w.clock.now()).toISOString() as Instant;
		const minute = async () => {
			const work = await gitlabWork(s.control, entity, at());
			const out = await ports.dispatch(work);
			assert.deepEqual([out.running, (out as { unread?: unknown }).unread], [true, undefined]);
			return work;
		};
		try {
			const early = await v.change({ ...regression, "index.html": "<p>Pilot</p>" });
			await ports.preview({ business: b, app: v.app, commit: early });
			const fixed = await v.change({ ...regression, "index.html": "<p>Pilot, 29 dollars</p>" });
			const open = await ticket("in_review", "!2");
			await ticket("in_progress", "!1");
			// The version read finds the VM running, as the executor's own minute tick would.
			await ports.versions();
			// Not merged yet: the newest green commit is read once, and again after ten minutes.
			assert.deepEqual(await minute(), { fixes: [{ business: b, ticket: open, merge_request: 2, commit: early }], merges: [], exceptions: [], archives: [], sandboxed: false });
			assert.deepEqual((await minute()).fixes, [], "a read is not repeated within ten minutes");
			await v.w.gl.api(AUTOMATION, "PUT", `/api/v4/projects/${encodeURIComponent(projectPath(b))}/merge_requests/2/merge`, {}, {});
			await ports.preview({ business: b, app: v.app, commit: fixed });
			const next = await minute();
			assert.deepEqual(next.fixes, [{ business: b, ticket: open, merge_request: 2, commit: fixed }], "a new green commit is read at once");
			const rows = (await s.admin.query("select release_commit, fixed, merge_commit is not null as merged from fix_merge where ticket = $1 order by id", [open])).rows;
			assert.deepEqual(rows, [{ release_commit: early, fixed: false, merged: false }, { release_commit: fixed, fixed: true, merged: true }]);
			const red = await v.change({ ...regression, "index.html": "<p>nothing</p>" });
			assert.equal(reasonOf(await ports.preview({ business: b, app: v.app, commit: red })), "ci_not_green");
			assert.deepEqual((await minute()).fixes, [], "a found fix is final, the earlier commit's read is still fresh, and a red commit cannot be released");
			v.w.clock.advance(2 * 3_600_000);
			assert.deepEqual((await gitlabWork(s.control, entity, at())).fixes, [{ business: b, ticket: open, merge_request: 2, commit: early }], "once merged, the earlier green commits are read too");
			// A decided case that allows a dependency reaches the project's CI at the next minute, once, and a reopening takes it out.
			const say = (type: string, payload: Record<string, unknown>) => s.control.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5)", [newId("event"), type, entity, b, payload]);
			const project = [...v.w.gl.projects.values()].find((p) => p.path === projectPath(b).split("/").at(-1));
			const given = () => JSON.parse(project?.variables?.get("OFFICE_LICENSE_EXCEPTIONS") ?? "null");
			await say("case.opened", { case: "case_a", reason: "license_exception", dependency: "readline-gpl@2.0.0" });
			assert.deepEqual((await minute()).exceptions, [], "an open case allows nothing");
			await say("case.decided", { case: "case_a", outcome: "allow" });
			assert.deepEqual((await minute()).exceptions, [{ business: b, exceptions: ["readline-gpl@2.0.0"] }]);
			assert.deepEqual(given(), ["readline-gpl@2.0.0"]);
			assert.deepEqual((await minute()).exceptions, [], "what CI has is not set again");
			await say("case.reopened", { case: "case_a" });
			await minute();
			assert.deepEqual(given(), []);
			// L147: once the venture's teardown reaches its repository, the minute archives the project and asks nothing more
			// of it, though the ticket's reads are due again and a case allows a dependency.
			await say("case.decided", { case: "case_a", outcome: "allow" });
			const plan = newId("provisioning_plan");
			const c = await s.admin.connect();
			await c.query("set session_replication_role = replica");
			await c.query("update business set state = 'commercially_closed' where id = $1", [b]);
			await c.query("reset session_replication_role");
			c.release();
			await s.admin.query("insert into provisioning_plan (id, business, entity, label, body, state, accepted_at) values ($1, $2, $3, 'launch', $4, 'tearing_down', now())", [plan, b, entity, { steps: [{ id: "repo", creates: { kind: "repository" } }] }]);
			await s.admin.query("insert into provisioning_step (plan, step, kind, owner_role, state, teardown) values ($1, 'repo', 'configure', $2, 'done', 'started')", [plan, role.gm]);
			v.w.clock.advance(2 * 3_600_000);
			const last = await minute();
			assert.deepEqual([last.archives, last.exceptions.length, last.fixes.length], [[b], 1, 1]);
			assert.equal(project?.archived, true);
			assert.deepEqual((await s.admin.query("select actor, payload ->> 'project' as project from event where type = 'repository.archived' and business = $1", [b])).rows, [{ actor: "office_executor", project: String(project?.id) }]);
			v.w.clock.advance(2 * 3_600_000);
			await say("case.reopened", { case: "case_a" });
			assert.deepEqual(await gitlabWork(s.control, entity, at()), { fixes: [], merges: [], exceptions: [], archives: [], sandboxed: false });
		} finally {
			await x.stop();
		}
	}));

const reasonOf = (d: { ok: boolean; reason?: string }) => (d.ok ? "ok" : d.reason);

// The whole path with control's real entry as a child process and the executor's beside it, on the fakes: the venture's
// stack as its applied launch plan leaves it (its project, runner, app and live connector), CI installed and green, a
// preview, QA's pass through the tool server's decide, the developer's deploy.release and the GM's approval, then
// control's tick reserves, issues and sends the capability, and the executor releases it.
test("PR-17: a venture goes from preview through QA's check and an approved deploy.release to release.deployed, with control and the executor as processes", () =>
	withIdentity(async () => {
		const u = new URL(s.url);
		u.username = "office_control";
		const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
		const owner = generateKeyPairSync("ed25519");
		// A startable entity: its treasury, the company's roles and every owner decision signed.
		const { entity } = await treasuryWorld(s);
		for (const t of ["owner", "ceo", "controller", "compliance", "platform_lead", "research_lead", "independent_reviewer"]) await s.admin.query("insert into role values ($1, null, $2)", [newId("role"), t]);
		const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
		const decisions = Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: `as the charter says for ${id}`, decided_on: "2026-11-30", review_on: "2027-11-30" }]));
		assert.ok((await a.signOwnerDecisions(signDocument({ editor: "owner", effective_at: "2026-11-30T00:00:00.000Z", decisions }, owner.privateKey))).ok);
		const v = await ventureWorld(entity);
		const role = { gm: newId("role") as RoleId, qa: newId("role") as RoleId, dev: newId("role") as RoleId };
		await s.admin.query("insert into role values ($1, $4, 'gm'), ($2, $4, 'qa'), ($3, $4, 'worker')", [role.gm, role.qa, role.dev, v.business]);
		for (const k of ["infra", "data", "scope"]) assert.ok((await a.delegate(signDocument({ role: role.gm, kind: k, scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey))).ok);
		const tty = newId("task_type");
		await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
		// A run of each of the three roles, each on a task of the venture, as the runner would start them.
		const runOf = async (r: RoleId, key: string) => {
			const t = newId("task") as TaskId;
			await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '30 days')", [t, v.business, tty, r]);
			const run = newId("agent_run");
			await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, t, r, entity, createHash("sha256").update(key).digest("hex"), TOOL_NAMES]);
			return { run, key };
		};
		const runs = { qa: await runOf(role.qa, "qa-key-pilot-a"), dev: await runOf(role.dev, "dev-key-pilot-a"), gm: await runOf(role.gm, "gm-key-pilot-a") };
		// Control's port, chosen before either starts: the executor rechecks a release there.
		const controlPort = await new Promise<number>((resolve) => {
			const probe = createServer().listen(0, "127.0.0.1", () => {
				const { port } = probe.address() as { port: number };
				probe.close(() => resolve(port));
			});
		});
		const fetchFn: typeof fetch = (url, init) => (String(url).startsWith("http://identity.local") ? v.identity(url, init) : fetch(url, init));
		const x = await startExecutor(
			{ OFFICE_ENV: "development", DATABASE_URL: execUrl, ENTITY: entity, VAULT: vaultFile(), HOST_PORT: 0, INTERNAL_PORT: 0, PUBLIC_BASE: "https://hooks.example.com", CONTROL_URL: `http://127.0.0.1:${controlPort}`, ...VENTURES },
			{ ...v.deps, fetchFn },
		);
		const ports = executorPorts(x.internal, async () => INTERNAL);
		let control: ReturnType<typeof controlEntry> | null = null;
		try {
			await v.ci();
			const commit = await v.change({ ...regression, "index.html": "<p>Pilot</p>" });
			const revision = revisionOf(v.app, commit);
			// The first ask reads the commit's CI, and the executor's next minutes build its image.
			assert.equal(reasonOf(await ports.preview({ business: v.business, app: v.app, commit })), "no_image");
			await v.build(ports);
			assert.deepEqual(await ports.preview({ business: v.business, app: v.app, commit }), { ok: true, revision });
			// QA passes the preview, the developer requests the release and the GM approves it, each as its run through
			// control's /tool, the route a session's MCP bridge posts to.
			control = controlEntry(entity, u.toString(), owner.publicKey, { PORT: String(controlPort), EXECUTOR_INTERNAL: x.internal });
			await control.ready;
			const tool = async (r: { run: string; key: string }, name: string, input: unknown) =>
				(await (await fetch(`http://127.0.0.1:${controlPort}/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...r, tool: name, input }) })).json()) as { ok: boolean; result?: Record<string, unknown>; refused?: string };
			const check = await tool(runs.qa, "decide", { request: revision, decision: { outcome: "pass", commit, findings: [] } });
			assert.equal(check.ok, true, JSON.stringify(check));
			const expires_at = new Date(Date.now() + 7 * 86_400_000).toISOString();
			const sub = await tool(runs.dev, "request_action", { draft: { kind: "deploy.release", entity, business: v.business, app: v.app, commit, rollback: `${v.app}--base`, fixes: [], expires_at } });
			assert.equal(sub.ok, true, JSON.stringify(sub));
			const request = String(sub.result?.request);
			const decided = await tool(runs.gm, "decide", { request, decision: { outcome: "approved", expires_at } });
			assert.equal(decided.ok, true, JSON.stringify(decided));
			// The GM's launch plan reaches provisioning's own checks through the same route, which refuse an empty plan.
			const plan = await tool(runs.gm, "submit", { record: { kind: "provisioning.plan", plan: {} } });
			assert.deepEqual([plan.ok, plan.refused === "unavailable"], [false, false], JSON.stringify(plan));
			// A restarted control's first tick sends the approved release.
			await control.stop();
			control = controlEntry(entity, u.toString(), owner.publicKey, { PORT: String(controlPort), EXECUTOR_INTERNAL: x.internal });
			const deployed = async () => (await s.admin.query("select 1 from event where business = $1 and type = 'release.deployed'", [v.business])).rowCount === 1;
			for (const end = Date.now() + 15_000; Date.now() < end && !(await deployed()); ) await new Promise((r) => setTimeout(r, 200));
			assert.ok(await deployed(), `no release.deployed: ${control.lines.join("\n")}`);
			assert.equal(v.apps.live(v.app), revision, "the released revision serves");
			const rows = (await s.admin.query("select seq, type, payload from event where business = $1 and type not in ('agent.tool_called', 'agent.tool_answered') order by seq", [v.business])).rows;
			console.log(rows.map((r) => `${r.seq} ${r.type} ${JSON.stringify(r.payload)}`).join("\n"));
			const types = rows.map((r) => r.type);
			assert.ok(types.indexOf("release.previewed") < types.indexOf("release.deployed"));
			assert.ok(control.lines.some((l) => l.includes(`deploy.release ${request}:`)), control.lines.join("\n"));
			assert.equal((await s.admin.query("select count(*)::int as n from capability where action_request = $1 and claimed_at is not null", [request])).rows[0].n, 1, "the executor claimed the capability once");
		} finally {
			await control?.stop();
			await x.stop();
		}
	}));

// Control's entry as a development child process on the given database, signing with the key the executor's vault
// names as control's.
function controlEntry(entity: LegalEntityId, url: string, ownerKey: KeyObject, more: Readonly<Record<string, string>>) {
	const dir = mkdtempSync(join(tmpdir(), "pilot-control-"));
	const file = (name: string, text: string) => (writeFileSync(join(dir, name), text), join(dir, name));
	const child = spawn(process.execPath, [fileURLToPath(new URL("../../control/loop/main.ts", import.meta.url))], {
		env: {
			PATH: process.env.PATH,
			OFFICE_ENV: "development",
			DATABASE_URL: url,
			ENTITY: entity,
			ENTITY_TZ: "UTC",
			OWNER_PUBLIC_KEY: file("owner.pem", ownerKey.export({ type: "spki", format: "pem" }).toString()),
			SIGNING_KEY: file("signing.pem", signing.privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
			INTERNAL_KEY: file("internal", INTERNAL),
			UNSUBSCRIBE_KEY: file("unsubscribe", "unsubscribe-key-a"),
			...more,
		},
	});
	const lines: string[] = [];
	child.stdout.on("data", (d) => void lines.push(...String(d).split("\n").filter(Boolean)));
	child.stderr.on("data", (d) => void lines.push(`stderr: ${String(d)}`));
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	// Its port serves once its start line is logged.
	const ready = new Promise<void>((resolve, reject) => {
		const poll = setInterval(() => {
			if (lines.some((l) => l.includes("control: started"))) (clearInterval(poll), resolve());
			else if (child.exitCode !== null) (clearInterval(poll), reject(new Error(`control exited: ${lines.join("\n")}`)));
		}, 50);
	});
	return { lines, ready, stop: () => (child.kill("SIGTERM"), exited) };
}
