// control's side of the company's MCP server: it serves each agent tool call and each sandbox hook, and commits the
// call's agent.tool_called event before it answers (docs/spec/17-audit-and-transcripts.md#what-the-trail-records, G-70).
// A call control cannot record gets no answer: the HTTP endpoint answers 503 and the MCP bridge passes on an error
// with no result. The payload holds digests of the input and the answer, never the values.
//
// A run's MCP bridge and hooks present the run id and the run's key; control checks the key's SHA-256 against the one
// the runner wrote into agent_run, and answers only an unfinished run, so a session cannot act as another run.
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type pg from "pg";
import { type ActionRequestId, type LegalEntityId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Authority } from "../authority/authority.ts";
import { type Answer, isTool, type ToolName } from "./tools.ts";

export type Run = { id: string; role: RoleId; task: TaskId; entity: LegalEntityId; sandbox: boolean; tools: readonly ToolName[] };
export type HookCall = { run: string; key: string; event: "PreToolUse" | "SubagentStart"; tool: string; input: unknown };
export class Unrecorded extends Error {}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const digest = (v: unknown) => sha256(JSON.stringify(v ?? null));
const refuse = (refused: string, message: string): Answer => ({ ok: false, refused, message });
const MAX_BODY = 100_000;

export function toolServer(cfg: { pool: pg.Pool; authority: Authority | null; now: () => Instant }) {
	// The run a key opens, or the reason it opens none.
	async function runOf(id: string, key: string): Promise<Run | string> {
		if (!/^run_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) return "unknown_run";
		const r = (await cfg.pool.query("select id, role, task, entity, sandbox, tools, finished_at, tool_key_sha256 from agent_run where id = $1", [id])).rows[0];
		if (!r?.tool_key_sha256 || !r.entity || !r.task) return "unknown_run";
		const want = Buffer.from(r.tool_key_sha256, "hex");
		if (typeof key !== "string" || !timingSafeEqual(Buffer.from(sha256(key), "hex"), want)) return "bad_key";
		if (r.finished_at) return "run_finished";
		return { id: r.id, role: r.role, task: r.task, entity: r.entity, sandbox: r.sandbox, tools: r.tools };
	}

	async function record(run: Run, p: { tool: string; via: "mcp" | "hook"; input: unknown; result: unknown; allowed: boolean; reason?: string }): Promise<void> {
		const payload = { run: run.id, tool: p.tool, via: p.via, input_sha256: digest(p.input), result_sha256: p.via === "hook" ? null : digest(p.result), allowed: p.allowed, ...(p.reason ? { reason: p.reason } : {}) };
		try {
			await cfg.pool.query(
				`select append_event($1, 'agent.tool_called', $2, (select business from task where id = $3),
					(select id from policy_version where entity = $2 order by version desc limit 1), $4, $5, $3)`,
				[newId("event"), run.entity, run.task, payload, run.role],
			);
		} catch (e) {
			throw new Unrecorded(`agent.tool_called did not commit: ${(e as Error).message}`);
		}
	}

	async function serve(run: Run, tool: ToolName, input: Record<string, unknown>): Promise<Answer> {
		const at = cfg.now();
		switch (tool) {
			case "query": {
				if (input.view !== "task") return refuse("unknown_view", "views: task");
				const t = (await cfg.pool.query("select t.id, t.state, t.deadline, tt.name as task_type, t.business, b.name as business_name, b.state as business_state from task t join task_type tt on tt.id = t.task_type left join business b on b.id = t.business where t.id = $1", [run.task])).rows[0];
				const reports = (await cfg.pool.query("select kind, body_sha256, recorded_at from task_report where task = $1 order by recorded_at, run, n", [run.task])).rows;
				return { ok: true, result: { task: t, reports } };
			}
			case "report": {
				if (typeof input.kind !== "string" || !/^[a-z_]+(\.[a-z_]+)*$/.test(input.kind)) return refuse("bad_input", "kind is a dotted lower-case name");
				if (typeof input.body !== "object" || input.body === null || Array.isArray(input.body)) return refuse("bad_input", "body is an object");
				const body = JSON.stringify(input.body);
				if (body.length > MAX_BODY) return refuse("bad_input", `body is over ${MAX_BODY} characters`);
				const r = await cfg.pool.query(
					`insert into task_report (run, n, task, kind, body, body_sha256)
					select $1, coalesce(max(n), 0) + 1, $2, $3, $4, $5 from task_report where run = $1 returning n`,
					[run.id, run.task, input.kind, body, sha256(body)],
				);
				return { ok: true, result: { task: run.task, report: r.rows[0].n, body_sha256: sha256(body) } };
			}
			case "request_action": {
				if (!cfg.authority) return refuse("unavailable", "control serves no action requests here");
				let draft = input.draft as Record<string, unknown> | undefined;
				if (typeof draft !== "object" || draft === null || Array.isArray(draft)) return refuse("bad_input", "draft is an object");
				if (draft.kind === "mail.send") {
					// The drafted body goes into PR-11's mail_body store, keyed by its SHA-256, and the request names the hash,
					// so the approval covers exactly this body and the adapter sends exactly it.
					if (typeof input.body !== "string" || !input.body || input.body.length > MAX_BODY) return refuse("bad_input", "a mail.send carries its drafted body");
					const hash = sha256(input.body);
					if (draft.body_sha256 !== undefined && draft.body_sha256 !== hash) return refuse("body_mismatch", "the draft names another body's hash");
					await cfg.pool.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, $3) on conflict (sha256) do nothing", [hash, input.body, at]);
					draft = { ...draft, body_sha256: hash };
				} else if (input.body !== undefined) return refuse("bad_input", "only a mail.send carries a body");
				const r = await cfg.authority.submit({ requester: run.role, task: run.task, draft, at });
				return r.ok ? { ok: true, result: r.value } : refuse(r.reason, `control refused the request: ${r.reason}`);
			}
			case "decide": {
				if (!cfg.authority) return refuse("unavailable", "control serves no decisions here");
				const r = await cfg.authority.decide({ request: input.request as ActionRequestId, approver: run.role, outcome: input.decision as never, at });
				return r.ok ? { ok: true, result: r.value } : refuse(r.reason, `control refused the decision: ${r.reason}`);
			}
			// Their records come with later build plan entries: tasks and other submits with PR-12a, consults with PR-12c,
			// claims with PR-13, the improvement backlog with PR-15a.
			case "submit":
			case "consult":
			case "propose_claim":
			case "propose_improvement":
				return refuse("not_built", `${tool} has no record behind it yet`);
		}
	}

	async function call(c: { run: string; key: string; tool: string; input: unknown }): Promise<Answer> {
		const run = await runOf(c.run, c.key);
		if (typeof run === "string") {
			if (run === "unknown_run") return refuse(run, "no such run");
			const r = (await cfg.pool.query("select id, role, task, entity, sandbox, tools from agent_run where id = $1", [c.run])).rows[0];
			const answer = refuse(run, "this key opens no live run");
			await record(r, { tool: String(c.tool).slice(0, 64), via: "mcp", input: c.input, result: answer, allowed: false, reason: run });
			return answer;
		}
		let answer: Answer;
		if (!isTool(c.tool)) answer = refuse("unknown_tool", `${String(c.tool).slice(0, 64)} is not an agent tool`);
		else if (!run.tools.includes(c.tool)) answer = refuse("not_granted", `this run's task type does not grant ${c.tool}`);
		else if (typeof c.input !== "object" || c.input === null || Array.isArray(c.input)) answer = refuse("bad_input", "the input is an object");
		else answer = await serve(run, c.tool, c.input as Record<string, unknown>);
		const allowed = answer.ok || !["unknown_tool", "not_granted", "bad_input", "not_built", "unknown_view", "unavailable", "body_mismatch"].includes(answer.refused);
		await record(run, { tool: isTool(c.tool) ? c.tool : String(c.tool).slice(0, 64), via: "mcp", input: c.input, result: answer, allowed, ...(allowed ? {} : { reason: (answer as { refused: string }).refused }) });
		return answer;
	}

	// A managed PreToolUse or SubagentStart hook in a sandbox: the row commits, or the call is denied.
	async function hook(h: HookCall): Promise<{ allowed: boolean; reason?: string }> {
		const run = await runOf(h.run, h.key);
		if (typeof run === "string") return { allowed: false, reason: run };
		const tool = String(h.tool || h.event).slice(0, 64);
		const allowed = run.sandbox;
		await record(run, { tool, via: "hook", input: { event: h.event, input: h.input }, result: null, allowed, ...(allowed ? {} : { reason: "not_sandboxed" }) });
		return allowed ? { allowed } : { allowed, reason: "not_sandboxed" };
	}

	function listen(port: number, host = "127.0.0.1"): Promise<http.Server> {
		const server = http.createServer((req, res) => {
			const chunks: Buffer[] = [];
			let size = 0;
			req.on("data", (b: Buffer) => {
				size += b.length;
				if (size <= 4 * MAX_BODY) chunks.push(b);
			});
			req.on("end", async () => {
				const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
				try {
					if (req.method !== "POST" || size > 4 * MAX_BODY) return send(400, { error: "bad request" });
					const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
					if (req.url === "/tool") return send(200, await call(body));
					if (req.url === "/hook") {
						const r = await hook(body);
						return send(r.allowed ? 200 : 403, r);
					}
					send(404, { error: "not found" });
				} catch (e) {
					send(e instanceof Unrecorded ? 503 : 500, { error: e instanceof Unrecorded ? "unrecorded" : "failed" });
				}
			});
		});
		return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
	}

	return { call, hook, listen };
}
