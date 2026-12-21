// The automatic bank feed (docs/spec/05-treasury.md#bank-feed, lead decision L121), which the bank.feed cycle runs every
// four hours: the executor reads the checking account, and this imports its settled lines as the Controller, the role
// spec 05 gives the import. A line's key is the bank's own transaction id, so a line read again is not imported again.
//
// Nothing posts until the lines are proven complete: every read is the account's whole history, so the lines on file and
// the new ones add up to the balance the bank states. A missing line, an amount the bank changed or an amount signed the
// other way breaks that sum. Then the run posts nothing and reports the difference, treasury's feed time stays where it
// was, and the watchdog tells the Controller and the owner (packages/control/loop/watchdog.ts feed).
import type pg from "pg";
import type { BankRead } from "../../core/connector/bank.ts";
import { type LegalEntityId, newId, type PolicyVersionId, type RoleId } from "../../core/ids.ts";
import type { Cents } from "../../core/cents.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { importStatement } from "./ledger.ts";
import { type IsoDate, referenceKey, type StatementLine } from "./statement.ts";

// A suspense item's deadline for the Controller, a week from its import. The owner's upload (upload.ts) gives the same.
export const SUSPENSE_MS = 7 * 86_400_000;

// The run's output (packages/control/loop/cycles.ts bank.feed): whether the bank was read, the lines that were new, and
// what the import did with them. difference_cents is the bank's balance less what the lines add up to, when they differ.
export type FeedRun = { read: boolean; lines: number; matched: number; suspense: number; balance_cents?: number; difference_cents?: number; reason?: string };

export function bankFeed(cfg: { pool: pg.Pool; entity: LegalEntityId; controller: RoleId; policyVersion: () => Promise<string>; read: () => Promise<BankRead> }): () => Promise<FeedRun> {
	return async () => {
		// The feed is as of the database's clock before the read, so nothing the bank posts during the read is claimed.
		const asOf = ((await cfg.pool.query("select now() as now")).rows[0].now as Date).toISOString() as Instant;
		const got = await cfg.read();
		if (!got.ok) return { read: false, lines: 0, matched: 0, suspense: 0, reason: got.reason };
		const c = await cfg.pool.connect();
		try {
			const known = new Map((await c.query("select key, amount_cents::text as amount from statement_line where entity = $1", [cfg.entity])).rows.map((r) => [r.key as string, Number(r.amount)]));
			const lines = got.transactions
				.map((t): StatementLine => ({ key: referenceKey(got.bank, t.id), postedOn: t.posted_at.slice(0, 10) as IsoDate, amount: t.amount_cents as Cents, description: t.description }))
				.filter((l) => !known.has(l.key));
			const total = [...known.values(), ...lines.map((l) => l.amount)].reduce((sum, n) => sum + n, 0);
			const run = { read: true, lines: lines.length, balance_cents: got.balance_cents };
			if (total !== got.balance_cents) return { ...run, matched: 0, suspense: 0, difference_cents: got.balance_cents - total };
			const ctx = { entity: cfg.entity, policyVersion: (await cfg.policyVersion()) as PolicyVersionId, role: cfg.controller };
			const { matched, suspense, duplicates } = await importStatement(c, ctx, lines, asOf, { owner: cfg.controller, deadline: new Date(Date.parse(asOf) + SUSPENSE_MS).toISOString() as Instant });
			if (lines.length)
				await c.query("select append_event($1, 'statement.imported', $2, null, $3, $4, $5)", [
					newId("event"),
					cfg.entity,
					ctx.policyVersion,
					{ bank: got.bank, source: "feed", as_of: asOf, balance_cents: got.balance_cents, lines: lines.length, matched, suspense, duplicates },
					cfg.controller,
				]);
			return { ...run, matched, suspense };
		} finally {
			c.release();
		}
	};
}
