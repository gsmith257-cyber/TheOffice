// The runner process on Postgres (main.ts), as office_runner, with fake-cli.ts as its CLI and control's tool server for
// its sessions' MCP bridge. No real CLI or account is used.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/runner/main.db.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectPath } from "../connectors/gitlab/gitlab.ts";
import type { BusinessId, LegalEntityId } from "../core/ids.ts";
import { newId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { isDue } from "../control/tasks/tasks.ts";
import { toolServer } from "../control/tools/server.ts";
import { type Scratch, scratch } from "../control/treasury/fixture.ts";
import { after, before, test } from "../db/db-test.ts";
import { controlRequest, type RunnerSetup, startRunner } from "./main.ts";
import { createHmac } from "node:crypto";
import pg from "pg";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parseRegistry } from "./registry.ts";
import type { RunRequest } from "./run.ts";
import type { SessionSpec } from "./session.ts";
import { localStore } from "./transcript.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const treasury = JSON.parse(readFileSync(join(repo, "spec/treasury/policy.launch.json"), "utf8"));
const binding = (tier: string, tool: string) => ({ tier, tool, model: `fake-${tier}-${tool}`, agent_model: `fake-${tier}`, effort: "high", prices: { input_per_mtok_cents: 0, output_per_mtok_cents: 0, checked_on: "2026-12-07" }, context_tokens: 200_000, data_classes: ["public", "business_internal", "customer_personal"] });
const registry = parseRegistry({ api_key_route: { enabled: false }, bindings: ["small", "fast", "strong", "frontier"].flatMap((t) => [binding(t, "claude-code"), binding(t, "codex")]) });
const wall = { now: () => new Date().toISOString() as Instant, every: (ms: number, tick: () => void) => ((h: NodeJS.Timeout) => () => clearInterval(h))(setInterval(tick, ms)) };

let s: Scratch;
let tmp: string;
let control: http.Server;
let url: string;
const w = { entity: "" as LegalEntityId, business: "", gm: "", type: "" };

before(async () => {
	s = await scratch("runner_main");
	const u = new URL(s.url);
	u.username = "office_runner";
	url = u.toString();
	tmp = mkdtempSync(join(tmpdir(), "runner-main-"));
	w.entity = newId("legal_entity") as LegalEntityId;
	w.business = newId("business");
	w.gm = newId("role");
	w.type = newId("task_type");
	await s.admin.query("insert into entity values ($1, 'Fixture LLC')", [w.entity]);
	// A signed policy version holds only the treasury keys (spec 14, G-08), as in production: the runner reads its plan
	// usage settings from the operating policy file.
	await s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), w.entity, treasury]);
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture venture', 'operating')", [w.business, w.entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm')", [w.gm, w.business]);
	await s.admin.query("insert into task_type values ($1, 'gm.daily_review', 'L1')", [w.type]);
	control = await toolServer({ pool: s.control, authority: null, now: () => new Date().toISOString() as Instant }).listen(0);
});
after(async () => {
	control?.close();
	await s.drop();
	rmSync(tmp, { recursive: true, force: true });
});

async function openTask(): Promise<string> {
	const task = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline, priority) values ($1, $2, $3, $4, now() + interval '1 day', 'P1')", [task, w.business, w.type, w.gm]);
	return task;
}
// control's request for the task: a GM daily review whose fake session acts out `steps`.
const setup = (steps: unknown[], o: Partial<RunnerSetup> = {}): RunnerSetup => {
	const home = join(tmp, "accounts", "claude-a");
	mkdirSync(home, { recursive: true });
	mkdirSync(join(tmp, "transcripts"), { recursive: true });
	return {
		rolesDir: join(repo, "roles"),
		thirdPartyRoot: join(tmp, "third"),
		registry,
		accounts: [{ id: "claude-a", tool: "claude-code", order: 1, home }],
		store: localStore(join(tmp, "transcripts")),
		mcp: (run, key) => ({ command: process.execPath, args: [join(repo, "packages/control/tools/mcp.ts")], env: { OFFICE_CONTROL_URL: `http://127.0.0.1:${(control.address() as { port: number }).port}`, OFFICE_RUN: run, OFFICE_RUN_KEY: key } }),
		timeoutMs: 20_000,
		evaluated: async () => ({ ok: true, canaryRuns: null }),
		pollMs: 3_600_000,
		request: async (task): Promise<RunRequest> => ({
			task,
			task_type: "gm.daily_review",
			task_type_sha256: "0".repeat(64),
			role: w.gm,
			identity: "gm",
			entity: w.entity,
			business: w.business,
			skill: "gm",
			tier: "strong",
			priority: "P1",
			estimate_bps: 20,
			sandbox: false,
			tools: ["report"],
			data_classes: ["business_internal"],
			prompt: `Run the daily venture review. FAKE:${JSON.stringify(steps)}`,
			maxTurns: 20,
		}),
		...o,
	};
};
const cli = join(here, "fake-cli.ts");
// control's request: not_due unless 14's redo rule makes the task due, then the scripted request.
const asControl = (base: RunnerSetup): RunnerSetup => ({ ...base, request: async (t) => ((await isDue(s.control, t)) ? base.request(t) : { ok: false, reason: "not_due", message: `${t} is due no run` }) });
const runOf = async (task: string) => (await s.admin.query("select id, finished_at, transcript_sha256, outcome from agent_run where task = $1 order by started_at", [task])).rows;
// The run's result, as the session's report tool records it. Without one, a run that succeeded is due again (L72).
const reported = (run: string, task: string) => s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'gm.review', '{}', $3)", [run, task, "0".repeat(64)]);
const sessionsWith = (marker: string) => execFileSync("ps", ["-eo", "args"], { encoding: "utf8" }).split("\n").filter((l) => l.includes(marker) && !l.includes("ps -eo"));

test("the runner main claims an open task and runs its scripted FAKE: session end to end, once", async () => {
	const task = await openTask();
	const runner = await startRunner({ OFFICE_ENV: "development",DATABASE_URL: url, ENTITY: w.entity }, { clock: wall, cli, setup: asControl(setup([{ print: "reviewed" }])), log: () => {} });
	try {
		const ran = await runner.round();
		const mine = ran.find((r) => r.task === task);
		assert.deepEqual(mine && "kind" in mine.outcome ? [mine.outcome.kind, (mine.outcome as { outcome?: string }).outcome] : mine, ["finished", "succeeded"], JSON.stringify(ran));
		const rows = await runOf(task);
		assert.equal(rows.length, 1);
		assert.ok(rows[0].finished_at && /^[0-9a-f]{64}$/.test(rows[0].transcript_sha256), "the run finished with its transcript stored");
		await reported(rows[0].id, task);
		assert.deepEqual((await runner.round()).filter((r) => r.task === task), [], "a task whose run waits for its verdict is not claimed again");
	} finally {
		await runner.stop();
	}
});

// L70: 14's redo rule, with control's answer from its own rule (isDue) and a check's verdicts written as control would.
test("L70: the runner redoes a task whose newest run failed or was rejected, under loop.max_runs_per_task runs, passes over control's not_due quietly, and never asks for a task at the cap", async () => {
	const env = { OFFICE_ENV: "development", DATABASE_URL: url, ENTITY: w.entity } as const;
	const lines: string[] = [];
	const asked: string[] = [];
	const verdict = (run: string, task: string, accepted: boolean) =>
		s.admin.query("insert into task_acceptance (run, task, task_type, claimant, via, accepted, reason, level, usage_bps) values ($1, $2, $3, $4, 'check', $5, $6, 'L1', 0)", [run, task, w.type, w.gm, accepted, accepted ? null : "The check refused it."]);
	const failing = await openTask();
	// Every request control receives is counted, those it answers not_due included, so the runner's own cap shows.
	const scripted = (steps: unknown[]) => {
		const control = asControl(setup(steps, { request: async (t) => setup(t === failing ? [{ fail: true }] : steps).request(t) }));
		return { ...control, request: async (t: string) => (asked.push(t), control.request(t)) };
	};
	const runner = await startRunner(env, { clock: wall, cli, setup: scripted([{ print: "reviewed" }]), log: (l) => lines.push(l) });
	const askedFor = (task: string) => asked.filter((t) => t === task).length;
	try {
		for (let i = 1; i <= 3; i++) {
			await runner.round();
			assert.equal((await runOf(failing)).length, i, `run ${i} of a task whose runs fail`);
			assert.equal(askedFor(failing), i, `control received one request for run ${i}`);
		}
		await runner.round();
		await runner.round();
		assert.equal(askedFor(failing), 3, "after the third run, control receives no request for a task at loop.max_runs_per_task runs");
		assert.equal((await runOf(failing)).length, 3);
		// A run that succeeded waits for its verdict, passed over with no log line; its rejection is redone, and an
		// accepted run never is.
		const judgedTask = await openTask();
		await runner.round();
		const [first] = await runOf(judgedTask);
		await reported(first.id, judgedTask);
		await runner.round();
		assert.equal((await runOf(judgedTask)).length, 1, "a run waiting for its verdict is not redone");
		assert.deepEqual(lines.filter((l) => l.includes(judgedTask) && l.includes("refused")), [], "control's not_due is passed over quietly");
		await verdict(first.id, judgedTask, false);
		await runner.round();
		const runs = await runOf(judgedTask);
		assert.equal(runs.length, 2, "a rejected result is redone");
		await verdict(runs.find((r) => r.id !== first.id).id, judgedTask, true);
		await runner.round();
		assert.equal((await runOf(judgedTask)).length, 2, "a task with an accepted run is not redone");
	} finally {
		await runner.stop();
	}
});

test("L139: a sandboxed task waits while the sandbox host is not free, with no token minted and one log line, then opens there on its own venture's token, and a repository that is not cloned leaves it no run", async () => {
	const env = { OFFICE_ENV: "development", DATABASE_URL: url, ENTITY: w.entity } as const;
	const task = await openTask();
	const other = await openTask();
	const lines: string[] = [];
	const opened: SessionSpec[] = [];
	let free = false;
	let minted = 0;
	const base = asControl(setup([]));
	const request: RunnerSetup["request"] = async (t) => {
		const r = await base.request(t);
		return t === task && !("ok" in r) ? { ...r, skill: "developer", identity: "worker", sandbox: true } : r;
	};
	const sandbox: RunnerSetup["sandbox"] = { ready: async () => free, open: async (x) => (opened.push(x), { ok: false, reason: "no_repository", message: "not cloned" }) };
	const token = { project: projectPath(w.business as BusinessId), value: "glpat-a", expires_at: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10) };
	const mint: RunnerSetup["mint"] = async (business) => (assert.equal(business, w.business), minted++, token);
	const start = (o: Partial<RunnerSetup>) => startRunner(env, { clock: wall, cli, setup: { ...base, request, mint, ...o }, log: (l) => lines.push(l) });
	const reason = (ran: Awaited<ReturnType<Awaited<ReturnType<typeof start>>["round"]>>) => ran.find((r) => r.task === task)?.outcome.reason;
	// A runner with no sandbox host runs no session with a shell itself.
	const bare = await start({});
	assert.equal(reason(await bare.round()), "no_sandbox");
	await bare.stop();
	assert.equal((await runOf(other)).length, 1, "the round's other task ran all the same");
	const runner = await start({ sandbox });
	try {
		lines.length = 0;
		for (let i = 0; i < 3; i++) assert.equal(reason(await runner.round()), "sandbox_busy");
		assert.deepEqual([minted, opened.length, lines.filter((l) => l.includes(`${task} refused sandbox_busy`)).length], [0, 0, 1]);
		free = true;
		assert.equal(reason(await runner.round()), "no_repository");
		assert.deepEqual([minted, opened.length], [1, 1]);
		assert.deepEqual([opened[0]!.sandboxed, opened[0]!.sandbox!.repository, opened[0]!.sandbox!.env.GITLAB_TOKEN], [true, token.project, token.value]);
		assert.deepEqual(await runOf(task), [], "nothing started, so no run counts against the task");
	} finally {
		await runner.stop();
		await s.admin.query("update task set state = 'cancelled' where id = any ($1)", [[task, other]]);
	}
});

test("L139: a task whose type has no passing evaluation is asked for again ten minutes later, and then runs once its evaluation passed", async () => {
	const task = await openTask();
	let at = Date.now();
	let passed = false;
	let asked = 0;
	const base = asControl(setup([{ print: "reviewed" }], { evaluated: async () => (passed ? { ok: true, canaryRuns: null } : { ok: false, reason: "no_evaluation" }) }));
	const clock = { now: () => new Date(at).toISOString() as Instant, every: () => () => {} };
	const runner = await startRunner({ OFFICE_ENV: "development", DATABASE_URL: url, ENTITY: w.entity }, { clock, cli, setup: { ...base, request: async (t) => (asked += Number(t === task), base.request(t)) }, log: () => {} });
	const outcome = async () => (await runner.round()).find((r) => r.task === task)?.outcome;
	try {
		assert.equal((await outcome())?.reason, "no_evaluation");
		passed = true;
		at += 9 * 60_000;
		assert.deepEqual([await outcome(), asked], [undefined, 1], "control builds no briefing for it meanwhile");
		at += 60_000;
		const o = await outcome();
		assert.deepEqual([o && "kind" in o && o.kind, asked], ["finished", 2]);
		await reported((await runOf(task))[0].id, task);
	} finally {
		await runner.stop();
	}
});

// L82: the queue reads 14's redo rule itself (control/tasks/due.ts), with control's request still the authority.
test("L82: the runner asks control only for a due task, so control answers it no not_due, and each run's row has its outcome", async () => {
	const env = { OFFICE_ENV: "development", DATABASE_URL: url, ENTITY: w.entity } as const;
	const waiting = await openTask();
	const accepted = await openTask();
	const mine = (t: string) => t === waiting || t === accepted;
	const asked: string[] = [];
	const notDue: string[] = [];
	const base = asControl(setup([], { request: async (t) => setup(t === accepted ? [{ fail: true }] : [{ print: "reviewed" }]).request(t) }));
	const request: RunnerSetup["request"] = async (t) => {
		const r = await base.request(t);
		if (mine(t)) asked.push(t);
		if (mine(t) && "ok" in r && r.reason === "not_due") notDue.push(t);
		return r;
	};
	const runner = await startRunner(env, { clock: wall, cli, setup: { ...base, request }, log: () => {} });
	try {
		await runner.round();
		const [w1] = await runOf(waiting);
		const [a1] = await runOf(accepted);
		assert.deepEqual([w1?.outcome, a1?.outcome], ["succeeded", "failed"], "the runner wrote each run's outcome as it finished");
		// One result waits for its verdict. A person accepted the other task after its failed run: it stays open, as a task
		// with open children does, and is due no run.
		await reported(w1.id, waiting);
		const owner = newId("role");
		await s.admin.query("insert into role values ($1, null, 'owner')", [owner]);
		await s.admin.query("insert into task_acceptance (task, task_type, claimant, via, accepted, reviewer, usage_bps) values ($1, $2, $3, 'person', true, $4, 0)", [accepted, w.type, w.gm, owner]);
		await runner.round();
		await runner.round();
		assert.deepEqual(asked.sort(), [waiting, accepted].sort(), "the runner asked control once for each task, for its first run, and never for a result waiting for its verdict or an accepted task");
		assert.deepEqual(notDue, [], "control answered not_due to none of the runner's requests");
		assert.equal((await runOf(accepted)).length, 1, "the accepted task is not redone");
	} finally {
		await runner.stop();
	}
	// control's request stays the authority: it answers not_due a task that a verdict reached after the queue read it,
	// and the runner passes over that quietly.
	const raced = await openTask();
	const lines: string[] = [];
	const late = await startRunner(env, { clock: wall, cli, setup: { ...base, request: async (t) => ({ ok: false, reason: "not_due", message: `${t} is due no run` }) }, log: (l) => lines.push(l) });
	try {
		assert.ok(!(await late.round()).some((r) => r.task === raced), "a not_due answer is no refusal");
		assert.deepEqual(lines.filter((l) => l.includes(raced)), [], "nor is it logged");
	} finally {
		await late.stop();
	}
});

test("L82: office_runner reads a report's run and kind and an acceptance's verdict, and never a report's body", async () => {
	const runner = new pg.Client({ connectionString: url });
	await runner.connect();
	try {
		await runner.query("select run, kind from task_report limit 1");
		await runner.query("select task, run, accepted, via, recorded_at from task_acceptance limit 1");
		await assert.rejects(runner.query("select body from task_report limit 1"), /permission denied/, "office_runner may not read a report's body");
		await assert.rejects(runner.query("select reason from task_acceptance limit 1"), /permission denied/, "office_runner reads only the verdict columns the due rule needs");
	} finally {
		await runner.end();
	}
});

test("PR-17: a jump of the clock that fires a day of poll ticks at one instant starts one round, and the next interval one more", async () => {
	const task = await openTask();
	let t = Date.parse("2027-01-04T10:00:00.000Z");
	const ticks: (() => void)[] = [];
	const clock = { now: () => new Date(t).toISOString() as Instant, every: (_ms: number, f: () => void) => (ticks.push(f), () => undefined) };
	let asked = 0;
	const refuse = async (x: string) => (x === task && asked++, { ok: false as const, reason: "unknown_task", message: "refused in the test" });
	const runner = await startRunner({ OFFICE_ENV: "development", DATABASE_URL: url, ENTITY: w.entity }, { clock, cli, setup: setup([], { pollMs: 2_000, request: refuse as never }), log: () => {} });
	try {
		// A one-day jump of a 2 s poll: 43,200 ticks, all now.
		for (let i = 0; i < 43_200; i++) ticks[0]?.();
		await runner.round();
		assert.equal(asked, 2, "the jump's ticks started one round, and the explicit round one more");
		t += 2_000;
		ticks[0]?.();
		ticks[0]?.();
		await runner.round();
		assert.equal(asked, 4, "one poll interval later, one tick starts a round again");
	} finally {
		await runner.stop();
		await s.admin.query("update task set state = 'cancelled' where id = $1", [task]);
	}
});

// Night r3h-n2 (L65): one round was a deadlock's victim, and every round after it failed with the same error and asked
// control for nothing, so no run started for the rest of the night.
test("L66: settled() resolves only once every round in flight has ended, including one a tick started while a round ran", async () => {
	let t = Date.parse("2027-01-04T10:00:00.000Z");
	let tick = () => {};
	const clock = { now: () => new Date(t).toISOString() as Instant, every: (ms: number, f: () => void) => (ms === 2_000 && (tick = f), () => {}) };
	await openTask();
	// Each round's request for the queue's first task waits until the test opens its gate, as a session's CLI runs between
	// Postgres statements; every other request answers at once.
	const gates: (() => void)[] = [];
	const asks = new Map<string, number>();
	let first: string | null = null;
	const request = (task: string) => {
		first ??= task;
		asks.set(task, (asks.get(task) ?? 0) + 1);
		const answer = { ok: false, reason: "not_due", message: `${task} is due no run` } as never;
		return task === first && asks.get(task)! <= 2 ? new Promise<never>((resolve) => gates.push(() => resolve(answer))) : Promise.resolve(answer);
	};
	const runner = await startRunner({ OFFICE_ENV: "development", DATABASE_URL: url, ENTITY: w.entity }, { clock, cli, setup: setup([], { pollMs: 2_000, request: request as never }), log: () => {} });
	const until = async (ok: () => boolean) => {
		for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
		assert.ok(ok());
	};
	let settled = false;
	try {
		tick();
		await until(() => gates.length === 1);
		const waited = runner.settled().then(() => (settled = true));
		// A tick one interval later, while the first round runs, starts a second round after it.
		t += 2_000;
		tick();
		gates.shift()!();
		await until(() => gates.length === 1);
		await new Promise((r) => setTimeout(r, 200));
		assert.equal(settled, false, "settled() resolved while the second round, which a tick started during the first, still ran");
		gates.shift()!();
		await waited;
		assert.equal(asks.get(first!), 2, "two rounds ran");
	} finally {
		for (const g of gates) g();
		await runner.stop();
	}
});

test("R3i: a round that fails, as a deadlock's victim does, ends only itself, and the next tick's round runs", async () => {
	const task = await openTask();
	let t = Date.parse("2027-01-09T07:30:00.000Z");
	const ticks: (() => void)[] = [];
	const clock = { now: () => new Date(t).toISOString() as Instant, every: (_ms: number, f: () => void) => (ticks.push(f), () => undefined) };
	let asked = 0;
	const request = async (x: string) => {
		if (x === task && asked++ === 0) throw new Error("deadlock detected");
		return { ok: false as const, reason: "unknown_task", message: "refused in the test" };
	};
	const lines: string[] = [];
	const runner = await startRunner({ OFFICE_ENV: "development", DATABASE_URL: url, ENTITY: w.entity }, { clock, cli, setup: setup([], { pollMs: 2_000, request: request as never }), log: (l) => lines.push(l) });
	try {
		await assert.rejects(runner.round(), /deadlock detected/);
		t += 2_000;
		ticks[0]?.();
		await runner.round();
		assert.equal(asked, 3, "the failed round, the tick's round and the explicit round each asked control for the task");
		assert.deepEqual(lines.filter((l) => l.startsWith("runner round failed")), [], "no round after the failed one failed");
	} finally {
		await runner.stop();
		await s.admin.query("update task set state = 'cancelled' where id = $1", [task]);
	}
});

// Two runners: the late one reads the queue, then waits in control's request while the other runs the task to its end
// and lets go of the lock. The late one then gets the lock, and its check of agent_run under it is all that stops a
// second run.
test("a runner whose queue read came before another runner's run does not run the task again", async () => {
	const task = await openTask();
	const env = { OFFICE_ENV: "development", DATABASE_URL: url, ENTITY: w.entity } as const;
	let release = () => {};
	const gate = new Promise<void>((r) => (release = r));
	let asked = () => {};
	const reading = new Promise<void>((r) => (asked = r));
	const base = setup([{ print: "reviewed" }]);
	const late = await startRunner(env, { clock: wall, cli, setup: { ...base, request: async (t) => {
				if (t === task) {
					asked();
					await gate;
				}
				return base.request(t);
			} }, log: () => {} });
	const first = await startRunner(env, { clock: wall, cli, setup: setup([{ print: "reviewed" }]), log: () => {} });
	try {
		const lateRound = late.round();
		await reading;
		const ran = (await first.round()).find((r) => r.task === task);
		assert.ok(ran && "kind" in ran.outcome && ran.outcome.kind === "finished", JSON.stringify(ran));
		release();
		assert.deepEqual((await lateRound).filter((r) => r.task === task), [], "a runner whose queue read came before another's run does not run the task again");
		assert.equal((await runOf(task)).length, 1, "the task has one run");
	} finally {
		release();
		await late.stop();
		await first.stop();
	}
});

test("stop waits for the session in flight, so no CLI child outlives the runner", async () => {
	const task = await openTask();
	const marker = `marker-${task}`;
	const runner = await startRunner({ OFFICE_ENV: "development",DATABASE_URL: url, ENTITY: w.entity }, { clock: wall, cli, setup: setup([{ print: marker }, { lines: 4000, size: 200 }], { pollMs: 20 }), log: () => {} });
	const deadline = Date.now() + 15_000;
	while (!(await runOf(task)).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
	assert.equal((await runOf(task)).length, 1, "the round started the session");
	await runner.stop();
	assert.deepEqual(sessionsWith(marker), [], "no session process outlives stop");
	assert.ok((await runOf(task))[0].finished_at, "the run in flight finished before stop returned");
});

test("PR-17: the runner asks control's port for a task's run request with the internal key, and refuses an answer control did not sign", async () => {
	const asked: { path: string; auth: string; body: string }[] = [];
	let sign = true;
	const control = createServer((req, res) => {
		void (async () => {
			let body = "";
			for await (const chunk of req) body += String(chunk);
			asked.push({ path: req.url ?? "", auth: req.headers.authorization ?? "", body });
			const text = JSON.stringify({ ok: false, reason: "unknown_task", message: "no task task_a" });
			res.writeHead(200, sign ? { "x-office-mac": createHmac("sha256", "internal-key-a").update(`/runner/request\n${text}`).digest("base64url") } : {}).end(text);
		})();
	});
	await new Promise<void>((resolve) => control.listen(0, resolve));
	try {
		const request = controlRequest(`http://127.0.0.1:${(control.address() as AddressInfo).port}`, "internal-key-a");
		assert.deepEqual(await request("task_a"), { ok: false, reason: "unknown_task", message: "no task task_a" });
		assert.deepEqual(asked, [{ path: "/runner/request", auth: "Bearer internal-key-a", body: JSON.stringify({ task: "task_a" }) }]);
		sign = false;
		assert.equal(((await request("task_a")) as { reason: string }).reason, "control_unsigned");
	} finally {
		await new Promise<void>((resolve) => control.close(() => resolve()));
	}
});
