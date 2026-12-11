// The monthly close archive (docs/spec/17-audit-and-transcripts.md#two-chains-two-retentions): each closed period's
// books go to the accounting container as `close/<entity>/<period>.json`, created once and kept for the accounting
// retention.
// Until the close package producer of docs/spec/05-treasury.md#reconciliation-and-close exists, the archive is the
// ledger's export of the period, read only from the ledger's own records (packages/control/ledger/): the period's
// closing row, its journal entries and their postings. That producer replaces the export at closeArchive.
import { canonical } from "../../spec/audit/chain.ts";
import { sha256 } from "./store.ts";
import type { Ctx } from "./trail.ts";

export const closeName = (entity: string, period: string) => `close/${entity}/${period}.json`;

// Archive one closed period of the entity. The store refuses a second archive of the same period, as Azure's locked
// policy refuses an overwrite.
export async function closeArchive(ctx: Ctx, period: string): Promise<{ period: string; blob: string; entries: number; sha256: string }> {
	const closed = (await ctx.db.query("select event from closed_period where entity = $1 and period = $2", [ctx.entity, period])).rows[0];
	if (!closed) throw new Error(`${period} is not a closed period of ${ctx.entity}`);
	const entries = (
		await ctx.db.query(
			`select e.id, to_char(e.effective_on, 'YYYY-MM-DD') as effective_on, e.memo, e.reverses, e.source_event,
				(select json_agg(json_build_object('line', p.line, 'account', p.account, 'business', p.business, 'amount_cents', p.amount_cents) order by p.line) from posting p where p.entry = e.id) as postings
			from journal_entry e where e.entity = $1 and e.period = $2 order by e.effective_on, e.id collate "C"`,
			[ctx.entity, period],
		)
	).rows;
	const body = Buffer.from(canonical({ entity: ctx.entity, period, closed_by: closed.event, entries }));
	const blob = closeName(ctx.entity, period);
	await ctx.store.create("accounting", blob, body);
	return { period, blob, entries: entries.length, sha256: sha256(body) };
}

// Every closed period of the entity that has no archive yet, oldest first. A second run archives nothing.
export async function closeArchives(ctx: Ctx): Promise<Awaited<ReturnType<typeof closeArchive>>[]> {
	const done = new Set((await ctx.store.list("accounting", `close/${ctx.entity}/`)).map((b) => b.name));
	const out = [];
	for (const r of (await ctx.db.query("select period from closed_period where entity = $1 order by period", [ctx.entity])).rows)
		if (!done.has(closeName(ctx.entity, r.period))) out.push(await closeArchive(ctx, r.period));
	return out;
}
