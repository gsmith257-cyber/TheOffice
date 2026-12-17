// After a point-in-time restore (docs/spec/07-security.md#backups-restore-and-replay): the database can end before the
// last anchored event. The job freezes writes, rebuilds each chain's lost events from its anchored segments through
// restore_events(), which inserts the rows exactly as they were, verifies each chain against its segments, and only then
// clears the freeze, whose trigger verifies the whole log again in the database (0001, 0029).
import { type Event, ORIGIN } from "../../spec/audit/chain.ts";
import { anchoredCheckpoint, CHAINS, type Chain, type Ctx, dbLog, storedSegments } from "./trail.ts";
import { verifyChain } from "./verify.ts";

export type Restored = { rebuilt: { chain: Chain; from: number; to: number }[]; verified: boolean };

// The chain's anchored events after `head`, in seq order, from every segment that reaches past it.
async function lostEvents(ctx: Ctx, chain: Chain, head: number): Promise<Event[]> {
	const segs = storedSegments(ctx.store, chain);
	const out: Event[] = [];
	for (const ref of (await segs.list()).filter((r) => r.to_seq > head))
		for (const e of (await segs.read(ref)).events) if (e.seq === head + out.length + 1) out.push(e);
	return out;
}

// A run that stops partway leaves writes frozen, and the next run starts over: the freeze is already set, the rebuilt
// events are now the head, and nothing past it is rebuilt twice. A chain that does not verify leaves writes frozen.
export async function restore(ctx: Ctx): Promise<Restored> {
	await ctx.db.query("update write_freeze set frozen = true");
	const rebuilt: Restored["rebuilt"] = [];
	const lost: Event[] = [];
	for (const chain of CHAINS) {
		// The head as office_audit can read it: the last event, or the purge checkpoint when every event up to it is gone.
		const head = Number(
			(await ctx.db.query("select greatest((select max(seq) from event where chain = $1), (select max(seq) from chain_checkpoint where chain = $1), 0) as seq", [chain])).rows[0].seq,
		);
		const events = await lostEvents(ctx, chain, head);
		if (!events.length) continue;
		rebuilt.push({ chain, from: events[0]!.seq, to: events[events.length - 1]!.seq });
		lost.push(...events);
	}
	if (lost.length) await ctx.db.query("select restore_events($1::jsonb)", [JSON.stringify(lost)]);
	for (const chain of CHAINS) {
		const start = chain === "general" ? await anchoredCheckpoint(ctx.store) : ORIGIN;
		const c = await ctx.db.connect();
		try {
			await c.query("begin isolation level repeatable read read only");
			const broken = await verifyChain(dbLog(c, chain, start), storedSegments(ctx.store, chain), start);
			await c.query("commit");
			if (broken) return { rebuilt, verified: false };
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	}
	await ctx.db.query("update write_freeze set frozen = false");
	return { rebuilt, verified: true };
}
