// The close checks, gate G-43: a venture closes only when the records say it may. Pure: control loads each count from
// its record. A count of null means no record exists yet to read it from, and refuses as `record_missing`, so a close
// never passes on a check nobody could make. Taxes filed stays an owner exception and is not checked here.
import type { CloseProblem } from "./lifecycle.ts";
import { DAY_MS } from "./triggers.ts";

export type CloseRecords = {
	// commercially_closed: sales and acquisition stopped, renewals cancelled, customers notified.
	live_checkouts: number | null;
	live_campaigns: number | null;
	live_subscriptions: number | null;
	customers_without_notice: number | null;
	// financially_closed adds: dispute windows passed, final payouts received, refunds settled, books reconciled,
	// credentials revoked.
	last_sale_at: string | null;
	dispute_days: number;
	// The processor's open holdbacks on the venture's sales, of every kind: refund and dispute.
	open_holdbacks: number;
	open_refunds: number;
	open_suspense: number;
	live_connectors: number;
};

// The dispute window stays open for dispute_days after the last sale (docs/spec/05-treasury.md#receipts-and-holdbacks).
export const disputeWindowOpen = (lastSaleAt: string | null, days: number, at: string): boolean => lastSaleAt !== null && Date.parse(at) < Date.parse(lastSaleAt) + days * DAY_MS;

export function closeProblems(to: "commercially_closed" | "financially_closed", r: CloseRecords, at: string): (CloseProblem | "record_missing")[] {
	const out: (CloseProblem | "record_missing")[] = [];
	const live = (n: number | null, problem: CloseProblem) => {
		if (n === null) out.push("record_missing");
		else if (n > 0) out.push(problem);
	};
	live(r.live_checkouts, "live_checkout");
	live(r.live_campaigns, "live_campaign");
	live(r.live_subscriptions, "live_subscription");
	live(r.customers_without_notice, "notice_missing");
	if (to === "financially_closed") {
		if (disputeWindowOpen(r.last_sale_at, r.dispute_days, at)) out.push("dispute_window_open");
		live(r.open_holdbacks, "holdback_open");
		live(r.open_refunds, "refund_open");
		live(r.open_suspense, "suspense_open");
		live(r.live_connectors, "live_connector");
	}
	return [...new Set(out)];
}
