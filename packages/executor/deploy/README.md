# Venture deploys and CI

Build plan PR-12e. The executor's side of [releases](../../../docs/spec/16-objectives-and-delivery.md#releases) and of venture CI on the [internal GitLab](../../../docs/spec/18-venture-infrastructure.md#the-internal-gitlab). Gate G-60, and PR-12e's parts of G-77 and G-78.

| File | Does |
|---|---|
| `deploy.ts` | `preview`, `release` and `rollback` on a venture's Container Apps app in multiple revision mode, through the `Send` seam and `containerapps.json` |
| `record.ts` | the executor's records: a `ci_result` row and `ci.read` for each CI read, `release.previewed`, `release.deployed`, `release.rolled_back`, `release.write_failed`, and each traffic switch's `provider.called` row with the release's claim |
| `ci.ts`, `ci/gitlab-ci.yml` | installs the CI template where only a Maintainer may push or merge to the default branch, sets the two license variables, and reads a commit's CI: green only on the template, byte for byte, with `office:test`, `office:license` and `office:detect` passed |
| `license.ts` | the license job: every dependency's SPDX expression against `provisioning.open_source_allowed` under the shared rule in `packages/core/provisioning/license.ts`, unless a decided `license_exception` case excepts it |
| `image.ts`, `venture.Dockerfile`, `registry.json` | the ventures' [container images](../../../docs/spec/18-venture-infrastructure.md#images): on each dispatch minute, a quick build of each venture's newest green commit in Azure Container Registry, then the state of each open build, as `image_build` rows |
| `runner-job.ts` | `checkRunnerJob`: one manual execution, one replica, no retry, `run-single --max-builds 1`, only the runner token as a secret beside GitLab's certificate, one identity that only pulls the image, no registry credential, no role grant on runner jobs |
| `fake.ts` | the fake Container Apps, the fake Container Registry, and the CI image the fake runner job runs |

## Rules

- A preview is a revision named `<app>--<first 12 digits of the commit>`, with weight 0 and the label `preview`. Only a commit with green CI gets one. It takes no capability, and a replay makes the same revision.
- A release verifies its signed `deploy.release` capability against the action, rechecks through `control`, reads CI again, and needs its revision previewed. Its traffic switch's `provider.called` row claims the capability in the same transaction, with `executor.ts`'s claim statement, before the switch is sent. A replay answers `already_claimed` and sends nothing. Before the switch it refuses `bad_rollback_revision` when the rollback it names is not the revision taking all of the app's traffic.
- Writes to one app go one at a time: a preview, release or rollback is refused `release_in_flight` while another write to the same app has a `provider.called` row and no outcome yet. A preview commits a `provider.called` row, naming the venture's Container Apps connector and the preview's run, before each of its two writes. A run's `release.previewed` or `release.write_failed` settles its own rows, and that preview's earlier rows of other runs only when they were older than `containerapps.json`'s `retry.max_landing_seconds` (300) at the outcome, by the database's clock, since their writes can no longer land. A run of a preview is refused `release_in_flight` while another run of it has a younger row with no outcome, so a rerun settles a stopped preview after five minutes. 0038's `app_in_flight` mirrors the bound, and `release.db.test.ts` checks that the two agree.
- An owner stop that covers a write refuses its `provider.called` row as `owner_stop`, as `executor.ts`'s `recordCall` refuses a call's row (G-20), so a write `direct` never sends holds no app.
- A preview reads the app's revisions before its first row, and is refused `revision_image_conflict`, with no row and no write, when a revision of its name exists with another image: the revision write would be a suffix conflict that changes nothing.
- A preview's write or a release's switch that the provider answers with a 4xx error, and that a read-back shows did nothing (no revision of that name with the preview's image in `revisions.list`, the `preview` label not on it in the app's traffic, or the release's revision not serving), records `release.write_failed` with the request or the preview's revision and run, the status and `call_sha256`. That is its row's outcome, and a refused switch also gets a refused receipt and `action.executed` with `no_effect_confirmed`, so its request ends `failed`. The error is thrown again. A lost answer, any other status, or a read-back that shows the effect or fails leaves the row in flight for the watchdog (PR-17) and the operator. A rollback's failed switch is sent again by the next hourly run.
- A rollback moves all traffic to the release's named rollback. It is a later call of the claimed release and claims nothing. It throws `not_live` and sends nothing unless the release's own revision takes all of the app's traffic. A release already rolled back answers with where it went and sends nothing. A rollback whose switch landed and whose record was lost is recorded when the rollback revision serves, and a release's lost record is recorded when it is sent again. Under the chain heads, `deliveryRecord` skips a second `release.deployed` or `release.rolled_back` of one request, so racing resends record it once. `office_executor` reads only the `release.deployed` and `release.rolled_back` events among the delivery events, through row-level security.
- `mergeFix` merges the commit a QA approved ([development](../../../docs/spec/16-objectives-and-delivery.md#development), L140). It reads the approved review from the database, and merges only while the merge request's head is that commit and CI on it is green with the company's template. The merge names the commit, so GitLab refuses it if the branch moved between the read and the merge. It waits while CI runs or GitLab is still checking the branch. Otherwise it records what came of it once, in `fix_review_merge` with `fix.merged` or `fix.merge_refused`: `head_moved`, `closed`, `ci_not_green` or `cannot_merge`. A lost answer is settled by the next minute's read.
- `readFix` reads a ticket's fix merge request through GitLab and records `fix.read` and a `fix_merge` row. The fix is in the release only when the merge request is merged with a `merged_at`, and a compare from the release commit to the merge commit lists no commits with `compare_timeout` false. A compare that timed out fixes nothing. `control` and the database refuse a release whose fix merge request was merged no later than its ticket's filing as `fix_predates_ticket`.
- Findings of the detector in CI are an artifact and never fail the job. A long file list takes several detector runs, each into its own file in a `mktemp -d` folder outside the clone, and node merges their arrays into one `detect.json`, which is `[]` when no UI file changed. When the diff base is not in the clone, `detect.json` is `{"skipped":"no_diff_base","base":...}` and the detector does not run. QA's release check files them as tickets (`packages/control/delivery/release.ts`).
- The CI image, [`images/ci.Dockerfile`](../../../images/README.md#the-ci-image), carries git, Node, the license check and the impeccable engine at the pinned commit. A job downloads only pnpm and the lockfile's packages. `office:test` also runs the repository's `build` script and fails when `package.json`'s `main` names no file, because the venture's image starts with `node .`.
- A preview runs the image the executor built for its commit, and is refused `no_image` when there is none. It reads the app once and sends its containers back with the first one's image changed and that container's own `command` and `args` dropped, so the app keeps its environment, probes and resources. The same write gives the app the pull identity, with the lifecycle `None`.
- `imageBuilder` commits an `image_build` row before the call that starts a build, so a build whose answer is lost is still counted. A run Azure canceled, lost or ended in error is tried again, three times in all, and one it refused is asked for again after ten minutes. A failed build keeps the end of its log, and control files its ticket.

Container Apps behavior is from Microsoft Learn, read 11 December 2026: revisions, traffic splitting and blue-green deployment.

## Status

The running executor (`packages/executor/main.ts`, [PR-17](../../../docs/spec/13-build-plan.md#pr-17-nightly-rehearsal)) builds the deployer when `OFFICE_CONTROL_URL` and `VENTURE_APPS` are set, and serves it on its internal port, behind the internal key, with each answer signed:

| Route | Runs |
|---|---|
| `/deploy/preview {business, app, commit}` | `preview` on the venture's app |
| `/dispatch {fixes, merges, exceptions, sandboxed}` | control's minute: beside the runner jobs, `readCi` of each venture's new head, the image builds, `mergeFix` of each approved fix and `readFix` of each fix control names, and `setExceptions` for each venture whose decided `license_exception` cases changed what its CI may pass (`packages/control/delivery/gitlab-work.ts`) |
| `/execute {capability}` | an approved `deploy.release` capability: `release` on the action control stored for its request. A `gitlab.create_project` runs through `infra/project.ts` when `GITLAB_VENTURES_GROUP` is set. No other kind has a handler here |
| `/rollback {business, release, check, at}` | `rollback`, for the hourly synthetic checks |

- Every venture's apps live in `VENTURE_APPS`'s resource group, and a call names its app. Each app carries the Azure tag `office-business` (`VENTURE_TAG`) with its business id, and `preview` and `release` read it before any other read or write and refuse an app whose tag is missing or names another business as `not_venture_app` (A10, [releases](../../../docs/spec/16-objectives-and-delivery.md#releases)). The fake's `addApp` takes the app's tags.
- A preview's rows name the venture's live `azure-containerapps` connector, read from its `connector` row. A venture with none gets no preview: `no_connector`, with no call sent.

## Live steps (operator)

Builders hold no production credentials, so each of these runs on the operator's subscription. Steps 3 to 6 use the routes in [Status](#status) on the running executor, which `pilot.db.test.ts` runs against the fakes, and control's minute tick sends each approved `deploy.release` to `/execute`.

1. Put the venture's app in multiple revision mode with ingress on, and give the executor's managed identity Contributor on that app only. Set up the ventures' registry and its identities as [the first pilot runbook](../../../docs/runbooks/first-pilot.md#3-create-the-apps-and-deploy-the-control-plane) says.
2. Deploy `infra/gitlab/main.json` with the venture in `ventures`, `ciImage` at the digest the last deploy printed, `ciIdentityId` and `gitlabCa`.
3. Have a fixture venture's `gitlab.create_project` approved, whose run installs the CI template with `installCi`, push a commit, and check that its pipeline runs the three jobs on the venture's own runner job. Check that Settings, CI/CD, Variables shows `no_one_allowed` as the minimum role for pipeline variables, which `installCi` sets first, and that a pipeline run with `OFFICE_LICENSES_ALLOWED` overridden is refused.
4. Wait for the commit's `image_build.ended` event with state `built`, then preview that commit and open the `preview` label's URL. QA records the release check with `decide` and the preview's `revision`, which calls `releases.checkPreview`.
5. Submit `deploy.release` with a rollback, have the GM approve it, and let the executor release it. Check that all traffic moved and that a second run of the same capability is refused `already_claimed`.
6. Break the released revision's checkout, run the `synthetic.hourly` cycle, and check that traffic returns to the rollback and an S1 is open.

## Test

| Command | Does |
|---|---|
| `pnpm --filter @theoffice/executor test` | `tsc`, then `ci.unit.test.ts`: the license check, exceptions from decided cases, CI green only on the template, the runner job checks |
| `DATABASE_URL=... pnpm --filter @theoffice/executor test:db` | `release.db.test.ts`: the Result, G-60's refusals through `control`, `release_refusal()` and a direct decision insert, the claim, the rollback and the findings tickets. `pilot.db.test.ts`: the executor's internal routes above on the fakes |
