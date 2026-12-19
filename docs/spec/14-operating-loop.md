# Operating loop

The other documents say what agents may do. This one says what runs every day, week and month, what keeps it running when a step stalls, and how the work gets cheaper over time.

The numbers in this document are launch defaults. They live in `spec/policy/operating.launch.json`, which the owner signs under O-16, and code reads them from there, never from this text.

Four rules hold throughout:

- Every cycle produces a typed output by a deadline, and the next cycle reads that output.
- Plain code watches the loop. No agent checks its own liveness.
- The owner's time is budgeted like money.
- Agents coordinate through task records and the event log, never by talking to each other.

## Cycles

All times are in the entity's local time. A daily cycle's deadline is a local time, the first after the run's planned time, so it keeps its wall time on a DST day: 08:00 stays 08:00 on the spring-forward and fall-back days. A local time that a DST change skips moves forward by the gap, so a run planned at a skipped 00:00 runs at the first instant of that day, and its day is that day. `control` schedules each cycle as a job and records each run once, as a `cycle_run` row (`cyc_`) with its planned time, deadline, start, and either its parsed output or the reason it was missed. Nothing updates the row. A run whose planned time is already recorded completed does nothing, so a second run of a period calls nothing. A run claims its planned time before it starts and holds the claim until it is recorded, so two runs of one period at once take turns and only one does the work. The claim is a database session of the run's own, outside `control`'s connection pool, so the run's start, its work and its record draw on the whole pool: one run on a pool of one connection, and N runs at once on a pool of N, each finish. The registry in `packages/control/loop/cycles.ts` declares every cycle below that code runs, and the cron entries are generated from it (G-33).

| Cycle | Trigger | Reads | Produces | Deadline | Owner |
|---|---|---|---|---|---|
| Daily reconcile | the bank feed sync | bank feed, processor events | `reconciliation.daily`: matched items and the suspense list. Each run first posts, as the Controller, each processor event the executor stored that is not posted yet, with each sale's refund holdback from its offer's window, then releases each holdback due, both under the processor connector manifest's dispute window, as [receipts and holdbacks](05-treasury.md#receipts-and-holdbacks) says. A policy whose `dispute_days` falls short of that window fails the run | 07:00 | Controller. Code does the matching. |
| Daily venture review | `reconciliation.daily` | the venture briefing | `venture.daily_report`: state, metric changes, exceptions, the tasks planned with their budgets, hires and retirements, staffing requests, the decisions requested | 09:00 | GM |
| Task execution | a planned task | the task and its briefing | an accepted artifact or receipt | the task's own deadline | the assigned role |
| Weekly treasury review | Monday 06:00 | ledger and policy | `treasury.reviewed`, which waits until suspense is empty, as [treasury review](05-treasury.md#treasury-review) says | 06:30 | `control`. No agent. |
| Weekly research review | Monday 09:00 | the pipeline, finished experiments | a ranked pipeline, new registrations, archived ideas | Monday 17:00 | Research lead |
| Weekly capital review | both Monday reviews | the week's daily reports, the treasury review, the research ranking, open staffing requests with the Controller's input | `capital.memo`, the allocation decisions and the venture staffing allowances. The cycle's output is the CEO's capital review report: `memo`, `ranking` and `limit_changes` | Tuesday 12:00 | CEO, with the independent challenge where material |
| Weekly owner batch | the owner's chosen slot (O-13) | the owner queue | cleared exceptions, signed standing authorizations | the end of the slot | owner. The CEO prepares the queue. |
| Weekly improvement review | Wednesday 09:00 | the improvement backlog | `improvement.decided`: up to 5 items assigned to builders | Wednesday 17:00 | `control`. The Platform lead checks the assignments. |
| Monthly close | the first business day | ledger, reconciliations | the close package in [treasury](05-treasury.md#reconciliation-and-close) | the fifth business day | Controller, reviewed by the independent reviewer |
| Monthly scoring | after the close | archived forecasts, outcomes, evaluation results | forecast scores, refreshed evaluation sets, repriced model registry. The cycle's output is the independent reviewer's `forecast_scores`. The Platform lead's half has no task type yet | the tenth business day | the independent reviewer scores the forecasts. The Platform lead refreshes the evaluation sets and reprices the model registry. |
| Audit segment | every `audit.segment_minutes` | new events | a segment in the audit store | the next segment | the `audit` job. No agent. |
| Audit verification and reconciliation | daily, after `reconciliation.daily` | the whole chain, the segments, each connector's effects feed, the Activity Log export | `audit.verified`, or `audit.chain_broken` and `effect.unexplained` items | 09:00 | the `audit` job. The Controller acts on what it finds. |
| Subscription review | daily | the subscription register, usage feeds | `renewal_due` review tasks, and cancel tasks for subscriptions idle `provisioning.idle_days_before_cancel` | 08:00 | `control`. The accountable roles act. |
| Self-hosted version check | daily | each self-hosted tool's version and its vendor's releases | `version.checked`: the upgrades due, and an upgrade task for the Platform lead, of the registered type `platform.self_hosted_upgrade`, when a security release is out or the tool falls `provisioning.self_hosted_max_minor_releases_behind` releases behind. The task is due by the security release's deadline, `provisioning.self_hosted_security_patch_days` after it came out, or that many days after the check when none is out. `control` keeps one open task per tool and version, and opens another once it closes while the upgrade is still due. A run the owner stop refuses records no upgrade and its `refused` holds | 10:00 | `control`. `checkVersions` opens the task. The Platform lead acts. |
| Transcript purge | daily | transcripts past `audit.transcript_retention_days` | `transcript.purged`, except held ones | 23:59 | the `audit` job. No agent. |
| Monthly policy review | after the scoring | policy, scores, incidents | a signed policy version or "no change" | owner's choice | owner |
| Money invariants | daily 07:00 | the event log, the treasury rows | the [money invariants](#watchdog) check: `checkInvariants`, the event log replayed through `apply`, and its differences from the rows (G-15) | 08:00 | `control`. No agent. |
| Mail subscriptions | every 60 minutes | each mail folder's Graph subscription | a first subscription for each watched folder that has none, renewals once `dueForRenewal` says so, and a new subscription for an expired one, or for one whose renewal Graph answers with 404. A run the owner stop or an audit hold refuses records nothing kept and its `refused` holds | the next run | `control`. The executor entry makes the calls. |
| Mailbox isolation test | Sunday 03:00 | the isolation report | a hold on every mail connector when a check fails (G-27) | Monday 03:00 | `control`. Compliance acts on a hold. |
| Case review | daily 00:00 | decided cases and their review dates | `cases.reopened`: `reopenDue` reopens each decided case whose review date is the run's local day or earlier, and its action is held again (G-48) | 08:00 | `control`. Compliance acts on a reopened case. |
| Change plan expiry | daily 00:00 | change plans past their expiry | `plans.expired`: infra's `expire` moves each plan past its expiry with no change in flight to `expired`, and frees the cost of each failed or expired plan ([infrastructure changes](16-objectives-and-delivery.md#infrastructure-changes)) | 08:00 | `control`. No agent. |
| Processor backfill | daily 00:00 | each live processor connector of the entity, its last backfill, and the owner stops lifted since | `processor.backfilled`: `feedCycle` backfills each connector from a day before its last backfill, and once from the start of each lifted stop, as the [processor connector](../../packages/connectors/processor/README.md) says. A backfill a stop refuses is in the output and runs again next time | 07:00, the daily reconcile's deadline | `control`. The executor entry runs `feedCycle` as `office_executor`. A missed run alerts the Platform lead, and a second miss in a week the owner too. |
| Runner dispatch | every minute | each venture's pending CI jobs on the [internal GitLab](18-venture-infrastructure.md#the-internal-gitlab), and its runner job's executions | `runners.dispatched`: one execution of the venture's own runner job for each pending CI job, up to two a venture, and whether the GitLab VM was running, which the backups check counts. While the VM is not running it reads nothing and starts nothing | 5 minutes after its planned time | `control`. `dispatchRunners` in `packages/control/loop/store.ts` records the run, and the executor makes the calls through its port, `dispatchPort` in `packages/executor/infra/runners.ts`. The version check runs the same way, as `checkVersions` through `versionCheck`. |
| Synthetic checks | hourly | each operating venture's live site, and its latest release of the last hour or not yet checked while serving | `synthetic.checked`: the checks that failed, the releases rolled back and the tickets filed. A check that fails within an hour after a release, or at the first run that checks it while it serves, rolls that release back first, only the venture's latest and once a run, as [releases](16-objectives-and-delivery.md#releases) says. A venture whose checks fail to run stops no other venture's, and the run fails naming it | 60 minutes after its planned time | `control`. `checkSites` in `packages/control/loop/store.ts` records the run, through its port, `releases.hourly` in `packages/control/delivery/release.ts`. |
| Library updates | daily 00:00 | the library's approved versions, each venture's instances | `library.update_opened`: an update task for each instance on an older version, as the [company library](19-company-library.md) says (G-83). The output lists the tasks `opened` and `skipped` | 08:00 | `control`. Each venture's GM acts. |
| Venture evaluation | daily 07:00, after the processor backfill | each operating venture's windows and payment feed | `venture.evaluated`: each operating venture's verdict, and whether it moved (G-42). An evaluation that is refused fails the run | 09:00 | `control`. No agent. |
| Brain reverification | Sunday 04:00 | a sample of the brain's verified claims | `brain.reverified`: the claims sampled for re-verification, as [the brain](09-memory.md#review-windows) says | 24 hours after its planned time | `control`, only when its entry has the brain: `BRAIN_DIR`, `BRAIN_WORKER_URL` and `BRAIN_BUNDLES` all set. |
| Brain bundle | daily 02:00 | the brain's repository | `brain.bundled`: the nightly git bundle and its blob | 06:00 | `control`, under the same condition as the brain reverification. |
`control` opens the task of each agent cycle when its run is due, and starts the run:

| Cycle | Task type | Owner | Report kind |
|---|---|---|---|
| `venture.daily_review` | `gm.daily_review`, one for each venture that is not commercially or financially closed | its GM | `venture.daily_report` |
| `research.weekly_review` | `research.weekly_review` | Research lead | `research.ranking` |
| `capital.weekly_review` | `ceo.capital_review` | CEO | `capital.memo` |
| `close.monthly` | `controller.monthly_close` | Controller | `close.package` |
| `scoring.monthly` | `reviewer.monthly_scoring` | independent reviewer | `scoring.monthly` |

`control` records the run completed when the owner's report of that kind lands by the deadline. Otherwise the watchdog records it missed. `control` also records the audit job's cycles, `audit.segment`, `audit.verification` and `transcript.purge`, from the job's own events, because only `control` inserts `cycle_run`. `transcript.purge` completes when no transcript past `audit.transcript_retention_days` is left unpurged and unheld. `control`'s scheduler plans at most once per clock minute: each idle cycle's runs planned up to now whose deadline has not passed, in order. A run that throws is tried again at the next tick, while its deadline has not passed. A rehearsal may replace a cycle's cadence and deadline through `control`'s cadence dependency, for both the tick and the watchdog. The production entry sets none, and `control`'s start line names any override.

A cycle that passes its deadline records `cycle.missed`. A held run does not: when the owner stop or an audit hold refuses the provider call of a `mail.subscriptions` run, or the owner stop that of a `self_hosted.version_check` run, as the [holds](03-domain-model.md#holds) say, the run completes with its empty output and `refused`, the classes of the holds in force when it failed, and the next run after the release does the work, as the processor backfill's does. So a `cycle.missed` planned under a hold is a defect like any other miss, and the nightly rehearsal's cycles step fails on it, naming the hold. Output that fails its schema records `cycle.missed` too, on time or late: the event's reason is `output_invalid`, it keeps only the schema's problems, and the output counts as no report. Output that parses but arrives after the deadline records `cycle.missed` too: the run's reason names the deadline, the event's reason is `output_late`, and the event keeps the late output. Late output is kept whichever comes first. When a watchdog pass has already recorded the run missed, the run keeps the pass's record and a second `cycle.missed` keeps the output, once per run. A cycle can declare that its missed runs coalesce, as the runner dispatch does, since one a minute would make an executor outage thousands of rows and a page a minute. Its runs since the last completed one are one outage: each watchdog pass records one `cycle.missed`, for the latest planned run, with the count of runs missed since the last completed one, and leaves the earlier runs unrecorded. The Platform lead is alerted once no run has completed for `loop.watchdog.outage_alert_minutes`, 15 at launch, under a key named by the outage's start, so later passes raise nothing new. The owner is added once the outage lasts `loop.watchdog.outage_owner_hours`, 2 at launch, under the same start. A run that completes ends the outage and clears its alert. The second-miss rule does not apply to it. The supervisor of a cycle owned by `control` or the `audit` job is the Platform lead. Its output is then absent, and each downstream cycle runs on what it has and says so in its own output. A GM that misses the daily review dispatches no new discretionary tasks that day: `control` refuses the GM a P1 to P3 task for that business, `daily_review_missed`, until the next day. Customer obligations still run.

## Briefings

An agent run starts from a briefing, not from raw history. Code builds the briefing from the projections:

1. the role prompt, the task type's playbook and a summary of the policy in force
2. the role's open tasks and the decisions waiting on it
3. changed metrics, each with its target and its change since the last cycle
4. exceptions and watchdog alerts in the role's scope
5. up to 10 verified claims from the [brain](09-memory.md), ranked for the task, plus the `README.md` index of the role's main scope
6. the budget left for the task, the role and the route

The first item changes rarely, so it goes first and is cached. The rest varies, so it comes after. A run of a research team task type also gets the [research constraints](10-research-and-ventures.md#budget-and-resource-constraints) in the fixed part, after the policy summary and before the task, within 25% of the briefing cap in force, `loop.briefing_max_tokens`. A section over that share folds the per-route staffing and usage lists into totals (the routes, the unassigned allowance summed, the routes with no usage report, and of the others the least left before the switch and the earliest reset) and says the lists are left out, so the totals are what research has, keeping every money and stage figure whole. Only a folded section still over the share refuses the run as `constraints_over_share`, rather than drop a figure. A briefing is capped at 8,000 tokens, `loop.briefing_max_tokens`, counted as one token per three UTF-8 bytes, rounded up per section, and one more for the blank line before each part after the first, so the briefing's own text never counts more: a count that needs no tokenizer and no network and gives the same answer on every machine, and whose ratio to each provider's own count PR-17's Live run records. The first item, the research constraints and the task itself are never dropped. A briefing over the cap drops whole sections, never part of one, lowest priority first: the claims, then the metrics, the open tasks and decisions, the exceptions and alerts, and last the budget. It then names what it left out. An agent that needs more calls `query`. [`packages/control/briefings`](../../packages/control/briefings/README.md) builds it: `control` loads the sections for the role the task belongs to, so a task refused at a cap and sent to a supervisor as `task.capped` is in that supervisor's next briefing, under the exceptions and alerts. The exceptions there are the open holds that cover the role's business, a hold on the entity or the portfolio covering every business, and the open owner exceptions of its business. A director's businesses are the ventures its staffing pool holds when the briefing loads, as [staffing allowances](06-agents-and-models.md#staffing-allowances) assign them: a venture's GM answers to that director, and work capped for the GM, its alerts and its decisions go to that director's briefing and no other's. The same scope bounds the director's tasks: `control` refuses a director as the owner or creator of a task of a venture its pool does not hold, as `business_mismatch`, while its own tasks outside every business stay allowed. A role over the whole entity gets every open hold and owner exception in the entity. Until the metric registry (PR-15b) and the brain (PR-13) exist, the metrics and claims sections say they are not available, and so does the budget section for the role's allowance (PR-12c) and the route's share by use.

## Task types

Every task names a task type from the registry in [`task-types/`](../../task-types/README.md). A task type (`tty_`) has:

| Field | Meaning |
|---|---|
| `role` | the role that runs it |
| `skill` | the role skill in [`roles/`](../../roles/README.md) its runs load. The `role` must be in the skill's `runs_as`. |
| `opens_with` | the command a session opens with: `/pstack:poteto-mode` for a task type whose skill uses pstack, per [development](16-objectives-and-delivery.md#development-work-runs-in-poteto-mode), or none |
| `tools`, `sandbox` | the agent tools its runs are granted, and whether they run in a sandbox |
| `reusable_kind` | the library kind its output belongs to, if any. A result then needs a library search record, as the [company library](19-company-library.md) says. |
| `tier` | the model tier, per [agents and models](06-agents-and-models.md#model-tiers) |
| `priority` | the most urgent [priority class](#scheduling-and-usage) its tasks open in, P2 when the file names none. Whoever opens a task may give it a lower class, never a higher one, so only a P0 task type opens P0 work. `adhoc` is P2. |
| `budget` | calls, tokens and usage per run |
| `input`, `output` | JSON schemas, and the report kind the result is attached as. Every field fails closed on what it holds: each string, integer and boolean names one of the [data classes](04-authority.md#data-flow-table) in `x-data-class`, and each string and integer states `x-money: true` or `false`. A file with a field that lacks either fails to load, and an object or a list names neither. A field with `x-money: true` or the data class `customer_personal` or `payment_reference` makes the task type touch money or customer data. So does a grant of a tool that can move money, whatever the schemas say: any tool outside `query`, `report`, `consult`, `propose_claim` and `propose_improvement`. `request_action` and `decide` reach authority, and `submit` will create ledger corrections and change plans. Load cannot tell that a field labelled `x-money: false` holds money, so review of the task-type file is the guard against a false label. |
| `acceptance` | how a result is accepted: a deterministic check, a reviewer model, or a person. Prefer the deterministic check. A person's acceptance is recorded with the person's role, names no run and moves no ladder. That role is `owner` or `counsel`, the people [authority](04-authority.md#roles-at-launch) and [legal](11-legal-compliance.md) name, spelled exactly, and never an identity an agent runs as. A reviewer is told apart from the claimant by role id: a role row is one hire, so a second hire with the claimant's business and name may review. A task reaches `done` on any accepted run of its own, even when a later run was rejected: in the transaction that records its first accepted result, by a check, the sample, a reviewer, a `reviewer.acceptance` run's verdict or a person, `control` moves it from `open`, `claimed` or `waiting` to `done` and records `task.done` after `task.judged`. A rejection leaves the task as it is, and 0023's trigger still refuses `done` with no accepted acceptance row (G-34). |
| `eval_set` | held-out inputs with expected results |
| `playbook` | the versioned prompt file |
| `level` | its place on the automation ladder, per business. `control` keeps it, never the file. |
| `stats` | runs, acceptance rate and usage per accepted result, per business, updated by `control` as it judges each run |

`control` judges each finished run that attached its type's result, every minute, oldest first, and records a verdict once. A check or the L2 and L3 sample decides at once. A result a reviewer model accepts waits on a review: `control` opens one `reviewer.acceptance` task for the run, P1, in the reviewed task's business, owned by an independent reviewer whose role id is not the claimant's, with the reviewed task type, the reviewer tier its acceptance names, the sample draw at L2 and L3, and the reviewed input and result. With no such reviewer the run is refused `no_reviewer` and judged again on the next pass. `control` refuses a review whose tier is not `reviewer.acceptance`'s, or whose reviewed type touches a data class `reviewer.acceptance` does not declare. The reviewer runs the task like any other: the verdict is a `review.verdict` report naming the run, its `accepted` and its reason, and that report's own check accepts it only when it names the task's run. In the transaction that accepts the review, `control` records the reviewed run's acceptance `via reviewer`, by the review run's role id, at the level its task type holds then, with the draw, and runs the reviewed type's acceptance effects there: the monthly close closes its month with the verdict. A review run whose role is the claimant is refused `self_review` and records nothing. A person accepts the types whose file names one, so the judging pass leaves their runs to that person. The owner accepts or rejects them on the console's [Results page](#results-the-owner-accepts).

Work that fits no task type runs as `adhoc`. An `adhoc` task gets half the usual budget, and a reviewer model must accept every result, so `adhoc` has no level and never moves on the ladder. `adhoc` has no evaluation set either, so it borrows one under G-36: an `adhoc` run starts only when a registered task type of the same skill, with the same tier and so the same binding and data terms, the same sandbox and opening command, every tool `adhoc` grants and every data class its schemas declare, has passing replay, shadow and canary records for the key the runner recomputes with that type's name, content hash and tools, and so with the same `roles/COMMON.md`, skill and third-party pins. With no such type, the runner refuses the run with `no_evaluation`, which fails closed. A reviewer still accepts every result, and the half budget stays. When the same `adhoc` work happens three times, `control` proposes a new task type to the improvement backlog, once, and each later repeat adds a signal to that item while it is open. The same work is the same role and skill with the same description, once case, punctuation and every word that holds a digit are set aside. A hyphen joins the word it is in, so "e-mail" is "email", and a description of punctuation alone is refused. Setting aside every digit-holding word also joins work that a number tells apart, such as "the S1 ticket" and "the S3 ticket".

The [mail connector](08-connectors.md) opens two task types, for an inbound message and for a draft a reply may have left. The connector names no priority class, so the database gives each one as it opens: `mail.inbound` is P0, a customer obligation, and `mail.draft_left` is P1, the mailbox's daily upkeep, since the left draft stays unsent while it waits.

- `mail.inbound` is registered. The venture's GM runs it with the `support` skill, since no venture has hired a support worker yet. Its run reads the message its task answers, and no other, with `read_message`: its text labeled `untrusted`, its lead, and its sender as a customer id with that customer's sales, never an address. It answers with `request_action`: a `mail.send` to the lead, which replies on the message's thread, and a `refund` of the original charge when the customer asks for one. The owner accepts its result, so the owner sees every answer and refund the GM requested. A customer who asks to change their contact from the new address, naming their order, is handed to Compliance: the run's `mail.handled` report names `contact_change: { order }`, and a customer who asks from the old address is asked to write once from the new one.
- `compliance.contact_change` is registered (L63). In the transaction that records the owner's acceptance of a `mail.inbound` task whose report names a contact change, `control` opens one Compliance task, P1, due a day later, with the input `{customer, lead}`: the customer of the business's first sale that names the order, as [L41](04-authority.md#data-flow-table) resolves an order, and the lead of the message the task answers. An order no sale of the business names opens none, and a lead that already has its task opens no second one. A task the registry refuses refuses the acceptance. Compliance's run reads that lead with `read_message`, which reads the message its task answers or else the lead its task's input names, of the task's own business only. It requests `customer.change_contact` naming the customer and the lead, never an address, and reports `contact_change.requested`. A reviewer model accepts its result.
- `compliance.contact_confirmation` is registered (L65). In the transaction that records the GM's approval of a `customer.change_contact`, the approval's apply records the new address pending and opens one Compliance task, P1, due a day later, with the input `{customer}`. A task the registry refuses undoes the approval. Compliance's run requests a `mail.send` to the customer with no body, which names the pending contact's confirmation body and goes to the old address ([data-flow table](04-authority.md#data-flow-table)), and reports `contact_confirmation.requested`. The approver the authority routes it to decides it, and `control`'s minute dispatch sends it through the executor. A reviewer model accepts its result.
- `mail.draft_left` is outside the registry. No task-type file describes its work: a person deletes a left draft in the mailbox.

A task of a type outside the registry reaches `done` when `control` records the owner's acceptance of it, the way it records a person's acceptance for a task type whose file names one. The owner role of the task never accepts it. `control` refuses a person whose role is over a business of another entity, `entity_mismatch`, before it writes anything. A role over no business, such as the owner's, has no entity of record, so for it the console's entity-scoped read is the guard until a role carries its entity, which is an owner question (03's domain model). Test fixtures insert other task types that run only in tests.

### The automation ladder

| Level | Who does the work | Who checks it |
|---|---|---|
| L1 | an agent | every result is checked: by the task type's deterministic check, or by a reviewer |
| L2 | an agent | a deterministic check still checks every result; a reviewer checks a random 10% sample |
| L3 | code | the agent handles only the exceptions that the code raises |

- A task type moves from L1 to L2 after 20 runs with at least 95% accepted, and no money or data incident.
- On entering L2, `control` files an improvement item to turn it into code, and the weekly improvement review ranks it. It reaches L3 when the code passes the task type's evaluation set and replays the last 50 runs with the same accepted outputs.
- Any money or data incident moves a task type back one level, or holds it at L1. `control` keeps the ref of the incident that holds it, and only the review of that incident, by a role that has never claimed one of its runs, judged or not, lets it move up again.
- `control` counts a run in its task's business, or for work outside any business in the entity that opened the task, and refuses a run recorded under another entity or none. It also refuses to open a task, to apply an incident or its review, or to build a run's request, for a business or a task of another entity, and for an entity that does not exist. It refuses a task whose owner or creator is not a role, is a role over another entity's business, or is a role over another business than the task's, a task outside every business included. It refuses a child task under a parent of another business the same way, a child outside every business included, so no role uses up another business's fan-out; a parent outside every business, such as a CEO's task, takes children of any business. A role over a business works for that business only: [06](06-agents-and-models.md#hiring-workers) pools no worker across ventures. A role over no business, such as the CEO, has no entity of record, so its tasks are not checked this way: its briefing and the watchdog count only the work of their own entity, a task outside any business being the entity's whose `task.created` event opened it. It records a verdict only at the level the task type holds when the verdict is written: when the level changed while the result was judged, it drops the verdict and judges the run again, once.
- A task type that touches money or customer data starts at L1 in each business, whatever its history elsewhere. Any other starts at the lowest level it holds in the entity's other businesses, or at L1.

The share of runs at L3 is the loop's main efficiency measure. See [metrics](12-metrics-and-office.md).

## Scheduling and usage

The `runner` takes work from one queue in priority classes.

| Class | Holds | Starved? |
|---|---|---|
| P0 | customer obligations, money exceptions, holds, S1 tickets | never. P0 has a reserved 10% of every route, `p0_reserved_bps` in the operating policy. |
| P1 | daily venture operations | waits only for P0 |
| P2 | experiments and S2 to S4 tickets | waits for P0 and P1 |
| P3 | research sourcing, improvement work, evaluations | runs on spare usage |

Within a class, the earliest deadline runs first. Four rules keep usage inside the accounts' weekly limits:

- **Briefings.** Each run starts from a capped briefing, never from raw history, as above.
- **Account switching.** New work moves to the next account with room as each passes its switch threshold, per [agents and models](06-agents-and-models.md#runtime-runs-on-plan-usage). When every account has passed it, P2 and P3 work queues.
- **Off-peak work.** P3 work runs late in each account's week, after the week's P0 to P2 work has its share: only once `plan_usage.p3_after_week_bps`, 70%, of that account's week has passed, and below its switch threshold. The week is the provider's: it ends at the reset instant the account's tool last reported and starts seven days before, on the runner's clock, with no time zone. An account with no current report has no known week, so P3 work waits on it. Nor does a report whose reset is more than seven days ahead name a week, since no provider's week is longer: the runner then counts the account's runs of the last seven days, as with no report, and what the report says the account used still counts.
- **Fan-out caps.** A task creates at most 5 child tasks, the task tree is at most 3 levels deep, and each role creates at most 40 tasks a day. A task at a cap goes to its supervisor instead. The database refuses the sixth child and a fourth level, so no insert bypasses them. A task moved under another parent takes its subtree along: the move is refused if a task of that subtree would reach a fourth level, or if the new parent is in that subtree. Moves take turns on one lock, and a move holds the lock of every task it moves that a child insert takes, so two moves, or a move and an insert, at once are judged as if one ran after the other. A loop of parents already in the rows is refused, never walked forever. Its trigger reads the caps from the `fan_out_limit` row, which `grants.sql` writes from `loop.fan_out` in `spec/policy/operating.launch.json` on every migration run, because a signed policy version holds only the treasury keys (G-08). Without the row it refuses every child. Sibling inserts take turns on a lock per parent, and a child is inserted only under READ COMMITTED: a REPEATABLE READ or SERIALIZABLE snapshot taken before the lock can miss a sibling that a READ COMMITTED transaction added meanwhile. `control` records `task.capped` for the supervisor of the parent's owner. `control` enforces the per-role daily cap as it opens a task, which names the role that creates it: the role's day is the control plane's day in its time zone, and the count is the `task.created` events that name the role as `by`. The control plane runs in the entity's time zone, with one entity at launch, so whoever composes it passes the same zone to `taskControl` and to the loop: the cap's day, G-33's day and the day the loop plans the daily review on are one day. A task at the cap is refused and goes to the supervisor of the role that created it as `task.capped`.

Work-in-progress limits keep the portfolio narrow:

| Stage | Limit at launch |
|---|---|
| ideas in Screen | 10 |
| ideas in Model | 5 |
| experiments in Test | 3 |
| live pilots | 1 |
| open tasks per role | 10 |

`control` enforces the open-task limit as it opens a task: the owner's open, claimed and waiting tasks count, whoever opened them, and a task past the limit is refused and goes to the owner's supervisor as `task.capped`. P0 work, which only a P0 task type opens, and work no role creates, such as `control`'s own and the mail connector's, are never refused by a per-role cap: they open, count, and `control` still records `task.capped` for each one it opens past a cap. Per-role locks make one role's opens take turns. The caps watchdog check raises one alert per role, cap and day. The mail connector opens its tasks without `control`, so no `task.capped` names them: each watchdog pass also counts every role's open, claimed and waiting tasks itself, and a role holding more than the limit has the open-task cap's alert for the control plane's day of the pass, the same alert a `task.capped` of that role and day raises. The stage limits are enforced where each stage lives: Screen, Model and Test by [research](10-research-and-ventures.md), live pilots by the venture lifecycle.

The monthly scoring cycle measures usage per accepted result by task type.

## Watchdog

The watchdog is plain code in `control`. It runs every 15 minutes, needs no model, and writes `watchdog.alert` events.

| Check | Alert when | Goes to |
|---|---|---|
| cycles | a cycle passes its deadline. A cycle whose missed runs coalesce, the every-minute runner dispatch, alerts only once no run has completed for `loop.watchdog.outage_alert_minutes` | the cycle owner's supervisor. A second miss in a week goes to the owner. For a coalescing cycle, the owner is added once the outage lasts `loop.watchdog.outage_owner_hours`. |
| P0 queue | the oldest P0 task is older than 2 hours | the CEO. After 8 hours, the owner. |
| tasks | a task passes its deadline | the task owner's supervisor |
| plan routes | every account has passed its switch threshold, an account used 80% of its week in the first 4 days, or an account reports a warning or a suspension | the CEO. A warning or suspension also goes to the owner at once, and the account leaves routing. |
| bank feed | the feed is stale | the Controller and the owner. Spending stops on its own, per [treasury](05-treasury.md#feed-freshness). |
| owner queue | an owner exception is older than 7 days | the owner's weekly batch, at the top |
| caps | a fan-out or work-in-progress cap is hit | Platform lead |
| staffing | a staffing request waits more than one business day for the Controller's input, or a worker has had no task for 14 days | the CEO. An idle worker is retired automatically. |
| money invariants | the live treasury state fails `checkInvariants` from `spec/treasury/model.ts`, run daily | a treasury hold on the entity, and the owner at once |
| backups | a self-hosted tool's latest `backup.finished` reports a failed backup, or its VM has run more than 26 hours since its last good one, counted in the runner dispatch's minutes that found it running ([the internal GitLab](18-venture-infrastructure.md#the-internal-gitlab)) | the Platform lead, until a later backup succeeds |
| audit | a chain's latest verdict is `audit.chain_broken`, or an `effect.unexplained` is open: no treasury hold placed after it has been released | a break goes to the owner. An unexplained effect goes to the Controller and the owner, with a treasury hold on the entity. See [audit](17-audit-and-transcripts.md#reconciling-against-the-providers). |

`control` runs a pass every `loop.watchdog_interval_minutes` and writes the `watchdog` heartbeat after each pass that commits. A pass that throws is reported and the next one runs on schedule, so passes that keep failing write no heartbeat and the [dead-man's switch](#dead-mans-switch) fires. A pass reads one snapshot, decides its alerts in plain code, and records every alert, cleared alert and missed run as events in one transaction. Passes of one entity take turns: each holds the entity's watchdog lock from before it reads until it commits, so two passes that overlap, such as the 15-minute pass and the one the money check runs, record each alert once and place the hold once. A pass carries out two acts itself: it records a missed run, and it places the treasury hold in its own transaction, before the alert, so the hold and its alert commit together or not at all, and the pass needs no second database connection while it holds the lock. Two acts are named on the alert, as its `acts`: `leave_routing` for an account that reports a warning or a suspension, and `retire` for an idle worker. The runner carries out the first itself: it takes a warned or suspended account out of routing in the transaction that records the signal (PR-12). The pass carries out the second itself: it reads each worker's last task and the staffing requests that wait on the CEO or the owner, and retires an idle worker through staffing's own retirement in the pass's transaction (PR-12c), so the worker retires with its alert or not at all. The pass reads every plan account, counted as the runner counts it (PR-12b): a warned or suspended account counts toward neither the every-account check nor the early one, and its own alert stays open while its row says so, which is for good; an account with no known week, from no current report or a reset more than seven days ahead, leaves the early check.

The money invariants check reads the live treasury rows, runs `checkInvariants` on them, replays the entity's treasury events through `apply`, each under the policy version it names, and compares the two states field by field: cleared cash, the reserve share, the limit basis, the feed time, each envelope and cut, and each ceiling, obligation, suspense item and reservation. An invariant failure, a difference, or an event that no longer applies on replay places the hold (G-15). So does a check that finishes after its deadline, before or after a watchdog pass records its run missed: the miss alerts the Platform lead, and the problems its `cycle.missed` event keeps still place the hold and go to the owner. Only a late output that parses counts as a check: one that fails the schema neither clears the money alert nor places the hold. It does not compare cleared cash with the bank's own balance, because the feed carries none: the statement import in `packages/control/ledger/statement.ts` maps each line's date, description, amount or debit and credit, an optional reference and an optional cleared status, and no balance. Cleared cash moves only with the lines imported, so a line the feed never delivered moves the bank's balance and not cleared cash, the rows and the replay agree, and the check passes. Until the feed carries a balance, nothing in the control plane compares the two. Whether to add one is an open owner decision.

### Dead-man's switch

The watchdog cannot report its own death. The watchdog writes a heartbeat to object storage after each pass, and the daily venture review writes one after each `venture.daily_report`. A separate check reads both. It is an Azure Monitor log search alert on the storage account's blob logs, run every 15 minutes, that fires when the watchdog's heartbeat has had no write for 2 hours, or the daily report's for 26 hours. The windows are the operating policy's `loop.deadman_heartbeat_hours` and `loop.deadman_daily_report_hours`. An action group emails the owner. It needs no code and no identity of its own, and it shares nothing with the control plane: control's identity can write the two heartbeat blobs and nothing else there. The operator deploys it from `infra/deadman/`, whose runbook holds the deploy and the stop drill, outside every change plan, and no runtime identity can change or remove it. It deploys watching the `watchdog` heartbeat only, because no daily report can land before the first venture exists, and an alert watching it from deploy would stay fired until then. Once the first venture's daily review has written its heartbeat, the operator redeploys it with the `daily-report` heartbeat added. The alert rule costs about $0.60 a month once it watches both heartbeats, and $0.55 before: $0.50 for a rule evaluated every 15 minutes, and $0.05 for each time series, one per heartbeat it watches. The action group's first 1,000 emails a month are free. Both are per the Azure Retail Prices API on 7 December 2026. A log search alert is weaker at noticing missing data than present data, and logs that arrive more than about 30 minutes late can raise a false alert, as the runbook's limits section explains; the windows are hours long, so a late log costs at worst one false email.

## Accountability

Plain code finds work that is not getting done and makes the accountable manager act on it. A manager who does not act is acted on by the role above. The rules are a reference model in `spec/loop/followups.ts`, checked by `node spec/loop/check.ts`. Their thresholds are the `accountability` section of the operating policy.

### The chain

| Work belongs to | Accountable | The role above |
|---|---|---|
| a venture | its GM | the venture's director, or the CEO while no director exists |
| a department | its lead | the CEO |
| a director's ventures | the director | the CEO |
| the company | the CEO | the owner |

### What counts as not getting done

| Kind | When | Accountable |
|---|---|---|
| `unassigned` | an open task has had no claimant for longer than its priority allows: 15 minutes for P0, 4 hours for P1, 1 day for P2, 3 days for P3 | the scope's manager |
| `stalled` | a claimed task has shown no progress for two leases, or has passed its deadline | the scope's manager |
| `capacity` | a venture has five or more P1 or P2 tasks unassigned past their limit | the GM. Hiring is the expected action. |
| `overdue_ticket` | an open ticket has passed its due time | the GM |
| `objective_at_risk` | after a quarter of an objective's time, a key result is more than 20 points behind its pace line, where the pace line is the share of time elapsed and progress is the share of the planned change achieved | the objective's owner |
| `objective_no_data` | a key result's metric has not updated in 7 days | the objective's owner |
| `undecided_renewal` | the notice deadline renewed a subscription because nobody decided its [renewal review](18-venture-infrastructure.md#subscriptions-and-licenses), and no role has decided on it since. A cancellation the deadline gives stands and opens none. | the role above the subscription's accountable role |

The watchdog runs detection on every pass. Each finding opens one follow-up (`fup_`) per item, never a second while one is open.

### What the accountable role must do

A follow-up closes only through a typed action. A comment alone closes nothing.

| Action | Means |
|---|---|
| assign | give the work to a named worker who has room |
| hire | file a staffing request under [hiring workers](06-agents-and-models.md#hiring-workers). The follow-up stays open until the worker is active and has claimed the work. |
| unblock | attach the missing input or decision |
| replan | split the work into new tasks with owners and deadlines, or cancel what is no longer needed, with a reason |
| extend | move the deadline once, by no more than its original length. A second extension needs the role above. |
| recovery plan | for an objective at risk: the cause, the actions with owners and dates, and a new forecast. The role above must accept it. |
| accept | the role above accepts a recovery plan, named by its action number. An unaccepted plan holds off nothing. |
| escalate | the holder hands the work up with the reason it cannot fix it |

After an action, the next watchdog pass checks the item again. The follow-up closes when the condition clears, and otherwise stays open until the action's own deadline. That deadline is the new deadline for `extend`, the key result's deadline for an accepted recovery plan, and the follow-up's due time counted from the action for the others. A follow-up whose condition clears with no action stays open: its holder records the action that cleared it, or the follow-up climbs at its due time. Only the holder and the role above act on a follow-up, and only the holder escalates it: the role above acts on the work itself. `control` records each action with its `followup.acted` event, and the database makes `assign`'s and `extend`'s moves on the task.

A task's progress is its claim, a wait, and its runs starting or finishing. Its lease is the one its latest claim recorded, and a claim that recorded none is judged by its deadline alone. A task opened before priority classes existed counts as P2.

### When the accountable role does not act

- A follow-up is due 1 hour after it opens for P0 work, 24 hours for P1, 48 hours for P2, and 96 hours for P3. Objectives count as P2.
- A follow-up past its due time with no action moves to the role above, with a fresh due time. The role above now acts on the work and on the manager: it assigns help, approves more allowance, takes the work over, or changes the plan.
- A third follow-up on the same item within 7 days opens one level up from the start, because the manager's fixes are not holding.
- When a follow-up at the CEO goes unanswered, it reaches the owner: at once for P0 work, otherwise in the weekly batch. It opens an owner exception, due within the P0 follow-up hour for P0 work and within 7 days otherwise, and climbs no further.
- The weekly capital review lists every follow-up that reached the CEO and every objective at risk.

### Managing the managers

Each manager has a record: follow-ups received, acted on in time, escalated and repeated, and the hit rate of its objectives. The role above sees it on the board. The record counts each role's turns holding a follow-up, which the database writes whenever a follow-up opens, climbs or closes: a turn ends closed; lapsed, when it climbs or is handed up with no action at its level by its due time, even if a later action held off the climb; climbed past the own deadline of an action taken in time; or handed up with `escalate` in time. Escalated counts the turns handed up, and repeated counts the follow-ups a role received on an item that had another follow-up in the repeat window. When more than `accountability.manager_review_lapses_per_month` of a manager's follow-ups pass their due time in a month, 3 at launch, the role above must review that manager. It can change the manager's playbook through the improvement loop, narrow its scope, or replace the role instance. The month is the control plane's. The lapse past the limit opens one review: a `ceo.review_manager` or `director.review_manager` task, company work of no business due in 7 days, and for the CEO an owner exception.

Escalating within the due time counts as acting. Only letting a follow-up pass its due time counts against a manager, so a role is never penalized for raising a real problem.

## The owner's week

### Standing authorizations

A standing authorization (`sta_`) is a signed owner approval for a class of actions, used instead of an approval for each instance. It names:

- the action class, the business and the counterparty
- a per-action cap, and a period cap over a rolling period of 1 to 90 days. The per-action cap is at most the period cap.
- an expiry of at most 90 days after the owner signs it
- any conditions, such as "only on the existing plan" or "only to the original charge"

A request that would route to the owner, and that a live standing authorization covers, is approved under it, and the decision records the `sta_` id. Treasury still checks envelopes, ceilings and the velocity cap. A standing authorization replaces the owner's per-instance approval, never the money checks.

Control checks cover once, when it first routes a request, and only when that route is to the owner alone. A request that reaches the owner by escalation is the owner's to decide in person. When several live authorizations cover a request, the one that expires first approves it. The decision names the owner as approver and expires no later than the authorization. The period cap counts every request approved under the authorization in the rolling period, one approved exactly a period ago included, and one that treasury later rejected included.

A standing authorization never covers the human-only acts in [authority](04-authority.md#the-owner-exceptions-inbox), a policy change, or a hold release.

### The weekly batch

The CEO prepares one owner queue each week, sorted by the value each item blocks. It includes onboarding packets for new vendor accounts, with a launch's packets together, and the CEO's proposed standing authorizations, each with the fields above and the past instances it would have covered. Each item shows the exact act, the deep link, and what resumes when it is done. The target is 30 minutes. Items that are due before the batch still reach the owner at once. Those are holds, the owner stop, and anything the watchdog sends to the owner.

### Owner-minutes are a cost

Each owner exception records the minutes the owner spent, from a timer in the console. The [metrics](12-metrics-and-office.md) charge owner-minutes to each venture. Research estimates owner touches per month when it screens an idea. An idea that needs more than one hour of owner time a month at launch scale is archived, unless the CEO's memo argues for it.

### Results the owner accepts

The console's Results page lists each result that waits on the owner's acceptance (G-34), oldest first, for the signed-in entity only. A result waits when its task's type file names the owner as its person, or its type is outside the registry and the task is not `adhoc`; the task is `open`, `claimed` or `waiting`; the task's newest run finished with a report of its type's result kind; and no acceptance of the task was recorded since that report. Each row shows the business, the task type, when the result was recorded, the result's fields, and what accepting it runs next, said from the result without running it: a `mail.inbound` result that names a contact change opens Compliance's `compliance.contact_change` task. A field shows only when its data class is one the [data-flow table](04-authority.md#data-flow-table) lets the owner read: public, business internal or owner private. The page names every other field with its class and withholds it, so a `mail.inbound` result shows its lead, its requests and a contact change's order, and withholds its customer-personal summary. A result of a type outside the registry declares no class, so all of its fields are withheld.

Each row has Accept, and Reject with a reason of 1 to 500 characters. Each form carries the session's CSRF token and names the task and the run whose result the row shows. The console sends the decision to `control` only while that row still waits on that run in the signed-in entity, so a second post for the same result, a result a newer run replaced, and another entity's task are refused `not_waiting` and change nothing. `control`'s `acceptByPerson` then records the person's acceptance by the owner's role, with the owner's console session on its `task.judged` event, as every console command's event carries it ([audit](17-audit-and-transcripts.md#what-the-trail-records)). It takes the run the post names and decides under a lock on the task's row, which closes the race the console's read cannot: it refuses `already_judged` when the task is `done` or an acceptance of it was recorded since that run's result, `stale_result` when the task's newest result is another run's, and `not_open` when the task is cancelled or failed, so of two posts at once on one result exactly one is recorded. A caller that names no run, such as the night's script, decides the task's newest result. An acceptance runs the type's acceptance effects in its transaction and moves the task to `done`. A rejection files its reason as an improvement signal and leaves the task open for a redo. The outcome shows once, from the session, and each refusal of `control`'s (`self_review`, `wrong_person`, `not_person_accepted`, `unknown_task`, `already_judged`, `stale_result`, `not_open`, and G-81's library refusals) is said in plain words. Counsel's route to the results counsel accepts is not built: no task type names counsel today, and the console admits only the owner.

## Improvement loop

The improvement backlog (`imp_`) collects the problems the loop finds:

- failed tasks and rejected results
- escalations that the review judged unnecessary
- owner corrections
- watchdog alerts and incidents
- published lessons that call for a change
- `adhoc` work that repeats

Each item names the problem, the evidence, a proposed change and the metric it should move. `control` files an item where its signal is produced. A result rejected by a reviewer or a person files one for its task type and business. So do an incident, a task type that enters L2, the third repeat of `adhoc` work, and each watchdog alert at the end of the watchdog pass. While an item is open, the same problem from the same source adds a signal to it, not a second item, and the database refuses a second open item for it. Once the item closes, the problem files a new one. Failed runs are recorded by the runner, as `agent_run.finished` with outcome `failed`, and the runner cannot write the backlog, so filing them waits for a reader in `control`. No code writes `task.failed` yet. Unnecessary escalations and published lessons file nothing yet, because no record holds them. An item is open from filing until it closes, and assigned once a review picks it. Its rows are insert-only.

The weekly improvement review is code. It ranks the open items not yet assigned by the usage saved in the last `loop.improvement.rank_window_days`, 28 at launch, then by how many signals they had in that window, then oldest first. It assigns the first `loop.improvement.assign_per_review`, 5 at launch. Usage saved is the plan usage of the runs that showed the problem: the rejected run, the runs of a task a person rejected, the task type's usage when it entered L2, or the runs an agent cited. No record holds owner-minutes per item yet, so they rank nothing. `control` records each review that ran, so a second run of the same review assigns nothing new, even when the first assigned nothing.

Each assignment is a builder task: `/pstack:poteto-mode` with the item id, the outcome, the files and evidence, the verification and a budget from `loop.improvement.builder_reasoning` and `builder_max_turns`. An item closes only with a linked pull request and its metric's value before and after. Each item's metric is one of the [metric registry](12-metrics-and-office.md#data-dictionary-entry): the loop view's `loop.adhoc_runs`, `loop.l3_run_share_bps`, `loop.watchdog_alerts`, `loop.rejected_results` or `loop.task_type_incidents` for `control`'s own sources, read for the item's business or for the whole company. The after value is the metric from the merge to the close, and the before value is the metric over the same length of time up to the assignment. A close at the merge has no after value. The database refuses a close without a pull request, or with a before value read after the assignment.

Builders do the work as pull requests, each started with `/pstack:poteto-mode` and citing the item id. The task type's evaluation set gates the change, and then it runs in shadow and as a canary, per [agents and models](06-agents-and-models.md#model-tiers). Changes to money, authority or security stay review-gated by the owner.

Runtime agents propose improvements through `propose_improvement`. It takes the problem, the evidence as ids of the entity's tasks, runs or events, the proposed change and a registered metric, refuses any other field, and writes only the item and its signal. They have no write path to prompts, playbooks, policy, task types or code. The company improves itself, but no agent rewrites its own limits.

## Nightly rehearsal

Every night, a synthetic venture runs the whole loop in test mode on a compressed clock:

- Synthetic customers sign up, pay, ask questions, request refunds, cancel, and open one dispute.
- Each cycle runs and must produce its output by its compressed deadline.
- The live treasury functions run against the synthetic ledger, and the invariants must hold.
- Reconciliation must end with no unexplained difference.
- Once a week the rehearsal includes the owner stop drill. It passes only with zero provider calls after the stop, other than stop-runbook actions. After `owner.resume`, the billing the drill paused restarts only through the `billing.resume` the owner approves ([the owner stop](07-security.md#the-owner-stop)).

A failed rehearsal blocks deploys until it passes again. The deploy gate, `rehearsal/gate.ts`, passes a control-plane deploy only when the latest completed scheduled night on `main` passed and tested exactly the commit being deployed. It has no override: the way past a red night is a green one. The rehearsal runs in CI with Postgres in Docker, the processor's test mode and the small tier, through the Batch API where it can. It may use at most 5% of a route's week.

PR-17 builds the night in [`rehearsal/`](../../rehearsal/README.md), and [its runbook](../runbooks/rehearsal.md) lists its steps. What it does now:

- It starts `control`, the executor and the runner as processes against Postgres on an offset clock, and runs about 21 virtual days. Every provider is a fake and every agent session is a script, so the night uses no processor test mode, no model and no plan usage yet.
- It runs the owner stop drill every night.
- It runs the venture lifecycle, and judges each step by its record, never by a process's log. That record is an event on the log, with two exceptions: an act at a fake is judged by the fake's own record, and day 21's reconciliation, which no event records, also needs the audit job's own `audit.reconciled` answer. A venture's commercial close passes only on the move itself.
- The driver moves the clock only when nothing is in flight, or when every run in flight waits only on a sleep on the clock while Postgres is idle, and then no further than the earliest such sleep. It jumps up to an hour at a time, so the night runs `runners.dispatch` hourly and `audit.segment` at the audit job's six-hour cron, through `control`'s cadence dependency.
- A step that needs a process nobody has built, because an owner question is open, is `seeded`: the night writes what that process would write, names the question, and the night fails. A seeded step is never a pass.
- It acts out no cancellation, because the processor opens only one-time payment sessions.
- Its clock starts at 00:30 in the entity's zone on the first Saturday after the day it runs whose night puts the next month's first business day, when `close.monthly` runs, on day 2 to 8, so the month's close runs before the day-10 restore drill.
- It answers each customer's mail on the production path: the GM's `mail.inbound` run reads the message and requests the reply and, when the customer asks for one, the refund of the original charge; the owner accepts the run, the approver the authority routes each request to decides it, and `control`'s minute dispatch sends both through the executor.
- It sends the wind-down notices on the same path: the GM's `gm.wind_down_notice` run requests one `mail.send` to each confirmed customer its task lists, transactional on the customer's order, the approver the authority routes each to decides it, and the dispatch sends it through the executor's SendGrid connector.
- It changes a contact on the same path (L63): a customer writes from a new address, the email canary, naming its order. The GM's `mail.inbound` run hands it to Compliance, the owner's acceptance opens Compliance's `compliance.contact_change` task, Compliance's run requests the change naming the customer and the lead, and the GM approves it after the wind-down notices are decided, which records the new address pending and opens Compliance's `compliance.contact_confirmation` task (L65). After the commercial close, Compliance's run requests the confirmation, a `mail.send` with no body, its routed approver decides it, the dispatch sends it to the old address through the executor's SendGrid connector, and the customer posts the link from the fake SendGrid's message to the executor's public host, which confirms the new address. The canary drill finds that address only in `mail_message.from_address`, `customer_contact.address` and `contact_request.address`.
- After the tamper drill is judged, the night recovers as the owner would: it restores the event's payload from its audit segment copy, waits for that chain's next `audit.verified`, and releases the audit hold through `auth.releaseHold` as the owner.
- Every night runs on the runner's fake CLI, and those nights count toward the seven green nights in a row PR-18 needs. `tools/pilot-gate.ts` passes PR-18's start only when the latest seven completed scheduled nights on `main` each passed on their first attempt, every owner decision O-1 to O-22 reads `decided` in the charter, and the owner's signed decision record verifies, holds all 22 and none is due for review. `.github/workflows/deploy.yml` runs the gate as its first command.
- A scheduled night that does not pass opens one issue labeled `rehearsal-red`, or comments on the open one, and the next green night closes it. The issue quotes the report's rows that did not pass, after the store redactor. Only the workflow's `notify` job may write issues, with the workflow's own token.

## Research starts before the platform

Screening ideas spends no cash. Until the `runner` exists, the owner runs the research loop in sessions the owner starts and directs. These are builder-style sessions on the owner's plan accounts. [ADR 0004](adr/0004-runtime-on-plan-usage.md) covers the terms risk of plan use. Each memo goes in `research/` as a file with the fields the pipeline will hold:

- the buyer, the substitute, the purchase trigger, the channel and the delivery method
- the launch-constraint check from the [charter](01-charter.md) and the agent-operability test from [research](10-research-and-ventures.md#the-agent-operability-test)
- estimated owner touches per month
- the model-stage numbers and the cheapest disproving test, with its `spec/research/power.ts` error rates

Build plan PR-15 imports these files, in the format its [README](../../packages/control/research/README.md#the-memo-format) gives: a `research-memo` block with these fields, and no raw HTML. [`research/README.md`](../../research/README.md) holds the blank template and says how to fill it. A unit test fails on a memo the importer would refuse, and on a test whose error rates are above the registration limits, as build plan [R-01](13-build-plan.md#r-01-research-track) asks. The first pilot can then be chosen by the time the rehearsal passes, not after.
