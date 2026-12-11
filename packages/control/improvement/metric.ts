// The one read of a metric's value that the improvement backlog makes: the latest reading of a metric for one scope as
// of a time, from migration 0025's metric_reading (a correction is a later row for the same time). PR-15b's metric
// registry builds on the same tables; when it lands, this function is the one to repoint.
import type pg from "pg";

export type Reading = { value: number; as_of: string };

export async function metricValue(q: pg.Pool | pg.ClientBase, x: { metric: string; entity: string; business: string | null; at: string }): Promise<Reading | null> {
	const r = (
		await q.query(
			`select value, as_of from metric_reading where metric = $1 and entity = $2 and business is not distinct from $3::text and as_of <= $4
			order by as_of desc, recorded_at desc limit 1`,
			[x.metric, x.entity, x.business, x.at],
		)
	).rows[0];
	return r ? { value: Number(r.value), as_of: new Date(r.as_of).toISOString() } : null;
}
