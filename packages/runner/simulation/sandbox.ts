// Runs one simulation in a sandbox (build plan PR-15c, gate G-65): a separate process the runner can stop, with no
// network, no file writes and no other process in reach, stopped by the kernel at the CPU cap.
//
// - `prlimit --cpu=N:N+1` sets RLIMIT_CPU: at N CPU seconds the kernel sends SIGXCPU, which ends a Node process, and at
//   N+1 SIGKILL. CPU time, not wall time, so a busy machine does not fail a run that is within its cap. `--data`
//   limits its memory, and `--max-old-space-size` Node's heap.
// - `unshare --user --map-root-user --net --mount --pid --fork --kill-child` runs it as the runner's own uid, mapped to
//   root inside a new user namespace, in new network, mount and process-id namespaces. The network namespace has no
//   interface but a loopback that is down. No process outside the process-id namespace can be seen or signalled from
//   inside, and when the runner stops unshare the kernel kills everything inside. A kernel setting or an AppArmor rule
//   can turn unprivileged user namespaces off at any time, so each run first starts the same wrapper around
//   `node --version`. If that fails, the run fails closed as `sandbox_unavailable` and never runs unsandboxed.
// - In the mount namespace a shell builds a new root on an empty file system: read-only binds of /usr, Node's folder
//   and this folder at /run/sim, and links or read-only binds for /bin, /lib, /lib64 and /sbin. It moves into that root
//   with pivot_root, detaches the old one and makes the new root read-only. Node 22's permission model does not cover
//   Unix sockets, so this is what closes them: no socket outside those folders can be reached, and with nothing
//   writable no socket file can be made. The shell stays the namespace's first process and runs Node as its child:
//   the first process of a process-id namespace ignores SIGXCPU, so Node there would run on to the hard limit, and
//   unshare would report the SIGKILL as its own failure.
// - `node --permission --allow-fs-read=/run/sim --no-experimental-sqlite`: Node's permission model refuses every file
//   write, every read by a path outside this folder, child processes and workers, and node:sqlite, which it does not
//   cover, is not loaded. It checks the path only: Node follows a symlink inside this folder, though in the new root a
//   link reaches only /usr and Node's folder, and placing one takes write access to the checkout.
// - An empty environment, so no proxy, key or path reaches it, and a wall-clock stop as a backstop.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { Inputs, Result } from "./subscription.ts";

const CHILD = fileURLToPath(new URL("./child.ts", import.meta.url));
const DIR = join(CHILD, "..");
// The files the sandboxed process loads, with the Node version that runs them. Their SHA-256 is the code version a run
// records, so a rerun under another Node is not taken as the same code.
const CODE = ["child.ts", "subscription.ts"] as const;
export const codeVersion = (node = process.version): string =>
	createHash("sha256")
		.update(JSON.stringify([["node", node], ...CODE.map((f) => [f, readFileSync(join(DIR, f), "utf8")])]))
		.digest("hex");

export type Failure = "sandbox_unavailable" | "cpu_cap" | "wall_cap" | "crashed" | "bad_output";
export type Outcome = { ok: true; result: Result; cpu_ms: number } | { ok: false; failure: Failure; detail: string };

const OUTPUT_MAX = 1 << 20;
const RESULT = ["mean_net", "p10_net", "p50_net", "p90_net", "p_break_even", "p_signal", "expected_loss", "mean_held"] as const;
function parseOutput(text: string): Outcome {
	let o: { result?: Record<string, unknown>; cpu_ms?: unknown };
	try {
		o = JSON.parse(text);
	} catch {
		return { ok: false, failure: "bad_output", detail: "the output is not JSON" };
	}
	const r = o.result;
	if (!r || RESULT.some((k) => typeof r[k] !== "number" || !Number.isFinite(r[k])) || !Number.isSafeInteger(o.cpu_ms)) return { ok: false, failure: "bad_output", detail: "the output is not a result" };
	return { ok: true, result: Object.fromEntries(RESULT.map((k) => [k, r[k]])) as Result, cpu_ms: o.cpu_ms as number };
}

// The tool that makes the namespaces. A test swaps in one that refuses, as a host with user namespaces off does.
export type Tools = { unshare: string };
const TOOLS: Tools = { unshare: "unshare" };
const ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
// Where the sandbox reads this folder.
const INSIDE = "/run/sim";
const RO = (from: string, to: string) => `mount -n --bind ${from} ${to} && mount -n -o remount,ro,bind ${to}`;
// The shell's script: $0 is this folder and the rest is the command it runs as its child, from /run/sim with only PATH
// set, since the shell adds PWD. `-n` keeps mount from writing the host's /run/mount. The new root is an empty file
// system over /run, and umount reads a /proc mounted for the setup only. The old root may hold mounts stacked on one
// another, so each is detached. Every step must succeed, each pass of the loop included, or the shell exits and the run
// fails. After Node exits, the shell writes its children's CPU time to file descriptor 3, which Node does not get.
const SHELL = [
	"mount -n -t tmpfs -o size=64k,mode=755 tmpfs /run",
	"cd /run",
	"mkdir -p usr run/sim old proc",
	"mount -n -t proc proc proc",
	RO("/usr", "usr"),
	`for d in bin lib lib64 sbin; do if [ -L /$d ]; then ln -s "$(readlink /$d)" $d; elif [ -d /$d ]; then mkdir $d && ${RO("/$d", "$d")}; fi || exit 1; done`,
	'n=$(dirname "$1")',
	`case "$n" in /usr/*) ;; *) mkdir -p ".$n" && ${RO('"$n"', '".$n"')} ;; esac`,
	RO('"$0"', "run/sim"),
	"pivot_root . old",
	"cd /",
	"{ while umount -n -l /old 2>&-; do :; done; }",
	"rmdir /old",
	"umount -n /proc",
	"rmdir /proc",
	"mount -n -o remount,ro /",
	`cd ${INSIDE}`,
	'{ env -i PATH="$PATH" "$@" 3>&-; s=$?; times >&3; exit $s; }',
].join(" && ");
// prlimit's arguments that run `command` under the CPU cap in the namespaces above.
const wrap = (cpuSecondsMax: number, tools: Tools, command: string[]): string[] => [
	`--cpu=${cpuSecondsMax}:${cpuSecondsMax + 1}`,
	`--data=${DATA_MB * 2 ** 20}`,
	"--",
	tools.unshare,
	...["--user", "--map-root-user", "--net", "--mount", "--pid", "--fork", "--kill-child"],
	"--",
	"sh",
	"-c",
	SHELL,
	DIR,
	...command,
];
// Whether the CPU cap stopped a process that exited `code` after using `cpuSeconds`: Node ends at SIGXCPU, at the cap,
// and the kernel sends SIGKILL one CPU second later to a process that ignores SIGXCPU. The shell exits with 128 plus
// the signal's number. Any other SIGKILL was the process's own doing, a crash, so a SIGKILL reads as the cap's only if
// the process used at least the cap. `times` counts whole clock ticks, so it can read a tick under the kernel's count,
// well within the second between the cap and the kernel's SIGKILL.
const cpuStopped = (code: number | null, cpuSecondsMax: number, cpuSeconds: number) => code === 128 + constants.signals.SIGXCPU || (code === 128 + constants.signals.SIGKILL && cpuSeconds >= cpuSecondsMax);
// The CPU seconds of the shell's children, user and system, from the second line of `times`: Node's, plus the setup's
// few milliseconds. NaN if the shell wrote none.
function childCpuSeconds(times: string): number {
	const t = [...times.matchAll(/(\d+)m(\d+(?:\.\d+)?)s/g)].map((m) => Number(m[1]) * 60 + Number(m[2]));
	return t.length === 4 ? t[2]! + t[3]! : Number.NaN;
}
// The heap limit of the sandboxed Node, and the data limit of the process, in MiB. 20,000 runs of 36 months use about
// 10 MiB of heap and 64 of memory, and a million runs about 70 and 150. The data limit also bounds memory outside the
// heap, such as buffers, so a runaway allocation ends the run as a crash, not by the host's memory pressure.
const HEAP_MB = 256;
const DATA_MB = 512;

// The start of a process's stderr, and how it exited with it, for a failure's detail.
function stderrOf(p: ChildProcess): (code: number | null, signal: NodeJS.Signals | null) => string {
	let err = "";
	p.stderr!.setEncoding("utf8").on("data", (d: string) => {
		if (err.length < 500) err += d;
	});
	return (code, signal) => `exit ${code ?? signal}: ${err.slice(0, 500)}`;
}

// Why this host cannot start the sandbox, or null when it can. It runs Node in the sandbox, so it builds the same root
// as a run, Node's folder included.
function unavailable(tools: Tools): Promise<string | null> {
	const p = spawn("prlimit", wrap(1, tools, [process.execPath, "--version"]), { env: ENV, stdio: ["ignore", "ignore", "pipe", "pipe"] });
	const exited = stderrOf(p);
	return new Promise((resolve) => {
		p.on("error", (e) => resolve(e.message));
		p.on("close", (code, signal) => resolve(code === 0 ? null : exited(code, signal)));
	});
}

export type Ran = { ok: true; output: string } | { ok: false; failure: Failure; detail: string };

// Runs `entry`, a file of this folder, in the sandbox with `args` and `stdin`, and returns its output. Every run takes
// this path, and the sandbox tests probe it with their own entries.
export async function sandboxed(entry: string, args: string[], stdin: string, cpuSecondsMax: number, tools = TOOLS): Promise<Ran> {
	const refused = await unavailable(tools);
	if (refused !== null) return { ok: false, failure: "sandbox_unavailable", detail: refused };
	const wallMs = (2 * cpuSecondsMax + 10) * 1000;
	const node = [process.execPath, "--permission", `--allow-fs-read=${INSIDE}`, "--no-experimental-sqlite", `--max-old-space-size=${HEAP_MB}`, join(INSIDE, entry), ...args];
	const child = spawn("prlimit", wrap(cpuSecondsMax, tools, node), { env: ENV, stdio: ["pipe", "pipe", "pipe", "pipe"] });
	const exited = stderrOf(child);
	let times = "";
	(child.stdio[3] as Readable).setEncoding("utf8").on("data", (d: string) => (times += d));
	let out = "";
	let stop: "wall" | "output" | null = null;
	const kill = (why: "wall" | "output") => {
		stop ??= why;
		child.kill("SIGKILL");
	};
	child.stdout.setEncoding("utf8").on("data", (d: string) => {
		out += d;
		if (out.length > OUTPUT_MAX) kill("output");
	});
	const timer = setTimeout(() => kill("wall"), wallMs);
	child.stdin.on("error", () => {});
	child.stdin.end(stdin);
	return new Promise((resolve) => {
		child.on("error", (e) => {
			clearTimeout(timer);
			resolve({ ok: false, failure: "crashed", detail: e.message });
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			if (stop === "wall") return resolve({ ok: false, failure: "wall_cap", detail: `stopped after ${wallMs} ms of wall time` });
			if (stop === "output") return resolve({ ok: false, failure: "bad_output", detail: `the output is over ${OUTPUT_MAX} bytes` });
			const cpu = childCpuSeconds(times);
			if (cpuStopped(code, cpuSecondsMax, cpu)) return resolve({ ok: false, failure: "cpu_cap", detail: `stopped at ${cpuSecondsMax} CPU seconds (exit ${code} after ${cpu} CPU seconds)` });
			if (code !== 0 || signal) return resolve({ ok: false, failure: "crashed", detail: exited(code, signal) });
			resolve({ ok: true, output: out });
		});
	});
}

export async function runSandboxed(inputs: Inputs, cpuSecondsMax: number, tools = TOOLS): Promise<Outcome> {
	const ran = await sandboxed("child.ts", [], JSON.stringify(inputs), cpuSecondsMax, tools);
	return ran.ok ? parseOutput(ran.output) : ran;
}
