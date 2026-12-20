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
import { QUESTIONS, questionText } from "./night.ts";
import { verdictOf } from "./report.ts";
import { type Driver, portHeld, runSteps, startMain } from "./run.ts";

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

// The test's own open questions: QUESTIONS holds none since lane R3a7 deleted its last key (L57).
const ASKED = { "deploy-path": { preview: "Which process previews a commit? Recommended: the executor's preview port." }, signups: "Who records a first address? Recommended: control's /signup." };

test("a seeded step is never a pass: its row names the owner question its state waits for, and the night fails; nor is a step that cites nothing", async () => {
	const clock = offsetClock(join(mkdtempSync(join(tmpdir(), "driver-")), "offset"));
	const d: Driver = { clock, procs: [], maxJump: 6 * HOUR, idle: async () => true, cron: [], questions: ASKED };
	const steps = await runSteps(d, [
		{ name: "Preview", at: HOUR, act: async () => ["revision pilot-web--0123456789ab"], seeded: "deploy-path/preview" },
		{ name: "Release", at: 2 * HOUR, act: async () => ["release.deployed general:9"] },
		{ name: "Rollback", at: 3 * HOUR, act: async () => [] },
		{ name: "Signup", at: 4 * HOUR, act: async () => ["contact.recorded general:4"], seeded: "signups" },
	]);
	assert.deepEqual(steps.map((s) => [s.name, s.verdict, s.evidence]), [["Preview", "seeded", ["revision pilot-web--0123456789ab"]], ["Release", "pass", ["release.deployed general:9"]], ["Rollback", "fail", []], ["Signup", "seeded", ["contact.recorded general:4"]]]);
	assert.deepEqual(steps[0]!.failures, [`seeded until owner question deploy-path/preview: ${questionText("deploy-path/preview", ASKED)}`]);
	assert.match(steps[0]!.failures[0]!, /: Which process previews a commit\? Recommended: the executor's preview port\.$/);
	assert.deepEqual(steps[3]!.failures, [`seeded until owner question signups: ${ASKED.signups}`]);
	assert.deepEqual(steps[2]!.failures, ["the step cites no evidence"], "a step that cites nothing is no pass");
	assert.equal(verdictOf({ commit: "c", started_at: clock.now(), steps, drills: [], wall_ms: 0 }), "fail");
});

test("a seeded step that names no open question fails, and QUESTIONS holds none", async () => {
	const clock = offsetClock(join(mkdtempSync(join(tmpdir(), "driver-")), "offset"));
	const d: Driver = { clock, procs: [], maxJump: 6 * HOUR, idle: async () => true, cron: [], questions: ASKED };
	const steps = await runSteps(d, [
		{ name: "Answered", at: HOUR, act: async () => ["revision pilot-web--0123456789ab"], seeded: "deploy-path/connector-rows" },
		{ name: "Group", at: 2 * HOUR, act: async () => ["revision pilot-web--0123456789ab"], seeded: "deploy-path" },
	]);
	assert.deepEqual(steps.map((s) => [s.name, s.verdict, s.failures]), [["Answered", "fail", ["no owner question deploy-path/connector-rows is open"]], ["Group", "fail", ["no owner question deploy-path is open"]]]);
	assert.deepEqual(QUESTIONS, {});
	assert.throws(() => questionText("deploy-path/connector-rows"), /no owner question deploy-path\/connector-rows is open/);
});

test("the clock lands on each stop, and a cron runs first at its own offset", async () => {
	const clock = offsetClock(join(mkdtempSync(join(tmpdir(), "driver-")), "offset"));
	const t0 = clock.nowMs();
	const minutes = (t: number) => Math.round((t - t0) / 60_000);
	const landed: number[] = [];
	const ran: number[] = [];
	const d: Driver = {
		clock: { ...clock, advanceTo: async (t) => (landed.push(minutes(Date.parse(t))), clock.advanceTo(t)) },
		procs: [],
		idle: async () => true,
		maxJump: HOUR,
		stops: [t0 + 90 * 60_000],
		cron: [{ name: "reconcile", every: 2 * HOUR, first: 150 * 60_000, run: async () => ran.push(minutes(clock.nowMs())) }],
	};
	await runSteps(d, [{ name: "end", at: 3 * HOUR, act: async () => [] }]);
	assert.deepEqual(landed, [60, 90, 150, 180]);
	assert.deepEqual(ran, [150]);
});

test("a port is held while any socket has it as its local port, and only then", () => {
	const table = join(mkdtempSync(join(tmpdir(), "tcp-")), "tcp");
	writeFileSync(table, "  sl  local_address rem_address   st tx_queue rx_queue\n   0: 0100007F:D5F0 0100007F:D5EE 06 00000000:00000000\n");
	assert.equal(portHeld(54768, table), true, "a client socket in TIME_WAIT holds its local port");
	assert.equal(portHeld(54766, table), false, "the remote end's port is not held here");
	assert.equal(portHeld(54767, table), false);
});

test("a main that dies before it is ready is named", async () => {
	const dir = mkdtempSync(join(tmpdir(), "driver-"));
	await assert.rejects(startMain({ name: "stub", file: STUB, env: { STUB_FAIL: "1", OFFICE_CLOCK_FILE: join(dir, "offset") }, logs: dir, readyMs: 5000 }), /stub exited \(3\) before it was ready/);
});
