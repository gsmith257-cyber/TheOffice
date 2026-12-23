# Internal GitLab runbook

The operator's steps for the company's internal GitLab, deployed from [`infra/gitlab/`](../../infra/gitlab/README.md). The template, the executor's power machine and the runner dispatch are proved against fakes in `packages/executor/infra/` and `packages/connectors/gitlab/`. Every step here runs against real Azure and a real GitLab, so it is the operator's: builders hold no production credential. Record each result in the pull request or the plan's change record, with the date.

## First start

1. Read the NAT gateway's price from the Azure Retail Prices API for the region, and Container Apps' Consumption prices if it is not East US, and record them with the date.
2. Confirm the api-versions: compute 2024-07-01 in `infra/gitlab/main.json`, Container Apps jobs 2025-01-01 in `packages/control/infra/stack/runner-job.json`, and compute 2024-07-01 and jobs 2024-03-01 in `packages/executor/infra/compute.json`.
3. Deploy `infra/gitlab/main.json` with `upgradeEgress` true, as the operator steps in [`infra/gitlab/README.md`](../../infra/gitlab/README.md#operator-steps) say.
4. Through Azure Bastion, as the owner, wait for cloud-init to finish, then read the initial root password once from `/etc/gitlab/initial_root_password` and set a new one that only the owner holds.
5. Create the `ventures` group. Create a group access token on it with the Owner role and the scopes `api` and `create_runner`, and store it in the executor's Key Vault as `executor--platform-gitlab-automation-token`: save it to a file, then `az keyvault secret set --vault-name <vault> --name executor--platform-gitlab-automation-token --file <file> --tags environment=production`, and delete the file. Do not paste it anywhere else. Store GitLab's certificate as [step 6 of the first pilot runbook](first-pilot.md#6-connect-the-providers) says, or the executor cannot reach GitLab.
6. Run `office-gitlab-backup` once by hand, and check that the container holds `data/` and `config/` and the vault holds the three secrets.
7. Redeploy with `upgradeEgress` false, then remove the NAT gateway and its public address.
8. Sign out. On the console's Accounts page, the owner confirms GitLab, which says that the break-glass key works ([account directory](../spec/07-security.md#provider-accounts-belong-to-the-owner)).

## Live checks for PR-12h

Run these in `dev` and record each number.

Only Restore and Port scan can run today. Every other row needs `power`, the runner dispatch or the version check running in a deployed executor. The wiring is built: `packages/executor/main.ts` imports `power`, the Azure applier, `runners.dispatch` and the version check, and serves them in the running executor, as the night does against the fakes. What the rows wait on is the operator's Azure: the production executor deployed with its managed identity, per step 3 of the [first pilot runbook](first-pilot.md). Until then, record each of those rows as waiting on it. The Upgrade section's first step waits on it too.

| Check | How | Record |
|---|---|---|
| Idle stop | Leave the tool with no work for `provisioning.self_hosted_idle_minutes_before_stop` minutes, 30 at launch. | the Activity Log's backup run command and deallocate, with their times, and the `backup.finished` event with trigger `stop` |
| Busy VM backup | Keep work on the tool, so it never stops, until its last backup or its start is 24 hours old. With no work at that moment the backup runs at once; with work held through it, it runs 30 minutes later under the work. | the run command's time against the last backup's, its `backup.finished` trigger (`idle` or `forced`), and that the work under it finished |
| Failed backup | Make `office-gitlab-backup` exit non-zero once, for example by revoking the VM identity's role on the backup container, then let the tool stop. | the `backup.finished` event with `ok` false, the watchdog's backups alert to the Platform lead, and that the next good backup clears it |
| Start on the next merge request | From a fixture venture's sandbox, clone its project, push a branch with a `.gitlab-ci.yml`, and open a merge request while the VM is deallocated. | the start time, from the start call to GitLab answering its version API |
| Clone, merge request and pipeline times | The same run, on the D2as_v5. | clone, merge request and pipeline seconds. If they miss, the Platform lead proposes a resize as a change plan. |
| Perf: first pipeline from deallocated | The time from the merge request to the runner job's execution starting. | seconds, against 10 minutes. The fakes give 270 seconds of boot, VM and GitLab, plus up to a minute of poll. |
| Runner trigger | Record that the `runners.dispatch` cycle ran each minute, and that each pending CI job got one execution of its own venture's job. | the cycle's runs, the execution names |
| Another venture's runner | Ask the executor to start venture B's job for venture A's CI job. | the refusal, and no `start` call in the Activity Log |
| Orphan runner delete | With the `ventures` group's Owner access token, list a fixture venture's project runners and delete the office-made one (`DELETE /api/v4/runners/<id>`), as a new `gitlab.create_project` run does when the keeper holds no token (L56, L59). This checks that the token may delete a project runner, which has not been tried against a real GitLab. | the answer's status, and that the runner is gone from the project's list |
| Restore | On a new VM from the template, restore the latest backup from the container, the configuration, and `gitlab-secrets.json` and the TLS files from Key Vault. Then sign in through Bastion and open a project and its pipelines. | the backup's name, and that the projects, merge requests and CI variables read back |
| Port scan | From outside the company network, scan the VM's region for anything that answers for `gitlab.office.internal`, and look the name up in public DNS. | that nothing answers and the name does not resolve |
| Version check | Let the executor read GitLab's releases API once without a token. | the reply's shape, and the verdict for the installed version |

## Upgrade

An upgrade is a change plan. It takes a backup first and names the restore as its rollback.

1. Start the VM through the executor, so the power machine holds it up.
2. Redeploy with `upgradeEgress` true and the new `gitlabVersion`, then run `office-gitlab-backup`. When its major or minor version changed, move `GITLAB_RUNNER_VERSION` and its SHA-256 in `images/ci.Dockerfile` to the same one in a pull request, since GitLab asks the runner's version to follow the server's.
3. On the VM, install the pinned package: `apt-get install gitlab-ce=<version>`. Follow GitLab's upgrade path when the jump crosses a required stop.
4. Check the version API answers with the new version, then redeploy with `upgradeEgress` false and remove the NAT gateway.

## Restore

1. Deploy the template into a new resource group with `upgradeEgress` true and the same `gitlabVersion` as the backup.
2. Copy the latest `data/` archive into `/var/opt/gitlab/backups/` and unpack the latest `config/` archive into `/etc/gitlab/`.
3. Write `gitlab-secrets.json` and the TLS key and certificate from Key Vault into `/etc/gitlab/`, then run `gitlab-ctl reconfigure` and `gitlab-backup restore BACKUP=<name>`.
4. Run `gitlab-rake gitlab:check SANITIZE=true`, then redeploy with `upgradeEgress` false.

## The library group

Build plan [PR-13a](../spec/13-build-plan.md#pr-13a-company-library): the [company library](../spec/19-company-library.md#design-and-code)'s design and code items are tags of projects in a `library` group. The executor's calls are proved against the fake in `packages/executor/library/tags.unit.test.ts`. These steps are the operator's.

1. Create the `library` group, private, beside `ventures`.
2. Create a group access token on `library` with the Maintainer role and the `api` scope only, and store it the same way as `executor--platform-gitlab-library-token`. It is not the automation token, so a library call cannot reach a venture's project. Rotate it before GitLab's 365-day maximum.
3. Create each library project, `library/<slug>`, when its first version is ready. No executor call creates one. In its Settings, Repository, Protected tags, check that it has no wildcard rule, such as `v*`: a wildcard rule passes its Allowed to create on to every tag it matches, and could let a Maintainer create, so delete, a published tag. Record the check and the date.
4. Check, from a fixture project, that the executor's publish creates `v1.0.0` on a commit and protects it with Allowed to create set to No one; that a `git push` moving the tag and a `git push --delete` are refused; and that a DELETE of the tag through the API with the library token answers 403. Then POST the same tag again through the API and record GitLab's status: the fake answers 400, GitLab's tags API page says 405, and the executor reads either as a tag that exists. Record each answer and the date.
5. On the console's Permissions page, sign the `infra` permission for each role that reviews design and code items: a designer for `design`, and the Platform lead and the independent reviewer for `code`. The approval of such an item files its publish under that delegation, so `control` refuses the approval with `no_delegation` until you sign it. The delegation also lets its holder grant and vote on [infrastructure changes](../spec/16-objectives-and-delivery.md#infrastructure-changes) where their role allows it.
6. A publish that ends `failed` or `expired` leaves no finished tag. Fix the cause its request records, such as `weak_protection`, then have the reviewer approve the same version again.
7. To revoke the library token, when it may have leaked or a Maintainer leaves: in the `library` group's Settings, Access tokens, revoke the library token, then delete the secret `executor--platform-gitlab-library-token` from the Key Vault. Publishing stops until a new token is stored, and the ventures group's automation token is untouched. Record the revocation and the date.
