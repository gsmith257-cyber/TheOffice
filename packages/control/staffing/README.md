# Staffing in control

`@theoffice/control-staffing` runs [hiring workers](../../../docs/spec/06-agents-and-models.md#hiring-workers) on Postgres as `office_control`, build plan [PR-12c](../../../docs/spec/13-build-plan.md#pr-12c-staffing) and gate G-38. The rules are pure, in [`packages/core/staffing`](../../core/staffing/staffing.ts). A request beyond a hiring manager's own allowance is an authority action request of kind `staffing.request`, routed, decided and escalated by [`packages/control/authority`](../authority/README.md) like any other.

| File | Holds |
|---|---|
| `staffing.ts` | `staffing(config)`: `assign`, `hire`, `resize`, `retire`, `request`, `input` and `retireIdle`, and the apply it registers with authority's `onDecision` for `staffing.request`; and `retireIdle` and `watchStaffing` for the loop's watchdog |
| `staffing.db.test.ts` | the build plan's Result and Unit tests, G-38, two races for the last of an allowance, and the same race for an allowance and a director pool under each isolation level |
| `mutations.ts` | one planted defect at a time in core, control, authority, the loop and migration 0024; each must fail `staffing.db.test.ts`, or the console's staffing tests, unless it names why it is equivalent |
| [`../../core/staffing/staffing.ts`](../../core/staffing/staffing.ts) | the layers and their sums, `hireRefusal`, `routeRequest`, `raiseFor`, `assignRefusal`, the worker lifecycle table, `isIdle`, `StaffingFacts` and `parseInput` |

## Records

Every allowance is basis points of one route's weekly limit, as the runner's `plan_usage` is. A route is a `plan_account`. The route's `Workers` share is the policy's `inference_split_bps.workers` of what the builder reserve leaves: 1,750 at launch. Both numbers and the `staffing` limits come from the operating policy in `Config.policy` (`parsePolicy` of `spec/policy/operating.launch.json`), never from `policy_version`, which holds treasury keys only. The snapshot's cash cost is the one staffing number read from the policy in force, the treasury key `paid_inference_overage_cents_per_month`.

| Table | Holds |
|---|---|
| `staffing_allowance` | one row per entity, route and holder: a director pool, a venture's allowance (with `pool`, its director, or null for the CEO pool) or a department's. The CEO pool is the share less the directors, the ventures with no director and the departments. |
| `staffing_request` (`stf_`) | each staffing act: `assign`, `hire`, `resize` and `retire` decided by their maker (`decider` `self`), or a `hire` or `allowance` request beyond it, with its `decider`, `need_bps`, the `StaffingFacts` snapshot in `facts`, and its `action_request` |
| `worker` | the hire: its own `worker` role, the venture or department it draws on, skill, task types, tier, route, `allowance_bps`, `state` (`active`, `paused`, `retired`), its manager, and when and why it retired (`manager` or `idle`) |
| `staffing_input` | the Controller's input on one request: the snapshot's numbers, a recommendation (`approve` or `reject`) and a reason |

## Where each rule is enforced

| Rule | core | control | database |
|---|---|---|---|
| Workers never sum past their venture's or department's allowance, and ventures never past their director's pool | `hireRefusal`, `assignRefusal` | under the chain heads, in a transaction that begins READ COMMITTED whatever the session's default; an approval applied in a decider's transaction at another level is refused `not_read_committed` | `staffing_fits`, which locks the row it sums against, so two writes take turns and the second's sum sees the first. It refuses a write under any isolation level but READ COMMITTED: under REPEATABLE READ or SERIALIZABLE the sum reads a snapshot from before the lock, and SERIALIZABLE detects no conflict with a READ COMMITTED writer |
| An allowance never drops below what the layer under it holds | `assignRefusal` (`below_assigned`) | yes | `staffing_fits` |
| The CEO pool never passes the route's `Workers` share | `assignRefusal`, `raiseFor` | yes | no: the share is a policy number |
| 5 workers per venture, 8 per department, counting paused ones | `hireRefusal`, `routeRequest` | `workersOf`, and again when an approval hires | no: a policy number |
| A GM or lead hires at most `strong`, and raises no worker past it; a hire's tier is its task types' highest | `hireRefusal`, `tierOf` | yes | no |
| Only the venture's GM or the department's lead hires, resizes and retires its workers | `managerTitle` | `managerOf`, which checks the GM's business too | no |
| Who decides a request | `routeRequest` | stored on the request and in the action's digest, with the venture's pool director (its supervisor, on a route where it holds nothing yet), the only director who may decide it | authority routes permission `staff` to that title; `decision_staffing_input` refuses another director's decision |
| Only the CEO puts a venture in a director's pool or moves it to another pool | `assignRefusal` (`not_allocator`) | `assign` | `staffing_fits`: a write that sets or changes `pool` is the CEO's (`set_by`), except a venture's first row on a route in the pool of the director that already supervises it. That row may carry any `set_by`, so past control another director or the venture's GM can write it, as one can already change the amount of a venture in another director's pool: the database checks the pool, and control checks who acts |
| A venture has one supervisor: every director pool that holds it, on any route, is one director's. The CEO pool is no supervisor | `assignRefusal`: a move covers every route the venture holds an allowance on, and each must fit the pool it joins (`over_pool`). `poolOf`: on a route where a supervised venture holds nothing, it is in its director's pool | `assign` moves the venture's rows on every route in one transaction; `layersOf` reads each venture's supervisor | `staffing_one_supervisor`, a constraint trigger deferred to commit, so a move judges the state it leaves, under a lock per venture |
| A director pool, and the pool a venture is in, belong to a role titled `director` | | `assign` (`unknown_role`) | `staffing_fits`, on every write |
| An approval of a request filed before its venture moved pools records nothing | `raiseFor` (`pool_moved`), against the request's `director` | the apply | no |
| A CEO or owner decision cites the Controller's input | | authority's `decide` (`controller_input_missing`) | `decision_staffing_input` on `decision` |
| A decision on a staffing request, on any path, applies in the decision's transaction | | authority's `decide` runs the apply staffing registered, and refuses `apply_missing` where none is | no |
| The input copies the snapshot, and only the Controller gives it | `parseInput` | `facts_mismatch`, `not_controller` | `staffing_input_matches` |
| A worker starts `active`, every move is a row of the worker lifecycle, and `retired` is terminal (G-39) | `workerLifecycle`, whose test compares its rows, Who included, with 03's table | every move through `nextWorkerState` | `worker_lifecycle`: an insert only as `active`, and no change to a retired row |
| A draft an agent submits alone files nothing | | authority's `resolve` (`not_filed`) | |

Lock order: every control and authority transaction takes `lock_chain_heads()` first, and a staffing transaction in control writes one venture's allowances, so control's transactions never wait on each other in a cycle. At commit, `staffing_one_supervisor` takes a lock per venture, in the order the transaction wrote them. Two direct SQL transactions that each move the same two ventures in opposite orders can deadlock there; Postgres aborts one with 40P01, and the other commits.

## Commands

- `assign`: the CEO sets a director pool, a department's allowance, or a venture's, and may name the pool a venture joins (`pool`: a director, or `null` for the CEO pool), which moves it with its whole allowance on every route where it holds one, in one transaction; `staffing.decided` lists the other routes the move carried (`carried`). A director sets the allowance of a venture already in its own pool, on a route where the venture holds nothing yet too. Refusals: `not_allocator`, `over_pool` (on any route the move carries), `below_assigned`, `unknown_route`, `unknown_role`, `wrong_entity`.
- `hire`, `resize`, `retire`: the hiring manager alone, inside the unassigned allowance and the caps. A resize that lowers a worker's allowance meets neither cap, so a GM lowers a frontier worker's too; a worker past the tier cap rises only by retiring it and filing a `request` for a new hire. The decision record names the manager (`staffing.decided` with `decider` `self`), then `worker.hired`, `worker.resized` or `worker.retired`. A resize that raises a paused worker's allowance makes it active. Refusals: `not_manager`, `over_allowance`, `worker_cap`, `tier_cap`, `skill_mismatch`, `unknown_task_type`, `no_task_types`, `unknown_worker`, `wrong_state`.
- `request`: a hire or more allowance beyond the manager's own. Under the chain heads, control routes it (`routeRequest`), computes its `StaffingFacts` from the usage ledger and the staffing tables, and files the `stf_` row and its `staffing.request` action in one transaction, with `staffing.requested`. Refusals: `within_authority` (the manager can decide it), `nothing_asked`, `worker_cap` (no decider lifts the cap).
- `input`: the Controller's answer, recorded with `specialist.consulted`. Refusals: `not_controller`, `facts_mismatch`, `already_answered`, `wrong_state`, `invalid_input`.
- Decisions: a routed request is decided on authority's `decide`, from the agents' `decide` tool, the owner's approvals page or a direct call. Staffing registers its apply for `staffing.request` with authority's `onDecision`, so on every path an approval moves the allowances and hires in the decision's transaction, and each decision records `staffing.decided`, with the owner's console session when the owner decided (and on `worker.hired`). An authority with no staffing apply registered refuses the decision (`apply_missing`), and a second staffing on one authority throws at construction. So whatever composes control constructs staffing once, on the authority instance its decide tool and approvals page use (see the open items below). The approval raises the holder by what the request needs then (`needOf`), not by the need filed. A hire whose manager spent the room since filing now needs more than was approved and is refused `over_allowance`; an approval the pools no longer hold is refused `pool_short`, and one of a request filed before the CEO moved its venture to another pool `pool_moved`. Each records nothing, so the request stays open for a rejection. The title that decided moves the pools: the CEO approving a request its director escalated tops the director's pool up from the CEO pool, and the owner deciding a request escalated to it acts as the CEO. The owner's approval of its own route is `policy_change` and moves nothing. Only the venture's pool director decides or escalates a `director` request (`not_routed`).
- `retireIdle`: every worker with no open task whose last task was created, or whose hire was, at least `staffing.idle_days_before_retirement` times 24 hours before the instant given, on control's clock, retires with `worker.retired` and reason `idle`. Its allowance returns, since retired workers leave every sum.

The loop's watchdog reads `watchStaffing` in its snapshot: each worker's last task (now, for one with an open task), and each request waiting on the CEO or the owner with whether the Controller answered. Its `retire` act calls `retireIdle` for the workers it named, inside the pass's own transaction.

## Run and test

```sh
pnpm --filter @theoffice/control-staffing test                                   # tsc
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/control-staffing test:db
DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/staffing/mutations.ts [name ...]
node --test packages/core/staffing/staffing.test.ts
```

## Left to later pull requests

- G-37's hire check, and "when a worker's allowance is spent, its tasks wait": the runner does not yet build a worker's run from its hire, refuse a task type outside it, place the run only on the hire's route, or hold the run when the worker's usage this week plus the run's estimate passes its allowance. Each needs the runner's locked start (`start` in [`packages/runner/ledger.ts`](../../runner/ledger.ts), PR-12) to read the worker's hire and usage, and PR-12b changes that start for its scheduler. It is PR-12c's remaining part of G-37, built once PR-12b has joined, at the batch 2 combine or in a PR-12c follow-up.
- The worker lifecycle's `paused` moves (allowance spent, a hold, the route's weekly reset, the hold's release) come with that check: until then only a resize moves a worker from `paused`, and nothing pauses one.
- The flag after `staffing.flag_after_tasks` tasks for a worker `staffing.flag_below_average_points` below its task types' average, in its manager's daily review, and narrowing a worker's task types. No build-plan entry names them yet.
- The process that serves the agents' decide tool and the approvals page constructs staffing on its authority. None does yet (`authority/start.ts` builds a bare authority), so a staffing decision there is refused `apply_missing` until the entry that composes control's processes wires it.
- Open for the owner: whether the Controller gives input on its own finance department's request. Today it answers that consult as it does any other.
- The owner's policy change records the answer only; turning the API-key route on is a policy version the owner signs. The snapshot's `cash_cost_cents` is the treasury policy's `paid_inference_overage_cents_per_month`, not a cost computed for the request.
