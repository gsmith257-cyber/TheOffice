# Infrastructure change plans on Postgres

The control layer for [infrastructure changes](../../../docs/spec/16-objectives-and-delivery.md#infrastructure-changes), gate [G-55](../../../docs/spec/15-gates.md), build plan [PR-09b](../../../docs/spec/13-build-plan.md#pr-09b-infrastructure-change-plans). [`packages/core/infra/`](../../core/infra/README.md) decides every rule. `infra.ts` loads what a rule needs, runs it, and writes the outcome and its event in one transaction as `office_control`, after `lock_chain_heads()`.

## Contract

`infra({ pool, entity, authority, board, tz })` returns these calls. Each returns `{ ok: true, value }` or `{ ok: false, reason }`.

| Call | What a caller may rely on |
|---|---|
| `submit({ requester, task, plan, category, ceilings?, at })` | Parses the plan and submits its cost through authority as an `infra.change` request that brings the new plan, the only way such a request opens. Authority parses the plan again and refuses a draft without its plan (`plan_required`), a plan the draft does not name or of another entity or business (`unknown_plan`), a digest that is not the body's own (`digest_mismatch`) and a plan already stored (`plan_exists`). It stores the plan in `change_plan` as `submitted` and records `change.planned`, in the transaction that records the request. A request authority refuses stores no plan. The request's amount is the plan's monthly cost times the forecast horizon, routed through the approver limits like a purchase (decision D3). Company hosting, whose plan names no business, routes from the CEO up. Returns the plan, its digest, the request and the routed approvers. |
| `vote({ plan, by, ballot, at })` | One board seat's vote on the plan's digest, in `change_vote`, with `change.voted`. Neither the requester nor another role with its title votes (SOD-10): `requester`, `not_member`, `already_voted`. The voter's latest owner-signed `infra` delegation must be unrevoked: `no_delegation`. Two approvals move the plan to `approved` and record `change.approved` with `via: "board"`. A plan the seats left cannot approve is `returned` or `rejected`. |
| `approveIncident({ plan, by, at })` | The S1 path. The CEO approves alone, under its own `infra` delegation, a plan that cites an open S1 ticket: of the plan's own venture, or for company hosting of any venture of the entity (decision D5), else `other_business`. A ticket is open until a `ticket.transitioned` event closes it. Writes `change_review` with the due time `oneBusinessDayAfter(at, tz)` (decision D4), and records `change.approved` with `via: "s1"` and `change.review_opened` with `due_at`. |
| `decideSpend({ plan, approver, outcome, at })` | The routed spend approver's decision on the plan's live request, through `authority.decide`, under the approver's `spend` delegation, never its `infra` one. |
| `reserve({ plan, at })` | `authority.reserve` on the plan's request, which refuses `board_pending` until the plan is `approved`. Treasury reserves the plan's months under the routed approver, so they count toward the velocity cap, and a company plan's subscription and months name only the entity (decision D2). The plan moves to `reserved`. A retry after a crash finds the request `ready` and moves the plan. |
| `delegate({ plan, by, worker, expires_at, at })` | The infra grant, one per plan in `infra_grant`: scoped to the plan's region and resources, issued by the venture's GM or a director, or for company hosting by the CEO, to a worker of the plan's venture, or of no venture for company hosting. The issuer's latest owner-signed `infra` delegation must be unrevoked: `no_delegation`. Records `change.delegated`. |
| `apply({ worker, target, applier, at })` | Only a live grant of the worker's own, on a `delegated` plan, that lists the resource with that change and size reaches the applier: `no_delegation`, `outside_plan`, `change_not_planned`. Then `authority.blockers` judges the plan's live request and the grant's issuer as `blockedBy()` judges a capability (G-20). An owner stop or a hold over the plan's business, a spend approval past its expiry, a revoked `spend` delegation of its approver, or a revoked `infra` delegation of the issuer refuses `blocked` with the blockers. The write freeze throws `writes are frozen`. All of these come before the applier is called. Then a `change_attempt` row commits in its own transaction, under the plan's row lock and only while the plan is `delegated` (else `no_delegation`), so the change is in flight before the call. The result goes in `change_result`, once per resource. A failure moves the plan to `failed` with `change.failed` and frees its cost, unless a resource it lists already succeeded. Once every listed resource succeeded, the plan is `applied` and `change.applied` names the request and the receipts. |
| `expire({ at })` | control's daily run. Each `submitted`, `approved`, `reserved` or `delegated` plan whose `expires_at` has passed moves to `expired` with `change.expired`, unless a change of it is in flight: a `change_attempt` with no result. Each failed or expired plan with an open reservation frees its cost: treasury releases each open reservation of its request, latest month first, each under its own key, unless a resource it lists already succeeded or a change of it is in flight. Returns the plans it expired, so a second run returns none and frees only what a crash left. |
| `record(plan)` | The board's record: the plan and its state, the counted votes, the S1 review, the request, its reservations, the grant and each result with its receipt. |

Migration `0021_infra_change_plans.sql` adds the plan's columns and the `change_vote`, `change_review`, `infra_grant`, `change_attempt` and `change_result` tables, in which each result names its attempt, lets a `reservation` or `subscription` name its entity in place of a business, and adds the `infra.change` kind, a `spend` kind (decision D3).

An `infra.change` takes no capability: `authority.issue` refuses it with `no_capability`, and `treasury.recover()` leaves its reservations to the plan.

## Tests

```sh
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-infra test:db
DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/infra/mutations.ts
```

`infra.db.test.ts` holds PR-09b's Result and Unit tests against the database and a fake Azure Resource Manager. `mutations.ts` breaks one rule at a time in a temporary copy of `packages/core`, `packages/db` and `packages/control`, and fails unless the tests catch each break.

## Live: an operator step

Builders hold no Azure credential and run no `az` command. The operator runs the runbook in [`packages/core/infra/README.md`](../../core/infra/README.md#live-an-operator-step) in a test subscription. Once the executor's Azure applier exists (PR-12h), the operator runs it again through `submit`, two `vote`s, `decideSpend`, `reserve`, `delegate` and `apply`, and attaches the board's `record` to the pull request.

## Not here yet

- The executor's Azure applier, and the executor's own check of the grant before it calls Azure, are PR-12h. `apply` takes an injected `Applier`. PR-12h's applier must run `authority.blockers` before every provider call, as `apply` does here.
- The executor's reconciliation, PR-12h, records the result of a call that never answered. Until it does, the change stays in flight and its plan keeps its cost, past the plan's expiry.
- The operating loop's call of `expire` each day. `expire` is the function it calls; `packages/control/loop/` is outside this change.
- Azure's invoice import, PR-12h or later. Until then a hosting bank line goes to suspense and the Controller clears it by naming a reservation it covers (docs/spec/05-treasury.md#recurring-costs), one per clearing.
- A hold placed between `apply`'s check and the applier's call does not stop that call. PR-12h's executor checks again at the provider call.
