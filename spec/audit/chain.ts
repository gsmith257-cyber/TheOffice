// Reference model for the audit trail in docs/spec/17-audit-and-transcripts.md.
// Pure functions: canonical JSON, the hash chain, segments and verification.
// packages/core must produce the same hashes for the same events.
import { createHash } from "node:crypto";

// Every field of the event envelope in docs/spec/03-domain-model.md, except the chain's
// own fields. The database assigns `at` and `actor`, so a golden test hashes stored rows.
export type EventBody = {
	id: string;
	type: string;
	at: string;
	entity: string;
	business: string | null;
	actor: string;
	correlation: string | null;
	causation: string | null;
	policy_version: string;
	external_ref: string | null;
	payload: unknown;
};
export type Event = EventBody & { seq: number; prev_hash: string; hash: string };

// A segment is one write-once blob in the audit store: a contiguous run of events
// and the chain head after the last of them.
export type Segment = { from_seq: number; to_seq: number; head_hash: string; events: Event[] };

export type Break = {
	seq: number;
	reason: "seq_gap" | "prev_mismatch" | "hash_mismatch" | "segment_gap" | "segment_mismatch" | "missing_after_anchor";
};

export const GENESIS = "0".repeat(64);

// Canonical JSON: object keys sorted by code point, no whitespace, integers only.
// Money is integer cents, so a fractional number is a bug, not data.
export function canonical(v: unknown): string {
	if (v === null) return "null";
	if (typeof v === "boolean") return v ? "true" : "false";
	if (typeof v === "string") return JSON.stringify(v);
	if (typeof v === "number") {
		if (!Number.isSafeInteger(v)) throw new Error(`canonical: ${v} is not a safe integer`);
		return String(v);
	}
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (typeof v === "object") {
		const keys = Object.keys(v as object).sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
	}
	throw new Error(`canonical: unsupported value of type ${typeof v}`);
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

export function hashOf(e: Omit<Event, "hash">): string {
	const { prev_hash, ...rest } = e;
	return sha256(`${prev_hash}\n${canonical(rest)}`);
}

export function append(log: readonly Event[], body: EventBody): Event[] {
	const last = log[log.length - 1];
	const unsigned = { ...body, seq: last ? last.seq + 1 : 1, prev_hash: last ? last.hash : GENESIS };
	return [...log, { ...unsigned, hash: hashOf(unsigned) }];
}

// Cut segments of at most `size` events, as the audit job does every segment interval.
export function segments(log: readonly Event[], size: number): Segment[] {
	const out: Segment[] = [];
	for (let i = 0; i < log.length; i += size) {
		const events = log.slice(i, i + size).map((e) => ({ ...e }));
		out.push({ from_seq: events[0].seq, to_seq: events[events.length - 1].seq, head_hash: events[events.length - 1].hash, events });
	}
	return out;
}

// Verify the database log against itself and against the write-once segments.
// Returns the first break, or null. A log can extend past the last segment:
// those events are not yet anchored.
export function verify(log: readonly Event[], segs: readonly Segment[]): Break | null {
	for (let i = 0; i < log.length; i++) {
		const e = log[i];
		if (e.seq !== i + 1) return { seq: i + 1, reason: "seq_gap" };
		if (e.prev_hash !== (i === 0 ? GENESIS : log[i - 1].hash)) return { seq: e.seq, reason: "prev_mismatch" };
		const { hash, ...unsigned } = e;
		if (hashOf(unsigned) !== hash) return { seq: e.seq, reason: "hash_mismatch" };
	}
	let next = 1;
	for (const s of segs) {
		if (s.from_seq !== next || s.events.length !== s.to_seq - s.from_seq + 1) return { seq: next, reason: "segment_gap" };
		if (log.length < s.to_seq) return { seq: log.length + 1, reason: "missing_after_anchor" };
		for (const a of s.events) {
			const b = log[a.seq - 1];
			if (canonical(a) !== canonical(b)) return { seq: a.seq, reason: "segment_mismatch" };
		}
		if (log[s.to_seq - 1].hash !== s.head_hash) return { seq: s.to_seq, reason: "segment_mismatch" };
		next = s.to_seq + 1;
	}
	return null;
}

// After a point-in-time restore the database can end before the last anchored
// event. Rebuild the missing tail from the segments before writes resume.
export function restore(log: readonly Event[], segs: readonly Segment[]): Event[] {
	const out = log.map((e) => ({ ...e }));
	for (const s of segs) for (const e of s.events) if (e.seq === out.length + 1) out.push({ ...e });
	return out;
}

// Transcript retention: a transcript is write-once until `retentionDays`, then the
// purge job deletes it unless a legal hold keeps it.
export function transcriptAction(ageDays: number, held: boolean, retentionDays: number): "keep" | "purge" {
	return ageDays >= retentionDays && !held ? "purge" : "keep";
}
export function deleteAllowed(ageDays: number, held: boolean, retentionDays: number): boolean {
	return ageDays >= retentionDays && !held;
}
