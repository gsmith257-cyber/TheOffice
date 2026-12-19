# Grant prospect research for small nonprofits

Screened on 19 December 2026 for build plan R-01. Archived: many states treat paid help with a charity's grant seeking as fundraising counsel, which must register before giving any service, and the fees and bonds across those states are beyond the company's cash.

The offer: a small nonprofit describes its programs and location, and agents return a ranked list of 25 private foundations that have funded similar work, built from public Form 990-PF filings, for $149. Each number below carries a label. **Observed** means read on 19 December 2026 in a web search's extract of the cited page, not always in the full page. **Forecast** means my estimate. **Unverifiable** means nobody can check it before a test.

## Screen

**Buyer.** Executive directors of U.S. nonprofits too small to employ a development officer.

**Substitute.** Instrumentl, whose entry plan third-party guides put at about $299 a month billed yearly (https://aitoolsbakery.com/blog/instrumentl-pricing/, observed, third party). Candid's Foundation Directory, listed at $219 a month (https://grantsights.com/blog/candid-foundation-directory-pricing, observed, third party). Free searches on ProPublica's Nonprofit Explorer.

**Purchase trigger.** A funding gap, a new program, or a grant season.

**Channel.** Search ads on "grant research service" and "find grants for my nonprofit".

**Delivery.** Agents match the nonprofit's programs to foundations' past grants and write a ranked list with each funder's giving history and deadlines.

### The "no"

Candid says grants and grant writing count as charitable solicitation in most states (https://candid.org/blogs/6-charitable-solicitation-facts-to-know-before-applying-for-a-grant/, observed). A firm paid to advise a charity on solicitation is fundraising counsel in many of them. California requires fundraising counsel to register before providing any service to a charity, including advising on or preparing solicitation material (https://www.oag.ca.gov/charities/pf/fc, observed). Maryland charges $250 to register (https://sos.maryland.gov/Charity/Pages/Register-Professional-Solicitor.aspx, observed). A law firm counts about 25 states that require registration (https://www.perlmanandperlman.com/advising-nonprofits-fundraising-strategy-may-need-register, observed), and West Virginia asks for a $10,000 bond (https://sos.wv.gov/fundraiser-faqs, observed). A nonprofit-law column says a paid grant writer will "probably" have to register, and that the question is not settled (https://www.nonprofitissues.com/node/1877, observed).

Checkout cannot block buyers by state, and registering in about 25 states before the first sale would cost more than the company's whole $280 of research and pilot money. So no case can allow a U.S.-wide test, and the compliance line is a "no". Counsel could narrow the question, but not before a test.

A second problem would follow. ProPublica licenses its API under Creative Commons Attribution-NonCommercial-NoDerivs and notes fees for commercial users (https://www.propublica.org/datastore/api/nonprofit-explorer-api, observed), so the data would have to come from the IRS's own filings instead.

## Model

Forecasts. Price $149, contribution about $129.48 after Stripe and 10% refunds. Good acquisition cost $25, bad $125.

## Test

Recorded so the archived forecast is complete. It does not run. Spend at most $80 over 90 days and pass at 2 paid orders. `node spec/research/power.ts 80 2 25 125` prints false fail 17.1%, false pass 13.5%.

**Forecast.** The demand case looked strong, with substitutes at $219 to $299 a month. If counsel later finds that a prospect list is not fundraising counsel, this idea deserves a new memo.

```research-memo
{
	"memo": 1,
	"buyer": "executive directors of U.S. nonprofits too small to employ a development officer",
	"substitute": "Instrumentl at about $299 a month, Candid's Foundation Directory at about $219 a month, or free searches on Nonprofit Explorer",
	"purchase_trigger": "a funding gap, a new program or a grant season",
	"channel": "search ads on grant research queries",
	"delivery": "agents rank 25 foundations from public Form 990-PF grants and write each funder's giving history and deadlines",
	"launch_constraints": { "passes": true, "notes": "U.S. nonprofits, no excluded category on its face; the registration duty is a compliance question, below" },
	"operability": {
		"recurring_operations": { "answer": "yes", "evidence": "990 data reads and report writing are agent tasks" },
		"no_person": { "answer": "yes", "evidence": "no call, visit or license beyond the registration below" },
		"partners_api": { "answer": "yes", "evidence": "IRS filings are public; ProPublica's API is non-commercial, so the IRS data would be the source" },
		"stack_path": { "answer": "yes", "evidence": "the standard stack and one advertising account" },
		"obligations_priced": { "answer": "yes", "evidence": "the 14-day refund is the only obligation" },
		"compliance_path": { "answer": "no", "evidence": "about 25 states require fundraising counsel to register before any service, with fees such as Maryland's $250 and bonds such as West Virginia's $10,000, and checkout cannot block buyers by state" }
	},
	"owner_minutes_per_month": 20,
	"model": { "price_cents": 14900, "unit_cost_cents": 1952, "contribution_cents": 12948, "good_cac_cents": 2500, "bad_cac_cents": 12500 },
	"test": {
		"hypothesis": "Search ads sell the $149 grant prospect report at an acquisition cost near $25, not $125.",
		"metric": "paid_acquisition",
		"spend_ceiling_cents": 8000,
		"pass_at_least": 2,
		"window_days": 90,
		"refund_policy": "a full refund on request within 14 days of payment",
		"false_fail": "17.1%",
		"false_pass": "13.5%"
	}
}
```
