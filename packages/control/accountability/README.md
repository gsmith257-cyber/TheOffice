# Accountability in control

`@theoffice/control-accountability` runs [accountability](../../../docs/spec/14-operating-loop.md#accountability) on Postgres as `office_control`, build plan [PR-12f](../../../docs/spec/13-build-plan.md#pr-12f-accountability) and gates G-61 to G-63. The rules are pure, in [`packages/core/accountability`](../../core/accountability/followups.ts): `followups.ts` is the port of `spec/loop/followups.ts`, and `actions.ts` holds the typed actions and one pass's step.

| File | Holds |
|---|---|
| `accountability.ts` | `accountability(config)`: `pass`, the detection pass the watchdog runs, and `act`, a typed action by a follow-up's holder or the role above, which an agent's `decide` call on a `fup_` id reaches through [`packages/control/tools`](../tools/server.ts); `orgOf`, the chain as role ids; and `monthOf`, G-63's month. The venture board's reads are in [`packages/console/board`](../../console/board/board.ts). |
| `accountability.db.test.ts` | the build plan's Result, Unit and Perf items, and G-62 and G-63 |
| `mutations.ts` | one planted defect at a time in core, control, the watchdog pass and migration 0030; each must fail this package's database tests or core's accountability tests |

## Records

| Table | Holds |
|---|---|
| `followup` (`fup_`) | one item not getting done: its `kind`, the record the item is (`source`, `item`), the work's priority, the role that must act now (`acting_role`) at its `level` of the chain, `due_at`, `acted_until` while a counted action holds off escalation, and `closed_at`. One open follow-up per item. |
| `followup_turn` | each role's turn holding a follow-up: its level, when it began (`followup.held_since`) and was due, and how it ended: `closed`; `lapsed`, climbed or handed up with no action at its level by its due time, even if a later action held off the climb; `climbed` past the own deadline of an action taken in time; or `handed_up` with `escalate` in time. Triggers on `followup` write it, and no role may. G-63's lapse count and the board's manager record read it. |
| `followup_action` | each typed action, numbered per follow-up, with the role that recorded it, the level it was recorded at, its body and its own deadline (`until`) |

Each change writes its event: `followup.opened`, `followup.acted`, `followup.escalated` (with `lapsed`) and `followup.closed`. Each payload's `at` is the pass's or the action's instant, as each turn's times are, and G-63 counts a month's lapses from the turns, not the events. A follow-up that reaches the owner opens an owner exception, which the console lists in the weekly batch.

## Where each rule is enforced

| Rule | core | control | database |
|---|---|---|---|
| One open follow-up per item | `step` | in the pass, under the watchdog lock | unique index `followup_open_item` |
| A follow-up closes only through a typed action; a comment is none | `parseAction` refuses anything else as `not_an_action`; `step` closes only an answered follow-up whose condition cleared | `act` records nothing on a refusal | only control writes `followup_action`; `followup_starts` opens a follow-up open and unanswered at level 0 or 1; `followup_moves` refuses a close with no answering action or in a climb, and an `acted_until` later than an action at the level holds it |
| A hire holds the follow-up open until a worker it hired claims work | `step` (`held`) | `openFollowUps` reads the claim | no |
| Only the holder or the role above acts, a stranger is refused `not_accountable` first, and only the holder escalates; one extension, no longer than the work's original length; a second needs the role above; a recovery plan counts once the role above accepts it | `checkAction` | `act`, which also checks what an action names | `followup_action_applies` refuses an action on a closed follow-up |
| `assign` and `extend` move the task | no | `act` | `followup_action_applies`, a security-definer trigger: control has no `UPDATE` on a task's owner or deadline, and `assign`'s worker must be active, of the follow-up's entity and of the task's business or, for company work, its department |
| An unanswered follow-up climbs one level at a time and stops at the owner | `escalate`, `step` | in the pass | `followup_moves` keeps a closed follow-up closed and moves `acting_role` only with `level + 1` |
| A manager's fourth lapse in a month opens one review by the role above; a climb or an `escalate` with no action by the turn's due time is a lapse | `step` and `reviews` | counts the month's `lapsed` turns in the pass and in `act`'s late `escalate`, and opens the CEO's or a director's `*.review_manager` task, or an owner exception for the CEO | `followup_turns` writes each turn's outcome by `step`'s lapse rule; no role writes a turn |

The chain comes from staffing: a GM's director is the director whose staffing pool holds the venture ([`supervisorOf`](../tasks/tasks.ts), C-1), and a venture with no director's pool answers to the CEO. The deployment names the entity's CEO, owner and department leads in `config.roles`, since a role over no business has no entity of record.

## A new source

Each kind names the record its item is in core's `SOURCES`. A new source adds the kind and its source to `SOURCES` and to `followup`'s `kind` and `source` checks in a new migration, detects it in core's `detect` from a snapshot field, and loads that field in `snapshot` here. `pass`, `act`, the console and the events need no change. An action that moves the item itself, as `assign` and `extend` move a task, needs a case in `followup_action_applies`.

PR-12g's undecided renewal came in this way. `undecided_renewal` names a `subscription`, and migration 0037 widens the checks. `snapshot` loads each subscription that may renew with nobody deciding, with its latest `subscription.renewal_decided` event (`LATEST_DECISION`, defined here because provisioning already imports this module; a cancelled one's decision is its cancellation) and the role above its accountable role, from `supervisorOf`. Core opens a follow-up only for a renewal the notice deadline gave, and a later decision by the accountable role or the holder clears it ([subscriptions and licenses](../../../docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses)). The subscription register's database tests drive it end to end, so `mutations.ts` runs them as its `provisioning` suite.

## Running

```text
DATABASE_URL=postgresql://postgres@localhost:5432/office node --test --test-force-exit --test-concurrency=1 packages/control/accountability/accountability.db.test.ts
DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/accountability/mutations.ts [name ...]
```
