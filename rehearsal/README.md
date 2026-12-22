# Nightly rehearsal

The [nightly rehearsal](../docs/spec/14-operating-loop.md#nightly-rehearsal) runs a synthetic venture's whole life on a compressed clock, build plan PR-17. [The runbook](../docs/runbooks/rehearsal.md) says how to run a night, read its report, rerun a red one and what the deploy gate means.

## Files

| File | Does |
|---|---|
| `run.ts` | the driver and one night's wiring: the cluster, the company opened, signed and recorded with the [setup command](../packages/control/loop/setup.ts)'s own functions, the keys made at run time, the mains in order, the audit job's crons, the script and the drills' live halves, then the report. It jumps the clock only when nothing is in flight, and lands on each cycle's planned time. |
| `night.ts` | the night's composition: `QUESTIONS`, the owner questions a step waits on; each script step's act and its evidence query on the event log; what a failure lacks (a cycle or port `control` reports it does not run, an owner question, or a defect); the wait that lets the clock jump; and the restore order |
| `venture.ts` | the venture's life: the research memo, the competing recommendation and the pilot through its deploy path, then turnaround, wind-down and close, the memory review and the office replay. Each step acts as the role that owns the act, from a seat (`seat.ts`), or as the owner at the console (`owner.ts`), and a seeded step names its owner question. |
| `seat.ts` | a role's own session (L159): it starts a run through the runner's ledger on the role's task, calls `control`'s `/tool` with that run's key, and ends the run with its report. A task the role holds is taken when one waits. Where the loop opens none for the act, the seat opens the one its next pass would, or the CEO's plan would. |
| `agents/` | the night's agent sessions: `scripts.ts`, what the runner's fake CLI acts out for each task type a step needs; `launch.ts`, the GM's launch plan; `release.ts`, the release acts of QA, the developer and the GM; and `evaluations.ts`, the passing evaluations each scripted task type needs (G-36) |
| `mains/` | the night's executor, `control`, runner and sandbox host: each reads its production entry's environment plus `OFFICE_CLOCK_FILE`, builds the fakes, calls the production start on the offset clock, and prints one ready line. `console.ts` starts the console's production start against a fake Entra tenant; `startConsole` takes no clock. `ipc.ts` answers the driver's commands. |
| `owner.ts` | the owner at the console: signs in through the console's Entra sign-in, then accepts a result, clears an owner exception, confirms a login can be recovered, records a vendor and its price, decides a request, stops and resumes the entity and releases an audit hold, each with that page's own form and its CSRF token (D7, D11 b, L159). |
| `clock.ts` | the offset clock every process and Postgres share, below: the driver's `advanceTo`, over the reader in `packages/core/clock.ts` that the mains follow |
| `postgres.ts` | one cluster under libfaketime, with WAL archived, a base backup and point-in-time recovery |
| `postgres/` | the CI image: `ci.yml`'s pinned Postgres with libfaketime built from source with `signal-safe.patch`, and `alarm.c`, the build's test of that patch |
| `job.ts` | runs one task of the audit job against the night's database, file store and clock |
| `fetch.ts` | `fakeFetch`, the night's network: sends each provider host's requests to its in-process fake through the real transports, logs each request, and fails a host with no fake as a network error. `withControl` lets only `control`'s own origin through to the real network. The request log drops the value of every field named for a secret, token, password, credential or key, and runs core's store redactor over the rest. |
| `customers.ts` | the four synthetic customers and their script by virtual day |
| `policy.ts`, `policy.json` | the rehearsal's operating policy: the launch policy with a 7-day dispute window. `node rehearsal/policy.ts --write` regenerates the JSON. |
| `drills/` | the stop, restore, tamper, unexplained-effect, write-once and canary drills, each a pure `judge` over its evidence plus the steps that gather it |
| `report.ts` | writes `report.json` and `report.md`, every string redacted first |
| `gate.ts` | the deploy gate: passes only for a green night on `main` that tested the commit being deployed |
| `plants.ts` | plants one defect at a time in a copy of this folder and checks that the tests catch each |
| `checks/` | the fixture site the night serves to PR-12e's synthetic checks, whose runner is in `packages/control/checks/`, with [its own README](checks/README.md) |
| `test/stub-main.ts` | a stand-in process for the driver's tests |
| `questions.test.ts` | checks that [the runbook's owner-question table](../docs/runbooks/rehearsal.md#owner-questions) holds exactly the keys of `QUESTIONS`, each with its question and recommended answer as `QUESTIONS` words them, and runs the same check on a table and runbook of its own, since `QUESTIONS` holds none |

The night serves each venture's site from `checks/site/` under `SITES_DOMAIN` (`sites.rehearsal.example.com` unless set), and runs the internal GitLab's VM on the fake Azure. With `BRAIN_PYTHON`, a Python 3.13 venv with `packages/brain/requirements.txt`, `control`'s main starts the brain worker on loopback with `--no-auth` and runs the brain cycles. Without it the brain cycles do not run. [The runbook](../docs/runbooks/rehearsal.md#locally) has the whole command, and [what the night changes from production](../docs/runbooks/rehearsal.md#what-the-night-changes-from-production), such as its two cadence overrides.

## The clock

`clock.ts` is the night's clock. Virtual time is wall time plus an offset in whole seconds, and the offset only grows. Every process follows it through `packages/core/clock.ts`, so no production main imports rehearsal code (F8). Only the driver moves it, with `clock.ts`'s `advanceTo`.

## How it works

The offset lives in one file, in libfaketime's relative form, such as `+86400s`.

- Postgres runs with the file preloaded through libfaketime, so `now()`, `clock_timestamp()`, triggers and the commit timestamps in WAL all read virtual time.
- Each Node process calls `offsetClock(file)`. `nowMs()` reads the file on every call, so every process agrees with Postgres and with each other.
- The driver calls `advanceTo(t)` to jump. It writes the larger offset with a rename, then wakes this process's sleepers and `every` timers due by `t`, earliest first. Other processes watch the file's folder and wake their own.
- `loopClock(c)` and `executorClock(c)` adapt the clock to the loop's and the executor's clock types.

Start Postgres with these variables. Do not restart it to jump.

```sh
LD_PRELOAD=/usr/local/lib/faketime/libfaketime.so.1
FAKETIME_TIMESTAMP_FILE=/path/to/offset
FAKETIME_NO_CACHE=1
DONT_FAKE_MONOTONIC=1
```

## Seeded rows

Some state the night needs has no producer in the spec yet. The night creates that state itself and shows it in the report as a row with the verdict `seeded`. The row names the owner question the state waits for, from `QUESTIONS` in `night.ts`. A seeded row is never a pass, so a night with one fails.

The pilot's deploy path has no seeded row since lane R3a6's night n5, and `QUESTIONS` holds no key since lane R3a7 (L57). A seeded step that names a key `QUESTIONS` does not hold fails. The deploy path runs through production paths:

- The owner presses Done on the Weekly batch for the company's Azure account. `control` filed the stack's shipped templates at its start, and the Controller approves them. The launch plan's runner, app, DNS zone and domain steps each go through the board, the spend approval, treasury's reservation and the GM's grant. `control`'s apply tick applies each through the executor's `/infra/apply`, and the connectors pass writes the venture's `gitlab-runner` and `azure-containerapps` connectors.
- `control`'s tick opens the GM's `gm.launch_plan`, and the runner's session on it submits the launch plan.
- `control`'s minute tick sends the approved `gitlab.create_project`, and the executor starts the GitLab VM and makes the project, its runner and its CI template.
- The developer's change runs its CI on the venture's runner, and the executor's dispatch minute reads the merged commit's CI, which opens `developer.release`, whose session asks for the preview.
- QA's `decide`, the developer's `request_action` of `deploy.release` and the GM's `decide` each run in a fake CLI session (`agents/release.ts`) that the runner started on `control`'s release tasks, through the run's MCP bridge to `control`'s `/tool`.
- `control`'s minute tick dispatches the approved release, and the executor deploys it.
- The owner approves the idea's market test on the Weekly batch before its pitch. Once the pilot is open, the GM's inbox asks for the test's advertising. The owner records the advertising service and its price, the GM's approved purchase becomes an item on the owner's Weekly batch, and the owner buys it and says so there. That starts the test's window, and the bank feed's charge settles the purchase.

The step "control's minute tick dispatches the release" passes only on this evidence:

- the business's events in order;
- one claimed capability;
- the app's live revision `<app>--<12 hex>`;
- a passed `preview_check` row;
- `control`'s log line for the dispatch.

When the owner answers a question, the night replaces its seeded row with the production path the answer names.

## libfaketime must be built without its sleep wrappers

It also needs [our patch](#libfaketime-must-read-its-file-without-allocating). Use libfaketime 0.9.10, built from Debian's `faketime_0.9.10.orig.tar.gz` (sha256 `729ad33b9c750a50d9c68e97b90499680a74afd1568d859c574c0fe56fe7947f`) with `patch -p1 < signal-safe.patch`, then `make -C src FAKETIME_COMPILE_CFLAGS=-UFAKE_SLEEP`.

Do not use the packaged library from Ubuntu or Debian. It wraps `epoll_wait` and turns faking off for the length of the call. Postgres's `SIGALRM` handler runs during that call, reads real time, and re-arms the next alarm about one offset away. So `lock_timeout` and `statement_timeout` never fire while a backend waits on a lock. On 17 December 2026 both timeouts fired at 5.01 s under the source build and with no preload, but not under the package.

## libfaketime must read its file without allocating

Under `FAKETIME_NO_CACHE=1` the library reads the offset file at every call for the time. Version 0.9.10 opens it with `fopen`, which allocates memory. Postgres's `SIGALRM` handler asks for the time too, and when the alarm lands inside another allocation, the two corrupt the backend's heap. Postgres then ends every session and recovers, which ends the night. On 22 December 2026 this stopped a night at day 2.5 with `corrupted size vs. prev_size` in the server's log.

`postgres/signal-safe.patch` reads the file with `open`, `read` and `close`, which a signal handler may call. `postgres/alarm.c` is its test: a program that allocates while an alarm reads the time every 50 µs. It dies within a second on the unpatched library, and survives 60,000 alarms in 3 seconds on the patched one. The image's build runs it, so an upgrade that loses the patch fails there.

The CI image builds the library in a stage `FROM` the pinned `postgres:16.15` image of `.github/workflows/ci.yml`, checks the tarball's sha256 and the built library's, and copies `libfaketime.so.1` into the final image.

## Measured limits

Measured on 17 December 2026 on Postgres 16 in the builder container.

| Check | Result |
|---|---|
| Open session after a jump | `now()` and `clock_timestamp()` follow within 10 ms. No restart, same backend. `now()` stays at its transaction's start, as usual. |
| Jumps of 1 and 30 days | Checkpoints, autovacuum and WAL archiving go on with no error. Migrations apply. |
| `append_event` across jumps | `seq`, `prev_hash` and `hash` stay valid per chain, and `at` follows virtual time. |
| A trigger reading `now()` | Sees virtual time. |
| `pg_basebackup` and recovery | A base backup at virtual time, then recovery with a virtual `recovery_target_time`, stops at the target and promotes. |
| Cost | A faked time call takes about 1.8 µs. 1,000 `append_event` calls take 331 ms. A jump and the next read take 14 ms. |

Limits:

- Jump only when no statement is running. A `lock_timeout` or `statement_timeout` armed before a jump fires at the backend's next alarm after it: at 1.03 s instead of 5 s in the test.
- Restore under the same offset file. `restore_events()` refuses an event stamped after `clock_timestamp()`, and events stamped in virtual time are in the real future.
- Real timers in other processes keep their real delays until the folder watch wakes them. A process without `offsetClock` sleeps in real time.

## Tests

`pnpm --filter @theoffice/rehearsal test` type-checks the package and runs its unit tests. Among them, `seat.test.ts` checks that a seat acts only through a run of its own and names in its report only what its task named, and `sandbox.test.ts` checks the sandbox host. `clock.test.ts` checks that the offset only moves forward, that `advanceTo` wakes timers in order, and that two processes agree. `night.test.ts` checks that a step passes only on its event-log row, that the clock never jumps while `control` has a cycle in flight or the runner a session its clock started, and that the mains restart only after the reconciliation that follows a restore passes. `run.test.ts` checks that a step citing no evidence fails. `node rehearsal/plants.ts` plants 171 defects and fails unless the tests catch each one. The drills' database halves run in a night, and the restore drill also runs alone, as [the runbook](../docs/runbooks/rehearsal.md#locally) shows.
