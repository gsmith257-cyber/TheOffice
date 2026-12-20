# First live pilot runbook

The owner's checklist for build plan [PR-18](../spec/13-build-plan.md#pr-18-first-live-pilot): provision production per [ADR 0003](../spec/adr/0003-postgres-paid-from-first-pilot.md), fund the entity, connect the providers, and launch one low-fixed-cost offer with a capped tranche. It ends when an unrelated customer pays, receives the service and appears in reconciled books, the [first milestone](../spec/01-charter.md#first-milestone).

**Status: draft.** It lands under PR-17 (lead decision L82, D4 a'), so PR-18 stays the pilot's own pull request. A step marked **Unbuilt (batch 8, lane X)** names code that lane has not built yet. Each batch 8 combine updates the marks its lanes built, and the final verifier checks every name against the built code.

Only the owner runs these steps. They need the subscription, the bank and the providers' consoles, and builders never hold production credentials. Each step says what to do, what to record, and how to stop and roll back. Record each item in PR-18's Live results, with the date, the command or screen, and what it printed. Do the steps in order, and do not start a step until the one before it is recorded.

## Before you start

- [ ] PR #27 and batch 8's pull request are merged, so `main` has `tools/pilot-gate.ts` with `--before-record` and `.github/workflows/deploy.yml` with PR-18a's deploy steps.
- [ ] You hold the owner key's PEM, the public half that control reads from `OWNER_PUBLIC_KEY`, and the passkey you sign with in the console.
- [ ] `gh` is signed in as you, and `az` is signed in to the company subscription.
- [ ] The company's card pays for hosting ([O-8](../spec/01-charter.md#owner-decisions)), so the O-1 deposit is in the bank before step 2 bills anything. Step 5 records it.

**Stop at any point.** Until step 3 deploys control, nothing runs: delete what the last step created, and stop. From step 3 on, use the owner stop on the console's Cash page (`/`): stop the entity or the whole portfolio. The stop's steps and its exit test are in [the owner stop](../spec/07-security.md#the-owner-stop). Resume from the same page, scope by scope, only after reconciliation shows no unexplained difference.

## 1. Run the pilot gate before the record

- [ ] **Do.** From a clone of `main`:

  ```sh
  gh api "repos/<owner>/<repo>/actions/workflows/nightly.yml/runs?branch=main&event=schedule&exclude_pull_requests=true&per_page=50" \
    | node tools/pilot-gate.ts --before-record
  ```

  The production decision record does not exist yet: you sign it in the console in step 3. `--before-record` skips only that check. It still refuses a night that is not green on its first attempt, fewer than seven nights, and an owner decision the charter does not mark `decided`, as [the pilot gate](rehearsal.md#the-pilot-gate) says. It must print `ready for the record`, never `pass`. On 20 December 2026 the charter marks O-6 `decided in part`, so the gate refuses until you decide it and the charter says so.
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
- [ ] **Record.** Each option's answer with its source and the date, each price you read, the server's name, region and SKU, and both migrate runs' output. The [recurring cost rule](../spec/05-treasury.md#recurring-costs) reserves three months of the price: $48 of the $60 opening `tools` envelope at $16.
- [ ] **Stop and roll back.** The database holds no live data yet: delete the server, and the charge stops.

## 3. Create the apps and deploy the control plane

- [ ] **Do.**
  - **Build the image.** Unbuilt, and no batch 8 lane builds it: nothing in the repository builds or pushes the control plane's image. Build it from the commit you deploy, push it to the company's registry, and record its digest, `sha256:<64 hex>`. The deploy sets that digest and the commit on every app as `IMAGE_DIGEST` and `COMMIT`. A production `control` refuses to start without both (lead decision L27), and records them in `platform.deployed`. Nothing checks that the digest was built from the commit: you do.
  - **Create the apps.** One Container Apps app per process in [spec 02's table](../spec/02-architecture.md#processes-and-data-flow), in one Container Apps environment, each with its own managed identity and the image by digest: `control`, the executor, the runner, the console and `brain`. Step 4 deploys the audit job. Create the Key Vault they read, with one secret scope per business.
  - **Control's settings**, from `packages/control/loop/main.ts`: `OFFICE_ENV=production`, `DATABASE_URL` as `office_control`, `ENTITY`, `ENTITY_TZ`, `PORT`, `EXECUTOR_INTERNAL`, `OWNER_PUBLIC_KEY`, `SIGNING_KEY`, `INTERNAL_KEY` and `UNSUBSCRIBE_KEY`. The deploy sets `COMMIT` and `IMAGE_DIGEST`.
  - **The console's own process.** Unbuilt (batch 8, lane M2). The console runs as its own process, holding only the `office_console` pool and the Entra and passkey settings, and calls `control`'s internal port with the internal key (L82, D11 b). Its settings are planned as `CONSOLE_PORT`, `CONSOLE_HOST` (the passkey's relying party id), `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET` (a Container Apps Key Vault reference) and `OWNER_OBJECT_ID`, as the batch 8 plan's frozen names give them. M2 fixes the final names.
  - **The console's sign-in app.** Unbuilt (batch 8, lane M2). In the Entra admin center, register it with the redirect URI `https://<console host>/auth/callback`, put its secret in Key Vault, and set the console's `ENTRA_*` settings and `OWNER_OBJECT_ID`. Set the console host's DNS and TLS.
  - **The executor's token keeper** (lead decision L17). Unbuilt (batch 8, lane K3). Give the executor's identity secret-set on each business's Key Vault scope, and on no other scope, and set the executor's `KEY_VAULT_URL`. Until the keeper is built, the executor refuses every `gitlab.create_project` with `no_token_store`.
  - **Connect GitHub to Azure.** In the Entra admin center, register the deploy app and add a federated credential for GitHub Actions with entity type `Environment` and environment `production` for this repository. Give it only the roles the deploy needs on the apps' resource group. Set the repository variables that [PR-18a's deploy steps](../spec/13-build-plan.md#pr-18a-the-deploy-workflows-live-steps) read, each with `gh variable set <name> --body <value>`: `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_GROUP`, `IMAGE_REPOSITORY`, `CONTAINER_APPS` (the apps' names, separated by spaces) and `IMAGE_DIGEST`. In the repository's Settings, Environments, `production`, add yourself as a required reviewer.
  - **Deploy.** Run `gh workflow run deploy.yml --ref main`, and approve it under `production`. Its first command is [the deploy gate](rehearsal.md#the-deploy-gate), so it deploys only a commit a green night tested. It then signs in with OpenID Connect and runs `az containerapp update` for each app in `CONTAINER_APPS`.
  - **Sign the decisions.** Unbuilt (batch 8, lane M2), because the console needs its own process to be reachable. In the console, enroll your passkey on the Passkey page (`/passkey`). On the Owner decisions page (`/decisions`), sign the record of O-1 to O-22 with their review dates.
- [ ] **Record.** The image digest and the commit, each app's name, identity object id and latest revision, the deploy run's id, control's `platform.deployed` event, the executor identity's Key Vault grants, and the decision record's version.
- [ ] **Stop and roll back.** Deactivate a bad revision with `az containerapp revision deactivate --name <app> --resource-group <group> --revision <revision>`, and activate the one before it. Before any customer exists, delete the apps' resource group, never the audit group, and remove the variables with `gh variable delete`.

## 4. Create the audit store, and lock it

- [ ] **Do.** Follow the [audit store's operator steps](../../infra/audit/README.md#operator-steps) in production: deploy `infra/audit/main.json` into the audit resource group, see the Activity Log export's first `PT1H.json` in `insights-activity-logs`, confirm the alert email, and run `audit-segments` once. Run the restore drill that [backups, restore and replay](../spec/07-security.md#backups-restore-and-replay) asks for before the first pilot, in the [restore order](rehearsal.md#restore-order). Then, within 24 hours of the last test, lock the `accounting`, `general` and `insights-activity-logs` container policies and the transcripts account's `runs` policy, as [where the records live](../spec/17-audit-and-transcripts.md#where-the-records-live) says.
- [ ] **Record.** Each container's retention in days and its policy's state after the lock, from `az storage container immutability-policy show`, the first export blob's name, the segments run's execution name, and the restore drill's restored time and chain verdicts.
- [ ] **Stop and roll back.** Before the lock, delete and redeploy the audit store as often as a test needs. A lock cannot be undone: once `accounting` is locked, its blobs and account stay for the full 7 years. Lock last, and only after every check above has passed.

## 5. Fund the entity, and keep the bank feed fresh

- [ ] **Do.** Make the O-1 deposit, an equity contribution of $500, into the Mercury account (O-2), if step 2 did not wait for it.
  - **Upload the bank statement.** Unbuilt (batch 8, lane H3). On the console's Statement page, upload the bank's CSV, signed in as yourself, and the Controller imports it. Do it every day from now on: treasury refuses every reservation `stale_feed` once the last import is older than `bank_feed_max_age_hours`, 24 at launch, and the watchdog's `feed` alert says when it is. No production code imports a statement until H3's page lands.
  - Once the imported statement shows the deposit, let the next weekly treasury review run, on Monday at 06:00 in the entity's zone, as [treasury review](../spec/05-treasury.md#treasury-review) says. It waits until suspense is empty.
- [ ] **Record.** The deposit's bank reference and date, each upload's day and line count, and the `treasury.reviewed` event with the free cash the Cash page shows after it.
- [ ] **Stop and roll back.** Outbound transfers stay blocked at launch (O-12). The money stays in the entity's account until you decide otherwise.

## 6. Connect the providers

- [ ] **Do.** Each connector follows the [connector lifecycle](../spec/03-domain-model.md#connector-lifecycle). A connector's configure step opens an owner exception that names its vault secrets, never their values (lead decision L61 C). Write those secrets into the connector's vault scope, then clear the exception in the console.
  - **Stripe.** One Stripe account per venture, under the company's Stripe login, which you activate (L61 A), in live mode (O-3).
  - **SendGrid.** The domain, its authentication, and one sender per business (O-17).
  - **Microsoft 365.** One Entra app and one shared mailbox per business, by the [mail bootstrap runbook](m365-bootstrap.md), with its isolation tests (L64). Write the app's id and secret and the mailbox address, `m365-mail/mailbox`, into that business's `m365-mail` vault scope in one step.
  - **The bootstrap is the vault clear** (L74). Clearing the `m365-mail` connector's vault exception records its manual bootstrap: in that transaction a `tested` connector goes `live`. No other command records it, and the venture cannot move to operating while a launch-plan connector is not live (`connector_not_live`).
  - **The clear's checks.** Unbuilt (batch 8, lane A1). The executor's verify port checks each account exception against the provider before it clears, and the vault clear refuses `vault_missing`, naming each secret the vault lacks. Until A1's items land, check the account and the vault's secret names yourself before each clear.
  - **The virtual mailbox** for O-11. Complete USPS Form 1583 and the provider's identity steps. Then give control the postal address: only control writes the entity's mail footer, and the executor refuses every customer send without one.
  - **The internal GitLab VM**, by the [GitLab runbook](gitlab.md). Its Live rows wait on this step's deployed executor.
- [ ] **Record.** For each provider: the account, the connector's state after the clear and after its first call, and the test's result. The postal address and the Form 1583 date.
- [ ] **Stop and roll back.** Revoke the provider's key or app grant in its own console, and stop that business from the Cash page. The executor checks the stop before every provider call.

## 7. Check App Service domains

- [ ] **Do.** In the Azure portal, open App Service Domains and start Create on the company subscription. Some subscription types cannot buy a domain, and the form says so. Do not buy one here unless the offer needs it.
- [ ] **Record.** The subscription's type, `az account show --query "{id:id, name:name}"`, and whether the form lets it buy a domain.
- [ ] **Stop and roll back.** Nothing is bought. A domain bought by mistake is the company's for its term: cancel its auto-renew.

## 8. Launch one offer

- [ ] **Do.** Run the whole pilot gate, with the signed record:

  ```sh
  psql "$DATABASE_URL" -At -c "select document from owner_decision_record where entity = '<entity>' order by version desc limit 1" > record.json
  psql "$DATABASE_URL" -At -c "select coalesce(json_agg(document order by seq), '[]') from owner_passkey where entity = '<entity>'" > passkeys.json
  gh api "repos/<owner>/<repo>/actions/workflows/nightly.yml/runs?branch=main&event=schedule&exclude_pull_requests=true&per_page=50" \
    | node tools/pilot-gate.ts --decisions record.json --owner-key owner.pem --passkeys passkeys.json --entity <entity>
  ```

  It must print `pass`. Then let the GM launch one low-fixed-cost offer, with the 14-day refund (O-10) and a capped tranche. Its [launch gate](../spec/11-legal-compliance.md#launch-gate) needs counsel's confirmations from PR-14.
- [ ] **Record.** The gate's `pass` line, the offer, the tranche's cap, and counsel's confirmations.
- [ ] **Stop and roll back.** Stop the business from the Cash page. The stop pauses its billing or keeps delivering what customers paid for, as you choose, and refunds follow the offer's policy.

## 9. Exit test

- [ ] **Do.** Wait for an unrelated customer to pay, receive the service, and appear in reconciled books. The GM reports the offer's all-in contribution and explains the cash difference.
- [ ] **Record.** The payment's processor id, the delivery's record, the reconciliation that matched it, and the GM's report.
- [ ] **Stop and roll back.** Use the owner stop, and its exit test: no provider charge or authenticated call after the stop's time, except the stop runbook's own actions.
