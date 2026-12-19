# Security, containment and owner control

The security model rests on one rule. Untrusted content can inform an agent, but it can never choose a destination, a payee, a recipient or a scope. The rest of this document applies that rule to each boundary.

## Trust boundaries

| Process | Network egress | Credentials | Can change |
|---|---|---|---|
| `runner` | the plan providers' endpoints, `control`, and the transcript store, create-only. Developer, designer and QA sandboxes reach only their venture's project on the internal GitLab, with a project access token, and package registries. QA sandboxes also reach their venture's preview and live hosts. | the plan accounts' session tokens, per [ADR 0004](adr/0004-runtime-on-plan-usage.md), and a managed identity that can only create transcript blobs | its task notes, artifacts, agent runs, transcripts, and the plan usage ledger: plan account and plan usage rows, and each simulation run's result. It submits action requests to `control`. |
| `control` | the database, and the transcript store, read-only, for the reads that [audit](17-audit-and-transcripts.md#agent-transcripts) permits | capability signing key, and the unsubscribe key that checks the link in each outbound message (G-50) and a new contact's confirmation link (G-23) | lifecycle rows, money tables, decisions, as [who writes each table](#who-writes-each-table) lists |
| `executor` | the allowlisted endpoints of each live connector, and, while `M365_TENANT` is set, `login.microsoftonline.com` for the token request of the [mail transport](08-connectors.md#microsoft-365-mail), which no manifest names | provider credentials, one vault scope per business, and the unsubscribe key, which signs each outbound message's unsubscribe link and, through a key derived from it with HKDF, a new contact's confirmation link | receipts, external transactions from provider answers and feeds, inbound mail with its delta cursors and subscriptions, and a capability's `claimed_at`, as [who writes each table](#who-writes-each-table) lists |
| `console` | `control` only | the owner's session | nothing directly |
| `brain` | Entra ID's public signing keys at `login.microsoftonline.com`, to check that each request comes from `control`. No brain text leaves it. | none. It answers only a token from `control`'s managed identity. | its own index directory |
| GitLab VM | the company subnets that need it, inbound. Outbound only to package mirrors for updates and to its backup container. No public address. | its own instance secrets, backed up to Key Vault. The executor holds two standing credentials, each a group access token scoped to one group, so neither reaches the other's projects. The automation token is the Owner of the `ventures` group, with the `api` and `create_runner` scopes. The library token, `platform/gitlab-library-token`, is a Maintainer of the [`library` group](19-company-library.md#design-and-code) with the `api` scope: it creates and protects version tags there, and its Maintainer role could also unprotect a tag, which no manifest route does. `check()` refuses a library call that carries any other credential. | repositories, merge requests and CI state |
| `audit` | the database and the two audit storage accounts only | its own managed identity: create-only on the trail's containers, read on the Activity Log export, legal holds and deletes on transcripts, which immutability blocks until their retention ends. After a restore it may call `restore_events()`, and when general segments expire, `purge_general_events()`. | segments, its own events, legal holds, transcript purges, general-chain purges, `write_freeze.frozen` around a restore, and rows rebuilt from segments |

Each process has its own Postgres role and its own Entra managed identity. Development and production use separate databases, vaults and identities. Development uses provider test modes only, such as processor test keys.

The executor process, `packages/executor/main.ts`, reads its own secrets from the vault. It does not start when the vault refuses one of them, or refuses a live connector's credential (G-26). A Key Vault secret is named `<connector>--<ref>`, with each character a Key Vault name does not allow replaced by a hyphen, and it must carry the `environment` tag of the executor that reads it. The executor recovers every claimed capability before it takes another. Its internal port, which only `control` calls, answers only a request that carries the internal key, and signs each answer with an HMAC-SHA256 of its route and body under that key. `control` refuses an answer that is not signed. The port serves:

- the executor's egress list at `/egress`, built from the live connectors' manifests and, when the company GitLab is set, from the compute, deployments, container apps and releases manifests. No code enforces it, and it does not hold the mail transport's token host, which the table above names
- the deployer, at `/deploy/preview`, `/deploy/ci`, `/deploy/fix`, `/deploy/install` and `/execute`. A preview names the venture's live `azure-containerapps` connector, and a venture without one gets `no_connector`.

The executor runs treasury's [recheck](05-treasury.md#recheck-before-execution) inside the transaction that claims a capability, so it reads what treasury's state loader reads: `treasury`, `envelope`, `ceiling`, `obligation`, `reservation`, `business` and `policy_version`, and of `event` only `seq`, `type`, `entity` and `payload` of `suspense.opened` and `suspense.cleared` events, which the loader needs to find open suspense items. It also reads the `backfill.truncated` events it appends, so the processor's receiver records a payout's items cut once, and the `backup.finished` events it appends, so a restarted executor counts a self-hosted tool's backup day from the last backup ([the internal GitLab](18-venture-infrastructure.md#the-internal-gitlab)), and the `release.deployed` and `release.rolled_back` events it appends, so a rollback finds its release's app and named rollback and a replayed rollback sends nothing ([releases](16-objectives-and-delivery.md#releases)). A column grant limits the columns, and row-level security on `event` limits the rows: `office_executor`'s policies admit those six types, and `office_control`, `office_console` and `office_audit` each read every row. A role with no policy reads no row of `event`. The owner is exempt, so the owner's functions, such as `append_event()` and `restore_events()`, read the whole log, and row security is never forced on the owner. It also calls `lock_chain_heads()` before it writes a receipt that has no event of its own.

### Who writes each table

Each process role writes only what this table says. `packages/db/grants.json` grants it. Gate G-21 derives each process's writes from this table, its writer and its "only" columns, and fails unless `grants.json` grants exactly those, on columns the migrations create. It then tests every cell against the database. A process updates only the columns listed. A signed record is never updated, and neither is a column that a signature or an approved digest covers. A change to one is a new row. The console writes nothing. An owner command, such as signing a policy version or a standing authorization, goes to `control`, which writes the row with the owner's signature in the same transaction as its event. A table that nobody updates has no column that a documented change sets yet, and the pull request that adds one adds it here.

| Table | Inserted by | Updated by |
|---|---|---|
| `entity` | `control`, on the owner's command | nobody |
| `business` | `control`, when the CEO moves a funded pitch into Incubate | `control`, only `state`, through the business lifecycle |
| `environment` | `control`, when a business is incubated | nobody |
| `policy_version` | `control`, on the owner's console command, with the owner's signature | nobody. A policy change is a new version. |
| `role` | `control` | nobody. A role is a stable identity. |
| `delegation` | `control`, with its signature | nobody. A change is a new version. |
| `task_type` | `control`, when it loads the task-type registry, and the mail connector's `openTasks` for the two mail task types outside the registry, per [task types](14-operating-loop.md#task-types) | `control`, only `reusable_kind` and `result_kind`, as it loads the registry. A task type's level is per business, in `task_type_state`. |
| `task` | `control` | `control`, only `state`, through the task lifecycle. When triage changes a ticket's owner, a trigger moves that ticket's own live P0 task to the new owner, and no other task. A follow-up's `assign` or `extend` action moves its own task's owner or deadline through a trigger on `followup_action`. |
| `agent_run` | `runner`, only `id`, `task`, `role`, `entity`, `tool_key_sha256`, `sandbox` and `tools`, when a session starts | `runner`, only `finished_at` and `transcript_sha256`, once, when the session ends. A trigger refuses any later change. |
| `plan_account` | `runner`, for each plan account the owner signed in | `runner`, only `used_bps`, `week_resets_at`, `paused_until`, `removed` and `reported_at`, from what each tool reports. A trigger refuses any change to `removed` once it is set, for every role but the migration owner, `office_owner`, which owns the table and can disable the trigger. |
| `plan_usage` | `runner`, when it places a run on an account | `runner`, only `used_bps`, once, when the run finishes. A trigger refuses any later change. |
| `task_report` | `control`, when the `report` tool attaches an artifact or a result to a task. Migration 0039's `task_report_now` trigger sets its time to the database's clock, whatever a write names. | nobody |
| `task_type_state` | `control`, when a task type first runs in a business, or in an entity outside any business | `control`, only `level`, `level_runs`, `level_accepted`, `incident`, `runs`, `accepted`, `usage_bps` and `changed_at`, as it judges each run and moves the task type on the [ladder](14-operating-loop.md#the-automation-ladder) |
| `task_acceptance` | `control`, when it judges a run's result, or records a person's acceptance of a task. Migration 0039's triggers refuse an accepted row for a `reusable_kind` type without a valid library search record (`task_acceptance_reuse`, G-81), and for a `gm.library_update` task until the venture's newest instance is at its version (`task_acceptance_library_update`, G-83) | nobody |
| `adhoc_work` | `control`, when it opens an `adhoc` task | nobody |
| `backfill_run` | `executor`, when the feed cycle's processor backfill finishes | nobody |
| `action_request` | `control`, when an agent submits a request through its tools | `control`, only `state`, through the action request lifecycle. The digest and the action never change. |
| `standing_authorization` | `control`, on the owner's console command, with the owner's signature | nobody. A change is a new authorization, and each lapses at its `expires_at`. |
| `owner_passkey` | `control`, only `entity`, `credential_id`, `act` and `document`, on the owner's console command, with the signature of the owner key or an enrolled passkey. The database numbers each row in `seq`, so control reads the rows in the order it wrote them, and a copy of a signed removal lands after the original. | nobody. A removal is a new row. |
| `decision` | `control`, with the approver's signature | nobody |
| `capability` | `control`, when it signs one | `executor`, only `claimed_at`, in the transaction that records `provider.called` |
| `ceiling` | `control`, when a tranche or a cap is set | `control`, only `used_cents` and `limit_cents`, as reservations draw on it and release it, and when its cap is set again. A new tranche or cap is a new row. |
| `treasury` | `control`, when it opens an entity's treasury | `control`, only `cleared_cents`, `reserve_share_cents`, `limit_basis_cents` and `feed_as_of`, in the transaction that applies a treasury event |
| `envelope` | `control`, when it opens an entity's treasury | `control`, only `remaining_cents` and `cut_cents`, as reservations draw on it and rebalancing moves it |
| `treasury_key` | `control`, once per treasury input, with the event that records its outcome | nobody |
| `reservation` | `control` | `control`, only `state` and `settled_cents`, when it settles or releases |
| `obligation` | `control` | `control`, only `closed_at` |
| `external_transaction` | `executor`, from a provider's answer to a call or from its feed | nobody |
| `receipt` | `executor`, after each provider call | nobody |
| `mail_message` | `executor`, from a mail connector's delta answers | `control`, only `task`, when it opens the message's task |
| `mail_cursor` | `executor`, when a delta round completes or stops at its page limit | `executor`, only `deltatoken`, `skiptoken` and `updated_at`, when the next round does |
| `mail_subscription` | `executor`, from Graph's answer when it creates a subscription | `executor`, only `expires_at`, when it renews one |
| `mail_suppression` | `control`, when a recipient confirms an unsubscribe link with a POST. A GET only shows the form. | nobody. G-50 refuses a send to it. |
| `customer_contact` | `control`, only `business`, `customer`, `address`, `state`, `recorded_at`, `confirmed_at` and `confirmation_sha256`, when a customer gives a contact: the first as `confirmed`, and any other address, one on file before included, as `pending` with its confirmation body's SHA-256, which no other row shares. The database numbers each row in `seq`, so rows recorded at one instant keep the order control wrote them in. A row is never removed, so the table is each customer's history, ordered by `recorded_at`, then by `seq`. | `control`, only `state` and `confirmed_at`, when the customer confirms it through the old contact, by a POST to the link while it is the latest contact. A GET only shows the form. |
| `mail_body` | `control`, when PR-12's `mail.send` tool submits a drafted reply or message, or when it records a pending contact's confirmation body, keyed by the body's SHA-256 | nobody. Another body is another row. |
| `mail_set_aside` | `executor`, when it or Postgres refuses an inbound message's data, with the reason, so its delta round and cursor are still stored | nobody |
| `compliance_case` | `control` | `control`, only `state` and `review_on` |
| `hold` | `control` | `control`, only `released_at` and `released_by`, when a role with `hold.release` for its class releases it. A trigger refuses the role whose request it blocks. |
| `approval_hop` | `control`, when it routes or escalates a request | nobody. An escalation is a new hop, and the hop cap is 4. |
| `challenge` | `control`, when the challenger records its challenge of a material decision | nobody |
| `decision_citation` | `control`, with its decision | nobody |
| `vendor` | `control`, when the owner creates the vendor's account and `control` verifies it | nobody |
| `vendor_quote` | `control`, from the vendor's price API or billing page through the executor, or from the owner | nobody. A new quote is a new row. |
| `payment_details` | `control`, from the owner when the vendor's account is created, and under an owner-approved `vendor.update_payment_details` decision | nobody. A change is a new row, usable 72 hours after its approval. |
| `owner_decision_record` | `control`, on the owner's console command, with the owner's signature | nobody. A change is a new version. |
| `connector` | `control` | `control`, only `state`, through the connector lifecycle |
| `experiment` | `control`, when the test is registered | `control`, only `graded_by`, `observed`, `passed` and `graded_at`, once, when the independent reviewer grades its raw results. Its hypothesis and thresholds are fixed. |
| `evaluation` | `control` | nobody |
| `owner_exception` | `control` | `control`, only `cleared_at` |
| `cycle_run` | `control` | nobody |
| `improvement_item` | `control` | nobody |
| `staffing_request` | `control` | nobody |
| `objective` | `control` | `control`, only `state`, `approved_by`, `reason`, `started_at` and `decided_at`, through the objective lifecycle. A trigger refuses `achieved` or `missed` unless the metric at the deadline says so. |
| `key_result` | `control`, while its objective is a draft | nobody. Its metric is registered. |
| `ticket` | `control` | `control`, only `state`, `severity`, `breaks`, `owner_role`, `due_at`, `claimed_by`, `pull_request`, `released_in`, `verified_by`, `verified_on`, `duplicate_of`, `reason` and `p0_task`, through the ticket lifecycle. A trigger keeps `fixers`, so a fixer cannot verify the fix. |
| `change_plan` | `control` | `control`, only `state`, as the board decides, treasury reserves, the plan is delegated and the executor's result comes back |
| `change_vote` | `control` | nobody. A seat votes once per digest. |
| `change_review` | `control` | nobody |
| `infra_grant` | `control` | nobody. A plan is delegated once. |
| `change_attempt` | `control`, committed before it calls the executor's applier for a resource | `control`, only `started_at` and `withdrawn_at`, so an attempt whose call the applier's check at the provider call stopped before it went is withdrawn, and a retry starts it again |
| `change_result` | `control`, once per resource, and only for the resource's `change_attempt` of the same plan | nobody |
| `followup` | `control`, in a watchdog pass | `control`, only `acting_role`, `level`, `held_since`, `due_at`, `acted_until` and `closed_at`, through the [follow-up rules](14-operating-loop.md#accountability). A trigger keeps a closed follow-up closed and moves it up one level at a time. |
| `library_item` | `control` | nobody |
| `provisioning_plan` | `control`, when its checks pass | `control`, only `state`, when the venture's teardown starts |
| `subscription` | `control`, through treasury, in the transaction that reserves its purchase (G-75) | `control`, only `renews_on`, `state`, `ends_on`, `last_used_on`, `review_task`, `cancel_task`, `cancel_closed_on`, `owner_role`, `vendor`, `plan_name`, `seats`, `unit_cents`, `billing_period`, `cancellation`, `notice_days`, `data_classes`, `terms_case`, `item_kind`, `on_no_decision`, `provisioning_plan`, `step` and `registered_at`. A trigger allows only the lifecycle's moves and writes the register's fields once. |
| `journal_entry` | `control` | nobody. A correction is a reversal and a new entry. |
| `posting` | `control`, with its journal entry | nobody |
| `account` | the migrations, with the launch chart of accounts | nobody. A new account is a new migration. |
| `closed_period` | `control`, when it accepts the Controller's `controller.monthly_close` result, for the month the task's input names ([ledger](05-treasury.md#ledger)) | nobody. A closed period stays closed. |
| `statement_line` | `control`, when it imports a bank statement | nobody. Its match is fixed, and its suspense item opens and clears as events. |
| `processor_event` | `executor`, from a merchant processor webhook whose signature it verified, or from the processor's own events list when the backfill reads what no webhook brought after a stop, with a payout's items from the processor's balance transactions once the processor reconciled the payout | nobody. A second delivery of an event changes nothing. |
| `processor_posting` | `control`, with the ledger entry it posts from a processor event | nobody. Each event posts once. |
| `holdback` | `control`, with the treasury obligation each sale's holdback is | nobody. Its obligation's `closed_at` records the release. |
| `capability_operation` | the migrations, with each provider operation only a capability may call | the migrations |
| `tool_operation` | the migrations, with each company-tool operation the executor may record with no connector and no business | the migrations |
| `write_freeze` | the migrations, once | `audit`, only `frozen`. It sets it before it restores events, and clears it only through verification, which a trigger runs on the clearing update. |
| `event` | `append_event()`, `append_events()` for `control`, and `restore_events()` for the audit job | nobody. A trigger refuses it, even for the table's owner. |
| `chain_head` | the migrations | `append_event()`, `append_events()` and `restore_events()` only |
| `event_type` | the migration runner, from `grants.json` | the migration runner |
| `action_kind` | the migrations | the migrations |
| `schema_migration` | the migration runner | nobody |
| `fan_out_limit` | the migration runner, from `loop.fan_out` in `spec/policy/operating.launch.json`, on every run | the migration runner |
| `staffing_allowance` | `control`, when the CEO sets a director pool, a venture's allowance or pool, or a department's allowance, a director sets a venture's inside its pool, or an approved staffing request raises one | `control`, only `pool`, `amount_bps`, `set_by` and `set_at`. A trigger refuses an amount below what the layer under it holds, or past its director's pool, a pool on a role not titled director, a change of a venture's pool not set by the CEO, and, when the transaction commits, a venture in two directors' pools on two routes. |
| `worker` | `control`, when a hire is decided | `control`, only `state`, `allowance_bps`, `task_types`, `retired_at` and `retired_reason`, through the worker lifecycle. A trigger keeps `retired` terminal and the workers inside their holder's allowance. |
| `staffing_input` | `control`, when the Controller answers a staffing consult with the numbers of the request's `StaffingFacts` snapshot, which a trigger compares | nobody |
| `metric` | `control`, until PR-15b's metric registry fills it | nobody |
| `metric_reading` | `control` | nobody. A correction is a later reading. |
| `idea` | `control`, when a research memo is imported or an idea card files it | `control`, only `stage`, `archived_reason`, `owner_minutes_override` and `business`, as the idea moves through the [pipeline](10-research-and-ventures.md#pipeline-stages), when the CEO overrides its owner-time estimate, and when it moves into Incubate and names the venture it opened |
| `forecast` | `control`, as the Controller's archive, in the transaction that makes the forecast | nobody. A trigger refuses an update or a delete, even for the table's owner. |
| `business`, the research business | `control`, in the transaction of its entity's first experiment registration. See the [domain model](03-domain-model.md#venture-lifecycle). | nobody. A check keeps its state at `incubating`, and `research` is outside `control`'s update grant. |
| `followup_action` | `control`, when the follow-up's holder or the role above records a typed action | nobody |
| `followup_turn` | nobody. A trigger on `followup` writes each role's turn when a follow-up opens, climbs or closes. | nobody. The same trigger ends a turn. |
| `venture_evaluation` | `control`, only `business`, `evaluated_at`, `verdict`, `reason`, `feed_as_of` and `windows`, each time it evaluates a venture's automatic `watch` trigger (G-42). The database stamps `tx` with the inserting transaction, and a move to `watch` names an evaluation of its own transaction, once. | nobody |
| `venture_recovery` | `control`, when the director authorizes a `watch` venture's recovery experiment, with its experiment, its treasury ceiling and its archived forecast | nobody |
| `venture_transition` | `control`, only `business`, `from_state`, `event`, `to_state`, `decided_by`, `verified_by`, `evaluated_at`, `request`, `recovery` and `at`, in the transaction of each venture move and its `venture.transitioned` event. The database numbers each row in `id` and stamps `tx` with the inserting transaction, and a trigger refuses a change to `business.state` without a row from that transaction (G-42, G-43). | nobody |
| `improvement_signal` | `control`, once per source record that shows an open improvement item's problem: the filing's own, and each repeat | nobody |
| `improvement_assignment` | `control`, when the weekly improvement review assigns an item to builders, once per item | nobody |
| `improvement_close` | `control`, once per assigned item, with its pull request and its metric's value before and after. A trigger refuses a before value read after the assignment. | nobody |
| `improvement_review` | `control`, once per weekly improvement review that ran, with its assignments | nobody |
| `chain_checkpoint` | `purge_general_events()`, for the audit job, in the transaction that deletes the general events at or below it | nobody. A trigger refuses an insert from anywhere else, and every update or delete, even for the table's owner. |
| `transcript_citation` | `control`, when a compliance case or a challenge cites an agent run. Foreign keys tie each row to its case, or to its challenge and challenger. | nobody |
| `provisioning_step` | `control`, with its plan | `control`, only `state`, `change_plan`, `owner_exception`, `action_request`, `subscription`, `reason`, `teardown` and `removal_plan`, as the step runs through its path and comes down at wind-down |
| `idea_card` | `control`, when a creative or a pattern analyst files an idea card, merged or not. The Research lead files none. | nobody |
| `pattern_card` | `control`, when a pattern analyst files one with its full not-copied list | nobody |
| `evidence_pack` | `control`, when a market researcher files one | nobody |
| `model_record` | `control`, when a quant analyst files one | nobody. A new record names the one it replaces. |
| `simulation_run` | `control`, when a simulation analyst submits a run | `runner`, only `state`, `code_version`, `inputs`, `result`, `cpu_ms`, `failure` and `finished_at`, once, when the run ends. A trigger refuses any change to a finished run. |
| `simulation_report` | `control`, when a simulation analyst files the report, with the Simulate rule's result and the test's error rates that `control` computes | nobody |
| `owner_capital_limit` | `control`, only `entity`, `field`, `value`, `set_by`, `title`, `set_at`, `reason` and `document`, when the owner's signed change or the CEO's change of a G-18 limit passes its checks. A trigger refuses a setter that is not the owner or the CEO as itself, and an owner's row that is not the document the owner signed, set at its `signed_at`, later than the field's last owner row and at most five minutes past the clock. The database cannot check the signature, so `control` reads an owner's row only while it verifies, and holds a field whose latest owner row does not for the owner to sign again. | nobody. A trigger refuses an update or a delete, even for the table's owner. |
| `owner_capital_proposal` | `control`, only `entity`, `business`, `forecast`, `commitment_cents`, `loss_cents`, `venture_committed_cents`, `portfolio_committed_cents`, `concentration`, `downside_limit_cents`, `downside_source`, `concentration_limit_bps`, `concentration_source`, `purpose`, `stop_condition`, `proposed_by` and `proposed_at`, when the CEO's proposal of more owner cash passes G-18. A trigger checks the option, the committed capital, `proposed_at` at most five minutes past the clock, and that each limit it records is the one in force with its source: the owner's latest value, else the CEO's, else the default, which must equal the field's `owner_capital_default` row. | nobody. A trigger refuses an update or a delete, even for the table's owner. |
| `owner_capital_default` | the migration runner, from `ventures.owner_capital` in `spec/policy/operating.launch.json`, on every run | the migration runner |
| `pitch` | `control`, when the Research lead files a pitch for an idea in Pitch | nobody |
| `funding_challenge` | `control`, when the independent reviewer challenges a pitch (G-28) | nobody |
| `funding_decision` | `control`, when the CEO signs a pitch fund, defer, retest or decline, with the capital memo's forecast and, for a material decision, its challenger | nobody |
| `readiness_review` | `control`, when Compliance or the Controller reviews a physical pitch's readiness plan (G-59) | nobody |
| `recovery_inventory` | `control`, in the transaction that moves a funded idea into Incubate, from each partner's checked manifest | nobody |
| `library_version` | `control`, when a role submits a version of a [library item](19-company-library.md#item-cards), as a draft | `control`, only `status`, `reviewer`, `counsel`, `approved_at`, `withdrawn_reason` and `policy_reviewer`, through the item lifecycle. A trigger allows only its moves and keeps the content and the approval fixed. Another sets its search text from its item's slug and its content as it is submitted. |
| `library_instance` | `control`, when a venture takes an approved version | nobody. A move to another version is a new instance. |
| `library_update` | `control`, with the update task a new or withdrawn version opens | `control`, only `superseded_by`, when a newer target cancels the open task of the same instance and urgency |
| `claim_retrieval` | `control`, the first claim of a UTC day that current retrieval returns, as the brain's search or read answers | `control`, only `retrievals`, counting each later return of that claim that day, for the [weekly re-verification sample](09-memory.md#review-windows) |
| `brain_rebuild` | `control`, one row per scope after each nightly rebuild, with its chunk count and build time (G-47) | nobody |
| `library_search` | `control`, as it serves a [library search](19-company-library.md#reuse-before-you-create), with its caller, run, query and hits. Its `library_search_now` trigger sets its time to the database's clock, whatever a write names. | nobody |
| `ci_result` | `executor`, when it reads a venture commit's pipeline on the internal GitLab, with its green verdict | nobody |
| `preview_check` | `control`, when a QA worker of the venture records its release check of a commit on the preview revision | nobody |
| `synthetic_run` | `control`, when the hourly synthetic check runs, with the ticket a failure filed, the release it rolled back, and in `release` the live release the run checked | nobody |
| `fix_merge` | `executor`, when it reads a ticket's fix merge request on the internal GitLab for a release commit, with whether it is merged into that commit and its `merged_at` | nobody |
| `offer` | `control`, when the launch gate's run passes an offer, once per business and offer digest, with `offer.registered` | nobody. A changed offer has a new digest and is a new row. |
| `launch_test` | `control`, when a venture's GM records a launch test and `control` finds the event that proves its area, once per business and area, with `launch.tested` | nobody |
| `entity_postal_address` | `control`, when the owner records the entity's postal address for the mail footer | nobody. A new address is a new row, and the latest holds. |
| `mail_identity` | `control`, when a venture's sender on its authenticated domain is named, with the disclosure `control` renders from the library's template | nobody. A new sender is a new row, and the latest holds. |
| `mail_footer` | nobody. A view of each business's latest `mail_identity` row and its entity's latest `entity_postal_address`, and the only one of the three `executor` may read. | nobody |

## Untrusted input

Inbound mail, web pages, attachments, vendor documents, reviews and marketplace data enter as evidence with a source and the label `untrusted`. Agents can read them and cite them. They cannot turn them into authority.

- An action request names registry ids, not raw values. A mail action names a customer id or a lead id. A purchase names a vendor id. A refund names a charge id.
- `control` resolves each id from a registry that no agent can write: the customer registry, the vendor registry, the processor's charges. The digest covers the resolved values. See [authority](04-authority.md).
- A vendor enters the vendor registry when the owner creates its account through an owner exception and `control` verifies the account at the provider. A role that finds a new vendor opens that exception. The vendor's dated quote is a registry field that `control` records from the vendor's own price API or billing page, through the executor, or from the owner when the account is created. G-13 checks purchases against it. Terms and reliability notes are claims in the venture's `vendors/` directory in the brain.
- The one free-text recipient is the sender of an inbound lead. A reply to a lead may carry only public or business-internal data.
- A message that asks to change a payee, a contact or a scope opens a compliance case. It never changes the registry.
- An agent's tools are typed requests and records submitted to `control`, decisions on items `control` routed to the agent's role, read-only queries, consults and reports. No tool executes anything.

## Capabilities

A capability is a signed permission to execute one approved digest.

- `control` signs it with Ed25519. It names the digest, the reservation, the business, a nonce and an expiry of at most 10 minutes.
- The executor recomputes the digest from the request and rejects a mismatch.
- The executor records the nonce in a unique column before the call, so a capability runs once.
- The executor checks holds and the owner stop again immediately before the provider call.

## The owner's signature

Policy versions, delegations, standing authorizations, the owner decision record and changes to the owner's passkeys carry the owner's signature. It is a raw Ed25519 signature under the owner key, or a WebAuthn assertion from one of the owner's passkeys whose challenge is the SHA-256 of the record's canonical body.

- The owner key is the root. A passkey counts only once an enrollment of it is signed by the owner key or by a passkey already enrolled. The operator signs the first passkey's enrollment with the owner key. The owner's current passkey signs each later one in the console.
- A record keeps verifying while the passkey that signed it stays enrolled, so adding a passkey changes no record signed before it.
- Removing a lost or compromised passkey is an owner-signed record, signed by the owner key or any enrolled passkey. From then on the removed passkey verifies nothing, including records it signed before, and it never returns. `control` checks the owner decision record again at start, so the owner signs that record again with another passkey before removing the one that signed it. Policy versions and standing authorizations that `control` already recorded stay in force.
- `control` stores each enrollment and removal in `owner_passkey` with its event, and checks every signature in that table again whenever it reads it. A row nobody signed counts for nothing: it adds or hides no passkey, and never stops a signed enrollment or removal from taking effect.
- The owner's passkeys belong to one entity, as `owner_passkey` keeps them. An enrollment is `{ credential_id, entity, origin, public_key, rp_id }` and a removal is `{ credential_id, entity, removed_at }`. `control` refuses one that names another entity, and a copy of one in another entity's rows adds or hides no passkey there. A document stored before documents named their entity counts for nothing. Only development databases hold such documents, and the owner enrolls the passkey again the way the first is enrolled. A removal stored then counts for nothing too, so the owner key can enroll the passkey it removed again, and the owner removes that passkey again with a removal that names the entity.

## Secrets and payment data

- Machine credentials and OAuth refresh tokens live in Azure Key Vault, one scope per business. Only the executor's identity for that business can read the scope.
- Access tokens stay in executor memory. They are never written to the database, the vault or a log.
- Card numbers never enter the system. The executor uses the processor's hosted or tokenized checkout.
- Traces and logs redact secrets, card fields and customer personal data before storage. Agent transcripts redact secrets and card fields, and keep customer personal data for their 30 days under the access rules in [audit](17-audit-and-transcripts.md).

## Provider accounts belong to the owner

Every provider account is created by the owner. This rule closes the path where an agent's mailbox receives a provider's password reset. Two exceptions apply. Agents may choose and buy a virtual mailbox under O-11, and the owner completes its identity steps. The bank token is held by the CEO and the Controller under O-12, as [treasury](05-treasury.md#payment-rails) describes.

- The account's login and recovery email is an owner-held address outside every agent's mailbox scope.
- The owner enrolls MFA with a passkey or hardware key, and keeps recovery codes in an owner-controlled password manager with offline recovery.
- Agents get API tokens or OAuth app grants, scoped to one business, and nothing else.
- The account directory records, for each account: provider, business, the owner login, the machine identity, the recovery email, the renewal date, the vault reference and `owner_recoverable_verified_at`. An account without that date cannot back a live connector. Open: no per-account directory table exists yet. A connector's manifest carries the entry per provider, and the `launched` guard counts a venture's pending partner as verified once the venture has a live connector at that provider, which G-24 allows only with the date ([funding and incubation](10-research-and-ventures.md#funding-and-incubation)).
- If a later milestone automates vendor signup, the signup ends by moving the login and recovery email to an owner address and enrolling owner MFA. Until both are verified, the account is flagged not owner-recoverable.

## Microsoft 365 isolation

- Owner and recovery mailboxes live outside the tenant that agents' apps can reach. There is no fallback: Microsoft's application RBAC documentation says "Exclusive management scopes don't restrict app access."
- The owner creates shared mailboxes by hand at launch. There is no automated Exchange provisioner, because a provisioner with organization-wide write can tag any mailbox into a business's scope.
- Each business gets its own Entra app registration. Exchange RBAC for Applications grants it `Mail.Read`, `Mail.ReadWrite` or `Mail.Send` only over a management scope keyed to a custom attribute. Only the owner can write that attribute.
- The isolation scan denies by default. The tenant is dedicated to the portfolio, and the owner and recovery mailboxes live outside it. Any app may hold an application permission on Microsoft Graph or on Office 365 Exchange Online only if it is one of the scan app's six reads listed below. The scan checks this with an allowlist of those six permission ids: any other application permission fails, read or write, whichever app holds it, and so does any id its resource does not list. A business's app needs none, because Exchange RBAC for Applications grants it its mail roles over its own scope. A tenant-wide grant adds to those RBAC grants and defeats the scope, and a write can give an app such a grant or move a mailbox into another business's scope. Each name rule missed a member of a class: three rounds of blocklists missed writes, the last being Lifecycle Workflows, whose "Update user attributes" task writes `extensionAttribute1`, Exchange's `CustomAttribute1`, the one property a business's scope filters on, and a rule that passed any read let through reads of another business's message metadata (`ExchangeMessageTrace.Read.All`) and mailbox content (`Calendars.Read`, `Contacts.Read`). A permission is judged by its id; the name its resource gives the id only appears in the report.
- No service principal holds any Entra role, built-in or custom, or is eligible for one in PIM, directly or as a member of a role-assignable group, at any scope. A PIM eligibility listing the tenant refuses with 403 counts as no eligibilities only when the tenant's subscriptions, other than LockedOut ones, include neither Microsoft Entra ID P2 nor Microsoft Entra ID Governance; otherwise, or when that licence read fails, it leaves the result unknown. A group member that is not a user counts as an app, whatever its type. No app owns a role-assignable group or is eligible in PIM for Groups to join or own one, since any such group can be given a role. A principal the scan cannot read leaves the result unknown.
- Exchange RBAC for Applications grants are independent of Entra's, so the Graph scan cannot see them. Every Exchange application role reaches mail or other mailbox content, such as calendars, contacts and mailbox settings, so each counts. No app but the business's own holds an Exchange application role that reads mail or other mailbox content over the business's mailbox or over the whole organization, no app holds an Exchange management role, and the business's own app reaches mail or other mailbox content only through its own management scope, which holds its mailbox alone. Another app's role passes only when Exchange reports it out of scope, as a documented false, through a scope that filters on `CustomAttribute1` alone; one scoped to an administrative unit, or to a scope the script cannot judge, fails. Two tests of one app and mailbox count as the worse of the two, and a permission list the script cannot read leaves the result unknown. The operator's PowerShell only exports the cmdlets' output; the isolation script makes every one of these decisions, so each is tested.
- The isolation test runs at bootstrap, after every scope change and weekly. Its scan app holds only `Application.Read.All`, `RoleManagement.Read.Directory`, `Member.Read.Hidden`, `GroupMember.Read.All`, `PrivilegedEligibilitySchedule.Read.AzureADGroup` and `LicenseAssignment.Read.All`, all read-only. Business A's app reads A's mailbox and is denied B's mailbox, the owner mailbox and the recovery mailbox.
- A reply leaves a draft in the shared mailbox until it is sent. A reply that ends unsent deletes only the drafts whose Graph answer shows the reply's key, so a person's draft is never touched. The draft update stamps the key, because Graph v1.0 documents no `createReply` body that could. Before the stamp lands, the executor knows the draft only by the id `createReply` answered, which the call's receipt records; a reply that ends unsent after that answer, whether the update was refused, its answer lost, or the process died, deletes that draft by its id and no other. A draft whose `createReply` answer never reached the executor carries neither key nor id, so nothing searches for it: it stays unsent in Drafts, addressed by Graph to the sender's Reply-To, the final receipt names it as residue, and control opens a `mail.draft_left` task for the business's GM to delete it. A `createReply` that Graph refuses with a 4xx made no draft, and a reply that never sent a call left none, so neither runs a cleanup or opens a task. The transport sends each request once and never resends a POST such as `createReply`, because Graph keeps no idempotency key and a second draft would carry neither key nor recorded id. When no Sent Items lookup answers, the reply stays ambiguous and nothing is deleted, since it may have been sent; a receipt names the drafts it may have left, and control opens the same task, one per reply however many recoveries name the drafts again. The business's reply connector is held until the [live reply test](../runbooks/m365-bootstrap.md#4-live-reply-test-once-per-business-at-launch) shows that its tenant keeps the update's key.
- App permission changes take between 30 minutes and 2 hours to apply, per the same page. The isolation test runs at least 2 hours after a scope change, or uses `Test-ServicePrincipalAuthorization`.

## Browser automation

- The executor uses provider APIs first.
- A browser job runs only where the provider's terms allow automated access. The connector manifest records that permission with a link to the clause.
- Each job gets a disposable profile, a destination allowlist, no route to internal networks, sandboxed attachments and redacted traces.

## The owner stop

The owner can stop one action class, one business, one entity or the whole portfolio. The control is in the console, and a second path exists that works without the console: a CLI command against `control` that the owner runs from their own machine.

The stop runs these steps in order:

1. `control` records `owner.stop` and refuses every new capability in scope.
2. The executor switches to stop mode. It accepts only capabilities for the stop runbook: pause customer billing and void its open invoices, pause ad campaigns, cancel scheduled sends. A paused subscription still retries invoices created before the pause unless they are voided. The owner chooses per business whether billing pauses or delivery continues to honor what customers paid for.
3. The executor checks the stop flag before each provider call and between the steps of a long call. An in-flight call that cannot be stopped is recorded as residual exposure.
4. For a portfolio or entity stop, `control` disables the executor's service principals, removes their role assignments, scales the executor apps to zero, and revokes provider grants that the provider lets it revoke. Disabling a principal stops new tokens. Tokens already issued stay valid until they expire: 60 to 90 minutes for app tokens, and managed-identity tokens can stay cached for about 24 hours. Scaling to zero removes the processes that hold them.
5. `control` opens an owner exception for each step only a person can do, such as freezing the card at the issuer, with a deep link.

The stop's exit test fails on any provider charge or authenticated call after the stop timestamp other than stop-runbook actions. It reads executor receipts and, where available, the provider's own logs. Reporting residual exposure does not pass the test.

`owner.resume` reverses the stop scope by scope. Writes resume only after reconciliation shows no unexplained difference. Billing restarts only with the owner's approval. A billing pause names the stop it was made for, the earliest in force that covers it, and runs while any stop in force covers it, so nothing charges while one is in force and no pause lands after the `owner.resume` that lifts the last of them. A billing pause no stop made gets no resume. For each billing pause a stop made that the lifted scope covers and that no stop in force still covers, `control` opens a `billing.resume` action request that lists each subscription the pause wrote to, unless Stripe answered that every write to it did not land, with the `pause_collection` it had before the last write that may have landed, from that write's `provider.called` row. While a stop in force covers the pause, none opens and a submitted one is refused. It is not a stop-runbook action, so a stop placed later over the business blocks it. The owner has 7 days to approve it. One whose window or approval passes before it runs moves to `expired`, and `control` opens a fresh one for the same pause, at the next `owner.resume` that covers it, when treasury would reserve it, or when it is issued. A resume whose run ends with subscriptions it did not restore, or could not tell, such as one a stop placed during its run halted, names them in its receipt, and the next `owner.resume` that covers the pause opens a fresh one for exactly those. A pause has at most one resume that may still run. Once the owner rejects one, a second return of the same field included, a submitted one is refused, so no agent asks again and the pause stays as the owner left it. While a returned one stands, a submitted one is refused unless the returned one's requester resubmits it as a `billing.resume` of the same pause. A request of another kind, or for another pause, that names it in `resubmits` leaves it standing. The owner's lever always works: the next `owner.resume` that covers the pause opens a fresh one after a rejection or a return too. The fresh one supersedes a return that still stands and records it, with the reason, on its `action.requested` event, so that return blocks nothing more. Only that opening records a supersession: a submit records its requester, task, time and the request it resubmits, and no other field its caller sends. The pause leaves a subscription the merchant had already paused with no resume date exactly as it is. The executor restores a subscription only while its `pause_collection` is still what the pause set and its status, each item's price and quantity, and its cancellation date are as the pause found them; it resumes collection when the subscription's own resume date has passed. A subscription canceled or changed since stays as it is, and the receipt lists it as left. That includes a subscription schedule's price change during the pause, which Stripe still applies ([pause payment collection](https://docs.stripe.com/billing/subscriptions/pause-payment), read 6 December 2026), so the owner decides on that subscription. Voided invoices stay void.

## Backups, restore and replay

- Postgres runs with point-in-time restore. A restore drill runs before the first live pilot and quarterly after it. The drill restores the brain repository from its nightly bundle at the same time, then replays the git log against the event table.
- After a restore, `control`, the executor and the runner stay stopped. The audit job sets `write_freeze`, rebuilds any events the restore lost from the audit segments, inserting the anchored rows exactly as they were through `restore_events()`, and verifies each chain. Only then does it clear the freeze, and the trigger on that update verifies again. A chain that does not verify keeps the freeze. Clearing the freeze lets reconciliation against the providers record what it finds, but nothing writes to a provider, because the processes that do are stopped. They start, and external writes resume, only when that reconciliation shows no unexplained difference. The event log replays into the projections. A replay never re-executes an action, because receipts are keyed by capability nonce.

## Dependencies and connector code

- Dependencies are pinned and reviewed. Upgrades go through pull requests with the treasury vectors and the isolation tests green.
- Connector code written by an agent runs in the executor only after review, tests and a signed release. Builder agents never hold production credentials.
