// The sandbox host: the process a developer, designer or QA session runs under, in a container of its own
// (docs/spec/07-security.md#trust-boundaries). Such a session has a shell and reads customers' words, so it never runs
// beside the runner's database login or internal key. The host holds neither, and no managed identity its code can use:
// only its own key, which the runner calls it with, and for one session that session's repository token and plan account.
// The session runs as the host's user, so it can read all of these. The host's key opens nothing but this host.
//
// It serves one session and then ends, and the platform starts it again with a fresh file system, so nothing a session
// left, a process it hid among them, meets the next one. It calls nobody: the runner opens a session, reads its output
// and carries its tool calls and hooks to control, so the sandbox network has no route to the control plane.
//
//   GET  /ready          whether it is free
//   POST /open           lays the session's files and clones the repository; starts nothing
//   POST /start          starts the CLI
//   GET  /events?from=n  waits for what came after the first n events: a printed line, a call for control, or the end
//   POST /answer         control's answer to a call
//   POST /stop           stops the CLI, whose end then comes as an event
//   POST /close          ends the session. A host that started one ends with it; one that did not is free again
//   POST /tool, /hook    the session's own calls, from this machine only, each judged by control on the run's key
//
// Env: PORT, SANDBOX_KEY (the file with the key the runner sends), RUNNER_CLI (Claude Code), THIRD_PARTY_ROOT, and
// GITLAB_CA (the PEM file of the internal GitLab's CA) when its certificate is not a public one.
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { same } from "../../core/mac.ts";
import { type LocalPlace, localPlace, type OpenSession, type SessionSpec } from "../session.ts";

export type HostEvent = { line: string } | { call: { id: number; path: string; body: string } } | { end: number | null };
// What a session may ask control for, the only paths a call goes to on either side of the relay.
export const RELAYED = ["/tool", "/hook"] as const;
const WAIT_MS = 20_000;

export type HostConfig = {
	key: string;
	place: Omit<LocalPlace, "mcp">;
	// The bridge that serves the company's tools, a file this Node runs.
	mcp: string;
	// The runner was not heard from for this long: its session ends.
	quietMs?: number;
	// Called once the session that started here is over.
	ended(): void;
};

export function sandboxHost(cfg: HostConfig): http.Server {
	let state: "free" | "open" | "running" | "over" = "free";
	let session: OpenSession | null = null;
	let events: HostEvent[] = [];
	// How many events the runner has taken, which are dropped.
	let taken = 0;
	let wake: () => void = () => {};
	let heard = Date.now();
	let calls = 0;
	const answers = new Map<number, (a: { status: number; body: string }) => void>();
	const push = (e: HostEvent) => (events.push(e), wake());

	const place = localPlace({ ...cfg.place, mcp: (run, key) => ({ command: process.execPath, args: [cfg.mcp], env: { OFFICE_CONTROL_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, OFFICE_RUN: run, OFFICE_RUN_KEY: key } }) });
	const open = async (s: SessionSpec) => {
		if (state !== "free") return { ok: false as const, reason: "sandbox_busy", message: "the sandbox runs another session" };
		state = "open";
		try {
			const o = await place.open(s);
			if (!o.ok) {
				state = "free";
				return o;
			}
			session = o.session;
			return { ok: true as const };
		} catch (e) {
			state = "free";
			throw e;
		}
	};
	const start = () => {
		if (state !== "open" || !session) return false;
		state = "running";
		void session.run(async (line) => void push({ line })).then((code) => push({ end: code }), () => push({ end: null }));
		return true;
	};
	const close = async () => {
		const ran = state === "running";
		if (state === "over") return;
		state = ran ? "over" : "free";
		const s = session;
		session = null;
		s?.stop();
		await s?.close();
		if (ran) cfg.ended();
	};
	const watch = setInterval(() => {
		if (state !== "free" && Date.now() - heard > (cfg.quietMs ?? 5 * 60_000)) void close();
	}, 1000);
	watch.unref();

	const relay = (path: string, body: string) =>
		new Promise<{ status: number; body: string }>((resolve) => {
			const id = ++calls;
			answers.set(id, resolve);
			push({ call: { id, path, body } });
		});
	const bodyOf = async (req: http.IncomingMessage) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		return Buffer.concat(chunks).toString("utf8");
	};
	const loopback = (a: string | undefined) => a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";

	const server = http.createServer(async (req, res) => {
		const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		try {
			const url = new URL(req.url ?? "/", "http://sandbox");
			const route = `${req.method} ${url.pathname}`;
			if (req.method === "POST" && (RELAYED as readonly string[]).includes(url.pathname) && loopback(req.socket.remoteAddress)) {
				if (state !== "running") return void json(503, { ok: false, reason: "no_session" });
				const a = await relay(url.pathname, await bodyOf(req));
				return void res.writeHead(a.status, { "content-type": "application/json" }).end(a.body);
			}
			if (!same(req.headers.authorization ?? "", `Bearer ${cfg.key}`)) return void res.writeHead(401).end();
			heard = Date.now();
			if (route === "GET /ready") return void json(200, { ready: state === "free" });
			if (route === "POST /open") return void json(200, await open(JSON.parse(await bodyOf(req)) as SessionSpec));
			if (route === "POST /start") return void json(start() ? 200 : 409, {});
			if (route === "GET /events") {
				const from = Number(url.searchParams.get("from"));
				events = events.slice(Math.max(0, from - taken));
				taken = Math.max(taken, from);
				if (!events.length)
					await new Promise<void>((resolve) => {
						const t = setTimeout(resolve, WAIT_MS);
						wake = () => (clearTimeout(t), resolve());
						res.once("close", wake);
					});
				return void json(200, { from: taken, events });
			}
			if (route === "POST /answer") {
				const a = JSON.parse(await bodyOf(req)) as { id: number; status: number; body: string };
				answers.get(a.id)?.(a);
				answers.delete(a.id);
				return void json(200, {});
			}
			if (route === "POST /stop") return void (session?.stop(), json(200, {}));
			if (route === "POST /close") {
				res.once("finish", () => void close());
				return void json(200, {});
			}
			res.writeHead(404).end();
		} catch (e) {
			process.stderr.write(`sandbox: ${(e as Error).message}\n`);
			if (!res.headersSent) json(500, { ok: false, reason: "sandbox_failed" });
		}
	});
	server.once("close", () => (clearInterval(watch), void session?.close(), session?.stop()));
	return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const e = process.env;
	const need = (k: string) => e[k] ?? (process.stderr.write(`sandbox: ${k} is unset\n`), process.exit(2));
	const [port, key, cli] = [need("PORT"), need("SANDBOX_KEY"), need("RUNNER_CLI")];
	const server = sandboxHost({
		key: readFileSync(key, "utf8").trim(),
		place: { rolesDir: fileURLToPath(new URL("../../../roles/", import.meta.url)), thirdPartyRoot: need("THIRD_PARTY_ROOT"), scratch: mkdtempSync(join(tmpdir(), "sandbox-")), bins: { "claude-code": cli, codex: cli }, host: e, ...(e.GITLAB_CA ? { gitlabCa: e.GITLAB_CA } : {}) },
		mcp: fileURLToPath(new URL("../../control/tools/mcp.ts", import.meta.url)),
		// The container ends with the session, and every process the session left with it.
		ended: () => process.exit(0),
	}).listen(Number(port), () => console.log(JSON.stringify({ type: "sandbox.started", port: (server.address() as AddressInfo).port })));
	for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => process.exit(0));
}
