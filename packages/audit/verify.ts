// The audit job's verification: spec/audit/chain.ts's `verify`, ported to read a chain of any length in pages, so one
// million events never sit in memory at once. It returns the model's answer, reason and seq alike, for every case
// spec/audit/check.ts holds: verify.unit.test.ts runs both on each. Hashes and canonical JSON come from the model itself.
import { type Break, type Checkpoint, canonical, type Event, hashOf, ORIGIN, type Segment } from "../../spec/audit/chain.ts";

// A chain's retained log, in its stored order. `pages` yields it from the start; `slice(i, j)` returns the events at
// positions i to j - 1, which pass 2 asks for only once pass 1 has shown the log runs gapless from the checkpoint.
export interface LogSource {
	pages(): AsyncIterable<Event[]>;
	slice(from: number, to: number): Promise<Event[]>;
}

// The written segments, as the store lists them, and each one's content. `to_seq` comes from the blob's name.
export type SegmentRef = { name: string; to_seq: number };
export interface SegmentSource {
	list(): Promise<SegmentRef[]>;
	read(ref: SegmentRef): Promise<Segment>;
}

// Read up to `ahead` segments at once, in order, so a store far away costs its latency once per batch, not per blob.
async function* inOrder(src: SegmentSource, refs: SegmentRef[], ahead = 16): AsyncGenerator<Segment> {
	const pending: Promise<Segment>[] = [];
	let next = 0;
	while (next < refs.length || pending.length) {
		while (next < refs.length && pending.length < ahead) pending.push(src.read(refs[next++]!));
		yield await pending.shift()!;
	}
}

export async function verifyChain(log: LogSource, segs: SegmentSource, start: Checkpoint = ORIGIN): Promise<Break | null> {
	const refs = await segs.list();
	const anchorRef = refs.find((s) => s.to_seq === start.seq);
	if (anchorRef) {
		const anchor = await segs.read(anchorRef);
		if (anchor.to_seq === start.seq && anchor.head_hash !== start.hash) return { seq: start.seq, reason: "checkpoint_mismatch" };
	}
	// Pass 1: the log against itself.
	let n = 0;
	let prev = start.hash;
	for await (const page of log.pages())
		for (const e of page) {
			if (e.seq !== start.seq + n + 1) return { seq: start.seq + n + 1, reason: "seq_gap" };
			if (e.prev_hash !== prev) return { seq: e.seq, reason: "prev_mismatch" };
			const { hash, ...unsigned } = e;
			if (hashOf(unsigned) !== hash) return { seq: e.seq, reason: "hash_mismatch" };
			prev = hash;
			n++;
		}
	const last = start.seq + n;
	// Pass 2: every segment against the log. Position p holds seq start.seq + p + 1 now.
	const at = async (seq: number): Promise<Event | undefined> => (seq > start.seq && seq <= last ? (await log.slice(seq - start.seq - 1, seq - start.seq))[0] : undefined);
	let next = 1;
	let first = true;
	for await (const s of inOrder(segs, refs)) {
		if (first) next = s.from_seq <= start.seq + 1 ? s.from_seq : 1;
		first = false;
		if (s.from_seq !== next || s.events.length !== s.to_seq - s.from_seq + 1) return { seq: next, reason: "segment_gap" };
		next = s.to_seq + 1;
		if (s.to_seq <= start.seq) continue;
		if (s.from_seq <= start.seq) return { seq: start.seq, reason: "checkpoint_mismatch" };
		if (last < s.to_seq) return { seq: last + 1, reason: "missing_after_anchor" };
		const rows = await log.slice(s.from_seq - start.seq - 1, s.to_seq - start.seq);
		for (const a of s.events) {
			const b = a.seq >= s.from_seq && a.seq <= s.to_seq ? rows[a.seq - s.from_seq] : await at(a.seq);
			if (!b || canonical(a) !== canonical(b)) return { seq: a.seq, reason: "segment_mismatch" };
		}
		if (rows[s.to_seq - s.from_seq]?.hash !== s.head_hash) return { seq: s.to_seq, reason: "segment_mismatch" };
	}
	return null;
}

// An in-memory log and segment set, for the model's own fixtures.
export function arrayLog(log: readonly Event[], page = 7): LogSource {
	return {
		async *pages() {
			for (let i = 0; i < log.length; i += page) yield log.slice(i, i + page) as Event[];
		},
		async slice(from, to) {
			return log.slice(from, to) as Event[];
		},
	};
}
export function arraySegments(segs: readonly Segment[]): SegmentSource {
	return {
		async list() {
			return segs.map((s, i) => ({ name: String(i), to_seq: s.to_seq }));
		},
		async read(ref) {
			return segs[Number(ref.name)]!;
		},
	};
}
