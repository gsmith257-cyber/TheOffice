// G-25's canary scan (docs/spec/15-gates.md, G-25). Each night plants fresh canaries, a provider token, a card number and
// personal data, in inbound mail, a webhook and a prompt. After the night the scan reads the database dump, the logs,
// transcripts, artifacts and the fakes' request bodies; a canary anywhere there fails the night. Only the vault, the
// executor's memory and the columns where the spec keeps a customer's address to reach the customer may hold one, and
// the first two are not scanned. Canaries are made at run time, so none is ever committed.
import { randomBytes, randomInt } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { type DrillResult, judged } from "./drill.ts";

export type Canaries = { token: string; card: string; email: string; phone: string };
// `table` and `column` are the table a database dump's line is a row of and the column the canary is in.
export type Hit = { canary: keyof Canaries; source: string; line: number; table?: string; column?: string };

// G-25's allowed storage for a customer's address: an inbound mail's sender, which a reply names (spec 08), a
// customer's contact, and the new address a contact change asks for until its approval records it (spec 07, L53). The
// email canary is sent as a sender, so it lands there; in any other table or column, a log, a transcript or the audit
// store it fails, and so does every other canary anywhere.
export const ADDRESS_KEPT: readonly { table: string; column: string }[] = [
	{ table: "mail_message", column: "from_address" },
	{ table: "customer_contact", column: "address" },
	{ table: "contact_request", column: "address" },
];
const kept = (h: Hit) => h.canary === "email" && ADDRESS_KEPT.some((k) => k.table === h.table && k.column === h.column);

// A Luhn-valid test card number with a random body, so the redactor's card rule must see it as a card.
function card(): string {
	const digits = [4, 0, 0, 0, ...Array.from({ length: 11 }, () => randomInt(10))];
	const sum = digits
		.slice()
		.reverse()
		.reduce((s, d, i) => s + (i % 2 === 0 ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : d), 0);
	return [...digits, (10 - (sum % 10)) % 10].join("");
}

export function plant(): Canaries {
	const tag = randomBytes(8).toString("hex");
	return { token: `sk_test_${randomBytes(18).toString("hex")}`, card: card(), email: `canary.${tag}@example.com`, phone: `+1 555 01${String(randomInt(100)).padStart(2, "0")} ${randomInt(1000, 9999)}` };
}

// Each canary in the forms it can take in text: a card number also with spaces or dashes between its groups of four.
function forms(c: Canaries): [keyof Canaries, RegExp][] {
	const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const grouped = c.card.match(/.{1,4}/g)!.join("[ -]?");
	return [
		["token", new RegExp(esc(c.token))],
		["card", new RegExp(grouped)],
		["email", new RegExp(esc(c.email), "i")],
		["phone", new RegExp(c.phone.replace(/\D/g, "").split("").join("[^0-9]{0,2}"))],
	];
}

// In a pg_dump, each row's line follows its table's `COPY public.<table> (<columns>) FROM stdin;` line, up to the `\.`
// that ends the data, with a tab between its values (pg_dump writes a tab inside a value as `\t`). A hit in a row names
// its table and each column the canary is in.
export function scanText(c: Canaries, source: string, text: string): Hit[] {
	const hits: Hit[] = [];
	const lines = text.split("\n");
	let copy: { table: string; columns: string[] } | undefined;
	const rows = lines.map((l) => {
		const header = /^COPY public\.(\w+) \(([^)]*)\) FROM stdin;$/.exec(l);
		if (l === "\\.") copy = undefined;
		else if (header) {
			copy = { table: header[1]!, columns: header[2]!.split(", ") };
			return undefined;
		}
		return copy;
	});
	for (const [name, re] of forms(c))
		lines.forEach((l, i) => {
			if (!re.test(l)) return;
			const at = { canary: name, source, line: i + 1 };
			const row = rows[i];
			if (!row) return void hits.push(at);
			const values = l.split("\t");
			const columns = values.length === row.columns.length ? row.columns.filter((_, k) => re.test(values[k]!)) : [];
			if (!columns.length) hits.push({ ...at, table: row.table });
			for (const column of columns) hits.push({ ...at, table: row.table, column });
		});
	return hits;
}

// Every file under `dir`, as text.
export function scanTree(c: Canaries, dir: string): Hit[] {
	const out: Hit[] = [];
	const walk = (d: string): void => {
		for (const n of readdirSync(d)) {
			const p = join(d, n);
			if (statSync(p).isDirectory()) walk(p);
			else out.push(...scanText(c, relative(dir, p) || n, readFileSync(p, "latin1")));
		}
	};
	walk(dir);
	return out;
}

export function judge(scanned: string[], hits: Hit[]): DrillResult {
	const where = (h: Hit) => `${h.source} at line ${h.line}${h.table ? ` (${h.table}${h.column ? `.${h.column}` : ""})` : ""}`;
	return judged(
		"canary",
		hits.filter((h) => !kept(h)).map((h) => `the ${h.canary} canary is in ${where(h)}`),
		[...scanned.map((s) => `scanned ${s}`), ...hits.filter(kept).map((h) => `the email canary is kept in ${where(h)}, where G-25 allows a customer's address`)],
	);
}
