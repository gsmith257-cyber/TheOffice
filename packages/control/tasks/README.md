# Task types in control

`@theoffice/control-tasks` is `control`'s side of the [task-type registry](../../../task-types/README.md) and the [automation ladder](../../../docs/spec/14-operating-loop.md#the-automation-ladder), build plan [PR-12a](../../../docs/spec/13-build-plan.md#pr-12a-task-type-registry-and-the-automation-ladder). It runs as `office_control`. The rules are pure, in [`packages/core/tasks`](../../core/tasks/registry.ts).

| File | Holds |
|---|---|
| `load.ts` | `loadTaskTypes`: reads `task-types/` with the role skills of `roles/` and the agent tools, and throws `BadRegistry` with every error |
| `tasks.ts` | `taskControl`: opens tasks and adhoc tasks, builds the runner's request from a task's type, judges each finished run, and moves task types on the ladder |

## The rules

- `sync` writes one `task_type` row per registered type and one for `adhoc`.
- `open` refuses a type that is not registered, and an input its input schema refuses. The task keeps its input.
- `openAdhoc` takes the role and skill that will run the work, and refuses a skill missing from `roles/` or a role outside its `runs_as`. It records the work's key in `adhoc_work`. The third task with the same key in an entity files one improvement item, `adhoc_repeat`, with the three tasks as evidence, and `improvement.proposed`.
- `request` builds the runner's `RunRequest` from the task's type: skill, role, tier, tools, sandbox, `budget.calls` as the turn cap, `budget.usage_bps` as the estimate, and the data classes its schemas declare. The prompt is the playbook, then the task's input, then the briefing. An adhoc task gets half the usual budget.
- `judgeRun` judges a finished run once (G-34). The result is the run's latest report of the type's `output.kind`. A missing result, or one its output schema refuses, is rejected before any reviewer is asked. Then the deterministic check decides, or the reviewer model, on every L1 run and on a sample of `loop.ladder.l2_sample_bps` at L2 and L3, with the draw recorded. A reviewer who is the claimant is refused. One transaction writes `task_acceptance`, counts the run on the ladder, and commits `task.judged`.
- The ladder's thresholds come from the operating policy's `loop.ladder`. Entering L2 commits `task_type.promoted` and files a `ladder_l2` improvement item. `ladder` applies an incident, which moves the task type back one level, or holds it at L1, and commits `task_type.demoted`; the incident review's decision, which commits `task_type.incident_reviewed`; and a replay of the code built for an L2 task type, which reaches L3 only with the evaluation set passed and every one of the last `loop.ladder.l3_replay_runs` runs matched.
- A task type starts in a business at L1 when it touches money or customer data. Any other starts at the lowest level it holds in the entity's other businesses, or at L1.
- The database refuses a task's move to `done` without an accepted `task_acceptance` row, and a reviewer who is the claimant.

## Commands

```sh
pnpm --filter @theoffice/control-tasks test                                   # tsc
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-tasks test:db
node packages/core/tasks/mutations.ts                                         # 20 broken rules, each must fail the core task tests
```

## Not yet

- No code moves a task through `claimed` to `done` yet; the scheduler that claims tasks is PR-12b. The trigger already refuses `done` without an acceptance.
- The reviewer model is a port: production runs it as a reviewer session through the runner once PR-12b schedules one. Tests use a fake.
- The `submit` agent tool still answers `not_built`, so an agent cannot open a task itself yet.
- G-36's CI check, that a change to `task-types/` carries its replay result, and adding the playbook's hash to the runner's evaluation key, are not built.
- `checkHire` in `packages/core/tasks/registry.ts` refuses a hire whose task types name another skill. PR-12c records hires and calls it.
