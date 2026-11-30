// Parse a bank statement CSV with one of the column mappings in statement.ts, and print a summary.
//   node packages/control/ledger/parse-statement.ts --bank synthetic packages/control/ledger/fixtures/synthetic-statement.csv
// Add --lines to print each parsed line. It writes nothing and needs no database.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isBank, MAPPINGS, parseStatement } from "./statement.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { bank: { type: "string" }, lines: { type: "boolean", default: false } } });
const [file] = positionals;
if (!isBank(values.bank) || !file || positionals.length > 1) {
	console.error(`usage: parse-statement.ts --bank <${Object.keys(MAPPINGS).join("|")}> [--lines] <file.csv>`);
	process.exit(2);
}
const parsed = parseStatement(readFileSync(file, "utf8"), values.bank);
if (!parsed.ok) {
	console.error(parsed.errors.join("\n"));
	process.exit(1);
}
const { lines, skipped } = parsed.value;
if (values.lines) for (const l of lines) console.log([l.postedOn, l.amount, l.key.slice(0, 12), l.description].join("\t"));
const total = (sign: number) => lines.filter((l) => Math.sign(l.amount) === sign).reduce((sum, l) => sum + l.amount, 0);
const dates = lines.map((l) => l.postedOn).sort();
console.log(JSON.stringify({ lines: lines.length, credits_cents: total(1), debits_cents: total(-1), from: dates[0] ?? null, to: dates.at(-1) ?? null, skipped }));
