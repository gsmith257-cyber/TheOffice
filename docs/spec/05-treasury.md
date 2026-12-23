# Treasury, procurement and accounting

This document is normative for money. `spec/treasury/model.ts` implements it as pure functions, and `spec/treasury/vectors.json` holds the golden traces. An implementation passes when it reproduces every step of every trace. When this text and the model disagree, fix one of them in the same pull request.

Run the check with `node spec/treasury/vectors.ts`.

## Units

- Money is integer cents in the entity's currency. The launch currency is USD.
- Shares are basis points. 10,000 basis points is 100%.
- A reserve target rounds up to the next cent. Shares of free cash and approval limits round down.
- Every amount in an event is a safe integer, at most 2^53 − 1 cents. A ceiling limit may be zero, and a ceiling at zero blocks every request that names it. Every other amount must be positive: a deposit, an unmatched debit, an obligation, a payment, a suspense item, a move between envelopes, a request and a settlement. Treasury rejects any other amount as `invalid_amount`. The rejection changes no money, and it still spends its `id`.
- Arithmetic stays exact while cleared cash and the total of open obligations each stay within 9 × 10^11 cents, about $9 billion. At that size the largest basis-point product, 9 × 10^11 × 10,000, plus the 9,999 that rounding up adds, is still below 2^53. Beyond that bound the model does not guarantee exact totals, shares or invariants. Treasury accepts two deposits that together pass 2^53, and the envelopes can then differ from free cash by a few cents.

## Cash terms

Treasury computes these per legal entity, from that entity's designated operating account.

| Term | Symbol | Definition |
|---|---|---|
| Cleared cash | B | The reconciled, cleared, unrestricted balance. It excludes pending deposits, unsettled processor payouts, credit lines and money held for others. |
| Committed | O | Open external obligations plus open reservations. Obligations are bills, refunds owed, accrued taxes, unmatched card holds, known renewals inside the forecast horizon, committed inventory and fulfillment-partner charges, service-level credits owed, and what agents may still cost on an API key ([paid inference](#paid-inference)). |
| Reserve target | R | `max(reserve.floor_cents, reserve_share)`. `reserve_share` is stored. A cleared receipt raises it to `ceil(B × reserve.share_bps / 10000)` when that is higher. Only a treasury review lowers it. |
| Free cash | F | `max(0, B − R − O)` |
| Shortfall | S | `max(0, R + O − B)`. A shortfall above zero means existing obligations reach into the reserve. The console shows it in red. |

Each cent of a commitment counts once. A pending card authorization that matches a reservation is that reservation, not a second obligation. An unmatched pending authorization is an obligation until it posts or drops.

## Envelopes

An envelope is unspent spending authority for one category: `tools`, `research`, `pilot` or `unallocated`. The `unallocated` envelope is the CEO's pool, released against milestones.

The invariant: after every event, the envelopes sum to exactly F. Treasury restores it with one rebalancing step.

- When the envelopes sum to more than F, treasury shrinks them in `shrink_order`. The launch order is `unallocated`, `research`, `tools`, `pilot`.
- When the envelopes sum to less than F, treasury splits the difference by `free_cash_shares_bps`. Each share rounds down. The cent residual goes to `unallocated`.
- Each shrink records the amount it cut from each category. When F grows again, treasury restores the cuts first, last cut first, and splits only the remainder by weight. A card hold that appears and then drops leaves every envelope where it was.
- Rebalancing never touches an open reservation. A reservation is a signed commitment.

Two consequences follow from the stored reserve:

- A settled debit changes F once, when it is reserved. Settling a $100 purchase at B = $800 leaves R at $160 and F unchanged. The next treasury review lowers R to $140 and splits the $20.
- A receipt above the floor raises the reserve before it raises the envelopes. A $300 receipt at B = $500 raises R by $60 and F by $240.

## Treasury review

`treasury.reviewed` runs once a week, at the capital review, and again whenever a new policy version takes effect. It does two things:

- It sets `reserve_share` to `ceil(B × reserve.share_bps / 10000)`. This is the only step that lowers the reserve.
- It records F as the limit basis. Agent approval limits come from the limit basis, so they hold still between reviews.

A review is an event like any other, and the CEO's weekly capital memo cites it.

A review waits until suspense is empty. B is the reconciled balance, and it is not reconciled while an item is open, because an unexplained debit is not in it yet. So while any item is open, treasury rejects the review with `open_suspense`, and the reserve and the limit basis stay where the last review left them. `control` runs the review again once suspense is empty. The vector "a treasury review waits until suspense is empty" covers it.

## Moving authority between envelopes

The CEO or the owner may move unspent authority from one envelope to another with `envelope.moved`. Free cash does not change, only its split. A move needs a positive amount and two different envelopes. A move of zero, or from an envelope to itself, is rejected as `invalid_amount`. A move needs a reason in the decision record. The vector "the CEO moves unspent authority between envelopes" covers it. A typical use is hosting: a recurring cost that the `tools` envelope cannot cover gets authority moved in from `unallocated`.

## Ceilings

A ceiling is a cap that applies on top of the envelope. Venture tranches, experiment loss caps and vendor caps are ceilings. A reservation names the ceilings it draws on, each one once, and each one must have room for the whole amount.

- Reserving adds the amount to each named ceiling's `used`. Releasing subtracts it. Settling adjusts `used` to the actual amount.
- Rebalancing never changes a ceiling. A pilot's loss allowance is never restarted by a new cash event.
- Lowering a limit below `used` blocks new reservations against it. It never cancels a signed reservation. The console flags the ceiling.
- Setting a ceiling is an allocation decision, not a purchase, so the single-action limits do not apply to it. The CEO may set a venture tranche up to the `pilot` envelope. A larger tranche is an owner decision. What counts is what the venture may still spend once the tranche is set: for its first tranche the whole of it, and for a later one what is left of the earlier ones plus the new amount.
- A venture has one tranche ceiling. [The next tranche](10-research-and-ventures.md#the-next-tranche) raises its limit by the amount released and leaves `used` as it is, so a reservation still names one tranche.

## Approval limits

| Approver | Single-action limit at launch |
|---|---|
| GM | 5% of the limit basis, at most $50 |
| Director | 15% of the limit basis, at most $150 |
| CEO | 25% of the limit basis, at most $250 |
| Standing authorization | F now. It counts toward the velocity cap, and the authorization's own caps apply. |
| Owner | F now |

The limit basis is F at the last treasury review. A limit decides who approves. The envelopes and ceilings decide whether the money exists. When F falls to zero, the envelopes are zero and nothing is approvable, whatever the limits say.

- The approver limit covers the aggregate: the requested amount plus every reservation from the same business to the same vendor in the last `related_spend_window_hours`. The launch window is 168 hours. This rule stops a $45 purchase from being split into three GM approvals. A reservation exactly `related_spend_window_hours` old still counts.
- A reservation names the business it is for. Company hosting belongs to no venture, so its reservation names only its entity and no business. Its related spend is the entity's other company reservations to the same vendor in the window, and a company reservation never counts toward a venture's related spend, nor a venture's toward it.
- An [infrastructure change plan](16-objectives-and-delivery.md#infrastructure-changes) routes its reserved amount, the plan's monthly cost times the horizon, through these limits like a purchase. The routed approver approves the cost, the reservation records that approver, and it counts toward the velocity cap like any agent approval. Company hosting routes from the CEO up: no GM or director approves it. The review board's approval of the plan is a separate requirement, and treasury reserves nothing before it. A plan that costs nothing, such as one that removes or stops a resource, reserves nothing, since a reservation of zero is `invalid_amount`.
- The amount includes fees, taxes, usage caps and the full non-cancellable term. A $28 per month plan with a 12-month commitment is a $336 request.
- `routeApprover` returns the cheapest approver whose limit covers the aggregate. A limit equal to the aggregate covers it, in routing and in the request check alike. Null means nobody can approve it at the current F. The request then becomes a funding proposal to the owner.
- The approver is never the requester. A GM's own purchase routes to the next approver up.
- Agent approvals across the entity stop at the velocity cap: at launch, $100 in any 24 hours. A reservation exactly `velocity_cap.window_hours` old still counts. Owner approvals do not count toward it. Approvals under a standing authorization do. The cap limits how fast a runaway agent or a compromised role can spend.
- A request must also fit its envelope and every named ceiling. A request can pass the approver limit and still fail `category_exhausted`.
- The related-spend sum and the velocity sum both count a settled reservation at its actual amount, and both drop a released one.

The table shows each scenario right after a treasury review.

| Bank scenario | B | O | R | F | GM / director / CEO limit |
|---|---:|---:|---:|---:|---:|
| Opening funding | $500 | $0 | $100 | $400 | $20 / $60 / $100 |
| Cash draws down with a bill outstanding | $300 | $40 | $100 | $160 | $8 / $24 / $40 |
| Profitable orders paid out | $800 | $0 | $160 | $640 | $32 / $96 / $160 |
| Reserve and bills absorb the balance | $120 | $30 | $100 | $0 | $0 / $0 / $0, shortfall $10 |

At opening the envelopes are tools $60, research $80, pilot $200 and unallocated $60.

## Reservation lifecycle

| From | Event | To | Effect |
|---|---|---|---|
| none | `reservation.requested`, all checks pass | open | Envelope and ceilings decrease by the amount. The amount joins O. |
| none | `reservation.requested`, a check fails | none | Rejected with one reason: `stale_feed`, `category_exhausted`, `unknown_ceiling`, `ceiling_exhausted`, `exceeds_approver_limit`, `velocity_cap`, `open_suspense`, `invalid_amount`, `duplicate_ceiling` or `duplicate_reservation`. |
| open | `reservation.settled` with the actual amount | settled | B decreases by the actual amount. The reservation leaves O. An under-run returns to the envelope it came from. An overrun draws that envelope down to zero at most, and rebalancing absorbs the rest. |
| open | `reservation.released` | released | The amount returns to its envelope and ceilings. |

The checks run in this order: amount, ceiling list, duplicate id, feed freshness, open suspense, envelope, ceilings, approver limit, velocity cap. A request that names one ceiling twice fails the ceiling-list check with `duplicate_ceiling`. Counted twice, it would charge the ceiling twice for one purchase. Counted once, it would hide a malformed request. The vector "rejections follow the stated check order" pins each adjacent pair.

A settlement or a payment checks its amount first, then that its reservation or obligation is still open. A settlement of zero is rejected as `invalid_amount`, because every settlement is a bank transaction that moved money. A reservation that ends with no charge is released, and an obligation that closes with no payment is cancelled.

Every event carries an `id` that is its idempotency key: a bank transaction id, a webhook delivery id or a request digest. A second event with the same `id` changes nothing. That holds for a rejected event too: the rejection spends its `id`, so a retry after the cause clears carries a new one. A settlement for a reservation that is no longer open is rejected as `unknown_reservation` and goes to the reconciliation queue. It never posts twice.

## Recheck before execution

An approval is judged once, under the policy version it was made under. The executor calls `recheck` immediately before the provider call. The recheck does not judge the approval again. It fails in four cases, checked in this order, and returns the first that applies:

- The reservation is no longer open.
- The bank feed is stale.
- A reconciliation difference is open in suspense.
- Cleared cash no longer covers all commitments, so B is less than O. A chargeback or an unknown debit can cause this. B equal to O still passes.

`control` separately checks, at capability issue and again at execution, that no hold or owner stop covers the action, that the approval has not expired, and that the approving role's delegation is still active.

A policy change never cancels a signed reservation. The console flags each open reservation that the new policy would not approve, and the owner can release a flagged one-off reservation by hand. `control` checks the flag again under the policy in force before it releases one. It keeps a reservation whose provider call may still land or has landed: one whose capability an executor claimed, and an infrastructure change plan's once a change of that plan was attempted. A subscription's months stay reserved until the subscription is cancelled, because the subscription's capability names no reservation for the executor to recheck. A raised reserve floor applies at once to new reservations. It can create a shortfall, which the console shows, but it does not block a signed commitment that cash still covers.

## Feed freshness

If the bank feed is older than `bank_feed_max_age_hours`, which is 24 at launch, treasury rejects every new reservation with `stale_feed`, and a recheck fails the same way. A feed exactly `bank_feed_max_age_hours` old is still fresh. Any item open in suspense on the operating account has the same effect, with `open_suspense`. Counting every open item, not only those that affect F, removes a judgment call. A [treasury review](#treasury-review), `owner.resume` and the first start after a restore also wait until suspense is empty. Settlements, releases and refunds from money already earmarked continue through their own controls.

## Bank feed

`control` reads the entity's bank account by itself. Nobody uploads a statement.

- **When.** The `bank.feed` cycle runs every four hours, from 00:00 in the entity's zone. The executor reads the one active checking account at Mercury, owner decision O-2, and `control` imports its settled lines as the Controller.
- **The token.** The executor holds a second Mercury token of the Read Only kind, `treasury/bank-feed-token`. It is not the bank token of [payment rails](#payment-rails), so reading the bank needs no dual control. A Read Only token cannot send money or touch a card, and the connector's manifest lists two reads and nothing else. Without the token the run reads nothing, says `no_token`, and the console's Statement page shows the owner's two setup steps.
- **The whole history.** Every read takes the account's transactions from the day it opened, so a line one read missed is in the next. A line's key is Mercury's own transaction id, so a line read again changes nothing. A transaction with no posting time has not settled and is not a line yet.
- **The balance check.** Mercury's `currentBalance` is the sum of the account's settled transactions ([Mercury's API reference](https://docs.mercury.com/reference/getaccounts), read 21 December 2026). So before it posts anything, `control` adds the lines on file to the new ones and compares the sum with that balance. A missing line, an amount that changed or an amount signed the other way breaks the sum. Then the run posts nothing, the feed's time stays where it was, and the [watchdog](14-operating-loop.md#watchdog) tells the Controller and the owner the difference in dollars.
- **The feed's time.** A read that adds up records `feed.synced` as of the database clock just before the read began. A run that imports a line records `statement.imported` with the source `feed`, the bank's balance and the counts.
- **What it cannot explain.** A line that matches no chain goes to suspense, as [reconciliation](#reconciliation-and-close) says. `control` then opens one P0 `controller.suspense` task for every line that waits. The Controller reads the lines with `query`'s `suspense` view and clears each with `decide`. A line still open after its task ended gets one new task a day.
- **A bank the feed cannot read.** The Statement page takes a CSV upload only for a bank whose export `control` maps, and production maps none, so it shows no upload form and refuses one. Mercury's own export is never mapped unless it carries Mercury's transaction id, because the feed would import the same line a second time under another key. While Mercury cannot be read for longer than `bank_feed_max_age_hours`, treasury commits nothing new.

## Receipts and holdbacks

A cleared receipt is not spendable until its refund exposure is covered.

- When the processor reports a sale, treasury opens a holdback obligation for the receipt's refund exposure. At launch the holdback is 100% of the receipt (`holdbacks.refund_window_share_bps`) until the offer's refund window closes.
- When the window closes, the holdback is released, minus any refund issued. A refund shrinks the holdback at once to what the sale has left to refund, if that is less, so a sale refunded in full holds no refund holdback.
- When the refund window closes, the refund holdback is replaced by a dispute holdback of 10% of the receipt less its refunds, plus the processor's dispute fee. A sale refunded in full holds a dispute holdback of the fee alone from its last refund on, because a refunded payment can still be disputed and the processor keeps its dispute fee whatever the outcome. Stripe's [How disputes work](https://docs.stripe.com/disputes/how-disputes-work) page, read 5 December 2026, says the dispute received fee is never returned. The two never stack. The dispute holdback stays open for 120 days after the later of payment and delivery, or 180 days for payment methods other than cards. Stripe's dispute documentation gives these windows.
- A sale's refund window is its offer's. The checkout names the offer's digest, and the launch gate's pass registered that offer with its refund window ([G-49](11-legal-compliance.md#launch-gate)). A sale that names no registered offer, such as a charge made in the processor's dashboard, posts with owner decision O-10's 14 days. Delivery is not recorded yet, so each dispute window counts from payment.
- A dispute posts no entry. It opens a compliance case for the Controller naming the charge, and the sale's open holdback, refund or dispute, is replaced by a dispute holdback of the disputed amount plus the processor's dispute fee, because the customer's bank may take the whole amount back and the fee is never returned. It stays open for `dispute_days` after the dispute, so holdbacks still never stack. A dispute of a charge with no stored sale holds under the dispute itself.
- The window that G-14 holds `dispute_days` to is the processor connector's own manifest window. Posting the processor's events and releasing holdbacks each take it from whoever runs them, and neither runs without it, so neither opens a holdback unchecked. The rehearsal's fake processor keeps 7 days.
- A holdback rounds up to the next cent, as the reserve target does.
- See the vector "a refundable receipt stays held until its refund window closes". [`packages/connectors/processor`](../../packages/connectors/processor/README.md) computes the amounts and dates, and its tests check them against this policy.

## Recurring costs

A recurring charge is a commitment for its whole forecast horizon. When a role subscribes to a monthly service, treasury reserves `forecast_horizon_months` times the monthly charge. At launch the horizon is 3 months. A $25 per month service therefore needs $75 of `tools` authority, which is more than the $60 opening envelope. Each month, the posted charge settles one month of the reservation and treasury reserves the next month. Treasury also keeps every month of the subscription's current term reserved, because that term cannot be cancelled: when the role renews a 12-month plan, the new year's months are reserved at once, keyed by the renewal and the month, under the subscription's original approval. A subscription's term starts on its first month's day and on each renewal, and lasts its minimum term, one month when it has none. A cancellation given by the notice deadline ends the subscription at its term's end. One given after the deadline ends it at the end of the next term, and treasury reserves that term's months at once, keyed by the cancellation and the month, under the subscription's original approval. A cancelled subscription keeps its months through its term's end and gets none after it. When treasury rejects one of these months, for example while the feed is stale or an item is open in suspense, it records `treasury.rejected` for it. Treasury tries each missing month again after the import's `feed.synced` and after each `suspense.cleared`, keyed by that event so each try happens once, so the month is reserved once the blocker clears. A try that is still blocked records `treasury.rejected` too. A subscription whose latest month was released gets no new month. The bank import posts the charge: a debit that matches the subscription's first open month settles it, as [reconciliation and close](#reconciliation-and-close) says.

Every recurring charge is also a subscription record with its renewal and cancellation path, and a card charge that matches no active subscription goes to suspense. See [venture infrastructure](18-venture-infrastructure.md).

Hosting is a company cost under this rule, owner decision O-8. Its subscription and its months name only the entity, as [approval limits](#approval-limits) says. Azure bills per subscription invoice, not per change plan, so a hosting bank line has no receipt to match. Until an invoice import exists, the line goes to suspense and the Controller clears it by naming the reservations it covers. Each clearing names one reservation today, so a line that covers several waits for that import. At launch, managed Postgres at about $16 a month reserves $48 of the $60 `tools` envelope, and the CEO moves authority in from `unallocated` when `tools` runs short.

Seats that the owner pays for, such as the supplied subscriptions, are not commitments of the entity. The economic view in [metrics](12-metrics-and-office.md) still charges their allocated cost to the portfolio. Switching a seat to company-paid reserves its charge at once, under the rule above.

## Paid inference

An agent run on an [API key](06-agents-and-models.md#api-key-accounts) costs cash. The owner signs the most those runs may cost in a month: `paid_inference_overage_cents_per_month` in the treasury policy, $0 at launch, so no run starts on a key until the owner raises it. A month is a calendar month in UTC.

- **The hold.** While an account is an API key, treasury keeps one open obligation of kind `inference` for what the providers may still be owed. It is what the books owe them, plus what runs cost since the last booking, plus the ceilings of runs that have not ended, plus what the month's cap has left. A run moves money between those parts, so the total stays the same. The hold draws on no envelope and needs no approval, because the owner signed the cap. Each minute `control` compares it with the runs, the books and the policy, and when they differ it cancels the obligation and opens one for the right amount.
- **Short of cash.** What is already owed is always held. The rest of the cap is held only as far as free cash covers it, and runs stay within that smaller cap. The Cash page and an [alert](14-operating-loop.md#watchdog) say so.
- **A stale feed or an open suspense item does not stop it.** The Controller's own session clears suspense, and it may run on a key. If it could not start, nothing would clear the item.
- **Each run.** A run starts only while its ceiling fits in what the cap has left. Claude Code stops itself near the ceiling. Codex has no such option, so one run can pass its ceiling. Set a spend limit at the provider as well.
- **The books.** The daily reconciliation posts Dr 5300, Cr 2400 for what each business's runs cost, and for the company's own runs. It posts what each total grew by since the last booking, so rounding never adds up.
- **The bank.** A debit that carries the provider's name, `Anthropic` or `OpenAI`, and is no larger than the obligation posts Dr 2400, Cr 1000 and pays that much of the obligation. The same transaction opens the rest again. A larger debit goes to suspense. Credit bought ahead leaves 2400 with a debit balance, which lowers the next hold by as much. Sign the cap before you buy credit, or the payment has no obligation to match.
- **Estimates.** A run's cost is what its tool says, or its tokens at the registry's prices, whichever is more. The provider's bill can differ. The difference stays in 2400 until the Controller corrects it with a `ledger.correction`.
- **Lost runs.** A run that never ended, such as one whose runner died, counts its ceiling until its month is over.
- **One company per database.** The runner counts every key run in the database against the sum of the caps, so two companies that share a database share the money.

## The purchase path

1. A worker, GM or other role submits a typed `ActionRequest` (see [authority](04-authority.md)).
2. `control` computes the action digest, routes the approver, and records the decision request.
3. The approver signs a decision bound to the digest. An approval never covers a different digest.
4. `control` reserves atomically. In Postgres this is one transaction with a conditional `UPDATE ceiling SET used_cents = used_cents + $1 WHERE id = $2 AND used_cents + $1 <= limit_cents` for each ceiling, and the same conditional draw on each envelope. A zero row count is a rejection. [Who writes each table](07-security.md#who-writes-each-table) names the envelope rows' one writer.
5. While no connector buys from the vendor, the owner makes the purchase [by hand](03-domain-model.md#what-the-owner-carries-out-by-hand) from the weekly batch, and steps 6 to 8 do not apply. That is every vendor at launch. Otherwise `control` issues a capability that names the digest, the reservation and an expiry.
6. The executor rechecks, then calls the provider with the reservation id as the idempotency key.
7. On a timeout, the executor looks the purchase up by that key before doing anything else. It never sends a second request while the first may still land.
8. The bank feed match settles the reservation, keyed by the bank line. A one-off purchase's settlement takes the line's key as its id. A subscription month's charge is `subscription.renewed` with the line's key as its id, and its settlement's id is `<line key>/settled`. A line that matches no reservation settles one only when the Controller names it in clearing the line from suspense.

`spec/treasury/tla/Reservation.tla` models steps 4 to 8 with two workers, crashes, retries and lost responses. Run `spec/treasury/tla/check.sh`. The safe configuration must pass. The two unsafe variants must fail:

- `read-then-write.cfg` reads the envelope and writes it in a second statement. It breaks `EveryCentInOneBucket`.
- `no-inflight-wait.cfg` lets the reaper release, or a retry resend, while a provider request may still land. It breaks `NoChargeWithoutReservation`.

CI runs it on every pull request with TLC v1.7.4.

## Payment rails

The launch has one business checking account and one human-created virtual card.

- The owner creates the card and sets its issuer-side monthly limit. That limit is an independent backstop, and the owner sets it no higher than the sum of the `tools`, `research` and `pilot` envelopes. Once a vendor holds the owner's payment method, the next treasury review asks for the limit in the weekly batch, and the owner enters it there as they clear the item. Use a merchant-locked card where the issuer supports it.
- The CEO and the Controller hold the bank token, owner decision O-12. The token lives in the treasury vault scope, and only the executor's treasury identity can read it. Mercury's Cards API lets such a token create cards, raise limits and unfreeze them, so each of those is an action kind that both the CEO and the Controller approve. The bank adapter that would call it is not built, so the owner makes each approved change at Mercury [by hand](03-domain-model.md#what-the-owner-carries-out-by-hand). Another role requests it, because neither approver may be the requester. Code caps a card's monthly limit at the sum of the `tools`, `research` and `pilot` envelopes.
- The executor's bank adapter exposes the read-only feed, and card operations once they are built. Its endpoint allowlist blocks every send-money endpoint, so outbound transfers stay owner acts.
- The owner attaches the card to each vendor account when creating that account, then records the account and the price it charges on the console's Accounts page. The payment method there is a name, such as `Mercury card`, and what looks like a card number is refused. The owner makes each approved purchase on that account [by hand](03-domain-model.md#what-the-owner-carries-out-by-hand), and a connector may later buy through the vendor's API, so card numbers never pass through the system. Card data stays out of storage, logs, screenshots and model context.
- Agents cannot send ACH transfers or wires at launch. An outbound transfer is an owner action.
- Refunds go through the merchant processor to the original payment method. No refund goes to a new destination. A refund names a charge the processor reported for the same business, for no more than it has left to refund, and the processor connector sends that charge and the amount, nothing else.
- The processor pays out to the operating account on its own schedule. No connector creates a payout.
- The accounting role has a read-only bank feed, which `control` reads every four hours with a Read Only token of its own, as [bank feed](#bank-feed) says. For a bank the feed cannot read, the owner uploads its CSV export on the console's Statement page: one bank and one file of at most 256 KB, which the page states and a larger file is refused with. `control`'s `statement.import` imports it as the Controller and records `statement.imported` with the owner's session, and the page lists each line as matched, in suspense or already imported, and each row refused or skipped with its reason. A line uploaded again records nothing.

## Ledger

The general ledger is double-entry in Postgres. Envelopes, ceilings and reservations are management records, not ledger entries.

- `journal_entry` has entity, effective date, period, source event, policy version and memo. `posting` has entry, account, business dimension and signed amount. A deferred constraint requires each entry's postings to sum to zero.
- Entries are immutable. A correction is a reversing entry plus a new entry, and an independent role reviews it. The review is an approved `decision` on the preparer's `ledger.correction` request, which names the entry and its replacement. A correction reverses only an entry of its own entity.
- A closed period rejects any entry with an effective date inside it. Closing a month records `period.closed`, and nothing reopens it.
- A month closes when `control` accepts a `controller.monthly_close` result, after its reviewer. In the acceptance's transaction, `control` closes the month the task's input names, so the close commits with the acceptance or not at all. It never closes a month the report names that the input does not. A rejected result closes nothing, and a month already closed records nothing again.
- The owner's opening deposit posts according to its legal form: an equity contribution or a loan. The owner chooses this at bootstrap. `control` records the choice, the amount, the day the owner sends the deposit and the reference its bank line carries as `financing.recorded`, at bootstrap and before each later deposit, and the bank import matches the deposit to it and posts it to 3000. The owner records it on the console's Statement page, which lists each recorded deposit as matched, waiting, or passed with no line. `control` refuses a second record that the same line would fit, because an ambiguous line goes to suspense. A record with a corrected sender's name is taken. A deposit nothing recorded before its line arrived goes to suspense, and the Controller clears it to 3000 on the owner's signed answer to O-1, which the `suspense` view shows.
- Each entry records `journal.posted` with its postings, on the accounting chain.

Launch chart of accounts:

| Code | Account |
|---|---|
| 1000 | Operating cash |
| 1100 | Processor clearing |
| 1900 | Suspense |
| 2000 | Accounts payable |
| 2100 | Refunds payable |
| 2200 | Sales tax payable |
| 2300 | Deferred revenue |
| 2400 | Inference payable |
| 3000 | Owner financing |
| 4000 | Revenue |
| 4900 | Refunds and discounts |
| 5000 | Fulfillment |
| 5100 | Payment fees |
| 5200 | Acquisition |
| 5300 | Inference |
| 5400 | Tools and infrastructure |
| 6000 | Shared overhead |

## Reconciliation and close

Daily, the accounting role matches three chains:

- order, then gross receipt, then fees and refunds, then payout, then bank. A sale posts Dr 1100, Cr 4000, a refund Dr 4900, Cr 1100, a payout's fees Dr 5100, Cr 1100, and the payout's bank line Dr 1000, Cr 1100. A payout's chain is complete only when the ledger posted each sale and each refund it paid out, it carries nothing else, and its amount equals those sales less their fees and its refunds. So a payout whose bank line matched leaves nothing in 1100 for what it carried, and one whose refund never reached the ledger goes to suspense
- approved commitment, then vendor invoice, then payment, then bank
- [paid inference](#paid-inference), then bank

An unmatched item goes to suspense with an owner and a deadline. The payment executor cannot mark its own exception resolved.

- The lines come from the automatic [bank feed](#bank-feed), or from a bank's CSV export. Each is imported once: a second import of the same line changes nothing. [`packages/control/ledger`](../../packages/control/ledger/README.md) maps each export's columns.
- A line matches a chain only when its amount and direction agree with the record before the bank (for paid inference, when it is no larger than the obligation), its description carries that record's reference as whole words, and its date falls within the chain's window of the record. A purchase's record is its reservation: its amount is the settled amount once settled and the reserved amount while open, its day is its receipt's, a month later for each later month of a subscription. A purchase the owner made by hand spans the days from the first ask to the answer, because they may buy on one day and say so on another. Until they answer, its day is the day they were asked. Its reference is the merchant its request names. A deposit's reference is the one the owner recorded. A reference of fewer than three letters and digits identifies nothing and matches no line.
- A line matches only records of the importing entity. A reservation belongs to the entity of the business it names, `reservation.business`, whether or not its task names one.
- A matched purchase posts to the ledger account its request names, and a line that pays for inference posts to 2400. A line that matches no chain, or more than one candidate, posts to 1900 Suspense and records `suspense.opened` with the item, amount, owner and deadline.
- Each line posts in a transaction of its own. A line dated in a closed period posts to 1900 Suspense on the first day of the next open period, so the rest of the statement still posts and the closed period still takes no entry dated inside it.
- Each line records the treasury inputs it implies in its own transaction, keyed by the line, so a second import records none. The import records a cash input only for a line it can explain. A credit that matches its chain records `deposit.cleared`, which raises B. A debit that matches one open reservation settles it, with the line's key as the settlement's id, and a debit that matches a subscription's first open month settles that month as its posted charge. A debit that pays for inference records `obligation.paid`, which lowers B, and `obligation.opened` for the rest. A debit that matches a settled reservation records no cash input, because its `reservation.settled` already lowered B. Any other line, including a line that matches more than one candidate and a line that a closed period sends to suspense, records `suspense.opened` and no cash input. After the last line, the import records `feed.synced` as of the time the bank exported the statement or, for the automatic feed, the time its read began. That time may not be earlier than the statement's last line or later than the database clock. An import whose export time is no later than the feed's current time records no `feed.synced`, so a backfill of an older export never makes the feed stale, and it retries no subscription renewal either, so nothing is dated at the old export time.
- Only the item's owner, the Controller, clears it with `suspense.cleared`, which moves the line out of 1900 into the account the Controller found. That account is never 1000 or 1900, which say nothing about what the line is. In the same transaction, keyed by the line, the clearing records the cash input the Controller's classification implies. A debit the Controller names as a reservation's charge settles that reservation when it is open, and records no cash input when it settled already for the line's amount. A reservation can settle at its receipt's amount before its bank line arrives, and the line can differ by a bank fee or an exchange rate, so no chain matches it. The Controller names the reservation all the same, and only the difference is a cash input, so B falls by what left the bank: a line above the settlement records `debit.unmatched` for the difference, and a line below it records `deposit.cleared` for the difference, because the settlement lowered B by more than left the account and B is the reconciled balance. Any other debit records `debit.unmatched`, which lowers B. A credit cleared to a liability, 2000 to 2300, is money owed or held for others, which B excludes, so it records no cash input. Any other credit records `deposit.cleared`, one cleared to 2400 too: a provider's refund is the company's own cash. A reservation takes one bank line, whether a line matched it or the Controller named it, so a clearing that names a reservation another line took is refused with `reservation_already_matched`. The executor's database role cannot record `suspense.cleared` at all.
- While an item is open, B leaves out its line, so an unexplained debit makes B too high until the clearing records it. The open item stops every new reservation, fails every recheck and refuses every treasury review with `open_suspense`, as [feed freshness](#feed-freshness), [recheck before execution](#recheck-before-execution) and [treasury review](#treasury-review) say. So nothing commits or spends that cash, and no limit basis counts it, in the meantime.

Monthly close produces a trial balance, P&L by venture, balance sheet and cash flow by entity, tax items, unresolved variances and a rolling 13-week cash forecast. The close package, with the ledger export, bank statements, receipts, invoices and tax workpapers, goes to the audit store's accounting container, kept for `audit.accounting_retention_days`, 7 years, under owner decision O-20. See [two chains, two retentions](17-audit-and-transcripts.md#two-chains-two-retentions). A second legal entity gets its own books and bank account. Intercompany transfers are recorded both ways and eliminated on consolidation.

## Owner settings

The owner edits the policy in the console. A policy version is a JSON document with an editor, an effective time and the owner's signature.

- Before saving, the console previews F, the envelopes and the limits at the current balance under both versions, side by side.
- Validation: every amount is a nonnegative integer, the four shares sum to 10,000, the GM limit is at most the director limit, and the director limit is at most the CEO limit. Each policy applies to one entity.
- A new version holds only the keys the policy defines. The console refuses a proposal with any other key and names it, and `control` refuses such a version as `unknown_policy_key`, so the owner never signs a rule that nothing enforces. `control` reads a stored version without the keys it does not define, so a version stored with one never stops it from starting or reading.
- A new version applies to the next decision. Every decision keeps the policy version it was made under.
- A version takes effect only after the latest one. `control` refuses a version whose effective time is not later than the latest version's, or whose signature an earlier version carries, as `stale_policy`, so a replayed earlier version cannot roll the policy back. The signature check also covers versions recorded before their effective time was stored.
- Editing the policy cannot create a deposit or rewrite history. Later owner deposits are new financing events.

## Requesting more owner capital

The CEO may propose more owner cash when the conditions in [research](10-research-and-ventures.md#additional-owner-capital) hold. The proposal shows contribution after allocated subscription costs, the expected incremental return, the downside and the stop condition. The owner decides. Nothing withdraws from the owner's bank automatically.
