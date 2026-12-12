// The processor backfill's schedule in the feed cycle (build plan PR-12): each feed cycle backfills every live processor
// connector from its last backfill, and once after each owner.resume from the start of the stop it lifted, because
// Stripe stops retrying a webhook after about three days (packages/connectors/processor/README.md). The backfill itself
// is the executor's (receive.ts `backfill`), through its `call`, so this runs in the executor's process as
// office_executor, and each backfill it finished leaves a backfill_run row. A backfill the stop refused leaves none,
// so the next cycle tries it again. Rerunning one is harmless: the processor stores each event once.
import type pg from "pg";
import type { ConnectorId, LegalEntityId } from "../core/ids.ts";
import { backfill, EVENTS_DAYS, type Receiver } from "../connectors/processor/receive.ts";

// Stripe's events list keeps 30 days. A cycle starts a day before the last one finished, so a late event is not missed.
const OVERLAP_S = 86_400;

export type Due = { connector: ConnectorId; stop: string | null; since: number };
export type Ran = Due & { stored: number; refused: string | null };

// Every backfill of the entity's connectors due now, in seconds since the epoch. A stop covers a connector when it named
// the portfolio, the connector's entity or its business; a lifted one is a stop hold with released_at set.
export async function due(pool: pg.Pool, entity: LegalEntityId, nowS: number): Promise<Due[]> {
	const floor = nowS - EVENTS_DAYS * 86_400;
	const rows = await pool.query(
		`select c.id as connector, null as stop,
			extract(epoch from (select max(r.finished_at) from backfill_run r where r.connector = c.id and r.stop is null))::bigint as last
		from connector c join business b on b.id = c.business where c.state = 'live' and c.provider = 'stripe' and b.entity = $2
		union all
		select c.id, h.id, extract(epoch from h.placed_at)::bigint
		from connector c join business b on b.id = c.business
		join hold h on h.class = 'stop' and h.released_at is not null and h.released_at <= to_timestamp($1)
			and (h.scope = 'portfolio' or (h.scope = 'entity' and h.scope_ref = b.entity) or (h.scope = 'business' and h.scope_ref = b.id))
		where c.state = 'live' and c.provider = 'stripe' and b.entity = $2
			and not exists (select from backfill_run r where r.connector = c.id and r.stop = h.id)
		order by 1, 2 nulls first`,
		[nowS, entity],
	);
	return rows.rows.map((r) => ({
		connector: r.connector,
		stop: r.stop,
		since: Math.max(floor, r.stop ? Number(r.last) : r.last === null ? floor : Number(r.last) - OVERLAP_S),
	}));
}

// One entity's feed cycle, as the loop runs one processor.backfill per entity.
export async function feedCycle(d: { pool: pg.Pool; entity: LegalEntityId; receiver(connector: ConnectorId): Receiver; nowS(): number }): Promise<Ran[]> {
	const ran: Ran[] = [];
	for (const x of await due(d.pool, d.entity, d.nowS())) {
		const r = await backfill(d.receiver(x.connector), x.since);
		if (r.refused === null)
			await d.pool.query("insert into backfill_run (connector, stop, since, stored, finished_at) values ($1, $2, to_timestamp($3), $4, to_timestamp($5)) on conflict do nothing", [x.connector, x.stop, x.since, r.stored, d.nowS()]);
		ran.push({ ...x, stored: r.stored, refused: r.refused });
	}
	return ran;
}
