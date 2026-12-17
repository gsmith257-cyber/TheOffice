// The nightly rehearsal's compressed clock (docs/spec/14-operating-loop.md#nightly-rehearsal). Virtual time is wall time
// plus an offset in whole seconds that only grows. The offset lives in one file, in libfaketime's relative form `+<n>s`,
// so Postgres under LD_PRELOAD and every Node process read the same time. README.md gives the setup and its limits.
import { existsSync, readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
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

export function offsetClock(file: string): OffsetClock {
	if (!existsSync(file)) writeOffset(file, 0);
	const nowMs = () => Date.now() + readOffset(file) * 1000;
	let timers: Timer[] = [];
	let seq = 0;
	let alarm: NodeJS.Timeout | undefined;
	let watcher: FSWatcher | undefined;
	let firing = Promise.resolve();

	// One real timer for the earliest due time, and, while any timer waits, a watch on the offset's folder, so a jump
	// another process makes wakes this process's sleepers too.
	function arm(): void {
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
