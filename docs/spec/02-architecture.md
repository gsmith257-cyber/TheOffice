# Architecture

The control plane is one repository, one Postgres database, one brain repository and six processes split by credential. [ADR 0001](adr/0001-postgres-modular-monolith.md) explains the database and the first four processes. [ADR 0002](adr/0002-markdown-brain-with-faiss.md) explains the brain and the fifth process, `brain`. The sixth, `audit`, anchors and checks the audit trail, as [audit](17-audit-and-transcripts.md) describes. Every process is TypeScript except `brain`, which is Python because Faiss is.

## Processes and data flow

```
 inbound mail, web, provider webhooks (untrusted)
            │
            ▼
 ┌────────────────┐  typed ActionRequest   ┌────────────────┐  signed capability  ┌────────────────┐
 │ runner         │ ─────────────────────▶ │ control        │ ──────────────────▶ │ executor       │ ──▶ providers
 │ agent loops,   │ ◀───────────────────── │ authority,     │ ◀────────────────── │ adapters,      │
 │ model gateway  │  decision, evidence    │ treasury,      │  receipt            │ vault access   │
 └────────────────┘                        │ queue, ledger  │                     └────────────────┘
                                           └───────┬────────┘
                                                   │ projections (LISTEN/NOTIFY)
                                                   ▼
                                           ┌────────────────┐
                                           │ console        │ ◀── owner
                                           └────────────────┘

 control ── writes ──▶ brain repository (Markdown, git) ◀── reads ── brain worker ──▶ search results to control
```

| Process | Package | Postgres role | Writes |
|---|---|---|---|
| `runner` | `packages/runner` | `office_runner` | its agent runs, the plan usage ledger (the plan account and plan usage rows), task notes, artifacts and the claims it proposes, and each simulation run's result, which its sandbox computes. It submits action requests to `control` through its tools, and writes no lifecycle row. It runs each agent as a headless Claude Code or Codex session, per [ADR 0004](adr/0004-runtime-on-plan-usage.md). A developer, designer or QA session runs on the sandbox host instead, below. |
| `sandbox` | `packages/runner/sandbox`, from the runner's image | none | nothing. It runs one developer, designer or QA session at a time for the `runner`, which calls it. It holds no database login, no internal key and no identity its session can use, and it calls neither `control` nor the `runner`. |
| `control` | `packages/control` | `office_control` | lifecycle rows, decisions, capabilities, envelopes, ceilings, reservations, ledger. [Who writes each table](07-security.md#who-writes-each-table) lists each table and column. |
| `executor` | `packages/executor` | `office_executor` | receipts, external transactions from provider answers and feeds, processor events from webhooks it verified, the inbound mail message, mail cursor and mail subscription rows from a mail connector's answers, a mail set aside row for an inbound message Postgres refused, a backfill run row for each processor backfill the feed cycle runs, a capability's `claimed_at` in the transaction that records `provider.called`, a CI result row for each venture commit's pipeline it reads, a fix merge row for each ticket's fix merge request it reads for a release commit, a fix review merge row for each approved fix it merged or could not merge, an image build row for each container image it asks Azure to build of a venture's commit, and a web read row for each public page or search it reads for a research run |
| `console` | `packages/console` | `office_console` | nothing. Owner commands, and the reads only `control` makes, call `control`'s `/console` routes, below. |
| `brain` | `packages/brain`, in Python | none | its index directory only. It reads the brain repository read-only. |
| `audit` | `packages/audit` | `office_audit` | segments in the audit store, the `audit.*`, `effect.unexplained` and `transcript.purged` events, transcript purges, `write_freeze.frozen` around a restore, and the events `restore_events()` rebuilds from segments. It reads `event` and the executor's stored provider feeds, and is independent of `control`. See [audit](17-audit-and-transcripts.md). |

The console is its own process, split from `control` by credential ([ADR 0001](adr/0001-postgres-modular-monolith.md), D11 b). It holds only the `office_console` pool, the Entra settings and the console key. It calls `control` at `POST /console/<method>` with `Authorization: Bearer <console key>` and the JSON body `{ session, args }`. `session` is the owner's signed-in session, or null for a read that records nothing (`startCheck`, `passkeys`, `capital.changes`). `control` reads the console key from the file `CONSOLE_KEY` names, as it reads `INTERNAL_KEY`, and serves exactly 18 methods, `CONSOLE_ROUTES` in `packages/control/loop/console.ts`: `decide`, `stop`, `releaseHold`, `publishPolicy`, `signStanding`, `clearException`, `signOwnerDecisions`, `enrollPasskey`, `removePasskey`, `releaseReservation`, `startCheck`, `passkeys`, `transcripts.read`, `capital.setByOwner`, `capital.changes`, `results.waiting`, `results.accept`, `withheld.read` and `statement.import`, the owner's bank statement upload. Any other name answers 404, and without a console key every `/console` route answers 404. The internal key opens no `/console` route, and the console key opens no other route, so the console cannot call the executor's or the runner's routes. Each answer carries `x-office-mac`, the HMAC of the path and the body under the console key, and the console takes no answer without it. The session is the console's claim that the owner signed in through Entra. `control` verifies every passkey-signed document itself, and `results.waiting` returns each withheld field's value as null.

Every process inserts its own facts into `event`, through `append_event()` or its batch form `append_events()`, which hash-chains each row to the one before. No process updates or deletes an `event` row. Grants enforce both rules, and the `audit` process anchors the chain outside the database, as [audit](17-audit-and-transcripts.md) describes.

## Shared packages

| Package | Holds |
|---|---|
| `packages/core` | ids, money, policy types, lifecycle transition tables, treasury functions. Pure, no I/O. |
| `packages/db` | migrations, typed queries, row-level security, role grants |
| `packages/connectors/<provider>` | one adapter and one manifest per provider |

`packages/core` must reproduce `spec/treasury/vectors.json`. Its test suite runs the vectors.

## Job queue and timers

The job queue is graphile-worker in the same Postgres database. A job claim uses `SKIP LOCKED`, and a job that dies loses its lease and runs again. Every job is idempotent: it reads the current state, compares it to the goal and applies the difference. Timers, such as approval deadlines, lease expiry, the cycles of the [operating loop](14-operating-loop.md#cycles) and the watchdog, are scheduled jobs.

The dead-man's switch is the one part that runs outside this database. It is an Azure Monitor log search alert in a separate Azure resource group, with no identity of its own, that reads the logs of the heartbeats the watchdog and the daily review write to object storage. See the [operating loop](14-operating-loop.md#dead-mans-switch).

## Deployment

| Component | Launch choice |
|---|---|
| Processes | Azure Container Apps from PR-18, one app per process, each with its own managed identity |
| Database | Postgres. Docker in development, CI and the nightly rehearsal. In production from PR-18, the first option in [ADR 0003](adr/0003-postgres-paid-from-first-pilot.md) that passes its check. Migrations need no superuser: Azure Database for PostgreSQL Flexible Server's server admin runs them, with only LOGIN, CREATEDB, CREATEROLE and membership in `azure_pg_admin`, as Microsoft Learn's [user management](https://learn.microsoft.com/azure/postgresql/security/security-manage-database-users) page says (read 6 December 2026). That admin creates the database and runs the first migration, so it holds ADMIN OPTION on the roles it creates. `packages/db/db.test.ts` runs every migration as a role with only those rights. |
| Secrets | Azure Key Vault, one secret scope per business, RBAC per identity |
| Mail | Exchange Online shared mailboxes in the owner's tenant |
| Audit store | two storage accounts in their own resource group, outside every change plan: one for the trail and the Activity Log export under locked retention, one for agent transcripts with 30-day retention per version. See [audit](17-audit-and-transcripts.md). |
| Internal tools | a self-managed GitLab on one VM in the company virtual network, with no public address, started on demand, from the first venture that ships software. See [the internal GitLab](18-venture-infrastructure.md#the-internal-gitlab). |
| Brain | a git repository on an Azure Files share, mounted read-write by `control` and read-only by `brain`. A nightly git bundle goes to versioned Blob storage. |
| Development | Docker Compose locally and in CI, with an ephemeral Postgres. No cloud cost. |

Container Apps gives each process its own identity. One VM would not, because every process on a VM can request tokens for every identity attached to it.

`packages/db/migrate.ts` applies the migrations. These rules hold for it:

- It connects straight to the server, on port 5432, never through PgBouncer. One run holds a session-level advisory lock for its whole length, and transaction pooling, the default of Flexible Server's built-in PgBouncer on port 6432, hands that session's connection to other clients between transactions. Microsoft Learn's [PgBouncer](https://learn.microsoft.com/azure/postgresql/connectivity/concepts-pgbouncer) and [connection pooling strategy](https://learn.microsoft.com/azure/postgresql/connectivity/concepts-connection-pooling-best-practices) pages give the port and the default mode (read 6 December 2026).
- An applied migration does not change. `migrate.ts` refuses one whose SHA-256 differs from the one its database recorded. A change to an applied migration must leave the same database as the version it replaces once `grants.sql` has run, and it adds that version's SHA-256 to `EARLIER` in `migrate.ts` in the same pull request, paired with the new version's, so databases migrated before it keep migrating. Such a database counts the migration as applied only while the file is still the new version, so a later edit fails there as it does on any other. 0001 and 0002 changed this way when migrations stopped needing a superuser.
- A run takes back every membership in or of `office_owner` and the process roles, ADMIN OPTION included, but the migrating role's own, and prints each one it takes back. That includes the ADMIN OPTION that PostgreSQL 16 gives a role with CREATEROLE on a role it creates, which it records as granted by the bootstrap superuser, so a role that created an office role before the first migration loses it. No other role can grant itself `office_owner`. A superuser's run takes the server admin's back too. Flexible Server has no such run, because only Microsoft is a superuser there, as Learn's [user management](https://learn.microsoft.com/azure/postgresql/security/security-manage-database-users) page says (read 6 December 2026). On a cluster where a superuser migrates, it grants the admin its ADMIN OPTION again before the admin's next run.
- Only the grantor, or a role with its privileges, can revoke a grant, so the admin's run stops at a grant another role made, a superuser's included. Its message names the `revoke`, the grantor, and the `pg_auth_members` query that lists that grantor's grants. It does not say to run anything as the superuser, which on Flexible Server only Microsoft is.

## Hosting cost

Nothing runs in production before build plan PR-18, except the dead-man's switch. The live tests in PR-09b, PR-09c and PR-12h run in a small Azure `dev` subscription, a build cost the owner pays. Development, CI and the nightly rehearsal use Docker. [ADR 0003](adr/0003-postgres-paid-from-first-pilot.md) gives the database options and their list prices: managed Postgres is about $16 a month. Container Apps includes a free monthly grant per subscription of 180,000 vCPU-seconds, 360,000 GiB-seconds and 2 million requests. Past the grant, five always-on replicas cost roughly $28 to $93 a month, so every process that can scale to zero does, and `control` runs at one small replica. Key Vault costs $0.03 per 10,000 operations. These prices were read from the Azure Retail Prices API and the Container Apps billing page on 29 November 2026. Each item's dated price is in `spec/provisioning/prices.json`, which the roles read in the `hosting` view. Record a connector's own price in the `price` field of the Azure resources connector manifest.

The audit store costs under $1 a month at launch volume, as [audit](17-audit-and-transcripts.md) works out. The company pays for hosting from its own account, owner decision O-8 in the [charter](01-charter.md), under the [recurring cost rule](05-treasury.md#recurring-costs): a monthly service reserves three months of its charge from the `tools` envelope. The opening `tools` envelope is $60, so hosting above $20 a month needs authority moved in from `unallocated` with `envelope.moved`, and every resource needs a change plan the review board approved.

## Environments

- `dev` and `prod` have separate databases, vaults, identities and provider accounts. Provider test modes back `dev`.
- A business gets its own vault scope, ledger dimension, mailbox, connectors and storage prefix in each environment.
- Network egress is restricted per process, as listed in [security](07-security.md).

## Observability

- Structured logs and traces carry the business, the task, the correlation id and the policy version. They redact secrets, card fields and customer personal data before storage.
- The console reads projections of the `event` stream: the office map, the timeline and the metric views. See [metrics and office](12-metrics-and-office.md).
- On reconnect, the console reads from its last cursor and shows a stale indicator until it catches up.
