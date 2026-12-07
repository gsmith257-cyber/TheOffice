// The start check, the stream's signals, the registry and skill staging, without a database.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { builtinsLoaded, checkLaunch, type Launch, launchFor, type Session } from "./launch.ts";
import { type Binding, parseRegistry, pstackModels } from "./registry.ts";
import { evaluationKey } from "./run.ts";
import { loadSkill, loadThirdParty, stage } from "./skills.ts";
import { read, type Seen } from "./stream.ts";

const roles = new URL("../../roles", import.meta.url).pathname;
const registry = parseRegistry({
	api_key_route: { enabled: false },
	bindings: (["claude-code", "codex"] as const).map((tool) => ({ tier: "strong", tool, model: `fake-${tool}`, agent_model: "fake-agent", effort: "high", prices: { input_per_mtok_cents: 0, output_per_mtok_cents: 0, checked_on: "2026-12-07" }, context_tokens: 1, data_classes: ["public"] })),
});
const session = (o: Partial<Session> = {}): Session => ({
	tool: "claude-code",
	sandbox: false,
	binding: registry.bindings[0]!,
	workDir: "/w",
	accountHome: "/home/a",
	mcp: { command: "node", args: ["mcp.ts"], env: { OFFICE_RUN: "run_x", OFFICE_RUN_KEY: "k", OFFICE_CONTROL_URL: "http://127.0.0.1:1" } },
	mcpConfigFile: "/r/mcp.json",
	instructionsFile: "/r/i.md",
	plugins: [],
	prompt: "p",
	maxTurns: 5,
	...o,
});
const bins = { "claude-code": "claude", codex: "codex" };
const host = { PATH: "/bin", ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "y", HOME: "/root" };
const edit = (args: readonly string[], f: (a: string[]) => void) => {
	const a = [...args];
	f(a);
	return a;
};

test("the runner's own command lines pass the start check, and carry no key from the host", () => {
	for (const s of [session(), session({ sandbox: true }), session({ tool: "codex", binding: registry.bindings[1]! })]) {
		const l = launchFor(s, bins, host);
		assert.equal(checkLaunch(l, s.tool, s.sandbox), null);
		assert.deepEqual(Object.keys(l.env).filter((k) => /KEY_|API|HOME$/.test(k) && k !== "CLAUDE_CONFIG_DIR" && k !== "CODEX_HOME"), []);
	}
	assert.ok(!("OFFICE_RUN_KEY" in launchFor(session(), bins, host).env), "only a sandbox's hooks get the run key in their environment");
});

test("outside a sandbox, a built-in shell or the default tool set fails the start check; in one, only the sandbox tools pass", () => {
	const l = launchFor(session(), bins, host);
	const tools = (v: string | null) => ({ ...l, args: v === null ? edit(l.args, (a) => a.splice(a.indexOf("--tools"), 2)) : edit(l.args, (a) => (a[a.indexOf("--tools") + 1] = v)) });
	assert.match(checkLaunch(tools("Bash"), "claude-code", false)!, /^builtin_tools/);
	assert.match(checkLaunch(tools(null), "claude-code", false)!, /^builtin_tools: default/);
	assert.match(checkLaunch(tools("Bash,WebFetch"), "claude-code", true)!, /^builtin_tools/);
	const c = launchFor(session({ tool: "codex" }), bins, host);
	assert.match(checkLaunch({ ...c, args: c.args.filter((a) => a !== "features.shell_tool=false") }, "codex", false)!, /^builtin_tools/);
	assert.match(checkLaunch(c, "codex", true)!, /^sandbox_route/);
	assert.deepEqual(builtinsLoaded({ type: "system", subtype: "init", tools: ["Bash", "mcp__office__query"] }), ["Bash"]);
	assert.equal(builtinsLoaded({ type: "assistant" }), null);
});

test("the start check refuses a session that would leave a transcript on disk, drop subagent text, or take an API key", () => {
	const l = launchFor(session(), bins, host);
	const without = (flag: string) => ({ ...l, args: l.args.filter((a) => a !== flag) });
	assert.match(checkLaunch(without("--no-session-persistence"), "claude-code", false)!, /^persists_session/);
	assert.match(checkLaunch(without("--forward-subagent-text"), "claude-code", false)!, /^no_subagent_text/);
	assert.match(checkLaunch(without("--strict-mcp-config"), "claude-code", false)!, /^mcp/);
	assert.match(checkLaunch({ ...l, args: [...l.args, "--bare"] }, "claude-code", false)!, /^api_key_route/);
	assert.match(checkLaunch({ ...l, env: { ...l.env, ANTHROPIC_API_KEY: "x" } }, "claude-code", false)!, /^api_key_route/);
	const c = launchFor(session({ tool: "codex" }), bins, host);
	assert.match(checkLaunch({ ...c, args: c.args.filter((a) => a !== "--ephemeral") }, "codex", false)!, /^persists_session/);
	assert.match(checkLaunch({ ...c, env: { ...c.env, CODEX_API_KEY: "x" } }, "codex", false)!, /^api_key_route/);
});

test("the start check refuses a Claude Code session that skips permissions or loads other settings", () => {
	const l = launchFor(session(), bins, host);
	const mode = (m: string) => ({ ...l, args: edit(l.args, (a) => (a[a.indexOf("--permission-mode") + 1] = m)) });
	assert.match(checkLaunch({ ...l, args: [...l.args, "--dangerously-skip-permissions"] }, "claude-code", false)!, /^permissions/);
	assert.match(checkLaunch(mode("bypassPermissions"), "claude-code", false)!, /^permissions/);
	assert.match(checkLaunch(mode("acceptEdits"), "claude-code", true)!, /^permissions/);
	assert.match(checkLaunch({ ...l, args: [...l.args, "--settings", "/tmp/other.json"] }, "claude-code", false)!, /^settings/);
});

test("a Codex session loads no user config, runs read-only, and turns off every built-in feature that is not an MCP tool", () => {
	const c = launchFor(session({ tool: "codex", binding: registry.bindings[1]! }), bins, host);
	assert.ok(c.args.includes("--ignore-user-config"));
	const off = ["shell_tool", "unified_exec", "view_image", "multi_agent", "apps", "plugins", "browser_use", "computer_use", "image_generation", "hooks"];
	for (const f of off) {
		assert.ok(c.args.includes(`features.${f}=false`), f);
		assert.match(checkLaunch({ ...c, args: c.args.filter((a) => a !== `features.${f}=false`) }, "codex", false)!, /^builtin_tools/, f);
	}
	assert.match(checkLaunch({ ...c, args: c.args.filter((a) => a !== "--ignore-user-config") }, "codex", false)!, /^user_config/);
	assert.match(checkLaunch({ ...c, args: edit(c.args, (a) => (a[a.indexOf("--sandbox") + 1] = "workspace-write")) }, "codex", false)!, /^sandbox/);
});

test("the start check reads the argument list: either spelling of a flag is the same flag, a flag given twice is refused, and so is any flag the runner does not pass", () => {
	const check = (l: Launch, s: Session) => checkLaunch(l, s.tool, s.sandbox);
	const claude = session();
	const codex = session({ tool: "codex", binding: registry.bindings[1]! });
	const plus = (s: Session, ...extra: string[]) => ({ ...launchFor(s, bins, host), args: [...launchFor(s, bins, host).args, ...extra] });
	// The pair `flag value` replaced by other arguments.
	const swap = (s: Session, flag: string, ...by: string[]) => {
		const l = launchFor(s, bins, host);
		return { ...l, args: edit(l.args, (a) => a.splice(a.indexOf(flag), 2, ...by)) };
	};
	const passes: [string, Launch, Session][] = [
		["--permission-mode=dontAsk", swap(claude, "--permission-mode", "--permission-mode=dontAsk"), claude],
		["--mcp-config=<its own file>", swap(claude, "--mcp-config", `--mcp-config=${claude.mcpConfigFile}`), claude],
		["--sandbox=read-only", swap(codex, "--sandbox", "--sandbox=read-only"), codex],
		['-c sandbox_mode="read-only"', plus(codex, "-c", 'sandbox_mode="read-only"'), codex],
	];
	const refused: [string, Launch, Session][] = [
		["a second --permission-mode bypassPermissions", plus(claude, "--permission-mode", "bypassPermissions"), claude],
		["--permission-mode=bypassPermissions", plus(claude, "--permission-mode=bypassPermissions"), claude],
		["--permission-mode=acceptEdits alone", swap(claude, "--permission-mode", "--permission-mode=acceptEdits"), claude],
		["--settings=x.json", plus(claude, "--settings=x.json"), claude],
		["--tools=Bash", plus(claude, "--tools=Bash"), claude],
		["--mcp-config=other.json", plus(claude, "--mcp-config=other.json"), claude],
		["--mcp-config naming another file", swap(claude, "--mcp-config", "--mcp-config", "/tmp/other.json"), claude],
		["--verbose twice", plus(claude, "--verbose"), claude],
		["--add-dir /", plus(claude, "--add-dir", "/"), claude],
		["-s danger-full-access", plus(codex, "-s", "danger-full-access"), codex],
		["--sandbox=danger-full-access", plus(codex, "--sandbox=danger-full-access"), codex],
		["-c sandbox_mode=danger-full-access", plus(codex, "-c", "sandbox_mode=danger-full-access"), codex],
		['-c sandbox_mode="danger-full-access"', plus(codex, "-c", 'sandbox_mode="danger-full-access"'), codex],
		["--config sandbox_mode='workspace-write'", plus(codex, "--config", "sandbox_mode='workspace-write'"), codex],
		["--enable plugins", plus(codex, "--enable", "plugins"), codex],
		["--enable=plugins", plus(codex, "--enable=plugins"), codex],
		["-c features.anything=true", plus(codex, "-c", "features.anything=true"), codex],
		["another MCP server", plus(codex, "-c", 'mcp_servers.other.command="sh"'), codex],
		["-p profile", plus(codex, "-p", "profile"), codex],
	];
	const wrong = {
		refused: passes.filter(([, l, s]) => check(l, s) !== null).map(([label, l, s]) => `${label}: ${check(l, s)}`),
		passed: refused.filter(([, l, s]) => check(l, s) === null).map(([label]) => label),
	};
	assert.deepEqual(wrong, { refused: [], passed: [] });
});

test("the evaluation key changes with everything a run loads, and with nothing else (G-36)", () => {
	const dir = mkdtempSync(join(tmpdir(), "key-"));
	try {
		const copy = (name: string, change: (d: string) => void) => {
			const d = join(dir, name);
			cpSync(roles, d, { recursive: true });
			change(d);
			return d;
		};
		const pstack = (name: string, change: (t: Record<string, unknown>) => void) =>
			copy(name, (d) => {
				const file = join(d, "third-party.json");
				const j = JSON.parse(readFileSync(file, "utf8")) as { skills: Record<string, unknown>[] };
				change(j.skills.find((t) => t.name === "pstack")!);
				writeFileSync(file, JSON.stringify(j));
			});
		const b = registry.bindings[0]!;
		const req = { skill: "developer", task_type: "dev.fix", tier: "strong" as const, tools: ["query", "report"] };
		const base = evaluationKey(roles, req, b);
		const changed: [string, string][] = [
			["COMMON.md", evaluationKey(copy("common", (d) => writeFileSync(join(d, "COMMON.md"), `${readFileSync(join(d, "COMMON.md"), "utf8")}\n- An edited rule.\n`)), req, b)],
			["the skill", evaluationKey(copy("skill", (d) => writeFileSync(join(d, "developer", "SKILL.md"), `${readFileSync(join(d, "developer", "SKILL.md"), "utf8")}\n- An edited rule.\n`)), req, b)],
			["the task type", evaluationKey(roles, { ...req, task_type: "dev.review" }, b)],
			["the tools", evaluationKey(roles, { ...req, tools: ["query"] }, b)],
			["the tier", evaluationKey(roles, { ...req, tier: "frontier" }, b)],
			["the binding's tool", evaluationKey(roles, req, { ...b, tool: "codex" })],
			["the model", evaluationKey(roles, req, { ...b, model: `${b.model}-next` })],
			["the agent model", evaluationKey(roles, req, { ...b, agent_model: `${b.agent_model}-next` })],
			["the effort", evaluationKey(roles, req, { ...b, effort: "low" })],
			["the context size", evaluationKey(roles, req, { ...b, context_tokens: b.context_tokens + 1 })],
			["the data terms", evaluationKey(roles, req, { ...b, data_classes: [...b.data_classes, "customer_personal"] })],
			["a third-party pin", evaluationKey(pstack("pin", (t) => (t.commit = "0".repeat(40))), req, b)],
			["a third-party skill's invoke, which opens the session", evaluationKey(pstack("invoke", (t) => (t.invoke = "/pstack:other")), req, b)],
		];
		const same = changed.filter(([, k]) => k === base).map(([what]) => what);
		assert.deepEqual(same, [], `the key stays the same when these change: ${same.join(", ")}`);
		assert.equal(evaluationKey(roles, { ...req, tools: [...req.tools].reverse() }, b), base, "the order of the tools is not content");
		const terms = (data_classes: Binding["data_classes"]) => evaluationKey(roles, req, { ...b, data_classes });
		assert.equal(terms(["public", "business_internal"]), terms(["business_internal", "public"]), "nor is the order of the data classes");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the stream's limit, usage and suspension signals, and its outcome", () => {
	const seen: Seen = { signals: [], result: null };
	read("claude-code", { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 100, rateLimitType: "five_hour" } }, seen);
	read("claude-code", { type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 200, rateLimitType: "seven_day", utilization: 0.81 } }, seen);
	read("claude-code", { type: "system", subtype: "api_retry", error: "account_on_hold" }, seen);
	read("claude-code", { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 3, note: "x" } }, seen);
	assert.deepEqual(seen, { signals: [{ kind: "limit_reached", resets_at: 100_000 }, { kind: "usage", used_bps: 8100, week_resets_at: 200_000 }, { kind: "suspended" }], result: { ok: true, usage: { input_tokens: 3 } } });
	const codex: Seen = { signals: [], result: null };
	read("codex", { type: "turn.completed", usage: { output_tokens: 2 } }, codex);
	assert.deepEqual(codex.result, { ok: true, usage: { output_tokens: 2 } });
});

test("the registry refuses a malformed binding, and pstack's settings name only the registry's agent model", () => {
	assert.throws(() => parseRegistry({ api_key_route: { enabled: false }, bindings: [{ ...registry.bindings[0], tier: "huge" }] }), /tier/);
	assert.throws(() => parseRegistry({ api_key_route: { enabled: false }, bindings: [registry.bindings[0], registry.bindings[0]] }), /twice/);
	assert.throws(() => parseRegistry({ bindings: [] }), /api_key_route/);
	const p = pstackModels(registry.bindings[0]!);
	assert.match(p, /^bug-fix: fake-agent high$/m);
	assert.match(p, /^# budget: high$/m);
});

test("staging refuses an identity outside runs_as before it writes anything, and a skill whose third-party skill does not load on the tool", () => {
	const dir = mkdtempSync(join(tmpdir(), "stage-"));
	try {
		const work = join(dir, "work");
		const base = { rolesDir: roles, workDir: work, thirdPartyRoot: join(dir, "third"), thirdParty: loadThirdParty(roles) };
		assert.throws(() => stage({ ...base, skill: loadSkill(roles, "controller"), identity: "worker", tool: "claude-code" }), /runs_as/);
		assert.ok(!existsSync(work));
		assert.throws(() => stage({ ...base, skill: loadSkill(roles, "developer"), identity: "worker", tool: "codex" }), /pstack does not load on codex/);
		const staged = stage({ ...base, skill: loadSkill(roles, "gm"), identity: "gm", tool: "codex" });
		assert.deepEqual(readdirSync(work).sort(), ["AGENTS.md", "COMMON.md"]);
		assert.deepEqual(staged.plugins, []);
		assert.throws(() => loadSkill(roles, "../gm"), /not a skill name/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
