// The tamper drill (build plan PR-17, Live). As the table's owner, the drill turns the append-only trigger off, edits
// an anchored event's payload and turns it back on. The next verification must record `audit.chain_broken` at that seq,
// and the watchdog must place the entity's `audit` hold (lane C's side; this drill only asserts it).
import type pg from "pg";
import { type DrillResult, judged, type Row } from "./drill.ts";

export type TamperRecord = { entity: string; chain: string; seq: number; at: string; events: Row[] };

export function judge(r: TamperRecord): DrillResult {
	const failures: string[] = [];
	const broken = r.events.find((e) => e.type === "audit.chain_broken" && e.payload.chain === r.chain && Number(e.payload.seq) === r.seq);
	if (!broken) failures.push(`no audit.chain_broken at ${r.chain}:${r.seq}`);
	const hold = broken && r.events.find((e) => e.type === "hold.placed" && e.entity === r.entity && e.payload.class === "audit" && Date.parse(e.at) >= Date.parse(broken.at));
	if (broken && !hold) failures.push(`no audit hold on ${r.entity} after ${broken.id}`);
	return judged("tamper", failures, [`tampered ${r.chain}:${r.seq} at ${r.at}`, ...(broken ? [broken.id] : []), ...(hold ? [hold.id] : [])]);
}

// Edit an anchored event as the superuser, in one transaction, so the trigger is off for that statement only.
export async function tamper(admin: pg.Pool, chain: string, seq: number): Promise<void> {
	const c = await admin.connect();
	try {
		await c.query("begin");
		await c.query("alter table event disable trigger event_append_only");
		const r = await c.query("update event set payload = payload || '{\"tampered\": true}' where chain = $1 and seq = $2", [chain, seq]);
		if (r.rowCount !== 1) throw new Error(`no event at ${chain}:${seq} to tamper with`);
		await c.query("alter table event enable trigger event_append_only");
		await c.query("commit");
	} catch (e) {
		await c.query("rollback").catch(() => {});
		throw e;
	} finally {
		c.release();
	}
}

// The verdicts and holds recorded since the tamper.
export async function recorded(db: pg.Pool, since: string): Promise<Row[]> {
	const r = await db.query(
		`select id, chain, seq::int as seq, type, to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, entity, payload from event
		where type in ('audit.chain_broken', 'hold.placed') and at >= $1 order by chain, seq`,
		[since],
	);
	return r.rows;
}
