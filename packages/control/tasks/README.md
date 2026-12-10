# Task types in control

`@theoffice/control-tasks` is `control`'s side of the [task-type registry](../../../task-types/README.md) and the [automation ladder](../../../docs/spec/14-operating-loop.md#the-automation-ladder), build plan [PR-12a](../../../docs/spec/13-build-plan.md#pr-12a-task-type-registry-and-the-automation-ladder). It runs as `office_control`. The rules are pure, in [`packages/core/tasks`](../../core/tasks/registry.ts).

| File | Holds |
|---|---|
| `load.ts` | `loadTaskTypes`: reads `task-types/` with the role skills of `roles/` and the agent tools, and throws `BadRegistry` with every error |
| `tasks.ts` | `taskControl`: opens tasks and adhoc tasks, builds the runner's request from a task's type, judges each finished run, and moves task types on the ladder |

## The rules

- `sync` writes one `task_type` row per registered type and one for `adhoc`.
- `open`, `openAdhoc` and `ladder` take an entity and a business. An entity that does not exist is refused `unknown_entity`, a business of another entity `entity_mismatch`, and an unknown one `unknown_business`, before anything is written. `open` and `openAdhoc` also refuse an owner or creator that is not a role, `unknown_role`, a role over another entity's business, `entity_mismatch`, and a role over another business of the entity, or over any business when the task is outside every business, `business_mismatch`. `open` refuses a child under a parent of another business `business_mismatch` too, a child outside every business included, while a parent outside every business, such as a CEO's task, takes children of any business. So a GM hands no work to another business, uses up no other business's fan-out, and cannot get round its own missed review by naming one. A role over no business has no entity of record and is not checked.
- `open` refuses a type that is not registered, and an input its input schema refuses. The task keeps its input.
- `openAdhoc` takes the role and skill that will run the work, and refuses a skill missing from `roles/` or a role outside its `runs_as`. It records the work's key in `adhoc_work`. The third task with the same key in an entity files one improvement item, `adhoc_repeat`, with the three tasks as evidence, and `improvement.proposed`.
- A task opens in its type's priority class, which `request` reads: the class the type's file declares, else P2, and P2 for adhoc. A caller may ask `open` or `openAdhoc` for a lower class, and one that asks for a higher one is refused `priority_above_type`, so only a P0 task type opens P0 work. A GM whose daily review of the business is recorded missed on the control plane's day is refused a P1 to P3 task for it, `daily_review_missed`, through `reviewMissed` in `packages/control/loop/store.ts` (G-33). `open` takes a parent: the database refuses a sixth child and a fourth level (`loop.fan_out`), and `open` then records `task.capped` for the supervisor of the parent's owner and refuses `fan_out_cap`. `request` loads the briefing's sections for the task's owner role and composes the prompt with `packages/control/briefings` under `loop.briefing_max_tokens`, and refuses `briefing_over_cap` when the playbook, policy summary and task alone are over it.
- `request` builds the runner's `RunRequest` from the task's type: skill, role, tier, tools, sandbox, `budget.calls` as the turn cap, `budget.usage_bps` as the estimate, the data classes its schemas declare, and the content hash of the type's files, which the runner's evaluation key includes (G-36). The prompt is the playbook, then the task's input, then the briefing. An adhoc task gets half the usual budget. The run is recorded under the task's entity: its business's, or the one whose `task.created` opened it. A caller of another entity is refused `entity_mismatch`, and a task with neither `no_entity`.
- `judgeRun` judges a finished run once (G-34). Its scope is the task's business, or for work outside any business the entity whose `task.created` opened the task; a run recorded under another entity is refused `entity_mismatch`, and one under none `run_without_entity`. The result is the run's latest report of the type's `output.kind`. A missing result, or one its output schema refuses, is rejected before any reviewer is asked. Then the deterministic check decides, or the reviewer model, on every L1 run and on a sample of `loop.ladder.l2_sample_bps` at L2 and L3, with the draw recorded. A reviewer who is the claimant is refused `self_review`, and one that is not a role id `unknown_reviewer`. One transaction locks the rung, writes `task_acceptance`, counts the run on the ladder, and commits `task.judged`. When the rung's level changed since the read, it records nothing and judges again, once, then refuses `level_changed`. A call that loses the insert to a concurrent one returns the recorded verdict.
- adhoc never moves on the ladder: its runs and acceptances are counted, its level stays L1, and the console shows it without one. adhoc has no evaluation set of its own: `request` names the registered types of its skill it may borrow one from, and the runner starts the run only when one of them passed its evaluation, else refuses it with `no_evaluation` (G-36).
- `acceptByPerson` records a person's acceptance of a task whose type's file names a person, or of a task of a type outside the registry, which the owner accepts. It refuses the task's owner role (`self_review`), any other role and a person of another business (`wrong_person`), and an adhoc task or a task type a check or a reviewer accepts (`not_person_accepted`). Load accepts only `owner` or `counsel` as a file's person, and refuses an identity an agent runs as.
- The ladder's thresholds come from the operating policy's `loop.ladder`. Entering L2 commits `task_type.promoted` and files a `ladder_l2` improvement item. `ladder` applies an incident, which moves the task type back one level, or holds it at L1, keeps the incident's ref on the rung, and commits `task_type.demoted`; the review of that incident, by a role id that has never claimed one of its runs, judged or not, which commits `task_type.incident_reviewed`; and a replay of the code built for an L2 task type, which reaches L3 only with the evaluation set passed and every one of the last `loop.ladder.l3_replay_runs` runs matched. A review of another incident is refused `wrong_incident`, and one with no reviewer `no_reviewer`.
- A task type starts in a business at L1 when it touches money or customer data. Any other starts at the lowest level it holds in the entity's other businesses, or at L1.
- The database refuses a task's move to `done` without an accepted `task_acceptance` row, a reviewer who is the claimant, and an acceptance row whose run belongs to another task or whose task type is not its task's.

## Commands

```sh
pnpm --filter @theoffice/control-tasks test                                   # tsc
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-tasks test:db
node packages/core/tasks/mutations.ts                                         # 37 broken rules, each must fail the core task tests
```

## Not yet

- No code moves a task through `claimed` to `done` yet. PR-12b's scheduler decides which task runs where (`packages/runner/scheduler`); claiming and the runner's queue read are not built. The trigger already refuses `done` without an acceptance.
- The reviewer model is a port: production runs it as a reviewer session through the runner once PR-12b schedules one. Tests use a fake.
- The `submit` agent tool still answers `not_built`, so an agent cannot open a task itself yet.
- G-36's CI check, that a change to `task-types/` carries its replay result, is not built.
- The database accepts a `via 'person'` row for any task type: only `acceptByPerson` checks that the type's file names a person.
- A role over no business, such as the CEO, has no entity of record, so `open` cannot refuse one of another entity as a task's owner or creator. A `role.entity` column would close this. It changes the domain model in 03, so it is an owner question, and it is needed before a second entity exists.
- The L3 replay is the caller's claim: no table stores a replay record yet.
- `checkHire` in `packages/core/tasks/registry.ts` refuses a hire whose task types name another skill. PR-12c records hires and calls it.
