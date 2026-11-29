# Operating loop

The other documents say what agents may do. This one says what runs every day, week and month, what keeps it running when a step stalls, and how the work gets cheaper over time.

The numbers in this document are launch defaults. They live in `spec/policy/operating.launch.json`, which the owner signs under O-16, and code reads them from there, never from this text.

Four rules hold throughout:

- Every cycle produces a typed output by a deadline, and the next cycle reads that output.
- Plain code watches the loop. No agent checks its own liveness.
- The owner's time is budgeted like money.
- Agents coordinate through task records and the event log, never by talking to each other.

## Cycles

All times are in the entity's local time. `control` schedules each cycle as a job and records it as a `cycle_run` row (`cyc_`) with its planned time, start, finish and output.

| Cycle | Trigger | Reads | Produces | Deadline | Owner |
|---|---|---|---|---|---|
| Daily reconcile | the bank feed sync | bank feed, processor events | `reconciliation.daily`: matched items and the suspense list | 07:00 | Controller. Code does the matching. |
| Daily venture review | `reconciliation.daily` | the venture briefing | `venture.daily_report`: state, metric changes, exceptions, the tasks planned with their budgets, hires and retirements, staffing requests, the decisions requested | 09:00 | GM |
| Task execution | a planned task | the task and its briefing | an accepted artifact or receipt | the task's own deadline | the assigned role |
| Weekly treasury review | Monday 06:00 | ledger and policy | `treasury.reviewed` | 06:30 | `control`. No agent. |
| Weekly research review | Monday 09:00 | the pipeline, finished experiments | a ranked pipeline, new registrations, archived ideas | Monday 17:00 | Research lead |
| Weekly capital review | both Monday reviews | the week's daily reports, the treasury review, the research ranking, open staffing requests with the Controller's input | `capital.memo`, the allocation decisions and the venture staffing allowances | Tuesday 12:00 | CEO, with the independent challenge where material |
| Weekly owner batch | the owner's chosen slot (O-13) | the owner queue | cleared exceptions, signed standing authorizations | the end of the slot | owner. The CEO prepares the queue. |
| Weekly improvement review | Wednesday 09:00 | the improvement backlog | up to 5 items assigned to builders | Wednesday 17:00 | Platform |
| Monthly close | the first business day | ledger, reconciliations | the close package in [treasury](05-treasury.md#reconciliation-and-close) | the fifth business day | Controller, reviewed by the independent reviewer |
| Monthly scoring | after the close | archived forecasts, outcomes, evaluation results | forecast scores, refreshed evaluation sets, repriced model registry | the tenth business day | independent reviewer and Platform |
| Monthly policy review | after the scoring | policy, scores, incidents | a signed policy version or "no change" | owner's choice | owner |

A cycle that passes its deadline records `cycle.missed`. Its output is then absent, and each downstream cycle runs on what it has and says so in its own output. A GM that misses the daily review dispatches no new discretionary tasks that day. Customer obligations still run.

## Briefings

An agent run starts from a briefing, not from raw history. Code builds the briefing from the projections:

1. the role prompt, the task type's playbook and a summary of the policy in force
2. the role's open tasks and the decisions waiting on it
3. changed metrics, each with its target and its change since the last cycle
4. exceptions and watchdog alerts in the role's scope
5. up to 10 verified claims from the [brain](09-memory.md), ranked for the task, plus the `README.md` index of the role's main scope
6. the budget left for the task, the role and the route

The first item changes rarely, so it goes first and is cached. The rest varies, so it comes after. A briefing is capped at 8,000 tokens. An agent that needs more calls `query`.

## Task types

Every task names a task type from the registry in `task-types/`. A task type (`tty_`) has:

| Field | Meaning |
|---|---|
| `role` | the role that runs it |
| `tier` | the model tier, per [agents and models](06-agents-and-models.md#model-tiers) |
| `budget` | calls, tokens and credit per run |
| `input`, `output` | JSON schemas |
| `acceptance` | how a result is accepted: a deterministic check, a reviewer model, or a person. Prefer the deterministic check. |
| `eval_set` | held-out inputs with expected results |
| `playbook` | the versioned prompt file |
| `level` | its place on the automation ladder |
| `stats` | runs, acceptance rate and credit per accepted result, updated by `control` |

Work that fits no task type runs as `adhoc`. An `adhoc` task gets half the usual budget, and a reviewer model must accept its result. When the same `adhoc` work happens three times, `control` proposes a new task type to the improvement backlog.

### The automation ladder

| Level | Who does the work | Who checks it |
|---|---|---|
| L1 | an agent | a reviewer checks every result |
| L2 | an agent | a reviewer checks a random 10% sample |
| L3 | code | the agent handles only the exceptions that the code raises |

- A task type moves from L1 to L2 after 20 runs with at least 95% accepted, and no money or data incident.
- At L2, Platform files an improvement item to turn it into code. It reaches L3 when the code passes the task type's evaluation set and replays the last 50 runs with the same accepted outputs.
- Any money or data incident moves a task type back one level, and the incident review decides when it moves up again.
- A task type that touches money or customer data starts at L1, whatever its history elsewhere.

The share of runs at L3 is the loop's main efficiency measure. See [metrics](12-metrics-and-office.md).

## Scheduling and inference cost

The `runner` takes work from one queue in priority classes.

| Class | Holds | Starved? |
|---|---|---|
| P0 | customer obligations, money exceptions, holds | never. P0 has a reserved 10% of every route, `p0_reserved_bps` in the operating policy. |
| P1 | daily venture operations | waits only for P0 |
| P2 | experiments | waits for P0 and P1 |
| P3 | research sourcing, improvement work, evaluations | runs on spare credit |

Within a class, the earliest deadline runs first. Four cost levers apply to every run:

- **Prompt caching.** The stable first part of each briefing is a cached prefix. Cache reads cost 0.1 times the base input price. A 5-minute cache write costs 1.25 times, and a 1-hour write costs 2 times. The provider's pricing page, checked on 29 November 2026, gives these rates. The daily review burst uses the 1-hour cache.
- **Batch.** P2 and P3 work without a same-day deadline goes through the provider's Batch API, at a 50% discount on input and output. Results arrive within the provider's batch window. The two discounts stack.
- **Backpressure.** When a route passes 80% of its month, P3 pauses. At 95%, only P0 and P1 run.
- **Fan-out caps.** A task creates at most 5 child tasks, the task tree is at most 3 levels deep, and each role creates at most 40 tasks a day. A task at a cap goes to its supervisor instead.

Work-in-progress limits keep the portfolio narrow:

| Stage | Limit at launch |
|---|---|
| ideas in Screen | 10 |
| ideas in Model | 5 |
| experiments in Test | 3 |
| live pilots | 1 |
| open tasks per role | 10 |

A guess, not a measurement: caching and batching together stretch a route's credits two to three times for the work that qualifies. The monthly scoring cycle measures credit per accepted result by task type, so this becomes a number.

## Watchdog

The watchdog is plain code in `control`. It runs every 15 minutes, needs no model, and writes `watchdog.alert` events.

| Check | Alert when | Goes to |
|---|---|---|
| cycles | a cycle passes its deadline | the cycle owner's supervisor. A second miss in a week goes to the owner. |
| P0 queue | the oldest P0 task is older than 2 hours | the CEO. After 8 hours, the owner. |
| tasks | a task passes its deadline | the task owner's supervisor |
| credit routes | a route has used 80% before day 20 of its cycle | the CEO |
| bank feed | the feed is stale | the Controller and the owner. Spending stops on its own, per [treasury](05-treasury.md#feed-freshness). |
| owner queue | an owner exception is older than 7 days | the owner's weekly batch, at the top |
| caps | a fan-out or work-in-progress cap is hit | Platform |
| staffing | a staffing request waits more than one business day for the Controller's input, or a worker has had no task for 14 days | the CEO. An idle worker is retired automatically. |
| money invariants | the live treasury state fails `checkInvariants` from `spec/treasury/model.ts`, run daily | a treasury hold on the entity, and the owner at once |

### Dead-man's switch

The watchdog cannot report its own death. The watchdog writes a heartbeat to object storage, and `venture.daily_report` writes one too. A separate check reads both. It is an Azure Monitor log search alert on the storage account's blob logs, run every 15 minutes, that fires when a heartbeat blob has had no write for 2 hours. An action group emails the owner. It needs no code and no identity of its own, and it shares nothing with the control plane. The alert rule costs about $0.50 a month, and the action group's first 1,000 emails a month are free, per the Azure Monitor price list on 29 November 2026.

## The owner's week

### Standing authorizations

A standing authorization (`sta_`) is a signed owner approval for a class of actions, used instead of an approval for each instance. It names:

- the action class, the business and the counterparty
- a per-action cap, a period cap and an expiry of at most 90 days
- any conditions, such as "only on the existing plan" or "only to the original charge"

A request that would route to the owner, and that a live standing authorization covers, is approved under it, and the decision records the `sta_` id. Treasury still checks envelopes, ceilings and the velocity cap. A standing authorization replaces the owner's per-instance approval, never the money checks.

A standing authorization never covers the human-only acts in [authority](04-authority.md#the-owner-exceptions-inbox), a policy change, or a hold release.

### The weekly batch

The CEO prepares one owner queue each week, sorted by the value each item blocks. Each item shows the exact act, the deep link, and what resumes when it is done. The target is 30 minutes. Items that are due before the batch still reach the owner at once. Those are holds, the owner stop, and anything the watchdog sends to the owner.

### Owner-minutes are a cost

Each owner exception records the minutes the owner spent, from a timer in the console. The [metrics](12-metrics-and-office.md) charge owner-minutes to each venture. Research estimates owner touches per month when it screens an idea. An idea that needs more than one hour of owner time a month at launch scale is archived, unless the CEO's memo argues for it.

## Improvement loop

The improvement backlog (`imp_`) collects the problems the loop finds:

- failed tasks and rejected results
- escalations that the review judged unnecessary
- owner corrections
- watchdog alerts and incidents
- published lessons that call for a change
- `adhoc` work that repeats

Each item names the problem, the evidence, a proposed change and the metric it should move. The weekly improvement review ranks items by credits or owner-minutes saved and assigns up to 5 to builders.

Builders do the work as pull requests, each started with `/pstack:poteto-mode` and citing the item id. The task type's evaluation set gates the change, and then it runs in shadow and as a canary, per [agents and models](06-agents-and-models.md#model-tiers). Changes to money, authority or security stay review-gated by the owner.

Runtime agents propose improvements through `propose_improvement`. They have no write path to prompts, playbooks, policy, task types or code. The company improves itself, but no agent rewrites its own limits.

## Nightly rehearsal

Every night, a synthetic venture runs the whole loop in test mode on a compressed clock:

- Synthetic customers sign up, pay, ask questions, request refunds, cancel, and open one dispute.
- Each cycle runs and must produce its output by its compressed deadline.
- The live treasury functions run against the synthetic ledger, and the invariants must hold.
- Reconciliation must end with no unexplained difference.
- Once a week the rehearsal includes the owner stop drill. It passes only with zero provider calls after the stop, other than stop-runbook actions.

A failed rehearsal blocks deploys until it passes again. The rehearsal runs in CI with Postgres in Docker, the processor's test mode and the small tier, through the Batch API where it can. It may use at most 5% of a route's month.

## Research starts before the platform

Screening ideas spends no cash. Until the `runner` exists, the owner runs the research loop in sessions the owner starts and directs. That fits the provider's description of ordinary, individual use of the subscription seats, quoted in [agents and models](06-agents-and-models.md#the-supplied-subscriptions-are-builder-seats). Each memo goes in `research/` as a file with the fields the pipeline will hold:

- the buyer, the substitute, the purchase trigger, the channel and the delivery method
- the launch-constraint check from the [charter](01-charter.md) and the agent-operability test from [research](10-research-and-ventures.md#the-agent-operability-test)
- estimated owner touches per month
- the model-stage numbers and the cheapest disproving test, with its `spec/research/power.ts` error rates

Build plan PR-15 imports these files. The first pilot can then be chosen by the time the rehearsal passes, not after.
