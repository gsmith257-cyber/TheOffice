// The night's runner rounds (lead decision L66). startRunner starts a round from its clock's tick and keeps the round to
// itself, so the driver could not tell a session the virtual clock started from an idle runner. A session's CLI runs
// between Postgres statements, so the driver saw quiet and jumped past the session: day 2's launch ran before the GM's
// gm.launch_tests session that the same jump started had recorded anything. The night's runner main therefore polls
// through the runner's own `round()`, with the runner's rule that a tick within one poll interval of the last round's
// start starts none, and answers `settled` once the round in flight has finished, as control answers for its cycles.
import type { OffsetClock } from "./clock.ts";

export type Rounds = { settled(): Promise<void>; cancel(): void };

export function pollRounds(clock: Pick<OffsetClock, "now" | "nowMs" | "every" | "advanceTo">, round: () => Promise<unknown>, pollMs: number, log: (line: string) => void): Rounds {
	let last = Number.NEGATIVE_INFINITY;
	let inFlight: Promise<unknown> = Promise.resolve();
	const cancel = clock.every(pollMs, () => {
		const t = clock.nowMs();
		if (t - last < pollMs) return;
		last = t;
		inFlight = round().catch((e: Error) => log(`runner round failed: ${e.message}`));
	});
	return {
		cancel,
		async settled() {
			// The driver's jump reaches this process through a watch on the offset file, so first fire every tick due by now,
			// then wait until no round is in flight, including one a finished round's tick started.
			await clock.advanceTo(clock.now());
			for (let p = inFlight; ; p = inFlight) {
				await p;
				if (p === inFlight) return;
			}
		},
	};
}
