# Audit trail and agent transcripts

The company keeps two records of what happens:

- **The audit trail** records every action: every agent tool call, request, decision, provider call, owner command, deploy and hosting change. The owner decided its retention on 30 November 2026, under O-20. Accounting records are kept for `audit.accounting_retention_days`, 2,557 days or 7 years. The rest of the trail is kept for `audit.general_retention_days`, 365 days or 1 year.
- **Agent transcripts** record every agent session in full: what the agent was given, what it wrote, every tool call and every result. Each is kept for `audit.transcript_retention_days`, 30 days, which the owner decided on 29 November 2026 under O-19. Legal holds can keep it longer.

Within its retention, nobody can rewrite or delete either record: no agent, no builder and not the owner. Azure's locked immutability policies enforce that. What a policy does not cover is an unpaid subscription: Microsoft's documentation says normal data retention terms then apply. The audit store is part of the hosting the company pays for. Code can check the trail at any time, and a daily job does.

`spec/audit/chain.ts` is the reference model for the trail and the retention rule. `node spec/audit/check.ts` checks it against tampering cases and golden hashes, and `node spec/audit/mutations.ts` breaks it 20 ways and checks that each break is caught.

## What the trail records

| Source | Recorded | Written by |
|---|---|---|
| Agent runs | `agent_run.started`: the role, the skill and its content hash, the task type, tier, route and a hash of the briefing. `agent_run.finished`: usage, outcome, and the transcript's SHA-256 and size. | `runner` |
| Agent tool calls | `agent.tool_called` before every call of every tool: the run, the tool, a digest of the input, and whether it was allowed. `agent.tool_answered` follows each call to the company's MCP tools with a digest of the answer. `control` records MCP calls as it serves them. Built-in file and shell calls in developer, designer and QA sandboxes, and the `Agent` call that starts each subagent, are recorded by a managed `PreToolUse` hook that calls `control` and waits for the row to commit. A `SubagentStart` hook also records each subagent as it starts. | `control` |
| Requests, decisions and money | the action request lifecycle, every `decide`, reservations, settlements, ledger entries, holds and cases | `control` |
| Provider calls | `provider.called` before each call, reads and writes alike: the connector, the operation, the capability nonce when a capability covers the call, a digest of the request, and for a stop-runbook write the call that undoes it. Its outcome follows in `action.executed`, `action.ambiguous` or a sync record. | `executor` |
| Owner commands | every console command, with the owner's session: approvals, signatures, stop and resume, cleared exceptions, and every transcript the owner opens | `control`, on the console's behalf |
| The brain | one git commit per claim, naming its event id, as [the brain](09-memory.md#enforcement) says | `control`'s publisher |
| Code and deploys | merged merge requests on the internal GitLab, and merged pull requests to this control-plane repository on GitHub. Each control-plane deploy records `platform.deployed` with its commit and image digest when it first starts. Venture releases record `release.deployed`. | GitHub, `control`, the `executor` |
| Hosting and access | the subscription's Azure Activity Log, including changes the owner makes in the portal, exported to the audit store | Azure Monitor |
| The audit job | `audit.segment_written`, `audit.verified`, `audit.chain_broken`, `effect.unexplained` | the audit job |

An action that cannot be recorded does not happen. The executor calls a provider only after its `provider.called` row commits, in the same transaction that claims the capability's nonce. A call no capability covers, such as a read of a payout's items or a hosted checkout session, commits its row the same way, and that transaction runs `blockedBy()` on the holds and stops in force, as for a capability (G-20). A stop blocks every call in its scope, reads included; a business or entity hold blocks only its writes. Such a row has no action request, and the database refuses one that names a capability, a nonce or an operation that `capability_operation` lists as needing a capability, in any letter case. It also refuses one it cannot classify: an operation that is not a plain name, or a connector that is missing or unknown. A test checks `capability_operation` against every connector manifest's writes, so a refund's provider call always belongs to its action request and its chain. `control` writes a tool call's `agent.tool_called` row first, then makes the call's change, such as a report, a mail draft or an action request, then writes `agent.tool_answered`, all in one transaction, and answers only after it commits. A call whose row cannot be written changes nothing. In a sandbox, the `PreToolUse` hook denies the call unless `control` confirms the row, and Claude Code waits for the hook before it runs the tool. Claude Code's [hooks reference](https://code.claude.com/docs/en/hooks.md), read 7 December 2026, says hooks fire for built-in tools and inside subagents, and that only exit code 2 blocks a `PreToolUse` call: a hook that fails in any other way, cannot start or times out lets the call run unless its handler sets `"onFailure": "block"`, which the runner's does. A `SubagentStart` hook cannot block a subagent, so the `PreToolUse` hook on the `Agent` call that starts it is the gate. The runner installs these hooks as managed settings, which user and project settings cannot turn off. A console command commits its event in the same transaction as its change.

The `runner` does not parse tool calls out of the transcript. `control` and the sandbox hooks record them as they happen, so the trail does not depend on any CLI's output format.

## How the trail resists tampering

1. **Append-only.** Every event goes through one database function, `append_event()`, or through its batch form `append_events()`, which appends each event of a list exactly as `append_event()` would, with the same type, role and freeze checks, and is granted to `control` alone for the watchdog's pass. No process role has `UPDATE`, `DELETE` or `TRUNCATE` on `event`, a trigger refuses those statements anyway, and the table's owner is a role that no process logs in as. Gate G-21 already maps each event type to the one role that may write it.
2. **Hash chain.** Each event has a gapless `seq`, the previous event's hash in `prev_hash`, and its own `hash`. The hash is the SHA-256 of `prev_hash`, a newline, and the canonical JSON of the rest of the event. Canonical JSON sorts object keys by code point, has no whitespace and allows integers only, since money is integer cents. Changing, removing, inserting or reordering any event breaks every hash after it. One writer at a time holds the chain's lock, which the launch volume allows. `append_event()`, `append_events()` and `restore_events()` lock both chain heads, accounting first, before they write to either chain, and hold them until commit. `append_events()` writes each chain's head once at the end of the list rather than once per event: inside one transaction every head update leaves a row version that cannot be cleaned up before commit, so per-event updates made a pass of 10,000 alerts grow quadratically. Two transactions that append to both chains in opposite orders then wait for each other instead of deadlocking. A treasury transaction must hold the heads before it locks a treasury row and before the core has decided which event it appends, so it calls `lock_chain_heads()` first, which takes the heads in the same order, and its later `append_event()` finds them already held.
3. **Anchored outside the database.** Every `audit.segment_minutes`, 15 at launch, the audit job writes every event since the last segment, with the chain head, as one blob in the audit store. Each chain's segments go to its own container, under a locked time-based retention policy of that chain's retention. Azure documents that a locked policy cannot be deleted or shortened, that its blobs cannot be modified or deleted until their retention ends, and that a storage account holding them cannot be deleted. See [immutable storage](https://learn.microsoft.com/azure/storage/blobs/immutable-storage-overview) and [container-level WORM policies](https://learn.microsoft.com/azure/storage/blobs/immutable-container-level-worm-policies#scenarios), read on 29 November 2026.
4. **Verified every day.** Every `audit.verify_interval_hours`, 24 at launch, the audit job recomputes the whole chain and compares every event with its copy in the segments. A difference records `audit.chain_broken`. `control` then places an `audit` hold on new commitments, which only the owner can release. The job also emails the owner through its own Azure Monitor action group, not through `control`: before it records the break, it writes a `breaks/<chain>/<seq>-<reason>.json` marker to the chain's container, and a log search alert on that blob's Put Blob sends the email, as the [dead-man's switch](14-operating-loop.md#dead-mans-switch) works. [`infra/audit/`](../../infra/audit/README.md) deploys both.

The segments matter because someone with database administrator rights can rewrite an event and recompute every hash after it. The chain alone cannot show that. The segments can, because they were written before the rewrite and cannot be changed. The window this leaves is the events newer than the last segment, at most 15 minutes of them. `spec/audit/check.ts` keeps that blind spot as a passing case, so nobody can claim more than the design gives. Reconciliation against the providers, below, covers the window: an effect at a provider that the trail does not explain is found within a day, whatever the database says.

After a point-in-time restore, the database can end before the last segment. The audit job rebuilds the missing events from the segments with `restore_events()`, a function owned by the event table's owner that inserts the anchored rows exactly as they were. Only `office_audit` may call it, and only while writes are frozen. Verification must pass before any write resumes. That joins the restore rules in [security](07-security.md#backups-restore-and-replay).

### The audit job's records

`packages/audit/` is the job, and its [README](../../packages/audit/README.md) maps each rule to the code that holds it. It runs as `office_audit` with its own managed identity, and never goes through `control`.

| Record | Blob or row | Written |
|---|---|---|
| segment | `segments/<chain>/<from>-<to>.json` in the chain's container, seqs padded to 12 digits: the canonical JSON of `{ from_seq, to_seq, head_hash, events }` | every `audit.segment_minutes`, recorded by `audit.segment_written` with the blob's name and SHA-256. A run that stopped after the blob and before its record finds the blob by its first seq and records it. |
| checkpoint | `checkpoints/general/<seq>.json` in the accounting container, `{ chain, seq, hash }`, and the same seq and hash in the database's `chain_checkpoint` table | by the purge, the blob first |
| verdict | `audit.verified` or `audit.chain_broken` with the model's reason and seq | every `audit.verify_interval_hours` |
| break marker | `breaks/<chain>/<seq>-<reason>.json` in the chain's container | once per distinct break, before `audit.chain_broken` |

- **Streaming verification.** The job runs the model's `verify` in pages of the log and one segment at a time, in one repeatable-read snapshot, so memory does not grow with the chain. It agrees with `spec/audit/chain.ts` on every tampering case and on 1,000 random tamperings. It verifies the general chain from the checkpoint in the accounting container. A `chain_checkpoint` row that differs from it is a break, `checkpoint_mismatch`, with one exception: a purge the database has not finished. Then the database is one checkpoint behind and still holds the anchored head event with its anchored hash, because the purge stopped after its blob or the database refused it, and the next purge finishes it.
- **The purge function.** `purge_general_events(seq, hash)` is owned by the event table's owner, runs as that owner, and only `office_audit` may call it, while writes are open. It takes both chain heads in the usual order. It cuts only at the `to_seq` and `head_hash` of a recorded general `audit.segment_written`, and only where the stored event has that hash. It inserts the checkpoint into `chain_checkpoint`, then deletes the general events at or below it. `chain_checkpoint` refuses every update, delete and truncate, even from its owner.
- **The bounds trigger.** `event_append_only` lets a `DELETE` through only when it runs as the table's owner and its caller on the call stack is `purge_general_events()`. A second trigger, `event_purge_bounds`, runs after the statement and refuses it if any deleted row is not a general event at or below a checkpoint stored in the same transaction. `UPDATE` and `TRUNCATE` stay refused for everyone.
- **Retention runs from the segment blob's age.** A general segment is due for the purge once its blob is older than `audit.general_retention_days`, the same clock Azure's policy runs on. The purge cuts at the end of the newest due segment.
- **A cited event stays.** A purge that would delete an event that a foreign key cites, such as a row in another table naming the event, fails as a whole, and the job reports it. The event stays until whatever cites it no longer does. That is safe, because a kept event only lengthens the retained chain.
- **An open break stays.** While the general chain's latest verdict is `audit.chain_broken` at or below the cut, the purge deletes nothing and prints `audit.general_purge_refused` with the break. Deleting the broken events would erase the break, and the next verification would pass. The purge goes on once a later `audit.verified` closes it.

### Two chains, two retentions

Accounting records must outlive the rest of the trail, but deleting old general events from a single chain would break the verification of every later accounting event. So the trail is two hash chains, each with its own `seq`, its own segments and its own container. Each is verified on its own.

- **Accounting.** An event belongs to the accounting chain when its type is in `audit.accounting_event_types`, or when it belongs to an action request whose action kind has a money rail in the action-kind registry under gate G-19. That covers the bank feed's inputs, obligations, ceilings, reservations, settlements, suspense, envelope moves, subscriptions, and every request, approval, provider call and receipt for a purchase, a refund or a payout. `chainFor` in the model decides it.
- **General.** Everything else: agent runs and tool calls, tasks, cases, tickets, deploys, owner commands that move no money, and Activity Log changes.
- **The books themselves.** The monthly close package goes to the accounting container under the same 7-year retention: the ledger export, bank statements, receipts and invoices, and the tax workpapers. See [reconciliation and close](05-treasury.md#reconciliation-and-close). Until a producer of the whole package exists, the audit job archives the ledger's export of each closed period, read only from the ledger's own records, as `close/<period>.json`, created once. That producer replaces the export at the same seam, `closeArchive` in `packages/audit/close.ts`.
- **Purging general events.** When a general segment passes `audit.general_retention_days`, the audit job deletes its events from the database through `purge_general_events()`, a function owned by the event table's owner. It cuts only at a segment boundary. It writes the checkpoint, the head of the last purged segment, to the accounting container, so the checkpoint cannot be changed later. Verification of the general chain then starts from that checkpoint. The model's `purge` and `verify` show this. The append-only trigger refuses a delete even from the table's owner, so it lets one through only from inside `purge_general_events()`, and only for general events at or below the checkpoint. The database's own check, `verify_chains()`, which runs before writes resume, also starts the general chain from the checkpoint instead of from seq 1. [The audit job's records](#the-audit-jobs-records) give the function, its trigger and the checkpoint row. The accounting chain is never purged within its retention.
- **Lengthening.** The accountant may ask for longer. Azure lets a locked container policy be extended, though never shortened, so 7 years can grow later.

## Reconciling against the providers

Every `audit.reconcile_interval_hours`, 24 at launch, each live connector reads the provider's own record of effects. Its manifest names the operation in `effects_feed`:

- the bank's cleared transactions, as [reconciliation](05-treasury.md#reconciliation-and-close) already does
- the processor's charges, refunds and payouts
- the business mailbox's sent items, and the email service's send log where the provider offers one
- each venture repository's merged pull requests and deployments
- the Azure Activity Log export, matched against the executor receipts that `change.applied` and `change.failed` record

The executor fetches each feed and stores what it returns: the connector's adapter builds the window read on its `effects_feed` operation, each page has its `provider.called` row first, and one `effects.read` event records what the window lists. A launch connector whose adapter cannot read a window yet answers a gap that the job reports, as [`LAUNCH_GAPS`](../../packages/audit/reconcile.ts) lists, never an unexplained effect. A live connector the executor has not read is a gap too. The audit job, which is independent of `control`, matches each provider effect to a `provider.called` row and its receipt. An effect with no match records `effect.unexplained`. `control` then opens a P0 task for the Controller, places a treasury hold on the entity's new commitments, and alerts the owner. The Controller releases the hold once the cause is found and recorded, or the owner does. An `effect.unexplained` stays open until a treasury hold placed on its entity after it is released. The watchdog's `audit` check and the console's audit view read open the same way, through `auditOpen` in `packages/control/loop/store.ts`. PR-09c builds the alert and the hold. The P0 task for the Controller, and the `audit` hold on `audit.chain_broken`, are not built yet. A change the owner made in the Azure portal is not unexplained, but it is listed in the owner's weekly batch, so the owner confirms each one. A connector without an effects feed records why in its manifest, and the review that takes it live sees that.

## Agent transcripts

A transcript is one agent session's whole record, as the CLI emits it: the briefing, every model message, every tool call and its result, usage, and the final result.

- **Capture.** The `runner` streams the session's machine-readable output to the transcript store as the session runs. For Claude Code that is `--output-format stream-json --verbose --forward-subagent-text`, per [headless mode](https://code.claude.com/docs/en/headless.md). The last flag matters: without it, subagents' text and thinking are left out, and only their tool calls appear. The runner also passes `--no-session-persistence`, so no second copy stays on the runner's disk. Claude Code would otherwise keep one for 30 days by default, per [sessions](https://code.claude.com/docs/en/sessions.md). Codex runs as `codex exec --json --ephemeral`, which streams its events as JSON lines and keeps no session file. Its documentation could not be reached from the build environment, so PR-12 took those flags from Codex's source on 7 December 2026. The runner's [live runbook](../../packages/runner/README.md#live-runbook) confirms the flags of both tools on the installed versions and shows that each stream holds every tool call.
- **Contents.** The redactor in gate G-25 removes secrets and card fields before the write. Customer personal data stays, because the transcript exists to show what the agent saw. That is why transcripts are kept 30 days and read by so few roles.
- **Integrity.** The transcript's SHA-256 and size go in `agent_run.finished`. A run whose transcript does not store fails, and its result is not accepted. The hash stays in the trail after the transcript is deleted, so the trail still proves what ran.
- **Retention.** Each transcript is a blob version with its own time-based retention of `audit.transcript_retention_days`. Until then nobody can delete it. Azure's lifecycle rules cannot delete blobs under an immutability policy, per [lifecycle management](https://learn.microsoft.com/azure/storage/blobs/lifecycle-management-overview#known-issues-and-limitations), so a daily purge job deletes each transcript on day 30 and records `transcript.purged`.
- **Legal holds.** `control` records `transcript.held`, and the audit job applies the legal hold to the blob version, for a transcript that is cited by an open compliance case, an S1 incident, a customer dispute, an owner exception or an independent reviewer's audit. Compliance, the independent reviewer and the owner can also place one with `submit`. When the last hold on a transcript is released, `transcript.released` is recorded, and the purge job deletes it if its 30 days have passed.
- **Who reads them.** The owner can read any transcript in the console. The independent reviewer can read the transcripts its audits and challenges cite, and Compliance can read those its cases cite, through `query`, labeled `untrusted`. The fixture job reads the transcripts chosen for evaluation sets, as the next item says. No other role or job reads transcripts. Every read records `transcript.viewed`, with the reader and the reason. `control` records each citation in `transcript_citation` when a compliance case or a challenge cites a run, and the read takes the reader's title from its role and its permission from that table, never from the caller. The independent reviewer's audit has no record yet, so a citation by an audit is refused by name until it does.
- **Evaluation fixtures.** A transcript chosen for an evaluation replay set under gate G-36 is copied by the fixture job, deterministic code, into a fixture within its 30 days, with every customer's personal data replaced by synthetic values. A fixture never holds a real customer's data.
- **Customers are told.** Each venture's privacy notice says that support conversations are kept in agent transcripts for up to 30 days, and longer under a legal hold. The privacy check in the [launch gate](11-legal-compliance.md#launch-gate) covers it.

Builder sessions are not runtime agents. Their record is the pull request, and each commit names the builder session in its trailer.

## Where the records live

Two storage accounts sit in their own resource group. The owner creates them at bootstrap, and builders deploy their settings from `infra/audit/`. Like the dead-man's switch, they sit outside every change plan, and no runtime identity can change them.

| Account and container | Immutability | Retention | Written by | Read by |
|---|---|---|---|---|
| audit, `accounting` | container-level time-based policy, locked | `audit.accounting_retention_days` | the audit job, which can only create blobs: accounting segments, general-chain checkpoints and monthly close packages | the audit job, the Controller's close, the owner |
| audit, `general` | the same | `audit.general_retention_days` | the audit job, which can only create blobs | the audit job, the owner |
| audit, `insights-activity-logs` | the same, with protected append writes, because the export appends to its hourly blobs | `audit.general_retention_days` | the Activity Log diagnostic setting, which names this container itself | the audit job, the owner |
| transcripts, `runs` | version-level, a locked 30-day default for every version, legal holds per version | `audit.transcript_retention_days` | the `runner`, through its own identity, which can only create blobs | `control` for permitted reads, the fixture job and the owner. The audit job sets and clears legal holds and purges. |

Every policy is locked, because an unlocked one can be shortened or deleted, and its blobs with it. Locking cannot be undone. Once the `accounting` policy is locked, those blobs and their account stay for the full 7 years. That is the point of locking, and it is why the retention is an owner decision. Microsoft recommends locking a policy within 24 hours of testing it. PR-09c tests the behavior in `dev` under a policy locked at one day, the minimum. PR-18 creates the production policies and locks them before the first live pilot.

## Cost

East US list prices from the Azure Retail Prices API, read on 29 November 2026: hot LRS block blob storage at $0.0208 per GB-month, and write operations at $0.05 per 10,000.

| Item | Launch estimate | Monthly cost |
|---|---|---|
| Segments | 96 writes a day, about 2,900 a month | about $0.02 |
| Events | 50,000 events a month at 1 KB: the general chain holds about 0.6 GB at a time, and the accounting chain, the smaller one, at most about 4.2 GB after seven years | under $0.10 |
| Transcripts | 3,000 runs a month at 200 KB compressed, about 0.6 GB held at a time | about $0.03, writes included |
| Activity Log export | hourly blobs | a few cents |

The total stays under $1 a month at launch volume. Immutability adds no capacity charge, per [immutable storage](https://learn.microsoft.com/azure/storage/blobs/immutable-storage-overview#pricing). The costs go in the Azure resources connector manifest's `price` field.

## Policy

The `audit` section of `spec/policy/operating.launch.json`:

| Key | Launch value | Means |
|---|---|---|
| `segment_minutes` | 15 | how often events are anchored, and so the longest stretch reconciliation alone covers |
| `verify_interval_hours` | 24 | how often the whole chain is checked against the segments |
| `reconcile_interval_hours` | 24 | how often provider records are matched against the trail |
| `accounting_retention_days` | 2557 | how long accounting events and the monthly close packages are kept. Owner decision O-20. |
| `general_retention_days` | 365 | how long the rest of the trail and the Activity Log export are kept. Owner decision O-20. |
| `accounting_event_types` | treasury, bank feed, obligation, ceiling, reservation, suspense, envelope, settlement, subscription, financing, journal and period events, and `treasury.rejected` for a treasury input the rules rejected | the event types kept as accounting records, besides every event of a money action |
| `transcript_retention_days` | 30 | how long transcripts are kept. Owner decision O-19. |

`node spec/policy/check.ts` refuses an accounting retention above Azure's 146,000-day maximum, retentions that do not run transcripts, then general, then accounting, a segment interval longer than the verify interval, and an accounting event type that the domain model does not define.

The rules in this document are gates G-68 to G-73 in the [gate register](15-gates.md).
