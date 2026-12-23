# Build plan

This plan takes the repository from a spec to a first live pilot. It is a checklist: an owner runs it box by box, and a reviewer audits each box from its evidence. Execution of each pull request starts on the operator's go.

## What changes

The source plan built the whole back office before any money could move, and its exit tests could pass against a control plane that did nothing. This plan changes four things:

- Money paths come first. The treasury vectors prove the sequential rules now. The TLA+ model must pass in PR-01 before any provider is connected.
- Every exit test asserts a positive result as well as a negative one. "Exactly one of two racing purchases commits" replaces "both cannot commit".
- Each component lands no later than the first test that needs it. Build-phase costs are the owner's: builders use the owner's plans, and development, CI and the rehearsal run in Docker. No milestone waits on treasury funds that do not exist yet. Hosting becomes a company cost at PR-18, under owner decision O-8.
- The company runs as a loop. Plain code checks its liveness, and a nightly rehearsal gates every deploy. See the [operating loop](14-operating-loop.md).
- Rules are gates, not reminders. The [gate register](15-gates.md) assigns each gate to a PR, and a PR is not done until the tests of the gates it owns pass.

## Pull requests in landing order

| PR | Change | Depends on | May touch | Review-gated |
|---|---|---|---|---|
| PR-00 | Spec, reference model, vectors, TLA+ model, `AGENTS.md`, pstack selection | none | `docs/`, `spec/`, `AGENTS.md`, `.claude/`, `.audit/` | yes |
| R-01 | Research memo template, then owner-run screening | PR-00 | `research/` | no |
| PR-01 | CI: vectors, mutations, TLC, link check, model-id lint | PR-00 | `.github/`, `tools/`, `spec/treasury/tla/` | no |
| PR-02 | Workspace setup and `packages/core` ids and money | PR-01 | `package.json`, `pnpm-workspace.yaml`, `tsconfig*.json`, `pnpm-lock.yaml`, `.gitignore`, `packages/core/` | no |
| PR-03 | Treasury functions in `packages/core`, tested against the vectors | PR-02 | `packages/core/treasury/` | yes |
| PR-04 | Database schema v1, roles and grants | PR-02 | `packages/db/`, `compose.yaml`, `package.json`, `pnpm-lock.yaml` | yes |
| PR-05 | Treasury on Postgres: atomic reservations, race and replay tests | PR-03, PR-04 | `packages/control/treasury/`, `packages/db/`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.github/workflows/ci.yml`, `.github/CODEOWNERS`, `docs/spec/07-security.md`, `docs/spec/03-domain-model.md`, `docs/spec/17-audit-and-transcripts.md`, `spec/policy/operating.launch.json` | yes |
| PR-06 | Ledger, bank CSV import, reconciliation matcher | PR-04 | `packages/control/ledger/`, `packages/db/`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.github/workflows/ci.yml`, `.github/CODEOWNERS`, `docs/spec/03-domain-model.md`, `docs/spec/05-treasury.md`, `docs/spec/07-security.md`, `docs/spec/17-audit-and-transcripts.md`, `spec/policy/operating.launch.json`, `roles/controller/SKILL.md`, `docs/spec/14-operating-loop.md`, `roles/ceo/SKILL.md` | yes |
| PR-07 | Authority: action requests, digests, decisions, holds, owner stop flag, capabilities | PR-05 | `packages/core/authority/`, `packages/control/authority/`, `packages/db/`, `packages/control/ledger/`, `pnpm-lock.yaml`, `docs/spec/03-domain-model.md`, `docs/spec/07-security.md` | yes |
| PR-07a | Standing authorizations | PR-07 | `packages/core/authority/`, `packages/control/authority/`, `packages/db/`, `docs/spec/14-operating-loop.md`, `roles/ceo/SKILL.md`, `.github/CODEOWNERS` | yes |
| PR-08 | Executor: capability checks, recheck, receipts, ambiguous results, stop mode | PR-07 | `packages/executor/`, `packages/core/connector/`, `packages/control/treasury/` | yes |
| PR-09 | Console v0: approvals, the owner's weekly batch, standing authorizations, stop and resume, policy editor | PR-07a | `packages/console/`, `packages/control/authority/authority.ts`, `packages/control/authority/authority.db.test.ts`, `packages/control/authority/start.ts`, `packages/control/authority/passkey.ts`, `packages/control/authority/README.md`, `packages/control/treasury/treasury.ts`, `packages/executor/executor.db.test.ts`, `packages/core/authority/owner-key.ts`, `packages/core/authority/owner-key.test.ts`, `packages/core/authority/soft-passkey.ts`, `packages/core/authority/signed.ts`, `packages/core/authority/owner-decisions.ts`, `packages/core/authority/evidence.test.ts`, `packages/core/treasury/signed-policy.ts`, `packages/core/treasury/policy.test.ts`, `packages/core/treasury/mutations.ts`, `packages/db/migrations/0012_console.sql`, `packages/db/grants.json`, `packages/db/grants.sql`, `pnpm-lock.yaml`, `.github/CODEOWNERS`, `docs/spec/plan.json`, `docs/spec/13-build-plan.md` | yes |
| PR-09b | Infrastructure change plans and the review board | PR-07, PR-09 | `packages/core/infra/`, `packages/control/infra/` | yes |
| PR-09a | Loop cycles, the mail subscription cycle, the executor entry for the mail connector's inbound calls and its public endpoints, watchdog and dead-man's switch | PR-06, PR-09, PR-10, PR-11 | `packages/control/loop/`, `packages/db/`, `infra/deadman/`, `packages/executor/` | yes |
| PR-09c | Audit job: segments, verification, provider reconciliation, the transcript store and its purge | PR-09a, PR-08, PR-12, PR-10, PR-12d, PR-14 | `packages/audit/`, `infra/audit/`, `packages/db/`, `packages/console/audit/` | yes |
| PR-10 | Merchant processor connector in test mode, with holdbacks | PR-08, PR-06 | `packages/connectors/processor/`, `packages/core/connector/`, `packages/executor/`, `packages/control/ledger/`, `packages/control/authority/`, `packages/db/`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.github/CODEOWNERS`, `docs/spec/02-architecture.md`, `docs/spec/05-treasury.md`, `docs/spec/07-security.md`, `docs/spec/08-connectors.md`, `docs/spec/13-build-plan.md`, `docs/spec/15-gates.md`, `docs/spec/17-audit-and-transcripts.md`, `docs/spec/plan.json`, `docs/spec/README.md`, `packages/core/authority/`, `docs/spec/14-operating-loop.md` | yes |
| PR-11 | Microsoft 365 mail connector and the isolation test | PR-08 | `packages/connectors/m365-mail/`, `docs/runbooks/m365-bootstrap.md`, `packages/core/authority/action.ts`, `packages/executor/`, `packages/control/authority/`, `packages/db/`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `packages/control/ledger/mutations.ts` | yes |
| PR-11a | SendGrid new-message sender, including G-23's confirmation link | PR-08, PR-11 | `packages/connectors/sendgrid/`, `packages/control/authority/` | yes |
| PR-12 | Runner: headless Claude Code and Codex sessions, the plan-usage ledger, account switching, agent tools, evaluation runner, and schedules the processor backfill in the feed cycle | PR-07 | `packages/runner/`, `packages/control/tools/`, `roles/`, `evals/`, `evaluations/` | no |
| PR-12a | Task-type registry and the automation ladder | PR-12 | `packages/core/tasks/`, `packages/control/tasks/`, `task-types/`, `packages/db/` | no |
| PR-12b | Scheduler: priority classes, briefings, off-peak work, caps | PR-12a | `packages/runner/scheduler/`, `packages/control/briefings/` | no |
| PR-12c | Staffing: worker hires, staffing allowances, routing with the Controller's input | PR-12a | `packages/core/staffing/`, `packages/control/staffing/`, `packages/db/` | yes |
| PR-12d | Objectives, tickets and the venture board | PR-12a, PR-09 | `packages/core/objectives/`, `packages/core/tickets/`, `packages/control/delivery/`, `packages/console/board/` | no |
| PR-12f | Accountability: detection, follow-ups and escalation | PR-09a, PR-12c, PR-12d | `packages/core/accountability/`, `packages/control/accountability/` | no |
| PR-12h | Internal GitLab: the instance, the company network, on-demand start and stop, backups, patching, runners | PR-09b, PR-08 | `infra/gitlab/`, `infra/ventures/`, `packages/connectors/gitlab/`, `packages/executor/infra/` | yes |
| PR-12g | Provisioning plans, onboarding packets and the subscription register | PR-09b, PR-12d, PR-06 | `packages/core/provisioning/`, `packages/control/provisioning/`, `packages/db/` | yes |
| PR-12e | Venture delivery: repositories, developer sandboxes, CI, runners, releases, synthetic checks | PR-12d, PR-08, PR-12h | `packages/runner/sandbox/`, `packages/executor/deploy/`, `packages/control/delivery/`, `packages/control/checks/`, `rehearsal/checks/` | yes |
| PR-13 | The brain: claim files, the publisher, the `brain` worker with Faiss and keyword search | PR-07, PR-12 | `packages/control/brain/`, `packages/brain/`, `infra/brain/` | yes |
| PR-13a | Company library: item cards, reuse before create, versions and update tasks | PR-13, PR-12a, PR-12h, PR-14 | `packages/control/library/`, `packages/core/library/`, `packages/core/tasks/`, `packages/executor/`, `packages/connectors/gitlab/` | yes |
| PR-14 | Compliance: cases, playbooks, the launch gate | PR-10, PR-11 | `packages/control/compliance/`, `playbooks/` | yes |
| PR-15 | Research pipeline: experiment registration, memo import, the capital review memo | PR-12a, PR-06 | `packages/control/research/` | no |
| PR-15b | Venture lifecycle: transition guards, the automatic `watch` trigger, close checks, the metric registry | PR-15, PR-10, PR-09a | `packages/core/ventures/`, `packages/control/ventures/`, `packages/core/metrics/`, `spec/ventures/` | yes |
| PR-15c | Research team: specialty task types, idea and pattern cards, model records, the simulation runner | PR-15, PR-12a, PR-12c | `packages/control/research/`, `task-types/research/`, `packages/runner/simulation/` | no |
| PR-15a | Improvement backlog and the weekly improvement review | PR-12a, PR-09a | `packages/control/improvement/`, `packages/db/` | no |
| PR-16 | Office view and timeline | PR-09 | `packages/console/office/` | yes |
| PR-17 | Nightly rehearsal in test systems, with stop and restore drills, a deploy gate, and the executor's vault binding and HTTPS transports, which throw a provider's error answer as `{status, code}` | every PR above except R-01 | `rehearsal/`, `.github/workflows/`, `docs/runbooks/`, `packages/executor/` | yes |
| PR-06a | Automatic bank feed: the read-only Mercury connector, the `bank.feed` cycle, and the Controller's suspense task | PR-17 | `packages/connectors/mercury/`, `packages/core/connector/`, `packages/executor/`, `packages/control/ledger/`, `packages/control/loop/`, `packages/control/tools/`, `packages/console/`, `packages/db/`, `task-types/controller/`, `rehearsal/`, `docs/runbooks/`, `pnpm-lock.yaml` | yes |
| PR-18a | The deploy workflow's live steps: OpenID Connect sign-in to Azure, the office image built and pushed by commit, and an update of each Container Apps app to its digest | PR-17 | `.github/workflows/deploy.yml`, `.github/workflows/images.yml`, `images/` | yes |
| PR-18 | First live pilot runbook | PR-17, after seven passing nights in a row, and PR-18a | `docs/runbooks/` | yes |

PRs in the same wave can run in parallel. Each touches its own directories.

| Wave | PRs |
|---|---|
| 1 | PR-01. R-01 starts here and runs alongside every later wave. |
| 2 | PR-02 |
| 3 | PR-03, PR-04 |
| 4 | PR-05, PR-06 |
| 5 | PR-07 |
| 6 | PR-07a, PR-08, PR-12 |
| 7 | PR-09, PR-10, PR-11, PR-12a, PR-13 |
| 8 | PR-09a, PR-09b, PR-11a, PR-12b, PR-12c, PR-12d, PR-14, PR-15, PR-16 |
| 9 | PR-09c, PR-12f, PR-12g, PR-12h, PR-15a, PR-15b, PR-15c |
| 10 | PR-12e, PR-13a |
| 11 | PR-17 |
| 12 | PR-18a |
| 13 | PR-18 |

Database migrations land in wave order. Within a wave, the second PR to merge rebases its migration onto the first.

The review-gated PRs change money, authority, security or an owner interaction. Each waits for the operator's review before merge.

## Milestones

| Milestone | PRs | Exit test |
|---|---|---|
| 0. Builder environment | PR-00, PR-01 | A fresh builder session passes the first-run check in `AGENTS.md`. CI is green on the vectors, the mutations and the TLA+ model. |
| 1. Control plane kernel | PR-02 to PR-09a | Exactly one of two racing purchases commits. A replayed debit changes free cash once. No role can raise its own limit. Killing a job releases or settles its reservation. The owner stop blocks every new capability. A standing authorization approves a covered request and refuses one outside its caps. A missed cycle raises an alert, and stopping the control plane makes the dead-man's switch email the owner. |
| 2. Back office | PR-10, PR-11 | A test-mode sale, fee, payout and refund reconcile end to end. Business A reads its own mailbox and is denied B's, the owner's and the recovery mailbox. A duplicated webhook posts once. |
| 3. Rehearsal | PR-09c, PR-12 to PR-17 | The nightly rehearsal passes seven nights in a row: the whole venture, from research memo to financial close, with every cycle on time. The owner stop drill shows zero provider calls after the stop. A restore drill reconciles before writes resume. |
| 4. First live pilot | PR-18 | An unrelated customer pays, gets the service, and appears in reconciled books. The GM reports all-in contribution and explains the cash difference. |

## R-01: Research track

- [ ] Depends on: PR-00.
- [ ] Files: `research/README.md` for the memo template, then one `research/<idea>.md` per idea.
- [ ] Change: the memo template from the [operating loop](14-operating-loop.md#research-starts-before-the-platform). The owner then runs screening in sessions the owner starts and directs.
- [ ] Result: by the time PR-17 passes, at least 10 screened ideas and 3 modeled ideas with registered tests.
- [ ] Unit: each memo has every template field. Each proposed test cites its `spec/research/power.ts` error rates, and both are at most 20%.
- [ ] Live: none. Screening spends no cash.
- [ ] Perf: none.

## PR-00: Spec and reference model

- [ ] Depends on: nothing.
- [ ] Files: `docs/spec/`, `docs/source/`, `spec/treasury/`, `spec/research/`, `spec/audit/`, `spec/provisioning/`, `spec/library/`, `roles/`, `AGENTS.md`, `.claude/settings.json`, `.audit/spec-v1.tsv`.
- [ ] Change: the spec in this directory, the treasury reference model and its vectors, the TLA+ reservation model, the experiment power script, the builder instructions.
- [ ] Result: `node spec/treasury/vectors.ts` prints `ok: 41 scenarios, 324 steps, invariants held`.
- [ ] Unit: the vectors pass, and `node spec/treasury/mutations.ts` shows that each of its 66 mutations of `model.ts` fails them. `node spec/audit/check.ts` passes, and `node spec/audit/mutations.ts` shows each of its 20 mutations caught.
- [ ] Live: `node spec/research/power.ts --example` prints the table in [research](10-research-and-ventures.md), and `node spec/policy/check.ts` passes.
- [ ] Perf: none. Nothing here runs in production.
- [x] Verified in PR-01: CI runs `spec/treasury/tla/check.sh`. The safe configuration passes with 189 distinct states, and each unsafe variant breaks its named rule.

## PR-01: Continuous integration

- [ ] Depends on: PR-00.
- [ ] Files: `.github/workflows/ci.yml`, `tools/check-links.ts`, `tools/lint-model-ids.ts`, `spec/treasury/tla/`.
- [ ] Change: CI runs the vectors, `node spec/treasury/mutations.ts`, `node spec/policy/check.ts`, `node spec/loop/check.ts`, `node spec/research/simulate.ts --check`, `node spec/roles/lint.ts`, `node spec/audit/check.ts`, `node spec/audit/mutations.ts`, `node spec/provisioning/check.ts`, `node spec/library/check.ts`, `spec/treasury/tla/check.sh` with a cached TLC jar, a relative-link check over `docs/`, and gates G-01 to G-06 from the [gate register](15-gates.md): the path-based review gate, the spec-and-code check, the PR lint, the secret scan, the first-run check script and the model-id lint.
- [ ] Result: a pull request shows one check per gate above.
- [ ] Unit: each check fails on a planted defect. Plant a broken link, an edited `vectors.json` and a model id, then revert each.
- [ ] Live: `check.sh` prints `ok` for all three configurations. The safe one passes, and each unsafe one breaks its named rule. Record the TLC state counts in the PR. The model has never run, so expect fixes beyond syntax. A change to what the model means, such as a new action or a changed rule, needs the operator's review even though this PR is otherwise not review-gated.
- [ ] Perf: CI wall time under 5 minutes, baseline recorded on the first run.
- Note (I27): CI type-checks `tools/*.ts` with `tools/tsconfig.json`.

## PR-02: Workspace setup

- [ ] Depends on: PR-01.
- [ ] Files: `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.gitignore`, `tsconfig.base.json`, `packages/core/`.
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
- [ ] Unit: all 324 steps match outcome and derived values. The 66 mutations in `spec/treasury/mutations.ts`, adapted to the port, each fail the suite.
- [ ] Live: none. This is pure code.
- [ ] Perf: none.

## PR-04: Database schema v1

- [ ] Depends on: PR-02.
- [ ] Files: `packages/db/`, `compose.yaml`, the root `package.json` for the `db:migrate` script, and `pnpm-lock.yaml` for the new package's entry.
- [ ] Change: tables for the records in the [domain model](03-domain-model.md). Five database roles with grants: `office_runner`, `office_control`, `office_executor`, `office_console` and `office_audit`. `event` is written only through `append_event()`, which picks the event's chain, accounting or general, and assigns its `seq`, `prev_hash` and `hash` in that chain, as [audit](17-audit-and-transcripts.md) describes. No role has `UPDATE`, `DELETE` or `TRUNCATE` on it, a trigger refuses them, and its owner is a role no process logs in as. A deferred constraint makes each journal entry balance. The approver differs from the requester by check constraint.
- [ ] Result: `docker compose up db` and `pnpm db:migrate` give an empty schema.
- [ ] Unit: as `office_runner`, an insert into `reservation` fails. As any role, `UPDATE event`, `DELETE FROM event` and `TRUNCATE event` fail. The database's hash function, applied to the fixture rows of `spec/audit/check.ts` stored with every envelope field, reproduces its two golden hashes. `append_event()` assigns `at` and `actor` itself, so the golden test hashes stored rows. `restore_events()` refuses every caller but `office_audit`, and refuses while writes are open. An unbalanced journal entry fails at commit. A decision whose approver is its requester fails.
- [ ] Live: the migration runs on a fresh database and on one restored from a dump of the previous migration.
- [ ] Perf: none.

## PR-05: Treasury on Postgres

- [ ] Depends on: PR-03, PR-04.
- [ ] Files: `packages/control/treasury/`, `packages/db/migrations/`, `packages/db/grants.json` and `grants.sql` for the new tables, `docs/spec/07-security.md` for their who-writes rows, `pnpm-workspace.yaml` and `pnpm-lock.yaml` for the new package and its `pg` driver, `.github/workflows/ci.yml` to run every package's `test:db`, `.github/CODEOWNERS`, which `tools/plan.ts` regenerates, and the event list in `docs/spec/03-domain-model.md`, `accounting_event_types` in `spec/policy/operating.launch.json` and its row in `docs/spec/17-audit-and-transcripts.md`, which put the bank feed's inputs on the accounting chain.
- [ ] Change: `reserve`, `settle`, `release` and `review` as transactions. A reservation is one conditional `UPDATE` per envelope and ceiling, which fails when the amount would overdraw it. A ceiling draws through `used_cents` only. Event ids are unique keys, so a replay is a no-op.
- [ ] Envelopes: the migration that adds the envelope table also adds its row to [who writes each table](07-security.md#who-writes-each-table) and its grant to `packages/db/grants.json`, and `node packages/db/grants.ts --check` passes.
- [ ] Lock order: `append_event()` locks both chain heads, accounting first, and holds them until commit, as [audit](17-audit-and-transcripts.md#how-the-trail-resists-tampering) says. A transaction calls it, or `lock_chain_heads()`, which takes the heads the same way, before it locks any envelope, ceiling or reservation row, so it never waits for a chain head while it holds one of those rows. A unit test runs two such transactions that take their rows in opposite orders and gets no `40P01`.
- [ ] Result: the vectors replay against the database and match the core results.
- [ ] Unit: 50 runs of two concurrent connections racing for the last $15 with $10 each. Every run commits exactly one. A replayed settlement leaves free cash unchanged and returns `duplicate`. A $25 monthly service reserves `forecast_horizon_months` times $25, and posting a month's charge settles one month and reserves the next. The reference model does not cover this rule, so these tests are its first check.
- [ ] Live: a script kills the control process between reserve and settle, then restarts it. The reservation is then released or settled, never left open with no task.
- [ ] Perf: reservation latency at 20 concurrent requests on the dev database. Record p50 and p95 as the baseline. A later PR that raises p95 by 50% fails.

## PR-06: Ledger and reconciliation

- [ ] Depends on: PR-04.
- [ ] Files: `packages/control/ledger/`, `packages/db/`, `pnpm-workspace.yaml` and `pnpm-lock.yaml` for the new package, the `Database schema` job in `.github/workflows/ci.yml` and the generated `.github/CODEOWNERS`, the ledger rows and event types in `docs/spec/03-domain-model.md`, `docs/spec/05-treasury.md`, `docs/spec/07-security.md`, `docs/spec/17-audit-and-transcripts.md` and `spec/policy/operating.launch.json`.
- [ ] Change: journal posting, reversal, period lock, the launch chart of accounts, a bank CSV import as the first feed, and the two match chains in [treasury](05-treasury.md).
- [ ] Lock order: as in PR-05, a transaction calls `append_event()`, which locks both chain heads, accounting first, before it locks any journal entry, reservation, obligation or period row. A unit test runs an import and a settlement that take their rows in opposite orders and gets no `40P01`.
- [ ] Result: importing a fixture statement posts the opening deposit as owner financing, matches a settled reservation, and leaves an unknown debit in suspense with an owner and a deadline.
- [ ] Unit: importing the same statement twice posts once. A posting into a closed period fails. A correction is a reversal plus a new entry.
- [ ] Live: a statement exported from the real bank, with its numbers redacted, parses.
- [ ] Perf: none.

## PR-07: Authority

- [ ] Depends on: PR-05.
- [ ] Files: `packages/core/authority/`, `packages/control/authority/`.
- [ ] Change: typed action requests with registry-resolved destinations, canonical digests, decisions, routing, holds, the owner stop flag and Ed25519 capabilities.
- [ ] Result: a request moves through `pending_approval`, `approved`, `ready` and `executing` in a test, with an event at each step.
- [x] Result (L46): `control`'s minute tick moves each request past `ready` from the executor's claim and outcome events, through authority's `advance`, and releases a failed one-off purchase's reservation once. `packages/control/authority/lifecycle.db.test.ts` proves it, and the loop suite's eight L46 plants are caught.
- [ ] Unit: changing any field of an approved request changes its digest, and the old approval does not cover it. A GM's own request routes to the next approver. A role cannot change a delegation or policy. The triggering role cannot release a hold. A request bounced twice for the same field escalates, and one of a kind with fixed approvers, which never escalates, is rejected back to its requester. A request at the hop cap becomes an owner exception.
- [ ] Live: none until PR-08.
- [ ] Perf: none.

## PR-07a: Standing authorizations

- [ ] Depends on: PR-07.
- [ ] Files: `packages/core/authority/`, `packages/control/authority/`, `packages/db/migrations/`.
- [ ] Change: owner-signed `sta_` records, routing that approves a covered owner-level request under one, expiry of at most 90 days, and the excluded acts from the [operating loop](14-operating-loop.md#standing-authorizations).
- [ ] Result: a renewal above the CEO's limit, covered by a standing authorization, is approved without an owner exception, and its decision cites the `sta_` id.
- [ ] Unit: a request above the per-action or period cap routes to the owner. An expired authorization covers nothing. Signing an authorization for an excluded act, such as account creation, a policy change or a hold release, fails. Treasury still rejects a covered request when its envelope is empty.
- [ ] Live: none until PR-09.
- [ ] Perf: none.

## PR-08: Executor

- [ ] Depends on: PR-07.
- [ ] Files: `packages/executor/`, `packages/core/connector/`, `packages/control/treasury/`.
- [ ] Change: capability verification, the nonce check, `recheck`, the stop flag check, receipts, and `ambiguous` handling with lookup by idempotency key. A fake provider loses responses and charges late on purpose.
- [ ] Result: a purchase against the fake provider settles, and its receipt links to the capability.
- [ ] Unit: a timed-out purchase executes exactly once across 100 runs with random lost responses. A capability runs once. A tampered request fails the digest check. A purchase under an owner stop never reaches the fake provider. Every call to the fake provider, read or write, has a `provider.called` row committed before it, and with the database unreachable the executor makes no call.
- [ ] Live: replay each TLA+ counterexample path from PR-01 against the executor with the fake provider. The safe design blocks each one.
- [ ] Perf: none.

## PR-09: Console v0

- [ ] Depends on: PR-07a.
- [ ] Files: `packages/console/`; in `packages/control/authority/`, `authority.ts`, `start.ts`, `passkey.ts`, `authority.db.test.ts` and its README for G-10's resume check, the owner-minute record, the four stop scopes, the owner's passkeys and the owner's release of a reservation; migration `0012_console.sql` with its rows in `packages/db/grants.json` and the generated `grants.sql`, for the owner's passkeys and each policy version's effective time; `packages/control/treasury/treasury.ts` for state read on the command's own connection and the owner's release by hand; `packages/executor/executor.db.test.ts` for the test that no purchase follows that release; in `packages/core/authority/`, `owner-key.ts`, `soft-passkey.ts` and their test, with `signed.ts`, `owner-decisions.ts` and `evidence.test.ts`, and in `packages/core/treasury/`, `signed-policy.ts` and `policy.test.ts`, for passkey signatures, and `mutations.ts`, whose copy now needs `owner-key.ts`; `pnpm-lock.yaml` for the new package; and the plan entry in `docs/spec/plan.json`, this table and the generated `.github/CODEOWNERS`.
- [ ] Change: Entra sign-in for the owner, the portfolio cash view, the approvals inbox, the owner's weekly batch sorted by blocked value with an owner-minute timer, the standing authorization editor, stop and resume, and the policy editor with side-by-side preview and a passkey signature.
- [ ] Result: the owner signs in, sees free cash and the envelopes, approves a request, and stops and resumes a business.
- [ ] Unit: a policy version with shares that do not sum to 10,000 is refused. Each preview number matches `derive` for the same state.
- [ ] Live: drive the console with Playwright through approve, stop and policy change, with screenshots in the PR.
- [ ] Perf: the approvals inbox loads in under 1 second with 500 open requests.
- Note (L65, L70, L73): the console's Results page lists the results that wait on the owner's acceptance and records Accept or Reject through `acceptByPerson`, naming the run, with the owner's session on `task.judged`. Its Show reads a waiting result's customer personal and payment reference fields through `control`'s `showResult`, which records `result.viewed` with the owner's session. `control` serves the waiting results to the console with each withheld field's value null (`results.waiting`), and `office_console` holds no SELECT on `task_report` (L73, batch 8 lane M2).
- Note (L70, L82 D11 b, L88): the console runs as its own process, `packages/console/main.ts`, holding only the `office_console` pool, the Entra settings and the console key. It calls `control`'s `POST /console/<method>` routes for the 18 allowlisted methods ([processes](02-architecture.md#processes-and-data-flow)). The internal key opens none of them, and the console key opens no other route. Built in batch 8, lane M2.

## PR-09b: Infrastructure change plans

- [ ] Depends on: PR-07, PR-09.
- [ ] Files: `packages/core/infra/`, `packages/control/infra/`.
- [ ] Change: typed change plans, the review board's two-of-three approval, the treasury reservation for each plan's cost, the delegation scoped to the plan's resources, and the S1 path where the CEO approves alone. This is gate G-55.
- [ ] Result: a plan to start a database is approved, reserved, delegated to a worker and applied, and the board's record links to the result.
- [ ] Unit: a plan its requester approved is refused. A worker without a delegation cannot change a resource. A delegated worker cannot touch a resource the plan does not list. A CEO-only S1 change opens a board review due in one business day.
- [ ] Live: apply and remove one small resource in a test resource group.
- [ ] Perf: none.

## PR-09a: Loop cycles, watchdog and dead-man's switch

- [ ] Depends on: PR-06, PR-09, PR-10, PR-11.
- [ ] Files: `packages/control/loop/`, `packages/db/migrations/`, `infra/deadman/`; the executor entry for the mail connector's inbound calls in `packages/executor/`.
- [ ] Change: `cycle_run` rows and the schedule from the [operating loop](14-operating-loop.md#cycles), the watchdog checks, the heartbeats, the external dead-man's switch, and the daily money invariant check. The mail connector's two public HTTPS endpoints, served together on one host: PR-11's change-notification `webhook` at each subscription's notification URL, and its `unsubscribeEndpoint` at the base the adapter's `Config.unsubscribe` names, which writes `mail_suppression` as `office_control`. The mail subscription cycle: it asks for a delta round on each webhook wake, a renewal once `dueForRenewal` says so, and a new subscription for a removed one. The executor entry that makes each of those calls and records each first (G-70): it hands PR-11's `deltaRound`, `createSubscription` and `renewSubscription` a `Graph` whose `record` commits the call's `provider.called` row before its `send`, runs the delta reads through PR-10's `call()`, and gives the two subscription writes a `writesWithoutCapability` entry, with a migration that drops their `capability_operation` rows from 0014. The cycle also runs the weekly mailbox isolation test (G-27). The executor entry calls the executor's `recover()` when its process starts, before it takes a capability, so a write a crash left claimed with no final receipt is resolved by lookup and what it left, such as a reply draft, is deleted.
- [ ] Result: the console shows each cycle's last run and the open alerts.
- [ ] Unit: a cycle past its deadline records `cycle.missed` and alerts the cycle owner's supervisor. A second miss in a week alerts the owner. A planted invariant break places a treasury hold. Each watchdog check fires on a fixture that trips it and stays silent on one that does not.
- [ ] Live: stop the control plane in `dev`. The dead-man's switch emails the owner within 2 hours and 15 minutes. Record the email's timestamp. Price the chosen Azure service from its pricing page and record it in the `price` metadata of `infra/deadman/main.json`.
- [ ] Perf: a watchdog pass finishes in under 10 seconds with 10,000 open tasks.

## PR-09c: Audit job and transcript store

- [ ] Depends on: PR-09a, PR-08, PR-12, PR-10, PR-12d, PR-14.
- [ ] Files: `packages/audit/`, `infra/audit/`, `packages/db/migrations/`, `packages/console/audit/`.
- [ ] Change: the audit job from [audit](17-audit-and-transcripts.md): a segment every `audit.segment_minutes`, verification every `audit.verify_interval_hours`, provider reconciliation through each connector's `effects_feed` every `audit.reconcile_interval_hours`, the transcript store with version-level retention, legal holds, the daily purge, the general chain's purge through `purge_general_events()` with its checkpoint written to the accounting container, the archive of each monthly close package, and the console's audit and transcript views. The job has its own identity and its own Azure Monitor action group.
- [ ] Purge path: `event_append_only` refuses a `DELETE` even from the event table's owner, so `purge_general_events()` needs a narrow way past it that only that function can use. The trigger lets a delete through only from inside the function, running as the table's owner, and only for general events at or below the checkpoint the function stores in the same transaction. `UPDATE` and `TRUNCATE` stay refused for everyone. A unit test shows that the owner, outside the function, is still refused, and that the function cannot delete an accounting event or a general event above the checkpoint.
- [ ] Verification after a purge: `verify_chains()`, which the unfreeze runs, starts the general chain at seq 1 and the genesis hash. After a purge it must start from the stored checkpoint: the seq and head hash of the last purged segment, the same one written to the accounting container. A unit test purges, freezes and unfreezes, and the unfreeze passes. Another changes the stored checkpoint, and the unfreeze fails.
- [ ] Result: the console shows the chain head, the last segment, the last verification and every open `effect.unexplained`.
- [ ] Unit: each tampering case in `spec/audit/check.ts` run against the database is caught with the same reason and sequence number. A purge of the general chain cuts only at a segment boundary, and the chain then verifies from its checkpoint. A money event lands in the accounting chain. A rewrite after the last segment passes verification, as the model says, and the next segment anchors it. A held transcript survives its retention, and a released one past retention is purged. Reading a transcript records `transcript.viewed`.
- [ ] Live: in `dev`, under a test policy locked at one day, the Azure minimum: deleting a segment fails, overwriting one fails, and deleting the storage account fails. A transcript under a legal hold cannot be deleted. Record each refusal and the error Azure returns.
- [ ] Perf: verifying one million events takes under 5 minutes.

## PR-10: Merchant processor connector

- [ ] Depends on: PR-08, PR-06.
- [ ] Files: `packages/connectors/processor/`; `pnpm-workspace.yaml` and `pnpm-lock.yaml` for the new package; the processor's dispute window in `packages/core/connector/`; the refund's connector, the stop runbook's rounds, the `disallowed` refusal and the call no capability covers in `packages/executor/`; the refund's charge registry, the billing pause's connector and the `billing.resume` that `owner.resume` opens in `packages/control/authority/`; the `billing.resume` kind, the runbook flag and the hold scope of a call no capability covers in `packages/core/authority/`; the stop drill's resume in `docs/spec/14-operating-loop.md`; the processor's postings, payout links and holdbacks in `packages/control/ledger/`; migrations 0013 and 0015 and their grants in `packages/db/`; its who-writes rows in `docs/spec/07-security.md` and `docs/spec/02-architecture.md`; the holdback and processor rules in `docs/spec/05-treasury.md`, `docs/spec/08-connectors.md`, `docs/spec/15-gates.md` and the status in `docs/spec/README.md`; the record of a call no capability covers in `docs/spec/17-audit-and-transcripts.md`; and this entry in `docs/spec/plan.json`, this file and the generated `.github/CODEOWNERS`.
- [ ] Change: hosted checkout, webhook verification and deduplication, refunds to the original charge only, payouts, billing pause, and holdback obligations on each sale. Disputes (`charge.dispute.created`): a case for the Controller, plus a dispute holdback of the amount and the fee.
- [ ] Result: in test mode, a sale, a payout and a refund appear in the ledger and reconcile.
- [ ] Unit: a duplicated webhook posts once. A refund request naming any destination other than the original charge is rejected before the provider call. A sale opens a refund holdback at `holdbacks.refund_window_share_bps` and a dispute holdback at `holdbacks.dispute_share_bps`, and each releases on its date. The reference model takes holdbacks as given obligations, so these tests are the first check of their amounts.
- [ ] Live: run the full test-mode flow against the provider's sandbox.
- [ ] Perf: none.

## PR-11: Microsoft 365 mail connector

- [ ] Depends on: PR-08.
- [ ] Files: `packages/connectors/m365-mail/`, `docs/runbooks/m365-bootstrap.md`, `packages/control/authority/`, `packages/control/ledger/mutations.ts`, `packages/core/authority/action.ts`, `packages/db/`, `packages/executor/`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`.
- [ ] Change: a per-business app with an Exchange RBAC for Applications scope, change notifications with delta recovery, and outbound footers. The `mail_body` store of drafted reply bodies, and the executor's deletion of the drafts that carry a reply's key when the reply ends without being sent.
- [ ] Result: mail to the business's shared mailbox opens a task, and an approved reply sends.
- [ ] Unit: a reply to a recipient outside the data-flow table is rejected before the provider call.
- [ ] Live: in the real tenant, business A's app reads A's mailbox, and is denied B's mailbox, the owner mailbox and the recovery mailbox. Record the commands and outputs. Run it at least 2 hours after the last scope change, because app permission changes take up to 2 hours to apply.
- [ ] Perf: none.
- Note (L47): a mail.send stores no address. It binds its row and recipient_sha256, and the executor reads the row at send time (`recipient_missing`, `recipient_mismatch`). Batch 7's r3d-night1 passed the canary drill.

## PR-11a: SendGrid new-message sender

- [ ] Depends on: PR-08, PR-11.
- [ ] Files: `packages/connectors/sendgrid/`; the `no_sender` refusal in `packages/control/authority/`.
- [ ] Change: the SendGrid connector from [connectors](08-connectors.md#microsoft-365-mail) that sends new messages, transactional and marketing, from the business's authenticated domain, including the confirmation link G-23 sends to a new `customer_contact`'s old address. It never sets a suppression bypass flag (G-50), and it carries PR-11's footer and one-click unsubscribe link. Control stops refusing customer mail with `no_sender` for a business once this connector is live for it.
- [ ] Result: a new message to a customer sends through SendGrid, and a new contact's confirmation link reaches the old address.
- [ ] Unit: a send that sets any suppression bypass flag is refused before the provider call. A message to a `pending` contact other than its confirmation link is refused. A body without the footer or the unsubscribe link is refused.
- [ ] Live: in SendGrid's sandbox mode, send one message and one confirmation link, and record the request and the answer.
- [ ] Perf: none.
- Note (L47): a mail.send stores no address. It binds its row and recipient_sha256, and the executor reads the row at send time (`recipient_missing`, `recipient_mismatch`). Batch 7's r3d-night1 passed the canary drill.
- Note (L53): a customer.change_contact stores no address. control writes the requested address to an insert-only contact_request row (migration 0056). The action binds that row and the confirmed contact's row, each by its seq and its address's SHA-256. The approval reads and checks the row before it records the pending contact (`not_filed`, `digest_mismatch`). R3e's r3e-n1 at b3cd106: 61/1/2 of 64, 6/6 drills, canary green.
- Note (L58): control writes the contact_request row in the transaction that records its request, so a refused or failed submit leaves no row. The confirmation body names the new address only masked, as `j***@g***.com`, so neither `mail_body.body` nor the sent message holds it.
- Note (L69): the `no_sender` refusal in `packages/control/authority/` takes the connector the executor serves. Control stops refusing customer mail with `no_sender` for a business once the executor serves its SendGrid connector: live, or approved or tested while the venture incubates. Since L74, `control`'s minute pass moves the connector `live` on its first landed call.

The GM's approval of a `customer.change_contact` records the pending contact. The executor reads each business's footer and sender from `mail_footer` (B2). A `mail.send` names its `purpose` under the digest (L41, L44). A transactional message names an order or charge of that customer, which the authority resolves to the sale's charge as it resolves a refund's original charge, and refuses with `unknown_sale` when no sale matches. A transactional message never asks the launch gate. A `campaign`, and a new message that names no purpose, asks the authority's `launch` source, which `control`'s main wires to compliance's launch blockers on the business's offer, and is refused with `launch_gate` while that source names a blocker, as [how the gate runs](11-legal-compliance.md#how-the-gate-runs) says.

## PR-12: Runner and model gateway

- [ ] Depends on: PR-07.
- [ ] Files: `packages/runner/`, `packages/control/tools/`, `roles/`, `evals/`.
- [ ] Change: the runner runs each agent as a headless Claude Code or Codex session on one of the owner's plan accounts, per [ADR 0004](adr/0004-runtime-on-plan-usage.md). It adds the model registry, a usage ledger per account, account switching at the `plan_usage` thresholds, the company's MCP server with the agent tools, the role skills from [`roles/`](../../roles/README.md), the pinned third-party skills from `roles/third-party.json`, and an evaluation runner. The runner copies only the task type's skill and the third-party skills it uses into each session, opens development sessions with `/pstack:poteto-mode`, and writes pstack's model settings from the registry. Each session runs with only the MCP tools on. The tool that submits a `mail.send` writes the drafted body into PR-11's `mail_body` store, keyed by its SHA-256. It schedules the processor backfill in the feed cycle: `backfill` in [`packages/connectors/processor/receive.ts`](../../packages/connectors/processor/receive.ts) on each live processor connector, and once after each `owner.resume` from the stop's start.
- [ ] Result: a GM daily review runs on a fixture venture and files a report.
- [ ] Unit: new work moves to the next account when the current one passes 80% of its week. With every account past it, P2 work queues and P0 work runs. A limit-reached signal pauses the account until its reset. Outside a developer, designer or QA sandbox, a session started with a built-in shell tool on fails to start. In a sandbox, every file and shell call and every subagent start has its `agent.tool_called` row before it runs, and a call is denied when `control` cannot record it. The stream carries subagent text. pstack loads through `--plugin-dir`, and a development session's first prompt is `/pstack:poteto-mode`. Every tool call has an `agent.tool_called` row before `control` answers it. Each run's transcript streams through a transcript-store interface, to a local write-once store until PR-09c adds Azure's, and its SHA-256 is in `agent_run.finished`. A run whose transcript fails to store is failed. Claude Code sessions run with `--no-session-persistence`, so no transcript stays on the runner's disk. A run whose role is not in its skill's `runs_as` is refused before the session starts, and a session's working directory holds `roles/COMMON.md` and exactly one skill. The API-key route stays off.
- [ ] Live: one run per account. Record which usage and limit signals each tool reports, and reconcile them with the ledger. Record the flags that make Claude Code and Codex emit a complete machine-readable transcript, and show that each transcript holds every tool call that `agent.tool_called` recorded for its run. The operator's steps are the runner's [live runbook](../../packages/runner/README.md#live-runbook).
- [ ] Perf: gateway overhead per call under 50 milliseconds, excluding the provider.
- Note (L70, L72): the runner's queue took idle open tasks under `loop.max_runs_per_task` and asked `control`, whose `not_due` decided the rest, and the runner passes over it quietly. Its test counts every request `control` receives. A runner round that fails ends only itself.
- Note (L82, B1 and B1b): the runner's queue reads spec 14's due rule from `packages/control/tasks/due.ts`, so it asks `control` for no task that is not due. The runner writes `agent_run.outcome` (migration 0059). `startRunner` returns `settled()`, and rehearsal/rounds.ts is deleted. Two nights at `360ac83` passed 91 of 91 with identical verdicts and no `not_due` answer.
- Note (L88 D13, L94, batch 8 lane L2): G-36's CI replay check is built and inert until the operator sets the repository variable `REPLAY_GATE` to `on`: `tools/check-replay.ts --pr`, CI job G-36, fails each task type a PR changes with no committed passing replay result for its new hashes. The replay command, the recorded stages and a case for every task type are built (batch 10, L124, L150), and so is the shadow stage on live tasks (L157). G-53's planned-task key result is built (S9, batch 8 wave 3, L94 D16 a, L98 D19 b): a task a role creates cites a key result of an active objective of its own scope, except P0 work.

## PR-12a: Task-type registry and the automation ladder

- [ ] Depends on: PR-12.
- [ ] Files: `packages/core/tasks/`, `packages/control/tasks/`, `task-types/`, `packages/db/migrations/`.
- [ ] Change: task-type files with schemas, acceptance checks, evaluation sets and playbooks, the `adhoc` rules, the per-type stats, and the ladder's promotion and demotion rules from the [operating loop](14-operating-loop.md#task-types).
- [ ] Result: the GM daily review runs as a registered task type, and its acceptance rate shows in the console.
- [ ] Unit: a result that fails its output schema is rejected without a reviewer call. Registry load rejects a task type that names no skill, or a skill missing from `roles/`, and a developer task type whose `opens_with` is not `/pstack:poteto-mode`. A hire whose task types name different skills is refused. A task type reaches L2 only after 20 runs at 95% accepted with no incident, and an incident moves it back one level. A third repeat of the same `adhoc` work files an improvement item. A task type that touches money starts at L1.
- [ ] Live: none until PR-17.
- [ ] Perf: none.
- Note (L70, L72, L76): a task reaches `done` in the transaction that records its first accepted result (check, sample, reviewer, `reviewer.acceptance` verdict or person), with `task.done`. A result is a report of the task type's output kind. `acceptByPerson` takes the run, locks the task, and refuses `already_judged`, `stale_result`, `not_open` and `entity_mismatch`. A task whose newest run failed, finished with no result of its type's result kind, or had its result rejected is redone up to `loop.max_runs_per_task` (3), and at the cap `control`'s judging pass moves it to `failed` with `task.failed` in the same transaction. One due rule decides both `control`'s run request and the sandbox mint. The night's owner accepts and the console's acceptance name the run they judge, which a console plant checks, and the night's launch plan and release sessions report their type's output kind.
- Note (L81, B1b): a failed review's `review_failed` rejection stays off the reviewed type's ladder and files its item against `reviewer.acceptance`. The suites plant 40 (core tasks) and 31 (control tasks) defects.

## PR-12b: Scheduler and cost levers

- [ ] Depends on: PR-12a.
- [ ] Files: `packages/runner/scheduler/`, `packages/control/briefings/`.
- [ ] Change: the priority classes, computed briefings capped at 8,000 tokens, off-peak placement of P3 work, and the fan-out and work-in-progress caps.
- [ ] Result: a fixture week of work runs with P0 first and its P3 work late in the week.
- [ ] Unit: P0 work runs while every account is past its switch threshold. A task's sixth child task is refused and goes to its supervisor. A briefing over the cap drops its lowest-priority sections first, never part of a section.
- [ ] Live: none until PR-17.
- [ ] Perf: usage per accepted result for the GM daily review on the same fixture week, with and without the briefing cap. A cap that lowers the number by less than the run-to-run spread stays only as a bound on a bad day, and [the briefings' README](../../packages/control/briefings/README.md#commands) says so with the numbers.

## PR-12c: Staffing

- [ ] Depends on: PR-12a.
- [ ] Files: `packages/core/staffing/`, `packages/control/staffing/`, `packages/db/migrations/`.
- [ ] Change: the layered staffing allowances per route, worker records and their lifecycle, staffing requests and their routing, the required Controller input for CEO decisions, the caps, automatic retirement, and the console's staffing view, all from [hiring workers](06-agents-and-models.md#hiring-workers).
- [ ] Result: a GM hires a worker for a task type within its allowance. A request beyond it reaches the CEO with the Controller's input attached.
- [ ] Unit: a GM hire that would push the venture's worker allowances past its staffing allowance is refused. With no director, a GM's request beyond its allowance routes to the CEO. A CEO staffing decision without the Controller's input is refused. A sixth worker in one venture is refused, and so is a GM's frontier-tier hire. A worker with no task for 14 days is retired, and its allowance returns to the venture. A request for more credit than the route holds routes to the owner as a policy change.
- [ ] Live: none until PR-17.
- [ ] Perf: none.

## PR-12d: Objectives and tickets

- [ ] Depends on: PR-12a, PR-09.
- [ ] Files: `packages/core/objectives/`, `packages/core/tickets/`, `packages/control/delivery/`, `packages/console/board/`.
- [ ] Change: objectives and key results with their lifecycle, tickets with severity, due times and their lifecycle, and the venture board in the console. These are gates G-53 and G-54.
- [ ] Result: the owner opens a fixture venture's board and sees its objectives with progress, its tickets by status and severity, and its tasks in flight.
- [ ] Unit: a key result without a registered metric, a numeric target or a deadline is refused. An objective cannot be marked `achieved` by hand. A developer's verification of its own fix is refused. An S1 opens a P0 task and holds checkout.
- [ ] Live: screenshots of the board and the portfolio view on a fixture, and a keyboard-only walkthrough.
- [ ] Perf: the board loads in under 1 second with 500 open tickets.

## PR-12h: Internal GitLab

- [ ] Depends on: PR-09b, PR-08.
- [ ] Files: `infra/gitlab/`, `infra/ventures/`, `packages/connectors/gitlab/`, `packages/executor/infra/`.
- [ ] Change: the company virtual network and private DNS zone, GitLab Community Edition on one VM with no public address, the executor's GitLab connector, on-demand start, idle deallocation, a backup of data and configuration before each stop and at least every 24 hours while the VM runs, with the secrets file in Key Vault and a watchdog alert on a failed backup, the version check against GitLab's releases, which opens an upgrade task for the Platform lead, and GitLab Runner as Container Apps jobs per venture. This follows the plan in `spec/provisioning/company-gitlab.json` and [the internal GitLab](18-venture-infrastructure.md#the-internal-gitlab).
- [ ] Result: a fixture venture's developer sandbox clones its project, opens a merge request, and its pipeline runs on its own runner.
- [ ] Unit: a sandbox token for one project cannot read another project. Creating a public project, or changing a project's visibility, is refused by the executor. A runner job refuses to start for another venture's project. A start request while the VM is deallocated starts it, and the waiting work resumes.
- [ ] Live: in `dev`, the VM deallocates after `provisioning.self_hosted_idle_minutes_before_stop` idle minutes, and the next merge request starts it. Record the start time, and clone, merge request and pipeline times on the D2as_v5. A restore from the latest backup and the Key Vault secrets file gives a working instance. A port scan from outside the company network finds nothing. Record the trigger the runner jobs use.
- [ ] Perf: from a deallocated VM, the first pipeline starts within 10 minutes.
- Note (batch 7): the apply driver (L45) and template pin (L48) are built: control/infra `drive`, executor `/infra/apply` and `/infra/reconcile`.
- Note (L123): the approval of a design or code version files its `library.publish`, and `control`'s minute dispatch sends it to the executor's `/library/publish` ([design and code](19-company-library.md#design-and-code)).
- Note (L49, L56): `gitlab.create_project` and `library.publish` end a cut-off run with a receipt and converge under a new approval. A project is reused only when the office made it, CI variables are updated in place, and an orphan office runner is deleted before a new one. The watchdog's stuck-action check alerts the Platform lead. Live check pending: an Owner group token deleting a project runner, an operator Live step in [the GitLab runbook](../runbooks/gitlab.md).
- Note (L156): until batch 10 no venture's app, domain or CI runner could have been deployed in production. A change plan needs an approved `infra` template, and nothing wrote one outside the nightly rehearsal; no template named the ventures' environment; and the owner would have had to redeploy `infra/gitlab/main.json` with each venture's runner token in it. Now the standard stack's four templates [ship with the product](18-venture-infrastructure.md#the-shipped-templates), `infra/ventures/` makes the environment once, a runner job reads its token from the Key Vault, and a failed hosting step reaches the venture's GM.
- Note (L75, L79, batch 8 lane F2): L79 is built at `e49b94a`: the executor's mint answers 409 `no_project` for GitLab's 404 on the venture's project, `control` keeps one record and one Platform-lead alert per venture and asks for none of its tokens until a `gitlab.create_project` executes with its effect confirmed, and the runner refuses with `no_project`. L75: the watchdog's `subscriptions` check and the entry's business test are built. S10, the G-54 tickets check, is not built.

## PR-12g: Provisioning plans and the subscription register

- [ ] Depends on: PR-09b, PR-12d, PR-06.
- [ ] Files: `packages/core/provisioning/`, `packages/control/provisioning/`, `packages/db/migrations/`.
- [ ] Change: the bill of materials, provisioning plans (`prv_`) checked as `spec/provisioning/plan.ts` checks them, onboarding packets on owner exceptions, the subscription register (`sub_`) with its lifecycle, the daily subscription review, and the teardown run at wind-down, per [venture infrastructure](18-venture-infrastructure.md).
- [ ] Result: the example plan in `spec/provisioning/example.json` runs in `dev`: its change plans reach the review board, its two owner exceptions reach the owner in one batch, and its subscriptions appear in the register.
- [ ] Unit: each broken plan in `spec/provisioning/check.ts` is refused with the same code. A card charge that matches no active subscription opens a suspense item. A renewal review left undecided becomes a follow-up, and at the notice deadline the subscription follows its `on_no_decision`. A subscription idle for `provisioning.idle_days_before_cancel` opens a cancel task.
- [ ] Live: none until PR-18.
- [ ] Perf: none.
- Note (L61 C, L74): a done step that writes a connector `approved` whose provider's manifest names vault secrets opens one owner exception asking for them by name. The owner's clear of an m365-mail connector's vault exception records the bootstrap, so the connector goes `live` once a landed call makes it `tested`.
- Note (L82 D1 (a), A1 and A1b): an owner exception's step completes only once control verifies the account at its provider through the executor's `/verify/account`. The company subscription's read is a listed tool operation (0058), recorded before it is sent. The verified clear enters the vendor in the registry in the same transaction. A recurring purchase whose request bought nothing ends its subscription at the daily review (0058). The vault check (I17) is unbuilt.
- Note (L87, L89, batch 8 lane L2): a new vendor's draft manifest is its account reader (G-40). A packet's draft `manifest` that parses, names its provider and declares `account.read` makes that provider a reader for the plan check, through `draftReaders` in `spec/provisioning/plan.ts`, and `control`'s move into Incubate reads the registry's readers. The step still completes only once `control` verifies the account through the executor.

## PR-12e: Venture delivery

- [ ] Depends on: PR-12d, PR-08, PR-12h.
- [ ] Files: `packages/runner/sandbox/`, `packages/executor/deploy/`, `packages/control/delivery/`, `packages/control/checks/`, `rehearsal/checks/`.
- [ ] Change: a sandbox host, apart from the runner, whose developer, designer and QA sessions each hold a clone of one venture's repository, CI on every pull request with the dependency license check, ephemeral self-hosted runners as Container Apps jobs per [venture infrastructure](18-venture-infrastructure.md), the pinned impeccable skill with its engine baked into the runner's image, `impeccable detect` in CI and in QA's release check, the `deploy.release` action kind with its checks, automatic rollback, and the hourly synthetic checks that file tickets. This is gate G-60.
- [ ] Result: a fixture bug found by a synthetic check becomes a ticket, a developer fixes it with a regression test, QA verifies it, and the release ships.
- [ ] Unit: a release with red CI, no QA pass, an open S1 or no rollback is refused. A developer sandbox cannot read another venture's repository. A dependency under a license outside `provisioning.open_source_allowed` fails CI until a compliance case allows it. A runner job refuses a public repository, holds no production secret, and exits after one CI job. Only the executor's identity can start or change it. A failed synthetic check after a release rolls it back and opens an S1.
- [ ] Live: one release of a fixture site to a preview environment and then to production, and one rollback.
- [ ] Perf: none.
- Note (L76, L78): a sandboxed task gets a project token for each run that `control`'s due rule allows, minted once per run, so a redone developer, designer or QA run gets its token as the first run did. The memo lives in `control`'s memory, so a restart between a mint and its run's start mints one more token for that run.
- Note (L139): until batch 10 the runner checked each sandbox's definition and then dropped it, so a session got no repository, no token and no library file, and its shell sat beside the runner's database login. Now `packages/runner/sandbox/host.ts` serves one session at a time in an app of its own, as [the sandbox](16-objectives-and-delivery.md#the-sandbox) says. The nightly rehearsal runs its developer and QA sessions on it, and its S1 fix clones, commits, pushes and opens a merge request at the fake GitLab.
- Note (L140): until batch 10 nothing reviewed or merged a venture's merge request, so no fix could reach a default branch and no release could carry one. Now QA reviews each fix in a `qa.review_fix` session, the executor merges the commit it approved, and a refused fix goes back to its developer, as [development](16-objectives-and-delivery.md#development) says.
- Note (L141): until batch 10 nothing built a venture's container image, so no venture could release. `developer.release` told the developer to name an image that no pipeline made, and a preview would have wiped the app's environment. Now the executor builds each green commit's [image](18-venture-infrastructure.md#images) and a preview runs exactly that one.
- Note (L142): until batch 10 no venture's CI could have been green on Azure. The jobs' image was built nowhere, `pnpm install --offline` read a store that nothing filled, the runner did not trust GitLab's own certificate and so never received a job, and the runner subnet lacked rules its Container Apps environment needs. Run here on 22 December 2026 with GitLab Runner 19.7.0, the three jobs of the CI template pass in the built `images/ci.Dockerfile`, started with the arguments of the runner job's template, against a stand-in for GitLab's runner API.

## PR-12f: Accountability

- [ ] Depends on: PR-09a, PR-12c, PR-12d.
- [ ] Files: `packages/core/accountability/`, `packages/control/accountability/`.
- [ ] Change: port `spec/loop/followups.ts` to `packages/core`, run detection in every watchdog pass, add the typed actions and the manager record, and show follow-ups on the venture board. These are gates G-61 to G-63.
- [ ] Result: a fixture GM ignores a stalled task, and the follow-up reaches the CEO with no director active, then the owner's batch.
- [ ] Unit: every case in `spec/loop/check.ts` passes against the port. A comment does not close a follow-up. A `hire` action keeps it open until the worker claims the work.
- [ ] Live: none until PR-17.
- [ ] Perf: a detection pass finishes in under 10 seconds with 10,000 open tasks.

## PR-13: The brain

- [ ] Depends on: PR-07, PR-12.
- [ ] Files: `packages/control/brain/`, `packages/brain/`, `infra/brain/`.
- [ ] Change: the brain layout and claim files from [the brain](09-memory.md), the publisher in `control` with its pre-commit scan, generated `README.md` indexes, and the Python `brain` worker with a flat Faiss index and an SQLite FTS5 index per scope, merged by reciprocal rank fusion. Pin the Faiss version, at 1.16.0 or later.
- [ ] Result: a GM browses its venture's `README.md`, and its director's search returns a verified lesson published in `portfolio/`. The GM does not read `portfolio/`.
- [ ] Unit: current retrieval returns the verified claim and omits the proposed, contested, expired and withdrawn ones. Business B's GM cannot retrieve business A's claims, even with an exact text match, and the worker never opens A's index for B's search. The publisher refuses a file that holds an email address or a key-like string. Killing `control` between a commit and its event is found and finished by the replay.
- [ ] Live: none until PR-17.
- [ ] Perf: search p95 under 200 milliseconds at 10,000 chunks with a flat index. A benchmark script builds an IVF index on a synthetic 200,000-chunk scope twice, once with e-means centroids and once with standard k-means, and reports recall at 10 against the flat index and training time for each. The move-to-IVF rule cites its results.
- [ ] Status: Batch 8 wave 3, lanes E5 and E6 (I36): the worker's production embedder runs an ONNX model from a read-only model directory. It refuses to start unless `manifest.json`'s SHA-256 is the one `--model-sha256` gives, from the deploy-time registry's binding, and every listed file matches the manifest. `HashEmbedder` runs only behind `--hash-embedder`. CI's `brain` job runs the worker's 41 tests and 5 plants. infra/brain mounts a separate `models` share read-only at `/models` and passes `embeddingModel` and `embeddingModelSha256` (G-88). The model is the retrieval evaluation's pick and the operator's binding.

## PR-13a: Company library

- [ ] Depends on: PR-13, PR-12a, PR-12h, PR-14.
- [ ] Files: `packages/core/library/`, `packages/control/library/`, `packages/core/tasks/`, `packages/executor/`, `packages/connectors/gitlab/`.
- [ ] Change: item cards in the brain's `library/` directory, the publisher's item checks, search records on results of `reusable_kind` task types, instances, update tasks, and protected tags in the internal GitLab's `library` group, per the [company library](19-company-library.md). The first items are PR-14's legal templates and the company brand.
- [ ] Result: a second fixture venture launches with the first one's legal templates, brand structure and site starter, and its tasks record each reuse.
- [ ] Unit: each case in `spec/library/check.ts` gives the same result against the database. Moving or deleting a published tag is refused.
- [ ] Live: none until PR-18.
- [ ] Perf: a library search returns within 500 milliseconds for 1,000 items.

## PR-14: Compliance and the launch gate

- [ ] Depends on: PR-10, PR-11.
- [ ] Files: `packages/control/compliance/`, `playbooks/`.
- [ ] Change: cases, playbooks with tests, and the launch gate from [legal and compliance](11-legal-compliance.md). Each legal document is a template with named variables, which counsel confirms once. PR-13a publishes the templates as library items.
- [ ] Result: checkout stays blocked until every launch gate check passes.
- [ ] Unit: each gate check fails on a fixture that breaks it, such as a checkout without renewal consent or an email without a postal address. The case PR-10 opens for a sale billed outside the checkout countries submits, with no person filing it, a refund of what the charge has left through the ordinary approval path (G-51).
- [ ] Live: counsel confirms each cited source and its current text. Record who confirmed it and when.
- [ ] Perf: none.

## PR-15: Research pipeline

- [ ] Depends on: PR-12a, PR-06.
- [ ] Files: `packages/control/research/`.
- [ ] Change: idea and experiment records, the import of the R-01 memos from `research/`, the registration check using the power calculation, the forecast archive owned by the Controller, and the capital review memo.
- [ ] Result: the research lead registers the example experiment, and the CEO receives a ranked memo that includes holding cash.
- [ ] Unit: an experiment with a false-pass or false-fail rate above 20% is refused. Research cannot edit an archived forecast.
- [ ] Live: none until PR-17.
- [ ] Perf: none.

## PR-15a: Improvement backlog

- [ ] Depends on: PR-12a, PR-09a.
- [ ] Files: `packages/control/improvement/`, `packages/db/migrations/`.
- [ ] Change: `imp_` items from the sources in the [operating loop](14-operating-loop.md#improvement-loop), the `propose_improvement` tool, the weekly ranking, and assignment to builders as `/pstack:poteto-mode` tasks that cite the item id.
- [ ] Result: a watchdog alert in a fixture becomes a ranked item, and the weekly review assigns it.
- [ ] Unit: a runtime role cannot write a prompt, playbook, policy, task type or code path. Its only write is the item. An item closes only with a linked pull request and its metric's value before and after.
- [ ] Live: none until PR-17.
- [ ] Perf: none.

## PR-15b: Venture lifecycle

- [ ] Depends on: PR-15, PR-10, PR-09a.
- [ ] Files: `packages/core/ventures/`, `packages/control/ventures/`, `packages/core/metrics/`, `spec/ventures/`.
- [ ] Change: the venture lifecycle as a transition table with guards, the pure `evaluateVentureTriggers` function with golden vectors, the computed close checks, and the metric registry. These are gates G-42 to G-44.
- [ ] Result: a fixture venture moves to `watch` only from a trigger event, and cannot close while a dispute window is open.
- [ ] Unit: a stale feed with a low window gives `data_incident` and no transition. Closing with a 119-day-old sale is refused with `dispute_window_open`. The API and the console return the same value for every registered metric.
- [ ] Live: none until PR-17.
- [ ] Perf: none.
- Note (L66, L69, L74): `control` opens `venture.fulfill_order` once per recorded, unrefunded digital sale as soon as the executor records its verified `charge.succeeded`, and the move to `launched` refuses `connector_not_live` while a connector the launch plan made is not `live`.
- Note (L149): an operating venture gets its [next tranche](10-research-and-ventures.md#the-next-tranche) from the CEO, who decides its GM's `venture.release_tranche` request, or from the owner, who answers the CEO's proposal of more owner cash on the weekly batch.

## PR-15c: Research team

- [ ] Depends on: PR-15, PR-12a, PR-12c.
- [ ] Files: `packages/control/research/`, `task-types/research/`, `packages/runner/simulation/`.
- [ ] Change: task types for the five research specialties with their output schemas, idea and pattern cards, model records, the Simulate stage, and a simulation runner that executes `simulate.ts`-style code in a sandbox with the CPU cap. These are gates G-64 to G-66 and G-84.
- [ ] Result: two creatives and a pattern analyst file ideas, duplicates merge, and one idea reaches Pitch with its evidence pack, model and simulation report.
- [ ] Unit: a pattern card without its "not copied" list is refused. An idea's author cannot advance it. A simulation rerun with its recorded seed reproduces its report. A simulation past the CPU cap is stopped and recorded as failed.
- [ ] Live: none until PR-17.
- [ ] Perf: 20,000 simulation runs finish in under 5 seconds in the sandbox.

## PR-16: Office view

- [ ] Depends on: PR-09.
- [ ] Files: `packages/console/office/`.
- [ ] Change: event projections, the room map, the timeline table and keyboard navigation.
- [ ] Result: replaying a fixture event stream shows the handoffs in order.
- [ ] Unit: a handoff animates only when its event exists. The map and the table show the same tasks.
- [ ] Live: screenshots of the map and the table during a replay, plus a keyboard-only walkthrough.
- [ ] Perf: projection lag under 2 seconds from event commit to screen at 10 events per second.

## PR-17: Nightly rehearsal

- [ ] Depends on: every PR above except R-01.
- [ ] Files: `rehearsal/`, `.github/workflows/nightly.yml`, `docs/runbooks/`, `packages/executor/`. The rehearsal runs in CI with Postgres in Docker.
- [ ] Change: a scheduled nightly run of a synthetic venture on a compressed clock, as the [operating loop](14-operating-loop.md#nightly-rehearsal) describes, with a deploy gate on its result. The executor's vault binding and its HTTPS transports, which the rehearsal's test systems need first: each transport sends `urlOf` with the provider's fixed headers, and mints the provider's short-lived token from the vault's secret, such as the Microsoft Graph client-credentials token for a mail connector. A transport throws an error answer as `{status, code}`, and a Graph transport adds Graph's nested `innererror`, which the mail connector's delta round reads to restart a sync (PR-11). The script covers a research memo with a competing recommendation, a pilot, signup, a charge, a refund, a dispute, a turnaround, a wind-down, the close, a memory review and an office replay.
- [ ] Result: each night's report shows every step with its evidence.
- [ ] Unit: none beyond the PRs it uses.
- [ ] Live: the end-to-end sale, fee, payout and refund reconcile. Every cycle produces its output by its compressed deadline. The weekly owner stop drill shows zero provider calls after the stop, other than stop-runbook actions. A point-in-time restore followed by reconciliation passes before writes resume, and the events lost to the restore are rebuilt from the audit segments first. A tamper drill edits an anchored event as the table's owner, and the next verification records `audit.chain_broken` and places an entity hold. A charge created directly in the processor's test dashboard is reported as `effect.unexplained` within a day. The rehearsal uses a local write-once store with the same interface. PR-09c tests Azure's own immutability. A wind-down keeps refunds and records. A failed night blocks deploys. Plan usage stays under 5% of each route's week.
- [ ] Perf: rehearsal wall time, with the first passing night as the baseline.
- [ ] Status: the clock, the cluster with point-in-time recovery, the audit job's `restore`, the fake provider network, the synthetic customers, the three process mains, the scripted agent sessions, the night's script, the drills, the report, the deploy gate, the Postgres image and `.github/workflows/nightly.yml` are in [`rehearsal/`](../../rehearsal/README.md), with [the runbook](../runbooks/rehearsal.md). The night runs every provider as a fake and every agent session as a script. Night 5, at commit `8bc7830` on 18 December 2026, ran locally in 249.9 seconds of wall time. Of its steps, 28 passed, 6 were seeded and 17 failed, 51 in all, and of its 6 drills, the write-once, restore, unexplained-effect, tamper and stop drills passed and the canary drill failed. Each seeded or failed row names the owner question it waits on, and the runbook lists them. In batch 7 the deploy path runs on production paths from the launch plan to the release (R3a4). The night answers customer mail through mail.inbound, the owner's acceptance, routed approval and control's dispatch, and sends the wind-down notices through approval and dispatch (R3b3). Control's tick moves each executed request past `ready` (L46), so day 14's close finds the notices. Batch 7's final combined night, `c7b2-n2`, at commit `3045654` on 19 December 2026, ran locally in 375 seconds of wall time. All 91 of its steps passed, none seeded or failed, and all 6 drills passed, the canary drill included, as R5f's night at `7109c11` did. Its verdicts match `c7b2-n1`, at commit `e14ddc0`, row for row. The pilot records its four launch tests on the real path and launches on day 2.21, and the hourly synthetic checks pass on day 2.25. 89 tasks finished `task.done` and none `task.failed`. The operating venture's `developer.fix_s1_ticket` task is refused `no_sandbox` each minute, because the night seeds that venture with no GitLab project, and no step checks it (L79, for batch 8). The first pilot runbook, `docs/runbooks/first-pilot.md`, lands as a draft under PR-17 (L82, D4 a'), with each unbuilt step marked. Its `Unbuilt` markers are gone: V4a removed batch 8's, and batch 9's lane D9 built the last one's step, the deploy's brain and runner images (L108). Batch 8's wave 1 combine ran two nights at commit `a2112f6` on 20 December 2026, `cw1-n1` in 407 seconds of wall time and `cw1-n2` in 387. Each passed all 92 of its rows, the six drills among them, with verdicts identical to each other and to lane A1b's two nights. The only row new since `f7-n1` is 1.58, the company's Azure account verified at the fake Azure. 89 tasks finished `task.done` and none `task.failed`, and the runner asked `control` for no task that was not due, against 309 such answers in `f7-n1`. Batch 8's wave 3 combine merged lanes T3, D3, R3, H3 and G3, and ran nights `cw3-n1` at commit `bdf630c` and `cw3-n2` at `d1dffbb`, then `cw3-n3` and `cw3-n4` at `d1dffbb` (load 0.1 to 1.5) on 20 December 2026, in 412 to 437 seconds of wall time each, with L104's option B, which ran `openReleaseTasks` after the tick's cycles and dispatch. All four passed 91 of their 96 rows and failed 5: L69's row on day 2, where `venture.fulfill_order` opened only after the reconcile posted the sale, and rows 2.04, 2.08, 2.21 and 2.25. `gm.launch_tests` finished twice in each. So option B is held, the tick runs its openers beside its cycles again, and row 2.08's clock edge stays open (L104). Rows 10.63, 10.71, 10.75 and 11, from G3's console night, are new. Batch 8's lane R4 tried a fixed tick order (option C, L110). Its nights `r4-n1` to `r4-n3` failed the same 5 rows as option B: running `openReleaseTasks` after the cycles opened the first `gm.launch_tests` on the reconcile's posting before the delivery (`r4-d1`), and the night's L69 check read two events of one tick as a tie on `event.at`'s whole second. A night with only the first step and an exact check passed 96 of 96 (`r4-d3`). Lane R5 built that (L112): the fulfillment opener runs before the cycles and the dispatch, with `openReleaseTasks` beside them; the L69 check breaks a whole-second tie by the two events' ULIDs; the night's runner settle runs one round before it waits (row 2.08); and the brain image's pip step deletes onnxruntime's three sample models, so `inspect` passes it (L111). Three quiet nights at `c1d91fd`, `r5-n1` to `r5-n3`, passed 96 of 96 each, with no verdict change against `r4-n0`, `r4-d3` or `g3-i4`. Batch 8's fresh verifier V5 ran two quiet nights at `9ad2367`, `v5-n1` and `v5-n2` (load 0.1 to 2.0). Each passed 96 of 96, with no verdict change against `r5-n1` to `r5-n3`. Its review fixed the Statement page, which refused a file of exactly 256 KB because its body cap counted the form around the file (spec 05). At `9ad2367`, every mutation suite ran in full with its baseline, and no plant survived. One research plant's target text had moved, and it was re-anchored and caught (L114, L115).

## PR-06a: Automatic bank feed

- [ ] Depends on: PR-17.
- [ ] Files: `packages/connectors/mercury/`; the bank's types in `packages/core/connector/`; the executor's internal port in `packages/executor/`; `feed.ts` and `suspense.ts` in `packages/control/ledger/`; the `bank.feed` cycle, the feed's alerts and the suspense task in `packages/control/loop/`; the `suspense` view and the clearing in `packages/control/tools/`; the Statement page in `packages/console/`; migration 0065; the `controller.suspense` task type; the rehearsal's fake bank.
- [x] Change: every four hours the executor reads the checking account at Mercury with a read-only token, and `control` imports its settled lines as the Controller, once they add up to the bank's balance. A line no chain explains opens a P0 `controller.suspense` task, and the Controller clears it with `decide`. See the [bank feed](05-treasury.md#bank-feed).
- [x] Result: in the rehearsal, the owner's deposit reaches the fake bank, the next `bank.feed` run puts it in suspense, and the Controller's session clears it to 3000, which is the night's only source of cash.
- [x] Unit: a read whose lines and balance differ by a cent posts nothing and moves no feed time. A pending transaction never posts. A second read records nothing. A role other than the Controller clears nothing.
- [ ] Live: with the owner's Read Only token in the executor's Key Vault, one `bank.feed` run reads the real account, and the Statement page's balance equals Mercury's. Mercury's Tokens page lists the token as Read Only.
- [ ] Perf: none.

## PR-18a: The deploy workflow's live steps

- [ ] Depends on: PR-17.
- [ ] Files: `.github/workflows/deploy.yml`, `.github/workflows/images.yml`, `images/`.
- [ ] Change: after the deploy gate and the check that the owner's variables are set, the workflow signs in to Azure with `azure/login` pinned to v3.1.0's commit `a641126d1b8aa4d1fa005f4f92df94a3a4c4c906`, through OpenID Connect from `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID`. It signs in to the registry with `az acr login` on that sign-in, builds the office, brain, runner and CI images from the commit the gate passed, and pushes each to `IMAGE_REPOSITORY`, `BRAIN_IMAGE_REPOSITORY`, `RUNNER_IMAGE_REPOSITORY` or `CI_IMAGE_REPOSITORY`, `<registry>.azurecr.io/<name>`, tagged with the commit. It takes each digest from that push's own output, and refuses to deploy when a push printed none. It then sets the office digest on each app in `CONTAINER_APPS`, in `AZURE_RESOURCE_GROUP`, with `COMMIT` and `IMAGE_DIGEST` (L27), and on each audit job in `AUDIT_JOB`, which holds resource ids, the brain digest on `BRAIN_APP`, and the runner digest on `RUNNER_APP` and on `SANDBOX_APP`. `SANDBOX_APP` holds a resource id, and while it is empty the workflow says so and goes on, because the first deploy comes before the internal GitLab (L139). It refuses before it signs in unless the input `migrated_through` is the commit's highest migration (D14 a, L117). No repository variable holds a digest. It holds no secret, and until `AZURE_CLIENT_ID` exists it stops as not configured and deploys nothing (L82, D6).
- [ ] Images: the office image holds the import graph of `control`'s, the executor's, the console's and the audit job's mains, with the data folders `images/images.ts` lists, and no test or fake. Its base is an mcr.microsoft.com image pinned by digest, its Node is CI's `NODE_VERSION`, it runs as user 65532, and its label names its commit. It holds neither the build's proxy nor its CA. `images.yml` builds and checks it on every pull request and pushes nothing ([images/README.md](../../images/README.md)).
- [ ] Result: a run on a commit a green night tested builds that commit's image, updates every app to its digest, and control records `platform.deployed`.
- Note (L93, L97, L103, L108, batch 8 lanes D3 and B4): the runner's and the brain worker's images are built (`images/runner.Dockerfile`, `images/brain.Dockerfile`) and checked on every PR by `images.yml`. Every OS package an image installs is pinned to its exact version (G-86). The brain image holds exactly its worker's import graph, oryx's telemetry key emptied, and no model (G-87). Batch 9 (lane D9, L108, L117): `deploy.yml` builds and pushes all three images at the deployed commit, sets the brain app, the runner app and the audit jobs by digest, and refuses unless its input `migrated_through` is the commit's highest migration.
- [ ] Unit: `rehearsal/gate.test.ts` checks that the gate runs first, that the job stops without `AZURE_CLIENT_ID`, that each later step fails closed without the other variables, that the build runs after the gate and the sign-in, and, against a fake `az` and a fake `docker`, that each step fails closed per variable and that each app and audit job gets its own image's digest. It checks that `migrated_through` must equal the highest migration. It also lints every image definition and checks the office image's import graph. `images.yml` runs `images.ts inspect` and `starts` on the built image.
- [ ] Live: the owner's first deploy, step 3 of the first pilot runbook, `docs/runbooks/first-pilot.md`. The owner creates the registry, gives the deploy app and each app's identity their roles on its repositories, and creates the apps.

## PR-18: First live pilot

- [ ] Depends on: PR-17 after seven passing nights in a row, PR-18a, and the owner decisions O-1 to O-22 recorded. `tools/pilot-gate.ts` passes.
- [ ] Files: `docs/runbooks/first-pilot.md`.
- [ ] Change: the runbook the owner follows to provision production per [ADR 0003](adr/0003-postgres-paid-from-first-pilot.md), fund the entity, connect the providers and launch one low-fixed-cost offer with a capped tranche. The runbook checks whether the company subscription can buy App Service domains. The owner creates the two audit storage accounts, turns on the Activity Log export, and locks the `accounting`, `general`, `insights-activity-logs` and transcript `runs` retention policies within 24 hours of the last test, per [audit](17-audit-and-transcripts.md).
- [ ] Result: the first milestone in the [charter](01-charter.md).
- [ ] Live: an unrelated customer pays, receives the service and appears in reconciled books.

## What stays unproven

- Infrastructure prices were read on 29 November 2026 and change. Re-read them from the Azure Retail Prices API at PR-18. The OpenAI plan's usage limits are unverified. Measure them in PR-12.
- The legal citations in the launch gate came from search summaries. PR-14 has counsel confirm them.
- e-means' gains for IVF training come from secondary coverage of its paper. PR-13's benchmark measures them on this workload before any scope moves to IVF.
- The loop's numbers are launch defaults, untested: the cycle deadlines, the work-in-progress limits, the ladder thresholds, the alert timings and the 8,000-token briefing cap. The nightly rehearsal and the monthly scoring cycle test them.
