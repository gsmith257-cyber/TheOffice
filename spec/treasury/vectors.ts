// Golden scenarios for the treasury rules. Each `expect` is a number stated in the source plan or in docs/spec/05-treasury.md.
//   node spec/treasury/vectors.ts          check the model against every expectation and against vectors.json
//   node spec/treasury/vectors.ts --write  regenerate vectors.json after an intended rule change
import { readFileSync, writeFileSync } from "node:fs";
import { EVENT_TYPES, RECHECK_RESULTS, REJECTIONS, apply, checkInvariants, derive, emptyState, parsePolicy, recheck, routeApprover } from "./model.ts";
import type { Approver, Category, Derived, Event, Policy, Rejection, State } from "./model.ts";

const here = new URL(".", import.meta.url);
const rawPolicy: unknown = JSON.parse(readFileSync(new URL("policy.launch.json", here), "utf8"));
const parsed = parsePolicy(rawPolicy);
if (!parsed.ok) {
	console.error(`policy.launch.json is invalid:\n${parsed.errors.join("\n")}`);
	process.exit(1);
}
const policy: Policy = parsed.policy;

type Expect = Partial<Omit<Derived, "envelopes" | "limits" | "ceilings">> & {
	envelopes?: Partial<Record<Category, number>>;
	ceilings?: Derived["ceilings"];
	limits?: Partial<Record<Approver, number>>;
};
type Step =
	| { event: Event; outcome?: "applied" | "duplicate" | Rejection; expect?: Expect }
	| { recheck: string; at: string; expect: "ok" | Rejection }
	| { route: { amount: number; business: string | null; vendor: string; at: string; requester?: Approver; active?: Approver[] }; expect: Approver | null };
interface Scenario {
	name: string;
	source: string;
	steps: Step[];
}

const t = (h: number) => new Date(Date.parse("2026-12-01T00:00:00Z") + h * 3_600_000).toISOString();
let n = 0;
const id = () => `evt-${++n}`;
const sync = (h = 0): Step => ({ event: { type: "feed.synced", id: id(), at: t(h) } });
const deposit = (amount: number, h = 0): Step => ({ event: { type: "deposit.cleared", id: id(), amount, at: t(h) } });
const owe = (obligation: string, amount: number): Step => ({ event: { type: "obligation.opened", id: id(), obligation, amount, at: t(0) } });
const reserve = (
	reservation: string,
	category: Category,
	amount: number,
	approver: Approver,
	vendor = "vendor-a",
	h = 1,
	ceilings: string[] = [],
): { event: Event } => ({
	event: { type: "reservation.requested", id: `req-${reservation}`, reservation, category, ceilings, amount, approver, business: "biz-1", vendor, at: t(h) },
});
const cap = (ceiling: string, limit: number): Step => ({ event: { type: "ceiling.set", id: id(), ceiling, limit, at: t(0) } });
const settle = (reservation: string, amount: number, bankTxn: string): { event: Event } => ({
	event: { type: "reservation.settled", id: bankTxn, reservation, amount, at: t(2) },
});
const review = (h = 0): Step => ({ event: { type: "treasury.reviewed", id: id(), at: t(h) } });
const unhold = (obligation: string): Step => ({ event: { type: "obligation.cancelled", id: id(), obligation, at: t(1) } });
const pay = (obligation: string, amount: number): Step => ({ event: { type: "obligation.paid", id: id(), obligation, amount, at: t(1) } });
const opening = (): Step[] => [sync(), deposit(50_000), review()];
const suspend = (item: string, amount: number, h = 1): Step => ({ event: { type: "suspense.opened", id: id(), item, amount, at: t(h) } });
const unsuspend = (item: string, h = 1): Step => ({ event: { type: "suspense.cleared", id: id(), item, at: t(h) } });
const release = (reservation: string): { event: Event } => ({ event: { type: "reservation.released", id: id(), reservation, at: t(2) } });
const as = (step: { event: Event }, eventId: string): { event: Event } => ({ event: { ...step.event, id: eventId } });
const sized = (step: { event: Event }, amount: number): { event: Event } => ({ event: { ...step.event, amount } as Event });
// Company hosting: a reservation that names no business, only the entity whose state this is.
const company = (step: { event: Event }): { event: Event } => ({ event: { ...step.event, business: null } as Event });

const scenarios: Scenario[] = [
	{
		name: "opening funding",
		source: "source plan section 7, bank scenario table row 1 and the allocation table",
		steps: [
			sync(),
			deposit(50_000),
			{
				...review(),
				expect: {
					reserveTarget: 10_000,
					freeCash: 40_000,
					limits: { gm: 2_000, director: 6_000, ceo: 10_000 },
					envelopes: { tools: 6_000, research: 8_000, pilot: 20_000, unallocated: 6_000 },
				},
			},
		],
	},
	{
		name: "cash draws down with a bill outstanding (the $160 first-run check)",
		source: "source plan section 7 row 2 and section 6 first-run check",
		steps: [sync(), deposit(30_000), owe("bill-1", 4_000), { ...review(), expect: { reserveTarget: 10_000, freeCash: 16_000, limits: { gm: 800, director: 2_400, ceo: 4_000 } } }],
	},
	{
		name: "profitable orders paid out",
		source: "source plan section 7 row 3",
		steps: [sync(), deposit(80_000), { ...review(), expect: { reserveTarget: 16_000, freeCash: 64_000, limits: { gm: 3_200, director: 9_600, ceo: 16_000 } } }],
	},
	{
		name: "reserve and bills absorb the balance",
		source: "source plan section 7 row 4",
		steps: [
			sync(),
			deposit(12_000),
			owe("bill-2", 3_000),
			{ ...review(), expect: { reserveTarget: 10_000, freeCash: 0, shortfall: 1_000, limits: { gm: 0, director: 0, ceo: 0, owner: 0 } } },
		],
	},
	{
		name: "two purchases race for the last $15 of a category",
		source: "source plan section 11 milestone 1 exit test; implementations run these two requests concurrently",
		steps: [
			...opening(),
			reserve("r-big", "tools", 4_500, "director"),
			{ ...settle("r-big", 4_500, "bank-txn-1"), expect: { envelopes: { tools: 1_500 } } },
			{ ...reserve("r-a", "tools", 1_000, "gm", "vendor-b"), outcome: "applied" },
			{ ...reserve("r-b", "tools", 1_000, "gm", "vendor-c"), outcome: "category_exhausted", expect: { envelopes: { tools: 500 } } },
		],
	},
	{
		name: "a replayed bank debit changes free cash once",
		source: "source plan section 11 milestone 1 exit test",
		steps: [
			...opening(),
			{ ...reserve("r-sms", "tools", 1_500, "gm"), expect: { freeCash: 38_500 } },
			{ ...settle("r-sms", 1_500, "bank-txn-7"), expect: { cleared: 48_500, freeCash: 38_500 } },
			{ ...settle("r-sms", 1_500, "bank-txn-7"), outcome: "duplicate", expect: { cleared: 48_500, freeCash: 38_500 } },
			{ ...settle("r-sms", 1_500, "bank-txn-8"), outcome: "unknown_reservation", expect: { cleared: 48_500 } },
		],
	},
	{
		name: "settling above the floor leaves free cash alone until the review releases reserve",
		source: "review finding M1: one debit must change free cash once",
		steps: [
			sync(),
			deposit(80_000),
			review(),
			{ ...reserve("r-pilot", "pilot", 10_000, "ceo"), expect: { freeCash: 54_000 } },
			{ ...settle("r-pilot", 10_000, "bank-txn-10"), expect: { reserveTarget: 16_000, freeCash: 54_000 } },
			{ ...review(3), expect: { reserveTarget: 14_000, freeCash: 56_000, envelopes: { tools: 9_900, research: 13_200, pilot: 23_000, unallocated: 9_900 } } },
		],
	},
	{
		name: "recheck does not re-judge an approval after unrelated reservations",
		source: "review finding M5",
		steps: [
			...opening(),
			reserve("r-limit", "tools", 2_000, "gm"),
			{ ...reserve("r-other", "pilot", 5_700, "director", "vendor-b"), expect: { freeCash: 32_300, limits: { gm: 2_000, director: 6_000 } } },
			{ recheck: "r-limit", at: t(1), expect: "ok" },
			{ event: { type: "debit.unmatched", id: "bank-txn-chargeback", amount: 49_000, at: t(1) }, expect: { cleared: 1_000, freeCash: 0 } },
			{ recheck: "r-limit", at: t(1), expect: "insufficient_cash" },
		],
	},
	{
		name: "purchasing example routes by amount",
		source: "source plan section 7 purchasing example and section 3 example pilot",
		steps: [
			...opening(),
			{ route: { amount: 1_500, business: "biz-1", vendor: "sms", at: t(1) }, expect: "gm" },
			{ route: { amount: 4_500, business: "biz-1", vendor: "sms", at: t(1) }, expect: "director" },
			{ route: { amount: 8_500, business: "biz-1", vendor: "sms", at: t(1) }, expect: "ceo" },
			{ route: { amount: 34_000, business: "biz-1", vendor: "sms", at: t(1) }, expect: "owner" },
			{ ...reserve("r-sms-85", "tools", 8_500, "ceo", "sms"), outcome: "category_exhausted" },
			{ ...reserve("r-ads-60", "research", 6_000, "director", "ads"), outcome: "applied", expect: { envelopes: { research: 2_000 } } },
		],
	},
	{
		name: "an under-run settlement returns the excess to its category",
		source: "docs/spec/05-treasury.md, reservation lifecycle",
		steps: [...opening(), reserve("r-1", "tools", 1_500, "gm"), { ...settle("r-1", 1_200, "bank-txn-9"), expect: { envelopes: { tools: 4_800 } } }],
	},
	{
		name: "a new obligation shrinks unspent authority in policy order",
		source: "docs/spec/05-treasury.md, envelopes",
		steps: [
			...opening(),
			{ ...owe("refund-1", 10_000), expect: { freeCash: 30_000, envelopes: { unallocated: 0, research: 4_000, tools: 6_000, pilot: 20_000 } } },
		],
	},
	{
		name: "a card hold that appears and drops leaves the envelopes as they were",
		source: "review finding M3",
		steps: [
			...opening(),
			{ ...owe("hold-1", 9_000), expect: { envelopes: { unallocated: 0, research: 5_000 } } },
			{ ...unhold("hold-1"), expect: { freeCash: 40_000, envelopes: { tools: 6_000, research: 8_000, pilot: 20_000, unallocated: 6_000 } } },
		],
	},
	{
		name: "a receipt above the floor raises the reserve and splits the rest by weight",
		source: "source plan section 7, weights paragraph",
		steps: [
			...opening(),
			{ ...deposit(30_000), expect: { reserveTarget: 16_000, freeCash: 64_000, envelopes: { tools: 9_600, research: 12_800, pilot: 32_000, unallocated: 9_600 } } },
		],
	},
	{
		name: "a refundable receipt stays held until its refund window closes",
		source: "review finding M6",
		steps: [
			...opening(),
			owe("holdback-sale-1", 4_900),
			{ ...deposit(4_900), expect: { reserveTarget: 10_980, freeCash: 39_020 } },
			{ ...unhold("holdback-sale-1"), expect: { freeCash: 43_920 } },
		],
	},
	{
		name: "a stale bank feed blocks new discretionary commitments",
		source: "source plan section 7, fourth bullet under cash available",
		steps: [
			...opening(),
			{ ...reserve("r-late", "tools", 1_000, "gm", "vendor-a", 25), outcome: "stale_feed" },
			sync(25),
			{ ...reserve("r-late-2", "tools", 1_000, "gm", "vendor-a", 25), outcome: "applied" },
		],
	},
	{
		name: "a split purchase aggregates against the approver limit",
		source: "source plan section 7, aggregation sentence; review finding SEC-5",
		steps: [
			...opening(),
			reserve("r-s1", "tools", 1_500, "gm"),
			{ route: { amount: 1_500, business: "biz-1", vendor: "vendor-a", at: t(1) }, expect: "director" },
			{ ...reserve("r-s2", "tools", 1_500, "gm"), outcome: "exceeds_approver_limit" },
			{ ...reserve("r-s3", "tools", 1_500, "director"), outcome: "applied" },
		],
	},
	{
		name: "agent approvals stop at the 24-hour velocity cap",
		source: "review findings SEC-5 and M8",
		steps: [
			...opening(),
			reserve("r-v1", "pilot", 4_000, "director", "vendor-1"),
			reserve("r-v2", "pilot", 4_000, "director", "vendor-2"),
			{ ...reserve("r-v3", "pilot", 4_000, "director", "vendor-3"), outcome: "velocity_cap" },
			{ ...reserve("r-v4", "pilot", 4_000, "owner", "vendor-3"), outcome: "applied" },
			{ ...reserve("r-v4b", "pilot", 1_000, "director", "vendor-5"), outcome: "applied" },
			sync(26),
			{ ...reserve("r-v5", "pilot", 4_000, "director", "vendor-4", 26), outcome: "applied" },
		],
	},
	{
		name: "the reserve rounds up and cent residuals go to unallocated",
		source: "source plan section 7, reserve target and weights paragraphs",
		steps: [
			...opening(),
			{
				...deposit(7),
				expect: { reserveTarget: 10_002, freeCash: 40_005, envelopes: { tools: 6_000, research: 8_001, pilot: 20_002, unallocated: 6_002 } },
			},
		],
	},
	{
		name: "an experiment loss cap survives rebalancing",
		source: "source plan section 7: recalculating a target never restarts a pilot's loss allowance",
		steps: [
			...opening(),
			cap("exp-1", 6_000),
			reserve("r-e1", "research", 4_000, "director", "ads", 1, ["exp-1"]),
			{ ...settle("r-e1", 4_000, "bank-txn-11"), expect: { ceilings: { "exp-1": { limit: 6_000, used: 4_000 } } } },
			{ ...deposit(30_000), expect: { envelopes: { research: 8_960 } } },
			{ ...reserve("r-e2", "research", 3_000, "director", "ads-2", 1, ["exp-1"]), outcome: "ceiling_exhausted" },
			{ ...reserve("r-e3", "research", 2_000, "director", "ads-2", 1, ["exp-1"]), outcome: "applied" },
			{ ...cap("exp-1", 5_000), expect: { ceilings: { "exp-1": { limit: 5_000, used: 6_000 } } } },
			{ ...reserve("r-e4", "research", 100, "gm", "ads-3", 1, ["exp-1"]), outcome: "ceiling_exhausted" },
			{ ...reserve("r-e5", "research", 100, "gm", "ads-3", 1, ["exp-x"]), outcome: "unknown_ceiling" },
		],
	},
	{
		name: "a released reservation returns its money and its ceiling",
		source: "docs/spec/05-treasury.md, reservation lifecycle; enforcement review H1",
		steps: [
			...opening(),
			cap("cap-r", 5_000),
			{ ...reserve("r-rel", "tools", 1_500, "gm", "vendor-a", 1, ["cap-r"]), expect: { envelopes: { tools: 4_500 }, ceilings: { "cap-r": { limit: 5_000, used: 1_500 } } } },
			{ ...release("r-rel"), expect: { cleared: 50_000, freeCash: 40_000, envelopes: { tools: 6_000 }, ceilings: { "cap-r": { limit: 5_000, used: 0 } } } },
			{ ...reserve("r-rel-2", "tools", 1_500, "gm"), outcome: "applied" },
			{ ...release("r-rel"), outcome: "unknown_reservation" },
		],
	},
	{
		name: "paying an obligation lowers cleared cash and closes it",
		source: "docs/spec/05-treasury.md, cash terms; enforcement review H1",
		steps: [
			...opening(),
			{ ...owe("bill-p", 3_000), expect: { freeCash: 37_000 } },
			{ event: { type: "obligation.paid", id: "bank-txn-20", obligation: "bill-p", amount: 3_000, at: t(1) }, expect: { cleared: 47_000, obligations: 0, freeCash: 37_000 } },
			{ event: { type: "obligation.paid", id: "bank-txn-21", obligation: "bill-p", amount: 3_000, at: t(1) }, outcome: "unknown_obligation", expect: { cleared: 47_000 } },
			{ event: { type: "obligation.cancelled", id: id(), obligation: "bill-x", at: t(1) }, outcome: "unknown_obligation" },
		],
	},
	{
		name: "malformed events are rejected",
		source: "docs/spec/05-treasury.md, reservation lifecycle; enforcement review H1",
		steps: [
			...opening(),
			{ ...sized(reserve("r-zero", "tools", 1, "gm"), 0), outcome: "invalid_amount" },
			{ ...sized(reserve("r-frac", "tools", 1, "gm"), 1_050.5), outcome: "invalid_amount" },
			{ ...deposit(-5), outcome: "invalid_amount" },
			{ event: { type: "debit.unmatched", id: id(), amount: 0, at: t(1) }, outcome: "invalid_amount" },
			{ ...owe("bill-zero", 0), outcome: "invalid_amount" },
			{ ...cap("cap-neg", -1), outcome: "invalid_amount" },
			{ ...suspend("s-zero", 0), outcome: "invalid_amount" },
			{ ...unsuspend("s-none"), outcome: "unknown_suspense" },
			{ ...reserve("r-once", "tools", 1_000, "gm"), outcome: "applied" },
			{ ...as(reserve("r-once", "tools", 1_000, "gm"), "req-r-once-again"), outcome: "duplicate_reservation", expect: { envelopes: { tools: 5_000 } } },
			{ event: { type: "ceiling.set", id: "cap-unsafe-1", ceiling: "cap-unsafe", limit: 2 ** 53 + 2, at: t(1) }, outcome: "invalid_amount" },
		],
	},
	{
		name: "rejections follow the stated check order",
		source: "docs/spec/05-treasury.md, reservation lifecycle check order; enforcement review H1",
		steps: [
			...opening(),
			{ ...reserve("r-ord", "tools", 1_000, "gm", "vendor-o"), outcome: "applied" },
			{ ...as(sized(reserve("r-ord", "tools", 1, "gm", "vendor-o"), 0), "req-ord-amount"), outcome: "invalid_amount" },
			{ ...as(reserve("r-ord", "tools", 1_000, "gm", "vendor-o", 30), "req-ord-dup"), outcome: "duplicate_reservation" },
			suspend("s-ord", 100),
			{ ...reserve("r-ord-feed", "tools", 99_999, "gm", "vendor-o", 30), outcome: "stale_feed" },
			sync(30),
			{ ...reserve("r-ord-susp", "tools", 99_999, "gm", "vendor-o", 30), outcome: "open_suspense" },
			unsuspend("s-ord", 30),
			{ ...reserve("r-ord-env", "tools", 99_999, "gm", "vendor-o", 30, ["no-such-ceiling"]), outcome: "category_exhausted" },
			cap("cap-o", 500),
			{ ...reserve("r-ord-cel", "tools", 3_000, "gm", "vendor-p", 30, ["cap-o"]), outcome: "ceiling_exhausted" },
			reserve("r-ord-v1", "pilot", 4_000, "director", "vendor-q", 30),
			reserve("r-ord-v2", "pilot", 4_000, "director", "vendor-r", 30),
			{ ...reserve("r-ord-lim", "tools", 2_500, "gm", "vendor-s", 30), outcome: "exceeds_approver_limit" },
			{ ...as(sized(reserve("r-ord", "tools", 1, "gm", "vendor-o", 30, ["cap-o", "cap-o"]), 0), "req-ord-amount-ceil"), outcome: "invalid_amount" },
			{ ...as(reserve("r-ord", "tools", 100, "gm", "vendor-o", 30, ["cap-o", "cap-o"]), "req-ord-ceil-twice"), outcome: "duplicate_ceiling" },
		],
	},
	{
		name: "recheck fails on a stale feed, an open difference and a closed reservation",
		source: "docs/spec/05-treasury.md, recheck before execution; enforcement review H1 and H4",
		steps: [
			...opening(),
			reserve("r-chk", "tools", 1_000, "gm"),
			{ recheck: "r-chk", at: t(30), expect: "stale_feed" },
			suspend("s-chk", 100),
			{ recheck: "r-chk", at: t(1), expect: "open_suspense" },
			unsuspend("s-chk"),
			{ recheck: "r-chk", at: t(1), expect: "ok" },
			settle("r-chk", 1_000, "bank-txn-30"),
			{ recheck: "r-chk", at: t(2), expect: "unknown_reservation" },
		],
	},
	{
		name: "an open reconciliation difference stops new commitments",
		source: "docs/spec/05-treasury.md, feed freshness; enforcement review H4",
		steps: [
			...opening(),
			suspend("s-1", 500),
			{ ...reserve("r-sus", "tools", 1_000, "gm"), outcome: "open_suspense" },
			unsuspend("s-1"),
			{ ...reserve("r-sus-2", "tools", 1_000, "gm"), outcome: "applied" },
		],
	},
	{
		name: "standing authorizations count toward the velocity cap",
		source: "docs/spec/14-operating-loop.md, standing authorizations; enforcement review H2",
		steps: [
			...opening(),
			reserve("r-st1", "pilot", 4_000, "director", "vendor-1"),
			reserve("r-st2", "pilot", 4_000, "director", "vendor-2"),
			{ ...reserve("r-st3", "pilot", 4_000, "standing", "vendor-3"), outcome: "velocity_cap" },
			{ ...reserve("r-st4", "pilot", 4_000, "owner", "vendor-3"), outcome: "applied" },
		],
	},
	{
		name: "routing skips inactive roles and the requester",
		source: "docs/spec/04-authority.md, inactive roles collapse upward; enforcement review M1",
		steps: [
			...opening(),
			{ route: { amount: 4_500, business: "biz-1", vendor: "sms", at: t(1), active: ["gm", "ceo", "owner"] }, expect: "ceo" },
			{ route: { amount: 1_500, business: "biz-1", vendor: "sms", at: t(1), requester: "gm", active: ["gm", "ceo", "owner"] }, expect: "ceo" },
			{ route: { amount: 1_500, business: "biz-1", vendor: "sms", at: t(1) }, expect: "gm" },
			{ route: { amount: 50_000, business: "biz-1", vendor: "sms", at: t(1) }, expect: null },
		],
	},
	{
		name: "the CEO moves unspent authority between envelopes",
		source: "docs/spec/05-treasury.md, moving authority between envelopes",
		steps: [
			...opening(),
			{ event: { type: "envelope.moved", id: id(), from: "unallocated", to: "tools", amount: 1_500, approver: "ceo", at: t(1) }, expect: { freeCash: 40_000, envelopes: { tools: 7_500, unallocated: 4_500 } } },
			{ event: { type: "envelope.moved", id: id(), from: "unallocated", to: "tools", amount: 99_999, approver: "ceo", at: t(1) }, outcome: "category_exhausted" },
			{ event: { type: "envelope.moved", id: id(), from: "research", to: "tools", amount: 1_000, approver: "gm", at: t(1) }, outcome: "invalid_allocator" },
			{ event: { type: "envelope.moved", id: id(), from: "tools", to: "tools", amount: 1_000, approver: "ceo", at: t(1) }, outcome: "invalid_amount" },
			{ event: { type: "envelope.moved", id: id(), from: "research", to: "tools", amount: 1_000, approver: "ceo", at: t(1) }, expect: { envelopes: { research: 7_000, tools: 8_500, unallocated: 4_500 } } },
			{ ...reserve("r-host", "tools", 7_500, "owner", "hosting"), outcome: "applied", expect: { envelopes: { tools: 1_000 } } },
		],
	},
	{
		name: "payments and settlements must be positive whole cents",
		source: "docs/spec/05-treasury.md, units and reservation lifecycle",
		steps: [
			...opening(),
			reserve("r-amt", "tools", 1_000, "gm"),
			owe("bill-amt", 2_000),
			{ ...settle("r-amt", -500, "bank-txn-40"), outcome: "invalid_amount", expect: { cleared: 50_000, obligations: 3_000 } },
			{ ...settle("r-amt", 999.5, "bank-txn-41"), outcome: "invalid_amount" },
			{ ...settle("r-amt", 0, "bank-txn-42"), outcome: "invalid_amount" },
			{ ...settle("r-none", -1, "bank-txn-43"), outcome: "invalid_amount" },
			{ ...pay("bill-amt", -2_000), outcome: "invalid_amount", expect: { cleared: 50_000, obligations: 3_000 } },
			{ ...pay("bill-amt", 1_999.5), outcome: "invalid_amount" },
			{ ...pay("bill-amt", 0), outcome: "invalid_amount" },
			{ ...pay("bill-none", 0), outcome: "invalid_amount" },
			{ ...deposit(0), outcome: "invalid_amount" },
			{ ...deposit(2 ** 53), outcome: "invalid_amount", expect: { cleared: 50_000 } },
			{ ...settle("r-amt", 1_000, "bank-txn-44"), expect: { cleared: 49_000, obligations: 2_000 } },
			{ ...pay("bill-amt", 2_000), expect: { cleared: 47_000, obligations: 0 } },
		],
	},
	{
		name: "a request that names a ceiling twice is rejected",
		source: "docs/spec/05-treasury.md, ceilings",
		steps: [
			...opening(),
			cap("vendor-cap", 1_000),
			{
				...reserve("r-twice", "research", 600, "director", "vendor-d", 1, ["vendor-cap", "vendor-cap"]),
				outcome: "duplicate_ceiling",
				expect: { envelopes: { research: 8_000 }, ceilings: { "vendor-cap": { limit: 1_000, used: 0 } } },
			},
			{ ...reserve("r-once-c", "research", 600, "director", "vendor-d", 1, ["vendor-cap"]), expect: { envelopes: { research: 7_400 }, ceilings: { "vendor-cap": { limit: 1_000, used: 600 } } } },
			{ ...reserve("r-again-c", "research", 600, "director", "vendor-e", 1, ["vendor-cap"]), outcome: "ceiling_exhausted" },
		],
	},
	{
		name: "the velocity window counts a reservation exactly 24 hours old",
		source: "docs/spec/05-treasury.md, approval limits",
		steps: [
			...opening(),
			reserve("r-vw1", "pilot", 4_000, "director", "vendor-1"),
			reserve("r-vw2", "pilot", 4_000, "director", "vendor-2"),
			sync(25),
			{ ...reserve("r-vw3", "pilot", 4_000, "director", "vendor-3", 25), outcome: "velocity_cap" },
			{ ...reserve("r-vw4", "pilot", 4_000, "director", "vendor-3", 25 + 1 / 60), expect: { envelopes: { pilot: 8_000 } } },
		],
	},
	{
		name: "related spend counts a reservation exactly 168 hours old",
		source: "docs/spec/05-treasury.md, approval limits",
		steps: [
			...opening(),
			reserve("r-rw1", "tools", 1_500, "gm"),
			sync(169),
			{ route: { amount: 1_000, business: "biz-1", vendor: "vendor-a", at: t(169) }, expect: "director" },
			{ ...reserve("r-rw2", "tools", 1_000, "gm", "vendor-a", 169), outcome: "exceeds_approver_limit" },
			{ route: { amount: 1_000, business: "biz-1", vendor: "vendor-a", at: t(169 + 1 / 60) }, expect: "gm" },
			{ ...reserve("r-rw3", "tools", 1_000, "gm", "vendor-a", 169 + 1 / 60), outcome: "applied" },
		],
	},
	{
		name: "a bank feed exactly 24 hours old is still fresh",
		source: "docs/spec/05-treasury.md, feed freshness",
		steps: [
			...opening(),
			{ ...reserve("r-age", "tools", 1_000, "gm", "vendor-a", 24), outcome: "applied" },
			{ recheck: "r-age", at: t(24), expect: "ok" },
			{ recheck: "r-age", at: t(24 + 1 / 60), expect: "stale_feed" },
			{ ...reserve("r-age-2", "tools", 1_000, "gm", "vendor-b", 24 + 1 / 60), outcome: "stale_feed" },
		],
	},
	{
		name: "an approver limit covers an equal aggregate, counted at the settled amount",
		source: "docs/spec/05-treasury.md, approval limits",
		steps: [
			...opening(),
			{ route: { amount: 2_000, business: "biz-1", vendor: "vendor-b", at: t(1) }, expect: "gm" },
			{ route: { amount: 2_001, business: "biz-1", vendor: "vendor-b", at: t(1) }, expect: "director" },
			reserve("r-eq1", "tools", 1_500, "gm"),
			{ ...settle("r-eq1", 1_000, "bank-txn-50"), expect: { cleared: 49_000, envelopes: { tools: 5_000 } } },
			{ route: { amount: 1_000, business: "biz-1", vendor: "vendor-a", at: t(3) }, expect: "gm" },
			{ ...reserve("r-eq2", "tools", 1_000, "gm", "vendor-a", 3), outcome: "applied" },
		],
	},
	{
		name: "recheck passes when cleared cash equals commitments and fails in its stated order",
		source: "docs/spec/05-treasury.md, recheck before execution",
		steps: [
			...opening(),
			reserve("r-rc", "tools", 1_000, "gm"),
			{ event: { type: "debit.unmatched", id: "bank-txn-60", amount: 49_000, at: t(1) }, expect: { cleared: 1_000, obligations: 1_000 } },
			{ recheck: "r-rc", at: t(1), expect: "ok" },
			suspend("s-rc", 100),
			{ recheck: "r-gone", at: t(30), expect: "unknown_reservation" },
			{ recheck: "r-rc", at: t(30), expect: "stale_feed" },
			{ event: { type: "debit.unmatched", id: "bank-txn-61", amount: 1, at: t(1) }, expect: { cleared: 999 } },
			{ recheck: "r-rc", at: t(1), expect: "open_suspense" },
			unsuspend("s-rc"),
			{ recheck: "r-rc", at: t(1), expect: "insufficient_cash" },
		],
	},
	{
		name: "an overrun empties its envelope and rebalancing absorbs the rest",
		source: "docs/spec/05-treasury.md, reservation lifecycle",
		steps: [
			...opening(),
			{ ...reserve("r-over", "tools", 6_000, "owner", "hosting"), expect: { envelopes: { tools: 0 } } },
			{ ...settle("r-over", 7_000, "bank-txn-70"), expect: { cleared: 43_000, freeCash: 33_000, envelopes: { tools: 0, research: 8_000, pilot: 20_000, unallocated: 5_000 } } },
		],
	},
	{
		name: "a rejected event spends its id",
		source: "docs/spec/05-treasury.md, reservation lifecycle",
		steps: [
			...opening(),
			{ ...reserve("r-retry", "tools", 1_000, "gm", "vendor-a", 25), outcome: "stale_feed" },
			sync(25),
			{ ...reserve("r-retry", "tools", 1_000, "gm", "vendor-a", 25), outcome: "duplicate", expect: { envelopes: { tools: 6_000 } } },
			{ ...as(reserve("r-retry", "tools", 1_000, "gm", "vendor-a", 25), "req-r-retry-2"), expect: { envelopes: { tools: 5_000 } } },
		],
	},
	{
		name: "every amount type rejects 2^53 and changes no money",
		source: "docs/spec/05-treasury.md, units",
		steps: [
			...opening(),
			reserve("r-big", "tools", 1_000, "gm"),
			owe("bill-big", 2_000),
			{ ...sized(reserve("r-huge", "tools", 1, "gm"), 2 ** 53), outcome: "invalid_amount", expect: { envelopes: { tools: 5_000 }, obligations: 3_000 } },
			{ ...settle("r-big", 2 ** 53, "bank-txn-80"), outcome: "invalid_amount", expect: { cleared: 50_000, obligations: 3_000 } },
			{ ...pay("bill-big", 2 ** 53), outcome: "invalid_amount", expect: { cleared: 50_000, obligations: 3_000 } },
			{ event: { type: "debit.unmatched", id: id(), amount: 2 ** 53, at: t(1) }, outcome: "invalid_amount", expect: { cleared: 50_000 } },
			{ ...owe("bill-huge", 2 ** 53), outcome: "invalid_amount", expect: { obligations: 3_000 } },
			{ ...suspend("s-huge", 2 ** 53), outcome: "invalid_amount" },
			{ event: { type: "envelope.moved", id: id(), from: "unallocated", to: "tools", amount: 2 ** 53, approver: "ceo", at: t(1) }, outcome: "invalid_amount", expect: { envelopes: { tools: 5_000, unallocated: 4_000 } } },
			{ ...reserve("r-after", "tools", 500, "gm"), expect: { envelopes: { tools: 4_500 } } },
		],
	},
	{
		name: "a zero ceiling blocks every request and a zero move is rejected",
		source: "docs/spec/05-treasury.md, units and moving authority between envelopes",
		steps: [
			...opening(),
			{ ...cap("cap-zero", 0), expect: { ceilings: { "cap-zero": { limit: 0, used: 0 } } } },
			{ ...reserve("r-capped", "tools", 1, "gm", "vendor-a", 1, ["cap-zero"]), outcome: "ceiling_exhausted", expect: { envelopes: { tools: 6_000 }, ceilings: { "cap-zero": { limit: 0, used: 0 } } } },
			{ event: { type: "envelope.moved", id: id(), from: "unallocated", to: "tools", amount: 0, approver: "ceo", at: t(1) }, outcome: "invalid_amount", expect: { envelopes: { tools: 6_000, unallocated: 6_000 } } },
		],
	},
	{
		name: "a treasury review waits until suspense is empty",
		source: "docs/spec/05-treasury.md, treasury review",
		steps: [
			...opening(),
			suspend("s-rev", 30_000),
			{ ...review(1), outcome: "open_suspense", expect: { limits: { gm: 2_000 } } },
			{ event: { type: "debit.unmatched", id: "bank-txn-90", amount: 30_000, at: t(1) }, expect: { cleared: 20_000, freeCash: 10_000, limits: { gm: 2_000 } } },
			unsuspend("s-rev"),
			{ ...review(1), expect: { reserveTarget: 10_000, freeCash: 10_000, limits: { gm: 500, director: 1_500, ceo: 2_500 } } },
			{ ...reserve("r-rev", "pilot", 1_500, "gm"), outcome: "exceeds_approver_limit" },
		],
	},
	{
		name: "company hosting names only its entity, and its related spend groups by entity and vendor",
		source: "docs/spec/05-treasury.md, approval limits and recurring costs",
		steps: [
			...opening(),
			// $16 a month of managed Postgres for three months, approved by the CEO. Company hosting routes from the CEO up.
			{ ...company(reserve("c-pg", "tools", 4_800, "ceo", "azure")), expect: { envelopes: { tools: 1_200 } } },
			{ route: { amount: 6_000, business: null, vendor: "azure", at: t(1), active: ["ceo", "owner"] }, expect: "owner" },
			{ route: { amount: 5_200, business: null, vendor: "vendor-b", at: t(1), active: ["ceo", "owner"] }, expect: "ceo" },
			// A venture's spend with the same vendor is not related to the company's.
			{ route: { amount: 6_000, business: "biz-1", vendor: "azure", at: t(1) }, expect: "director" },
			reserve("r-venture", "pilot", 1_500, "gm", "azure"),
			{ ...company(reserve("c-big", "pilot", 5_300, "ceo", "azure")), outcome: "exceeds_approver_limit" },
			// Company approvals count toward the velocity cap like any agent approval: $48 + $15 + $37 is the $100 cap.
			company(reserve("c-cache", "pilot", 3_700, "ceo", "azure")),
			{ ...reserve("r-after-cap", "pilot", 1, "gm", "vendor-c"), outcome: "velocity_cap", expect: { envelopes: { tools: 1_200 } } },
		],
	},
	{
		name: "a part payment of paid inference lowers cleared cash and holds the rest again",
		source: "docs/spec/05-treasury.md, paid inference",
		steps: [
			...opening(),
			{ ...owe("inference-a", 10_000), expect: { obligations: 10_000, freeCash: 30_000 } },
			{ ...pay("inference-a", 3_500), expect: { cleared: 46_500, obligations: 0, freeCash: 36_500 } },
			{ ...owe("inference-b", 6_500), expect: { cleared: 46_500, obligations: 6_500, freeCash: 30_000 } },
			{ ...unhold("inference-b"), expect: { cleared: 46_500, obligations: 0 } },
			{ ...owe("inference-c", 9_000), expect: { cleared: 46_500, obligations: 9_000, freeCash: 27_500 } },
		],
	},
];

type Trace = { scenario: string; source: string; steps: unknown[] };

function run(sc: Scenario): { trace: Trace; failures: string[] } {
	let s: State = emptyState();
	const failures: string[] = [];
	const steps: unknown[] = [];
	sc.steps.forEach((step, i) => {
		const where = `${sc.name} step ${i + 1}`;
		if ("event" in step) {
			const r = apply(s, policy, step.event);
			s = r.state;
			const got = r.outcome.kind === "rejected" ? r.outcome.reason : r.outcome.kind;
			if (got !== (step.outcome ?? "applied")) failures.push(`${where}: outcome ${got}, want ${step.outcome ?? "applied"}`);
			const d = derive(s, policy);
			for (const [k, v] of Object.entries(step.expect ?? {})) {
				if (typeof v === "object") {
					for (const [kk, vv] of Object.entries(v)) {
						const actual = (d[k as "envelopes" | "limits" | "ceilings"] as Record<string, unknown>)[kk];
						if (JSON.stringify(actual) !== JSON.stringify(vv)) failures.push(`${where}: ${k}.${kk} = ${JSON.stringify(actual)}, want ${JSON.stringify(vv)}`);
					}
				} else if (d[k as keyof Derived] !== v) failures.push(`${where}: ${k} = ${String(d[k as keyof Derived])}, want ${v}`);
			}
			for (const err of checkInvariants(s, policy)) failures.push(`${where}: invariant broken: ${err}`);
			steps.push({ event: step.event, outcome: got, derived: d });
		} else if ("recheck" in step) {
			const r = recheck(s, policy, step.recheck, step.at);
			const got = r.ok ? "ok" : r.reason;
			if (got !== step.expect) failures.push(`${where}: recheck ${got}, want ${step.expect}`);
			steps.push({ recheck: step.recheck, at: step.at, result: got });
		} else {
			const got = routeApprover(s, policy, step.route);
			if (got !== step.expect) failures.push(`${where}: route ${got}, want ${step.expect}`);
			steps.push({ route: step.route, approver: got });
		}
	});
	return { trace: { scenario: sc.name, source: sc.source, steps }, failures };
}

const results = scenarios.map(run);
const failures = results.flatMap((r) => r.failures);

// Coverage gate: every event type, rejection and recheck result must appear in some scenario.
const seenTypes = new Set<string>();
const seenResults = new Set<string>();
for (const sc of scenarios)
	for (const step of sc.steps) {
		if ("event" in step) {
			seenTypes.add(step.event.type);
			seenResults.add(step.outcome ?? "applied");
		} else if ("recheck" in step) seenResults.add(`recheck:${step.expect}`);
	}
for (const type of EVENT_TYPES) if (!seenTypes.has(type)) failures.push(`coverage: no scenario uses event type ${type}`);
for (const reason of REJECTIONS)
	if (!seenResults.has(reason) && !seenResults.has(`recheck:${reason}`)) failures.push(`coverage: no scenario produces ${reason}`);
for (const result of RECHECK_RESULTS) if (!seenResults.has(`recheck:${result}`)) failures.push(`coverage: no recheck returns ${result}`);

// Invalid policies must be refused, each for its own reason. packages/core/treasury/policy.test.ts mirrors the value
// rules listed in invalidPolicies, and refuses these same unknown keys in a signed new version (G-08).
type InvalidPolicy = { name: string; change: (p: Policy) => void; error: string };
const unknownKeyPolicies: InvalidPolicy[] = [
	{ name: "a key the policy does not define", change: (p) => Object.assign(p, { burst_cents: 1 }), error: "burst_cents is not a policy key" },
	{ name: "a nested key the policy does not define", change: (p) => Object.assign(p.velocity_cap, { burst_cents: 1 }), error: "velocity_cap.burst_cents is not a policy key" },
	{ name: "an own __proto__ key", change: (p) => Object.defineProperty(p, "__proto__", { value: 1, enumerable: true }), error: "__proto__ is not a policy key" },
];
const invalidPolicies: InvalidPolicy[] = [
	{ name: "shares sum to 9900", change: (p) => (p.free_cash_shares_bps.tools = 1_400), error: "free_cash_shares_bps must sum to 10000" },
	{ name: "shrink order drops pilot", change: (p) => (p.shrink_order = ["unallocated", "research", "tools"]), error: "shrink_order must list each category exactly once" },
	{ name: "GM share above director share", change: (p) => (p.single_action_limits.gm.share_of_free_cash_bps = 9_000), error: "single_action_limits.gm must not exceed single_action_limits.director" },
	{ name: "a share above 10000", change: (p) => (p.reserve.share_bps = 12_000), error: "reserve.share_bps must be at most 10000 basis points" },
	{ name: "a negative floor", change: (p) => (p.reserve.floor_cents = -1), error: "reserve.floor_cents must be a nonnegative integer" },
	{ name: "a zero feed age", change: (p) => (p.bank_feed_max_age_hours = 0), error: "bank_feed_max_age_hours must be a positive integer" },
	...unknownKeyPolicies,
];
for (const bad of invalidPolicies) {
	const copy = structuredClone(policy);
	bad.change(copy);
	const r = parsePolicy(copy);
	if (r.ok || !r.errors.includes(bad.error)) failures.push(`policy fixture "${bad.name}": want error "${bad.error}", got ${r.ok ? "accepted" : r.errors.join("; ")}`);
}
const file = new URL("vectors.json", here);
const body = `${JSON.stringify({ policy, scenarios: results.map((r) => r.trace) }, null, "\t")}\n`;

if (process.argv.includes("--write")) {
	if (failures.length) {
		console.error(failures.join("\n"));
		process.exit(1);
	}
	writeFileSync(file, body);
	console.log(`wrote ${scenarios.length} scenarios to spec/treasury/vectors.json`);
} else {
	let onDisk = "";
	try {
		onDisk = readFileSync(file, "utf8");
	} catch {}
	if (onDisk !== body) failures.push("vectors.json is out of date: run node spec/treasury/vectors.ts --write");
	console.log(failures.length ? failures.join("\n") : `ok: ${scenarios.length} scenarios, ${results.reduce((a, r) => a + r.trace.steps.length, 0)} steps, invariants held`);
	process.exit(failures.length ? 1 : 0);
}
