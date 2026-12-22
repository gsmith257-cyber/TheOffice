// The owner's bank statement upload (docs/spec/05-treasury.md#bank-feed, L82 D3 a, L99). The console's Statement page
// sends one bank's daily CSV export to control's `statement.import`, and this runs it: it parses the file with that
// bank's mapping, imports its lines as the Controller, the role spec 05 gives the import, and records
// `statement.imported` with the owner's session. The answer gives each line with what the import did with it, and each
// row the parser skipped or refused with its reason, so the page can show both. A line imported before is a duplicate:
// importStatement records nothing for it.
import type pg from "pg";
import type { OwnerSession } from "../authority/authority.ts";
import { type LegalEntityId, newId, type PolicyVersionId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { importStatement, Refused } from "./ledger.ts";
import { SUSPENSE_MS } from "./feed.ts";
import { isBank, MAPPINGS, parseStatement, type Skipped } from "./statement.ts";

// The console's form limit, which the page states. control refuses a larger file too.
export const STATEMENT_MAX_BYTES = 256 * 1024;
export const BANKS: readonly string[] = Object.keys(MAPPINGS);
// The banks control takes an upload of. `synthetic` is made up for tests, so its lines would be no bank's.
export const LIVE_BANKS = BANKS.filter((b) => b !== "synthetic");

export type LineOutcome = "matched" | "suspense" | "duplicate";
export type ImportedLine = { row: number; posted_on: string; amount_cents: number; description: string; outcome: LineOutcome };
export type RefusedRow = { row: number | null; reason: string };
export type ImportResult =
	| { ok: true; bank: string; as_of: string; lines: ImportedLine[]; skipped: Skipped[] }
	| { ok: false; reason: "unknown_bank" | "too_large" | "unreadable" | "refused"; errors: RefusedRow[] };
export type StatementPort = { import(by: OwnerSession, x: { bank: string; csv: string }): Promise<ImportResult> };

// The parser's "row N: reason", or a reason about the whole file.
const rowOf = (e: string): RefusedRow => ((m) => (m ? { row: Number(m[1]), reason: m[2]! } : { row: null, reason: e }))(/^row (\d+): ([\s\S]*)$/.exec(e));
// The CSV row of each parsed line: the body's rows from 2, in order, without the ones the parser skipped.
function rowsOf(n: number, skipped: readonly Skipped[]): number[] {
	const off = new Set(skipped.map((s) => s.row));
	const rows: number[] = [];
	for (let r = 2; rows.length < n; r++) if (!off.has(r)) rows.push(r);
	return rows;
}

export function statementImport(cfg: { pool: pg.Pool; entity: LegalEntityId; banks: readonly string[]; controller: RoleId; owner: RoleId; policyVersion: () => Promise<string> }): StatementPort {
	return {
		async import(by, { bank, csv }) {
			if (!isBank(bank) || !cfg.banks.includes(bank)) return { ok: false, reason: "unknown_bank", errors: [{ row: null, reason: `no bank is mapped as ${JSON.stringify(bank)}; the mapped banks are ${cfg.banks.join(", ") || "none"}` }] };
			if (Buffer.byteLength(csv) > STATEMENT_MAX_BYTES) return { ok: false, reason: "too_large", errors: [{ row: null, reason: `the file is larger than ${STATEMENT_MAX_BYTES / 1024} KB` }] };
			const parsed = parseStatement(csv, bank);
			if (!parsed.ok) return { ok: false, reason: "unreadable", errors: parsed.errors.map(rowOf) };
			const { lines, skipped } = parsed.value;
			const keys = lines.map((l) => l.key as string);
			const c = await cfg.pool.connect();
			try {
				// The export time is the database's clock, which the import checks it against.
				const asOf = ((await c.query("select now() as now")).rows[0].now as Date).toISOString() as Instant;
				const known = new Set((await c.query("select key from statement_line where entity = $1 and key = any($2::text[])", [cfg.entity, keys])).rows.map((r) => r.key as string));
				const ctx = { entity: cfg.entity, policyVersion: (await cfg.policyVersion()) as PolicyVersionId, role: cfg.controller };
				let counts;
				try {
					counts = await importStatement(c, ctx, lines, asOf, { owner: cfg.controller, deadline: new Date(Date.parse(asOf) + SUSPENSE_MS).toISOString() as Instant });
				} catch (e) {
					if (e instanceof Refused) return { ok: false, reason: "refused", errors: [{ row: null, reason: e.message }] };
					throw e;
				}
				const suspense = new Set((await c.query("select payload ->> 'item' as item from event where entity = $1 and type = 'suspense.opened' and payload ->> 'item' = any($2::text[])", [cfg.entity, keys])).rows.map((r) => r.item as string));
				const rows = rowsOf(lines.length, skipped);
				const out = lines.map((l, i): ImportedLine => ({ row: rows[i]!, posted_on: l.postedOn, amount_cents: l.amount, description: l.description, outcome: known.has(l.key) ? "duplicate" : suspense.has(l.key) ? "suspense" : "matched" }));
				await c.query("select append_event($1, $2, $3, null, (select id from policy_version where entity = $3 order by version desc limit 1), $4, $5)", [
					newId("event"),
					"statement.imported",
					cfg.entity,
					{ bank, as_of: asOf, lines: lines.length, ...counts, skipped: skipped.length, session: by },
					cfg.owner,
				]);
				return { ok: true, bank, as_of: asOf, lines: out, skipped };
			} finally {
				c.release();
			}
		},
	};
}
