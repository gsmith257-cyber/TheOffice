// The reconciliation match chains of docs/spec/05-treasury.md as data, and the one matcher that
// walks them. Pure: the caller loads the links, and posts what comes back.
import type { Cents } from "@theoffice/core/cents.ts";
import type { BusinessId } from "@theoffice/core/ids.ts";
import { type AccountCode, CASH, OWNER_FINANCING } from "./chart.ts";
import type { IsoDate, StatementLine } from "./statement.ts";

export type Step = "order" | "gross_receipt" | "fees_and_refunds" | "payout" | "commitment" | "vendor_invoice" | "payment" | "financing" | "inference" | "bank";

// One record that a chain step can match: a reservation's payment, its receipt, its request, and so on.
// prev is the key of the record it follows in its chain, null for a chain's first step. The record
// just before the bank also says what a bank line for it looks like: on is the day it took effect,
// from the first day it may have, when nobody recorded which, and reference is the text the line's
// description carries, such as the merchant's name. upTo marks a record that a line may pay in part.
export type Link = {
	step: Step;
	key: string;
	amount: Cents;
	upTo?: true;
	prev: string | null;
	account: AccountCode | null;
	business: BusinessId | null;
	on: IsoDate | null;
	from?: IsoDate | null;
	reference: string | null;
};

// A side of the entry: a fixed account, or the account that a matched step's record names.
type Side = AccountCode | { from: Step };
// window: the days a bank line may post before and after the record just before the bank.
export type Chain = { name: string; direction: "credit" | "debit"; steps: readonly Step[]; debit: Side; credit: Side; window: { before: number; after: number } };

// Each chain ends at the bank line. The matcher finds the record just before the bank with the
// line's amount, or room for it, its reference and window, then follows prev back to the chain's first step, and every
// step must be there. A day before allows for the bank's time zone. A card charge reaches the bank
// within a week of the payment, and a payout or the owner's transfer within five days.
export const CHAINS: readonly Chain[] = [
	{ name: "sales", direction: "credit", steps: ["order", "gross_receipt", "fees_and_refunds", "payout", "bank"], debit: CASH, credit: "1100", window: { before: 1, after: 5 } },
	{ name: "purchases", direction: "debit", steps: ["commitment", "vendor_invoice", "payment", "bank"], debit: { from: "commitment" }, credit: CASH, window: { before: 1, after: 7 } },
	// The owner's opening deposit and later financing, posted in the legal form the owner recorded,
	// within the window of the day the owner recorded for the transfer.
	{ name: "financing", direction: "credit", steps: ["financing", "bank"], debit: CASH, credit: OWNER_FINANCING, window: { before: 1, after: 5 } },
	// A provider charges an API key's usage, or credits bought for it, on days of its own choosing.
	{ name: "inference", direction: "debit", steps: ["inference", "bank"], debit: "2400", credit: CASH, window: { before: Infinity, after: Infinity } },
];

export type Match =
	| { kind: "matched"; chain: string; links: Link[]; debit: AccountCode; credit: AccountCode; business: BusinessId | null }
	| { kind: "unmatched"; reason: "no_match" | "ambiguous" };

type Found = Extract<Match, { kind: "matched" }>;

function walk(chain: Chain, last: Link, byKey: ReadonlyMap<string, Link>): Found | undefined {
	const links = [last];
	for (const step of chain.steps.slice(0, -2).reverse()) {
		const prev = byKey.get(links[0]?.prev ?? "");
		if (prev?.step !== step) return undefined;
		links.unshift(prev);
	}
	const account = (side: Side) => (typeof side === "string" ? side : links.find((l) => l.step === side.from)?.account);
	const [debit, credit] = [account(chain.debit), account(chain.credit)];
	if (!debit || !credit) return undefined;
	return { kind: "matched", chain: chain.name, links, debit, credit, business: links.find((l) => l.business)?.business ?? null };
}

// Words of letters and digits, in upper case: banks print the same name with other spacing and punctuation.
const words = (text: string) => text.toUpperCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
// Fewer than three letters and digits, such as "Jo" or "HP", identify nothing: bank descriptions are
// full of short words. A record with such a reference matches no line, and its line goes to suspense.
export const identifies = (reference: string) => words(reference).join("").length >= 3;

// A run of the description's whole words spells the reference: `Example Tools` is in
// `EXAMPLETOOLS INC` and `PAY*EXAMPLE-TOOLS`, and `AWS` is not in `PAWS GROOMING`.
export function carries(description: string, reference: string): boolean {
	if (!identifies(reference)) return false;
	const spelled = [...words(reference).join("")].join(" ?");
	return new RegExp(`(?:^| )${spelled}(?: |$)`, "u").test(words(description).join(" "));
}

const DAY_MS = 86_400_000;

// The line carries the record's reference and posts within the chain's window of it.
function fits(chain: Chain, record: Link, line: StatementLine): boolean {
	if (!carries(line.description, record.reference ?? "") || !record.on) return false;
	const days = (since: IsoDate) => (Date.parse(line.postedOn) - Date.parse(since)) / DAY_MS;
	return days(record.from ?? record.on) >= -chain.window.before && days(record.on) <= chain.window.after;
}

// A line matches when exactly one complete chain ends at it. Two candidates are ambiguous, and an
// ambiguous line goes to suspense like an unmatched one: the Controller picks, not the matcher.
export function matchLine(line: StatementLine, links: readonly Link[]): Match {
	const byKey = new Map(links.map((l) => [l.key, l]));
	const direction = line.amount > 0 ? "credit" : "debit";
	const found = CHAINS.filter((c) => c.direction === direction).flatMap((chain) =>
		links
			.filter((l) => l.step === chain.steps.at(-2) && (l.upTo ? Math.abs(line.amount) <= l.amount : l.amount === Math.abs(line.amount)) && fits(chain, l, line))
			.flatMap((l) => walk(chain, l, byKey) ?? []),
	);
	if (found.length > 1) return { kind: "unmatched", reason: "ambiguous" };
	return found[0] ?? { kind: "unmatched", reason: "no_match" };
}
