# Research pipeline and venture operations

Research is the investment pipeline. Its job is accurate recommendations and cheap retirement of weak ideas. It is graded on forecast accuracy, including for ideas it recommended against, once evidence arrives.

## Pipeline stages

| Stage | Work and evidence | Decision |
|---|---|---|
| Source | Scan lawful public sources, marketplaces, search demand, reviews, competitor pricing, support complaints and past internal experiments. Group duplicates by buyer and problem. | Fund a market screen |
| Screen | Name the paying buyer, the substitute they use now, the purchase trigger, a reachable channel, the delivery method and the dependencies. Check the launch constraints in the [charter](01-charter.md), data rights and platform terms. Run the agent-operability test below. Estimate owner touches per month. | Rank for a test, or archive with reasons. Archive an idea that fails the agent-operability test, or that needs more than one hour of owner time a month unless the CEO argues for it. |
| Model | Estimate reachable demand bottom-up. Model price, acquisition cost, fulfillment, refunds, payment fees, inference, support, fixed costs, cash timing and the downside. Vary the two assumptions most likely to change the decision. | Choose the cheapest test that could disprove the thesis |
| Test | Register the experiment, below. Run interviews, a truthful landing page, a paid pilot or limited live delivery. | The independent reviewer checks raw results and their uncertainty |
| Pitch | Compare with expanding the best current venture and with holding cash. Include conflicting findings, confidence, the maximum loss, the first tranche, the next milestone, the wind-down cost and the operator playbook. | The CEO signs fund, defer, retest or decline |
| Incubate | Provision the business id, the GM, the isolated workspace, the ledger dimension, the mailbox, the tranche ceiling and the recovery inventory. Ship one sellable offer. Test checkout, fulfillment, support and refund. A physical-goods venture first needs its readiness plan approved, below. | Release only the pilot tranche |
| Scale | Show repeatable acquisition, delivery, positive contribution and enough cash through the collection cycle | Release another tranche, raise limits, or keep the venture at its size |

Every memo separates forecast figures, observed results and claims nobody can verify. Independent customer behavior and reconciled paid receipts outweigh several articles that trace to one source.

## The agent-operability test

Any business model can enter the pipeline. A venture qualifies only when the agents can run it themselves. The Screen stage records a yes or no, with evidence, for each line:

| Test | Passes when |
|---|---|
| Every recurring operation has a path | Each one is a provider API call through a connector, or a task type an agent can run. |
| No step needs a person | Nothing needs someone on site, on a phone call, or holding a license. Owner touches stay under one hour a month. |
| Partners can be driven by API | Each fulfillment or delivery partner has an API, an account the owner creates and can recover, and terms that allow automated access. |
| Obligations have a price | Inventory, shipping, returns, warranties and service-level credits can each be reserved as a treasury obligation. |
| Compliance has a path | A reviewed playbook covers the offer, or a case can be opened and decided before the test starts. |

An idea with any "no" is archived with the reason. The memo template in `research/` carries these lines.

## Physical goods

A venture that sells physical goods must run itself as fully as any other, so it plans everything the goods need before it incubates. Its readiness plan covers:

- suppliers and the fulfillment partner, each with an API and an owner-recoverable account
- inventory, storage and the reorder rule, priced as treasury obligations
- shipping times the partner can meet, returns and packaging
- product safety, and the insurance the product needs
- sales tax registration and collection in each state where the venture must collect
- cash timing from the supplier's payment to the customer's

Compliance reviews the plan with counsel, and the Controller reviews it with the accountant, both named under O-6. Incubation is refused until both reviews are recorded. That is gate G-59. Inventory purchases go through treasury like any other spend.

## Registering an experiment

`control` rejects an experiment that lacks any of these fields:

- the hypothesis, in one sentence
- the metric and its denominator, such as acquisition cost per paid order, measured as spend over paid orders
- a "good" value and a "bad" value of the metric, both from the model stage
- the pass rule, such as "at least 6 paid orders"
- the spend ceiling, the time window and the refund policy
- the false-fail rate (a good offer fails the test) and the false-pass rate (a bad offer passes it), computed with `node spec/research/power.ts`

The launch rule: registration fails when either rate is above 20%. A test that cannot tell good from bad at its spend ceiling is not worth its spend. Change the ceiling, the threshold, the channel or the offer first.

The research envelope and the pilot envelope pay for tests. The experiment's loss cap is a ceiling in [treasury](05-treasury.md), so a new cash event never resets it.

## Example: a $49 a month data digest

This example corrects the source plan's version. The figures are illustrative.

- Price $49 a month. Delivery, payments, expected refunds, support and inference cost $9 a subscriber-month, so each subscriber contributes $40 a month before acquisition and fixed costs.
- At opening, research plus pilot hold $280. At a $60 acquisition cost that buys about 4.7 sales, so "five independent sales" is not reliably affordable.

`node spec/research/power.ts --example` prints:

| Spend | Pass if at least | Good CAC | Bad CAC | False fail | False pass |
|---:|---:|---:|---:|---:|---:|
| $280 | 5 sales | $60 | $90 | 50.1% | 20.4% |
| $280 | 6 sales | $30 | $90 | 9.7% | 9.6% |
| $280 | 4 sales | $30 | $90 | 1.7% | 37.8% |
| $480 | 6 sales | $60 | $120 | 19.1% | 21.5% |

A $280 test can tell a $30 acquisition cost from a $90 one. It cannot tell $60 from $90. The first pilot should therefore be an offer whose plausible acquisition cost is far below its break-even cost. One example is a channel the GM can reach without paid ads. The alternative is waiting for a larger research envelope.

The scale decision needs more than first sales. It needs a second independent cohort, and enough renewals to measure payback. At a $60 acquisition cost, payback is 1.5 paid months. At $90 it is 2.25. If subscribers leave after month one, the GM changes the offer or ends the pilot.

## Sufficiently sampled windows

Automatic venture triggers compare a window of results with its target. At launch volume, a calendar month holds too few orders to judge. A two-month rule on 5 to 10 sales a month flags a healthy venture about half the time within a year.

- A window is sufficiently sampled when it holds at least 30 orders. A window extends past 30 days until it reaches 30 orders, up to 90 days.
- A window that reaches 90 days with fewer than 30 orders goes to the GM's review as "low volume". It never triggers `watch` on contribution alone.
- The `watch` trigger needs two consecutive sufficiently sampled windows below target. A refund-rate trigger needs at least 10 orders in the window. An operational miss, such as an undelivered order, triggers `watch` at once.
- A stale or missing payment feed is a data incident, not a drop in sales. The GM checks freshness before any trigger is evaluated.

## Limits on work in progress

The work-in-progress limits in the [operating loop](14-operating-loop.md#scheduling-and-usage) apply to the pipeline: 10 ideas in Screen, 5 in Model, 3 experiments in Test and 1 live pilot at launch. A new idea enters a full stage only when another leaves it.

Until the `runner` exists, the owner runs this pipeline in sessions the owner starts, and each memo goes in `research/`. See the [operating loop](14-operating-loop.md#research-starts-before-the-platform).

## Capital review

The CEO runs the capital review weekly. It starts with the treasury review event, so the reserve and the limit basis are current. See [treasury](05-treasury.md).

For each proposed tranche, the memo shows:

- incremental operating cash over the same forecast window, in low, base and high cases, with the probability assumptions
- the maximum cash at risk and the time to the next evidence
- for early research, the cost of the test against the larger commitment its result could prevent

The CEO ranks options by expected incremental cash per dollar committed, then applies the downside, liquidity and concentration limits. Holding cash is always an option in the ranking. A funding decision above the materiality threshold gets an independent challenge first.

The Controller archives every forecast when it is made. Research cannot revise its track record after the fact.

## Additional owner capital

The CEO may propose more owner cash when all of these hold:

- five unrelated paying customers
- cumulative contribution after direct costs above zero over at least 60 days and at least 30 orders
- reconciled receipts, and no unresolved material finance or compliance issue
- a concrete use for the next tranche, with its stop condition

The 60-day, 30-order test replaces the source plan's "two consecutive 30-day periods". Under the delivery reviewer's assumed cost model, two 30-day periods let a venture losing $40 a month pass within six months about one time in five. The 60-day, 30-order values are launch defaults chosen without a simulation. At launch volume, 30 orders may take several months, renewals included. Revisit the values before the first capital request.

## Intervention and shutdown

The venture lifecycle, with every trigger and decider, is in the [domain model](03-domain-model.md). Two rules apply across it.

- A shutdown has two completion points. `commercially_closed` stops sales and acquisition. `financially_closed` follows final payouts, dispute windows, open claims, taxes and retention duties. Formal dissolution of an incorporated entity is a separate owner action.
- Every material result records the original prediction, the actual outcome, the likely cause, competing explanations and where the lesson might transfer. A second reviewer checks it before it becomes a published lesson in [brain](09-memory.md).
