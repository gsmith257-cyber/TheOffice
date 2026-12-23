// A venture's money still open at its processor: what a close (G-43) and a connector's teardown (L146) both wait for.
import type pg from "pg";

export const OPEN_REQUEST = "('pending_approval', 'approved', 'ready', 'executing', 'ambiguous')";

export async function openMoney(c: pg.Pool | pg.ClientBase, business: string): Promise<{ holdbacks: number; refunds: number }> {
	const count = async (sql: string) => Number((await c.query(sql, [business])).rows[0].n);
	return {
		holdbacks: await count("select count(*) as n from holdback h join obligation o on o.id = h.obligation join processor_event s on s.connector = h.connector and s.id = h.sale where s.business = $1 and o.closed_at is null"),
		refunds: await count(`select count(*) as n from action_request q join task k on k.id = q.task where k.business = $1 and q.action ->> 'kind' = 'refund' and q.state in ${OPEN_REQUEST}`),
	};
}
