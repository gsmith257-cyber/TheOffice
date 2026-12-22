# The internal GitLab

The company's own GitLab, reachable only inside the company network, as [the internal GitLab](../../docs/spec/18-venture-infrastructure.md#the-internal-gitlab) and the plan in [`spec/provisioning/company-gitlab.json`](../../spec/provisioning/company-gitlab.json) describe. [`main.json`](main.json) is an Azure Resource Manager template that holds all of it. [`docs/runbooks/gitlab.md`](../../docs/runbooks/gitlab.md) is the runbook.

| Resource | Does |
|---|---|
| virtual network `vnet-office`, 10.40.0.0/16 | subnets `snet-tools` (10.40.1.0/24) for GitLab, `snet-runners` (10.40.2.0/24) for the runner jobs, and `snet-sandboxes` (10.40.3.0/24) for the sandbox host. |
| network security group `nsg-tools` | admits HTTPS to GitLab's address from the runner and sandbox subnets and the executor's range, and SSH from the owner's Bastion range. It denies every other inbound flow. Outbound it allows Storage and Key Vault for the backups, and the internet on 443 only while `upgradeEgress` is true. |
| network security group `nsg-workers` | on the runner subnet: admits only what its Container Apps environment needs, the load balancer's probes and its own subnet. It allows HTTPS to GitLab and its own subnet out, denies the executor's range and the rest of the network, and allows HTTPS out for package registries. |
| network security group `nsg-sandboxes` | on the sandbox subnet: admits HTTPS from the control plane's range, the load balancer's probes and its own subnet, and nothing else. Outbound it allows GitLab, its own subnet, HTTPS to the internet and Azure Files, and denies the control plane's range and the rest of the network. |
| private DNS zone `office.internal` | its A record `gitlab` points at 10.40.1.10. Nothing is in public DNS. |
| VM `vm-gitlab` | Standard_D2as_v5, Ubuntu 24.04, a 128 GB premium SSD, no public IP, SSH key login only, and a system-assigned identity. cloud-init installs the pinned `gitlab-ce` from GitLab's signed package repository, makes a self-signed certificate for `gitlab.office.internal`, turns off sign-up, and makes private the only visibility GitLab offers. |
| storage account `gitlabbak<hash>`, container `gitlab-backups` | versioned, with 30 days of delete retention. Shared keys and public access are off, and only the tools subnet reaches it. |
| Key Vault `kv-gitlab-<hash>` | the secrets file and the TLS key and certificate. RBAC only, purge protection on, and only the tools subnet reaches it. |
| two role assignments | the VM's identity gets Storage Blob Data Contributor on the backup container and Key Vault Secrets Officer on the vault. |
| Container Apps environment `cae-runners` | internal, in the runner subnet, Consumption profile. |
| no runner job | each venture's job, `job-<ulid>`, comes into `cae-runners` from its launch plan, on [the stack's `runner-job` template](../../docs/spec/18-venture-infrastructure.md#the-shipped-templates), which the executor applies (L156). [Runners](../../docs/spec/18-venture-infrastructure.md#runners) says what such a job may hold. |
| Container Apps environment `cae-sandboxes`, its storage `accounts`, and a private DNS zone for its domain | internal, in the sandbox subnet, Consumption profile. Its own identity mounts the plan accounts' share, `plan-accounts`, by a name the template fixes: [the brain's lint](../brain/README.md) reads no expression there (G-26). Deployed only when `sandboxImage` is set. |
| app `sandbox` | the [sandbox host](../../packages/runner/sandbox/README.md), from the runner's image: 2 vCPU and 4 GiB, one replica at most and none while no session runs. Its ingress is `external`, which in an internal environment means the virtual network and not the internet. Its one identity pulls the image and reads the host's key, with the lifecycle `None`, so no code in the container can use it. |
| NAT gateway `nat-upgrade-egress` and its address | exist only while `upgradeEgress` is true. |

## Why these choices

From Microsoft Learn, read 11 December 2026:

- [VM states and billing](https://learn.microsoft.com/azure/virtual-machines/states-billing#power-states-and-billing): a deallocated VM bills only its disks, and a stopped one still bills compute. The executor deallocates (`packages/executor/infra/power.ts`).
- [Default outbound access](https://learn.microsoft.com/azure/virtual-network/ip-services/default-outbound-access): a subnet with `defaultOutboundAccess` false has no implicit route out. The tools subnet sets it, so GitLab has no internet route at all except through the NAT gateway during an install or an upgrade.
- [Jobs in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/jobs): a manual job runs when its start API is called, and a start can override the template. Microsoft warns that an identity that can start a job can reference its secrets, and that the built-in Container Apps Jobs Operator role can list them. Only the executor can start a job, under a custom role with no `listSecrets`, and it starts with no override (`packages/executor/infra/runners.ts`).
- [Self-hosted runners in Container Apps jobs](https://learn.microsoft.com/azure/container-apps/tutorial-ci-cd-runners-jobs): self-hosted runners only for private repositories, and no Docker inside the container.

From Microsoft Learn, read 22 December 2026, for the sandbox host:

- [Ingress in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/ingress-overview): an app in an internal environment answers the virtual network only with `external` ingress, and a request ends after 240 seconds. So the runner reads a session's output in 20-second waits, and opening one, its clone included, stays under four minutes.
- [Network security groups for Container Apps](https://learn.microsoft.com/azure/container-apps/firewall-integration): the edge proxy answers on 443 and 31443, the load balancer probes 30000 to 32767, and the environment's own subnet must reach itself, the runners' too. An Azure Files mount needs 445 ([storage mounts](https://learn.microsoft.com/azure/container-apps/storage-mounts)).
- [Managed identities](https://learn.microsoft.com/azure/container-apps/managed-identity#control-managed-identity-availability): the lifecycle `None` keeps an identity for image pulls and Key Vault references away from every container.
- [DNS for internal environments](https://learn.microsoft.com/azure/container-apps/private-endpoints-with-dns#ingress-for-the-virtual-network-scope): the environment's default domain needs a private zone with a wildcard record at its static address.

**What the network does not enforce.** The sandbox's outbound rule is a port, HTTPS, not a list of names, so a session could reach any public site. A network security group cannot filter by name. An egress proxy or Azure Firewall with a list of package registries would, and neither is built. What a session could send out is bounded by what it holds: its venture's repository, a token for that repository alone, and the plan accounts' sign-ins on the shared volume.

The runner trigger is the executor's scheduled poll, not a KEDA scaler. The poll reads each venture's pending CI jobs with the automation token and starts one execution per pending job, up to two a venture. A scaler would need GitLab's token inside the Container Apps environment and an identity there that can start jobs, which [runners](../../docs/spec/18-venture-infrastructure.md#runners) gives to the executor alone. The poll is the operating loop's `runners.dispatch` cycle, every minute, so the cost is up to a minute added to each pipeline's start.

The backup runs before each stop that follows work, not nightly. The VM is deallocated most of the night, and its data changes only while it runs, so a backup at each stop covers every change. A VM that never sits idle is backed up once its last backup, or its start, is 24 hours old: at the first moment no work holds it, or under the work 30 idle minutes later. A restarted executor counts the 24 hours from the latest recorded backup, so a restart never postpones one, and reads the VM's power state at its first minute's check. The executor records each backup as a `backup.finished` event (`packages/executor/infra/record.ts`), and the watchdog alerts the Platform lead while the latest one failed, under one alert for failures in a row, or once the VM has run more than 26 hours since its last good one. A failed backup is retried an hour after it began. Each backup is a managed Run Command, which the executor deletes once it ends, and before each backup it deletes any ended one left behind: Azure keeps at most 25 managed Run Commands on a VM and refuses another ([Run Command overview](https://learn.microsoft.com/azure/virtual-machines/run-command-overview), read 11 December 2026). `office-gitlab-backup` writes the backup archive and `/etc/gitlab` to the container, and the secrets file and TLS files to Key Vault. GitLab's backup leaves those out, per [backing up GitLab](https://github.com/gitlabhq/gitlabhq/blob/master/doc/administration/backup_restore/backup_gitlab.md).

## Price

The template's `price` metadata, from East US list prices the Azure Retail Prices API gave on 29 November 2026: the D2as_v5 at $0.086 an hour for about 6 hours on 22 working days, $11.35 a month; its 128 GB premium SSD, $19.71 a month; the network and private DNS zone, $0.50; and the backup container, $0.10. That makes the plan's on-demand form $31.66 a month. A verifier read the D2as_v5 and P10 prices again on 11 December 2026, and both matched. The NAT gateway's price is not read yet: the runbook's first start reads it. The Consumption prices, read on 22 December 2026 for East US, are $0.000024 a vCPU-second and $0.000003 a GiB-second. The sandbox host's 2 vCPU and 4 GiB cost $0.216 an hour while a session runs and for the five minutes before it scales to zero, so 20 hours of sessions a month cost $4.32. A runner job's 1 vCPU and 2 GiB cost $0.108 an hour.

## Operator steps

1. Confirm the api-versions in `main.json`, in `packages/control/infra/stack/runner-job.json` and in `packages/executor/infra/compute.json`: compute 2024-07-01, Container Apps jobs 2025-01-01 (the executor starts them at 2024-03-01), and the sandbox's 2025-01-01 and 2026-03-02-preview.
2. Deploy with `upgradeEgress` true, the owner's SSH key, the Bastion range, the executor's range and the pinned `gitlabVersion`.
3. Follow the runbook's first start: wait for cloud-init, create the `ventures` group and the automation token, and store the token in the executor's platform vault scope.
4. Redeploy with `upgradeEgress` false, and remove the NAT gateway and its address.
5. Give the executor's identity a custom role on `vm-gitlab` that holds only `Microsoft.Compute/virtualMachines/read`, `start/action`, `deallocate/action`, `instanceView/read` and the `runCommands` read, write and delete actions, so it cannot resize. On this resource group, give it a second custom role, so that it can make, start and remove the ventures' runner jobs in `cae-runners` (L156):

   ```sh
   group=$(az group show --name <GitLab's group> --query id --output tsv)
   az role definition create --role-definition '{
     "Name": "Office runner jobs", "Description": "Make, start and remove runner jobs, and read no secret",
     "Actions": ["Microsoft.App/jobs/read", "Microsoft.App/jobs/write", "Microsoft.App/jobs/delete", "Microsoft.App/jobs/start/action",
       "Microsoft.App/jobs/executions/read", "Microsoft.App/managedEnvironments/read", "Microsoft.App/managedEnvironments/join/action",
       "Microsoft.Resources/subscriptions/resourceGroups/read", "Microsoft.Resources/deployments/read", "Microsoft.Resources/deployments/write",
       "Microsoft.Resources/deployments/operations/read", "Microsoft.Resources/deployments/operationstatuses/read"],
     "AssignableScopes": ["'"$group"'"] }'
   az role assignment create --assignee-object-id <executor principalId> --assignee-principal-type ServicePrincipal --role "Office runner jobs" --scope "$group"
   ```

   Not Contributor, nor the built-in Container Apps Jobs roles: their `Microsoft.App/jobs/*/action` includes `listSecrets`, which returns a job's runner token in plain text ([Jobs in Azure Container Apps, permissions](https://learn.microsoft.com/azure/container-apps/jobs#permissions), read 11 December 2026), and Contributor would also read the sandbox's key. No other identity gets either role.
6. If the control plane's apps run in another virtual network, peer it with `vnet-office` and link the private zones `office.internal` and the output `sandboxDomain` to it. The executor and the runner resolve GitLab and the sandbox through them.
7. Once a deploy has pushed the runner's image, redeploy with the sandbox's parameters, as the [first pilot runbook](../../docs/runbooks/first-pilot.md#6-connect-the-providers) says. From then on give `sandboxImage` on each redeploy the digest that the sandbox runs, or the redeploy sets back an older image.
8. Store GitLab's certificate in the office's Key Vault as `platform--gitlab-ca`, as the [first pilot runbook](../../docs/runbooks/first-pilot.md#6-connect-the-providers) says. Each venture's runner job reads it there. No redeploy of this template adds a venture (L156).

## Not here yet

From the executor's [list of what later pull requests do](../../packages/executor/README.md#left-to-later-pull-requests):

- The Live checks, which wait on the operator's Azure, not on code. `packages/executor/main.ts` imports and wires the Azure applier, `power` and the two cycle ports, `runners.dispatch` and `self_hosted.version_check`, into the running executor. Nothing starts, stops, backs up or patches the VM until the operator deploys the executor on Azure with its managed identity, so most of the runbook's [Live checks](../../docs/runbooks/gitlab.md#live-checks-for-pr-12h) wait for that.
- The reconciliation job that runs the applier's `lookup` over change attempts with no result. The lookup is built, and tells a deployment still running from one that never landed.
- A `provider.called` row for each call on the `Send` seam. The seam already checks the owner stop before each call.
- Rotating each venture's runner token. Its job reads the newest one from the Key Vault, so a rotation needs no redeploy.
