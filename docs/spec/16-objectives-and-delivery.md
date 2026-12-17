# Objectives, delivery and QA

The company sets its own objectives and deadlines, builds and fixes its own websites and software, and shows the owner all of it on one board per venture. This document covers how.

## Objectives

An objective (`obj_`) is a statement of what a scope will achieve by a deadline. Each one has one to three key results (`kr_`), and each key result is a measurable target.

| Level | Set by | Approved by | Cadence |
|---|---|---|---|
| Company | CEO | owner, in the weekly batch | quarterly |
| Venture | GM | the director, or the CEO while no director exists | monthly |
| Department: research, finance, compliance, platform | department lead | CEO | monthly |

A key result names a metric from the [metric registry](12-metrics-and-office.md#data-dictionary-entry), its baseline, its target and its deadline. The rules below are gate G-53 in the [gate register](15-gates.md):

- A key result that names no registered metric, or has no numeric target or no deadline, is refused.
- An objective's deadline is no later than its parent's.
- Each planned task cites the key result it serves. P0 work and maintenance are the only exceptions.

| From | Trigger | To |
|---|---|---|
| none | proposed | `draft` |
| `draft` | approved by the level above | `active` |
| `active` | at the deadline, the metric meets the target | `achieved` |
| `active` | at the deadline, the metric misses the target | `missed` |
| `active` | dropped by a decision with a reason | `dropped` |

`control` decides `achieved` and `missed` from the metric at the deadline. Nobody marks them by hand, and nobody types a reading: `control` computes each reading of a registry metric from the registry's own query (G-44).

A key result's target lies above or below its baseline, and that side is its direction: a target above the baseline is met at or above it. At the objective's deadline `control` reads each key result's latest reading at or before the key result's own deadline. The objective is `achieved` when every key result meets its target and `missed` when one does not. While a key result has no reading within `accountability.kr_data_max_age_days` of its deadline, `control` decides nothing, and [accountability](14-operating-loop.md#accountability)'s `objective_no_data` covers it. A database trigger recomputes the verdict from the readings and refuses any other change to `achieved` or `missed`, and any change before the deadline. The trigger checks the verdict but not the readings' age, because the age bound is in the operating policy and the database cannot read it: only `control` refuses a verdict on stale data. The bound moves into the database once signed storage for the operating policy, O-16 in the [charter](01-charter.md#owner-decisions), exists. The registered metrics are those of PR-15b's metric registry in `packages/core/metrics`. `control` fills the `metric` table from it, and refuses a metric or a reading under any other name. An objective that falls behind its pace line before the deadline opens a follow-up, as [accountability](14-operating-loop.md#accountability) describes. The GM's daily report shows key-result progress. The weekly capital review grades the company and venture objectives, and the monthly scoring records how well targets were set: the share hit, and how far off the misses were.

## Development

A venture that ships software, such as a website, an app or an API, has its own private project on the company's internal GitLab, under O-18 in the [charter](01-charter.md#owner-decisions). This spec says pull request for what GitLab calls a merge request. How a venture gets its repository, runners and the rest of its stack is in [venture infrastructure](18-venture-infrastructure.md).

- The GM hires developer workers and at least one QA worker for the venture, under [hiring workers](06-agents-and-models.md#hiring-workers).
- A developer or designer worker runs in a sandbox that holds only its venture's repository. It has file and shell tools there, and no credentials beyond a token scoped to that repository. It opens pull requests and never merges its own.
- CI runs the tests and the dependency license check on every pull request. The license job installs with lifecycle scripts and `.pnpmfile.cjs` off, so no repository code runs before the check. Its allowed licenses and exceptions are project variables only the executor sets. Before it installs the template, the executor sets the project's `ci_pipeline_variables_minimum_override_role` to `no_one_allowed`, so no one can override them with pipeline variables, and it installs no template on a GitLab that does not keep that setting. A merge needs green CI and a review by a role other than the author. CI never deploys, and its runners follow the rules in [venture infrastructure](18-venture-infrastructure.md).
- Each fix links its ticket and adds a regression test that fails before the fix and passes after it.

### Development work runs in poteto-mode

Every development task runs in pstack's poteto-mode, at the version pinned in [`roles/third-party.json`](../../roles/third-party.json). Builders of this repository work the same way, as `AGENTS.md` says.

- The runner loads the pinned pstack plugin whole with `--plugin-dir`, so its playbooks are on disk and its skills answer to `/pstack:`, as Claude Code's [plugins reference](https://code.claude.com/docs/en/plugins-reference.md) describes.
- poteto-mode cannot start itself, because its skill sets `disable-model-invocation`. So the runner opens each development session with `/pstack:poteto-mode`, followed by the four things it needs: the intended outcome, the relevant files and evidence, the verification condition, and the budget. Claude Code's [headless docs](https://code.claude.com/docs/en/headless.md) say a skill named at the start of a headless prompt runs. PR-12 confirms it for this one.
- Managed `PreToolUse` and `SubagentStart` hooks record every file and shell call and every subagent in the [audit trail](17-audit-and-transcripts.md#what-the-trail-records), and the transcript includes subagent text.
- The runner writes pstack's model settings from the model registry when the session starts, so no model id enters a repository.
- poteto-mode starts subagents. Their usage counts against the task's budget, and their number against `loop.fan_out.children_per_task`.
- poteto-mode asks for `/deslop` before each commit. That needs the `cursor-team-kit` plugin, which the Claude Code marketplace does not list, so sessions run `/simplify` on the diff instead.
- Development tasks run on the Claude Code routes, where pstack installs. PR-12 checks whether Codex can load it.
- The pull request's `Verification` section records the playbook poteto-mode chose and its result.

### Design work uses impeccable

Design work for a venture is done by a designer worker with the impeccable skill, pinned in [`roles/third-party.json`](../../roles/third-party.json). That covers a brand, a site, app screens, and a design review. A developer whose task changes UI loads it too.

- The project keeps the context files impeccable writes, `PRODUCT.md` and `DESIGN.md`, and the shared files it says belong in the repository.
- CI runs `npx impeccable detect --json` on the changed UI files, at the pinned version. QA runs the detector against the preview environment, for the rules that need a rendered page, and `/impeccable audit` in its release check. Findings become tickets by severity.
- Live mode is off, because its Apply step can start an agent CLI with approvals and sandboxing bypassed. Telemetry is off. The design hook runs only from the pinned copy, with the engine baked into the sandbox image, so nothing downloads at run time. The sandbox cannot reach impeccable.style, and PR-12e records how the skill behaves without it.
- Without impeccable.style: at the pinned commit the skill names impeccable.style only as a documentation link and in the message that asks for a missing engine. With the engine baked in and no network at all, `detect --json` ran over the fixture site in `rehearsal/checks/site/` and exited 0 with no findings (PR-12e, 12 December 2026). `concept-seed` was not run. The skill says a roll that deals no catalog challengers presents a single text-only card, so a design direction without the catalog is one text card, not yet observed here.
- In CI the detector's findings are an artifact and never fail the job. The artifact is one JSON document however many runs a long file list takes, and a job whose clone lacks the diff base records that it skipped detection and why. QA's release check files each finding as a ticket: an audit's P0 and P1 as S2, so no release ships past them, P2 and a detector error as S3, and P3 and the detector's warnings and advisories as S4. A detector rule that tests a WCAG A or AA criterion is S2 whatever severity the detector reports, since the audit rates a WCAG AA violation P1, "Fix before release"; at the pinned commit, `detect --list-rules` tags only `low-contrast` so. A finding with an open ticket for the same rule and place keeps that ticket. One the GM closed as `wont_fix` keeps that closure, and files no ticket, until its severity rises above the one it was closed at.
- An image is generated only where the route supports image generation and the image's license allows commercial use.
- Designers search the [company library](19-company-library.md#reuse-before-you-create) before they design, and publish brand kits and reusable components to it.

## Releases

A release is the action kind `deploy.release`. The GM approves it within the venture. `control` refuses the release unless all of these hold:

- CI is green on the release commit.
- QA has passed the release on a preview environment.
- No S1 or S2 ticket is open against the release's scope.
- The release names its rollback.

A release names its commit, its app, the revision it makes, its rollback, and in `fixes` the tickets it fixes. Its scope is its venture, since a ticket names no narrower component. An S1 or S2 does not block the release that fixes it when all of these hold: the release names it in `fixes`, it is `in_review`, its pull request is the merge request `!<iid>` in the venture's project, and the executor's latest read of that merge request through GitLab, a `fix_merge` row, found it merged with the commit its merge put on the target branch equal to the release commit or an ancestor of it, by a compare that did not time out, and merged after the ticket was filed: a merge request whose `merged_at` is not later than the ticket's filing fixes nothing the ticket names, and the release is refused as `fix_predates_ticket`. That holds for a real fix merged before the hourly check filed its S1 too: it ships through a follow-up merge request merged after the filing, such as its regression test, named as the ticket's pull request. So a fix ships past the ticket it fixes, and naming a ticket whose fix is not in the release ships past nothing. Any other open S1 or S2 of the venture blocks the release. CI is green when the executor's latest read of the commit's pipeline, a `ci_result` row for each read, found the commit's `.gitlab-ci.yml` to be the template the executor installs, byte for byte, and all three of its jobs passed. Only a commit with green CI gets a preview: the revision `<app>--<the commit's first 12 digits>`, with no traffic and the label `preview`. A preview takes no capability, since no customer reaches it. QA's release check of that revision is a `preview_check` row that only a QA worker of the venture writes, and only of a preview the executor recorded for a commit whose latest CI read is green, on that revision. The check and the tickets its findings file commit together. The latest check of the commit on the release's own revision counts, so a pass on another app's preview of the same commit is no preview pass. The revision a release makes is derived from its app and commit the same way, and the database refuses a stored revision that differs. The rollback is the revision serving when the release is made, so a rollback brings back what customers had, not an older revision a later release replaced: `control` and the database refuse the release's own revision and, when the app has a deployed release that is not rolled back, any revision but that release's (`bad_rollback_revision`), and before it switches traffic the executor refuses a rollback that is not among the app's revisions or does not take all of the app's traffic. `control` checks all four when the release is submitted and again before it issues the capability, and the database refuses an approving decision that fails them, whatever path writes it.

The executor deploys. Before the traffic switch it rechecks through `control` and reads CI again, and the switch's `provider.called` row claims the capability, so a release switches traffic once. When the switch's answer is lost, the executor reads the app's traffic: a release whose revision serves is recorded, and otherwise the error stands and the spent claim waits for the operator, never a second switch. When the provider refused the switch with a 4xx answer and the read-back shows the release's revision is not serving, the executor records `release.write_failed` with a refused receipt and `action.executed`, so the request ends `failed`. When the switch went out and its record was lost, sending the release again finds its claim spent and its revision serving, and records it, once under the chain heads however many resends race. A rollback whose record was lost is settled by the next hourly run, which calls the rollback again before it files the rollbacks' S1s: the executor records it when the rollback revision serves, and sends it again when the release's revision still does. The claim's transaction checks all four again under the chain heads and commits nothing when one fails, so a ticket filed after the recheck still stops the release. The database serializes the writes to one app. Each write commits its `provider.called` row before it is sent: a release's switch, a rollback, and each of a preview's two writes, whose rows name the preview's revision. A write is in flight from its row until its outcome: `release.deployed` for a switch, `release.rolled_back` for a rollback, and for a preview a `release.previewed` of its revision recorded after the row, so running the same preview again settles one that stopped. A release's switch or a preview's write that the provider refused with a 4xx answer, and that a read-back shows did nothing (the revision absent from the app's revisions, the `preview` label not on it, or the release's revision not serving), has its outcome too: `release.write_failed`, naming the request or the preview's revision and the call's digest. A lost answer, or a read-back that shows the effect or cannot be read, stays in flight for the watchdog ([PR-17](13-build-plan.md#pr-17-nightly-rehearsal)) and the operator. A rollback's switch has no such outcome: the next hourly run sends it again. While another write to the app is in flight, `control` and the database refuse a release as `release_in_flight`, and the executor refuses a rollback's or a preview's row the same way, so a preview never rewrites traffic a release or a rollback is moving, and two releases never both switch. The hourly synthetic checks run as a cycle of the [operating loop](14-operating-loop.md#cycles). When a synthetic check fails within an hour after a release, or at the first run that checks the release while it serves when no run came in that hour, the executor rolls back automatically to the named rollback and records `release.rolled_back`, once per release, and only while the release's revision takes all of the app's traffic. The release a run checks is the venture's live release when the run began: its latest `release.deployed` by record order that is not rolled back, both read up to the last event of the general chain when the run began, so a rollback that an overlapping run records during this run's checks leaves this run judging the release it checked, and no instant of the executor's clock is compared with `control`'s to choose it. The event sequence counts each chain on its own, and release events are on the general chain. The hour is read on one clock, the database's: the instant it stamped on the release's event against its clock when the run began. A run records all of its checks together, after its rollback and its tickets, each naming that release, and a release that no recorded run names is unchecked, so a run that stops before recording leaves the release to the next run. `control` opens an S1 ticket from that recorded rollback, once per release, so a crash between the rollback and the filing loses no ticket. A run rolls back at most one release, the venture's latest: when two releases came since the last run, a failure rolls back the later one, and the earlier one, serving again, is judged by the next run's checks. The run's other failing checks file or keep their own tickets. The traffic switch and the rollback each record a receipt and `action.executed` with their event, so the release request moves from `executing` to `succeeded`. That S1 breaks what the failing check names, or checkout when it names none. A check that keeps failing keeps its open ticket.

## QA and tickets

QA finds problems, files them as tickets and verifies the fixes. Tickets come from five sources:

- **Synthetic checks.** Scheduled browser journeys run against each live site every hour: page loads, signup, checkout in the processor's test mode, and the venture's key flows. Only the hourly run files this source's tickets, once per open problem, and `control` refuses QA or the GM filing one as `not_a_check`; QA triages the run's ticket.
- **Error monitoring.** The site's error logs.
- **Support cases.** The GM's support work classifies a customer report as a bug.
- **Release checks.** QA explores each release candidate before it ships.
- **The nightly rehearsal.** A failure in the rehearsal files a ticket.

A ticket (`tkt_`) records the venture, its kind (bug, feature or chore), its severity, its source with evidence such as a screenshot, a log line or the failing check, its owner, the key result it serves if it is a feature, and its due date.

| Severity | Means | Due | Also |
|---|---|---|---|
| S1 | checkout, customer data or security is broken | 4 hours | opens a P0 task and alerts the GM. If checkout or customer data is affected, `control` holds checkout for the venture until the fix ships. |
| S2 | a major function is broken | 2 days | |
| S3 | a minor function is broken | 2 weeks | |
| S4 | cosmetic | the next planned release | |

The due times are the `tickets` section of `spec/policy/operating.launch.json`. They count from filing, and from reopening for a reopened ticket. Until triage, a ticket's owner is the venture's GM.

An S1's P0 task is a task of the registered type `developer.fix_s1_ticket`, with its own evaluation set, so it runs under G-36 like any registered type. It is held by the ticket's owner and due when the ticket is. `control` opens it in the transaction that files the S1, or that triages or reopens a ticket as an S1 whose last P0 task has ended. A ticket names as its P0 task only a live `developer.fix_s1_ticket` task of its own venture whose input names the ticket, and the database refuses any other. It also refuses to reopen an S1 whose P0 task has ended unless the reopening names a new one. When triage changes the owner, the database moves that task to the new owner. The ticket's `ticket.transitioned` event names the new owner and the P0 task, and it is the record of the hand-off: no task event records it. The P0 task is P0 work while the ticket is an open S1, until QA closes it. When a move leaves S1 at triage, or ends the ticket as a duplicate, won't fix or closed, `control` cancels a live P0 task with `task.cancelled` in the same transaction, and the board marks P0 only an open S1's ticket and task. Checkout is held while an S1 that breaks checkout or customer data is `new`, `triaged`, `in_progress` or `in_review`. A connector's manifest flags each operation that opens a hosted checkout with `"checkout": true`, and the executor copies the flag into that operation's `provider.called` record. The database refuses a flagged record for that venture, so no checkout session opens. The hold reads the flag, never the operation's name. The executor answers the caller `blocked` with a `checkout_held` blocker from `blockedBy()`, and `control`'s `openCheckout` answers `checkout_held`, whether it read the hold before the call or the executor refused the call. The hold ends when the fix ships, at `verifying`, and returns when the ticket is reopened.

| From | Trigger | To |
|---|---|---|
| none | filed by QA, a check, a support case or the rehearsal | `new` |
| `new` | QA or the GM sets severity and owner | `triaged` |
| `new`, `triaged` | the same problem is already filed | `duplicate`, linked to it |
| `triaged` | a developer claims it | `in_progress` |
| `in_progress` | the fix's pull request is open | `in_review` |
| `in_review` | the fix is merged and released | `verifying` |
| `verifying` | QA confirms the fix and the check that found it passes | `closed` |
| `verifying`, `closed` | the check fails again | `triaged`, reopened |
| `new`, `triaged` | the GM decides not to fix it, with a reason | `wont_fix` |

The ticket rules are gate G-54:

- The QA worker verifies a fix. The developer who wrote the fix never does: every role that ever holds the ticket's claim is one of its fixers, and no fixer verifies it.
- A bug closes only when the check or report that found it passes on the released code.
- Each move changes only what its row of the table names. Only triage sets the severity, what an S1 breaks and the owner, who is a role of the ticket's venture. Only triage and reopening restart the due time. A claimant is a role of the ticket's venture or an entity-wide role.
- The watchdog alerts the GM at a ticket's due time, and the CEO when an S1 passes its due time.

Migration 0025's triggers apply these rules to every update, from any role. At insert they check two rules only for `office_control`'s rows: that the owner is a role of the ticket's venture, and that an S1 comes with its P0 task. Rows the owner role or a superuser inserts, as migrations and fixtures do, skip both. Every insert is still filed `new`, unclaimed and unverified, and a P0 task it names is the ticket's own.

## Infrastructure changes

The company runs and pays for its own hosting, from the company's account. Agents create, resize and remove hosting resources only through approved change plans:

1. A role writes a change plan: the resources, the provider and region, the size, the monthly cost, how long the resources live, the data classes they hold, their network access, the rollback, and how the change is tested.
2. The review board approves the plan. The board has three members: the Platform lead, the Controller and the independent reviewer. A plan needs two approvals, and the requester can never be one of them, nor any other role with the requester's title. Each member votes under its own owner-signed `infra` delegation.
3. Treasury reserves the plan's cost under the [recurring cost rule](05-treasury.md#recurring-costs). The cost goes through the authority path as an `infra.change` request, which only `control`'s submit of a new plan opens. Authority parses the plan, checks that its digest is the body's own, and stores it in the same transaction that records the request. A request without its new plan, a digest that is not the body's, and a plan that already has a request are refused. Its reserved amount, the monthly cost times the forecast horizon, is routed through the [approver limits](05-treasury.md#approval-limits) like a purchase's, and the routed approver approves it under its `spend` delegation, as for a purchase. The reservation records that approver and counts toward the velocity cap. Company hosting routes from the CEO up, and its reservation names only the entity. The board's approval is a separate requirement: treasury reserves nothing until the board approved the plan's digest.
4. A GM or director delegates the plan to a named worker of the plan's venture. For company hosting, which belongs to no venture, the CEO delegates it to a worker of no venture. The issuer acts under its own owner-signed `infra` delegation. The delegation is an infra grant scoped to exactly the region and resources in the plan, with an expiry no later than the plan's.
5. The executor applies the change, and the board's record links to the result. Before each provider call, `control` checks the change as it checks a capability (G-20). Each of these stops it: an owner stop, a hold or the write freeze over the plan's business, a spend approval past its expiry, a revoked `spend` delegation of the spend approver, and a revoked `infra` delegation of the grant's issuer. Then treasury [rechecks](05-treasury.md#recheck-before-execution) every reservation of the plan's request, immediately before the provider call. A reservation that is no longer open, because the owner released it by hand or it was settled or released another way, fails the plan with no provider call, and the plan frees the rest of its cost. So does a plan with a cost and no reservation. A stale feed, open suspense or cash below commitments makes no call and leaves the plan delegated, so the change can be tried again. A resource whose earlier call has no recorded result is refused, so no second call goes while the first may land (G-16 and step 7 of the [purchase path](05-treasury.md#the-purchase-path)). An `infra.change` takes no capability: the infra grant is the worker's authority.

A worker gets no infrastructure permission except through such a delegation. Removing resources follows the same path. A plan whose cost is zero, such as one that removes or stops a resource, reserves nothing, because treasury refuses a zero amount. After the board's, or the CEO's S1, approval and the spend approver's, its request is ready as for a kind with no spend, and its apply has nothing to recheck. Once a change of a plan was attempted, the owner can no longer release its reservations by hand, since that call may still land or its resource changed. A board seat's vote, or the CEO's S1 approval, is judged under the role's `infra` delegation when it is cast. A delegation revoked after the vote does not yet stop the plan's apply, and this is an open item. A plan that fails, or whose expiry passes before it is applied, frees its cost: treasury releases its open reservations, unless a resource it lists already changed. `control` expires plans in a daily run. Before each provider call, `control` commits a record that the change is in flight, in a transaction of its own, while the plan is still delegated. The daily run neither expires nor frees a plan with a change in flight, so the plan keeps its cost until that change's result is recorded. The applier's answer records it, and for a call that never answered, the executor's reconciliation in build plan PR-12h does. PR-12h's applier runs the same stops and treasury's recheck before every provider call, and never sends a second call while an attempt has no result. In an S1 incident the CEO may approve a change alone, under the CEO's `infra` delegation, and the board reviews it within one business day. The plan cites the incident's S1 ticket, which must be open by the ticket's state, as [QA and tickets](#qa-and-tickets) counts an S1 open for its P0 task: a closed, duplicate or won't-fix ticket opens no S1 path. A venture's plan cites an S1 ticket of its own venture, and a company hosting plan an S1 ticket of any venture of the same entity (decision D5). The review is due at the same local time on the next Monday-to-Friday day, in the time zone the control plane is configured with. Public holidays are not counted out. Across a daylight saving change the local time stays. A local time the change skips moves forward by the gap, and a local time the change repeats is its earlier occurrence. These rules are gate G-55.

## The venture board

The console shows one board per venture, so the owner can see what each venture is doing:

- objectives and key results, with progress toward each target and the deadline
- tickets as columns by status, colored by severity, with their age and due time
- tasks in flight, and which role or worker holds each one
- releases, with their QA results and any rollbacks
- staffing and plan usage against the venture's allowance
- the provisioning plan's steps, and the venture's subscriptions with their renewal dates and last use
- spend against the envelopes and the venture's tranche
- open holds and owner exceptions
- open follow-ups, who holds each one and how long until it escalates, and each objective at risk with its recovery plan
- the month's [record](14-operating-loop.md#managing-the-managers) of the venture's GM and of each other manager that held one of its follow-ups

A portfolio view lists every venture with its objectives' status and its open S1 and S2 count. The boards are read-only views of the records, and never read the event log. A table view and keyboard navigation give the same information. A board judges each key result of an active objective with the function detection calls for [accountability](14-operating-loop.md#accountability)'s `objective_at_risk` and `objective_no_data`, with the operating policy's `accountability` section, so the board and the follow-ups never disagree. The grace is a share of the objective's time, each key result's pace line runs from the objective's start to the key result's own deadline, and neither is rounded. A key result with no reading in its data window shows as without data, not as behind its pace line. The manager record comes from each role's turns holding follow-ups, which the database writes from the follow-ups' own changes, never from the event log.
