# Task types

Every task names a task type from this registry, per [task types](../docs/spec/14-operating-loop.md#task-types). Build plan [PR-12a](../docs/spec/13-build-plan.md#pr-12a-task-type-registry-and-the-automation-ladder) added it. `control` loads it with `loadTaskTypes` in [`packages/control/tasks/load.ts`](../packages/control/tasks/load.ts), and the rules are in [`packages/core/tasks/`](../packages/core/tasks/registry.ts).

## Files

A task type `<area>.<task>` is `<area>/<task>.json`, with its playbook and its evaluation set beside it:

| File | Holds |
|---|---|
| `<area>/<task>.json` | the definition: `name`, `role`, `skill`, `opens_with`, `sandbox`, `reusable_kind`, `tier`, `priority` (optional, P2 when absent), `budget` (`calls`, `tokens`, `usage_bps`), `tools`, `web` (optional: the public `hosts` and `searches` of `packages/core/web/sites.ts` its runs may read, and the `reads` one task has), `input`, `output` (`kind` and `schema`), `acceptance`, `eval_set` and `playbook` |
| `<area>/<task>.md` | the playbook, the versioned prompt a run gets ahead of its task |
| `<area>/<task>.eval.json` | the evaluation set: `pass_bps` and held-out `cases`, each an `input`, an expected `output` and whether it is `accepted` |
| `adhoc.json`, `adhoc.md` | the rules for work no task type fits: the usual budget, which an adhoc task gets half of, its tools, its result's schema, and the reviewer model that accepts every result |

A file holds the definition only. Its level on the automation ladder and its stats are per business, in `control`'s `task_type_state` (G-35), so a file with `level` or `stats` fails to load.

## What load checks

Load is all or nothing: one bad file fails the whole registry, and the errors name each file.

- The skill exists in [`roles/`](../roles/README.md), and the `role` is in its `runs_as` (G-67).
- A task type whose skill uses pstack opens with `/pstack:poteto-mode`, and `opens_with` names only a command of a third-party skill the skill uses (G-80).
- `tools` are agent tools, and `tier`, `priority`, `budget`, `reusable_kind` and `acceptance` are well formed. `priority` is the most urgent [class](../docs/spec/14-operating-loop.md#scheduling-and-usage) the type's tasks open in: a task may be opened in a lower class, never a higher one, so only a P0 type opens P0 work. adhoc's class is P2. `acceptance` is a named deterministic check from [`accept.ts`](../packages/core/tasks/accept.ts), a reviewer model of a tier, or a person. A person's role is `owner` or `counsel`, spelled exactly, and never an identity a skill in `roles/` runs as.
- `input` and `output.schema` use only the subset in [`schema.ts`](../packages/core/tasks/schema.ts): `object` with `additionalProperties: false`, `array`, `string`, `integer` and `boolean`. They fail closed: every string, integer and boolean names its [data class](../docs/spec/04-authority.md#data-flow-table) in `x-data-class`, and every string and integer states `x-money: true` or `false`, or the file fails to load. An object or a list names neither. A schema key such as `constructor` is checked like any other, and a `pattern` must be a valid regular expression.
- A task type touches money or customer data, and so starts at L1 in every business, when a field has `x-money: true` or the class `customer_personal` or `payment_reference`, or when its `tools` grant one that can move money: any tool outside `query`, `report`, `consult`, `propose_claim` and `propose_improvement`. Load cannot tell that a field labelled `x-money: false` holds money: review of the file is the guard against a false label.
- Every evaluation case fits the input schema, its expected output fits the output schema unless the case expects a rejection, and a deterministic check agrees with each case's verdict.
- The file's name matches its path, and the playbook and evaluation set exist.

## Replay results

A change to a task type's hashed files runs only after its evaluation passes, as gate G-36 in the [gate register](../docs/spec/15-gates.md) says. The runner enforces that at run time. In the repository, the evaluation runner commits each replay's result as `evaluations/<task type>/<content sha256>.json`, through `writeReplayResult` in [`packages/control/tasks/replay.ts`](../packages/control/tasks/replay.ts), which `evaluate()`'s `record` calls. The file holds:

| Field | Holds |
|---|---|
| `task_type` | the task type's name |
| `task_type_sha256` | its content hash, as `loadTaskTypes` computes it over its own file, its playbook and its evaluation set |
| `stage` | `replay` |
| `passed` | whether the replay passed its evaluation set's `pass_bps` |
| `cases` | the number of cases it ran, which is the evaluation set's |
| `recorded_at` | when it ran, as an ISO 8601 time |
| `roles` | the SHA-256 of `roles/<skill>/SKILL.md`, of `roles/COMMON.md` and, for a sandboxed type, of `roles/SANDBOX.md`, each by its path, as they were when it ran |

`node tools/check-replay.ts --pr` lists every task type whose own file, playbook, evaluation set, skill's `SKILL.md`, `roles/COMMON.md` or, for a sandboxed type, `roles/SANDBOX.md` a pull request changes. It fails each one with no committed result for its new content hash that passed, ran every case, and holds the role files' hashes at the PR's head. CI runs it on every pull request. It fails the PR only when the repository variable `REPLAY_GATE` is `on`, which the operator sets once the evaluation runner runs in the operator's environment. Until then it prints what would fail and passes. `adhoc` has no evaluation set and borrows another type's records, so the check does not list it.

## Adding one

1. Write the three files. Prefer a deterministic check over a reviewer model.
2. Run `pnpm --filter @theoffice/core test` and `DATABASE_URL=... pnpm --filter @theoffice/control-tasks test:db`; the latter loads this folder.
3. Run its evaluation (G-36). Load hashes the task type's files as it reads them, each path with its text, in this order: the `.json` file, which holds both schemas, the playbook, then the evaluation set. The runner's evaluation key ([`evaluationKey`](../packages/runner/run.ts)) includes that hash, so a changed file runs only after its own evaluation passes ([evaluations](../evals/README.md)). Two parts are outside the hash: adhoc has no evaluation set, so its hash covers `adhoc.json` and `adhoc.md` only, and a deterministic check is code in `accept.ts`, which changes by pull request. No CI check replays a changed task type yet.

adhoc has no evaluation set of its own, so it borrows one under G-36: an adhoc run starts only when a registered task type of the same skill, tier, sandbox and opening command, which grants every tool adhoc grants and declares every data class adhoc's schemas declare, has passing replay, shadow and canary records for the key the runner recomputes with that type. With no such type the runner refuses the run with `no_evaluation`, which fails closed. See [task types](../docs/spec/14-operating-loop.md#task-types).

The mail connector opens `mail.inbound` and `mail.draft_left` tasks. `mail.inbound` is registered here: the venture's GM answers the message with the `support` skill and `read_message`, and the owner accepts each task. `mail.draft_left` is outside this registry, and the owner accepts each of its tasks too, as [task types](../docs/spec/14-operating-loop.md#task-types) says. When the owner accepts a `mail.inbound` task whose report hands a contact change to Compliance, `control` opens a `compliance.contact_change` task with the customer and the message's lead, and Compliance's run requests the change (L63). The GM's approval of that change opens a `compliance.contact_confirmation` task with the customer, in the approval's transaction, and Compliance's run requests the `mail.send` with no body that carries the confirmation link to the old address (L65).
