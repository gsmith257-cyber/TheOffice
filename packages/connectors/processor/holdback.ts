// Holdbacks on a sale (docs/spec/05-treasury.md#receipts-and-holdbacks), as data: what each one holds and when it
// releases. The ledger opens and releases them as treasury obligations. The reference model takes holdbacks as given
// obligations, so the tests of this file are the first check of their amounts.
import type { Manifest } from "@theoffice/core/connector/manifest.ts";
import type { Policy } from "@theoffice/core/treasury/policy.ts";

const DAY_MS = 86_400_000;
export const daysAfter = (at: string, days: number) => new Date(Date.parse(at) + days * DAY_MS).toISOString();

// A holdback is money held against a loss, so it rounds up to the next cent, as the reserve target does. The product
// stays exact within the treasury's bound of 9 × 10^11 cents.
export const share = (cents: number, bps: number) => Math.ceil((cents * bps) / 10_000);

export type Holdback = { kind: "refund" | "dispute"; amount_cents: number; releases_at: string };

// At the sale: the refund holdback, until the offer's refund window closes.
export const refundHoldback = (amount: number, paidAt: string, refundWindowDays: number, p: Policy): Holdback => ({
	kind: "refund",
	amount_cents: share(amount, p.holdbacks.refund_window_share_bps),
	releases_at: daysAfter(paidAt, refundWindowDays),
});

// When the refund window closes, the dispute holdback replaces it: a share of the receipt plus the processor's dispute
// fee, until `dispute_days` after the later of payment and delivery. The two never stack.
export const disputeHoldback = (amount: number, paidAt: string, deliveredAt: string | null, fee: number, p: Policy): Holdback => ({
	kind: "dispute",
	amount_cents: share(amount, p.holdbacks.dispute_share_bps) + fee,
	releases_at: daysAfter(deliveredAt && deliveredAt > paidAt ? deliveredAt : paidAt, p.holdbacks.dispute_days),
});

// G-14: the policy may not release a dispute holdback before the processor's dispute window closes.
export function disputeWindowProblem(p: Policy, m: Pick<Manifest, "provider" | "disputes">): string | null {
	if (!m.disputes) return `${m.provider} records no dispute window`;
	return p.holdbacks.dispute_days < m.disputes.window_days ? `holdbacks.dispute_days is ${p.holdbacks.dispute_days}, shorter than ${m.provider}'s ${m.disputes.window_days}-day dispute window` : null;
}
