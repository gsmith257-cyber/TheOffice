# Provisioning plans and the subscription register

Build plan entry PR-12g, gates G-74 to G-76, as [venture infrastructure](../../../docs/spec/18-venture-infrastructure.md) sets them out. The pure rules live in [`packages/core/provisioning`](../../core/provisioning/): `plan.ts` imports the checks from `spec/provisioning/plan.ts`, so the model and `control` cannot drift, and `subscription.ts` holds the lifecycle table and the daily review.

| Call | Does |
|---|---|
| `accept` | parses and checks a plan, refuses it with the first problem's code, refuses `not_accountable` unless the venture's GM sends it (the Platform lead for a company plan), stores it and its steps, and opens its owner exceptions in one transaction. A retry of the same plan returns the stored one, and another plan under its label is refused `label_taken` |
| `advance` | moves each started step from what its path reports: change plans, purchase requests and verified owner accounts. It registers a subscription once treasury reserved its cost |
| `startChange`, `startPurchase`, `configured` | start a ready step through its own path, at its step's price, by its accountable role. A purchase step starts only with a request that names its plan and step, and `review` leaves that request's subscription to the step while it is pending, even when treasury reserved it first |
| `decide`, `cancel`, `used` | the role's renewal decision and its cancellation, each closing the review or cancel task it answers, and the last-used day, each by the subscription's accountable role |
| `review` | the `subscription.daily_review` cycle's body, which the loop runs: the register of subscriptions bought outside a plan, with defaults and, for a purchase, an owner exception for its license determination, review tasks, `on_no_decision` after the deadline, ends, idle cancel tasks, and releases past a term's end. A task open the task path refuses is listed in the output as `refused`, and the review goes on |
| `teardown`, `tornDown` | the wind-down in reverse dependency order, run only by the venture's GM, which withdraws the plan's open owner exceptions and waits for an undecided purchase, and a role's report of its own teardown act |

`subscription_lifecycle`, a trigger in migration 0031, allows only the lifecycle's moves and keeps the register's fields as first written. The ledger offers a subscription's month to a charge only while the subscription is live, so a charge past a cancelled subscription's end goes to suspense. Treasury's charge reserves no month from that end on, and `review` releases the months reserved past it before the cancellation.

Combine item: joining an undecided review to PR-12f's follow-up record. The join goes at the `no_decision` branch of `review` and in `decided`'s undecided path, where a comment marks each.

Tradeoffs:

- A change plan that never applied is left at the board to expire at teardown, because infra has no withdraw.
- Usage comes only through `used`. Neither the vendor's usage API nor the connector's calls feed it yet, so the idle check sees only what a caller reports.

```text
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-provisioning test:db
DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/provisioning/mutations.ts
```
