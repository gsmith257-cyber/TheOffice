// The runner's side of a sandbox host (host.ts): a Place that opens a session there, reads its output as it comes, and
// carries each of its tool calls and hooks to control. Every call to the host may be retried, since the host answers
// from what the runner says it has taken.
import type { Opening, Place, SessionSpec } from "../session.ts";
import { type HostEvent, RELAYED } from "./host.ts";

// How long a host may be out of reach before its session counts as lost.
const LOST_MS = 60_000;

export type SandboxHost = Place & {
	// Whether the host is free. One that ended with its last session is not, until the platform starts it again.
	ready(): Promise<boolean>;
};

export function sandboxAt(o: { url: string; key: string; control: (path: string, body: string) => Promise<{ status: number; body: string }>; fetch?: typeof fetch; lostMs?: number }): SandboxHost {
	const base = o.url.replace(/\/+$/, "");
	const f = o.fetch ?? fetch;
	const ask = async (method: "GET" | "POST", path: string, body?: unknown, ms = 30_000): Promise<unknown> => {
		const r = await f(`${base}${path}`, { method, headers: { authorization: `Bearer ${o.key}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(ms) });
		if (!r.ok) throw new Error(`the sandbox answered ${path.split("?")[0]} ${r.status}`);
		return await r.json();
	};
	// A call tried again until it is answered or the host counts as lost.
	const held = async (method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> => {
		for (const end = Date.now() + (o.lostMs ?? LOST_MS); ; )
			try {
				return await ask(method, path, body);
			} catch (e) {
				if (Date.now() >= end) throw e;
				await new Promise((r) => setTimeout(r, 500));
			}
	};
	const relay = async (c: { id: number; path: string; body: string }) => {
		const a = (RELAYED as readonly string[]).includes(c.path) ? await o.control(c.path, c.body).catch(() => ({ status: 502, body: "" })) : { status: 404, body: "" };
		await held("POST", "/answer", { id: c.id, ...a });
	};
	const close = async () => void (await ask("POST", "/close").catch(() => null));
	return {
		ready: async () => await ask("GET", "/ready", undefined, 5000).then((r) => (r as { ready?: unknown }).ready === true, () => false),
		async open(s: SessionSpec): Promise<Opening> {
			// The clone is part of opening and has three minutes there (session.ts). Azure's ingress allows a request four.
			const r = (await ask("POST", "/open", s, 235_000).catch(async (e: Error) => (await close(), { ok: false, reason: "no_sandbox", message: e.message }))) as { ok: true } | { ok: false; reason: string; message: string };
			if (!r.ok) return r;
			return {
				ok: true,
				session: {
					async run(line) {
						try {
							await ask("POST", "/start");
							for (let n = 0; ; ) {
								const { events } = (await held("GET", `/events?from=${n}`)) as { events: HostEvent[] };
								for (const e of events) {
									n++;
									if ("line" in e) await line(e.line);
									else if ("call" in e) void relay(e.call).catch(() => {});
									else return e.end;
								}
							}
						} catch {
							return null;
						}
					},
					stop: () => void held("POST", "/stop").catch(() => {}),
					close,
				},
			};
		},
	};
}
