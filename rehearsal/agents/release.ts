// The pilot's release acts (build plan PR-17; docs/spec/16-objectives-and-delivery.md#releases), as the roles that own
// them act them out in packages/runner/fake-cli.ts: QA signs its release check of the preview revision with `decide`,
// the developer requests the `deploy.release` with `request_action`, and the GM approves it with `decide`. Each session
// runs the fake CLI with the run's MCP bridge (packages/control/tools/mcp.ts), so every call goes through control's
// /tool as a session's would. No registered task type grants these tools yet (the night's owner question
// deploy-path/release-tasks), so the night seeds each run and starts its session itself, as the runner would.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

type Step = { tool: string; input: Record<string, unknown> };
export type Answer = { ok: boolean; result?: Record<string, unknown>; refused?: string; message?: string };

export const RELEASE_ACTS = {
	// roles/qa: "A release check, signed with `decide`: pass or fail for one release candidate".
	qa: (x: { revision: string; commit: string }): Step[] => [{ tool: "decide", input: { revision: x.revision, commit: x.commit, decision: "pass", findings: [] } }],
	// roles/developer: "A release is the action kind `deploy.release`. The GM approves it, the executor deploys it".
	developer: (x: { draft: Record<string, unknown> }): Step[] => [{ tool: "request_action", input: { draft: x.draft } }],
	// spec 16: "The GM approves it within the venture."
	gm: (x: { request: string; expires_at: string }): Step[] => [{ tool: "decide", input: { request: x.request, decision: { outcome: "approved", expires_at: x.expires_at } } }],
} as const;

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(REPO, "packages/runner/fake-cli.ts");
const MCP = join(REPO, "packages/control/tools/mcp.ts");

// One session of the fake CLI for a run, on control's /tool. Returns control's answer to each tool call, in order.
export async function session(o: { control: string; run: string; key: string; steps: readonly Step[] }): Promise<Answer[]> {
	const dir = mkdtempSync(join(tmpdir(), "release-act-"));
	const config = join(dir, "mcp.json");
	writeFileSync(config, JSON.stringify({ mcpServers: { office: { command: process.execPath, args: [MCP], env: { OFFICE_CONTROL_URL: o.control, OFFICE_RUN: o.run, OFFICE_RUN_KEY: o.key } } } }));
	const child = spawn(process.execPath, [CLI, "-p", `Release act\nFAKE:${JSON.stringify(o.steps)}`, "--mcp-config", config, "--tools", "", "--no-session-persistence"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "" } });
	let out = "";
	let err = "";
	child.stdout.on("data", (d) => (out += String(d)));
	child.stderr.on("data", (d) => (err += String(d)));
	const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
	if (code !== 0) throw new Error(`the fake CLI exited ${code}: ${err.slice(0, 500)}`);
	return out
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as { type: string; message?: { content?: { type: string; content?: { content?: { text: string }[] } }[] } })
		.flatMap((e) => (e.type === "user" ? (e.message?.content ?? []) : []))
		.filter((c) => c.type === "tool_result")
		.map((c) => JSON.parse(c.content?.content?.[0]?.text ?? "{}") as Answer);
}
