# The internal GitLab

The company's own GitLab, reachable only inside the company network, as [the internal GitLab](../../docs/spec/18-venture-infrastructure.md#the-internal-gitlab) and the plan in [`spec/provisioning/company-gitlab.json`](../../spec/provisioning/company-gitlab.json) describe. [`main.json`](main.json) is an Azure Resource Manager template that holds all of it. [`docs/runbooks/gitlab.md`](../../docs/runbooks/gitlab.md) is the runbook.

| Resource | Does |
|---|---|
| virtual network `vnet-office`, 10.40.0.0/16 | subnets `snet-tools` (10.40.1.0/24) for GitLab, `snet-runners` (10.40.2.0/24) for the runner jobs, and `snet-sandboxes` (10.40.3.0/24) for the developer and QA sandboxes. |
| network security group `nsg-tools` | admits HTTPS to GitLab's address from the runner and sandbox subnets and the executor's range, and SSH from the owner's Bastion range. It denies every other inbound flow. Outbound it allows Storage and Key Vault for the backups, and the internet on 443 only while `upgradeEgress` is true. |
| network security group `nsg-workers` | on the runner and sandbox subnets: admits nothing inbound, allows HTTPS to GitLab, denies the executor's range and the rest of the network, and allows HTTPS out for package registries. |
| private DNS zone `office.internal` | its A record `gitlab` points at 10.40.1.10. Nothing is in public DNS. |
| VM `vm-gitlab` | Standard_D2as_v5, Ubuntu 24.04, a 128 GB premium SSD, no public IP, SSH key login only, and a system-assigned identity. cloud-init installs the pinned `gitlab-ce` from GitLab's signed package repository, makes a self-signed certificate for `gitlab.office.internal`, turns off sign-up, and makes private the only visibility GitLab offers. |
| storage account `gitlabbak<hash>`, container `gitlab-backups` | versioned, with 30 days of delete retention. Shared keys and public access are off, and only the tools subnet reaches it. |
| Key Vault `kv-gitlab-<hash>` | the secrets file and the TLS key and certificate. RBAC only, purge protection on, and only the tools subnet reaches it. |
| two role assignments | the VM's identity gets Storage Blob Data Contributor on the backup container and Key Vault Secrets Officer on the vault. |
| Container Apps environment `cae-runners` | internal, in the runner subnet, Consumption profile. |
| job `job-<ulid>` per venture, `<ulid>` the business id's ULID in lower case, so the name fits Container Apps' 32 characters | GitLab Runner with the shell executor. A manual trigger, one replica, no retry, an hour's timeout, the venture's runner token as its one secret, and no identity. `gitlab-runner run-single` takes one CI job and exits. The container runs the image's own entrypoint with those args, with no command or init container, and the template grants no role on the job or on the resource group above it (PR-12e's `checkRunnerJob`). |
| NAT gateway `nat-upgrade-egress` and its address | exist only while `upgradeEgress` is true. |

## Why these choices

From Microsoft Learn, read 11 December 2026:

- [VM states and billing](https://learn.microsoft.com/azure/virtual-machines/states-billing#power-states-and-billing): a deallocated VM bills only its disks, and a stopped one still bills compute. The executor deallocates (`packages/executor/infra/power.ts`).
- [Default outbound access](https://learn.microsoft.com/azure/virtual-network/ip-services/default-outbound-access): a subnet with `defaultOutboundAccess` false has no implicit route out. The tools subnet sets it, so GitLab has no internet route at all except through the NAT gateway during an install or an upgrade.
- [Jobs in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/jobs): a manual job runs when its start API is called, and a start can override the template. Microsoft warns that an identity that can start a job can reference its secrets, and that the built-in Container Apps Jobs Operator role can list them. Only the executor can start a job, under a custom role with no `listSecrets`, and it starts with no override (`packages/executor/infra/runners.ts`).
- [Self-hosted runners in Container Apps jobs](https://learn.microsoft.com/azure/container-apps/tutorial-ci-cd-runners-jobs): self-hosted runners only for private repositories, and no Docker inside the container.

The runner trigger is the executor's scheduled poll, not a KEDA scaler. The poll reads each venture's pending CI jobs with the automation token and starts one execution per pending job, up to two a venture. A scaler would need GitLab's token inside the Container Apps environment and an identity there that can start jobs, which [runners](../../docs/spec/18-venture-infrastructure.md#runners) gives to the executor alone. The poll is the operating loop's `runners.dispatch` cycle, every minute, so the cost is up to a minute added to each pipeline's start.

The backup runs before each stop that follows work, not nightly. The VM is deallocated most of the night, and its data changes only while it runs, so a backup at each stop covers every change. A VM that never sits idle is backed up once its last backup, or its start, is 24 hours old: at the first moment no work holds it, or under the work 30 idle minutes later. A restarted executor counts the 24 hours from the latest recorded backup, so a restart never postpones one, and reads the VM's power state at its first minute's check. The executor records each backup as a `backup.finished` event (`packages/executor/infra/record.ts`), and the watchdog alerts the Platform lead while the latest one failed, under one alert for failures in a row, or once the VM has run more than 26 hours since its last good one. A failed backup is retried an hour after it began. Each backup is a managed Run Command, which the executor deletes once it ends, and before each backup it deletes any ended one left behind: Azure keeps at most 25 managed Run Commands on a VM and refuses another ([Run Command overview](https://learn.microsoft.com/azure/virtual-machines/run-command-overview), read 11 December 2026). `office-gitlab-backup` writes the backup archive and `/etc/gitlab` to the container, and the secrets file and TLS files to Key Vault. GitLab's backup leaves those out, per [backing up GitLab](https://github.com/gitlabhq/gitlabhq/blob/master/doc/administration/backup_restore/backup_gitlab.md).

## Price

The template's `price` metadata, from East US list prices the Azure Retail Prices API gave on 29 November 2026: the D2as_v5 at $0.086 an hour for about 6 hours on 22 working days, $11.35 a month; its 128 GB premium SSD, $19.71 a month; the network and private DNS zone, $0.50; and the backup container, $0.10. That makes the plan's on-demand form $31.66 a month. A verifier read the D2as_v5 and P10 prices again on 11 December 2026, and both matched. The NAT gateway and the runner jobs' Consumption prices are not read yet: the runbook's first start reads them.

## Operator steps

1. Confirm the api-versions in `main.json` and in `packages/executor/infra/compute.json`: compute 2024-07-01 and Container Apps jobs 2024-03-01.
2. Deploy with `upgradeEgress` true, the owner's SSH key, the Bastion range, the executor's range and the pinned `gitlabVersion`.
3. Follow the runbook's first start: wait for cloud-init, create the `ventures` group and the automation token, and store the token in the executor's platform vault scope.
4. Redeploy with `upgradeEgress` false, and remove the NAT gateway and its address.
5. Give the executor's identity a custom role on `vm-gitlab` that holds only `Microsoft.Compute/virtualMachines/read`, `start/action`, `deallocate/action`, `instanceView/read` and the `runCommands` read, write and delete actions, so it cannot resize. On each runner job, give it a second custom role that holds only `Microsoft.App/jobs/read`, `Microsoft.App/jobs/start/action` and `Microsoft.App/jobs/executions/read`. Not the built-in Container Apps Jobs Operator: its `Microsoft.App/jobs/*/action` includes `listSecrets`, which returns the job's runner token in plain text ([Jobs in Azure Container Apps, permissions](https://learn.microsoft.com/azure/container-apps/jobs#permissions), read 11 December 2026). No other identity gets either role.

## Not here yet

From the executor's [list of what later pull requests do](../../packages/executor/README.md#left-to-later-pull-requests):

- The Live checks, which wait on the operator's Azure, not on code. `packages/executor/main.ts` imports and wires the Azure applier, `power` and the two cycle ports, `runners.dispatch` and `self_hosted.version_check`, into the running executor. Nothing starts, stops, backs up or patches the VM until the operator deploys the executor on Azure with its managed identity, so most of the runbook's [Live checks](../../docs/runbooks/gitlab.md#live-checks-for-pr-12h) wait for that.
- The reconciliation job that runs the applier's `lookup` over change attempts with no result. The lookup is built, and tells a deployment still running from one that never landed.
- A `provider.called` row for each call on the `Send` seam. The seam already checks the owner stop before each call.
- Rotating each venture's runner token into its job's secret, and sending `runners.register`'s `runners.create` under a capability. PR-12e registers venture runners.
