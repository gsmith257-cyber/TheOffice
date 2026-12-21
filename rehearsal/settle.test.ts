// Row 2.08's interleaving, forced (lanes R3 and R5, L112). At one virtual instant the runner's tick starts its round,
// which reads the queue, and control's tick then opens a task: in the night, the second gm.launch_tests, on the
// delivery's evidence. The driver's quiet() asks both mains `settled` until its polls are calm, and then the step reads
// the log, so the task must have run by then. The runner main's answer to `settled` is copied from mains/runner.ts, as
// night.test.ts copies it, because that main starts a runner when it is imported.
import assert from "node:assert/strict";
import { test } from "node:test";
import { idleOf } from "./night.ts";
import { type Driver, quiet } from "./run.ts";

// The runner's round and settled, as packages/runner/main.ts builds them: a round reads the queue when it starts, rounds
// chain on inFlight, and settled waits out every round in flight and fires none itself.
function runnerOf(queue: string[], ran: string[]) {
	let inFlight: Promise<void> = Promise.resolve();
	const roundIn = async () => {
		const due = queue.splice(0);
		for (const t of due) {
			await new Promise((r) => setTimeout(r, 5));
			ran.push(t);
		}
	};
	return {
		round: () => (inFlight = inFlight.then(roundIn, roundIn)),
		async settled() {
			for (let p = inFlight; ; p = inFlight) {
				await p;
				if (p === inFlight) return;
			}
		},
	};
}

test("2.08: a task control opens after the runner's round at one instant runs before the driver's quiet returns", async () => {
	const queue: string[] = [];
	const ran: string[] = [];
	const runner = runnerOf(queue, ran);
	// The runner's tick at this instant: its round finds nothing yet.
	await runner.round();
	// Control's tick at the same instant opens the task, and control is settled once its tick's work is done.
	const tick = new Promise<void>((r) => setTimeout(() => (queue.push("gm.launch_tests #2"), r()), 10));
	// mains/runner.ts's answer after its clock.advanceTo, which fires no tick here: the runner's tick already ran.
	const settled = { control: async () => tick, runner: async () => (await runner.round(), await runner.settled(), true) };
	const d = { procs: [], idle: idleOf({ settled: (main) => settled[main](), idle: async () => true }), quietMs: 5_000 } as unknown as Driver;
	assert.equal(await quiet(d), null);
	assert.deepEqual(ran, ["gm.launch_tests #2"], "the step would read the log before the GM's session on the delivery ran");
});
