# Ventures

`@theoffice/control-ventures` is `control`'s side of the [venture lifecycle](../../../docs/spec/03-domain-model.md#venture-lifecycle), build plan [PR-15b](../../../docs/spec/13-build-plan.md#pr-15b-venture-lifecycle): gates G-42, G-43 and G-44, and G-18's owner-capital predicate. The rules are pure, in [`packages/core/ventures`](../../core/ventures/lifecycle.ts) and [`packages/core/metrics`](../../core/metrics/registry.ts). This module reads the records each guard needs, as `office_control`, and commits each move with its `venture_transition` row and its `venture.transitioned` event in one transaction. Migration 0033's trigger refuses a change to `business.state` without that row, and checks again the table, the `watch` evaluation, holds, the CEO's wind-down request and the dispute window. A second trigger refuses `office_control`'s insert of a business in any state but `incubating`. `control` writes every `venture_transition` column but `id` and `tx`, which the database fills.

## Contract

`ventures({ pool, policy, sources })`, with `policy` the operating policy's `ventures` section, returns:

| Call | Does | Refused when |
|---|---|---|
| `move({ entity, business, event, by, verifiedBy?, request?, at })` | a role's move by its lifecycle event. `by` decides, and `verifiedBy` verifies where the row names a verifier: the venture's director for the GM's `launched` and `commercially_closed`, and the other of the Controller and Compliance for `financially_closed`. The venture's director is the director whose staffing pool holds it; the CEO stands in only while it is in the CEO pool | `no_transition`; `unknown_role` for another venture's role; `not_decider`, including any move to `watch`; `held`, except into `winding_down`; or the first guard that fails, below |
| `evaluate({ entity, business, at })` | G-42: cuts the windows, records the verdict in `venture_evaluation`, and moves an `operating` venture to `watch` on a `watch` verdict | a stale or missing payment feed records `data_incident` and moves nothing |
| `authorizeRecovery({ entity, business, by, hypothesis, deadline, spend_ceiling_cents, exit_contribution_cents, exit_refund_rate_bps, at })` | the director's recovery experiment for a `watch` venture: the experiment, its loss cap as a treasury ceiling, its forecast with the exit thresholds as the pass rule, the `venture_recovery` record and the move to `turnaround` | as `move` for `recovery_authorized`, or `ceiling_refused` |
| `ownerCapital({ entity, business, by, use })` | the CEO's proposal of more owner cash, dated by control's clock (`ventures`' `now`, the system clock unless given): G-18's `mayProposeOwnerCapital` from the venture's records, its latest capital memo option (research's `capitalOption`, the forecast archive), the tranche ceilings of every venture not `financially_closed`, and the limits in force. A proposal that passes is an `owner_capital_proposal` row with its `owner_capital.proposed` event, and the answer names the comparison: the loss, and `checked` or `single_venture` | a role other than the CEO, `not_permitted`; a venture that is not `operating`, `not_current`; `owner_resign_required` with the `fields` whose owner's latest change no longer verifies; each failed condition, such as `too_soon` at 59 days; `no_memo_option`, when the entity's latest capital memo holds no option for the venture, or one whose commitment or low case's cash is not an integer; `over_downside_limit`; `over_concentration_limit` |
| `ownerCapitalLimits({ pool, entity, ownerKey })` in `limits.ts` | `setByOwner(signed, session)`: the owner's change of a limit, a document of `entity`, `field`, `owner`, `reason`, `signed_at` and `value` (null clears the owner's override) that the owner key or an enrolled passkey signed. `setByCeo({ role, run, field, value, reason, at }, db?)`: the CEO's change, in the caller's transaction when given one, as a tool call's is, from a run of `ceo.capital_review` (`run` names the agent run and its task type). Each is an `owner_capital_limit` row with its `owner_capital.limit_set` event. `changes()`, `limitChanges` and `limitsInForce` read them, marking an owner's row `unverified` when its document does not verify under the owner key and the enrolled passkeys (authority's `ownerKeys`), and core's `effectiveLimits` resolves the owner's latest value, else the CEO's, else the policy default; a field whose owner's latest row is `unverified` resolves to `owner_resign_required`, since the database still counts that row. `ownerCapital` reads them the same way, so `ventures` takes the owner's public key as `ownerKey` | `owner_signature_required`: an owner's change that does not verify or names a role that is not the owner, or the owner using the CEO's unsigned path; `not_permitted`: any role but the CEO; `not_granted`: a CEO run of another task type; `changed_this_run`: a second change to the same field in one run, whose id the event records; `wrong_entity`; `invalid_limit`, which includes a document dated more than five minutes past control's clock, or whose `signed_at` is not the instant to the millisecond as `toISOString` writes it, or falls before year 1, which the database cannot store; `stale_setting`: a document signed no later than the field's latest owner document. An exact replay returns its row |
| `syncRegistry()`, `snapshot({ entity, business, at })` | G-44: fills `metric` from the data dictionary through the registry's `syncRegistry`, and stores the reading of each registered metric of the venture view for key results | |

## Guards and their records

| Guard | Record | Refusal |
|---|---|---|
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
- the CEO's owner-capital proposal ([`roles/ceo`](../../../roles/ceo/SKILL.md)), which goes through `ownerCapital` first. The limits it is compared with are wired: the CEO changes them with `submit` ([tools](../tools/README.md)), and the owner signs a change in the console's weekly batch.

A recovery experiment does not go through research's `registerExperiment` and has no error rates: it tests an operating venture's exit thresholds over a dated window, and research's power designs cover acquisition only ([registering an experiment](../../../docs/spec/10-research-and-ventures.md#registering-an-experiment)). `authorizeRecovery` archives its forecast through research's `archive()`, with the exit thresholds as the pass rule, and 0033 refuses a `venture_recovery` row without that forecast at commit (G-41).

Each close record's source is a `VentureSources` function. `liveSubscriptions` counts the business's subscriptions in PR-12g's register that still renew, `active` or `renewal_due`; a cancelled one running to its term's end does not block the close. Records the repository does not keep yet answer null until wired, which refuses as `record_missing`: launch tests, live checkouts, campaigns, wind-down notice receipts and unrelated paying customers. Nothing in production builds `ventures()` with its sources yet. Suspense items carry no business, so any open one in the entity blocks `financially_closed`. Taxes filed stays an owner exception and is not checked.

## Run and test

| Command | Does |
|---|---|
| `pnpm --filter @theoffice/control-ventures test` | `tsc` |
| `DATABASE_URL=... pnpm --filter @theoffice/control-ventures test:db` | `ventures.db.test.ts`: the Result, the stale-feed and 119-day Unit items, each close record, the wind-down and hold rules, recovery, G-18's conditions and the registry snapshot. `capital.db.test.ts`: G-18's limits, who may set them, the owner's signature, the order they resolve in, and each comparison with its record |
| `node spec/ventures/vectors.ts` | the `watch` trigger's golden vectors; `--write` regenerates `vectors.json` after an intended rule change. `packages/core`'s test runs the check, because the CI workflow, which the operator owns, does not list it |
| `node packages/core/metrics/lint.ts` | G-44's lint over `packages/console`; `--self-test` plants five reads and fails unless each is caught |
