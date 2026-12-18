// The audit job's work on the trail (docs/spec/17-audit-and-transcripts.md#how-the-trail-resists-tampering, G-69):
// segments, verification against them, and the general chain's purge. It runs as office_audit, which reads `event` and
// appends only its own event types.
import pg from "pg";
import { newId } from "../core/ids.ts";
import { type Break, canonical, type Checkpoint, type Event, ORIGIN, type Segment } from "../../spec/audit/chain.ts";
import { type BlobStore, type Container, Refused, sha256 } from "./store.ts";
import { type LogSource, type SegmentSource, verifyChain } from "./verify.ts";

export const CHAINS = ["accounting", "general"] as const;
export type Chain = (typeof CHAINS)[number];

export type Ctx = { db: pg.Pool; store: BlobStore; entity: string };

const pad = (n: number) => String(n).padStart(12, "0");
export const segmentName = (chain: Chain, from: number, to: number) => `segments/${chain}/${pad(from)}-${pad(to)}.json`;
export const checkpointName = (seq: number) => `checkpoints/general/${pad(seq)}.json`;
// The marker a break leaves in its chain's container. infra/audit/main.json's alert rule fires on its Put Blob and emails
// the owner through the job's own action group, so the owner hears of a break even when control is what broke.
export const BREAKS = "breaks/";
export const breakName = (chain: Chain, br: Break) => `${BREAKS}${chain}/${pad(br.seq)}-${br.reason}.json`;
// Each chain's segments go to its own container; the general chain's checkpoints go to the accounting container.
const containerOf = (chain: Chain): Container => chain;

type Queryable = pg.Pool | pg.PoolClient;

// Append one of the audit job's own events, under the entity's latest policy version.
export async function append(db: Queryable, entity: string, type: string, payload: unknown, externalRef: string | null = null): Promise<number> {
	const r = await db.query(
		"select (append_event($1, $2, $3, null, (select id from policy_version where entity = $3 order by version desc limit 1), $4, null, null, null, $5)).seq",
		[newId("event"), type, entity, JSON.stringify(payload), externalRef],
	);
	return Number(r.rows[0].seq);
}

const COLUMNS = `id, chain, seq, type, to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, entity, business, actor, correlation,
	causation, policy_version, external_ref, payload, prev_hash, hash`;
// A stored row as the model's Event. The job hashes what it reads itself, so it trusts no database function.
const eventOf = (r: Record<string, unknown>): Event => ({ ...(r as Event), seq: Number(r.seq) });

// A chain's retained log in one snapshot: pages in seq order, and positions from the checkpoint, in cached chunks.
export function dbLog(c: pg.PoolClient, chain: Chain, start: Checkpoint, page = 10_000): LogSource {
	let chunk: { from: number; rows: Event[] } = { from: 0, rows: [] };
	return {
		async *pages() {
			let after = start.seq;
			for (;;) {
				const r = await c.query(`select ${COLUMNS} from event where chain = $1 and seq > $2 order by seq limit $3`, [chain, after, page]);
				if (!r.rows.length) return;
				const rows = r.rows.map(eventOf);
				after = rows[rows.length - 1]!.seq;
				yield rows;
			}
		},
		async slice(from, to) {
			if (from < chunk.from || to > chunk.from + chunk.rows.length) {
				const want = Math.max(to - from, page * 2);
				const r = await c.query(`select ${COLUMNS} from event where chain = $1 and seq > $2 and seq <= $3 order by seq`, [chain, start.seq + from, start.seq + from + want]);
				chunk = { from, rows: r.rows.map(eventOf) };
			}
			return chunk.rows.slice(from - chunk.from, to - chunk.from);
		},
	};
}

export function storedSegments(store: BlobStore, chain: Chain): SegmentSource {
	return {
		async list() {
			return (await store.list(containerOf(chain), `segments/${chain}/`)).map((b) => ({ name: b.name, to_seq: Number(/-(\d{12})\.json$/.exec(b.name)?.[1] ?? -1) }));
		},
		async read(ref) {
			const body = await store.get(containerOf(chain), ref.name);
			if (!body) throw new Error(`${ref.name} is listed and cannot be read`);
			return JSON.parse(body.toString("utf8")) as Segment;
		},
	};
}

// The checkpoint the retained general chain hangs from, as the accounting container holds it: the latest one written.
export async function anchoredCheckpoint(store: BlobStore): Promise<Checkpoint> {
	const all = await store.list("accounting", "checkpoints/general/");
	const latest = all[all.length - 1];
	if (!latest) return ORIGIN;
	const c = JSON.parse((await store.get("accounting", latest.name))!.toString("utf8"));
	return { seq: c.seq, hash: c.hash };
}

// Create a blob, or find the same bytes already there from an earlier run that stopped before it recorded the write.
async function createOnce(store: BlobStore, c: Container, name: string, body: Buffer): Promise<void> {
	try {
		await store.create(c, name, body);
	} catch (e) {
		if (!(e instanceof Refused && e.code === "exists")) throw e;
		const there = await store.get(c, name);
		if (!there || !there.equals(body)) throw new Error(`${c}/${name} exists with other content`);
	}
}

// The chain's next segment, read in one snapshot: every event after its last segment, up to the head. The last segment
// comes from the job's own `audit.segment_written` events; a blob a stopped run wrote and did not record is found by its
// first seq. The connection goes back before the caller writes anything, since the entry's pool has two and run()
// holds the other.
async function nextSegment(ctx: Ctx, chain: Chain): Promise<{ name: string; body: Buffer; events: Event[] } | null> {
	const c = await ctx.db.connect();
	try {
		await c.query("begin isolation level repeatable read read only");
		const recorded = await c.query(
			"select (payload ->> 'to_seq')::bigint as to_seq from event where chain = 'general' and type = 'audit.segment_written' and payload ->> 'chain' = $1 order by seq desc limit 1",
			[chain],
		);
		const floor = chain === "general" ? (await anchoredCheckpoint(ctx.store)).seq : 0;
		const from = Math.max(Number(recorded.rows[0]?.to_seq ?? 0), floor) + 1;
		const unrecorded = (await ctx.store.list(containerOf(chain), `segments/${chain}/${pad(from)}-`))[0];
		if (unrecorded) {
			const body = (await ctx.store.get(containerOf(chain), unrecorded.name))!;
			return { name: unrecorded.name, body, events: (JSON.parse(body.toString("utf8")) as Segment).events };
		}
		const events = (await c.query(`select ${COLUMNS} from event where chain = $1 and seq >= $2 order by seq`, [chain, from])).rows.map(eventOf);
		const head = events[events.length - 1];
		if (!head) return null;
		return { name: segmentName(chain, events[0]!.seq, head.seq), body: Buffer.from(canonical({ from_seq: events[0]!.seq, to_seq: head.seq, head_hash: head.hash, events })), events };
	} finally {
		// The snapshot is read only, so ending it either way is the same.
		await c.query("rollback").catch(() => {});
		c.release();
	}
}

// Anchor each chain's next segment and record it.
export async function writeSegments(ctx: Ctx): Promise<{ chain: Chain; from_seq: number; to_seq: number }[]> {
	const out = [];
	for (const chain of CHAINS) {
		const seg = await nextSegment(ctx, chain);
		if (!seg) continue;
		await createOnce(ctx.store, containerOf(chain), seg.name, seg.body);
		const head = seg.events[seg.events.length - 1]!;
		await append(ctx.db, ctx.entity, "audit.segment_written", { chain, from_seq: seg.events[0]!.seq, to_seq: head.seq, head_hash: head.hash, blob: seg.name, sha256: sha256(seg.body) });
		out.push({ chain, from_seq: seg.events[0]!.seq, to_seq: head.seq });
	}
	return out;
}

export type Verdict = { chain: Chain; break: Break | null; head_seq: number; checkpoint_seq: number };

// Verify each chain against its segments in one snapshot, from the anchored checkpoint, and record the verdict:
// `audit.verified`, or `audit.chain_broken` with the model's reason and seq. A checkpoint the database stores that
// differs from the anchored one is a break at that checkpoint, unless the purge is pending: the database is one purge
// behind and still holds the anchored head, because the purge stopped after its blob or was refused (writes frozen, a
// cited event). The retained chain then starts at the anchored checkpoint all the same, and the next purge finishes.
export async function verifyAll(ctx: Ctx): Promise<Verdict[]> {
	const out: Verdict[] = [];
	for (const chain of CHAINS) {
		const start = chain === "general" ? await anchoredCheckpoint(ctx.store) : ORIGIN;
		const c = await ctx.db.connect();
		let verdict: Verdict;
		try {
			await c.query("begin isolation level repeatable read read only");
			const stored = (await c.query("select seq, hash from chain_checkpoint where chain = $1 order by seq desc limit 1", [chain])).rows[0];
			const head = Number((await c.query("select coalesce(max(seq), 0) as seq from event where chain = $1", [chain])).rows[0].seq);
			const storedSeq = stored ? Number(stored.seq) : 0;
			const pending = storedSeq < start.seq && (await c.query("select from event where chain = $1 and seq = $2 and hash = $3", [chain, start.seq, start.hash])).rowCount === 1;
			const differs = !pending && (storedSeq !== start.seq || (stored?.hash ?? ORIGIN.hash) !== start.hash);
			const br: Break | null = differs ? { seq: Math.max(start.seq, Number(stored?.seq ?? 0)), reason: "checkpoint_mismatch" } : await verifyChain(dbLog(c, chain, start), storedSegments(ctx.store, chain), start);
			await c.query("commit");
			verdict = { chain, break: br, head_seq: head, checkpoint_seq: start.seq };
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
		if (verdict.break) {
			await createOnce(ctx.store, containerOf(chain), breakName(chain, verdict.break), Buffer.from(canonical({ chain, seq: verdict.break.seq, reason: verdict.break.reason })));
			await append(ctx.db, ctx.entity, "audit.chain_broken", { chain, seq: verdict.break.seq, reason: verdict.break.reason });
		} else await append(ctx.db, ctx.entity, "audit.verified", { chain, head_seq: verdict.head_seq, checkpoint_seq: verdict.checkpoint_seq });
		out.push(verdict);
	}
	return out;
}

// The general chain's latest verdict, when it is a break.
async function openBreak(db: Queryable): Promise<Break | null> {
	const r = (await db.query("select type, payload from event where chain = 'general' and type in ('audit.verified', 'audit.chain_broken') and payload ->> 'chain' = 'general' order by seq desc limit 1")).rows[0];
	return r?.type === "audit.chain_broken" ? { seq: Number(r.payload.seq), reason: r.payload.reason } : null;
}

export type GeneralPurge = { seq: number; deleted: number } | { refused: "open_break"; cut: number; break: Break } | null;

// Purge the general chain up to the end of the newest segment past `retentionDays`: write its head as the checkpoint to
// the accounting container, then delete its events through purge_general_events(), which stores the same checkpoint.
// While the latest general verification is a break at or below the cut, it purges nothing: deleting the broken events
// would erase the break, and the next verification would pass.
export async function purgeGeneral(ctx: Ctx, retentionDays: number, now: Date): Promise<GeneralPurge> {
	const done = (await anchoredCheckpoint(ctx.store)).seq;
	const cutoff = now.getTime() - retentionDays * 86_400_000;
	const due = (await ctx.store.list("general", "segments/general/")).filter((b) => Date.parse(b.created_at) <= cutoff);
	const last = due[due.length - 1];
	if (!last) return null;
	const seg = JSON.parse((await ctx.store.get("general", last.name))!.toString("utf8")) as Segment;
	if (seg.to_seq <= done) {
		// The checkpoint is written; a run that stopped before the database purge finishes it now.
		const stored = Number((await ctx.db.query("select coalesce(max(seq), 0) as seq from chain_checkpoint where chain = 'general'")).rows[0].seq);
		if (stored >= done) return null;
	}
	const cut = Math.max(seg.to_seq, done);
	const br = await openBreak(ctx.db);
	if (br && br.seq <= cut) return { refused: "open_break", cut, break: br };
	if (seg.to_seq > done) await createOnce(ctx.store, "accounting", checkpointName(seg.to_seq), Buffer.from(canonical({ chain: "general", seq: seg.to_seq, hash: seg.head_hash })));
	const cp = await anchoredCheckpoint(ctx.store);
	const r = await ctx.db.query("select purge_general_events($1, $2) as n", [cp.seq, cp.hash]);
	return { seq: cp.seq, deleted: Number(r.rows[0].n) };
}
