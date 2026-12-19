# Improvement backlog in control

Build plan PR-15a: the improvement backlog (`imp_`) from the [improvement loop](../../../docs/spec/14-operating-loop.md#improvement-loop).
Migration `0032_improvement.sql` holds the rows. Every row is insert-only, and `control` is the only writer.

| File | Holds |
|---|---|
| `rank.ts` | pure: the metric each source moves, the watchdog alert key, the ranking, the builder task text and the `propose_improvement` input parser |
| `metric.ts` | `metricValue`, the one read of a metric's value over a range, through the metric registry's `readMetric` |
| `improvement.ts` | on Postgres: `file`, `fileAlerts`, `propose`, and `improvementControl`'s `review` and `close` |
| `mutations.ts` | plants one defect at a time and checks that the tests catch it |

```sh
pnpm --filter @theoffice/control-improvement test       # tsc, the ranking, the task text, the tool's input
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-improvement test:db
DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/improvement/mutations.ts
```

## Records and states

| Record | Written |
|---|---|
| `improvement_item` | once, when a problem is first filed: entity, business, source, the problem, the evidence, the proposed change and the metric |
| `improvement_signal` | once per source record that shows the problem: the filing's own, then each repeat, with the usage it cost |
| `improvement_review` | once per weekly review that ran, with its assignments |
| `improvement_assignment` | once, when a weekly review assigns the item: its rank, the inputs that ranked it, and the builder task with its SHA-256 |
| `improvement_close` | once, with the pull request, its merge time, and the metric's value before and after |

An item is open until it has a close row, and assigned once it has an assignment row. `file` keeps one open item per
entity and source key under an advisory lock: a repeat of an open problem adds a signal, not a second item. The
database keeps the same rule for every writer: `improvement_item_open` takes that lock on insert and refuses a second
open item for the key with 23505. Once an item closes, the problem files a new one. An agent's
item has no key, so each proposal is its own item.

## Sources

| Source | Filed by | Key | Usage on its signal |
|---|---|---|---|
| `watchdog_alert` | `fileAlerts`, at the end of the watchdog pass in `loop/store.ts`, one item per check, subject and business. Each raise of an alert is a signal, so an alert that clears and is raised again adds one. | `watchdog/<check and subject>/<business>` | 0 |
| `rejected_result` | `judgeRun` and `acceptByPerson` in `tasks/tasks.ts` | `rejected/<task type>/<business>` | the rejected run's plan usage; for a person's rejection, the plan usage of the task's runs |
| `incident` | `ladder` applying an incident | `incident/<task type>/<business>` | 0 |
| `ladder_l2` | a task type entering L2 | `ladder_l2/<task type>/<business>` | the task type's usage on the rung |
| `adhoc_repeat` | the third repeat of `adhoc` work, and each later repeat | `adhoc/<work key>` | 0 |
| `agent` | `propose_improvement`, through `propose` | none | the plan usage of the cited runs and of the runs of the cited tasks |

Each control source names the metric it moves, in `METRICS`, and registers it in `metric` on first filing.

## The weekly review

`review` runs as the `improvement.weekly_review` loop cycle, through the loop store's `reviewImprovements`. The cycle's
owner is `control`, so a missed review alerts the Platform lead, who checks the assignments. It ranks the open items
without an assignment, filed by the review time, by:

1. usage saved: the sum of their signals' `usage_bps` in the last `loop.improvement.rank_window_days`
2. how often the problem recurred: their signals in that window
3. age: the oldest filing first
4. the item id

It assigns the first `loop.improvement.assign_per_review` and commits one `improvement.decided` per assignment, with an
`improvement_review` row that records the review ran. A second call for the same planned time returns the recorded
assignments, none included. No record holds owner-minutes per item, so they
rank nothing yet.

The assignment's task opens with `/pstack:poteto-mode` and the item id, then gives the outcome, the files and evidence,
the verification and the budget from `loop.improvement.builder_reasoning` and `builder_max_turns`. The item's own words
are quoted as JSON strings and called evidence, not instructions.

## Closing an item

`close` refuses an item without a pull request (`no_pull_request`), one merged after the call or before its assignment
(`not_merged`), one not assigned or already closed, one whose metric the registry does not define
(`unregistered_metric`, which only an item 0023 filed can have), and a close at the merge, which leaves no range to read
the after value over (`no_after_value`). The after value is the metric over the range from the merge to the close, and
the before value is the metric over a range of the same length that ends at the assignment. The database refuses a
close row without a pull request, of an item never assigned, of another entity or metric, or with a before value read
after the assignment.

Each source's items move a metric of the registry's loop view ([`packages/core/metrics`](../../core/metrics/registry.ts)):
`loop.adhoc_runs`, `loop.l3_run_share_bps`, `loop.watchdog_alerts`, `loop.rejected_results` and
`loop.task_type_incidents`. `file` puts the item's metric in the `metric` table through the registry's `syncRegistry`,
and an agent's item names a metric the registry defines. `metricValue` is the only read of a metric's value: it calls
the registry's `readMetric` for the item's business, or for the entity's whole company when the item has none.

## Not yet

- Failed runs file nothing yet. The runner records them, as `agent_run.finished` with outcome `failed`, and cannot
  write the backlog, so filing them waits for a reader in `control`. control writes `task.failed` when a task reaches `loop.max_runs_per_task` runs with no accepted one, and moves it to `failed` (L70, L72).
- No record holds escalations judged unnecessary or published lessons, so they file nothing.
- Nothing calls `close` yet: the console or a tool wires it once pull requests are linked to items.
- Evidence takes task, run and event ids only. Other records, such as a model record, are cited in the problem's text.
