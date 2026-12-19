# Venture infrastructure, tools and subscriptions

A venture needs more than an offer before it can sell. Most need:

- a source host and CI, plus runners to build on
- hosting for the product and its background workers, and a database
- a domain, DNS and certificates
- a sending domain for email, and a support mailbox
- products at the merchant processor, and monitoring
- the paid tools, data and licenses the work depends on

This document says how agents plan that stack, pay for it, set it up, keep it lean while the venture runs, and take it down when it closes.

Agents cannot create an account at a new vendor. Providers require a person, and the account's recovery must stay with the owner, as the [owner exceptions inbox](04-authority.md#the-owner-exceptions-inbox) says. Everything around that act is agent work: choosing the vendor and the plan, the price, the terms review, the exact sign-up steps, and all configuration afterwards. The owner's part is one sitting per venture launch, no longer than `provisioning.max_owner_minutes_per_launch`, 60 minutes at launch. Putting a partner connector's secrets in the vault is not part of that sitting: it is its own owner exception, which opens when the configure step writes the connector, as the [connector lifecycle](03-domain-model.md#connector-lifecycle) says. Tools the company runs itself, such as its internal GitLab, need no vendor account at all.

`spec/provisioning/plan.ts` is the reference checker for the plans below. `node spec/provisioning/check.ts` runs it on two plans: the launch of the $49 a month digest in [research](10-research-and-ventures.md#example-a-49-a-month-data-digest), and the company's internal GitLab. It checks that both pass, and that 28 broken copies are each refused for their own reason.

## Three ways to get something

| Path | Used for | How | Who approves |
|---|---|---|---|
| Inside an account the company already has | an Azure resource in the company subscription, a self-hosted tool, a project on the internal GitLab, a DNS record, a runner, a sending domain on the company email service | a change plan for a hosting resource, under [infrastructure changes](16-objectives-and-delivery.md#infrastructure-changes). A typed action for anything else. | the review board for change plans. The GM for actions within the venture. |
| A new plan, seat or add-on at a vendor the company already uses | more CI minutes, a paid tier, another license | a purchase request naming the vendor id, through [the purchase path](05-treasury.md#the-purchase-path). The [recurring cost rule](05-treasury.md#recurring-costs) reserves its term. | `routeApprover`, by amount |
| A vendor the company has never used | a new tool, a data provider, a registrar | an onboarding packet attached to an owner exception. The owner creates the account and attaches the card. `control` verifies the account at the provider and adds the vendor to the registry, as [untrusted input](07-security.md#untrusted-input) requires. Then the purchase follows the second path. | the owner, by creating the account |

An onboarding packet holds:

- the vendor and the plan, with a dated quote
- why no vendor the company already uses can do the job
- the monthly cost, and the commitment at the forecast horizon
- the cancellation path and any notice period
- Compliance's terms review as a decided case: the data classes, whether automated access is allowed, whether agents may use the license, and commercial use
- a draft connector manifest
- the sign-up steps in order, with deep links, ending in what `control` will verify

The CEO's weekly batch carries the packets, and a launch's packets reach the owner together.

## From bill of materials to a running stack

- **Model.** The quant analyst's model record includes the venture's bill of materials, naming each [company library](19-company-library.md#reuse-before-you-create) item it reuses. That is every account, resource, tool, license and subscription the offer needs, each with its setup cost, monthly cost, minimum term, path and owner minutes. The model's fixed costs come from this list. A stack the offer cannot carry then fails in Simulate, not after launch.
- **Screen.** The agent-operability test gains a line: the stack has a path. Every item on the bill has one of the three paths above, and the owner minutes fit the cap.
- **Pitch.** The pitch sets `stack_budget_cents`: the share of the first tranche that covers set-up and the stack's commitments at the forecast horizon. It also states the owner minutes the launch needs. The pitch record carries the figure. `control` refuses a pitch whose figure is above the stack its idea's latest model record states, which counts the same commitments, as `stack_over_model`, and the funding decision refuses a fund whose tranche is smaller than the figure ([funding and incubation](10-research-and-ventures.md#funding-and-incubation)). The provisioning check holds a venture's plan to the latest pitch's figure as well as to the `stack_budget_cents` the plan itself declares.
- **Incubate.** The GM turns the bill into a provisioning plan (`prv_`), a list of steps with their dependencies, and files it with `submit` as the record kind `provisioning.plan`. `control` refuses the plan unless every rule below holds. Then the steps run in dependency order, each through its own path. A failed step stops only the steps that need it.

The rules `control` checks, which `checkPlan` implements:

- The steps form no cycle, and each dependency names a real step.
- Each step has a known kind (change plan, purchase, owner exception or configure) and an accountable role. Its amounts are whole cents and whole months.
- Only an owner exception creates an account. Each owner exception carries a complete packet and its owner minutes. No other step takes owner minutes.
- No owner exception waits on another, so the owner can do them all in one sitting.
- Everything a step creates has a teardown. Every recurring charge has a cancellation path. Every license has a decided terms review.
- A change plan creates only hosting resources or domains.
- The owner minutes total no more than `provisioning.max_owner_minutes_per_launch`.
- The setup costs, plus each monthly charge over the longer of `forecast_horizon_months` and its minimum term, total no more than `stack_budget_cents`. An annual plan therefore commits all twelve months at once.

The example plan commits $110.58 at the horizon. Two owner exceptions take 25 minutes: the support mailbox and the data provider's account. The example predates lead decision L69: a venture's launch plan gets its support mailbox from a `configure` step and the operator's bootstrap, as the standard stack below says, and the example's mailbox step changes to match once batch 8 builds the `verify` port.

Unbuilt, for batch 8 (L69): no owner exception can complete in production. [Security](07-security.md) says `control` verifies the account at the provider before an exception clears, but `control`'s main passes provisioning a `verify` that always answers no, and no port reaches a provider for it, so every `owner_exception` step waits until its deadline and fails. The vendor registry has no production writer either, for the same reason. Batch 8 builds both: a `verify` port through the executor, and the registry entry it writes.

`control` accepts a venture's plan only from its GM, and a company plan only from the Platform lead. It keeps one plan per business and label, so a retry returns the stored plan and another plan under that label is refused. Only a step's accountable role starts it, and only a subscription's accountable role reports its use, decides its renewal or cancels it. `control` runs these same checks, imported from `spec/provisioning/plan.ts`, and refuses a plan with the first problem's code. It also refuses `renew_not_allowed`: a step may set `on_no_decision` to renew only when it creates hosting, a domain or a mailbox. A step may also give the vendor's `notice_days` and mark itself `after_dispute_window` for the teardown. An accepted plan opens all its owner exceptions in one transaction, once every one of them is ready, so they reach the owner in one weekly batch. A change plan step starts only through a change plan at its step's price, which goes to the [review board](16-objectives-and-delivery.md#infrastructure-changes). Its request names the ceilings its spend draws on, such as the venture's tranche, as any spend request does, and treasury refuses a reservation that misses one as `missing_ceiling` (G-12). Once that plan is delegated, `control`'s minute tick applies it, one resource at a time, through the executor's `/infra/apply`, which holds the Azure credentials (step 5 there). Each minute, `control`'s connectors pass then first advances every running plan that has a started change plan step, so a step whose plan is applied is done, and in that step's transaction `control` writes the connector it names `approved`, such as a venture app's `azure-containerapps` (lead decision L52). No other process writes that connector. The pass changes only what the plans' records say changed, so a step whose change is in flight or was withdrawn waits, and a rerun writes nothing more. A purchase step starts only through a purchase request at its step's price that names the plan and the step. The step fails when that request ends `rejected`, `expired`, `returned` or `failed`. So a purchase the executor ends with no effect fails its step at the plan's next advance, once `control`'s minute tick has moved the request to `failed` ([the lifecycle past ready](03-domain-model.md#the-lifecycle-past-ready)). For a venture's plan, `control` then refuses, as `pitch_packet_mismatch`, an owner exception that names the vendor, or the draft manifest's provider, of an onboarding packet the venture's idea's latest pitch carried, unless the step is equal, apart from its id and needs, to a pitched step it matches, which the move into Incubate checked ([funding and incubation](10-research-and-ventures.md#funding-and-incubation)). It refuses, as `pitched_step_repeated`, a second owner exception equal to the same pitched step, which would open a second owner exception for one account. It also refuses, as `packet_terms_not_allowed`, an owner exception whose terms case is not a decided compliance case of the entity whose latest decision allows the packet, by the move into Incubate's own check. A retry of the stored plan skips both checks, which it passed when it was stored, so a terms case reopened since then does not refuse it. Last, `control` refuses, as `over_pitch_stack_budget`, a venture's plan that commits more at the horizon than the `stack_budget_cents` of the venture's idea's latest pitch, even when the plan declares a higher figure of its own. A company plan, and a venture with no pitch, answer only to the plan's own figure.

## The standard stack

| Need | Default | Path |
|---|---|---|
| Source host, code review, issues and container registry | a private project on the company's internal GitLab, under O-18. See [the internal GitLab](#the-internal-gitlab). | inside an account |
| CI and build runners | GitLab CI on ephemeral runners, Azure Container Apps jobs in the company network, one runner per venture | change plan |
| Product hosting and background workers | Container Apps apps and jobs for the venture, scaled to zero | change plan |
| Database | a database for the venture on the company's Postgres server. A separate server needs its own change plan. | change plan |
| Domain | an App Service domain billed to the company subscription, where the subscription is eligible. Otherwise a registrar account the owner creates. | change plan, or a new vendor |
| DNS and certificates | an Azure DNS zone and managed certificates | change plan |
| Email sending | the company's email service, with an authenticated sending domain for the venture | inside an account |
| Support mailbox | a shared mailbox in the owner's tenant, under O-17, read through the venture's own Entra app | `configure` step for its `m365-mail` connector; the operator makes the mailbox and the app in the M365 bootstrap (L69) |
| Payments | the venture's own Stripe account under the company's Stripe login, under O-3, with its products and prices. The launch plan's `stripe` configure step writes the venture's `stripe` connector, and the operator activates the account, makes its restricted key and its webhook endpoint, and puts both secrets in the vault under the connector's scope, as the owner exception the step opens asks, since the processor's code reads one account per connector. A venture whose bill of materials chooses Shopify as its storefront uses Shopify's checkout and payments, with the store plan and its apps as subscriptions, once its connector passes the processor checks. | inside an account. A Shopify store is a new vendor. |
| Monitoring | synthetic checks and error logs, under [QA and tickets](16-objectives-and-delivery.md#qa-and-tickets) | inside an account |
| Paid tools, data and licenses | only what the bill lists | purchase, or a new vendor |

Each item starts on the free or lowest tier that does the job. An upgrade is a purchase whose reason names the limit the venture hit.

A venture's launch plan buys its sending domain with a `domain` change plan step on the company library's domain template. The step has a twelve-month minimum term, renews when nobody decides, and is torn down only after the dispute window. The email-sending step `needs` the domain step, and it names its sender on that domain: `control` completes a SendGrid step only for a sender on a domain of the venture's applied change plans, and it writes the venture's `mail_identity` in the step's transaction. The support mailbox's `m365-mail` connector comes from a `configure` step, because the [connector lifecycle](03-domain-model.md#connector-lifecycle) writes a connector only on a `change_plan` or `configure` step's completion, and the plan check refuses an owner exception that names one (`connector_not_allowed`). The operator makes the shared mailbox and its own Entra app and writes the connector's three vault entries, as [step 1 of the M365 bootstrap](../runbooks/m365-bootstrap.md#1-per-business-mailbox-app-and-scope) says. The executor serves the connector once all three are present, while the venture incubates as well as once it is live (lead decision L64). The operator then clears the vault exception the step opened, with the bootstrap's owner minutes. That clear is the owner's record of the bootstrap, so the connector goes `live` once it is also `tested`, and the executor keeps serving it after the launch (lead decision L74, [connector lifecycle](03-domain-model.md#connector-lifecycle)).

### Runners

CI runs on GitLab Runner, registered to the internal GitLab. Runners run code from a repository on company hosting, so they are held tightly:

- **Private projects only.** Every project on the internal GitLab is private, and the executor refuses to create a project with any other visibility or to change one. Microsoft's runner tutorial recommends self-hosted runners only for private repositories, because a public repository's workflows can run dangerous code on them. See [self-hosted runners in Container Apps jobs](https://learn.microsoft.com/azure/container-apps/tutorial-ci-cd-runners-jobs), read on 29 November 2026.
- **One run, one container.** Each CI job runs in a fresh Container Apps job execution that exits when the job ends. Each venture has its own runner, in the runner subnet, with no route to the control plane, no identity and no registry credential: it pulls its image, pinned by digest, from a registry that needs none. The job's container runs the image's own entrypoint, `gitlab-runner`, with `run-single` and exactly one `--max-builds 1`, and no command or init container replaces it. Its only secret is its runner token, and it sets no other environment variable in plain text but a short allowlist that holds no credential, URL or DSN. An execution is never retried (`replicaRetryLimit` 0), because a retried replica would register as the runner again and take another CI job. Microsoft advises a retry limit of at least 1 for long jobs, since platform maintenance can stop a replica; here a stopped execution fails its one CI job, which GitLab shows and a developer reruns. PR-12e's `checkRunnerJob` holds these rules on `infra/gitlab/main.json`. Runner jobs are triggered by the executor's scheduled poll, PR-12h's choice: the operating loop's every-minute [runner dispatch](14-operating-loop.md#cycles) cycle, which keeps the first pipeline from a deallocated VM within PR-12h's 10 minutes. The poll reads each venture's pending CI jobs with the automation token and starts one execution of that venture's own job for each, with no template override. A scaler that watched pending CI jobs would need a GitLab token and a start right inside the Container Apps environment. See [`infra/gitlab/`](../../infra/gitlab/README.md#why-these-choices).
- **CI never deploys.** A runner holds no production secret. It builds and tests. A deploy is the `deploy.release` action, which the executor runs, as [releases](16-objectives-and-delivery.md#releases) says.
- **Only the executor starts or changes the job.** The runner's registration token lives in the executor's vault scope for the business, and the executor rotates it. The venture's runner connector, of provider `gitlab-runner`, holds only that token: the executor loads no adapter for it and makes no call through it, and its runner poll polls each venture that has a live one. The launch plan's runner step names that connector, so the step's apply writes it and, since it makes no call to test, moves it to `live` at once, as the [connector lifecycle](03-domain-model.md#connector-lifecycle) says. Each venture's runner job is named `job-` and its business id's ULID in lower case, 30 characters, since a Container Apps name takes only lower-case letters, digits and hyphens and is under 32 characters. `infra/gitlab/main.json` and `runnerJob` in `packages/executor/infra/runners.ts` use the same rule. Microsoft warns that an identity that can start a job can reference the job's secrets by name, so no other identity gets start rights: the template grants no role on a runner job, and none on its resource group or subscription, from which a role would be inherited.
- **Docker builds.** Container Apps jobs cannot run Docker inside a container, per the same tutorial. A build that produces a container image uses a daemonless image builder inside the job, or a runner VM that is started for the build and deallocated after it.
- **Cost.** A job costs only while it runs. Past the subscription's monthly free grant in [hosting cost](02-architecture.md#hosting-cost), East US list prices are $0.000024 per vCPU-second and $0.000003 per GiB-second, read from the Azure Retail Prices API on 29 November 2026. A 10-minute run on 1 vCPU and 2 GiB costs about $0.02.

### Domains

App Service domains are billed yearly to the Azure subscription. They are registered through GoDaddy and hosted on Azure DNS, and they support `com`, `net`, `org`, `biz`, `co.uk`, `org.uk`, `nl`, `in` and `co.in`. Microsoft says they are not available on free-trial or credit-based subscriptions, and that some subscriptions need billing history first. See [buy an App Service domain](https://learn.microsoft.com/azure/app-service/manage-custom-dns-buy-domain), read on 29 November 2026. PR-18 checks the company subscription's eligibility.

- The registrant is Agentic First LLC, at the virtual mailbox address under O-11, with a company mailbox as the contact. Privacy protection is on.
- Auto-renew stays on while the venture runs. At wind-down it is turned off only after the dispute window, so customers can still reach the venture's mail.
- An Azure DNS public zone costs $0.50 a month for each of the first 25 zones, plus a charge per query, per the Retail Prices API on 29 November 2026.

## Self-hosted internal tools

The owner decided on 29 November 2026, under O-18, that the company runs its own GitLab, reachable only inside the company network, and that other tools may be self-hosted the same way. A self-hosted tool needs no vendor account. Its only owner minutes are the break-glass confirmation below, 10 in the GitLab plan. It costs hosting, patching and backups instead. Every self-hosted tool follows these rules, and `checkPlan` refuses a plan that breaks one:

- **Internal only.** No public IP address and no public DNS name. The tool sits in the company virtual network, behind network rules that admit only the subnets that need it, and resolves through a private DNS zone.
- **Stopped when idle.** The executor starts the tool when queued work needs it: a sandbox token's mint, an approved `gitlab.create_project` and an approved `library.publish` each hold the VM through their GitLab calls, and start it first when it is deallocated. It deallocates the tool, or hibernates it where the VM size supports that, after `provisioning.self_hosted_idle_minutes_before_stop` minutes idle, 30 at launch. Azure bills no compute for a deallocated VM, only its disks, per [VM states and billing](https://learn.microsoft.com/azure/virtual-machines/states-billing#power-states-and-billing). The tool's change plan approves starting and stopping in advance, and never a resize. A tool that must stay on records why. The executor never starts the VM to poll it: on its runner-dispatch minute it starts CI jobs and reads each venture's default-branch head ([releases](16-objectives-and-delivery.md#releases)) only while the VM is running or backing up, and neither read holds the VM from its idle stop. No pipeline completes while the VM is deallocated, so the first dispatch minute after the next start reads whatever finished before the stop. Under an owner stop the minute sends no head read and still completes, and the first minute after the stop lifts reads what finished meanwhile.
- **Patched on a deadline.** A security release is applied within `provisioning.self_hosted_security_patch_days`, 7 at launch, and the tool never falls more than `provisioning.self_hosted_max_minor_releases_behind` monthly releases behind. Each upgrade is a change plan that takes a backup first and names the restore as its rollback.
- **Backed up whole.** Data, configuration and secrets are all backed up, and the secrets go to Key Vault, not to blob storage. A restore is tested before the tool holds real work, and again each quarter with the Postgres restore drill.
- **Nobody signs in as administrator.** Agents never sign in. The executor holds a scoped automation token in its platform vault scope. The VM's only administrator login is the owner's SSH key, for break-glass use. The owner confirms that key with a console command, which sets the connector manifest's `owner_recoverable_verified_at`, as gate G-24 requires before the connector goes live.
- **The license allows it.** Compliance records the license in a terms case before the plan runs, and the plan step names that case.

### The internal GitLab

GitLab's own requirements set the size. For one node they give a baseline of 8 vCPU and 16 GB of memory, and at least 8 GB in a memory-constrained setup. They advise against burstable instances, network file systems such as Azure Files, and non-SSD storage. See [installation requirements](https://github.com/gitlabhq/gitlabhq/blob/master/doc/install/requirements.md), read from GitLab's official source mirror on 29 November 2026.

- **Edition and license.** GitLab Community Edition. GitLab's license file puts the code outside its `ee/` and `jh/` directories under the MIT Expat license. Its `doc/` directory is under CC BY-SA 4.0, and third-party components keep their own licenses.
- **Size.** It starts at the memory-constrained floor: a D2as_v5 VM with 2 vCPU and 8 GiB, which is not burstable, and a 128 GB premium SSD, with GitLab's bundled Postgres. 2 vCPU is below GitLab's baseline. PR-12h measures clone, merge request and pipeline times, and the Platform lead resizes through a change plan if they miss.
- **When it is created.** It is created when the first venture that ships software is funded, and not before.
- **A venture's project.** A venture gets its private project in the `ventures` group, and its project runner, through the typed action `gitlab.create_project`, which the venture's GM alone approves, so the GM never requests it. The Platform lead requests it from the venture's `gm.launch_plan` task. The draft names only the business. `control` resolves the project's name and path, the business id in lower case, and the license exceptions: the `name@version` dependencies that the business's decided `license_exception` compliance cases allow at submit, sorted, read from the case events in their order, so no agent names its own exceptions and the digest the GM approves covers them. Its execution creates the project, registers the runner and installs the CI template with exactly those exceptions ([`exceptionsOf`](../../packages/core/provisioning/license.ts) is the one rule for both).
- **Access.**
  - The executor reaches it over the network, and so do the developer and QA sandboxes and the runner jobs. Nothing else does.
  - Each venture's sandboxes get a project access token limited to that venture's project, with an expiry. GitLab documents that such a token cannot reach other projects or create other tokens. See [project access tokens](https://github.com/gitlabhq/gitlabhq/blob/master/doc/user/project/settings/project_access_tokens.md). The runner's only egress is `control`, so it asks `control`'s port for the token of the task it is about to run, `POST /runner/mint` with the internal key. `control` asks the executor's `/sandbox/token` only for a task of its entity that is open and due for its next run, names a business, and whose registered type runs in a sandbox (L76). Due is `control`'s one due rule, the one its run request answers, so a sandboxed task that [14's redo rule](14-operating-loop.md) runs again gets a token for each run, and none while a run goes, after an accepted run or at `loop.max_runs_per_task`. The ask is keyed to the task and its run count: every ask for the same next run, such as a retry whose sandbox did not open, shares one executor call and its token, which `control` holds in memory until that run starts and stores nowhere. A failed call made no token, so the next ask calls again. The executor refuses a business of another entity, and mints the token on that venture's project with the automation token: Developer at most, the sandbox's scopes, named for the task and expiring within 7 days, starting the VM first when it is deallocated. Its call is the GitLab tool's `tokens.create`, whose `provider.called` row names the request's SHA-256 and commits before the call, with no action request: `control`'s check of the task is its authority. It is the one GitLab write that runs without a capability. Migration 0035 lists every GitLab write in `capability_operation`, so each needs its action request, and migration 0055 moves `tokens.create` alone to `tool_operation`, because a sandbox token is minted for each sandboxed run, and an action request and capability per run would add an approval that `control`'s check of the task already makes. Every other GitLab write still needs its action request. Neither `control` nor the runner keeps the token. A token that does not arrive leaves the task waiting, refused `no_sandbox`.
  - A venture's project comes from a `gitlab.create_project` the GM approves. The executor runs it once per capability: a private project at the business id in lower case in the ventures group, whose id the executor's `GITLAB_VENTURES_GROUP` names, then a project runner locked to it, then the CI template with the allowed licenses and exactly the exceptions the action's digest covers. It refuses an action whose project is not its business id in lower case. Each call's `provider.called` row names the request and commits before the call, and the first claims the capability, so a replay sends nothing. The runner's registration token lives in the executor's vault scope for the business, as "Only the executor starts or changes the job" says: the executor's keeper writes it there, and the executor's identity holds secret-set on each business's scope and on no other, which the operator grants at deploy time. Tests and the rehearsal use a fake keeper. An executor with no keeper refuses every `gitlab.create_project` as `no_token_store` before any call. Control's `/execute` port dispatches the kind only when `GITLAB_VENTURES_GROUP` is set. `packages/executor/infra/project.ts` holds the rule.
  - Venture apps pull their images from GitLab's container registry over the company network.
  - The [company library](19-company-library.md#design-and-code)'s `library` group has its own group access token in the executor's vault, so a library call reaches no venture's project.
- **The owner's view.** The console shows merge requests, pipelines and issues read through GitLab's API. GitLab's own web interface is not reachable from outside, and the owner decided under O-21 to go without a VPN at launch. For break-glass access, the owner uses the free Azure Bastion Developer tier, where the region offers it. Microsoft describes that tier as SSH to one VM at a time, not for production use. Where the region does not offer it, the owner deploys a paid Bastion host for the session and removes it afterwards. See [Bastion SKUs](https://learn.microsoft.com/azure/bastion/bastion-overview#skus).
- **Backups.** `gitlab-backup` runs to a versioned blob container before each stop that follows work. The data changes only while the VM runs, so a backup at each stop covers every change, and none is missed while the VM is deallocated overnight. A VM that never sits idle is still backed up: once its last backup, or its start, is 24 hours old, a backup runs at the first moment no work holds the tool, or under the work once `provisioning.self_hosted_idle_minutes_before_stop` more minutes pass without one. A restarted executor counts those 24 hours from the latest `backup.finished`, not from its own start, and reads the VM's power state at its first minute's check. It treats a VM it finds running as changed since that backup, with its idle minutes counted from then, and a VM it finds deallocated as unchanged since a good one. The executor records every backup as `backup.finished`, and a failed one raises the [watchdog](14-operating-loop.md#watchdog)'s backups alert to the Platform lead until a later backup succeeds, under one alert however many fail in a row. So does a VM that has run more than 26 hours since its last good backup. A failed backup is retried an hour after it began, not a day later. GitLab's backup leaves out its configuration files and its secrets file, so those are backed up separately: the configuration to the same container, and the secrets to Key Vault. See [backing up GitLab](https://github.com/gitlabhq/gitlabhq/blob/master/doc/administration/backup_restore/backup_gitlab.md).
- **Patching.** GitLab ships a minor release monthly and patch releases twice a month. It backports security fixes to the current and previous two monthly releases only, so `self_hosted_max_minor_releases_behind` is 2. GitLab's releases API does not mark which releases fix security issues, so the daily version check treats every newer patch release as one, due `self_hosted_security_patch_days` after its release date. See [GitLab's maintenance policy](https://github.com/gitlabhq/gitlabhq/blob/master/doc/policy/maintenance.md).
- **Audit.** The trail's effects feed for GitLab is its API: merged merge requests, pipelines, deployments and new tokens. The VM's starts, stops and resizes come from the Activity Log. See [audit](17-audit-and-transcripts.md#reconciling-against-the-providers).

The cost, from East US list prices read from the Azure Retail Prices API on 29 November 2026:

| Running mode | VM | Disk | Per month | Reserved at the 3-month horizon |
|---|---|---|---|---|
| Always on, at GitLab's baseline size, F8s_v2 | $0.338 an hour, $246.74 | $19.71 | $266.45 | $799.35 |
| Always on, D2as_v5 | $0.086 an hour, $62.78 | $19.71 | $82.49 | $247.47 |
| On demand, D2as_v5 for about 6 hours on each of 22 working days | $11.35 | $19.71 | $31.06 | $93.18 |

At opening, free cash is $400, with $60 in `tools` and $60 unallocated. The baseline size alone would need twice the free cash, so it is out. Running the small VM always on would need more than `tools` and `unallocated` together. `spec/provisioning/company-gitlab.json` is the on-demand plan. With its network and backup storage, it commits $94.98 at the horizon. Managed Postgres also draws on `tools`, reserving $48. Together that is $142.98, against $120 in `tools` and `unallocated` combined. So the CEO must also move about $23 from `research`, or the plan waits until receipts raise free cash. The treasury checks enforce this whichever happens first. The 6-hour day is a planning assumption. The Platform lead's monthly hosting review compares it with the hours billed.

## Subscriptions and licenses

Every recurring charge and every license is a subscription (`sub_`). Each record holds:

- the vendor and plan, and the business, or the company with each venture's allocation share
- seats, unit price, billing period and minimum term
- the renewal date, the cancellation method and the notice period
- the accountable role and the data classes
- the terms case for a license
- the last-used date and the treasury reservation
- `on_no_decision`: what happens at the notice deadline if nobody decides, renew or cancel. The approver sets it at purchase, and only hosting, domains and mailboxes may use renew.

| From | Trigger | To |
|---|---|---|
| none | treasury reserves its purchase or its change plan's cost, in the same transaction (G-75) | `active` |
| `active` | `provisioning.renewal_review_days` before the notice deadline: the renewal date less the vendor's notice period, and at least the day before it | `renewal_due`, with a review task for the accountable role, due as the deadline day ends |
| `renewal_due` | the role decides to renew | `active`, with the next term reserved |
| `renewal_due` | the role decides to cancel, or the notice deadline passes and `on_no_decision` is cancel | `cancelled`, ending at the term's end, or, when given after the notice deadline, at the next term's end, with that term reserved at once |
| `renewal_due` | the notice deadline passes and `on_no_decision` is renew | `active`, with a follow-up to the role above |
| `active` | the role cancels it | `cancelled`, ending as above |
| `cancelled` | the term ends | `ended` |

The rules:

- No recurring charge runs without a subscription record. A card charge that matches no active subscription goes to suspense, which blocks new reservations until the Controller resolves it. See [feed freshness](05-treasury.md#feed-freshness). The ledger matches a charge to a subscription's first open month, by amount, merchant and the day of its receipt plus one month for each later month, and offers that month only while the subscription is `active` or `renewal_due`, or `cancelled` with the month's day before its term's end. So a charge for an ended subscription, or for a month past a cancelled one's end, goes to suspense even when treasury still holds a reservation for it.
- The provisioning step that created a subscription fills in its register fields once, from the plan's step: vendor, plan, unit price, cancellation, notice days, data classes, terms case, item kind and `on_no_decision`, which defaults to cancel. Its term runs from its first month's day, as [recurring costs](05-treasury.md#recurring-costs) defines it, however late the step registers it. A database trigger allows only the moves in the table above and keeps those fields as first written.
- A purchase request for a plan's step names the plan and the step, and only a request that names them starts the step. While that step is pending in a running plan, the daily review leaves the request's subscription to it, even when treasury reserved the purchase first, so the step fills in the register, not the defaults below.
- A subscription bought outside a plan is registered by the next daily review, once, with defaults for what its request does not carry: its request id as the plan, one seat, no notice period, and no data classes but a change plan's own. A change plan buys hosting or a domain, cancelled through the API, which renews when nobody decides. A purchase is a tool, cancelled on the billing page, which is cancelled. Its terms run from its first month's day, and its idle days from the day it registers. A purchase's request carries no data classes and no terms case, so its registration also opens an owner exception for the license determination: whether it is a license, under which terms, and which data classes it receives.
- `control` runs the daily review as the `subscription.daily_review` cycle: it registers subscriptions bought outside a plan, opens review tasks (`procurement.subscription_review`), applies `on_no_decision` on the day after the deadline, since a decision counts through the deadline day, ends cancelled subscriptions at their term's end, releases the reservations past that end, and opens cancel tasks for idle subscriptions. Treasury reserves no month from a cancelled subscription's end on, neither for a charge nor for a retry, since it reads the end before it reserves forward, so the review releases only months reserved before the cancellation.
- An undecided renewal review is a follow-up, and it climbs the [accountability chain](14-operating-loop.md#accountability) like any other. Until the notice deadline the item is the review task, which stays open until a decision, so detection's `unassigned` and `stalled` rules see it. A renewal the deadline gives opens one `undecided_renewal` follow-up, held by the role above the subscription's accountable role. It clears once the accountable role, or the follow-up's holder or the role above acting on the work, decides on the subscription. Renew keeps the term the default started. Cancel ends the subscription at that term's end. A cancellation the deadline gives stands and opens no follow-up, since nothing is left to decide.
- The role's decision answers its review task, and a cancellation answers an idle cancel task too. The notice deadline's decision does the same. `control` cancels each such task that is still open, in the decision's transaction, because a decision is no run with a result to accept. A worker's note on a renewal review is input to the decision, and the task type's check never accepts it.
- A subscription unused for `provisioning.idle_days_before_cancel`, 30 at launch, opens a cancel task for its role. Usage comes from the vendor's API where it reports usage, and otherwise from the connector's calls.
- Compliance reviews each license's terms before its purchase. A per-person seat that several agents share breaks most terms of that kind. An agent may use a license only when its terms allow automated use or name the company as the licensee. Assets shipped in a product also need the right to redistribute.
- Venture code uses open-source dependencies under the licenses in `provisioning.open_source_allowed` only. CI checks every dependency's license. Any other license opens a compliance case before the pull request can merge.
- A tool that several ventures use is a company subscription. Its cost is allocated to the ventures by usage in the economic view, and it outlives any one venture.

## Teardown

When a venture moves to `winding_down`, the GM runs the plan's teardown in reverse dependency order:

1. Cancel each subscription. A notice period stays a treasury obligation until it ends.
2. Remove hosting resources through removal plans. A database is dropped only after the dispute window.
3. Archive the repository read-only, and revoke the runner's registration and every connector scope.
4. Turn off domain auto-renew after the dispute window, unless the CEO decides to keep the domain with the brand.
5. Archive the brand kit, the designs and any reusable code in the [company library](19-company-library.md#brands). They are company property and are never deleted.

Gate G-43 already refuses to close a venture with a live subscription or connector.

`control` runs the teardown from the plan it accepted, only for the venture's GM, and refuses it while the venture is not `winding_down`. A step comes down only once every step that needs it is down. When the teardown starts, the plan's owner exceptions still open are withdrawn from the owner's batch. A step that created nothing, because it never started, failed, its change plan never applied or its owner exception was withdrawn, is down at once. A purchase whose request is still undecided comes down once the request is decided or expires, with its subscription cancelled if treasury reserved it. A step marked `after_dispute_window` waits for the window. Otherwise its subscription is cancelled, a change plan step's resources leave through a removal plan that goes to the review board like any other, and any other step's teardown is its role's act, which the role reports. Each run changes only what moved since the last.

## Who does what

| Role | Part |
|---|---|
| GM | the venture's bill of materials and provisioning plan, approvals within its limits, and the teardown |
| Platform lead | the company-level stack: the internal GitLab and its patches, backups, starts and stops, runner images, shared monitoring, and the infrastructure steps of every plan, as change plans |
| Procurement | vendor choice, quotes, onboarding packets, the subscription register, and renewal and idle reviews |
| Controller | the commitments, suspense for unmatched charges, and the allocation of shared tools |
| Compliance | terms and license reviews, and open-source exceptions |
| Developer | the repository's CI configuration and dependencies, with the license check passing |
| Designer | the brand kit and the design work, with impeccable |
| Quant analyst | the bill of materials in the model record |
| Owner | the accounts in the onboarding packets, and nothing else |

## Policy

The `provisioning` section of `spec/policy/operating.launch.json`:

| Key | Launch value | Means |
|---|---|---|
| `max_owner_minutes_per_launch` | 60 | the longest owner sitting a launch may need |
| `renewal_review_days` | 14 | how far ahead of a renewal its review opens |
| `idle_days_before_cancel` | 30 | how long a subscription may go unused before a cancel task opens |
| `self_hosted_idle_minutes_before_stop` | 30 | how long a self-hosted tool may sit idle before it is stopped |
| `self_hosted_security_patch_days` | 7 | the deadline for applying a security release to a self-hosted tool |
| `self_hosted_max_minor_releases_behind` | 2 | how many monthly releases a self-hosted tool may fall behind |
| `open_source_allowed` | MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Unlicense, CC0-1.0 | dependency licenses that need no compliance case |

One rule reads a license against `open_source_allowed`, in venture CI's license job and in the [company library](19-company-library.md#design-and-code) alike, and `packages/core/provisioning/license.ts` holds it. A license is an SPDX license expression. An OR needs one side on the list and an AND every side. AND binds tighter than OR, and WITH tighter than AND, as SPDX 2.3 Annex D says. Parentheses nest, identifiers match without regard to case, and an expression that does not parse is outside the list. `id WITH exception` needs the id on the list and the exception on the allowed exceptions. That list is empty until an owner decision adds one, so every WITH needs a compliance case.

The rules in this document are gates G-74 to G-79 in the [gate register](15-gates.md).
