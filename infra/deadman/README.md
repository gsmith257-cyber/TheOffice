# Dead-man's switch

The watchdog cannot report its own death, so this check runs outside the control plane, as the [operating loop](../../docs/spec/14-operating-loop.md#dead-mans-switch) describes. [`main.json`](main.json) is an Azure Resource Manager template that holds all of it:

| Resource | Does |
|---|---|
| storage account `deadman<hash>` | holds the `heartbeats` container. Shared keys and public access are off, so only a Microsoft Entra identity with a role on the container can write. |
| container `heartbeats` | the blobs `watchdog` and `daily-report`, which `packages/control/loop/heartbeat.ts` writes with Put Blob. |
| role assignment | Storage Blob Data Contributor on that container, for control's managed identity, and nothing else in the resource group. |
| diagnostic setting `heartbeat-writes` | sends the blob service's `StorageWrite` logs to the workspace. |
| Log Analytics workspace `deadman-logs` | holds the `StorageBlobLogs` table the alert reads. |
| action group `deadman-owner` | emails the owner. |
| log search alert `deadman-heartbeat` | every 15 minutes, fires for each watched heartbeat whose last successful write is older than its window: 2 hours for `watchdog`, 26 hours for `daily-report`. It watches `watchdog` from deploy, and `daily-report` too once the operator sets `watchDailyReport` (step 5). |
| lock `deadman-no-delete` | `CanNotDelete` on the resource group. |

The query trims quotes and slashes from both ends of `ObjectKey` before it parses `account/container/blob`. The StorageBlobLogs reference says the column holds the key "in quotes", the storage log format shows it with a leading slash, and the Blob monitoring reference shows it with neither. `deadman.unit.test.ts` applies the query's own trim and parse to all three forms. A heartbeat with no write at all still fires, because the query starts from the list of heartbeats and joins the writes to it.

That is why the switch deploys watching `watchdog` alone. No daily review runs before the first venture exists, so a switch that watched `daily-report` from deploy would fire at once and stay fired until then. The rule's query starts with `let watched = dynamic([...])`, which the `watchDailyReport` parameter fills: `["watchdog"]` while it is false, the default, and both heartbeats once it is true.

The windows are the operating policy's `loop.deadman_heartbeat_hours` and `loop.deadman_daily_report_hours`, and the frequency is `loop.watchdog_interval_minutes`. `packages/control/loop/deadman.unit.test.ts` fails when the template and the policy disagree. The daily report's window is 26 hours, not 2, because the daily venture review writes once a day.

## Why this service

From Microsoft Learn, read 7 December 2026:

- [Create or edit a log search alert rule](https://learn.microsoft.com/azure/azure-monitor/alerts/alerts-create-log-alert-rule): a log search alert runs a query on a schedule from 1 minute to 1 day, and "Override query time range" widens the data the query reads up to two days. The 26-hour window needs that override, `P1DT2H`.
- [scheduledQueryRules template reference](https://learn.microsoft.com/azure/templates/microsoft.insights/scheduledqueryrules): `evaluationFrequency`, `windowSize`, `overrideQueryTimeRange`, `autoMitigate` and the `criteria` the template sets.
- [Azure Monitor service limits](https://learn.microsoft.com/azure/azure-monitor/fundamentals/service-limits): the alert counts this switch adds are far inside them.
- [StorageBlobLogs table reference](https://learn.microsoft.com/azure/azure-monitor/reference/tables/storagebloblogs): `TimeGenerated`, `OperationName`, `ObjectKey`, `StatusText`, which the query reads. It describes `ObjectKey` as "the key of the requested object, in quotes".
- [Azure Blob Storage monitoring data reference](https://learn.microsoft.com/azure/storage/blobs/monitor-blob-storage-reference#azure-monitor-logs-tables): its sample log entry shows the key as `account/container/blob`, without quotes or a leading slash.
- Kusto [trim()](https://learn.microsoft.com/kusto/query/trim-function) removes leading and trailing matches of a regular expression, and [parse](https://learn.microsoft.com/kusto/query/parse-operator) in its default simple mode reads each column up to the next literal.
- [Troubleshoot log search alerts](https://learn.microsoft.com/azure/azure-monitor/alerts/alerts-troubleshoot-log) and [types of alerts](https://learn.microsoft.com/azure/azure-monitor/alerts/alerts-types#log-alerts): log search alerts "are less effective when you're trying to detect lack of data in the logs, like alerting on virtual machine heartbeat", and false alerts "can still occur on very latent data (over ~30 minutes)". See [Limits of this check](#limits-of-this-check).
- [concat](https://learn.microsoft.com/azure/azure-resource-manager/templates/template-functions-string#concat) and [if](https://learn.microsoft.com/azure/azure-resource-manager/templates/template-functions-logical#if) build the rule's query from the `watchDailyReport` parameter. [Lock your Azure resources](https://learn.microsoft.com/azure/azure-resource-manager/management/lock-resources): `CanNotDelete` lets authorized users read and modify a resource, so step 5's redeploy updates the rule under the lock.
- [Put Blob](https://learn.microsoft.com/rest/api/storageservices/put-blob) and [authorize with Microsoft Entra ID](https://learn.microsoft.com/rest/api/storageservices/authorize-with-azure-active-directory): the heartbeat write.

It needs no code and no identity of its own. control can write two blobs and nothing else, so no runtime identity can change or remove the rule, the action group or the logs.

## Limits of this check

Learn's caution fits this switch: it looks for missing data. Two things make it acceptable here. The windows are long, 2 and 26 hours, against ingestion latency Learn puts at minutes, with false alerts past about 30 minutes, so a late log raises at worst one false email, which resolves on the next evaluation. And the alternative Learn recommends for missing heartbeats, a metric alert, watches a platform metric such as a VM's availability, which a control plane that stops writing does not change. If false emails come often, read [log data ingestion time](https://learn.microsoft.com/azure/azure-monitor/logs/data-ingestion-time) for the workspace before widening a window, and change the window in the operating policy, not in the template alone.

## Price

The template's `metadata.price` field holds it: about 0.55 USD a month at deploy and 0.60 once it watches both heartbeats, read from the Azure Retail Prices API on 7 December 2026: 0.50 for the rule, plus 0.05 for each time series, one per watched heartbeat, as [Azure Monitor cost and usage](https://learn.microsoft.com/azure/azure-monitor/fundamentals/cost-usage) says a log search alert that splits by a dimension is charged. The Azure resources connector manifest that the build plan names does not exist yet. Copy the field there when it lands.

## Operator steps

A builder never runs these: they need the production subscription.

1. **Deploy.** In the resource group for the dead-man's switch, outside every change plan:
   `az deployment group create --resource-group <group> --template-file infra/deadman/main.json --parameters ownerEmail=<owner address> controlPrincipalId=<control's managed identity object id>`.
   Leave `watchDailyReport` at its default, false, until step 5. Note the `container` output and give it to control as its heartbeat container URL.
2. **Confirm the email.** The action group sends a confirmation to the owner's address. The owner keeps it.
3. **Run the alert's own query.** After the next watchdog pass, print the query as the rule runs it with `node -e 'console.log("let watched = dynamic([\"watchdog\"]); " + require("./infra/deadman/main.json").variables.query)'` and run it in the workspace's Logs pane. Expect no rows: each row is a heartbeat the alert would fire for. Logs can take a few minutes to arrive, so wait 15 minutes before you read a row as a fault.
4. **Stop drill, in `dev`.** Stop the control plane, and write the stop time down. The owner gets an email naming `watchdog` within 2 hours and 15 minutes: 2 hours of window and at most 15 minutes to the next evaluation. Record the email's timestamp next to the stop time in the PR-09a entry. Start the control plane; the alert resolves on the next evaluation after a heartbeat lands.
5. **Add the daily report, after the first venture's first daily review.** Confirm its heartbeat landed: run the printed query of step 3 with `dynamic(["watchdog", "daily-report"])` in place of `dynamic(["watchdog"])`, and expect no rows. Then repeat the step 1 command with `watchDailyReport=true` added to its parameters. The lock allows the update. The alert now watches both heartbeats.
6. **Daily report drill (optional).** Skip one daily venture review in `dev`. The email names `daily-report` within 26 hours and 15 minutes of the last report.

## Teardown

Only the operator removes the switch, and only to replace it: delete the lock `deadman-no-delete` first, then the resource group. Until a replacement is deployed, the control plane has no outside check.
