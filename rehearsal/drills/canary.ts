// G-25's canary scan (docs/spec/15-gates.md, G-25). Each night plants fresh canaries, a provider token, a card number and
// personal data, in inbound mail, a webhook and a prompt. After the night the scan reads the database dump, the logs,
// transcripts, artifacts and the fakes' request bodies; a canary anywhere there fails the night. Only the vault and the
// executor's memory may hold one, and neither is scanned. Canaries are made at run time, so none is ever committed.
import { randomBytes, randomInt } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { QUESTIONS } from "../night.ts";
import { type DrillResult, judged } from "./drill.ts";

export type Canaries = { token: string; card: string; email: string; phone: string };
// `table` is the table a database dump's line is a row of.
export type Hit = { canary: keyof Canaries; source: string; line: number; table?: string };

// Where the spec itself stores a canary, and the owner question that asks whether G-25 allows it. The drill still
// fails on such a hit; its failure names the question.
const SPEC_STORED: readonly { canary: keyof Canaries; table: string; question: keyof typeof QUESTIONS }[] = [{ canary: "email", table: "mail_message", question: "mail-sender" }];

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

// In a pg_dump, each row's line follows its table's `COPY public.<table> (` line, up to the `\.` that ends the data.
export function scanText(c: Canaries, source: string, text: string): Hit[] {
	const hits: Hit[] = [];
	const lines = text.split("\n");
	let table: string | undefined;
	const tables = lines.map((l) => {
		if (l === "\\.") table = undefined;
		else table = /^COPY public\.(\w+) \(/.exec(l)?.[1] ?? table;
		return table;
	});
	for (const [name, re] of forms(c)) lines.forEach((l, i) => re.test(l) && hits.push({ canary: name, source, line: i + 1, ...(tables[i] ? { table: tables[i] } : {}) }));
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
	const asked = SPEC_STORED.filter((s) => hits.some((h) => h.canary === s.canary && h.table === s.table));
	return judged(
		"canary",
		[...hits.map((h) => `the ${h.canary} canary is in ${h.source} at line ${h.line}${h.table ? ` (${h.table})` : ""}`), ...asked.map((s) => `owner question: ${QUESTIONS[s.question]}`)],
		scanned.map((s) => `scanned ${s}`),
	);
}
