// One agent run, start to finish (build plan PR-12, docs/spec/06-agents-and-models.md#runtime-contract). Every refusal
// happens before the session starts and before any row is written: a skill the role may not run (G-67), a task type
// outside a worker's hire, a tier with no binding or input beyond its data terms (G-37), a task type with no content
// hash or a key with no passing evaluation (G-36), a command line that breaks the start check (launch.ts), or no account
// with room (usage.ts, G-56), or for a worker none on its hire's route or no room left in its allowance. A started
// run always finishes: its transcript streams through the redactor into the transcript store, and a run whose
// transcript did not store fails (G-72).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { DataClass } from "../core/authority/kinds.ts";
import { newId } from "../core/ids.ts";
import { redact } from "../core/redact/redact.ts";
import { type AccountConfig, type Ledger, spent } from "./ledger.ts";
import { builtinsLoaded, checkLaunch, type Launch, launchFor, MCP_SERVER, type Session } from "./launch.ts";
import { type Binding, bindingFor, pstackModels, type Registry, type Tier } from "./registry.ts";
import { loadSkill, loadThirdParty, mayRun, Refused, sha256, stage } from "./skills.ts";
import { read, type Seen } from "./stream.ts";
import type { TranscriptStore } from "./transcript.ts";
import { type Account, type AccountId, type PlanUsagePolicy, place, type Priority, type Tool } from "./usage.ts";

export type RunRequest = {
	task: string;
	task_type: string;
	// The content hash of the task type's files, from the task-type registry (packages/core/tasks/registry.ts).
	task_type_sha256: string;
	role: string;
	identity: string;
	entity: string;
	business: string | null;
	skill: string;
	tier: Tier;
	priority: Priority;
	estimate_bps: number;
	sandbox: boolean;
	tools: readonly string[];
	data_classes: readonly DataClass[];
	// The briefing and the task, as the session's first prompt. A development session opens with /pstack:poteto-mode
	// before it.
	prompt: string;
	maxTurns: number;
	// An adhoc run's only evaluation path (G-36): the registered task types of its skill whose evaluation it may borrow
	// (packages/core/tasks/adhoc.ts borrowable). The run starts when the key of one of them, recomputed with that type's
	// name, content hash and tools, has passing records. Absent for a registered task type, whose own key counts.
	borrowed?: readonly { task_type: string; task_type_sha256: string; tools: readonly string[] }[];
};

// Whether a run may start under an evaluation key (G-36). While the key is in its canary, canaryRuns is the most runs the
// canary takes. canary_full waits for the verdicts of those, and the other two refuse the run.
export type Evaluated = { ok: true; canaryRuns: number | null } | { ok: false; reason: "no_evaluation" | "canary_failed" | "canary_full" };

export type Deps = {
	rolesDir: string;
	thirdPartyRoot: string;
	// Where each run's working directory and private files live while it runs; both are deleted when it ends.
	scratch: string;
	registry: Registry;
	accounts: readonly AccountConfig[];
	policy: PlanUsagePolicy;
	bins: { "claude-code": string; codex: string };
	host: Readonly<Record<string, string | undefined>>;
	ledger: Ledger;
	store: TranscriptStore;
	evaluated(key: string): Promise<Evaluated>;
	// How a session starts the company's MCP server: the bridge command, given the run's id and key.
	mcp(run: string, key: string): { command: string; args: readonly string[]; env: Readonly<Record<string, string>> };
	// Lays files into the run's working folder before the session starts: a replay's case (replay.ts).
	lay?(workDir: string): void;
	now(): number;
	timeoutMs: number;
	// The command line builder; tests replace it to show that the start check holds whoever builds the command.
	build?: typeof launchFor;
};

export type RunOutcome =
	| { kind: "refused"; reason: string; message: string }
	| { kind: "queued"; reason: string }
	| { kind: "finished"; run: string; account: AccountId; outcome: "succeeded" | "failed"; reason: string | null; transcript: { sha256: string; bytes: number } | null };

// G-36: an evaluation record is keyed by everything the run would load: roles/COMMON.md, the skill, the task type with
// the content hash of its files (its own file with both schemas, its playbook and its evaluation set), the tools it
// grants, the tier binding's tool, model, agent model, effort, context size and data terms, and the pins of the
// third-party skills the skill uses with the command each opens the session with. A change to any of them runs only
// after its own evaluation passes.
export function evaluationKey(rolesDir: string, r: Pick<RunRequest, "skill" | "task_type" | "task_type_sha256" | "tier" | "tools">, b: Binding): string {
	const skill = loadSkill(rolesDir, r.skill);
	const pins = loadThirdParty(rolesDir).filter((t) => skill.uses.includes(t.name)).map((t) => [t.name, t.commit, t.path, t.invoke]);
	const common = sha256(readFileSync(join(rolesDir, "COMMON.md"), "utf8"));
	return sha256(JSON.stringify([common, skill.sha256, r.task_type, r.task_type_sha256, [...r.tools].sort(), r.tier, b.tool, b.model, b.agent_model, b.effort, b.context_tokens, [...b.data_classes].sort(), pins]));
}

// A placement can lose a race to another run's start, which then places the run again (ledger.ts).
const PLACEMENTS = 3;
// Why a request's task_type_sha256 is not the content hash the registry computes, or null when it is. Any other value,
// missing or empty included, would key every version of the task type alike, so the runner and the evaluation runner
// refuse it, as no_task_type_hash, before they write anything. The value must be a string itself: a regular expression
// test turns an array or a String object holding the hash into that hash, and the run's key would then hold no string.
export const noTaskTypeHash = (r: Pick<RunRequest, "task_type" | "task_type_sha256">): string | null =>
	typeof r.task_type_sha256 === "string" && /^[0-9a-f]{64}$/.test(r.task_type_sha256) ? null : `task_type_sha256 ${JSON.stringify(r.task_type_sha256)} is not the content hash of ${r.task_type}'s files`;

export async function runAgent(req: RunRequest, d: Deps): Promise<RunOutcome> {
	const unhashed = noTaskTypeHash(req);
	if (unhashed) return { kind: "refused", reason: "no_task_type_hash", message: unhashed };
	for (let i = 0; i < PLACEMENTS; i++) {
		const o = await attempt(req, d);
		if (o) return o;
	}
	return { kind: "queued", reason: "no_room" };
}

// One placement of the run, or null when another run's start took its room first.
async function attempt(req: RunRequest, d: Deps): Promise<RunOutcome | null> {
	let skill;
	try {
		skill = loadSkill(d.rolesDir, req.skill);
		mayRun(skill, req.identity);
	} catch (e) {
		if (e instanceof Refused) return { kind: "refused", reason: e.reason, message: e.message };
		throw e;
	}
	// G-37: a hired worker runs only the task types of its hire, on its hire's route, and while its allowance there is
	// spent this week its task waits in the queue, neither refused nor failed, until the week resets or the allowance grows.
	// A retired worker runs nothing, and a paused one's task waits until control makes it active (03's worker lifecycle).
	const hire = await d.ledger.hire(req.role, d.now());
	if (hire?.state === "retired") return { kind: "refused", reason: "worker_retired", message: `${req.role} is retired` };
	if (hire?.state === "paused") return { kind: "queued", reason: "worker_paused" };
	if (hire && !hire.task_types.includes(req.task_type)) return { kind: "refused", reason: "outside_hire", message: `${req.task_type} is not one of the task types ${req.role} was hired for` };
	if (hire && spent(hire, req.estimate_bps)) return { kind: "queued", reason: "allowance_spent" };
	const thirdParty = loadThirdParty(d.rolesDir);
	// The tools this run could use: Claude Code first, and only Claude Code for a sandbox or a skill whose third-party
	// skills load only there.
	const tools = (["claude-code", "codex"] as const).filter((t) => (!req.sandbox || t === "claude-code") && skill.uses.every((u) => thirdParty.find((x) => x.name === u)?.routes.includes(t) ?? false) && bindingFor(d.registry, req.tier, t));
	if (!tools.length) return { kind: "refused", reason: "no_binding", message: `no ${req.tier} binding on a tool that loads ${skill.name}` };
	const routed = (all: Account[]) => all.filter((a) => !hire || a.id === hire.route);
	const accounts = routed(await d.ledger.accounts(d.now()));
	const work = (tool: Tool) => ({ priority: req.priority, estimate_bps: req.estimate_bps, tool });
	let placed: { tool: Tool; account: AccountId } | null = null;
	let queued = "no_account";
	for (const tool of tools) {
		const p = place(accounts, work(tool), d.policy, d.now());
		if (p.kind === "run") {
			placed = { tool, account: p.account };
			break;
		}
		queued = p.reason;
	}
	if (!placed) return { kind: "queued", reason: queued };
	const binding = bindingFor(d.registry, req.tier, placed.tool)!;
	const beyond = req.data_classes.filter((c) => !binding.data_classes.includes(c));
	if (beyond.length) return { kind: "refused", reason: "data_terms", message: `the ${req.tier} binding's data terms do not allow ${beyond.join(", ")}` };
	const keys = (req.borrowed ?? [req]).filter((b) => !noTaskTypeHash(b)).map((b) => evaluationKey(d.rolesDir, { ...req, ...b }, binding));
	let key: string | null = null;
	let canaryRuns: number | null = null;
	let why: Extract<Evaluated, { ok: false }>["reason"] = "no_evaluation";
	for (const k of keys) {
		const e = await d.evaluated(k);
		// adhoc borrows only an evaluation that is finished: its runs are no part of another type's canary.
		if (!e.ok) why = req.borrowed ? why : e.reason;
		else if (!req.borrowed || e.canaryRuns === null) {
			key = k;
			canaryRuns = e.canaryRuns;
			break;
		}
	}
	if (!key && why === "canary_full") return { kind: "queued", reason: why };
	if (!key && why === "canary_failed") return { kind: "refused", reason: why, message: `evaluation key ${keys[0]} failed its canary, so ${req.task_type} runs again only once its files change and pass` };
	if (!key) return { kind: "refused", reason: why, message: `no passing replay and shadow records for evaluation key ${keys.join(" or ") || `of a task type ${req.task_type} may borrow`}` };

	const run = newId("agent_run");
	const runKey = randomBytes(32).toString("hex");
	const base = join(d.scratch, run);
	const workDir = join(base, "work");
	const own = join(base, "run");
	try {
		mkdirSync(own, { recursive: true, mode: 0o700 });
		const staged = stage({ rolesDir: d.rolesDir, workDir, skill, identity: req.identity, tool: placed.tool, thirdPartyRoot: d.thirdPartyRoot, thirdParty });
		d.lay?.(workDir);
		const mcp = d.mcp(run, runKey);
		writeFileSync(join(own, "instructions.md"), staged.instructions, { mode: 0o600 });
		writeFileSync(join(own, "mcp.json"), JSON.stringify({ mcpServers: { [MCP_SERVER]: { type: "stdio", ...mcp } } }), { mode: 0o600 });
		if (staged.opensWith?.startsWith("/pstack:")) {
			mkdirSync(join(workDir, ".claude", "rules"), { recursive: true });
			writeFileSync(join(workDir, ".claude", "rules", "pstack-models.md"), pstackModels(binding));
		}
		const session: Session = {
			tool: placed.tool,
			sandbox: req.sandbox,
			binding,
			workDir,
			accountHome: d.accounts.find((a) => a.id === placed.account)!.home,
			mcp,
			mcpConfigFile: join(own, "mcp.json"),
			instructionsFile: join(own, "instructions.md"),
			plugins: staged.plugins,
			prompt: staged.opensWith ? `${staged.opensWith} ${req.prompt}` : req.prompt,
			maxTurns: req.maxTurns,
		};
		const launch = (d.build ?? launchFor)(session, d.bins, d.host);
		const bad = checkLaunch(launch, session);
		if (bad) return { kind: "refused", reason: bad.slice(0, bad.indexOf(":")), message: bad };

		const started = { run, task: req.task, role: req.role, entity: req.entity, business: req.business };
		const holds = (now: Account[]) => {
			const p = place(routed(now), work(placed.tool), d.policy, d.now());
			return p.kind === "run" && p.account === placed.account;
		};
		const began = await d.ledger.start(
			{
				...started,
				keySha256: sha256(runKey),
				evaluationKey: key,
				canaryRuns,
				sandbox: req.sandbox,
				tools: req.tools,
				account: placed.account,
				priority: req.priority,
				estimate_bps: req.estimate_bps,
				payload: { run, role: req.identity, skill: skill.name, skill_sha256: skill.sha256, task_type: req.task_type, tier: req.tier, route: placed.account, tool: placed.tool, briefing_sha256: sha256(req.prompt), evaluation_key: key },
			},
			d.now(),
			holds,
		);
		if (!began) return null;
		const ended = await session_(launch, placed.tool, req.sandbox, run, d);
		const outcome = ended.reason ? "failed" : "succeeded";
		await d.ledger.finish({
			...started,
			account: placed.account,
			transcript_sha256: ended.transcript?.sha256 ?? null,
			outcome,
			used_bps: req.estimate_bps,
			signals: ended.seen.signals,
			payload: {
				run,
				outcome,
				...(ended.reason ? { reason: ended.reason } : {}),
				usage: { estimate_bps: req.estimate_bps, reported: ended.seen.result?.usage ?? {} },
				transcript_sha256: ended.transcript?.sha256 ?? null,
				transcript_bytes: ended.transcript?.bytes ?? null,
			},
		});
		return { kind: "finished", run, account: placed.account, outcome, reason: ended.reason, transcript: ended.transcript };
	} catch (e) {
		if (e instanceof Refused) return { kind: "refused", reason: e.reason, message: e.message };
		throw e;
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

// Runs the session and streams its output to the store. Resolves with the failure reason, or null when it succeeded.
async function session_(l: Launch, tool: Tool, sandbox: boolean, run: string, d: Deps): Promise<{ reason: string | null; transcript: { sha256: string; bytes: number } | null; seen: Seen }> {
	const seen: Seen = { signals: [], result: null };
	let writer;
	try {
		writer = await d.store.open(run);
	} catch {
		return { reason: "transcript_unstored", transcript: null, seen };
	}
	let reason: string | null = null;
	const child = spawn(l.command, l.args, { cwd: l.cwd, env: l.env, stdio: ["ignore", "pipe", "pipe"] });
	const stop = (why: string) => {
		reason ??= why;
		child.kill("SIGTERM");
	};
	const timer = setTimeout(() => stop("timed_out"), d.timeoutMs);
	child.stderr.resume();
	const exited = new Promise<number | null>((resolve) => {
		child.on("error", () => {
			reason ??= "session_failed";
			resolve(null);
		});
		child.on("close", (code) => resolve(code));
	});
	for await (const line of createInterface({ input: child.stdout })) {
		const clean = redact(line, "transcript");
		try {
			await writer.write(`${clean}\n`);
		} catch {
			stop("transcript_unstored");
		}
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		read(tool, event, seen);
		const builtins = builtinsLoaded(event);
		if (!sandbox && builtins?.length) stop(`builtin_tools_loaded: ${builtins.join(", ")}`);
	}
	const code = await exited;
	clearTimeout(timer);
	let transcript: { sha256: string; bytes: number } | null = null;
	try {
		const stored = await writer.finish();
		// A write that failed leaves the transcript incomplete, whatever the store answers when it closes.
		if (reason !== "transcript_unstored") transcript = stored;
	} catch {
		reason = "transcript_unstored";
	}
	if (!reason && (code !== 0 || !seen.result?.ok)) reason = "session_failed";
	return { reason, transcript, seen };
}
