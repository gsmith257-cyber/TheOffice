# Printable planners and templates on Etsy

Screened on 19 December 2026 for build plan R-01. Archived: Etsy is its own payment processor and sells to buyers worldwide, so the offer breaks two launch constraints.

The offer: agents design printable planners, budget sheets and wedding templates and sell them as instant downloads in an Etsy shop for about $12. Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** Etsy shoppers who want a printable planner or template.

**Substitute.** Free templates from Canva and office suites, and the many similar Etsy listings, such as fillable recipe templates at $7 to $15 (https://www.etsy.com/listing/4603391529, observed).

**Purchase trigger.** A new year, a wedding, a budget goal.

**Channel.** Etsy Ads and Etsy search.

**Delivery.** Etsy delivers the file on payment.

### The "no"

The company's merchant processor is Stripe, or Shopify's checkout when Shopify is the storefront ([O-3](../docs/spec/01-charter.md#owner-decisions)). Etsy requires every eligible seller to offer Etsy Payments, which takes payment for the shop (https://www.etsy.com/legal/etsy-payments/, observed), so the processor would be Etsy, outside O-3. Customers must be in the United States, with checkout blocking other billing countries ([charter](../docs/spec/01-charter.md#launch-constraints)). Etsy Payments takes payment "in Etsy shops worldwide", and Etsy adds VAT to digital downloads bought from certain countries (https://help.etsy.com/hc/en-gb/articles/115015587567-How-VAT-Works-on-Digital-Items, observed), so the shop sells abroad. I found no Etsy setting that limits a digital listing to U.S. buyers. Either point archives the idea until the owner signs a policy change.

The operability lines would mostly pass. Etsy runs a public API for listings and orders, which I did not re-read in this session.

## Model

Forecasts. Price $12. Etsy's fees (https://etsy.com/legal/fees, not read in detail) leave about $10. Good acquisition cost $3, bad $10.

## Test

Recorded so the archived forecast is complete. It does not run. Spend at most $80 over 90 days and pass at 15 paid orders. `node spec/research/power.ts 80 15 3 10` prints false fail 0.5%, false pass 1.7%.

```research-memo
{
	"memo": 1,
	"buyer": "Etsy shoppers who want a printable planner or template",
	"substitute": "free Canva and office-suite templates and similar Etsy listings at $7 to $15",
	"purchase_trigger": "a new year, a wedding or a budget goal",
	"channel": "Etsy Ads and Etsy search",
	"delivery": "Etsy delivers the download on payment",
	"launch_constraints": { "passes": false, "notes": "Etsy requires Etsy Payments, a processor outside O-3's Stripe or Shopify, and its shops sell digital downloads to buyers worldwide, so checkout cannot hold to U.S. billing countries" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "listing and order work would run through Etsy's public API, not re-read this session" },
		"no_person": { "answer": "yes", "evidence": "no call, visit or license" },
		"partners_api": { "answer": "yes", "evidence": "Etsy runs a public API for shops, on an owner-created account" },
		"stack_path": { "answer": "yes", "evidence": "the shop is a new vendor through an onboarding packet" },
		"obligations_priced": { "answer": "yes", "evidence": "refunds are the only obligation" },
		"compliance_path": { "answer": "yes", "evidence": "template content needs originality checks and Etsy's disclosure rules" }
	},
	"owner_minutes_per_month": 20,
	"model": { "price_cents": 1200, "unit_cost_cents": 200, "good_cac_cents": 300, "bad_cac_cents": 1000 },
	"test": {
		"hypothesis": "Etsy Ads sell a $12 printable at an acquisition cost near $3, not $10.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 8000,
		"pass_at_least": 15,
		"window_days": 90,
		"refund_policy": "a full refund on request within 14 days of purchase",
		"false_fail": "0.5%",
		"false_pass": "1.7%"
	}
}
```
