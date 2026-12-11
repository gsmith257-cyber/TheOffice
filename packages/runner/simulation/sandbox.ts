// Runs one simulation in a sandbox (build plan PR-15c, gate G-65): a separate process the runner can stop, with no
// network and no file writes, stopped by the kernel at the CPU cap.
//
// - `prlimit --cpu=N:N+1` sets RLIMIT_CPU: at N CPU seconds the kernel sends SIGXCPU, which ends a Node process, and at
//   N+1 SIGKILL. CPU time, not wall time, so a busy machine does not fail a run that is within its cap.
// - `unshare --user --map-root-user --net` puts the process in a new network namespace, with no interface but a loopback
//   that is down, as an unprivileged user. A kernel setting or an AppArmor rule can turn unprivileged user namespaces
//   off at any time, so each run first starts the same wrapper around `true`. If that fails, the run fails closed as
//   `sandbox_unavailable` and never runs unsandboxed.
// - `node --permission --allow-fs-read=<this folder>`: Node's permission model refuses every file write, every read
//   outside this folder, child processes and workers.
// - An empty environment, so no proxy, key or path reaches it, and a wall-clock stop as a backstop.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Inputs, Result } from "./subscription.ts";

const DIR = fileURLToPath(new URL(".", import.meta.url));
// The files the sandboxed process loads. Their SHA-256 is the code version a run records.
const CODE = ["child.ts", "subscription.ts"] as const;
export const codeVersion = (): string =>
	createHash("sha256")
		.update(JSON.stringify(CODE.map((f) => [f, readFileSync(join(DIR, f), "utf8")])))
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
const ENV = { PATH: "/usr/bin:/bin" };
// prlimit's arguments that run `command` under the CPU cap in a new user and network namespace.
const wrap = (cpuSecondsMax: number, tools: Tools, command: string[]): string[] => [`--cpu=${cpuSecondsMax}:${cpuSecondsMax + 1}`, "--", tools.unshare, "--user", "--map-root-user", "--net", "--", ...command];

// The process that runs one file of this folder in the sandbox, and its environment. The sandbox test runs its probe
// with the same command.
export function sandboxCommand(entry: string, cpuSecondsMax: number, tools = TOOLS): { command: string; args: string[]; env: Record<string, string> } {
	return { command: "prlimit", args: wrap(cpuSecondsMax, tools, [process.execPath, "--permission", `--allow-fs-read=${DIR}`, join(DIR, entry)]), env: ENV };
}

// Why this host cannot start the sandbox, or null when it can.
function unavailable(tools: Tools): Promise<string | null> {
	const p = spawn("prlimit", wrap(1, tools, ["true"]), { env: ENV, stdio: ["ignore", "ignore", "pipe"] });
	let err = "";
	p.stderr.setEncoding("utf8").on("data", (d: string) => {
		if (err.length < 4096) err += d;
	});
	return new Promise((resolve) => {
		p.on("error", (e) => resolve(e.message));
		p.on("close", (code, signal) => resolve(code === 0 ? null : `exit ${code ?? signal}: ${err.slice(0, 500)}`));
	});
}

export async function runSandboxed(inputs: Inputs, cpuSecondsMax: number, tools = TOOLS): Promise<Outcome> {
	const refused = await unavailable(tools);
	if (refused !== null) return { ok: false, failure: "sandbox_unavailable", detail: refused };
	const wallMs = (2 * cpuSecondsMax + 10) * 1000;
	const { command, args, env } = sandboxCommand("child.ts", cpuSecondsMax, tools);
	const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
	let out = "";
	let err = "";
	let wall = false;
	child.stdout.setEncoding("utf8").on("data", (d: string) => {
		out += d;
		if (out.length > OUTPUT_MAX) child.kill("SIGKILL");
	});
	child.stderr.setEncoding("utf8").on("data", (d: string) => {
		if (err.length < 4096) err += d;
	});
	const timer = setTimeout(() => {
		wall = true;
		child.kill("SIGKILL");
	}, wallMs);
	child.stdin.on("error", () => {});
	child.stdin.end(JSON.stringify(inputs));
	return new Promise((resolve) => {
		child.on("error", (e) => {
			clearTimeout(timer);
			resolve({ ok: false, failure: "crashed", detail: e.message });
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			if (wall) return resolve({ ok: false, failure: "wall_cap", detail: `stopped after ${wallMs} ms of wall time` });
			if (signal === "SIGXCPU" || (signal === "SIGKILL" && out.length <= OUTPUT_MAX)) return resolve({ ok: false, failure: "cpu_cap", detail: `stopped at ${cpuSecondsMax} CPU seconds (${signal})` });
			if (code !== 0 || signal) return resolve({ ok: false, failure: "crashed", detail: `exit ${code ?? signal}: ${err.slice(0, 500)}` });
			resolve(parseOutput(out));
		});
	});
}
