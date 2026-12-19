# An AI support chatbot for small-business websites

Screened on 19 December 2026 for build plan R-01. Archived: the chatbot answers each website visitor with live inference, and the company's only inference is the owner's plan usage, which has no path to serve other people's customers.

The offer: a small business pays a $149 setup fee, and agents build a chatbot from its website and FAQs and embed it on the site to answer visitors' questions. Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** Owners of U.S. small businesses whose staff answer the same visitor questions every day.

**Substitute.** A contact form, a FAQ page, or a chatbot subscription from a help-desk vendor.

**Purchase trigger.** Missed leads after hours, or staff time lost to repeated questions.

**Channel.** Search ads on "chatbot for my website".

**Delivery.** A hosted widget that calls a language model for every visitor message, all day.

### The "no"

The company runs inference only on plan usage through Claude Code and Codex, with no API credits and paid overage at $0 ([O-7](../docs/spec/01-charter.md#owner-decisions), [ADR 0004](../docs/spec/adr/0004-runtime-on-plan-usage.md)). ADR 0004 quotes Anthropic's pages: plan limits "assume ordinary, individual usage", and developers "building products or services that interact with Claude's capabilities" should use API keys. A chatbot that answers a client's visitors is that product, with volume set by strangers. No item in the bill of materials can supply it: plan usage breaks the quoted terms, and an API key is a policy change the owner has not made. So the stack has no path.

The offer also sells a monthly service, and checkout refuses an offer with a renewal (`no_subscription_checkout`, [how the gate runs](../docs/spec/11-legal-compliance.md#how-the-gate-runs)) until the processor connector changes. That alone would block a live test.

## Model

Forecasts. Setup $149 plus a monthly fee. Good acquisition cost $20, bad $100.

## Test

Recorded so the archived forecast is complete. It does not run. Spend at most $80 over 90 days and pass at 2 paid setups. `node spec/research/power.ts 80 2 20 100` prints false fail 9.2%, false pass 19.1%.

```research-memo
{
	"memo": 1,
	"buyer": "owners of U.S. small businesses whose staff answer the same visitor questions daily",
	"substitute": "a contact form, a FAQ page or a help-desk vendor's chatbot subscription",
	"purchase_trigger": "missed after-hours leads or staff time lost to repeated questions",
	"channel": "search ads on queries about a chatbot for a website",
	"delivery": "a hosted widget that calls a language model for every visitor message",
	"launch_constraints": { "passes": true, "notes": "U.S. businesses, no excluded category; the monthly fee needs a subscription checkout the platform does not have yet" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "setup, embedding and support are agent tasks" },
		"no_person": { "answer": "yes", "evidence": "no call, visit or license" },
		"partners_api": { "answer": "yes", "evidence": "Stripe and SendGrid are launch connectors" },
		"stack_path": { "answer": "no", "evidence": "per-visitor inference has no bill-of-materials path: plan usage only (O-7, overage $0, no API credits), and ADR 0004 quotes terms that send products serving others to API keys" },
		"obligations_priced": { "answer": "yes", "evidence": "refunds and uptime credits could be reserved" },
		"compliance_path": { "answer": "yes", "evidence": "the AI disclosure check covers a customer-facing bot" }
	},
	"owner_minutes_per_month": 20,
	"model": { "price_cents": 14900, "good_cac_cents": 2000, "bad_cac_cents": 10000 },
	"test": {
		"hypothesis": "Search ads sell the $149 chatbot setup at an acquisition cost near $20, not $100.",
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
