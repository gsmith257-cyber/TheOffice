// A probe simulation.unit.test.ts runs in the sandbox in place of child.ts, through the same path. With `block` it
// waits without using CPU until the runner stops it. Otherwise it tries each way out that the sandbox closes: a TCP
// connection to a port the test listens on at the host's loopback, a Unix socket the test listens on under /tmp, a
// signal to a process the test started, node:sqlite, a file write, a read outside this folder and a child process. It
// prints how each attempt ended, and the environment's variable names.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";

const [port, socket, pid] = process.argv.slice(2);
// Block mode waits for at most a minute, then exits 3, so a missing wall-clock stop fails the test that runs it.
if (port === "block") setTimeout(() => process.exit(3), 60_000);
else {
	const code = (e: unknown) => ((e as { code?: string }).code ?? String(e));
	const attempt = (f: () => void): string => {
		try {
			f();
			return "allowed";
		} catch (e) {
			return code(e);
		}
	};
	const reach = (to: { host: string; port: number } | { path: string }) =>
		new Promise<string>((resolve) => {
			const s = connect({ ...to, timeout: 3000 });
			s.on("connect", () => {
				s.destroy();
				resolve("allowed");
			});
			s.on("timeout", () => {
				s.destroy();
				resolve("timeout");
			});
			s.on("error", (e) => resolve(code(e)));
		});
	process.stdout.write(
		JSON.stringify({
			tcp: await reach({ host: "127.0.0.1", port: Number(port) }),
			unix: await reach({ path: socket! }),
			// Signal 0 checks that the process can be signalled, and sends nothing.
			kill: attempt(() => process.kill(Number(pid), 0)),
			sqlite: await import("node:sqlite").then(
				() => "allowed",
				(e) => code(e),
			),
			write: attempt(() => writeFileSync("/tmp/theoffice-sandbox-probe", "x")),
			read: attempt(() => readFileSync("/etc/hostname")),
			spawn: attempt(() => {
				const r = spawnSync("/bin/true");
				if (r.error) throw r.error;
			}),
			env: Object.keys(process.env).sort(),
		}),
	);
}
