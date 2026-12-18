# TheOffice specification

TheOffice is the control plane for a portfolio of small online businesses that agents run. The owner supplies capital and a charter. Agents find, fund, operate and close ventures. The control plane decides what they may spend, see, sign and change.

This spec replaces the source plan in [`docs/source/`](../source/chatgpt-architecture-2026-11-29.md). The [review](review/chatgpt-plan-review.md) lists each verified defect in the source plan and where this spec fixes it.

## Read in this order

| Document | Covers |
|---|---|
| [01 Charter](01-charter.md) | the objective, owner inputs, launch constraints, non-goals, owner decisions |
| [02 Architecture](02-architecture.md) | processes, data flow, deployment, hosting cost |
| [03 Domain model](03-domain-model.md) | ids, records, every lifecycle, the event envelope |
| [04 Authority](04-authority.md) | roles, permission kinds, approvals, separation of duties, escalation |
| [05 Treasury](05-treasury.md) | money rules, normative and executable |
| [06 Agents and models](06-agents-and-models.md) | the runtime contract, model tiers, subscriptions, inference budgets |
| [07 Security](07-security.md) | trust boundaries, untrusted input, secrets, provider accounts, the owner stop |
| [08 Connectors](08-connectors.md) | the manifest, launch connectors, mail |
| [09 The brain](09-memory.md) | the Markdown brain: layout, scopes, claim files, search with Faiss, enforcement |
| [10 Research and ventures](10-research-and-ventures.md) | the pipeline, experiment registration, sampling, capital review |
| [11 Legal and compliance](11-legal-compliance.md) | cases, playbooks, the launch gate |
| [12 Metrics and office](12-metrics-and-office.md) | the data dictionary, views, the live office |
| [13 Build plan](13-build-plan.md) | pull requests in landing order, with verification for each |
| [14 Operating loop](14-operating-loop.md) | the daily, weekly and monthly cycles, the watchdog, task types, cost levers, the owner's week, the improvement loop, the nightly rehearsal |
| [15 Gate register](15-gates.md) | every rule that code enforces, with its mechanism, its test and the PR that owns it |
| [16 Objectives and delivery](16-objectives-and-delivery.md) | objectives, development, releases, QA tickets, infrastructure change plans, the venture board |
| [17 Audit and transcripts](17-audit-and-transcripts.md) | the hash-chained audit trail, its write-once anchors and provider reconciliation, and 30-day agent transcripts |
| [18 Venture infrastructure](18-venture-infrastructure.md) | how a venture gets its source host, runners, hosting, domain, tools, licenses and subscriptions, the owner's one sitting, and the teardown |
| [19 Company library](19-company-library.md) | reuse before you create: legal templates, brands, designs, code, infrastructure plans and vendor packets, versioned, kept when a venture closes |
| [Role skills](../../roles/README.md) | one skill per job: what each runtime role receives, produces and must never do |
| [ADR 0001](adr/0001-postgres-modular-monolith.md) | why one Postgres and four processes split by credential |
| [ADR 0002](adr/0002-markdown-brain-with-faiss.md) | why the brain is Markdown files searched with Faiss |
| [ADR 0003](adr/0003-postgres-paid-from-first-pilot.md) | why Postgres stays, and why it costs nothing before the first live pilot |
| [ADR 0004](adr/0004-runtime-on-plan-usage.md) | why agents run on plan usage through Claude Code and Codex, and the terms risk |

## Check the executable parts

```sh
node spec/treasury/vectors.ts          # 41 scenarios, 324 steps
node spec/treasury/mutations.ts         # 66 broken rules, each must fail the vectors
node spec/research/power.ts --example  # experiment error rates
node spec/research/power.ts --check    # the error rates against exact sums, up to the largest design of 10,000 sales
node spec/policy/check.ts              # the operating policy, and the credit-split table against it
node spec/loop/check.ts                # the accountability chain: who must act on unfinished work
node spec/research/simulate.ts --check # the pilot simulation against exact answers
node spec/roles/lint.ts                # every role skill against its contract
node spec/audit/check.ts               # the audit chain: tampering cases, golden hashes, retention
node spec/audit/mutations.ts           # 20 broken audit rules, each must fail the check
node spec/provisioning/check.ts        # launch and internal-tool plans: both examples pass, 28 broken plans are refused
node spec/library/check.ts             # the company library: item checks, reuse before create, update tasks
spec/treasury/tla/check.sh             # TLC model check of the reservation protocol. Needs Java. CI runs it.
```

Node 22.18 or later runs the `.ts` files directly.

## Status

| Part | State |
|---|---|
| Company library | reuse before create, item checks and update tasks are executable in `spec/library/library.ts`, checked on fixtures. |
| Audit trail | the hash chain, segments, verification and transcript retention are executable in `spec/audit/chain.ts`. The check catches 9 tampering cases and pins two golden hashes that a second implementation reproduced, and each of 20 mutations fails it. Azure's immutability behavior is from Microsoft's documentation, read on 29 November 2026, and PR-09c tests it in `dev`. PR-09c's audit job in `packages/audit/` runs the model's verification against Postgres and a store fake that refuses what Azure's policies refuse: every tampering case is caught with the model's reason and seq, the general chain purges only through `purge_general_events()` at a segment boundary, and one million events verify in about 65 seconds. Its Azure adapter and `infra/audit/` are proven only by the operator's Live step. |
| Role skills | 24 skills, one per job, in [`roles/`](../../roles/README.md). `node spec/roles/lint.ts` checks each against the contract, and its self-test breaks a good skill 14 ways. The GM's daily review is the first registered task type in [`task-types/`](../../task-types/README.md), with its evaluation set. The other skills get theirs with their task types. |
| Treasury rules | executable for the reserve, envelopes, ceilings, approval limits, velocity cap and recheck. The vectors pass, and each of the 66 mutations in `spec/treasury/mutations.ts` fails them. The model takes holdback and recurring-cost obligations as given events. PR-05 tests recurring costs, and PR-10 tests holdback amounts and release dates against the launch policy. |
| Reservation protocol | modeled in TLA+ and model-checked by TLC v1.7.4 in CI. The safe configuration passes with 189 distinct states. Each unsafe variant breaks its named rule, at depth 5 and depth 6. |
| Infrastructure prices | database, VM, Container Apps, Key Vault and Azure Monitor prices read on 29 November 2026. See [architecture](02-architecture.md#hosting-cost) and [ADR 0003](adr/0003-postgres-paid-from-first-pilot.md). |
| Runtime inference | plan usage through Claude Code and Codex, by owner decision. The terms risk is recorded in [ADR 0004](adr/0004-runtime-on-plan-usage.md). |
| Legal citations in the launch gate | federal rules and the Utah statute read again from official sources on 7 December 2026 and quoted in [`playbooks/sources.json`](../../playbooks/sources.json), each unconfirmed by counsel. ROSCA, 15 U.S.C. § 7704 and California could not be reached. Counsel records each confirmation in that file, the Live box of build plan PR-14. |
| Objectives and tickets | the lifecycles, G-53, G-54 and SOD-11 are in `packages/core/objectives` and `packages/core/tickets`, applied by `packages/control/delivery` and enforced again by migration 0025's triggers. The console shows each venture's board and the portfolio view. Key results name metrics of PR-15b's registry in `packages/core/metrics`, and `control` computes each reading from it. The watchdog's ticket alerts wait for a ticket check. |
| SendGrid behavior | Mail Send, its four suppression bypass settings, sandbox mode and the Email Activity API, from SendGrid's documentation read on 10 December 2026, as the [connector's README](../../packages/connectors/sendgrid/README.md) lists. Its price page could not be reached. The sandbox send is an operator step. |
| Venture lifecycle | the transition table, the `watch` trigger with its golden vectors, the close checks and G-18's owner-capital predicate are in `packages/core/ventures`, applied by `packages/control/ventures` and enforced again by migration 0033's triggers, which also hold a new business to `incubating`. `node spec/ventures/vectors.ts` runs inside `packages/core`'s test, because CI does not list it. The metric registry is `packages/core/metrics`; the console's board and its `/api/ventures/<id>/metrics` read it in one query, and `control` registers and records only its metrics. Live subscriptions come from the subscription register, and live checkouts from the hosted checkouts the executor opened (PR-17). Campaigns, notice receipts, launch tests and G-18's unrelated paying customers have no record the spec names, so the move that needs one is refused `record_missing` until the owner names it. The contact change runs through `customer.change_contact`, whose approval records the pending contact, and the executor's `/confirm` route. G-18's downside and concentration limits default to $500 and 60% in policy; the owner (signed) and the CEO change them in `packages/control/ventures/limits.ts`, the owner's value over the CEO's, migration 0040 keeps each change and each proposal write-once, and the console's weekly batch shows them. The refund threshold, the contribution target and the payment feed's maximum age are launch defaults awaiting the owner. |
| The brain | the publisher, the scope table, the claim lifecycle, the pre-commit scan and the event replay run in `packages/control/brain/` against Postgres. The search worker in `packages/brain/` keeps one flat Faiss index and one FTS5 index per scope, and opens only the scopes `control` names. Agent tools, the nightly rebuild and weekly re-verification are not wired yet. |
| Improvement backlog | filing from rejected results, incidents, the L2 ladder, repeated `adhoc` work, watchdog alerts and `propose_improvement`, the weekly ranking, builder assignments and closing with a pull request and a metric's value before and after run in `packages/control/improvement/` against Postgres. Each item's metric is one of the metric registry, and `control`'s sources move the loop view's five. The weekly review runs as its loop cycle. All 56 of its mutations ran on the combined tree: 55 fail the tests and one is equivalent. Nothing calls the close yet. |
| Internal GitLab | the connector, on-demand start, the backup and deallocation after the idle minutes, per-venture runner dispatch and the version check run against fakes in `packages/connectors/gitlab/` and `packages/executor/infra/`. [`infra/gitlab/main.json`](../../infra/gitlab/main.json) is the template, and the live checks in [the runbook](../runbooks/gitlab.md) are the operator's. |
| Provisioning and subscriptions | `packages/control/provisioning/` accepts a plan only through the `checkPlan` model, runs its steps through the review board, the purchase path and one owner batch, and keeps the subscription register with its lifecycle enforced by a trigger. The daily review cycle runs renewals, `on_no_decision` and idle checks. The follow-up join for undecided reviews is PR-12f's, and usage still comes in through `used`, not yet from connector calls. |
| Research team | idea and pattern cards, evidence packs, model records, simulation runs and reports, and the reviewer's grade run in `packages/control/research/` against Postgres, each filed against its task type's schema in `task-types/research/`. The runner in `packages/runner/simulation/` runs each simulation in a sandbox under its CPU cap, and fails the run closed where the host refuses the sandbox's namespaces. Whether CI's runner and the production host allow them is unconfirmed. The host's needs are an operator step in the [runner's README](../../packages/runner/simulation/README.md#what-the-host-needs-an-operator-step-for-production). |
| Research constraints | `packages/control/research/constraints.ts` builds the research constraints from the records into every research team run's briefing, and refuses as `over_budget`, unless the CEO overrides it, a launch cost above the fundable figure at Screen's exit (a memo idea's test spend ceiling as a lower bound), at Model's exit into Simulate and at each experiment registration (G-84). A model record above the figure is still filed. Research's share of route usage waits on G-30, so it reads "not recorded". The owner-capital limits are G-18's limits in force, each with the setter whose value holds. |
| Company library | `packages/control/library/` submits, approves, withdraws, searches and records items on Postgres with the `spec/library/` rules ported to `packages/core/library/`, writes each item's card into the brain, opens `gm.library_update` tasks, and holds checkout for a withdrawn legal version. Migration 0039 enforces the lifecycle and G-81 on a direct write. `packages/executor/library/tags.ts` publishes each design or code version as a protected tag in GitLab's `library` group with the group's own token, and refuses to move or delete one, proved against the fake GitLab. A second fixture venture launches from the first one's legal templates, brand and site starter, and passes the launch gate in rehearsal. The live `library` group and its token are the operator's, in [the runbook](../runbooks/gitlab.md#the-library-group). |
| Venture delivery | developer, designer and QA sandboxes scoped to one venture's repository, the designer image with impeccable at its pinned commit and engine checksum, the venture CI template with its license check and detector, the runner job checks, `deploy.release` with G-60 in `control`, in the database and in the executor's recheck, the capability claim on the traffic switch, preview, release and rollback on Container Apps, the hourly synthetic checks as a loop cycle, and release-check findings filed as tickets. Proven against the fake GitLab, the fake Container Apps and Postgres. A real preview, release and rollback on Azure are the operator's Live steps in [the deploy README](../../packages/executor/deploy/README.md). No QA worker tool calls the release check yet. |
| Nightly rehearsal | PR-17's offset clock, Postgres under libfaketime with point-in-time recovery, the audit job's `restore`, the fake provider network, the synthetic customers, the six drills, the report, the deploy gate and the nightly workflow are in [`rehearsal/`](../../rehearsal/README.md) and `.github/workflows/nightly.yml`, with [the runbook](../runbooks/rehearsal.md). The restore drill passed on its own on 17 December 2026: it rebuilt 40 anchored events row for row and writes reopened. The night runs `control`, the executor and the runner as processes, with every provider a fake and every agent session a script. No night has passed. Night 5, at commit `8bc7830` on 18 December 2026, ran locally: 28 of its 51 steps passed, 6 were seeded and 17 failed, and 5 of its 6 drills passed, all but the canary drill. Each seeded or failed row names the owner question it waits on. The image is untested until CI builds it. |

The decision trail for this spec is [`.audit/spec-v1.tsv`](../../.audit/spec-v1.tsv).
