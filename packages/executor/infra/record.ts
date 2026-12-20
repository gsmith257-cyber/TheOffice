// The record of a self-hosted tool's backups (build plan PR-12h, gate G-79): each backup, failed ones included, as a
// backup.finished event of the entity whose company hosting runs the tool, written as office_executor under the chain
// heads and the entity's latest policy. The watchdog's backups check reads each tool's latest one.
import type pg from "pg";
import { type HoldId, type LegalEntityId, newId } from "../../core/ids.ts";
import { type Call, type Request, requestDigest } from "../connector.ts";
import type { Backup, LastBackup } from "./power.ts";

// The Send seam's record of one company-tool call (send.ts `record`, G-70): a provider.called row of the entity, with
// no business, naming the tool's manifest provider and the digest of the request that leaves, committed before the
// request is sent. The database accepts a `tool` in place of a connector only for an operation that tool_operation
// lists (migration 0047), so any other tool call is refused here and never sent.
export function toolCalled(cfg: { pool: pg.Pool; entity: LegalEntityId; tool: string }): (r: Request, c: Call) => Promise<void> {
	return async (r, c) => {
		await cfg.pool.query("select append_event($1, 'provider.called', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [
			newId("event"),
			cfg.entity,
			{ tool: cfg.tool, operation: c.operation, request_sha256: requestDigest(r) },
		]);
	};
}

// The owner stop over the company's own tools that is in force, if any: one of the entity, or of the portfolio.
export function toolsStop(cfg: { pool: pg.Pool; entity: LegalEntityId }): () => Promise<HoldId | null> {
	return async () => (await cfg.pool.query("select id from hold where class = 'stop' and released_at is null and (scope = 'portfolio' or scope = 'entity' and scope_ref = $1) order by id limit 1", [cfg.entity])).rows[0]?.id ?? null;
}

// Whether such a stop is in force.
export function toolsStopped(cfg: { pool: pg.Pool; entity: LegalEntityId }): () => Promise<boolean> {
	const stop = toolsStop(cfg);
	return async () => (await stop()) !== null;
}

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
