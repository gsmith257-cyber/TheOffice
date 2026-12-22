// The replay command (replay.ts) against fake-cli.ts, with no database: a case's session reads only what the case holds,
// its result is judged by the schema, the type's check, the case's expected values and, for a reviewer-accepted type, a
// reviewer session, and only a full pass writes a result. No real CLI or account is used.
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadTaskTypes } from "../control/tasks/load.ts";
import { noReplay, resultPath, roleFiles } from "../control/tasks/replay.ts";
import type { TaskType } from "../core/tasks/registry.ts";
import { bindingFor, parseRegistry } from "./registry.ts";
import { caseTools, main, memoryLedger, type ReplayDeps, replayType, Unfinished } from "./replay.ts";
import { evaluationKey, type RunRequest } from "./run.ts";
import { managedSettings } from "./sandbox.ts";
import { localStore } from "./transcript.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const operating = JSON.parse(readFileSync(join(REPO, "spec/policy/operating.launch.json"), "utf8"));
const thirdParty = JSON.parse(readFileSync(join(REPO, "roles/third-party.json"), "utf8")).skills as { name: string; commit: string; path: string }[];
const TICKET = "tkt_01JF6Q3M8V0000000000000001";
const REQUEST = "req_01JF6Q3M8V0000000000000001";

let tmp: string;
let repo: string;
before(() => {
	tmp = mkdtempSync(join(tmpdir(), "replay-test-"));
	repo = join(tmp, "repo");
	for (const d of ["roles", "task-types", "spec/policy"]) cpSync(join(REPO, d), join(repo, d), { recursive: true });
	mkdirSync(join(tmp, "bin"));
	cpSync(join(REPO, "packages/runner/fake-cli.ts"), join(tmp, "bin", "fake-cli.ts"));
	writeFileSync(join(tmp, "bin", "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(tmp, "bin", "fake-cli.ts")}" "$@"\n`);
	chmodSync(join(tmp, "bin", "claude"), 0o755);
	writeFileSync(join(tmp, "bin", "managed-settings.json"), JSON.stringify(managedSettings(`"${process.execPath}" "${join(REPO, "packages/control/tools/hook.ts")}"`)));
	const pstack = thirdParty.find((t) => t.name === "pstack")!;
	const at = join(tmp, "third", "pstack", pstack.commit, pstack.path);
	mkdirSync(join(at, ".claude-plugin"), { recursive: true });
	mkdirSync(join(at, "skills", "poteto-mode"), { recursive: true });
	writeFileSync(join(at, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pstack", version: "0.15.49" }));
	writeFileSync(join(at, "skills", "poteto-mode", "SKILL.md"), "---\nname: poteto-mode\ndisable-model-invocation: true\n---\n# Poteto mode fixture\n");
	mkdirSync(join(at, "playbooks"));
	writeFileSync(join(at, "playbooks", "feature.md"), "# Feature playbook fixture\n");
	const imp = thirdParty.find((t) => t.name === "impeccable")!;
	mkdirSync(join(tmp, "third", "impeccable", imp.commit, imp.path), { recursive: true });
	writeFileSync(join(tmp, "third", "impeccable", imp.commit, imp.path, "SKILL.md"), "---\nname: impeccable\n---\n# impeccable fixture\n");
	mkdirSync(join(tmp, "accounts", "claude-a"), { recursive: true });
	mkdirSync(join(tmp, "transcripts"));
	// The two sets the tests replay: a check-accepted sandboxed type, and a reviewer-accepted one.
	edit("developer/fix_ticket", (cases) => [
		{
			...cases[0],
			replay: {
				briefing: "The receipt page leaves out the tax line.",
				answers: [
					{ tool: "query", of: "ticket", result: { ticket: { id: TICKET, state: "triaged" } } },
					{ tool: "submit", of: "ticket.claim", refused: "claimed", message: "another developer holds it" },
					{ tool: "submit", of: "ticket.claim", result: { state: "in_progress" } },
					{ tool: "submit", of: "ticket.open_review", result: { state: "in_review" } },
				],
				files: { "src/receipt.ts": "export const lines = [];\n" },
				expect: { ticket: TICKET, failed_before: true, passed_after: true, ci: "green" },
			},
		},
		...cases.slice(1),
	]);
	edit("gm/release_approval", ([c, ...rest]) => [{ ...c, input: { business: "biz_01JF0000000000000000000000", request: REQUEST }, output: { ...c.output, request: REQUEST }, replay: { answers: [{ tool: "decide", result: { state: "approved" } }], expect: { request: REQUEST, outcome: "approved" } } }, ...rest]);
});
after(() => rmSync(tmp, { recursive: true, force: true }));

function edit(type: string, f: (cases: any[]) => any[]) {
	const file = join(repo, "task-types", `${type}.eval.json`);
	const set = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify({ ...set, cases: f(set.cases) }));
}
const binding = (tier: string) => ({ tier, tool: "claude-code", model: `fake-${tier}`, agent_model: `fake-${tier}`, effort: "high", prices: { input_per_mtok_cents: 0, output_per_mtok_cents: 0, checked_on: "2026-12-07" }, context_tokens: 200_000, data_classes: ["public", "business_internal", "customer_personal", "payment_reference"] });
const registry = parseRegistry({ api_key_route: { enabled: false }, bindings: ["small", "fast", "strong", "frontier"].map(binding) });
const accounts = [{ id: "claude-a", tool: "claude-code" as const, order: 1, home: "" }];
type Step = Record<string, unknown>;
const typeOf = (name: string): TaskType => loadTaskTypes(join(repo, "task-types"), join(repo, "roles")).types.get(name)!;
// Each session acts out its script: the case's by its task type, the review's own.
function deps(scripts: { case: Step[]; review?: (run: string) => Step[] }, seen: { of: string; r: RunRequest }[] = []): ReplayDeps {
	return {
		rolesDir: join(repo, "roles"),
		thirdPartyRoot: join(tmp, "third"),
		registry,
		accounts: accounts.map((a) => ({ ...a, home: join(tmp, "accounts", a.id) })),
		store: localStore(join(tmp, "transcripts")),
		timeoutMs: 20_000,
		bins: { "claude-code": join(tmp, "bin", "claude"), codex: "codex" },
		host: { PATH: process.env.PATH, LANG: "C.UTF-8" },
		policy: { ...operating.plan_usage, p0_reserved_bps: operating.p0_reserved_bps },
		types: loadTaskTypes(join(repo, "task-types"), join(repo, "roles")),
		briefingCap: operating.loop.briefing_max_tokens,
		now: Date.now,
		request: (r, of) => (seen.push({ of, r }), { ...r, prompt: `${r.prompt}\n\nFAKE:${JSON.stringify(of === "review" ? scripts.review!(/"run":"(run_\w{26})"/.exec(r.prompt)![1]!) : scripts.case)}` }),
	};
}
const report = (kind: string, body: unknown): Step => ({ tool: "report", input: { kind, body } });
const FIX = { ticket: TICKET, pull_request: "!12", regression_test: "the receipt lists the tax line", failed_before: true, passed_after: true, ci: "green" };
const claim: Step = { tool: "submit", input: { record: { kind: "ticket.claim", ticket: TICKET } } };
const DECIDED = { request: REQUEST, outcome: "approved", reason: "CI is green, QA passed the preview, and the rollback is the serving revision." };
// The review's own session, which reads the run it reviews from its task's input.
const review = (accepted: boolean) => (run: string): Step[] => [report("review.verdict", { run, accepted, reason: accepted ? "The checks hold." : "It approves past an open S1." })];

test("a case's session gets its briefing, files and answers in order, and passes when its result is the one the case expects (G-36)", async () => {
	const seen: { of: string; r: RunRequest }[] = [];
	const t = typeOf("developer.fix_ticket");
	const script = [{ cat: "repo/src/receipt.ts" }, { tool: "query", input: { view: "ticket" } }, claim, claim, { tool: "submit", input: { record: { kind: "ticket.verify", ticket: TICKET } } }, report("ticket.fix", FIX)];
	const { evaluation, problems } = await replayType(t, "claude-code", deps({ case: script }, seen));
	assert.deepEqual([evaluation.passed, evaluation.stage, evaluation.cases.length, problems], [true, "replay", 1, []], "only the case that states its world is replayed");
	assert.equal(evaluation.key, evaluationKey(join(repo, "roles"), { skill: t.skill, task_type: t.name, task_type_sha256: t.sha256, tier: t.tier, tools: t.tools, sandbox: t.sandbox }, bindingFor(registry, t.tier, "claude-code")!), "the key is the one the runner asks for in production");
	// The prompt is control's: the playbook, the task's input, then the case's briefing.
	const p = seen[0]!.r.prompt;
	assert.ok(p.startsWith(t.playbook.text) && p.indexOf(`"ticket":"${TICKET}"`) < p.indexOf("leaves out the tax line"));
	assert.ok(p.includes(`## Your report\n\nYour result is one \`report\` of kind \`ticket.fix\``) && p.includes(t.output.text), "and the schema its result must fit");
	const o = evaluation.cases[0]!.outcome;
	assert.ok(o.kind === "finished");
	const said = readFileSync(join(tmp, "transcripts", `${o.run}.jsonl`), "utf8");
	assert.ok(said.includes("export const lines"), "the case's file is in the session's folder");
	assert.ok(said.includes("another developer holds it") && said.includes("in_progress"), "two calls get the two answers in order");
	assert.ok(said.includes("not_in_case"), "a call the case does not foresee is refused");
});

test("a result the case does not expect, a missing one, and one the type's check refuses each fail the replay, and say why", async () => {
	const t = typeOf("developer.fix_ticket");
	const why = async (steps: Step[]) => {
		const r = await replayType(t, "claude-code", deps({ case: steps }));
		assert.equal(r.evaluation.passed, false);
		return r.problems[0]!.problem;
	};
	assert.match(await why([report("ticket.fix", { ...FIX, ticket: "tkt_01JF6Q3M8V0000000000000002" })]), /about tkt_01JF6Q3M8V0000000000000002|and the task/);
	assert.match(await why([{ print: "done" }]), /attached no ticket.fix/);
	assert.match(await why([report("ticket.fix", { ...FIX, ci: "purple" })]), /attached no ticket.fix/, "a body that breaks the schema is no result");
	assert.match(await why([report("ticket.fix", FIX), { fail: true }]), /session failed/);
	// As in production, the session reads what its result breaks, and corrects it.
	const fixed = await replayType(t, "claude-code", deps({ case: [report("ticket.fix", { ...FIX, ci: "purple" }), report("ticket.fix", FIX)] }));
	assert.equal(fixed.evaluation.passed, true);
	const run = (fixed.evaluation.cases[0]!.outcome as { run: string }).run;
	assert.match(readFileSync(join(tmp, "transcripts", `${run}.jsonl`), "utf8"), /bad_report.*\$\.ci is not one of/);
	const g = await replayType(typeOf("gm.release_approval"), "claude-code", deps({ case: [report("release.decided", { ...DECIDED, outcome: "rejected" })], review: review(true) }));
	assert.match(g.problems[0]!.problem, /outcome is "rejected", and the case expects "approved"/);
});

test("a reviewer-accepted type's result also goes to a reviewer session, on that run, and its verdict decides the case", async () => {
	const t = typeOf("gm.release_approval");
	const script = [{ tool: "decide", input: { request: REQUEST, decision: { outcome: "approved" } } }, report("release.decided", DECIDED)];
	const seen: { of: string; r: RunRequest }[] = [];
	const ok = await replayType(t, "claude-code", deps({ case: script, review: review(true) }, seen));
	assert.deepEqual([ok.evaluation.passed, seen.map((x) => [x.of, x.r.task_type])], [true, [["case", "gm.release_approval"], ["review", "reviewer.acceptance"]]]);
	assert.ok(seen[1]!.r.prompt.includes(JSON.stringify(JSON.stringify(DECIDED)).slice(1, -1)), "the reviewer reads the result");
	const no = await replayType(t, "claude-code", deps({ case: script, review: review(false) }));
	assert.deepEqual([no.evaluation.passed, no.problems.map((p) => p.problem)], [false, ["the reviewer rejected it: It approves past an open S1."]]);
	const other = await replayType(t, "claude-code", deps({ case: script, review: () => review(true)("run_01JF6Q3M8V0000000000000009") }));
	assert.deepEqual([other.evaluation.passed, other.problems.map((p) => p.problem)], [false, ["the reviewer attached no verdict on the run"]]);
});

test("a type with no case that states its world, and a replay with no room on any account, end unfinished, never as a pass or a fail", async () => {
	await assert.rejects(replayType(typeOf("ceo.capital_review"), "claude-code", deps({ case: [] })), (e) => e instanceof Unfinished && /no case a session can replay/.test(e.message));
	const d = deps({ case: [{ rate_limit: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 3600, rateLimitType: "five_hour" } }, report("release.decided", DECIDED)], review: review(true) });
	await assert.rejects(replayType(typeOf("gm.release_approval"), "claude-code", d), (e) => e instanceof Unfinished && /the review queued/.test(e.message));
	// The case's own session finds no room either.
	const full = { ...deps({ case: [report("ticket.fix", FIX)] }), policy: { ...operating.plan_usage, p0_reserved_bps: operating.p0_reserved_bps, builder_reserve_bps: 10_000 } };
	await assert.rejects(replayType(typeOf("developer.fix_ticket"), "claude-code", full), (e) => e instanceof Unfinished && /the session queued/.test(e.message));
});

test("the case tool server answers a run only with its own key, and only the tools its type grants", async () => {
	const tools = caseTools(Date.now);
	const url = await tools.listen();
	const t = typeOf("gm.release_approval");
	tools.open("run_a", { key: "k1", world: { briefing: null, answers: [], files: {}, expect: {} }, type: t, task: "tsk_1", business: null });
	const ask = async (path: string, body: object) => fetch(`${url}${path}`, { method: "POST", body: JSON.stringify(body) }).then(async (r) => [r.status, (await r.json()) as { refused?: string; ok?: boolean }] as const);
	assert.equal((await ask("/tool", { run: "run_a", key: "k2", tool: "query", input: { view: "task" } }))[1].refused, "bad_key");
	assert.equal((await ask("/tool", { run: "run_b", key: "k1", tool: "query", input: { view: "task" } }))[1].refused, "bad_key");
	assert.equal((await ask("/tool", { run: "run_a", key: "k1", tool: "query", input: { view: "task" } }))[1].ok, true);
	assert.equal((await ask("/tool", { run: "run_a", key: "k1", tool: "submit", input: {} }))[1].refused, "not_granted");
	assert.deepEqual([(await ask("/hook", { run: "run_a", key: "k1" }))[0], (await ask("/hook", { run: "run_a", key: "k2" }))[0]], [200, 403]);
	await tools.close();
});

test("the in-memory ledger counts a run's usage on its account, and a limit signal pauses it", async () => {
	const l = memoryLedger(accounts);
	const s = { account: "claude-a", estimate_bps: 30 } as never;
	assert.equal(await l.start(s, 0, () => false), false);
	assert.equal(await l.start(s, 0, () => true), true);
	assert.equal((await l.accounts(0))[0]!.agent_bps, 30);
	await l.finish({ account: "claude-a", signals: [{ kind: "limit_reached", resets_at: 5_000 }] } as never);
	assert.deepEqual((await l.accounts(0))[0]!.state, { kind: "paused", until: 5_000 });
});

test("the command writes a passing type's result with its key, adds a second binding's key to it, writes nothing for a failing type, and says which exit it is", async () => {
	const setup = join(tmp, "setup.json");
	const bindings = (effort: string) => ({ api_key_route: { enabled: false }, bindings: ["small", "fast", "strong", "frontier"].map((t) => ({ ...binding(t), effort })) });
	const write = (effort: string) => writeFileSync(join(tmp, "registry.json"), JSON.stringify(bindings(effort)));
	write("high");
	writeFileSync(setup, JSON.stringify({ thirdPartyRoot: join(tmp, "third"), registry: join(tmp, "registry.json"), accounts: deps({ case: [] }).accounts, transcripts: join(tmp, "transcripts"), timeoutMs: 20_000 }));
	const cli = join(tmp, "bin", "claude");
	const lines: string[] = [];
	const run = (args: string[], request: ReplayDeps["request"]) => main([...args, "--setup", setup, "--cli", cli, "--repo", repo], (l) => lines.push(l), request ? { request } : {});
	const good = deps({ case: [report("ticket.fix", FIX)] }).request;
	const t = typeOf("developer.fix_ticket");
	assert.ok(noReplay(repo, t));
	assert.equal(await run(["--type", t.name], deps({ case: [{ print: "x" }] }).request), 1);
	assert.ok(!existsSync(join(repo, resultPath(t))), "a failed replay writes nothing");
	assert.equal(await run(["--type", t.name], good), 0, lines.join("\n"));
	assert.equal(noReplay(repo, t), null);
	const read = () => JSON.parse(readFileSync(join(repo, resultPath(t)), "utf8")) as { evaluation_keys: string[]; cases: number };
	const one = read();
	assert.deepEqual([one.cases, one.evaluation_keys.length], [1, 1]);
	write("low");
	assert.equal(await run(["--type", t.name], good), 0);
	assert.deepEqual([read().evaluation_keys.length, read().evaluation_keys.includes(one.evaluation_keys[0]!)], [2, true], "each binding's key stays");
	// An edited role file makes the old result stale, so the next one starts its keys again.
	writeFileSync(join(repo, "roles", "COMMON.md"), `${readFileSync(join(repo, "roles", "COMMON.md"), "utf8")}\n- An edited rule.\n`);
	assert.match(noReplay(repo, t)!, /another roles\/COMMON.md/);
	assert.equal(await run(["--type", t.name], good), 0);
	assert.equal(read().evaluation_keys.length, 1);
	// A type whose sessions have a shell also reads roles/SANDBOX.md, and no other type does (L139).
	writeFileSync(join(repo, "roles", "SANDBOX.md"), `${readFileSync(join(repo, "roles", "SANDBOX.md"), "utf8")}\n- An edited rule.\n`);
	assert.match(noReplay(repo, t)!, /another roles\/SANDBOX.md/);
	assert.deepEqual([t, typeOf("gm.daily_review")].map((x) => roleFiles(x).includes("roles/SANDBOX.md")), [true, false]);
	assert.equal(await run(["--type", "no.such"], good), 2);
	assert.equal(await run([], good), 2, "it names its types, or --all");
	assert.equal(await run(["--type", "ceo.capital_review"], good), 2);
	assert.ok(lines.some((l) => l.startsWith("stopped: ceo.capital_review")));
	// A sandboxed type never runs on Codex.
	assert.equal(await run(["--type", t.name, "--tool", "codex"], good), 1);
});
