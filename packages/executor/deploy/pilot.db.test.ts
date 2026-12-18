// Build plan PR-17: a new venture's deploy path in the running executor, against Postgres, the fake GitLab and the
// fake Container Apps. The executor's internal port previews a CI-green commit on the venture's own app, reads CI and a
// fix, installs the CI template, and runs an approved deploy.release capability; each answers only for the venture's
// own app and its live Container Apps connector.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/executor/deploy/pilot.db.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calls, projectPath } from "../../connectors/gitlab/gitlab.ts";
import { revisionOf } from "../../core/authority/release.ts";
import { type BusinessId, type LegalEntityId, newId } from "../../core/ids.ts";
import { type Scratch, scratch, vectors } from "../../control/treasury/fixture.ts";
import { after, before, test } from "../../db/db-test.ts";
import { ARM_TOKEN, AUTOMATION, GITLAB_BOOT_MS, jobOf, world } from "../infra/world.ts";
import { runnerJob } from "../infra/runners.ts";
import { CONTROL_KEY, executorPorts, GITLAB_AUTOMATION, INTERNAL_KEY, type MainClock, startExecutor, UNSUBSCRIBE_KEY } from "../main.ts";
import { PROCESS_SCOPE } from "../vault.ts";
import { ciImage, FakeContainerApps } from "./fake.ts";

const signing = generateKeyPairSync("ed25519");
const INTERNAL = "internal-key-pilot-a";
const APPS = "00000000-0000-4000-8000-000000000001/rg-ventures";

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
	writeFileSync(path, JSON.stringify([own(INTERNAL_KEY, INTERNAL), own(CONTROL_KEY, signing.publicKey.export({ type: "spki", format: "pem" }).toString()), own(UNSUBSCRIBE_KEY, "unsubscribe-key-a"), own(GITLAB_AUTOMATION, AUTOMATION)]));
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
		const r = await w.ci.register(business, `runner-${runnerJob(business)}`);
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
	apps.addApp(app, "registry.office.internal/pilot:base", "base");
	// The managed identity's token for Resource Manager, which the fake Container Apps takes.
	const identity: typeof fetch = async () => new Response(JSON.stringify({ access_token: ARM_TOKEN, expires_on: String(Math.floor(w.clock.now() / 1000) + 3600) }), { status: 200, headers: { "content-type": "application/json" } });
	return { w, business, connector, app, apps, change, identity, transports: { "gitlab.office.internal": w.gl, "management.azure.com": apps } };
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

const regression = { "tests/home.json": JSON.stringify({ file: "index.html", contains: ["Pilot"] }) };

test("PR-17: the executor's port previews a CI-green commit on the venture's own app, reads CI and a fix, and installs CI, and refuses a venture with no Container Apps connector", () =>
	withIdentity(async () => {
		const entity = await entityRow();
		const v = await ventureWorld(entity);
		// A venture of the entity with no live Container Apps connector.
		const bare = newId("business") as BusinessId;
		await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Pilot Bare')", [bare, entity]);
		await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'azure-containerapps', 'revoked')", [newId("connector"), bare]);
		const x = await startExecutor(
			{ OFFICE_ENV: "development", DATABASE_URL: execUrl, ENTITY: entity, VAULT: vaultFile(), HOST_PORT: 0, INTERNAL_PORT: 0, PUBLIC_BASE: "https://hooks.example.com", CONTROL_URL: "http://127.0.0.1:9", VENTURE_APPS: APPS },
			{ clock: quiet(v.w.clock.now), fetchFn: v.identity, transports: v.transports },
		);
		const ports = executorPorts(x.internal, async () => INTERNAL);
		try {
			// The CI template goes in through the executor, with the policy's licenses and control's exceptions.
			assert.deepEqual(await ports.installCi({ business: v.business, exceptions: ["readline-gpl@2.0.0"] }), { installed: v.business, exceptions: ["readline-gpl@2.0.0"] });
			const project = [...v.w.gl.projects.values()].find((p) => p.path === projectPath(v.business).split("/").at(-1));
			assert.deepEqual([project?.pipelineVariables, project?.restrictVariables, JSON.parse(project?.variables?.get("OFFICE_LICENSE_EXCEPTIONS") ?? "null")], ["no_one_allowed", true, ["readline-gpl@2.0.0"]]);
			const red = await v.change({ ...regression, "index.html": "<p>nothing</p>" });
			const green = await v.change({ ...regression, "index.html": "<p>Pilot</p>" });
			assert.deepEqual([(await ports.readCi({ business: v.business, commit: red })).green, (await ports.readCi({ business: v.business, commit: green })).green], [false, true]);
			assert.equal((await s.admin.query("select count(*)::int as n from ci_result where business = $1", [v.business])).rows[0].n, 2, "each CI read is recorded");
			// A preview only of a green commit, on the venture's own app, with no traffic and the preview label.
			assert.deepEqual(await ports.preview({ business: v.business, app: v.app, commit: red, image: "registry.office.internal/pilot:red" }), { ok: false, reason: "ci_not_green" });
			assert.deepEqual(await ports.preview({ business: v.business, app: v.app, commit: green, image: "registry.office.internal/pilot:green" }), { ok: true, revision: revisionOf(v.app, green) });
			assert.equal(v.apps.live(v.app), `${v.app}--base`, "a preview takes no traffic");
			assert.equal(v.apps.apps.get(v.app)?.labels.get("preview"), revisionOf(v.app, green));
			const rows = (await s.admin.query("select type, payload from event where business = $1 and type in ('provider.called', 'release.previewed') order by seq", [v.business])).rows;
			assert.deepEqual(rows.map((r) => [r.type, r.payload.connector ?? null, r.payload.app]), [["provider.called", v.connector, v.app], ["provider.called", v.connector, v.app], ["release.previewed", null, v.app]]);
			// A venture with no live Container Apps connector gets no preview, and nothing is written to its app.
			const sent = v.apps.received.length;
			assert.equal(reasonOf(await ports.preview({ business: bare, app: v.app, commit: green, image: "registry.office.internal/pilot:bare" })), "no_connector");
			assert.equal(v.apps.received.length, sent, "no call reached Container Apps");
			// A fix read: a merge request that is not merged fixes nothing, and is recorded.
			const gm = newId("role");
			const ticket = newId("ticket");
			await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, v.business]);
			await s.admin.query("insert into ticket (id, business, owner_role, severity, summary) values ($1, $2, $3, 'S3', 'a minor bug')", [ticket, v.business, gm]);
			assert.deepEqual(await ports.readFix({ business: v.business, ticket, merge_request: 2, commit: green }), { fixed: false, merge_commit: null });
			assert.equal((await s.admin.query("select count(*)::int as n from event where business = $1 and type = 'fix.read'", [v.business])).rows[0].n, 1);
			// Only a deploy.release capability has a handler, and only for a request control stored.
			await assert.rejects(ports.execute({ payload: { kind: "refund" } as never, signature: "" }), /no handler runs a refund capability/);
			assert.deepEqual(await ports.execute({ payload: { kind: "deploy.release", request: "req_none" } as never, signature: "" }), { ok: false, reason: "unknown_capability" });
		} finally {
			await x.stop();
		}
	}));

const reasonOf = (d: { ok: boolean; reason?: string }) => (d.ok ? "ok" : d.reason);
