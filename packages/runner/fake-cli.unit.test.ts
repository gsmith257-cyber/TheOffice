// The fake CLI's scripted steps, against a stand-in MCP server and without a database: a step can name what an earlier
// tool call answered, and a step with `when` runs only when that answer matches, as an agent reads a result before its
// next call.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const CLI = new URL("./fake-cli.ts", import.meta.url).pathname;

// The stand-in office server: read_message answers a message with SUBJECT and one charge; every other call answers a
// numbered request id and the arguments it got.
const SERVER = `
let k = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
	const m = JSON.parse(l);
	const out = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
	if (m.method === "initialize") return out({});
	if (m.method === "tools/list") return out({ tools: [{ name: "read_message" }, { name: "request_action" }, { name: "report" }] });
	const answer = m.params.name === "read_message"
		? { ok: true, result: { message: { lead: "msg-1", subject: process.env.SUBJECT }, customer: "cust_1", charges: [{ charge: "ch_1", amount_cents: 2900 }] } }
		: { ok: true, result: { request: "req_" + ++k, got: m.params.arguments } };
	out({ content: [{ type: "text", text: JSON.stringify(answer) }], isError: false });
});`;

const STEPS = [
	{ tool: "read_message", input: {} },
	{ tool: "request_action", input: { kind: "mail.send", to: { lead: { $answer: 0, path: ["result", "message", "lead"] } } } },
	{ tool: "request_action", input: { kind: "refund", charge: { $answer: 0, path: ["result", "charges", 0, "charge"] }, amount_cents: { $answer: 0, path: ["result", "charges", 0, "amount_cents"] } }, when: { $answer: 0, path: ["result", "message", "subject"], includes: "Refund" } },
	{ tool: "report", input: { requests: [{ $answer: 1, path: ["result", "request"] }, { $answer: 2, path: ["result", "request"] }] }, when: { $answer: 0, path: ["result", "message", "subject"], includes: "Refund" } },
	{ tool: "report", input: { requests: [{ $answer: 1, path: ["result", "request"] }] }, when: { $answer: 0, path: ["result", "message", "subject"], excludes: "Refund" } },
];

function session(subject: string): { calls: { name: string; input: Record<string, unknown> }[]; results: unknown[]; status: number | null } {
	const dir = mkdtempSync(join(tmpdir(), "fake-cli-"));
	try {
		const config = join(dir, "mcp.json");
		writeFileSync(config, JSON.stringify({ mcpServers: { office: { command: process.execPath, args: ["-e", SERVER], env: { SUBJECT: subject } } } }));
		const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "CLAUDE_CONFIG_DIR" && k !== "NODE_TEST_CONTEXT"));
		const r = spawnSync(process.execPath, [CLI, "-p", `answer the customer\nFAKE:${JSON.stringify(STEPS)}`, "--mcp-config", config], { encoding: "utf8", env, cwd: dir, timeout: 30_000 });
		const events = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
		const blocks = events.filter((e) => e.type === "assistant" || e.type === "user").flatMap((e) => e.message.content);
		return {
			calls: blocks.filter((b) => b.type === "tool_use").map((b) => ({ name: b.name, input: b.input })),
			results: blocks.filter((b) => b.type === "tool_result").map((b) => JSON.parse(b.content.content[0].text)),
			status: r.status,
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("E2: a scripted step's input takes an earlier answer, and a `when` step runs because the message asks for it", () => {
	const s = session("Refund please");
	assert.equal(s.status, 0);
	assert.deepEqual(
		s.calls.map((c) => c.name),
		["mcp__office__read_message", "mcp__office__request_action", "mcp__office__request_action", "mcp__office__report"],
	);
	assert.deepEqual(s.calls[1]!.input, { kind: "mail.send", to: { lead: "msg-1" } }, "the reply names the lead read_message answered");
	assert.deepEqual(s.calls[2]!.input, { kind: "refund", charge: "ch_1", amount_cents: 2900 }, "the refund names the listed charge");
	assert.deepEqual(s.calls[3]!.input, { requests: ["req_1", "req_2"] }, "the report names each request id the calls answered");
	assert.deepEqual((s.results[1] as { result: { got: unknown } }).result.got, s.calls[1]!.input, "the server got the filled input");
});

test("E2: a `when` step whose answer does not match makes no call, and one that excludes the text runs instead", () => {
	const s = session("A question about my order");
	assert.equal(s.status, 0);
	assert.deepEqual(
		s.calls.map((c) => c.name),
		["mcp__office__read_message", "mcp__office__request_action", "mcp__office__report"],
	);
	assert.deepEqual(s.calls[2]!.input, { requests: ["req_1"] }, "the report that excludes a refund names only the reply");
});
