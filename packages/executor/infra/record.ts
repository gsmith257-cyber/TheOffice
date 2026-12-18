// The record of a self-hosted tool's backups (build plan PR-12h, gate G-79): each backup, failed ones included, as a
// backup.finished event of the entity whose company hosting runs the tool, written as office_executor under the chain
// heads and the entity's latest policy. The watchdog's backups check reads each tool's latest one.
import type pg from "pg";
import { type LegalEntityId, newId } from "../../core/ids.ts";
import type { Backup, LastBackup } from "./power.ts";

// The tool's latest backup.finished, which a restarted executor hands to power() as `lastBackup`.
export async function latestBackup(cfg: { pool: pg.Pool; entity: LegalEntityId; tool: string }): Promise<LastBackup> {
	const p = (await cfg.pool.query("select payload from event where entity = $1 and type = 'backup.finished' and payload ->> 'tool' = $2 order by seq desc limit 1", [cfg.entity, cfg.tool])).rows[0]?.payload;
	return p ? { at: Date.parse(p.at), ok: p.ok === true } : null;
}

export function backupRecord(cfg: { pool: pg.Pool; entity: LegalEntityId; tool: string; vm: string }): (b: Backup) => Promise<void> {
	return async (b) => {
		const c = await cfg.pool.connect();
		try {
			await c.query("begin");
			await c.query("select lock_chain_heads()");
			await c.query("select append_event($1, 'backup.finished', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [
				newId("event"),
				cfg.entity,
				{ tool: cfg.tool, vm: cfg.vm, command: b.command, trigger: b.trigger, ok: b.ok, at: new Date(b.at).toISOString() },
			]);
			await c.query("commit");
		} catch (e) {
			await c.query("rollback");
			throw e;
		} finally {
			c.release();
		}
	};
}
