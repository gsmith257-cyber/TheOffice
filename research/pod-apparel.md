# Print-on-demand apparel through Printful

Screened on 19 December 2026 for build plan R-01. Archived: a physical offer needs counsel's product-safety review and the accountant's sales-tax set-up before its first listing, and O-6 has named neither person, so no case can be decided before a test.

The offer: agents design niche-hobby T-shirts, list them on a Shopify store, and Printful prints and ships each order. Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** U.S. hobbyists who buy shirts about their hobby.

**Substitute.** Thousands of print-on-demand shops on Etsy, Amazon and Redbubble.

**Purchase trigger.** A gift occasion or an event in the hobby.

**Channel.** Meta or Pinterest ads.

**Delivery.** Printful prints and ships through its API.

### The "no"

The [launch gate](../docs/spec/11-legal-compliance.md#launch-gate) holds a physical offer's checkout until its product-safety check passes "a compliance case with counsel's review before the first listing" and its sales-tax check shows "the Controller and the accountant have set up registration and collection". [G-59](../docs/spec/10-research-and-ventures.md#physical-goods) refuses incubation until both readiness reviews are recorded. Owner decision [O-6](../docs/spec/01-charter.md#owner-decisions) says counsel and the accountant "must be named ... before any physical-goods venture incubates", and both are still open. So no case can be decided before the test starts, and the compliance line is a "no" today. It turns to "yes" once O-6 names both people and they review a readiness plan.

The economics would be thin as well. Printful's own guide says most print-on-demand sellers make a 20% to 40% margin (https://www.printful.com/blog/what-is-a-good-profit-margin-for-print-on-demand, observed). Third-party breakdowns put a Bella + Canvas 3001 at $10.50 to $13.50 before shipping (https://podvector.ai/articles/printful/costs-and-charges/printful-bella-canvas-3001-price-shipping-full-breakdown-for-pod-sellers, observed, third party).

## Model

Forecasts. Price $29, base cost $13.50, Stripe $1.14, refunds and misprints $2.90, contribution about $11.46. Good acquisition cost $3, bad $10.

## Test

Recorded so the archived forecast is complete. It does not run. Spend at most $80 over 90 days and pass at 15 paid orders. `node spec/research/power.ts 80 15 3 10` prints false fail 0.5%, false pass 1.7%.

**Forecast.** Even with O-6 settled, I expect paid social to cost well above $10 an order for a $29 shirt, so the test would fail.

```research-memo
{
	"memo": 1,
	"buyer": "U.S. hobbyists who buy shirts about their hobby",
	"substitute": "print-on-demand shops on Etsy, Amazon and Redbubble",
	"purchase_trigger": "a gift occasion or an event in the hobby",
	"channel": "Meta or Pinterest ads",
	"delivery": "Printful prints and ships each order through its API from a Shopify store",
	"launch_constraints": { "passes": true, "notes": "physical goods are permitted, U.S. shipping only, no excluded category" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "orders, fulfillment and tracking through Printful's and Shopify's APIs" },
		"no_person": { "answer": "yes", "evidence": "Printful prints and ships; no call, visit or license" },
		"partners_api": { "answer": "yes", "evidence": "Printful and Shopify have APIs and owner-created accounts" },
		"stack_path": { "answer": "yes", "evidence": "Shopify and Printful through onboarding packets" },
		"obligations_priced": { "answer": "yes", "evidence": "misprints, returns and shipping delays can be reserved as obligations" },
		"compliance_path": { "answer": "no", "evidence": "the product-safety and sales-tax checks need counsel and the accountant before the first listing, and O-6 has named neither, so no case can be decided before a test (G-59)" }
	},
	"owner_minutes_per_month": 30,
	"model": { "price_cents": 2900, "unit_cost_cents": 1754, "contribution_cents": 1146, "good_cac_cents": 300, "bad_cac_cents": 1000 },
	"test": {
		"hypothesis": "Paid social sells a $29 hobby shirt at an acquisition cost near $3, not $10.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 8000,
		"pass_at_least": 15,
		"window_days": 90,
		"refund_policy": "a full refund for a misprint or damage, and returns within 14 days of delivery",
		"false_fail": "0.5%",
		"false_pass": "1.7%"
	}
}
```
