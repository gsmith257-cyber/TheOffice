# First live pilot runbook

The operator's checklist for the first live pilot: provision production per [ADR 0003](../spec/adr/0003-postgres-paid-from-first-pilot.md), fund the entity, connect the providers, and launch one low-fixed-cost offer with a capped tranche. It ends when an unrelated customer pays, receives the service and appears in reconciled books, the [first milestone](../spec/01-charter.md#first-milestone).

**Nobody has followed this runbook yet.** No step waits on unbuilt code. CI's `tools/check-wired.ts` fails when a production process reads a setting, or the executor a secret of its own, that no runbook names.

Only the owner runs these steps. They need the subscription, the bank and the providers' consoles, and builders never hold production credentials. Each step says what to do, what to record, and how to stop and roll back. Record each item in a private log of your own, with the date, the command or screen, and what it printed. Do the steps in order, and do not start a step until the one before it is recorded.

## Before you start

- [ ] `main`'s CI is green on the commit you will deploy.
- [ ] You hold the owner key's PEM, the public half that control reads from `OWNER_PUBLIC_KEY`, and the device whose passkey you will sign with in the console. Create the key once, on your own machine, and keep `owner.pem` offline, in your password manager and one more place you control. Only the first setup and a lost passkey need it:

  ```sh
  openssl genpkey -algorithm ed25519 -out owner.pem
  openssl pkey -in owner.pem -pubout -out owner.pub.pem
  ```
- [ ] `gh` is signed in as you, and `az` is signed in to the company subscription.
- [ ] The company's card pays for hosting ([O-8](../spec/01-charter.md#owner-decisions)), so the O-1 deposit is in the bank before step 2 bills anything. Step 5 records it.

**Stop at any point.** Until step 3 deploys control, nothing runs: delete what the last step created, and stop. From step 3 on, use the owner stop on the console's Cash page (`/`): stop the entity or the whole portfolio. The stop's steps and its exit test are in [the owner stop](../spec/07-security.md#the-owner-stop). Resume from the same page, scope by scope, only after reconciliation shows no unexplained difference.

## 1. Run the pilot gate before the record

- [ ] **Do.** From a clone of `main`:

  ```sh
  gh api "repos/<owner>/<repo>/actions/workflows/nightly.yml/runs?branch=main&event=schedule&exclude_pull_requests=true&per_page=50" \
    | node tools/pilot-gate.ts --before-record
  ```

  The production decision record does not exist yet: you sign it with the owner key in step 2. `--before-record` skips only that check. It still refuses a night that is not green on its first attempt, fewer than seven nights, and an owner decision the charter does not mark `decided`, as [the pilot gate](rehearsal.md#the-pilot-gate) says. It must print `ready for the record`, never `pass`. The charter marks O-6 `decided in part`, so the gate refuses until you decide it and the charter says so.
- [ ] **Record.** The command's whole output, and the run ids of the seven nights.
- [ ] **Stop and roll back.** Nothing was created. Fix the cause in a pull request, wait for the nights it needs, and run the gate again.

## 2. Choose and create the database

- [ ] **Do.** Re-read the prices from the Azure Retail Prices API, which needs no key:

  ```sh
  curl -sG https://prices.azure.com/api/retail/prices \
    --data-urlencode "\$filter=serviceName eq 'Azure Database for PostgreSQL' and armRegionName eq 'eastus'"
  ```

  Take the first option in ADR 0003's order that passes its check:
  1. HorizonDB's free tier, once Microsoft documents it. It passes only when its documented limits fit the launch workload, it permits production use, and it supports roles and grants, `LISTEN/NOTIFY`, `SKIP LOCKED` and point-in-time restore.
  2. Azure Database for PostgreSQL Flexible Server B1MS, at about $16 a month on 29 November 2026.
  3. Postgres on a B1s VM with nightly base backups and WAL archiving to Blob storage, at about $10 a month. You then own patching and the restore drill.

  Create it with point-in-time restore on. Then run the migrations as the server admin, on port 5432:

  ```sh
  DATABASE_URL="postgresql://<admin>@<server>:5432/office?sslmode=require" node packages/db/migrate.ts
  ```

  A second run must apply nothing.

  **Give each process its login.** The migrations create a database role per process, with no password. In `psql`, as the admin, run `\password office_control`, then the same for `office_runner`, `office_executor`, `office_console` and `office_audit`, each with its own random password. `\password` hashes it before it leaves your machine. Keep each in Key Vault, as the process's `DATABASE_URL`.

  **Open the company.** `control` refuses to start in production until you have signed a treasury policy and O-1 to O-22, as [opening the company](../spec/04-authority.md#opening-the-company) says. From the same checkout, with control's own database URL, as `office_control`:

  ```sh
  DATABASE_URL=<control's URL> node packages/control/loop/setup.ts open "<the company's legal name>" > records.json
  ```

  It prints `ENTITY=ent_...`, which step 3 gives every process. Read `records.json`: the launch treasury policy, each owner decision as the charter states it with the date you review it, and what each role may decide. Correct any answer or date in the file. Then sign it on the machine that holds the owner key, which needs no database, and record it:

  ```sh
  node packages/control/loop/setup.ts sign records.json owner.pem > signed.json
  DATABASE_URL=<control's URL> OWNER_PUBLIC_KEY=owner.pub.pem node packages/control/loop/setup.ts record signed.json
  ```

  It must print `"refused": []` and `"start": []`: a production `control` would start. If it names something, fix `records.json` and repeat the last two commands. Nothing is recorded twice.
- [ ] **Record.** The entity id, what `record` printed, and each option's answer with its source and the date, each price you read, the server's name, region and SKU, and both migrate runs' output. The [recurring cost rule](../spec/05-treasury.md#recurring-costs) reserves three months of the price: $48 of the $60 opening `tools` envelope at $16.
- [ ] **Stop and roll back.** The database holds no live data yet: delete the server, and the charge stops.

## 3. Create the apps and deploy the control plane

- [ ] **Do.**
  - **The images.** `deploy.yml` builds the office, brain, runner and CI images from the commit it deploys and pushes each, tagged with the commit, to `IMAGE_REPOSITORY`, `BRAIN_IMAGE_REPOSITORY`, `RUNNER_IMAGE_REPOSITORY` and `CI_IMAGE_REPOSITORY`. It then sets each of the first three by the digest its push printed: the office image on every app in `CONTAINER_APPS`, with `COMMIT` and `IMAGE_DIGEST`, and on every audit job in `AUDIT_JOB`; the brain image on `BRAIN_APP`; and the runner image on `RUNNER_APP` and on `SANDBOX_APP`, once step 6 has made the sandbox ([the images' README](../../images/README.md)). A production `control` refuses to start without `COMMIT` and `IMAGE_DIGEST`, and records them in `platform.deployed`. The CI image runs only in the ventures' runner jobs, so the deploy sets it as `CI_IMAGE` on those apps, and `control` puts it in the change plan that makes each job.
  - **The registry**. Create one Azure Container Registry, Basic tier, on a pay-as-you-go subscription, because Azure pauses registry builds on free credits. Choose "RBAC Registry + ABAC Repository Permissions" as its role assignment mode (`az acr create --role-assignment-mode rbac-abac`). In that mode AcrPush and AcrPull do nothing, and each role below can be limited to the repositories it names. The executor builds each venture's image in this registry, under `ventures/`. Create two more user-assigned identities, `ventures-pull` for the ventures' apps and `ci-pull` for their CI jobs, then give these roles at the registry's scope:

    | Identity | Role | Limited to |
    |---|---|---|
    | the deploy app | Container Registry Repository Writer | the four repositories above |
    | each app's and audit job's | Container Registry Repository Reader | the repository of the image it runs |
    | the executor's | Container Registry Repository Writer | names that start with `ventures/` |
    | the executor's | Container Registry Tasks Contributor, which starts and reads builds | nothing: this role takes no condition |
    | `ventures-pull` | Container Registry Repository Reader | names that start with `ventures/` |
    | `ci-pull` | Container Registry Repository Reader | the CI image's repository |

    A role without its condition covers every repository, so give each its condition. In bash, run `set +H` first, because the conditions hold `!`:

    ```sh
    registry=$(az acr show --name <registry> --resource-group <group> --query id --output tsv)
    R="Microsoft.ContainerRegistry/registries/repositories"
    READ="!(ActionMatches{'$R/content/read'}) AND !(ActionMatches{'$R/metadata/read'})"
    WRITE="$READ AND !(ActionMatches{'$R/content/write'}) AND !(ActionMatches{'$R/metadata/write'})"
    give() { az role assignment create --assignee-object-id "$1" --assignee-principal-type ServicePrincipal --role "$2" --scope "$registry" --condition-version 2.0 --condition "(($3) OR (@Request[$R:name] $4))"; }
    give <executor principalId> "Container Registry Repository Writer" "$WRITE" "StringStartsWithIgnoreCase 'ventures/'"
    give <ventures-pull principalId> "Container Registry Repository Reader" "$READ" "StringStartsWithIgnoreCase 'ventures/'"
    give <ci-pull principalId> "Container Registry Repository Reader" "$READ" "StringEqualsIgnoreCase '<the CI image's repository>'"
    ```

    The slash after `ventures` is required: without it the condition also covers a repository named `ventures-other`. Also give the executor's identity Managed Identity Operator on `ventures-pull` and on `ci-pull`, so that it can hand an app or a runner job that identity. Read on Microsoft Learn on 22 December 2026: "Azure attribute-based access control (Azure ABAC) repository permissions in Azure Container Registry", "Azure Container Registry Microsoft Entra permissions and role assignments overview" and "Azure built-in roles for Containers". The executor starts each build as itself, since a build in this mode has no rights of its own. If `az acr login` refuses the deploy app, give it Container Registry Configuration Reader and Data Access Configuration Reader, never the matching contributor role, which can delete the registry.
  - **Migrations**. Before a deploy whose commit adds a migration, run `node packages/db/migrate.ts` from a checkout of that commit with the server admin's URL, as step 2 does. Then give the deploy the highest migration you applied as its input `migrated_through`, four digits such as `0061`. The deploy refuses, before it signs in to Azure, unless that is the highest number in the deployed commit's `packages/db/migrations/`, and its refusal names that number. A job that runs the migrations from the same image digest comes after the pilot.
  - **Create the apps.** One Container Apps app per process in [spec 02's table](../spec/02-architecture.md#processes-and-data-flow), in one Container Apps environment, each with its own managed identity and its image by digest: `control`, the executor, the runner, the console and `brain`. Step 4 deploys the audit job. The office image's apps run from `/app` with command `node` and these args: `control` `packages/control/loop/main.ts`, the executor `packages/executor/main.ts`, the console `packages/console/main.ts`, and the audit job `packages/audit/job.ts <task>`. Create the Key Vault they read, with the Azure RBAC permission model.
  - **The office's own keys**. No provider gives you these, so make them once, before the apps start. In bash, in an empty folder on the machine that holds `owner.pem`:

    ```sh
    umask 077
    set +H
    vault=<the vault's name>
    vault_id=<the vault's resource id>
    openssl genpkey -algorithm ed25519 -out signing.pem
    openssl pkey -in signing.pem -pubout -out signing.pub.pem
    for k in internal unsubscribe payer console; do openssl rand -hex 32 > "$k.key"; done
    put() { az keyvault secret set --vault-name "$vault" --name "$1" --file "$2" --tags environment=production --query id --output tsv; }
    put control--signing-key signing.pem
    put control--owner-public-key <the path of owner.pub.pem>
    put control--console-key console.key
    put executor--executor-capability-public-key signing.pub.pem
    put executor--executor-internal-key internal.key
    put executor--executor-unsubscribe-key unsubscribe.key
    put executor--executor-payer-key payer.key
    ```

    The executor reads its four by exactly these names, and refuses to start while one is missing or has no `environment` tag. Every other secret it reads needs that tag too. Control, the runner and the console read theirs from files. Add each to its app as a Key Vault reference, mount the app's secrets as a volume, and set the variable to the file's path:

    | Secret | `control` | Runner | Console |
    |---|---|---|---|
    | `control--signing-key` | `SIGNING_KEY` | | |
    | `control--owner-public-key` | `OWNER_PUBLIC_KEY` | | |
    | `executor--executor-internal-key` | `INTERNAL_KEY` | `INTERNAL_KEY` | |
    | `executor--executor-unsubscribe-key` | `UNSUBSCRIBE_KEY` | | |
    | `control--console-key` | `CONSOLE_KEY` | | `CONSOLE_KEY` |

    Give each app's identity Key Vault Secrets User on the secrets it reads and no others. The executor's grant leaves out `control--signing-key`, because whoever holds that key can approve their own actions:

    ```sh
    reads() { who="$1"; shift; for s; do az role assignment create --assignee-object-id "$who" --assignee-principal-type ServicePrincipal --role "Key Vault Secrets User" --scope "$vault_id/secrets/$s"; done; }
    reads <control principalId> control--signing-key control--owner-public-key control--console-key executor--executor-internal-key executor--executor-unsubscribe-key
    reads <runner principalId> executor--executor-internal-key
    reads <console principalId> control--console-key
    az role assignment create --assignee-object-id <executor principalId> --assignee-principal-type ServicePrincipal \
      --role "Key Vault Secrets User" --scope "$vault_id" --condition-version 2.0 \
      --condition "((!(ActionMatches{'Microsoft.KeyVault/vaults/secrets/getSecret/action'}) AND !(ActionMatches{'Microsoft.KeyVault/vaults/secrets/readMetadata/action'})) OR (@Resource[Microsoft.KeyVault/vaults/secrets:name] StringStartsWith 'executor--') OR (@Resource[Microsoft.KeyVault/vaults/secrets:name] StringStartsWith 'con-') OR (@Resource[Microsoft.KeyVault/vaults/secrets:name] StringEquals 'platform--gitlab-ca'))"
    ```

    Read on Microsoft Learn on 22 December 2026: "Provide access to Key Vault keys, certificates, and secrets with Azure role-based access control", "Actions and attributes for Azure Key Vault ABAC conditions (preview)", "Manage secrets in Azure Container Apps" and "az keyvault secret". Then delete the folder. Never replace the payer key. It is how the office tells one customer from another without storing an address, so under a new key each returning customer counts as a new one. To replace the internal or the unsubscribe key, store the new value and restart every app the table names with the executor. A new unsubscribe key breaks the links in mail already sent.
  - **A connector's keys** come later, when a venture's plan makes the connector. The weekly batch gives each one's exact name, `<connector>--<name>`, and step 6 says how to store it.
  - **Control's settings**, from `packages/control/loop/main.ts`: `OFFICE_ENV=production`, `DATABASE_URL` as `office_control`, `ENTITY`, `ENTITY_TZ`, `PORT`, `EXECUTOR_INTERNAL`, `OWNER_PUBLIC_KEY`, `SIGNING_KEY`, `INTERNAL_KEY`, `UNSUBSCRIBE_KEY` and `CONSOLE_KEY`. `ENTITY` is the id step 2's `open` printed, here and on every other process. For the owner's transcript reads, also set `TRANSCRIPTS_ACCOUNT_URL` and `AUDIT_ACCOUNT_URL`, and give control's managed identity read access on the transcripts account. Without these, control lists a finding and transcript reads answer `not_stored`. The deploy sets `COMMIT` and `IMAGE_DIGEST`. Set these too, because `control` starts without them and only lists what is off:
    - `AZURE_CLIENT_ID`, the client id of control's own user-assigned identity. Without it control gets no token for Azure Storage or the brain worker.
    - `BRAIN_DIR=/brain/brain.git`, with `infra/brain`'s `brain-rw` storage mounted at `/brain`; `BRAIN_WORKER_URL`, the brain app's internal URL; `BRAIN_WORKER_APP_ID`, the `workerResource` output of `infra/brain/main.json`; and `BRAIN_BUNDLES`, its `bundleContainer` output. Without the address, the folder and the bundles together, agents have no memory and nothing backs it up.
    - `HEARTBEAT_CONTAINER`, the `container` output of the dead-man's switch below. Without it nothing outside the office notices that the office stopped.
    - `SITES_DOMAIN`, the domain under which each venture's app answers as `https://<app>.<SITES_DOMAIN>`: the ventures' environment's default domain, or yours. Without it no venture's site gets its hourly check.
    - `VENTURE_APPS`, the value the executor has, with `VENTURE_LOCATION`, the region of the ventures' environment such as `westus3`; and `GITLAB_VM` with `GITLAB_LOCATION`, the values the executor has. The agents that write a change plan read them. Without a pair, no agent can name that resource. Control refuses to start with half of one, as `venture_apps_invalid` or `gitlab_vm_invalid`.
    - `KEY_VAULT_URL` and `CI_IDENTITY_ID`, for the ventures' runner jobs: the token keeper's vault, the value the executor has, and the resource id of `ci-pull`. The deploy sets `CI_IMAGE`. Step 7 adds `DOMAIN_REGISTRANT`. `control` fills them into the change plans that name one of [the stack's templates](../spec/18-venture-infrastructure.md#the-shipped-templates). Its log names each one that is missing, and it refuses to start with one it cannot read, such as `ci_identity_invalid`.
  - **The ventures' environment**. Follow the [operator steps](../../infra/ventures/README.md#operator-steps) of `infra/ventures`, once, in a resource group of its own. They give `VENTURE_APPS`, `VENTURE_LOCATION` and `SITES_DOMAIN` their values, and the executor its rights there.
  - **The dead-man's switch.** Follow its [operator steps](../../infra/deadman/README.md#operator-steps) in its own resource group, with control's identity.
  - **The executor's settings**, from `packages/executor/main.ts`: `OFFICE_ENV=production`, `DATABASE_URL` as `office_executor`, `ENTITY`, `AZURE_CLIENT_ID` for its own identity, `VAULT` (the Key Vault's URL), `KEY_VAULT_URL` (the token keeper's, below), and these:
    - `HOST_PORT`, the public port for provider webhooks and the links in mail, and `PUBLIC_BASE`, its public URL. `INTERNAL_PORT` is the port only control and the runner reach, and control's `EXECUTOR_INTERNAL` is its URL. Give the app external ingress to `HOST_PORT`, and add `INTERNAL_PORT` as an additional TCP port that is not external (Microsoft Learn, "Ingress in Azure Container Apps", read 22 December 2026). The CLI takes it only from a YAML file, under `additionalPortMappings`.
    - `OFFICE_CONTROL_URL`, control's internal URL, and `VENTURE_APPS`, the ventures' apps as `<subscription id>/<resource group>`. Without both, no release deploys and none rolls back.
    - With those two, `VENTURE_REGISTRY`, the registry above as `<subscription id>/<resource group>/<registry>`, and `VENTURE_PULL_IDENTITY`, the resource id of `ventures-pull`. The executor refuses to start without them.
    - `GITLAB_VM` (the VM's resource id), `GITLAB_LOCATION` (its region) and `GITLAB_VENTURES_GROUP` (the `ventures` group's numeric id), from [the GitLab runbook](gitlab.md). Without them the executor neither starts the server nor makes a venture's project.
    - `M365_TENANT`, the tenant that holds the ventures' mailboxes. Without it no venture sends or reads mail. For the [weekly isolation test](../spec/07-security.md#microsoft-365-isolation), set `M365_SCAN_CLIENT_ID` (the scan app, whose client secret you store as `executor--m365-scan-client-secret`), `M365_DENY` (mailboxes in the tenant that no venture's app may open), `M365_OUTSIDE` (your own and the recovery mailbox) and `M365_SCOPE_CHANGED_AT` (when you last changed an app's scope). `M365_DENY` and `M365_OUTSIDE` are lists separated by commas.
  - **The console's own process.** Create the console's Container App with public ingress, from the office image, started as `node packages/console/main.ts`. Set its variables, from `packages/console/main.ts`: `PORT`, `CONSOLE_HOST`, `CONTROL_INTERNAL` (control's internal URL), `CONSOLE_KEY` (a file path), `DATABASE_URL` as `office_console`, `ENTITY`, `ENTITY_TZ`, `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET` (a Container Apps Key Vault reference) and `OWNER_OBJECT_ID`. `CONSOLE_HOST` is the passkeys' relying party and the sign-in's redirect host. The console never gets `INTERNAL_KEY`, `SIGNING_KEY` or an owner key.
  - **The console key** is `control--console-key` above, a file on both `control` and the console. It must differ from `INTERNAL_KEY`, or `control` refuses to start with `console_key_is_internal_key`. Without it on `control`, every `/console` route answers 404.
  - **The console's sign-in app.** Register the console's Entra app with the redirect URI `https://<CONSOLE_HOST>/auth/callback`. Put its client secret in Key Vault as `console--entra-client-secret`, give the console's identity that secret with `reads` as above, and reference it as `ENTRA_CLIENT_SECRET`. Point the console host's DNS at the console app, and add the custom domain with a managed certificate for TLS.
  - **The executor's token keeper**. Give the executor's managed identity Key Vault Secrets Officer at the vault scope, because a secret-scope grant needs the secret to exist (Microsoft Learn, "Provide access to Key Vault keys, certificates, and secrets with Azure role-based access control", read 20 December 2026). Narrow it with a role-assignment condition, so it acts only on secret names ending `--gitlab-runner-token`, the names `secretName(<business>, "gitlab-runner-token")` gives in `packages/core/connector/secret-name.ts`. The vault must use the Azure RBAC permission model. In bash, run `set +H` first, because the condition holds `!`:

    ```sh
    az role assignment create --assignee-object-id <the executor identity's principalId> --assignee-principal-type ServicePrincipal \
      --role "Key Vault Secrets Officer" --scope <the vault's resource id> --condition-version 2.0 \
      --description "The executor keeps venture runner tokens only" \
      --condition "((!(ActionMatches{'Microsoft.KeyVault/vaults/secrets/getSecret/action'}) AND !(ActionMatches{'Microsoft.KeyVault/vaults/secrets/readMetadata/action'}) AND !(ActionMatches{'Microsoft.KeyVault/vaults/secrets/update/action'}) AND !(ActionMatches{'Microsoft.KeyVault/vaults/secrets/delete'}) AND !(ActionMatches{'Microsoft.KeyVault/vaults/secrets/backup/action'}) AND !(ActionMatches{'Microsoft.KeyVault/vaults/secrets/recover/action'}) AND !(ActionMatches{'Microsoft.KeyVault/vaults/secrets/purge/action'})) OR (@Resource[Microsoft.KeyVault/vaults/secrets:name] StringLike '*--gitlab-runner-token')) AND ((!(ActionMatches{'Microsoft.KeyVault/vaults/secrets/setSecret/action'}) AND !(ActionMatches{'Microsoft.KeyVault/vaults/secrets/restore/action'})) OR (@Request[Microsoft.KeyVault/vaults/secrets:name] StringLike '*--gitlab-runner-token'))"
    ```

    The first half limits the actions on a secret that exists, which Key Vault judges by the secret's own name (`@Resource`). The second limits set and restore, which it judges by the name in the request (`@Request`), since the secret may not exist yet. Key Vault ABAC has no "ends with" operator, so `StringLike` with a leading `*` does it, and its names are lower case. A name condition on `readMetadata` makes a list call fail with 403; the executor never lists. Read on Microsoft Learn on 21 December 2026: "Actions and attributes for Azure Key Vault ABAC conditions (preview)", "Add role assignment conditions for Key Vault secrets by using Azure CLI (preview)" and "Azure role assignment condition format and syntax". Learn marks Key Vault ABAC as preview. Then see the condition in `az role assignment list --assignee <principalId> --scope <the vault's resource id>`. Set the executor's `KEY_VAULT_URL` to the vault's URL. Without it the executor refuses a new venture project `no_token_store`.
  - **What the runner jobs read**. Give `ci-pull` Key Vault Secrets User on the same vault, narrowed to the runner tokens and GitLab's certificate, which step 6 stores there. Azure reads both for the job, and no code in the job can use the identity:

    ```sh
    az role assignment create --assignee-object-id <ci-pull principalId> --assignee-principal-type ServicePrincipal \
      --role "Key Vault Secrets User" --scope <the vault's resource id> --condition-version 2.0 \
      --condition "((!(ActionMatches{'Microsoft.KeyVault/vaults/secrets/getSecret/action'}) AND !(ActionMatches{'Microsoft.KeyVault/vaults/secrets/readMetadata/action'})) OR (@Resource[Microsoft.KeyVault/vaults/secrets:name] StringLike '*--gitlab-runner-token') OR (@Resource[Microsoft.KeyVault/vaults/secrets:name] StringEquals 'platform--gitlab-ca'))"
    ```
  - **The runner app.** It runs the runner image with command `node packages/runner/main.ts` from `/app`. Set `OFFICE_ENV=production`, `DATABASE_URL` as `office_runner`, `ENTITY`, `OFFICE_CONTROL_URL` (control's internal URL), `INTERNAL_KEY` (the file that holds the same key as control's), `AZURE_CLIENT_ID` for its own identity, `RUNNER_CLI` and `RUNNER_SETUP`. `RUNNER_SETUP` is the path of a JSON file. Its `thirdPartyRoot` is `/opt/third-party`, `registry` is the path of the model registry, `accounts` lists each account as `{ "id", "tool", "order", "home" }` for a plan login or `{ "id", "tool", "order", "key_file" }` for an API key, and `transcripts` is `infra/audit`'s `transcriptsAccount` output. A folder there would keep each session's record on the app's own disk, which the next revision loses. `RUNNER_CLI` is `/opt/clis/@anthropic-ai/claude-code/bin/claude.exe` or `/opt/clis/@openai/codex/bin/codex.js`. Each account is a folder, `/var/lib/runner/accounts/<id>`, on one Azure Files share, `plan-accounts`, mounted at `/var/lib/runner/accounts`. Step 6 adds `sandbox`, the address and key of the app where developer, designer and QA sessions run. Until then those tasks wait, refused `no_sandbox`.
  - **An API key for the agents**, when [your provider's terms](../spec/adr/0004-runtime-on-plan-usage.md#read-your-providers-terms-first) ask for one or your plans are too small. Skip this for plan logins.
    - At the provider, make a workspace or project for the office alone, set its monthly spend limit a little above the cap you mean to sign, and make a key in it. The company's bank account or card must pay for it, or no bank line ever matches.
    - Save the key to a file of its own, so that it never appears on a command line, and upload it to the accounts' share: `az storage directory create --auth-mode login --backup-intent --account-name <account> --share-name plan-accounts --name <id>`, then `az storage file upload --auth-mode login --backup-intent --account-name <account> --share-name plan-accounts --source <file> --path <id>/key`. Delete the file. The runner and the sandbox both read the key there, as `/var/lib/runner/accounts/<id>/key`, so give that path as the account's `key_file`.
    - In the model registry, set `api_key_route.enabled` to `true` and give each binding the provider's current prices, in cents for a million tokens, with the day you read them. A run's ceiling and its cost come from them.
    - Choose the monthly cap. It must be at least 5.5 times the ceiling of the dearest run, or that run never starts: a week may use 12/52 of the cap, and new work stops at 80% of a week. The dearest is a developer's fix, with a budget of 400,000 tokens. At $20 for a million output tokens its ceiling is $8, so the cap must be at least $44. Most runs cost far less than their ceiling, but runs that go on at the same time each need their own.
    - Sign the monthly cap, once your passkey is enrolled as below. On the console's Policy page, set `paid_inference_overage_cents_per_month`, in cents, and sign with your passkey. Treasury holds that money within a minute, as far as free cash covers it, and the Cash page's Agent spend section shows it. Do this before you buy credit from the provider. A payment that comes first waits in suspense until the Controller clears it to 2400.
    - To change a key, upload the new one over it. The next session uses it. To stop spending at once, sign a cap of 0, or revoke the key at the provider.
  - **The brain app.** It runs the brain image with command `python /app/server.py` and the args `infra/brain/main.json` gives, by the [brain's operator steps](../../infra/brain/README.md):
    - Prepare the bound model's folder `<embeddingModel>` with its files, then, on your machine with the brain's requirements installed, run `python packages/brain/model.py --write-manifest <embeddingModel> --model <embeddingModel> --dim <width> --pooling mean --max-tokens <n>`. It writes `manifest.json`, runs the worker's start checks offline (the files, the model's inputs, its output and its width) and prints `embeddingModelSha256=<hex>`. Record that hex as the embedding tier's binding. If it exits 1, it names the check the worker would fail, and the folder keeps no manifest.
    - Deploy `infra/brain/main.json` with `embeddingModel` and `embeddingModelSha256`, that binding. The worker refuses to start, naming `manifest.json`, until the folder is uploaded.
    - Upload the folder to the `models` share, as an Entra identity with Storage File Data Privileged Contributor, from a machine on the environment's subnet: `az storage directory create --auth-mode login --backup-intent --account-name <account> --share-name models --name <embeddingModel>`, then `az storage file upload-batch --auth-mode login --backup-intent --account-name <account> --destination models --destination-path <embeddingModel> --source <folder>`.
    - Live check: restart the worker's revision, and see it print `listening 8080`. A search for a paraphrase ranks the expected claim, which proves the worker accepts the model's ONNX inputs and its `[batch, tokens, dim]` output. Memory under search load fits the template's 2Gi, or raise it.
    - From a shell in the worker's replica, a write under `/models` fails read-only.
  - **Connect GitHub to Azure.** In the Entra admin center, register the deploy app and add a federated credential for GitHub Actions with entity type `Environment` and environment `production` for this repository. Give it only the roles the deploy needs on the apps' resource group, and on each audit job at the job's own scope, never on the audit resource group. Set the repository variables that [the deploy workflow](../../.github/workflows/deploy.yml) reads, each with `gh variable set <name> --body <value>`:
    - `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` and `AZURE_RESOURCE_GROUP`, the apps' resource group;
    - `IMAGE_REPOSITORY`, `BRAIN_IMAGE_REPOSITORY`, `RUNNER_IMAGE_REPOSITORY` and `CI_IMAGE_REPOSITORY`, each as `<registry>.azurecr.io/<name>`, with no name under `ventures/`;
    - `CONTAINER_APPS`, the names of `control`, the executor and the console, separated by spaces: the office image's apps;
    - `BRAIN_APP` and `RUNNER_APP`, the brain worker's app and the runner's app;
    - `SANDBOX_APP`, the sandbox app's resource id, which step 6 gives you. Leave it unset until then: the deploy says that there is no sandbox and goes on. It is the only one that may be empty;
    - `AUDIT_JOB`, the resource ids of step 4's five `audit-<task>` jobs, separated by spaces, from `az containerapp job list --resource-group <audit group> --query "[].id" --output tsv`. The jobs must exist before the first deploy, so deploy step 4's `infra/audit/main.json` first. Each deploy then sets every job to its office image's digest, whatever `jobImage` held.

    The deploy refuses, naming the variable, while any of the others is empty. In the repository's Settings, Environments, `production`, add yourself as a required reviewer.
  - **The replay gate** (G-36). An agent's first run of any task type needs a passing replay, so this comes before the first agent works. On the machine that holds the accounts, run [the replay command](../../evals/README.md#replay-a-task-type) with `--all`, and with `--max-usd` when an API key pays: 49 task types, each a session or more, with a review session for each result a reviewer or a person accepts. Commit what it writes under `evaluations/` in a pull request, and deploy that commit, since `control` reads the folder of its own image. Then set the repository variable `REPLAY_GATE` to `on`, so that a pull request that changes a task type or a role needs its new results. A changed type that is already live then runs three [trials](../spec/06-agents-and-models.md#trials-on-live-tasks) on its real tasks, with everything they do taken back, and ten reviewed runs. If either stage fails, you and the Platform lead get an alert, and that type's work waits until its files are fixed or put back.
  - **Deploy.** Run `gh workflow run deploy.yml --ref main -f migrated_through=<the highest migration you applied>`, and approve it under `production`. Its first command is [the deploy gate](rehearsal.md#the-deploy-gate), so it deploys only a commit a green night tested. It then signs in with OpenID Connect, builds and pushes the office, brain, runner and CI images, and sets each app and audit job to its image's digest. Record the four digests it prints.
  - **Enroll your passkey.** On the console's Passkey page (`/passkey`), create a passkey, sign the record it shows with `node packages/control/authority/passkey.ts <record.json> owner.pem`, and paste the signed record back. From then on you sign in the console, and `owner.pem` stays offline. The Owner decisions page (`/decisions`) must say that the record you signed in step 2 is in force.
  - **Check what each role may decide.** The Permissions page (`/permissions`) must show no role waiting on you. Each venture's general manager waits there once the venture starts, and decides nothing until you sign.
- [ ] **Record.** The office image's digest and the commit, the brain, runner and CI images' digests, the registry's role assignments with their conditions, the model's binding (`embeddingModel` and `embeddingModelSha256`), each app's name, identity object id and latest revision, the deploy run's id, control's `platform.deployed` event, the executor identity's Key Vault grants, the decision record's version, and the passkey's enrollment.
- [ ] **Stop and roll back.** Deactivate a bad revision with `az containerapp revision deactivate --name <app> --resource-group <group> --revision <revision>`, and activate the one before it. Before any customer exists, delete the apps' resource group, never the audit group, and remove the variables with `gh variable delete`.

## 4. Create the audit store, and lock it

- [ ] **Do.** Follow the [audit store's operator steps](../../infra/audit/README.md#operator-steps) in production: deploy `infra/audit/main.json` into the audit resource group, see the Activity Log export's first `PT1H.json` in `insights-activity-logs`, confirm the alert email, and run `audit-segments` once. Run the restore drill that [backups, restore and replay](../spec/07-security.md#backups-restore-and-replay) asks for before the first pilot, in the [restore order](rehearsal.md#restore-order), the agents' memory included. Then, within 24 hours of the last test, lock the `accounting`, `general` and `insights-activity-logs` container policies and the transcripts account's `runs` policy, as [where the records live](../spec/17-audit-and-transcripts.md#where-the-records-live) says.
- [ ] **Record.** Each container's retention in days and its policy's state after the lock, from `az storage container immutability-policy show`, the first export blob's name, the segments run's execution name, and the restore drill's restored time and chain verdicts.
- [ ] **Stop and roll back.** Before the lock, delete and redeploy the audit store as often as a test needs. A lock cannot be undone: once `accounting` is locked, its blobs and account stay for the full 7 years. Lock last, and only after every check above has passed.

## 5. Connect the bank feed, and fund the entity

- [ ] **Do.**
  - **Give the feed its token.** Follow the [Mercury connector's operator steps](../../packages/connectors/mercury/README.md#operator-steps): create a Read Only token in Mercury, and store it in the executor's Key Vault as `executor--treasury-bank-feed-token`. It cannot send money or touch the card, and it is not the bank token of O-12. This is the only bank step you do. From then on `control` reads the account every four hours, and there is nothing to upload.
  - **Check the first read.** Within four hours, the console's Statement page (`/statement`) shows the account's balance. It must equal the balance Mercury shows. If the page says that the lines do not add up, nothing was posted: tell the builders the difference it names.
  - **Record the deposit, then send it.** On the Statement page, under Your deposits, record the O-1 deposit: $500, an equity contribution, the day you send it, and your name as your bank prints it on a transfer. Then send it to the Mercury account (O-2), if step 2 did not wait for it. The first read after it settles matches its line and posts it to owner financing. If you sent it before you recorded it, its line waits in suspense, and the Controller clears it on your signed answer to O-1.
  - **Wait for the treasury review.** Once the deposit is cleared, let the next weekly treasury review run, on Monday at 06:00 in the entity's zone, as [treasury review](../spec/05-treasury.md#treasury-review) says. It waits until suspense is empty.
  - Treasury refuses every reservation as `stale_feed` once the last good read is older than `bank_feed_max_age_hours`, 24 at launch, and the watchdog's `feed` alert says so.
- [ ] **Record.** The first read's balance beside Mercury's, the deposit's date and amount, and that the page shows it as matched, and the `treasury.reviewed` event with the free cash the Cash page shows after it.
- [ ] **Stop and roll back.** To stop the feed, delete its token in Mercury. New spending then stops within `bank_feed_max_age_hours`. Outbound transfers stay blocked at launch (O-12). The money stays in the entity's account until you decide otherwise.

## 6. Connect the providers

- [ ] **Do.** Each connector follows the [connector lifecycle](../spec/03-domain-model.md#connector-lifecycle). A connector's configure step opens an owner exception that gives each of its secrets by its name in Key Vault, never its value. Save each value to a file of its own, so that it never appears in your shell's history, and store it under that name: `az keyvault secret set --vault-name <vault> --name <the name> --file <file> --tags environment=production`. Delete the files, then clear the exception in the console.
  - **Confirm each login.** On the console's Accounts page (`/accounts`), confirm Azure, Stripe, SendGrid, Microsoft 365, Mercury and GitLab, each once you can sign in to it with multi-factor sign-in and its recovery address is one no agent can read ([account directory](../spec/07-security.md#provider-accounts-belong-to-the-owner)). Until you do, no connector at that provider goes live, and `control` refuses to incubate a venture that needs it as `partner_unrecoverable`. If you lose a login, say so on the same page.
  - **Record your vendors and their prices.** On the same page, under Vendors and prices, add each vendor account the company pays. Start with Azure, under the short name `azure`: no hosting change can be approved without it. Name the payment method, never its number. Enter the current price of anything an agent may buy, with the page you read it on, because a purchase at any other price is refused. The next treasury review then puts an item in the weekly batch that asks for the card's monthly limit.
  - **Make each approved purchase**. No connector buys from a vendor yet, so an approved purchase becomes an item on the Weekly batch. It says what to buy, the price and the payment method, and links the vendor's site from your own record. Buy it there within 7 days, then answer Bought. If you do not want to, or the price differs, answer Not bought with a reason, and the money it held is free again. After 7 days with no answer it expires the same way, so answer the ones you did buy: a charge nobody claimed stops new spending until the Controller explains it. The batch also asks you to cancel a subscription at its vendor, and to create, raise or unfreeze a card, in the same way.
  - **Stripe.** One Stripe account per venture, under the company's Stripe login, which you activate, in live mode (O-3).
  - **SendGrid.** The domain, its authentication, and one sender per business (O-17).
  - **Microsoft 365.** One Entra app and one shared mailbox per business, by the [mail bootstrap runbook](m365-bootstrap.md), with its isolation tests. The app's id, its secret and the mailbox's address are the three secrets its exception names.
  - **The bootstrap is the vault clear**. Clearing the `m365-mail` connector's vault exception records its manual bootstrap: in that transaction a `tested` connector goes `live`. No other command records it, and the venture cannot move to operating while a launch-plan connector is not live (`connector_not_live`).
  - **Taking a connector back**. On the Accounts page, under Connectors, Revoke ends a venture's connector at once and for good, with your reason, and nothing goes through it from then on, refunds included. When you had put its keys in the vault, the next weekly batch asks you to take its access away at the provider and delete them. Its GM then plans a new one. A venture that closes needs none of this from you except that last item: `control` revokes its connectors after the dispute window.
  - **The clear's checks.** The executor's verify port checks each account exception against the provider before it clears, and the vault clear refuses `vault_missing`, and the console names each secret the vault lacks or holds without this environment's tag. The vault check reads secret names, never values: you still check each secret's value, and the connector's first provider call proves it.
  - **The virtual mailbox** for O-11. Complete USPS Form 1583 and the provider's identity steps. Then give control the postal address: only control writes the entity's mail footer, and the executor refuses every customer send without one.
  - **The internal GitLab VM**, by the [GitLab runbook](gitlab.md). Its Live rows wait on this step's deployed executor.
  - **The sandbox app**, where developer, designer and QA sessions run. It has no database login, no internal key and no Azure identity its code can use, because those sessions hold a shell and read customers' words. Without it no agent can work on a venture's code.
    - Make one random key of 32 bytes or more in Key Vault, as `platform--sandbox-key`. It opens only the sandbox, so it must differ from `INTERNAL_KEY`.
    - Create a user-assigned identity with Container Registry Repository Reader limited to the runner image's repository, and Key Vault Secrets User on that one secret.
    - Redeploy `infra/gitlab/main.json` with `sandboxImage` (the runner image and digest that the last deploy printed), `sandboxIdentityId`, `sandboxKeyUrl`, `gitlabCa` (GitLab's certificate, from the VM), and `accountsStorage` (the storage account whose share `plan-accounts` holds the accounts' folders). The template names the share itself, so no value given here can mount the agents' memory into the sandbox (G-26).
    - Give the output `sandboxEnvironmentPrincipalId` the role Storage File Data SMB MI Admin on the accounts' storage account, and admit `snet-sandboxes` in that account's network rules. Then restart the sandbox's revision.
    - Mount the same key as a file on the runner's app, and add `"sandbox": { "url": "<the sandboxUrl output>", "key": "<that file's path>" }` to its `RUNNER_SETUP`.
    - Set the repository variable `SANDBOX_APP` to the output `sandboxApp`.
    - Live check, before any venture's work: from a shell in the runner's app, `GET <sandboxUrl>/ready` with the key answers `{"ready":true}`, and without it 401. From a shell in the sandbox, a request to control's internal URL and one to the database both fail.
  - **The ventures' CI jobs**. A venture's launch plan makes its runner job, so you do nothing for each venture. Once, after GitLab's first start, copy its certificate from the VM (`/etc/gitlab/ssl/gitlab.office.internal.crt`) and store it: `az keyvault secret set --vault-name <vault> --name platform--gitlab-ca --file <certificate> --tags environment=production`. The executor reads the same secret to reach GitLab, and without it Azure refuses each runner job. You approve no template: the Controller or the independent reviewer approves each of [the stack's templates](../spec/18-venture-infrastructure.md#the-shipped-templates) before a venture's plan can use it. After a deploy whose commit changed `images/ci.Dockerfile`, the license check or impeccable's pin, a new venture's job gets the new image, and an existing one keeps the image it was made with until the Platform lead's change plan resizes it.
- [ ] **Record.** For each provider: the account, the connector's state after the clear and after its first call, and the test's result. The postal address and the Form 1583 date.
- [ ] **Stop and roll back.** Revoke the provider's key or app grant in its own console, and stop that business from the Cash page. The executor checks the stop before every provider call.

## 7. Check App Service domains

- [ ] **Do.** In the Azure portal, open App Service Domains and start Create on the company subscription. Some subscription types cannot buy a domain, and the form says so. Do not buy one here unless the offer needs it. Then record whom the ventures' domains are registered to, and that you accept the registrar's agreements for each top-level domain they may use, which each purchase repeats to Azure:
  - Read each one's agreements, such as `com`'s, then open every `url` in the answer and read it:

    ```sh
    az provider register --namespace Microsoft.DomainRegistration
    az rest --method post --url "https://management.azure.com/subscriptions/<subscription>/providers/Microsoft.DomainRegistration/topLevelDomains/com/listAgreements?api-version=2024-11-01" \
      --body '{"forTransfer": false, "includePrivacy": true}' --query "value[].{key: agreementKey, title: title, url: url}"
    ```

    A top-level domain whose own record (`GET` on the same address without `/listAgreements`) says `privacy` is false cannot hide the contact, so leave it out.
  - Set control's `DOMAIN_REGISTRANT` to one JSON object: `nameFirst`, `nameLast`, `organization`, `email`, `phone` as `+1.8015550100`, `address1`, `city`, `state`, `postalCode`, `country` as two letters, `agreements` as `{ "com": [the keys it printed] }`, `agreedAt` as the time you accepted, and `agreedBy`, the public IP address you accepted from. The [registrant](../spec/18-venture-infrastructure.md#domains) is the company, at its virtual mailbox. GoDaddy, the registrar, mails that address from `@secureserver.net`, and a domain whose contact nobody confirms can stop answering, so read that mailbox. Without this setting no venture's domain or DNS zone can be planned.
- [ ] **Record.** The subscription's type, `az account show --query "{id:id, name:name}"`, whether the form lets it buy a domain, and the top-level domains whose agreements you accepted, with the date.
- [ ] **Stop and roll back.** Nothing is bought. A domain bought by mistake is the company's for its term: cancel its auto-renew.

## 8. Launch one offer

- [ ] **Do.** Run the whole pilot gate, with the signed record:

  ```sh
  psql "$DATABASE_URL" -At -c "select document from owner_decision_record where entity = '<entity>' order by version desc limit 1" > record.json
  psql "$DATABASE_URL" -At -c "select coalesce(json_agg(document order by seq), '[]') from owner_passkey where entity = '<entity>'" > passkeys.json
  gh api "repos/<owner>/<repo>/actions/workflows/nightly.yml/runs?branch=main&event=schedule&exclude_pull_requests=true&per_page=50" \
    | node tools/pilot-gate.ts --decisions record.json --owner-key owner.pem --passkeys passkeys.json --entity <entity>
  ```

  It must print `pass`.

  **Approve the company's objective.** Once `control` runs, the CEO proposes the company's first objective, and it waits at the top of the Weekly batch page. Approve it, or turn it down with a reason and the CEO writes another. Until one is in force no department and no venture plans any work, and the CEO asks for the next one 14 days before it ends ([spec 16](../spec/16-objectives-and-delivery.md)).

  **Approve the idea's market test**. Once research has an idea worth trying, the Weekly batch asks whether its test may run. It is a real sale to real customers, and nobody has bought the offer when you are asked. Read what is sold, the rule it must meet and the most it can cost, then answer Approve, or Decline with a reason. Declining costs nothing: research comes back with a cheaper test or another idea. When you approve, open an account at an advertising service that lets you prepay a fixed amount, turn automatic reload off, and record it on the Accounts page under Vendors and prices, with the test's budget as its price, charged once. When the venture opens, the batch asks you to make that purchase and gives every setting of the campaign. The test starts then. Until it passes, the venture gets no more money.

  **Practice the stop.** From your own machine, run `DATABASE_URL=<control's URL> node packages/control/loop/stop.ts`. It changes nothing and must print `"stops": []`. That shows you can [stop the company](owner-stop.md) on a day the console is down.

  Then let the GM launch one low-fixed-cost offer, with the 14-day refund (O-10) and a capped tranche. The GM files the offer and Compliance runs its [launch gate](../spec/11-legal-compliance.md#a-ventures-own-offer) without you. Counsel must have confirmed every source and template first, as the [operator steps](../../packages/control/compliance/README.md#operator-steps) say: until then the gate names each one and no checkout opens.
- [ ] **Record.** The gate's `pass` line, the objective's id and deadline, the offer, the tranche's cap, and counsel's confirmations.
- [ ] **Stop and roll back.** Stop the business from the Cash page, or without the console as the [owner stop runbook](owner-stop.md) says. An offer at launch takes one payment, so a stop has no billing to pause. Refunds follow the offer's policy once you resume, because a stop holds them too.

## 9. Exit test

- [ ] **Do.** Wait for an unrelated customer to pay, receive the service, and appear in reconciled books. The GM reports the offer's all-in contribution and explains the cash difference.
- [ ] **Record.** The payment's processor id, the delivery's record, the reconciliation that matched it, and the GM's report.
- [ ] **Stop and roll back.** Use the [owner stop](owner-stop.md), and its exit test: no provider charge or authenticated call after the stop's time, except the stop runbook's own actions.
