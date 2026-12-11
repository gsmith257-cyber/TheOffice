// What the launch gate reads about a venture (docs/spec/11-legal-compliance.md#launch-gate): its offer, and the
// configuration of its checkout, messages, mail, reviews, processor, treasury holdback and, for physical goods, its
// fulfillment, product safety case and sales tax set-up. Every gate check is a pure function of this.
import { canonical } from "../../core/treasury/signed-policy.ts";
import type { BusinessId } from "../../core/ids.ts";
import { type Doc, type Library, render, sha256 } from "./library.ts";

export const OFFER_KINDS = ["digital", "service", "physical"] as const;
export type OfferKind = (typeof OFFER_KINDS)[number];

// The documents an offer publishes, by role. Each is a library template with its variables filled.
export type Documents = {
	terms: Doc;
	refund_policy: Doc;
	privacy_notice: Doc;
	ai_disclosure: Doc;
	renewal_terms?: Doc;
	shipping_policy?: Doc;
	service_terms?: Doc;
};

export type Offer = {
	business: BusinessId;
	kind: OfferKind;
	name: string;
	price_cents: number;
	renewal: { period: "month" | "year"; price_cents: number } | null;
	refund_window_days: number;
	// Physical goods only: the shipping time the offer states, in days.
	shipping_days: number | null;
	documents: Documents;
};

export type Venture = {
	offer: Offer;
	checkout: {
		renewal_terms_before_billing: boolean;
		consent: "unchecked_box" | "prechecked_box" | "terms_link_only";
		cancellation: "online_one_session" | "online_several_sessions" | "phone_or_mail";
		// The renewal notices the venture sends, by name.
		notices: readonly string[];
	};
	// The opening text of each customer-facing message and chat, as sent.
	messages: readonly { channel: "email" | "chat"; text: string }[];
	email: {
		footer: { disclosure: string; postal_address: string };
		// 16 C.F.R. § 316.2(p): a street address, a USPS-registered box, or a mailbox registered with a commercial mail
		// receiving agency. Anything else is `unregistered_box`.
		postal: "street" | "usps_po_box" | "cmra_mailbox" | "unregistered_box";
		opt_out: "reply_or_one_page" | "login_required" | "several_pages";
		// The mail adapter refuses a send to a suppressed recipient (G-50).
		suppression: boolean;
		unsubscribe_url: string;
		sample_body: string;
	};
	reviews: {
		shown: readonly { written_by: "customer" | "business" | "agent"; verified_purchase: boolean }[];
		incentive: "none" | "any_review" | "sentiment";
		suppression: "none" | "by_sentiment";
	};
	privacy: { collects: readonly string[] };
	processor: { refund_window_days: number };
	holdback: { refund_window_days: number };
	fulfillment: { partner_max_days: number; delay_notice: boolean; cancel_option: boolean } | null;
	safety: { case: string; outcome: "allow" | "allow_with_conditions" | "block" | null; counsel_reviewed_on: string | null } | null;
	sales_tax: { must_collect: readonly string[]; registered: readonly string[]; collecting: readonly string[]; controller_reviewed_on: string | null; accountant_reviewed_on: string | null } | null;
};

// G-49: the digest over what a pass covers: the offer's kind, name, price, renewal, refund window, shipping time and the
// published text of every document. Any change to them needs a new pass.
export function offerDigest(lib: Library, o: Offer): string {
	const documents = Object.fromEntries(Object.entries(o.documents).map(([k, d]) => [k, render(lib, d)]));
	const { business: _, ...covered } = o;
	return sha256(canonical({ ...covered, documents }));
}

export const dollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
