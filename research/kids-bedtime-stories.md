# Personalized bedtime stories for a named child

Screened on 19 December 2026 for build plan R-01. Archived: the product is for children and collects a child's details, and the charter excludes both.

The offer: a parent enters a child's name, age and favorite things, and agents write and illustrate a short picture book starring that child, delivered as a PDF for $24. Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** U.S. parents and grandparents.

**Substitute.** Personalized printed books from established publishers, and free story apps.

**Purchase trigger.** A birthday or a holiday.

**Channel.** Meta and Pinterest ads aimed at parents.

**Delivery.** A PDF by email.

### The "no"

The charter excludes "products for children or that collect children's data" ([launch constraints](../docs/spec/01-charter.md#launch-constraints)). This offer is both: the book is for a child, and the order form collects the child's name, age and interests. The rule exists because children's products carry liability the agents cannot carry, and the Children's Online Privacy Protection Rule, 16 C.F.R. part 312, adds duties when a service collects data about a child. I did not re-read that rule in this session. Only the owner can lift the exclusion, under O-5. No case can allow what the charter excludes, so the compliance line is a "no" too.

## Model

Forecasts. Price $24, contribution about $20.60 after Stripe and 10% refunds. Good acquisition cost $6, bad $20.

## Test

Recorded so the archived forecast is complete. It does not run. Spend at most $80 over 90 days and pass at 8 paid orders. `node spec/research/power.ts 80 8 6 20` prints false fail 4.5%, false pass 5.1%.

```research-memo
{
	"memo": 1,
	"buyer": "U.S. parents and grandparents",
	"substitute": "personalized printed books from established publishers and free story apps",
	"purchase_trigger": "a child's birthday or a holiday",
	"channel": "Meta and Pinterest ads aimed at parents",
	"delivery": "a written and illustrated PDF picture book by email",
	"launch_constraints": { "passes": false, "notes": "the charter excludes products for children and products that collect children's data; this book is for a child and its form collects the child's name, age and interests" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "writing, illustration and delivery are agent tasks" },
		"no_person": { "answer": "yes", "evidence": "no call, visit or license" },
		"partners_api": { "answer": "yes", "evidence": "Stripe and SendGrid are launch connectors" },
		"stack_path": { "answer": "yes", "evidence": "the standard stack" },
		"obligations_priced": { "answer": "yes", "evidence": "the 14-day refund is the only obligation" },
		"compliance_path": { "answer": "no", "evidence": "no playbook or case can allow a category the charter excludes; children's data adds COPPA duties" }
	},
	"owner_minutes_per_month": 20,
	"model": { "price_cents": 2400, "unit_cost_cents": 340, "contribution_cents": 2060, "good_cac_cents": 600, "bad_cac_cents": 2000 },
	"test": {
		"hypothesis": "Ads aimed at parents sell the $24 personalized story at an acquisition cost near $6, not $20.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 8000,
		"pass_at_least": 8,
		"window_days": 90,
		"refund_policy": "a full refund on request within 14 days of payment",
		"false_fail": "4.5%",
		"false_pass": "5.1%"
	}
}
```
