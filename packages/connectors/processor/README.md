# Merchant processor connector

`@theoffice/connector-processor` is the Stripe connector of build plan [PR-10](../../../docs/spec/13-build-plan.md#pr-10-merchant-processor-connector), in test mode. The executor runs it; control posts what it stores.

| File | Holds |
|---|---|
| `manifest.json` | the operations: refunds, hosted checkout, billing pause, and read-only refunds, payouts and balance transactions. No route moves money (G-57). `disputes` records the 120-day card dispute window and the dispute fees (G-14). |
| `stripe.ts` | the adapter: a refund to its original charge only, refused before a request exists otherwise; the lookup of a lost refund by its key; checkout; the stop runbook's billing pause, which reads every subscription (Stripe's list without a status: every one not canceled) and the open invoices, pauses each trialing, active or past_due subscription not yet paused for good, and voids the open invoices when the owner chose to; `nextPage`, the one place a list continues, through `callFromLink` |
| `webhook.ts` | signature verification within five minutes, either way, against every `v1` signature, and typed fields for `charge.succeeded`, `charge.refunded`, `payout.paid` and `payout.reconciliation_completed`. The raw body never leaves it. |
| `receive.ts` | the executor's side: verify; once Stripe has reconciled a payout, read its items and each refund's charge; store one `processor_event` row per event id and one per payout. Every call, checkout's included, goes through the executor's `call`, which records `provider.called` and checks the owner stop first (G-70). |
| `holdback.ts` | holdback amounts and release dates from the policy. The G-14 check is `disputeWindowProblem` in the manifest module, which the executor and the ledger run. |
| `transport.ts` | HTTPS to Stripe through `urlOf`, form-encoded, with the pinned API version |
| `fake.ts`, `world.ts` | the fake Stripe, and one business with a live connector on a scratch database |
| `live.ts` | the Live item: the full test-mode flow against the sandbox, or `--fake` |

[`packages/control/ledger/processor.ts`](../../control/ledger/processor.ts) posts each stored event once, opens and releases the holdbacks, opens a compliance case for a sale billed outside O-5's countries (G-51), and gives the sales chain its payout links.

## Run the sandbox flow (operator)

Builders never hold the sandbox key. The operator needs a machine with the Stripe CLI and a throwaway Postgres 16, and a Stripe sandbox in this state:

- a US account in test mode, settling in USD, on automatic daily payouts;
- no balance transaction that a payout has not yet carried. The script checks this first and stops at once if one exists, because the run's payout would carry it. A new sandbox has none; an old one has none once its next automatic payout has gone out;
- a restricted key with write access to Checkout Sessions, Refunds, Subscriptions and Invoices, and read access to Balance and Payouts. These permission names come from the manifest's `scopes` and were not checked against Stripe's dashboard: record the names the dashboard shows.

```sh
stripe listen --events charge.succeeded,charge.refunded,payout.paid,payout.reconciliation_completed \
  --forward-to localhost:4242/webhook                      # prints the whsec_ secret
STRIPE_TEST_KEY=rk_test_... STRIPE_WEBHOOK_SECRET=whsec_... \
DATABASE_URL=postgresql://postgres@localhost:5432/postgres node packages/connectors/processor/live.ts
```

Pay the printed checkout page with card 4242 4242 4242 4242 and a US address. The script refunds 1,000 cents, waits for the account's automatic payout and its reconciliation (`WAIT_HOURS`, 120 by default; when a test-mode payout goes out was not checked, so start early in the week), imports the bank line the payout implies, and ends with `live: PASS: the sale, the refund and the payout reconcile, and processor clearing is zero`. Any failure prints `live: FAIL`, drops the scratch database and exits 1. A run that failed can run again on the same sandbox once its payout has gone out, or at once on a new sandbox. Record the output, the Stripe API version that answered, the permission names, and the price and terms checks the manifest lists as open.

## Billing pause

The stop runbook's `billing.pause` pauses collection on each subscription whose status is `trialing`, `active` or `past_due`, the statuses that still charge and take an update (Stripe's Subscription object reference and its Pause payment collection page, read 5 December 2026). It leaves `incomplete`, which takes no update but metadata and its default source, and whose one charge is its open first invoice, voided with the other open invoices when the owner chose to. It leaves `unpaid`, `paused`, `canceled` and `incomplete_expired`, which charge nothing. It leaves a subscription the merchant already paused with no `resumes_at` exactly as it is, whatever its behavior and whatever the owner chose. A pause that would resume on its own during the stop keeps its behavior and is made indefinite. Each pause write's `provider.called` row records its `restore` before the write is sent: the `pause_collection` the subscription had, or an empty one, and in `expect` the subscription's status, each item's price and quantity, and its `cancel_at` and `cancel_at_period_end`. Its receipt says whether Stripe answered that the pause landed. A subscription Stripe will not pause is listed in the outcome's and the final receipt's `left`, and the action still ends `applied` once another pause landed. A pause write whose answer was lost and that no later plan settled is listed in `unknown`. The pause names the owner stop it was made for, runs on while any owner stop in force covers it, and stops at its next call once none does.

## Billing resume

`owner.resume` opens a `billing.resume` for the owner to approve for each billing pause a lifted stop covered once no stop in force covers it ([the owner stop](../../../docs/spec/07-security.md#the-owner-stop)). Until then none opens, and a submitted one is refused as `stop_in_force`. A pause no stop made gets none, and one whose resume the owner rejected or returned gets none again. It lists the restore of every pause write sent, except one Stripe answered as not landed, so a write in flight at the resume is included. One whose 7 days or whose approval run out before it runs is replaced by a fresh one, at its reserve, at its issue or at the next `owner.resume` that covers it. One whose run ended with restores in its receipt's `left` or `unknown`, such as one a later stop halted, gives way to a fresh one at the next `owner.resume` that covers the pause, listing only those. A pause has one resume that may still run at a time: control resolves it again in the transaction that records it, and authority transactions run one at a time. Its run reads the subscriptions again and restores only those whose `pause_collection` is still what the pause set and whose `expect` still matches; a restore whose own `resumes_at` has passed resumes collection. A subscription canceled, re-priced, with its items changed, unpaid or set to cancel since is left as it is and named in `left`. A subscription schedule's price change during the pause is one: Stripe still applies schedule updates to a paused subscription ([docs.stripe.com/billing/subscriptions/pause-payment](https://docs.stripe.com/billing/subscriptions/pause-payment), read 6 December 2026), so the owner decides on it. Voided invoices stay void.

## Backfill after a long stop

A stop blocks the payout item reads, so the receiver refuses a payout webhook, and Stripe retries a webhook for up to three days in live mode, and three times over a few hours in a sandbox ([docs.stripe.com/webhooks](https://docs.stripe.com/webhooks), read 5 December 2026). `backfill(receiver, since)` reads Stripe's events list ([docs.stripe.com/api/events/list](https://docs.stripe.com/api/events/list), which keeps 30 days) for `charge.succeeded`, `charge.refunded`, `payout.paid` and `payout.reconciliation_completed` created since `since`, newest first, through the executor's `call`, each read with its `provider.called` row, and stores each event as its webhook would have. A late webhook stores nothing twice, since both key on Stripe's event id and a payout on its own id. It reads payouts first, each type on its own, and stores each page as it arrives. A type with more pages than `maxPages` keeps what was read, is named in the answer's `truncated`, and records a `backfill.truncated` event naming the connector, the type, `since` and the pages read, so the owner sees the gap; the other types still run. With no `since` it reads the last 30 days. Under a stop it reads nothing and answers `refused`. Build plan [PR-12](../../../docs/spec/13-build-plan.md#pr-12-runner-and-model-gateway) schedules it in the feed cycle, and once after each `owner.resume` from the stop's start.

## Not yet

- Nothing schedules `backfill` until build plan [PR-12](../../../docs/spec/13-build-plan.md#pr-12-runner-and-model-gateway) runs it in the feed cycle. An event older than 30 days is no longer in Stripe's events list, so a stop longer than that still leaves its payouts to suspense for the Controller.
- The offer registry (G-49, PR-14) supplies each sale's refund window and delivery date. Until then `postProcessorEvents` takes them from its caller.
- The compliance case for a sale outside the checkout countries opens on its own. Its refund is an ordinary refund request, which the case files itself from build plan PR-14 on (G-51); until then compliance submits it.
