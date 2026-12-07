# Task types

Every task names a task type from this registry, per [task types](../docs/spec/14-operating-loop.md#task-types). Build plan [PR-12a](../docs/spec/13-build-plan.md#pr-12a-task-type-registry-and-the-automation-ladder) added it. `control` loads it with `loadTaskTypes` in [`packages/control/tasks/load.ts`](../packages/control/tasks/load.ts), and the rules are in [`packages/core/tasks/`](../packages/core/tasks/registry.ts).

## Files

A task type `<area>.<task>` is `<area>/<task>.json`, with its playbook and its evaluation set beside it:

| File | Holds |
|---|---|
| `<area>/<task>.json` | the definition: `name`, `role`, `skill`, `opens_with`, `sandbox`, `reusable_kind`, `tier`, `budget` (`calls`, `tokens`, `usage_bps`), `tools`, `input`, `output` (`kind` and `schema`), `acceptance`, `eval_set` and `playbook` |
| `<area>/<task>.md` | the playbook, the versioned prompt a run gets ahead of its task |
| `<area>/<task>.eval.json` | the evaluation set: `pass_bps` and held-out `cases`, each an `input`, an expected `output` and whether it is `accepted` |
| `adhoc.json`, `adhoc.md` | the rules for work no task type fits: the usual budget, which an adhoc task gets half of, its tools, its result's schema, and the reviewer model that accepts every result |

A file holds the definition only. Its level on the automation ladder and its stats are per business, in `control`'s `task_type_state` (G-35), so a file with `level` or `stats` fails to load.

## What load checks

Load is all or nothing: one bad file fails the whole registry, and the errors name each file.

- The skill exists in [`roles/`](../roles/README.md), and the `role` is in its `runs_as` (G-67).
- A task type whose skill uses pstack opens with `/pstack:poteto-mode`, and `opens_with` names only a command of a third-party skill the skill uses (G-80).
- `tools` are agent tools, and `tier`, `budget`, `reusable_kind` and `acceptance` are well formed. `acceptance` is a named deterministic check from [`accept.ts`](../packages/core/tasks/accept.ts), a reviewer model of a tier, or a person.
- `input` and `output.schema` use only the subset in [`schema.ts`](../packages/core/tasks/schema.ts): `object` with `additionalProperties: false`, `array`, `string`, `integer` and `boolean`. A field marks its data class with `x-data-class`, and an amount in cents with `x-money: true`. A task type with a money field, or a `customer_personal` or `payment_reference` field, touches money or customer data, so it starts at L1 in every business.
- Every evaluation case fits the input schema, its expected output fits the output schema unless the case expects a rejection, and a deterministic check agrees with each case's verdict.
- The file's name matches its path, and the playbook and evaluation set exist.

## Adding one

1. Write the three files. Prefer a deterministic check over a reviewer model.
2. Run `pnpm --filter @theoffice/core test` and `DATABASE_URL=... pnpm --filter @theoffice/control-tasks test:db`; the latter loads this folder.
3. A new or changed task type runs only after its evaluation passes replay, shadow and canary (G-36, [evaluations](../evals/README.md)).
