// The nightly rehearsal's compressed clock (docs/spec/14-operating-loop.md#nightly-rehearsal). Every process follows the
// offset through packages/core/clock.ts, which no production main needs rehearsal code for (F8). This file adds what only
// the driver does, moving the offset forward, and re-exports the reader. README.md gives the setup and its limits.
import { offsetClock as offsetReader, type OffsetReader, readOffset, writeOffset } from "../packages/core/clock.ts";
import type { Instant } from "../packages/core/treasury/keys.ts";

export { executorClock, loopClock, parkedSleep, readOffset } from "../packages/core/clock.ts";

export type OffsetClock = OffsetReader & { advanceTo(t: Instant): Promise<void> };

export function offsetClock(file: string): OffsetClock {
	const reader = offsetReader(file);
	return {
		...reader,
		advanceTo: async (t) => {
			const target = Date.parse(t);
			if (Number.isNaN(target)) throw new Error(`advanceTo: ${t} is not an instant`);
			const need = Math.ceil((target - Date.now()) / 1000);
			if (need > readOffset(file)) writeOffset(file, need);
			await reader.wake(target);
		},
	};
}
