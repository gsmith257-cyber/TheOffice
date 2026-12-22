# Briefings

`@theoffice/control-briefings` builds a run's [briefing](../../../docs/spec/14-operating-loop.md#briefings) under the operating policy's `loop.briefing_max_tokens`, build plan [PR-12b](../../../docs/spec/13-build-plan.md#pr-12b-scheduler-and-cost-levers). control's `request()` in [`packages/control/tasks`](../tasks/README.md) loads the projections for the task's owner role with `projections`, renders them with `sections`, and composes the briefing with `compose`.

| File | Holds |
|---|---|
| `briefing.ts` | `tokens`, `compose` and `sections`, all pure |
| `policy.ts` | `policySummary`: the money policy the owner signed, whole, and the operating policy's limits an agent plans by, in their own keys |
| `load.ts` | `projections`: sections 2 to 6 from control's rows, as office_control |
| `claims.ts` | `claimsFor`: the verified claims ranked for the task and the index of the role's main scope, which the brain answers as the run's own role |

- The fixed part comes first and is never dropped: the task type's playbook, the policy summary and the task. A research team run also gets the [research constraints](../research/README.md) between the policy summary and the task, within 25% of the briefing cap in force, `loop.briefing_max_tokens` (G-84). Over that share the section folds its per-route staffing and usage lists into totals and says the lists are left out, so the totals are what research has; only a folded section still over the share refuses the run as `constraints_over_share`. Sections 2 to 6 follow in 14's order: `work`, `metrics`, `alerts`, `claims`, `budget`.
- Over the cap, `compose` drops whole sections, lowest priority first: `claims`, `metrics`, `work`, `alerts`, `budget`. It never cuts a section, and it ends the briefing with the names of what it left out, which counts toward the cap. A fixed part over the cap is refused `briefing_over_cap`.
- `tokens` is one token per three UTF-8 bytes, rounded up, per section. `compose` adds one token for the blank line between each two parts, so a briefing within the cap is within it by its whole text's count too. A refusal names the fixed part's own count and the total with the note. It needs no vocabulary file and no network and gives the same answer everywhere. It estimates: PR-17's Live run records it beside each provider's reported input tokens.

- The claims come from the brain, under the role's own grants. A brain that does not answer leaves `Not available: the brain did not answer`, and the run starts. control builds a queued task's request again each round, so only the first counts its claims as read for the brain's weekly sample.
- `projections` reads only the request's entity. A task outside any business is the entity's whose `task.created` event opened it, so a CEO holding work in two entities sees each entity's in that entity's runs.
- `projections` reads, for the run's role: its open tasks other than this one, the requests whose latest hop waits on its title and that it has not approved, and up to 20 other records that wait on it, from the [inbox](../tasks/README.md) (work); the metrics that changed since the last daily reading and those an active objective aims at (metrics); the open watchdog alerts addressed to it, the `task.capped` events of the last 8 days that send it work refused at a cap, the open holds that cover its business (a hold on the entity or the portfolio covers every business), and the open owner exceptions of its business (alerts); and the task's own budget, a hired worker's allowance left on its route, and the room each other route has before the switch threshold. A role over a business sees its tasks in that business only and what is addressed to its title there. A director, a role over no business, sees what is addressed to its title in the ventures its staffing pool holds when the briefing loads (`staffing_allowance.pool`), and nothing while it holds none, so a venture the CEO moves to another pool leaves one director's briefing and joins the other's. Any other role with no business, such as the CEO, sees what is addressed to its title in the whole entity. So work at a cap reaches the supervisor's briefing.

## Commands

```sh
pnpm --filter @theoffice/control-briefings test
node packages/runner/scheduler/perf.ts 6   # usage per accepted GM daily review, with and without the cap, on the fake CLI
```

The perf model counts every turn's input at full price, the repeated fixed part included, where a provider's prompt cache would charge it less, so its saving is in tokens sent and overstates the saving in plan usage. Its fixture draws every section within what the loader makes. On 22 December 2026 no day of 12 such weeks passed the cap, so the cap saved nothing: 10,928 tokens per accepted review with it and without it. An earlier fixture, with longer claims and more metrics than the loader makes, did show a saving. The cap stays as the bound on a bad day, and G-84 takes its share from it.
