# Build plan

This plan takes the repository from a spec to a first live pilot. It is a checklist: an owner runs it box by box, and a reviewer audits each box from its evidence. Execution of each pull request starts on the operator's go.

## What changes

The source plan built the whole back office before any money could move, and its exit tests could pass against a control plane that did nothing. This plan changes three things:

- Money paths come first. The treasury vectors prove the sequential rules now. The TLA+ model must pass in PR-01 before any provider is connected.
- Every exit test asserts a positive result as well as a negative one. "Exactly one of two racing purchases commits" replaces "both cannot commit".
- Each component lands no later than the first test that needs it. Build-phase costs are owner-paid (owner decision O-8), so no milestone waits on treasury funds that do not exist yet.

## Pull requests in landing order

| PR | Change | Depends on | May touch | Review-gated |
|---|---|---|---|---|
| PR-00 | Spec, reference model, vectors, TLA+ model, `AGENTS.md`, pstack selection | none | `docs/`, `spec/`, `AGENTS.md`, `.claude/`, `.audit/` | yes |
| PR-01 | CI: vectors, TLC, link check, model-id lint | PR-00 | `.github/`, `tools/`, `spec/treasury/tla/` | no |
| PR-02 | Workspace setup and `packages/core` ids and money | PR-01 | `package.json`, `pnpm-workspace.yaml`, `tsconfig*.json`, `packages/core/` | no |
| PR-03 | Treasury functions in `packages/core`, tested against the vectors | PR-02 | `packages/core/treasury/` | yes |
| PR-04 | Database schema v1, roles and grants | PR-02 | `packages/db/`, `compose.yaml` | yes |
| PR-05 | Treasury on Postgres: atomic reservations, race and replay tests | PR-03, PR-04 | `packages/control/treasury/`, `packages/db/` | yes |
| PR-06 | Ledger, bank CSV import, reconciliation matcher | PR-04 | `packages/control/ledger/`, `packages/db/` | yes |
| PR-07 | Authority: action requests, digests, decisions, holds, owner stop flag, capabilities | PR-05 | `packages/core/authority/`, `packages/control/authority/` | yes |
| PR-08 | Executor: capability checks, recheck, receipts, ambiguous results, stop mode | PR-07 | `packages/executor/` | yes |
| PR-09 | Console v0: approvals, owner exceptions, stop and resume, policy editor | PR-07 | `packages/console/` | yes |
| PR-10 | Merchant processor connector in test mode, with holdbacks | PR-08, PR-06 | `packages/connectors/processor/` | yes |
| PR-11 | Microsoft 365 mail connector and the isolation test | PR-08 | `packages/connectors/m365-mail/` | yes |
| PR-12 | Runner: model gateway, route credit ledger, agent tools, evaluation runner | PR-07 | `packages/runner/` | no |
| PR-13 | Memory: claims, lifecycle, scoped retrieval | PR-04, PR-12 | `packages/control/memory/`, `packages/db/` | no |
| PR-14 | Compliance: cases, playbooks, the launch gate | PR-10, PR-11 | `packages/control/compliance/`, `playbooks/` | yes |
| PR-15 | Research pipeline: experiment registration and the capital review memo | PR-12, PR-06 | `packages/control/research/` | no |
| PR-16 | Office view and timeline | PR-09 | `packages/console/office/` | yes |
| PR-17 | Full rehearsal in test systems, with stop and restore drills | PR-01 to PR-16 | `rehearsal/`, `docs/runbooks/` | yes |
| PR-18 | First live pilot runbook | PR-17 | `docs/runbooks/` | yes |

```
PR-00 ─ PR-01 ─ PR-02 ─┬─ PR-03 ─┐
                       └─ PR-04 ─┼─ PR-05 ─ PR-07 ─┬─ PR-08 ─┬─ PR-10 ─┐
                                 │                 │         └─ PR-11 ─┼─ PR-14 ─┐
                                 └─ PR-06 ─────────┼───────────────────┘         │
                                                   ├─ PR-09 ─ PR-16 ─────────────┤
                                                   └─ PR-12 ─┬─ PR-13 ───────────┤
                                                             └─ PR-15 ───────────┴─ PR-17 ─ PR-18
```

PR-03 and PR-04 can run in parallel. PR-06 can run alongside PR-05. PR-09, PR-11 and PR-12 can run in parallel once their parents land. Parallel PRs touch separate directories. Two PRs that both need `packages/db/` migrations land in order: PR-04, PR-05, PR-06, PR-13.

The review-gated PRs change money, authority, security or an owner interaction. Each waits for the operator's review before merge.

## Milestones

| Milestone | PRs | Exit test |
|---|---|---|
| 0. Builder environment | PR-00, PR-01 | A fresh builder session passes the first-run check in `AGENTS.md`. CI is green on the vectors and the TLA+ model. |
| 1. Control plane kernel | PR-02 to PR-09 | Exactly one of two racing purchases commits. A replayed debit changes free cash once. No role can raise its own limit. Killing a job releases or settles its reservation. The owner stop blocks every new capability. |
| 2. Back office | PR-10, PR-11 | A test-mode sale, fee, payout and refund reconcile end to end. Business A reads its own mailbox and is denied B's, the owner's and the recovery mailbox. A duplicated webhook posts once. |
| 3. Rehearsal | PR-12 to PR-17 | The whole venture runs in test systems, from research memo to financial close. The owner stop drill shows zero provider calls after the stop. A restore drill reconciles before writes resume. |
| 4. First live pilot | PR-18 | An unrelated customer pays, gets the service, and appears in reconciled books. The GM reports all-in contribution and explains the cash difference. |

## PR-00: Spec and reference model

- [ ] Depends on: nothing.
- [ ] Files: `docs/spec/`, `docs/source/`, `spec/treasury/`, `spec/research/`, `AGENTS.md`, `.claude/settings.json`, `.audit/spec-v1.tsv`.
- [ ] Change: the spec in this directory, the treasury reference model and its vectors, the TLA+ reservation model, the experiment power script, the builder instructions.
- [ ] Result: `node spec/treasury/vectors.ts` prints `ok: 19 scenarios, 114 steps, invariants held`.
- [ ] Unit: the vectors pass, and `spec/treasury/mutations.sh` shows that each of its 13 mutations of `model.ts` fails them.
- [ ] Live: `node spec/research/power.ts --example` prints the table in [research](10-research-and-ventures.md).
- [ ] Perf: none. Nothing here runs in production.
- [ ] Not yet verified: `spec/treasury/tla/check.sh` has not run. PR-01 runs it.

## PR-01: Continuous integration

- [ ] Depends on: PR-00.
- [ ] Files: `.github/workflows/ci.yml`, `tools/check-links.ts`, `tools/lint-model-ids.ts`, `spec/treasury/tla/`.
- [ ] Change: CI runs the vectors, `spec/treasury/mutations.sh`, `spec/treasury/tla/check.sh` with a cached TLC jar, a relative-link check over `docs/`, and a lint that fails on model identifiers in committed files.
- [ ] Result: a pull request shows five checks.
- [ ] Unit: each check fails on a planted defect. Plant a broken link, an edited `vectors.json` and a model id, then revert each.
- [ ] Live: `check.sh` prints `ok` for all three configurations. The safe one passes, and each unsafe one breaks its named rule. Record the TLC state counts in the PR. The model has never run, so expect fixes beyond syntax. A change to what the model means, such as a new action or a changed rule, needs the operator's review even though this PR is otherwise not review-gated.
- [ ] Perf: CI wall time under 5 minutes, baseline recorded on the first run.

## PR-02: Workspace setup

- [ ] Depends on: PR-01.
- [ ] Files: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `packages/core/`.
- [ ] Change: a pnpm workspace with strict TypeScript. `packages/core` gets branded ids with the prefixes in the [domain model](03-domain-model.md), `Cents`, and parse functions at each boundary.
- [ ] Result: `pnpm test` runs and passes on an empty suite plus the id tests.
- [ ] Unit: a `BusinessId` passed where a `TaskId` is expected fails to compile, and a compile-time test checks it.
- [ ] Live: CI runs `pnpm test`.
- [ ] Perf: none.

## PR-03: Treasury functions in core

- [ ] Depends on: PR-02.
- [ ] Files: `packages/core/treasury/`.
- [ ] Change: port `spec/treasury/model.ts` into typed production code. The policy is parsed from signed JSON at the boundary.
- [ ] Result: the core test suite replays every trace in `spec/treasury/vectors.json`.
- [ ] Unit: all 114 steps match outcome and derived values. The 13 mutations in `spec/treasury/mutations.sh`, adapted to the port, each fail the suite.
- [ ] Live: none. This is pure code.
- [ ] Perf: none.

## PR-04: Database schema v1

- [ ] Depends on: PR-02.
- [ ] Files: `packages/db/`, `compose.yaml`.
- [ ] Change: tables for the records in the [domain model](03-domain-model.md). Four database roles with grants. `event` is insert-only for every role. A deferred constraint makes each journal entry balance. The approver differs from the requester by check constraint.
- [ ] Result: `docker compose up db` and `pnpm db:migrate` give an empty schema.
- [ ] Unit: as `office_runner`, an insert into `reservation` fails. As any role, an `UPDATE event` fails. An unbalanced journal entry fails at commit. A decision whose approver is its requester fails.
- [ ] Live: the migration runs on a fresh database and on one restored from a dump of the previous migration.
- [ ] Perf: none.

## PR-05: Treasury on Postgres

- [ ] Depends on: PR-03, PR-04.
- [ ] Files: `packages/control/treasury/`, `packages/db/migrations/`.
- [ ] Change: `reserve`, `settle`, `release` and `review` as transactions. A reservation is one conditional `UPDATE ... WHERE remaining >= $amount` per envelope and ceiling. Event ids are unique keys, so a replay is a no-op.
- [ ] Result: the vectors replay against the database and match the core results.
- [ ] Unit: 50 runs of two concurrent connections racing for the last $15 with $10 each. Every run commits exactly one. A replayed settlement leaves free cash unchanged and returns `duplicate`. A $25 monthly service reserves `forecast_horizon_months` times $25, and posting a month's charge settles one month and reserves the next. The reference model does not cover this rule, so these tests are its first check.
- [ ] Live: a script kills the control process between reserve and settle, then restarts it. The reservation is then released or settled, never left open with no task.
- [ ] Perf: reservation latency at 20 concurrent requests on the dev database. Record p50 and p95 as the baseline. A later PR that raises p95 by 50% fails.

## PR-06: Ledger and reconciliation

- [ ] Depends on: PR-04.
- [ ] Files: `packages/control/ledger/`, `packages/db/migrations/`.
- [ ] Change: journal posting, reversal, period lock, the launch chart of accounts, a bank CSV import as the first feed, and the two match chains in [treasury](05-treasury.md).
- [ ] Result: importing a fixture statement posts the opening deposit as owner financing, matches a settled reservation, and leaves an unknown debit in suspense with an owner and a deadline.
- [ ] Unit: importing the same statement twice posts once. A posting into a closed period fails. A correction is a reversal plus a new entry.
- [ ] Live: a statement exported from the real bank, with its numbers redacted, parses.
- [ ] Perf: none.

## PR-07: Authority

- [ ] Depends on: PR-05.
- [ ] Files: `packages/core/authority/`, `packages/control/authority/`.
- [ ] Change: typed action requests with registry-resolved destinations, canonical digests, decisions, routing, holds, the owner stop flag and Ed25519 capabilities.
- [ ] Result: a request moves through `pending_approval`, `approved`, `ready` and `executing` in a test, with an event at each step.
- [ ] Unit: changing any field of an approved request changes its digest, and the old approval does not cover it. A GM's own request routes to the next approver. A role cannot change a delegation or policy. The triggering role cannot release a hold. A request bounced twice for the same field escalates. A request at the hop cap becomes an owner exception.
- [ ] Live: none until PR-08.
- [ ] Perf: none.

## PR-08: Executor

- [ ] Depends on: PR-07.
- [ ] Files: `packages/executor/`.
- [ ] Change: capability verification, the nonce check, `recheck`, the stop flag check, receipts, and `ambiguous` handling with lookup by idempotency key. A fake provider loses responses and charges late on purpose.
- [ ] Result: a purchase against the fake provider settles, and its receipt links to the capability.
- [ ] Unit: a timed-out purchase executes exactly once across 100 runs with random lost responses. A capability runs once. A tampered request fails the digest check. A purchase under an owner stop never reaches the fake provider.
- [ ] Live: replay each TLA+ counterexample path from PR-01 against the executor with the fake provider. The safe design blocks each one.
- [ ] Perf: none.

## PR-09: Console v0

- [ ] Depends on: PR-07.
- [ ] Files: `packages/console/`.
- [ ] Change: Entra sign-in for the owner, the portfolio cash view, the approvals inbox, the owner exceptions inbox, stop and resume, and the policy editor with side-by-side preview and a passkey signature.
- [ ] Result: the owner signs in, sees free cash and the envelopes, approves a request, and stops and resumes a business.
- [ ] Unit: a policy version with shares that do not sum to 10,000 is refused. Each preview number matches `derive` for the same state.
- [ ] Live: drive the console with Playwright through approve, stop and policy change, with screenshots in the PR.
- [ ] Perf: the approvals inbox loads in under 1 second with 500 open requests.

## PR-10: Merchant processor connector

- [ ] Depends on: PR-08, PR-06.
- [ ] Files: `packages/connectors/processor/`.
- [ ] Change: hosted checkout, webhook verification and deduplication, refunds to the original charge only, payouts, billing pause, and holdback obligations on each sale.
- [ ] Result: in test mode, a sale, a payout and a refund appear in the ledger and reconcile.
- [ ] Unit: a duplicated webhook posts once. A refund request naming any destination other than the original charge is rejected before the provider call. A sale opens a refund holdback at `holdbacks.refund_window_share_bps` and a dispute holdback at `holdbacks.dispute_share_bps`, and each releases on its date. The reference model takes holdbacks as given obligations, so these tests are the first check of their amounts.
- [ ] Live: run the full test-mode flow against the provider's sandbox.
- [ ] Perf: none.

## PR-11: Microsoft 365 mail connector

- [ ] Depends on: PR-08.
- [ ] Files: `packages/connectors/m365-mail/`, `docs/runbooks/m365-bootstrap.md`.
- [ ] Change: a per-business app with an Exchange RBAC for Applications scope, change notifications with delta recovery, and outbound footers.
- [ ] Result: mail to the business's shared mailbox opens a task, and an approved reply sends.
- [ ] Unit: a reply to a recipient outside the data-flow table is rejected before the provider call.
- [ ] Live: in the real tenant, business A's app reads A's mailbox, and is denied B's mailbox, the owner mailbox and the recovery mailbox. Record the commands and outputs. This test also settles the open question on exclusive scopes for service principals.
- [ ] Perf: none.

## PR-12: Runner and model gateway

- [ ] Depends on: PR-07.
- [ ] Files: `packages/runner/`, `roles/`, `evals/`.
- [ ] Change: the model registry, a credit ledger per provider route, worst-case reservation per call, the five agent tools, role definitions as versioned files, and an evaluation runner.
- [ ] Result: a GM daily review runs on a fixture venture and files a report.
- [ ] Unit: a call that would exceed its route's balance queues instead of running. Two routes never pool. With paid fallback off, an exhausted route spends zero cash.
- [ ] Live: one real call per route, with its reported usage reconciled to the reservation.
- [ ] Perf: gateway overhead per call under 50 milliseconds, excluding the provider.

## PR-13: Memory

- [ ] Depends on: PR-04, PR-12.
- [ ] Files: `packages/control/memory/`, `packages/db/migrations/`.
- [ ] Change: claims, their lifecycle, row-level security, and `pgvector` retrieval filtered before the similarity search.
- [ ] Result: a GM retrieves a verified lesson published in the portfolio scope.
- [ ] Unit: current retrieval returns the verified claim and omits the proposed, contested, expired and withdrawn ones. Business B's GM cannot retrieve business A's venture-scope claims, even with an exact text match.
- [ ] Live: none until PR-17.
- [ ] Perf: retrieval p95 under 200 milliseconds at 10,000 claims.

## PR-14: Compliance and the launch gate

- [ ] Depends on: PR-10, PR-11.
- [ ] Files: `packages/control/compliance/`, `playbooks/`.
- [ ] Change: cases, playbooks with tests, and the launch gate from [legal and compliance](11-legal-compliance.md).
- [ ] Result: checkout stays blocked until every launch gate check passes.
- [ ] Unit: each gate check fails on a fixture that breaks it, such as a checkout without renewal consent or an email without a postal address.
- [ ] Live: counsel confirms each cited source and its current text. Record who confirmed it and when.
- [ ] Perf: none.

## PR-15: Research pipeline

- [ ] Depends on: PR-12, PR-06.
- [ ] Files: `packages/control/research/`.
- [ ] Change: idea and experiment records, the registration check using the power calculation, the forecast archive owned by the Controller, and the capital review memo.
- [ ] Result: the research lead registers the example experiment, and the CEO receives a ranked memo that includes holding cash.
- [ ] Unit: an experiment with a false-pass or false-fail rate above 20% is refused. Research cannot edit an archived forecast.
- [ ] Live: none until PR-17.
- [ ] Perf: none.

## PR-16: Office view

- [ ] Depends on: PR-09.
- [ ] Files: `packages/console/office/`.
- [ ] Change: event projections, the room map, the timeline table and keyboard navigation.
- [ ] Result: replaying a fixture event stream shows the handoffs in order.
- [ ] Unit: a handoff animates only when its event exists. The map and the table show the same tasks.
- [ ] Live: screenshots of the map and the table during a replay, plus a keyboard-only walkthrough.
- [ ] Perf: projection lag under 2 seconds from event commit to screen at 10 events per second.

## PR-17: Rehearsal

- [ ] Depends on: PR-01 to PR-16.
- [ ] Files: `rehearsal/`, `docs/runbooks/`.
- [ ] Change: a scripted rehearsal in test systems that runs a research memo with a competing recommendation, a pilot, signup, a charge, a refund, a turnaround, a wind-down, the close, a memory review and an office replay.
- [ ] Result: the rehearsal report shows every step with its evidence.
- [ ] Unit: none beyond the PRs it uses.
- [ ] Live: the end-to-end sale, fee, payout and refund reconcile. The owner stop drill shows zero provider calls after the stop timestamp, other than stop-runbook actions. A point-in-time restore followed by reconciliation passes before writes resume. A wind-down keeps refunds and records.
- [ ] Perf: none.

## PR-18: First live pilot

- [ ] Depends on: PR-17, and the owner decisions O-1 to O-12 recorded.
- [ ] Files: `docs/runbooks/first-pilot.md`.
- [ ] Change: the runbook the owner follows to fund the entity, connect the providers and launch one low-fixed-cost offer with a capped tranche.
- [ ] Result: the first milestone in the [charter](01-charter.md).
- [ ] Live: an unrelated customer pays, receives the service and appears in reconciled books.

## What stays unproven

- The TLA+ model has not been run. PR-01 runs it.
- Every infrastructure price is unverified, and so is every OpenAI subscription claim. Price them at bootstrap.
- Whether Exchange exclusive scopes apply to service principals. PR-11 settles it in the real tenant.
- The legal citations in the launch gate came from search summaries. PR-14 has counsel confirm them.
