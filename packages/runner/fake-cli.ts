// A fake `claude` and `codex` for the runner's tests: no account, no network, no model. It reads the flags the runner
// passes and behaves as the documentation says the real tool does with them: built-in tools per --tools, only the MCP
// servers it was given, a session file on disk unless --no-session-persistence or --ephemeral, subagent text only with
// --forward-subagent-text, a plugin from --plugin-dir, and the managed hooks in a managed-settings.json next to this
// file, run as the hooks reference says (code.claude.com/docs/en/hooks.md, read 7 December 2026). The prompt carries the
// steps to act out after a `FAKE:` marker, as JSON on the rest of that line. FAKE_IGNORE_TOOLS=1 makes it load the default built-in tools
// whatever --tools says, as a CLI that ignored the flag would.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

// A step can use what an earlier tool call answered, as an agent reads one result before it writes its next call. In a
// tool step's input, { "$answer": n, "path": [...] } stands for the value at that path in the n-th tool step's answer
// (0-based, counting the script's tool steps), which is the call's MCP text parsed as JSON. With `match`, it stands for
// the first match of that regular expression in the value as text, as an agent reads an id out of a message.
// { "$sh": n } stands for what the n-th `sh` step printed, with `match` as above, as an agent reads a command's output. A
// tool step with `when` runs only when that value, as text, includes `includes` and does not include `excludes`; a step that
// does not run makes no call, and its answer is null.
type Ref = ({ $answer: number; path?: (string | number)[] } | { $sh: number }) & { match?: string };
type Step =
	| { tool: string; input: Record<string, unknown>; when?: Ref & { includes?: string; excludes?: string } }
	| { builtin: string; input: Record<string, unknown> }
	| { subagent: string }
	| { rate_limit: Record<string, unknown> }
	| { retry_error: string }
	// The provider refused the model call: this category from Claude Code, this message from Codex. The session ends failed.
	| { api_error: string }
	// What the session reports as its cost, in dollars. Claude Code only.
	| { cost: number }
	| { read_playbook: string }
	| { print: string }
	| { lines: number; size: number }
	| { fail: true }
	| { ls: true }
	| { cat: string }
	| { sh: string }
	| { env: true };

const argv = process.argv.slice(2);
const codex = argv[0] === "exec";
const has = (f: string) => argv.includes(f);
const val = (f: string) => (argv.indexOf(f) >= 0 ? argv[argv.indexOf(f) + 1]! : null);
const prompt = codex ? argv[argv.length - 1]! : val("-p")!;
const steps: Step[] = (() => {
	const at = prompt.indexOf("FAKE:");
	return at < 0 ? [] : JSON.parse(prompt.slice(at + 5).split("\n", 1)[0]!);
})();
const stream: string[] = [];
const emit = (e: unknown) => {
	const line = JSON.stringify(e);
	stream.push(line);
	process.stdout.write(`${line}\n`);
};

// The MCP server this session was given.
const configs = (() => {
	if (!codex) return JSON.parse(readFileSync(val("--mcp-config")!, "utf8")).mcpServers as Record<string, { command: string; args: string[]; env: Record<string, string> }>;
	const c: Record<string, string> = {};
	argv.forEach((a, i) => {
		if (argv[i - 1] === "-c") c[a.slice(0, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
	});
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(c)) if (k.startsWith("mcp_servers.office.env.")) env[k.slice("mcp_servers.office.env.".length)] = JSON.parse(v);
	return { office: { command: JSON.parse(c["mcp_servers.office.command"]!), args: JSON.parse(c["mcp_servers.office.args"]!), env } };
})();

function mcpClient(cfg: { command: string; args: string[]; env: Record<string, string> }) {
	const child = spawn(cfg.command, cfg.args, { env: { ...cfg.env, PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "inherit"] });
	const waiting = new Map<number, (m: Record<string, unknown>) => void>();
	createInterface({ input: child.stdout }).on("line", (l) => {
		const m = JSON.parse(l);
		waiting.get(m.id)?.(m);
	});
	let next = 1;
	const ask = (method: string, params: unknown) =>
		new Promise<Record<string, unknown>>((resolve) => {
			const id = next++;
			waiting.set(id, resolve);
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});
	return { ask, close: () => child.kill() };
}

const DEFAULT_TOOLS = ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "Agent"];
const builtins = codex ? (argv.includes("features.shell_tool=false") ? [] : ["shell"]) : val("--tools") === null || process.env.FAKE_IGNORE_TOOLS ? DEFAULT_TOOLS : val("--tools")!.split(",").filter(Boolean);
const settingsFile = join(dirname(process.argv[1]!), "managed-settings.json");
const managed = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, "utf8")) : { hooks: {} };

// Runs the managed hooks for one event. Exit 0 lets the call run and exit 2 blocks it. Any other failure, such as
// another exit code, a hook that cannot start or one that times out, lets the call run unless the hook sets
// "onFailure": "block". SubagentStart cannot block: the subagent starts whatever its hook answers.
function hooksAllow(event: string, input: Record<string, unknown>): boolean {
	for (const group of managed.hooks[event] ?? [])
		for (const h of group.hooks) {
			const r = spawnSync("sh", ["-c", h.command], { input: JSON.stringify({ hook_event_name: event, ...input }), env: process.env, encoding: "utf8", timeout: (h.timeout ?? 600) * 1000 });
			const failed = r.status !== 0 && r.status !== 2;
			if (event !== "SubagentStart" && (r.status === 2 || (failed && h.onFailure === "block"))) return false;
		}
	return true;
}

const office = mcpClient(configs.office!);
await office.ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "0" } });
const listed = ((await office.ask("tools/list", {})).result as { tools: { name: string }[] }).tools.map((t) => (codex ? t.name : `mcp__office__${t.name}`));
const plugins = argv.flatMap((a, i) => (argv[i - 1] === "--plugin-dir" ? [a] : [])).filter((p) => existsSync(join(p, ".claude-plugin", "plugin.json")));
const pluginNames = plugins.map((p) => JSON.parse(readFileSync(join(p, ".claude-plugin", "plugin.json"), "utf8")).name as string);
if (codex) emit({ type: "thread.started", thread_id: "fake" });
else emit({ type: "system", subtype: "init", model: val("--model"), cwd: process.cwd(), tools: [...builtins, ...listed], mcp_servers: [{ name: "office", status: "connected" }], plugins: plugins.map((path, i) => ({ name: pluginNames[i], path })) });

if (!codex && prompt.startsWith("/")) {
	const [ns, skill] = prompt.slice(1).split(/\s/)[0]!.split(":");
	const p = plugins[pluginNames.indexOf(ns!)];
	const file = p && skill ? join(p, "skills", skill, "SKILL.md") : null;
	if (!file || !existsSync(file)) emit({ type: "result", subtype: "error_during_execution", is_error: true, result: `Unknown skill: ${prompt.split(/\s/)[0]}` });
	else emit({ type: "user", parent_tool_use_id: `forked-command-${skill}`, message: { role: "user", content: [{ type: "text", text: readFileSync(file, "utf8") }] } });
}

let failed: string | null = null;
let cost: number | null = null;
// The bytes of each tool result, for FAKE_USAGE_MODEL below.
const results: number[] = [];
// Each tool step's answer, for the references above.
const answers: unknown[] = [];
// What each `sh` step printed.
const printed: string[] = [];
const at = (ref: Ref): unknown => {
	const v = "$sh" in ref ? printed[ref.$sh] : (ref.path ?? []).reduce<unknown>((v, k) => (v as Record<string | number, unknown> | null | undefined)?.[k], answers[ref.$answer]);
	return ref.match === undefined ? v : (String(v ?? "").match(new RegExp(ref.match))?.[0] ?? null);
};
const parsed = (text: string): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
};
const filled = (v: unknown): unknown =>
	Array.isArray(v) ? v.map(filled) : v !== null && typeof v === "object" ? ("$answer" in v || "$sh" in v ? at(v as Ref) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, filled(x)]))) : v;
let n = 0;
for (const s of steps) {
	const id = `toolu_${++n}`;
	if ("tool" in s) {
		const seen = s.when ? String(at(s.when)) : "";
		if (s.when && ((s.when.includes !== undefined && !seen.includes(s.when.includes)) || (s.when.excludes !== undefined && seen.includes(s.when.excludes)))) {
			answers.push(null);
			continue;
		}
		const name = codex ? s.tool : `mcp__office__${s.tool}`;
		const input = filled(s.input);
		emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name, input }] } });
		const r = await office.ask("tools/call", { name: s.tool, arguments: input });
		results.push(Buffer.byteLength(JSON.stringify(r.result ?? r.error), "utf8"));
		const text = (r.result as { content?: { text?: string }[] } | undefined)?.content?.[0]?.text;
		answers.push(text === undefined ? null : parsed(text));
		emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, content: r.result ?? r.error, is_error: !!r.error || (r.result as { isError?: boolean })?.isError === true }] } });
	} else if ("builtin" in s) {
		emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name: s.builtin, input: s.input }] } });
		const ran = builtins.includes(s.builtin) && hooksAllow("PreToolUse", { tool_name: s.builtin, tool_input: s.input });
		emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, content: ran ? `ran ${s.builtin}` : `denied ${s.builtin}`, is_error: !ran }] } });
	} else if ("subagent" in s) {
		emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name: "Agent", input: { prompt: s.subagent } }] } });
		const ran = builtins.includes("Agent") && hooksAllow("PreToolUse", { tool_name: "Agent", tool_input: { prompt: s.subagent } }) && hooksAllow("SubagentStart", { agent_type: "general-purpose" });
		if (ran) {
			emit({ type: "user", parent_tool_use_id: id, message: { content: [{ type: "text", text: s.subagent }] } });
			if (has("--forward-subagent-text")) emit({ type: "assistant", parent_tool_use_id: id, message: { content: [{ type: "thinking", thinking: `subagent thinking about ${s.subagent}` }, { type: "text", text: `subagent says: ${s.subagent}` }] } });
		}
		emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, content: ran ? "subagent done" : "denied Agent", is_error: !ran }] } });
	} else if ("rate_limit" in s) emit({ type: "rate_limit_event", rate_limit_info: s.rate_limit });
	else if ("retry_error" in s) emit({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 1, error_status: 403, error: s.retry_error });
	else if ("read_playbook" in s) {
		const p = plugins[0] ? join(plugins[0], s.read_playbook) : "";
		emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: p && existsSync(p) ? `read ${s.read_playbook}: ${readFileSync(p, "utf8").split("\n")[0]}` : `cannot read ${s.read_playbook}` }] } });
	} else if ("print" in s) emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: s.print }] } });
	else if ("lines" in s) for (let i = 0; i < s.lines; i++) emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "x".repeat(s.size) }] } });
	else if ("fail" in s) failed = "failed";
	else if ("api_error" in s) {
		failed = s.api_error;
		if (!codex) emit({ type: "assistant", parent_tool_use_id: null, error: s.api_error, message: { content: [{ type: "text", text: "API Error" }] } });
	} else if ("cost" in s) cost = s.cost;
	else if ("ls" in s) emit({ type: "fake", files: (readdirSync(".", { recursive: true, withFileTypes: true }) as { name: string; parentPath: string; isFile(): boolean }[]).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort() });
	else if ("cat" in s) emit({ type: "fake", file: s.cat, text: existsSync(s.cat) ? readFileSync(s.cat, "utf8") : null });
	else if ("sh" in s) {
		const out = spawnSync("sh", ["-c", `${s.sh} 2>&1`], { encoding: "utf8" }).stdout;
		printed.push(out);
		emit({ type: "fake", sh: s.sh, out });
	}
	else if ("env" in s) emit({ type: "fake", env: Object.keys(process.env).sort() });
}
office.close();
if (codex) emit(failed ? { type: "turn.failed", error: { message: failed } } : { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } });
else emit({ type: "result", subtype: failed ? "error_during_execution" : "success", is_error: failed !== null, num_turns: steps.length, ...(cost === null ? {} : { total_cost_usd: cost }), usage: process.env.FAKE_USAGE_MODEL ? modelled() : { input_tokens: 10, output_tokens: 5 } });

// FAKE_USAGE_MODEL=1 reports the usage model of scheduler/perf.ts: each turn sends the whole context again,
// the prompt and every tool result so far, at one token per three UTF-8 bytes, and writes 200 tokens. A session with
// n tool calls has n + 1 turns.
function modelled() {
	const tok = (bytes: number) => Math.ceil(bytes / 3);
	let input = 0;
	for (let k = 0; k <= results.length; k++) input += tok(Buffer.byteLength(prompt, "utf8")) + results.slice(0, k).reduce((n, b) => n + tok(b), 0);
	return { input_tokens: input, output_tokens: 200 * (results.length + 1) };
}

// The session file the real tools keep unless told not to.
const home = codex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
if (home && !has(codex ? "--ephemeral" : "--no-session-persistence")) {
	mkdirSync(join(home, codex ? "sessions" : "projects"), { recursive: true });
	writeFileSync(join(home, codex ? "sessions" : "projects", `${Date.now()}.jsonl`), stream.join("\n"));
}
process.exit(failed ? 1 : 0);
