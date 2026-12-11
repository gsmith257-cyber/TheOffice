// The company's MCP server as a session starts it: a stdio JSON-RPC bridge that lists the agent tools and forwards each
// call to control (server.ts). It holds no state and no credential beyond its own run's key, which the runner passes in
// its environment. A call control could not record comes back as a JSON-RPC error with no result.
//   OFFICE_CONTROL_URL=http://127.0.0.1:PORT OFFICE_RUN=run_... OFFICE_RUN_KEY=... node mcp.ts
import { createInterface } from "node:readline";
import { TOOL_NAMES, TOOLS } from "./tools.ts";

const { OFFICE_CONTROL_URL: url, OFFICE_RUN: run, OFFICE_RUN_KEY: key } = process.env;
const reply = (id: unknown, body: { result: unknown } | { error: { code: number; message: string } }): void => {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
};

async function handle(m: { id?: unknown; method?: string; params?: Record<string, unknown> }): Promise<void> {
	if (m.id === undefined) return; // a notification
	switch (m.method) {
		case "initialize":
			return reply(m.id, { result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "office", version: "1" } } });
		case "ping":
			return reply(m.id, { result: {} });
		case "tools/list":
			return reply(m.id, { result: { tools: TOOL_NAMES.map((name) => ({ name, ...TOOLS[name] })) } });
		case "tools/call": {
			const res = await fetch(`${url}/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ run, key, tool: m.params?.name, input: m.params?.arguments ?? {} }) }).catch(() => null);
			if (!res || res.status !== 200) return reply(m.id, { error: { code: -32000, message: "unrecorded: control could not record this call, so it has no answer" } });
			const answer = (await res.json()) as { ok: boolean };
			return reply(m.id, { result: { content: [{ type: "text", text: JSON.stringify(answer) }], isError: !answer.ok } });
		}
		default:
			return reply(m.id, { error: { code: -32601, message: `no method ${m.method}` } });
	}
}

if (!url || !run || !key) {
	process.stderr.write("mcp.ts needs OFFICE_CONTROL_URL, OFFICE_RUN and OFFICE_RUN_KEY\n");
	process.exit(1);
}
createInterface({ input: process.stdin }).on("line", (line) => {
	let m: unknown;
	try {
		m = JSON.parse(line);
	} catch {
		return reply(null, { error: { code: -32700, message: "parse error" } });
	}
	void handle(m as never);
});
