import assert from "node:assert/strict";
import { test } from "node:test";
import type { Cents } from "@theoffice/core/cents.ts";
import type { BusinessId } from "@theoffice/core/ids.ts";
import { type Link, matchLine, matchStatement } from "./match.ts";
import type { IsoDate, LineKey, StatementLine } from "./statement.ts";

const BIZ = "biz_00000000000000000000000001" as BusinessId;
const line = (amount: number, key = `k${amount}`): StatementLine => ({ key: key as LineKey, postedOn: "2026-11-05" as IsoDate, amount: amount as Cents, description: "x" });
const link = (step: Link["step"], key: string, amount: number, prev: string | null, extra: Partial<Link> = {}): Link => ({ step, key, amount: amount as Cents, prev, account: null, business: null, ...extra });
const purchase = (n: number, amount: number, account: Link["account"] = "5400"): Link[] => [
	link("payment", `res${n}`, amount, `rcp${n}`, { business: BIZ }),
	link("vendor_invoice", `rcp${n}`, amount, `req${n}`, { business: BIZ }),
	link("commitment", `req${n}`, amount, null, { account, business: BIZ }),
];

test("a debit matches a settled purchase through its whole chain, and posts to the commitment's account", () => {
	assert.deepEqual(matchLine(line(-4200), purchase(1, 4200)), {
		kind: "matched",
		chain: "purchases",
		links: [...purchase(1, 4200)].reverse(),
		debit: "5400",
		credit: "1000",
		business: BIZ,
	});
});

test("a credit matches the owner's financing and posts to owner financing", () => {
	const m = matchLine(line(50000), [link("financing", "evt1", 50000, null)]);
	assert.deepEqual(m.kind === "matched" && [m.chain, m.debit, m.credit], ["financing", "1000", "3000"]);
});

test("a payout credit matches only when its sales chain is complete, and posts from processor clearing", () => {
	const sales = [link("payout", "po1", 900, "fee1"), link("fees_and_refunds", "fee1", 900, "rc1"), link("gross_receipt", "rc1", 1000, "ord1"), link("order", "ord1", 1000, null)];
	const m = matchLine(line(900), sales);
	assert.deepEqual(m.kind === "matched" && [m.chain, m.debit, m.credit], ["sales", "1000", "1100"]);
	assert.deepEqual(matchLine(line(900), sales.slice(0, 3)), { kind: "unmatched", reason: "no_match" });
});

test("a chain with a missing step does not match", () => {
	const [payment, , commitment] = purchase(1, 4200) as [Link, Link, Link];
	assert.deepEqual(matchLine(line(-4200), [payment, commitment]), { kind: "unmatched", reason: "no_match" });
});

test("a commitment that names no ledger account does not match", () => {
	assert.deepEqual(matchLine(line(-4200), purchase(1, 4200, null)), { kind: "unmatched", reason: "no_match" });
});

test("direction counts: a credit never matches a purchase, and a debit never matches financing", () => {
	assert.equal(matchLine(line(4200), purchase(1, 4200)).kind, "unmatched");
	assert.equal(matchLine(line(-50000), [link("financing", "evt1", 50000, null)]).kind, "unmatched");
});

test("two candidates for one line are ambiguous, and the line goes to suspense", () => {
	assert.deepEqual(matchLine(line(-4200), [...purchase(1, 4200), ...purchase(2, 4200)]), { kind: "unmatched", reason: "ambiguous" });
});

test("a record matched by one line is spent for the next", () => {
	const ms = matchStatement([line(-4200, "a"), line(-4200, "b")], purchase(1, 4200));
	assert.deepEqual(ms.map((m) => m.kind), ["matched", "unmatched"]);
});
