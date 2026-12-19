# Merchant Center disapproval repair for small Shopify stores

Screened on 19 December 2026 for build plan R-01. The offer: a Shopify store whose products Google Merchant Center has disapproved uploads two exports, and agents return a supplemental data source that fills the missing attributes for up to 500 products, then check the store's next export. One payment of $149, with the 14-day full refund of O-10.

Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate, with its basis. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** The owner of a U.S. Shopify store with up to 500 products that lists them on Google through Merchant Center, free or paid.

**Substitute.** Fixing each product by hand from Merchant Center's diagnostics, a feed app, or a freelancer. Simprosys's Shopify app starts at $4.99 a month for up to 500 products (https://apps.shopify.com/google-shopping-feed, observed through third-party tier lists). DataFeedWatch lists Shop at $64 a month (https://www.datafeedwatch.com/pricing, observed through a search summary). A feed app syncs and maps fields. It does not decide each product's gender, age group, color or category, which is the work this offer sells.

**Purchase trigger.** Merchant Center marks products disapproved, so they stop showing on Google. Google's help names the usual causes: missing or wrong GTIN, brand, and missing size, color, gender or age group on apparel (https://support.google.com/merchants/answer/14916941 and https://support.google.com/merchants/answer/13693497, observed). Shopify's forums carry many such threads (https://community.shopify.com/t/shopify-google-merchant-products-rejected/355424, observed). How many stores have disapprovals at any time is unverifiable: the one figure found was a vendor's hypothetical.

**Channel.** Google Ads search ads on the disapproval messages merchants search for. The owner creates the Google Ads account. API access now belongs to a Google Cloud project, and Basic access needs the project's brand verification first, then an automatic review (https://developers.google.com/google-ads/api/docs/api-policy/access-levels, observed).

**Delivery.** The customer uploads the Shopify product export and Merchant Center's list of products that need attention. Agents read each product's title, description and public product page, fill the missing attributes, and return a supplemental data source keyed by product id, with steps to add it. Google matches a supplemental source to the primary feed by id (https://support.google.com/merchants/answer/14990942, observed). The offer does not re-import a Shopify CSV, because merchants report that Google fields in a re-imported CSV often do not update (https://community.shopify.com/t/how-can-i-bulk-add-data-to-google-shopping-fields-in-csv/12037, observed). Agents never invent a GTIN: a product that needs one is listed for the merchant. Seven days later the customer uploads a fresh export, and agents report what remains.

**Dependencies.** Stripe, SendGrid, object storage for the uploads and the support mailbox from the standard stack, and Google Ads as one new vendor.

### Launch constraints

Passes. U.S. stores only, through Stripe's one-time checkout with a U.S. billing address. No excluded category, though a store that sells in one (firearms, for example) is refused at intake. Product data is the merchant's own business data, with no personal data. No renewal.

### Agent-operability test

| Line | Answer | Evidence |
|---|---|---|
| Every recurring operation has a path | yes | checkout and refunds through Stripe, uploads to object storage, attribute work as an agent task, mail through SendGrid, ads through the Google Ads API |
| No step needs a person | yes | the customer adds the supplemental source in their own Merchant Center; no call, visit or license; about 20 owner minutes a month |
| Partners can be driven by API | yes | Stripe and SendGrid are launch connectors; Google Ads publishes an API for managing campaigns from code, on an owner-created account; Compliance reads its terms in the onboarding packet |
| The stack has a path | yes | the standard stack plus one onboarding packet; launch owner minutes about 45, under 60 |
| Obligations have a price | yes | the 14-day refund is the only obligation, held back at 100% until the window closes |
| Compliance has a path | yes | service terms state the attributes delivered, the 3-day turnaround and the refund; no claim that Google will approve every product |

**Owner minutes.** Forecast: about 45 at launch (the support mailbox, 10; the Google Ads account with the card, 20; the Cloud project's brand verification, 15) and about 20 a month.

## Model

All figures are forecasts unless marked.

| Item | Per order |
|---|---:|
| Price | $149.00 |
| Stripe, 2.9% + $0.30 (https://stripe.com/pricing, observed) | -$4.62 |
| Refunds, 10% of orders in full | -$14.90 |
| Delivery cash cost: storage, plan-usage inference (O-7) | $0.00 |
| Contribution before acquisition | $129.48 |

The fixed stack is $23.58 at the 3-month horizon, from `spec/provisioning/example.json`.

**Acquisition cost.** Good $25, bad $125, base $45. Basis: WordStream's 2025 average Google Ads click was $5.26 with $70.11 per lead (https://www.wordstream.com/blog/2025-google-ads-benchmarks, observed). Error-message queries are narrow, so I expect clicks near $2 to $3 and a high share of buyers among searchers who already have disapprovals: at $2.50 a click and 5.5% buying, an order costs $45. The bad value sits near the contribution, where an order earns nothing.

**Demand.** Trackers put U.S. Shopify stores between about 1 million and 3.9 million, depending on what they count as live (https://redstagfulfillment.com/how-many-shopify-stores-exist/, observed, third party). The share with disapprovals that search for help each month is unverifiable. The test needs 2 buyers from roughly 30 clicks.

**The two assumptions that move the decision.** First, the acquisition cost: at the base $45 the test reaches 2 orders 53.1% of the time, just over Simulate's 50% bar, and at $25, 82.9%. Second, the refund rate: if Google still rejects many repaired products for reasons the attributes cannot fix, such as a missing real GTIN, refunds rise and the contribution falls.

## Test

The hypothesis: Google Ads search ads sell the $149 repair at an acquisition cost near $25, not $125. Spend at most $80 over 90 days, and pass at 2 paid orders. `node spec/research/power.ts 80 2 25 125` prints false fail 17.1%, false pass 13.5%.

**How the spend fits.** The launch cost is $103.58, the test plus the stack, inside both the $280 fundable figure at opening and the $112.20 left once hosting and the email stack are reserved, as [the email authentication memo](email-authentication-setup.md#test) derives. Spending runs about $27 a month through weekly reservations of about $6 that a director approves. The card leaves about $9 a month once the company's recurring charges sit on it, so the owner raises its $100 limit (O-2) to about $120, or the test runs longer.

**Forecast.** At the base acquisition cost the test passes 53.1% of the time.

```research-memo
{
	"memo": 1,
	"buyer": "owners of U.S. Shopify stores with up to 500 products listed on Google through Merchant Center",
	"substitute": "fixing products by hand from Merchant Center diagnostics, a feed app from $4.99 to $64 a month, or a freelancer",
	"purchase_trigger": "Merchant Center disapproves products for missing attributes such as gender, age group, color, brand or GTIN",
	"channel": "Google Ads search ads on the disapproval messages merchants search for",
	"delivery": "agents fill missing attributes from the store's exports and public product pages and return a supplemental data source keyed by product id, then check the next export",
	"launch_constraints": { "passes": true, "notes": "U.S. stores only through Stripe's one-time checkout, stores in excluded categories refused at intake, no personal data, no renewal" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "Stripe for checkout and refunds, object storage for uploads, an agent task for attributes, SendGrid for mail, the Google Ads API for ads" },
		"no_person": { "answer": "yes", "evidence": "the customer adds the supplemental source; no call, visit or license; about 20 owner minutes a month" },
		"partners_api": { "answer": "yes", "evidence": "Stripe and SendGrid are launch connectors; Google Ads has an API with Basic access after brand verification, on an owner-created account" },
		"stack_path": { "answer": "yes", "evidence": "standard stack plus one onboarding packet; about 45 launch owner minutes, under 60" },
		"obligations_priced": { "answer": "yes", "evidence": "the 14-day refund is the only obligation, held back at 100% until the window closes" },
		"compliance_path": { "answer": "yes", "evidence": "service terms state the attributes, the turnaround and the refund, with no promise that Google approves every product" }
	},
	"owner_minutes_per_month": 20,
	"model": { "price_cents": 14900, "unit_cost_cents": 1952, "contribution_cents": 12948, "stack_cents": 2358, "base_cac_cents": 4500, "good_cac_cents": 2500, "bad_cac_cents": 12500 },
	"test": {
		"hypothesis": "Google Ads search ads sell the $149 Merchant Center repair to small Shopify stores at an acquisition cost near $25, not $125.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 8000,
		"pass_at_least": 2,
		"window_days": 90,
		"refund_policy": "a full refund on request within 14 days of payment",
		"false_fail": "17.1%",
		"false_pass": "13.5%"
	}
}
```
