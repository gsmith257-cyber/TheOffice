// The reconciliation match chains of docs/spec/05-treasury.md as data, and the one matcher that
// walks them. Pure: the caller loads the links, and posts what comes back.
import type { Cents } from "@theoffice/core/cents.ts";
import type { BusinessId } from "@theoffice/core/ids.ts";
import { type AccountCode, CASH, OWNER_FINANCING } from "./chart.ts";
import type { StatementLine } from "./statement.ts";

export type Step = "order" | "gross_receipt" | "fees_and_refunds" | "payout" | "commitment" | "vendor_invoice" | "payment" | "financing" | "bank";

// One record that a chain step can match: a reservation's payment, its receipt, its request, and so on.
// prev is the key of the record it follows in its chain, null for a chain's first step.
export type Link = { step: Step; key: string; amount: Cents; prev: string | null; account: AccountCode | null; business: BusinessId | null };

// A side of the entry: a fixed account, or the account that a matched step's record names.
type Side = AccountCode | { from: Step };
export type Chain = { name: string; direction: "credit" | "debit"; steps: readonly Step[]; debit: Side; credit: Side };

// Each chain ends at the bank line. The matcher finds the record just before the bank, then follows
// prev back to the chain's first step, and every step must be there.
export const CHAINS: readonly Chain[] = [
	{ name: "sales", direction: "credit", steps: ["order", "gross_receipt", "fees_and_refunds", "payout", "bank"], debit: CASH, credit: "1100" },
	{ name: "purchases", direction: "debit", steps: ["commitment", "vendor_invoice", "payment", "bank"], debit: { from: "commitment" }, credit: CASH },
	// The owner's opening deposit and later financing, posted in the legal form the owner recorded.
	{ name: "financing", direction: "credit", steps: ["financing", "bank"], debit: CASH, credit: OWNER_FINANCING },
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

// A line matches when exactly one complete chain ends at it. Two candidates are ambiguous, and an
// ambiguous line goes to suspense like an unmatched one: the Controller picks, not the matcher.
export function matchLine(line: StatementLine, links: readonly Link[], used: ReadonlySet<string> = new Set()): Match {
	const byKey = new Map(links.map((l) => [l.key, l]));
	const direction = line.amount > 0 ? "credit" : "debit";
	const found = CHAINS.filter((c) => c.direction === direction).flatMap((chain) =>
		links
			.filter((l) => l.step === chain.steps.at(-2) && l.amount === Math.abs(line.amount) && !used.has(l.key))
			.flatMap((l) => walk(chain, l, byKey) ?? []),
	);
	if (found.length > 1) return { kind: "unmatched", reason: "ambiguous" };
	return found[0] ?? { kind: "unmatched", reason: "no_match" };
}

// Lines in statement order. A record matched by one line is spent for the lines after it.
export function matchStatement(lines: readonly StatementLine[], links: readonly Link[]): Match[] {
	const used = new Set<string>();
	return lines.map((line) => {
		const m = matchLine(line, links, used);
		if (m.kind === "matched") for (const l of m.links) used.add(l.key);
		return m;
	});
}
