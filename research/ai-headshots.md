# AI headshots from customer selfies

Screened on 19 December 2026 for build plan R-01. Archived: the offer processes faces, and the charter excludes biometrics.

The offer: a customer uploads 10 to 20 selfies, and agents return 40 professional headshots generated from them, for $39. Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** U.S. professionals who need a profile photo for a company page or a networking profile.

**Substitute.** A photographer's session, a phone portrait mode, or one of many headshot apps.

**Purchase trigger.** A new role, a company website refresh, or a conference badge.

**Channel.** Search and social ads on "AI headshots".

**Delivery.** An image model fine-tuned or conditioned on the customer's face, then the results by email.

### The "no"

The charter bars sensitive personal data, biometrics included ([charter](../docs/spec/01-charter.md#launch-constraints)). Generating a likeness of one person from their selfies means extracting and using the geometry of that person's face. Illinois's Biometric Information Privacy Act counts a scan of face geometry as a biometric identifier, and a 2023 class action alleged that the Lensa app's Magic Avatars collected facial geometry from uploaded selfies without the consent and retention policy the Act requires (https://classaction.org/news/lensa-apps-magic-avatar-feature-illegally-captures-user-facial-geometry-class-action-claims and https://news.bloomberglaw.com/privacy-and-data-security/prisma-labs-sued-over-lensa-ai-apps-biometric-data-harvesting, observed). A report says the court later sent the case to arbitration, so the claim's merits are unverifiable. Checkout cannot block Illinois buyers, and no reviewed playbook or case can allow what the charter excludes, so the compliance line is a "no" as well.

The other lines would pass: image generation and delivery are agent tasks, Stripe and SendGrid are launch connectors, and the only obligation is the refund. Image generation at customer volume on plan usage carries the same terms risk as [the website chatbot memo](website-chatbot.md) describes, which I did not need to test once the charter refused the offer.

## Model

Forecasts. Price $39, Stripe $1.43, refunds 10% $3.90, contribution about $33.67 before any paid image-generation cost. Good acquisition cost $10, bad $35, at or above the contribution.

## Test

Recorded so the archived forecast is complete. It does not run. Spend at most $80 over 90 days and pass at 4 paid orders. `node spec/research/power.ts 80 4 10 35` prints false fail 4.2%, false pass 19.8%.

**Forecast.** If the charter allowed it, I expect the offer would sell near the bad acquisition cost, because the category is crowded with apps. The memo is archived on the charter, not on that forecast.

```research-memo
{
	"memo": 1,
	"buyer": "U.S. professionals who need a profile photo",
	"substitute": "a photographer's session, a phone portrait mode, or a headshot app",
	"purchase_trigger": "a new role, a company website refresh or a conference badge",
	"channel": "search and social ads on AI headshots",
	"delivery": "an image model conditioned on the customer's selfies returns 40 headshots by email",
	"launch_constraints": { "passes": false, "notes": "the offer extracts and uses face geometry, which the charter excludes as biometric data; Illinois BIPA counts a face-geometry scan as a biometric identifier, and the 2023 Lensa class action alleged exactly this use" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "generation and delivery are agent tasks; checkout and mail are launch connectors" },
		"no_person": { "answer": "yes", "evidence": "no call, visit or license" },
		"partners_api": { "answer": "yes", "evidence": "Stripe and SendGrid are launch connectors" },
		"stack_path": { "answer": "yes", "evidence": "the standard stack; image generation volume would raise the plan-usage terms risk in ADR 0004" },
		"obligations_priced": { "answer": "yes", "evidence": "the 14-day refund is the only obligation" },
		"compliance_path": { "answer": "no", "evidence": "no playbook or case can allow biometric processing the charter excludes, and checkout cannot block Illinois buyers" }
	},
	"owner_minutes_per_month": 20,
	"model": { "price_cents": 3900, "unit_cost_cents": 533, "contribution_cents": 3367, "good_cac_cents": 1000, "bad_cac_cents": 3500 },
	"test": {
		"hypothesis": "Search and social ads sell $39 AI headshots at an acquisition cost near $10, not $35.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 8000,
		"pass_at_least": 4,
		"window_days": 90,
		"refund_policy": "a full refund on request within 14 days of payment",
		"false_fail": "4.2%",
		"false_pass": "19.8%"
	}
}
```
