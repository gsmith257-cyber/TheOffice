// The Statement page (docs/spec/05-treasury.md#bank-feed, L82 D3 a, L99, L121): what the automatic bank feed last read,
// and each bank line with what became of it. Where control takes an upload of a bank's CSV export, the page also takes the
// file, states the size limit first, and after it lists every line with what the import did with it, and every row the
// parser skipped or refused with its reason.
import type pg from "pg";
import type { LegalEntityId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import type { AccountCode } from "../control/ledger/chart.ts";
import { CHART } from "../control/ledger/chart.ts";
import { type DepositRefusal, type DepositRow, deposits, REFERENCE_MAX } from "../control/ledger/deposit.ts";
import { type ImportResult, type LineOutcome, STATEMENT_MAX_BYTES } from "../control/ledger/upload.ts";
import { csrfField, type Html, h, money, when } from "./page.ts";

const LIMIT_KB = STATEMENT_MAX_BYTES / 1024;
const OUTCOME: Record<LineOutcome, string> = { matched: "Matched and posted", suspense: "In suspense for the Controller", duplicate: "Already imported, nothing recorded" };
// How many bank lines the page lists, the latest first.
const LINES = 100;

export type FeedLine = { posted_on: string; amount_cents: number; description: string; outcome: "matched" | "suspense" | AccountCode };
export type FeedView = {
	as_of: Instant | null;
	stale: boolean;
	max_age_hours: number;
	// The last bank.feed run. `refused` names the holds that kept it from the bank, and `reason` is a missed run's.
	run: { at: Instant; state: "completed" | "missed"; read: boolean; balance_cents: number | null; difference_cents: number | null; refused: boolean; reason: string | null } | null;
	lines: FeedLine[];
	total: number;
	deposits: DepositRow[];
};

export async function feedView(pool: pg.Pool, entity: LegalEntityId, now: Instant, maxAgeHours: number): Promise<FeedView> {
	const rows = async (sql: string, values: unknown[] = [entity]) => (await pool.query(sql, values)).rows;
	const [[feed], [run], lines, [n], financing] = await Promise.all([
		rows("select feed_as_of from treasury where entity = $1"),
		rows("select planned_at, state, output, reason from cycle_run where entity = $1 and loop = 'bank.feed' order by planned_at desc limit 1"),
		rows(`select key, to_char(posted_on, 'YYYY-MM-DD') as posted_on, amount_cents::text as amount, description from statement_line where entity = $1 order by posted_on desc, key limit ${LINES}`),
		rows("select count(*)::int as n from statement_line where entity = $1"),
		deposits(pool, entity, now),
	]);
	// A line that opened a suspense item is there until the Controller cleared it. The clearing's journal.posted event, which
	// names it as the cause, follows it on the chain in the same transaction, and its postings name the account.
	const items = await rows(
		`select e.payload ->> 'item' as item, max(c.account) as account from event e
		left join lateral (
			select p ->> 'account' as account from (select payload from event where chain = e.chain and seq > e.seq and causation = e.id and type = 'journal.posted' order by seq limit 1) j
			cross join jsonb_array_elements(j.payload -> 'postings') p where p ->> 'account' <> '1900'
		) c on e.type = 'suspense.cleared'
		where e.entity = $1 and e.type in ('suspense.opened', 'suspense.cleared') and e.payload ->> 'item' = any($2::text[]) group by 1`,
		[entity, lines.map((l) => l.key)],
	);
	const outcome = new Map(items.map((i) => [i.item as string, (i.account ?? "suspense") as FeedLine["outcome"]]));
	const asOf = feed?.feed_as_of ? ((feed.feed_as_of as Date).toISOString() as Instant) : null;
	const out = run?.output as { read?: boolean; balance_cents?: number; difference_cents?: number; refused?: string[] } | null | undefined;
	return {
		as_of: asOf,
		stale: !asOf || Date.parse(now) - Date.parse(asOf) > maxAgeHours * 3_600_000,
		max_age_hours: maxAgeHours,
		run: run
			? { at: (run.planned_at as Date).toISOString() as Instant, state: run.state, read: out?.read === true, balance_cents: out?.balance_cents ?? null, difference_cents: out?.difference_cents ?? null, refused: Boolean(out?.refused?.length), reason: run.reason }
			: null,
		lines: lines.map((l) => ({ posted_on: l.posted_on, amount_cents: Number(l.amount), description: l.description, outcome: outcome.get(l.key) ?? "matched" })),
		total: n?.n ?? 0,
		deposits: financing,
	};
}

// What the last run found, in a sentence, and what the owner does about it when it is theirs.
function status(f: FeedView): Html {
	const r = f.run;
	if (!r) return h`<p>The feed has not run yet. Control reads the bank every four hours.</p>`;
	if (r.state === "missed") return h`<p class="warn">The read planned for ${when(r.at)} did not finish: ${(r.reason ?? "").replaceAll("_", " ")}. The next one is within four hours.</p>`;
	if (r.refused) return h`<p class="warn">An owner stop held the read at ${when(r.at)}. The feed reads the bank again once you resume.</p>`;
	if (!r.read)
		return h`<p class="warn">The feed has no bank token, so it cannot read the bank.</p>
<ol class="steps"><li>In Mercury, open Settings, then Tokens, and create a token with Read Only permission. It cannot move money.</li>
<li>Store it in the executor's Key Vault as <code>executor--treasury-bank-feed-token</code>, tagged <code>environment</code> with this environment's name.</li></ol>
<p class="meta">The next read, within four hours, uses it.</p>`;
	if (r.difference_cents)
		return h`<p class="warn">At ${when(r.at)} the bank's balance, ${money(r.balance_cents ?? 0)}, was ${money(Math.abs(r.difference_cents))} ${r.difference_cents > 0 ? "above" : "below"} what its lines add up to, so nothing was posted. The Controller has the alert.</p>`;
	return h`<p>Read at ${when(r.at)}. The lines on file add up to the bank's balance.</p>`;
}

// How old the ledger's cash is, and what treasury refuses for it.
function freshness(f: FeedView): Html {
	if (!f.as_of) return h`<p class="meta"><strong class="warn">Until the first read, treasury refuses every new reservation.</strong></p>`;
	return h`<p class="meta">The ledger's cash is as of ${when(f.as_of)}. ${f.stale ? h`<strong class="warn">That is over ${f.max_age_hours} hours old, so treasury refuses every new reservation until the next good read.</strong>` : `Treasury refuses new reservations once that is ${f.max_age_hours} hours old.`}</p>`;
}

const became = (o: FeedLine["outcome"]): Html | string => (o === "matched" ? "Matched and posted" : o === "suspense" ? h`<span class="pill warn">In suspense</span>` : `Cleared to ${o} ${CHART[o]}`);

function result(r: ImportResult): Html {
	if (!r.ok)
		return h`<section class="statement-result"><h2>The file was refused, and nothing was imported</h2>
<table><thead><tr><th scope="col">Row</th><th scope="col">Reason</th></tr></thead><tbody>${r.errors.map((e) => h`<tr><td class="num">${e.row ?? "File"}</td><td>${e.reason}</td></tr>`)}</tbody></table></section>`;
	const count = (o: LineOutcome) => r.lines.filter((l) => l.outcome === o).length;
	return h`<section class="statement-result"><h2>Imported from ${r.bank}, as of ${when(r.as_of)}</h2>
<p class="meta">${r.lines.length} ${r.lines.length === 1 ? "line" : "lines"}: ${count("matched")} matched, ${count("suspense")} in suspense, ${count("duplicate")} already imported. ${r.skipped.length} ${r.skipped.length === 1 ? "row" : "rows"} not imported.</p>
${r.lines.length ? h`<table class="bank-lines statement-lines"><thead><tr><th scope="col">Row</th><th scope="col">Posted</th><th scope="col">Description</th><th scope="col" class="n">Amount</th><th scope="col">Outcome</th></tr></thead><tbody>${r.lines.map((l) => h`<tr><td data-label="Row">${l.row}</td><td class="posted">${l.posted_on}</td><td class="what">${l.description}</td><td class="n">${money(l.amount_cents)}</td><td class="outcome">${OUTCOME[l.outcome]}</td></tr>`)}</tbody></table>` : h`<p class="empty">The file held no cleared line. The feed is still current as of this export.</p>`}
<h3>Rows not imported</h3>
${r.skipped.length ? h`<table><thead><tr><th scope="col">Row</th><th scope="col">Reason</th></tr></thead><tbody>${r.skipped.map((s) => h`<tr><td class="num">${s.row}</td><td>${s.reason}</td></tr>`)}</tbody></table>` : h`<p class="empty">Every row of the file was imported.</p>`}</section>`;
}

export const DEPOSIT_REFUSED: Record<DepositRefusal, string> = {
	not_owner: "Control refused: only the owner records a deposit.",
	bad_form: "Say whether the deposit is equity or a loan.",
	bad_amount: "The amount is dollars and cents, over zero.",
	bad_date: "The day is not a calendar date.",
	far_date: "The day is more than 60 days from today. Record a deposit close to the day you send it.",
	bad_reference: `The sender's name needs at least three letters or digits, and at most ${REFERENCE_MAX} characters.`,
	already_recorded: "A deposit of that amount, from that sender and around that day, is already recorded and waiting for its line.",
};
const STANDS: Record<DepositRow["state"], Html> = { matched: h`Matched and posted`, waiting: h`<span class="pill">Waiting for its line</span>`, expired: h`<span class="pill warn">No line came</span>` };

// The owner's record of a deposit, before the bank shows it.
const financing = (rows: readonly DepositRow[], csrf: string): Html => h`<section class="panel" aria-labelledby="deposits"><h2 id="deposits">Your deposits</h2>
<p class="meta">Record a deposit before you send it. The feed then matches its bank line by the amount, the day and the sender's name, and posts it to owner financing. A line that comes first waits in suspense for the Controller.</p>
<form method="post" action="/statement/deposit" class="statement">${csrfField(csrf)}
<label>Amount, dollars <input name="amount" inputmode="decimal" required></label>
<label>Kind <select name="form"><option value="equity">an equity contribution</option><option value="loan">a loan to the company</option></select></label>
<label>Day you send it <input type="date" name="on" required></label>
<label>Sender's name, as your bank prints it <input name="reference" maxlength="${REFERENCE_MAX}" required></label>
<button type="submit">Record deposit</button>
</form>
${rows.length ? h`<div class="table-wrap"><table class="bank-lines"><thead><tr><th scope="col">Sent</th><th scope="col">Sender</th><th scope="col" class="n">Amount</th><th scope="col">State</th></tr></thead><tbody>${rows.map((d) => h`<tr><td class="posted">${d.on}</td><td class="what">${d.reference} <span class="sub">${d.form === "loan" ? "loan" : "equity"}</span></td><td class="n">${money(d.amount_cents)}</td><td class="outcome">${STANDS[d.state]}</td></tr>`)}</tbody></table></div>` : null}</section>`;

const upload = (banks: readonly string[], csrf: string): Html => h`<section class="panel" aria-labelledby="upload"><h2 id="upload">Upload a CSV export</h2>
<p class="meta">For a bank the feed cannot read: one bank, one file of at most ${LIMIT_KB} KB. Control imports it as the Controller and records your upload. A line imported before records nothing.</p>
<form method="post" action="/statement" enctype="multipart/form-data" class="statement">
<input type="hidden" name="csrf" value="${csrf}">
<label>Bank <select name="bank">${banks.map((b) => h`<option value="${b}">${b}</option>`)}</select></label>
<label>CSV file, at most ${LIMIT_KB} KB <input type="file" name="file" accept=".csv,text/csv" required></label>
<button type="submit">Upload statement</button>
</form></section>`;

// `banks` are the ones whose export control takes, and with none the page has no upload form.
export function statementPage(feed: FeedView, banks: readonly string[], csrf: string, last: ImportResult | null): Html {
	return h`${last ? result(last) : ""}<section class="panel" aria-labelledby="feed"><h2 id="feed">Bank feed${feed.run?.balance_cents == null ? "" : h` <span class="figure">${money(feed.run.balance_cents)}</span>`}</h2>
${status(feed)}
${freshness(feed)}</section>
${financing(feed.deposits, csrf)}
<section class="panel" aria-labelledby="lines"><h2 id="lines">Bank lines</h2>
${feed.lines.length ? h`${feed.total > feed.lines.length ? h`<p class="meta">The latest ${feed.lines.length} of ${feed.total}.</p>` : ""}<div class="table-wrap"><table class="bank-lines"><thead><tr><th scope="col">Posted</th><th scope="col">Description</th><th scope="col" class="n">Amount</th><th scope="col">Outcome</th></tr></thead><tbody>${feed.lines.map((l) => h`<tr><td class="posted">${l.posted_on}</td><td class="what">${l.description}</td><td class="n">${money(l.amount_cents)}</td><td class="outcome">${became(l.outcome)}</td></tr>`)}</tbody></table></div>` : h`<p class="empty">No bank line is on file. Each settled line appears here after the read that finds it.</p>`}</section>
${banks.length ? upload(banks, csrf) : ""}`;
}
