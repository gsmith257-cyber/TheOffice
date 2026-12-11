# Ventures

`@theoffice/control-ventures` is `control`'s side of the [venture lifecycle](../../../docs/spec/03-domain-model.md#venture-lifecycle), build plan [PR-15b](../../../docs/spec/13-build-plan.md#pr-15b-venture-lifecycle): gates G-42, G-43 and G-44, and G-18's owner-capital predicate. The rules are pure, in [`packages/core/ventures`](../../core/ventures/lifecycle.ts) and [`packages/core/metrics`](../../core/metrics/registry.ts). This module reads the records each guard needs, as `office_control`, and commits each move with its `venture_transition` row and its `venture.transitioned` event in one transaction. Migration 0033's trigger refuses a change to `business.state` without that row, and checks again the table, the `watch` evaluation, holds, the CEO's wind-down request and the dispute window. A second trigger refuses `office_control`'s insert of a business in any state but `incubating`. `control` writes every `venture_transition` column but `id` and `tx`, which the database fills.

## Contract

`ventures({ pool, policy, sources })`, with `policy` the operating policy's `ventures` section, returns:

| Call | Does | Refused when |
|---|---|---|
| `move({ entity, business, event, by, verifiedBy?, request?, at })` | a role's move by its lifecycle event | `no_transition`; `not_decider`, including any move to `watch`; `held`, except into `winding_down`; or the first guard that fails, below |
| `evaluate({ entity, business, at })` | G-42: cuts the windows, records the verdict in `venture_evaluation`, and moves an `operating` venture to `watch` on a `watch` verdict | a stale or missing payment feed records `data_incident` and moves nothing |
| `authorizeRecovery({ entity, business, by, hypothesis, deadline, spend_ceiling_cents, exit_contribution_cents, exit_refund_rate_bps, at })` | the director's recovery experiment for a `watch` venture: the experiment, its loss cap as a treasury ceiling, the `venture_recovery` record and the move to `turnaround` | as `move` for `recovery_authorized`, or `ceiling_refused` |
| `ownerCapital({ entity, business, use, at })` | G-18's `mayProposeOwnerCapital` from the venture's records | each failed condition, such as `too_soon` at 59 days; and `no_downside_limit` and `no_concentration_limit` while the operating policy lacks the owner's values for them, and `limit_unchecked` while either is set, because no record yet gives the low-case loss or the committed-capital share they bound: so every proposal, until those records exist |
| `syncRegistry()`, `snapshot({ entity, business, at })` | G-44: fills `metric` from the data dictionary, and stores each registered metric's reading for key results | |

## Guards and their records

| Guard | Record | Refusal |
|---|---|---|
| a paid order | `processor_event` `charge.succeeded`, through `venture.orders` | `no_paid_order` |
| launch tested | `sources.launchUntested` | `launch_untested`, `record_missing` |
| the CEO's wind-down | an `action_request` of kind `venture.wind_down` for the business, approved or later | `no_wind_down` |
| back in band | the first sampled window since the move to `watch` | `out_of_band` |
| exit thresholds | `venture_recovery`, and `venture.contribution` and `venture.refund_rate_bps` since it, by its deadline | `exit_not_met` |
| commercially closed | `sources.liveCheckouts`, `liveCampaigns`, `liveSubscriptions`, `customersWithoutNotice` | `live_checkout`, `live_campaign`, `live_subscription`, `notice_missing`, `record_missing` |
| financially closed | the above, the last sale and the treasury policy's `holdbacks.dispute_days`, open refund holdbacks and live `refund` requests, open suspense items of the entity, connectors not `revoked` | `dispute_window_open`, `refund_open`, `suspense_open`, `live_connector` |

Records the repository does not keep yet are `VentureSources`, one function each, and each answers null until wired, which refuses as `record_missing`: PR-12g's subscription register for `liveSubscriptions`, and the entries that record launch tests, live checkouts, campaigns, wind-down notice receipts and unrelated paying customers. Suspense items carry no business, so any open one in the entity blocks `financially_closed`. Taxes filed stays an owner exception and is not checked.

## Run and test

| Command | Does |
|---|---|
| `pnpm --filter @theoffice/control-ventures test` | `tsc` |
| `DATABASE_URL=... pnpm --filter @theoffice/control-ventures test:db` | `ventures.db.test.ts`: the Result, the stale-feed and 119-day Unit items, each close record, the wind-down and hold rules, recovery, G-18 and the registry snapshot |
| `node spec/ventures/vectors.ts` | the `watch` trigger's golden vectors; `--write` regenerates `vectors.json` after an intended rule change. `packages/core`'s test runs the check, because the CI workflow, which the operator owns, does not list it |
| `node packages/core/metrics/lint.ts` | G-44's lint over `packages/console`; `--self-test` plants five reads and fails unless each is caught |
