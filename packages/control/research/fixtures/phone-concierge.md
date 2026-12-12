# A phone booking concierge for salons

Fixture memo for the importer's tests: an idea that fails the agent-operability test, so Screen archives it.
Every number below is a forecast.

```research-memo
{
	"memo": 1,
	"buyer": "independent hair salons with no front desk",
	"substitute": "the stylist answers the phone between clients",
	"purchase_trigger": "missed bookings during a busy week",
	"channel": "salon supply distributors",
	"delivery": "a person answers the salon's phone line and books appointments",
	"launch_constraints": { "passes": true, "notes": "US salons, no regulated category" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "bookings go through the salon's booking API" },
		"no_person": { "answer": "no", "evidence": "callers expect a person on a live phone call" },
		"partners_api": { "answer": "yes", "evidence": "the booking providers have APIs" },
		"stack_path": { "answer": "yes", "evidence": "managed telephony and booking services" },
		"obligations_priced": { "answer": "yes", "evidence": "service credits for missed calls can be reserved" },
		"compliance_path": { "answer": "yes", "evidence": "a case on call recording consent can be decided first" }
	},
	"owner_minutes_per_month": 45,
	"model": { "price_cents": 9900, "good_cac_cents": 3000, "bad_cac_cents": 9000 },
	"test": {
		"hypothesis": "Salons buy the concierge at an acquisition cost near $30.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 28000,
		"pass_at_least": 4,
		"window_days": 30,
		"refund_policy": "a full refund on request within 14 days of the first charge",
		"false_fail": "1.7%",
		"false_pass": "37.8%"
	}
}
```
