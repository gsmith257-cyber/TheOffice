// Build plan PR-12's Result and Unit items against Postgres, control's tool server and a fake claude and codex
// (fake-cli.ts). No real CLI or account is used. Also the PR-12 tests of G-32, G-36, G-37, G-56, G-67, G-70, G-72, G-80.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/runner/runner.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before } from "node:test";
import pg from "pg";
import { type LegalEntityId, newId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { close, type Scratch, scratch } from "../control/treasury/fixture.ts";
import { toolServer, Unrecorded } from "../control/tools/server.ts";
import { test } from "../db/db-test.ts";
import { type AccountConfig, dbLedger, type Ledger, passedEvaluation } from "./ledger.ts";
import { launchFor } from "./launch.ts";
import { parseRegistry } from "./registry.ts";
import { evaluate } from "./eval.ts";
import { type Deps, evaluationKey, type RunRequest, runAgent } from "./run.ts";
import { managedSettings } from "./sandbox.ts";
import { loadSkill } from "./skills.ts";
import { localStore, type TranscriptStore } from "./transcript.ts";

const here = new URL(".", import.meta.url).pathname;
const repo = join(here, "../..");
const operating = JSON.parse(readFileSync(join(repo, "spec/policy/operating.launch.json"), "utf8"));
const policy = { ...operating.plan_usage, p0_reserved_bps: operating.p0_reserved_bps };
const thirdParty = JSON.parse(readFileSync(join(repo, "roles/third-party.json"), "utf8")).skills as { name: string; commit: string; path: string }[];
const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const ALL = ["query", "submit", "decide", "request_action", "consult", "propose_claim", "propose_improvement", "report"];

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
	// The fake CLIs, with the sandbox's managed hooks next to them.
	mkdirSync(join(tmp, "bin"));
	cpSync(join(here, "fake-cli.ts"), join(tmp, "bin", "fake-cli.ts"));
	for (const b of ["claude", "codex"]) {
		writeFileSync(join(tmp, "bin", b), `#!/bin/sh\nexec "${process.execPath}" "${join(tmp, "bin", "fake-cli.ts")}" "$@"\n`);
		chmodSync(join(tmp, "bin", b), 0o755);
	}
	writeFileSync(join(tmp, "bin", "managed-settings.json"), JSON.stringify(managedSettings(`"${process.execPath}" "${join(repo, "packages/control/tools/hook.ts")}"`)));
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

	server = await toolServer({ pool: s.control, authority: { submit: async (r: { draft: unknown }) => (mailDrafts.push(r.draft), { ok: true, value: { request: "req_fixture" } }) } as never, now: () => new Date().toISOString() as Instant }).listen(0);
	// control with its database unreachable (G-70).
	const unreachable = new pg.Pool({ connectionString: "postgresql://office_control@127.0.0.1:1/none", connectionTimeoutMillis: 200 });
	down = await toolServer({ pool: unreachable, authority: null, now: () => new Date().toISOString() as Instant }).listen(0);
	for (const [id, tool, order] of [["claude-1", "claude-code", 1], ["claude-2", "claude-code", 2], ["chatgpt", "codex", 3]] as const) {
		mkdirSync(join(tmp, "accounts", id), { recursive: true });
		accounts.push({ id, tool, order, home: join(tmp, "accounts", id) });
	}
	ledger = await dbLedger(runnerPool, accounts);
});
after(async () => {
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
const port = (srv: http.Server) => (srv.address() as { port: number }).port;

function deps(o: Partial<Deps> & { control?: http.Server; transcripts?: string } = {}): Deps {
	const control = o.control ?? server;
	const transcripts = o.transcripts ?? join(tmp, "transcripts");
	mkdirSync(transcripts, { recursive: true });
	return {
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
		passedEvaluation: async () => true,
		mcp: (run, key) => ({ command: process.execPath, args: [join(repo, "packages/control/tools/mcp.ts")], env: { OFFICE_CONTROL_URL: `http://127.0.0.1:${port(control)}`, OFFICE_RUN: run, OFFICE_RUN_KEY: key } }),
		now: () => Date.now(),
		timeoutMs: 20_000,
		...o,
	};
}

const gmRun = (steps: unknown[], o: Partial<RunRequest> = {}): RunRequest => ({
	task: world.task,
	task_type: "gm.daily_review",
	role: world.gm,
	identity: "gm",
	entity: world.entity,
	business: world.business,
	skill: "gm",
	tier: "strong",
	priority: "P1",
	estimate_bps: 20,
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
async function resetAccounts() {
	await s.admin.query("update plan_account set used_bps = null, week_resets_at = null, paused_until = null, removed = null");
	await s.admin.query("delete from plan_usage where false");
}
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
	assert.deepEqual(ev.map((e) => e.type), ["agent_run.started", "agent.tool_called", "agent.tool_called", "agent_run.finished"]);
	assert.deepEqual(ev.slice(1, 3).map((e) => [e.payload.tool, e.payload.via, e.payload.allowed]), [["query", "mcp", true], ["report", "mcp", true]]);
	// The answer the agent got is the one whose digest the row holds.
	const answers = lines(o.run).filter((l) => l.message?.content?.[0]?.type === "tool_result").map((l) => l.message.content[0].content.content[0].text);
	assert.deepEqual(ev.slice(1, 3).map((e) => e.payload.result_sha256), answers.map((a: string) => sha256(JSON.stringify(JSON.parse(a)))));
	assert.equal(ev[0]!.payload.skill_sha256, loadSkill(join(repo, "roles"), "gm").sha256);
	assert.equal(ev[0]!.payload.route, "claude-1");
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
	for (const a of accounts) assert.deepEqual(readdirSync(a.home), [], `${a.id} keeps no session file`);
	assert.deepEqual(readdirSync(join(tmp, "work")), [], "the working directory is gone");
	assert.ok(o.transcript);
});

test("the API-key route stays off: no key reaches a session, and a registry that turns the route on is refused (G-32)", async () => {
	const o = finished(await runAgent(gmRun([{ env: true }]), deps()));
	const env = lines(o.run).find((l) => l.type === "fake").env as string[];
	assert.ok(!env.some((k) => /API_KEY|TOKEN/.test(k)), env.join(","));
	assert.ok(env.includes("CLAUDE_CONFIG_DIR"));
	assert.throws(() => parseRegistry({ api_key_route: { enabled: true }, bindings: [] }), /policy change/);
});

test("new work moves to the next account past 80%, P2 queues and P0 runs when every account is past it, and a limit signal pauses the account until its reset (G-56)", async () => {
	await resetAccounts();
	const reset = new Date(Date.now() + 3 * 86_400_000);
	await s.admin.query("update plan_account set used_bps = 8100, week_resets_at = $1 where id = 'claude-1'", [reset]);
	assert.equal(finished(await runAgent(gmRun([{ print: "x" }], { priority: "P2" }), deps())).account, "claude-2");
	await s.admin.query("update plan_account set used_bps = 8500, week_resets_at = $1", [reset]);
	assert.deepEqual(await runAgent(gmRun([], { priority: "P2" }), deps()), { kind: "queued", reason: "past_switch" });
	const p0 = finished(await runAgent(gmRun([{ print: "x" }], { priority: "P0" }), deps()));
	assert.equal(p0.outcome, "succeeded");
	// A limit-reached signal from the tool pauses its account until the reset it names.
	await resetAccounts();
	const resetsAt = Math.floor(Date.now() / 1000) + 3600;
	const hit = finished(await runAgent(gmRun([{ rate_limit: { status: "rejected", resetsAt, rateLimitType: "five_hour" } }]), deps()));
	assert.equal(hit.account, "claude-1");
	const row = (await s.admin.query("select paused_until from plan_account where id = 'claude-1'")).rows[0];
	assert.equal(row.paused_until.getTime(), resetsAt * 1000);
	assert.equal(finished(await runAgent(gmRun([{ print: "x" }]), deps())).account, "claude-2");
	assert.equal(finished(await runAgent(gmRun([{ print: "x" }]), deps({ now: () => resetsAt * 1000 + 1 }))).account, "claude-1");
	// The week's usage the tool reports lands in the ledger; a suspension takes the account out of routing.
	await resetAccounts();
	const week = Math.floor(Date.now() / 1000) + 5 * 86_400;
	finished(await runAgent(gmRun([{ rate_limit: { status: "allowed", resetsAt: week, rateLimitType: "seven_day", utilization: 0.42 } }, { retry_error: "account_on_hold" }]), deps()));
	assert.deepEqual((await s.admin.query("select used_bps, removed from plan_account where id = 'claude-1'")).rows[0], { used_bps: 4200, removed: "suspended" });
	const usage = (await s.admin.query("select account, priority, estimate_bps, used_bps from plan_usage where run = $1", [p0.run])).rows[0];
	assert.deepEqual(usage, { account: p0.account, priority: "P0", estimate_bps: 20, used_bps: 20 });
});

test("a run starts only when its evaluation key passed replay, shadow and canary, so an edited skill waits for its own (G-36)", async () => {
	await resetAccounts();
	const evaluated = deps({ passedEvaluation: passedEvaluation(runnerPool) });
	assert.equal((await runAgent(gmRun([]), evaluated)).kind, "refused");
	const key = evaluationKey({ skill_sha256: loadSkill(join(repo, "roles"), "gm").sha256, task_type: "gm.daily_review", tier: "strong", tool: "claude-code", model: "fake-strong-claude-code", tools: ALL });
	for (const stage of ["replay", "shadow", "canary"]) await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'gm.daily_review', $2, $3, true, now())", [newId("evaluation"), key, stage]);
	assert.equal(finished(await runAgent(gmRun([{ print: "x" }]), evaluated)).outcome, "succeeded");
	const edited = join(tmp, "roles-edited");
	cpSync(join(repo, "roles"), edited, { recursive: true });
	writeFileSync(join(edited, "gm", "SKILL.md"), `${readFileSync(join(edited, "gm", "SKILL.md"), "utf8")}\n- An edited rule.\n`);
	const r = await runAgent(gmRun([]), { ...evaluated, rolesDir: edited });
	assert.deepEqual([r.kind, (r as { reason: string }).reason], ["refused", "no_evaluation"]);
});

test("input data beyond the binding's data terms is refused before the session starts (G-37)", async () => {
	const r = await runAgent(gmRun([], { data_classes: ["business_internal", "payment_reference"] }), deps());
	assert.deepEqual([r.kind, (r as { reason: string }).reason], ["refused", "data_terms"]);
});

test("the mail.send tool writes the drafted body into the mail_body store, keyed by its SHA-256, and the request names that hash", async () => {
	await resetAccounts();
	mailDrafts = [];
	const body = "Thanks for writing. Your refund is on its way.";
	const draft = { kind: "mail.send", business: world.business, to: { customer: "cus_1" }, data: ["customer_personal"], expires_at: "2026-12-08T00:00:00Z" };
	const o = finished(await runAgent(gmRun([{ tool: "request_action", input: { draft, body } }]), deps()));
	assert.equal(o.outcome, "succeeded");
	assert.deepEqual((await s.admin.query("select body from mail_body where sha256 = $1", [sha256(body)])).rows, [{ body }]);
	assert.deepEqual(mailDrafts, [{ ...draft, body_sha256: sha256(body) }]);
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
	assert.equal((await tools.hook({ run: o.run, key: "a".repeat(64), event: "PreToolUse", tool: "Bash", input: {} })).allowed, false);
	// The run's own key no longer opens it once the run finished.
	const key = "c".repeat(64);
	await s.admin.query("alter table agent_run disable trigger agent_run_final");
	await s.admin.query("update agent_run set tool_key_sha256 = $2 where id = $1", [o.run, sha256(key)]);
	await s.admin.query("alter table agent_run enable trigger agent_run_final");
	const after = await tools.call({ run: o.run, key, tool: "query", input: { view: "task" } });
	assert.deepEqual([after.ok, (after as { refused: string }).refused], [false, "run_finished"]);
});

test("the evaluation runner runs a set's cases on the candidate, judges them, and records each stage, after which the runner runs it (G-36)", async () => {
	await resetAccounts();
	const roles = join(tmp, "roles-eval");
	cpSync(join(repo, "roles"), roles, { recursive: true });
	writeFileSync(join(roles, "gm", "SKILL.md"), `${readFileSync(join(roles, "gm", "SKILL.md"), "utf8")}\n- A candidate rule.\n`);
	const evaluated = deps({ rolesDir: roles, passedEvaluation: passedEvaluation(runnerPool) });
	const good = { kind: "venture.daily_report", body: { state: "operating" } };
	const cases = [1, 2].map((i) => ({ name: `case ${i}`, request: gmRun([{ tool: "report", input: good }]) }));
	const recorded: string[] = [];
	const record = async (e: { key: string; stage: string; passed: boolean }) => {
		recorded.push(`${e.stage} ${e.passed}`);
		await s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'gm.daily_review', $2, $3, $4, now())", [newId("evaluation"), e.key, e.stage, e.passed]);
	};
	const accept = async (_c: unknown, o: Awaited<ReturnType<typeof runAgent>>) => o.kind === "finished" && (await s.admin.query("select from task_report where run = $1 and kind = 'venture.daily_report'", [o.run])).rowCount === 1;
	const failing = await evaluate({ stage: "replay", tool: "claude-code", cases: [...cases, { name: "bad", request: gmRun([{ fail: true }]) }], pass_bps: 9500, deps: evaluated, accept, record });
	assert.equal(failing.passed, false);
	for (const stage of ["replay", "shadow", "canary"] as const) assert.equal((await evaluate({ stage, tool: "claude-code", cases, pass_bps: 9500, deps: evaluated, accept, record })).passed, true);
	assert.deepEqual(recorded, ["replay false", "replay true", "shadow true", "canary true"]);
	assert.equal(finished(await runAgent(gmRun([{ print: "x" }]), evaluated)).outcome, "succeeded");
});

test("control answers no call whose agent.tool_called row did not commit, though serving it worked (G-70)", async () => {
	const o = finished(await runAgent(gmRun([{ print: "x" }]), deps()));
	const key = "b".repeat(64);
	await s.admin.query("alter table agent_run disable trigger agent_run_final");
	await s.admin.query("update agent_run set finished_at = null, tool_key_sha256 = $2 where id = $1", [o.run, sha256(key)]);
	await s.admin.query("alter table agent_run enable trigger agent_run_final");
	const noAppend = { query: (sql: string, p?: unknown[]) => (sql.includes("append_event") ? Promise.reject(new Error("refused")) : s.control.query(sql, p)) } as unknown as pg.Pool;
	const tools = toolServer({ pool: noAppend, authority: null, now: () => new Date().toISOString() as Instant });
	await assert.rejects(tools.call({ run: o.run, key, tool: "query", input: { view: "task" } }), Unrecorded);
	const srv = await tools.listen(0);
	try {
		const res = await fetch(`http://127.0.0.1:${port(srv)}/tool`, { method: "POST", body: JSON.stringify({ run: o.run, key, tool: "query", input: { view: "task" } }) });
		assert.equal(res.status, 503);
		assert.deepEqual(await res.json(), { error: "unrecorded" });
	} finally {
		srv.close();
	}
});
