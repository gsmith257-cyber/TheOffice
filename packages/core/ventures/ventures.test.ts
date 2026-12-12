import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkLifecycle } from "../lifecycle/lifecycle.ts";
import { mayProposeOwnerCapital } from "./capital.ts";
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
		["incubating", "launched", { partners_recoverable: null, first_paid_order: null, launch_tested: null }],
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

const facts = { paying_customers: 5, first_order_at: daysBefore(60), orders: 30, contribution_cents: 1, open_suspense: 0, open_issues: 0, use: { purpose: "a second channel", stop_condition: "stop at a $200 loss" } };

// The owner has not set the downside and concentration limits, so the launch policy refuses every proposal for them.
const UNSET = ["no_downside_limit", "no_concentration_limit"];

test("G-18: a proposal at 59 days is refused, and every condition refuses on its own", () => {
	assert.deepEqual(mayProposeOwnerCapital(facts, policy.owner_capital, NOW), { ok: false, reasons: UNSET });
	assert.deepEqual(mayProposeOwnerCapital({ ...facts, first_order_at: daysBefore(59) }, policy.owner_capital, NOW), { ok: false, reasons: ["too_soon", ...UNSET] });
	assert.deepEqual(
		mayProposeOwnerCapital({ paying_customers: 4, first_order_at: null, orders: 29, contribution_cents: 0, open_suspense: 1, open_issues: 1, use: { purpose: "x", stop_condition: " " } }, policy.owner_capital, NOW),
		{ ok: false, reasons: ["too_few_customers", "too_soon", "too_few_orders", "contribution_not_positive", "unreconciled", "open_issue", "no_use", ...UNSET] },
	);
	assert.deepEqual(mayProposeOwnerCapital({ ...facts, paying_customers: null }, policy.owner_capital, NOW), { ok: false, reasons: ["record_missing", ...UNSET] });
});

test("G-18: a proposal is refused while policy lacks the owner's downside or concentration limit, and while no record gives what a set limit bounds", () => {
	assert.equal(policy.owner_capital.downside_limit_cents, undefined);
	assert.equal(policy.owner_capital.concentration_limit_bps, undefined);
	assert.deepEqual(mayProposeOwnerCapital(facts, { ...policy.owner_capital, concentration_limit_bps: 1 }, NOW), { ok: false, reasons: ["no_downside_limit", "limit_unchecked"] });
	assert.deepEqual(mayProposeOwnerCapital(facts, { ...policy.owner_capital, downside_limit_cents: 1 }, NOW), { ok: false, reasons: ["no_concentration_limit", "limit_unchecked"] });
	// Limits no proposal could break still refuse: nothing compares them with a proposal yet.
	assert.deepEqual(mayProposeOwnerCapital(facts, { ...policy.owner_capital, downside_limit_cents: Number.MAX_SAFE_INTEGER, concentration_limit_bps: 10_000 }, NOW), { ok: false, reasons: ["limit_unchecked"] });
});

test("G-42: the golden vectors in spec/ventures pass and match vectors.json", () => {
	const out = execFileSync(process.execPath, [new URL("../../../spec/ventures/vectors.ts", import.meta.url).pathname], { encoding: "utf8" });
	assert.match(out, /^ok: \d+ scenarios/);
});
