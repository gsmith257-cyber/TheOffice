import assert from "node:assert/strict";
import { test } from "node:test";
import type { Cents } from "@theoffice/core/cents.ts";
import type { BusinessId } from "@theoffice/core/ids.ts";
import { type Link, matchLine } from "./match.ts";
import type { IsoDate, LineKey, StatementLine } from "./statement.ts";

const BIZ = "biz_00000000000000000000000001" as BusinessId;
const line = (amount: number, description = "EXAMPLE TOOLS INC", postedOn = "2026-11-05"): StatementLine => ({
	key: `k${amount}` as LineKey,
	postedOn: postedOn as IsoDate,
	amount: amount as Cents,
	description,
});
const link = (step: Link["step"], key: string, amount: number, prev: string | null, extra: Partial<Link> = {}): Link => ({
	step,
	key,
	amount: amount as Cents,
	prev,
	account: null,
	business: null,
	on: null,
	reference: null,
	...extra,
});
const purchase = (n: number, amount: number, account: Link["account"] = "5400", merchant = "Example Tools"): Link[] => [
	link("payment", `res${n}`, amount, `rcp${n}`, { business: BIZ, on: "2026-11-04" as IsoDate, reference: merchant }),
	link("vendor_invoice", `rcp${n}`, amount, `req${n}`, { business: BIZ }),
	link("commitment", `req${n}`, amount, null, { account, business: BIZ }),
];
const financing = (amount: number, reference = "Owner deposit") => link("financing", "evt1", amount, null, { on: "2026-11-04" as IsoDate, reference });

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
	const m = matchLine(line(50000, "OWNER DEPOSIT, opening capital"), [financing(50000)]);
	assert.deepEqual(m.kind === "matched" && [m.chain, m.debit, m.credit], ["financing", "1000", "3000"]);
});

test("a line matches only a record whose reference its description carries, ignoring case, spaces and punctuation", () => {
	assert.equal(matchLine(line(50000, "STRIPE PAYOUT"), [financing(50000)]).kind, "unmatched");
	assert.equal(matchLine(line(50000, "owner-deposit 0142"), [financing(50000)]).kind, "matched");
	assert.equal(matchLine(line(-4200, "OTHER VENDOR"), purchase(1, 4200)).kind, "unmatched");
	assert.equal(matchLine(line(50000, "OWNER DEPOSIT"), [financing(50000, " - ")]).kind, "unmatched");
	assert.equal(matchLine(line(-4200, "EXAMPLE TOOLS INC"), [link("payment", "res1", 4200, "rcp1", { on: "2026-11-04" as IsoDate }), ...purchase(1, 4200).slice(1)]).kind, "unmatched");
});

test("a reference matches only whole words of the description, and one of fewer than three letters and digits matches nothing", () => {
	const merchant = (description: string, name: string) => matchLine(line(-4200, description), purchase(1, 4200, "5400", name)).kind;
	assert.equal(merchant("PAWS GROOMING SALON", "AWS"), "unmatched");
	assert.equal(merchant("AWS EMEA 0142", "AWS"), "matched");
	assert.equal(merchant("EXAMPLETOOLS INC", "Example Tools"), "matched");
	assert.equal(merchant("PAY*EXAMPLE-TOOLS", "Example Tools"), "matched");
	assert.equal(merchant("EXAMPLE TOOLSHED", "Example Tools"), "unmatched");
	assert.equal(merchant("HP STORE", "HP"), "unmatched");
	assert.equal(matchLine(line(50000, "STRIPE PAYOUT JOB 8812"), [financing(50000, "Jo")]).kind, "unmatched");
	assert.equal(matchLine(line(50000, "JO SMITH LOAN"), [financing(50000, "Jo")]).kind, "unmatched");
});

test("owner financing matches only a deposit dated within its chain's window of the day the owner recorded", () => {
	const at = (postedOn: string) => matchLine(line(50000, "OWNER DEPOSIT", postedOn), [financing(50000)]).kind;
	assert.deepEqual(["2026-11-02", "2026-11-03", "2026-11-09", "2026-11-10", "2026-12-20"].map(at), ["unmatched", "matched", "matched", "unmatched", "unmatched"]);
	assert.equal(matchLine(line(50000, "OWNER DEPOSIT"), [{ ...financing(50000), on: null }]).kind, "unmatched");
});

test("a purchase matches only a debit dated within its chain's window of the payment", () => {
	const at = (postedOn: string) => matchLine(line(-4200, "EXAMPLE TOOLS INC", postedOn), purchase(1, 4200)).kind;
	assert.deepEqual(["2026-11-02", "2026-11-03", "2026-11-11", "2026-11-12", "2026-12-20"].map(at), ["unmatched", "matched", "matched", "unmatched", "unmatched"]);
});

test("a purchase the owner made by hand matches a debit from the day it was asked for to a week after the owner's answer", () => {
	const [payment, ...rest] = purchase(1, 4200) as [Link, Link, Link];
	const at = (postedOn: string) => matchLine(line(-4200, "EXAMPLE TOOLS INC", postedOn), [{ ...payment, from: "2026-10-30" as IsoDate }, ...rest]).kind;
	assert.deepEqual(["2026-10-28", "2026-10-29", "2026-11-02", "2026-11-11", "2026-11-12"].map(at), ["unmatched", "matched", "matched", "matched", "unmatched"]);
});

test("a payout credit matches only when its sales chain is complete, and posts from processor clearing", () => {
	const payout = link("payout", "po1", 900, "fee1", { on: "2026-11-04" as IsoDate, reference: "STRIPE" });
	const sales = [payout, link("fees_and_refunds", "fee1", 900, "rc1"), link("gross_receipt", "rc1", 1000, "ord1"), link("order", "ord1", 1000, null)];
	const m = matchLine(line(900, "STRIPE PAYOUT"), sales);
	assert.deepEqual(m.kind === "matched" && [m.chain, m.debit, m.credit], ["sales", "1000", "1100"]);
	assert.deepEqual(matchLine(line(900, "STRIPE PAYOUT"), sales.slice(0, 3)), { kind: "unmatched", reason: "no_match" });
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
	assert.equal(matchLine(line(-50000, "OWNER DEPOSIT"), [financing(50000)]).kind, "unmatched");
});

test("a provider's charge pays the inference obligation in part or whole, on any day, and posts to what the company owes for inference", () => {
	const owed = link("inference", "obl1", 5000, null, { upTo: true, on: "2026-12-30" as IsoDate, reference: "Anthropic" });
	for (const amount of [-1, -5000]) {
		const m = matchLine(line(amount, "ANTHROPIC, PBC"), [owed]);
		assert.ok(m.kind === "matched");
		assert.deepEqual([m.chain, m.debit, m.credit], ["inference", "2400", "1000"]);
	}
	assert.deepEqual(matchLine(line(-5001, "ANTHROPIC, PBC"), [owed]), { kind: "unmatched", reason: "no_match" });
	assert.deepEqual(matchLine(line(-50, "EXAMPLE TOOLS INC"), [owed]), { kind: "unmatched", reason: "no_match" });
	// A purchase of the same amount from the same vendor could be either, so the Controller says which.
	assert.deepEqual(matchLine(line(-5000, "ANTHROPIC, PBC"), [owed, ...purchase(1, 5000, "5400", "Anthropic")]), { kind: "unmatched", reason: "ambiguous" });
});

test("two candidates for one line are ambiguous, and the line goes to suspense", () => {
	assert.deepEqual(matchLine(line(-4200), [...purchase(1, 4200), ...purchase(2, 4200)]), { kind: "unmatched", reason: "ambiguous" });
});
