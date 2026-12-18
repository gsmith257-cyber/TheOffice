# Nightly rehearsal runbook

How to run the [nightly rehearsal](../spec/14-operating-loop.md#nightly-rehearsal), read its report, rerun a red night, and what its deploy gate means. Build plan [PR-17](../spec/13-build-plan.md#pr-17-nightly-rehearsal) owns it. The code is in [`rehearsal/`](../../rehearsal/README.md) and the workflow is [`.github/workflows/nightly.yml`](../../.github/workflows/nightly.yml).

A night starts the executor, `control` and the runner as child processes on one Postgres and one offset clock. Each is a thin wrapper in `rehearsal/mains/` that builds the fakes and calls the production start (`startExecutor`, `startControl`, `startRunner`). The night walks the synthetic venture's script and the drills over 21 virtual days, and writes `report.json` and `report.md`. It jumps the clock at most an hour at a time, and only when nothing is in flight: control's `settled()` has answered and Postgres runs no statement and holds no transaction. It also lands on each planned time of every cycle `control` runs, except the minute cadence of `runners.dispatch`. Every provider is a fake (`rehearsal/fetch.ts`), and no step holds a secret: the keys and the vault are made at run time.

## In CI

The workflow has two jobs. Actions minutes cost the owner, so neither runs on a pull request.

| Job | Runs on | Does |
|---|---|---|
| `rehearsal` | the daily schedule at 03:17 UTC only | builds the Postgres image in `rehearsal/postgres/` and prints its libfaketime's sha256, runs the night, uploads `rehearsal-out/` even when the night fails, and copies `report.md` into the job summary |
| `suites` | the weekly schedule, Sunday at 04:41 UTC, and `workflow_dispatch` | runs each mutation suite that `ci.yml` skips, one per matrix entry, against `ci.yml`'s Postgres service |

A night's run is titled "Nightly rehearsal" and a suites run "Mutation suites". The deploy gate counts only the night's title. To run a red night again on the same commit, rerun its workflow run from the Actions tab or with `gh run rerun <run id>`. A rerun keeps the schedule's event and title. `gh workflow run nightly.yml --ref main` starts the suites, not a night. A newer run waits for the running one, and the workflow never cancels a night part way.

The workflow's token can read the repository and its Actions runs, and nothing more. It has no secret and cannot open an issue. A red night therefore notifies nobody by itself: whoever watches the deploy gate sees it.

## Locally

You need Postgres 16's binaries in `/usr/lib/postgresql/16/bin`, a `postgres` system user, root (the drills run server commands through `runuser -u postgres --`), Node 22.23.5 and `pnpm install --frozen-lockfile`.

1. Build libfaketime 0.9.10 from source without its sleep wrappers, as [the rehearsal's README](../../rehearsal/README.md#libfaketime-must-be-built-without-its-sleep-wrappers) says. Never use the packaged library from Ubuntu or Debian: it stops `lock_timeout` and `statement_timeout` from firing.
2. Check that the port you pick is free. Read `/proc/net/tcp`, where a port shows in hex.
3. Run the restore drill alone on a fresh cluster:

   ```sh
   node rehearsal/drills/restore.ts --port 54744 --dir /tmp/pg-restore --faketime /path/to/libfaketime.so.1
   ```

   It prints the drill's verdict, the events the recovery lost and rebuilt, and its timings. Delete the folder before you run it again.
4. Run a whole night with the variables the workflow sets:

   ```sh
   REHEARSAL_PG_EXEC="runuser -u postgres --" REHEARSAL_PG_DIR=/tmp/night/pg REHEARSAL_PG_PORT=54742 \
   REHEARSAL_FAKETIME=/path/to/libfaketime.so.1 OFFICE_CLOCK_FILE=/tmp/night/offset REHEARSAL_OUT=$PWD/rehearsal-out \
   COMMIT=$(git rev-parse HEAD) pnpm --filter @theoffice/rehearsal rehearse
   ```

   To run the memory review on a real brain worker, as the workflow does, build its venv with Python 3.13 first and pass it to the night:

   ```sh
   python3.13 -m venv /tmp/night-venv
   /tmp/night-venv/bin/pip install --require-hashes -r packages/brain/requirements.txt
   ```

   Then add `BRAIN_PYTHON=/tmp/night-venv/bin/python PYTHONDONTWRITEBYTECODE=1` to the command above. Without `BRAIN_PYTHON` the expire step expires nothing and fails. Delete the venv when you are done.

   Make `/tmp/night/pg` first, owned by `postgres`. The night needs three free ports: the cluster's, and the next two for the executor's internal port and `control`'s. It writes its keys, vault, audit store, transcripts and runner files to `/tmp/night/work/`, beside the offset file, and never into `REHEARSAL_OUT`. It exits 0 for a green night and 1 otherwise. SIGTERM stops the mains and the cluster. Delete `/tmp/night` before the next night. To use the CI image instead, build it with `docker build -t office-rehearsal-pg rehearsal/postgres`, start it idle as the workflow does, and set `REHEARSAL_PG_EXEC="docker exec -u postgres office-rehearsal-pg"` and `REHEARSAL_FAKETIME=/usr/local/lib/faketime/libfaketime.so.1`.
5. Run the unit tests with `pnpm --filter @theoffice/rehearsal test`, and check that they catch planted defects with `node rehearsal/plants.ts`.

## Read a report

`report.md` opens with the verdict, the commit and the wall time. Then come two tables.

- **Steps.** One row per step of the script, with its verdict, the virtual time it ran at, its wall time and its evidence. Evidence is ids, not prose: event chain and seq, receipt and capability ids, `cycle_run` ids, fake request-log lines and audit verdicts. A failed step lists its failures first.
- **Drills.** One row each for the stop, restore, tamper, unexplained-effect, write-once and canary drills. A drill with more than 12 pieces of evidence lists the first 12 and points to `report.json` for the rest.

### What each step and drill shows

Each step's evidence is a query on the event log, never a main's log or answer. A failed step names what its record lacks: a `control` finding marked `B1` (a cycle or port `control` reports it does not run), a need outside `control` with its reason, or "a defect" when `control` lacks none of them.

| Day | Step or drill | Passes when |
|---|---|---|
| 0.5 | write-once drill | the audit store refuses an overwrite and an early delete |
| 1 | canaries planted | a token, card, email and phone reach the fake Graph's inbox and a fake Stripe customer |
| 3 to 9 | the script in `customers.ts` | each act reaches its fake: a charge, a dispute, or a mail to the venture's mailbox |
| each act + 1 day 10 h | its record | the event log holds it: `obligation.opened` naming the charge for a sale, `case.opened` for a dispute, `provider.called` with `draft.send`, `refund` or `pause` for an answer, a refund or a cancel, `agent.tool_called` for a signup |
| 10.25, then 11.4 | unexplained-effect drill | a charge made at the fake Stripe with no action behind it is recorded as `effect.unexplained` within a day |
| 12 | restore drill | the mains stop, Postgres recovers to a point in time, the audit job rebuilds every anchored lost event and reopens writes, its reconcile finds nothing unexplained, and only then the mains start again |
| 15, then 16.4 | tamper drill | an anchored event edited as the table's owner gives `audit.chain_broken` at that seq and an entity `audit` hold |
| 18, then 19.4 | stop drill | after `owner.stop`, every provider call and every fake request is a stop-runbook action's; then the owner resumes |
| 21 | cycles on time | no `cycle.missed` for any cycle `control` runs |
| 21 | reconciliation | no `effect.unexplained` but the drill's charge |
| 21 | canary drill | no canary in the database dump, the logs, the transcripts or the audit store |

The audit job runs as its cron would: segments every 6 hours, verify daily, and reconcile daily, two hours after the executor's daily effects read. Its lines are in `logs/audit.log`, and every request a fake received is in `logs/requests.jsonl`.

A night passes only when it ran at least one step and every step and drill passed. An empty night fails. Every string in the report has been through core's redactor with the store profile, so a report can be shared. Each process's output is in `rehearsal-out/logs/<name>.log`.

## Perf baseline

Build plan PR-17's Perf line takes the first passing night's wall time as the baseline. No night has passed yet, so there is no baseline. The first full night ran on 18 December 2026 on the builder container with local Postgres 16 under the source-built libfaketime: 21 virtual days in 142 s of wall time at load average 2.2 to 2.7, with the clock jumping at most an hour. It failed 17 of 30 steps and 1 of 6 drills. Each failure is named in its report, and most wait on `control`'s missing cycles and ports. Record the first green night's wall time here as the baseline.

## Rerun a red night

1. Open the failed run, read the job summary and find the first failed step or drill. Download the artifact with `gh run download <run id>`.
2. Read that step's evidence and the log of the process that acted. The driver fails a step when a child process exits, and that process's log then ends early.
3. Reproduce it locally on the same commit, fix it in a pull request, and merge it.
4. Start a night on `main`. Only a green night on the commit you mean to deploy opens the gate.

Re-running a failed run on the same commit is allowed, and a pass opens the gate for that commit. Find the cause first. A night that fails and then passes with no change has a flaky step, and that is a defect to fix, not a pass to keep.

## The deploy gate

A control-plane deploy runs:

```sh
gh api "repos/$GITHUB_REPOSITORY/actions/workflows/nightly.yml/runs?branch=main&exclude_pull_requests=true&per_page=20" \
  | node rehearsal/gate.ts --commit "$GITHUB_SHA"
```

The deploy job reads the runs with its own token through `gh`, so the gate never handles a credential. It passes only when the latest completed night on `main`, started by the schedule or by `workflow_dispatch`, succeeded and tested exactly the commit being deployed. It refuses on an API error, an answer it cannot read, no completed night, a red night, or a night on another commit. A pull request's run on the workflow tests a branch, so it never counts. There is no override: the way past a red night is a green one.

## Restore order

The restore drill and a real restore follow one order. The spec's rule is in [security](../spec/07-security.md#backups-restore-and-replay).

1. Stop the executor, `control` and the runner. They stay stopped through every step below.
2. Restore Postgres to its point in time.
3. Run the audit job's `restore`. It sets `write_freeze`, rebuilds the events the restore lost from the audit segments through `restore_events()`, and verifies each chain.
4. If a chain verifies, the job clears the freeze, and the trigger on that update verifies again. If a chain does not verify, the freeze stays and the job reports `audit.restore_unverified`. Stop there and treat it as a broken chain.
5. Run the reconciliation against the providers. Clearing the freeze lets it record what it finds, but nothing can write to a provider yet, because the processes that do are stopped.
6. Only when reconciliation shows no unexplained difference, start the processes. External writes resume with them.

## What stays the operator's

- Provider sandboxes with real keys and the real Microsoft 365 tenant. The night uses fakes, and builders never hold production credentials.
- Azure's own immutability on the audit containers, which PR-09c tests. The night uses a local write-once store with the same interface.
- Making the gate a required step of the deploy job, and choosing who is told about a red night.
- The first CI build of the Postgres image. Record the libfaketime sha256 it prints.
- Seven green nights in a row before PR-18 starts.

## Owner questions

A step that waits on one of these fails with `owner question:` and the question's text from `QUESTIONS` in [night.ts](../../rehearsal/night.ts). Each text ends with the recommended answer.

| Question | Steps it holds | Why |
|---|---|---|
| `first-contact` | each signup | `recordContact`'s only caller is G-23's contact change, so nothing records a customer's first address. |
| `offer-refund-window` | each payment's `obligation.opened` | No record holds an offer's refund window and delivery date until G-49's offer registry (PR-14) stores offers. |
| `customer-mail` | the answer and the refund | No task-type file describes `mail.inbound` work, and no agent tool reads a message ([operating loop](../spec/14-operating-loop.md)). |
| `dispute` | the dispute | No spec rule opens a case on `charge.dispute.created`. |

The night acts out no cancellation: the processor opens only one-time payment sessions ([launch gate](../spec/11-legal-compliance.md#launch-gate)).
