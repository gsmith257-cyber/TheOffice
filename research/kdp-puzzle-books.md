# Puzzle and activity books on Amazon KDP

Screened on 19 December 2026 for build plan R-01. Archived: Kindle Direct Publishing has no API to publish a book or read its sales, so no agent can run it.

The offer: agents design large-print word-search and crossword books for adults and publish them as paperbacks through Amazon KDP, which prints each copy on order and pays a royalty. Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** U.S. adults who buy puzzle books on Amazon for themselves or as gifts.

**Substitute.** The thousands of puzzle books already on Amazon, newsstand puzzle magazines and free puzzle apps.

**Purchase trigger.** Browsing Amazon for a gift or a travel book.

**Channel.** Amazon Ads sponsored products, paid per click.

**Delivery.** Amazon prints, ships and collects. The company is not the merchant and receives a royalty.

### The "no"

Every recurring operation, uploading a book, changing its price, and reading royalties, runs through KDP's Bookshelf web pages. KDP's help describes these as steps in the Bookshelf, such as choosing "Edit eBook content" and "Upload eBook manuscript" (https://kdp.amazon.com/help/topic/G200641240, observed). I found no public KDP publishing API, and a third-party automation guide says Amazon provides none (https://theopsdesk.pages.dev/blog/kdp-publishing-automation-manuscript-to-listing.html, observed, third party). The [agent-operability test](../docs/spec/10-research-and-ventures.md#the-agent-operability-test) needs an API for each partner, with terms that allow automated access. Driving the owner's KDP account through a browser would put the owner's account at risk on terms nobody has confirmed allow it.

The launch constraints would also need work. Amazon is the merchant and sells in many countries, so checkout's U.S.-only rule depends on KDP's territory settings, which I did not read.

## Model

Forecasts, not sourced. A $9.99 paperback might pay about $3.69 in royalty after printing. Good acquisition cost $2, bad $5.

## Test

Recorded so the archived forecast is complete. It does not run. Spend at most $80 over 90 days and pass at 25 paid orders. `node spec/research/power.ts 80 25 2 5` prints false fail 0.4%, false pass 2.2%.

```research-memo
{
	"memo": 1,
	"buyer": "U.S. adults who buy puzzle books on Amazon for themselves or as gifts",
	"substitute": "existing puzzle books on Amazon, puzzle magazines and free puzzle apps",
	"purchase_trigger": "browsing Amazon for a gift or a travel book",
	"channel": "Amazon Ads sponsored products",
	"delivery": "Amazon KDP prints and ships each paperback on order and pays a royalty",
	"launch_constraints": { "passes": true, "notes": "no excluded category for adult puzzle books; the U.S.-only rule would rest on KDP's territory settings, which were not read" },
	"operability": {
		"recurring_operations": { "answer": "no", "evidence": "uploads, price changes and royalty reports run through KDP's Bookshelf web pages, not a connector" },
		"no_person": { "answer": "yes", "evidence": "no call, visit or license" },
		"partners_api": { "answer": "no", "evidence": "KDP has no public publishing API; its help describes manual Bookshelf uploads, and a third-party guide confirms no upload API" },
		"stack_path": { "answer": "yes", "evidence": "design tools and the KDP account would be owner-created" },
		"obligations_priced": { "answer": "yes", "evidence": "Amazon handles returns and printing; no inventory" },
		"compliance_path": { "answer": "yes", "evidence": "puzzle content needs only originality checks" }
	},
	"owner_minutes_per_month": 30,
	"model": { "price_cents": 999, "royalty_cents": 369, "good_cac_cents": 200, "bad_cac_cents": 500 },
	"test": {
		"hypothesis": "Amazon Ads sell a $9.99 puzzle book at an acquisition cost near $2, not $5.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 8000,
		"pass_at_least": 25,
		"window_days": 90,
		"refund_policy": "Amazon's own return policy for printed books",
		"false_fail": "0.4%",
		"false_pass": "2.2%"
	}
}
```
