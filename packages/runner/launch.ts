// The command line of one headless session, and the start check every session passes (G-32, G-67, G-72, G-80).
//
// Claude Code flags, from code.claude.com/docs/en/cli-reference.md and headless.md, read 7 December 2026:
//   -p PROMPT                        print mode; a prompt that starts with /skill runs that skill
//   --output-format stream-json --verbose   the machine-readable transcript, one JSON object per line
//   --forward-subagent-text          subagents' text and thinking in the stream, with parent_tool_use_id set
//   --no-session-persistence         no session file on disk (print mode only)
//   --tools ""                       every built-in tool off; MCP tools are not affected
//   --strict-mcp-config --mcp-config FILE   only the company's MCP server
//   --allowedTools mcp__office       its tools run without a prompt; --permission-mode dontAsk denies the rest
//   --plugin-dir DIR                 a plugin from a directory, for this session only
//   --append-system-prompt-file FILE COMMON.md and the skill
// --bare is never passed: bare mode reads no OAuth login, so it needs an API key, which ADR 0004 rules out. Nor are
// --dangerously-skip-permissions, another permission mode or --settings, which would let a session skip the deny rule or
// load hooks and permissions of its own.
//
// Codex flags, from the source of `codex exec` (github.com/openai/codex on main, read 7 December 2026; its
// documentation site was unreachable from the build environment). codex-rs/exec/src/cli.rs: --json (events as JSONL),
// --ephemeral (no session files), --skip-git-repo-check, and --ignore-user-config ("Do not load
// `$CODEX_HOME/config.toml`; auth still uses `CODEX_HOME`"), so the account's home gives the session its login and
// nothing else. codex-rs/utils/cli/src/config_override.rs: `-c key=value` overrides a configuration key, with the value
// read as TOML. codex-rs/features/src/lib.rs: the features on by default that are not MCP tools are CODEX_OFF below,
// and the runner needs none of them. `--sandbox read-only`, `-m` and `web_search` come from shared options that file
// does not define, and the source marks computer_use as a gate that requirements files set: the Live runbook confirms
// each, and that a session lists no tool but the company's.
import type { Binding } from "./registry.ts";
import type { Tool } from "./usage.ts";

// The built-in tools a sandboxed developer, designer or QA session gets. Agent starts subagents, which the managed
// PreToolUse hook records like any other call.
export const SANDBOX_TOOLS = ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "Agent"] as const;
export const MCP_SERVER = "office";
// Codex's built-in shell, exec and image tools, subagents, apps, plugins, browser, computer use, image generation,
// hooks and sleep tool, each on by default.
export const CODEX_OFF = ["shell_tool", "unified_exec", "view_image", "multi_agent", "apps", "plugins", "browser_use", "computer_use", "image_generation", "hooks", "sleep_tool"] as const;

export type Session = {
	tool: Tool;
	sandbox: boolean;
	binding: Binding;
	workDir: string;
	// The account's own config folder, where the owner signed the tool in once: CLAUDE_CONFIG_DIR or CODEX_HOME.
	accountHome: string;
	mcp: { command: string; args: readonly string[]; env: Readonly<Record<string, string>> };
	mcpConfigFile: string;
	instructionsFile: string;
	plugins: readonly string[];
	prompt: string;
	maxTurns: number;
};

export type Launch = { command: string; args: readonly string[]; env: Readonly<Record<string, string>>; cwd: string };

// Only these reach the session's environment, so no API key or token the runner's host holds ever does.
const PASSED = ["PATH", "LANG", "TZ"] as const;

export function launchFor(s: Session, bins: { "claude-code": string; codex: string }, host: Readonly<Record<string, string | undefined>>): Launch {
	const env: Record<string, string> = {};
	for (const k of PASSED) if (host[k] !== undefined) env[k] = host[k]!;
	if (s.tool === "claude-code") {
		env.CLAUDE_CONFIG_DIR = s.accountHome;
		// A sandbox's managed hooks reach control with the run's id and key (sandbox.ts).
		if (s.sandbox) Object.assign(env, s.mcp.env);
		const args = [
			"-p",
			s.prompt,
			"--output-format",
			"stream-json",
			"--verbose",
			"--forward-subagent-text",
			"--no-session-persistence",
			"--model",
			s.binding.model,
			"--tools",
			s.sandbox ? SANDBOX_TOOLS.join(",") : "",
			"--strict-mcp-config",
			"--mcp-config",
			s.mcpConfigFile,
			"--permission-mode",
			"dontAsk",
			"--allowedTools",
			[`mcp__${MCP_SERVER}`, ...(s.sandbox ? SANDBOX_TOOLS : [])].join(","),
			"--append-system-prompt-file",
			s.instructionsFile,
			"--max-turns",
			String(s.maxTurns),
			...s.plugins.flatMap((p) => ["--plugin-dir", p]),
		];
		return { command: bins["claude-code"], args, env, cwd: s.workDir };
	}
	env.CODEX_HOME = s.accountHome;
	const toml = (v: unknown) => JSON.stringify(v);
	const args = [
		"exec",
		"--json",
		"--ephemeral",
		"--skip-git-repo-check",
		"--ignore-user-config",
		"--sandbox",
		"read-only",
		"-m",
		s.binding.model,
		...CODEX_OFF.flatMap((f) => ["-c", `features.${f}=false`]),
		"-c",
		'web_search="disabled"',
		"-c",
		`mcp_servers.${MCP_SERVER}.command=${toml(s.mcp.command)}`,
		"-c",
		`mcp_servers.${MCP_SERVER}.args=${toml(s.mcp.args)}`,
		...Object.entries(s.mcp.env).flatMap(([k, v]) => ["-c", `mcp_servers.${MCP_SERVER}.env.${k}=${toml(v)}`]),
		s.prompt,
	];
	return { command: bins.codex, args, env, cwd: s.workDir };
}

// The value that follows `flag` in args, or null when the flag is absent.
const after = (args: readonly string[], flag: string): string | null => {
	const i = args.indexOf(flag);
	return i < 0 ? null : (args[i + 1] ?? null);
};

const KEYLIKE = /(API_KEY|AUTH_TOKEN|ACCESS_TOKEN|_SECRET|BEARER)/i;

// Every session passes this before it starts, whoever built its command line. A refusal names the first rule it breaks.
export function checkLaunch(l: Launch, tool: Tool, sandbox: boolean): string | null {
	const key = Object.keys(l.env).find((k) => KEYLIKE.test(k));
	if (key) return `api_key_route: ${key} would reach the session, and the API-key route is off (G-32)`;
	if (tool === "claude-code") {
		const a = l.args;
		if (a[0] !== "-p") return "not_headless: a session runs in print mode";
		if (a.includes("--bare")) return "api_key_route: --bare reads no plan login, only an API key (G-32)";
		if (after(a, "--output-format") !== "stream-json" || !a.includes("--verbose")) return "no_transcript: the session must stream its whole transcript";
		if (!a.includes("--forward-subagent-text")) return "no_subagent_text: the stream must carry subagents' text (G-72)";
		if (!a.includes("--no-session-persistence")) return "persists_session: no transcript may stay on the runner's disk";
		if (!a.includes("--strict-mcp-config") || after(a, "--mcp-config") === null) return "mcp: only the company's MCP server may load";
		if (a.some((x) => x.includes("dangerously")) || after(a, "--permission-mode") !== "dontAsk") return "permissions: the session runs in dontAsk mode, so only the allowed tools run";
		if (a.includes("--settings")) return "settings: no settings file of the session's own, which could add hooks or permissions";
		const tools = after(a, "--tools");
		const builtins = tools === null ? ["default"] : tools.split(",").map((t) => t.trim()).filter(Boolean);
		if (!sandbox && builtins.length) return `builtin_tools: ${builtins.join(", ")} on outside a sandbox`;
		if (sandbox && builtins.some((t) => !(SANDBOX_TOOLS as readonly string[]).includes(t))) return `builtin_tools: ${builtins.join(", ")} is more than a sandbox gets`;
		return null;
	}
	if (sandbox) return "sandbox_route: sandboxed sessions run on Claude Code, whose managed hooks record each call";
	const a = l.args;
	if (a[0] !== "exec" || !a.includes("--json")) return "no_transcript: the session must stream its whole transcript";
	if (!a.includes("--ephemeral")) return "persists_session: no transcript may stay on the runner's disk";
	if (!a.includes("--ignore-user-config")) return "user_config: the account's config.toml could add tools, hooks or MCP servers";
	if (after(a, "--sandbox") !== "read-only" || a.some((x) => x.includes("dangerously") || x === "--full-auto")) return "sandbox: a Codex session runs read-only";
	for (const f of CODEX_OFF) {
		const off = `features.${f}=false`;
		if (!a.includes(off) || a.some((x) => x.startsWith(`features.${f}=`) && x !== off)) return `builtin_tools: ${off} is missing outside a sandbox`;
	}
	return null;
}

// A tool's first stream event names the tools the session loaded. Outside a sandbox any built-in one ends the session:
// the second half of the start check, against what the CLI did rather than what it was told.
export function builtinsLoaded(event: unknown): string[] | null {
	const e = event as { type?: unknown; subtype?: unknown; tools?: unknown };
	if (e?.type !== "system" || e.subtype !== "init" || !Array.isArray(e.tools)) return null;
	return e.tools.filter((t): t is string => typeof t === "string" && !t.startsWith("mcp__"));
}
