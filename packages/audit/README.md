# Audit job

`@theoffice/audit` is the audit job of [audit and transcripts](../../docs/spec/17-audit-and-transcripts.md), build plan [PR-09c](../../docs/spec/13-build-plan.md#pr-09c-audit-job-and-transcript-store). It runs as `office_audit` and its own managed identity, and [`infra/audit/`](../../infra/audit/README.md) deploys it. It never goes through `control`.

| File | Does |
|---|---|
| `job.ts` | the entry: `node packages/audit/job.ts segments\|verify\|reconcile\|purge\|close`, one scheduled run each, and `restore`, run once by hand after a point-in-time restore, all under one advisory lock. It prints a JSON line per outcome. Production's store is `azureStore`; with `OFFICE_ENV=development` it is `fileStore` under `AUDIT_STORE_DIR`, and `OFFICE_CLOCK_FILE` puts the job on the rehearsal's clock. It refuses to start while a variable it needs is unset: it prints `audit: unset: <names>` and exits 2 before it connects. In production those are `DATABASE_URL`, `AUDIT_ENTITY`, `AUDIT_ACCOUNT_URL`, `TRANSCRIPTS_ACCOUNT_URL`, `AZURE_CLIENT_ID`, `IDENTITY_ENDPOINT` and `IDENTITY_HEADER`; Container Apps sets the last two. With `OFFICE_ENV=development` they are `DATABASE_URL`, `AUDIT_ENTITY` and `AUDIT_STORE_DIR`. |
| `restore.ts` | after a point-in-time restore: freeze writes, rebuild each chain's lost events from the segments past its head through `restore_events()`, verify each chain against its segments, and only then clear the freeze, whose trigger verifies the log again. A chain that does not verify leaves writes frozen. |
| `close.ts` | the monthly close archive: the ledger's export of each closed period, until a close package producer replaces it at `closeArchive` |
| `trail.ts` | segments, verification and the general chain's purge |
| `verify.ts` | `spec/audit/chain.ts`'s `verify`, read in pages from the database and the store |
| `store.ts` | the storage port, `fileStore` (the fake that enforces the immutability policy) and `azureStore` (Blob REST, proven only by the Live step) |
| `transcripts.ts` | the runner's create-only transcript store, legal holds, the daily purge, and the only read, which records `transcript.viewed` first |
| `reconcile.ts` | provider reconciliation over each connector's effects feed, and what each launch feed lacks |

## Records

| Record | Where | Written |
|---|---|---|
| segment | `segments/<chain>/<from>-<to>.json` (12-digit seqs) in the chain's container: the canonical JSON of `{ from_seq, to_seq, head_hash, events }` | every `audit.segment_minutes`: every event after the chain's last segment, up to its head. `audit.segment_written` records it. A run that stopped after the blob and before the record finds the blob by its first seq and records it. |
| checkpoint | `checkpoints/general/<seq>.json` in the accounting container: `{ chain, seq, hash }`, the head of the last purged general segment | by the purge, before `purge_general_events()` stores the same one in `chain_checkpoint` |
| verdict | `audit.verified` `{ chain, head_seq, checkpoint_seq }` or `audit.chain_broken` `{ chain, seq, reason }` | every `audit.verify_interval_hours`, from the anchored checkpoint, in one snapshot. A database checkpoint that differs from the anchored one is `checkpoint_mismatch`, unless the database is one purge behind and still holds the anchored head. |
| break marker | `breaks/<chain>/<seq>-<reason>.json` in the chain's container | before `audit.chain_broken`, once per distinct break. `infra/audit/`'s alert emails the owner on its Put Blob. |
| close archive | `close/<entity>/<period>.json` in the accounting container: the canonical JSON of `{ entity, period, closed_by, entries }`, each entry with its postings, read from `closed_period`, `journal_entry` and `posting` only | once per closed period, by the daily `close` run. The store refuses a second archive of a period. |
| transcript | `transcripts/<run>.jsonl` in `runs` | by the runner, once, when the run finishes |
| hold | `transcript.held` `{ run, hold, reason }` and `transcript.released` `{ run, hold }`, both `control`'s | a transcript is held while any hold on it has no release; the job sets and clears the blob's legal hold to match |

## Rules and where they hold

| Rule | Enforced by |
|---|---|
| Only `purge_general_events()` deletes events, as the table's owner, and only general events at or below the checkpoint it stores in the same transaction. `UPDATE` and `TRUNCATE` stay refused. | the database: `event_append_only` reads its caller from the call stack, and `event_purge_bounds` checks every deleted row against `chain_checkpoint` (migration 0029) |
| A purge cuts only at the end of a written general segment whose head the event at that seq has | the database: `purge_general_events()` |
| Only `purge_general_events()` stores a checkpoint, even for the table's owner | the database: `chain_checkpoint_append_only` reads its caller from the call stack (0029) |
| `verify_chains()`, which the unfreeze runs, starts each chain from its latest checkpoint, and names the checkpoint when an event at or below it was never purged | the database (0029) |
| Verification answers as the model: same reason, same seq | `verify.ts`, checked against `spec/audit/chain.ts` case for case and on 1,000 random tamperings. Against Postgres, `audit.db.test.ts` makes each case in the table. The swap is the one mapping: a table ordered by `seq` cannot hold a swapped pair, so the test swaps two events' `seq` values and expects `prev_mismatch` at 4 where the model says `seq_gap` at 4. |
| A purge that would delete an event a foreign key cites fails whole, and the event stays | the database's foreign keys; `purge.db.test.ts` |
| The general purge deletes nothing while the chain's latest verdict is a break at or below its cut, and prints `audit.general_purge_refused` | `purgeGeneral`; `purge.db.test.ts` |
| No blob is overwritten, none is deleted before its retention or under a legal hold | Azure's locked policies; `fileStore` in tests |
| A transcript is purged on day `audit.transcript_retention_days` unless a hold is open. A delete the store refuses (a legal hold, a longer retention) records nothing and prints one `transcript.purge_refused` line; any other store error, a 403 included, stops the run. The delete goes first and `transcript.purged` after it, so no transaction waits on the store, and each store call times out after 30 s. A finished run whose transcript is gone with no record, left by a run that stopped between the two, is recorded by the next purge with `found_gone`. | `purgeTranscripts`, with the model's `transcriptAction`; `azureStore` lists with `include=legalhold` and maps only Azure's 409 immutability codes and 404 to a refusal |
| Every transcript read records `transcript.viewed` before the text is returned, and only the owner, or a cited reviewer or Compliance, reads | `readTranscript` (G-73), which takes the reader's title from its role and its permission from `transcript_citation` |
| A citation names a record that exists: a compliance case, or a challenge whose challenger is the citing role. An audit's citation is refused by name, since the reviewer's audit has no record yet. | the database's foreign keys on `transcript_citation` (0029); `recordCitation` |

## Reconciliation

`reconcile.ts` explains an effect when the trail holds its whole story: an `external_transaction` of that provider and reference, the `action.executed` or `action.ambiguous` that names it, and a `provider.called` row for the same capability. A Stripe charge is explained when its order, from the charge's metadata, names a hosted checkout that the same connector opened: that checkout's `provider.called` row keeps its key, `checkout/<order>`, in plain. A charge with no order, such as one made in Stripe's dashboard, or whose order no checkout opened, is unexplained. Anything else records `effect.unexplained` once per provider reference.

The window read is the executor's, since it holds the provider keys: `readEffects(connector, since, until)` in [`packages/executor/executor.ts`](../executor/executor.ts) sends the calls the connector's adapter builds in its optional `effects` member, only on the operation the manifest names in `effects_feed`, each with its `provider.called` row first under the holds and stops. It records what the pages list in one `effects.read` event. `storedFeed` reads the window from the latest `effects.read` that reaches back to its start, up to that read's end or the job's clock, whichever comes first, so the job makes no provider call. A window no read reaches back to, or a read that ended more than `audit.reconcile_interval_hours` before the job ran, is a gap. The job reconciles every live connector of its entity, which `office_audit` reads from `connector` (its id, business, provider and state, no secret), and every connector the executor has read, so a live connector the executor never read is a gap too. A provider that `NO_EFFECTS_FEED` in [`packages/core/connector/manifest.ts`](../core/connector/manifest.ts) names, a venture's `gitlab-runner` connector, has no feed: the executor does not load it and the job does not list it. The fake vendor's adapter has a window read, and `executor.db.test.ts` runs it end to end. The processor's and the mailbox's adapters read a window. SendGrid's does not, so it answers a gap that the job prints, not an unexplained effect, and `LAUNCH_GAPS` says what it lacks. The processor's payouts are a gap by kind (`KIND_GAPS`), because treasury's bank reconciliation matches each one.

`control`'s side of a verdict is built ([PR-17](../../docs/spec/13-build-plan.md#pr-17-nightly-rehearsal), `packages/control/loop/watchdog.ts`): the watchdog's `audit` check alerts the owner on an open break and places the `audit` hold on the entity, which only the owner releases. On an open `effect.unexplained` it alerts the Controller and the owner, places a treasury hold, and opens the Controller's P0 task `controller.unexplained_effect` ([domain model](../../docs/spec/03-domain-model.md)). The executor's process reads each live connector's feed once every `audit.reconcile_interval_hours`, over the last two intervals.

## Left open

- SendGrid's `effects` window read, as `LAUNCH_GAPS` lists. Until it has one, SendGrid answers a gap every run.
- Citations: `recordCitation` is control's write, and no role tool calls it yet. A case or challenge that cites a run should call it in the transaction that records the citation, and place the transcript's legal hold there too. The independent reviewer's audit needs a record before it can cite.
- The runner still uses its local store, and the console's `transcripts` port reads a file store in its test harness; the deploy wires `blobTranscripts(azureStore(...))` and `readTranscript` over it in their place. The console's Audit page ([`packages/console/audit/`](../console/audit/audit.ts)) shows each chain's head, last segment and last verdict, and every open `effect.unexplained`.
- The rest of each monthly close package (bank statements, receipts and invoices, tax workpapers): its producer replaces the ledger export at `closeArchive` and writes the whole package there.
