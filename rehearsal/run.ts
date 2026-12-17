// The nightly rehearsal's driver (build plan PR-17; docs/spec/14-operating-loop.md#nightly-rehearsal). It starts the
// process mains as child processes on one Postgres and one offset clock, runs the audit job as a cron would, walks the
// script and the drills in virtual time, and writes the night's report. It jumps the clock only when nothing is in
// flight: every child is alive and Postgres has no statement running and no transaction open.
//   node rehearsal/run.ts       (env: REHEARSAL_PG_EXEC, REHEARSAL_PG_DIR, REHEARSAL_PG_PORT, REHEARSAL_FAKETIME, COMMIT,
//                                OFFICE_CLOCK_FILE, REHEARSAL_OUT, BRAIN_PYTHON; .github/workflows/nightly.yml sets each)
import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Instant } from "../packages/core/treasury/keys.ts";
import type { OffsetClock } from "./clock.ts";
import type { Step } from "./report.ts";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Each process the night starts, by the lane whose main it is. None is on this branch until the combine.
export const MAINS = {
	executor: { file: "packages/executor/main.ts", lane: "A" },
	control: { file: "packages/control/loop/main.ts", lane: "C" },
	runner: { file: "packages/runner/main.ts", lane: "D" },
} as const;

export function missingMains(root: string, mains: Readonly<Record<string, { file: string; lane: string }>> = MAINS): string[] {
	return Object.entries(mains)
		.filter(([, m]) => !existsSync(join(root, m.file)))
		.map(([name, m]) => `the night needs the ${name} main at ${m.file}, lane ${m.lane}'s, which is not in this tree; it lands at the combine`);
}

export type Proc = { name: string; child: ChildProcess; stop(): Promise<void> };

// Start a main as a child process. It is ready at its first line of output; its output goes to logs/<name>.log. A main
// that exits before it is ready, or that stays silent for `readyMs`, fails the night.
export function startMain(o: { name: string; file: string; env: Record<string, string>; logs: string; readyMs?: number }): Promise<Proc> {
	mkdirSync(o.logs, { recursive: true });
	const log = createWriteStream(join(o.logs, `${o.name}.log`));
	const env = { ...process.env, ...o.env };
	delete env.NODE_TEST_CONTEXT;
	const child = spawn(process.execPath, [o.file], { env, stdio: ["ignore", "pipe", "pipe"] });
	child.stdout!.pipe(log, { end: false });
	child.stderr!.pipe(log, { end: false });
	const stop = () =>
		new Promise<void>((resolve) => {
			if (child.exitCode !== null || child.signalCode !== null) return resolve();
			child.once("exit", () => resolve());
			child.kill("SIGTERM");
		});
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${o.name} printed nothing within ${o.readyMs ?? 30_000} ms`)), o.readyMs ?? 30_000);
		child.stdout!.once("data", () => {
			clearTimeout(timer);
			resolve({ name: o.name, child, stop });
		});
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			reject(new Error(`${o.name} exited (${code ?? signal}) before it was ready; see ${join(o.logs, `${o.name}.log`)}`));
		});
	});
}

// A step of the script: when it runs, in virtual ms after the night's start, and what it does. `act` returns the
// step's evidence ids and throws to fail it.
export type StepDef = { name: string; at: number; act: () => Promise<string[]> };
// A task the driver runs as a cron would, every `every` virtual ms.
export type Cron = { name: string; every: number; run: () => Promise<unknown> };

export type Driver = { clock: OffsetClock; idle: () => Promise<boolean>; procs: Proc[]; cron: Cron[]; maxJump: number; quietMs?: number };

const iso = (t: number) => new Date(t).toISOString() as Instant;

// Wait until nothing is in flight: every child alive, and `idle` true three polls in a row.
export async function quiet(d: Driver): Promise<void> {
	const limit = Date.now() + (d.quietMs ?? 60_000);
	for (let calm = 0; calm < 3; ) {
		const dead = d.procs.find((p) => p.child.exitCode !== null || p.child.signalCode !== null);
		if (dead) throw new Error(`${dead.name} exited (${dead.child.exitCode ?? dead.child.signalCode}) during the night`);
		calm = (await d.idle()) ? calm + 1 : 0;
		if (Date.now() > limit) throw new Error(`still busy after ${d.quietMs ?? 60_000} ms of wall time`);
		await new Promise((r) => setTimeout(r, 20));
	}
}

// Move virtual time to `target`, never more than `maxJump` at once, stopping at each cron task's due time to run it,
// and waiting for quiet before every jump.
export async function advance(d: Driver, target: number, due: Map<string, number>): Promise<void> {
	while (d.clock.nowMs() < target) {
		await quiet(d);
		const next = Math.min(target, d.clock.nowMs() + d.maxJump, ...d.cron.map((c) => due.get(c.name) ?? Infinity));
		await d.clock.advanceTo(iso(next));
		for (const c of d.cron)
			if ((due.get(c.name) ?? Infinity) <= d.clock.nowMs()) {
				await quiet(d);
				await c.run();
				due.set(c.name, d.clock.nowMs() + c.every);
			}
	}
	await quiet(d);
}

export async function runSteps(d: Driver, steps: readonly StepDef[]): Promise<Step[]> {
	const start = d.clock.nowMs();
	const due = new Map(d.cron.map((c) => [c.name, start + c.every]));
	const out: Step[] = [];
	for (const s of [...steps].sort((a, b) => a.at - b.at)) {
		await advance(d, start + s.at, due);
		const wall = Date.now();
		const virtual_at = d.clock.now();
		try {
			out.push({ name: s.name, verdict: "pass", virtual_at, wall_ms: Date.now() - wall, evidence: await s.act(), failures: [] });
		} catch (e) {
			out.push({ name: s.name, verdict: "fail", virtual_at, wall_ms: Date.now() - wall, evidence: [], failures: [(e as Error).message] });
		}
		out[out.length - 1]!.wall_ms = Date.now() - wall;
	}
	return out;
}

// No statement running and no transaction open in the night's database, other than the asking session.
export const IDLE_SQL = `select count(*)::int as busy from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()
	and backend_type = 'client backend' and state in ('active', 'idle in transaction', 'idle in transaction (aborted)')`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const missing = missingMains(ROOT);
	if (missing.length) {
		for (const m of missing) console.error(m);
		process.exit(2);
	}
	// The night's composition, the script table of build plan PR-17 wired to these mains and the drills' live halves, is
	// the combine's: it needs the mains' entry points and their evidence events.
	console.error("the night's script table is not wired on this branch; it lands at the combine with the mains");
	process.exit(2);
}
