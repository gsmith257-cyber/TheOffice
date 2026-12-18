// The nightly rehearsal's compressed clock (docs/spec/14-operating-loop.md#nightly-rehearsal). Virtual time is wall time
// plus an offset in whole seconds that only grows. The offset lives in one file, in libfaketime's relative form `+<n>s`,
// so Postgres under LD_PRELOAD and every Node process read the same time. README.md gives the setup and its limits.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Clock as LoopClock } from "../packages/control/loop/store.ts";
import type { Instant } from "../packages/core/treasury/keys.ts";
import type { Clock as ExecutorClock } from "../packages/executor/connector.ts";

export type OffsetClock = {
	nowMs(): number;
	now(): Instant;
	sleep(ms: number): Promise<void>;
	every(ms: number, tick: () => void): () => void;
	advanceTo(t: Instant): Promise<void>;
};

// A waiting sleeper or `every` registration. `seq` breaks ties between equal due times in registration order.
type Timer = { due: number; seq: number; id: number; fire: () => void; period: number | null };
const order = (a: Timer, b: Timer) => a.due - b.due || a.seq - b.seq;

export function readOffset(file: string): number {
	const raw = readFileSync(file, "utf8");
	const m = /^\+(\d+)s?\s*$/.exec(raw);
	if (!m) throw new Error(`${file}: ${JSON.stringify(raw)} is not an offset of the form +<n>s`);
	return Number(m[1]);
}

// A rename replaces the file whole, so neither libfaketime nor another process reads half an offset.
function writeOffset(file: string, seconds: number): void {
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `+${seconds}s\n`, { mode: 0o644 });
	renameSync(tmp, file);
}

// Each process's earliest one-shot sleep, in virtual epoch milliseconds, in `<offset>.sleep.<pid>` beside the offset; no
// file means none. A sleep is work parked on the clock, such as power.ts until() polling a VM; an `every` registration
// is not. The driver reads these (parkedSleep) to jump to the earliest one when every run in flight only waits on it.
const sleepFile = (file: string, pid: number) => `${file}.sleep.${pid}`;

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

// The earliest sleep any live process has parked on the clock whose offset is `file`, or null when none waits.
export function parkedSleep(file: string): number | null {
	const prefix = `${basename(file)}.sleep.`;
	let earliest: number | null = null;
	for (const name of readdirSync(dirname(file))) {
		const pid = Number(name.slice(prefix.length));
		if (!name.startsWith(prefix) || !Number.isSafeInteger(pid) || !alive(pid)) continue;
		let due: number;
		try {
			due = Number(readFileSync(join(dirname(file), name), "utf8"));
		} catch {
			continue;
		}
		if (Number.isFinite(due) && (earliest === null || due < earliest)) earliest = due;
	}
	return earliest;
}

export function offsetClock(file: string): OffsetClock {
	if (!existsSync(file)) writeOffset(file, 0);
	const nowMs = () => Date.now() + readOffset(file) * 1000;
	let timers: Timer[] = [];
	let seq = 0;
	let alarm: NodeJS.Timeout | undefined;
	let watcher: FSWatcher | undefined;
	let firing = Promise.resolve();
	let published: number | null = null;
	let cleanup = false;
	const mine = sleepFile(file, process.pid);

	// The earliest one-shot sleep, written whole by a rename, and removed when none waits or the process exits.
	function publish(): void {
		const due = timers.find((t) => t.period === null)?.due ?? null;
		if (due === published) return;
		if (!cleanup) process.once("exit", () => rmSync(mine, { force: true }));
		cleanup = true;
		published = due;
		if (due === null) return rmSync(mine, { force: true });
		writeFileSync(`${mine}.tmp`, String(due));
		renameSync(`${mine}.tmp`, mine);
	}

	// One real timer for the earliest due time, and, while any timer waits, a watch on the offset's folder, so a jump
	// another process makes wakes this process's sleepers too.
	function arm(): void {
		publish();
		clearTimeout(alarm);
		alarm = undefined;
		const next = timers[0];
		if (!next) {
			watcher?.close();
			watcher = undefined;
			return;
		}
		alarm = setTimeout(() => void wake(nowMs()), Math.max(0, next.due - nowMs()));
		watcher ??= watch(dirname(file), (_, name) => name === basename(file) && void wake(nowMs()));
		watcher.unref();
	}

	// Fires every timer due at or before `limit`, earliest first. Each callback's continuation runs before the next fires,
	// so a woken sleeper that sleeps again is ordered with the rest. A tick that throws fails the process, as setInterval's would.
	function wake(limit: number): Promise<void> {
		firing = firing.then(async () => {
			for (let t = timers[0]; t && t.due <= limit; t = timers[0]) {
				timers.shift();
				if (t.period !== null) timers = [...timers, { ...t, due: t.due + t.period, seq: seq++ }].sort(order);
				try {
					t.fire();
				} catch (e) {
					process.nextTick(() => {
						throw e;
					});
				}
				await new Promise((r) => setImmediate(r));
			}
			arm();
		});
		return firing;
	}

	function add(due: number, fire: () => void, period: number | null): number {
		const id = seq++;
		timers = [...timers, { due, seq: id, id, fire, period }].sort(order);
		arm();
		return id;
	}

	return {
		nowMs,
		now: () => new Date(nowMs()).toISOString() as Instant,
		sleep: (ms) => new Promise<void>((resolve) => void add(nowMs() + ms, resolve, null)),
		every: (ms, tick) => {
			const id = add(nowMs() + ms, tick, ms);
			return () => {
				timers = timers.filter((t) => t.id !== id);
				arm();
			};
		},
		advanceTo: async (t) => {
			const target = Date.parse(t);
			if (Number.isNaN(target)) throw new Error(`advanceTo: ${t} is not an instant`);
			const need = Math.ceil((target - Date.now()) / 1000);
			if (need > readOffset(file)) writeOffset(file, need);
			await wake(target);
		},
	};
}

// The two clock shapes in the repository: the loop's (an ISO instant and a repeating tick) and the executor's (epoch
// milliseconds and a sleep).
export const loopClock = (c: OffsetClock): LoopClock => ({ now: c.now, every: c.every });
export const executorClock = (c: OffsetClock): ExecutorClock => ({ now: c.nowMs, sleep: c.sleep });
