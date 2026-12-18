// The job's paged verification answers as spec/audit/chain.ts's verify does: every tampering case of the model, the
// purge cases, and many random tamperings of a longer log with random segment sizes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { copy, fixtureLog, rehashFrom, TAMPERINGS } from "../../spec/audit/cases.ts";
import { append, type Checkpoint, type Event, hashOf, ORIGIN, purge, type Segment, segments, verify } from "../../spec/audit/chain.ts";
import { arrayLog, arraySegments, verifyChain } from "./verify.ts";

const log = fixtureLog();
const segs = segments(log.slice(0, 15), 5);
const both = async (l: Event[], s: Segment[], start: Checkpoint = ORIGIN) => {
	let model: unknown;
	try {
		model = verify(l, s, start);
	} catch {
		model = "throws";
	}
	return { model, port: model === "throws" ? "throws" : await verifyChain(arrayLog(l, 3), arraySegments(s), start) };
};

test("each tampering case of the model gets the model's reason and seq", async () => {
	for (const [name, make, reason, seq] of TAMPERINGS) {
		const { model, port } = await both(make(log), segs);
		assert.deepEqual(port, model, name);
		assert.deepEqual(port, { reason, seq }, name);
	}
});

test("an intact log, the unanchored-tail blind spot, segment holes and a wrong segment head agree with the model", async () => {
	assert.equal(await verifyChain(arrayLog(log), arraySegments(segs)), null);
	const tail = rehashFrom(copy(log).map((e, i) => (i === 17 ? { ...e, payload: { amount_cents: 1 } } : e)), 17);
	assert.equal(await verifyChain(arrayLog(tail), arraySegments(segs)), null, "a rewrite after the last segment passes, as the model says");
	assert.deepEqual(await verifyChain(arrayLog(log), arraySegments(segments(tail, 5))), { seq: 18, reason: "segment_mismatch" }, "the next segment anchors it");
	assert.deepEqual((await both(log, [segs[0]!, segs[2]!])).port, verify(log, [segs[0]!, segs[2]!]));
	const bad = segs.map((s) => structuredClone(s));
	bad[1]!.head_hash = bad[0]!.head_hash;
	assert.deepEqual((await both(log, bad)).port, { seq: 10, reason: "segment_mismatch" });
});

test("after a purge the port verifies from the checkpoint, and catches the checkpoint cases the model catches", async () => {
	const { log: kept, checkpoint } = purge(log, segs, 10);
	const wrong = { seq: 10, hash: log[3]!.hash };
	for (const [l, s, start] of [
		[kept, segs, checkpoint],
		[kept, segs.slice(2), checkpoint],
		[kept, segs, wrong],
		[kept, segs.slice(2), wrong],
		[log.slice(12), segs, { seq: 12, hash: log[11]!.hash }],
		[log, segs, checkpoint],
	] as [Event[], Segment[], Checkpoint][]) {
		const { model, port } = await both(l, s, start);
		assert.deepEqual(port, model);
	}
});

test("1,000 random tamperings of a 60-event log with random segments agree with the model", async () => {
	let seed = 7;
	const rnd = (n: number) => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31), seed % n);
	let base: Event[] = [];
	for (let i = 0; i < 60; i++) base = append(base, { ...log[i % 20]!, id: `evt_${String(i).padStart(4, "0")}`, payload: { amount_cents: i } });
	for (let trial = 0; trial < 1000; trial++) {
		const anchored = rnd(61);
		let s = segments(base.slice(0, anchored), 1 + rnd(9));
		let l = copy(base);
		const at = rnd(60);
		switch (rnd(7)) {
			case 0: (l[at]!.payload as { amount_cents: number }).amount_cents = -1; break;
			case 1: (l[at]!.payload as { amount_cents: number }).amount_cents = -1; l = rehashFrom(l, at); break;
			case 2: l.splice(at, 1); break;
			case 3: l.splice(at, 1); l.forEach((e, i) => (e.seq = i + 1)); l = rehashFrom(l, at); break;
			case 4: l = l.slice(0, at); break;
			case 5: l[at]!.prev_hash = hashOf({ ...l[at]!, prev_hash: "0".repeat(64) }); break;
			case 6: if (s.length > 1) s = s.filter((_, i) => i !== rnd(s.length)); break;
		}
		const start = rnd(3) === 0 && s.length > 1 ? purge(base, s, s[0]!.to_seq) : null;
		const { model, port } = await both(start ? l.filter((e) => e.seq > start.checkpoint.seq) : l, s, start?.checkpoint);
		assert.deepEqual(port, model, `trial ${trial}`);
	}
});
