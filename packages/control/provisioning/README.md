# Provisioning plans and the subscription register

Build plan entry PR-12g, gates G-74 to G-76, as [venture infrastructure](../../../docs/spec/18-venture-infrastructure.md) sets them out. The pure rules live in [`packages/core/provisioning`](../../core/provisioning/): `plan.ts` imports the checks from `spec/provisioning/plan.ts`, so the model and `control` cannot drift, and `subscription.ts` holds the lifecycle table and the daily review.

| Call | Does |
|---|---|
| `accept` | parses and checks a plan, refuses it with the first problem's code, refuses `not_accountable` unless the venture's GM sends it (the Platform lead for a company plan), stores it and its steps, and opens its owner exceptions in one transaction. A retry of the same plan returns the stored one, and another plan under its label is refused `label_taken`. Given a caller's open transaction, such as the GM's `submit` call's, it reads and writes only on that connection, in a savepoint, and leaves verifying an owner's account at the provider to the next `advance` ([G-70](../../../docs/spec/15-gates.md#audit-trail-and-transcripts)) |
| `advance` | moves each started step from what its path reports: change plans, purchase requests and verified owner accounts. It registers a subscription once treasury reserved its cost |
| `startChange`, `startPurchase`, `configured` | start a ready step through its own path, at its step's price, by its accountable role. A purchase step starts only with a request that names its plan and step, and `review` leaves that request's subscription to the step while it is pending, even when treasury reserved it first |
| `decide`, `cancel`, `used` | the role's renewal decision and its cancellation, each closing the review or cancel task it answers, and the last-used day, each by the subscription's accountable role. The holder of the open follow-up on an undecided renewal, and the role above it, may decide and cancel too. After the notice deadline renewed a subscription with nobody deciding, `decide` still takes the decision: renew keeps the term the default started, and cancel ends at that term's end |
| `review` | the `subscription.daily_review` cycle's body, which the loop runs: the register of subscriptions bought outside a plan, with defaults and, for a purchase, an owner exception for its license determination, review tasks, `on_no_decision` after the deadline, ends, idle cancel tasks, and releases past a term's end. A task open the task path refuses is listed in the output as `refused`, and the review goes on |
| `teardown`, `tornDown` | the wind-down in reverse dependency order, run only by the venture's GM, which withdraws the plan's open owner exceptions and waits for an undecided purchase, and a role's report of its own teardown act |
| `accept`, for a venture's plan | after the checks above, refuses `pitch_packet_mismatch` when an owner exception names the vendor, or the draft manifest's provider, of an onboarding packet the venture's idea's latest pitch carried, and is not equal, apart from its id and needs, to a pitched step it matches. The move into Incubate checked that step ([research](../research/README.md)). It refuses `pitched_step_repeated` when a second owner exception equals the same pitched step. Then it refuses `packet_terms_not_allowed` when an owner exception's `terms_case` is not a decided compliance case of the entity whose latest decision allows the packet, by research's `termsAllow`. A retry of the stored plan skips both checks, which it passed when it was stored. Last, it refuses `over_pitch_stack_budget` when the plan's commitments to the forecast horizon exceed the latest pitch's `stack_budget_cents`, which the same query reads with the pitch's packets |

`subscription_lifecycle`, a trigger in migration 0031, allows only the lifecycle's moves and keeps the register's fields as first written. The ledger offers a subscription's month to a charge only while the subscription is live, so a charge past a cancelled subscription's end goes to suspense. Treasury's charge reserves no month from that end on, and `review` releases the months reserved past it before the cancellation.

Only a decision answers a renewal review. The task type's check, `subscription.review` in `packages/core/tasks/accept.ts`, refuses every renewal note, and every decision, the notice deadline's included, cancels the review task in its transaction. A renewal the deadline gave opens accountability's `undecided_renewal` follow-up for the role above on the next watchdog pass ([accountability](../accountability/README.md#a-new-source)).

Tradeoffs:

- A change plan that never applied is left at the board to expire at teardown, because infra has no withdraw.
- Usage comes only through `used`. Neither the vendor's usage API nor the connector's calls feed it yet, so the idle check sees only what a caller reports.

```text
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-provisioning test:db
DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/provisioning/mutations.ts
```
