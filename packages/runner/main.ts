// The runner process. Each round it reads the entity's open tasks that no run has taken, asks control for each one's
// run request (control builds the briefing, tasks.ts `request`), orders them with the scheduler's round
// (scheduler/schedule.ts), and runs each it may as one agent session through runAgent, with the CLI it is given. A
// task is claimed by a session-level advisory lock held for its run and by its agent_run row, so a second runner
// neither starts it while it runs nor after. A sandboxed task runs in the sandbox host, never here. stop() ends the
// rounds and waits for the session in flight, whose child process exits before stop resolves. Beside the rounds it
// runs each simulation an analyst submitted (G-65), so a session that waits for its runs reads them.
//   OFFICE_ENV=dev DATABASE_URL=... ENTITY=ent_... RUNNER_CLI=<claude> RUNNER_SETUP=<setup.json> OFFICE_CONTROL_URL=... INTERNAL_KEY=<file> [OFFICE_CLOCK_FILE=...] node packages/runner/main.ts
import { readFileSync, writeFileSync, chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { projectPath } from "../connectors/gitlab/gitlab.ts";
import type { Environment } from "../core/connector/manifest.ts";
import type { BusinessId, LegalEntityId, SimulationRunId } from "../core/ids.ts";
import { MAC_HEADER, macOf, same } from "../core/mac.ts";
import type { Clock as LoopClock } from "../control/loop/store.ts";
import { DUE_SQL, RUNS_SQL } from "../control/tasks/due.ts";
import { type AccountConfig, dbLedger, evaluated } from "./ledger.ts";
import { bindingFor, ceilingOf, checkAccounts, parseRegistry } from "./registry.ts";
import { type Deps, type RunOutcome, type RunRequest, runAgent } from "./run.ts";
import { openSandbox, SANDBOX_KINDS, type SandboxKind, type SandboxToken } from "./sandbox/sandbox.ts";
import { sandboxAt, type SandboxHost } from "./sandbox/client.ts";
import { schedule } from "./scheduler/schedule.ts";
import { runSubmitted } from "./simulation/run.ts";
import { localStore, type TranscriptStore } from "./transcript.ts";
import type { PlanUsagePolicy } from "./usage.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../..");
const OPERATING = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8"));
export type RunnerEnv = { OFFICE_ENV: Environment; DATABASE_URL: string; ENTITY: LegalEntityId };
export type Refusal = { ok: false; reason: string; message: string };
export type NoProject = { ok: false; reason: "no_project" };
// What a host configures beyond the contract. Without it the runner claims nothing, and says so when it starts.
export type RunnerSetup = Pick<Deps, "rolesDir" | "thirdPartyRoot" | "registry" | "accounts" | "store" | "mcp" | "timeoutMs"> & {
	// control's run request for a task, with its briefing.
	request(task: string): Promise<RunRequest | Refusal>;
	// The executor's project token for a sandboxed task's venture, through control's port (controlMint); a sandboxed
	// task waits without it, and waits refused `no_project` while the venture has no GitLab project.
	mint?: (business: BusinessId, task: string) => Promise<SandboxToken | NoProject>;
	// The sandbox host a developer's, designer's or QA's session runs on (sandbox/host.ts). A sandboxed task waits
	// without one, and while it still ends the last session.
	sandbox?: SandboxHost;
	evaluated?: Deps["evaluated"];
	pollMs?: number;
};
export type Ran = { task: string; outcome: RunOutcome | Refusal };

// The queue: the entity's tasks with a priority class that 14's redo rule makes due a run (control/tasks/due.ts), so
// the runner asks control for none that waits for its verdict or was accepted. control's request checks the same rule
// as the authority and refuses `not_due` a task a verdict reached since the queue read it; the runner passes over
// that quietly.
const QUEUE = `select t.id, t.priority, t.deadline, ${RUNS_SQL}::int as runs from task t
	where ${DUE_SQL} and t.priority is not null
	and (t.business is null or exists (select from business b where b.id = t.business and b.entity = $1))`;
const LOCK = "hashtext('theoffice runner task'), hashtext($1)";
const TOOLS = ["claude-code", "codex"] as const;
// How often the runner looks for a submitted simulation. An analyst's session waits for it.
const SIMULATE_MS = 10_000;

export type Runner = { stop(): Promise<void>; round(): Promise<Ran[]>; settled(): Promise<void> };

// How long a task whose type has no passing evaluation waits before the runner asks for it again: control builds the
// whole briefing for each request, and a replay takes longer than a round.
const EVALUATION_MS = 10 * 60_000;

export async function startRunner(env: RunnerEnv, deps: { clock: LoopClock; cli: string; setup?: RunnerSetup; simulate?: typeof runSubmitted; log?: (line: string) => void }): Promise<Runner> {
	const log = deps.log ?? ((l: string) => process.stderr.write(`${l}\n`));
	const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 4 });
	const setup = deps.setup;
	const now = () => Date.parse(deps.clock.now());
	const scratch = mkdtempSync(join(tmpdir(), "runner-"));
	// The plan usage settings are the owner's operating policy (G-30), as control reads them; a signed policy version
	// holds only the treasury keys (spec 14, G-08).
	const policy: PlanUsagePolicy = { ...OPERATING.plan_usage, p0_reserved_bps: OPERATING.p0_reserved_bps };
	if (setup) checkAccounts(setup.accounts, setup.registry);
	const d: Deps | null = setup
		? {
				rolesDir: setup.rolesDir,
				thirdPartyRoot: setup.thirdPartyRoot,
				registry: setup.registry,
				accounts: setup.accounts,
				store: setup.store,
				mcp: setup.mcp,
				timeoutMs: setup.timeoutMs,
				scratch,
				policy,
				bins: { "claude-code": executable(deps.cli, scratch), codex: executable(deps.cli, scratch) },
				host: process.env,
				ledger: await dbLedger(pool, setup.accounts, OPERATING.loop),
				evaluated: setup.evaluated ?? evaluated(pool, OPERATING.loop),
				now,
			}
		: null;
	if (!d) log(`runner ${env.OFFICE_ENV}: no run setup, so no task is claimed`);

	// `runs`: the task's runs when the queue read it. Under the lock, a task another runner ran since, or that is no
	// longer due, is not run again.
	async function claimAndRun(req: RunRequest, run: Deps, runs: number): Promise<RunOutcome | Refusal | null> {
		const lock = await pool.connect();
		try {
			if (!(await lock.query(`select pg_try_advisory_lock(${LOCK}) as got`, [req.task])).rows[0].got) return null;
			try {
				if (!(await lock.query(`select from task t where t.id = $1 and ${RUNS_SQL} = $3 and ${DUE_SQL}`, [req.task, OPERATING.loop.max_runs_per_task, runs])).rowCount) return null;
				let sandbox: Deps["sandbox"];
				if (req.sandbox) {
					const kind = SANDBOX_KINDS.find((k) => k === req.skill) as SandboxKind | undefined;
					const { mint, sandbox: place } = setup ?? {};
					if (!kind || !req.business || !mint || !place) return { ok: false, reason: "no_sandbox", message: `${req.task} needs a ${req.skill} sandbox for ${req.business}, which this runner cannot open` };
					if (!(await place.ready())) return { ok: false, reason: "sandbox_busy", message: `${req.task} waits: the sandbox host is not free yet` };
					try {
						const token = await mint(req.business as BusinessId, req.task);
						if ("ok" in token) return { ok: false, reason: token.reason, message: `${req.task}'s ${req.skill} sandbox for ${req.business} waits: the venture has no GitLab project yet` };
						sandbox = { place, for: await openSandbox(async () => token, { kind, business: req.business as BusinessId }, now) };
					} catch (e) {
						return { ok: false, reason: "no_sandbox", message: `${req.task}'s ${req.skill} sandbox for ${req.business} did not open: ${(e as Error).message}` };
					}
				}
				return await runAgent(req, sandbox ? { ...run, sandbox } : run);
			} finally {
				await lock.query(`select pg_advisory_unlock(${LOCK})`, [req.task]);
			}
		} finally {
			lock.release();
		}
	}

	// One round: the queue, each task's request, the scheduler's order, then each run it decides, one at a time.
	async function roundIn(): Promise<Ran[]> {
		if (!d || !setup) return [];
		const queue = (await pool.query(QUEUE, [env.ENTITY, OPERATING.loop.max_runs_per_task])).rows;
		const requests = new Map<string, RunRequest>();
		const ran: Ran[] = [];
		for (const t of queue) {
			if (now() < (unevaluated.get(t.id) ?? 0)) continue;
			const r = await setup.request(t.id);
			if (!("ok" in r)) requests.set(t.id, r);
			else if (r.reason !== "not_due") ran.push({ task: t.id, outcome: r });
		}
		const items = queue.filter((t) => requests.has(t.id)).map((t) => {
			const { estimate_bps, tier, tokens } = requests.get(t.id)!;
			const ceilings = Object.fromEntries(TOOLS.flatMap((tool) => ((b) => (b ? [[tool, ceilingOf(b, tokens)]] : []))(bindingFor(setup.registry, tier, tool))));
			return { task: t.id as string, priority: t.priority, deadline: t.deadline.getTime(), estimate_bps, ceilings, tools: TOOLS };
		});
		for (const decision of schedule(items, await d.ledger.accounts(now()), policy, now())) {
			if (stopping) break;
			if (decision.kind !== "run") continue;
			const outcome = await claimAndRun(requests.get(decision.task)!, d, queue.find((t) => t.id === decision.task)!.runs);
			if (outcome) ran.push({ task: decision.task, outcome });
		}
		for (const r of ran) {
			// A task still waiting on its venture's GitLab project or on the sandbox host, as it did last round, is logged once.
			const waits = !("kind" in r.outcome) && ["no_project", "sandbox_busy"].includes(r.outcome.reason);
			if (waits && waiting.has(r.task)) continue;
			if (waits) waiting.add(r.task);
			else waiting.delete(r.task);
			if ("kind" in r.outcome && r.outcome.kind === "refused" && ["no_evaluation", "shadow_failed", "canary_failed"].includes(r.outcome.reason)) unevaluated.set(r.task, now() + EVALUATION_MS);
			else unevaluated.delete(r.task);
			log(`runner: ${r.task} ${"kind" in r.outcome ? r.outcome.kind : "refused"} ${"reason" in r.outcome ? (r.outcome.reason ?? "") : ""}`);
		}
		return ran;
	}

	let stopping = false;
	// The tasks whose last refusal was `no_project` or `sandbox_busy`.
	const waiting = new Set<string>();
	// When each task refused for its type's evaluation is asked for again.
	const unevaluated = new Map<string, number>();
	let inFlight: Promise<Ran[]> = Promise.resolve([]);
	// A round that fails, such as a deadlock's victim, ends only itself: the next round starts after it all the same.
	const next = () => (stopping ? [] : roundIn());
	const round = (): Promise<Ran[]> => {
		inFlight = inFlight.then(next, next);
		return inFlight;
	};
	// The simulation runs submitted and not yet run, oldest first, one at a time. They need no plan usage and no setup.
	let simulating: Promise<void> | null = null;
	async function simulate(): Promise<void> {
		for (const r of (await pool.query("select id from simulation_run where entity = $1 and state = 'submitted' order by submitted_at, id", [env.ENTITY])).rows) {
			if (stopping) return;
			const done = await (deps.simulate ?? runSubmitted)(pool, r.id as SimulationRunId);
			if (done) log(`runner: simulation ${done.run} ${done.outcome.ok ? "succeeded" : `failed ${done.outcome.failure}`}`);
		}
	}
	// A jump of the rehearsal's clock fires one tick for each interval it skips, all at one instant, so a tick within one
	// poll interval of the last round's start starts none.
	const pollMs = setup?.pollMs ?? 60_000;
	let last = Number.NEGATIVE_INFINITY;
	const cancel = deps.clock.every(pollMs, () => {
		const t = now();
		if (t - last < pollMs) return;
		last = t;
		void round().catch((e) => log(`runner round failed: ${(e as Error).message}`));
	});
	const cancelSimulations = deps.clock.every(SIMULATE_MS, () => {
		if (!stopping) simulating ??= simulate().catch((e) => log(`runner: the simulation pass failed: ${(e as Error).message}`)).finally(() => (simulating = null));
	});

	return {
		round,
		// Resolves once no round is in flight, including one that a tick started while an earlier round ran, so a
		// driver that waits on it never jumps its clock past a session the clock started. It fires no tick itself.
		async settled() {
			for (let p = inFlight; ; p = inFlight) {
				await p.catch(() => []);
				await simulating;
				if (p === inFlight && !simulating) return;
			}
		},
		// No new round starts; the one in flight finishes its session, so no child outlives the runner.
		async stop() {
			stopping = true;
			cancel();
			cancelSimulations();
			await Promise.all([inFlight.catch(() => []), simulating]);
			await pool.end();
		},
	};
}

// control's run request for a task, from control's port (POST /runner/request). It sends the internal key, and refuses
// an answer whose x-office-mac is not the key's HMAC of the route and body, so only control's briefing reaches a session.
export function controlRequest(control: string, key: string, fetchFn: typeof fetch = fetch): RunnerSetup["request"] {
	const path = "/runner/request";
	return async (task) => {
		const r = await fetchFn(`${control.replace(/\/+$/, "")}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ task }) });
		const text = await r.text();
		if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(key, path, text))) return { ok: false, reason: "control_unsigned", message: `control's answer to ${path} does not carry the key (${r.status})` };
		return r.ok ? (JSON.parse(text) as RunRequest | Refusal) : { ok: false, reason: "control_unreachable", message: `control answered ${r.status}` };
	};
}

// A sandboxed task's project token, from control's port (POST /runner/mint): the runner's only egress is control,
// which checks the task and asks the executor to mint the token on the task's venture's project. An answer the key
// did not sign, any other refusal, or a token for another project throws, and the task waits. control's `no_project`
// resolves as itself.
export function controlMint(control: string, key: string, fetchFn: typeof fetch = fetch): NonNullable<RunnerSetup["mint"]> {
	const path = "/runner/mint";
	return async (business, task) => {
		const r = await fetchFn(`${control.replace(/\/+$/, "")}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ task }) });
		const text = await r.text();
		if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(key, path, text))) throw new Error(`control's answer to ${path} does not carry the key (${r.status})`);
		const a = (r.ok ? JSON.parse(text) : { ok: false, reason: `control answered ${r.status}` }) as SandboxToken | Refusal;
		if ("ok" in a && a.reason === "no_project") return { ok: false, reason: "no_project" };
		if ("ok" in a) throw new Error(`control refused ${task}'s sandbox token: ${a.reason}`);
		if (a.project !== projectPath(business)) throw new Error(`control's token for ${task} is on ${a.project}, not ${projectPath(business)}`);
		return a;
	};
}

// A sandboxed session's tool calls and hooks, which its host hands to the runner: control's answer to each, judged on
// the run's own key in the body, never on the internal key.
export const controlRelay =
	(control: string, fetchFn: typeof fetch = fetch) =>
	async (path: string, body: string): Promise<{ status: number; body: string }> => {
		const r = await fetchFn(`${control.replace(/\/+$/, "")}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body });
		return { status: r.status, body: await r.text() };
	};

// Where the setup file's `transcripts` says each session's record goes: the transcripts account's URL, whose `runs`
// container the runner's managed identity may only create blobs in (infra/audit), or a directory.
export async function transcriptStore(where: string, e: Readonly<Record<string, string | undefined>>, f: typeof fetch = fetch): Promise<TranscriptStore> {
	if (!where.startsWith("https://")) return localStore(where);
	const [{ blobTranscripts }, { azureStore }, { storageToken }] = await Promise.all([import("../audit/transcripts.ts"), import("../audit/store.ts"), import("../audit/job.ts")]);
	return blobTranscripts(azureStore((url, init) => f(url, init), { audit: "", transcripts: where.replace(/\/$/, "") }, () => storageToken(e, f)));
}

// The CLI as a command: a TypeScript file, such as fake-cli.ts, runs through this Node.
export function executable(cli: string, dir: string): string {
	if (!cli.endsWith(".ts")) return cli;
	const bin = join(dir, "bin", "cli");
	mkdirSync(dirname(bin), { recursive: true });
	writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`);
	chmodSync(bin, 0o755);
	return bin;
}

// The entry: the environment, a setup file, control's address for the requests and the MCP bridge, and the clock, the
// rehearsal's offset clock when OFFICE_CLOCK_FILE names one.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const e = process.env;
	const need = (k: string) => e[k] ?? (process.stderr.write(`main.ts needs ${k}\n`), process.exit(2));
	const control = e.OFFICE_CONTROL_URL;
	const file = e.RUNNER_SETUP ? (JSON.parse(readFileSync(e.RUNNER_SETUP, "utf8")) as { rolesDir?: string; thirdPartyRoot: string; registry: string; accounts: AccountConfig[]; transcripts: string; timeoutMs?: number; pollMs?: number; sandbox?: { url: string; key: string } }) : null;
	const setup: RunnerSetup | undefined =
		file && control
			? {
					rolesDir: file.rolesDir ?? join(REPO, "roles"),
					thirdPartyRoot: file.thirdPartyRoot,
					registry: parseRegistry(JSON.parse(readFileSync(file.registry, "utf8"))),
					accounts: file.accounts,
					store: await transcriptStore(file.transcripts, e),
					mcp: (run, key) => ({ command: process.execPath, args: [join(REPO, "packages/control/tools/mcp.ts")], env: { OFFICE_CONTROL_URL: control, OFFICE_RUN: run, OFFICE_RUN_KEY: key } }),
					timeoutMs: file.timeoutMs ?? 30 * 60_000,
					...(file.pollMs ? { pollMs: file.pollMs } : {}),
					request: controlRequest(control, readFileSync(need("INTERNAL_KEY"), "utf8").trim()),
					mint: controlMint(control, readFileSync(need("INTERNAL_KEY"), "utf8").trim()),
					...(file.sandbox ? { sandbox: sandboxAt({ url: file.sandbox.url, key: readFileSync(file.sandbox.key, "utf8").trim(), control: controlRelay(control) }) } : {}),
				}
			: undefined;
	const clock: LoopClock = e.OFFICE_CLOCK_FILE
		? await import("../core/clock.ts").then((m) => m.loopClock(m.offsetClock(e.OFFICE_CLOCK_FILE as string)))
		: { now: () => new Date().toISOString() as ReturnType<LoopClock["now"]>, every: (ms, tick) => ((h) => () => clearInterval(h))(setInterval(tick, ms)) };
	const runner = await startRunner({ OFFICE_ENV: need("OFFICE_ENV") as Environment, DATABASE_URL: need("DATABASE_URL"), ENTITY: need("ENTITY") as LegalEntityId }, { clock, cli: need("RUNNER_CLI"), ...(setup ? { setup } : {}) });
	console.log(JSON.stringify({ type: "runner.started", entity: e.ENTITY, control: setup ? control : null }));
	for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => void runner.stop().then(() => process.exit(0)));
}
