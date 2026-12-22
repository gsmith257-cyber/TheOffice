// The vendor registry as its readers see it: the owner's Accounts page and the agents' `vendors` view (L138). authority's
// registerVendor and recordQuote write it, on the owner's word only.
import type pg from "pg";
import type { Instant } from "../../core/treasury/keys.ts";

export type VendorRow = {
	vendor: string;
	merchant: string;
	checkout_domain: string | null;
	payment_ref: string | null;
	unit_cents: number | null;
	period: "once" | "month" | null;
	min_term_months: number | null;
	quoted_at: Instant | null;
	source: string | null;
};

// Each vendor with the payment details and the price a purchase from it would use at `at`, as resolvePurchase picks them.
// The ones that miss either come first.
export async function vendorRows(db: Pick<pg.Pool, "query">, entity: string, at: Instant): Promise<VendorRow[]> {
	const r = await db.query(
		`select v.key as vendor, v.merchant, p.checkout_domain, p.payment_ref, q.unit_cents::int as unit_cents, q.period, q.min_term_months, q.quoted_at, q.source from vendor v
		left join lateral (select * from payment_details d where d.entity = v.entity and d.vendor = v.key and d.usable_from <= $2 order by d.usable_from desc limit 1) p on true
		left join lateral (select * from vendor_quote k where k.entity = v.entity and k.vendor = v.key and k.quoted_at <= $2 order by k.quoted_at desc limit 1) q on true
		where v.entity = $1 order by p.payment_ref is not null and q.quoted_at is not null, v.merchant, v.key`,
		[entity, at],
	);
	return r.rows.map((x) => ({ ...x, quoted_at: x.quoted_at === null ? null : (new Date(x.quoted_at).toISOString() as Instant) }));
}
