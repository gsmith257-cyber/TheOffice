// The executor's record of venture delivery (build plan PR-12e), as office_executor under the chain heads and the
// entity's latest policy: each CI read as a ci_result row with its ci.read event, and each preview, release and rollback
// as its event. control's release checks read ci_result; its synthetic checks read release.deployed and
// release.rolled_back.
import type pg from "pg";
import { newId } from "../../core/ids.ts";
import type { BusinessId, LegalEntityId } from "../../core/ids.ts";
import type { Recorded } from "./deploy.ts";

export function deliveryRecord(cfg: { pool: pg.Pool; entity: LegalEntityId }): (r: Recorded) => Promise<void> {
	return async (r) => {
		const c = await cfg.pool.connect();
		try {
			await c.query("begin");
			await c.query("select lock_chain_heads()");
			const p = r.payload;
			if (r.type === "ci.read" && p.pipeline !== null)
				await c.query("insert into ci_result (business, commit_sha, pipeline, status, green, jobs, read_at) values ($1, $2, $3, $4, $5, $6, $7)", [r.business, p.commit, p.pipeline, p.status, p.green, JSON.stringify(p.jobs), p.at]);
			await c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5)", [newId("event"), r.type, cfg.entity, r.business, p]);
			await c.query("commit");
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	};
}

// A release's release.deployed payload, which a rollback reads for its app and named rollback.
export async function deployedOf(pool: pg.Pool, release: string): Promise<{ business: BusinessId; app: string; revision: string; rollback: string } | null> {
	const r = (await pool.query("select payload from event where type = 'release.deployed' and payload ->> 'action_request' = $1 order by seq desc limit 1", [release])).rows[0];
	return r ? { business: r.payload.business, app: r.payload.app, revision: r.payload.revision, rollback: r.payload.rollback } : null;
}
