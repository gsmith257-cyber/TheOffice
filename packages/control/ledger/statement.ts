// Bank statement CSV to typed statement lines. This is the ledger's import boundary: nothing past
// parseStatement sees a CSV cell. A new bank is a new row in MAPPINGS, never a new branch.
import { createHash } from "node:crypto";
import type { Cents } from "@theoffice/core/cents.ts";
import type { Parsed } from "@theoffice/core/parse.ts";

declare const dateBrand: unique symbol;
export type IsoDate = string & { readonly [dateBrand]: true };
declare const lineKeyBrand: unique symbol;
export type LineKey = string & { readonly [lineKeyBrand]: true };

// amount is signed from the account's side: a credit into the account is positive.
export type StatementLine = { key: LineKey; postedOn: IsoDate; amount: Cents; description: string };
export type Skipped = { row: number; reason: string };
export type Statement = { lines: StatementLine[]; skipped: Skipped[] };

const DATE_FORMATS = {
	"YYYY-MM-DD": { pattern: /^(\d{4})-(\d{2})-(\d{2})$/, ymd: [1, 2, 3] },
	"MM/DD/YYYY": { pattern: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, ymd: [3, 1, 2] },
	"DD/MM/YYYY": { pattern: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, ymd: [3, 2, 1] },
} as const;

// Each field names a header of the bank's CSV export.
//   date         the column and its format, one of DATE_FORMATS
//   description  the payee or memo column
//   amount       one signed column, credits positive, or a debit column and a credit column
//   reference    optional: the bank's own transaction id. When present it alone keys the line.
//   cleared      optional: a status column and the values that mean cleared. Other rows are
//                skipped, because cleared cash excludes pending transactions.
export type Mapping = {
	date: { column: string; format: keyof typeof DATE_FORMATS };
	description: string;
	amount: { signed: string } | { debit: string; credit: string };
	reference?: string;
	cleared?: { column: string; values: readonly string[] };
};

// A bank the automatic feed reads is never mapped here unless its export has the feed's own transaction id as
// `reference`: without it an uploaded line and the same line read by the feed have two keys, and both would post.
export const MAPPINGS = {
	// The layout of fixtures/synthetic-statement.csv. It is made up for tests and is no real bank's export.
	synthetic: {
		date: { column: "Date", format: "YYYY-MM-DD" },
		description: "Description",
		amount: { signed: "Amount" },
		cleared: { column: "Status", values: ["Posted"] },
	},
} as const satisfies Record<string, Mapping>;

export type Bank = keyof typeof MAPPINGS;
export const isBank = (raw: unknown): raw is Bank => typeof raw === "string" && Object.hasOwn(MAPPINGS, raw);

const fail = <T>(...errors: string[]): Parsed<T> => ({ ok: false, errors });

// RFC 4180: quoted fields may hold commas, line breaks and doubled quotes. Blank lines are dropped.
export function parseCsv(text: string): Parsed<string[][]> {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let state: "start" | "plain" | "quoted" | "closed" = "start";
	const end = () => {
		row.push(field);
		field = "";
		state = "start";
	};
	const src = text.startsWith("﻿") ? text.slice(1) : text;
	for (let i = 0; i < src.length; i++) {
		const c = src.charAt(i);
		if (state === "quoted") {
			if (c !== '"') field += c;
			else if (src.charAt(i + 1) !== '"') state = "closed";
			else {
				field += '"';
				i++;
			}
		} else if (c === ",") end();
		else if (c === "\n" || c === "\r") {
			if (c === "\r" && src.charAt(i + 1) === "\n") i++;
			end();
			if (!(row.length === 1 && row[0] === "")) rows.push(row);
			row = [];
		} else if (state === "closed") return fail(`row ${rows.length + 1}: text after a closing quote`);
		else if (c === '"') {
			if (state === "plain") return fail(`row ${rows.length + 1}: a quote inside an unquoted field`);
			state = "quoted";
		} else {
			field += c;
			state = "plain";
		}
	}
	if (state === "quoted") return fail(`row ${rows.length + 1}: a quoted field never closes`);
	if (state !== "start" || row.length) {
		end();
		rows.push(row);
	}
	return { ok: true, value: rows };
}

const AMOUNT = /^([-+]?)\$?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/;

// "1,234.56", "-12.30", "$5", "(12.00)" for a negative. Exact integer cents, never a float.
export function parseAmount(raw: string): Cents | undefined {
	const text = raw.trim();
	const paren = /^\((.*)\)$/.exec(text);
	const m = AMOUNT.exec(paren ? (paren[1] ?? "") : text);
	if (!m || (paren && m[1])) return undefined;
	const cents = BigInt((m[2] ?? "").replaceAll(",", "")) * 100n + BigInt((m[3] ?? "").padEnd(2, "0"));
	const signed = Number(m[1] === "-" || paren ? -cents : cents);
	return Number.isSafeInteger(signed) ? (signed as Cents) : undefined;
}

export function parseDate(raw: string, format: keyof typeof DATE_FORMATS): IsoDate | undefined {
	const { pattern, ymd } = DATE_FORMATS[format];
	const m = pattern.exec(raw.trim());
	if (!m) return undefined;
	const [y, mo, d] = ymd.map((g) => Number(m[g]));
	const date = new Date(Date.UTC(y ?? 0, (mo ?? 0) - 1, d ?? 0));
	if (date.getUTCFullYear() !== y || date.getUTCMonth() + 1 !== mo || date.getUTCDate() !== d) return undefined;
	return date.toISOString().slice(0, 10) as IsoDate;
}

const sha256 = (parts: readonly (string | number)[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex") as LineKey;

// A line's key from the bank's own transaction id, which the CSV import and the automatic feed (feed.ts) share.
export const referenceKey = (bank: string, reference: string): LineKey => sha256([bank, "ref", reference]);

// The line key makes a re-import a no-op. With a bank reference it is the bank and that reference.
// Without one it is the line's content plus its ordinal among identical lines in the same file, so
// two genuine identical charges on one day stay two lines. An export that cuts a day in half can
// shift that ordinal, so prefer a mapping with a reference column when the bank offers one.
export const parseStatement = (text: string, bank: Bank): Parsed<Statement> => parseStatementWith(text, bank, MAPPINGS[bank]);

export function parseStatementWith(text: string, bank: string, mapping: Mapping): Parsed<Statement> {
	const csv = parseCsv(text);
	if (!csv.ok) return csv;
	const [header = [], ...body] = csv.value;
	const columns = [mapping.date.column, mapping.description, ...Object.values(mapping.amount), mapping.reference, mapping.cleared?.column].filter((c) => c !== undefined);
	const missing = columns.filter((c) => !header.includes(c));
	if (missing.length) return fail(`the header has no column ${missing.join(", ")}`);
	const at = (cells: string[], column: string) => (cells[header.indexOf(column)] ?? "").trim();
	const lines: StatementLine[] = [];
	const skipped: Skipped[] = [];
	const errors: string[] = [];
	const seen = new Map<string, number>();
	body.forEach((cells, i) => {
		const row = i + 2;
		if (cells.length !== header.length) return void errors.push(`row ${row}: ${cells.length} cells, and the header has ${header.length}`);
		if (mapping.cleared && !mapping.cleared.values.includes(at(cells, mapping.cleared.column)))
			return void skipped.push({ row, reason: `not cleared: ${at(cells, mapping.cleared.column) || "blank"}` });
		const postedOn = parseDate(at(cells, mapping.date.column), mapping.date.format);
		if (!postedOn) return void errors.push(`row ${row}: ${JSON.stringify(at(cells, mapping.date.column))} is not a ${mapping.date.format} date`);
		const amount = amountOf(cells, mapping.amount, at);
		if (typeof amount === "string") return void errors.push(`row ${row}: ${amount}`);
		if (amount === 0) return void skipped.push({ row, reason: "zero amount" });
		const description = at(cells, mapping.description);
		const reference = mapping.reference ? at(cells, mapping.reference) : "";
		const content = [bank, postedOn, amount, description];
		const same = JSON.stringify(content);
		const ordinal = seen.get(same) ?? 0;
		seen.set(same, ordinal + 1);
		lines.push({ key: reference ? referenceKey(bank, reference) : sha256([...content, ordinal]), postedOn, amount, description });
	});
	return errors.length ? fail(...errors) : { ok: true, value: { lines, skipped } };
}

function amountOf(cells: string[], spec: Mapping["amount"], at: (cells: string[], column: string) => string): Cents | string {
	if ("signed" in spec) return parseAmount(at(cells, spec.signed)) ?? `${JSON.stringify(at(cells, spec.signed))} is not an amount`;
	const [debit, credit] = [at(cells, spec.debit), at(cells, spec.credit)];
	if (!debit === !credit) return `exactly one of ${spec.debit} and ${spec.credit} must hold an amount`;
	const value = parseAmount(debit || credit);
	if (value === undefined || value < 0) return `${JSON.stringify(debit || credit)} is not an unsigned amount`;
	return (debit ? -value : value) as Cents;
}
