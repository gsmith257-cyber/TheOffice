# Done-for-you B2B cold email campaigns

Screened on 19 December 2026 for build plan R-01. Archived: the company's only email sender forbids mail to people who have not opted in, which is the whole service.

The offer: a small B2B firm pays $199 for a one-month campaign in which agents find prospects, write personalized emails and send them from the client's domain. Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** Owners of U.S. B2B service firms that want more sales meetings.

**Substitute.** Outbound agencies, sales-engagement software, or the owner's own outreach.

**Purchase trigger.** An empty sales pipeline.

**Channel.** Search and LinkedIn ads.

**Delivery.** Prospect lists, written sequences, and sends.

### The "no"

New messages go out through SendGrid ([O-17](../docs/spec/01-charter.md#owner-decisions), [connectors](../docs/spec/08-connectors.md#microsoft-365-mail)). SendGrid's support pages prohibit "using purchased or rented email lists, or lists of recipients that have not affirmatively consented", and require the sender to have obtained the consent itself, not "a purchased list, a third party lead generator, or an affiliate" (https://support.sendgrid.com/hc/en-us/articles/4404316003483-Email-Prohibited-Content-Types-and-Uses and https://support.sendgrid.com/hc/en-us/articles/4404315959835-Email-Opt-in-and-Opt-out-Requirements, observed). Twilio's email policy says consent must be given "by each recipient to each sender" (https://www.twilio.com/en-us/legal/service-country-specific-terms/email, observed). Cold prospecting has no such consent, so the partner's terms forbid the delivery, and the partner line is a "no". A second sender would need a new owner decision, and the same consent rules are common across senders.

## Model

Forecasts. Price $199 a campaign. Good acquisition cost $25, bad $150.

## Test

Recorded so the archived forecast is complete. It does not run. Spend at most $80 over 90 days and pass at 2 paid campaigns. `node spec/research/power.ts 80 2 25 150` prints false fail 17.1%, false pass 10.0%.

```research-memo
{
	"memo": 1,
	"buyer": "owners of U.S. B2B service firms that want more sales meetings",
	"substitute": "outbound agencies, sales-engagement software or the owner's own outreach",
	"purchase_trigger": "an empty sales pipeline",
	"channel": "search and LinkedIn ads",
	"delivery": "agents build prospect lists, write sequences and send them from the client's domain",
	"launch_constraints": { "passes": true, "notes": "U.S. businesses, no excluded category; CAN-SPAM allows commercial email with an address and opt-out" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "list building, writing and sends could be agent tasks" },
		"no_person": { "answer": "yes", "evidence": "no call, visit or license" },
		"partners_api": { "answer": "no", "evidence": "SendGrid, the company's sender under O-17, prohibits purchased lists and recipients who have not affirmatively consented to that sender, so its terms forbid the service" },
		"stack_path": { "answer": "yes", "evidence": "the standard stack" },
		"obligations_priced": { "answer": "yes", "evidence": "refunds are the only obligation" },
		"compliance_path": { "answer": "yes", "evidence": "the commercial email check covers address and opt-out" }
	},
	"owner_minutes_per_month": 20,
	"model": { "price_cents": 19900, "good_cac_cents": 2500, "bad_cac_cents": 15000 },
	"test": {
		"hypothesis": "Search and LinkedIn ads sell the $199 campaign at an acquisition cost near $25, not $150.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 8000,
		"pass_at_least": 2,
		"window_days": 90,
		"refund_policy": "a full refund on request within 14 days of payment",
		"false_fail": "17.1%",
		"false_pass": "10.0%"
	}
}
```
