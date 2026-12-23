# Objectives and tickets in control

`@theoffice/control-delivery` is `control`'s side of [objectives and delivery](../../../docs/spec/16-objectives-and-delivery.md), build plan [PR-12d](../../../docs/spec/13-build-plan.md#pr-12d-objectives-and-tickets). It runs as `office_control`, and each change commits with its `objective.transitioned` or `ticket.transitioned` event in one transaction (G-70). The event names the objective or ticket in its payload. The rules are pure, in [`packages/core/objectives`](../../core/objectives/objectives.ts) and [`packages/core/tickets`](../../core/tickets/tickets.ts). Migration [`0025_delivery.sql`](../../db/migrations/0025_delivery.sql) refuses the same changes when a caller skips this package.

| Rule | core | control | database |
|---|---|---|---|
| G-53: a key result names a registered metric, a numeric target other than its baseline and a deadline no later than its objective's, one to three per objective | `checkObjective` | `propose` | foreign key to `metric`, `not null`, `key_result_rules()` |
| G-53: an objective's deadline is no later than its parent's | `checkObjective` | `propose` | `objective_rules()` |
| G-53: nobody marks an objective `achieved` or `missed` by hand | the lifecycle's `meet` and `miss` rows name `control` only, and `verdict` | `decide` is the only way, and takes no outcome | `objective_rules()` recomputes `objective_verdict()` and refuses a disagreeing state or one before the deadline. It does not check the readings' age: only `decide` refuses stale data, until the operating policy has signed storage (O-16) |
| SOD-11 and L140: the developer who wrote the fix never reviews it, and only a review by the venture's QA approves a merge | `may("request_changes")` refuses a fixer | `reviewFix`, once for each round `fix_review_round()` names | `fix_review_by_qa` on `fix_review`, and `fix_review_merge` takes only an approved review |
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

- QA's `decide` on a preview revision calls `checkPreview`, through control's agent tools ([the tools README](../tools/README.md)), on the call's own transaction: the check and its tickets commit with the call's `agent.tool_called` row, or not at all.
- The `synthetic.hourly` cycle runs `hourly` when `SITES_DOMAIN` is set, against `https://<app>.<SITES_DOMAIN>`. Without it the cycle is not scheduled. A failed check rolls the release back through the executor's `/rollback` route and files the `rollbackTickets`.
- `releaseDispatch` runs on control's minute tick. It reserves and issues each approved `deploy.release` and sends the capability to the executor's `/execute`. Its other kinds are in [the dispatch table](../../../docs/spec/03-domain-model.md#dispatch-of-approved-actions): it asks the owner for a purchase or a card change, through authority's `askOwner` (L163). A tick that finds the last dispatch still running does not start another.

The nightly rehearsal runs these on fakes. Its QA release check and release steps run in sessions the runner started on control's release tasks ([the rehearsal runbook](../../../docs/runbooks/rehearsal.md#steps)).

Live steps, the operator's: run QA's release check on a real preview, and the `synthetic.hourly` cycle against a real site, as [the deploy README](../../executor/deploy/README.md#live-steps-operator) lists.

## A venture's container image

The executor builds an [image](../../../docs/spec/18-venture-infrastructure.md#images) from each green commit (lead decision L141). `openReleaseTasks` opens the first `developer.release` of a commit only once `image_build` holds it as `built`, and an agent never names an image: `release.preview` takes the app and the commit, and control takes a `deploy.release`'s image from the preview it names. On its minute tick, `fileFailedBuilds` files one S2 ticket, source `image_build`, for each commit whose build ended `failed`, with the end of the build's log as its evidence.

## The agents' half of the ticket loop

`openReleaseTasks` ([`release-tasks.ts`](release-tasks.ts)) runs on control's minute tick and opens one task for each stage of a ticket that waits on a role (lead decision L122):

| Stage | Task type | Owner | Opened |
|---|---|---|---|
| `new` | `qa.triage_ticket` | the venture's QA, or its GM while it has none | once per ticket |
| `triaged`, an S1 | `developer.fix_s1_ticket`, opened as the S1 is filed | the ticket's owner | due no run while the ticket is `new` ([`due.ts`](../tasks/due.ts)) |
| `triaged`, an S2 to S4 | `developer.fix_ticket` | the ticket's owner | once per `ticket.transitioned` into `triaged`, so again after a reopening |
| `in_review`, with no session on its fix still open | `qa.review_fix` | a QA of the venture that is no fixer of the ticket | once per review its merge request needs: when it enters `in_review`, and when its branch moves after an approval |
| `in_progress`, an S2 to S4 sent back from review | `developer.fix_ticket` | the developer who claimed it | once per `ticket.transitioned` from `in_review`. An S1 gets a new P0 task in the move's own transaction |
| `verifying` | `qa.verify_ticket` | a QA of the venture that is no fixer of the ticket | once per `ticket.transitioned` into `verifying` |

- The session reads its task's ticket with `query`'s `ticket` view ([`ticket.ts`](../tools/ticket.ts)) and moves it with `submit`. `may` in `packages/core/tickets` still decides who may make each move.
- A result is met only once the ticket moved past the task's stage. `judgeRun` asks migration 0066's `ticket_task_problem`, and the migration's trigger refuses an acceptance written by any other path.
- An approved review is work for the executor. `gitlab-work.ts` names it to the dispatch minute as a merge until `fix_review_merge` holds what came of it, and `returnFixes` sends a refused one back to its developer, with the reason, on control's minute tick. A branch that moved on after the review gets another review instead. It also names each closing venture's repository to archive, once its teardown reached it, and asks nothing more of an archived one (L147).
- A move ends the stage task the ticket left behind, `task.cancelled`, unless a run already took it. That run is judged as any other.

## The owner's decision on a company objective

`objectivePort` is what the console's Weekly batch page calls, through control's `/console/objectives.decide` route (L144). It approves the CEO's draft or drops an objective as the owner's role, with the owner's console session on `objective.transitioned`. `approve` and `drop` refuse the owner at any other level. The [inbox](../tasks/README.md) asks each setter for its objective.

## Decisions where the spec is silent

- The metric registry is PR-15b's, [`packages/core/metrics`](../../core/metrics/registry.ts). `propose` refuses a key result whose metric the registry does not define, and writes its metric's row through the registry's `syncRegistry`. `recordReading` appends a `metric_reading` row for one, with the value the registry's `readMetric` computes for the venture as of the reading's time: it takes no value from its caller. Both refuse any other name as `unregistered_metric`. A reading's business is one of its entity's, which a foreign key on `business (id, entity)` holds for every writer.
- `review` is the daily pass, which `control`'s `objectives.daily_review` cycle runs: it stores each registered metric's reading for the company (`business` null, summed over its ventures) and for each venture that is not closed, then stores each key result's reading as of its own deadline for every active objective past its deadline, and decides it. It answers how many readings it stored, what it decided and what it could not.
- The verdict reads each key result's latest reading at or before its own deadline. A reading older than `accountability.kr_data_max_age_days` decides nothing (`no_data`).
- A ticket's owner is the venture's GM until triage. Due times count from filing, and from reopening for a reopened ticket.
- `fixers` holds every role that ever held the ticket's claim, whichever update set it. A reopened ticket keeps them.
- The P0 task is a task of the registered type [`developer.fix_s1_ticket`](../../../task-types/developer/fix_s1_ticket.json), run as `worker` with the `developer` skill, whose input names the ticket and its business. Its result is accepted by the deterministic `ticket.fix` check, and its evaluation set sits beside it, as PR-12a's registry requires. It is held by the ticket's owner and due when the ticket is. A live P0 task is kept. A new one opens only when the last one ended. It stays live through `verifying`, so QA's reopening finds it, and ends, cancelled, when triage lowers the severity or the ticket ends as a duplicate, won't fix or closed. A task has no priority field on this base: PR-12b's scheduler takes a run's priority from its caller, so it requests this type at P0.
- The checkout hold is derived from the tickets and has no `hold` row, because the `hold` table has no scope for one operation of one venture. The executor's checkout record is refused, so the executor sends nothing. The refusal is a database error: mapping it to the executor's `blocked` answer is left to PR-08's executor and PR-10's checkout path.
- A support worker files tickets from support cases. Other workers do not file tickets.

## Left to later pull requests

- Planned tasks citing the key result they serve (G-53's third rule): tasks carry no key result yet.
- No session files a ticket from a customer's mail. `mail.inbound` reads untrusted mail, so it holds no `submit`.
- A venture whose only QA wrote a fix gets no `qa.review_fix` or `qa.verify_ticket` task until it has another QA. The watchdog alerts the GM at the ticket's due time.

## Run and test

| Command | Does |
|---|---|
| `pnpm --filter @theoffice/control-delivery test` | `tsc` |
| `DATABASE_URL=... pnpm --filter @theoffice/control-delivery test:db` | `delivery.db.test.ts`: G-53's key-result rules, an objective nobody marks achieved by hand, SOD-11, G-54's verification and lifecycle, and the S1's P0 task and checkout hold, each through control and directly against the database |
| `DATABASE_URL=... node packages/control/delivery/mutations.ts` | breaks one PR-12d rule at a time in a temporary copy of the repository, in core, the migration, control, the board and its stylesheet, and fails unless the core, delivery or board tests catch each break. `--check` only checks that each target text appears once |
