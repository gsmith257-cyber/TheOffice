import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkLifecycle } from "../lifecycle/lifecycle.ts";
import { type CapitalFacts, effectiveLimits, type LimitField, type LimitSetter, type LimitSetting, mayProposeOwnerCapital, validLimit, validReason } from "./capital.ts";
import { type CloseRecords, closeProblems } from "./close.ts";
import { decide, ventureLifecycle } from "./lifecycle.ts";
import type { VenturePolicy } from "./triggers.ts";

const policy: VenturePolicy = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).ventures;
const DAY_MS = 86_400_000;
const NOW = "2026-12-11T00:00:00.000Z";
const daysBefore = (d: number) => new Date(Date.parse(NOW) - d * DAY_MS).toISOString();

test("G-42, G-43: the venture lifecycle passes its checks and is the domain model's table", () => {
	assert.deepEqual(checkLifecycle(ventureLifecycle), []);
	const doc = readFileSync(new URL("../../../docs/spec/03-domain-model.md", import.meta.url), "utf8");
	const section = doc.slice(doc.indexOf("## Venture lifecycle"), doc.indexOf("## Change plan lifecycle"));
	const table = [...section.matchAll(/^\| ((?:none|`\w+`)(?:, `\w+`)*) \| [^|]+ \| `(\w+)` \|/gm)].flatMap((m) => m[1]!.split(", ").map((f) => `${f.replaceAll("`", "")} -> ${m[2]}`));
	assert.deepEqual(
		ventureLifecycle.rows.map((r) => `${r.from} -> ${r.to}`),
		table,
	);
});

test("G-42: operating moves to watch only from control's watch evaluation, never by a role's hand", () => {
	const guards = { watch_evaluation: null };
	assert.deepEqual(decide("operating", "watch_triggered", { by: ["control"], held: false, guards }), { ok: true, to: "watch" });
	assert.deepEqual(decide("operating", "watch_triggered", { by: ["ceo", "director"], held: false, guards }), { ok: false, reason: "not_decider" });
	assert.deepEqual(decide("operating", "watch_triggered", { by: ["control"], held: false, guards: { watch_evaluation: "no_watch_evaluation" } }), { ok: false, reason: "no_watch_evaluation" });
	assert.deepEqual(decide("operating", "watch_triggered", { by: ["control"], held: false, guards: {} }), { ok: false, reason: "guard_unchecked" });
	assert.deepEqual(decide("incubating", "watch_triggered", { by: ["control"], held: false, guards }), { ok: false, reason: "no_transition" });
	assert.deepEqual(decide("financially_closed", "thesis_falsified", { by: ["ceo"], held: false, guards: { wind_down_approved: null } }), { ok: false, reason: "no_transition" });
});

test("03: a hold stops every move except winding down; financially_closed needs both accounting and compliance", () => {
	assert.deepEqual(decide("watch", "recovered", { by: ["director"], held: true, guards: { in_band: null } }), { ok: false, reason: "held" });
	assert.deepEqual(decide("watch", "no_testable_cause", { by: ["ceo"], held: true, guards: { wind_down_approved: null } }), { ok: true, to: "winding_down" });
	assert.deepEqual(decide("commercially_closed", "financially_closed", { by: ["controller"], held: false, guards: { closed_financially: null } }), { ok: false, reason: "not_decider" });
	assert.deepEqual(decide("commercially_closed", "financially_closed", { by: ["controller"], verifiedBy: ["compliance"], held: false, guards: { closed_financially: null } }), { ok: true, to: "financially_closed" });
	assert.deepEqual(decide("commercially_closed", "financially_closed", { by: ["compliance"], verifiedBy: ["controller"], held: false, guards: { closed_financially: null } }), { ok: true, to: "financially_closed" });
});

test("03: the GM decides launched and commercially_closed, and the director verifies", () => {
	for (const [from, event, guards] of [
		["incubating", "launched", { partners_recoverable: null, first_paid_order: null, launch_tested: null, connectors_live: null }],
		["winding_down", "commercially_closed", { closed_commercially: null }],
	] as const) {
		assert.deepEqual(decide(from, event, { by: ["gm"], verifiedBy: ["director"], held: false, guards }), { ok: true, to: event === "launched" ? "operating" : "commercially_closed" });
		assert.deepEqual(decide(from, event, { by: ["gm"], held: false, guards }), { ok: false, reason: "not_decider" });
		assert.deepEqual(decide(from, event, { by: ["director"], verifiedBy: ["gm"], held: false, guards }), { ok: false, reason: "not_decider" });
		assert.deepEqual(decide(from, event, { by: ["ceo", "director"], held: false, guards }), { ok: false, reason: "not_decider" });
	}
});

test("03: only the CEO opens a venture from none, through the funded row, and a hold stops it", () => {
	assert.deepEqual(decide("none", "funded", { by: ["ceo"], held: false, guards: {} }), { ok: true, to: "incubating" });
	assert.deepEqual(decide("none", "funded", { by: ["research_lead" as never], held: false, guards: {} }), { ok: false, reason: "not_decider" });
	assert.deepEqual(decide("none", "funded", { by: [], held: false, guards: {} }), { ok: false, reason: "not_decider" });
	assert.deepEqual(decide("none", "funded", { by: ["ceo"], held: true, guards: {} }), { ok: false, reason: "held" });
	assert.deepEqual(decide("none", "launched", { by: ["gm"], verifiedBy: ["director"], held: false, guards: {} }), { ok: false, reason: "no_transition" });
});

test("G-40: launched waits for every partner in the recovery inventory to be verified owner-recoverable, and fails closed unchecked", () => {
	const signed = { by: ["gm"], verifiedBy: ["director"], held: false } as const;
	assert.deepEqual(decide("incubating", "launched", { ...signed, guards: { first_paid_order: null, launch_tested: null } }), { ok: false, reason: "guard_unchecked" });
	assert.deepEqual(decide("incubating", "launched", { ...signed, guards: { partners_recoverable: "partner_unrecoverable", first_paid_order: null, launch_tested: null } }), { ok: false, reason: "partner_unrecoverable" });
});

const clean: CloseRecords = { live_checkouts: 0, live_campaigns: 0, live_subscriptions: 0, customers_without_notice: 0, last_sale_at: daysBefore(200), dispute_days: 120, open_holdbacks: 0, open_refunds: 0, open_suspense: 0, live_connectors: 0 };

test("G-43: closing with a sale 119 days old is refused with dispute_window_open, and 120 days passes", () => {
	assert.deepEqual(closeProblems("financially_closed", { ...clean, last_sale_at: daysBefore(119) }, NOW), ["dispute_window_open"]);
	assert.deepEqual(closeProblems("financially_closed", { ...clean, last_sale_at: daysBefore(120) }, NOW), []);
	assert.deepEqual(closeProblems("financially_closed", { ...clean, last_sale_at: null }, NOW), []);
	// The commercial close does not wait for the dispute window.
	assert.deepEqual(closeProblems("commercially_closed", { ...clean, last_sale_at: daysBefore(1) }, NOW), []);
});

test("G-43: each close record refuses with its own reason, and a record nobody keeps yet refuses as record_missing", () => {
	assert.deepEqual(closeProblems("commercially_closed", { ...clean, live_checkouts: 1, live_campaigns: 2, live_subscriptions: 1, customers_without_notice: 3 }, NOW), ["live_checkout", "live_campaign", "live_subscription", "notice_missing"]);
	assert.deepEqual(closeProblems("commercially_closed", { ...clean, live_subscriptions: null }, NOW), ["record_missing"]);
	assert.deepEqual(closeProblems("commercially_closed", { ...clean, open_refunds: 1, open_suspense: 1, live_connectors: 1 }, NOW), []);
	assert.deepEqual(closeProblems("financially_closed", { ...clean, open_holdbacks: 1, open_refunds: 1, open_suspense: 1, live_connectors: 1 }, NOW), ["holdback_open", "refund_open", "suspense_open", "live_connector"]);
	assert.deepEqual(closeProblems("financially_closed", { ...clean, live_checkouts: 1 }, NOW), ["live_checkout"]);
});

// A venture that meets every condition, asking $300 with a $200 low-case loss, alone in the portfolio.
const facts: CapitalFacts = {
	paying_customers: 5,
	first_order_at: daysBefore(60),
	orders: 30,
	contribution_cents: 1,
	open_suspense: 0,
	open_issues: 0,
	use: { purpose: "a second channel", stop_condition: "stop at a $200 loss" },
	option: { commitment_cents: 30_000, low_cash_cents: -20_000 },
	committed: { venture_cents: 10_000, portfolio_cents: 10_000 },
};
const defaults = { downside_limit_cents: policy.owner_capital.downside_limit_cents, concentration_limit_bps: policy.owner_capital.concentration_limit_bps };
const decide18 = (f: Partial<CapitalFacts>, limits = defaults) => mayProposeOwnerCapital({ ...facts, ...f }, policy.owner_capital, limits, NOW);

test("G-18: a proposal at 59 days is refused, and every condition refuses on its own", () => {
	assert.deepEqual(decide18({}), { ok: true, comparison: { loss_cents: 20_000, concentration: "single_venture" } });
	assert.deepEqual(decide18({ first_order_at: daysBefore(59) }), { ok: false, reasons: ["too_soon"] });
	assert.deepEqual(decide18({ paying_customers: 4, first_order_at: null, orders: 29, contribution_cents: 0, open_suspense: 1, open_issues: 1, use: { purpose: "x", stop_condition: " " } }), {
		ok: false,
		reasons: ["too_few_customers", "too_soon", "too_few_orders", "contribution_not_positive", "unreconciled", "open_issue", "no_use"],
	});
	assert.deepEqual(decide18({ paying_customers: null }), { ok: false, reasons: ["record_missing"] });
	// No filed capital memo holds an option for the venture, so nothing gives the loss or the ask.
	assert.deepEqual(decide18({ option: null }), { ok: false, reasons: ["no_memo_option"] });
});

test("G-18: the launch defaults are the charter's $500 opening cash and a 60% share", () => {
	assert.deepEqual(defaults, { downside_limit_cents: 50_000, concentration_limit_bps: 6_000 });
});

test("G-18: the downside limit bounds the low case's loss, and a low case that gains loses nothing", () => {
	const limits = { ...defaults, downside_limit_cents: 20_000 };
	assert.deepEqual(decide18({ option: { commitment_cents: 30_000, low_cash_cents: -20_000 } }, limits), { ok: true, comparison: { loss_cents: 20_000, concentration: "single_venture" } });
	assert.deepEqual(decide18({ option: { commitment_cents: 30_000, low_cash_cents: -20_001 } }, limits), { ok: false, reasons: ["over_downside_limit"] });
	assert.deepEqual(decide18({ option: { commitment_cents: 30_000, low_cash_cents: 5_000 } }, { ...defaults, downside_limit_cents: 0 }), { ok: true, comparison: { loss_cents: 0, concentration: "single_venture" } });
	assert.deepEqual(decide18({ option: { commitment_cents: 30_000, low_cash_cents: -1 } }, { ...defaults, downside_limit_cents: 0 }), { ok: false, reasons: ["over_downside_limit"] });
});

test("G-18: the concentration limit bounds the venture's share after the proposal, at exactly the limit and one cent past it", () => {
	// Another venture holds $700. This one holds $100 and asks $200: $300 of $1,000 is 30%.
	const two = { venture_cents: 10_000, portfolio_cents: 80_000 };
	const ask = { commitment_cents: 20_000, low_cash_cents: 0 };
	assert.deepEqual(decide18({ committed: two, option: ask }, { ...defaults, concentration_limit_bps: 3_000 }), { ok: true, comparison: { loss_cents: 0, concentration: "checked" } });
	assert.deepEqual(decide18({ committed: two, option: { ...ask, commitment_cents: 20_001 } }, { ...defaults, concentration_limit_bps: 3_000 }), { ok: false, reasons: ["over_concentration_limit"] });
	assert.deepEqual(decide18({ committed: two, option: ask }, { ...defaults, concentration_limit_bps: 2_999 }), { ok: false, reasons: ["over_concentration_limit"] });
	// A venture with nothing committed yet still counts the other venture's capital.
	assert.deepEqual(decide18({ committed: { venture_cents: 0, portfolio_cents: 70_000 }, option: ask }, { ...defaults, concentration_limit_bps: 2_223 }), { ok: true, comparison: { loss_cents: 0, concentration: "checked" } });
	assert.deepEqual(decide18({ committed: { venture_cents: 0, portfolio_cents: 70_000 }, option: ask }, { ...defaults, concentration_limit_bps: 2_222 }), { ok: false, reasons: ["over_concentration_limit"] });
});

test("G-18: with no other venture holding committed capital the concentration limit passes as single_venture, and with two it applies", () => {
	const nothing = { ...defaults, concentration_limit_bps: 0 };
	assert.deepEqual(decide18({ committed: { venture_cents: 10_000, portfolio_cents: 10_000 } }, nothing), { ok: true, comparison: { loss_cents: 20_000, concentration: "single_venture" } });
	assert.deepEqual(decide18({ committed: { venture_cents: 0, portfolio_cents: 0 } }, nothing), { ok: true, comparison: { loss_cents: 20_000, concentration: "single_venture" } });
	assert.deepEqual(decide18({ committed: { venture_cents: 10_000, portfolio_cents: 10_001 } }, nothing), { ok: false, reasons: ["over_concentration_limit"] });
	assert.deepEqual(decide18({ committed: { venture_cents: 10_000, portfolio_cents: 10_001 }, option: { commitment_cents: 30_000, low_cash_cents: -50_001 } }, nothing), { ok: false, reasons: ["over_downside_limit", "over_concentration_limit"] });
});

const set = (field: LimitField, by: LimitSetter, value: number | null, day: number): LimitSetting => ({ field, by, value, at: daysBefore(30 - day) });
test("G-18: each limit in force is the owner's latest value, else the CEO's, else the default, and clearing withdraws only the clearer's value", () => {
	const at = (s: LimitSetting) => ({ value: s.value, source: s.by, at: s.at });
	const D = "downside_limit_cents";
	const C = "concentration_limit_bps";
	assert.deepEqual(effectiveLimits(defaults, []), { [D]: { value: 50_000, source: "default", at: null }, [C]: { value: 6_000, source: "default", at: null } });
	const ceo = set(D, "ceo", 40_000, 1);
	assert.deepEqual(effectiveLimits(defaults, [ceo])[D], at(ceo));
	const owner = set(D, "owner", 30_000, 2);
	assert.deepEqual(effectiveLimits(defaults, [ceo, owner])[D], at(owner));
	// A later CEO change does not override the owner's value.
	const ceo2 = set(D, "ceo", 45_000, 3);
	assert.deepEqual(effectiveLimits(defaults, [ceo, owner, ceo2])[D], at(owner));
	// The owner clears the override: the CEO's latest value applies again.
	const cleared = set(D, "owner", null, 4);
	assert.deepEqual(effectiveLimits(defaults, [ceo, owner, ceo2, cleared])[D], at(ceo2));
	// The CEO clears its own: the default applies. The other limit never moved.
	const all = [ceo, owner, ceo2, cleared, set(D, "ceo", null, 5)];
	assert.deepEqual(effectiveLimits(defaults, all), { [D]: { value: 50_000, source: "default", at: null }, [C]: { value: 6_000, source: "default", at: null } });
	// The owner's value set before the CEO's still wins, and an owner clear with no CEO value leaves the default.
	assert.deepEqual(effectiveLimits(defaults, [set(C, "owner", 5_000, 1), set(C, "ceo", 9_000, 2)])[C], { value: 5_000, source: "owner", at: daysBefore(29) });
	assert.deepEqual(effectiveLimits(defaults, [set(C, "owner", 5_000, 1), set(C, "owner", null, 2)])[C], { value: 6_000, source: "default", at: null });
});

test("G-18: a field whose latest owner row no longer verifies holds no limit until the owner signs again, whatever the CEO set", () => {
	const D = "downside_limit_cents";
	const C = "concentration_limit_bps";
	const unverified = (s: LimitSetting): LimitSetting => ({ ...s, unverified: true });
	const resign = (s: LimitSetting) => ({ value: null, source: "owner_resign_required", at: s.at });
	// The owner's latest value, or clear, signed with a passkey since removed: neither the CEO's value nor the default.
	const removed = unverified(set(D, "owner", 30_000, 2));
	assert.deepEqual(effectiveLimits(defaults, [set(D, "ceo", 40_000, 1), removed])[D], resign(removed));
	const clear = unverified(set(D, "owner", null, 3));
	assert.deepEqual(effectiveLimits(defaults, [set(D, "owner", 30_000, 2), clear, set(D, "ceo", 40_000, 4)])[D], resign(clear));
	// The owner signs again: that row decides. The other field never moved.
	const again = set(D, "owner", 20_000, 5);
	const limits = effectiveLimits(defaults, [removed, clear, again]);
	assert.deepEqual([limits[D], limits[C]], [{ value: 20_000, source: "owner", at: again.at }, { value: 6_000, source: "default", at: null }]);
});

test("G-18: a limit is whole cents from zero, or basis points from 0 to 10,000, and its change gives a reason of 1 to 500 characters", () => {
	assert.deepEqual(
		[0, 1, 50_000, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", null].map((v) => validLimit("downside_limit_cents", v)),
		[true, true, true, false, false, false, false, false],
	);
	assert.deepEqual([0, 10_000, 10_001, -1].map((v) => validLimit("concentration_limit_bps", v)), [true, true, false, false]);
	assert.deepEqual(["x", "x".repeat(500), "", "  ", "x".repeat(501), 5, null].map(validReason), [true, true, false, false, false, false, false]);
});

test("G-42: the golden vectors in spec/ventures pass and match vectors.json", () => {
	const out = execFileSync(process.execPath, [new URL("../../../spec/ventures/vectors.ts", import.meta.url).pathname], { encoding: "utf8" });
	assert.match(out, /^ok: \d+ scenarios/);
});
