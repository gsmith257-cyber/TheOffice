// The driver's step machinery with a stand-in main: steps run in order at their virtual times, the clock jumps only
// when the main is idle, cron tasks run at their cadence, a failing step fails alone, and missing or dying mains are
// clear errors.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { offsetClock } from "./clock.ts";
import { type Driver, missingMains, runSteps, startMain } from "./run.ts";

const HOUR = 3_600_000;
const STUB = fileURLToPath(new URL("./test/stub-main.ts", import.meta.url));

test("steps run at their virtual times, after the main has caught up, with cron tasks on their cadence", async () => {
	const dir = mkdtempSync(join(tmpdir(), "driver-"));
	const env = { OFFICE_CLOCK_FILE: join(dir, "offset"), STUB_SEEN: join(dir, "seen"), STUB_BUSY: join(dir, "busy") };
	writeFileSync(env.STUB_BUSY, "0");
	const clock = offsetClock(env.OFFICE_CLOCK_FILE);
	const main = await startMain({ name: "stub", file: STUB, env, logs: join(dir, "logs") });
	try {
		const crons: number[] = [];
		const d: Driver = { clock, procs: [main], maxJump: 6 * HOUR, idle: async () => readFileSync(env.STUB_BUSY, "utf8") === "0", cron: [{ name: "segments", every: 12 * HOUR, run: async () => crons.push(clock.nowMs()) }] };
		const t0 = clock.nowMs();
		const steps = await runSteps(d, [
			{ name: "Signup", at: 26 * HOUR, act: async () => [`seen ${readFileSync(env.STUB_SEEN, "utf8")}`] },
			{ name: "Research memo", at: 2 * HOUR, act: async () => ["evt_a"] },
			{ name: "Charge", at: 30 * HOUR, act: async () => Promise.reject(new Error("no charge recorded")) },
		]);
		assert.deepEqual(steps.map((s) => [s.name, s.verdict]), [["Research memo", "pass"], ["Signup", "pass"], ["Charge", "fail"]]);
		assert.ok(Date.parse(steps[1]!.virtual_at) >= t0 + 26 * HOUR);
		const seen = Date.parse(steps[1]!.evidence[0]!.slice(5));
		assert.ok(seen >= t0 + 25 * HOUR, `the main ticked up to the step's hour before it ran: ${new Date(seen).toISOString()}`);
		assert.deepEqual(steps[2]!.failures, ["no charge recorded"]);
		assert.deepEqual(crons.map((t) => Math.round((t - t0) / HOUR)), [12, 24]);
	} finally {
		await main.stop();
	}
});

test("a missing main and a main that dies are named", async () => {
	assert.deepEqual(missingMains("/nonexistent", { executor: { file: "packages/executor/main.ts", lane: "A" } }), [
		"the night needs the executor main at packages/executor/main.ts, lane A's, which is not in this tree; it lands at the combine",
	]);
	const dir = mkdtempSync(join(tmpdir(), "driver-"));
	await assert.rejects(startMain({ name: "stub", file: STUB, env: { STUB_FAIL: "1", OFFICE_CLOCK_FILE: join(dir, "offset") }, logs: dir, readyMs: 5000 }), /stub exited \(3\) before it was ready/);
});
