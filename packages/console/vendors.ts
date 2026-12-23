// The vendors on the Accounts page (docs/spec/07-security.md#untrusted-input, G-13 and G-23, L138): each account the owner
// made at a vendor, the name of the payment method it charges, and the price control checks every purchase against. Only
// the owner enters either; a change to an account's payment details is an approval of its own.
import type { Authority, OwnerSession } from "../control/authority/authority.ts";
import type { VendorRow } from "../control/authority/vendors.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { csrfField, type Html, h, money, when } from "./page.ts";

type Args<K extends "registerVendor" | "recordQuote"> = Parameters<Authority[K]>[0];
export type VendorPort = {
	list(at: Instant): Promise<VendorRow[]>;
	record(x: Args<"registerVendor"> & { session?: OwnerSession }): ReturnType<Authority["registerVendor"]>;
	price(x: Args<"recordQuote"> & { session?: OwnerSession }): ReturnType<Authority["recordQuote"]>;
};

export const VENDOR_REFUSED: Record<string, string> = {
	invalid_vendor: "Not recorded: give a short name in lower case letters, digits and hyphens, the vendor's name, the domain its checkout runs on, such as billing.example.com, and what you call the payment method.",
	card_number: "Not recorded: that looks like a card number. Give the payment method a name instead, such as Mercury card.",
	vendor_exists: "Not recorded: this vendor already has payment details. A change to them comes to you as an approval, and takes 72 hours.",
	invalid_quote: "Not recorded: give the price in dollars and cents, whole months from 0 to 120 for the minimum term, and where you read it.",
};

export const price = (q: { unit_cents: number; period: "once" | "month"; min_term_months: number }) =>
	`${money(q.unit_cents)} ${q.period === "once" ? "once" : `a month${q.min_term_months ? `, for at least ${q.min_term_months} ${q.min_term_months === 1 ? "month" : "months"}` : ""}`}`;

const priceForm = (v: VendorRow, csrf: string): Html => h`<details><summary>${v.quoted_at ? "New price" : "Enter its price"}</summary><form method="post" action="/accounts/price" class="grid">${csrfField(csrf)}<input type="hidden" name="vendor" value="${v.vendor}">
<label>Price, dollars <input name="amount" inputmode="decimal" autocomplete="off" required></label>
<label>Charged <select name="period"><option value="month">Every month</option><option value="once">Once</option></select></label>
<label>Minimum term, months <input name="min_term_months" type="number" min="0" max="120" value="0"></label>
<label class="wide">Where you read it <input name="source" maxlength="500" autocomplete="off" placeholder="The pricing or billing page's address" required></label>
<p><button class="primary" aria-label="${`Record ${v.merchant}'s price`}">Record</button></p></form></details>`;

export function vendorsPage(vendors: VendorRow[], csrf: string): Html {
	const row = (v: VendorRow) => h`<tr data-vendor="${v.vendor}"><td class="name" data-label="Vendor"><strong>${v.merchant}</strong><span class="sub">${v.vendor}</span></td>
<td data-label="Charges">${v.payment_ref ? h`${v.payment_ref}<span class="sub">${v.checkout_domain}</span>` : h`<span class="pill warn">No payment method</span>`}</td>
<td data-label="Price">${v.quoted_at ? h`${price(v as { unit_cents: number; period: "once" | "month"; min_term_months: number })}<span class="sub">read ${when(v.quoted_at)}, ${v.source}</span>` : h`<span class="pill warn">No price</span>`}</td>
<td>${priceForm(v, csrf)}</td></tr>`;
	return h`<section class="panel" id="vendors" aria-labelledby="vendors-title"><h2 id="vendors-title">Vendors and prices</h2>
<p>No one can buy from a vendor until it is here with a payment method and a price. Control refuses a purchase at any other price or term.</p>
${vendors.length ? h`<div class="table-wrap"><table class="vendors"><thead><tr><th scope="col">Vendor</th><th scope="col">Charges</th><th scope="col">Price</th><th scope="col"><span class="sr">Change</span></th></tr></thead><tbody>${vendors.map(row)}</tbody></table></div>` : h`<p class="empty">No vendor yet.</p>`}
<h3>Add a vendor account you made</h3>
<form method="post" action="/accounts/vendor" class="grid">${csrfField(csrf)}
<label>Vendor's name <input name="merchant" maxlength="200" autocomplete="off" required></label>
<label>Short name agents use <input name="vendor" maxlength="60" autocomplete="off" pattern="[A-Za-z0-9][A-Za-z0-9\\-]*" placeholder="azure" required></label>
<label>Checkout domain <input name="checkout_domain" maxlength="200" autocomplete="off" placeholder="billing.example.com" required></label>
<label>Payment method on it <input name="payment_ref" maxlength="80" autocomplete="off" placeholder="Mercury card" aria-describedby="payment-note" required></label>
<p class="meta wide" id="payment-note">Name the payment method. Never enter a card or account number.</p>
<p><button class="primary">Add vendor</button></p></form></section>`;
}
