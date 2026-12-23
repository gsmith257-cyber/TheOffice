# Research pipeline and venture operations

Research is the investment pipeline. Its job is accurate recommendations and cheap retirement of weak ideas. It is graded on forecast accuracy, including for ideas it recommended against, once evidence arrives.

## Pipeline stages

| Stage | Work and evidence | Decision |
|---|---|---|
| Source | Scan lawful public sources, marketplaces, search demand, reviews, competitor pricing, support complaints and past internal experiments. Group duplicates by buyer and problem. | Fund a market screen |
| Screen | Name the paying buyer, the substitute they use now, the purchase trigger, a reachable channel, the delivery method and the dependencies. Check the launch constraints in the [charter](01-charter.md), data rights and platform terms. Run the agent-operability test below. Estimate owner touches per month. | Rank for a test, or archive with reasons. Archive an idea that fails the agent-operability test, or that needs more than one hour of owner time a month unless the CEO argues for it. |
| Model | Estimate reachable demand bottom-up. Model price, acquisition cost, fulfillment, refunds, payment fees, inference, support, fixed costs, cash timing and the downside. The fixed costs come from the venture's bill of materials in [venture infrastructure](18-venture-infrastructure.md). Vary the two assumptions most likely to change the decision. | Choose the cheapest test that could disprove the thesis |
| Test | Register the experiment, below. Every test is [a live pilot](#the-market-test) of the real offer, so it runs in the venture, after Incubate. | The owner approves or declines the test, knowing nobody has bought yet |
| Pitch | Compare with expanding the best operating venture and with holding cash. Include conflicting findings, confidence, the maximum loss, the first tranche and the share of it set aside for the stack, the owner minutes the launch needs, the next milestone, the wind-down cost and the operator playbook. Its evidence is research and a simulation, not sales. | The CEO signs fund, defer, retest or decline |
| Incubate | Provision the business id, the GM, the isolated workspace, the ledger dimension, the mailbox, the tranche ceiling and the recovery inventory. Run the venture's provisioning plan from [venture infrastructure](18-venture-infrastructure.md). Ship one sellable offer. Test checkout, fulfillment, support and refund. A physical-goods venture first needs its readiness plan approved, below. Once it is open, run its market test. | Release only the pilot tranche. The independent reviewer checks the test's raw results and their uncertainty |
| Scale | Show repeatable acquisition, delivery, positive contribution and enough cash through the collection cycle | Release another tranche, raise limits, or keep the venture at its size |

Every memo separates forecast figures, observed results and claims nobody can verify. Independent customer behavior and reconciled paid receipts outweigh several articles that trace to one source.

## The research team

The Research lead runs a team of specialists. Each specialty is a set of task types with a typed output. The Research lead hires them within Research's staffing allowance, under [hiring workers](06-agents-and-models.md#hiring-workers). The weekly research review keeps the team staffed and plans its tasks, each on a key result of the department's [objective](16-objectives-and-delivery.md#objectives).

| Specialty | Does | Output | Tier |
|---|---|---|---|
| Creative | generates new venture ideas from demand signals, inside the charter's constraints. Each creative works through one lens, such as an underserved buyer, a manual service the agents could automate, or a data product, so the ideas do not converge. | an idea card: the buyer, the problem, the offer, why now, and the lens | strong |
| Market researcher | gathers sourced evidence for an idea: buyers, substitutes, purchase triggers, channels, prices and complaints | an evidence pack: claims in the brain, each with its source | fast or strong |
| Pattern analyst | finds business models that already make money, with independent evidence that they do, and maps each one to a version the agents can run | a pattern card: the pattern, the evidence it works, what to copy, what must differ, and its fit to the constraints | strong |
| Quant analyst | builds the unit-economics model: bottom-up demand, price, the acquisition-cost range, contribution, cash timing, fixed costs and the downside | a model record with low, base and high values for each assumption | strong |
| Simulation analyst | runs the model through `spec/research/simulate.ts` and `spec/research/power.ts`: the cash path, the chance of breaking even, the chance of reaching the test's signal, the expected loss, and which assumption moves the decision most | a simulation report with its inputs, seed and results | small. The simulation itself is code. |
| Independent reviewer, not on the team | challenges the pitch under its own identity, which answers to the owner | a challenge record | frontier |

The launch team is two creatives with different lenses and one of each other specialty. The team's size and its share of Research's usage are the `research_team` section of `spec/policy/operating.launch.json`.

Ideas move through the team in pipeline order:

1. **Source.** Creatives and pattern analysts file idea cards. The Research lead files none, since an author can never move the idea forward and the launch has one lead. Code merges duplicates by buyer and problem, and the work-in-progress limits apply. Two cards are duplicates when their buyers and their problems match after Unicode normalization (NFKC) and lower-casing, with each run of characters other than letters and digits read as one space. A card merges only into an idea that is not archived. Any other card files a new idea in Source, and the Research lead moves it into Screen when Screen has room.
2. **Screen.** A market researcher builds the evidence pack, and the agent-operability test runs.
3. **Model.** A quant analyst builds the model record.
4. **Simulate.** A simulation analyst submits a simulation run, and the `runner` process runs the submitted ones one at a time, oldest first, in the simulation sandbox, with `spec/research/power.ts` on the test the model record proposes. An idea whose expected loss exceeds the loss cap of the test its model record proposes, or whose chance of reaching its signal is below `research_team.simulation.min_signal_chance_bps`, 50% at launch, goes back to the quant analyst with the report, or is archived. The Research lead decides which. Simulate has no work-in-progress limit, because the simulation is code and costs no plan usage.
   - The test's loss cap is its spend ceiling, and its signal is its pass rule. The model record states each once, in its test, and the registration takes that test. `control` computes the test's false-fail and false-pass rates when the report is filed, and the report holds them.
   - The signal and the loss cap are the test's, so the simulation spends at most the test's spend ceiling within the test's window. A model record whose months times its monthly spend exceed the spend ceiling, or whose months of 30 days exceed the window, is refused. Simulating less is allowed, since it only lowers the chance of reaching the signal.
   - The expected loss is measured on the cash path with the treasury's [holdbacks](05-treasury.md#receipts-and-holdbacks) taken out, rounded up to the cent. The signal chance is rounded down to the basis point.
   - A model record may expect at most 700 sales a month at its lowest acquisition cost, because the reference model's sampler is exact only up to there.
   - An idea from an R-01 memo passes Simulate too. Its registration takes the test, with its good and bad acquisition costs, from its latest model record.
5. **Test and pitch** run as the stage table above describes.

`node spec/research/simulate.ts --example` runs the $49 digest example: $140 a month of acquisition for three months, an acquisition cost between $30 and $120 with $60 most likely, 25% monthly churn and 10% first-month refunds. It prints a mean result of -$24, a 40% chance of breaking even within the three months, a 72% chance of reaching five sales, and an expected loss of $97. Twenty thousand runs take a fraction of a second, so the team can simulate every idea at no usage cost. `simulate.ts` is the reference model: it reads a JSON file of inputs and leaves holdbacks out of the cash path. The simulation runner in build plan PR-15c reads the model record by id, records the code version, enforces the CPU cap and adds holdbacks, each with exact checks.

Four rules hold. They are gates G-64 to G-66 in the [gate register](15-gates.md):

- **Copy the model, never the expression.** A pattern analyst copies how a business makes money: its offer shape, pricing structure, channel and fulfillment. It never copies names, trademarks, logos, copyrighted text or images, site designs or proprietary data. Each pattern card lists what is not copied, and Compliance reviews the card in a compliance case before its idea leaves Screen. A card that merges into an idea already past Screen holds the idea's next forward move and any registration until its review. A decision of allow with conditions lets the idea move, and the move records the conditions. Code does not check that they are met, so the Research lead carries them into the model and the test. Filing the card opens the case, on the entity's [research business](../../packages/control/research/README.md#the-research-business), since an idea has no business before Incubate.
- **Simulations are reproducible code.** A simulation reads its inputs from the quant model record by id, never retyped. It uses a recorded seed, stays under the CPU cap per run, and reproduces exactly when rerun. A model record has one base run, so an analyst cannot draw new seeds until a marginal result passes. Only a base run that failed, such as one the host's sandbox refused, may be run again.
- **New simulation shapes ship with exact checks.** A simulation for a business shape other than a subscription is new code. It comes through the improvement loop with exact-answer cases, as `simulate.ts --check` has.
- **Nobody grades their own idea.** The author of an idea card can never move it to the next stage. The evidence, the model and the simulation decide. Anyone who filed a card for the idea, a merged duplicate included, is refused any forward move and the experiment's registration. Archiving the idea or sending it back to Model is not advancing it, so the author may do either.

Until the `runner` exists, the owner can run each specialty as its own session, with the same output templates in `research/`.

Build plan PR-15c builds the team. The five specialties' task types and output schemas are in [`task-types/research/`](../../task-types/research/), and `control` files each record against its schema in [`packages/control/research/`](../../packages/control/research/README.md). The simulation runner is [`packages/runner/simulation/`](../../packages/runner/simulation/README.md). It runs each simulation in a sandbox with no IP network, no file writes, no other process in reach and no Unix socket outside its own read-only folders, and fails a run closed when the host cannot make that sandbox.

## The agent-operability test

Any business model can enter the pipeline. A venture qualifies only when the agents can run it themselves. The Screen stage records a yes or no, with evidence, for each line:

| Test | Passes when |
|---|---|
| Every recurring operation has a path | Each one is a provider API call through a connector, or a task type an agent can run. |
| No step needs a person | Nothing needs someone on site, on a phone call, or holding a license. Owner touches stay under one hour a month. |
| Partners can be driven by API | Each fulfillment or delivery partner has an API, an account the owner creates and can recover, and terms that allow automated access. |
| The stack has a path | Every item in the bill of materials has one of the three paths in [venture infrastructure](18-venture-infrastructure.md), and the launch's owner minutes fit `provisioning.max_owner_minutes_per_launch`. |
| Obligations have a price | Inventory, shipping, returns, warranties and service-level credits can each be reserved as a treasury obligation. |
| Compliance has a path | A reviewed playbook covers the offer, or a case can be opened and decided before the test starts. |

An idea with any "no" is archived with the reason. The memo template in [`research/README.md`](../../research/README.md) carries these lines.

## Physical goods

A venture that sells physical goods must run itself as fully as any other, so it plans everything the goods need before it incubates. Its readiness plan covers:

- suppliers and the fulfillment partner, each with an API and an owner-recoverable account
- inventory, storage and the reorder rule, priced as treasury obligations
- shipping times the partner can meet, returns and packaging
- product safety, and the insurance the product needs
- sales tax registration and collection in each state where the venture must collect
- cash timing from the supplier's payment to the customer's

Compliance reviews the plan with counsel, and the Controller reviews it with the accountant, both named under O-6. Incubation is refused until both reviews are recorded. That is gate G-59. Inventory purchases go through treasury like any other spend.

## Funding and incubation

The pitch is a record. The Research lead files it for an idea in Pitch, with the venture's name, `stack_budget_cents`, the offer's kind (digital, service or physical), the providers and partners its bill of materials names, the owner minutes the launch needs besides the new vendors' accounts, an onboarding packet for each partner at a vendor the company has never used, and for physical goods the readiness plan above. `stack_budget_cents` may not exceed the stack the idea's latest model record states, counted to the forecast horizon as [budget and resource constraints](#budget-and-resource-constraints) count it, so `control` refuses a higher one as `stack_over_model`, and a pitch whose idea has no model record stating a launch cost as `no_launch_cost`. A later pitch replaces an earlier one, and a challenge, a decision or a review counts only on the latest pitch.

- **The funding decision.** The CEO signs the pitch fund, defer, retest or decline, citing the latest capital memo, which must rank the idea as an option. The option's commitment is the tranche, and the decision keeps the option's forecast, which `control` archived when the memo was filed, so every funding decision has its forecast. The first tranche pays for the stack and [the market test](#the-market-test), so a fund is refused when the stack alone is above it (`stack_over_tranche`), when the two together are (`test_over_tranche`), or when it is above what the owner approved for the test (`tranche_over_test`). A decline archives the idea. Fund, defer and retest leave it in Pitch, and only the latest decision counts. After a retest, the Research lead sends the idea back to Model for another test.
- **The independent challenge.** A fund above `challenge.funding_share_of_limit_basis_bps` of the limit basis from the last treasury review is material ([independent challenge](04-authority.md#independent-challenge), G-28). The independent reviewer files the challenge on the pitch under its own identity, with its evidence before the conclusion and on another route where two exist, and the CEO names it in the decision. Defer, retest and decline commit nothing, so they are never material. In the [nightly rehearsal](14-operating-loop.md#nightly-rehearsal), the script's competing recommendation is this challenge, filed on the pitch before the CEO's funding decision.
- **Into Incubate.** The CEO moves the idea, and `control` refuses by name, in this order: no decision on the latest pitch, or one that is not fund; `loop.wip.live_pilots` live pilots already open ([limits](#limits-on-work-in-progress)); a physical pitch without both readiness reviews approved, the latest of each counting; a pitch that names no partner, which has no recovery inventory; a partner at a new vendor without a complete onboarding packet, or whose packets do not fit, as the next bullet says; a partner whose manifest fails the core schema, or whose connector's manifest lacks the owner's `owner_recoverable_verified_at` (G-24) or dates it after the move; and a tranche above the pilot envelope, since a larger tranche is an owner decision ([ceilings](05-treasury.md#ceilings)). The same transaction then opens the venture through the lifecycle's funded row ([venture lifecycle](03-domain-model.md#venture-lifecycle)), in `incubating`, under the CEO's signature and no hold, sets the tranche ceiling, records the recovery inventory, and names the venture on the idea.
- **The recovery inventory.** One row per partner: the account directory entry of its manifest, its recovery path and the date the owner verified it. A partner with a connector uses the manifest its connector ships, with the date the owner confirmed the login there ([account directory](07-security.md#provider-accounts-belong-to-the-owner)). Without one, `control` refuses the move as `partner_unrecoverable`. A vendor the company has never used has no connector until the owner creates its account in Incubate ([venture infrastructure](18-venture-infrastructure.md#three-ways-to-get-something)), so the pitch carries its onboarding packet: the owner exception step its provisioning plan will run, with all seven of 18's parts. Its terms review is a decided compliance case of the entity whose latest decision is not block and records the four facts 18's packet names, each allowing: the data classes the vendor receives, as a list of names that are not blank, empty when it receives none (`data_classes`), automated access (`automated_access`), agent use (`agent_use`) and commercial use (`commercial_use`). Its draft manifest passes the core schema, names the partner as `provider`, and has no `owner_recoverable_verified_at`, which only the owner's command sets. The packets' owner minutes plus the pitch's `owner_minutes` fit `provisioning.max_owner_minutes_per_launch`, and their setup costs plus their commitments at the forecast horizon fit `stack_budget_cents`, by the provisioning plan checks. Each refuses by its name. The partner enters the inventory pending, with no date, and the venture's `launched` move waits until the owner has verified the account, as its live connector for the venture shows ([venture lifecycle](03-domain-model.md#venture-lifecycle)).
- **The launch tests.** `launched` also waits for a `launch_test` row for each of checkout, refund, fulfillment and support (G-43). The GM records them with `submit`, record kind `launch.tests`, naming for each area it tested the id of the event that shows it, and `control` checks each event on the log:
  - checkout: the `journal.posted` with which `control` posted a `charge.succeeded` of the venture, taken at one of the venture's own processor connectors
  - refund: the `action.executed` of the venture's `refund` of that sale's charge
  - fulfillment: the `action.executed` of the venture's `mail.send` to that sale's customer, after the charge
  - support: the `task.judged` that accepted a `mail.inbound` task of the venture

  The sale is the checkout the same record names, or else the one on file. If any named event does not show its area, `control` refuses the record as `unproven`, naming each such area, and writes nothing. Otherwise it writes each new area's row with `launch.tested`, and an area already on file keeps its first event. Only the venture's GM records them, and anyone else is refused `not_gm`. The evidence stays on the log instead of in an agent's word.

  The GM records them from a `gm.launch_tests` task, as the owner answered. `control` opens one for the GM of a venture in `incubating` once the venture has a posted sale and an area not on file has evidence on the log, the events of each area's kind above. The task names the newest such event, and the next opens only for a newer one, and only once no `gm.launch_tests` task of the venture is open, so all four areas on file open none. Its run reads the `launch_tests` view with `query`, which only the venture's GM may read: the areas on file, the checkout the others pair with (the one on file, else the posting of the venture's earliest sale), and for each area not on file the events `control` accepts against that checkout, so a record of that checkout and one listed event of each other area passes ([`launch.ts`](../../packages/control/tools/launch.ts) holds both, and the opener reads its evidence queries).

  The fulfillment area's mail comes from the venture's own delivery of a paid order (lead decision L66). `control` opens one `venture.fulfill_order` task for the venture's GM for each recorded sale of a digital offer, as soon as the executor has recorded the processor's verified `charge.succeeded`, without waiting for the daily posting, since a customer who paid for a digital offer should not wait up to a day for it (lead decision L69). The sale is a `charge.succeeded` the executor stored at one of the venture's own processor connectors, which it stores only once the webhook's signature or the processor's own events list verifies it, naming its customer, its order and an offer the launch gate registered with kind `digital`, and with no `charge.refunded` of its charge at the processor and no executed `refund` of it, since the processor's refund event can arrive after the venture's own refund executed. A physical or service offer, a sale that names no offer, a sale at another business's connector and a refunded sale open none, and a delivery the executor cannot verify is never stored, so it opens none either. One task opens per order, so a second pass opens nothing ([`fulfill.ts`](../../packages/control/ventures/fulfill.ts)). The task's run requests one transactional `mail.send` to the sale's customer by id, naming the order, and holds no address, since the request binds the customer's contact row. The routed approver decides it, and `control`'s dispatch sends it through the venture's sendgrid connector, which the executor serves while the venture incubates, and that send is the fulfillment area's evidence. `control`'s request check for a new message (`resolveMail` in [`authority.ts`](../../packages/control/authority/authority.ts)) takes the sendgrid connector the executor serves, so the venture's `approved` connector sends this first message, whose landing makes it `tested` (lead decision L69).
- **The launch plan's connectors.** `launched` also refuses `connector_not_live` while any connector that a step of the venture's launch plan made is not `live`, and the refusal names each such connector (lead decision L74). A plan's step makes a connector when its done event is the evidence of the connector's move to `approved`. A revoked one needs a replacement before the venture launches (L75): it stops counting once the business has a `live` connector of the same provider, and until then it refuses the launch (L80). `control` checks this after the launch tests, so `launch_untested` shows first. After the launch the executor serves only a `live` connector of the venture ([connector lifecycle](03-domain-model.md#connector-lifecycle)), so a connector still `approved` or `tested` would stop the venture's checkout, mail or support on the day it opens. An `m365-mail` connector goes `live` only once the owner clears its vault exception, which records the bootstrap.

## Registering an experiment

`control` rejects an experiment that lacks any of these fields:

- the hypothesis, in one sentence
- the metric and its denominator, such as acquisition cost per paid order, measured as spend over paid orders
- a "good" value and a "bad" value of the metric, both from the model stage
- the pass rule, such as "at least 6 paid orders"
- the spend ceiling, the time window and the refund policy
- the false-fail rate (a good offer fails the test) and the false-pass rate (a bad offer passes it), computed with `node spec/research/power.ts`. `control` computes both when the registration is submitted, so no agent types them.

The hypothesis, the metric, the good and bad values, the pass rule, the spend ceiling, the window and the refund policy are the test of the idea's latest model record, the one Simulate evaluated. The refund policy belongs to the test because it shapes the cash path that Simulate ran. `control` takes them from that record. A registration may leave them out, and one that gives any of them with another value is refused as `test_changed`.

The launch rule: registration fails when either rate is above `experiments.max_false_fail_bps` or `experiments.max_false_pass_bps`, 20% each at launch. A test that cannot tell good from bad at its spend ceiling is not worth its spend. Change the ceiling, the threshold, the channel or the offer first.

`control` computes the rates only for a design of at most 10,000 sales: a pass rule of at most 10,000 sales, and at most 10,000 sales expected at the better acquisition cost, which is the spend ceiling over that cost. It refuses a larger design as `design_out_of_range`, in a model record's test, in a registration's pass rule and in an imported memo. The rate is a sum with one step per sale the pass rule needs, so the bound keeps each computation under a millisecond. The sum runs in log space, because e to the minus mean is 0 in floating point above a mean of about 745. `node spec/research/power.ts --check` compares it with exact sums up to the bound. A launch test, paid from the research and pilot envelopes, needs a few dozen sales.

The research envelope and the pilot envelope pay for tests. The experiment's loss cap is a ceiling in [treasury](05-treasury.md), so a new cash event never resets it.

A `watch` venture's recovery experiment is exempt from this registration and its error rates. It tests an operating venture's exit thresholds, its contribution and its refund rate, over a dated window, and the power designs in `node spec/research/power.ts` cover acquisition only. The venture's director authorizes it with a hypothesis, a deadline, a spend ceiling and the exit thresholds. `control` archives its forecast in the same transaction, with the exit thresholds as its pass rule, so every experiment still has its forecast (G-41). Its loss cap is a treasury ceiling, as above.

## The market test

A registered test is a live pilot. The venture the idea becomes sells its real offer, and the people who pay decide (lead decision L164). Nothing can be sold before the venture exists, so the owner approves the test first, the idea is then pitched and funded, and the test runs once the venture is open. At a pitch, nobody has bought the offer yet.

1. **The owner approves the test.** Registering it opens an item in the owner's [weekly batch](14-operating-loop.md#the-weekly-batch). The item says what would be sold and to whom, that research and a simulation are the only evidence, how the test passes, its error rates and refund policy, and the most it can cost: its spend ceiling plus the stack its model record states. The item clears only with an answer.
   - Approved: the idea may enter Pitch.
   - Declined, with a reason the Research lead reads: the idea goes back to Model for a cheaper test, or is archived.
   - A later registration replaces an earlier one, and its item with it. Only the answer on the idea's latest test counts.
2. **The venture buys the advertising.** Once the venture is `operating`, its GM's inbox asks for it. Each purchase names the experiment and draws on two ceilings, the test's loss cap and the venture's tranche. One that names another venture's experiment is refused `unknown_experiment`. The owner makes the purchase [by hand](03-domain-model.md#what-the-owner-carries-out-by-hand), from a prepaid account at the advertising service. They record that account as a vendor with the test's budget as its price, charged once, so the campaign cannot spend more than the purchase says.
3. **The window begins with that purchase.** It lasts the days the test registered.
4. **`control` counts what came of it.** No role types a result.
   - A paid order is one payer whose first sale fell in the window, neither refunded in full nor disputed. A payer who bought before the test began, or who pays twice, adds none.
   - The spend is what the purchases that name the test cost.
5. **The independent reviewer grades it once.** The item reaches them when the window has ended and `control` has read the processor's sales past its end. They read the count in the `idea` view beside every other purchase the venture made since the test began, because a purchase that brought customers and names no test makes the result look better than it is. They file `experiment.grade` with what they checked, how certain the result is and what may have skewed it, and `control` applies the registered pass rule. It refuses a grade as `test_not_run`, `window_open` or `sales_not_read`, and a second one as `already_graded`.

Until its test passes, the venture gets no more money. A second tranche is refused `test_not_passed`, from the CEO and from the owner. It also stays the live pilot, so no other idea enters Incubate. When the test fails, the GM's inbox asks them to request `venture.wind_down`, which the CEO decides after an independent challenge.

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

The `ventures` section of `spec/policy/operating.launch.json` holds these numbers, and [`packages/core/ventures`](../../packages/core/ventures/triggers.ts) applies them, with golden vectors in `spec/ventures/`. The payment feed is as fresh as the entity's last completed `processor.backfill` cycle and is stale after `payment_feed_max_age_hours`. A material operational miss is an S1 ticket filed in the window. Three values are launch defaults awaiting the owner's decision, and the policy keeps them until the owner decides:

| Key | Launch default |
|---|---|
| `payment_feed_max_age_hours` | 24, the bank feed's |
| `refund_rate_max_bps` | 1000, a refund threshold of 10% |
| `contribution_target_cents` | 0 per window, so a window below break-even is below target |

`spec/ventures/vectors.ts` runs inside `packages/core`'s test, because the CI workflow does not list it.

## Limits on work in progress

The work-in-progress limits in the [operating loop](14-operating-loop.md#scheduling-and-usage) apply to the pipeline: 10 ideas in Screen, 5 in Model, 3 in Test and 1 live pilot at launch. A new idea enters a full stage only when another leaves it. A new test of an idea already in Test replaces its last one and takes no second place. A live pilot is a venture in `incubating`, or an open one whose [market test](#the-market-test) has not passed.

Until the `runner` exists, the owner runs this pipeline in sessions the owner starts, and each memo goes in `research/`. See the [operating loop](14-operating-loop.md#research-starts-before-the-platform). `control` imports the memos of `research/` when it starts and before each weekly research review. It names each memo it refuses, and a memo that finds its stage full waits for the next import. A memo carries no raw HTML, because HTML can hide part of a memo when it renders while the hidden part is still imported. `control` refuses a memo file as `raw_html` when any line outside its memo block, inside an example fence included, starts an HTML block. The memo block is the one fenced block CommonMark tags `research-memo`, and a file with two is refused. `control` does not track list items, which change where a fence opens and ends, so it refuses as `ambiguous_fence` a memo block indented one to three spaces and a fence so indented that a less indented line would end. The [memo format](../../packages/control/research/README.md#the-memo-format) lists each rule.

## Budget and resource constraints

The company starts with the charter's $500 and the owner adds no more, so research works inside what the company can fund. `control` computes the research constraints from its records each time a research team run's briefing loads, and puts them in the briefing's fixed part, so the cap never drops them. No agent types a figure. Each names its source record or policy key and its date, and one with no record says "not recorded" and what would record it:

- the latest treasury review, its age, and whether it is stale, more than 7 days old; the limit basis it set; free cash and the reserve now
- the research and pilot envelopes left, the room still open on the tranche ceilings of ventures that are not closed and on the loss caps of the tests of ideas in Test and Pitch, and the fundable figure: the two envelopes less that room. A negative figure is shown as the deficit it is, and while it lasts nothing is fundable, not even a launch that costs nothing
- each stage's count, limit and free slots: Screen, Model, Test and live pilots
- the owner minutes a month that ideas now in Incubate or Scale were estimated to need, beside the owner's whole time from the [charter](01-charter.md), one weekly batch of about 30 minutes, which no policy key holds
- Research's staffing allowance on each route, assigned and unassigned, and each research route's usage this week and what is left before `plan_usage.switch_at_bps`, as of the oldest route's last report, with `plan_usage.p3_after_week_bps`. A route whose tool has not reported yet reads "not recorded", not zero, and leaves the figure undated
- the policy values research must respect: the excluded categories, `loop.owner_minutes_per_idea_per_month`, `provisioning.max_owner_minutes_per_launch`, the Simulate and registration limits, `challenge.funding_share_of_limit_basis_bps`, `provisioning.open_source_allowed`, `forecast_horizon_months`, `ventures.owner_capital`, the loss-cap rule and the standard stack's lowest-tier rule

Research's share of each route by use is not recorded until G-30's use-class reservation exists. The owner-capital downside and concentration limits are G-18's limits in force, as [additional owner capital](#additional-owner-capital) resolves them: each says whether the owner, the CEO or the default set it, and a field whose latest owner setting no longer verifies reads as waiting for the owner to sign again. `control` reads the owner's settings under the owner's public key, so a `control` started without that key shows the limits as not recorded.

An idea's launch cost is its first test plus its stack, counted as [provisioning](18-venture-infrastructure.md#from-bill-of-materials-to-a-running-stack) counts a commitment: set-up plus each charge over the longer of `forecast_horizon_months` and its minimum term, so an annual plan counts 12 months. A market researcher's evidence pack states both at Screen. A model record states the stack, and its test's spend ceiling is the test. `control` refuses Screen's exit of a card idea, and Model's exit into Simulate, when the launch cost of the record the idea leaves with is above the fundable figure, as `over_budget`, unless the CEO argues for the idea, as with the owner-time rule. A model record over the figure is still filed, so the CEO can argue against it. A stored pack or model record that states no launch cost is refused `no_launch_cost`, and needs a new one. The CEO's `idea.budget_overridden` names the stage, the record the cost came from (the latest evidence pack at Screen, the latest model record at Model or Simulate), the most it allows and a reason, while the idea is in Screen, Model or Simulate. It counts only for that record, so a newer pack or model record needs its own override, and the latest one for a record counts, a lower one included. A memo idea states its test's spend ceiling but no stack, so Screen checks that spend ceiling as a lower bound of its launch cost, the memo idea itself being the record an override names, and its model record is the first full check. Registering an experiment checks again: `control` refuses a registration whose spend ceiling is above the fundable figure then as `over_budget`, unless the CEO's override of the model record it registers covers it, so two ideas that each fit the same figure at Model cannot both enter Test. The override covers the spend ceiling together with the loss caps the idea's experiments in Test already hold, each at its limit or at what it has spent if more, so spending or lowering a cap frees nothing and one override never pays for a second test on top of the first: for two tests the CEO argues for both before the idea enters Test, since the CEO no longer overrides in Test. This is gate G-84 in the [gate register](15-gates.md#research-constraints).

At opening the research and pilot envelopes hold $280, so a launch whose test and stack together cost more needs a cheaper test, a cheaper stack, or the CEO's case for it.

## Capital review

The CEO runs the capital review weekly, as a task of type [`ceo.capital_review`](../../task-types/ceo/capital_review.json). Its runs are granted `submit`, with which the CEO changes the [owner-capital limits](#additional-owner-capital). It starts from the latest treasury review event, which sets the reserve and the limit basis. A review waits until suspense is empty, so while an item is open treasury rejects it, the reserve and the limit basis stay where the last review left them, and the memo says how old that review is. See [treasury review](05-treasury.md#treasury-review).

A proposed tranche is for an idea in Pitch or for expanding an `operating` venture, since expansion is a tranche release on an `operating` venture ([venture lifecycle](03-domain-model.md#venture-lifecycle)). `control` refuses an option for a venture in any other state, as `not_current`. For each one, the memo shows:

- incremental operating cash over the same forecast window, in low, base and high cases, with the probability assumptions
- the maximum cash at risk and the time to the next evidence
- for early research, the cost of the test against the larger commitment its result could prevent

In the run, the CEO submits its options as a `capital.draft` and `control` answers the ranking, which files nothing. The `capital.memo` report then carries the options and the ranking, and `control` computes the memo again from them as it files it, with the treasury review in force. A ranking out of the computed order, one without holding cash, or a review that is no longer the latest is refused by name, so the CEO drafts again.

The CEO ranks options by expected incremental cash per dollar committed, then applies the downside, liquidity and concentration limits. Holding cash is always an option in the ranking. A funding decision above the materiality threshold gets an independent challenge first.

The forecast archive is the Controller's, and `control` keeps it on the Controller's behalf. It archives each forecast in the transaction that files it: a memo's when the memo is imported, an experiment's when it is registered, and each option's when the CEO files the capital memo. Each forecast names the role that made it, and nothing can change one. When forecasts are graded, the Controller reads them from the archive and the independent reviewer grades each subject against its earliest forecast, since a later memo can forecast the same subject again. The score is the chance the forecast gave to what happened, in basis points (lead decision L155): for a test, 10,000 less its false-fail rate when it passed and that rate when it failed, and for a capital option, the probability of the case nearest the cash that came. Research cannot revise its track record after the fact.

## The next tranche

An `operating` venture that has shown what the Scale stage asks for may get another tranche. It is a decision on the venture's option in a capital memo, never a new launch, and it has two paths:

- **From the CEO, up to the `pilot` envelope.** The venture's GM requests `venture.release_tranche` with `request_action`, with the amount to add, its use and its stop condition, and one such request waits at a time (`tranche_pending`). The CEO lists it as an option in the next weekly memo. The request reaches the CEO's inbox only once a memo filed after it exists, and first the reviewer's, when the amount is above the materiality threshold ([independent challenge](04-authority.md#independent-challenge)). `control` refuses the approval by name: `not_current` for a venture in another state, `test_not_passed` for one whose [market test](#the-market-test) has not passed, `no_memo_option` when the latest memo holds no option for the venture, `not_the_commitment` when the option commits another amount, `tranche_over_pilot` when what is left of the venture's tranche plus the new amount is above the `pilot` envelope, and `tranche_released` when that option was already released.
- **From the owner, above it.** The CEO proposes more owner cash, as a `venture.owner_capital` record, under the conditions below. The proposal opens an item in the owner's weekly batch with the amount, its use and stop condition, the low case's loss and the limits it was compared with. The item closes only with the owner's answer: approved, or declined with a reason the CEO reads in the `treasury` view. One proposal per venture waits at a time (`already_proposed`), none asks for an option already released (`tranche_released`), and none is for a venture whose market test has not passed (`test_not_passed`).

An approval of either kind raises the venture's one tranche ceiling by the amount, in the decision's own transaction. An option of one memo is released once, whoever releases it. The approval moves no money. When the owner's answer needs cash the account does not hold, the owner records the deposit on the Statement page before sending it, and the envelopes grow when it clears ([ledger](05-treasury.md#ledger)).

## Additional owner capital

The CEO may propose more owner cash when all of these hold:

- five unrelated paying customers
- cumulative contribution after direct costs above zero over at least 60 days and at least 30 orders
- reconciled receipts, and no unresolved material finance or compliance issue
- a concrete use for the next tranche, with its stop condition

The 60-day, 30-order test replaces the source plan's "two consecutive 30-day periods". Under the delivery reviewer's assumed cost model, two 30-day periods let a venture losing $40 a month pass within six months about one time in five. The 60-day, 30-order values are launch defaults chosen without a simulation. At launch volume, 30 orders may take several months, renewals included. Revisit the values before the first capital request.

A paying customer is a distinct payer of a sale that was neither refunded in full nor disputed, counted as the [venture lifecycle](03-domain-model.md#venture-lifecycle) says. No record yet names the payers the owner knows to be related, so the count does not subtract them, and the owner's approval of the capital stays the check on that.

`mayProposeOwnerCapital` in [`packages/core/ventures`](../../packages/core/ventures/capital.ts) checks these conditions from the venture's records (G-18), and then the downside and concentration limits:

- The downside limit, `downside_limit_cents`, bounds the proposal's loss in the low case of its option in the capital memo: the low case's incremental cash, negated, when it is negative. A loss above the limit refuses as `over_downside_limit`.
- The concentration limit, `concentration_limit_bps`, bounds the venture's share of the portfolio's committed capital after the proposal: the capital committed to the venture plus the proposal, over the capital committed to every venture plus the proposal. A share above the limit refuses as `over_concentration_limit`. The limit applies only when another venture holds committed capital, that is, when two or more ventures hold it once the proposal counts. With none, the venture's share is 100% whatever it asks, so it would never qualify: the check passes and the decision records `single_venture`.

The proposal's option is the venture's option in the entity's latest filed capital memo, which the forecast archive keeps as the CEO filed it: its commitment is the proposal, and its low case gives the loss. A venture with no option in that memo refuses as `no_memo_option`, even when an older memo held one. More owner cash is a tranche release, so only an `operating` venture qualifies, and any other refuses as `not_current`. The capital committed to a venture is its tranche ceilings' limits ([ceilings](05-treasury.md#ceilings)), since setting a tranche is the allocation decision: reservations are spending in flight and the ledger holds money already spent, so both would understate a tranche granted and not yet spent. An experiment-loss or vendor ceiling caps spending that a reservation draws on beside the tranche, so counting it would count the same cash twice, and it is no committed capital. Every venture counts except a `financially_closed` one, and the research business is no venture. A proposal that passes is an `owner_capital_proposal` record, linked to its forecast, with the committed capital and the limits it was compared with, and its `owner_capital.proposed` event. It asks the owner in the weekly batch, as [the next tranche](#the-next-tranche) says.

The launch defaults, in `ventures.owner_capital` of the operating policy, are $500 of downside, the charter's [opening cash](01-charter.md), so one proposal's low case never loses more than the company started with, and a 60% concentration share. The owner and the CEO change either limit, and nobody else, by owner decision [O-22](01-charter.md#owner-decisions). Each change is a write-once `owner_capital_limit` row, with the field, the value or a clear, who set it, when and why, and its `owner_capital.limit_set` event. The limit in force is the owner's latest value, else the CEO's latest value, else the default. The owner's change is an owner decision, so it carries the owner's signature, verified as every [signed owner command](07-security.md#the-owners-signature) is, and the owner may clear an override, which lets the CEO's value or the default apply again. Its row is set at the document's `signed_at`, which must be later than the field's last owner change, so an older document cannot roll a limit back, and at most five minutes past the clock, so a document dated ahead cannot lock out the next one. `control` reads an owner's row only while its document verifies under the owner key and the enrolled passkeys, as every signed owner read does. The database cannot check the signature and still counts the field's latest owner row, so when that row does not verify, because it was written without a valid signature or signed with a passkey the owner has since removed, the field holds no limit until the owner signs again: `control` refuses a proposal as `owner_resign_required`, naming the field, and the console marks the field for the owner to sign again rather than show the CEO's value or the default in force. The CEO changes a limit with `submit`, as an `owner_capital.limit` record. One run of the capital review changes each limit at most once, so its report holds one setting per field, and a second change of the same field in that run refuses as `changed_this_run`. The console's weekly batch shows each limit in force, who set it, and every change the CEO made.

## Intervention and shutdown

The venture lifecycle, with every trigger and decider, is in the [domain model](03-domain-model.md). Four rules apply across it.

- The venture's GM requests `venture.wind_down` with `request_action` from a task of its own venture, and the CEO decides it after the independent challenge. The approval is the CEO's alone, and a fixed approver never requests what it decides, so the requester and the decider stay two roles ([separation of duties](04-authority.md#separation-of-duties)).
- The move to `winding_down` opens the GM's `gm.wind_down_notice` task in the move's own transaction. Its input lists each customer of the venture with a confirmed contact, and the order of each one's latest sale of the venture that names an order. The GM sends each customer one notice, a `mail.send` to that customer. A notice to a customer with an order is transactional and names that order, so G-43's obligation never waits on a launch blocker. A notice to a customer with no order is a campaign and asks the launch gate ([how the gate runs](11-legal-compliance.md#how-the-gate-runs)). It is due a day after the move. `commercially_closed` waits until such a notice has reached every customer with a confirmed contact ([venture lifecycle](03-domain-model.md#venture-lifecycle)).
- A shutdown has two completion points. `commercially_closed` stops sales and acquisition. `financially_closed` follows final payouts, dispute windows, open claims, taxes and retention duties. Formal dissolution of an incorporated entity is a separate owner action.
- Every material result records the original prediction, the actual outcome, the likely cause, competing explanations and where the lesson might transfer. A second reviewer checks it before it becomes a published lesson in [brain](09-memory.md).
