// The Statement page (docs/spec/05-treasury.md#bank-feed, L82 D3 a, L99): the owner uploads one bank's daily CSV export,
// and control imports it as the Controller. The page states the size limit before the upload, and after it lists every
// line with what the import did with it, and every row the parser skipped or refused with its reason.
import { type ImportResult, type LineOutcome, STATEMENT_MAX_BYTES } from "../control/ledger/upload.ts";
import { type Html, h, money, when } from "./page.ts";

const LIMIT_KB = STATEMENT_MAX_BYTES / 1024;
const OUTCOME: Record<LineOutcome, string> = { matched: "Matched and posted", suspense: "In suspense for the Controller", duplicate: "Already imported, nothing recorded" };

function result(r: ImportResult): Html {
	if (!r.ok)
		return h`<section class="statement-result"><h2>The file was refused, and nothing was imported</h2>
<table><thead><tr><th scope="col">Row</th><th scope="col">Reason</th></tr></thead><tbody>${r.errors.map((e) => h`<tr><td class="num">${e.row ?? "File"}</td><td>${e.reason}</td></tr>`)}</tbody></table></section>`;
	const count = (o: LineOutcome) => r.lines.filter((l) => l.outcome === o).length;
	return h`<section class="statement-result"><h2>Imported from ${r.bank}, as of ${when(r.as_of)}</h2>
<p class="meta">${r.lines.length} ${r.lines.length === 1 ? "line" : "lines"}: ${count("matched")} matched, ${count("suspense")} in suspense, ${count("duplicate")} already imported. ${r.skipped.length} ${r.skipped.length === 1 ? "row" : "rows"} not imported.</p>
${r.lines.length ? h`<table class="statement-lines"><thead><tr><th scope="col">Row</th><th scope="col">Posted</th><th scope="col">Description</th><th scope="col" class="num">Amount</th><th scope="col">Outcome</th></tr></thead><tbody>${r.lines.map((l) => h`<tr><td class="num">${l.row}</td><td>${l.posted_on}</td><td>${l.description}</td><td class="num">${money(l.amount_cents)}</td><td>${OUTCOME[l.outcome]}</td></tr>`)}</tbody></table>` : h`<p class="empty">The file held no cleared line. The feed is still current as of this export.</p>`}
<h3>Rows not imported</h3>
${r.skipped.length ? h`<table><thead><tr><th scope="col">Row</th><th scope="col">Reason</th></tr></thead><tbody>${r.skipped.map((s) => h`<tr><td class="num">${s.row}</td><td>${s.reason}</td></tr>`)}</tbody></table>` : h`<p class="empty">Every row of the file was imported.</p>`}</section>`;
}

// `banks` is null when the console is not wired to control's statement import.
export function statementPage(banks: readonly string[] | null, csrf: string, last: ImportResult | null): Html {
	if (!banks) return h`<p class="empty">This console is not wired to control's statement import, so it cannot take a bank statement.</p>`;
	return h`<p class="meta intro">Upload the bank's CSV export once a day: one bank, one file of at most ${LIMIT_KB} KB. Control imports it as the Controller and records your upload. A line imported before records nothing. Once the last import is 24 hours old the feed is stale, and treasury refuses every new reservation.</p>
<form method="post" action="/statement" enctype="multipart/form-data" class="statement">
<input type="hidden" name="csrf" value="${csrf}">
<label>Bank <select name="bank">${banks.map((b) => h`<option value="${b}">${b}</option>`)}</select></label>
<label>CSV file, at most ${LIMIT_KB} KB <input type="file" name="file" accept=".csv,text/csv" required></label>
<button type="submit">Upload statement</button>
</form>
${last ? result(last) : ""}`;
}
