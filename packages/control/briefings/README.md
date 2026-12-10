# Briefings

`@theoffice/control-briefings` builds a run's [briefing](../../../docs/spec/14-operating-loop.md#briefings) under the operating policy's `loop.briefing_max_tokens`, build plan [PR-12b](../../../docs/spec/13-build-plan.md#pr-12b-scheduler-and-cost-levers). It is pure: control's `request()` in [`packages/control/tasks`](../tasks/README.md) calls it with the projections the caller loaded.

| File | Holds |
|---|---|
| `briefing.ts` | `tokens`, `compose` and `sections` |

- The fixed part comes first and is never dropped: the task type's playbook, the policy summary and the task. Sections 2 to 6 follow in 14's order: `work`, `metrics`, `alerts`, `claims`, `budget`.
- Over the cap, `compose` drops whole sections, lowest priority first: `claims`, `metrics`, `work`, `alerts`, `budget`. It never cuts a section, and it ends the briefing with the names of what it left out, which counts toward the cap. A fixed part over the cap is refused `briefing_over_cap`.
- `tokens` is one token per three UTF-8 bytes, rounded up, per section. It needs no vocabulary file and no network and gives the same answer everywhere. It estimates: PR-17's Live run records it beside each provider's reported input tokens.

## Not yet

- No loader reads the projections from the database: metrics need the metric store and claims the brain (PR-13). The policy summary is the caller's text.

## Commands

```sh
pnpm --filter @theoffice/control-briefings test
node packages/runner/scheduler/perf.ts 6   # usage per accepted GM daily review, with and without the cap, on the fake CLI
```
