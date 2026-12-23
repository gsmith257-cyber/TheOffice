// The runner main's plants: each breaks one rule in place and must fail a named test. Run it from a `git archive`
// snapshot with node_modules installed, never in a worktree a test run reads, with DATABASE_URL set. RED_DIR, if set,
// keeps each plant's red log.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/runner/mutations.ts [name...]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerCheck, caught, type Failure, failsSuite, failure, judged } from "../core/mutants.ts";

type Plant = { name: string; file: string; from: string; to: string; test: string };
const MAIN = "packages/runner/main.ts";
const MAIN_TEST = "packages/runner/main.db.test.ts";
const RUNNER_TEST = "packages/runner/runner.db.test.ts";
const REPLAY_TEST = "packages/runner/replay.unit.test.ts";
const CASES_TEST = "packages/runner/cases.unit.test.ts";
const QUEUE = "where ${DUE_SQL} and t.priority is not null";
const SIM_TEST = "packages/runner/simulation/simulation.db.test.ts";
const PLANTS: readonly Plant[] = [
	{ name: "the runner reads control's no_project as no_sandbox", file: MAIN, from: 'if ("ok" in a && a.reason === "no_project") return { ok: false, reason: "no_project" };', to: "", test: "packages/runner/mint.unit.test.ts" },
	{ name: "the transcripts account's URL is taken for a directory", file: MAIN, from: 'if (!where.startsWith("https://")) return localStore(where);', to: "return localStore(where);", test: "packages/runner/store.unit.test.ts" },
	{ name: "the runner leaves its child running at stop", file: MAIN, from: "await Promise.all([inFlight.catch(() => []), simulating]);", to: "await simulating;", test: MAIN_TEST },
	{ name: "the runner takes an answer control did not sign", file: MAIN, from: 'if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(key, path, text))) return', to: "if (false) return", test: MAIN_TEST },
	{ name: "the runner starts a round for every tick a clock jump fires", file: MAIN, from: "\t\tif (t - last < pollMs) return;\n", to: "", test: MAIN_TEST },
	{ name: "the runner reads its plan usage from the signed policy version", file: MAIN, from: "{ ...OPERATING.plan_usage, p0_reserved_bps: OPERATING.p0_reserved_bps }", to: '{ ...(await pool.query("select document from policy_version where entity = $1 order by version desc limit 1", [env.ENTITY])).rows[0]?.document.plan_usage, p0_reserved_bps: undefined as unknown as number }', test: MAIN_TEST },
	{ name: "a failed round stops every round after it", file: MAIN, from: "inFlight = inFlight.then(next, next);", to: "inFlight = inFlight.then(next);", test: MAIN_TEST },
	{ name: "the runner claims a task a run already took", file: MAIN, from: "if (!(await lock.query(`select from task t where t.id = $1 and ${RUNS_SQL} = $3 and ${DUE_SQL}`, [req.task, OPERATING.loop.max_runs_per_task, runs])).rowCount) return null;", to: "", test: MAIN_TEST },
	{ name: "the runner's queue takes no task with a run", file: MAIN, from: QUEUE, to: `${QUEUE} and \${RUNS_SQL} < least($2, 1)`, test: MAIN_TEST },
	{ name: "the runner's queue ignores loop.max_runs_per_task", file: MAIN, from: "(await pool.query(QUEUE, [env.ENTITY, OPERATING.loop.max_runs_per_task]))", to: "(await pool.query(QUEUE, [env.ENTITY, 1000]))", test: MAIN_TEST },
	{ name: "the runner logs control's not_due as a refusal", file: MAIN, from: 'else if (r.reason !== "not_due") ran.push', to: "else ran.push", test: MAIN_TEST },
	// The queue reads 14's redo rule (control/tasks/due.ts), as office_runner may.
	{ name: "the queue takes a task waiting for its verdict", file: MAIN, from: QUEUE, to: "where t.state = 'open' and not exists (select from agent_run r where r.task = t.id and r.finished_at is null) and ${RUNS_SQL} < $2 and t.priority is not null", test: MAIN_TEST },
	{ name: "the queue redoes an accepted task", file: "packages/control/tasks/due.ts", from: " and not exists (select from task_acceptance x where x.task = t.id and x.accepted)\";", to: '";', test: MAIN_TEST },
	{ name: "the runner reads task_report.body", file: "packages/db/grants.sql", from: "grant select (run, kind) on table task_report to office_runner;", to: "grant select on table task_report to office_runner;", test: MAIN_TEST },
	// settled() resolves only once no round is in flight, so the night's driver never jumps past a session.
	{ name: "settled() resolves before a round ends", file: MAIN, from: "\t\t\t\tawait p.catch(() => []);\n\t\t\t\tawait simulating;\n\t\t\t\tif (p === inFlight && !simulating) return;", to: "\t\t\t\treturn;", test: MAIN_TEST },
	{ name: "settled() waits only for the round in flight when it is asked", file: MAIN, from: "\t\t\t\tif (p === inFlight && !simulating) return;", to: "\t\t\t\treturn;", test: MAIN_TEST },
	{ name: "the runner writes no outcome", file: "packages/runner/ledger.ts", from: "transcript_sha256 = $2, outcome = $3 where id = $1", to: "transcript_sha256 = $2 where id = $1 and $3::text is not null", test: MAIN_TEST },
	{ name: "G-36: a key runs on its replay alone", file: "packages/runner/ledger.ts", from: "if (r[stage] === null) return", to: "if (r[stage] === null && stage === \"canary\") return", test: RUNNER_TEST },
	{ name: "G-36: a canary takes any number of runs", file: "packages/runner/ledger.ts", from: ": r.held + r.rejected < p.canary.runs;", to: ": true;", test: RUNNER_TEST },
	{ name: "G-36: two runs placed at once take a canary past its runs", file: "packages/runner/ledger.ts", from: "if (s.stage && !(await room(c, s.evaluationKey, s.stage, stages))) return false;", to: "", test: RUNNER_TEST },
	{ name: "G-36: a failed canary still runs", file: "packages/runner/ledger.ts", from: "if (r[stage] === false) return", to: "if (r[stage] === false && stage === \"shadow\") return", test: RUNNER_TEST },
	{ name: "G-36: a session that failed takes a canary's place", file: "packages/runner/ledger.ts", from: "in ('accepted', 'pending'))::int as held", to: "in ('accepted', 'pending', 'void'))::int as held", test: RUNNER_TEST },
	{ name: "G-36: a result whose task closed unjudged holds a canary's place", file: "packages/control/tasks/canary.ts", from: "then 'pending' else 'void' end", to: "then 'pending' else 'pending' end", test: RUNNER_TEST },
	{ name: "G-36: adhoc borrows a key in its canary", file: "packages/runner/run.ts", from: "else if (!req.borrowed || e.stage === null) {", to: "else {", test: RUNNER_TEST },
	{ name: "a failed shadow still runs", file: "packages/runner/ledger.ts", from: "if (r[stage] === false) return", to: "if (r[stage] === false && stage === \"canary\") return", test: RUNNER_TEST },
	{ name: "a key with no replay runs trials", file: "packages/runner/ledger.ts", from: "if (!r.replay) return { ok: false, reason: \"no_evaluation\" };", to: "", test: RUNNER_TEST },
	{ name: "a shadow takes any number of trials", file: "packages/runner/ledger.ts", from: "r.held < p.shadow.runs && ", to: "", test: RUNNER_TEST },
	{ name: "a shadow that cannot pass takes more trials", file: "packages/runner/ledger.ts", from: " && r.rejected <= p.shadow.max_runs - p.shadow.runs", to: "", test: RUNNER_TEST },
	{ name: "a trial starts as a real run", file: "packages/runner/ledger.ts", from: "s.sandbox, s.stage === \"shadow\", s.tools]", to: "s.sandbox, false, s.tools]", test: RUNNER_TEST },
	{ name: "the trail does not say a session is a trial", file: "packages/runner/run.ts", from: "...(stage === \"shadow\" ? { trial: true } : {})", to: "", test: RUNNER_TEST },
	{ name: "G-36: a replay passes on a result its case does not expect", file: "packages/runner/replay.ts", from: "return off.length ? off.map", to: "return false ? off.map", test: REPLAY_TEST },
	{ name: "G-36: a replay skips its type's deterministic check", file: "packages/runner/replay.ts", from: "if (why) return why;", to: "", test: REPLAY_TEST },
	{ name: "G-36: a replay never asks the reviewer", file: "packages/runner/replay.ts", from: "?? (review ? await reviewed(of, id, output) : null)", to: "", test: REPLAY_TEST },
	{ name: "G-36: a review's verdict on another run counts for a replay", file: "packages/runner/replay.ts", from: " || v.run !== run)", to: ")", test: REPLAY_TEST },
	{ name: "G-36: a failed replay writes its result", file: "packages/runner/replay.ts", from: "if (evaluation.passed) out(`passed", to: "if (true) out(`passed", test: REPLAY_TEST },
	{ name: "G-36: a replay with no room on an account is a failed one", file: "packages/runner/replay.ts", from: "if (c.outcome.kind !== \"finished\") throw new Unfinished(`${t.name}: ${c.name}: the session ${c.outcome.kind}: ${c.outcome.reason}`);", to: "if (c.outcome.kind !== \"finished\") continue;", test: REPLAY_TEST },
	{ name: "G-36: a call the case does not foresee gets an empty answer", file: "packages/runner/replay.ts", from: "return refuse(\"not_in_case\", `nothing answers ${tool}${of ? ` ${of}` : \"\"} here`);", to: "return { ok: true as const, result: {} };", test: REPLAY_TEST },
	{ name: "a replay takes a result that breaks its schema", file: "packages/runner/replay.ts", from: 'if (bad) return refuse("bad_report", bad);', to: "", test: REPLAY_TEST },
	{ name: "a replayed session never reads its report's schema", file: "packages/runner/replay.ts", from: "...fixedPart(of, { id: task, input })", to: "...fixedPart(of, { id: task, input }).slice(0, -1)", test: REPLAY_TEST },
	{ name: "an answer that asks for one venture answers for every one", file: "packages/runner/replay.ts", from: " && agrees({ ...input, ...inner(input) }, a.ask)", to: "", test: REPLAY_TEST },
	{ name: "answers that ask for different things share one order", file: "packages/runner/replay.ts", from: " && isDeepStrictEqual(a.ask, b.ask)", to: "", test: REPLAY_TEST },
	{ name: "a claim the session proposed cannot be read back", file: "packages/runner/replay.ts", from: "\t\tif (own) return own.answer;\n", to: "", test: REPLAY_TEST },
	{ name: "the review cannot read a claim the run proposed", file: "packages/runner/replay.ts", from: "...claimsOf(of.made), ...read]", to: "...read]", test: REPLAY_TEST },
	{ name: "the review is not told what the run recorded", file: "packages/runner/replay.ts", from: "...(recorded.length ? [", to: "...(false ? [", test: REPLAY_TEST },
	{ name: "the review reads none of its author's views", file: "packages/runner/replay.ts", from: "a.tool === \"query\" && !all.some(", to: "false && !all.some(", test: REPLAY_TEST },
	{ name: "a QA session is told what any worker may decide", file: "packages/runner/replay.ts", from: "t.role === \"worker\" ? hiredTitle(t.skill) :", to: "false ? hiredTitle(t.skill) :", test: REPLAY_TEST },
	{ name: "a case answers a view its role cannot read", file: "task-types/gm/daily_review.eval.json", from: '"of": "staffing"', to: '"of": "close"', test: CASES_TEST },
	{ name: "a type's case has nothing to replay", file: "task-types/qa/triage_ticket.eval.json", from: '"replay": {', to: '"was": {', test: CASES_TEST },
	{ name: "G-36: the case server takes any key", file: "packages/runner/replay.ts", from: "timingSafeEqual(Buffer.from(sha256(key)), Buffer.from(sha256(s.key)))", to: "true", test: REPLAY_TEST },
	{ name: "G-36: a second binding's replay drops the first one's key", file: "packages/control/tasks/replay.ts", from: "[...new Set([...had, e.key])]", to: "[e.key]", test: REPLAY_TEST },
	{ name: "G-36: a stale result's keys stay", file: "packages/control/tasks/replay.ts", from: "noReplay(repo, t) === null ? (JSON", to: "existsSync(join(repo, path)) ? (JSON", test: REPLAY_TEST },
	// The runner runs the simulations analysts submitted (G-65).
	{ name: "the runner runs no submitted simulation", file: "packages/runner/main.ts", from: "if (!stopping) simulating ??= simulate()", to: "if (stopping) simulating ??= simulate()", test: SIM_TEST },
	{ name: "each tick starts a second pass over the simulations", file: "packages/runner/main.ts", from: "simulating ??= simulate()", to: "simulating = simulate()", test: SIM_TEST },
	{ name: "the newest simulation runs first", file: "packages/runner/main.ts", from: "and state = 'submitted' order by submitted_at, id", to: "and state = 'submitted' order by submitted_at desc, id", test: SIM_TEST },
	{ name: "settled() resolves while a simulation runs", file: "packages/runner/main.ts", from: "\t\t\t\tawait simulating;\n\t\t\t\tif (p === inFlight && !simulating) return;", to: "\t\t\t\tif (p === inFlight) return;", test: SIM_TEST },
	// The sandbox host, its client, a session's folder and the library command.
	{ name: "the host opens a session for a caller without its key", file: "packages/runner/sandbox/host.ts", from: "if (!same(req.headers.authorization ?? \"\", `Bearer ${cfg.key}`)) return void res.writeHead(401).end();", to: "", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "the host opens a second session beside the first", file: "packages/runner/sandbox/host.ts", from: "if (state !== \"free\") return { ok: false as const, reason: \"sandbox_busy\", message: \"the sandbox runs another session\" };", to: "", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "a host that ran a session stays up for the next one", file: "packages/runner/sandbox/host.ts", from: "\t\tif (ran) cfg.ended();\n", to: "", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "a silent runner's session runs on", file: "packages/runner/sandbox/host.ts", from: "(cfg.quietMs ?? 5 * 60_000)) void close();", to: "(cfg.quietMs ?? 5 * 60_000)) void 0;", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "the host drops the lines it sent, taken or not", file: "packages/runner/sandbox/host.ts", from: "events = events.slice(Math.max(0, from - taken));\n\t\t\t\ttaken = Math.max(taken, from);", to: "const sent = events;\n\t\t\t\ttaken = Math.max(taken, from);\n\t\t\t\tif (sent.length) {\n\t\t\t\t\tevents = [];\n\t\t\t\t\treturn void json(200, { from: taken, events: sent });\n\t\t\t\t}", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "the runner asks once for a line lost on the way", file: "packages/runner/sandbox/client.ts", from: "(await held(\"GET\", `/events?from=${n}`))", to: "(await ask(\"GET\", `/events?from=${n}`))", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "a sandboxed session works in no clone of its repository", file: "packages/runner/session.ts", from: "await run_(\"git\", [\"clone\",", to: "await run_(\"git\", [\"ls-remote\",", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "the project's token stands in git's settings file", file: "packages/runner/session.ts", from: "password=%s\\\\\\\\n' \\\\\"$GITLAB_TOKEN\\\\\"; }; f\"`", to: "password=%s\\\\\\\\n' ${s.env.GITLAB_TOKEN}; }; f\"`", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "a sandboxed session's home is the host's own", file: "packages/runner/session.ts", from: "{ HOME: workDir, OFFICE_LIBRARY", to: "{ HOME: d.host.HOME ?? \"/root\", OFFICE_LIBRARY", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "a session leaves its folder on the host", file: "packages/runner/session.ts", from: "const close = async () => rmSync(base, { recursive: true, force: true });", to: "const close = async () => {};", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "a library file is written outside the folder", file: "packages/runner/sandbox/library.ts", from: "if (!at.startsWith(to + sep)) fail(`${path} leaves the folder`);", to: "", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "a library file with no text is written empty", file: "packages/runner/sandbox/library.ts", from: "\tif (text === null) {\n\t\tprocess.stdout.write(`not written, no text: ${path}\\n`);\n\t\tcontinue;\n\t}\n\tmkdirSync(dirname(at), { recursive: true });\n\twriteFileSync(at, text);", to: "\tmkdirSync(dirname(at), { recursive: true });\n\twriteFileSync(at, text ?? \"\");", test: "packages/runner/sandbox/host.unit.test.ts" },
	{ name: "the runner opens a session on a host that is not free", file: "packages/runner/main.ts", from: "if (!(await place.ready())) return { ok: false, reason: \"sandbox_busy\", message: `${req.task} waits: the sandbox host is not free yet` };", to: "", test: "packages/runner/main.db.test.ts" },
	{ name: "a task waiting on the host is logged each round", file: "packages/runner/main.ts", from: "[\"no_project\", \"sandbox_busy\"].includes(", to: "[\"no_project\"].includes(", test: "packages/runner/main.db.test.ts" },
	{ name: "an unevaluated task is asked for each round", file: "packages/runner/main.ts", from: "\t\t\tif (now() < (unevaluated.get(t.id) ?? 0)) continue;\n", to: "", test: "packages/runner/main.db.test.ts" },
	{ name: "the relay hands control an internal key", file: "packages/runner/main.ts", from: "{ method: \"POST\", headers: { \"content-type\": \"application/json\" }, body });\n\t\treturn { status: r.status, body: await r.text() };", to: "{ method: \"POST\", headers: { \"content-type\": \"application/json\", authorization: \"Bearer internal\" }, body });\n\t\treturn { status: r.status, body: await r.text() };", test: "packages/runner/mint.unit.test.ts" },
	{ name: "a sandboxed type's replay outlives a change to roles/SANDBOX.md", file: "packages/control/tasks/replay.ts", from: "...(t.sandbox ? [\"roles/SANDBOX.md\"] : [])]", to: "...(t.sandbox ? [] : [])]", test: "packages/runner/replay.unit.test.ts" },
	// Runs on an API key (05's paid inference).
	{ name: "G-32: an API key starts with the registry's route off", file: "packages/runner/registry.ts", from: "if (\"key_file\" in a && !r.api_key_route.enabled) throw", to: "if (false as boolean) throw", test: "packages/runner/launch.unit.test.ts" },
	{ name: "G-32: a run starts past what the month's cap has left", file: "packages/runner/usage.ts", from: " && (!a.cash || (w.ceiling ?? Infinity) <= a.cash.left)", to: "", test: "packages/runner/usage.unit.test.ts" },
	{ name: "G-32: an API key runs with no money held for it", file: "packages/runner/usage.ts", from: "routed.filter((a) => a.cash?.week !== 0)", to: "routed", test: "packages/runner/usage.unit.test.ts" },
	{ name: "an API key keeps a builder reserve", file: "packages/runner/usage.ts", from: "(a.cash ? 0 : p.builder_reserve_bps)", to: "p.builder_reserve_bps", test: "packages/runner/usage.unit.test.ts" },
	{ name: "an API key's week starts on Thursday", file: "packages/runner/usage.ts", from: "now - ((now + 3 * DAY_MS) % WEEK_MS)", to: "now - (now % WEEK_MS)", test: "packages/runner/usage.unit.test.ts" },
	{ name: "runs placed in one round do not add up on the month's cap", file: "packages/runner/scheduler/schedule.ts", from: "left: a.cash.left - ceiling!", to: "left: a.cash.left", test: "packages/runner/scheduler/schedule.unit.test.ts" },
	{ name: "G-32: a plan's session may see an API key", file: "packages/runner/launch.ts", from: "!(s.apiKey !== null && k === KEY_VAR[s.tool])", to: "k !== KEY_VAR[s.tool]", test: "packages/runner/launch.unit.test.ts" },
	{ name: "a session on an API key has no budget of its own", file: "packages/runner/launch.ts", from: "if (one(\"--max-budget-usd\") !== s.maxUsd) return", to: "if (false as boolean) return", test: "packages/runner/launch.unit.test.ts" },
	{ name: "a run's ceiling prices its tokens as input", file: "packages/runner/registry.ts", from: "Math.ceil(micros(tokens, b.prices.output_per_mtok_cents))", to: "Math.ceil(micros(tokens, b.prices.input_per_mtok_cents))", test: "packages/runner/launch.unit.test.ts" },
	{ name: "a session's record keeps its API key", file: "packages/runner/session.ts", from: "apiKey ? text.replaceAll(apiKey, \"[redacted:api-key]\") : text", to: "text", test: RUNNER_TEST },
	{ name: "a run that answered and reports no cost is free", file: "packages/runner/run.ts", from: "return reported > 0 || !seen.answered ? reported : ceiling;", to: "return reported;", test: RUNNER_TEST },
	{ name: "G-32: last month's cap pays for this month's runs", file: "packages/runner/ledger.ts", from: "from inference_budget b where b.month = to_char($2::timestamptz at time zone 'UTC', 'YYYY-MM'))", to: "from inference_budget b)", test: RUNNER_TEST },
	{ name: "an account the provider turned away does not rest", file: "packages/runner/usage.ts", from: "return { ...a, trouble: s.why, state: { kind: \"paused\", until: Math.max(now + RETRY_MS, a.state.kind === \"paused\" ? a.state.until : 0) } };", to: "return { ...a, trouble: s.why };", test: RUNNER_TEST },
	{ name: "an account's trouble outlasts an answer", file: "packages/runner/ledger.ts", from: "if (f.answered) await c.query(\"update plan_account set trouble = null", to: "if (false as boolean) await c.query(\"update plan_account set trouble = null", test: RUNNER_TEST },
	{ name: "a plan login turns into an API key under the same id", file: "packages/runner/ledger.ts", from: "kept.tool !== a.tool || kept.billing !== billing", to: "kept.tool !== a.tool", test: RUNNER_TEST },
	{ name: "a replay costs more than the operator allows", file: "packages/runner/replay.ts", from: "spend(s.ceiling_micros ?? 0);", to: "", test: REPLAY_TEST },
];

// A child `node --test` that inherits NODE_TEST_CONTEXT reports to a parent runner that is not there, runs nothing and
// exits 0, so the child's environment drops it.
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const tests = (file: string): Failure | null => {
	try {
		execFileSync(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", join(process.cwd(), file)], { encoding: "utf8", stdio: "pipe", timeout: 600_000, maxBuffer: 64 << 20, env });
		return null;
	} catch (e) {
		return failure(e);
	}
};

answerCheck(".", PLANTS);
const only = process.argv.slice(2);
const chosen = PLANTS.filter((x) => !only.length || only.includes(x.name));
const lines: string[] = [];
// The unmutated baseline: each suite must pass as it stands, or a red run below proves nothing.
for (const file of new Set(chosen.map((p) => p.test))) {
	const started = performance.now();
	const f = await judged(async () => tests(file));
	if (f) {
		console.log(`BROKEN baseline ${file}: fails unmutated, ${f.text}; it ends: ${f.output.slice(-1500)}`);
		process.exit(1);
	}
	console.log(`ok   baseline ${file}: passes unmutated in ${((performance.now() - started) / 1000).toFixed(1)} s`);
}
for (const p of chosen) {
	const text = readFileSync(p.file, "utf8");
	const n = text.split(p.from).length - 1;
	if (n !== 1) {
		lines.push(`BROKEN ${p.name}: its target occurs ${n} times in ${p.file}`);
		continue;
	}
	writeFileSync(p.file, text.replace(p.from, () => p.to));
	try {
		const f = await judged(async () => tests(p.test));
		if (f && process.env.RED_DIR) writeFileSync(join(process.env.RED_DIR, `${p.name.replaceAll(/[^a-z0-9]+/gi, "-")}.log`), f.output);
		lines.push(f ? caught(p.name, f) : `FAIL ${p.name}: no test failed`);
	} finally {
		writeFileSync(p.file, text);
	}
}
for (const l of lines) console.log(l);
console.log(lines.some(failsSuite) ? `${lines.filter(failsSuite).length} of ${chosen.length} plants survived or broke` : `all ${chosen.length} plants caught`);
process.exit(lines.some(failsSuite) ? 1 : 0);
