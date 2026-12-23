// The sandbox host and the runner's side of it (docs/spec/16-objectives-and-delivery.md#development): a sandboxed session
// runs in a process that holds no login of the office's, works in a clone of its venture's repository with that project's
// token, reaches control only through the runner, and leaves nothing for the next one. The CLI is the fake one and git is
// the real one, against the fake GitLab's git side.
//   node --test packages/runner/sandbox/host.unit.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fakeGit, type Push } from "../../connectors/gitlab/fake-git.ts";
import { HOST, projectPath } from "../../connectors/gitlab/gitlab.ts";
import { type BusinessId, newId } from "../../core/ids.ts";
import { parseRegistry } from "../registry.ts";
import type { LocalPlace, SessionSpec } from "../session.ts";
import { sandboxAt } from "./client.ts";
import { HOST_KEY, hostFixture } from "./host-fixture.ts";
import { sandboxFor } from "./sandbox.ts";

const here = new URL(".", import.meta.url).pathname;
const repo = join(here, "../../..");
const [a, b] = [newId("business") as BusinessId, newId("business") as BusinessId];
const TOKEN = "glpat-venture-a";
const binding = parseRegistry({
	api_key_route: { enabled: false },
	bindings: [{ tier: "strong", tool: "claude-code", model: "fake-strong", agent_model: "fake-agent", effort: "high", prices: { input_per_mtok_cents: 0, output_per_mtok_cents: 0, checked_on: "2026-12-07" }, context_tokens: 1, data_classes: ["public"] }],
}).bindings[0]!;

let tmp: string;
const pushes: Push[] = [];
let git: ReturnType<typeof fakeGit>;
let control: http.Server;
let place: Omit<LocalPlace, "mcp">;
// A library item control answers with, and its files.
const ITEM = newId("library_item");
let shelf: Record<string, string | null> = {};
// What reached control: each path with its body.
const asked: [string, Record<string, unknown>][] = [];
const urlOf = (s: http.Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

before(async () => {
	tmp = mkdtempSync(join(tmpdir(), "sandbox-host-"));
	mkdirSync(join(tmp, "bin"));
	cpSync(join(here, "../fake-cli.ts"), join(tmp, "bin", "fake-cli.ts"));
	writeFileSync(join(tmp, "bin", "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(tmp, "bin", "fake-cli.ts")}" "$@"\n`);
	chmodSync(join(tmp, "bin", "claude"), 0o755);
	const { managedSettings } = await import("../sandbox.ts");
	writeFileSync(join(tmp, "bin", "managed-settings.json"), JSON.stringify(managedSettings(`"${process.execPath}" "${join(repo, "packages/control/tools/hook.ts")}"`)));
	for (const t of JSON.parse(readFileSync(join(repo, "roles/third-party.json"), "utf8")).skills as { name: string; commit: string; path: string }[]) {
		const dir = join(tmp, "third", t.name, t.commit, t.path);
		mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
		writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: t.name }));
		writeFileSync(join(dir, "SKILL.md"), `---\nname: ${t.name}\n---\n`);
		mkdirSync(join(dir, "skills", "poteto-mode"), { recursive: true });
		writeFileSync(join(dir, "skills", "poteto-mode", "SKILL.md"), "---\nname: poteto-mode\n---\n");
	}
	git = fakeGit((token, project) => {
		if (token !== TOKEN || project !== projectPath(a)) throw new Error("404");
		return { "README.md": "venture a\n", "src/receipt.ts": "export const lines = [];\n" };
	}, async (p) => void pushes.push(p));
	await new Promise<void>((r) => git.server.listen(0, "127.0.0.1", () => r()));
	control = http.createServer(async (req, res) => {
		let raw = "";
		for await (const c of req) raw += c;
		const body = JSON.parse(raw) as Record<string, unknown>;
		asked.push([req.url!, body]);
		const input = (body.input ?? {}) as Record<string, unknown>;
		const item = input.view === "library" ? (input.item === ITEM ? { ok: true, result: { slug: "site-starter", files: shelf } } : { ok: false, refused: "unknown_item", message: "no such item" }) : null;
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(req.url === "/hook" ? { allowed: true } : (item ?? { ok: true, value: { heard: body.tool } })));
	});
	await new Promise<void>((r) => control.listen(0, "127.0.0.1", () => r()));
	place = { rolesDir: join(repo, "roles"), thirdPartyRoot: join(tmp, "third"), scratch: join(tmp, "work"), bins: { "claude-code": join(tmp, "bin", "claude"), codex: "codex" }, host: { PATH: process.env.PATH }, gitlabUrl: `${urlOf(git.server)}/` };
});
after(async () => {
	control.close();
	await git.close();
	rmSync(tmp, { recursive: true, force: true });
});

const spec = (steps: unknown[], o: Partial<SessionSpec> = {}): SessionSpec => ({
	run: newId("agent_run"),
	key: "the run's key",
	tool: "claude-code",
	binding,
	account: { home: join(tmp, "account") },
	ceiling_micros: null,
	skill: "developer",
	identity: "worker",
	prompt: `Fix it. FAKE:${JSON.stringify(steps)}`,
	maxTurns: 5,
	files: {},
	sandboxed: true,
	sandbox: sandboxFor({ kind: "developer", business: a, token: { project: projectPath(a), value: TOKEN, expires_at: "2026-12-30" } }),
	...o,
});
const hosted = (o: Partial<Parameters<typeof hostFixture>[0]> = {}) => hostFixture({ place, control: urlOf(control), ...o });
// Runs one session to its end and answers its exit code and the lines the runner got.
async function runs(h: Awaited<ReturnType<typeof hosted>>, s: SessionSpec) {
	const o = await h.place.open(s);
	assert.ok(o.ok, JSON.stringify(o));
	const lines: Record<string, unknown>[] = [];
	const code = await o.session.run(async (l) => void lines.push(JSON.parse(l)));
	await o.session.close();
	return { code, lines, text: JSON.stringify(lines) };
}
const until = async (what: string, is: () => boolean | Promise<boolean>) => {
	for (const end = Date.now() + 10_000; !(await is()); await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, what);
};

test("a developer's session works in a clone of its venture's repository, pushes to it with the project's token, and cannot reach another venture's", async () => {
	const h = await hosted();
	const other = `https://${HOST}/${projectPath(b)}.git`;
	const { code, text } = await runs(h, spec([
		{ sh: "cat repo/README.md && git -C repo rev-parse --abbrev-ref HEAD" },
		{ sh: "cd repo && git checkout -qb fix && echo fixed > README.md && git commit -qam 'fix: receipt' && git push -q -u origin HEAD -o merge_request.create -o merge_request.title=\"A fixed receipt\" && echo pushed; git push origin HEAD:main 2>&1 | grep -o 'not allowed to push code to protected branches'" },
		{ sh: `git clone -q ${other} other || echo refused` },
		{ sh: "grep -c glpat .gitconfig repo/.git/config; echo home=$HOME; pwd" },
		{ env: true },
	]));
	assert.equal(code, 0);
	assert.match(text, /venture a\\nmain/);
	assert.ok(text.includes("pushed") && text.includes("refused"), text);
	const at = (...x: string[]) => execFileSync("git", ["--git-dir", join(git.root, `${projectPath(a)}.git`), ...x], { encoding: "utf8" }).trim();
	assert.equal(at("show", "fix:README.md"), "fixed");
	assert.deepEqual(pushes.map(({ token, ...p }) => (assert.equal(token, TOKEN), p)), [{ project: projectPath(a), branch: "fix", commit: at("rev-parse", "fix"), files: { "README.md": "fixed\n", "src/receipt.ts": "export const lines = [];\n" }, options: ["merge_request.create", "merge_request.title=A fixed receipt"] }]);
	assert.match(text, /not allowed to push code to protected branches/, "only a merge writes the default branch");
	assert.equal(at("show", "main:README.md"), "venture a");
	assert.equal(at("log", "-1", "--format=%an <%ae>", "fix"), `developer <developer@${HOST}>`);
	// The token stands in the session's environment and in no file, and its home is the folder that goes with it.
	assert.match(text, /\.gitconfig:0\\nrepo\/\.git\/config:0\\nhome=(\S+?)\\n\1\\n/);
	assert.ok(text.includes("GITLAB_TOKEN") && !text.includes(TOKEN));
	assert.deepEqual(readdirSync(join(tmp, "work")), [], "nothing is left");
	await h.kill();
});

test("a session writes a library item's files beside its repository with one command, asked of control on the run's key, and a refusal or a path that leaves the folder writes nothing", async () => {
	const h = await hosted();
	asked.length = 0;
	shelf = { "index.html": "<h1>Hi</h1>\n", "src/app.css": "p {}\n", "logo.png": null };
	const s = spec([{ sh: `node "$OFFICE_LIBRARY" ${ITEM} 1.2.0 && cat library/site-starter@v1.2.0/src/app.css && find library repo -newer .gitconfig -type f -not -path '*/.git/*' | sort` }, { sh: `node "$OFFICE_LIBRARY" ${newId("library_item")} 1.0.0 mine 2>&1 || ls` }]);
	const { text } = await runs(h, s);
	assert.match(text, /not written, no text: logo\.png/);
	assert.match(text, /p \{\}\\n.*library\/site-starter@v1\.2\.0\/index\.html\\nlibrary\/site-starter@v1\.2\.0\/src\/app\.css/);
	assert.match(text, /library: unknown_item: no such item\\n(?!.*mine)/);
	const [first] = asked.filter(([p]) => p === "/tool");
	assert.deepEqual(first![1], { run: s.run, key: "the run's key", tool: "query", input: { view: "library", item: ITEM, version: "1.2.0", file: "*" } });
	shelf = { "../../escape.txt": "x" };
	const out = await runs(h, spec([{ sh: `node "$OFFICE_LIBRARY" ${ITEM} 1.0.0 2>&1; find . -name escape.txt` }]));
	assert.match(out.text, /escape\.txt leaves the folder\\n"/);
	await h.kill();
});

test("a session's tool calls and hooks reach control through the runner alone, on the run's own key", async () => {
	const h = await hosted();
	asked.length = 0;
	const s = spec([{ tool: "query", input: { view: "task" } }, { builtin: "Bash", input: { command: "id" } }]);
	const { text } = await runs(h, s);
	assert.ok(text.includes("heard") && text.includes("ran Bash"), text);
	assert.deepEqual(asked.map(([p]) => p), ["/tool", "/hook"]);
	for (const [, body] of asked) assert.deepEqual([body.run, body.key], [s.run, s.key]);
	// The session was told of the host and of nothing else: no address of control is in its files or environment.
	assert.ok(!text.includes(urlOf(control)));
	await h.kill();
});

test("a host serves one session, then starts afresh; one it opened and never started leaves it free", async () => {
	const h = await hosted();
	const first = await h.place.open(spec([{ sh: "sleep 0.3" }]));
	assert.ok(first.ok);
	assert.equal(await h.place.ready(), false);
	const second = await h.place.open(spec([]));
	assert.deepEqual([second.ok, !second.ok && second.reason], [false, "sandbox_busy"]);
	await first.session.close();
	await until("the host is free again", h.place.ready);
	assert.equal(h.ends(), 0, "nothing ran, so nothing restarted");
	assert.equal((await runs(h, spec([{ print: "x" }]))).code, 0);
	await until("the host started again", async () => h.ends() === 1 && (await h.place.ready()));
	assert.equal((await runs(h, spec([{ print: "y" }]))).code, 0);
	await h.kill();
});

test("a repository that is not there and a skill the identity may not run are refused before anything starts, and the host stays free", async () => {
	const h = await hosted();
	const why = async (o: Partial<SessionSpec>) => {
		const r = await h.place.open(spec([], o));
		return r.ok ? null : r.reason;
	};
	assert.equal(await why({ sandbox: sandboxFor({ kind: "developer", business: b, token: { project: projectPath(b), value: TOKEN, expires_at: "2026-12-30" } }) }), "no_repository");
	assert.equal(await why({ identity: "ceo" }), "not_runs_as");
	assert.equal(await h.place.ready(), true);
	assert.deepEqual(readdirSync(join(tmp, "work")), []);
	await h.kill();
});

test("a caller without the host's key is refused, and the session's own paths take no call while no session runs", async () => {
	const h = await hosted();
	for (const path of ["/ready", "/events?from=0"]) assert.equal((await fetch(`${h.url}${path}`)).status, 401, path);
	for (const path of ["/open", "/start", "/answer", "/stop", "/close"]) assert.equal((await fetch(`${h.url}${path}`, { method: "POST", body: "{}" })).status, 401, path);
	assert.equal((await fetch(`${h.url}/tool`, { method: "POST", body: "{}" })).status, 503);
	assert.equal(await sandboxAt({ url: h.url, key: "another key", control: async () => ({ status: 200, body: "" }) }).ready(), false);
	assert.equal(await sandboxAt({ url: h.url, key: HOST_KEY, control: async () => ({ status: 200, body: "" }) }).ready(), true);
	await h.kill();
});

test("a line lost on the way is read again, and each arrives once and in order", async () => {
	let n = 0;
	const h = await hosted({
		// Every third read of the events answers after the host sent it, but never arrives.
		fetch: async (u, i) => {
			const r = await fetch(u, i);
			if (String(u).includes("/events") && ++n % 3 === 1) throw new Error("connection reset");
			return r;
		},
	});
	const { code, lines } = await runs(h, spec([...Array(6)].map((_, i) => ({ sh: `sleep 0.05; echo line-${i}` }))));
	assert.equal(code, 0);
	assert.deepEqual(lines.flatMap((l) => (typeof l.sh === "string" ? [l.out] : [])), [...Array(6)].map((_, i) => `line-${i}\n`));
	await h.kill();
});

test("a session that is stopped ends, and so does one whose host is lost or whose runner went silent", async () => {
	const long = () => spec([{ sh: "sleep 30" }]);
	const h = await hosted({ lostMs: 200 });
	const stopped = await h.place.open(long());
	assert.ok(stopped.ok);
	const ended = stopped.session.run(async () => stopped.session.stop());
	assert.notEqual(await ended, 0);
	await stopped.session.close();
	await until("the host started again", h.place.ready);
	const lost = await h.place.open(long());
	assert.ok(lost.ok);
	const dead = lost.session.run(async () => void h.kill());
	assert.equal(await dead, null, "a lost session has no exit code");

	const q = await hosted({ quietMs: 300 });
	const silent = long();
	assert.ok((await q.place.open(silent)).ok);
	const auth = { authorization: `Bearer ${HOST_KEY}` };
	assert.equal((await fetch(`${q.url}/start`, { method: "POST", headers: auth })).status, 200);
	await until("the silent runner's session ended", () => q.ends() === 1);
	assert.equal(existsSync(join(tmp, "work", silent.run)), false);
	await q.kill();
});
