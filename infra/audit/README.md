# Audit store

The trail's segments, the general chain's checkpoints, the monthly close archive, the Activity Log export and the agent transcripts live here, outside every change plan, as [where the records live](../../docs/spec/17-audit-and-transcripts.md#where-the-records-live) says. The owner creates the resource group at bootstrap; the operator deploys these templates into it. [`main.json`](main.json) is an Azure Resource Manager template for the resource group. It also exports the subscription's Activity Log through a nested deployment at the subscription scope, `audit-activity-export`, because G-26's brain lint reads only `infra/<dir>/main.json` and refuses any other template file under `infra/`. [Resource group deployments](https://learn.microsoft.com/azure/azure-resource-manager/templates/deploy-to-resource-group#create-resource-group) can switch to the subscription level this way (read 11 December 2026), so the operator deploying needs rights on the subscription's diagnostic settings as well as on the group.

| Resource | Does |
|---|---|
| storage account `audit<hash>` | holds the trail. Shared keys and public access are off, so only a Microsoft Entra identity with a role on a container can touch a blob. |
| containers `accounting`, `general` | each under a container-level time-based retention policy of `accountingRetentionDays` and `generalRetentionDays`, the policy's `audit.accounting_retention_days` and `audit.general_retention_days`. Segments, checkpoints, close archives and `breaks/` markers. |
| container `insights-activity-logs` | the Activity Log export's own container, under `generalRetentionDays`, with protected append writes on. See [why](#why-this-shape). |
| storage account `transcripts<hash>` | version-level immutability with a default policy of `transcriptRetentionDays` on every version, and versioning on. Container `runs`. |
| identity `audit-job` | the job's own user-assigned identity. The Container Apps job that runs `packages/audit/job.ts` uses it and nothing else does. |
| role `TheOffice audit create-only` | blob read and `blobs/add/action`, which creates a new blob and cannot overwrite one. The job holds it on `accounting` and `general`; the runner holds it on `runs`. |
| role `TheOffice audit transcript keeper` | read, delete, delete a version, and set or clear a legal hold, on `runs` only. The job holds it. It cannot write a transcript. |
| Storage Blob Data Reader | the job on `insights-activity-logs`, and control on `runs` for a permitted, recorded read. |
| diagnostic setting `audit-writes` | sends the audit account's `StorageWrite` logs to the workspace. |
| Log Analytics workspace `audit-logs` | holds the `StorageBlobLogs` table the alert reads. |
| action group `audit-owner` | the job's own, which emails the owner. It shares nothing with control or the dead-man's switch. |
| log search alert `audit-chain-broken` | every 15 minutes, fires for each successful Put Blob of a `breaks/` blob in `accounting` or `general`. |
| lock `audit-no-delete` | `CanNotDelete` on the resource group. |

`packages/audit/infra.unit.test.ts` fails when a retention default leaves its policy key, when either custom role gains a write or a delete it should not have, or when the alert's query stops matching the marker the job writes.

## The owner's alert

`verifyAll` in [`packages/audit/trail.ts`](../../packages/audit/trail.ts) writes `breaks/<chain>/<seq>-<reason>.json` to the broken chain's container before it records `audit.chain_broken`. The rule's query trims quotes and slashes from `ObjectKey`, parses `account/container/blob`, and keeps the Put Blobs whose blob starts with `breaks/`, as [the dead-man's switch](../deadman/README.md) parses its heartbeats. So the owner hears of a break through Azure Monitor alone, even when control or its database is what broke. A marker is created once, so a break that persists emails once; the `audit` hold that control places stays until the owner releases it.

## Why this shape

From Microsoft Learn, read 11 December 2026:

- [Activity log in Azure Monitor, export to storage](https://learn.microsoft.com/azure/azure-monitor/fundamentals/activity-log#export-activity-log): "a storage container is created in the storage account as soon as an event occurs", named `insights-activity-logs`, with one `PT1H.json` blob per hour. The export picks the container's name, so the template creates `insights-activity-logs` itself, with its policy, before the export's first event. Spec 17 called it `activity` before this entry.
- [Monitor Azure Batch, data storage](https://learn.microsoft.com/azure/batch/monitor-batch#data-storage): during the present hour, events are appended to its `PT1H.json`. [Log Analytics data export](https://learn.microsoft.com/azure/azure-monitor/logs/logs-data-export#export-destinations) says sending to immutable storage needs protected append blob writes enabled. So `insights-activity-logs` sets `allowProtectedAppendWrites`. That is inferred for the Activity Log export, which neither page names; the Live step confirms it. [Allow protected append blob writes](https://learn.microsoft.com/azure/storage/blobs/immutable-container-level-worm-policies#allow-protected-append-blobs-writes): only new blocks can be added, existing blocks cannot change, an append blob's retention runs from its last append, and the setting cannot change once the policy is locked.
- [Put Blob, permissions](https://learn.microsoft.com/rest/api/storageservices/put-blob#authorization): `blobs/add/action` creates a new block blob, and `blobs/write` is needed to overwrite one. The create-only role has only the first.
- [Set Blob Legal Hold, permissions](https://learn.microsoft.com/rest/api/storageservices/set-blob-legal-hold#authorization) names `containers/write`, while [the role assignment conditions reference](https://learn.microsoft.com/azure/storage/blobs/storage-auth-abac-attributes#azure-blob-storage-actions-and-suboperations) names `blobs/immutableStorage/runAsSuperUser/action` for writing a blob's legal hold. The keeper holds both, on `runs` only. The same reference names `blobs/deleteBlobVersion/action` for deleting a version.
- [Diagnostic settings, destinations](https://learn.microsoft.com/azure/azure-monitor/data-collection/diagnostic-settings#destinations): immutable storage is a supported destination for logs.
- The immutability references spec 17 cites, read 29 November 2026, hold the rest: a locked policy cannot be deleted or shortened, its blobs cannot be changed or deleted before their retention ends, and its account cannot be deleted.

## Operator steps

A builder never runs these: they need a subscription. `dev` first, then production in PR-18.

1. **Deploy.** In the audit resource group: `az deployment group create --resource-group <group> --template-file infra/audit/main.json --parameters ownerEmail=<owner address> runnerPrincipalId=<runner identity object id> controlPrincipalId=<control identity object id>`. In `dev` for the Live step, add `accountingRetentionDays=1 generalRetentionDays=1 transcriptRetentionDays=1`. Note the outputs.
2. **See the Activity Log export.** Step 1 created the subscription's `audit-activity-log` diagnostic setting. Within the hour after the next Activity Log event, `insights-activity-logs` holds a `PT1H.json`.
3. **Confirm the email.** The action group sends the owner a confirmation. The owner keeps it.
4. **Wire the job.** Give the Container Apps job the `audit-job` identity, `AUDIT_ACCOUNT_URL` and `TRANSCRIPTS_ACCOUNT_URL` from the outputs, and `DATABASE_URL` for `office_audit`. Run `node packages/audit/job.ts segments` once and see `audit.segment_written` lines.
5. **Lock, after testing.** Microsoft recommends locking within 24 hours of testing a policy. Locking cannot be undone: in `dev` at one day, the blobs and the account stay until a day after the last write. Lock each container's policy with `az storage container immutability-policy lock` (it takes the policy's etag from `az storage container immutability-policy show`), and the transcripts account's default with `az storage account update --immutability-state Locked`.

## Live step: record each refusal

In `dev`, after step 5, with the policies locked at one day. Run each command as the operator, who holds Storage Blob Data Owner on the group for this step only, and paste each command, its exit status and Azure's error code and message into the PR-09c entry's Live results. Each must fail.

1. **Delete a segment.** `az storage blob delete --auth-mode login --account-name <audit> --container-name general --name <a segments/general/... blob>`.
2. **Overwrite a segment.** `az storage blob upload --auth-mode login --overwrite --account-name <audit> --container-name general --name <the same blob> --file <any file>`.
3. **Delete the storage account.** Remove the lock first with `az lock delete --name audit-no-delete --resource-group <group>`, so the refusal is the policy's, not the lock's. Then `az storage account delete --name <audit> --resource-group <group> --yes`. Put the lock back by redeploying step 1.
4. **Delete a held transcript.** Write one transcript through the runner in `dev`. Record a hold on it as control does, with `DATABASE_URL` for `office_control`: `node packages/audit/hold.ts hold <entity> <run> hld_live "Live step"`. Run `node packages/audit/job.ts purge` so the job sets the legal hold. Wait a day past its creation, then list its versions with their holds, `az storage blob list --auth-mode login --account-name <transcripts> --container-name runs --prefix transcripts/<run>.jsonl --include vl`, and delete the held version by its id: `az storage blob delete --auth-mode login --account-name <transcripts> --container-name runs --name transcripts/<run>.jsonl --version-id <its versionId>`. It must fail, and the same list must still show that version. A delete without `--version-id` would only make the current version a previous one, which is not the refusal this step records ([Blob versioning, versioning on delete operations](https://learn.microsoft.com/azure/storage/blobs/versioning-overview#versioning-on-delete-operations), read 11 December 2026).
5. **Owner alert drill.** In `dev`, as a database superuser, change one anchored event and recompute its hash in one transaction that turns the triggers off for itself, since `event_append_only` refuses every update: `begin; set local session_replication_role = replica; update event set payload = payload || '{"drill": true}' where chain = 'general' and seq = <an anchored seq>; update event set hash = event_hash(event) where chain = 'general' and seq = <the same seq>; commit;`. Then run `node packages/audit/job.ts verify`. The job prints `audit.chain_broken` and writes a `breaks/` marker, and the owner gets the alert's email within 15 minutes and the workspace's ingestion delay. Record both times. Afterwards `dev`'s chain stays broken from that seq; restore `dev` from its last backup or start it again.

## Teardown

Only after every locked policy's retention has passed for every blob: `az lock delete --name audit-no-delete --resource-group <group>`, delete the blobs, then the accounts. Production is never torn down: its accounting policy keeps the account for 7 years.
