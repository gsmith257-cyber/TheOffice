// The reads the executor made, as web_read keeps them (migration 0078).
import type pg from "pg";
import { type LegalEntityId, newId } from "../../core/ids.ts";
import type { Reads } from "./reader.ts";

export const webReads = (pool: pg.Pool, entity: LegalEntityId, now: () => number): Reads => ({
	// Counted and written under one lock, so two reads at once cannot both take the last of a budget.
	async begin(x) {
		const c = await pool.connect();
		try {
			await c.query("begin");
			await c.query("select pg_advisory_xact_lock(hashtext('web_read'))");
			const at = new Date(now()).toISOString();
			const n = (await c.query("select count(*) filter (where task = $1)::int as task, count(*) filter (where host = $2 and at > $3::timestamptz - interval '1 day')::int as site from web_read where task = $1 or host = $2", [x.task, x.host, at])).rows[0];
			const no = n.task >= x.reads ? ("budget" as const) : n.site >= x.per_day ? ("site_limit" as const) : null;
			const id = newId("web_read");
			if (!no) await c.query("insert into web_read (id, entity, task, run, at, host, url, source) values ($1, $2, $3, $4, $5, $6, $7, $8)", [id, entity, x.task, x.run, at, x.host, x.url, x.source]);
			await c.query("commit");
			return no ?? { id };
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	},
	async end(id, x) {
		const at = new Date(now()).toISOString();
		if ("refusal" in x) await pool.query("update web_read set ended_at = $2, refusal = $3, detail = $4 where id = $1", [id, at, x.refusal, x.detail.slice(0, 500)]);
		else await pool.query("update web_read set ended_at = $2, final_url = $3, title = $4, body = $5, sha256 = $6, truncated = $7, links = $8 where id = $1", [id, at, x.url, x.title, x.text, x.sha256, x.truncated, x.links]);
	},
});
