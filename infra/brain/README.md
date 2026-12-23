# The brain's storage and worker

The brain is a git repository on an Azure Files share that control mounts read-write and the `brain` worker mounts read-only, and no other process mounts ([storage](../../docs/spec/09-memory.md#storage), [trust boundaries](../../docs/spec/07-security.md)). [`main.json`](main.json) is an Azure Resource Manager template that holds it:

| Resource | Does |
|---|---|
| storage account `brain<hash>` | shared keys and public blob access off, and Managed Identity for SMB (`smbOAuthSettings.isSmbOAuthEnabled`) on, which the environment's mount needs. Its public endpoint denies every network but the environment's subnet (`environmentSubnetId`): no IP ranges, no resource instances, and `bypass` `None`, so no Azure service bypasses the rules. |
| file share `brain` | SMB, hot tier, 100 GiB quota. Holds the bare repository at `brain.git`. |
| role assignment | Storage File Data SMB MI Admin on the account, for the Container Apps environment's identity, which mounts the share |
| environment storage `brain-rw` | the share, `ReadWrite`. control's container app mounts it; the environment's template (PR-18) defines that app. |
| environment storage `brain-ro` | the same share, `ReadOnly`. Only the worker mounts it. |
| file share `models` | SMB, hot tier, 10 GiB quota, on the same account. Holds one folder per embedding model: the model's files and its `manifest.json` ([search](../../docs/spec/09-memory.md#search)). The operator uploads them; no app writes them. |
| environment storage `models-ro` | the models share, `ReadOnly`. Only the worker mounts it, at `/models`. No storage definition mounts the models share read-write. |
| container app `brain` | the worker: internal ingress only, one replica, the share at `/brain` read-only, the models share at `/models` read-only, and its indexes on an `EmptyDir` volume at `/index`, which a new replica starts empty, as the worker expects. Its arguments make it answer only a token from control's managed identity: `--auth-tenant` the subscription's tenant, `--auth-audience` the `workerAudience` parameter, `--auth-caller` the `controlPrincipalId` parameter. They name the bound model: `--model-dir /models/<embeddingModel>` and `--model-sha256 <embeddingModelSha256>`, so the worker refuses to start unless that folder's `manifest.json` has the bound SHA-256 and every file matches it. Memory stays 2Gi until the chosen model is measured. |
| blob container `bundles` | with blob versioning on, for control's nightly git bundle. Its URL is the `bundleContainer` output, control's `BRAIN_BUNDLES`. |
| role assignment | Storage Blob Data Contributor on `bundles` alone, for control's identity (`controlPrincipalId`). The account's network rule admits only the environment's subnet, where control runs. |

## Why mounts are decided in templates

From Microsoft Learn, read 10 December 2026:

- [Use storage mounts in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/storage-mounts): an Azure Files storage definition on the environment sets `accessMode` to `ReadWrite` or `ReadOnly`; for SMB, managed identity authentication uses the environment's identity, not the app's, with `properties.azureFile.identity` set to `system` at API version `2026-03-02-preview`, and needs Managed Identity for SMB (`SMBOAuth`) on the storage account and the Storage File Data SMB MI Admin role on the account. Any app in the environment can name a storage definition in its volumes.
- [Access SMB Azure file shares by using managed identities](https://learn.microsoft.com/azure/storage/files/files-managed-identities): managed-identity SMB mounts need that administrator role, and managed identities do not get per-identity file ACLs.
- [Azure built-in roles for Storage](https://learn.microsoft.com/azure/role-based-access-control/built-in-roles/storage#storage-file-data-smb-mi-admin): the role's id, `a235d3ee-5935-4cfb-8cc5-a3303ad5995e`.
- [managedEnvironments/storages template reference](https://learn.microsoft.com/azure/templates/microsoft.app/managedenvironments/storages): `azureFile.accessMode` is `ReadOnly` or `ReadWrite`.
- [storageAccounts template reference, 2025-01-01](https://learn.microsoft.com/azure/templates/microsoft.storage/2025-01-01/storageaccounts): `azureFilesIdentityBasedAuthentication.smbOAuthSettings.isSmbOAuthEnabled` turns on Managed Identity for SMB, with `directoryServiceOptions` `None`. The storage mounts page also needs the account's SMB security settings to allow Kerberos, which they do unless changed. The template's Storage resources use that apiVersion.

From Microsoft Learn, read 20 December 2026, for the models share:

- [Use storage mounts in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/storage-mounts#azure-files-volume): more than one Azure Files volume can be mounted in a single container, `--access-mode` takes `ReadWrite` or `ReadOnly`, and the Storage File Data SMB MI Admin role is assigned at the storage account scope. So `models-ro` is a second storage definition on the same account, with the same identity and the same role assignment as `brain-ro`.
- [Parameters in ARM templates](https://learn.microsoft.com/azure/azure-resource-manager/templates/parameters#length-constraints): `minLength` and `maxLength` constrain a string parameter's characters. `embeddingModelSha256` takes exactly 64.
- [Azure Files OAuth over REST](https://learn.microsoft.com/azure/storage/files/authorize-oauth-rest#authorize-access-by-using-the-filerest-data-plane-api) and [authorize access to file data](https://learn.microsoft.com/azure/storage/files/authorize-data-operations-portal#get-permissions-to-access-file-data): with shared keys off, `az storage file` commands reach file data with `--auth-mode login` and `--backup-intent`, as an Entra identity holding Storage File Data Privileged Contributor.

So nothing at the storage account stops a third app from mounting `brain-rw`: the identity that mounts is the environment's, with administrator rights on the share. The guard is the lint in [`packages/control/brain/lint.ts`](../../packages/control/brain/lint.ts) (G-26), which `brain.unit.test.ts` runs in `pnpm test`. It reads every `infra/<dir>/main.json`, with nested child resources and nested deployments flattened. ARM reads resource types and names without regard to letter case ([naming rules](https://learn.microsoft.com/azure/azure-resource-manager/management/resource-name-rules), read 10 December 2026), so the lint lower-cases both before it compares. Learn says nothing on the letter case of a template's JSON keys, so the lint lower-cases those too. It fails when:

- any other `.json`, `.bicep` or `.bicepparam` file is under `infra/`, at any depth: the lint does not read it;
- a template has two keys in one object that differ only in letter case;
- any container app mounts `brain-rw` other than `control` in `infra/control/main.json`, where the environment's template (PR-18) must define it, or mounts `brain-ro` other than `brain` in `infra/brain/main.json`. An app with an allowed name in another template fails too: apps in other resource groups can share the environment;
- a nested deployment has a `templateLink`, even beside an inline template, or gives its template as a JSON string, instead of holding it inline as an object, or a template is in languageVersion 2.0, whose resources are keyed by symbolic name: the lint cannot read any of these;
- any Container Apps job mounts either;
- `infra/brain` defines a storage other than exactly `brain-rw`, `brain-ro` and `models-ro`, or names one by an expression other than `format('{0}/<name>', parameters('...'))`;
- a template other than `infra/brain` defines `brain-rw` or `brain-ro`, or any storage definition whose share is `brain` or an expression;
- any app or job mounts a storage whose share, with template variables resolved, is `brain`, other than the two above;
- a volume names its storage by an expression, which the lint cannot read;
- `brain-ro` or `models-ro` is not read-only, the worker's ingress or any of its additional ports is external, or the worker does not check its caller;
- the storage account breaks the rules below.

## Why the account admits one subnet

From Microsoft Learn, read 10 December 2026:

- [Use storage mounts in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/storage-mounts#azure-files-volume): the storage account must be reachable from the container app's virtual network, and an environment with a custom virtual network must allow port 445 in the subnet's network security group.
- [Configure network endpoints for Azure file shares](https://learn.microsoft.com/azure/storage/files/storage-files-networking-endpoints#restrict-public-endpoint-access) and [virtual network rules](https://learn.microsoft.com/azure/storage/common/storage-network-security#virtual-network-rules): a virtual network rule admits a subnet with the storage service endpoint on, and network rules take effect only when the default action is `Deny`.
- [Network security best practices](https://learn.microsoft.com/troubleshoot/azure/azure-storage/blobs/networking/best-practices-for-storage-network-security#use-service-endpoints-with-explicit-virtual-network-rules): prefer the `Microsoft.Storage.Global` service endpoint; a subnet cannot have both.
- [storageAccounts template reference, 2025-01-01](https://learn.microsoft.com/azure/templates/microsoft.storage/2025-01-01/storageaccounts): `networkAcls` holds `defaultAction`, `bypass`, `ipRules`, `ipv6Rules`, `resourceAccessRules` and `virtualNetworkRules`; `publicNetworkAccess` is `Enabled`, `Disabled` or `SecuredByPerimeter`.
- [NetworkRuleSet, @azure/arm-storage](https://learn.microsoft.com/javascript/api/preview-docs/@azure/arm-storage/networkruleset): `bypass` is any combination of `Logging`, `Metrics` and `AzureServices`, or `None`, with the default value `AzureServices`. The template reference gives no default, so a template that leaves `bypass` out lets trusted services in.
- [Guidelines and limitations for the Azure Storage firewall](https://learn.microsoft.com/azure/storage/common/storage-network-security-limitations#general-guidelines-and-limitations): access from trusted services takes precedence over other network restrictions, and an exception configured before `publicNetworkAccess` is set to `Disabled` stays in effect.

So the template keeps the public endpoint on and admits only the environment's subnet. A private endpoint with `publicNetworkAccess` `Disabled` would close the endpoint entirely, but needs a private DNS zone and an endpoint subnet that the environment's template (PR-18) does not hold yet. The G-26 lint accepts either: it fails an account whose public endpoint is on (any `publicNetworkAccess` but `Disabled`, including none) with a default action other than `Deny`, any IP or resource rule, or a subnet other than `environmentSubnetId`. It fails any account whose `bypass` is not `None`, including one that leaves it out, whether or not the endpoint is on.

## How the worker knows its caller

An internal ingress is reachable from every app in the environment. [Rule-based routing](https://learn.microsoft.com/azure/container-apps/rule-based-routing), read 10 December 2026, adds a second way in: an environment-level HTTP route can target an app with internal ingress and give it a public entry point, and anyone who may write the environment's `httpRouteConfigs` can add one. So the worker checks who calls on every request, whichever way the request arrives. From Microsoft Learn, read 10 December 2026:

- [Authentication and authorization in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/authentication): the built-in authentication secures an app with external ingress. Learn does not describe it for an internal-ingress app called by another app's managed identity.
- [Enable authentication with Microsoft Entra ID](https://learn.microsoft.com/azure/container-apps/authentication-entra): to accept only certain client applications, the app's own code checks the token, because the authentication layer does not.
- [Access tokens](https://learn.microsoft.com/entra/identity-platform/access-tokens#validate-tokens) and [claims validation](https://learn.microsoft.com/entra/identity-platform/claims-validation): an API checks the signature against the tenant's signing keys, the issuer, `aud`, `tid`, and the subject's `oid`. With `requestedAccessTokenVersion` 2 on the API's app registration, every token for it is v2.0, whose `aud` is the API's client id. Checking `tid` alone would admit every service principal in the tenant.
- [Managed identities in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/managed-identity#connect-to-azure-services-in-app-code): an app gets its token from `IDENTITY_ENDPOINT` with `X-IDENTITY-HEADER`, `resource` and `api-version=2019-08-01`.

So the worker checks the token itself, in `packages/brain/auth.py`, and control sends one from `managedIdentityToken` in `packages/control/brain/worker.ts`. No secret is involved: the worker reads only Entra ID's public signing keys. The G-26 lint fails a template whose worker runs with `--no-auth` or without the three `--auth-*` arguments bound to the tenant and the two parameters.

## Price

The template's `metadata.price` holds it: under 0.25 USD a month for a 1 GB brain with a thousand writes, from the Azure Retail Prices API on 10 December 2026. The worker's container app is priced with the environment in PR-18.

## Operator steps

A builder never runs these: they need the production subscription.

1. Turn on the Container Apps environment's system-assigned identity, as the storage mounts page's prerequisites say. The template turns on Managed Identity for SMB on the storage account.
2. Check that the environment runs in a custom virtual network whose subnet has the `Microsoft.Storage.Global` service endpoint on and allows port 445 outbound. Register an Entra ID application for the worker, with `requestedAccessTokenVersion` set to 2 in its manifest, and note its client id. Note the object id of control's managed identity.
3. Prepare the bound embedding model in a local folder named `<embeddingModel>` that holds only the model's files, `model.onnx` and `tokenizer.json` among them. With the brain's requirements installed, run `python packages/brain/model.py --write-manifest <embeddingModel> --model <embeddingModel> --dim <width> --pooling mean|cls --max-tokens <n>`, taking the width, pooling and token limit from the model's card. It writes `manifest.json` ([the worker's README](../../packages/brain/README.md#the-embedding-port) gives the format), starts the model as the worker does, and prints `embeddingModelSha256=<hex>`: that hex is `embeddingModelSha256`, which the deploy-time registry's binding records. If the worker would refuse the model, it exits 1 naming the check and leaves no manifest.
4. Deploy: `az deployment group create --resource-group <group> --template-file infra/brain/main.json --parameters environmentName=<environment> environmentPrincipalId=<its identity's object id> environmentSubnetId=<its subnet's resource id> controlPrincipalId=<control's identity's object id> workerAudience=<the worker application's client id> workerImage=<repository>@<digest of the image images/brain.Dockerfile builds at the deployed commit> embeddingModel=<folder name> embeddingModelSha256=<manifest.json's SHA-256>`. control asks for its token with the `workerResource` output as the resource. Until step 5, the worker refuses to start, naming `manifest.json`.
5. Upload the folder to the `models` share, as an Entra identity with Storage File Data Privileged Contributor on the account, from a machine the account's network rule admits (the environment's subnet): `az storage directory create --auth-mode login --backup-intent --account-name <account> --share-name models --name <embeddingModel>`, then `az storage file upload-batch --auth-mode login --backup-intent --account-name <account> --destination models --destination-path <embeddingModel> --source <folder>`. Restart the worker's revision. It prints `listening 8080` only if `manifest.json`'s SHA-256 is `embeddingModelSha256` and every listed file matches. Check its memory against 2Gi under a search load, and raise `resources.memory` in the template if the model needs more.
6. Initialize the repository from control: control's first start runs `open`, which creates `brain.git` with the layout's README files on the share.
7. Check the boundary: from a shell in the worker's replica, a write under `/brain` or `/models` fails with a read-only error, and its only route out is to `login.microsoftonline.com`, by the environment's network rule, which PR-18 sets. A request to the worker from any other app, or with no token, is answered 401.
8. When writes come back `locked`: `brain.git/refs/heads/main.lock` on the share is over a minute old, and every write is refused until it goes. No event is raised for it. The lock belongs to a control process that died while it moved the branch, or to one that stalled there (an SMB stall, a paused container) and can still finish the move after the lock is gone, and then report a commit that another writer's has replaced on the branch. Stop every control replica and confirm none is running, then delete the lock. To delete it, start one control replica and remove that one file from a shell in it (the worker's mount is read-only): while the file is there, that replica's own writes come back `locked`, so it holds no lock of its own. Its `open` replays any commit whose event is missing, and the next write lands. Then scale control back up.

## Not here yet

- Blocking the worker's egress, except to `login.microsoftonline.com` for the signing keys. Container Apps does not do it per app; the environment's virtual network does, in PR-18.
- Keeping `runner` away from the brain. PR-18 runs `runner` in its own Container Apps environment, apart from control and the worker, so it can neither name `brain-rw` or `brain-ro` nor reach the worker's internal ingress. If PR-18 keeps one environment, its network rule must block `runner`'s route to the worker; the token check already refuses `runner`'s identity.
- The environment's custom virtual network, its subnet and service endpoint, which the account's network rule names. PR-18 creates them.
