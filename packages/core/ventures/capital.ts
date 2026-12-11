// G-18's owner-capital predicate (docs/spec/10-research-and-ventures.md#additional-owner-capital): the CEO may propose
// more owner cash only when every condition holds. Pure: control counts the facts from records.
import type { VenturePolicy } from "./triggers.ts";

export type CapitalFacts = {
	// Unrelated paying customers. Null while no record says which customers are unrelated.
	paying_customers: number | null;
	first_order_at: string | null;
	orders: number;
	contribution_cents: number;
	// Unreconciled money and unresolved material finance or compliance issues.
	open_suspense: number;
	open_issues: number;
	use: { purpose: string; stop_condition: string } | null;
};
export type CapitalRefusal = "record_missing" | "too_few_customers" | "too_soon" | "too_few_orders" | "contribution_not_positive" | "unreconciled" | "open_issue" | "no_use" | "no_downside_limit" | "no_concentration_limit" | "limit_unchecked";

const DAY_MS = 86_400_000;

export function mayProposeOwnerCapital(f: CapitalFacts, p: VenturePolicy["owner_capital"], at: string): { ok: true } | { ok: false; reasons: CapitalRefusal[] } {
	const reasons: CapitalRefusal[] = [];
	if (f.paying_customers === null) reasons.push("record_missing");
	else if (f.paying_customers < p.min_customers) reasons.push("too_few_customers");
	if (f.first_order_at === null || Date.parse(at) - Date.parse(f.first_order_at) < p.min_days * DAY_MS) reasons.push("too_soon");
	if (f.orders < p.min_orders) reasons.push("too_few_orders");
	if (f.contribution_cents <= 0) reasons.push("contribution_not_positive");
	if (f.open_suspense > 0) reasons.push("unreconciled");
	if (f.open_issues > 0) reasons.push("open_issue");
	if (!f.use || !f.use.purpose.trim() || !f.use.stop_condition.trim()) reasons.push("no_use");
	// The owner's limits bound the proposal's loss in its capital memo option's low case, and the venture's share of
	// committed portfolio capital after it. No record links a proposal to its memo option or holds capital committed per
	// venture yet, so a limit that is set refuses as unchecked until those records exist.
	if (p.downside_limit_cents === undefined) reasons.push("no_downside_limit");
	if (p.concentration_limit_bps === undefined) reasons.push("no_concentration_limit");
	if (p.downside_limit_cents !== undefined || p.concentration_limit_bps !== undefined) reasons.push("limit_unchecked");
	return reasons.length ? { ok: false, reasons } : { ok: true };
}
