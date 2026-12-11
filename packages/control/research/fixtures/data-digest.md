# A $49 a month data digest

Fixture memo for the importer's tests. The figures are the illustrative ones from
[the research spec's example](../../../../docs/spec/10-research-and-ventures.md#example-a-49-a-month-data-digest).
Every number below is a forecast. Nothing in this memo is an observed result.

```research-memo
{
	"memo": 1,
	"buyer": "owners of small online shops who track competitor prices by hand",
	"substitute": "a weekly spreadsheet the owner fills in from competitor sites",
	"purchase_trigger": "a competitor undercuts the shop on a best-selling item",
	"channel": "a newsletter for small online shop owners",
	"delivery": "an emailed weekly digest built from public listings",
	"launch_constraints": { "passes": true, "notes": "US buyers, public data only, no regulated category" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "the digest is a scheduled task type and one mail connector call" },
		"no_person": { "answer": "yes", "evidence": "no phone, site visit or license; about 20 owner minutes a month" },
		"partners_api": { "answer": "yes", "evidence": "the mail provider has an API and an owner-recoverable account" },
		"stack_path": { "answer": "yes", "evidence": "every bill-of-materials item is a managed service" },
		"obligations_priced": { "answer": "yes", "evidence": "refunds are the only obligation, reserved at 10% of the first month" },
		"compliance_path": { "answer": "yes", "evidence": "the subscription playbook covers a monthly digest" }
	},
	"owner_minutes_per_month": 20,
	"model": { "price_cents": 4900, "unit_cost_cents": 900, "good_cac_cents": 3000, "bad_cac_cents": 9000 },
	"test": {
		"hypothesis": "Shop owners from the newsletter buy the digest at an acquisition cost near $30, not $90.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 28000,
		"pass_at_least": 6,
		"window_days": 30,
		"refund_policy": "a full refund on request within 14 days of the first charge",
		"false_fail": "9.7%",
		"false_pass": "9.6%"
	}
}
```

The test spends the research and pilot envelopes' $280. At a $60 acquisition cost it could not tell a good offer
from a bad one, so the memo proposes the $30 against $90 test.
