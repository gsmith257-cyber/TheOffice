# Merchant processor connector

`@theoffice/connector-processor` is the Stripe connector of build plan [PR-10](../../../docs/spec/13-build-plan.md#pr-10-merchant-processor-connector), in test mode. The executor runs it; control posts what it stores.

| File | Holds |
|---|---|
| `manifest.json` | the operations: refunds, hosted checkout, billing pause, and read-only payouts and balance transactions. No route moves money (G-57). `disputes` records the 120-day card dispute window and the fee (G-14). |
| `stripe.ts` | the adapter: a refund to its original charge only, refused before a request exists otherwise; the lookup of a lost refund by its key; checkout; the stop runbook's billing pause, which reads every subscription that can still charge (Stripe's list without a status: every one not canceled) and the open invoices and pauses or voids only what is not yet done; `nextPage`, the one place a list continues, through `callFromLink` |
| `webhook.ts` | signature verification within five minutes, and typed fields for `charge.succeeded`, `charge.refunded` and `payout.paid`. The raw body never leaves it. |
| `receive.ts` | the executor's side: verify, read a payout's items, store one `processor_event` row per event id |
| `holdback.ts` | holdback amounts and release dates from the policy, and the G-14 dispute window check |
| `transport.ts` | HTTPS to Stripe through `urlOf`, form-encoded, with the pinned API version |
| `fake.ts`, `world.ts` | the fake Stripe, and one business with a live connector on a scratch database |
| `live.ts` | the Live item: the full test-mode flow against the sandbox, or `--fake` |

[`packages/control/ledger/processor.ts`](../../control/ledger/processor.ts) posts each stored event once, opens and releases the holdbacks, opens a compliance case for a sale billed outside O-5's countries (G-51), and gives the sales chain its payout links.

## Run the sandbox flow (operator)

Builders never hold the sandbox key. The operator, on a machine with the Stripe CLI and a throwaway Postgres 16:

```sh
stripe listen --forward-to localhost:4242/webhook          # prints the whsec_ secret
STRIPE_TEST_KEY=rk_test_... STRIPE_WEBHOOK_SECRET=whsec_... \
DATABASE_URL=postgresql://postgres@localhost:5432/postgres node packages/connectors/processor/live.ts
```

Pay the printed checkout page with card 4242 4242 4242 4242 and a US address. The script refunds 1,000 cents, waits for the account's automatic payout (`WAIT_HOURS`, 72 by default), imports the bank line the payout implies, and ends with `live: PASS: the sale, the refund and the payout reconcile, and processor clearing is zero`. Any failure prints `live: FAIL` and exits 1. Record the output, the Stripe API version that answered, and the price and terms checks the manifest lists as open.

## Not yet

- The offer registry (G-49, PR-14) supplies each sale's refund window and delivery date. Until then `postProcessorEvents` takes them from its caller.
- The compliance case for a sale outside the checkout countries opens on its own. Its refund is an ordinary refund request, which the case files itself from build plan PR-14 on (G-51); until then compliance submits it.
