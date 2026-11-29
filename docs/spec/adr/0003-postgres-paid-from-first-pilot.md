# ADR 0003: Stay on Postgres, and pay for it only from the first live pilot

Status: accepted, 29 November 2026. Refines the database choice in [ADR 0001](0001-postgres-modular-monolith.md).

## Context

The owner asked whether SQLite would be cheaper than Postgres in Azure. These are list prices for East US from the Azure Retail Prices API, checked on 29 November 2026, at 730 hours a month:

| Option | Parts | Monthly |
|---|---|---:|
| Managed Postgres | Azure Database for PostgreSQL Flexible Server B1MS at $0.017 an hour, plus the 32 GB storage minimum at $0.115 per GB | about $16 |
| Self-hosted Postgres | a B1s Linux VM at $0.0104 an hour, plus a 32 GiB Standard SSD (E4) at $2.40 | about $10 |
| SQLite | the same VM and disk | about $10 |
| Azure HorizonDB | a "1 vCore Free Tier" meter at $0 an hour, with free storage and backup meters | $0, limits unknown |

The HorizonDB free tier appears in the price list, but the documentation reachable from the review session did not state its limits.

## Why not SQLite

SQLite cannot run where the other processes run. Container Apps has no persistent local disk, and SQLite's documentation warns that network filesystems such as Azure Files break its file locking. So SQLite needs a VM with a managed disk, which costs the same as running Postgres on that VM. SQLite also takes away four things the spec relies on:

- **Roles and grants.** Postgres stops `runner` from writing money tables and keeps `event` insert-only for every process. SQLite has no logins, so whatever process opens the file can change anything. Only `control` could open it, and those rules would become application code.
- **Durable restore.** On a VM, SQLite backs up through asynchronous replication to Blob storage. Losing the VM can lose the last commits, which for the ledger is the case of a provider charge with no reservation behind it.
- **The job queue.** graphile-worker needs Postgres.
- **Live console updates.** `LISTEN/NOTIFY` is a Postgres feature.

The saving is about $6 a month against managed Postgres, and nothing against self-hosted Postgres on the same VM.

## Decision

- Postgres stays the only database.
- Nothing pays for a database before build plan PR-18. Development, CI and the nightly rehearsal run Postgres in Docker.
- At PR-18, the production database is the first of these that passes its check:
	1. HorizonDB's free tier. It passes when its documented limits fit the launch workload, it permits production use, and it supports roles and grants, `LISTEN/NOTIFY`, `SKIP LOCKED` and point-in-time restore. Record each answer with its source.
	2. Azure Database for PostgreSQL Flexible Server B1MS, at about $16 a month.
	3. Postgres on a B1s VM with nightly base backups and WAL archiving to Blob storage, at about $10 a month. The owner then owns patching and the restore drill.
- The [recurring cost rule](../05-treasury.md#recurring-costs) applies. At $16 a month, three months reserve $48 of the $60 opening `tools` envelope.

## Consequences

- The cloud environment starts at PR-18. Until then, cloud spend is limited to the dead-man's switch from PR-09a and the Microsoft 365 tenant the owner already has.
- Each production option is plain Postgres to the application, so the choice changes connection settings, not code.
- Revisit this decision when a listed price changes, or when HorizonDB's free tier terms change.
