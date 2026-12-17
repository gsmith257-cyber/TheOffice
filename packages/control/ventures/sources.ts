// The close records' sources (gate G-43, docs/spec/03-domain-model.md#venture-lifecycle), and G-18's paying customers.
// Each reads its record in the guard's own transaction, which holds the venture's row, so a close judges one state of
// the records. Null means the repository keeps no record to read, which refuses the move as `record_missing`: a source
// never answers "none live" for a record nobody keeps.
import type pg from "pg";
import type { BusinessId } from "../../core/ids.ts";
import type { VentureSources } from "./ventures.ts";

// A hosted checkout can take a payment until Stripe expires its session: at most 24 hours after Stripe creates it, the
// default the processor adapter keeps (it sets no expires_at). The executor commits the call's provider.called row
// before it sends, and Stripe may create the session up to the processor manifest's landing bound later
// (retry.max_landing_seconds, 120). Both times are the database's clock.
export const CHECKOUT_LIVE_SECONDS = 24 * 3600 + 120;

const count = async (c: pg.ClientBase, sql: string, params: unknown[]) => Number((await c.query(sql, params)).rows[0].n);

// The spec names no record for these yet, so each answers null:
// - launchUntested: checkout, fulfillment, support and refund each tested (spec 03's launched row);
// - liveCampaigns: acquisition stopped. No campaign record exists: a mail.send cannot say it is a campaign, and no ads
//   connector exists;
// - customersWithoutNotice: a notice receipt per customer (G-43). Nothing tells a notice from any other mail.send;
// - payingCustomers: G-18's five unrelated paying customers. Nothing records who is unrelated.
const missing = async (): Promise<null> => null;

// The pool is the frozen interface's (lane C's startControl takes CloseSources from it). Every source reads through the
// guard's transaction instead.
export function closeSources(_db: pg.Pool): VentureSources {
	return {
		launchUntested: missing,
		// Hosted checkout sessions of the business that may still take a payment: each call's provider.called row flagged
		// as a checkout, younger than a session can live.
		liveCheckouts: (c, business: BusinessId) =>
			count(c, "select count(*) as n from event where type = 'provider.called' and business = $1 and payload -> 'checkout' = 'true'::jsonb and at > now() - make_interval(secs => $2)", [business, CHECKOUT_LIVE_SECONDS]),
		liveCampaigns: missing,
		// The business's subscriptions that still renew, `active` or `renewal_due`, in PR-12g's register. A cancelled one
		// runs to its term's end with its renewal cancelled, which is what commercially_closed asks.
		liveSubscriptions: (c, business: BusinessId) => count(c, "select count(*) as n from subscription where business = $1 and state in ('active', 'renewal_due')", [business]),
		customersWithoutNotice: missing,
		payingCustomers: missing,
	};
}
