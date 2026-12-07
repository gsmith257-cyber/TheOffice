// The managed PreToolUse and SubagentStart hook of a sandboxed session. Claude Code runs it before each built-in tool
// call, inside subagents too, the Agent call that starts a subagent among them, and waits for it. It exits 0 only after
// control commits the call's agent.tool_called row; any other answer, or none, exits 2, which blocks the call. A hook
// that cannot run at all blocks too, because the PreToolUse handler sets "onFailure": "block". At SubagentStart the
// hook only records: that event cannot block (code.claude.com/docs/en/hooks.md, read 7 December 2026). The runner
// installs it as managed settings (packages/runner/sandbox.ts).
import { readFileSync } from "node:fs";

const { OFFICE_CONTROL_URL: url, OFFICE_RUN: run, OFFICE_RUN_KEY: key } = process.env;
const deny = (why: string) => {
	process.stderr.write(`denied: ${why}\n`);
	process.exit(2);
};

try {
	const h = JSON.parse(readFileSync(0, "utf8")) as { hook_event_name?: string; tool_name?: string; tool_input?: unknown; agent_type?: string };
	if (!url || !run || !key) deny("the hook has no run");
	const res = await fetch(`${url}/hook`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ run, key, event: h.hook_event_name, tool: h.tool_name ?? h.agent_type ?? h.hook_event_name, input: h.tool_input ?? null }),
		signal: AbortSignal.timeout(10_000),
	});
	if (res.status !== 200) deny(`control did not record the call (${res.status})`);
	process.exit(0);
} catch (e) {
	deny(`control did not record the call: ${(e as Error).message}`);
}
