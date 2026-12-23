// The runner against Postgres, control's tool server and a fake claude and codex
// (fake-cli.ts). No real CLI or account is used. Also the tests of G-32, G-36, G-37, G-56, G-67, G-70, G-72, G-80.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/runner/runner.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { type LegalEntityId, newId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { close, type Scratch, scratch } from "../control/treasury/fixture.ts";
import { authority } from "../control/authority/authority.ts";
import { toolServer, Unrecorded } from "../control/tools/server.ts";
import { after, before, test } from "../db/db-test.ts";
import { type AccountConfig, dbLedger, evaluated as byRecords, type Ledger } from "./ledger.ts";
import { launchFor } from "./launch.ts";
import { parseRegistry } from "./registry.ts";
import { evaluate } from "./eval.ts";
import { type Deps, evaluationKey, type RunOutcome, type RunRequest, runAgent } from "./run.ts";
import { managedSettings } from "./sandbox.ts";
import { hostFixture } from "./sandbox/host-fixture.ts";
import type { Place } from "./session.ts";
import { loadSkill } from "./skills.ts";
import { localStore, type TranscriptStore } from "./transcript.ts";

const here = new URL(".", import.meta.url).pathname;
const repo = join(here, "../..");
const operating = JSON.parse(readFileSync(join(repo, "spec/policy/operating.launch.json"), "utf8"));
const policy = { ...operating.plan_usage, p0_reserved_bps: operating.p0_reserved_bps };
// Small stages: two trials of at most three, and a canary of two runs.
const STAGES = { shadow: { runs: 2, max_runs: 3 }, canary: { runs: 2, min_accepted_bps: 8_000 } };
const thirdParty = JSON.parse(readFileSync(join(repo, "roles/third-party.json"), "utf8")).skills as { name: string; commit: string; path: string }[];
const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const ALL = ["query", "submit", "decide", "request_action", "consult", "propose_claim", "propose_improvement", "report", "read_message"];

let s: Scratch;
let runnerPool: pg.Pool;
let tmp: string;
let server: http.Server;
let down: http.Server;
let ledger: Ledger;
let mailDrafts: unknown[] = [];
const world = { entity: "" as LegalEntityId, business: "", gm: "", worker: "", task: "", devTask: "" };
const accounts: AccountConfig[] = [];

before(async () => {
	s = await scratch("runner");
	const u = new URL(s.url);
	u.username = "office_runner";
	runnerPool = new pg.Pool({ connectionString: u.toString(), max: 4 });
	tmp = mkdtempSync(join(tmpdir(), "runner-"));
	// The fake CLIs, with the sandbox's managed hooks next to them: in bin/ the real hook, in bin-broken/ a hook that
	// cannot start. claude-ignores-tools loads the default built-in tools whatever --tools says.
	for (const [dir, hook] of [["bin", `"${process.execPath}" "${join(repo, "packages/control/tools/hook.ts")}"`], ["bin-broken", join(tmp, "no-such-hook")]] as const) {
		mkdirSync(join(tmp, dir));
		cpSync(join(here, "fake-cli.ts"), join(tmp, dir, "fake-cli.ts"));
		for (const [b, env] of [["claude", ""], ["codex", ""], ["claude-ignores-tools", "FAKE_IGNORE_TOOLS=1 "]]) {
			writeFileSync(join(tmp, dir, b!), `#!/bin/sh\n${env}exec "${process.execPath}" "${join(tmp, dir, "fake-cli.ts")}" "$@"\n`);
			chmodSync(join(tmp, dir, b!), 0o755);
		}
		writeFileSync(join(tmp, dir, "managed-settings.json"), JSON.stringify(managedSettings(hook)));
	}
	// The pinned third-party copies the image bakes in, as fixtures.
	const pstack = thirdParty.find((t) => t.name === "pstack")!;
	const pdir = join(tmp, "third", "pstack", pstack.commit, pstack.path);
	mkdirSync(join(pdir, ".claude-plugin"), { recursive: true });
	mkdirSync(join(pdir, "skills", "poteto-mode"), { recursive: true });
	mkdirSync(join(pdir, "playbooks"));
	writeFileSync(join(pdir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pstack", version: "0.15.49" }));
	writeFileSync(join(pdir, "skills", "poteto-mode", "SKILL.md"), "---\nname: poteto-mode\ndisable-model-invocation: true\n---\n# Poteto mode fixture\n");
	writeFileSync(join(pdir, "playbooks", "feature.md"), "# Feature playbook fixture\n");
	const imp = thirdParty.find((t) => t.name === "impeccable")!;
	mkdirSync(join(tmp, "third", "impeccable", imp.commit, imp.path), { recursive: true });
	writeFileSync(join(tmp, "third", "impeccable", imp.commit, imp.path, "SKILL.md"), "---\nname: impeccable\n---\n# impeccable fixture\n");

	world.entity = newId("legal_entity") as LegalEntityId;
	world.business = newId("business");
	world.gm = newId("role");
	world.worker = newId("role");
	const tty = newId("task_type");
	world.task = newId("task");
	world.devTask = newId("task");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [world.entity]);
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), world.entity, operating]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture venture', 'operating')", [world.business, world.entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm'), ($3, $2, 'worker')", [world.gm, world.business, world.worker]);
	await s.admin.query("insert into task_type values ($1, 'gm.daily_review', 'L1')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day'), ($5, $2, $3, $6, now() + interval '1 day')", [world.task, world.business, tty, world.gm, world.devTask, world.worker]);

	const recordsDraft = async (r: { draft: unknown }) => ({ ok: true, value: async () => (mailDrafts.push(r.draft), { ok: true, value: { request: "req_fixture" } }) });
	server = await toolServer({ pool: s.control, authority: { prepare: recordsDraft } as never, now: () => new Date().toISOString() as Instant }).listen(0);
	// control with its database unreachable (G-70).
	const unreachable = new pg.Pool({ connectionString: "postgresql://office_control@127.0.0.1:1/none", connectionTimeoutMillis: 200 });
	down = await toolServer({ pool: unreachable, authority: null, now: () => new Date().toISOString() as Instant }).listen(0);
	for (const [id, tool, order] of [["claude-a", "claude-code", 1], ["claude-b", "claude-code", 2], ["chatgpt", "codex", 3]] as const) {
		mkdirSync(join(tmp, "accounts", id), { recursive: true });
		accounts.push({ id, tool, order, home: join(tmp, "accounts", id) });
	}
	ledger = await dbLedger(runnerPool, accounts, STAGES);
});
after(async () => {
	for (const kill of hosts) await kill();
	server?.close();
	down?.close();
	await close(runnerPool);
	await s.drop();
	rmSync(tmp, { recursive: true, force: true });
});

const binding = (tier: string, tool: string) => ({
	tier,
	tool,
	model: `fake-${tier}-${tool}`,
	agent_model: `fake-${tier}`,
	effort: "high",
	prices: { input_per_mtok_cents: 0, output_per_mtok_cents: 0, checked_on: "2026-12-07" },
	context_tokens: 200_000,
	data_classes: ["public", "business_internal", "customer_personal"],
});
const registry = parseRegistry({ api_key_route: { enabled: false }, bindings: ["small", "fast", "strong", "frontier"].flatMap((t) => [binding(t, "claude-code"), binding(t, "codex")]) });
const hosts: (() => Promise<void>)[] = [];
const port = (srv: http.Server) => (srv.address() as { port: number }).port;

function deps(o: Partial<Deps> & { control?: http.Server; transcripts?: string } = {}): Deps {
	const control = o.control ?? server;
	const transcripts = o.transcripts ?? join(tmp, "transcripts");
	mkdirSync(transcripts, { recursive: true });
	const d: Deps = {
		rolesDir: join(repo, "roles"),
		thirdPartyRoot: join(tmp, "third"),
		scratch: join(tmp, "work"),
		registry,
		accounts,
		policy,
		bins: { "claude-code": join(tmp, "bin", "claude"), codex: join(tmp, "bin", "codex") },
		host: { PATH: process.env.PATH, LANG: "C.UTF-8", ANTHROPIC_API_KEY: "sk-ant-not-a-real-key", OPENAI_API_KEY: "sk-not-a-real-key" },
		ledger,
		store: localStore(transcripts),
		evaluated: async () => ({ ok: true, stage: null }),
		mcp: (run, key) => ({ command: process.execPath, args: [join(repo, "packages/control/tools/mcp.ts")], env: { OFFICE_CONTROL_URL: `http://127.0.0.1:${port(control)}`, OFFICE_RUN: run, OFFICE_RUN_KEY: key } }),
		now: () => Date.now(),
		timeoutMs: 20_000,
		...o,
	};
	// A sandboxed run's session goes to a sandbox host over HTTP, as in production, with a replay's empty sandbox: no
	// GitLab stands here. sandbox/host.unit.test.ts runs one with its repository.
	const place: Place = {
		async open(x) {
			const h = await hostFixture({ place: d, control: `http://127.0.0.1:${port(control)}` });
			hosts.push(h.kill);
			return await h.place.open(x);
		},
	};
	return { sandbox: { place, for: null }, ...d };
}

const gmRun = (steps: unknown[], o: Partial<RunRequest> = {}): RunRequest => ({
	task: world.task,
	task_type: "gm.daily_review",
	task_type_sha256: "0".repeat(64),
	role: world.gm,
	identity: "gm",
	entity: world.entity,
	business: world.business,
	skill: "gm",
	tier: "strong",
	priority: "P1",
	estimate_bps: 20,
	tokens: 60_000,
	sandbox: false,
	tools: ALL,
	data_classes: ["business_internal"],
	prompt: `Run the daily venture review. FAKE:${JSON.stringify(steps)}`,
	maxTurns: 20,
	...o,
});
const devRun = (steps: unknown[], o: Partial<RunRequest> = {}): RunRequest =>
	gmRun(steps, { task: world.devTask, task_type: "dev.fix", role: world.worker, identity: "worker", skill: "developer", sandbox: true, prompt: `Outcome: fix the ticket. Verification: tests. Budget: 20 turns. FAKE:${JSON.stringify(steps)}`, ...o });

const transcriptOf = (run: string) => readFileSync(join(tmp, "transcripts", `${run}.jsonl`), "utf8");
const lines = (run: string) => transcriptOf(run).trim().split("\n").map((l) => JSON.parse(l));
const events = async (run: string) => (await s.admin.query("select seq, type, payload from event where payload ->> 'run' = $1 order by seq", [run])).rows;
// Every account back in routing with no report. A removal is final for every role, so the fixture lifts the trigger.
// Runs a test opened again are closed, or they would count as still running against their account.
async function resetAccounts() {
	await s.admin.query("alter table plan_account disable trigger user");
	await s.admin.query("update plan_account set used_bps = null, week_resets_at = null, paused_until = null, removed = null, reported_at = null, trouble = null");
	await s.admin.query("alter table plan_account enable trigger user");
	await s.admin.query("update agent_run set finished_at = now() where finished_at is null");
}
// A finished run opened again under a known key, so a test can call control as that run.
async function reopen(run: string, key: string) {
	await s.admin.query("alter table agent_run disable trigger agent_run_final");
	await s.admin.query("update agent_run set finished_at = null, tool_key_sha256 = $2 where id = $1", [run, sha256(key)]);
	await s.admin.query("alter table agent_run enable trigger agent_run_final");
}
const count = async (sql: string, p: unknown[]) => (await s.admin.query(sql, p)).rows[0].n as number;
const inAWeek = () => new Date(Date.now() + 7 * 86_400_000).toISOString();
const finished = (o: Awaited<ReturnType<typeof runAgent>>) => {
	assert.equal(o.kind, "finished", JSON.stringify(o));
	return o as Extract<typeof o, { kind: "finished" }>;
};

test("Result: a GM daily review runs on a fixture venture and files its report, every tool call recorded before its answer", async () => {
	await resetAccounts();
	const report = { state: "operating", metric_changes: [], exceptions: [], tasks_planned: [] };
	const o = finished(await runAgent(gmRun([{ tool: "query", input: { view: "task" } }, { tool: "report", input: { kind: "venture.daily_report", body: report } }]), deps()));
	assert.equal(o.outcome, "succeeded", o.reason ?? "");
	const r = (await s.admin.query("select kind, body, task from task_report where run = $1", [o.run])).rows;
	assert.deepEqual(r, [{ kind: "venture.daily_report", body: report, task: world.task }]);
	const ev = await events(o.run);
	// Each call's row comes before what it did, and its answer's digest after, in the call's one transaction.
	assert.deepEqual(ev.map((e) => e.type), ["agent_run.started", "agent.tool_called", "agent.tool_answered", "agent.tool_called", "agent.tool_answered", "agent_run.finished"]);
	const [called, answered] = [ev.filter((e) => e.type === "agent.tool_called"), ev.filter((e) => e.type === "agent.tool_answered")];
	assert.deepEqual(called.map((e) => [e.payload.tool, e.payload.via, e.payload.allowed]), [["query", "mcp", true], ["report", "mcp", true]]);
	assert.deepEqual(answered.map((e) => e.payload.call), (await s.admin.query("select id from event where type = 'agent.tool_called' and payload ->> 'run' = $1 order by seq", [o.run])).rows.map((r) => r.id));
	// The answer the agent got is the one whose digest the row holds.
	const answers = lines(o.run).filter((l) => l.message?.content?.[0]?.type === "tool_result").map((l) => l.message.content[0].content.content[0].text);
	assert.deepEqual(answered.map((e) => e.payload.result_sha256), answers.map((a: string) => sha256(JSON.stringify(JSON.parse(a)))));
	assert.equal(ev[0]!.payload.skill_sha256, loadSkill(join(repo, "roles"), "gm").sha256);
	assert.equal(ev[0]!.payload.route, "claude-a");
});

test("each transcript streams to the write-once store, and its SHA-256 and size are in agent_run.finished (G-72)", async () => {
	const o = finished(await runAgent(gmRun([{ print: "card 4242 4242 4242 4242 and key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }]), deps()));
	const file = join(tmp, "transcripts", `${o.run}.jsonl`);
	const bytes = readFileSync(file);
	assert.equal(o.transcript?.sha256, sha256(bytes));
	const fin = (await events(o.run)).at(-1)!;
	assert.equal(fin.type, "agent_run.finished");
	assert.equal(fin.payload.transcript_sha256, sha256(bytes));
	assert.equal(fin.payload.transcript_bytes, bytes.length);
	assert.equal((await s.admin.query("select transcript_sha256 from agent_run where id = $1", [o.run])).rows[0].transcript_sha256, sha256(bytes));
	assert.equal(statSync(file).mode & 0o222, 0, "the stored transcript is read-only");
	assert.ok(!bytes.toString().includes("4242 4242 4242 4242") && !bytes.toString().includes("sk-ant-api03"), "the redactor ran before the write");
	await assert.rejects(localStore(join(tmp, "transcripts")).open(o.run), /EEXIST/);
});

test("a run whose transcript fails to store is failed: the store down at the start, or a write that fails midway (G-72)", async () => {
	const downStore: TranscriptStore = { open: async () => Promise.reject(new Error("store unreachable")) };
	const a = finished(await runAgent(gmRun([{ tool: "query", input: { view: "task" } }]), deps({ store: downStore })));
	assert.deepEqual([a.outcome, a.reason, a.transcript], ["failed", "transcript_unstored", null]);
	let n = 0;
	const breaks: TranscriptStore = {
		open: async (run) => {
			const w = await localStore(join(tmp, "transcripts")).open(run);
			return { write: (c) => (++n > 3 ? Promise.reject(new Error("disk full")) : w.write(c)), finish: () => w.finish() };
		},
	};
	const b = finished(await runAgent(gmRun([{ lines: 20, size: 100 }]), deps({ store: breaks })));
	assert.deepEqual([b.outcome, b.reason, b.transcript], ["failed", "transcript_unstored", null]);
	for (const run of [a.run, b.run]) {
		const fin = (await events(run)).at(-1)!;
		assert.deepEqual([fin.payload.outcome, fin.payload.reason, fin.payload.transcript_sha256], ["failed", "transcript_unstored", null]);
		assert.equal((await s.admin.query("select transcript_sha256 from agent_run where id = $1", [run])).rows[0].transcript_sha256, null);
	}
	assert.ok(!existsSync(join(tmp, "transcripts", `${a.run}.jsonl`)));
});

test("with control's database unreachable, no tool call is answered (G-70)", async () => {
	const o = finished(await runAgent(gmRun([{ tool: "report", input: { kind: "venture.daily_report", body: { state: "x" } } }]), deps({ control: down })));
	const result = lines(o.run).find((l) => l.message?.content?.[0]?.type === "tool_result").message.content[0];
	assert.equal(result.is_error, true);
	assert.match(JSON.stringify(result.content), /unrecorded/);
	assert.ok(!JSON.stringify(result.content).includes("report"), "no result reached the agent");
	assert.equal((await s.admin.query("select count(*)::int as n from task_report where run = $1", [o.run])).rows[0].n, 0);
});

test("a session's working directory holds roles/COMMON.md and exactly one skill, and a role outside runs_as is refused before the session starts (G-67)", async () => {
	const o = finished(await runAgent(gmRun([{ ls: true }]), deps()));
	const ls = lines(o.run).find((l) => l.type === "fake").files;
	assert.deepEqual(ls, ["COMMON.md", ".claude/skills/gm/SKILL.md"].sort());
	assert.equal(readFileSync(join(repo, "roles/COMMON.md"), "utf8").length > 0, true);
	const before = (await s.admin.query("select count(*)::int as n from agent_run")).rows[0].n;
	const r = await runAgent(gmRun([], { skill: "compliance", identity: "worker", role: world.worker }), deps());
	assert.deepEqual([r.kind, (r as { reason: string }).reason], ["refused", "not_runs_as"]);
	assert.equal((await s.admin.query("select count(*)::int as n from agent_run")).rows[0].n, before, "no run row");
	assert.deepEqual(readdirSync(join(tmp, "work")), [], "no working directory left behind");
});

test("outside a sandbox, a session started with a built-in shell tool on fails to start, whoever built its command line", async () => {
	const before = (await s.admin.query("select count(*)::int as n from agent_run")).rows[0].n;
	const withShell: typeof launchFor = (x, b, h) => {
		const l = launchFor(x, b, h);
		const args = [...l.args];
		args[args.indexOf("--tools") + 1] = "Bash";
		return { ...l, args };
	};
	const r = await runAgent(gmRun([{ builtin: "Bash", input: { command: "id" } }]), deps({ build: withShell }));
	assert.deepEqual([r.kind, (r as { reason: string }).reason], ["refused", "builtin_tools"]);
	assert.equal((await s.admin.query("select count(*)::int as n from agent_run")).rows[0].n, before);
	// And the normal session never gets one: a Bash step finds no such tool.
	const o = finished(await runAgent(gmRun([{ builtin: "Bash", input: { command: "id" } }]), deps()));
	assert.ok(transcriptOf(o.run).includes("denied Bash"));
	assert.deepEqual(lines(o.run)[0].tools.filter((t: string) => !t.startsWith("mcp__")), []);
});

test("in a sandbox, every file and shell call and every subagent start has its agent.tool_called row before it runs, and runs only then", async () => {
	const steps = [{ builtin: "Bash", input: { command: "npm test" } }, { builtin: "Read", input: { file_path: "README.md" } }, { subagent: "review the diff" }];
	const o = finished(await runAgent(devRun(steps), deps()));
	assert.equal(o.outcome, "succeeded", o.reason ?? "");
	const hooks = (await events(o.run)).filter((e) => e.type === "agent.tool_called" && e.payload.via === "hook");
	assert.deepEqual(hooks.map((e) => [e.payload.tool, e.payload.allowed]), [["Bash", true], ["Read", true], ["Agent", true], ["general-purpose", true]]);
	const t = transcriptOf(o.run);
	for (const ran of ["ran Bash", "ran Read", "subagent done"]) assert.ok(t.includes(ran), ran);
	// The stream carries the subagent's text and thinking, tagged with the call that started it (G-72).
	const sub = lines(o.run).filter((l) => l.parent_tool_use_id && !String(l.parent_tool_use_id).startsWith("forked-command-"));
	assert.ok(sub.some((l) => l.message.content.some((c: { type: string; text?: string }) => c.type === "text" && c.text === "subagent says: review the diff")));
	assert.ok(sub.some((l) => l.message.content.some((c: { type: string }) => c.type === "thinking")));
});

test("in a sandbox, a call is denied when control cannot record it", async () => {
	const o = finished(await runAgent(devRun([{ builtin: "Bash", input: { command: "rm -rf /" } }, { subagent: "anything" }]), deps({ control: down })));
	const t = transcriptOf(o.run);
	assert.ok(t.includes("denied Bash") && t.includes("denied Agent"));
	assert.ok(!t.includes("ran Bash") && !t.includes("subagent says"));
});

test("pstack loads through --plugin-dir, a development session's first prompt is /pstack:poteto-mode, and its playbooks are readable (G-80)", async () => {
	const o = finished(await runAgent(devRun([{ read_playbook: "playbooks/feature.md" }, { cat: ".claude/rules/pstack-models.md" }]), deps()));
	const l = lines(o.run);
	assert.ok(l[0].plugins.some((p: { name: string }) => p.name === "pstack"));
	assert.equal(l[1].parent_tool_use_id, "forked-command-poteto-mode");
	assert.match(l[1].message.content[0].text, /Poteto mode fixture/);
	assert.ok(transcriptOf(o.run).includes("read playbooks/feature.md: # Feature playbook fixture"));
	const settings = l.find((x) => x.type === "fake").text as string;
	assert.match(settings, /^feature, refactoring: fake-strong high$/m, "pstack's model settings come from the registry");
	assert.equal((await events(o.run))[0]!.payload.briefing_sha256, sha256(`Outcome: fix the ticket. Verification: tests. Budget: 20 turns. FAKE:${JSON.stringify([{ read_playbook: "playbooks/feature.md" }, { cat: ".claude/rules/pstack-models.md" }])}`));
});

test("no transcript stays on the runner's disk: Claude Code runs with --no-session-persistence and Codex with --ephemeral", async () => {
	await resetAccounts();
	await s.admin.query("update plan_account set removed = 'warned' where tool = 'claude-code'");
	const c = finished(await runAgent(gmRun([{ tool: "query", input: { view: "task" } }]), deps()));
	assert.equal(c.account, "chatgpt");
	assert.equal(c.outcome, "succeeded", c.reason ?? "");
	await resetAccounts();
	const o = finished(await runAgent(gmRun([{ print: "hello" }]), deps()));
	for (const a of accounts) assert.deepEqual(readdirSync(join(tmp, "accounts", a.id)), [], `${a.id} keeps no session file`);
	assert.deepEqual(readdirSync(join(tmp, "work")), [], "the working directory is gone");
	assert.ok(o.transcript);
});

test("no key reaches a session on a plan login, whatever the runner's host holds (G-32)", async () => {
	const o = finished(await runAgent(gmRun([{ env: true }]), deps()));
	const env = lines(o.run).find((l) => l.type === "fake").env as string[];
	assert.ok(!env.some((k) => /API_KEY|TOKEN/.test(k)), env.join(","));
	assert.ok(env.includes("CLAUDE_CONFIG_DIR"));
});

// Two accounts API keys pay for, with treasury holding `cents` for the month. Prices are $4 a million input tokens and $20 a million output, so a run of 60,000 tokens has a ceiling of $1.20.
const KEY = "not-a-real-key-0123456789";
const PRICED = parseRegistry({ api_key_route: { enabled: true }, bindings: ["claude-code", "codex"].map((tool) => ({ ...binding("strong", tool), prices: { input_per_mtok_cents: 400, output_per_mtok_cents: 2000, checked_on: "2026-12-23" } })) });
const CEILING = 1_200_000;
async function onKeys(cents: number, ids = ["key-a", "key-b"]): Promise<Deps> {
	await resetAccounts();
	await s.admin.query("delete from plan_usage where ceiling_micros is not null");
	const keys: AccountConfig[] = [["key-a", "claude-code", 11], ["key-b", "codex", 12]].map(([id, tool, order]) => ({ id: id as string, tool: tool as "codex", order: order as number, key_file: join(tmp, "key") })).filter((a) => ids.includes(a.id));
	writeFileSync(join(tmp, "key"), `${KEY}\n`);
	await s.control.query("insert into inference_budget values ($1, to_char(now() at time zone 'UTC', 'YYYY-MM'), $2, 52000, now()) on conflict (entity) do update set month = excluded.month, cap_cents = excluded.cap_cents, updated_at = now()", [world.entity, cents]);
	return deps({ accounts: keys, registry: PRICED, ledger: await dbLedger(runnerPool, keys, STAGES) });
}
const usageOf = async (run: string) => (await s.admin.query("select account, estimate_bps, used_bps, ceiling_micros::int, cost_micros::int from plan_usage where run = $1", [run])).rows[0];
const trouble = async (id: string) => (await s.admin.query("select trouble, paused_until > now() + interval '59 minutes' as rests, reported_at from plan_account where id = $1", [id])).rows[0];

test("a session on an API key signs in with it alone, stops itself below its ceiling, and never prints it (G-32)", async () => {
	const d = await onKeys(52_000);
	const o = finished(await runAgent(gmRun([{ env: true }, { sh: "echo key=$ANTHROPIC_API_KEY; ls $CLAUDE_CONFIG_DIR | wc -l; tr '\\0' ' ' < /proc/$PPID/cmdline | grep -o 'max-budget-usd [0-9][0-9.]*'" }, { cost: 0.25 }]), d));
	assert.equal(o.outcome, "succeeded", o.reason ?? "");
	assert.equal(o.account, "key-a");
	const out = lines(o.run).filter((l) => l.type === "fake");
	assert.deepEqual((out[0].env as string[]).filter((k) => /KEY|TOKEN/.test(k)), ["ANTHROPIC_API_KEY"]);
	assert.equal(out[1].out, "key=[redacted:api-key]\n0\nmax-budget-usd 0.96\n");
	assert.ok(!transcriptOf(o.run).includes(KEY));
	// $520 a month is $120 a week, of which its ceiling is 1% and its cost of $0.25 21 basis points, rounded up.
	assert.deepEqual(await usageOf(o.run), { account: "key-a", estimate_bps: 100, used_bps: 21, ceiling_micros: CEILING, cost_micros: 250_000 });
	const [began, ended] = await events(o.run);
	assert.equal(began!.payload.ceiling_micros, CEILING);
	assert.equal(ended!.payload.usage.cost_micros, 250_000);
	// A Codex session reads its key from its own variable, and its tokens are what it cost.
	const codex = finished(await runAgent(gmRun([{ env: true }, { sh: "echo $CODEX_API_KEY" }]), await onKeys(52_000, ["key-b"])));
	const env = lines(codex.run).filter((l) => l.type === "fake");
	assert.deepEqual([(env[0].env as string[]).filter((k) => /KEY|TOKEN/.test(k)), env[1].out], [["CODEX_API_KEY"], "[redacted:api-key]\n"]);
	assert.equal((await usageOf(codex.run)).cost_micros, 10 * 4 + 5 * 20);
});

test("a run on an API key that reports no cost counts its ceiling once the model answered, and nothing when it never did", async () => {
	const d = await onKeys(52_000);
	const late = finished(await runAgent(gmRun([{ print: "working" }, { sh: "sleep 30" }]), { ...d, timeoutMs: 1500 }));
	assert.equal(late.outcome, "failed");
	assert.equal((await usageOf(late.run)).cost_micros, CEILING);
	const never = finished(await runAgent(gmRun([{ sh: "sleep 30" }]), { ...d, timeoutMs: 1500 }));
	assert.equal((await usageOf(never.run)).cost_micros, 0);
});

test("no run starts on an API key past what treasury holds for the month, and every key draws on it", async () => {
	const queued = (d: Deps, o: Partial<RunRequest> = {}) => runAgent(gmRun([{ cost: 1.2 }], { priority: "P0", ...o }), d);
	assert.deepEqual(await queued(await onKeys(0)), { kind: "queued", reason: "no_budget" });
	// Last month's money buys nothing this month.
	const stale = await onKeys(52_000);
	await s.admin.query("update inference_budget set month = '2026-01'");
	assert.deepEqual(await queued(stale), { kind: "queued", reason: "no_budget" });
	// $5.20 a month is $1.20 a week, all of which one run's ceiling takes: more than any class may use.
	assert.deepEqual(await queued(await onKeys(520)), { kind: "queued", reason: "no_room" });
	// $13 a month is $3 a week: two runs pass 80% of it.
	const d = await onKeys(1300, ["key-a"]);
	finished(await queued(d));
	finished(await queued(d));
	assert.deepEqual(await queued(d), { kind: "queued", reason: "no_room" });
	// Runs from earlier this month on one key leave the other nothing, though its own week is empty.
	const both = await onKeys(1300);
	assert.deepEqual((await both.ledger.accounts(Date.now())).map((a) => a.cash), [{ week: 3_000_000, left: 13_000_000 }, { week: 3_000_000, left: 13_000_000 }]);
	const one = finished(await queued(both));
	await s.admin.query("alter table plan_usage disable trigger user");
	await s.admin.query("update plan_usage set cost_micros = 12000000 where run = $1", [one.run]);
	await s.admin.query("alter table plan_usage enable trigger user");
	assert.deepEqual((await both.ledger.accounts(Date.now())).map((a) => a.cash!.left), [1_000_000, 1_000_000]);
	const other = { ...both, accounts: both.accounts.slice(1), ledger: await dbLedger(runnerPool, both.accounts.slice(1), STAGES) };
	assert.deepEqual(await queued(other), { kind: "queued", reason: "no_room" });
});

test("runs that start at once on an API key each hold their ceiling, so together they never pass the cap", async () => {
	// $13 a month is $3 a week, which has room for two ceilings of $1.20.
	const d = await onKeys(1300, ["key-a"]);
	const outcomes = await Promise.all([1, 2, 3, 4].map(() => runAgent(gmRun([{ sh: "sleep 1" }, { cost: 0.01 }], { priority: "P0" }), d)));
	assert.deepEqual(outcomes.map((o) => (o.kind === "queued" ? o.reason : o.kind)).sort(), ["finished", "finished", "no_room", "no_room"]);
});

test("an account with no credit or a refused key rests an hour with the reason, and a run that gets an answer clears it", async () => {
	const d = await onKeys(52_000);
	const o = finished(await runAgent(gmRun([{ api_error: "billing_error" }]), d));
	assert.equal(o.outcome, "failed");
	assert.deepEqual(await trouble("key-a"), { trouble: "no_credit", rests: true, reported_at: null });
	assert.equal((await usageOf(o.run)).cost_micros, 10 * 4 + 5 * 20, "the tokens it reported");
	await s.admin.query("update plan_account set paused_until = null");
	finished(await runAgent(gmRun([{ print: "back" }]), d));
	assert.equal((await trouble("key-a")).trouble, null);
	// The same goes for a plan login whose sign-in ran out, and for Codex's message.
	await resetAccounts();
	finished(await runAgent(gmRun([{ retry_error: "authentication_failed" }, { api_error: "authentication_failed" }]), deps()));
	assert.equal((await trouble("claude-a")).trouble, "sign_in_refused");
	finished(await runAgent(gmRun([{ api_error: "insufficient_quota" }]), await onKeys(52_000, ["key-b"])));
	assert.equal((await trouble("key-b")).trouble, "no_credit");
});

test("a session whose key file is missing or empty is refused, and an account never changes how it signs in", async () => {
	const d = await onKeys(52_000);
	for (const empty of [() => writeFileSync(join(tmp, "key"), "\n"), () => rmSync(join(tmp, "key"))]) {
		empty();
		const o = await runAgent(gmRun([]), d);
		assert.deepEqual([o.kind, (o as { reason?: string }).reason], ["refused", "no_key"]);
	}
	await assert.rejects(dbLedger(runnerPool, [{ id: "claude-a", tool: "claude-code", order: 1, key_file: join(tmp, "key") }], STAGES), /claude-a is a claude-code account billed as plan/);
	await assert.rejects(dbLedger(runnerPool, [{ id: "key-a", tool: "claude-code", order: 11, home: tmp }], STAGES), /key-a is a claude-code account billed as api_key/);
});

test("new work moves to the next account past 80%, P2 queues and P0 runs when every account is past it, and a limit signal pauses the account until its reset (G-56)", async () => {
	await resetAccounts();
	const reset = new Date(Date.now() + 3 * 86_400_000);
	await s.admin.query("update plan_account set used_bps = 8100, week_resets_at = $1 where id = 'claude-a'", [reset]);
	assert.equal(finished(await runAgent(gmRun([{ print: "x" }], { priority: "P2" }), deps())).account, "claude-b");
	await s.admin.query("update plan_account set used_bps = 8500, week_resets_at = $1", [reset]);
	assert.deepEqual(await runAgent(gmRun([], { priority: "P2" }), deps()), { kind: "queued", reason: "past_switch" });
	const p0 = finished(await runAgent(gmRun([{ print: "x" }], { priority: "P0" }), deps()));
	assert.equal(p0.outcome, "succeeded");
	// A limit-reached signal from the tool pauses its account until the reset it names.
	await resetAccounts();
	const resetsAt = Math.floor(Date.now() / 1000) + 3600;
	const hit = finished(await runAgent(gmRun([{ rate_limit: { status: "rejected", resetsAt, rateLimitType: "five_hour" } }]), deps()));
	assert.equal(hit.account, "claude-a");
	const row = (await s.admin.query("select paused_until from plan_account where id = 'claude-a'")).rows[0];
	assert.equal(row.paused_until.getTime(), resetsAt * 1000);
	assert.equal(finished(await runAgent(gmRun([{ print: "x" }]), deps())).account, "claude-b");
	assert.equal(finished(await runAgent(gmRun([{ print: "x" }]), deps({ now: () => resetsAt * 1000 + 1 }))).account, "claude-a");
	// The week's usage the tool reports lands in the ledger; a suspension takes the account out of routing.
	await resetAccounts();
	const week = Math.floor(Date.now() / 1000) + 5 * 86_400;
	finished(await runAgent(gmRun([{ rate_limit: { status: "allowed", resetsAt: week, rateLimitType: "seven_day", utilization: 0.42 } }, { retry_error: "account_on_hold" }]), deps()));
	assert.deepEqual((await s.admin.query("select used_bps, removed from plan_account where id = 'claude-a'")).rows[0], { used_bps: 4200, removed: "suspended" });
	const usage = (await s.admin.query("select account, priority, estimate_bps, used_bps from plan_usage where run = $1", [p0.run])).rows[0];
	assert.deepEqual(usage, { account: p0.account, priority: "P0", estimate_bps: 20, used_bps: 20 });
});

test("a run starts freely once its evaluation key passed replay, shadow and canary, and an edited skill waits for its own (G-36)", async () => {
	await resetAccounts();
	const evaluated = deps({ evaluated: byRecords(runnerPool, STAGES) });
	assert.equal((await runAgent(gmRun([]), evaluated)).kind, "refused");
	const key = evaluationKey(join(repo, "roles"), gmRun([]), registry.bindings.find((b) => b.tier === "strong" && b.tool === "claude-code")!);
	for (const stage of ["replay", "shadow", "canary"]) await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'gm.daily_review', $2, $3, true, now())", [newId("evaluation"), key, stage]);
	assert.equal(finished(await runAgent(gmRun([{ print: "x" }]), evaluated)).outcome, "succeeded");
	const edited = join(tmp, "roles-edited");
	cpSync(join(repo, "roles"), edited, { recursive: true });
	writeFileSync(join(edited, "gm", "SKILL.md"), `${readFileSync(join(edited, "gm", "SKILL.md"), "utf8")}\n- An edited rule.\n`);
	const r = await runAgent(gmRun([]), { ...evaluated, rolesDir: edited });
	assert.deepEqual([r.kind, (r as { reason: string }).reason], ["refused", "no_evaluation"]);
});

test("a key in its canary starts only as many runs as the policy allows, waits for their verdicts, never counts a session that failed, and a failed canary stops it (G-36)", async () => {
	await resetAccounts();
	const roles = join(tmp, "roles-canary");
	cpSync(join(repo, "roles"), roles, { recursive: true });
	writeFileSync(join(roles, "gm", "SKILL.md"), `${readFileSync(join(roles, "gm", "SKILL.md"), "utf8")}\n- A canary rule.\n`);
	const d = deps({ rolesDir: roles, evaluated: byRecords(runnerPool, STAGES) });
	const key = evaluationKey(roles, gmRun([]), registry.bindings.find((b) => b.tier === "strong" && b.tool === "claude-code")!);
	const record = (stage: string, passed: boolean) => s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'gm.daily_review', $2, $3, $4, now())", [newId("evaluation"), key, stage, passed]);
	const why = async (steps: Record<string, unknown>[] = [{ print: "x" }]) => runAgent(gmRun(steps as never), d).then((r) => ("reason" in r && r.kind !== "finished" ? [r.kind, r.reason] : [r.kind]));
	await record("replay", true);
	await record("shadow", true);
	// A result whose task closed before anyone judged it says nothing of the key, so another run takes its place.
	const closed = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, business, task_type, owner_role, deadline from task where id = $2", [closed, world.task]);
	const unjudged = await runAgent({ ...gmRun([{ tool: "report", input: { kind: "venture.daily_report", body: {} } }]), task: closed }, d);
	assert.ok(unjudged.kind === "finished" && unjudged.outcome === "succeeded");
	await s.admin.query("update task set state = 'cancelled' where id = $1", [closed]);
	// So does a session that failed before it attached one.
	assert.deepEqual([await why([{ fail: true }]), await why(), await why()], [["finished"], ["finished"], ["finished"]]);
	const runs = async () => (await s.admin.query("select outcome from agent_run where evaluation_key = $1 order by started_at, id", [key])).rows.map((r) => r.outcome);
	assert.deepEqual(await runs(), ["succeeded", "failed", "succeeded", "succeeded"], "each run's row names the key it started under");
	assert.deepEqual(await why(), ["queued", "canary_full"]);
	// The start counts them again under its lock, so a run placed before another took the last place never starts.
	const late = { run: newId("agent_run"), task: world.task, role: world.gm, entity: world.entity, business: world.business, keySha256: "0".repeat(64), evaluationKey: key, stage: "canary" as const, sandbox: false, tools: [], account: accounts[0]!.id as never, priority: "P1" as const, estimate_bps: 20, ceiling_micros: null, payload: {} };
	assert.equal(await ledger.start(late, Date.now(), () => true), false);
	assert.equal((await runs()).length, 4);
	assert.equal(await (await dbLedger(runnerPool, accounts, { ...STAGES, canary: { ...STAGES.canary, runs: 3 } })).start(late, Date.now(), () => true), true);
	await s.admin.query("update agent_run set finished_at = now(), outcome = 'failed' where id = $1", [late.run]);
	await record("canary", false);
	assert.deepEqual(await why(), ["refused", "canary_failed"]);
	// adhoc borrows only a finished evaluation: never a key in its canary, nor one that failed it.
	const borrow = (r: RunRequest) => ({ ...r, task_type: "adhoc", borrowed: [{ task_type: r.task_type, task_type_sha256: r.task_type_sha256, tools: r.tools }] });
	const asked = async (e: Awaited<ReturnType<Deps["evaluated"]>>) => runAgent(borrow(gmRun([{ print: "x" }])), { ...d, evaluated: async () => e }).then((r) => (r.kind === "finished" ? r.kind : r.reason));
	assert.deepEqual([await asked({ ok: true, stage: "canary" }), await asked({ ok: true, stage: "shadow" }), await asked({ ok: false, reason: "canary_full" }), await asked({ ok: true, stage: null })], ["no_evaluation", "no_evaluation", "no_evaluation", "finished"]);
});

test("a key with a replay and no shadow runs as trials, only as many as the policy allows, and a failed shadow stops it (G-36)", async () => {
	await resetAccounts();
	const roles = join(tmp, "roles-shadow");
	cpSync(join(repo, "roles"), roles, { recursive: true });
	const binding = registry.bindings.find((b) => b.tier === "strong" && b.tool === "claude-code")!;
	// Each round is a version of its own, so its key starts with a replay and nothing else.
	const version = async (rule: string) => {
		writeFileSync(join(roles, "gm", "SKILL.md"), `${readFileSync(join(repo, "roles", "gm", "SKILL.md"), "utf8")}\n- ${rule}\n`);
		const key = evaluationKey(roles, gmRun([]), binding);
		await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'gm.daily_review', $2, 'replay', true, now())", [newId("evaluation"), key]);
		return key;
	};
	const d = deps({ rolesDir: roles, evaluated: byRecords(runnerPool, STAGES) });
	// A session, and what control records its result came to.
	const why = async (result: boolean | null = null, steps: Record<string, unknown>[] = [{ print: "x" }]) => {
		const r = await runAgent(gmRun(steps as never), d);
		if (r.kind !== "finished") return [r.kind, r.reason];
		if (result !== null) await s.control.query("insert into trial_result (run, n, accepted, reason, recorded_at) values ($1, 1, not $2, 'first', now() - interval '1 minute'), ($1, 2, $2, 'last', now())", [r.run, result]);
		return [r.kind];
	};
	const runs = async (key: string) => (await s.admin.query("select outcome, trial from agent_run where evaluation_key = $1 order by started_at, id", [key])).rows.map((r) => [r.outcome, r.trial]);

	const good = await version("A trial rule.");
	assert.deepEqual([await why(true), await why(false), await why(null, [{ fail: true }]), await why(true)], [["finished"], ["finished"], ["finished"], ["finished"]], "a session that failed takes no trial's place");
	assert.deepEqual(await runs(good), [["succeeded", true], ["succeeded", true], ["failed", true], ["succeeded", true]]);
	assert.deepEqual(await why(), ["queued", "shadow_full"], "enough were accepted, and control has not recorded it yet");
	const started = (await s.admin.query("select payload from event where type = 'agent_run.started' and payload ->> 'evaluation_key' = $1 limit 1", [good])).rows[0].payload;
	assert.equal(started.trial, true);
	// The start counts them again under its lock.
	const late = { run: newId("agent_run"), task: world.task, role: world.gm, entity: world.entity, business: world.business, keySha256: "0".repeat(64), evaluationKey: good, stage: "shadow" as const, sandbox: false, tools: [], account: accounts[0]!.id as never, priority: "P1" as const, estimate_bps: 20, ceiling_micros: null, payload: {} };
	assert.equal(await ledger.start(late, Date.now(), () => true), false);

	// Two of at most three rejected leave no room for two accepted. A trial with no result is one of them.
	const bad = await version("A worse rule.");
	assert.deepEqual([await why(null), await why(false), await why()], [["finished"], ["finished"], ["queued", "shadow_full"]]);
	await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'gm.daily_review', $2, 'shadow', false, now())", [newId("evaluation"), bad]);
	assert.deepEqual(await why(), ["refused", "shadow_failed"]);
});

test("input data beyond the binding's data terms is refused before the session starts (G-37)", async () => {
	const r = await runAgent(gmRun([], { data_classes: ["business_internal", "payment_reference"] }), deps());
	assert.deepEqual([r.kind, (r as { reason: string }).reason], ["refused", "data_terms"]);
});

// A hired worker runs only the task types of its hire, on its hire's route, and when its allowance there is spent
// this week its task waits: queued, with nothing written, until the route's week resets or its GM raises the
// allowance.
test("G-37: a worker's task type outside its hire is refused before any row, it runs only on its hire's route, and a spent allowance makes its task wait until the week resets or the allowance grows", async () => {
	await resetAccounts();
	const route = accounts[1]!.id;
	const [worker, stf, task] = [newId("role"), newId("staffing_request"), newId("task")];
	await s.admin.query("insert into role values ($1, $2, 'worker')", [worker, world.business]);
	await s.admin.query("insert into staffing_request (id, business, requester) values ($1, $2, $3)", [stf, world.business, world.gm]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, business, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, 100, $4, now())", [world.entity, route, world.business, world.gm]);
	await s.admin.query(
		"insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at) values ($1, $2, $3, 'developer', '{dev.fix}', 'strong', $4, 50, 'active', $5, $6, now())",
		[worker, world.entity, world.business, route, world.gm, stf],
	);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, business, task_type, $2, deadline from task where id = $3", [task, worker, world.devTask]);
	const run = (o: Partial<RunRequest> = {}) => runAgent(devRun([{ print: "x" }], { task, role: worker, estimate_bps: 20, ...o }), deps());
	const outcome = async (o: Partial<RunRequest> = {}) => run(o).then((r) => [r.kind, "reason" in r ? r.reason : null]);
	const rows = () => count("select count(*)::int as n from agent_run where role = $1", [worker]);
	assert.deepEqual(await outcome({ task_type: "gm.daily_review" }), ["refused", "outside_hire"]);
	assert.equal(await rows(), 0, "refused before any row");
	// Inside its hire it runs on its hire's route, though the first account has room.
	assert.equal(finished(await run()).account, route);
	finished(await run());
	// 40 of 50 used: a run of 20 would pass the allowance, so the task waits, and nothing is written.
	assert.deepEqual(await outcome(), ["queued", "allowance_spent"]);
	assert.equal(await rows(), 2);
	// The GM raises the allowance: the task runs.
	await s.admin.query("update worker set allowance_bps = 60 where role = $1", [worker]);
	finished(await run());
	assert.deepEqual(await outcome(), ["queued", "allowance_spent"]);
	// The route's week resets: the runs reserved before it no longer count. A finished run's usage is final, so the
	// fixture lifts the trigger to date the runs an hour back.
	await s.admin.query("alter table plan_usage disable trigger user");
	await s.admin.query("update plan_usage set reserved_at = now() - interval '1 hour' where run in (select id from agent_run where role = $1)", [worker]);
	await s.admin.query("alter table plan_usage enable trigger user");
	await s.admin.query("update plan_account set used_bps = 0, week_resets_at = now() + interval '7 days' - interval '1 minute', reported_at = now() where id = $1", [route]);
	finished(await run());
	// A reset more than seven days ahead names no week, so the last seven days count: 80 used, and the task waits.
	await s.admin.query("update plan_account set week_resets_at = now() + interval '30 days' where id = $1", [route]);
	assert.deepEqual(await outcome(), ["queued", "allowance_spent"]);
	// The start checks the allowance again under its lock, so a run placed before another spent the room never starts.
	const late = { run: newId("agent_run"), task, role: worker, entity: world.entity, business: world.business, keySha256: "0".repeat(64), evaluationKey: "e".repeat(64), stage: null, sandbox: true, tools: [], account: route as never, priority: "P1" as const, estimate_bps: 20, ceiling_micros: null, payload: {} };
	assert.equal(await ledger.start(late, Date.now(), () => true), false);
	assert.equal(await rows(), 4);
	await s.admin.query("update task set state = 'cancelled' where id = $1", [task]);
});

// A paused worker keeps its place and resumes without a new decision, so its task waits, queued with nothing written,
// until control makes it active again. A retired worker is terminal and runs nothing, so its run is refused. The
// start reads the state again under its lock.
test("G-37: a paused worker's task waits and a retired worker's run is refused, before any row, and the start checks the state again under its lock", async () => {
	await resetAccounts();
	const route = accounts[1]!.id;
	const [worker, stf, task] = [newId("role"), newId("staffing_request"), newId("task")];
	await s.admin.query("insert into role values ($1, $2, 'worker')", [worker, world.business]);
	await s.admin.query("insert into staffing_request (id, business, requester) values ($1, $2, $3)", [stf, world.business, world.gm]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, business, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, 100, $4, now()) on conflict do nothing", [world.entity, route, world.business, world.gm]);
	// A hire starts active (0024), so the fixture hires it and then pauses it, as control does.
	await s.admin.query(
		"insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at) values ($1, $2, $3, 'developer', '{dev.fix}', 'strong', $4, 30, 'active', $5, $6, now())",
		[worker, world.entity, world.business, route, world.gm, stf],
	);
	await s.admin.query("update worker set state = 'paused' where role = $1", [worker]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, business, task_type, $2, deadline from task where id = $3", [task, worker, world.devTask]);
	const run = () => runAgent(devRun([{ print: "x" }], { task, role: worker, estimate_bps: 20 }), deps());
	const outcome = async () => run().then((r) => [r.kind, "reason" in r ? r.reason : null]);
	const rows = () => count("select count(*)::int as n from agent_run where role = $1", [worker]);
	const late = () => ledger.start({ run: newId("agent_run"), task, role: worker, entity: world.entity, business: world.business, keySha256: "0".repeat(64), evaluationKey: "e".repeat(64), stage: null, sandbox: true, tools: [], account: route as never, priority: "P1", estimate_bps: 20, ceiling_micros: null, payload: {} }, Date.now(), () => true);
	// Paused: the task waits, nothing is written, and a start placed before the pause never starts.
	assert.deepEqual(await outcome(), ["queued", "worker_paused"]);
	assert.equal(await late(), false);
	assert.equal(await rows(), 0);
	// control makes it active again: the same task runs.
	await s.admin.query("update worker set state = 'active' where role = $1", [worker]);
	assert.equal(finished(await run()).account, route);
	assert.equal(await rows(), 1);
	// Retired by its manager: refused before any row, and a start placed before the retirement never starts.
	await s.admin.query("update worker set state = 'retired', retired_at = now(), retired_reason = 'manager' where role = $1", [worker]);
	assert.deepEqual(await outcome(), ["refused", "worker_retired"]);
	assert.equal(await late(), false);
	assert.equal(await rows(), 1);
	await s.admin.query("update task set state = 'cancelled' where id = $1", [task]);
});

// A retirement that commits after the runner's check and before the run's start, with room left in the allowance, is
// caught by the start's own read under its lock: nothing starts.
test("G-37: a worker retired between the runner's check and the start's lock never starts, and its run is refused worker_retired", async () => {
	await resetAccounts();
	const route = accounts[1]!.id;
	const [worker, stf, task] = [newId("role"), newId("staffing_request"), newId("task")];
	await s.admin.query("insert into role values ($1, $2, 'worker')", [worker, world.business]);
	await s.admin.query("insert into staffing_request (id, business, requester) values ($1, $2, $3)", [stf, world.business, world.gm]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, business, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, 100, $4, now()) on conflict do nothing", [world.entity, route, world.business, world.gm]);
	await s.admin.query(
		"insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at) values ($1, $2, $3, 'developer', '{dev.fix}', 'strong', $4, 40, 'active', $5, $6, now())",
		[worker, world.entity, world.business, route, world.gm, stf],
	);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, business, task_type, $2, deadline from task where id = $3", [task, worker, world.devTask]);
	// The manager retires the worker once the runner has read it active, just before the start takes its lock.
	const retiring: Ledger = {
		...ledger,
		start: async (st, now, holds) => {
			await s.admin.query("update worker set state = 'retired', retired_at = now(), retired_reason = 'manager' where role = $1", [worker]);
			return ledger.start(st, now, holds);
		},
	};
	const r = await runAgent(devRun([{ print: "x" }], { task, role: worker, estimate_bps: 20 }), deps({ ledger: retiring }));
	assert.deepEqual([r.kind, "reason" in r ? r.reason : null], ["refused", "worker_retired"]);
	assert.equal(await count("select count(*)::int as n from agent_run where role = $1", [worker]), 0);
	await s.admin.query("update task set state = 'cancelled' where id = $1", [task]);
});

test("the mail.send tool writes the drafted body into the mail_body store, keyed by its SHA-256, and the request names that hash", async () => {
	await resetAccounts();
	mailDrafts = [];
	const body = "Thanks for writing. Your refund is on its way.";
	const draft = { kind: "mail.send", business: world.business, to: { customer: "cus_1" }, data: ["customer_personal"], expires_at: "2026-12-08T00:00:00Z" };
	const o = finished(await runAgent(gmRun([{ tool: "request_action", input: { draft, body } }]), deps()));
	assert.equal(o.outcome, "succeeded");
	assert.deepEqual((await s.admin.query("select body from mail_body where sha256 = $1", [sha256(body)])).rows, [{ body }]);
	assert.deepEqual(mailDrafts, [{ entity: world.entity, ...draft, body_sha256: sha256(body) }]);
	const wrong = finished(await runAgent(gmRun([{ tool: "request_action", input: { draft: { ...draft, body_sha256: "0".repeat(64) }, body } }]), deps()));
	assert.match(transcriptOf(wrong.run), /body_mismatch/);
	assert.equal(mailDrafts.length, 1);
});

test("control answers a tool call only for its own live run: a wrong key, a finished run and an ungranted tool are refused and recorded", async () => {
	const o = finished(await runAgent(gmRun([{ tool: "submit", input: { record: {} } }], { tools: ["query", "report"] }), deps()));
	const ev = (await events(o.run)).filter((e) => e.type === "agent.tool_called");
	assert.deepEqual(ev.map((e) => [e.payload.tool, e.payload.allowed, e.payload.reason]), [["submit", false, "not_granted"]]);
	const tools = toolServer({ pool: s.control, authority: null, now: () => new Date().toISOString() as Instant });
	const late = await tools.call({ run: o.run, key: "a".repeat(64), tool: "query", input: { view: "task" } });
	assert.deepEqual([late.ok, (late as { refused: string }).refused], [false, "bad_key"]);
	assert.deepEqual(await tools.hook({ run: o.run, key: "a".repeat(64), event: "PreToolUse", tool: "Bash", input: {} }), { allowed: false, reason: "bad_key" });
	// The run's own key no longer opens it once the run finished.
	const key = "c".repeat(64);
	await s.admin.query("alter table agent_run disable trigger agent_run_final");
	await s.admin.query("update agent_run set tool_key_sha256 = $2 where id = $1", [o.run, sha256(key)]);
	await s.admin.query("alter table agent_run enable trigger agent_run_final");
	const after = await tools.call({ run: o.run, key, tool: "query", input: { view: "task" } });
	assert.deepEqual([after.ok, (after as { refused: string }).refused], [false, "run_finished"]);
	assert.deepEqual(await tools.hook({ run: o.run, key, event: "PreToolUse", tool: "Bash", input: {} }), { allowed: false, reason: "run_finished" });
	// Each refusal is recorded against the run it named, the hook's as the MCP calls'. A run id that names no run has
	// nothing to record against.
	const refused = (await events(o.run)).filter((e) => e.type === "agent.tool_called").map((e) => [e.payload.via, e.payload.tool, e.payload.allowed, e.payload.reason]);
	assert.deepEqual(refused, [["mcp", "submit", false, "not_granted"], ["mcp", "query", false, "bad_key"], ["hook", "Bash", false, "bad_key"], ["mcp", "query", false, "run_finished"], ["hook", "Bash", false, "run_finished"]]);
	const unknown = newId("agent_run");
	assert.deepEqual(await tools.hook({ run: unknown, key, event: "PreToolUse", tool: "Bash", input: {} }), { allowed: false, reason: "unknown_run" });
	assert.deepEqual(await events(unknown), []);
});

test("the evaluation runner runs a set's cases on the candidate, judges them, and records each stage, after which the runner runs it (G-36)", async () => {
	await resetAccounts();
	const roles = join(tmp, "roles-eval");
	cpSync(join(repo, "roles"), roles, { recursive: true });
	writeFileSync(join(roles, "gm", "SKILL.md"), `${readFileSync(join(roles, "gm", "SKILL.md"), "utf8")}\n- A candidate rule.\n`);
	const evaluated = deps({ rolesDir: roles, evaluated: byRecords(runnerPool, STAGES) });
	const good = { kind: "venture.daily_report", body: { state: "operating" } };
	const cases = [1, 2].map((i) => ({ name: `case ${i}`, request: gmRun([{ tool: "report", input: good }]) }));
	const recorded: string[] = [];
	const record = async (e: { key: string; stage: string; passed: boolean }) => {
		recorded.push(`${e.stage} ${e.passed}`);
		await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'gm.daily_review', $2, $3, $4, now())", [newId("evaluation"), e.key, e.stage, e.passed]);
	};
	const accept = async (_c: unknown, o: Awaited<ReturnType<typeof runAgent>>) => o.kind === "finished" && (await s.admin.query("select from task_report where run = $1 and kind = 'venture.daily_report'", [o.run])).rowCount === 1;
	// A set's cases share one version of the task type's files, so one key covers them all.
	await assert.rejects(evaluate({ stage: "replay", tool: "claude-code", cases: [...cases, { name: "edited", request: gmRun([], { task_type_sha256: "1".repeat(64) }) }], pass_bps: 9500, deps: evaluated, accept, record }), /share one skill, task type/);
	const failing = await evaluate({ stage: "replay", tool: "claude-code", cases: [...cases, { name: "bad", request: gmRun([{ fail: true }]) }], pass_bps: 9500, deps: evaluated, accept, record });
	assert.equal(failing.passed, false);
	for (const stage of ["replay", "shadow", "canary"] as const) assert.equal((await evaluate({ stage, tool: "claude-code", cases, pass_bps: 9500, deps: evaluated, accept, record })).passed, true);
	assert.deepEqual(recorded, ["replay false", "replay true", "shadow true", "canary true"]);
	assert.equal(finished(await runAgent(gmRun([{ print: "x" }]), evaluated)).outcome, "succeeded");
});

test("control answers no call whose rows did not commit, though serving it worked: the call's row or its answer's (G-70)", async () => {
	const o = finished(await runAgent(gmRun([{ print: "x" }]), deps()));
	const key = "b".repeat(64);
	await reopen(o.run, key);
	const tools = toolServer({ pool: s.control, authority: null, now: () => new Date().toISOString() as Instant });
	const srv = await tools.listen(0);
	try {
		for (const type of ["agent.tool_called", "agent.tool_answered"]) {
			await s.admin.query("update event_type set inserter = 'office_runner' where type = $1", [type]);
			try {
				await assert.rejects(tools.call({ run: o.run, key, tool: "report", input: { kind: "venture.daily_report", body: { state: type } } }), Unrecorded, type);
				const res = await fetch(`http://127.0.0.1:${port(srv)}/tool`, { method: "POST", body: JSON.stringify({ run: o.run, key, tool: "query", input: { view: "task" } }) });
				assert.equal(res.status, 503, type);
				assert.deepEqual(await res.json(), { error: "unrecorded" });
			} finally {
				await s.admin.query("update event_type set inserter = 'office_control' where type = $1", [type]);
			}
		}
	} finally {
		srv.close();
	}
	assert.equal(await count("select count(*)::int as n from task_report where run = $1", [o.run]), 0);
	assert.equal(await count("select count(*)::int as n from event where type like 'agent.tool_%' and payload ->> 'run' = $1", [o.run]), 0);
});

test("an action whose agent.tool_called row cannot commit does not happen: a report, a mail.send and a request through authority (G-70)", async () => {
	await resetAccounts();
	const o = finished(await runAgent(gmRun([{ print: "x" }]), deps()));
	const key = "e".repeat(64);
	await reopen(o.run, key);
	const [owner, signing] = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
	const a = authority({ pool: s.control, entity: world.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
	const tools = toolServer({ pool: s.control, authority: a, now: () => new Date().toISOString() as Instant });
	const body = `A reply that must not be stored, for ${o.run}.`;
	const wind = { kind: "venture.wind_down", entity: world.entity, business: world.business, reason: `thesis falsified, ${o.run}`, expires_at: inAWeek() };
	const calls: [string, Record<string, unknown>][] = [
		["report", { kind: "venture.daily_report", body: { state: "unrecorded" } }],
		["request_action", { draft: { kind: "mail.send", entity: world.entity, business: world.business, to: { customer: "cus_1" }, data: ["customer_personal"], expires_at: inAWeek() }, body }],
		["request_action", { draft: wind }],
	];
	// The database refuses control's agent.tool_called row, as it would for any append that cannot commit.
	await s.admin.query("update event_type set inserter = 'office_runner' where type = 'agent.tool_called'");
	try {
		for (const [tool, input] of calls) await assert.rejects(tools.call({ run: o.run, key, tool, input }), Unrecorded, tool);
	} finally {
		await s.admin.query("update event_type set inserter = 'office_control' where type = 'agent.tool_called'");
	}
	const effects = async () => ({
		task_report: await count("select count(*)::int as n from task_report where run = $1", [o.run]),
		mail_body: await count("select count(*)::int as n from mail_body where sha256 = $1", [sha256(body)]),
		action_request: await count("select count(*)::int as n from action_request where action ->> 'reason' = $1", [wind.reason]),
		tool_called: await count("select count(*)::int as n from event where type = 'agent.tool_called' and payload ->> 'run' = $1", [o.run]),
	});
	assert.deepEqual(await effects(), { task_report: 0, mail_body: 0, action_request: 0, tool_called: 0 });
	// With the row able to commit, the same request records, so the path above was a live one.
	const ok = await tools.call({ run: o.run, key, tool: "request_action", input: { draft: wind } });
	assert.equal(ok.ok, true, JSON.stringify(ok));
	assert.deepEqual(await effects(), { task_report: 0, mail_body: 0, action_request: 1, tool_called: 1 });
});

// A run of `role` opened straight in agent_run under `key`, as the runner's start would, so a test can call control as it.
async function openRun(role: string, key: string, sandbox = false) {
	const run = newId("agent_run");
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, $6, $7)", [run, world.task, role, world.entity, sha256(key), sandbox, ALL]);
	return run;
}
const now = () => new Date().toISOString() as Instant;
const topSeq = async () => Number((await s.admin.query("select coalesce(max(seq), 0) as n from event where chain = 'general'")).rows[0].n);
// The runner's end of a run that openRun opened.
const finishRun = (run: string, by = ledger) => by.finish({ run, role: world.gm, entity: world.entity, business: world.business, task: world.task, account: "claude-a" as never, transcript_sha256: null, outcome: "succeeded", used_bps: 0, cost_micros: null, answered: false, signals: [], payload: { run, outcome: "succeeded" } });
// `pool`, whose transactions run each statement through `query`, given the client it would run on.
const through = (pool: pg.Pool, query: (c: pg.PoolClient, sql: string, p?: unknown[]) => Promise<unknown>) =>
	({
		query: (sql: string, p?: unknown[]) => pool.query(sql, p),
		connect: async () => {
			const c = await pool.connect();
			return new Proxy(c, {
				get(t, k) {
					if (k === "query") return (sql: string, p?: unknown[]) => query(t, sql, p);
					const v = (t as never)[k];
					return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
				},
			});
		},
	}) as unknown as pg.Pool;
// Whether a connection of `user` to the test's database waits on a lock.
const waitsOnLock = async (user: string) => (await count("select count(*)::int as n from pg_stat_activity where datname = current_database() and usename = $1 and wait_event_type = 'Lock'", [user])) > 0;
// `pool` with each commit held until `go()` answers true, or for 10 s at most; `held` resolves once a commit waits.
function holdingCommits(pool: pg.Pool, go: () => Promise<boolean>) {
	let reached = () => {};
	const held = new Promise<void>((r) => (reached = r));
	const holding = through(pool, async (c, sql, p) => {
		if (sql === "commit") {
			reached();
			for (const end = Date.now() + 10_000; Date.now() < end && !(await go()); ) await delay(10);
		}
		return c.query(sql, p);
	});
	return { held, pool: holding };
}
// authority on control's pool, with fresh keys.
const realAuthority = () => {
	const [owner, signing] = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
	return authority({ pool: s.control, entity: world.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating, claims: async () => new Map() });
};

test("a call through authority commits nothing unless both its rows do: a GM's wind-down request and the CEO's decision, with either row refused (G-70)", async () => {
	const a = realAuthority();
	const ceoRole = newId("role");
	await s.admin.query("insert into role values ($1, null, 'ceo')", [ceoRole]);
	await s.admin.query("insert into delegation (id, role, kind, scope, limits, version, signature, revoked) values ($1, $2, 'spend', '{}', '{}', 1, 'fixture', false)", [newId("delegation"), ceoRole]);
	const key = "9".repeat(64);
	const [gm, ceo] = [await openRun(world.gm, key), await openRun(ceoRole, key)];
	// A wind-down the GM filed earlier, routed to the CEO, for the CEO's run to decide.
	const filed = await a.submit({ requester: world.gm as never, task: world.task as never, draft: { kind: "venture.wind_down", entity: world.entity, business: world.business, reason: `filed for ${ceo}`, expires_at: inAWeek() }, at: now() });
	assert.equal(filed.ok, true, JSON.stringify(filed));
	const request = (filed as { value: { request: string } }).value.request;
	const wind = { kind: "venture.wind_down", entity: world.entity, business: world.business, reason: `asked by ${gm}`, expires_at: inAWeek() };
	const calls = [
		[gm, "request_action", { draft: wind }],
		[ceo, "decide", { request, decision: { outcome: "rejected", reason: "fixture" } }],
	] as const;
	const tools = toolServer({ pool: s.control, authority: a, now });
	const effects = async () => ({
		request: await count("select count(*)::int as n from action_request where action ->> 'reason' = $1", [wind.reason]),
		decision: await count("select count(*)::int as n from decision where action_request = $1", [request]),
		rows: await count("select count(*)::int as n from event where type like 'agent.tool_%' and payload ->> 'run' = any($1)", [[gm, ceo]]),
	});
	for (const type of ["agent.tool_called", "agent.tool_answered"]) {
		await s.admin.query("update event_type set inserter = 'office_runner' where type = $1", [type]);
		try {
			for (const [run, tool, input] of calls) await assert.rejects(tools.call({ run, key, tool, input }), Unrecorded, `${tool} with ${type} refused`);
		} finally {
			await s.admin.query("update event_type set inserter = 'office_control' where type = $1", [type]);
		}
		assert.deepEqual(await effects(), { request: 0, decision: 0, rows: 0 }, `${type} refused`);
	}
	// With both rows able to commit, each call records once, and its effect's events sit between its two rows.
	for (const [run, tool, input] of calls) {
		const from = await topSeq();
		const r = await tools.call({ run, key, tool, input });
		assert.equal(r.ok, true, JSON.stringify(r));
		const chain = (await s.admin.query("select type, payload ->> 'run' as run from event where chain = 'general' and seq > $1 order by seq", [from])).rows;
		assert.deepEqual([chain[0]?.type, chain[0]?.run, chain.at(-1)?.type, chain.at(-1)?.run], ["agent.tool_called", run, "agent.tool_answered", run], JSON.stringify(chain));
		assert.ok(chain.length > 2 && chain.slice(1, -1).every((e) => !e.type.startsWith("agent.")), `${tool}: ${JSON.stringify(chain)}`);
	}
	assert.deepEqual(await effects(), { request: 1, decision: 1, rows: 4 });
});

test("a call or hook that reaches control while its run's end is in flight waits for the end, and is refused: nothing a run does commits after agent_run.finished (G-70)", async () => {
	const key = "7".repeat(64);
	const tools = toolServer({ pool: s.control, authority: realAuthority(), now });
	const acts: Record<string, (run: string) => Promise<object>> = {
		report: (run) => tools.call({ run, key, tool: "report", input: { kind: "venture.daily_report", body: { state: "late" } } }),
		request_action: (run) => tools.call({ run, key, tool: "request_action", input: { draft: { kind: "venture.wind_down", entity: world.entity, business: world.business, reason: `asked by ${run}`, expires_at: inAWeek() } } }),
		hook: (run) => tools.hook({ run, key, event: "PreToolUse", tool: "Bash", input: { command: "id" } }),
	};
	const got: Record<string, unknown> = {};
	for (const [what, act] of Object.entries(acts)) {
		const run = await openRun(world.gm, key, true);
		// The runner's end has set finished_at, written agent_run.finished and taken the chain heads when its commit waits,
		// until the call waits on a lock or is done. control read the run as open before that end committed.
		let done = false;
		const end = holdingCommits(runnerPool, async () => done || (await waitsOnLock("office_control")));
		const ending = finishRun(run, await dbLedger(end.pool, [], STAGES));
		await end.held;
		const answer = (await act(run).finally(() => (done = true))) as { refused?: string; reason?: string };
		await ending;
		const ev = await events(run);
		got[what] = {
			answer: answer.refused ?? answer.reason,
			// Everything recorded for the run after its end: the call's refusal only.
			after: ev.slice(ev.findIndex((e) => e.type === "agent_run.finished") + 1).map((e) => (e.payload.via ? [e.type, e.payload.via, e.payload.allowed, e.payload.reason] : [e.type])),
			effects: await count("select ((select count(*) from task_report where run = $1) + (select count(*) from action_request where action ->> 'reason' = $2))::int as n", [run, `asked by ${run}`]),
		};
	}
	const refusal = (via: string) => ({ answer: "run_finished", after: [["agent.tool_called", via, false, "run_finished"], ...(via === "mcp" ? [["agent.tool_answered"]] : [])], effects: 0 });
	assert.deepEqual(got, { report: refusal("mcp"), request_action: refusal("mcp"), hook: refusal("hook") });
});

// Runs end at random moments while their reports, wind-down requests and hooks reach
// control, beside plain authority submits.
test("calls and hooks racing their runs' ends: each is answered before agent_run.finished or refused after it, and no answered effect is lost (G-70)", async () => {
	await resetAccounts();
	// control's own pool, with each lock wait capped, so a call that waits on its own transaction's locks fails the test
	// in bounded time instead of holding the chain heads from every later test.
	const u = new URL(s.url);
	u.username = "office_control";
	const pool = new pg.Pool({ connectionString: u.toString(), max: 40, options: "-c lock_timeout=10s" });
	const a = realAuthority();
	const tools = toolServer({ pool, authority: a, now });
	const key = "3".repeat(64);
	const tally: Record<string, number> = {};
	const bump = (k: string) => (tally[k] = (tally[k] ?? 0) + 1);
	const errors: string[] = [];
	const bad: string[] = [];
	const failed = (what: string) => (e: unknown) => errors.push(`${what}: ${(e as Error).message}`);
	for (let round = 0; round < 8; round++) {
		const runs = await Promise.all([1, 2, 3, 4].map(() => openRun(world.gm, key, true)));
		const answered = new Map(runs.map((r) => [r, { reports: 0, winds: 0 }]));
		const work: Promise<unknown>[] = [];
		for (const run of runs) {
			for (let j = 0; j < 5; j++) {
				work.push(tools.call({ run, key, tool: "report", input: { kind: "venture.daily_report", body: { round, j } } }).then((r) => (r.ok ? answered.get(run)!.reports++ : bump(`report ${(r as { refused: string }).refused}`)), failed("report")));
				const draft = { kind: "venture.wind_down", entity: world.entity, business: world.business, reason: `race ${run} ${j}`, expires_at: inAWeek() };
				work.push(tools.call({ run, key, tool: "request_action", input: { draft } }).then((r) => (r.ok ? answered.get(run)!.winds++ : bump(`wind ${(r as { refused: string }).refused}`)), failed("wind")));
				work.push(tools.hook({ run, key, event: "PreToolUse", tool: "Bash", input: { command: `echo ${j}` } }).then((h) => bump(`hook ${h.allowed ? "allowed" : h.reason}`), failed("hook")));
			}
			work.push(delay(Math.floor(Math.random() * 25)).then(() => finishRun(run), failed("finish")));
		}
		for (let k = 0; k < 2; k++) {
			const draft = { kind: "venture.wind_down", entity: world.entity, business: world.business, reason: `race plain ${round} ${k} ${Date.now()}`, expires_at: inAWeek() };
			work.push(a.submit({ requester: world.gm as never, task: world.task as never, draft, at: now() }).then((r) => bump(`plain submit ${r.ok ? "ok" : (r as { reason: string }).reason}`), failed("submit")));
		}
		await Promise.all(work);
		for (const run of runs) {
			const ev = await events(run);
			const end = ev.findIndex((e) => e.type === "agent_run.finished");
			const called = ev.filter((e) => e.type === "agent.tool_called");
			if (end < 0) bad.push(`${run}: no agent_run.finished`);
			// A call's two rows commit in one transaction, so an allowed agent.tool_called row places both.
			if (called.some((e) => e.payload.allowed && ev.indexOf(e) > end)) bad.push(`${run}: an allowed call after agent_run.finished`);
			if (called.some((e) => e.payload.reason === "run_finished" && ev.indexOf(e) < end)) bad.push(`${run}: run_finished before agent_run.finished`);
			const kept = { reports: await count("select count(*)::int as n from task_report where run = $1", [run]), winds: await count("select count(*)::int as n from action_request where action ->> 'reason' like $1", [`race ${run} %`]) };
			if (JSON.stringify(kept) !== JSON.stringify(answered.get(run))) bad.push(`${run}: ${JSON.stringify(kept)} recorded for ${JSON.stringify(answered.get(run))} answered`);
			if (called.filter((e) => e.payload.via === "mcp").length !== ev.filter((e) => e.type === "agent.tool_answered").length) bad.push(`${run}: an MCP call without its answer row`);
		}
		if (errors.length) break;
	}
	await close(pool);
	// Each chain's events follow on from one another: no seq skipped and no prev_hash other than the event before's hash.
	const breaks = await count(
		`select count(*)::int as n from (select seq, prev_hash, lag(hash) over (partition by chain order by seq) as before, lag(seq) over (partition by chain order by seq) as pseq from event) x
		where pseq is not null and (prev_hash is distinct from before or seq <> pseq + 1)`,
		[],
	);
	assert.deepEqual({ errors, bad, breaks }, { errors: [], bad: [], breaks: 0 }, JSON.stringify(tally));
	await resetAccounts();
});

test("a run's end waits for a call that control found open, so the call's rows come before agent_run.finished (G-70)", async () => {
	const key = "4".repeat(64);
	const run = await openRun(world.gm, key);
	// Just before the call writes its first row, the runner finishes the run. The call goes on once that finish is done
	// or waits on a lock.
	let ending: Promise<void> | null = null;
	const pool = through(s.control, async (c, sql, p) => {
		if (!ending && sql.includes("append_event")) {
			let done = false;
			ending = finishRun(run).finally(() => (done = true));
			while (!done && !(await waitsOnLock("office_runner"))) await delay(10);
		}
		return c.query(sql, p);
	});
	const answer = await toolServer({ pool, authority: null, now }).call({ run, key, tool: "report", input: { kind: "venture.daily_report", body: { state: "in time" } } });
	await ending;
	assert.deepEqual([answer.ok, (await events(run)).map((e) => e.type)], [true, ["agent.tool_called", "agent.tool_answered", "agent_run.finished"]]);
});

test("decide on an id that names no action request is refused as unknown_request, and recorded like any refusal", async () => {
	const key = "6".repeat(64);
	const run = await openRun(world.gm, key);
	const tools = toolServer({ pool: s.control, authority: { decide: async () => ({ ok: false, reason: "wrong_state" }) } as never, now });
	const answers: { ok: boolean; refused?: string }[] = [];
	for (const request of [newId("action_request"), "nope", 42]) answers.push(await tools.call({ run, key, tool: "decide", input: { request, decision: { outcome: "rejected", reason: "x" } } }));
	assert.deepEqual(answers.map((r) => r.refused), ["unknown_request", "unknown_request", "unknown_request"]);
	const rows = (await events(run)).map((e) => e.type);
	assert.deepEqual(rows, ["agent.tool_called", "agent.tool_answered", "agent.tool_called", "agent.tool_answered", "agent.tool_called", "agent.tool_answered"]);
});

test("a call whose transaction fails to commit gets no answer: the endpoint answers 503 and nothing of the call stays (G-70)", async () => {
	const key = "5".repeat(64);
	const run = await openRun(world.gm, key);
	// control's database takes every statement of the call and then fails its commit.
	const failingCommit = through(s.control, (c, sql, p) => (sql === "commit" ? Promise.reject(new Error("fixture: the commit failed")) : c.query(sql, p)));
	const srv = await toolServer({ pool: failingCommit, authority: null, now }).listen(0);
	try {
		const res = await fetch(`http://127.0.0.1:${port(srv)}/tool`, { method: "POST", body: JSON.stringify({ run, key, tool: "report", input: { kind: "venture.daily_report", body: { state: "uncommitted" } } }) });
		assert.deepEqual([res.status, await res.json()], [503, { error: "unrecorded" }]);
	} finally {
		srv.close();
	}
	assert.equal(await count("select count(*)::int as n from task_report where run = $1", [run]), 0);
	assert.deepEqual(await events(run), []);
});

test("office_runner cannot rewrite a finished run's usage, nor bring a warned or suspended account back into routing", async () => {
	await resetAccounts();
	const o = finished(await runAgent(gmRun([{ print: "x" }]), deps()));
	await assert.rejects(runnerPool.query("update plan_usage set used_bps = 0 where run = $1", [o.run]), /final/);
	await assert.rejects(runnerPool.query("delete from plan_usage where run = $1", [o.run]), /permission denied/);
	for (const removed of ["warned", "suspended"]) {
		await resetAccounts();
		await runnerPool.query("update plan_account set removed = $1 where id = 'claude-b'", [removed]);
		await assert.rejects(runnerPool.query("update plan_account set removed = null where id = 'claude-b'"), /owner/, removed);
	}
	await resetAccounts();
});

test("two runs placed at the same time never push an account past its class's cap: the start checks again under a lock, counting the runs the tool's report may not cover (G-56)", async () => {
	await resetAccounts();
	const reset = new Date(Date.now() + 3 * 86_400_000);
	await s.admin.query("update plan_account set used_bps = 9485, week_resets_at = $1, reported_at = now() where tool = 'claude-code'", [reset]);
	const runs = await Promise.all([1, 2].map(() => runAgent(gmRun([{ print: "x" }], { priority: "P1", estimate_bps: 10 }), deps())));
	assert.deepEqual(runs.map((r) => finished(r).account).sort(), ["claude-a", "claude-b"], "9485 + 10 + 10 is past p0_p1_only_at_bps");
	await resetAccounts();
});

test("a start that finds another start in flight waits for its lock on the accounts, and then counts that run's reservation (G-56)", async () => {
	const held = { id: "held", tool: "claude-code" as const, order: 98, home: join(tmp, "accounts", "held") };
	// The first start has written its run and reservation when its commit waits, until the second waits on a lock or is
	// done. Each start places its run only when it finds no other run's reservation on the account.
	let done = false;
	const first = holdingCommits(runnerPool, async () => done || (await waitsOnLock("office_runner")));
	const alone = (all: { agent_bps: number }[]) => all[0]!.agent_bps === 0;
	const start = async (l: Ledger) => {
		const run = newId("agent_run");
		return l.start({ run, task: world.task, role: world.gm, entity: world.entity, business: world.business, keySha256: sha256(run), evaluationKey: "e".repeat(64), stage: null, sandbox: false, tools: [], account: held.id as never, priority: "P1", estimate_bps: 10, ceiling_micros: null, payload: { run } }, Date.now(), alone);
	};
	const one = start(await dbLedger(first.pool, [held], STAGES));
	await first.held;
	const two = await start(await dbLedger(runnerPool, [held], STAGES)).finally(() => (done = true));
	assert.deepEqual([await one, two], [true, false]);
	await resetAccounts();
});

test("an account's agent usage counts only the runs of its current week (G-56)", async () => {
	const home = join(tmp, "accounts", "week");
	mkdirSync(home, { recursive: true });
	const weekly = await dbLedger(runnerPool, [{ id: "week", tool: "codex", order: 99, home }], STAGES);
	const used = async (bps: number, daysAgo: number) => {
		const run = newId("agent_run");
		await s.admin.query("insert into agent_run (id, task, role) values ($1, $2, $3)", [run, world.task, world.gm]);
		await s.admin.query("insert into plan_usage (run, account, priority, estimate_bps, used_bps, reserved_at) values ($1, 'week', 'P1', $2, $2, now() - $3 * interval '1 day')", [run, bps, daysAgo]);
		return run;
	};
	await used(4000, 8);
	await used(1000, 6);
	const open = await used(300, 1);
	const week = async () => (await weekly.accounts(Date.now()))[0]!;
	// With no report, the week is the last seven days.
	assert.equal((await week()).agent_bps, 1300);
	// With a report, the week ends at the reset the tool named: here it started five days ago.
	await s.admin.query("update plan_account set used_bps = 500, week_resets_at = now() + interval '2 days', reported_at = now() where id = 'week'");
	assert.equal((await week()).agent_bps, 300);
	// A run still going when the report came may not be in it, so it counts on top; one that ended before is in it.
	assert.equal((await week()).since_report_bps, 300);
	await s.admin.query("update agent_run set finished_at = now() - interval '1 hour' where id = $1", [open]);
	assert.equal((await week()).since_report_bps, 0);
	// One that ended after the report came may not be in it either.
	await s.admin.query("update plan_account set reported_at = now() - interval '2 hours' where id = 'week'");
	assert.equal((await week()).since_report_bps, 300);
	// A reset more than seven days ahead names no week: the week is the last seven days, as with no report, so the
	// ledger still counts the account's own runs.
	await s.admin.query("update plan_account set week_resets_at = now() + interval '30 days' where id = 'week'");
	assert.equal((await week()).agent_bps, 1300);
	// A reset just inside seven days names a week that began a minute ago, which holds none of these runs.
	await s.admin.query("update plan_account set week_resets_at = now() + interval '7 days' - interval '1 minute' where id = 'week'");
	assert.equal((await week()).agent_bps, 0);
	// A reset exactly seven days ahead still names a week, as usage.ts weekStart does, and that week begins now.
	const t = Date.now();
	await s.admin.query("update plan_account set week_resets_at = $1 where id = 'week'", [new Date(t + 7 * 86_400_000)]);
	assert.equal((await weekly.accounts(t))[0]!.agent_bps, 0);
});

test("the evaluation key covers everything a run loads: COMMON.md, the skill, the tools, the binding's model, agent model and effort, and the third-party pins (G-36)", async () => {
	await resetAccounts();
	const roles = join(tmp, "roles-key");
	cpSync(join(repo, "roles"), roles, { recursive: true });
	const evaluated = deps({ rolesDir: roles, evaluated: byRecords(runnerPool, STAGES) });
	const record = async (e: { key: string; stage: string; passed: boolean }) => {
		await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'dev.fix', $2, $3, $4, now())", [newId("evaluation"), e.key, e.stage, e.passed]);
	};
	const cases = [{ name: "dev", request: devRun([{ print: "x" }]) }];
	for (const stage of ["replay", "shadow", "canary"] as const) assert.equal((await evaluate({ stage, tool: "claude-code", cases, pass_bps: 10_000, deps: evaluated, accept: async () => true, record })).passed, true);
	assert.equal(finished(await runAgent(devRun([{ print: "x" }]), evaluated)).outcome, "succeeded");
	const waits = async (what: string, o: Promise<RunOutcome>) => {
		const r = await o;
		assert.deepEqual([r.kind, (r as { reason?: string }).reason], ["refused", "no_evaluation"], `a run with a changed ${what} ran on the old key`);
	};
	const copy = (name: string, edit: (dir: string) => void) => {
		const dir = join(tmp, `roles-key-${name}`);
		cpSync(roles, dir, { recursive: true });
		edit(dir);
		return dir;
	};
	const rebind = (f: (b: (typeof registry.bindings)[number]) => object) => parseRegistry({ api_key_route: { enabled: false }, bindings: registry.bindings.map((b) => ({ ...b, ...f(b) })) });
	await waits("tool list", runAgent(devRun([{ print: "x" }], { tools: ["query", "report"] }), evaluated));
	await waits("effort", runAgent(devRun([{ print: "x" }]), { ...evaluated, registry: rebind(() => ({ effort: "low" })) }));
	await waits("agent model", runAgent(devRun([{ print: "x" }]), { ...evaluated, registry: rebind((b) => ({ agent_model: `${b.agent_model}-next` })) }));
	await waits("COMMON.md", runAgent(devRun([{ print: "x" }]), { ...evaluated, rolesDir: copy("common", (d) => writeFileSync(join(d, "COMMON.md"), `${readFileSync(join(d, "COMMON.md"), "utf8")}\n- An edited rule.\n`)) }));
	// pstack moved to another commit, whose copy the image holds.
	const pstack = thirdParty.find((t) => t.name === "pstack")!;
	const moved = "0".repeat(40);
	cpSync(join(tmp, "third", "pstack", pstack.commit), join(tmp, "third", "pstack", moved), { recursive: true });
	const pinned = copy("pin", (d) => writeFileSync(join(d, "third-party.json"), readFileSync(join(d, "third-party.json"), "utf8").replace(pstack.commit, moved)));
	await waits("third-party pin", runAgent(devRun([{ print: "x" }]), { ...evaluated, rolesDir: pinned }));
});

test("in a sandbox, a hook that cannot answer blocks the call, since only exit 2 blocks unless the hook sets onFailure to block", async () => {
	const bins = { "claude-code": join(tmp, "bin-broken", "claude"), codex: join(tmp, "bin-broken", "codex") };
	const o = finished(await runAgent(devRun([{ builtin: "Bash", input: { command: "id" } }, { subagent: "anything" }]), deps({ bins })));
	const t = transcriptOf(o.run);
	assert.ok(t.includes("denied Bash") && t.includes("denied Agent"), "a hook that cannot start let a call run");
	assert.ok(!t.includes("ran Bash") && !t.includes("subagent says"));
});

test("the sandbox hook denies a run that is not sandboxed, and records the denial", async () => {
	const o = finished(await runAgent(gmRun([{ print: "x" }]), deps()));
	const key = "f".repeat(64);
	await reopen(o.run, key);
	const tools = toolServer({ pool: s.control, authority: null, now: () => new Date().toISOString() as Instant });
	assert.deepEqual(await tools.hook({ run: o.run, key, event: "PreToolUse", tool: "Bash", input: { command: "id" } }), { allowed: false, reason: "not_sandboxed" });
	const hooks = (await events(o.run)).filter((e) => e.type === "agent.tool_called" && e.payload.via === "hook");
	assert.deepEqual(hooks.map((e) => [e.payload.tool, e.payload.allowed, e.payload.reason]), [["Bash", false, "not_sandboxed"]]);
});

test("outside a sandbox, a session whose first event shows a built-in tool is stopped, whatever its command line said", async () => {
	await resetAccounts();
	const bins = { "claude-code": join(tmp, "bin", "claude-ignores-tools"), codex: join(tmp, "bin", "codex") };
	const o = finished(await runAgent(gmRun([{ print: "x" }]), deps({ bins })));
	assert.equal(o.outcome, "failed");
	assert.match(o.reason ?? "", /^builtin_tools_loaded: Bash/);
});
