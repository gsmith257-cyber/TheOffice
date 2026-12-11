// A probe simulation.unit.test.ts runs in the sandbox in place of child.ts. It tries each way out that the sandbox
// closes: a TCP connection to a port the test listens on at the host's loopback, a file write, a read outside this
// folder and a child process. It prints how each attempt ended, and the environment's variable names.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";

const port = Number(process.argv[2]);
const code = (e: unknown) => ((e as { code?: string }).code ?? String(e));
const attempt = (f: () => void): string => {
	try {
		f();
		return "allowed";
	} catch (e) {
		return code(e);
	}
};
const tcp = await new Promise<string>((resolve) => {
	const socket = connect({ host: "127.0.0.1", port, timeout: 3000 });
	socket.on("connect", () => {
		socket.destroy();
		resolve("allowed");
	});
	socket.on("timeout", () => {
		socket.destroy();
		resolve("timeout");
	});
	socket.on("error", (e) => resolve(code(e)));
});
process.stdout.write(
	JSON.stringify({
		tcp,
		write: attempt(() => writeFileSync("/tmp/theoffice-sandbox-probe", "x")),
		read: attempt(() => readFileSync("/etc/hostname")),
		spawn: attempt(() => {
			const r = spawnSync("/bin/true");
			if (r.error) throw r.error;
		}),
		env: Object.keys(process.env).sort(),
	}),
);
