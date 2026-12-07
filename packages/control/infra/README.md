# Infrastructure change plans on Postgres

The control layer for [infrastructure changes](../../../docs/spec/16-objectives-and-delivery.md#infrastructure-changes), gate [G-55](../../../docs/spec/15-gates.md), build plan [PR-09b](../../../docs/spec/13-build-plan.md#pr-09b-infrastructure-change-plans). [`packages/core/infra/`](../../core/infra/README.md) decides every rule. `infra.ts` loads what a rule needs, runs it, and writes the outcome and its event in one transaction as `office_control`, after `lock_chain_heads()`.

## Contract

`infra({ pool, entity, authority, board, tz })` returns these calls. Each returns `{ ok: true, value }` or `{ ok: false, reason }`.

| Call | What a caller may rely on |
|---|---|
| `submit({ requester, task, plan, category, ceilings?, at })` | Parses the plan, stores it in `change_plan` with its digest as `submitted`, records `change.planned`, and submits its cost through authority as an `infra.change` request. The request's amount is the plan's monthly cost times the forecast horizon, routed through the approver limits like a purchase (decision D3). Company hosting, whose plan names no business, routes from the CEO up. Returns the plan, its digest, the request and the routed approvers. |
| `vote({ plan, by, ballot, at })` | One board seat's vote on the plan's digest, in `change_vote`, with `change.voted`. The requester never votes (SOD-10): `requester`, `not_member`, `already_voted`. Two approvals move the plan to `approved` and record `change.approved` with `via: "board"`. A plan the seats left cannot approve is `returned` or `rejected`. |
| `approveIncident({ plan, by, at })` | The S1 path. The CEO approves alone a plan that cites an open S1 ticket of the entity. A ticket is open until a `ticket.transitioned` event closes it. Writes `change_review` with the due time `oneBusinessDayAfter(at, tz)` (decision D4), and records `change.approved` with `via: "s1"` and `change.review_opened` with `due_at`. |
| `decideSpend({ plan, approver, outcome, at })` | The routed spend approver's decision on the plan's live request, through `authority.decide`. |
| `reserve({ plan, at })` | `authority.reserve` on the plan's request, which refuses `board_pending` until the plan is `approved`. Treasury reserves the plan's months under the routed approver, so they count toward the velocity cap, and a company plan's subscription and months name only the entity (decision D2). The plan moves to `reserved`. A retry after a crash finds the request `ready` and moves the plan. |
| `delegate({ plan, by, worker, expires_at, at })` | The infra grant, one per plan in `infra_grant`: scoped to the plan's region and resources, issued by the venture's GM or a director, or for company hosting by the CEO, to a worker of the plan's venture, or of no venture for company hosting. The issuer's latest owner-signed `infra` delegation must be unrevoked: `no_delegation`. Records `change.delegated`. |
| `apply({ worker, target, applier, at })` | Only a live grant of the worker's own, on a `delegated` plan, that lists the resource with that change and size reaches the applier: `no_delegation`, `outside_plan`, `change_not_planned`. The result goes in `change_result`, once per resource. A failure moves the plan to `failed` with `change.failed`. Once every listed resource succeeded, the plan is `applied` and `change.applied` names the request and the receipts. |
| `record(plan)` | The board's record: the plan and its state, the counted votes, the S1 review, the request, its reservations, the grant and each result with its receipt. |

Migration `0021_infra_change_plans.sql` adds the plan's columns and the `change_vote`, `change_review`, `infra_grant` and `change_result` tables, lets a `reservation` or `subscription` name its entity in place of a business, and adds the `infra.change` kind.

## Tests

```sh
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-infra test:db
DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/infra/mutations.ts
```

`infra.db.test.ts` holds PR-09b's Result and Unit tests against the database and a fake Azure Resource Manager. `mutations.ts` breaks one rule at a time in a temporary copy of `packages/core`, `packages/db` and `packages/control`, and fails unless the tests catch each break.

## Live: an operator step

Builders hold no Azure credential and run no `az` command. The operator runs the runbook in [`packages/core/infra/README.md`](../../core/infra/README.md#live-an-operator-step) in a test subscription. Once the executor's Azure applier exists (PR-12h), the operator runs it again through `submit`, two `vote`s, `decideSpend`, `reserve`, `delegate` and `apply`, and attaches the board's `record` to the pull request.

## Not here yet

- The executor's Azure applier, and the executor's own check of the grant before it calls Azure, are PR-12h. `apply` takes an injected `Applier`.
- A sweep that moves a plan past its `expires_at` to `expired`. The core lifecycle allows the step, and no call takes it yet.
- `authority.issue` does not refuse an `infra.change` request: nothing issues a capability for one, because the grant, not a capability, carries the change.
