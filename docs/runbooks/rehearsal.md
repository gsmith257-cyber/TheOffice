# Nightly rehearsal runbook

How to run the [nightly rehearsal](../spec/14-operating-loop.md#nightly-rehearsal), read its report, rerun a red night, and what its deploy gate means. Build plan [PR-17](../spec/13-build-plan.md#pr-17-nightly-rehearsal) owns it. The code is in [`rehearsal/`](../../rehearsal/README.md) and the workflow is [`.github/workflows/nightly.yml`](../../.github/workflows/nightly.yml).

A night starts the executor, `control` and the runner as child processes on one Postgres and one offset clock. It walks the synthetic venture's script and the drills in virtual time, jumping the clock only when nothing is in flight, and writes `rehearsal-out/report.json` and `report.md`. Every provider is a fake (`rehearsal/fetch.ts`), and no step holds a secret.

The driver exits 2 until the three mains and the night's script table are in the tree. They arrive when the lanes of PR-17 are combined.

## In CI

The workflow has two jobs.

| Job | Runs on | Does |
|---|---|---|
| `rehearsal` | the schedule at 03:17 UTC, `workflow_dispatch`, and pull requests that change `rehearsal/` or the workflow | builds the Postgres image in `rehearsal/postgres/` and prints its libfaketime's sha256, runs the night, uploads `rehearsal-out/` even when the night fails, and copies `report.md` into the job summary |
| `suites` | the schedule and `workflow_dispatch` only | runs each mutation suite that `ci.yml` skips, one per matrix entry, against `ci.yml`'s Postgres service |

To start a night by hand, open the workflow in the repository's Actions tab, choose Run workflow, and pick `main`. With the GitHub CLI, run `gh workflow run nightly.yml --ref main`. A newer run waits for the running one, and the workflow never cancels a night part way.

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

   Make `/tmp/night/pg` first, owned by `postgres`. To use the CI image instead, build it with `docker build -t office-rehearsal-pg rehearsal/postgres`, start it idle as the workflow does, and set `REHEARSAL_PG_EXEC="docker exec -u postgres office-rehearsal-pg"` and `REHEARSAL_FAKETIME=/usr/local/lib/faketime/libfaketime.so.1`.
5. Run the unit tests with `pnpm --filter @theoffice/rehearsal test`, and check that they catch planted defects with `node rehearsal/plants.ts`.

## Read a report

`report.md` opens with the verdict, the commit and the wall time. Then come two tables.

- **Steps.** One row per step of the script, with its verdict, the virtual time it ran at, its wall time and its evidence. Evidence is ids, not prose: event chain and seq, receipt and capability ids, `cycle_run` ids, fake request-log lines and audit verdicts. A failed step lists its failures first.
- **Drills.** One row each for the stop, restore, tamper, unexplained-effect, write-once and canary drills. A drill with more than 12 pieces of evidence lists the first 12 and points to `report.json` for the rest.

A night passes only when it ran at least one step and every step and drill passed. An empty night fails. Every string in the report has been through core's redactor with the store profile, so a report can be shared. Each process's output is in `rehearsal-out/logs/<name>.log`.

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
