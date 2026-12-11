# Provisioning plans and the subscription register

Build plan entry PR-12g, gates G-74 to G-76, as [venture infrastructure](../../../docs/spec/18-venture-infrastructure.md) sets them out. The pure rules live in [`packages/core/provisioning`](../../core/provisioning/): `plan.ts` imports the checks from `spec/provisioning/plan.ts`, so the model and `control` cannot drift, and `subscription.ts` holds the lifecycle table and the daily review.

| Call | Does |
|---|---|
| `accept` | parses and checks a plan, refuses it with the first problem's code, stores it and its steps, and opens its owner exceptions in one transaction |
| `advance` | moves each started step from what its path reports: change plans, purchase requests and verified owner accounts. It registers a subscription once treasury reserved its cost |
| `startChange`, `startPurchase`, `configured` | start a ready step through its own path, at its step's price, by its accountable role |
| `decide`, `cancel`, `used` | the role's renewal decision and its cancellation, each closing the review or cancel task it answers, and the last-used day |
| `review` | the `subscription.daily_review` cycle's body, which the loop runs: review tasks, `on_no_decision` at the deadline, ends, idle cancel tasks, and releases past a term's end |
| `teardown`, `tornDown` | the wind-down in reverse dependency order, and a role's report of its own teardown act |

`subscription_lifecycle`, a trigger in migration 0031, allows only the lifecycle's moves and keeps the register's fields as first written. The ledger offers a subscription's month to a charge only while the subscription is live, so a charge past a cancelled subscription's end goes to suspense.

Open: an undecided review's follow-up record is PR-12f's join, at the `no_decision` branch of `review`. Usage comes through `used`, not yet from connector calls. A change plan that never applied is left to expire at teardown, since infra has no withdraw.

```text
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-provisioning test:db
DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/provisioning/mutations.ts
```
