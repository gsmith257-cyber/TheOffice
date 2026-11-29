// Golden scenarios for the treasury rules. Each `expect` is a number stated in the source plan or in docs/spec/05-treasury.md.
//   node spec/treasury/vectors.ts          check the model against every expectation and against vectors.json
//   node spec/treasury/vectors.ts --write  regenerate vectors.json after an intended rule change
import { readFileSync, writeFileSync } from "node:fs";
import { apply, checkInvariants, derive, emptyState, recheck, routeApprover } from "./model.ts";
import type { Approver, Category, Derived, Event, Policy, Rejection, State } from "./model.ts";

const here = new URL(".", import.meta.url);
const policy: Policy = JSON.parse(readFileSync(new URL("policy.launch.json", here), "utf8"));

type Expect = Partial<Omit<Derived, "envelopes" | "limits" | "ceilings">> & {
	envelopes?: Partial<Record<Category, number>>;
	ceilings?: Derived["ceilings"];
	limits?: Partial<Record<Approver, number>>;
};
type Step =
	| { event: Event; outcome?: "applied" | "duplicate" | Rejection; expect?: Expect }
	| { recheck: string; at: string; expect: "ok" | Rejection }
	| { route: { amount: number; business: string; vendor: string; at: string }; expect: Approver | null };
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
const opening = (): Step[] => [sync(), deposit(50_000), review()];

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
