// The command line of one headless session, and the start check every session passes (G-32, G-67, G-72, G-80).
//
// Claude Code flags (code.claude.com/docs/en/cli-reference.md and headless.md):
//   -p PROMPT                        print mode; a prompt that starts with /skill runs that skill
//   --output-format stream-json --verbose   the machine-readable transcript, one JSON object per line
//   --forward-subagent-text          subagents' text and thinking in the stream, with parent_tool_use_id set
//   --no-session-persistence         no session file on disk (print mode only)
//   --tools ""                       every built-in tool off; MCP tools are not affected
//   --strict-mcp-config --mcp-config FILE   only the company's MCP server
//   --allowedTools mcp__office       its tools run without a prompt; --permission-mode dontAsk denies the rest
//   --plugin-dir DIR                 a plugin from a directory, for this session only
//   --append-system-prompt-file FILE COMMON.md and the skill
//   --max-budget-usd N               only where an API key pays: stops the session at about this cost
// --bare is never passed: a plan's session needs its login, which bare mode does not read, and a key's needs no more
// than its variable. Nor are --dangerously-skip-permissions, another permission mode or --settings, which would let a session skip the deny rule or
// load hooks and permissions of its own.
//
// Codex flags (github.com/openai/codex, codex-rs/exec/src/cli.rs and codex-rs/utils/cli/src/config_override.rs): --json,
// events as JSONL; --ephemeral, no session files; --skip-git-repo-check; --ignore-user-config, so the account's home gives
// the session its login and nothing else; `-c key=value`, a configuration key with its value read as TOML. The features
// that are on by default and are not MCP tools are CODEX_OFF below, and the runner needs none of them.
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
	// A sandboxed session's own environment: its home, its repository's token and where its tools find GitLab
	// (session.ts). null for a session with no built-in tools.
	sandbox: Readonly<Record<string, string>> | null;
	binding: Binding;
	workDir: string;
	// CLAUDE_CONFIG_DIR or CODEX_HOME: the account's own config folder, where the owner signed the tool in once, or an
	// empty one of the session's own where an API key signs it in.
	accountHome: string;
	apiKey: string | null;
	// Claude Code's --max-budget-usd, where an API key pays.
	maxUsd: string | null;
	mcp: { command: string; args: readonly string[]; env: Readonly<Record<string, string>> };
	mcpConfigFile: string;
	instructionsFile: string;
	plugins: readonly string[];
	prompt: string;
	maxTurns: number;
};

export type Launch = { command: string; args: readonly string[]; env: Readonly<Record<string, string>>; cwd: string };

// The variable each tool takes an API key in. Claude Code uses it before any login in print mode
// (code.claude.com/docs/en/authentication.md), and codex exec reads this one alone.
export const KEY_VAR: Record<Tool, string> = { "claude-code": "ANTHROPIC_API_KEY", codex: "CODEX_API_KEY" };

// Only these reach the session's environment from the runner's host, so no API key or token the host holds ever does.
const PASSED = ["PATH", "LANG", "TZ"] as const;

// The variables the runner sets itself: the config folder, the account's API key if it is one, and, in a sandbox, control's address and the run's
// id and key, with which its managed hooks reach control (sandbox.ts), and the sandbox's own.
const ownEnv = (s: Pick<Session, "tool" | "sandbox" | "accountHome" | "apiKey" | "mcp">): Record<string, string> => ({
	[s.tool === "claude-code" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]: s.accountHome,
	...(s.tool === "claude-code" && s.sandbox ? { ...s.mcp.env, ...s.sandbox } : {}),
	...(s.apiKey === null ? {} : { [KEY_VAR[s.tool]]: s.apiKey }),
});
// The company's MCP server as Codex's `-c` keys, each with its value as TOML, which a JSON string or list of strings is.
const officeConfig = (m: Session["mcp"]): [string, string][] =>
	[["command", m.command] as const, ["args", m.args] as const, ...Object.entries(m.env).map(([k, v]) => [`env.${k}`, v] as const)].map(([k, v]) => [`mcp_servers.${MCP_SERVER}.${k}`, JSON.stringify(v)]);
// Claude Code's --tools and --allowedTools: the built-in tools on, none outside a sandbox, and the tools that run
// without a prompt.
const builtinTools = (sandbox: boolean) => (sandbox ? SANDBOX_TOOLS.join(",") : "");
const allowedTools = (sandbox: boolean) => [`mcp__${MCP_SERVER}`, ...(sandbox ? SANDBOX_TOOLS : [])].join(",");

export function launchFor(s: Session, bins: { "claude-code": string; codex: string }, host: Readonly<Record<string, string | undefined>>): Launch {
	const env: Record<string, string> = {};
	for (const k of PASSED) if (host[k] !== undefined) env[k] = host[k]!;
	Object.assign(env, ownEnv(s));
	if (s.tool === "claude-code") {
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
			builtinTools(s.sandbox !== null),
			"--strict-mcp-config",
			"--mcp-config",
			s.mcpConfigFile,
			"--permission-mode",
			"dontAsk",
			"--allowedTools",
			allowedTools(s.sandbox !== null),
			"--append-system-prompt-file",
			s.instructionsFile,
			"--max-turns",
			String(s.maxTurns),
			...(s.maxUsd === null ? [] : ["--max-budget-usd", s.maxUsd]),
			...s.plugins.flatMap((p) => ["--plugin-dir", p]),
		];
		return { command: bins["claude-code"], args, env, cwd: s.workDir };
	}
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
		...officeConfig(s.mcp).flatMap(([k, v]) => ["-c", `${k}=${v}`]),
		s.prompt,
	];
	return { command: bins.codex, args, env, cwd: s.workDir };
}

// The flags each tool's command line may carry: the ones launchFor passes, by the name the check knows them by, with
// whether each takes a value, may come more than once, or takes several values. The CLI reads `--flag=value` as
// `--flag value`, and its other spellings of the same flag are in ALIASES. Any other flag fails the start check, so a
// check never misses a flag by its spelling, and a flag given twice, which the CLI would take one of, fails it too.
// Claude Code reads every argument after `--mcp-config`, `--tools` or `--allowedTools` up to the next flag as another
// value (cli-reference.md: "space-separated"), so the check does too, and never takes such a value for the prompt.
type Flag = { value: boolean; repeats?: true; many?: true };
const FLAGS: Record<Tool, Readonly<Record<string, Flag>>> = {
	"claude-code": {
		"-p": { value: false },
		"--output-format": { value: true },
		"--verbose": { value: false },
		"--forward-subagent-text": { value: false },
		"--no-session-persistence": { value: false },
		"--model": { value: true },
		"--tools": { value: true, many: true },
		"--strict-mcp-config": { value: false },
		"--mcp-config": { value: true, many: true },
		"--permission-mode": { value: true },
		"--allowedTools": { value: true, many: true },
		"--append-system-prompt-file": { value: true },
		"--max-turns": { value: true },
		"--max-budget-usd": { value: true },
		"--plugin-dir": { value: true, repeats: true },
	},
	codex: {
		"--json": { value: false },
		"--ephemeral": { value: false },
		"--skip-git-repo-check": { value: false },
		"--ignore-user-config": { value: false },
		"--sandbox": { value: true },
		"-m": { value: true },
		"-c": { value: true, repeats: true },
	},
};
const ALIASES: Record<Tool, Readonly<Record<string, string>>> = { "claude-code": { "--print": "-p" }, codex: { "-s": "--sandbox", "--model": "-m", "--config": "-c" } };
// codex exec's subcommands. Its cli.rs (read 10 December 2026) has an optional PROMPT beside the Resume, Fork and
// Review subcommands and sets no args_conflicts_with_subcommands, so a lone prompt with one of these names would run
// that subcommand, not a session (inferred from clap's parsing; not run).
const CODEX_SUBCOMMANDS: readonly string[] = ["resume", "fork", "review"];
// What the check says about a flag the runner never passes, when that flag has a rule of its own.
const NEVER: Record<Tool, readonly [RegExp, string][]> = {
	"claude-code": [
		[/^--bare$/, "api_key_route: --bare reads no plan login (G-32)"],
		[/dangerously/, "permissions: the session runs in dontAsk mode, so only the allowed tools run"],
		[/^--settings$/, "settings: no settings file of the session's own, which could add hooks or permissions"],
	],
	codex: [
		[/dangerously|^--full-auto$/, "sandbox: a Codex session runs read-only"],
		[/^--enable$/, "builtin_tools: --enable turns a feature on"],
	],
};

// Each flag the command line gives, with its values (a flag that takes none has one empty value), and its operands.
type Parsed = { flags: Map<string, string[]>; operands: string[] };

function parse(args: readonly string[], tool: Tool): Parsed | string {
	const flags = new Map<string, string[]>();
	const operands: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const t = args[i]!;
		if (!t.startsWith("-")) {
			operands.push(t);
			continue;
		}
		const eq = t.startsWith("--") ? t.indexOf("=") : -1;
		const given = eq < 0 ? t : t.slice(0, eq);
		const name = ALIASES[tool][given] ?? given;
		const spec = FLAGS[tool][name];
		if (!spec) return NEVER[tool].find(([flag]) => flag.test(given))?.[1] ?? `unknown_flag: ${given} is not a flag the runner passes`;
		if (!spec.value && eq >= 0) return `unknown_flag: ${given} takes no value`;
		const value = !spec.value ? "" : eq >= 0 ? t.slice(eq + 1) : args[++i];
		if (value === undefined || (spec.value && eq < 0 && value.startsWith("-"))) return `unknown_flag: ${given} has no value`;
		if (flags.has(name) && !spec.repeats) return `repeated_flag: ${name} is given twice, and the CLI would take one of them`;
		const values = [value];
		if (spec.many && eq < 0) while (i + 1 < args.length && !args[i + 1]!.startsWith("-")) values.push(args[++i]!);
		flags.set(name, [...(flags.get(name) ?? []), ...values]);
	}
	return { flags, operands };
}

// A Codex `-c key=value` value as Codex reads it: TOML, or the text itself when it is not TOML.
const tomlString = (v: string): string => (/^"[^"\\]*"$/.test(v) || /^'[^']*'$/.test(v) ? v.slice(1, -1) : v);
// The configuration keys a Codex session may be given beside its MCP server's, and nothing else: no other MCP server,
// provider or feature.
const codexKey = (k: string) => k === "web_search" || k === "sandbox_mode" || CODEX_OFF.some((f) => k === `features.${f}`);

const KEYLIKE = /(API_KEY|AUTH_TOKEN|ACCESS_TOKEN|_SECRET|BEARER)/i;

// Every session passes this before it starts, whoever built its command line, against the session the runner meant to
// start: each flag, each value and each variable must be the runner's own. A refusal names the first rule it breaks.
export function checkLaunch(l: Launch, s: Pick<Session, "tool" | "sandbox" | "binding" | "accountHome" | "apiKey" | "maxUsd" | "mcp" | "mcpConfigFile" | "instructionsFile" | "plugins" | "maxTurns">): string | null {
	const key = Object.keys(l.env).find((k) => KEYLIKE.test(k) && !(s.apiKey !== null && k === KEY_VAR[s.tool]));
	if (key) return `api_key_route: ${key} would reach the session, whose account ${s.apiKey === null ? "is a plan login" : `signs in with ${KEY_VAR[s.tool]} alone`} (G-32)`;
	const own = ownEnv(s);
	const stray = [...Object.keys(l.env), ...Object.keys(own)].find((k) => !(PASSED as readonly string[]).includes(k) && l.env[k] !== own[k]);
	if (stray) return `env: ${stray} is not the runner's, which passes only ${PASSED.join(", ")} from its host and sets the rest itself`;
	if (s.tool === "codex" && s.sandbox) return "sandbox_route: sandboxed sessions run on Claude Code, whose managed hooks record each call";
	const a = l.args;
	if (s.tool === "claude-code" && a[0] !== "-p") return "not_headless: a session runs in print mode";
	if (s.tool === "codex" && a[0] !== "exec") return "no_transcript: the session must stream its whole transcript";
	const p = parse(s.tool === "codex" ? a.slice(1) : a, s.tool);
	if (typeof p === "string") return p;
	if (p.operands.length !== 1) return `prompt: a session takes one prompt, not ${p.operands.length}`;
	if (s.tool === "codex" && CODEX_SUBCOMMANDS.includes(p.operands[0]!)) return `prompt: codex exec would run its ${p.operands[0]} subcommand, not take it as the prompt`;
	const has = (f: string) => p.flags.has(f);
	const one = (f: string) => p.flags.get(f)?.[0] ?? null;
	// Whether a flag holds exactly these values: a flag that takes several holds no more.
	const is = (f: string, ...v: string[]) => JSON.stringify(p.flags.get(f) ?? []) === JSON.stringify(v);
	if (s.tool === "claude-code") {
		if (one("--output-format") !== "stream-json" || !has("--verbose")) return "no_transcript: the session must stream its whole transcript";
		if (!has("--forward-subagent-text")) return "no_subagent_text: the stream must carry subagents' text (G-72)";
		if (!has("--no-session-persistence")) return "persists_session: no transcript may stay on the runner's disk";
		if (!has("--strict-mcp-config") || !is("--mcp-config", s.mcpConfigFile)) return "mcp: only the company's MCP server may load, from the runner's own config file";
		if (one("--permission-mode") !== "dontAsk") return "permissions: the session runs in dontAsk mode, so only the allowed tools run";
		const builtins = builtinTools(s.sandbox !== null);
		if (!is("--tools", builtins)) return `builtin_tools: ${p.flags.get("--tools")?.join(" ") ?? "default"} is not the runner's list, ${JSON.stringify(builtins)}`;
		if (!is("--allowedTools", allowedTools(s.sandbox !== null))) return `permissions: only the runner's list runs without a prompt, ${allowedTools(s.sandbox !== null)}`;
		if (one("--model") !== s.binding.model) return "model: the session runs its tier binding's model";
		// A plugin can carry hooks, MCP servers and executables, so a session loads its skill's plugins and no other.
		if (!is("--plugin-dir", ...s.plugins)) return "plugins: a session loads its skill's third-party plugins and no other";
		if (one("--append-system-prompt-file") !== s.instructionsFile) return "instructions: the session's instructions are COMMON.md and its skill, from the runner's own file";
		if (one("--max-turns") !== String(s.maxTurns)) return "max_turns: the session runs the task's turns, and no more";
		if (one("--max-budget-usd") !== s.maxUsd) return "max_budget: a session an API key pays for stops at its ceiling, and no other has one";
		return null;
	}
	if (!has("--json")) return "no_transcript: the session must stream its whole transcript";
	if (!has("--ephemeral")) return "persists_session: no transcript may stay on the runner's disk";
	if (!has("--ignore-user-config")) return "user_config: the account's config.toml could add tools, hooks or MCP servers";
	if (one("-m") !== s.binding.model) return "model: the session runs its tier binding's model";
	const office = new Map(officeConfig(s.mcp));
	const config = new Map<string, string>();
	for (const c of p.flags.get("-c") ?? []) {
		const at = c.indexOf("=");
		const k = c.slice(0, at).trim();
		if (at < 0 || !(codexKey(k) || office.has(k))) return `config: -c ${c.slice(0, 64)} is not a key the runner sets`;
		if (config.has(k)) return `config: ${k} is set twice, and Codex would take one of them`;
		config.set(k, c.slice(at + 1).trim());
	}
	if ([...office].some(([k, v]) => config.get(k) !== v)) return "mcp: the company's MCP server runs the runner's own command, arguments and variables";
	if (one("--sandbox") !== "read-only" || (config.has("sandbox_mode") && tomlString(config.get("sandbox_mode")!) !== "read-only")) return "sandbox: a Codex session runs read-only";
	for (const f of CODEX_OFF) if (config.get(`features.${f}`) !== "false") return `builtin_tools: features.${f}=false is missing outside a sandbox`;
	if (tomlString(config.get("web_search") ?? "") !== "disabled") return 'builtin_tools: web_search="disabled" is missing';
	return null;
}

// A tool's first stream event names the tools the session loaded. Outside a sandbox any built-in one ends the session:
// the second half of the start check, against what the CLI did rather than what it was told.
export function builtinsLoaded(event: unknown): string[] | null {
	const e = event as { type?: unknown; subtype?: unknown; tools?: unknown };
	if (e?.type !== "system" || e.subtype !== "init" || !Array.isArray(e.tools)) return null;
	return e.tools.filter((t): t is string => typeof t === "string" && !t.startsWith("mcp__"));
}
