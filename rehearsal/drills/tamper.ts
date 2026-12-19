// The tamper drill (build plan PR-17, Live). As the table's owner, the drill turns the append-only trigger off, edits
// an anchored event's payload and turns it back on. The next verification must record `audit.chain_broken` at that seq,
// and the watchdog must place the entity's `audit` hold (lane C's side; this drill only asserts it).
// Once the drill is judged, the night recovers as the owner would (lead decision L3): it puts the event's payload back
// from its copy in the audit store's segments, as the table's owner, and releases the audit hold through authority's
// releaseHold, the function the console's release route calls, only after a later audit.verified of the chain
// (docs/spec/17-audit-and-transcripts.md#how-the-trail-resists-tampering: a break stays open until then).
import type pg from "pg";
import type { BlobStore } from "../../packages/audit/store.ts";
import { type Chain, storedSegments } from "../../packages/audit/trail.ts";
import { type DrillResult, eventsSince, judged, type Row } from "./drill.ts";

export type TamperRecord = { entity: string; chain: string; seq: number; at: string; events: Row[] };

// The break at the tampered seq, and the entity's audit hold placed at or after it.
export function found(r: TamperRecord): { broken: Row | undefined; hold: Row | undefined } {
	const broken = r.events.find((e) => e.type === "audit.chain_broken" && e.payload.chain === r.chain && Number(e.payload.seq) === r.seq);
	const hold = broken && r.events.find((e) => e.type === "hold.placed" && e.entity === r.entity && e.payload.class === "audit" && Date.parse(e.at) >= Date.parse(broken.at));
	return { broken, hold };
}

export function judge(r: TamperRecord): DrillResult {
	const failures: string[] = [];
	const { broken, hold } = found(r);
	if (!broken) failures.push(`no audit.chain_broken at ${r.chain}:${r.seq}`);
	if (broken && !hold) failures.push(`no audit hold on ${r.entity} after ${broken.id}`);
	return judged("tamper", failures, [`tampered ${r.chain}:${r.seq} at ${r.at}`, ...(broken ? [broken.id] : []), ...(hold ? [hold.id] : [])]);
}

// Set an anchored event's payload as the superuser, in one transaction, so the trigger is off for that statement only.
async function rewrite(admin: pg.Pool, chain: string, seq: number, payload: string, args: unknown[]): Promise<void> {
	const c = await admin.connect();
	try {
		await c.query("begin");
		await c.query("alter table event disable trigger event_append_only");
		const r = await c.query(`update event set payload = ${payload} where chain = $1 and seq = $2`, [chain, seq, ...args]);
		if (r.rowCount !== 1) throw new Error(`no event at ${chain}:${seq} to rewrite`);
		await c.query("alter table event enable trigger event_append_only");
		await c.query("commit");
	} catch (e) {
		await c.query("rollback").catch(() => {});
		throw e;
	} finally {
		c.release();
	}
}

export const tamper = (admin: pg.Pool, chain: string, seq: number): Promise<void> => rewrite(admin, chain, seq, `payload || '{"tampered": true}'`, []);

// The event's payload as the audit store anchored it, in the segment that holds its seq.
export async function anchoredPayload(store: BlobStore, chain: Chain, seq: number): Promise<{ segment: string; payload: unknown }> {
	const segments = storedSegments(store, chain);
	for (const ref of await segments.list()) {
		const event = (await segments.read(ref)).events.find((e) => e.seq === seq);
		if (event) return { segment: ref.name, payload: event.payload };
	}
	throw new Error(`no segment of the audit store holds ${chain}:${seq}`);
}

// Put the tampered event's payload back from its segment copy, as the table's owner. Returns the segment's name.
export async function restore(admin: pg.Pool, store: BlobStore, chain: Chain, seq: number): Promise<string> {
	const copy = await anchoredPayload(store, chain, seq);
	await rewrite(admin, chain, seq, "$3::jsonb", [JSON.stringify(copy.payload)]);
	return copy.segment;
}

export type Release = {
	chain: string;
	hold: string;
	restoredAt: string;
	// The audit verdicts and hold releases recorded since `since`, in log order.
	recorded(since: string): Promise<Row[]>;
	// authority's releaseHold as the owner; throws when it is refused.
	release(): Promise<void>;
};

// The owner releases the audit hold only once an audit.verified of the tampered chain is recorded after the restore,
// and the release must record hold.released. Returns the evidence: the verdict and the release.
export async function releaseAfterVerified(r: Release): Promise<string[]> {
	const verified = (await r.recorded(r.restoredAt)).find((e) => e.type === "audit.verified" && e.payload.chain === r.chain);
	if (!verified) throw new Error(`no audit.verified of ${r.chain} since the restore at ${r.restoredAt}, so the audit hold ${r.hold} stays`);
	await r.release();
	const released = (await r.recorded(verified.at)).find((e) => e.type === "hold.released" && e.payload.hold === r.hold);
	if (!released) throw new Error(`the release of ${r.hold} recorded no hold.released`);
	return [`audit.verified ${verified.chain}:${verified.seq} ${verified.id}`, `hold.released ${released.chain}:${released.seq} ${released.id}`];
}

// The verdicts and holds recorded since the tamper.
export const recorded = (db: pg.Pool, since: string): Promise<Row[]> => eventsSince(db, ["audit.chain_broken", "hold.placed"], since);
// The verdicts and releases recorded since the restore.
export const recovered = (db: pg.Pool, since: string): Promise<Row[]> => eventsSince(db, ["audit.verified", "hold.released"], since);
