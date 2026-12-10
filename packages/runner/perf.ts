// Build plan PR-12's Perf item: the gateway's overhead per tool call, excluding the provider. With no model in the
// loop, a call's time is all overhead: the session's MCP bridge (stdio), its HTTP call to control, control's one
// transaction for the call (agent.tool_called, the call's effect, agent.tool_answered), and the answer back. It also
// times the parts: control's HTTP endpoint without the bridge, for a read (query) and a write (report), the call's
// transaction with no effect, and one agent.tool_called commit alone, so the number can be explained.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/runner/perf.ts [calls]
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { newId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { toolServer } from "../control/tools/server.ts";
import { scratch } from "../control/treasury/fixture.ts";

const N = Number(process.argv[2] ?? 500);
const s = await scratch("runner_perf");
const [entity, business, role, tty, task, run] = [newId("legal_entity"), newId("business"), newId("role"), newId("task_type"), newId("task"), newId("agent_run")];
const key = randomBytes(32).toString("hex");
await s.admin.query("insert into entity values ($1, 'Perf LLC')", [entity]);
await s.admin.query("insert into policy_version values ($1, $2, 1, '{}', 'fixture')", [newId("policy_version"), entity]);
await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Perf')", [business, entity]);
await s.admin.query("insert into role values ($1, $2, 'gm')", [role, business]);
await s.admin.query("insert into task_type values ($1, 'perf', 'L1')", [tty]);
await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, role]);
await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, tools) values ($1, $2, $3, $4, $5, $6)", [run, task, role, entity, createHash("sha256").update(key).digest("hex"), ["query", "report"]]);
const server = await toolServer({ pool: s.control, authority: null, now: () => new Date().toISOString() as Instant }).listen(0);
const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const ms = (t: bigint) => Number(t) / 1e6;
const stats = (xs: number[]) => {
	const a = [...xs].sort((x, y) => x - y);
	const q = (p: number) => a[Math.min(a.length - 1, Math.floor(p * a.length))]!.toFixed(2);
	return `p50 ${q(0.5)} ms, p95 ${q(0.95)} ms, p99 ${q(0.99)} ms, max ${a.at(-1)!.toFixed(2)} ms over ${a.length} calls`;
};
const input = { view: "task" };

// The whole path, as a session sees it: one tools/call to the bridge and its answer.
const bridge = spawn(process.execPath, [new URL("../control/tools/mcp.ts", import.meta.url).pathname], { env: { OFFICE_CONTROL_URL: url, OFFICE_RUN: run, OFFICE_RUN_KEY: key, PATH: process.env.PATH ?? "" }, stdio: ["pipe", "pipe", "inherit"] });
const answers = createInterface({ input: bridge.stdout });
const waiting = new Map<number, () => void>();
answers.on("line", (l) => waiting.get(JSON.parse(l).id)?.());
const ask = (id: number, method: string, params: unknown) =>
	new Promise<void>((resolve) => {
		waiting.set(id, resolve);
		bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
	});
await ask(0, "initialize", {});
const whole: number[] = [];
for (let i = 1; i <= N + 20; i++) {
	const t = process.hrtime.bigint();
	await ask(i, "tools/call", { name: "query", arguments: input });
	if (i > 20) whole.push(ms(process.hrtime.bigint() - t));
}
bridge.kill();

// control's endpoint alone.
const http: number[] = [];
for (let i = 0; i < N; i++) {
	const t = process.hrtime.bigint();
	await (await fetch(`${url}/tool`, { method: "POST", body: JSON.stringify({ run, key, tool: "query", input }) })).json();
	http.push(ms(process.hrtime.bigint() - t));
}

// A write through the endpoint: the report row in the call's transaction.
const write: number[] = [];
for (let i = 0; i < N; i++) {
	const t = process.hrtime.bigint();
	await (await fetch(`${url}/tool`, { method: "POST", body: JSON.stringify({ run, key, tool: "report", input: { kind: "perf.report", body: { i } } }) })).json();
	write.push(ms(process.hrtime.bigint() - t));
}

// The call's transaction with no effect: both records on one connection, then the commit.
const append = (c: { query(text: string, values: unknown[]): Promise<unknown> }, type: string, payload: object) =>
	c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3), $5, $6, $7)", [newId("event"), type, entity, business, payload, role, task]);
const transaction: number[] = [];
const client = await s.control.connect();
for (let i = 0; i < N; i++) {
	const t = process.hrtime.bigint();
	await client.query("begin");
	await append(client, "agent.tool_called", { run, tool: "query" });
	await append(client, "agent.tool_answered", { run });
	await client.query("commit");
	transaction.push(ms(process.hrtime.bigint() - t));
}
client.release();

// One agent.tool_called commit alone.
const commit: number[] = [];
for (let i = 0; i < N; i++) {
	const t = process.hrtime.bigint();
	await append(s.control, "agent.tool_called", { run, tool: "query" });
	commit.push(ms(process.hrtime.bigint() - t));
}

console.log(`tool call through the MCP bridge: ${stats(whole)}`);
console.log(`control's /tool endpoint alone:  ${stats(http)}`);
console.log(`a report through the endpoint:   ${stats(write)}`);
console.log(`the call's transaction alone:    ${stats(transaction)}`);
console.log(`agent.tool_called commit alone:  ${stats(commit)}`);
server.close();
await s.drop();
