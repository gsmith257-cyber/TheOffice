# Trade-area report for a new storefront

Screened on 19 December 2026 for build plan R-01. The offer: someone choosing between up to three addresses for a new shop, salon, café or gym gets a written comparison of each address's trade area from public Census data within two business days. One payment of $99, with the 14-day full refund of O-10.

Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate, with its basis. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** A U.S. founder about to sign a lease for a first or second storefront.

**Substitute.** The Census Bureau's free Census Business Builder, which maps ACS demographics and County Business Patterns by ZIP code and tract and prints a report (https://www.census.gov/topics/business-economy/small-business/about/powerful-data.html, observed). Esri sells single reports, which an Esri blog priced at $50 a report, with Business Analyst subscriptions from $1,100 a year (https://www.esri.com/arcgis-blog/?p=1478282, observed, may be dated). A broker's or landlord's own report. The free tool is the strong substitute: the offer sells the comparison and the plain reading of it, not the data.

**Purchase trigger.** A lease decision with a deadline. The Census Bureau counted about 430,000 business applications a month through 2024, seasonally adjusted (https://www.census.gov/newsroom/press-releases/2024/business-formation-statistics-dec11.html, observed). The share that will rent a storefront is unverifiable.

**Channel.** Microsoft Advertising search ads on queries such as "demographics for a business location". The account is the same owner-created account other ideas would use.

**Delivery.** The customer enters up to three addresses and the business type. Agents pull ACS 5-year tables for the census tracts around each address and ZIP Code Business Patterns counts for the business type through the Census API, then write a PDF that compares population, income, age and similar businesses for each address, with margins of error. The Census API's terms ask for a notice that the product is not endorsed by the Bureau (https://census.gov/data/developers/terms-of-service.html, observed), and the report carries it.

**Dependencies.** Stripe, SendGrid and the support mailbox from the standard stack, a free Census API key the owner requests, and Microsoft Advertising.

### Launch constraints

Passes. U.S. addresses and buyers only, through Stripe's one-time checkout. No excluded category: a report on a location is not legal, financial or real-estate advice, and the terms say so. The data is aggregate public statistics and business addresses, with no personal data about any individual. No renewal.

### Agent-operability test

| Line | Answer | Evidence |
|---|---|---|
| Every recurring operation has a path | yes | Stripe for checkout and refunds, the Census API through a data connector, the report as an agent task, SendGrid for delivery, the Microsoft Advertising API for ads |
| No step needs a person | yes | no site visit, call or license; about 15 owner minutes a month |
| Partners can be driven by API | yes | the Census API is public with a key and published terms; Stripe and SendGrid are launch connectors; Microsoft Advertising has an API |
| The stack has a path | yes | the standard stack, one data connector and one onboarding packet; launch owner minutes about 35, under 60 |
| Obligations have a price | yes | the 14-day refund is the only obligation, held back at 100% until the window closes |
| Compliance has a path | yes | service terms state the report's contents, sources, turnaround and refund; the Census notice is a fixed line; a case on the "not advice" wording is decided before the test |

**Owner minutes.** Forecast: about 35 at launch (the support mailbox, 10; the advertising account, 20; the Census key, 5) and about 15 a month.

## Model

All figures are forecasts unless marked.

| Item | Per order |
|---|---:|
| Price | $99.00 |
| Stripe, 2.9% + $0.30 (https://stripe.com/pricing, observed) | -$3.17 |
| Refunds, 10% of orders in full | -$9.90 |
| Delivery cash cost: Census API, plan-usage inference (O-7) | $0.00 |
| Contribution before acquisition | $85.93 |

The fixed stack is $23.58 at the 3-month horizon, from `spec/provisioning/example.json`.

**Acquisition cost.** Good $20, bad $100, base $60. Basis: WordStream's 2025 benchmarks, $5.26 a click and $70.11 a lead on Google Ads (https://www.wordstream.com/blog/2025-google-ads-benchmarks, observed), with Microsoft Advertising's clicks cheaper by an unverified margin. I set the base above the other two B2B ideas because a free government tool answers the same search. The bad value is above the $86 contribution, so each order loses money.

**The two assumptions that move the decision.** First, the acquisition cost: at the base $60 the test reaches 2 orders 38.5% of the time, under Simulate's 50% bar. Second, the substitute: if searchers find Census Business Builder first, few pay at any click price.

## Test

The hypothesis: Microsoft Advertising search ads sell the $99 report at an acquisition cost near $20, not $100. Spend at most $80 over 90 days, and pass at 2 paid orders. `node spec/research/power.ts 80 2 20 100` prints false fail 9.2%, false pass 19.1%.

**How the spend fits.** The launch cost is $103.58, inside the $280 fundable at opening and the $112.20 left after hosting and the email stack, as [the email authentication memo](email-authentication-setup.md#test) derives. About $27 a month in weekly reservations of about $6, which a director approves. As with the other ideas, the one $100 card needs a higher limit from the owner, or the test runs longer.

**Forecast.** At the base acquisition cost the test passes 38.5% of the time. I rank this idea third of the four that pass the screen.

```research-memo
{
	"memo": 1,
	"buyer": "U.S. founders choosing between up to three addresses for a new storefront business",
	"substitute": "the free Census Business Builder, a $50 Esri report, or a broker's or landlord's report",
	"purchase_trigger": "a lease decision with a deadline",
	"channel": "Microsoft Advertising search ads on queries about demographics for a business location",
	"delivery": "agents pull ACS tables and ZIP Code Business Patterns through the Census API and write a PDF comparing each address's trade area within two business days",
	"launch_constraints": { "passes": true, "notes": "U.S. buyers and addresses only through Stripe's one-time checkout, aggregate public data, no excluded category, no renewal" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "Stripe for checkout and refunds, the Census API through a data connector, the report as an agent task, SendGrid, the Microsoft Advertising API" },
		"no_person": { "answer": "yes", "evidence": "no visit, call or license; about 15 owner minutes a month" },
		"partners_api": { "answer": "yes", "evidence": "the Census API is public with a key and published terms; Stripe and SendGrid are launch connectors; Microsoft Advertising has an API" },
		"stack_path": { "answer": "yes", "evidence": "standard stack, one data connector and one onboarding packet; about 35 launch owner minutes, under 60" },
		"obligations_priced": { "answer": "yes", "evidence": "the 14-day refund is the only obligation, held back at 100% until the window closes" },
		"compliance_path": { "answer": "yes", "evidence": "service terms and the Census non-endorsement notice; a case on the not-advice wording is decided before the test" }
	},
	"owner_minutes_per_month": 15,
	"model": { "price_cents": 9900, "unit_cost_cents": 1307, "contribution_cents": 8593, "stack_cents": 2358, "base_cac_cents": 6000, "good_cac_cents": 2000, "bad_cac_cents": 10000 },
	"test": {
		"hypothesis": "Microsoft Advertising search ads sell the $99 trade-area report at an acquisition cost near $20, not $100.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 8000,
		"pass_at_least": 2,
		"window_days": 90,
		"refund_policy": "a full refund on request within 14 days of payment",
		"false_fail": "9.2%",
		"false_pass": "19.1%"
	}
}
```
