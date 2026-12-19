# Nightly rehearsal runbook

How to run the [nightly rehearsal](../spec/14-operating-loop.md#nightly-rehearsal), read its report, rerun a red night, and what its deploy gate means. Build plan [PR-17](../spec/13-build-plan.md#pr-17-nightly-rehearsal) owns it. The code is in [`rehearsal/`](../../rehearsal/README.md) and the workflow is [`.github/workflows/nightly.yml`](../../.github/workflows/nightly.yml).

A night starts the executor, `control` and the runner as child processes on one Postgres and one offset clock. Each is a thin wrapper in `rehearsal/mains/` that builds the fakes and calls the production start (`startExecutor`, `startControl`, `startRunner`). The night walks a synthetic venture's life, four synthetic customers and six drills over 21 virtual days, and writes `report.json` and `report.md`. Its clock starts at 00:30 in the entity's zone on the first Saturday after the day it runs whose night puts the next month's first business day, when `close.monthly` runs, on day 2 to 8. So each weekly cycle falls on the same virtual days of every night: the Sunday brain.reverify on days 1.15, 8.15 and 15.15, which expires day 2.5's claim on day 8.15, and the Monday research review on days 2.35, 9.35 and 16.35. The month's close runs on day 2 to 6, before the day-10 restore drill stops the mains, and the night can start up to 35 days after the day it runs.

- Every provider is a fake (`rehearsal/fetch.ts`). The night's executor sends only `control`'s own origin to the network; every other request goes to a fake.
- Every agent session is a script (`rehearsal/agents/`), run through the runner's fake CLI, so the night uses no model and no plan usage.
- No step holds a secret: the keys and the vault are made at run time.
- The clock jumps at most an hour at a time, and only when nothing is in flight: `control`'s `settled()` has answered, and Postgres runs no statement and holds no transaction. A run that waits only on a sleep on the clock, while Postgres is idle, does not hold the clock back, but the jump goes no further than the earliest such sleep.
- The clock also lands on each planned time of every cycle `control` runs whose spec cadence is not in minutes.

## In CI

The workflow has three jobs. Actions minutes cost the owner, so none runs on a pull request.

| Job | Runs on | Does |
|---|---|---|
| `rehearsal` | the daily schedule at 03:17 UTC only | builds the Postgres image in `rehearsal/postgres/` and prints its libfaketime's sha256, runs the night, uploads `rehearsal-out/` even when the night fails, and copies `report.md` into the job summary |
| `notify` | the daily schedule only, after `rehearsal`, whatever its result | opens or comments on the open issue labeled `rehearsal-red` when the night did not pass, and closes it when the night passed. `rehearsal/notify.ts` decides |
| `suites` | the weekly schedule, Sunday at 04:41 UTC, and `workflow_dispatch` | runs each mutation suite that `ci.yml` skips, one per matrix entry, against `ci.yml`'s Postgres service |

A night's run is titled "Nightly rehearsal" and a suites run "Mutation suites". The deploy gate counts only the night's title. To run a red night again on the same commit, rerun its workflow run from the Actions tab or with `gh run rerun <run id>`. A rerun keeps the schedule's event and title. `gh workflow run nightly.yml --ref main` starts the suites, not a night. A newer run waits for the running one, and the workflow never cancels a night part way. The owner may change either schedule.

The workflow's token can read the repository and its Actions runs. Only the `notify` job may also write issues, and the workflow holds no secret. A red night is one whose `rehearsal` job did not succeed: it failed, timed out or was cancelled. It opens one issue labeled `rehearsal-red`, or comments on the oldest open one, so a run of red nights keeps one thread. The first green night closes every open one with a link to its run. The issue's body names the result and the run, then quotes the night's `report.md` cut to its heading, its commit and the rows that did not pass, after core's store redactor. When the night left no report, the body says so and points at the run. The whole report stays in the run's `rehearsal-out` artifact.

## Locally

You need Postgres 16's binaries in `/usr/lib/postgresql/16/bin` (or set `REHEARSAL_PG_BIN`), a `postgres` system user, root (the drills run server commands through `runuser -u postgres --`), Node 22.23.5 and `pnpm install --frozen-lockfile`.

1. Build libfaketime 0.9.10 from source without its sleep wrappers (`-UFAKE_SLEEP`), as [the rehearsal's README](../../rehearsal/README.md#libfaketime-must-be-built-without-its-sleep-wrappers) says. Never use the packaged library from Ubuntu or Debian: it stops `lock_timeout` and `statement_timeout` from firing. The night preloads it into Postgres with `LD_PRELOAD`, `FAKETIME_TIMESTAMP_FILE`, `FAKETIME_NO_CACHE=1` and `DONT_FAKE_MONOTONIC=1`.
2. Pick a cluster port `P`. The night uses three ports: `P` for Postgres, `P+1` for the executor's internal port and `P+2` for `control`'s. Check that all three are free in `/proc/net/tcp`, where a port shows in hex: 31784 to 31786 show as `:7C28`, `:7C29` and `:7C2A`. The executor's public host and the brain worker take ports the system picks.
3. To run the memory review on a real brain worker, as the workflow does, build its venv with Python 3.13:

   ```sh
   python3.13 -m venv /tmp/night-venv
   /tmp/night-venv/bin/pip install --require-hashes -r packages/brain/requirements.txt
   ```

   Without `BRAIN_PYTHON` the brain cycles do not run, and the memory steps fail.
4. Make the night's folder, with a Postgres data folder that `postgres` owns:

   ```sh
   mkdir -p /tmp/night/pg && chown postgres /tmp/night/pg
   ```

5. Run the night from the repository root:

   ```sh
   REHEARSAL_PG_EXEC="runuser -u postgres --" REHEARSAL_PG_DIR=/tmp/night/pg REHEARSAL_PG_PORT=31784 \
   REHEARSAL_FAKETIME=/path/to/libfaketime.so.1 OFFICE_CLOCK_FILE=/tmp/night/offset REHEARSAL_OUT=$PWD/rehearsal-out \
   COMMIT=$(git rev-parse HEAD) BRAIN_PYTHON=/tmp/night-venv/bin/python PYTHONDONTWRITEBYTECODE=1 \
   pnpm --filter @theoffice/rehearsal rehearse
   ```

   The night writes its keys, vault, audit store, transcripts, runner files and brain repository to `/tmp/night/work/`, beside the offset file, and never into `REHEARSAL_OUT`. The report goes to `REHEARSAL_OUT`, and each process's output to `REHEARSAL_OUT/logs/<name>.log`. It exits 0 for a green night and 1 otherwise. SIGTERM stops the mains and the cluster. A night took about 250 s of wall time on the builder container.
6. Check that `/tmp/night/pg/postmaster.pid` is gone, then delete `/tmp/night` before the next night. Delete the venv when you are done.

To use the CI image instead of local binaries, build it with `docker build -t office-rehearsal-pg rehearsal/postgres`, start it idle as the workflow does, and set `REHEARSAL_PG_EXEC="docker exec -u postgres office-rehearsal-pg"` and `REHEARSAL_FAKETIME=/usr/local/lib/faketime/libfaketime.so.1`.

To run the restore drill alone on a fresh cluster:

```sh
node rehearsal/drills/restore.ts --port 54744 --dir /tmp/pg-restore --faketime /path/to/libfaketime.so.1
```

It prints the drill's verdict, the events the recovery lost and rebuilt, and its timings. A restore runs under the same offset file, because `restore_events()` refuses an event stamped later than `clock_timestamp()`. Delete the folder before you run it again.

Run the unit tests with `pnpm --filter @theoffice/rehearsal test`. `node rehearsal/plants.ts` plants 63 defects and fails unless the tests catch each one.

## What the night changes from production

The night compresses 21 days into about four minutes. These settings differ from production:

| Setting | Night | Production | Why |
|---|---|---|---|
| `runners.dispatch` cadence, in `rehearsal/mains/control.ts` | every 60 minutes, deadline 90 minutes | every minute, deadline 5 minutes, runs coalesce | The driver jumps up to an hour. At spec cadence the night would take about 30,000 driver stops. |
| `audit.segment` cadence, in `rehearsal/mains/control.ts` | every 360 minutes, deadline 390 minutes, the audit job's six-hour cron in `run.ts` | every 15 minutes, deadline 15 minutes | At spec cadence the night would take about 2,000 driver stops. |
| Dispute window, in `rehearsal/policy.json` | `holdbacks.dispute_days` 7 | the launch policy's | A venture can then reach `financially_closed` inside one night. `node rehearsal/policy.ts --write` regenerates the file from the launch policy. |
| The fake Stripe's manifest, in `rehearsal/mains/executor.ts` | a 7-day dispute window | the processor manifest's | G-14's start check refuses a connector whose dispute window is longer than the policy's holdback, so the fake Stripe matches the night's policy and the check still runs. |
| Model registry, `NIGHT_REGISTRY` in `run.ts` | fake bindings carrying the data classes `public`, `business_internal`, `customer_personal` and `payment_reference` | the deploy-time registry | A binding carries every class but secrets, owner private data and transcripts, since the Controller's P0 task on an unexplained effect reads a payment reference. |
| Plan usage, in `rehearsal/agents/scripts.ts` | each scripted session reports a seven-day week that resets on Tuesday at 00:00 UTC | the account's own report | The runner reads the reset from the session's first report, and a known week puts the Monday research review late in it, where spec 14 puts P3 work. |
| Evaluations, in `rehearsal/agents/evaluations.ts` | passing replay, shadow and canary records for each scripted task type | each task type's evaluation set | The runner starts a run only under a passing evaluation (G-36). An unscripted task type gets no record, so the runner still refuses it. |

Each deadline override is 30 minutes longer than its interval, so a run that a jump lands on late still completes before it misses. `control`'s start line names both cadence overrides. The production entry sets no override.

## Read a report

`report.md` opens with the verdict, the commit and the wall time. Then come two tables: steps and drills.

- **Steps.** One row per step of the script, with its verdict, the virtual time it ran at, its wall time and its evidence. Evidence is ids, not prose: event chain and seq, receipt and capability ids, `cycle_run` ids, fake request-log lines and audit verdicts. A failed step lists its failures first.
- **Drills.** One row each for the write-once, restore, unexplained-effect, tamper, stop and canary drills. A drill with more than 12 pieces of evidence lists the first 12 and points to `report.json` for the rest.

Every string in the report has been through core's redactor with the store profile, so a report can be shared. The request log, `logs/requests.jsonl`, drops the value of every field named for a secret, token, password, credential or key, and the store redactor runs over the rest.

### Verdicts

| Verdict | Means |
|---|---|
| `pass` | The step found the record its evidence column names. For most steps that is an event on the event log. For an act at a fake, it is the fake's own record. For day 21's reconciliation, it is the audit job's `audit.reconciled` output line, which the driver keeps in `logs/audit.log`, because no event records a reconciliation. A step that cites no evidence fails. |
| `fail` | The record is missing, or the act threw. The failure names what the record lacks: a cycle or port `control` reports it does not run, an owner question with its text, or "a defect" when `control` lacks none of them. |
| `seeded` | No process in the spec produces the state this step needs yet, so the night wrote it itself. The row names the owner question it waits for, as `seeded until owner question <key>: <question>`. |

A seeded row is never a pass. A night passes only when it ran at least one step and every step and drill passed, so a night with one seeded row fails. An empty night fails too.

Two rules shape the evidence:

- A step's bound on the event log is the whole second. `append_event` stamps an event to the whole second, so an event recorded in the second a step began still counts.
- A step that cannot act without an earlier failed step quotes that step's failure, so the first failure in a chain is the one to fix.

Apart from those records at the fakes and the audit job's line, each step's evidence is a query on the event log, never a main's log or answer. A failed step says how many times the mains' logs name its reference, and that this count is not evidence.

### Steps

Night 5 ran on commit `8bc7830` on 18 December 2026, from virtual 2026-12-18T07:30Z. Of its 51 steps, 28 passed, 6 were seeded and 17 failed. Nights 3 and 4 on the same commit had the same verdicts. The Night 5 column keeps those verdicts. The other columns follow the steps as they are now, changed after night 5: the rows for days 2.5, 9.5, 18 and 21 + 3 h cite the evidence their columns name, and a step that cites nothing fails. A customer's act is checked one day and ten hours later, after the daily cycles' deadlines.

| Day | Step | What it proves | Night 5 | Evidence | Question |
|---|---|---|---|---|---|
| 0.25 | research memo | the Research lead imports the team's memo | pass | `idea.filed` | |
| 0.5 | competing recommendation | the independent reviewer challenges the pitch before the funding decision (G-28) | pass | `pitch.filed`, `pitch.challenged` | |
| 0.75 | funding | the CEO funds the challenged pitch, and the venture enters Incubate | pass | `funding.decided`, `venture.transitioned` | |
| 1 | canaries planted | a token, card, email and phone reach the fake Graph's inbox and a fake Stripe customer | pass | the fakes' request log | |
| 1 | launch gate | compliance's launch gate runs in the rehearsal environment | pass | `case.decided` | |
| 1.5 | the GM's Incubate run | the night writes the GM's task and run as admin | seeded | | `deploy-path/release-tasks` |
| 1.5 | launch plan | the GM submits the provisioning plan built from the pitch's bill of materials, in a session on `control`'s `/tool` | pass | `provisioning.planned`, for the repo, runner, app, Stripe and SendGrid against the pitch's 1000 cents | |
| 1.5 | container apps connector | the night inserts the venture's live `azure-containerapps` connector as admin | seeded | | `deploy-path/connector-rows` |
| 1.5 | GitLab project, runner and app | the executor main's `venture` command makes them at the fakes | seeded | | `deploy-path/gitlab-project` |
| 1.5 | CI template | the night calls the executor's `/deploy/install` | seeded | | `deploy-path/install-ci` |
| 1.5 | developer change | a developer's commit runs its CI green on the venture's own runner | pass | the fake GitLab's pipeline | |
| 1.5 | preview | the night calls the executor's `/deploy/preview` for the green commit | seeded | | `deploy-path/preview` |
| 1.5 | release roles and runs | the night writes the venture's QA and developer roles, and a task and run for QA, the developer and the GM, as admin | seeded | | `deploy-path/release-tasks` |
| 1.5 | release acts | QA passes the preview with `decide`, the developer requests `deploy.release` with `request_action`, and the GM approves it with `decide`, each in a session on `/tool` | pass | a `preview_check` row, `release.checked`, `approval.decided` | |
| 1.54 | dispatch and deploy | `control`'s minute tick dispatches the approved release, and the executor deploys it | pass | the business's events in the order `ci.read`, `release.previewed`, `release.checked`, `action.requested`, `approval.decided`, `capability.issued`, `release.deployed`, `action.executed`; one claimed capability; the app's live revision `<app>--<12 hex>`; a passed `preview_check` row; `control`'s log line for the dispatch | |
| 2 | launch | the GM launches the venture | fail: refused `no_paid_order`, since nothing writes a charge at the pilot's own Stripe connector before launch | `venture.transitioned` | `deploy-path/connector-rows`, then the launch-test record ([unkeyed](#questions-the-night-does-not-key)) |
| 2.25 | synthetic checks | the hourly synthetic checks run on the released site | fail: quotes the day 2 failure, since the checks read only operating ventures | `synthetic.checked` | as day 2 |
| 2.5 | memory claim | a claim is proposed through the brain's claim publisher and verified | pass | `claim.proposed`, and the claim's verify `claim.transitioned` | |
| 3 | four signups, recorded | each customer's first address is recorded | fail, 4 rows | `task.created` naming the address | `first-contact` |
| 4 | three payments | cus-a, cus-b and cus-c each pay 2900 cents through the hosted checkout | pass, 3 rows | the charge at the fake Stripe | |
| 4 | weekly ranking | the research team's weekly ranking lands through the runner | pass | `cycle.completed` | |
| 4 and 9 | four payments, recorded | each stored sale opens its refund holdback | fail, 4 rows: each sale is stored as a processor event, and none is posted | `obligation.opened` naming `<connector>/<event>/holdback` | `offer-refund-window` |
| 5 | a question | cus-b's mail reaches the fake Graph | pass | the mail and its notification | |
| 5 | the question, recorded | the inbound mail opens its `mail.inbound` task | pass | `task.created` naming the message | |
| 5 | the answer, recorded | the reply is sent | fail | `provider.called` with `draft.send` | `customer-mail` |
| 6 | a refund request | cus-b's mail reaches the fake Graph | pass | the mail and its notification | |
| 6 | the refund request, recorded | the inbound mail opens its task | pass | `task.created` naming the message | |
| 6 | the refund, recorded | the refund is sent | fail | `provider.called` with `refund` | `customer-mail` |
| 7 | a dispute | cus-c disputes the charge at the fake Stripe | pass | the dispute at the fake Stripe | |
| 7 | the dispute, recorded | a case opens on the dispute | fail | `case.opened` naming the charge | `dispute` |
| 9 | a payment | cus-d pays 2900 cents | pass | the charge at the fake Stripe | |
| 9.5 | memory review | the claim expires, and the weekly re-verification and the nightly bundle run | pass | the claim's expire `claim.transitioned` since day 2.5, the `brain.reverify` `cycle.completed` at or after it, and day 9's `brain.bundle` `cycle.completed` | |
| 10.25 | dashboard charge | a charge is made at the fake Stripe with no action behind it, for the unexplained-effect drill | pass | the charge at the fake Stripe | |
| 10.5 | operational miss | the GM files cus-b's undelivered order as an S1 | pass | `ticket.transitioned` | |
| 12 | turnaround | `control`'s daily evaluation moves the venture to watch (G-42), and its director authorizes recovery | pass | two `venture.transitioned` | |
| 13 | wind-down | the CEO requests `venture.wind_down` after its independent challenge | fail: the CEO holds no task in the venture's business | `venture.transitioned` | `wind-down-task` |
| 14 | commercial close | the venture closes commercially | fail: quotes the day 13 failure | `venture.transitioned` | `wind-down-task`, then the close records ([unkeyed](#questions-the-night-does-not-key)) |
| 15 | tamper act | an anchored event is edited as the table's owner | pass | the event's chain and seq | |
| 17 | monthly close | the Controller's close package lands, and `closeArchive` archives the closed month | fail: the package landed and no period is closed | the archive | `month-close` |
| 17.1 | tamper recovery | once the tamper drill restored the edited payload, the owner releases the entity's audit hold through authority's `releaseHold`, the console's release route's function, and only after an `audit.verified` of the chain recorded after the restore | not in night 5 | the segment the payload came back from, the `audit.verified` and the `hold.released` | |
| 18 | owner stop | the owner stops the entity | pass | the stop's hold and its `owner.stop` | |
| 20.5 | office replay | the office map and the task table agree, and the lag is measured | pass | 57 tasks replayed in 67 ms | |
| 21 | cycles on time | every cycle `control` ran completed by its deadline | fail: `mail.subscriptions` missed 71 (37 under the audit hold, 34 under the owner stop), `self_hosted.version_check` missed 1 under the owner stop | `cycle.completed`, `cycle.missed` | `stop-cycles` |
| 21 + 3 h | reconciliation | the day's reconciliation ran, and no `effect.unexplained` but the dashboard charge | pass | the day's `audit.reconciled` line in `logs/audit.log`, and the drill's `effect.unexplained` | |

### Drills

Of night 5's six drills, five passed and the canary drill failed.

| Drill | Acts, then judged | What it proves | Night 5 | Evidence | Question |
|---|---|---|---|---|---|
| write-once | day 0.5 | the audit store refuses an overwrite and an early delete | pass | the store's write-once record | |
| restore | day 10 | the mains stop, Postgres recovers to a point in time, the audit job rebuilds every anchored lost event and reopens writes, its reconcile finds nothing unexplained, and only then the mains start again | pass | the recovery target, and each rebuilt event's chain, seq and hash | |
| unexplained effect | day 10.25, then 11.4 | the dashboard charge is recorded as `effect.unexplained` within a day | pass | the charge and its `effect.unexplained` | |
| tamper | day 15, then 16.4 | the edited event gives `audit.chain_broken` at its seq, and the watchdog places the entity's `audit` hold. Once judged, the night puts the event's payload back from its copy in the audit store's segment, as the table's owner, and day 17.1 releases the hold | pass | the `audit.chain_broken`, the hold, and the segment the payload came back from | |
| stop | day 18, then 19.4 | after `owner.stop`, every provider call and every fake request is a stop-runbook action's; then the owner resumes | pass | the stop and `owner.resume` | |
| canary | day 21 + 1 h | no canary in the database dump, the logs, the transcripts or the audit store, but the email canary where G-25 allows a customer's address: `mail_message.from_address` and `customer_contact.address` | fail: the email canary is in `mail_message.from_address`, which G-25 now allows | the source, line, table and column of each hit | |

The restore runs before the dashboard charge is made. A reconciliation after a restore that finds an unexplained effect keeps the mains stopped, which is the rule, and would stop the night.

The watchdog also opens the Controller's `controller.unexplained_effect` task on the dashboard charge. No row judges that task, and in night 5 it was still open when the night ended.

The audit job runs as its cron would: segments every 6 hours, verify daily, and reconcile daily, two hours after the executor's daily effects read. Its lines are in `logs/audit.log`, and every request a fake received is in `logs/requests.jsonl`.

## Perf baseline

Build plan PR-17's Perf line takes the first passing night's wall time as the baseline. No night has passed yet, so there is no baseline. Nights 3 to 5 on commit `8bc7830` ran on the builder container with local Postgres 16 under the source-built libfaketime: 21 virtual days in 251 to 259 s of wall time each, at a load average under 1.6. Night 5's report gives 249.9 s. Record the first green night's wall time here as the baseline.

## Rerun a red night

1. Open the failed run, read the job summary and find the first failed step or drill. Download the artifact with `gh run download <run id>`.
2. Read that step's evidence and the log of the process that acted. The driver fails a step when a child process exits, and that process's log then ends early.
3. Reproduce it locally on the same commit, fix it in a pull request, and merge it.
4. Start a night on `main`. Only a green night on the commit you mean to deploy opens the gate.

Re-running a failed run on the same commit is allowed, and a pass opens the gate for that commit. Find the cause first. A night that fails and then passes with no change has a flaky step, and that is a defect to fix, not a pass to keep.

A failure that names an owner question does not go away with a rerun. It waits for the owner's answer, and for the pull request that builds it.

## The deploy gate

A control-plane deploy is [`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml), started by hand from the Actions tab or with `gh workflow run deploy.yml --ref main`. Its job waits on the `production` environment's required reviewers, which the owner sets in the repository's environment settings. Its first command is the gate:

```sh
gh api "repos/$GITHUB_REPOSITORY/actions/workflows/nightly.yml/runs?branch=main&exclude_pull_requests=true&per_page=20" \
  | node rehearsal/gate.ts --commit "$GITHUB_SHA"
```

The deploy job reads the runs with its own token through `gh`, so the gate never handles a credential. It passes only when the latest completed night on `main`, started by the daily schedule, succeeded and tested exactly the commit being deployed. It refuses on an API error, an answer it cannot read, no completed night, a red night, or a night on another commit. A pull request's run on the workflow tests a branch, so it never counts. There is no override: the way past a red night is a green one. The owner may change this rule.

After the gate, the job stops as `not configured` while the repository variable `AZURE_CLIENT_ID` is empty. The workflow holds no secret: its only write is the `id-token` that OpenID Connect needs, and it will sign in to Azure only through the federated credential the owner creates, with the variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID`. The deploy steps after that are a stub that fails, so no run deploys anything until the PR-18 runbook fills them. `rehearsal/gate.test.ts` checks that the gate is the first command, the permissions, the stop and the stub, and that no `secrets.` appears. Those checks read lines, so load a changed workflow with a YAML parser too: an invalid workflow file runs none of its jobs.

## The pilot gate

PR-18's first live pilot starts only when `tools/pilot-gate.ts` passes:

```sh
gh api "repos/$GITHUB_REPOSITORY/actions/workflows/nightly.yml/runs?branch=main&event=schedule&exclude_pull_requests=true&per_page=50" \
  | node tools/pilot-gate.ts --decisions record.json --owner-key owner.pem
```

It passes only when all of these hold:

- The latest seven completed scheduled nights on `main`, by run id, each succeeded on its first attempt. A night that a rerun turned green does not count, and fewer than seven nights refuse. A night on the fake CLI counts: every night runs on it, so the seven are seven such nights.
- Every owner decision O-1 to O-22 reads exactly `decided` in [the charter's table](../spec/01-charter.md#owner-decisions). `decided in part` refuses.
- `record.json`, the latest `owner_decision_record` document for the pilot's entity, verifies under `owner.pem`, the owner's public key that control reads from `OWNER_PUBLIC_KEY`, holds all 22 decisions, and none is due for review on the day the gate runs. When the owner signed it with a passkey, add `--passkeys passkeys.json --entity <entity id>`, where `passkeys.json` is the entity's `owner_passkey` documents in order, as a JSON array of strings.

It prints every reason it refuses and exits 1, or prints `pass`. It reads the runs through `gh` with the caller's own token, so it never handles a credential. `node tools/pilot-gate.ts --self-test` plants a defect in each check and fails unless each is refused. CI runs it in the G-26 job.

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
- Done: the gate is the first command of the deploy job, [above](#the-deploy-gate). Still the owner's: the `production` environment's required reviewers, the federated credential and the `AZURE_*` variables.
- The first CI build of the Postgres image. Record the libfaketime sha256 it prints.
- Seven green nights in a row before PR-18 starts. [The pilot gate](#the-pilot-gate) checks them.

## Owner questions

A step that waits on one of these fails, or is seeded, with the question's text from `QUESTIONS` in [night.ts](../../rehearsal/night.ts). Each text ends with a recommended answer. A recommendation is not a rule: the spec states it only once the owner answers, in the pull request that builds it. `rehearsal/questions.test.ts` fails when this table's keys, questions or recommended answers differ from `QUESTIONS`.

| Key | Question | Bounded by | Recommended answer | Steps that wait |
|---|---|---|---|---|
| `first-contact` | Which route or agent tool records a customer's first contact? | [spec 07's `customer_contact` row](../spec/07-security.md#who-writes-each-table), where the first address is confirmed; G-23 in [gates](../spec/15-gates.md#authority-and-security) | the venture's signup form posts to a control route on the executor's public host, which records the address confirmed through recordContact. | day 3's four signups, recorded |
| `offer-refund-window` | Where does a sale's refund window come from until the offer registry (G-49, PR-14) stores offers? | [spec 14's reconcile cycle](../spec/14-operating-loop.md#cycles); [spec 05's holdbacks](../spec/05-treasury.md#receipts-and-holdbacks); G-49 in [gates](../spec/15-gates.md#compliance); G-14 in [gates](../spec/15-gates.md#money) | PR-14's offer registry stores each offer's refund window and delivery date under its G-49 digest, the checkout names the offer, and the reconcile reads the window from it; until then the night holds this step open. | the four payments, recorded, from days 4 and 9 |
| `customer-mail` | Who answers a customer's mail and files the refund it asks for? | [spec 14's task types](../spec/14-operating-loop.md#task-types), where `mail.inbound` is a task outside the registry; [spec 04's data-flow table](../spec/04-authority.md#data-flow-table) | add a mail.inbound task-type file for the venture's GM with a read_message tool over the stored message and request_action for refund and draft.send, so the owner accepts only what the GM requests. | day 5's answer and day 6's refund, recorded |
| `wind-down-task` | From which task does the CEO request a venture's wind-down? | [spec 04's data-flow table](../spec/04-authority.md#data-flow-table), where a request carries its business and task; [spec 10's intervention and shutdown](../spec/10-research-and-ventures.md#intervention-and-shutdown); [roles/ceo](../../roles/ceo/SKILL.md) | authority takes venture.wind_down from the CEO's weekly ceo.capital_review task for any venture of its entity, since the capital review makes the allocation decisions (spec 14's cycle table) and already grants submit; the independent challenge still comes first. | day 13's wind-down, and day 14's close, which quotes it |
| `stop-cycles` | Is a cycle run that a hold refuses a missed run? | [spec 03's holds](../spec/03-domain-model.md#holds), where the owner stop freezes everything and an audit hold freezes external writes; [spec 14's cycles](../spec/14-operating-loop.md#cycles), where a run past its deadline is missed and the processor backfill alone says what a refused run does | a cycle whose provider call a hold refuses, the owner stop and an audit hold alike, ends with that refusal in its output, as the backfill does, and runs again after the release; the watchdog does not count it missed. | day 21's cycles row, for the runs under the owner stop and under the tamper drill's audit hold |
| `month-close` | What closes a month? | [spec 07's `closed_period` row](../spec/07-security.md#who-writes-each-table); [spec 05's ledger](../spec/05-treasury.md#ledger), where closing a month records `period.closed`; [spec 14's cycles](../spec/14-operating-loop.md#cycles) | when control accepts a controller.monthly_close run, after the reviewer, it closes the month the task's input names through ledger's closePeriod, in the acceptance's transaction, and never a month the report names that the input does not. | day 17's monthly close |
| `dispute` | What does a customer's dispute record? | [spec 08's launch connectors](../spec/08-connectors.md#launch-connectors), for Stripe's webhooks; [spec 11](../spec/11-legal-compliance.md), which names no dispute trigger for a case; [spec 05's holdbacks](../spec/05-treasury.md#receipts-and-holdbacks) | the Stripe connector stores charge.dispute.created as a processor event, and the reconcile opens a case for the Controller with the dispute holdback spec 05 names. | day 7's dispute, recorded |
| `deploy-path/venture-apps` | Which apps are a venture's? | [spec 16's releases](../spec/16-objectives-and-delivery.md#releases): the revision's name, and a pass on another app's preview does not count | the launch plan's apply tags each app `office-business=<id>`, and the deployer refuses an app tagged for another business as `not_venture_app`. | no row: the deployer acts on any app in `VENTURE_APPS`'s resource group |
| `deploy-path/preview` | Who asks for a preview? | [spec 16's releases](../spec/16-objectives-and-delivery.md#releases): only a green commit gets a preview, and a preview takes no capability | the developer's run asks with `submit`, record kind `release.preview`, and spec 16 says so. | day 1.5's preview, seeded |
| `deploy-path/install-ci` | When does installCi run? | [spec 18's internal GitLab](../spec/18-venture-infrastructure.md#the-internal-gitlab) | the launch plan's GitLab project step runs it, with control's open license exceptions, which control sends because the executor cannot read the license_exception case events. | day 1.5's CI template, seeded |
| `deploy-path/connector-rows` | Who creates a venture's connector rows? | [spec 03's connector lifecycle](../spec/03-domain-model.md#connector-lifecycle); [spec 18's runners](../spec/18-venture-infrastructure.md#runners), where hosting and runners come by change plan | spec 03 says the apply of a hosting or runner step writes the connector `approved`, the first successful call makes it `tested`, and a company-internal provider with no owner bootstrap goes `live`. | day 1.5's connector, seeded; day 2's launch and day 2.25's synthetic checks |
| `deploy-path/gitlab-project` | How is a venture's GitLab project created? | [spec 18's three ways to get something](../spec/18-venture-infrastructure.md#three-ways-to-get-something), a typed action for anything else with no kind named | name the action kind `gitlab.create_project`, approved by the GM within the venture, or make the project, runner and app change-plan steps of the launch plan. | day 1.5's GitLab project, runner and app, seeded |
| `deploy-path/release-tasks` | Which task types carry the release acts and the GM's launch plan? | [roles/qa](../../roles/qa/SKILL.md), [roles/developer](../../roles/developer/SKILL.md) and [roles/gm](../../roles/gm/SKILL.md); [spec 16's releases](../spec/16-objectives-and-delivery.md#releases), where the GM approves | register gm.launch_plan (submit), opened when the venture enters Incubate, and qa.release_check (decide), developer.release (request_action) and gm.release_approval (decide), opened when a preview is recorded, when QA passes it, and when the request waits on the GM, each with its evaluation set. | day 1.5's Incubate run and release runs, seeded |

### Questions the night does not key

These wait on the owner too, but no row names them by a key in `QUESTIONS`:

- **The close records.** The spec names no record for a venture's launch tests, campaigns, wind-down notice receipts or unrelated paying customers, so `closeSources` answers null for each, which refuses as `record_missing` ([G-43](../spec/15-gates.md#ventures-and-research)). The day 2 launch would fail on the launch-test record after `no_paid_order`, and the day 14 close on the other three after the wind-down. `rehearsal/venture.ts` names them in `LAUNCH_RECORD` and `OWNER_RECORDS`.
- **The footer and the sender.** Where each business's postal address for the mail footer comes from, and which address is its SendGrid sender. Until the owner answers, the executor's mail adapters have no footer or sender on file and refuse every customer send.
- **The library request.** Which action kind and approver a library request uses: `POST /library/request`, and `installCi`'s license exceptions.
- **Connector trust and the per-account directory** are not built yet. They are a follow-up, and wait on no owner answer.
