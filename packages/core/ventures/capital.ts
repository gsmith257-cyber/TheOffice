// G-18's owner-capital predicate (docs/spec/10-research-and-ventures.md#additional-owner-capital): the CEO may propose
// more owner cash only when every condition holds and the proposal is within the downside and concentration limits.
// Pure: control counts the facts from records and resolves the limits from their settings.
import { DAY_MS, type VenturePolicy } from "./triggers.ts";

export const LIMIT_FIELDS = ["downside_limit_cents", "concentration_limit_bps"] as const;
export type LimitField = (typeof LIMIT_FIELDS)[number];
// Who may set a limit, in the order their values win: the owner's overrides the CEO's.
export const LIMIT_SETTERS = ["owner", "ceo"] as const;
export type LimitSetter = (typeof LIMIT_SETTERS)[number];
// One row of the append-only settings record, oldest first. A null value clears that setter's own value. An owner's
// row whose document no longer verifies, forged or signed with a passkey the owner has since removed, is `unverified`.
export type LimitSetting = { field: LimitField; value: number | null; by: LimitSetter; at: string; unverified?: true };
export type Limit = { value: number; source: LimitSetter | "default"; at: string | null };
// A field whose owner's latest row is unverified holds no limit until the owner signs again: the database's proposal
// trigger still counts that row, so neither the CEO's value nor the default may stand in for it.
export type Unsigned = { value: null; source: "owner_resign_required"; at: string };
export type Limits = Record<LimitField, Limit | Unsigned>;

export const isLimitField = (v: unknown): v is LimitField => LIMIT_FIELDS.includes(v as LimitField);
// Whole cents from zero, or basis points from 0 to 10,000.
export const validLimit = (field: LimitField, v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (field !== "concentration_limit_bps" || (v as number) <= 10_000);
// Every change gives its reason, of 1 to 500 characters.
export const LIMIT_REASON_MAX = 500;
export const validReason = (v: unknown): v is string => typeof v === "string" && v.trim() !== "" && v.length <= LIMIT_REASON_MAX;

// Each limit in force: the owner's latest value, else the CEO's latest value, else the policy's default. A setter's
// latest row decides for that setter alone, so the owner clearing an override lets the CEO's value or the default apply.
export function effectiveLimits(defaults: Record<LimitField, number>, settings: readonly LimitSetting[]): Limits {
	const limit = (field: LimitField): Limit | Unsigned => {
		const own = settings.findLast((x) => x.field === field && x.by === "owner");
		if (own?.unverified) return { value: null, source: "owner_resign_required", at: own.at };
		for (const by of LIMIT_SETTERS) {
			const s = settings.findLast((x) => x.field === field && x.by === by);
			if (s && s.value !== null) return { value: s.value, source: by, at: s.at };
		}
		return { value: defaults[field], source: "default", at: null };
	};
	return { downside_limit_cents: limit("downside_limit_cents"), concentration_limit_bps: limit("concentration_limit_bps") };
}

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
	// The venture's option in its latest capital memo, from the forecast archive: the tranche it commits and its low
	// case's incremental cash. Null when no filed memo has an option for the venture.
	option: { commitment_cents: number; low_cash_cents: number } | null;
	// Tranche capital committed before the proposal: to this venture, and to every venture, this one included.
	committed: { venture_cents: number; portfolio_cents: number };
};
export type CapitalRefusal =
	| "record_missing"
	| "too_few_customers"
	| "too_soon"
	| "too_few_orders"
	| "contribution_not_positive"
	| "unreconciled"
	| "open_issue"
	| "no_use"
	| "no_memo_option"
	| "over_downside_limit"
	| "over_concentration_limit";
// What the limits compared: the low case's loss, and whether the concentration limit applied. It applies only when
// another venture holds committed capital; with none, the venture's share is 100% whatever it asks, so it would never
// qualify, and the decision records `single_venture`.
export type Comparison = { loss_cents: number; concentration: "checked" | "single_venture" };
export type CapitalDecision = { ok: true; comparison: Comparison } | { ok: false; reasons: CapitalRefusal[] };

export function mayProposeOwnerCapital(f: CapitalFacts, p: VenturePolicy["owner_capital"], limits: Record<LimitField, number>, at: string): CapitalDecision {
	const reasons: CapitalRefusal[] = [];
	if (f.paying_customers === null) reasons.push("record_missing");
	else if (f.paying_customers < p.min_customers) reasons.push("too_few_customers");
	if (f.first_order_at === null || Date.parse(at) - Date.parse(f.first_order_at) < p.min_days * DAY_MS) reasons.push("too_soon");
	if (f.orders < p.min_orders) reasons.push("too_few_orders");
	if (f.contribution_cents <= 0) reasons.push("contribution_not_positive");
	if (f.open_suspense > 0) reasons.push("unreconciled");
	if (f.open_issues > 0) reasons.push("open_issue");
	if (!f.use || !f.use.purpose.trim() || !f.use.stop_condition.trim()) reasons.push("no_use");
	if (!f.option) return { ok: false, reasons: [...reasons, "no_memo_option"] };
	// The loss is the low case's incremental cash, negated, when it is negative. The share is the venture's committed
	// capital plus the proposal over every venture's plus the proposal, compared in exact integers.
	const loss = Math.max(0, -f.option.low_cash_cents);
	if (loss > limits.downside_limit_cents) reasons.push("over_downside_limit");
	const ask = BigInt(f.option.commitment_cents);
	const single = f.committed.portfolio_cents === f.committed.venture_cents;
	if (!single && (BigInt(f.committed.venture_cents) + ask) * 10_000n > BigInt(limits.concentration_limit_bps) * (BigInt(f.committed.portfolio_cents) + ask)) reasons.push("over_concentration_limit");
	return reasons.length ? { ok: false, reasons } : { ok: true, comparison: { loss_cents: loss, concentration: single ? "single_venture" : "checked" } };
}
