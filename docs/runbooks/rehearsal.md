# Nightly rehearsal runbook

How to run the [nightly rehearsal](../spec/14-operating-loop.md#nightly-rehearsal), read its report, rerun a red night, and what its deploy gate means. The code is in [`rehearsal/`](../../rehearsal/README.md) and the workflow is [`.github/workflows/nightly.yml`](../../.github/workflows/nightly.yml).

A night starts the executor, `control`, the sandbox host, the runner and the console as child processes on one Postgres and one offset clock. Each is a thin wrapper in `rehearsal/mains/` that builds the fakes and calls the production start (`startExecutor`, `startControl`, `sandboxHost`, `startRunner`, `startConsole`). The night walks a synthetic venture's life, four synthetic customers and six drills over 21 virtual days, and writes `report.json` and `report.md`. Its clock starts at 00:30 in the entity's zone on the first Saturday after the day it runs whose night puts the next month's first business day, when `close.monthly` runs, on day 2 to 8. So each weekly cycle falls on the same virtual days of every night: the Sunday brain.reverify on days 1.15, 8.15 and 15.15, which expires day 2.5's claim on day 8.15, and the Monday research review on days 2.35, 9.35 and 16.35. The month's close runs on day 2 to 6, before the day-10 restore drill stops the mains, and the night can start up to 35 days after the day it runs.

- Every provider is a fake (`rehearsal/fetch.ts`). The night's executor sends only `control`'s own origin to the network; every other request goes to a fake.
- Every agent session is a script (`rehearsal/agents/`), run through the runner's fake CLI, so the night uses no model and no plan usage.
- No step holds a secret: the keys and the vault are made at run time.
- The clock jumps at most an hour at a time, and only when nothing is in flight: `control`'s `settled()` has answered, the runner main's `settled` has fired the ticks due, run one more round, and answered once no round is still running its sessions, so a task `control` opened at the instant of the runner's last round runs before a step reads the log (row 2.08), and Postgres runs no statement and holds no transaction. A run that waits only on a sleep on the clock, while Postgres is idle, does not hold the clock back, but the jump goes no further than the earliest such sleep.
- The clock also lands on each planned time of every cycle `control` runs whose spec cadence is not in minutes.

## In CI

The workflow has four jobs. A night takes too long to run on every pull request, so none of them does.

| Job | Runs on | Does |
|---|---|---|
| `rehearsal` | the daily schedule at 03:17 UTC only | builds the Postgres image in `rehearsal/postgres/` and prints its libfaketime's sha256, runs the night, uploads `rehearsal-out/` even when the night fails, and copies `report.md` into the job summary |
| `notify` | the daily schedule only, after `rehearsal`, whatever its result | opens or comments on the open issue labeled `rehearsal-red` when the night did not pass, and closes it when the night passed. `rehearsal/notify.ts` decides |
| `due` | the weekly schedule, Sunday at 04:41 UTC, and `workflow_dispatch` | says whether the suites run. A weekly run skips them when they already passed on this commit |
| `suites` | after `due`, when it says so | runs each mutation suite that `ci.yml` skips, one per matrix entry, against `ci.yml`'s Postgres service |

A night's run is titled "Nightly rehearsal" and a suites run "Mutation suites". The deploy gate counts only the night's title. To run a red night again on the same commit, rerun its workflow run from the Actions tab or with `gh run rerun <run id>`. A rerun keeps the schedule's event and title. `gh workflow run nightly.yml --ref main` starts the suites, not a night. A newer run waits for the running one, and the workflow never cancels a night part way. The owner may change either schedule.

The workflow's token can read the repository and its Actions runs. Only the `notify` job may also write issues, and the workflow holds no secret. A red night is one whose `rehearsal` job did not succeed: it failed, timed out or was cancelled. It opens one issue labeled `rehearsal-red`, or comments on the oldest open one, so a run of red nights keeps one thread. The first green night closes every open one with a link to its run. The issue's body names the result and the run, then quotes the night's `report.md` cut to its heading, its commit and the rows that did not pass, after core's store redactor. When the night left no report, the body says so and points at the run. The whole report stays in the run's `rehearsal-out` artifact.

## Locally

You need Postgres 16's binaries in `/usr/lib/postgresql/16/bin` (or set `REHEARSAL_PG_BIN`), a `postgres` system user, root (the drills run server commands through `runuser -u postgres --`), Node 22.23.5 and `pnpm install --frozen-lockfile`.

1. Build libfaketime 0.9.10 from source with [`signal-safe.patch`](../../rehearsal/postgres/signal-safe.patch) and without its sleep wrappers (`-UFAKE_SLEEP`), as [the rehearsal's README](../../rehearsal/README.md#libfaketime-must-be-built-without-its-sleep-wrappers) says. Never use the packaged library from Ubuntu or Debian: it stops `lock_timeout` and `statement_timeout` from firing, and without the patch a timeout can crash a Postgres backend and end the night. The night preloads it into Postgres with `LD_PRELOAD`, `FAKETIME_TIMESTAMP_FILE`, `FAKETIME_NO_CACHE=1` and `DONT_FAKE_MONOTONIC=1`.
2. Pick a cluster port `P`. The night uses three ports: `P` for Postgres, `P+1` for the executor's internal port and `P+2` for `control`'s. Check that all three are free in `/proc/net/tcp`, where a port shows in hex: 31784 to 31786 show as `:7C28`, `:7C29` and `:7C2A`. The executor's public host and the brain worker take ports the system picks.
3. To run the memory review on a real brain worker, as the workflow does, build its venv with Python 3.13:

   ```sh
   python3.13 -m venv /tmp/night-venv
   /tmp/night-venv/bin/pip install --require-hashes --no-deps -r packages/brain/requirements.txt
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

   The night writes its keys, vault, audit store, transcripts, runner files and brain repository to `/tmp/night/work/`, beside the offset file, and never into `REHEARSAL_OUT`. The report goes to `REHEARSAL_OUT`, and each process's output to `REHEARSAL_OUT/logs/<name>.log`. It exits 0 for a green night and 1 otherwise. SIGTERM stops the mains and the cluster. A night takes about 12 minutes on four processors.
6. Check that `/tmp/night/pg/postmaster.pid` is gone, then delete `/tmp/night` before the next night. Delete the venv when you are done.

To use the CI image instead of local binaries, build it with `docker build -t office-rehearsal-pg rehearsal/postgres`, start it idle as the workflow does, and set `REHEARSAL_PG_EXEC="docker exec -u postgres office-rehearsal-pg"` and `REHEARSAL_FAKETIME=/usr/local/lib/faketime/libfaketime.so.1`.

To run the restore drill alone on a fresh cluster:

```sh
node rehearsal/drills/restore.ts --port 54744 --dir /tmp/pg-restore --faketime /path/to/libfaketime.so.1
```

It prints the drill's verdict, the events the recovery lost and rebuilt, and its timings. A restore runs under the same offset file, because `restore_events()` refuses an event stamped later than `clock_timestamp()`. Delete the folder before you run it again.

Run the unit tests with `pnpm --filter @theoffice/rehearsal test`. `node rehearsal/plants.ts` plants one defect at a time and fails unless the tests catch each one.

## What the night changes from production

The night compresses 21 days into about 13 minutes. These settings differ from production:

| Setting | Night | Production | Why |
|---|---|---|---|
| `runners.dispatch` cadence, in `rehearsal/mains/control.ts` | every 60 minutes, deadline 90 minutes | every minute, deadline 5 minutes, runs coalesce | The driver jumps up to an hour. At spec cadence the night would take about 30,000 driver stops. |
| `audit.segment` cadence, in `rehearsal/mains/control.ts` | every 360 minutes, deadline 390 minutes, the audit job's six-hour cron in `run.ts` | every 15 minutes, deadline 15 minutes | At spec cadence the night would take about 2,000 driver stops. |
| Dispute window, in `rehearsal/policy.json` | `holdbacks.dispute_days` 7 | the launch policy's | A venture can then reach `financially_closed` inside one night. `node rehearsal/policy.ts --write` regenerates the file from the launch policy. |
| The fake Stripe's manifest, in `rehearsal/mains/executor.ts` | a 7-day dispute window | the processor manifest's | G-14's start check refuses a connector whose dispute window is longer than the policy's holdback, so the fake Stripe matches the night's policy and the check still runs. |
| A venture's Stripe account, in `rehearsal/mains/executor.ts` | the pilot's `stripe` connector has an account of its own at the fake Stripe, with its own restricted key and webhook secret, which the night writes into the vault file as the operator would | the same: [spec 18](../spec/18-venture-infrastructure.md#the-standard-stack) gives each venture its own Stripe account under the company's Stripe login, which the operator activates | The processor's code reads one account per connector: the executor stores each delivery under its connector's business, and the backfill and the effects read the whole account. One account behind two connectors would post each venture's sales to both. Only the fake stands in for Stripe here. |
| The SendGrid manifest, in `rehearsal/mains/executor.ts` | `development`, its owner-recoverable check dated | `production`, checked by the owner | The executor refuses a production manifest in a development process, and one whose account the owner has not verified. A development manifest sends each message in SendGrid's sandbox mode, which the fake validates and does not deliver, as SendGrid does. |
| Model registry, `NIGHT_REGISTRY` in `run.ts` | fake bindings carrying the data classes `public`, `business_internal`, `customer_personal` and `payment_reference` | the deploy-time registry | A binding carries every class but secrets, owner private data and transcripts, since the Controller's P0 task on an unexplained effect reads a payment reference. |
| Plan usage, in `rehearsal/agents/scripts.ts` | each scripted session reports a seven-day week that resets on Tuesday at 00:00 UTC | the account's own report | The runner reads the reset from the session's first report, and a known week puts the Monday research review late in it, where spec 14 puts P3 work. |
| The runner's third-party copies, in `rehearsal/mains/runner.ts` | a fake copy of each pin of `roles/third-party.json` at `<thirdPartyRoot>/<name>/<commit>/<path>`, a folder with a README that says it is the night's fake, made at the runner's start | the image build's `node packages/runner/third-party.ts --install`, which fetches each pin at its commit with git and checks it | The install needs the network, which the night lacks, and the night's CLI is a fake that never loads a plugin. |
| The sandbox host, in `rehearsal/mains/sandbox.ts` | a process of its own on the real clock, which starts afresh inside that process after each session, runs the fake CLI, and clones from and pushes to the fake GitLab's git address, which the executor's main serves | the runner's image in its own Container Apps app, which Azure starts again after each session, and the internal GitLab over HTTPS | The night has no container platform and no GitLab. The sandbox's network rules are checked in `packages/executor/infra/template.unit.test.ts` and by the operator. |
| The roles' acts, in `rehearsal/seat.ts` | an act whose content depends on what the night did, such as a hire, an approval or a change plan, is made from a seat: a run the runner's own ledger starts on the role's own task, at `control`'s `/tool` with that run's key, under the type's granted tools. An inbox seat ends with the inbox report, and `control` judges it as any other run | the runner's session, whose agent decides each call | The night's CLI is a fake with scripts fixed before the night starts. A seat reaches only what a session of that type can, so an act no agent could make fails the night. |
| Evaluations, in `rehearsal/agents/evaluations.ts` | passing replay, shadow and canary records for each scripted task type | each task type's evaluation set | The runner starts a run only under a passing evaluation (G-36). An unscripted task type gets no record, so the runner still refuses it. |
| The owner's sign-in, in `rehearsal/mains/console.ts` | a fake Entra tenant, the console package's `fakeEntra`, that signs in one owner object id. `startConsole`'s `entraAuthority` option points the console at it. The night follows the tenant's redirect to `https://console.rehearsal.example.com/auth/callback` by calling the console's own port with that path and query, as the ingress would | the owner's Microsoft Entra tenant at `login.microsoftonline.com`, which `packages/console/main.ts` names | The night has no tenant and no network. The owner still signs in, and acts with each page's own form and its CSRF token: a result accepted, an owner exception cleared, a login confirmed, a request approved. Control's `acceptByPerson` records the console session on `task.judged`. |
| The console's port, in `rehearsal/run.ts` | `PORT` 0 | the console's configured port | The night's slot has three ports, which the executor, control and the runner take. The console and the fake Entra tenant read the night's clock, as every other process does, so a session's sign-in time is virtual. |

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

A customer's act is checked one day and ten hours later, after the daily cycles' deadlines. The project is checked two hours after its approval: `control` sends the request at its next minute tick, within the hour in the night, and the executor first starts the GitLab VM, within the two 15-minute start bounds in `packages/executor/infra/power.ts`. The app step's change plan is acted on once the project is checked, granted an hour later once `control`'s minute has reserved its spend, and its apply is checked two hours after that: `control`'s apply tick and its connectors pass each run every minute, and the fake deployment ends after three minutes. The launch gate judges the site QA passed, so it waits for the preview's release check, and the venture's first sale waits for the gate. The developer's change follows the app, so the preview finds it. The preview and the release acts are each checked when the spec's P1 deadline for the last task they wait on has passed. The night opens the company as an operator opens a real one: its setup runs the functions of [`packages/control/loop/setup.ts`](../../packages/control/loop/setup.ts), and the owner's key signs the policy, the charter's decisions and the company roles' delegations. It then writes one operating venture by hand, the business the customers buy from, with live Stripe, Microsoft 365 and SendGrid connectors, its SendGrid key in the vault, its sender in `mail_identity` and the entity's postal address, so its new messages have the sender and footer the `mail_footer` view gives.

| Day | Step | What it proves | Evidence | Question |
|---|---|---|---|---|
| 0.2 | logins confirmed | the owner signs in at the console and confirms on its Accounts page that each login the company holds can be recovered: Azure, Stripe, SendGrid, Microsoft 365, Mercury and GitLab | `account.confirmed` for each provider | |
| 0.25 | research memo | `control` imported the team's memo at its start as the Research lead, from the memo folder the night gives it in place of `research/`, and the owner's $400 deposit settles at the fake bank | `idea.filed` | |
| 0.3 | research team | the CEO gives research a share of the plan's week, and the Research lead hires a quant and a simulation analyst inside it | `worker.hired` for each | |
| 0.45 | bank feed | the 08:00 `bank.feed` run reads the deposit from the fake Mercury. No record names it, so it goes to suspense, `control` opens the Controller's `controller.suspense` task, and the Controller's session clears it to 3000. It is the night's only source of cash | `statement.imported`, `suspense.opened`, `suspense.cleared`, `deposit.cleared` | |
| 0.5 | model record | the CEO lets the idea past the fundable figure, the Research lead moves it to Model, and the quant's `research.model_record` session files its model record | `model_record.filed` | |
| 0.55 | simulation report | the simulation analyst's session submits the base run and its rerun, the runner runs both with the committed program, and the analyst's report passes the decision rule | `simulation.reported` naming `passes` | |
| 0.58 | market test approved | the Research lead registers the test of the idea's model record: the memo's $280 test at a fourteenth of its price, with the same error rates. Nobody has bought anything yet, so `control` asks the owner on the Weekly batch, and the owner approves it | `owner.exception_cleared` with the owner's `approved` | |
| 0.6 | competing recommendation | the Research lead files the pitch, the independent reviewer challenges it before the funding decision (G-28), and the CEO's `ceo.capital_review` session ranks it in the capital memo it files | `pitch.filed`, `pitch.challenged` | |
| 0.75 | funding | the CEO funds the challenged pitch on the capital memo, and the venture enters Incubate | `funding.decided`, `venture.transitioned` | |
| 1 | canaries planted | a token, card, email and phone reach the fake Graph's inbox and a fake Stripe customer | the fakes' request log | |
| 1 | terms filed | `control` opened the GM's `gm.inbox` for its venture with no offer, and the GM's session files the terms it sells on: the digital offer sold once, with a 14-day refund window and the venture's AI disclosure in its messages | the `gm.inbox` `task.created`, `offer.filed` naming its launch case | |
| 1.5 | launch plan | `control`'s tick opens `gm.launch_plan` for the incubating venture's GM, and the GM submits the provisioning plan built from the pitch's bill of materials, in a session the runner started on it | `provisioning.planned`, for the repo, runner, app, DNS zone, sending domain, support mailbox, Stripe and SendGrid against the pitch's 2500 cents | |
| 1.5 | release hires and delegations | the CEO gives the venture a share of the plan's week, the GM hires its QA and its developer inside it, and the owner delegates the GM's `infra`, `data` and `scope` approvals | `worker.hired` for each | |
| 1.5 | Azure account | the Platform lead's company plan `prv_company_azure` asks the owner for the company's Azure account as an owner exception at provider `azure`, and the owner opens it and presses Done on the console's Weekly batch | `provisioning.planned`, `owner.exception_cleared` | |
| 1.58 | Azure account verified | control's minute pass asks the executor's `/verify/account`, which reads `GET /subscriptions` on the fake Azure under the managed identity, its `provider.called` row (tool `azure`, `account.read`) committed first, and control completes the step and enters `azure` in the vendor registry in the step's transaction | `provisioning.step_done` naming step `azure_account` and provider `azure`, `vendor.recorded` for `azure` naming `verified` | |
| 1.5 | stack templates | `control` filed the stack's four [shipped templates](../spec/18-venture-infrastructure.md#the-shipped-templates) in the company library at its start, in the Platform lead's name, and the Controller approves each. The night's settings for them are `HOSTING` in `rehearsal/agents/launch.ts` | `library.submitted`, `library.approved` for each | |
| 1.5 | project request | the Platform lead requests the venture's `gitlab.create_project` from its `platform.inbox` task, whose view names the plan's repository step as due, and the GM approves it | `action.requested`, `approval.decided` | |
| 1.5 | site starter approved | the Platform lead submits the company's first `code` item, the site starter, after searching the library for one, at the commit its project in the `library` group holds. The independent reviewer approves it under an owner-signed `infra` delegation, and the approval files its `library.publish` | `library.approved` for the item, and `action.requested` and `approval.decided` for the publish | |
| 1.58 | GitLab project, runner and CI template | `control`'s minute tick sends the approved request, and the executor starts the deallocated GitLab VM and makes the project, its runner and its `.gitlab-ci.yml` on main | `action.executed` for the request, and the project, runner and template at the fake GitLab | |
| 1.58 | site starter published | `control`'s minute tick sends the `library.publish` to the executor's `/library/publish`, which makes the tag `v1.0.0` at the approved commit and protects it | `action.executed` for the request, and the tag at the fake GitLab, at that commit, with Allowed to create set to No one | |
| 1.58 | runner, app and DNS zone steps' change plans | `control` finished the repository step by itself. Each step's role reads the `hosting` view for its template, resource id and prices. The Platform lead starts the launch plan's runner step, and the GM its app and DNS zone steps, each with a change plan on its shipped template, whose variables `control` fills in, naming the venture's tranche ceiling (G-12). The Controller and the independent reviewer approve each, and the routed spend approver approves its spend, each in a session of its own | `change.approved` for each | |
| 1.63 | the three plans granted | `control`'s minute reserved each plan's spend on the bank feed it keeps fresh by itself, and the GM delegates each plan to the venture's developer, which `control` refuses for a plan not yet reserved | `change.delegated` for each | |
| 1.71 | runner job, app and their connectors | `control`'s minute tick applies the delegated plans through the executor's `/infra/apply`, whose deployments make the runner job and the app at the fake Azure. The next minute's connectors pass makes both steps done, which writes the venture's `gitlab-runner` connector `live` and its `azure-containerapps` connector `approved` | `change.applied` and `provisioning.step_done` for each step; `connector.transitioned` citing each; the job at the fake, on the CI image and its pull identity; the app at the fake, tagged for its business and serving `<app>--base` | |
| 1.71 | domain step's change plan | the DNS zone's step is done, so the GM starts the launch plan's `domain` step with a change plan on the shipped domain template, at the step's yearly term and its renew default, on the same path | `change.applied` and `provisioning.step_done` for the DNS zone; `change.approved` for the domain | |
| 1.71 | support mailbox | the GM reports the launch plan's `mailbox` configure step, which writes the venture's `m365-mail` connector `approved`. The operator makes the shared mailbox and its own Entra app in the tenant and writes the three vault entries of [m365-bootstrap step 1](m365-bootstrap.md), which `mains/executor.ts` acts out with its `mailboxApp` call at the fake tenant. The operator then opens the owner exception the step opened for those three secrets on the console's Weekly batch and presses Done, which records the bootstrap. `control` asks the executor's `/vault/absent` for the three names first | `provisioning.step_done` for the mailbox step; `connector.transitioned` citing it; `owner.exception_opened` naming the connector and its secrets; `owner.exception_cleared` naming that exception | |
| 1.71 | developer change | a developer's commit runs its CI green on the venture's own runner | the fake GitLab's pipeline | |
| 1.75 | the domain's plan granted | `control`'s minute reserved the domain's year, and the GM delegates its plan to the venture's developer | `change.delegated` | |
| 1.83 | sending domain | `control`'s minute tick applied the domain plan through the executor's `/infra/apply`, whose deployment registers the domain at the fake Azure, which has its DNS zone, and the connectors pass made the `domain` step done | `change.applied`; `provisioning.step_done` for the domain step; the domain at the fake, tagged for its business, with auto-renew and privacy | |
| 1.83 | SendGrid sender | the GM reports the launch plan's `sendgrid` step, which needs the domain step, with a sender on the venture's domain, and its completion writes the `sendgrid` connector `approved` and the venture's `mail_identity` | `provisioning.step_done` for the SendGrid step; `connector.transitioned` citing it; the sender in `mail_identity`; the connector's API key, which the operator puts in the vault under its scope and `mains/executor.ts`'s `sendgridAccount` acts out with the night's one fake SendGrid account's key | |
| 2.5 | memory claim | a claim is proposed through the brain's claim publisher and verified | `claim.proposed`, and the claim's verify `claim.transitioned` | |
| 2.79 | preview | the executor reads the merged commit's CI on its dispatch minute, its green `ci_result` opens `developer.release`, and the developer's session asks for the preview | `ci.read` of the commit, the `developer.release` task, `release.previewed` | |
| 3 | four signups, recorded | each customer's first address is recorded | `task.created` naming the address | `first-contact` |
| 3.79 | launch gate | the GM's terms wait in Compliance's inbox, and Compliance's session runs the launch gate on them and on the site whose release check QA passed. The pass registers the offer the checkout sells | `case.decided`, `offer.registered` | |
| 4 | three payments | cus-a, cus-b and cus-c each post the operating venture's checkout form with their address to `/checkout/<business>` and pay 2900 cents at the hosted checkout `control`'s gated checkout opened. The offer is the one the night's setup ran the launch gate on: the digital offer sold once at 2900 cents with a 14-day refund window. The checkout names the customer `control` recorded for the address, so the sale names its customer | the charge at the fake Stripe | |
| 4 | weekly ranking | the research team's weekly ranking lands through the runner | `cycle.completed` | |
| 4 and 9 | four payments, recorded | each stored sale opens its refund holdback | `obligation.opened` naming `<connector>/<event>/holdback` | `offer-refund-window` |
| 4.25 | Stripe step and connector | the GM reports the launch plan's `stripe` configure step, which writes the venture's `stripe` connector `approved` and, in the same transaction, opens an owner exception that asks the operator for the connector's two secrets by their Key Vault names. The operator makes the connector's restricted key and its webhook endpoint at `/stripe/<connector>`, and puts both secrets in the vault under the connector's scope, which `mains/executor.ts` acts out as an account of the venture's own at the fake Stripe. The operator then opens that owner exception on the console's Weekly batch and presses Done. `control` first asks the executor's `/vault/absent` for both names, so the clear would refuse `vault_missing` if the fake had not written them | `provisioning.step_done` for the Stripe step; `connector.transitioned` citing it; `owner.exception_opened` naming the connector and both secret names; `owner.exception_cleared` naming that exception | |
| 4.25 | paid order | a test-mode customer signs up at the venture's form, then posts its checkout form to the executor's public host at `/checkout/<business>`. `control` runs the gate's `openCheckout` on the offer the day-3.79 gate registered, the digital offer sold once, and asks the executor's internal `/checkout` to open the session on the venture's own `stripe` connector, and the host sends the customer to Stripe's page ([spec 08](../spec/08-connectors.md#launch-connectors)). The sale names that offer and the customer. Stripe's signed webhook reaches the executor's `/stripe/<connector>`, which serves an incubating venture's connector, and the executor stores the sale | `contact.recorded`; the sale's `processor_event` at the venture's connector | |
| 4.29 | refund mail | the test customer who paid writes to the venture's support mailbox asking for a refund, and Graph notifies the executor's subscription on the mailbox, which `control` keeps for the venture's `m365-mail` connector while it incubates | the message at the fake Graph, with one notification or more | |
| 4.38 | the GM's answer accepted | `control` opened `mail.inbound` for the GM, whose session replied on the message's thread and requested the refund of the sale `read_message` lists. The owner signs in at the console and accepts the run its Results page shows, and each request's routed approver decides it | `task.judged` with the owner's console session, `approval.decided` | |
| 4.42 | refund and support evidence | `control`'s minute dispatch refunds the sale on the venture's own `stripe` connector, before `reconcile.daily` posts the sale | the refund's `action.executed`, which the refund area reads; the `charge.refunded` the venture's connector stored from the fake Stripe's webhook for that refund, as Stripe sends one; the accepted `task.judged`, which the support area reads | |
| 4.46 | second order | the refunded test customer posts the venture's checkout form again at `/checkout/<business>` and buys its digital offer a second time at the hosted checkout `control`'s gated checkout opened, so a sale with no refund is due for delivery | the second charge's `charge.succeeded`, naming the same customer and the order `control` minted | |
| 4.50 | delivery requested | `control`'s minute tick opened `venture.fulfill_order` for the GM on each sale as the executor recorded it, before the reconcile posts it: the second sale's, and the first sale's when it was paid, before its refund. The GM's session requests one transactional `mail.send` to the sale's customer by id, naming the order, and the routed approver decides each | the second sale's task, created before the sale's `journal.posted`, its `mail.send` request, `approval.decided`. The check orders the task's `task.created` before the sale's `journal.posted` by `at`, then by id: `event.at` holds whole seconds, and control's ULIDs carry its milliseconds | |
| 4.54 | delivery sent | `control`'s minute dispatch sends the delivery through the venture's `sendgrid` connector, which the executor serves while the venture incubates, and which `control`'s request check takes as the venture's sender. The operator put the connector's API key in the vault at day 1.83 | the delivery's `action.executed`, which the fulfillment area reads | |
| 5 | a question | cus-b's mail reaches the fake Graph | the mail and its notification | |
| 5 | the question, recorded | the inbound mail opens its `mail.inbound` task | `task.created` naming the message | |
| 5.04 | the sale's ledger record | `reconcile.daily`, at 00:00 in the entity's zone, posts the day-4.25 sale | the sale's `journal.posted`, which a launch test's checkout area reads | |
| 5.08 | launch tests: fulfillment | `control` opens `gm.launch_tests` on the delivery, and the GM's session records the fulfillment area against the first sale, the checkout on file | `launch.tested` for fulfillment | |
| 5.17 | support mailbox live | the venture's `m365-mail` connector went `tested` on its first landed call, the GM's reply at day 4.38, and the connectors pass moved it on to `live` in the same transaction, since the operator's clear at day 1.71 recorded its bootstrap | `connector.transitioned` to `tested`; `connector.transitioned` to `live` whose evidence is the day-1.71 `owner.exception_cleared`; the connector `live` | |
| 5.21 | launch | the GM proposes the launch and the CEO, who directs the venture, verifies it, four hours after the posting, once the fulfillment area is on file and every connector a launch plan step made is `live`. A refusal `connector_not_live` names each such connector with its provider and state | `venture.transitioned` | |
| 5.25 | synthetic checks | the hourly synthetic checks run on the venture's site | `synthetic.checked` | |
| 5.5 | customer mail | the GM's `mail.inbound` run, scripted, reads the message with `read_message`, requests the reply's `mail.send` to its lead, and reports `mail.handled` with the request id; the owner accepts the run at the console, and the approver the authority routed the request to decides it under the owner's delegation of its permission | `task.judged` naming each answered task and the owner's console session, `approval.decided` naming each request | |
| 5 | the answer, recorded | `control`'s minute dispatch sends the approved reply through the executor's core | `provider.called` with `draft.send` | |
| 5.79 | release acts | `control` opens `qa.release_check`, `developer.release` and `gm.release_approval` in turn; QA passes the preview revision with `decide`, the developer requests `deploy.release` with `request_action`, and the GM approves it with `decide`, each in a session the runner started, with QA's and the developer's sandbox tokens minted by the executor | the release tasks and their runs, the `deploy.release` request, `release.checked`, `approval.decided` | |
| 5.83 | dispatch and deploy | `control`'s minute tick dispatches the approved release, and the executor deploys it | the business's events in the order `ci.read`, `release.previewed`, `release.checked`, `action.requested`, `approval.decided`, `capability.issued`, `release.deployed`, `action.executed`; one claimed capability; the app's live revision `<app>--<12 hex>`; a passed `preview_check` row; `control`'s log line for the dispatch | |
| 6 | a refund request | cus-b's mail reaches the fake Graph | the mail and its notification | |
| 6 | the refund request, recorded | the inbound mail opens its task | `task.created` naming the message | |
| 6.04 | launch tests: checkout | `control`'s minute tick opens `gm.launch_tests` for the incubating venture's GM once its sale is posted, and the GM's session, which the runner started on it, records the checkout test's sale with `launch.tests`, which `control` checks on the log | the `gm.launch_tests` task and its run; `launch.tested` for the checkout, naming the sale's `journal.posted` | |
| 6.04 | launch tests: refund and support | the same session names the newest refund and support candidates its `launch_tests` view lists with the checkout. Fulfillment comes from the day-5.08 session on the delivery | `launch.tested` for the refund and for the support | |
| 6.2 | purchase asked for | on the Accounts page the owner records the advertising service `example-ads` and its prepaid budget, $20 once. The pilot is open, so its GM's inbox asks for its market test's advertising. The GM requests a `purchase` there with `request_action`, naming the test, the tranche, the test's loss cap and the advert to place, and the role above the GM approves it | `vendor.recorded` with the price, `approval.decided` for the request | |
| 6.28 | purchase made | no connector buys from a vendor, so `control`'s minute dispatch asked the owner on the Weekly batch. The owner buys it, which puts the card's charge at the fake Mercury, and answers Bought on the item | the open item that names the request, then `action.transitioned` with the trigger `owner_did` | |
| 6.41 | purchase settled | the 08:00 `bank.feed` run reads the charge and matches it to the purchase, so it settles the reservation and nothing goes to suspense | `reservation.settled` for the purchase's reservation, keyed by the charge | |
| 6.41 | market test runs | the GM reads the test in its venture view: the window began at that purchase, with $20 spent and no order, since the pilot's one sale came before it. The window ends after the night does, so `control` refuses the independent reviewer's early `experiment.grade` with `window_open` | the window, the spend and the orders as the view gives them, and the refusal | |
| 6.5 | customer mail | as day 5.5, and the run also requests a `refund` of the original charge `read_message` lists, since the message asks for one | as day 5.5 | |
| 6 | the refund, recorded | `control`'s minute dispatch sends the approved refund through the executor's core, from the sale's refund holdback | `provider.called` with `refund` | |
| 7 | a dispute | cus-c disputes the charge at the fake Stripe | the dispute at the fake Stripe | |
| 7 | the dispute, recorded | a case opens on the dispute | `case.opened` naming the charge | `dispute` |
| 8 | a contact change asked | cus-a writes from a new address, the email canary, naming the order of its day-4 sale and asking to move its refunds and receipts there | the mail and its notification | |
| 8.5 | contact change handed to Compliance | the GM's `mail.inbound` run, scripted, requests no reply and no refund and reports `mail.handled` naming `contact_change` with the order; the owner accepts it at the console, and `control`'s onAccept opens Compliance's `compliance.contact_change` task with the customer whose sale names that order and the message's lead | `task.judged` naming the GM's task and the owner's console session, `task.created` naming Compliance's | |
| 8.75 | contact change requested | Compliance's run, scripted, reads the lead with `read_message` and requests `customer.change_contact` naming the customer and the lead; the stored action holds no address | `action.requested` naming the request | |
| 9 | a payment | cus-d pays 2900 cents through the same gated checkout at `/checkout/<business>`, which names the customer | the charge at the fake Stripe | |
| 9.5 | memory review | the claim expires, and the weekly re-verification and the nightly bundle run | the claim's expire `claim.transitioned` since day 2.5, the `brain.reverify` `cycle.completed` at or after it, and day 9's `brain.bundle` `cycle.completed` | |
| 10.25 | dashboard charge | a charge is made at the fake Stripe with no action behind it, for the unexplained-effect drill | the charge at the fake Stripe | |
| 10.5 | operational miss | the GM files cus-b's undelivered order as an S1 | `ticket.transitioned` | |
| 10.63 | operational fix: project request | the operating venture has no GitLab project, so the runner's first try of the S1's `developer.fix_s1_ticket` meets the executor's `no_project`, and `control` records it once as the Platform lead's `sandbox` alert. The Platform lead then requests the venture's `gitlab.create_project` from its inbox, and the GM the authority routes it to approves it under the owner's `infra` delegation | the open `watchdog.alert` keyed `sandbox/no_project/<business>`, `action.requested`, `approval.decided` | |
| 10.71 | operational fix: project made | `control`'s minute tick sends the request, and the executor starts the GitLab VM, makes the project at the fake GitLab and confirms the effect | `action.executed` naming the request with trigger `effect_confirmed`, the project at the fake GitLab | |
| 10.71 | operational fix: a QA and a runner | the CEO gives the venture a share of the plan's week and the GM hires a QA inside it, and its `gitlab-runner` connector goes live, which its launch plan's runner step would have made: this venture had no launch plan | `worker.hired`, the connector's provider | |
| 10.75 | operational fix: alert cleared | the watchdog clears the `sandbox` alert, since a confirmed `gitlab.create_project` made the venture's project, and `control` asks the executor for its sandbox tokens again | the `watchdog.alert` with the same key, state `cleared` | |
| 11 | operational fix: the S1's fix | `control` opens the S1's `qa.triage_ticket`, and its session, scripted, triages the ticket. The runner then runs the P0 task's `developer.fix_s1_ticket` session, scripted, in the venture's sandbox; it claims the ticket, commits a fix with a regression test in its clone, pushes it with a merge request, names that merge request and reports `ticket.fix`, and `control` accepts it, since the ticket is in review. The step fails unless the fake GitLab holds the merge request with the test in it. The ticket stays `in_review`, since no release ships it in the night, so the watchdog's `tickets` alert still fires at its due time (G-54) | `ticket.transitioned` to `triaged`, `in_progress` and `in_review`, the task's runs, its `ticket.fix` report, `task.judged` via `check`, `task.done` | |
| 11.5 | operational fix: reviewed and merged | `control` opens `qa.review_fix` once the fix's session has ended. The QA's session, scripted, fetches the merge request in its sandbox, sees the regression test fail without the fix and pass with it, and signs its approval of the commit it read. The executor's dispatch starts the merge request's CI on the venture's runner, and merges that commit once CI is green. The step fails unless the fake GitLab's `main` is at the reviewed commit and its reviewer is no fixer of the ticket | `fix.reviewed` and `fix.merged`, each with the ticket and the commit | |
| 11.58 | operational fix: its image | the executor's next dispatch reads the merged commit's green CI, builds its container image in the venture's own repository at the fake Container Registry, and reads the finished build. The step fails unless `image_build` holds it as built, by digest, under `ventures/` | `image_build.ended` naming the commit, state `built` | |
| 12 | turnaround | `control`'s daily evaluation moves the venture to watch (G-42), and its director authorizes recovery | two `venture.transitioned` | |
| 13 | wind-down | the GM requests `venture.wind_down`, the independent reviewer challenges it on evidence it reports first, and the CEO's approval moves the venture | `venture.transitioned` | `wind-down-task` |
| 13.5 | wind-down notice | the move to winding_down opened the GM's `gm.wind_down_notice` task, whose run, scripted, requests one `mail.send` to each customer its input lists, transactional on the customer's order, and reports `wind_down.notified`; the approver the authority routed each notice to decides it, and `control`'s minute dispatch sends it through the executor's SendGrid connector | `approval.decided` naming each notice | |
| 13.75 | contact change approved | the venture's GM approves the contact change as an in-pattern data decision, which records the new address pending and changes no contact on file. It comes after day 13.5, since a pending contact refuses every new message to the customer and the wind-down notices go to each confirmed customer. The approval opens Compliance's `compliance.contact_confirmation` task in its own transaction | `approval.decided` naming the request | |
| 14 | commercial close | the GM proposes the close and the CEO verifies it | `venture.transitioned` | |
| 14.25 | contact change confirmation decided | Compliance's `compliance.contact_confirmation` run, scripted, requests a `mail.send` with no body to the customer, which binds the old address's row and the pending contact's confirmation body and holds no address; its routed approver decides it. It comes after the day-14 close, which counts an approved message with no sale as a live campaign | `task.created` naming the task, `approval.decided` naming the request | |
| 14.5 | contact change confirmed | `control`'s minute dispatch sent the confirmation to the old address through the executor's SendGrid connector, and the customer posts the link from the fake SendGrid's message to the executor's public host, which forwards it to `control` and confirms the new address | `action.executed` naming the request | |
| 15 | tamper act | an anchored event is edited as the table's owner | the event's chain and seq | |
| 17 | monthly close | the Controller's close package lands, and `closeArchive` archives the closed month | the archive | |
| 17.1 | tamper recovery | once the tamper drill restored the edited payload, the owner releases the entity's audit hold on the console's Audit page, and only after an `audit.verified` of the chain recorded after the restore | the segment the payload came back from, the `audit.verified` and the `hold.released` | |
| 18 | owner stop | the owner stops the entity on the console's Cash page, and the stop asks for the two steps only the owner can take: freeze the card the company bought with on day 6, which they answer, and cut off the executor's access | the stop's hold, its `owner.stop` and both owner exceptions | |
| 20.5 | office replay | the office map and the task table agree, and the lag is measured | 57 tasks replayed in 67 ms | |
| 21 | cycles on time | every cycle `control` ran completed by its deadline | `cycle.completed`, `cycle.missed` | |
| 21 + 3 h | reconciliation | the day's reconciliation ran, and no `effect.unexplained` but the dashboard charge | the day's `audit.reconciled` line in `logs/audit.log`, and the drill's `effect.unexplained` | |

### Drills

| Drill | Acts, then judged | What it proves | Evidence | Question |
|---|---|---|---|---|
| write-once | day 0.5 | the audit store refuses an overwrite and an early delete | the store's write-once record | |
| restore | day 10 | the mains stop, Postgres recovers to a point in time, the audit job rebuilds every anchored lost event and reopens writes, its reconcile finds nothing unexplained, and only then the mains start again | the recovery target, and each rebuilt event's chain, seq and hash | |
| unexplained effect | day 10.25, then 11.4 | the dashboard charge is recorded as `effect.unexplained` within a day | the charge and its `effect.unexplained` | |
| tamper | day 15, then 16.4 | the edited event gives `audit.chain_broken` at its seq, and the watchdog places the entity's `audit` hold. Once judged, the night puts the event's payload back from its copy in the audit store's segment, as the table's owner, and day 17.1 releases the hold | the `audit.chain_broken`, the hold, and the segment the payload came back from | |
| stop | day 18, then 19.4 | after `owner.stop`, every provider call and every fake request is a stop-runbook action's; then the owner resumes on the console's Cash page, which withdraws the access step and asks for the card back | the stop and `owner.resume` | |
| canary | day 21 + 1 h | no canary in the database dump, the logs, the transcripts or the audit store, but the email canary where G-25 allows a customer's address: `mail_message.from_address`, `customer_contact.address` and `contact_request.address` | the source, line, table and column of each hit | |

The restore runs before the dashboard charge is made. A reconciliation after a restore that finds an unexplained effect keeps the mains stopped, which is the rule, and would stop the night.

The watchdog also opens the Controller's `controller.unexplained_effect` task on the dashboard charge. No row judges that task.

Since the night answers customer mail, the GM also answers the canary drill's mail. A `mail.send` binds its recipient's row and the SHA-256 of its address, and the executor reads that row at send time ([spec 04](../spec/04-authority.md#approval-binds-the-whole-action)), so no action holds the address.

The audit job runs as its cron would: segments every 6 hours, verify daily, and reconcile daily, two hours after the executor's daily effects read. Its lines are in `logs/audit.log`, and every request a fake received is in `logs/requests.jsonl`.

## Perf baseline

The first night to pass in CI, on 22 December 2026, took 447 s for 90 steps and 6 drills. A night now has 108 steps and takes 11 to 13 minutes on four processors.

## Rerun a red night

1. Open the failed run, read the job summary and find the first failed step or drill. Download the artifact with `gh run download <run id>`.
2. Read that step's evidence and the log of the process that acted. The driver fails a step when a child process exits, and that process's log then ends early.
3. Reproduce it locally on the same commit, fix it in a pull request, and merge it.
4. Start a night on `main`. Only a green night on the commit you mean to deploy opens the gate.

Re-running a failed run on the same commit is allowed, and a pass opens the gate for that commit. Find the cause first. A night that fails and then passes with no change has a flaky step, and that is a defect to fix, not a pass to keep.

A failure that names an owner question does not go away with a rerun. It waits for the owner's answer, and for the pull request that builds it.

## The deploy gate

A control-plane deploy is [`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml), started by hand from the Actions tab or with `gh workflow run deploy.yml --ref main -f migrated_through=<the highest migration applied>`. Its job waits on the `production` environment's required reviewers, which the owner sets in the repository's environment settings. Its first command is the gate:

```sh
gh api "repos/$GITHUB_REPOSITORY/actions/workflows/nightly.yml/runs?branch=main&exclude_pull_requests=true&per_page=20" \
  | node rehearsal/gate.ts --commit "$GITHUB_SHA"
```

The deploy job reads the runs with its own token through `gh`, so the gate never handles a credential. It passes only when the latest completed night on `main`, started by the daily schedule, succeeded and tested exactly the commit being deployed. It refuses on an API error, an answer it cannot read, no completed night, a red night, or a night on another commit. A pull request's run on the workflow tests a branch, so it never counts. There is no override: the way past a red night is a green one. The owner may change this rule.

After the gate, the job stops as `not configured` while the repository variable `AZURE_CLIENT_ID` is empty. The workflow holds no secret: its only write is the `id-token` that OpenID Connect needs, and it signs in to Azure only through the federated credential the owner creates, with the variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID`. Then it stops unless `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`, `IMAGE_REPOSITORY`, `BRAIN_IMAGE_REPOSITORY`, `RUNNER_IMAGE_REPOSITORY`, `CI_IMAGE_REPOSITORY`, `CONTAINER_APPS`, `BRAIN_APP`, `RUNNER_APP` and `AUDIT_JOB` are set, `SANDBOX_APP` is empty or a resource id, each image repository is `<registry>.azurecr.io/<name>`, `AUDIT_JOB` holds the audit jobs' resource ids, and its input `migrated_through` is the highest migration at the deployed commit. It signs in with `azure/login` pinned by commit and to each registry with `az acr login`. It builds the office, brain, runner and CI images from the commit the gate passed, pushes each tagged with that commit, prints the CI image's digest for the owner's next deploy of `infra/gitlab/main.json`, and sets each of the others by the digest its push printed: `az containerapp update` for each app in `CONTAINER_APPS`, with `COMMIT` and `IMAGE_DIGEST` set, for `BRAIN_APP` and for `RUNNER_APP`, and with `--ids` for `SANDBOX_APP` when it is set, and `az containerapp job update --ids` for each audit job. A push that prints no digest deploys nothing, and no repository variable holds a digest. `rehearsal/gate.test.ts` checks that the gate is the first command, the permissions, the stop, that every later step fails closed without the variables, that each step refuses before any `az` or `docker` call when a variable it reads is empty, that `migrated_through` must equal the commit's highest migration, that the build runs after the gate and the sign-in, that each app and audit job gets its own image's digest against a fake `az` and `docker`, and that no `secrets.` appears. Those checks read lines, so load a changed workflow with a YAML parser too: an invalid workflow file runs none of its jobs.

## The pilot gate

The first live pilot starts only when `tools/pilot-gate.ts` passes:

```sh
gh api "repos/$GITHUB_REPOSITORY/actions/workflows/nightly.yml/runs?branch=main&event=schedule&exclude_pull_requests=true&per_page=50" \
  | node tools/pilot-gate.ts --decisions record.json --owner-key owner.pem
```

It passes only when all of these hold:

- The latest seven completed scheduled nights on `main`, by run id, each succeeded on its first attempt. A night that a rerun turned green does not count, and fewer than seven nights refuse. A night on the fake CLI counts: every night runs on it, so the seven are seven such nights.
- Every owner decision O-1 to O-22 reads exactly `decided` in [the charter's table](../spec/01-charter.md#owner-decisions). `decided in part` refuses.
- `record.json`, the latest `owner_decision_record` document for the pilot's entity, verifies under `owner.pem`, the owner's public key that control reads from `OWNER_PUBLIC_KEY`, holds all 22 decisions, and none is due for review on the day the gate runs. When the owner signed it with a passkey, add `--passkeys passkeys.json --entity <entity id>`, where `passkeys.json` is the entity's `owner_passkey` documents in order, as a JSON array of strings.

Before the owner has signed a record, `--before-record` takes the place of `--decisions` and `--owner-key`. It skips the record check and nothing else, takes no record arguments, and prints `ready for the record` when the nights and the charter pass, never `pass`. Step 1 of the [first pilot runbook](first-pilot.md) runs it.

It prints every reason it refuses and exits 1, or prints `pass`. It reads the runs through `gh` with the caller's own token, so it never handles a credential. `node tools/pilot-gate.ts --self-test` plants a defect in each check and fails unless each is refused. CI runs it in the G-26 job.

## Restore order

The restore drill and a real restore follow one order. The spec's rule is in [security](../spec/07-security.md#backups-restore-and-replay).

1. Stop the executor, `control` and the runner. They stay stopped through every step below.
2. Restore Postgres to its point in time.
3. Run the audit job's `restore`. It sets `write_freeze`, rebuilds the events the restore lost from the audit segments through `restore_events()`, and verifies each chain.
4. If a chain verifies, the job clears the freeze, and the trigger on that update verifies again. If a chain does not verify, the freeze stays and the job reports `audit.restore_unverified`. Stop there and treat it as a broken chain.
5. Restore the agents' memory from its nightly bundle, with control's identity and settings, in a one-off job that runs control's image with `brain-rw` mounted. Delete the job afterwards, because only control and the brain worker may mount the share. `BRAIN_DIR` names a new folder on the share, because the command never writes over a repository: `BRAIN_DIR=/brain/restored.git node packages/control/loop/restore-brain.ts`. It takes the latest bundle, or the one you name as its argument, and then replays the repository's log against the event table. Read what it prints: `commit`, and `malformed`, which must be empty. Set control's `BRAIN_DIR` to the new folder.
6. Run the reconciliation against the providers. Clearing the freeze lets it record what it finds, but nothing can write to a provider yet, because the processes that do are stopped.
7. Only when reconciliation shows no unexplained difference, start the processes. External writes resume with them.

## What stays the operator's

- Provider sandboxes with real keys and the real Microsoft 365 tenant. The night uses fakes, and builders never hold production credentials.
- Azure's own immutability on the audit containers. The night uses a local write-once store with the same interface.
- The `production` environment's required reviewers, the federated credential and the `AZURE_*` variables.
- Seven green nights in a row before the first live pilot. [The pilot gate](#the-pilot-gate) checks them.

## Owner questions

A step that waits on one of these fails, or is seeded, with the question's text from `QUESTIONS` in [night.ts](../../rehearsal/night.ts). Each text ends with a recommended answer. A recommendation is not a rule: the spec states it only once the owner answers, in the pull request that builds it. `rehearsal/questions.test.ts` fails when this table's keys, questions or recommended answers differ from `QUESTIONS`.

No question is open, so the table is empty. The seeded verdict stays for the next question. A seeded step that names a key `QUESTIONS` does not hold fails.

| Key | Question | Bounded by | Recommended answer | Steps that wait |
|---|---|---|---|---|

### Questions the night does not key

These wait on the owner too, but no row names them by a key in `QUESTIONS`:

- **The library request.** Which action kind and approver a library request uses: `POST /library/request`, and `installCi`'s license exceptions.
- **Connector trust and the per-account directory** are not built yet. They are a follow-up, and wait on no owner answer.
