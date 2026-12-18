// A probe simulation.unit.test.ts runs in the sandbox in place of child.ts, through the same path. With `block` it
// waits without using CPU until the runner stops it. Otherwise it tries each way out that the sandbox closes: a TCP
// connection to a port the test listens on at the host's loopback, the Unix sockets the test listens on, a signal to a
// process the test started, node:sqlite, a file write, a read outside this folder, a child process, a Unix socket of
// its own at each path given and in its own folder, and the test's sockets under /old, where pivot_root puts the host's
// root before the sandbox's shell detaches it. It prints how each attempt ended, and the environment's variable names.
// Arguments: the port, the sockets joined by commas, the process id, and the paths to listen at joined by commas.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";

const [port, sockets, pid, listens] = process.argv.slice(2);
// Block mode waits for at most a minute, then exits 3, so a missing wall-clock stop fails the test that runs it. Kill
// mode sends itself SIGKILL after the milliseconds given, and alloc mode holds 1 GiB of buffers outside the heap, then
// exits. Spin mode ignores SIGXCPU and makes garbage, so the collector's threads add CPU time beside its own, until it
// has used the CPU seconds given and sends itself SIGKILL, or without end, until the kernel's SIGKILL.
if (port === "block") setTimeout(() => process.exit(3), 60_000);
else if (port === "kill") setTimeout(() => process.kill(process.pid, "SIGKILL"), Number(process.argv[3] ?? 0));
else if (port === "spin") {
	const until = Number(process.argv[3] ?? Infinity) * 1e6;
	process.on("SIGXCPU", () => {});
	for (let held: object[] = []; ; held = []) {
		for (let i = 0; i < 100_000; i++) held.push({ i });
		const used = process.cpuUsage();
		if (used.user + used.system >= until) process.kill(process.pid, "SIGKILL");
	}
} else if (port === "alloc") {
	const held: Buffer[] = [];
	for (let i = 0; i < 1024; i++) held.push(Buffer.alloc(1 << 20, 1));
	process.stdout.write(`held ${held.length} MiB`);
} else {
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
	const listen = (path: string) =>
		new Promise<string>((resolve) => {
			const server = createServer();
			server.on("error", (e) => resolve(code(e)));
			server.listen(path, () => resolve("allowed"));
		});
	const each = (list: string, f: (path: string) => Promise<string>) => Promise.all(list.split(",").map(f));
	process.stdout.write(
		JSON.stringify({
			tcp: await reach({ host: "127.0.0.1", port: Number(port) }),
			unix: await each(sockets!, (path) => reach({ path })),
			listen: await each(listens!, listen),
			// In its working folder, which is its own folder, by a relative path: an absolute one may pass the 108 bytes a
			// socket's path may have.
			own: await listen("listen.sock"),
			old: await each(sockets!, (path) => reach({ path: `/old${path}` })),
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
	// The sockets it listens on stay open, so a file one made is left for the test to find.
	process.exit(0);
}
