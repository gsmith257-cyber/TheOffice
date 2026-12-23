// The replay stage of gate G-36 as a command (docs/spec/06-agents-and-models.md#evaluation-stages, evals/README.md). It
// runs each replayable case of a task type's evaluation set as one real session, through runAgent and evaluate(), on the
// runner's own registry, accounts and CLI. The case is the whole world of its session: a tool server on this process's
// loopback answers each call from the case, and the ledger is in memory. It holds no database, control or executor
// address, so no replay reads or writes production.
//   node packages/runner/replay.ts --all | --type <name> [--type <name> ...] --setup <setup.json> --cli <claude>
//        [--tool claude-code|codex] [--repo <dir>]
// setup.json is the runner's own RUNNER_SETUP file (main.ts). Each type that passes gets its committed result at
// evaluations/<type>/<sha256>.json (packages/control/tasks/replay.ts). A type that fails writes nothing. Exit 0 when
// every type passed, 1 when one failed, 2 when a replay could not run to its end, such as with no room on an account.
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { compose, fixedPart } from "../control/briefings/briefing.ts";
import { loadTaskTypes } from "../control/tasks/load.ts";
import { replayable, writeReplayResult } from "../control/tasks/replay.ts";
import { recordsOf } from "../control/tools/records.ts";
import { viewsOf } from "../control/tools/views.ts";
import type { RoleTitle } from "../core/authority/kinds.ts";
import { newId } from "../core/ids.ts";
import { hiredTitle } from "../core/staffing/staffing.ts";
import { CHECKS, REVIEW_TYPE, type ReviewInput, type ReviewVerdict } from "../core/tasks/accept.ts";
import { agrees, badReport, type CaseReplay, type EvalCase, type Registry as TaskTypes, type TaskType } from "../core/tasks/registry.ts";
import { validate } from "../core/tasks/schema.ts";
import { type Case, evaluate, type Evaluation } from "./eval.ts";
import type { AccountConfig, Ledger } from "./ledger.ts";
import { executable } from "./main.ts";
import { bindingFor, checkAccounts, parseRegistry, type Registry } from "./registry.ts";
import { type Deps, type RunOutcome, type RunRequest, runAgent } from "./run.ts";
import { localPlace } from "./session.ts";
import { loadSkill, loadThirdParty } from "./skills.ts";
import { localStore } from "./transcript.ts";
import { type Account, type AccountId, applySignal, type PlanUsagePolicy, type Tool } from "./usage.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// A replay that could not run to its end proves nothing about the task type, so it is no failed evaluation.
export class Unfinished extends Error {}

export type ReplayDeps = Pick<Deps, "rolesDir" | "thirdPartyRoot" | "registry" | "accounts" | "store" | "timeoutMs" | "bins" | "host" | "policy"> & {
	types: TaskTypes;
	briefingCap: number;
	// The most the replay's sessions on an API key may cost together, in millionths of a dollar.
	maxMicros?: number;
	now: () => number;
	log?: (line: string) => void;
	// Tests script their fake CLI through this. The command passes none.
	request?: (r: RunRequest, of: "case" | "review") => RunRequest;
};

// The accounts and their usage for this process's life, as ledger.ts keeps them on Postgres. An API key's sessions
// together cost at most `max_micros`, which the operator gives the command.
export function memoryLedger(configured: readonly AccountConfig[], max_micros = 0): Ledger {
	const accounts = new Map<string, Account>(
		configured.map((a) => [a.id, { id: a.id as AccountId, tool: a.tool, order: a.order, state: { kind: "active" }, reported: null, since_report_bps: 0, agent_bps: 0, ...("key_file" in a ? { cash: { week: max_micros, left: max_micros } } : {}) }]),
	);
	const set = (id: string, f: (a: Account) => Account) => accounts.set(id, f(accounts.get(id)!));
	const spend = (micros: number) => accounts.forEach((a) => a.cash && set(a.id, () => ({ ...a, cash: { ...a.cash!, left: a.cash!.left - micros } })));
	const held = new Map<string, { estimate_bps: number; ceiling: number }>();
	return {
		accounts: async () => [...accounts.values()],
		hire: async () => null,
		async start(s, _now, holds) {
			if (!holds([...accounts.values()])) return false;
			set(s.account, (a) => ({ ...a, agent_bps: a.agent_bps + s.estimate_bps, since_report_bps: a.since_report_bps + s.estimate_bps }));
			held.set(s.run, { estimate_bps: s.estimate_bps, ceiling: s.ceiling_micros ?? 0 });
			spend(s.ceiling_micros ?? 0);
			return true;
		},
		async finish(f) {
			const h = held.get(f.run);
			if (h && f.cost_micros !== null) {
				set(f.account, (a) => ({ ...a, agent_bps: a.agent_bps + f.used_bps - h.estimate_bps }));
				spend(f.cost_micros - h.ceiling);
			}
			if (f.signals.length) set(f.account, (a) => ({ ...f.signals.reduce((x, y) => applySignal(x, y, Date.now()), a), since_report_bps: 0 }));
		},
	};
}

type Report = { kind: string; body: unknown };
// A call other than a read that the case answered: what the session recorded, asked for or decided.
type Made = { tool: string; input: Record<string, unknown>; result: unknown };
type Session = { key: string; world: CaseReplay; type: TaskType; task: string; business: string | null; left: CaseAnswer[]; reports: Report[]; made: Made[] };
// The reads of each claim the session proposed, by its id and by its path, as the brain answers its author and a verifier.
const claimsOf = (made: readonly Made[]): CaseAnswer[] =>
	made
		.filter((m) => m.tool === "propose_claim")
		.flatMap((m) => {
			const { claim: id, path } = m.result as { claim: string; path: string };
			const { path: _, ...claim } = m.input;
			return [id, path].map((name): CaseAnswer => ({ tool: "query", of: "claims", ask: { claim: name }, answer: { ok: true, result: { path, claim: { id, ...claim, status: "proposed" }, cited_by: [] } } }));
		});
// Its requests, as the review's `reviewed` view lists them.
const requestsOf = (made: readonly Made[]) =>
	made
		.filter((m) => m.tool === "request_action")
		.map(({ input, result }) => {
			const { request, state } = result as { request?: unknown; state?: unknown };
			return { request, state, action: input.draft, ...(input.body === undefined ? {} : { message: { label: "untrusted" as const, value: input.body } }) };
		});

// What a call is about, as a case's answers name it: a query's view, a submit's record kind, a request's draft kind or
// the id a decision is on. An answer's `ask` narrows it to a call with those fields, the record's or the draft's own
// included, such as one venture of a venture view.
const inner = (input: Record<string, unknown>): Record<string, unknown> => {
	const x = input.record ?? input.draft;
	return typeof x === "object" && x !== null ? (x as Record<string, unknown>) : {};
};
const about = (input: Record<string, unknown>): string | null => {
	const of = input.view ?? inner(input).kind ?? input.request;
	return typeof of === "string" ? of : null;
};
type CaseAnswer = CaseReplay["answers"][number];
const sameCall = (a: CaseAnswer, b: CaseAnswer) => a.tool === b.tool && a.of === b.of && isDeepStrictEqual(a.ask, b.ask);
// The title a session of the type holds: a hired QA worker has one of its own.
export const titleOf = (t: TaskType): RoleTitle => (t.role === "worker" ? hiredTitle(t.skill) : (t.role.replaceAll("-", "_") as RoleTitle));
const fits = (a: CaseAnswer, tool: string, input: Record<string, unknown>) => a.tool === tool && (a.of === null || a.of === about(input)) && agrees({ ...input, ...inner(input) }, a.ask);

// The company's MCP server as a session's bridge and hooks see it (packages/control/tools/server.ts), over one case per
// run. `report` is kept for the judge. Every other granted tool answers with the first answer of the case that fits the
// call. Answers for the same call are taken in order, the last one again once they are used up, and a call the case does
// not foresee is refused as not_in_case.
export function caseTools(now: () => number) {
	const sessions = new Map<string, Session>();
	const live = (run: unknown, key: unknown): Session | null => {
		const s = typeof run === "string" ? sessions.get(run) : undefined;
		return s && typeof key === "string" && timingSafeEqual(Buffer.from(sha256(key)), Buffer.from(sha256(s.key))) ? s : null;
	};
	const refuse = (refused: string, message: string) => ({ ok: false as const, refused, message });
	function call(s: Session, tool: unknown, raw: unknown) {
		if (typeof tool !== "string" || !s.type.tools.includes(tool)) return refuse("not_granted", `this run's task type does not grant ${String(tool).slice(0, 64)}`);
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return refuse("bad_input", "the input is an object");
		const input = raw as Record<string, unknown>;
		if (tool === "report") {
			if (typeof input.kind !== "string" || typeof input.body !== "object" || input.body === null || Array.isArray(input.body)) return refuse("bad_input", "a report has a kind and a body object");
			const bad = badReport(s.type, input.kind, input.body);
			if (bad) return refuse("bad_report", bad);
			s.reports.push({ kind: input.kind, body: input.body });
			return { ok: true as const, result: { task: s.task, report: s.reports.length, body_sha256: sha256(JSON.stringify(input.body)) } };
		}
		const of = about(input);
		const own = claimsOf(s.made).find((a) => fits(a, tool, input));
		if (own) return own.answer;
		const at = s.left.findIndex((a) => fits(a, tool, input));
		if (at >= 0) {
			const a = s.left[at]!;
			if (s.left.some((x, i) => i > at && sameCall(x, a))) s.left.splice(at, 1);
			if (tool !== "query" && a.answer.ok) s.made.push({ tool, input, result: a.answer.result });
			return a.answer;
		}
		if (tool === "query" && of === "task")
			return { ok: true as const, result: { task: { id: s.task, state: "claimed", deadline: new Date(now() + 86_400_000).toISOString(), task_type: s.type.name, business: s.business, business_name: null, business_state: null }, reports: [] } };
		// What the role may submit, decide and read is the company's own, the same in every case.
		if (tool === "query" && of === "records") return { ok: true as const, result: recordsOf(titleOf(s.type), s.type.tools.includes("request_action")) };
		if (tool === "query" && of === "views") return { ok: true as const, result: { views: viewsOf(titleOf(s.type)) } };
		return refuse("not_in_case", `nothing answers ${tool}${of ? ` ${of}` : ""} here`);
	}
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (b: Buffer) => chunks.push(b));
		req.on("end", () => {
			const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
			let body: Record<string, unknown>;
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				return send(400, { error: "bad request" });
			}
			const s = live(body.run, body.key);
			if (req.url === "/tool") return send(200, s ? call(s, body.tool, body.input) : refuse("bad_key", "no such run"));
			if (req.url === "/hook") return send(s ? 200 : 403, s ? { allowed: true } : { allowed: false, reason: "bad_key" });
			send(404, { error: "not found" });
		});
	});
	return {
		open: (run: string, s: Omit<Session, "left" | "reports" | "made">): void => void sessions.set(run, { ...s, left: [...s.world.answers], reports: [], made: [] }),
		reports: (run: string): readonly Report[] => sessions.get(run)?.reports ?? [],
		made: (run: string): readonly Made[] => sessions.get(run)?.made ?? [],
		listen: () => new Promise<string>((ok) => server.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))),
		close: () => new Promise<void>((ok) => server.close(() => ok())),
	};
}

// Why a case's result fails, or null: the result schema, the type's deterministic check, then the values the case
// expects. A reviewer or a person judges the rest.
export function caseProblem(t: TaskType, c: EvalCase, output: unknown, types: TaskTypes): string | null {
	if (output === undefined) return `the run attached no ${t.output.kind}`;
	const bad = validate(t.output.schema, output);
	if (bad.length) return bad.join("; ");
	const why = t.acceptance.kind === "check" ? CHECKS[t.acceptance.check]!(c.input, output, types) : null;
	if (why) return why;
	const off = Object.entries(c.replay!.expect).filter(([k, v]) => !agrees((output as Record<string, unknown>)[k], v));
	return off.length ? off.map(([k, v]) => `${k} is ${JSON.stringify((output as Record<string, unknown>)[k])}, and the case expects ${JSON.stringify(v)}`).join("; ") : null;
}

// What the review's session reads, as in production (packages/control/tools/views.ts `reviewed`): the playbook the run
// worked to, its reports and requests, the claims it proposed and the views its author read. A case's views do not
// change with what a run records, so the briefing says what this one recorded.
export function reviewWorld(t: TaskType, c: EvalCase, of: { run: string; reports: readonly Report[]; made: readonly Made[]; at: number }): CaseReplay {
	const views = viewsOf(titleOf(t));
	const reviewed = {
		run: of.run,
		task_type: t.name,
		author: { title: titleOf(t), business: (c.input as { business?: string }).business ?? null },
		playbook: t.playbook.text,
		acceptance: t.acceptance,
		reports: of.reports.map((r) => ({ ...r, recorded_at: new Date(of.at).toISOString() })),
		requests: requestsOf(of.made),
		views,
	};
	const query = (view: string, result: unknown): CaseAnswer => ({ tool: "query", of: view, ask: {}, answer: { ok: true, result } });
	const read = c.replay!.answers.filter((a, i, all) => a.tool === "query" && !all.some((b, j) => j > i && sameCall(a, b)));
	const recorded = of.made.filter((m) => m.tool !== "request_action").map((m) => `- ${m.tool} ${JSON.stringify(m.input)}, answered ${JSON.stringify(m.result)}`);
	const briefing = [
		...(c.replay!.briefing ? [c.replay!.briefing] : []),
		...(recorded.length ? [`## What the run recorded\n\nThis is an evaluation. The views show the company as the run found it, so they do not show these calls of the run, which control accepted:\n\n${recorded.join("\n")}`] : []),
	];
	return { briefing: briefing.length ? briefing.join("\n\n") : null, answers: [query("reviewed", reviewed), query("views", { views }), ...claimsOf(of.made), ...read], files: {}, expect: {} };
}

export type Replayed = { evaluation: Evaluation; problems: { case: string; problem: string }[] };

// One task type's replay on one tool's binding. It throws Unfinished when a case's session never ran.
export async function replayType(t: TaskType, tool: Tool, x: ReplayDeps): Promise<Replayed> {
	const cases = replayable(t);
	if (!cases.length) throw new Unfinished(`${t.name}'s evaluation set holds no case a session can replay`);
	const review = t.acceptance.kind === "check" ? null : (x.types.types.get(REVIEW_TYPE) ?? null);
	if (t.acceptance.kind !== "check" && !review) throw new Unfinished(`${t.name} needs ${REVIEW_TYPE}, which is not registered`);
	const log = x.log ?? (() => {});
	const tools = caseTools(x.now);
	const scratch = mkdtempSync(join(tmpdir(), "replay-"));
	const url = await tools.listen();
	const problems: Replayed["problems"] = [];
	try {
		const base: Omit<Deps, "mcp" | "evaluated"> = {
			rolesDir: x.rolesDir,
			thirdPartyRoot: x.thirdPartyRoot,
			registry: { ...x.registry, bindings: x.registry.bindings.filter((b) => b.tool === tool) },
			accounts: x.accounts,
			policy: x.policy,
			bins: x.bins,
			host: x.host,
			ledger: memoryLedger(x.accounts, x.maxMicros),
			store: x.store,
			timeoutMs: x.timeoutMs,
			scratch,
			now: x.now,
		};
		// A session's bridge names its run, which is when its case opens on the tool server.
		const mcp =
			(of: TaskType, world: CaseReplay, task: string, business: string | null): Deps["mcp"] =>
			(run, key) => {
				tools.open(run, { key, world, type: of, task, business });
				return { command: process.execPath, args: [join(REPO, "packages/control/tools/mcp.ts")], env: { OFFICE_CONTROL_URL: url, OFFICE_RUN: run, OFFICE_RUN_KEY: key } };
			};
		// A sandboxed session runs here too: this process holds no database, internal key or sandbox token, and the case's
		// files stand in for the venture's repository.
		const world = (m: Deps["mcp"]): Pick<Deps, "mcp" | "sandbox"> => ({ mcp: m, sandbox: { place: localPlace({ ...base, mcp: m }), for: null } });
		// The request control builds for a task of the type (tasks.ts `request`), with the case's briefing as its sections.
		const requestFor = (of: TaskType, input: unknown, briefing: string | null, kind: "case" | "review"): RunRequest => {
			const task = newId("task");
			const b = compose({ fixed: [...fixedPart(of, { id: task, input }), ...(briefing ? [briefing] : [])], sections: [], cap: x.briefingCap });
			if (!b.ok) throw new Unfinished(`${of.name}: a case's briefing is ${b.tokens} tokens, over the cap of ${x.briefingCap}`);
			const r: RunRequest = {
				task,
				task_type: of.name,
				task_type_sha256: of.sha256,
				role: newId("role"),
				identity: of.role === "worker" ? "worker" : of.role,
				entity: newId("legal_entity"),
				business: (input as { business?: string }).business ?? null,
				skill: of.skill,
				tier: of.tier,
				// P0, so no replay waits for the off-peak hours its own class would.
				priority: "P0",
				estimate_bps: of.budget.usage_bps,
				tokens: of.budget.tokens,
				sandbox: of.sandbox,
				tools: of.tools,
				data_classes: of.touches.data_classes,
				prompt: b.briefing.text,
				maxTurns: of.budget.calls,
			};
			return x.request?.(r, kind) ?? r;
		};
		const lastReport = (run: string, of: TaskType) => tools.reports(run).filter((r) => r.kind === of.output.kind).at(-1)?.body;
		// The reviewer session a reviewer-accepted type's result goes to at L1. The owner's acceptance of a person-accepted
		// type is stood in for by the same review.
		const reviewed = async (c: EvalCase, run: string, output: unknown): Promise<string | null> => {
			const input: ReviewInput = { run, task_type: t.name, tier: review!.tier, input: JSON.stringify(c.input), output: JSON.stringify(output) };
			const w = reviewWorld(t, c, { run, reports: tools.reports(run), made: tools.made(run), at: x.now() });
			const r = requestFor(review!, input, w.briefing, "review");
			const o = await runAgent(r, { ...base, ...world(mcp(review!, w, r.task, r.business)), evaluated: async () => ({ ok: true, stage: null }) });
			if (o.kind !== "finished") throw new Unfinished(`${t.name}: ${c.name}: the review ${o.kind}: ${o.reason}`);
			const v = lastReport(o.run, review!) as ReviewVerdict | undefined;
			if (o.outcome !== "succeeded" || v === undefined || validate(review!.output.schema, v).length || v.run !== run) return "the reviewer attached no verdict on the run";
			return v.accepted ? null : `the reviewer rejected it: ${v.reason}`;
		};
		const run: (Case & { of: EvalCase; deps: Pick<Deps, "mcp" | "files" | "sandbox"> })[] = cases.map((c) => {
			const request = requestFor(t, c.input, c.replay!.briefing, "case");
			return { name: c.name, request, of: c, deps: { ...world(mcp(t, c.replay!, request.task, request.business)), files: c.replay!.files } };
		});
		const evaluation = await evaluate({
			stage: "replay",
			tool,
			cases: run,
			pass_bps: t.eval_set.pass_bps,
			deps: { ...base, mcp: run[0]!.deps.mcp, evaluated: async () => ({ ok: false, reason: "no_evaluation" }) },
			async accept(c, o) {
				const of = (c as (typeof run)[number]).of;
				const id = (o as Extract<RunOutcome, { kind: "finished" }>).run;
				const output = lastReport(id, t);
				const problem = caseProblem(t, of, output, x.types) ?? (review ? await reviewed(of, id, output) : null);
				if (problem) problems.push({ case: of.name, problem });
				return problem === null;
			},
			async record() {},
		});
		for (const c of evaluation.cases) {
			if (c.outcome.kind !== "finished") throw new Unfinished(`${t.name}: ${c.name}: the session ${c.outcome.kind}: ${c.outcome.reason}`);
			if (c.outcome.outcome === "failed") problems.push({ case: c.name, problem: `the session failed: ${c.outcome.reason}` });
			log(`${c.accepted ? "ok  " : "FAIL"} ${t.name}: ${c.name}${c.accepted ? "" : `: ${problems.find((p) => p.case === c.name)?.problem}`}`);
		}
		return { evaluation, problems };
	} finally {
		await tools.close();
		rmSync(scratch, { recursive: true, force: true });
	}
}

// Whether a session of the type can run on the tool: a sandboxed type and a skill whose third-party skills load only in
// Claude Code never run on Codex, and a tier may have no binding there (run.ts attempt).
export function runsOn(t: TaskType, tool: Tool, rolesDir: string, registry: Registry): boolean {
	const third = loadThirdParty(rolesDir);
	return (!t.sandbox || tool === "claude-code") && loadSkill(rolesDir, t.skill).uses.every((u) => third.find((p) => p.name === u)?.routes.includes(tool) ?? false) && bindingFor(registry, t.tier, tool) !== null;
}

export async function main(argv: readonly string[], out: (line: string) => void, over: Partial<ReplayDeps> = {}): Promise<number> {
	const { values: a } = parseArgs({ args: [...argv], options: { all: { type: "boolean" }, type: { type: "string", multiple: true }, setup: { type: "string" }, cli: { type: "string" }, tool: { type: "string" }, repo: { type: "string" }, "max-usd": { type: "string" } } });
	const tool = a.tool ?? "claude-code";
	if (!a.setup || !a.cli || (tool !== "claude-code" && tool !== "codex") || !!a.all === !!a.type?.length) {
		out("usage: replay.ts --all | --type <name> [...] --setup <setup.json> --cli <claude> [--tool claude-code|codex] [--max-usd <n>] [--repo <dir>]");
		return 2;
	}
	const repo = resolve(a.repo ?? REPO);
	const f = JSON.parse(readFileSync(a.setup, "utf8")) as { thirdPartyRoot: string; registry: string; accounts: AccountConfig[]; transcripts: string; timeoutMs?: number };
	const operating = JSON.parse(readFileSync(join(repo, "spec/policy/operating.launch.json"), "utf8"));
	const rolesDir = join(repo, "roles");
	const types = loadTaskTypes(join(repo, "task-types"), rolesDir);
	const registry = parseRegistry(JSON.parse(readFileSync(f.registry, "utf8")));
	checkAccounts(f.accounts, registry);
	const maxUsd = Number(a["max-usd"]);
	if (f.accounts.some((x) => x.tool === tool && "key_file" in x) && !(maxUsd > 0)) {
		out("the setup's account is an API key, which pays for each session: say the most the replay may cost with --max-usd");
		return 2;
	}
	const bin = mkdtempSync(join(tmpdir(), "replay-cli-"));
	const cli = executable(a.cli, bin);
	const policy: PlanUsagePolicy = { ...operating.plan_usage, p0_reserved_bps: operating.p0_reserved_bps };
	const deps: ReplayDeps = { rolesDir, thirdPartyRoot: f.thirdPartyRoot, registry, accounts: f.accounts, store: localStore(f.transcripts), timeoutMs: f.timeoutMs ?? 30 * 60_000, bins: { "claude-code": cli, codex: cli }, host: process.env, policy, types, briefingCap: operating.loop.briefing_max_tokens, ...(maxUsd > 0 ? { maxMicros: maxUsd * 1_000_000 } : {}), now: Date.now, log: out, ...over };
	let code = 0;
	try {
		for (const name of a.type ?? [...types.types.keys()]) {
			const t = types.types.get(name);
			if (!t) {
				out(`${name} is not a registered task type`);
				return 2;
			}
			if (!runsOn(t, tool, rolesDir, registry)) {
				out(`skip ${name}: no session of it runs on ${tool}`);
				if (a.type) code = Math.max(code, 1);
				continue;
			}
			const { evaluation } = await replayType(t, tool, deps);
			if (evaluation.passed) out(`passed ${name}: ${writeReplayResult(repo, t, evaluation, new Date(deps.now()))}`);
			else {
				out(`failed ${name}: ${evaluation.cases.filter((c) => !c.accepted).length} of ${evaluation.cases.length} cases`);
				code = 1;
			}
		}
		return code;
	} catch (e) {
		if (!(e instanceof Unfinished)) throw e;
		out(`stopped: ${e.message}`);
		return 2;
	} finally {
		rmSync(bin, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2), (l) => console.log(l));
