# Objectives and tickets in control

`@theoffice/control-delivery` is `control`'s side of [objectives and delivery](../../../docs/spec/16-objectives-and-delivery.md), build plan [PR-12d](../../../docs/spec/13-build-plan.md#pr-12d-objectives-and-tickets). It runs as `office_control`, and each change commits with its `objective.transitioned` or `ticket.transitioned` event in one transaction (G-70). The event names the objective or ticket in its payload. The rules are pure, in [`packages/core/objectives`](../../core/objectives/objectives.ts) and [`packages/core/tickets`](../../core/tickets/tickets.ts). Migration [`0025_delivery.sql`](../../db/migrations/0025_delivery.sql) refuses the same changes when a caller skips this package.

| Rule | core | control | database |
|---|---|---|---|
| G-53: a key result names a registered metric, a numeric target other than its baseline and a deadline no later than its objective's, one to three per objective | `checkObjective` | `propose` | foreign key to `metric`, `not null`, `key_result_rules()` |
| G-53: an objective's deadline is no later than its parent's | `checkObjective` | `propose` | `objective_rules()` |
| G-53: nobody marks an objective `achieved` or `missed` by hand | the lifecycle's `meet` and `miss` rows name `control` only, and `verdict` | `decide` is the only way, and takes no outcome | `objective_rules()` recomputes `objective_verdict()` and refuses a disagreeing state or one before the deadline. It does not check the readings' age: only `decide` refuses stale data, until the operating policy has signed storage (O-16) |
| SOD-11 and G-54: the developer who wrote the fix never verifies it | `may("verify")` refuses a fixer | `verify` | `fixers`, which only `ticket_rules()` writes, and the check `verified_by <> all (fixers)` |
| G-54: a bug closes only when its check passes on the released code, by QA | `may("verify")` | `verify` | `ticket_rules()` needs a `qa` role and `verified_on = released_in` |
| G-54: each move changes only its own columns, and a ticket's owner and claimant are roles of its venture | `may` and the lifecycle | each move sets only its own columns; `triage` refuses an owner of another venture, and `claim` takes only the owner | `ticket_rules()` lists the columns each move may change: only triage sets severity, what an S1 breaks and the owner, only triage and reopening the due time and the P0 task. A ticket `office_control` files is owned by a role of its venture. A claimant, on any move, is a role of the venture or an entity-wide role |
| G-54: an S1 opens a P0 task and holds checkout | `needsP0`, `p0Work`, `holdsCheckout` | `file`, `triage` and `reopen` open the P0 task, a `developer.fix_s1_ticket` task, through PR-12a's `open` in the ticket's transaction. A move that leaves the ticket no longer an open S1 cancels a live P0 task with `task.cancelled` in its transaction | an S1 that `office_control` files, and any S1 from triage to review, needs `p0_task`. `ticket_rules()` accepts a new `p0_task`, from any writer, only when it names a live `developer.fix_s1_ticket` task of the ticket's venture whose input names the ticket, and reopens an S1 only when its `p0_task` names such a task. When triage changes the owner, `p0_task_follows_owner()` moves that task, and no other, to the new owner; the triage's `ticket.transitioned` event names both and is the record. `hold_checkout()` refuses a `provider.called` row flagged `checkout: true`, which the executor copies from the manifest's flag on the operation, while `checkout_held()` |

## Releases (PR-12e)

`release.ts` is `control`'s side of [releases](../../../docs/spec/16-objectives-and-delivery.md#releases):

- `checkPreview` records QA's release check of a commit on its preview revision. Only a QA worker of the venture may, in `control` and in the database. Each finding then becomes a `release_check` ticket by its severity (`FINDING_SEVERITY`: an audit's P0 and P1 are S2, P2 and a detector error S3, P3 and the detector's warnings and advisories S4; a WCAG rule in `WCAG_RULES`, `low-contrast`, S2 at any severity). It keeps the open ticket for the same rule and place, or the GM's `wont_fix` closure of it until the finding's severity rises.
- `hourly` runs every operating venture's synthetic checks, once per venture a run. The release it judges is the venture's live release when the run began: its latest `release.deployed` by record order, up to the general chain's last `seq` when the run began (each chain counts its own `seq`), that no `release.rolled_back` up to that `seq` rolled back, so an overlapping run's rollback during this run's checks leaves this run judging the release it checked. When a check fails, the run rolls that release back through the executor's port if the database stamped its event within the hour before the run began, by the database's clock, or it is unchecked, which means no recorded run names it in `synthetic_run.release`. The run files or keeps each failure's ticket first, the rollback's S1 from the recorded `release.rolled_back`. Then it records all of its rows, `synthetic_run` and `synthetic.checked`, in one transaction, so a run that stops before then leaves its release unchecked for the next run. The loop runs it as the `synthetic.hourly` cycle.
- G-60's four checks are `releaseGate` in `packages/core/authority/release.ts`, which authority applies at submission, at the decision and before it issues the capability. Migration 0038's `release_refusal()` and its `decision_release_gate` trigger hold the same rule for a decision written by any path.

Status: [PR-17](../../../docs/spec/13-build-plan.md#pr-17-nightly-rehearsal) wires all three in the running control process:

- QA's `decide` with a `revision` calls `checkPreview`, through control's agent tools ([the tools README](../tools/README.md)), on the call's own transaction: the check and its tickets commit with the call's `agent.tool_called` row, or not at all.
- The `synthetic.hourly` cycle runs `hourly` when `SITES_DOMAIN` is set, against `https://<app>.<SITES_DOMAIN>`. Without it the cycle is not scheduled. A failed check rolls the release back through the executor's `/rollback` route and files the `rollbackTickets`.
- `releaseDispatch` runs on control's minute tick. It reserves and issues each approved `deploy.release` and sends the capability to the executor's `/execute`. A tick that finds the last dispatch still running does not start another.

The nightly rehearsal runs these on fakes. Its QA release check and release steps are seeded until the owner answers `deploy-path/release-tasks` ([the rehearsal runbook](../../../docs/runbooks/rehearsal.md#owner-questions)).

Live steps, the operator's: run QA's release check on a real preview, and the `synthetic.hourly` cycle against a real site, as [the deploy README](../../executor/deploy/README.md#live-steps-operator) lists.

## Decisions where the spec is silent

- The metric registry is PR-15b's, [`packages/core/metrics`](../../core/metrics/registry.ts). `registerMetric` fills the `metric` table with a registry metric and its definition through the registry's `syncRegistry`, a key result names only a metric the registry defines, and `recordReading` appends a `metric_reading` row for one, with the value the registry's `readMetric` computes for the venture as of the reading's time: it takes no value from its caller. Both refuse any other name as `unregistered_metric`. A reading's business is one of its entity's, which a foreign key on `business (id, entity)` holds for every writer.
- The verdict reads each key result's latest reading at or before its own deadline. A reading older than `accountability.kr_data_max_age_days` decides nothing (`no_data`).
- A ticket's owner is the venture's GM until triage. Due times count from filing, and from reopening for a reopened ticket.
- `fixers` holds every role that ever held the ticket's claim, whichever update set it. A reopened ticket keeps them.
- The P0 task is a task of the registered type [`developer.fix_s1_ticket`](../../../task-types/developer/fix_s1_ticket.json), run as `worker` with the `developer` skill, whose input names the ticket and its business. Its result is accepted by the deterministic `ticket.fix` check, and its evaluation set sits beside it, as PR-12a's registry requires. It is held by the ticket's owner and due when the ticket is. A live P0 task is kept. A new one opens only when the last one ended. It stays live through `verifying`, so QA's reopening finds it, and ends, cancelled, when triage lowers the severity or the ticket ends as a duplicate, won't fix or closed. A task has no priority field on this base: PR-12b's scheduler takes a run's priority from its caller, so it requests this type at P0.
- The checkout hold is derived from the tickets and has no `hold` row, because the `hold` table has no scope for one operation of one venture. The executor's checkout record is refused, so the executor sends nothing. The refusal is a database error: mapping it to the executor's `blocked` answer is left to PR-08's executor and PR-10's checkout path.
- A support worker files tickets from support cases. Other workers do not file tickets.

## Left to later pull requests

- The watchdog's alerts at a ticket's due time and for an S1 past it (G-54): the watchdog has no ticket check yet. The GM's S1 alert is recorded in `ticket.transitioned` as `alert`.
- Planned tasks citing the key result they serve (G-53's third rule): tasks carry no key result yet.
- `control/infra` reads a ticket as closed from a `ticket.transitioned` event. It should read `ticket.state`, so that a reopened ticket counts as open again.
- The fix loop of `developer.fix_s1_ticket` is PR-12e's. Its playbook tells the developer to claim the ticket and open its review, but no agent tool reaches `claim` or `openReview` yet, and an accepted `ticket.fix` result does not move the ticket.
- Before triage the P0 task is held by the GM, so its run request names the GM's role with the `worker` identity and the `developer` skill. PR-12b's scheduler should not start a `developer.fix_s1_ticket` run before triage names a developer.

## Run and test

| Command | Does |
|---|---|
| `pnpm --filter @theoffice/control-delivery test` | `tsc` |
| `DATABASE_URL=... pnpm --filter @theoffice/control-delivery test:db` | `delivery.db.test.ts`: G-53's key-result rules, an objective nobody marks achieved by hand, SOD-11, G-54's verification and lifecycle, and the S1's P0 task and checkout hold, each through control and directly against the database |
| `DATABASE_URL=... node packages/control/delivery/mutations.ts` | breaks one PR-12d rule at a time in a temporary copy of the repository, in core, the migration, control, the board and its stylesheet, and fails unless the core, delivery or board tests catch each break. `--check` only checks that each target text appears once |
