import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Instant } from "../packages/core/treasury/keys.ts";
import { executorClock, loopClock, offsetClock, parkedSleep, readOffset } from "./clock.ts";

const HOUR = 3_600_000;
const iso = (t: number) => new Date(t).toISOString() as Instant;
const offsetFile = () => join(mkdtempSync(join(tmpdir(), "clock-")), "offset");

test("the offset only moves forward", async () => {
	const file = offsetFile();
	const c = offsetClock(file);
	assert.equal(readOffset(file), 0);
	const t0 = c.nowMs();
	await c.advanceTo(iso(t0 + 48 * HOUR));
	const ahead = readOffset(file);
	assert.ok(ahead >= 48 * 3600 && ahead <= 48 * 3600 + 2, `offset ${ahead}`);
	await c.advanceTo(iso(t0 + 24 * HOUR));
	assert.equal(readOffset(file), ahead);
	assert.ok(c.nowMs() >= t0 + 48 * HOUR);
	assert.ok(Date.parse(loopClock(c).now()) >= t0 + 48 * HOUR);
	assert.ok(executorClock(c).now() >= t0 + 48 * HOUR);
});

test("advanceTo wakes the sleepers and timers due before the target, in order", async () => {
	const c = offsetClock(offsetFile());
	const t0 = c.nowMs();
	const woke: string[] = [];
	let late = false;
	const stop = c.every(HOUR / 2, () => woke.push("tick"));
	void c.sleep(0.75 * HOUR).then(() => woke.push("sleep 45m"));
	void c.sleep(1.75 * HOUR).then(() => woke.push("sleep 105m"));
	const last = c.sleep(3 * HOUR).then(() => (late = true));
	await c.advanceTo(iso(t0 + 2 * HOUR + 10_000));
	assert.deepEqual(woke, ["tick", "sleep 45m", "tick", "tick", "sleep 105m", "tick"]);
	assert.equal(late, false);
	stop();
	await c.advanceTo(iso(t0 + 4 * HOUR));
	await last;
	assert.equal(late, true);
	assert.equal(woke.filter((w) => w === "tick").length, 4);
});

test("two processes reading one file agree, and a jump in one wakes the other's sleepers", async () => {
	const file = offsetFile();
	const c = offsetClock(file);
	const child = join(mkdtempSync(join(tmpdir(), "clock-child-")), "child.mts");
	writeFileSync(
		child,
		[
			`import { offsetClock } from ${JSON.stringify(new URL("./clock.ts", import.meta.url).pathname)};`,
			"const c = offsetClock(process.argv[2]);",
			"const woke = c.sleep(3_600_000);",
			'console.log("ready");',
			"await woke;",
			"const w = Date.now(), v = c.nowMs(), w2 = Date.now();",
			"console.log(JSON.stringify({ lo: v - w2, hi: v - w }));",
		].join("\n"),
	);
	const { NODE_TEST_CONTEXT: _, ...env } = process.env;
	const p = spawn(process.execPath, [child, file], { env, stdio: ["ignore", "pipe", "inherit"] });
	let out = "";
	const ready = new Promise<void>((resolve) =>
		p.stdout.on("data", (d: Buffer) => {
			out += d.toString();
			if (out.includes("ready")) resolve();
		}),
	);
	const exited = new Promise<number | null>((resolve) => p.on("exit", resolve));
	const guard = setTimeout(() => p.kill(), 10_000);
	await ready;
	await c.advanceTo(iso(c.nowMs() + 2 * HOUR));
	const code = await exited;
	clearTimeout(guard);
	assert.equal(code, 0, `the child did not wake: ${out}`);
	const seen = JSON.parse(out.split("\n")[1] ?? "") as { lo: number; hi: number };
	const offset = readOffset(file) * 1000;
	assert.ok(offset >= 2 * HOUR);
	assert.ok(seen.lo <= offset && offset <= seen.hi, `child saw ${JSON.stringify(seen)}, file holds ${offset}`);
});

test("each process publishes its earliest sleep beside the offset, but not its repeating timers", async () => {
	const file = offsetFile();
	const c = offsetClock(file);
	const stop = c.every(HOUR, () => undefined);
	assert.equal(parkedSleep(file), null, "a repeating timer is not work parked on the clock");
	const t = c.nowMs();
	const woke = c.sleep(2 * HOUR);
	const later = c.sleep(5 * HOUR);
	const due = parkedSleep(file);
	assert.ok(due !== null && due >= t + 2 * HOUR && due < t + 2 * HOUR + 1000, `published ${due}`);
	await c.advanceTo(iso(t + 3 * HOUR));
	await woke;
	const next = parkedSleep(file);
	assert.ok(next !== null && next >= t + 5 * HOUR && next < t + 5 * HOUR + 1000, "the next sleep is published once the first wakes");
	await c.advanceTo(iso(t + 6 * HOUR));
	await later;
	assert.equal(parkedSleep(file), null, "no sleep is parked once both woke");
	stop();
	writeFileSync(`${file}.sleep.999999999`, "1");
	assert.equal(parkedSleep(file), null, "a file a process that has exited left is not read");
});
