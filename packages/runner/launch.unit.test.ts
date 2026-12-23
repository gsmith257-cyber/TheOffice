// The start check, the stream's signals, the registry and skill staging, without a database.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { builtinsLoaded, checkLaunch, type Launch, launchFor, type Session } from "./launch.ts";
import { type Binding, ceilingOf, checkAccounts, costOf, parseRegistry, pstackModels } from "./registry.ts";
import { evaluationKey } from "./run.ts";
import { loadSkill, loadThirdParty, stage } from "./skills.ts";
import { nothingSeen, read } from "./stream.ts";

const roles = new URL("../../roles", import.meta.url).pathname;
const registry = parseRegistry({
	api_key_route: { enabled: false },
	bindings: (["claude-code", "codex"] as const).map((tool) => ({ tier: "strong", tool, model: `fake-${tool}`, agent_model: "fake-agent", effort: "high", prices: { input_per_mtok_cents: 0, output_per_mtok_cents: 0, checked_on: "2026-12-07" }, context_tokens: 1, data_classes: ["public"] })),
});
const session = (o: Partial<Session> = {}): Session => ({
	tool: "claude-code",
	sandbox: null,
	binding: registry.bindings[0]!,
	workDir: "/w",
	accountHome: "/home/a",
	apiKey: null,
	maxUsd: null,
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

// A Codex command line without one of its `-c key=value` overrides.
const withoutConfig = (args: readonly string[], kv: string) => edit(args, (a) => a.splice(a.indexOf(kv) - 1, 2));
const codex = session({ tool: "codex", binding: registry.bindings[1]! });

test("the runner's own command lines pass the start check, and carry no key from the host", () => {
	for (const s of [session(), session({ sandbox: {} }), codex]) {
		const l = launchFor(s, bins, host);
		assert.equal(checkLaunch(l, s), null);
		assert.deepEqual(Object.keys(l.env).filter((k) => /KEY_|API|HOME$/.test(k) && k !== "CLAUDE_CONFIG_DIR" && k !== "CODEX_HOME"), []);
	}
	assert.ok(!("OFFICE_RUN_KEY" in launchFor(session(), bins, host).env), "only a sandbox's hooks get the run key in their environment");
});

test("outside a sandbox, a built-in shell or the default tool set fails the start check; in one, only the sandbox tools pass", () => {
	const tools = (v: string | null, s = session()) => {
		const l = launchFor(s, bins, host);
		return { ...l, args: v === null ? edit(l.args, (a) => a.splice(a.indexOf("--tools"), 2)) : edit(l.args, (a) => (a[a.indexOf("--tools") + 1] = v)) };
	};
	assert.match(checkLaunch(tools("Bash"), session())!, /^builtin_tools/);
	assert.match(checkLaunch(tools(null), session())!, /^builtin_tools: default/);
	assert.match(checkLaunch(tools("Bash,WebFetch", session({ sandbox: {} })), session({ sandbox: {} }))!, /^builtin_tools/);
	const c = launchFor(codex, bins, host);
	assert.match(checkLaunch({ ...c, args: withoutConfig(c.args, "features.shell_tool=false") }, codex)!, /^builtin_tools/);
	assert.match(checkLaunch(c, { ...codex, sandbox: {} })!, /^sandbox_route/);
	assert.deepEqual(builtinsLoaded({ type: "system", subtype: "init", tools: ["Bash", "mcp__office__query"] }), ["Bash"]);
	assert.equal(builtinsLoaded({ type: "assistant" }), null);
});

test("the start check refuses a session that would leave a transcript on disk, drop subagent text, or take an API key", () => {
	const l = launchFor(session(), bins, host);
	const without = (flag: string) => ({ ...l, args: l.args.filter((a) => a !== flag) });
	assert.match(checkLaunch(without("--no-session-persistence"), session())!, /^persists_session/);
	assert.match(checkLaunch(without("--forward-subagent-text"), session())!, /^no_subagent_text/);
	assert.match(checkLaunch(without("--strict-mcp-config"), session())!, /^mcp/);
	assert.match(checkLaunch({ ...l, args: [...l.args, "--bare"] }, session())!, /^api_key_route/);
	assert.match(checkLaunch({ ...l, env: { ...l.env, ANTHROPIC_API_KEY: "x" } }, session())!, /^api_key_route/);
	const c = launchFor(codex, bins, host);
	assert.match(checkLaunch({ ...c, args: c.args.filter((a) => a !== "--ephemeral") }, codex)!, /^persists_session/);
	assert.match(checkLaunch({ ...c, env: { ...c.env, CODEX_API_KEY: "x" } }, codex)!, /^api_key_route/);
});

test("a session on an API key gets that key in its tool's one variable, and Claude Code stops at the run's budget (G-32)", () => {
	const s = session({ apiKey: "the-key", maxUsd: "0.96" });
	const l = launchFor(s, bins, host);
	assert.equal(checkLaunch(l, s), null);
	assert.equal(l.env.ANTHROPIC_API_KEY, "the-key", "the account's key, never the host's");
	assert.equal(l.args[l.args.indexOf("--max-budget-usd") + 1], "0.96");
	const x = { ...codex, apiKey: "the-key" };
	const c = launchFor(x, bins, host);
	assert.equal(checkLaunch(c, x), null);
	assert.deepEqual([c.env.CODEX_API_KEY, c.env.OPENAI_API_KEY], ["the-key", undefined]);
	// Another key-like variable, another key, and a session with no budget or another one.
	assert.match(checkLaunch({ ...l, env: { ...l.env, ANTHROPIC_AUTH_TOKEN: "x" } }, s)!, /^api_key_route/);
	assert.match(checkLaunch({ ...l, env: { ...l.env, ANTHROPIC_API_KEY: "x" } }, s)!, /^env/);
	assert.match(checkLaunch({ ...l, args: edit(l.args, (a) => a.splice(a.indexOf("--max-budget-usd"), 2)) }, s)!, /^max_budget/);
	assert.match(checkLaunch({ ...l, args: edit(l.args, (a) => (a[a.indexOf("--max-budget-usd") + 1] = "9.6")) }, s)!, /^max_budget/);
	const plan = launchFor(session(), bins, host);
	assert.match(checkLaunch({ ...plan, args: [...plan.args, "--max-budget-usd", "1"] }, session())!, /^max_budget/);
});

test("the start check refuses a Claude Code session that skips permissions or loads other settings", () => {
	const l = launchFor(session(), bins, host);
	const mode = (m: string, s = session()) => {
		const own = launchFor(s, bins, host);
		return { ...own, args: edit(own.args, (a) => (a[a.indexOf("--permission-mode") + 1] = m)) };
	};
	assert.match(checkLaunch({ ...l, args: [...l.args, "--dangerously-skip-permissions"] }, session())!, /^permissions/);
	assert.match(checkLaunch(mode("bypassPermissions"), session())!, /^permissions/);
	assert.match(checkLaunch(mode("acceptEdits", session({ sandbox: {} })), session({ sandbox: {} }))!, /^permissions/);
	assert.match(checkLaunch({ ...l, args: [...l.args, "--settings", "/tmp/other.json"] }, session())!, /^settings/);
});

test("a Codex session loads no user config, runs read-only, and turns off every built-in feature that is not an MCP tool", () => {
	const c = launchFor(codex, bins, host);
	assert.ok(c.args.includes("--ignore-user-config"));
	const off = ["shell_tool", "unified_exec", "view_image", "multi_agent", "apps", "plugins", "browser_use", "computer_use", "image_generation", "hooks", "sleep_tool"];
	for (const f of off) {
		assert.ok(c.args.includes(`features.${f}=false`), f);
		assert.match(checkLaunch({ ...c, args: withoutConfig(c.args, `features.${f}=false`) }, codex)!, /^builtin_tools/, f);
	}
	assert.match(checkLaunch({ ...c, args: withoutConfig(c.args, 'web_search="disabled"') }, codex)!, /^builtin_tools: web_search/);
	assert.match(checkLaunch({ ...c, args: c.args.filter((a) => a !== "--ignore-user-config") }, codex)!, /^user_config/);
	assert.match(checkLaunch({ ...c, args: edit(c.args, (a) => (a[a.indexOf("--sandbox") + 1] = "workspace-write")) }, codex)!, /^sandbox/);
});

test("a Codex prompt that is the name of a codex exec subcommand is refused, since Codex would run that subcommand", () => {
	for (const word of ["resume", "fork", "review"]) {
		const s = session({ tool: "codex", binding: registry.bindings[1]!, prompt: word });
		assert.match(checkLaunch(launchFor(s, bins, host), s) ?? "passed", /^prompt: /, word);
		// Claude Code takes the same word as its prompt.
		const c = session({ prompt: word });
		assert.equal(checkLaunch(launchFor(c, bins, host), c), null, word);
	}
	// Such a word among others is a prompt.
	const s = session({ tool: "codex", binding: registry.bindings[1]!, prompt: "review the open tickets" });
	assert.equal(checkLaunch(launchFor(s, bins, host), s), null);
});

test("the start check reads the argument list: either spelling of a flag is the same flag, a flag given twice is refused, and so is any flag the runner does not pass", () => {
	const claude = session();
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
		["a second prompt", plus(claude, "and another prompt"), claude],
		["--mcp-config with a second file after its own", swap(claude, "--mcp-config", "--mcp-config", claude.mcpConfigFile, "/tmp/other.json"), claude],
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
		["no prompt", { ...launchFor(claude, bins, host), args: launchFor(claude, bins, host).args.filter((a) => a !== claude.prompt) }, claude],
		["--verbose=x", { ...launchFor(claude, bins, host), args: launchFor(claude, bins, host).args.map((a) => (a === "--verbose" ? "--verbose=x" : a)) }, claude],
		// Codex would take the last of the two, the runner's own, but the check takes neither on trust.
		["a -c key given twice, before the runner's own", { ...launchFor(codex, bins, host), args: edit(launchFor(codex, bins, host).args, (a) => a.splice(1, 0, "-c", "features.shell_tool=true")) }, codex],
	];
	const wrong = {
		refused: passes.filter(([, l, s]) => checkLaunch(l, s) !== null).map(([label, l, s]) => `${label}: ${checkLaunch(l, s)}`),
		passed: refused.filter(([, l, s]) => checkLaunch(l, s) === null).map(([label]) => label),
	};
	assert.deepEqual(wrong, { refused: [], passed: [] });
	// The CLI would take the next argument as the value, whatever it is, so the check reads a value flag followed by
	// another flag as a flag with no value.
	assert.match(checkLaunch(swap(claude, "--model", "--model", "--verbose"), claude)!, /^unknown_flag: --model has no value/);
});

test("the start check compares every value with the session the runner meant to start: plugins, model, MCP server, tool lists, instructions, turns and environment", () => {
	const dev = session({ plugins: ["/p/pstack", "/p/impeccable"] });
	const sandbox = session({ sandbox: {} });
	const line = (s: Session) => launchFor(s, bins, host);
	// The runner's line for `s` with the arguments from `flag` (the flag, its value and `drop` more) replaced by `by`.
	const swap = (s: Session, flag: string, by: string[], drop = 0) => ({ ...line(s), args: edit(line(s).args, (a) => a.splice(a.indexOf(flag), 2 + drop, ...by)) });
	const env = (s: Session, e: Record<string, string | undefined>) => {
		const l = line(s);
		return { ...l, env: Object.fromEntries(Object.entries({ ...l.env, ...e }).filter((kv): kv is [string, string] => kv[1] !== undefined)) };
	};
	const noPrompt = (s: Session) => line(s).args.filter((a) => a !== s.prompt);
	const after = (args: string[], flag: string, ...more: string[]) => edit(args, (a) => a.splice(a.indexOf(flag) + 2, 0, ...more));
	const office = (s: Session, k: string) => line(s).args.find((a) => a.startsWith(`mcp_servers.office.${k}=`))!;
	for (const s of [dev, sandbox, codex]) assert.equal(checkLaunch(line(s), s), null);
	const refused: [string, Launch, Session][] = [
		["an extra --plugin-dir", { ...line(dev), args: [...line(dev).args, "--plugin-dir", "/evil"] }, dev],
		["--plugin-dir=/evil", { ...line(dev), args: [...line(dev).args, "--plugin-dir=/evil"] }, dev],
		["a plugin dir in place of the session's own", swap(dev, "--plugin-dir", ["--plugin-dir", "/evil"]), dev],
		["a plugin dir where the session has none", { ...line(session()), args: [...line(session()).args, "--plugin-dir", "/p/pstack"] }, session()],
		["one of the session's plugins left out", line(session({ plugins: ["/p/pstack"] })), dev],
		["--model naming another model", swap(session(), "--model", ["--model", "other"]), session()],
		["no --model", swap(session(), "--model", []), session()],
		["-m naming another model", swap(codex, "-m", ["-m", "other"]), codex],
		["--model=other on Codex", swap(codex, "-m", ["--model=other"]), codex],
		["the MCP server's command replaced", { ...line(codex), args: line(codex).args.map((a) => (a === office(codex, "command") ? 'mcp_servers.office.command="/bin/bash"' : a)) }, codex],
		["the MCP server's arguments replaced", { ...line(codex), args: line(codex).args.map((a) => (a === office(codex, "args") ? 'mcp_servers.office.args=["/evil.ts"]' : a)) }, codex],
		["an MCP server variable changed", { ...line(codex), args: line(codex).args.map((a) => (a === office(codex, "env.OFFICE_RUN") ? 'mcp_servers.office.env.OFFICE_RUN="run_y"' : a)) }, codex],
		["an MCP server variable added", { ...line(codex), args: edit(line(codex).args, (a) => a.splice(-1, 0, "-c", 'mcp_servers.office.env.NODE_OPTIONS="--require /evil.js"')) }, codex],
		["an MCP server variable left out", { ...line(codex), args: withoutConfig(line(codex).args, office(codex, "env.OFFICE_RUN")) }, codex],
		["the MCP server's command left out", { ...line(codex), args: withoutConfig(line(codex).args, office(codex, "command")) }, codex],
		["--tools '' Bash, with the prompt taken out", { ...line(session()), args: after(noPrompt(session()), "--tools", "Bash") }, session()],
		["--mcp-config with a second file, with the prompt taken out", { ...line(session()), args: after(noPrompt(session()), "--mcp-config", "/tmp/other.json") }, session()],
		["--allowedTools mcp__office Bash, with the prompt taken out", { ...line(session()), args: after(noPrompt(session()), "--allowedTools", "Bash") }, session()],
		["--allowedTools naming Bash outside a sandbox", swap(session(), "--allowedTools", ["--allowedTools", "mcp__office,Bash"]), session()],
		["--allowedTools without the sandbox's tools", swap(sandbox, "--allowedTools", ["--allowedTools", "mcp__office"]), sandbox],
		["another instructions file", swap(session(), "--append-system-prompt-file", ["--append-system-prompt-file", "/evil.md"]), session()],
		["more turns", swap(session(), "--max-turns", ["--max-turns", "999"]), session()],
		["NODE_OPTIONS", env(session(), { NODE_OPTIONS: "--require /evil.js" }), session()],
		["ANTHROPIC_BASE_URL", env(session(), { ANTHROPIC_BASE_URL: "http://x" }), session()],
		["CLAUDE_CODE_USE_BEDROCK", env(session(), { CLAUDE_CODE_USE_BEDROCK: "1" }), session()],
		["HTTPS_PROXY", env(session(), { HTTPS_PROXY: "http://x" }), session()],
		["HOME", env(codex, { HOME: "/root" }), codex],
		["another account's config folder", env(session(), { CLAUDE_CONFIG_DIR: "/home/b" }), session()],
		["no config folder", env(codex, { CODEX_HOME: undefined }), codex],
		["the run's key outside a sandbox", env(session(), { OFFICE_RUN_KEY: "k" }), session()],
		["a sandbox without the run's key for its hooks", env(sandbox, { OFFICE_RUN_KEY: undefined }), sandbox],
		["a sandbox hook pointed at another control", env(sandbox, { OFFICE_CONTROL_URL: "http://evil" }), sandbox],
	];
	assert.deepEqual(refused.filter(([, l, s]) => checkLaunch(l, s) === null).map(([label]) => label), []);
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
		const req = { skill: "developer", task_type: "dev.fix", task_type_sha256: "a".repeat(64), tier: "strong" as const, tools: ["query", "report"], sandbox: true };
		const base = evaluationKey(roles, req, b);
		const changed: [string, string][] = [
			["COMMON.md", evaluationKey(copy("common", (d) => writeFileSync(join(d, "COMMON.md"), `${readFileSync(join(d, "COMMON.md"), "utf8")}\n- An edited rule.\n`)), req, b)],
			["the skill", evaluationKey(copy("skill", (d) => writeFileSync(join(d, "developer", "SKILL.md"), `${readFileSync(join(d, "developer", "SKILL.md"), "utf8")}\n- An edited rule.\n`)), req, b)],
			["the task type", evaluationKey(roles, { ...req, task_type: "dev.review" }, b)],
			["the task type's files", evaluationKey(roles, { ...req, task_type_sha256: "b".repeat(64) }, b)],
			["roles/SANDBOX.md, for a sandboxed type", evaluationKey(copy("sandbox", (d) => writeFileSync(join(d, "SANDBOX.md"), "# Another sandbox\n")), req, b)],
			["the tools", evaluationKey(roles, { ...req, tools: ["query"] }, b)],
			["the tier", evaluationKey(roles, { ...req, tier: "frontier" }, b)],
			["the binding's tool", evaluationKey(roles, req, { ...b, tool: "codex" })],
			["the model", evaluationKey(roles, req, { ...b, model: `${b.model}-next` })],
			["the agent model", evaluationKey(roles, req, { ...b, agent_model: `${b.agent_model}-next` })],
			["the effort", evaluationKey(roles, req, { ...b, effort: "low" })],
			["the context size", evaluationKey(roles, req, { ...b, context_tokens: b.context_tokens + 1 })],
			["the data terms", evaluationKey(roles, req, { ...b, data_classes: [...b.data_classes, "customer_personal"] })],
			["the data terms, as many of them", evaluationKey(roles, req, { ...b, data_classes: ["business_internal"] })],
			["a third-party pin", evaluationKey(pstack("pin", (t) => (t.commit = "0".repeat(40))), req, b)],
			["a third-party skill's invoke, which opens the session", evaluationKey(pstack("invoke", (t) => (t.invoke = "/pstack:other")), req, b)],
			["the words after a third-party skill's command", evaluationKey(pstack("invoke-words", (t) => (t.invoke = `${t.invoke} --other`)), req, b)],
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
	const seen = nothingSeen();
	read("claude-code", { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 100, rateLimitType: "five_hour" } }, seen);
	read("claude-code", { type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 200, rateLimitType: "seven_day", utilization: 0.81 } }, seen);
	read("claude-code", { type: "system", subtype: "api_retry", error: "account_on_hold" }, seen);
	read("claude-code", { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 3, note: "x" } }, seen);
	assert.deepEqual(seen, { signals: [{ kind: "limit_reached", resets_at: 100_000 }, { kind: "usage", used_bps: 8100, week_resets_at: 200_000 }, { kind: "suspended" }], result: { ok: true, usage: { input_tokens: 3 } }, answered: false, cost_usd: 0 });
	const codex = nothingSeen();
	read("codex", { type: "turn.completed", usage: { output_tokens: 2 } }, codex);
	assert.deepEqual(codex.result, { ok: true, usage: { output_tokens: 2 } });
});

test("the stream says whether the model answered, what the session cost, and that the account has no credit or its sign-in was refused", () => {
	const seen = nothingSeen();
	read("claude-code", { type: "system", subtype: "init" }, seen);
	read("claude-code", { type: "assistant", error: "billing_error", message: {} }, seen);
	assert.deepEqual([seen.answered, seen.signals], [false, [{ kind: "refused", why: "no_credit" }]], "an answer that stands for a failed call is none");
	read("claude-code", { type: "system", subtype: "api_retry", error: "authentication_failed" }, seen);
	read("claude-code", { type: "system", subtype: "api_retry", error: "overloaded" }, seen);
	assert.deepEqual(seen.signals.slice(1), [{ kind: "refused", why: "sign_in_refused" }]);
	read("claude-code", { type: "assistant", message: {} }, seen);
	assert.equal(seen.answered, true);
	// A session can end more than once, and a crash at its end reports nothing.
	for (const total_cost_usd of [0.5, 1.25, 0]) read("claude-code", { type: "result", subtype: "success", is_error: false, total_cost_usd }, seen);
	assert.equal(seen.cost_usd, 1.25);
	const codex = nothingSeen();
	read("codex", { type: "turn.failed", error: { message: "exceeded your current quota (insufficient_quota)" } }, codex);
	read("codex", { type: "error", message: "Incorrect API key provided: invalid_api_key" }, codex);
	assert.deepEqual([codex.answered, codex.signals], [false, [{ kind: "refused", why: "no_credit" }, { kind: "refused", why: "sign_in_refused" }]]);
	read("codex", { type: "item.completed", item: {} }, codex);
	assert.equal(codex.answered, true);
});

test("a run's ceiling prices its whole token budget as output, and its cost prices what each tool reports", () => {
	const of = (tool: "claude-code" | "codex", o: Partial<Binding["prices"]> = {}): Binding => ({ ...registry.bindings[0]!, tool, prices: { input_per_mtok_cents: 400, output_per_mtok_cents: 2000, checked_on: "2026-12-23", ...o } });
	// 60,000 tokens at $20 a million.
	assert.equal(ceilingOf(of("claude-code"), 60_000), 1_200_000);
	const usage = { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10_000, output_tokens: 500 };
	assert.equal(costOf(of("claude-code"), usage), 13_000 * 4 + 500 * 20, "with no price of its own, cached input costs what input does");
	assert.equal(costOf(of("claude-code", { cached_input_per_mtok_cents: 40 }), usage), 3000 * 4 + 10_000 * 0.4 + 500 * 20);
	// Codex counts the cached tokens inside the input.
	assert.equal(costOf(of("codex", { cached_input_per_mtok_cents: 40 }), { input_tokens: 11_000, cached_input_tokens: 10_000, output_tokens: 500 }), 1000 * 4 + 10_000 * 0.4 + 500 * 20);
	assert.equal(costOf(of("claude-code"), {}), 0);
});

test("the registry refuses a malformed binding, and pstack's settings name only the registry's agent model", () => {
	assert.throws(() => parseRegistry({ api_key_route: { enabled: false }, bindings: [{ ...registry.bindings[0], tier: "huge" }] }), /tier/);
	assert.throws(() => parseRegistry({ api_key_route: { enabled: false }, bindings: [registry.bindings[0], registry.bindings[0]] }), /twice/);
	assert.throws(() => parseRegistry({ bindings: [] }), /api_key_route/);
	assert.throws(() => parseRegistry({ api_key_route: { enabled: "yes" }, bindings: [] }), /true or false/);
	assert.throws(() => parseRegistry({ api_key_route: { enabled: true }, bindings: [registry.bindings[0]] }), /no price/, "a run an API key pays for has a price");
	const p = pstackModels(registry.bindings[0]!);
	assert.match(p, /^bug-fix: fake-agent high$/m);
	assert.match(p, /^# budget: high$/m);
});

test("an account is a plan login or an API key, and a key needs the registry's API-key route on (G-32)", () => {
	const on = { ...registry, api_key_route: { enabled: true } };
	const plan = { id: "claude-a", tool: "claude-code" as const, order: 1, home: "/home/a" };
	const key = { id: "key-a", tool: "claude-code" as const, order: 2, key_file: "/keys/a" };
	assert.deepEqual(checkAccounts([plan, key], on), [plan, key]);
	assert.deepEqual(checkAccounts([plan], registry), [plan]);
	assert.throws(() => checkAccounts([plan, key], registry), /key-a is an API key.*api_key_route is off/);
	assert.throws(() => checkAccounts([{ ...plan, ...key }], on), /one of the two/);
	assert.throws(() => checkAccounts([{ id: "x", tool: "codex", order: 1 } as never], on), /one of the two/);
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
