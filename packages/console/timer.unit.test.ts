// The owner-minute clock the batch page runs: only active, visible time on an open item counts, per item, across a
// reload. The verifier's case: open the batch, come back six hours later, reload and clear, must not record hours.
import assert from "node:assert/strict";
import { test } from "node:test";
import { clocks, IDLE_MS, itemClock, minutesOf } from "./static/timer.js";

const S = 1000;
// Tick once a second from `from` for `seconds`, with input at the times in `inputs`.
function run(c: ReturnType<typeof itemClock>, from: number, seconds: number, inputs: (t: number) => boolean = () => false, visible = true) {
	for (let t = from; t <= from + seconds * S; t += S) {
		if (inputs(t)) c.input(t);
		c.tick(t, visible);
	}
}
const memory = () => {
	const m = new Map<string, string>();
	return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

test("an item opened, then left idle for six hours, counts at most the idle allowance: one minute", () => {
	const c = itemClock();
	c.input(0);
	run(c, 0, 6 * 3600);
	assert.equal(c.seconds, IDLE_MS / S);
	assert.equal(minutesOf(c.seconds), 1);
});

test("two and a half minutes of work count three minutes, and a hidden tab counts nothing", () => {
	const c = itemClock();
	run(c, 0, 150, (t) => t % (10 * S) === 0);
	assert.equal(c.seconds, 150);
	assert.equal(minutesOf(c.seconds), 3);
	run(c, 151 * S, 600, (t) => t % (10 * S) === 0, false);
	assert.equal(c.seconds, 150, "hidden");
});

test("a gap between ticks, from a sleeping machine or a throttled timer, credits one tick at most", () => {
	const c = itemClock();
	c.input(0);
	c.tick(0, true);
	c.input(6 * 3600 * S);
	c.tick(6 * 3600 * S, true);
	assert.equal(c.seconds, 1);
});

test("a reload keeps the item's count and adds nothing until the owner acts", () => {
	const store = memory();
	const a = clocks(store);
	run(a.of("ox_a"), 0, 90, (t) => t % (5 * S) === 0);
	a.save("ox_a");
	const after = clocks(store);
	assert.equal(after.of("ox_a").seconds, 90);
	run(after.of("ox_a"), 10 * 3600 * S, 3600);
	assert.equal(after.of("ox_a").seconds, 90, "six hours away and a reload add nothing");
});

test("each item has its own count, which starts at zero and ends when the item is cleared", () => {
	const store = memory();
	const all = clocks(store);
	run(all.of("ox_a"), 0, 240, (t) => t % (5 * S) === 0);
	all.save("ox_a");
	all.clear("ox_a");
	assert.equal(all.of("ox_b").seconds, 0, "the next item starts at zero");
	assert.equal(clocks(store).of("ox_a").seconds, 0, "a cleared item's count is gone");
	run(all.of("ox_b"), 300 * S, 30, (t) => t % (5 * S) === 0);
	assert.equal(minutesOf(all.of("ox_b").seconds), 1);
});
