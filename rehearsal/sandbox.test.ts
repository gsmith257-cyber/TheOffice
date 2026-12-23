// The night's sandbox host, mains/sandbox.ts, as its own process: the S1 fix's scripted session and QA's review of it run
// on it end to end, so a night never learns on day 10 that no developer or QA session starts.
//   node --test rehearsal/sandbox.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fakeGit, type Push } from "../packages/connectors/gitlab/fake-git.ts";
import { projectPath } from "../packages/connectors/gitlab/gitlab.ts";
import { loadTaskTypes } from "../packages/control/tasks/load.ts";
import { type BusinessId, newId } from "../packages/core/ids.ts";
import { type Schema, validate } from "../packages/core/tasks/schema.ts";
import { controlRelay } from "../packages/runner/main.ts";
import { parseRegistry } from "../packages/runner/registry.ts";
import { sandboxAt } from "../packages/runner/sandbox/client.ts";
import { HOST_KEY } from "../packages/runner/sandbox/host-fixture.ts";
import { sandboxFor } from "../packages/runner/sandbox/sandbox.ts";
import { scripted } from "./agents/scripts.ts";
import { fakePins } from "./agents/third-party.ts";
import { NIGHT_REGISTRY } from "./run.ts";

const REPO = new URL("..", import.meta.url).pathname;
const listen = async (s: http.Server) => (await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r())), `http://127.0.0.1:${(s.address() as AddressInfo).port}`);

test("the S1 fix's session starts on the night's sandbox, commits its fix with the test, pushes it as a merge request, and reports it; QA's session then sees that test fail without the fix, and approves the commit it read", async () => {
	const dir = mkdtempSync(join(tmpdir(), "night-sandbox-"));
	fakePins(join(dir, "third"));
	const business = newId("business") as BusinessId;
	const token = { project: projectPath(business), value: "glpat-a", expires_at: "2026-12-30" };
	const pushes: Push[] = [];
	const git = fakeGit(() => ({ "README.md": "a venture\n" }), async (p) => pushes.push(p));
	const asked: { tool: string; input: { record?: { kind: string }; kind?: string; request?: string; decision?: Record<string, unknown>; body?: Record<string, unknown> } }[] = [];
	const control = http.createServer(async (req, res) => {
		let raw = "";
		for await (const c of req) raw += c;
		asked.push(JSON.parse(raw));
		res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"result":{}}');
	});
	const env = { PATH: process.env.PATH, THIRD_PARTY_ROOT: join(dir, "third"), GITLAB_GIT_URL: `${await listen(git.server)}/` };
	const child = spawn(process.execPath, [new URL("mains/sandbox.ts", import.meta.url).pathname], { env, stdio: ["ignore", "pipe", "inherit"] });
	try {
		const ready = await new Promise<string>((resolve) => createInterface({ input: child.stdout }).once("line", resolve));
		const place = sandboxAt({ url: (JSON.parse(ready) as { url: string }).url, key: HOST_KEY, control: controlRelay(await listen(control)) });
		const ticket = newId("ticket");
		const session = async (skill: "developer" | "qa", task_type: string) => {
			const o = await place.open({
				...{ run: newId("agent_run"), key: "the run's key", tool: "claude-code", binding: parseRegistry(NIGHT_REGISTRY).bindings.find((b) => b.tool === "claude-code")! },
				...{ account: { home: join(dir, "account") }, ceiling_micros: null, skill, identity: "worker", maxTurns: 20, files: {}, sandboxed: true },
				prompt: scripted({ task_type, prompt: `## Task task_a\n\n${JSON.stringify({ ticket })}\n` }, Date.now()).prompt,
				sandbox: sandboxFor({ kind: skill, business, token }),
			});
			assert.ok(o.ok, JSON.stringify(o));
			const lines: string[] = [];
			assert.equal(await o.session.run(async (l) => void lines.push(l)), 0, lines.join("\n"));
			await o.session.close();
		};
		await session("developer", "developer.fix_s1_ticket");
		assert.deepEqual(asked.map((a) => a.input.record?.kind ?? a.input.kind ?? a.tool), ["query", "ticket.claim", "ticket.open_review", "ticket.fix"]);
		assert.deepEqual(pushes.map((p) => [p.project, p.branch, Object.keys(p.files).sort(), p.options[0]]), [[token.project, "fix/download-link", ["README.md", "package.json", "src/delivery.js", "src/server.js", "test/delivery.test.js"], "merge_request.create"]]);
		asked.length = 0;
		// The host starts afresh after a session.
		for (const end = Date.now() + 10_000; !(await place.ready()); await new Promise((r) => setTimeout(r, 50))) assert.ok(Date.now() < end, "the host never took a second session");
		await session("qa", "qa.review_fix");
		assert.deepEqual(asked.map((a) => a.input.kind ?? a.tool), ["query", "decide", "fix.reviewed"]);
		const [, decided, reported] = asked;
		assert.deepEqual([decided!.input.request, decided!.input.decision!.outcome, decided!.input.decision!.commit], [ticket, "approved", pushes[0]!.commit]);
		assert.deepEqual([reported!.input.body!.commit, reported!.input.body!.approved], [pushes[0]!.commit, true]);
		assert.deepEqual(validate(loadTaskTypes(undefined, join(REPO, "roles")).types.get("qa.review_fix")!.output.schema as Schema, reported!.input.body), []);
		assert.equal(pushes.length, 1, "QA pushes nothing");
	} finally {
		child.kill();
		control.close();
		await git.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
