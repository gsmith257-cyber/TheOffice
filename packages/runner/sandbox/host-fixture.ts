// A sandbox host on this machine for tests, which starts again after each session as the platform starts the container
// again. `control` is where the runner carries its sessions' tool calls and hooks.
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { controlRelay } from "../main.ts";
import type { LocalPlace } from "../session.ts";
import { type SandboxHost, sandboxAt } from "./client.ts";
import { sandboxHost } from "./host.ts";

const MCP = join(fileURLToPath(new URL(".", import.meta.url)), "../../control/tools/mcp.ts");
export const HOST_KEY = "a sandbox host's key";

export async function hostFixture(x: { place: Omit<LocalPlace, "mcp">; control: string; quietMs?: number; lostMs?: number; fetch?: typeof fetch }) {
	let ends = 0;
	let server: http.Server;
	const start = (port: number) =>
		new Promise<void>((resolve) => {
			server = sandboxHost({
				key: HOST_KEY,
				place: x.place,
				mcp: MCP,
				...(x.quietMs === undefined ? {} : { quietMs: x.quietMs }),
				ended() {
					ends++;
					const { port } = server.address() as AddressInfo;
					server.closeAllConnections();
					server.close(() => void start(port));
				},
			}).listen(port, "127.0.0.1", () => resolve());
		});
	await start(0);
	const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
	const place: SandboxHost = sandboxAt({ url, key: HOST_KEY, control: controlRelay(x.control), ...(x.lostMs === undefined ? {} : { lostMs: x.lostMs }), ...(x.fetch ? { fetch: x.fetch } : {}) });
	return {
		url,
		place,
		ends: () => ends,
		// Stops the host as a crash does: every connection drops and nothing starts it again.
		kill: () => (server.closeAllConnections(), new Promise<void>((r) => server.close(() => r()))),
	};
}
