import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CHART } from "./chart.ts";
import { type Mapping, parseAmount, parseCsv, parseDate, parseStatement, parseStatementWith, type Statement } from "./statement.ts";

const fixture = new URL("fixtures/synthetic-statement.csv", import.meta.url);
const parse = (text: string): Statement => {
	const r = parseStatement(text, "synthetic");
	assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
	return r.value;
};
const errors = (text: string) => {
	const r = parseStatement(text, "synthetic");
	assert.ok(!r.ok, "expected a parse error");
	return r.errors.join("\n");
};
const HEADER = "Date,Description,Amount,Status\n";

test("the synthetic fixture parses into its three cleared lines, and the pending one is skipped", () => {
	const { lines, skipped } = parse(readFileSync(fixture, "utf8"));
	assert.deepEqual(
		lines.map((l) => [l.postedOn, l.amount, l.description]),
		[
			["2026-11-02", 50000, "Owner deposit, opening capital"],
			["2026-11-05", -4200, "EXAMPLE TOOLS INC"],
			["2026-11-09", -1200, "UNKNOWN VENDOR 0142"],
		],
	);
	assert.deepEqual(skipped, [{ row: 5, reason: "not cleared: Pending" }]);
});

test("the CLI parses a given path and prints its totals", () => {
	const r = spawnSync(process.execPath, [new URL("parse-statement.ts", import.meta.url).pathname, "--bank", "synthetic", fixture.pathname], { encoding: "utf8" });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout), { lines: 3, credits_cents: 50000, debits_cents: -5400, from: "2026-11-02", to: "2026-11-09", skipped: [{ row: 5, reason: "not cleared: Pending" }] });
	assert.equal(spawnSync(process.execPath, [new URL("parse-statement.ts", import.meta.url).pathname, "--bank", "nobank", fixture.pathname]).status, 2);
});

test("CSV fields may quote commas, line breaks and doubled quotes, with a BOM and CRLF", () => {
	const r = parseCsv('﻿a,b\r\n"x, y","say ""hi""\nthere"\r\n\r\n1,\n');
	assert.deepEqual(r, { ok: true, value: [["a", "b"], ["x, y", 'say "hi"\nthere'], ["1", ""]] });
	assert.equal(parseCsv('a,"b\n').ok, false);
	assert.equal(parseCsv('a,"b"c\n').ok, false);
	assert.equal(parseCsv('a,b"c"\n').ok, false);
});

test("amounts are exact cents in the forms banks export, and anything else is refused", () => {
	const good: [string, number][] = [["1,234.56", 123456], ["-12.30", -1230], ["$5", 500], ["-$0.07", -7], ["(12.00)", -1200], ["+3.5", 350], ["0.29", 29], ["90071992547409.91", 9007199254740991]];
	for (const [raw, want] of good) assert.equal(parseAmount(raw), want, raw);
	for (const raw of ["12.345", "1,23.00", "12,", "", "abc", "--1", "(-1)", "1e3", "90071992547409.92"]) assert.equal(parseAmount(raw), undefined, raw);
});

test("dates follow the mapping's format and must exist", () => {
	assert.equal(parseDate("2026-02-28", "YYYY-MM-DD"), "2026-02-28");
	assert.equal(parseDate("2/3/2026", "MM/DD/YYYY"), "2026-02-03");
	assert.equal(parseDate("2/3/2026", "DD/MM/YYYY"), "2026-03-02");
	for (const raw of ["2026-02-30", "2026-13-01", "26-01-01", "2026/01/01"]) assert.equal(parseDate(raw, "YYYY-MM-DD"), undefined, raw);
});

test("a bad row names its row number, and a missing column names the column", () => {
	assert.match(errors(`${HEADER}2026-11-31,x,1.00,Posted\n`), /row 2: "2026-11-31" is not a YYYY-MM-DD date/);
	assert.match(errors(`${HEADER}2026-11-01,x,1.001,Posted\n`), /row 2: "1.001" is not an amount/);
	assert.match(errors(`${HEADER}2026-11-01,x,1.00\n`), /row 2: 3 cells/);
	assert.match(errors("Date,Description,Status\n"), /no column Amount/);
});

test("a zero line moves no money and is skipped", () => {
	assert.deepEqual(parse(`${HEADER}2026-11-01,check,0.00,Posted\n`), { lines: [], skipped: [{ row: 2, reason: "zero amount" }] });
});

test("a line keeps its key across files, and identical lines in one file get different keys", () => {
	const one = parse(`${HEADER}2026-11-01,COFFEE,-3.00,Posted\n`).lines;
	const two = parse(`${HEADER}2026-11-01,COFFEE,-3.00,Posted\n2026-11-01,COFFEE,-3.00,Posted\n2026-11-02,COFFEE,-3.00,Posted\n`).lines;
	assert.equal(two.length, 3);
	assert.equal(new Set(two.map((l) => l.key)).size, 3);
	assert.equal(two[0]?.key, one[0]?.key);
	assert.match(one[0]?.key ?? "", /^[0-9a-f]{64}$/);
});

test("a mapping with a bank reference keys each line by it, and debit and credit columns sign the amount", () => {
	const mapping: Mapping = { date: { column: "When", format: "MM/DD/YYYY" }, description: "Payee", amount: { debit: "Out", credit: "In" }, reference: "Id" };
	const head = "When,Payee,Out,In,Id\n";
	const both = parseStatementWith(`${head}11/03/2026,B,1.00,1.00,T3\n`, "example", mapping);
	assert.deepEqual(both.ok ? [] : both.errors, ["row 2: exactly one of Out and In must hold an amount"]);
	const r = parseStatementWith(`${head}11/02/2026,A,,500.00,T1\n11/03/2026,B,12.00,,T2\n`, "example", mapping);
	assert.ok(r.ok);
	assert.deepEqual(r.value.lines.map((l) => [l.postedOn, l.amount]), [["2026-11-02", 50000], ["2026-11-03", -1200]]);
	const renamed = parseStatementWith(`${head}11/02/2026,A renamed,,500.00,T1\n`, "example", mapping);
	assert.ok(renamed.ok);
	assert.equal(renamed.value.lines[0]?.key, r.value.lines[0]?.key);
});

test("the spec's chart of accounts is the chart in code", () => {
	const doc = readFileSync(new URL("../../../docs/spec/05-treasury.md", import.meta.url), "utf8").split("Launch chart of accounts:")[1] ?? "";
	const rows = [...doc.matchAll(/^\| (\d{4}) \| (.+?) \|$/gm)].map((m) => [m[1], m[2]]);
	assert.deepEqual(rows, Object.entries(CHART));
});
