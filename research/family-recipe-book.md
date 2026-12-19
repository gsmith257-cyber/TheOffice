# A family recipe book designed from handwritten cards

Screened on 19 December 2026 for build plan R-01. The offer: a customer photographs up to 40 handwritten recipe cards, and agents transcribe them and lay them out as a designed, print-ready PDF with the card images beside the typed text, within 7 days. One payment of $59, with the 14-day full refund of O-10. Printing is the customer's, so the offer stays digital.

Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate, with its basis. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** A U.S. adult making a keepsake from a parent's or grandparent's recipe cards.

**Substitute.** Doing it alone: Adobe's guides show how to scan cards into one PDF (https://www.adobe.com/acrobat/hub/online-cookbook-handwritten-recipes.html, observed). Printable templates on Etsy sell for about $7 to $15 and the buyer types each recipe (https://www.etsy.com/listing/4603391529, observed). EverPresent designs custom books from scanned cards, priced by quote (https://everpresent.com/services/custom-photobook-design/cookbooks-and-recipe-books/, observed). Photo-book makers such as Shutterfly sell printed recipe books the buyer designs (https://www.shutterfly.com/make-a-cookbook/, observed). I found no published price for a designed digital book, so the $59 price is a forecast.

**Purchase trigger.** A holiday, a milestone birthday, a wedding or a memorial.

**Channel.** Microsoft Advertising search ads on queries such as "turn handwritten recipes into a book".

**Delivery.** The customer uploads photos and chooses keep-the-wording or tidy-the-steps. Agents transcribe each card, mark any word they cannot read for the customer, and set the book with an open-source layout tool under an allowed license, such as Typst, which its repository licenses under Apache-2.0 (not re-read this session). The customer gets a proof, one round of corrections, and the final PDF.

**Dependencies.** Stripe, SendGrid, object storage and the support mailbox from the standard stack, and Microsoft Advertising.

### Launch constraints

Passes. U.S. buyers only, through Stripe's one-time checkout. No excluded category. Recipe cards and family names are not sensitive personal data under the charter. No renewal.

### Agent-operability test

| Line | Answer | Evidence |
|---|---|---|
| Every recurring operation has a path | yes | Stripe for checkout and refunds, uploads to object storage, transcription and layout as agent tasks, SendGrid for proofs and delivery, the Microsoft Advertising API for ads |
| No step needs a person | yes | corrections come by email; no call, visit or license; about 20 owner minutes a month |
| Partners can be driven by API | yes | Stripe and SendGrid are launch connectors; Microsoft Advertising has an API with an owner-created account |
| The stack has a path | yes | the standard stack plus one onboarding packet; the layout tool's license is in `provisioning.open_source_allowed`; launch owner minutes about 30 |
| Obligations have a price | yes | the 14-day refund is the only obligation, held back at 100% until the window closes |
| Compliance has a path | yes | digital-product terms state the page count, turnaround, one correction round and the refund; the customer warrants they may use the cards |

**Owner minutes.** Forecast: about 30 at launch and about 20 a month.

## Model

All figures are forecasts unless marked.

| Item | Per order |
|---|---:|
| Price | $59.00 |
| Stripe, 2.9% + $0.30 (https://stripe.com/pricing, observed) | -$2.01 |
| Refunds, 10% of orders in full | -$5.90 |
| Delivery cash cost: storage, plan-usage inference (O-7) | $0.00 |
| Contribution before acquisition | $51.09 |

The fixed stack is $23.58 at the 3-month horizon, from `spec/provisioning/example.json`.

**Acquisition cost.** Good $10, bad $50, base $35. Basis: a gift bought from a search ad competes with cheap templates and photo-book makers, so I expect a lower share of clickers to buy than for the business offers, and a $59 price leaves little room. The bad value is the contribution, where an order earns nothing.

**Inference load.** Each order is about 40 transcriptions and one layout task. That is ordinary agent work on plan usage, but 40 cards an order makes this the heaviest per-order load of the four passing ideas. The runner's weekly limits cap volume before cash does.

**The two assumptions that move the decision.** First, the acquisition cost: at the base $35 the test reaches 4 orders 19.8% of the time, far under Simulate's 50% bar. Second, seasonality: a test window that misses November and December may see few gift buyers.

## Test

The hypothesis: Microsoft Advertising search ads sell the $59 recipe book at an acquisition cost near $10, not $50. Spend at most $80 over 90 days, and pass at 4 paid orders. `node spec/research/power.ts 80 4 10 50` prints false fail 4.2%, false pass 7.9%.

**How the spend fits.** The launch cost is $103.58, inside the $280 fundable at opening and the $112.20 left after hosting and the email stack, as [the email authentication memo](email-authentication-setup.md#test) derives. About $27 a month in weekly reservations of about $6. The one $100 card needs a higher limit from the owner, or the test runs longer.

**Forecast.** At the base acquisition cost the test passes 19.8% of the time. The idea passes the screen but ranks last of the four: Simulate would send it back unless a cheaper channel appears.

```research-memo
{
	"memo": 1,
	"buyer": "U.S. adults making a keepsake from a parent's or grandparent's handwritten recipe cards",
	"substitute": "scanning the cards into a PDF alone, a $7 to $15 printable template, a quote-priced design service, or a photo-book maker",
	"purchase_trigger": "a holiday, milestone birthday, wedding or memorial",
	"channel": "Microsoft Advertising search ads on queries about turning handwritten recipes into a book",
	"delivery": "agents transcribe up to 40 card photos and lay them out as a print-ready PDF with a proof and one correction round within 7 days",
	"launch_constraints": { "passes": true, "notes": "U.S. buyers only through Stripe's one-time checkout, no excluded category, no sensitive data, digital only, no renewal" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "Stripe for checkout and refunds, object storage for uploads, transcription and layout as agent tasks, SendGrid, the Microsoft Advertising API" },
		"no_person": { "answer": "yes", "evidence": "corrections by email; no call, visit or license; about 20 owner minutes a month" },
		"partners_api": { "answer": "yes", "evidence": "Stripe and SendGrid are launch connectors; Microsoft Advertising has an API with an owner-created account" },
		"stack_path": { "answer": "yes", "evidence": "standard stack plus one onboarding packet; the layout tool is Apache-2.0, an allowed license; about 30 launch owner minutes" },
		"obligations_priced": { "answer": "yes", "evidence": "the 14-day refund is the only obligation, held back at 100% until the window closes" },
		"compliance_path": { "answer": "yes", "evidence": "digital-product terms state pages, turnaround, corrections and refund; the customer warrants use of the cards" }
	},
	"owner_minutes_per_month": 20,
	"model": { "price_cents": 5900, "unit_cost_cents": 791, "contribution_cents": 5109, "stack_cents": 2358, "base_cac_cents": 3500, "good_cac_cents": 1000, "bad_cac_cents": 5000 },
	"test": {
		"hypothesis": "Microsoft Advertising search ads sell the $59 family recipe book at an acquisition cost near $10, not $50.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 8000,
		"pass_at_least": 4,
		"window_days": 90,
		"refund_policy": "a full refund on request within 14 days of payment",
		"false_fail": "4.2%",
		"false_pass": "7.9%"
	}
}
```
