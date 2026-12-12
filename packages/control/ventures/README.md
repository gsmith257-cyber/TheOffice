# Ventures

`@theoffice/control-ventures` is `control`'s side of the [venture lifecycle](../../../docs/spec/03-domain-model.md#venture-lifecycle), build plan [PR-15b](../../../docs/spec/13-build-plan.md#pr-15b-venture-lifecycle): gates G-42, G-43 and G-44, and G-18's owner-capital predicate. The rules are pure, in [`packages/core/ventures`](../../core/ventures/lifecycle.ts) and [`packages/core/metrics`](../../core/metrics/registry.ts). This module reads the records each guard needs, as `office_control`, and commits each move with its `venture_transition` row and its `venture.transitioned` event in one transaction. Migration 0033's trigger refuses a change to `business.state` without that row, and checks again the table, the `watch` evaluation, holds, the CEO's wind-down request and the dispute window. A second trigger refuses `office_control`'s insert of a business in any state but `incubating`, and migration 0041's, at commit, a venture inserted without its funded transition and the idea in Incubate that names it. `openVenture({ entity, name, by, at })`, which research's [`incubate`](../research/README.md#funding-and-incubation) calls inside its own transaction, is the one way `control` creates a venture: the lifecycle's `none` to `incubating` row on `funded`, signed by the CEO and refused under a hold (`held`). `control` writes every `venture_transition` column but `id` and `tx`, which the database fills.

## Contract

`ventures({ pool, policy, sources })`, with `policy` the operating policy's `ventures` section, returns:

| Call | Does | Refused when |
|---|---|---|
| `move({ entity, business, event, by, verifiedBy?, request?, at })` | a role's move by its lifecycle event. `by` decides, and `verifiedBy` verifies where the row names a verifier: the venture's director for the GM's `launched` and `commercially_closed`, and the other of the Controller and Compliance for `financially_closed`. The venture's director is the director whose staffing pool holds it; the CEO stands in only while it is in the CEO pool | `no_transition`; `unknown_role` for another venture's role; `not_decider`, including any move to `watch`; `held`, except into `winding_down`; or the first guard that fails, below |
| `evaluate({ entity, business, at })` | G-42: cuts the windows, records the verdict in `venture_evaluation`, and moves an `operating` venture to `watch` on a `watch` verdict | a stale or missing payment feed records `data_incident` and moves nothing |
| `authorizeRecovery({ entity, business, by, hypothesis, deadline, spend_ceiling_cents, exit_contribution_cents, exit_refund_rate_bps, at })` | the director's recovery experiment for a `watch` venture: the experiment, its loss cap as a treasury ceiling, its forecast with the exit thresholds as the pass rule, the `venture_recovery` record and the move to `turnaround` | as `move` for `recovery_authorized`, or `ceiling_refused` |
| `ownerCapital({ entity, business, use, at })` | G-18's `mayProposeOwnerCapital` from the venture's records | each failed condition, such as `too_soon` at 59 days; and `no_downside_limit` and `no_concentration_limit` while the operating policy lacks the owner's values for them, and `limit_unchecked` while either is set, because no record yet gives the low-case loss or the committed-capital share they bound: so every proposal, until those records exist |
| `syncRegistry()`, `snapshot({ entity, business, at })` | G-44: fills `metric` from the data dictionary through the registry's `syncRegistry`, and stores the reading of each registered metric of the venture view for key results | |

## Guards and their records

| Guard | Record | Refusal |
|---|---|---|
| every partner recoverable, first on `launched` | `recovery_inventory` rows with no date, which research's `incubate` records for a partner at a new vendor, each needing a `live` `connector` of the venture at that provider. G-24 lets a connector go live only with the owner's date. No per-account directory table holds the date yet ([security](../../../docs/spec/07-security.md)), so the live connector stands in for it | `partner_unrecoverable` |
| a paid order | `processor_event` `charge.succeeded`, through `venture.orders` | `no_paid_order` |
| launch tested | `sources.launchUntested` | `launch_untested`, `record_missing` |
| the CEO's wind-down | an `action_request` of kind `venture.wind_down` for the business, approved or later | `no_wind_down` |
| back in band | the first sampled window since the move to `watch` | `out_of_band` |
| exit thresholds | `venture_recovery`, and `venture.contribution` and `venture.refund_rate_bps` since it, by its deadline | `exit_not_met` |
| commercially closed | `sources.liveCheckouts`, `liveCampaigns`, `liveSubscriptions`, `customersWithoutNotice` | `live_checkout`, `live_campaign`, `live_subscription`, `notice_missing`, `record_missing` |
| financially closed | the above, the last sale and the treasury policy's `holdbacks.dispute_days`, open holdbacks of either kind, refund and dispute, live `refund` requests, open suspense items of the entity, connectors not `revoked` | `dispute_window_open`, `holdback_open`, `refund_open`, `suspense_open`, `live_connector` |

## Not wired yet

Nothing outside the tests calls this module yet. Until the callers below exist, no cycle runs the automatic trigger, no role's decision reaches `move`, the `metric` table holds the registry only where a test filled it, and G-18's predicate gates no proposal:

- a daily venture cycle that runs `evaluate` for each `operating` venture after the entity's `processor.backfill`;
- the role tool `decide`, which reaches `move` for a role's lifecycle decision;
- `syncRegistry` at deploy, so key results can name every registry metric;
- `snapshot`, or delivery's `recordReading`, before each key result's deadline;
- the CEO's owner-capital proposal ([`roles/ceo`](../../../roles/ceo/SKILL.md)), which goes through `ownerCapital` first.

A recovery experiment does not go through research's `registerExperiment` and has no error rates: it tests an operating venture's exit thresholds over a dated window, and research's power designs cover acquisition only ([registering an experiment](../../../docs/spec/10-research-and-ventures.md#registering-an-experiment)). `authorizeRecovery` archives its forecast through research's `archive()`, with the exit thresholds as the pass rule, and 0033 refuses a `venture_recovery` row without that forecast at commit (G-41).

Each close record's source is a `VentureSources` function. `liveSubscriptions` counts the business's subscriptions in PR-12g's register that still renew, `active` or `renewal_due`; a cancelled one running to its term's end does not block the close. Records the repository does not keep yet answer null until wired, which refuses as `record_missing`: launch tests, live checkouts, campaigns, wind-down notice receipts and unrelated paying customers. Nothing in production builds `ventures()` with its sources yet. Suspense items carry no business, so any open one in the entity blocks `financially_closed`. Taxes filed stays an owner exception and is not checked.

## Run and test

| Command | Does |
|---|---|
| `pnpm --filter @theoffice/control-ventures test` | `tsc` |
| `DATABASE_URL=... pnpm --filter @theoffice/control-ventures test:db` | `ventures.db.test.ts`: the Result, the stale-feed and 119-day Unit items, each close record, the wind-down and hold rules, recovery, G-18 and the registry snapshot |
| `node spec/ventures/vectors.ts` | the `watch` trigger's golden vectors; `--write` regenerates `vectors.json` after an intended rule change. `packages/core`'s test runs the check, because the CI workflow, which the operator owns, does not list it |
| `node packages/core/metrics/lint.ts` | G-44's lint over `packages/console`; `--self-test` plants five reads and fails unless each is caught |
