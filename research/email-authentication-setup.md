# Email authentication set up and verified for a small business

Screened on 19 December 2026 for build plan R-01. The offer: a small business whose mail lands in spam gives its domain and the services it sends from, and agents return the exact SPF, DKIM and DMARC records to add, then check that they verify. One payment of $129, refunded if the records do not verify within 14 days.

Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate, with its basis. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** The owner or office manager of a U.S. small business that sends mail from its own domain through Google Workspace or Microsoft 365, plus a newsletter or invoicing tool.

**Substitute.** The mail provider's help pages and free checkers, a local IT contractor by the hour, or a DMARC monitoring plan. dmarcian lists a free personal tier and Basic at $19.99 a month billed yearly (https://dmarcian.com/pricing/, observed). Third-party listings put EasyDMARC's paid tiers at $17.99 to $35.99 a month (https://www.g2.com/products/easydmarc/pricing, observed, third party). Neither vendor publishes a one-time setup price.

**Purchase trigger.** Invoices or newsletters start bouncing or landing in junk. Gmail asks every sender for SPF or DKIM, and bulk senders for DMARC too (https://support.google.com/mail/answer/81126, observed). Outlook.com has routed mail from high-volume senders without SPF, DKIM and DMARC to junk since 5 May 2025 (https://techcommunity.microsoft.com/blog/microsoftdefenderforoffice365blog/strengthening-email-ecosystem/4399730, observed). Most domains still lack DMARC. Fortra found no DMARC record on 81.6% of 10 million domains in Q2 2025 (https://www.fortra.com/blog/dmarc-adoption-trends-q2-2025, observed). A Palisade study of 99,300 domains found about two in five without a policy (https://pulse.internetsociety.org/en/blog/what-99300-domains-reveal-about-email-authentication-and-dns-resilience/, observed). How many of those owners notice a problem and search for help is unverifiable.

**Channel.** Microsoft Advertising search ads on problem queries such as "emails going to spam" and "DMARC setup". Its API takes a developer token and OAuth through Microsoft or Google identities (https://learn.microsoft.com/en-us/advertising/guides/get-started?view=bingads-13, observed), so the owner creates the account once and the GM runs the campaign through a connector.

**Delivery.** The customer fills one form: the domain and the services that send its mail. Agents read the domain's public DNS, write the records for each sender, and mail them with steps. DMARC starts at `p=none`, the minimum both Gmail and Outlook.com accept, so nothing the customer adds can block their own mail. After the customer adds the records, agents read DNS again and send a pass report. The customer never shares a login, and agents never touch the customer's DNS.

**Dependencies.** Stripe, SendGrid and the support mailbox from the standard stack, Microsoft Advertising as one new vendor, and a public DNS-over-HTTPS resolver, which needs no account.

### Launch constraints

Passes. U.S. businesses only, through Stripe's one-time checkout with a U.S. billing address. No excluded category. The data is a domain name, public DNS records and a business contact address, none of it sensitive. The offer has no renewal, so `no_subscription_checkout` does not apply.

### Agent-operability test

| Line | Answer | Evidence |
|---|---|---|
| Every recurring operation has a path | yes | checkout and refunds through the Stripe connector, DNS reads as an agent task through the resolver, mail through SendGrid, ads through the Microsoft Advertising API |
| No step needs a person | yes | the customer adds the records in their own DNS; no call, visit or license; about 20 owner minutes a month |
| Partners can be driven by API | yes | Stripe and SendGrid are launch connectors; Microsoft Advertising has an API and an account the owner creates and recovers |
| The stack has a path | yes | the standard stack plus one onboarding packet; launch owner minutes about 30, under the 60 of `provisioning.max_owner_minutes_per_launch` |
| Obligations have a price | yes | the 14-day refund is the only obligation, and treasury holds back 100% of each receipt until the window closes |
| Compliance has a path | yes | the service terms check covers what is delivered, by when and the refund; a case on advertising claims ("no inbox guarantee") is decided before the test |

**Owner minutes.** Forecast: about 30 at launch (the support mailbox, 10, as in `spec/provisioning/example.json`, and the advertising account with the card, 20) and about 20 a month for the weekly batch.

## Model

All figures are forecasts unless marked.

| Item | Per order |
|---|---:|
| Price | $129.00 |
| Stripe, 2.9% + $0.30 (https://stripe.com/pricing, observed) | -$4.04 |
| Refunds, 10% of orders in full | -$12.90 |
| Delivery cash cost: DNS reads, plan-usage inference (O-7) | $0.00 |
| Contribution before acquisition | $112.06 |

The fixed stack is $23.58 at the 3-month horizon, from the fixture prices in `spec/provisioning/example.json`.

**Acquisition cost.** Good $25, bad $115, base $50. Basis: WordStream's 2025 benchmarks put the average Google Ads click at $5.26, a 7.52% conversion rate and $70.11 per lead (https://www.wordstream.com/blog/2025-google-ads-benchmarks, observed). Third-party sites cite about $1.54 a click on Microsoft Advertising, with no primary source found (unverifiable). At $2 a click and 4% of clicks buying, an order costs $50. The bad value is above the $112 contribution, so each order then loses money, and the offer has no repeat purchase.

**Demand.** Bottom up, the test needs 2 buyers from about 40 clicks. Whether Microsoft Advertising holds enough monthly searches for these queries in the U.S. is unverifiable without the account's keyword planner.

**The two assumptions that move the decision.** First, the acquisition cost: at the base $50 the test's chance of reaching 2 orders is 47.5%, under Simulate's 50% bar, and at $25 it is 82.9%. Second, the refund rate: if a quarter of customers cannot add DNS records themselves, refunds reach $32 an order and the contribution falls to about $93.

## Test

The hypothesis: search ads on Microsoft Advertising sell the $129 setup at an acquisition cost near $25, not $115. Spend at most $80 over 90 days, and pass at 2 paid orders. `node spec/research/power.ts 80 2 25 115` prints false fail 17.1%, false pass 15.4%.

**How the spend fits.** The launch cost is $103.58: the $80 test plus the $23.58 stack. It fits the fundable figure at opening, $280, and the $112.20 I infer is left once the company's hosting and email commitments are reserved. That inference, from [treasury](../docs/spec/05-treasury.md) and [venture infrastructure](../docs/spec/18-venture-infrastructure.md#the-internal-gitlab), counts at the 3-month horizon $142.98 of hosting, SendGrid Essentials at $19.95 a month because Twilio retired the free plan (https://www.twilio.com/en-us/changelog/sendgrid-free-plan, observed), 30 days of Email Activity at $5 a month (https://assets1.sendgrid.com/solutions/add-ons/30-days-additional-email-activity-history, observed), a virtual business address at $14.99 a month (https://ipostal1.com/faq, observed) and a $25 notary (third-party reviews, unverifiable). That is $287.80, of which $167.80 exceeds the $120 in `tools` and `unallocated` and comes out of `research` and `pilot`. The test spends about $27 a month through weekly reservations of about $6 that a director can approve. The card is the tight limit: once the company's recurring charges sit on the one $100 card (O-2), about $9 a month is left, so the owner raises the card limit to about $120 or the test runs longer.

**Forecast.** At the base acquisition cost the test passes 47.5% of the time.

```research-memo
{
	"memo": 1,
	"buyer": "owners and office managers of U.S. small businesses that send mail from their own domain",
	"substitute": "the mail provider's help pages and free checkers, an hourly IT contractor, or a DMARC monitoring plan at about $18 to $36 a month",
	"purchase_trigger": "invoices or newsletters bounce or land in junk after Gmail's and Outlook.com's sender authentication rules",
	"channel": "Microsoft Advertising search ads on problem queries such as emails going to spam and DMARC setup",
	"delivery": "agents read the domain's public DNS, write the SPF, DKIM and DMARC records for each sender, mail them with steps, and verify them once the customer adds them",
	"launch_constraints": { "passes": true, "notes": "U.S. businesses only through Stripe's one-time checkout, no excluded category, no sensitive data, no renewal" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "Stripe connector for checkout and refunds, DNS reads as an agent task, SendGrid for mail, the Microsoft Advertising API for ads" },
		"no_person": { "answer": "yes", "evidence": "the customer adds the records; no call, visit or license; about 20 owner minutes a month" },
		"partners_api": { "answer": "yes", "evidence": "Stripe and SendGrid are launch connectors; Microsoft Advertising has an API with a developer token and an owner-created account" },
		"stack_path": { "answer": "yes", "evidence": "standard stack plus one onboarding packet; about 30 launch owner minutes, under 60" },
		"obligations_priced": { "answer": "yes", "evidence": "the 14-day refund is the only obligation, held back at 100% until the window closes" },
		"compliance_path": { "answer": "yes", "evidence": "the service terms check covers delivery and refund; a case on advertising claims is decided before the test" }
	},
	"owner_minutes_per_month": 20,
	"model": { "price_cents": 12900, "unit_cost_cents": 1694, "contribution_cents": 11206, "stack_cents": 2358, "base_cac_cents": 5000, "good_cac_cents": 2500, "bad_cac_cents": 11500 },
	"test": {
		"hypothesis": "Microsoft Advertising search ads sell the $129 email authentication setup at an acquisition cost near $25, not $115.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 8000,
		"pass_at_least": 2,
		"window_days": 90,
		"refund_policy": "a full refund on request within 14 days of payment, and a full refund if the records do not verify within 14 days",
		"false_fail": "17.1%",
		"false_pass": "15.4%"
	}
}
```
