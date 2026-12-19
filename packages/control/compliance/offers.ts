// The offer registry (G-49, docs/spec/11-legal-compliance.md#launch-gate). A gate run that passes an offer registers it
// under its digest, once per business, and a sale names the digest its checkout put in the charge's metadata. The
// ledger posts each sale's refund holdback from the registered offer's refund window. A sale that names no registered
// offer, such as a charge made in Stripe's dashboard, posts with owner decision O-10's 14-day window (lead decision L6).
import type pg from "pg";
import type { OfferOf } from "../ledger/processor.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { append, type Ctx, type Db } from "./cases.ts";
import type { Offer } from "./venture.ts";

// O-10: the first offer's refund policy, a 14-day full refund (docs/spec/01-charter.md).
export const DEFAULT_REFUND_WINDOW_DAYS = 14;

// Register a passed offer in the gate run's transaction: the row and offer.registered, once per business and digest. A
// later pass of the same digest registers nothing. The terms keep the renewal and each document's template and
// variables, so the row holds the whole offer and the launch source can ask the gate about it again (L41).
export async function registerOffer(c: Db, ctx: Ctx, o: Offer, x: { digest: string; case: string; at: Instant }): Promise<boolean> {
	const terms = { renewal: o.renewal, documents: o.documents };
	const r = await c.query(
		`insert into offer (business, digest, kind, name, price_cents, refund_window_days, delivery_days, terms, registered_at)
		values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (business, digest) do nothing`,
		[o.business, x.digest, o.kind, o.name, o.price_cents, o.refund_window_days, o.shipping_days, terms, x.at],
	);
	if (!r.rowCount) return false;
	await append(c, ctx, "offer.registered", o.business, { digest: x.digest, case: x.case, kind: o.kind, name: o.name, price_cents: o.price_cents, refund_window_days: o.refund_window_days, delivery_days: o.shipping_days });
	return true;
}

// The terms a sale posts with: its registered offer's refund window, or O-10's for a sale that names none. Delivery is
// not recorded yet, so every dispute window counts from payment.
export function offerOf(pool: pg.Pool): OfferOf {
	return async (sale) => {
		const r = sale.offer === null ? undefined : (await pool.query("select refund_window_days from offer where business = $1 and digest = $2", [sale.business, sale.offer])).rows[0];
		return { refund_window_days: r ? Number(r.refund_window_days) : DEFAULT_REFUND_WINDOW_DAYS, delivered_at: null };
	};
}
