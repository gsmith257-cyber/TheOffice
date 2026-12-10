# The brain's storage and worker

The brain is a git repository on an Azure Files share that control mounts read-write and the `brain` worker mounts read-only, and no other process mounts ([storage](../../docs/spec/09-memory.md#storage), [trust boundaries](../../docs/spec/07-security.md)). [`main.json`](main.json) is an Azure Resource Manager template that holds it:

| Resource | Does |
|---|---|
| storage account `brain<hash>` | shared keys and public blob access off |
| file share `brain` | SMB, hot tier, 100 GiB quota. Holds the bare repository at `brain.git`. |
| role assignment | Storage File Data SMB MI Admin on the account, for the Container Apps environment's identity, which mounts the share |
| environment storage `brain-rw` | the share, `ReadWrite`. control's container app mounts it; the environment's template (PR-18) defines that app. |
| environment storage `brain-ro` | the same share, `ReadOnly`. Only the worker mounts it. |
| container app `brain` | the worker: internal ingress only, one replica, the share at `/brain` read-only, and its indexes on an `EmptyDir` volume at `/index`, which a new replica starts empty, as the worker expects |
| blob container `bundles` | with blob versioning on, for control's nightly git bundle |

## Why mounts are decided in templates

From Microsoft Learn, read 10 December 2026:

- [Use storage mounts in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/storage-mounts): an Azure Files storage definition on the environment sets `accessMode` to `ReadWrite` or `ReadOnly`; for SMB, managed identity authentication uses the environment's identity, not the app's, with `properties.azureFile.identity` set to `system` at API version `2026-03-02-preview`, and needs Managed Identity for SMB (`SMBOAuth`) on the storage account and the Storage File Data SMB MI Admin role on the account. Any app in the environment can name a storage definition in its volumes.
- [Access SMB Azure file shares by using managed identities](https://learn.microsoft.com/azure/storage/files/files-managed-identities): managed-identity SMB mounts need that administrator role, and managed identities do not get per-identity file ACLs.
- [Azure built-in roles for Storage](https://learn.microsoft.com/azure/role-based-access-control/built-in-roles/storage#storage-file-data-smb-mi-admin): the role's id, `a235d3ee-5935-4cfb-8cc5-a3303ad5995e`.
- [managedEnvironments/storages template reference](https://learn.microsoft.com/azure/templates/microsoft.app/managedenvironments/storages): `azureFile.accessMode` is `ReadOnly` or `ReadWrite`.

So nothing at the storage account stops a third app from mounting `brain-rw`: the identity that mounts is the environment's, with administrator rights on the share. The guard is the lint in `packages/control/brain/brain.unit.test.ts` (G-26), which reads every `infra/*/main.json` and fails when any container app other than `control` mounts `brain-rw`, any other than `brain` mounts `brain-ro`, `brain-ro` is not read-only, or the worker's ingress is external.

## Price

The template's `metadata.price` holds it: under 0.25 USD a month for a 1 GB brain with a thousand writes, from the Azure Retail Prices API on 10 December 2026. The worker's container app is priced with the environment in PR-18.

## Operator steps

A builder never runs these: they need the production subscription.

1. Turn on the Container Apps environment's system-assigned identity, and turn on Managed Identity for SMB on the storage account once it exists, as the storage mounts page's prerequisites say.
2. Deploy: `az deployment group create --resource-group <group> --template-file infra/brain/main.json --parameters environmentName=<environment> environmentPrincipalId=<its identity's object id> workerImage=<image>`.
3. Initialize the repository from control: control's first start runs `open`, which creates `brain.git` with the layout's README files on the share.
4. Check the boundary: from a shell in the worker's replica, a write under `/brain` fails with a read-only error, and the worker has no route out: its egress is the environment's network rule, which PR-18 sets.

## Not here yet

- Blocking the worker's egress. Container Apps does not do it per app; the environment's virtual network does, in PR-18.
- control's write to `bundles`, and its role on that container.
