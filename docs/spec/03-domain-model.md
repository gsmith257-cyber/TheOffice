# Domain model

This document lists the records, their ids, and the lifecycles that change them. Each lifecycle is a transition table in `packages/core`. Code changes a lifecycle row only through that table, and `control` is the only writer of lifecycle rows.

## Ids

Every id is a ULID with a type prefix, stored as text and branded in TypeScript. A function that takes a `BusinessId` rejects a `TaskId` at compile time.

| Prefix | Record | Notes |
|---|---|---|
| `ent_` | legal entity | Owns bank accounts, books and policy versions. |
| `biz_` | business (venture) | Belongs to one entity. Owns its connectors, mailboxes, secrets scope and ledger dimension. |
| `env_` | environment | `dev` or `prod` per business. Credentials never cross environments. |
| `role_` | role identity | A stable identity such as "GM of biz_x". Model calls run under it. |
| `dlg_` | delegation | Grants a role a permission kind, a scope and limits. Signed and versioned. |
| `pol_` | policy version | Signed JSON policy document per entity. |
| `task_` | task | A unit of work with an owner, a budget, a deadline and an acceptance test. |
| `req_` | action request | A typed request for an external effect. |
| `dec_` | decision | A signed approval, rejection or return of one action request digest. |
| `cap_` | capability | A short-lived, signed permission to execute one approved digest. |
| `res_` | reservation | Held money. See [treasury](05-treasury.md). |
| `cel_` | ceiling | A venture tranche, an experiment loss cap or a vendor cap. |
| `obl_` | obligation | A bill, refund owed, tax accrual, card hold or known renewal. |
| `txn_` | external transaction | A bank, card or processor record, keyed by the provider's own id. |
| `rcp_` | receipt | The executor's record of a provider call and its result. |
| `jnl_` | journal entry | A balanced set of postings in the books. See [treasury](05-treasury.md). |
| `case_` | compliance case | A legal or compliance question with a decision. |
| `hold_` | hold | A scoped freeze. |
| `con_` | connector | A provider adapter instance for one business. |
| `clm_` | memory claim | A durable, sourced statement, stored as one Markdown file in the brain. See [the brain](09-memory.md). |
| `exp_` | experiment | A registered test with a hypothesis and thresholds. |
| `evl_` | evaluation | A model, prompt or playbook evaluation run. |
| `ox_` | owner exception | A request for a human-only act. |
| `sta_` | standing authorization | A signed owner approval for a class of actions, with caps and an expiry. |
| `tty_` | task type | A registered kind of task with schemas, an acceptance check and an automation level. |
| `cyc_` | cycle run | One run of a loop cycle, with its planned time and output. |
| `imp_` | improvement item | A problem the loop found, with a proposed change and its metric. |
| `stf_` | staffing request | A request to hire, resize or retire a worker, or to move staffing allowance. |
| `obj_` | objective | What a scope will achieve by a deadline. See [objectives and delivery](16-objectives-and-delivery.md#objectives). |
| `kr_` | key result | A registered metric's target and deadline under an objective. |
| `tkt_` | ticket | A bug, feature or chore for a venture's software, with severity and owner. |
| `chg_` | change plan | A reviewed plan to create, resize or remove hosting resources. |
| `fup_` | follow-up | Work that is not getting done, with the role that must act on it. See [accountability](14-operating-loop.md#accountability). |
| `lib_` | library item | A reusable item and its versions. See the [company library](19-company-library.md). |
| `prv_` | provisioning plan | The steps that set up a venture's stack, with their dependencies and teardown. See [venture infrastructure](18-venture-infrastructure.md). |
| `sub_` | subscription | A recurring charge or a license, with its renewal, cancellation path and owner role. See [venture infrastructure](18-venture-infrastructure.md). |
| `run_` | agent run | One agent session, with its transcript. See [audit](17-audit-and-transcripts.md). |
| `evt_` | event | One row in the append-only, hash-chained log. |
| `idea_` | idea | A venture idea and its stage in the [research pipeline](10-research-and-ventures.md#pipeline-stages). |
| `fct_` | forecast | A prediction that `control` archives for the Controller when it is made. Nothing changes it later. |
| `card_` | idea card | A creative's or pattern analyst's idea: the buyer, the problem, the offer, why now and the lens. A card with an open idea's buyer and problem merges into it. See [the research team](10-research-and-ventures.md#the-research-team). |
| `pat_` | pattern card | A business model that already makes money, what the agents' version copies and must change, and what it does not copy. |
| `evp_` | evidence pack | A market researcher's sourced answers to Screen's questions and the agent-operability lines for one idea. |
| `mdl_` | model record | A quant analyst's unit-economics model of one idea, with low, base and high values and the proposed test. Nothing changes one: a new record names the one it replaces. |
| `sim_` | simulation run | One run of the simulation code on a model record, with its seed, code version, CPU time and result or failure. |
| `srp_` | simulation report | A simulation analyst's report on an idea's runs, with the Simulate rule's result that `control` computes. |
| `cust_` | customer | One customer of one business, minted by `control` when a customer first gives an address. The address stays in `customer_contact`, and every other record and event names the customer by this id. Not the processor's `cus_` id. |
| `cst_` | consult | One question from a task to a role, which that role, or the level above it, answers once. See [escalating a question](04-authority.md#escalating-a-question). |
| `web_` | web read | One public page or search the executor read for a research run, with its text as it was then. See [web fetch](08-connectors.md#web-fetch). |

## Ownership

```
legal entity 1 ── n business 1 ── n environment
legal entity 1 ── n policy version
business 1 ── n role, task, connector, experiment, ceiling
task 1 ── n action request 1 ── n decision
action request 1 ── 0..1 reservation, or 1..n for a subscription, one per month; 0..1 capability, 0..n receipt
legal entity 1 ── n staffing allowance, one per route and holder: a director pool, a venture or a department
staffing allowance of a venture or department 1 ── n worker, each a role with its hire and its lifecycle state
staffing request 1 ── 0..1 action request, when it goes beyond the manager's allowance; 0..1 Controller's input
```

## Worker lifecycle

| From | Trigger | To | Who |
|---|---|---|---|
| none | a staffing request is approved | `active` | the decider in [who decides a hire](06-agents-and-models.md#who-decides-a-hire) |
| `active` | its allowance is spent, or a hold covers it | `paused` | `control` |
| `paused` | the allowance is raised, the cycle resets, or the hold is released | `active` | `control` |
| `active`, `paused` | its hiring manager retires it, or 14 days pass with no task | `retired` | the GM or department lead who hired it, or `control` |

`retired` is terminal. Its unspent allowance returns to the venture's or department's staffing allowance it came from.

## Task lifecycle

| From | Trigger | To | Who |
|---|---|---|---|
| none | created with a task type, owner role, tool budget, deadline, acceptance test, handoff cap, expiry and priority class | `open` | any role, inside its delegation and its fan-out caps |
| `open` | claimed with a lease | `claimed` | the assigned role |
| `claimed` | lease expires without a heartbeat | `open` | the job queue. The run count goes up. |
| `open`, `claimed` | the task's run reports `task.blocked`, naming the records it waits on: a question, a request, a compliance case, an owner exception, a change plan, a ticket or another task ([what a task waits on](14-operating-loop.md#what-a-task-waits-on)) | `waiting` | the claimant |
| `waiting` | every record it waits on is settled, or the wait is `loop.inbox.wait_days` old | `open`, and due its next run | `control`, as `task.reopened` |
| `waiting` | a question's deadline passes | `waiting` | `control` passes the question up to the next accountable role |
| `claimed` | the acceptance test passes on an attached artifact or receipt | `done` | the task's reviewer, never the claimant alone |
| `claimed`, `waiting` | the tool budget, expiry or handoff cap is exhausted | `failed` | `control` |
| any non-terminal | the owner stop, a hold on its scope, or its supervisor cancels | `cancelled` | `control` |
| any non-terminal | a subscription's review or cancel task, once its role decides the renewal or cancels the subscription ([subscriptions](18-venture-infrastructure.md#subscriptions-and-licenses)) | `cancelled` | `control` |

An owner exception's provisioning step is done only once `control` has verified, at the provider its packet names, the account the owner made: `control`'s minute pass reads each cleared exception's account through the executor's `/verify/account`, with the account read of that provider's connector manifest, and only an answer that names the account completes the step (lead decisions L69 and L82). Until then a step that waits on the exception stays where it is. [Venture infrastructure](18-venture-infrastructure.md#from-bill-of-materials-to-a-running-stack) gives the reads and the plan check that refuses an exception no read can verify.

`done`, `failed` and `cancelled` are terminal. A follow-up (`fup_`) is no task and leaves the task's state alone: it is a record on the task, naming the role that must act on it, and it closes only once a typed action is recorded on it and its condition has cleared. See [accountability](14-operating-loop.md#accountability).

## Action request lifecycle

| From | Trigger | To |
|---|---|---|
| none | submitted. `control` computes the digest and routes the approver. | `pending_approval` |
| none | the action needs no approval under the policy: no spend and an allowlisted action class | `approved` |
| `pending_approval` | the approver signs an approval of this digest | `approved` |
| `pending_approval` | the approver rejects it | `rejected` |
| `pending_approval` | the approver returns it with a typed list of missing fields | `returned` |
| `pending_approval` | the decision deadline passes | `expired` |
| `approved` | treasury reserves the money, or the action has no spend | `ready` |
| `approved` | the approval's expiry passes before the reservation | `expired` |
| `approved` | the reservation is rejected | `rejected` |
| `ready` | `control` issues a capability and the executor claims it. `control`'s minute dispatch moves every approved request of an external kind on: treasury reserves the money, then `control` issues the capability and sends it to the executor's `/execute` ([dispatch](#dispatch-of-approved-actions)). The executor's claim sets the capability's `claimed_at`, and `control`'s next minute moves the request ([past ready](#the-lifecycle-past-ready)). Until then the request reads `ready` with a claimed capability, and nothing dispatches it again | `executing` |
| `ready` | the capability's expiry passes before the executor claims it | `expired`. The reservation is released. |
| `ready` | a `billing.resume`'s window or approval passes before it runs | `expired`. `control` opens a fresh one for the same pause ([the owner stop](07-security.md#the-owner-stop)). A request [the owner carries out by hand](#what-the-owner-carries-out-by-hand) also expires this way when the owner gives no answer in time, and its reservation is released. |
| `ready` | the owner carried it out by hand and says so on the weekly batch | `succeeded` |
| `ready` | the owner did not carry it out and says why | `failed`. Its reservation is released in the same minute. |
| `executing` | the provider confirms the effect. This row and the four below follow the executor's outcome events, which `control`'s minute applies ([past ready](#the-lifecycle-past-ready)) | `succeeded` |
| `executing` | the provider confirms no effect | `failed`. `control` releases a one-off purchase's reservation in the same minute. |
| `executing` | the result is unknown: a timeout, a crash or a lost response | `ambiguous` |
| `ambiguous` | a lookup by idempotency key or a reconciliation finds the effect | `succeeded` |
| `ambiguous` | a lookup finds no effect, and the request can no longer land | `failed` |

A `returned` request is resubmitted as a new request with a new digest. A changed field, such as a payee, amount, recipient or scope, produces a new digest. The old approval does not cover the new digest.

### Dispatch of approved actions

Every minute, `control` takes each request of an external kind that is `approved`, or `ready` with no claimed capability, in id order. It reserves an approved one, then issues its capability and sends it to the executor's `/execute`, or to its `/library/publish` for a `library.publish`. A resend of an unclaimed capability is harmless, because the executor's claim takes it once. The executor runs a `deploy.release` through its deployer and a `gitlab.create_project` through its project maker. It runs every other kind through its core, which claims the capability, checks the digest against the stored request, picks the connector and records `provider.called` before each call.

Treasury reserves money only for a kind that draws on free cash: a `purchase`, and an `infra.change` with a cost. A `refund` reserves nothing. The sale's refund holdback already earmarks its money ([treasury](05-treasury.md#receipts-and-holdbacks)), and the refund shrinks that holdback. A kind with no spend is ready at once.

| Kind | Effect | Dispatched by |
|---|---|---|
| `refund`, `mail.send`, `billing.pause`, `billing.resume` | external | `control`'s minute dispatch, to the executor's core |
| `purchase`, `card.create`, `card.raise_limit`, `card.unfreeze` | external | `control`'s minute dispatch, to the owner's weekly batch ([by hand](#what-the-owner-carries-out-by-hand)) |
| `connector.grant_scope`, `connector.set_data_classes`, `ads.pause`, `mail.cancel_scheduled` | external | none yet. Authority refuses a request of these kinds as `registry_unavailable`, because no connector exists that it could act on. |
| `deploy.release`, `gitlab.create_project` | external | `control`'s minute dispatch, to the executor's deployer and project maker |
| `infra.change` | external | none. It runs under its plan's infra grant, and its plan frees its cost ([infrastructure changes](16-objectives-and-delivery.md#infrastructure-changes)). |
| `library.publish` | external | the executor's `/library/publish`. Only a library version's approval files it ([company library](19-company-library.md#design-and-code)). |
| `vendor.update_payment_details`, `ledger.correction`, `venture.wind_down`, `venture.release_tranche`, `staffing.request`, `customer.change_contact` | internal | none. An internal kind gets no capability: its decision is its effect. |

### What the owner carries out by hand

No connector buys from a vendor or changes the company's card (lead decision L163). So `control` gives such an approved request no capability. Once its money is reserved, the minute dispatch opens one item on the owner's [weekly batch](14-operating-loop.md#the-weekly-batch). The item says what to do and links the page it is done on: for a purchase, the vendor's own site from the registry, with the price, the payment method's name and the requester's instructions.

- **The answer.** The item clears only with one: done, which ends the request `succeeded`, or not done with a reason, which ends it `failed`. The role that asked reads the answer and the reason in its `requests` view. A new card limit the owner set is recorded as one they entered.
- **The time.** The approval must be current when the item opens. The owner then has 7 days. After them the item is withdrawn, the request expires and its money is free. If the owner did buy and never said so, the bank line matches no reservation and goes to suspense.
- **A hold or a stop.** While one covers the request, its item is withdrawn, and a new one opens once nothing blocks it. An answer for what the owner already did still counts.
- **Nobody wants it any more.** A purchase expires at once when its subscription was cancelled, or when its launch plan is no longer running.

A purchase takes this path until a connector for its vendor exists. The executor already runs one through the business's live connector for that vendor, so the change is which path the dispatch picks.

### The lifecycle past ready

The executor writes events only. Its claim sets the capability's `claimed_at` in the transaction that records `provider.called`, and each answer records a receipt with `action.executed`, or `action.ambiguous` for a lost answer, naming the trigger of the table above. Every minute, after the dispatch, `control` moves each `ready` request whose capability is claimed to `executing`. Then it applies to each `executing` or `ambiguous` request the triggers of its outcome events, in order, and records `action.transitioned` for each move. A `failed` one-off purchase's reservation is released then, under the request's own key. A `failed` request whose reservation is still open, because a crash came between the move and the release, is released in the next minute. A rerun moves nothing and releases nothing again. A request cut off after its claim, with no outcome event, stays `executing` until the executor records one, as its recovery at start does for every claim a crash left without a final receipt. A claimed request that has not ended an hour after its capability expired, with or without an outcome, raises the watchdog's [stuck action](14-operating-loop.md#watchdog) alert to the Platform lead. An `infra.change` takes no capability, so this never moves it: its change plan carries its lifecycle ([infrastructure changes](16-objectives-and-delivery.md#infrastructure-changes)).

So a reader of a request's state can rely on it within a minute. `ready` is a request not yet claimed, or claimed in the last minute. `executing` and `ambiguous` may still have their effect. `succeeded` is a request whose effect the provider confirmed, and `failed` one that can no longer have it.

## Venture lifecycle

| From | Trigger | To | Decided by |
|---|---|---|---|
| none | the CEO moves a funded pitch into Incubate | `incubating` | CEO |
| `incubating` | every partner in the recovery inventory verified owner-recoverable ([funding and incubation](10-research-and-ventures.md#funding-and-incubation)), first verified paid order delivered, and checkout, fulfillment, support and refund each tested, as the `launch_test` rows that the GM's `launch.tests` record proves from the log ([launch tests](10-research-and-ventures.md#funding-and-incubation)), and every connector the launch plan made `live`, else `connector_not_live` naming them (L74). A revoked one counts until the business has a `live` connector of its provider (L80) | `operating` | GM reports, director verifies |
| `incubating` | the pilot tranche is spent or its deadline passes without that | `winding_down` | CEO, after an independent challenge |
| `operating` | two consecutive sufficiently sampled windows below the contribution target, a refund rate above its threshold, or a material operational miss. A stale data feed does not count. [Research](10-research-and-ventures.md) defines a sufficiently sampled window. | `watch` | automatic |
| `watch` | the next sufficiently sampled period is back inside the band | `operating` | director |
| `watch` | the director authorizes a dated recovery experiment with a spend ceiling and exit thresholds | `turnaround` | director |
| `watch` | the next review finds no testable cause, or the runway is shorter than any recovery experiment | `winding_down` | CEO, after an independent challenge |
| `turnaround` | exit thresholds met by the deadline | `operating` | director |
| `turnaround` | deadline missed or loss ceiling exhausted | `winding_down` | CEO, after an independent challenge |
| `operating`, `watch` | thesis falsified, a confirmed red flag, or a better use of the capital | `winding_down` | CEO, after an independent challenge |
| `winding_down` | sales and acquisition stopped, renewals cancelled, customers notified | `commercially_closed` | GM, verified by director |
| `commercially_closed` | final payouts received, dispute windows passed, refunds settled, taxes filed, credentials revoked, books reconciled | `financially_closed` | accounting and compliance, both |

`financially_closed` is terminal. Records stay under the retention schedule, and delayed dispute monitoring continues. Formal dissolution of an incorporated entity is a separate owner action. Expansion is a tranche release on an `operating` venture, not a state.

Every state keeps an owner and an authorized support and refund path.

The `operating` row's launch tests and the close rows' records are counts that `control` reads in the move's own transaction ([G-43](15-gates.md#ventures-and-research)), in `packages/control/ventures/sources.ts`:

- Launch tests: the areas of checkout, fulfillment, support and refund that have no `launch_test` row. `control` writes one per area, with `launch.tested`, when the GM's `launch.tests` record names an event that shows it.
- Campaigns: acquisition that may still reach someone new. The company acquires only by mail, and no ads connector exists, so a campaign is an approved `mail.send` of a new message that has not been sent and has not expired, other than a wind-down notice, a contact change's confirmation from a `compliance.contact_confirmation` task, which no launch gate stops (lead decision L68), or a transactional message, which names the sale it is about ([purpose](11-legal-compliance.md#how-the-gate-runs)), or a live standing authorization for `mail.send` in the business.
- Notice receipts: the customers with a confirmed contact that no succeeded `mail.send` from a `gm.wind_down_notice` task of the business reached. The move to `winding_down` opens that task in its own transaction.
- Unrelated paying customers ([G-18](10-research-and-ventures.md#additional-owner-capital)): the distinct payers of the business's sales that are neither refunded in full nor disputed. A payer is the keyed hash of the billing email in `processor_event.payer`, so one person counts once, and a sale stored with no payer counts nobody.

A business starts in `incubating`, and only a transition moves it on. Migration 0033 refuses `control`'s insert of a business in any later state, and a change to `business.state` without its `venture_transition` row from the same transaction.

A proposal of more owner cash for a venture ([G-18](10-research-and-ventures.md#additional-owner-capital)) is an `owner_capital_proposal` row, linked to the venture's option in the entity's latest capital memo in the forecast archive, with the tranche capital it was compared with and the limits in force. The limits' changes are `owner_capital_limit` rows, each the owner's or the CEO's. Both are write-once.

The owner's answer on an idea's [market test](10-research-and-ventures.md#the-market-test) is a `test_approval` row, one per experiment and write-once, with the most the owner allowed and, for a decline, the reason. An experiment's result is on its own row, set once by its grade.

There is no `paused` state. A pause is a hold placed by the owner, so the venture keeps its lifecycle state and resumes from it when the hold is released.

An idea has no business until Incubate creates the venture's, so an experiment registered before then runs under its entity's research business. That is one `business` row per entity with `research` set. No role names or creates it: `control` looks it up when the Research lead registers an experiment, and opens it in that transaction the first time, with `research.business_opened`. It is not a venture: a check keeps its state at `incubating`, no lifecycle moves it, and the capital review leaves it out. No business cycle runs for it, it has no venture board or portfolio row, and the office puts its tasks in the shared Research room. No treasury rule changes: the research and pilot envelopes pay for tests, and each experiment's loss cap is its own ceiling on this business. See [research](../../packages/control/research/README.md#the-research-business).

## Change plan lifecycle

A change plan names its entity, and its venture or, for company hosting, none. Its cost is an `infra.change` action request that follows the [action request lifecycle](#action-request-lifecycle). See [infrastructure changes](16-objectives-and-delivery.md#infrastructure-changes).

| From | Trigger | To | Event |
|---|---|---|---|
| none | a role writes the plan. `control` submits it with its `infra.change` request, the only way such a request opens. Authority checks that the digest is the body's own and stores the plan in the transaction that records the request, so a refused request stores no plan. | `submitted` | `change.planned` |
| `submitted` | a board seat votes on the digest | `submitted` | `change.voted` |
| `submitted` | two seats other than the requester's approve, or the CEO approves alone under an open S1 ticket | `approved` | `change.approved`, and `change.review_opened` on the S1 path |
| `submitted` | the seats left cannot reach two approvals | `returned` when a seat returned it, else `rejected` | `change.voted` |
| `approved` | treasury reserves the cost of the plan's `infra.change` request, or the plan costs nothing and reserves nothing | `reserved` | the request's `action.transitioned` |
| `reserved` | the issuer grants the plan to a named worker | `delegated` | `change.delegated` |
| `delegated` | the executor's result for every listed resource succeeded | `applied` | `change.applied` |
| `delegated` | the executor's result for a resource failed | `failed` | `change.failed` |
| `delegated` | before a provider call, treasury's recheck finds a reservation of the plan's request no longer open, or a cost with no reservation | `failed` | `change.failed` |
| `submitted`, `approved`, `reserved`, `delegated` | `control`'s daily run finds the plan's expiry passed and no change of it in flight | `expired` | `change.expired` |

A failed or expired plan frees its cost: treasury releases each open reservation of its `infra.change` request, unless a resource it lists already changed, since that resource still costs money. The request keeps its state. Before each provider call, `control` commits a `change_attempt` row for the resource. Until that resource's result is recorded, the change is in flight, and the plan neither expires nor frees its cost. A resource with a `change_attempt` is never called again: its call may still land, or it succeeded, since a failure fails the plan. No capability is ever issued for an `infra.change`: the infra grant is the worker's authority, so neither a capability's expiry nor `control`'s restart releases the plan's reservations.

## Holds

A hold is a separate layer, not a venture state. Any number of holds can apply at once, each with a scope:

| Scope | Freezes |
|---|---|
| action class in one business | for example, all outbound email from `biz_x`, or all ad spend |
| connector | every call through that connector |
| business | every new commitment and external write, except the support, refund and remediation actions the hold lists |
| entity | every business of the entity |
| portfolio | everything. This is the owner stop. |

- Compliance, treasury, the owner and an automatic red-flag rule can place a hold. `control` also places one when the audit job reports `audit.chain_broken`, an `audit` hold that only the owner releases, or `effect.unexplained`, a treasury hold. A hold takes effect at once and preserves evidence.
- Only a role with `hold.release` for that hold class can release it, and never the role whose request the hold blocks. Compliance can release a hold it placed on another role's action. A budget approval never releases a hold.
- `control` checks holds when it issues a capability, and the executor checks them again before the provider call.
- A cycle run whose provider call a hold refuses is not missed when its cycle declares that hold's class, the hold is on the entity or the portfolio, and it is in force when the run fails. The run completes with its cycle's empty output and `refused`, the classes of those holds, and the next run after the release does the work. `mail.subscriptions` declares the owner stop and an audit hold, since it writes to Graph. `self_hosted.version_check` declares only the owner stop, since it only reads and an audit hold refuses no read ([cycles](14-operating-loop.md#cycles)). Any other failure, under any other hold or none, leaves the run to the watchdog, which records it missed at its deadline.
- A venture under a business hold can still move to `winding_down`. Any other lifecycle transition waits until the hold is released.

## Compliance case lifecycle

| From | Trigger | To |
|---|---|---|
| none | opened by any role or by a policy trigger | `open` |
| `open` | an approved playbook matches | `decided` with allow, allow with conditions, or block, plus a review date. Allow and allow with conditions release the case's hold, and the conditions are recorded on the release. |
| `open` | no playbook matches, or the playbook calls for professional judgment | `referred` to counsel or the owner. The affected action is blocked meanwhile. |
| `referred` | the owner records the human decision, as they clear the exception the referral opened | `decided` |
| `decided` | the review date passes, or the law, provider terms or product scope change | `open` |

## Connector lifecycle

| From | Trigger | To |
|---|---|---|
| none | a GM records the hours or dollars it saves, its projected use and its minimum scopes, for its own venture, unless that venture is closing | `proposed` |
| `proposed` | the Platform lead compares its provider with at least one other way, cites the decided terms review that allows it, and names the approved purchase that funds it when it costs money | `approved` |
| `approved` | sandbox tests pass with synthetic data, or, while its venture is `incubating`, its first launch-test call lands | `tested` |
| `approved` | sandbox tests fail | `approved`, with the failure recorded. Three failures revoke it. |
| `tested` | scopes granted for one business, and the owner records the manual bootstrap steps. For a step-made connector whose provider needs the bootstrap (`m365-mail`), the owner records it by clearing the connector's own vault exception (L61 C), and no other command does (lead decision L74). A connector its sandbox tests made `tested` goes live on the same clear, before the test or after it (lead decision L146) | `live` |
| `live` | a hold on the connector | `live`, frozen by the hold |
| any | revoked by the owner, the Platform lead or Compliance, or by `control` as its venture closes | `revoked` |

A connector author can never grant its own production scopes.

A venture proposes only what the company has no adapter for (lead decision L146). A provider that a plan step makes a connector of is refused `made_by_a_plan_step`, and the company's own accounts, such as Mercury, `company_account`. The GM's proposal and the Platform lead's comparison stay on the connector's own `connector.transitioned` events, which the `connectors` view shows. An approved proposal waits for a builder to add the provider's manifest, adapter and plan step. Once the company has them, the GM's inbox asks for a `provisioning.plan` whose step names the connector, and that step asks the owner for its secrets.

A venture past `incubating` replaces a revoked connector the same way, with a plan step. No launch test covers it then, so the Platform lead records what the adapter's sandbox tests with synthetic data showed.

Nothing goes through a revoked connector from its commit, since the executor reads the row again before each call. A revocation withdraws the open request for the connector's secrets. When the owner had already put them in the vault, `control` opens an owner exception that asks the owner to take the access away at the provider, as the manifest's `revocation` says, and to delete the secrets. No agent can do either. The owner revokes a connector on the console's Accounts page. A closing venture's connectors come down with its [teardown](18-venture-infrastructure.md#teardown).

The executor loads a live connector through the adapter of its provider. A venture's `azure-containerapps` connector has no adapter, so the executor's start lists it as refused, and the deployer reads that row itself. A `gitlab-runner` connector is not loaded at all, as [reconciling against the providers](17-audit-and-transcripts.md#reconciling-against-the-providers) says.

A venture's launch plan writes its connector rows, as the owner answered `deploy-path/connector-rows`. A plan step may name the provider of the connector it makes: a hosting or runner change-plan step names `azure-containerapps` or `gitlab-runner`, and a partner `configure` step names `stripe` or `sendgrid` for the venture's setup inside the company's accounts, or `m365-mail`. The plan check refuses any other provider, a provider the step's kind does not make, and a connector in the company's own plan with `connector_not_allowed` ([`STEP_CONNECTORS`](../../packages/core/connector/lifecycle.ts)). When such a step is done, the change plan applied or the configure step reported, `control` writes the business's connector `approved` in the same transaction, unless the business already has one of that provider past `proposed` and not revoked, with a `connector.transitioned` event whose evidence is the step's `provisioning.step_done` event. The first call at the connector that landed then makes it `tested`: a capability call whose request executed with its effect confirmed or found, or a preview call whose revision the executor recorded as previewed. A provider with no owner bootstrap, every one above but `m365-mail`, then goes `live` on the same evidence. An `m365-mail` connector goes `live` only once the owner has also cleared the vault exception its step opened, which records the bootstrap (lead decision L74): a `tested` one in the clear's own transaction, an `approved` one when its landed call makes it `tested`, and either move cites the clear's `owner.exception_cleared` event. Clearing any other owner exception, or the vault exception of a provider with no bootstrap, moves no connector. Before the owner clears a connector's vault exception, `control` asks the executor's `/vault/absent` for the secret names the exception lists, and the clear refuses `vault_missing`, naming each secret the vault does not hold, or holds only tagged for another environment, and clears nothing (lead decisions L67 and L82). The executor reads each secret and answers names only, never a value, so the refusal holds names only. The ask runs before the clear's transaction. An owner exception that names no secrets clears without it. Authority asks through its `vaultAbsent` port. An authority built without the port cannot ask, so the clear of an exception that names secrets refuses `vault_unchecked` and clears nothing (lead decision L104). The rehearsal's authority asks the night's executor main, and each test that clears such an exception passes a port of its own. `control`'s main passes the executor's `ExecutorPorts.vaultAbsent`, so the office's clear asks it. A `gitlab-runner` connector makes no call of its own, so its step's apply is its test and it goes `live` at once. Its registration token is the one secret the executor writes (lead decision L17). With `KEY_VAULT_URL` set, the executor's keeper sets it in that Key Vault as `<business>--gitlab-runner-token`, tagged with the executor's environment, under the executor's managed identity, through Key Vault's Set Secret: `PUT {vault}/secrets/{name}?api-version=2025-07-01`, which needs the `secrets/set` permission and makes a new version of a secret that exists (Key Vault REST API, read on Microsoft Learn on 20 December 2026). It reads the same name to learn whether it holds a token, and a 404 means it holds none. No log, event, receipt or error holds the token, and a refusal names only Key Vault's status and error code. The operator grants the executor's identity Key Vault Secrets Officer for the secrets named under its business's prefix; the grant is at the vault scope, because a secret-scope grant needs the secret to exist (L101). A role-assignment condition on names ending `--gitlab-runner-token` narrows it, and Learn marks such conditions as preview. Without `KEY_VAULT_URL`, and with no keeper a test or the rehearsal passes, every `gitlab.create_project` is refused `no_token_store` before any call. Each move is its own `connector.transitioned` event. `control` runs the landed-call pass each minute, and it is safe to run again. The sandbox test with synthetic data and the owner's bootstrap record above stay the path for every other connector.

Before it is live, a venture's `stripe`, `sendgrid` or `m365-mail` connector, the providers a launch plan's partner `configure` step writes, serves only its own venture's calls, and only while that venture is `incubating`. An incubating venture's partner calls are its launch tests ([funding and incubation](10-research-and-ventures.md#funding-and-incubation)), so their checkout, refund and mail can land and make the connector `tested`. The executor loads such a connector in `approved` or `tested`, reads both states again before each call through it, and takes Stripe's webhooks at it on the same terms. It loads one only once the vault holds, under the connector's scope, every secret its manifest names, which the operator puts there after the step writes the connector ([security](07-security.md)): for a `stripe` connector, its restricted key and the signing secret of its webhook endpoint at the executor's `/stripe/<connector>`. So when a step writes a connector `approved` whose provider's manifest names secrets in `auth.secrets`, as `stripe`, `sendgrid` and `m365-mail` do, `control` opens one [owner exception](04-authority.md#the-owner-exceptions-inbox) in the same transaction that asks the operator for them. It names the connector, the business and each secret by its name, never a value, is due a week after the step's `provisioning.step_done` event, and is recorded with `owner.exception_opened` (lead decision L61 C). A step that finds its business's connector already past `proposed` writes nothing, so it asks nothing again. Once the secrets are in the vault, the operator clears that exception with its owner minutes, as any owner exception, and the nightly rehearsal does the same (lead decision L67). `control` cannot read the vault, so the clear asks the executor which named secrets are absent, as [the connector lifecycle](#connector-lifecycle) says. A venture's first paid order is then a test-mode customer's hosted checkout on that connector: the executor stores the sale from Stripe's webhook, which clears the launch's `no_paid_order` ([the venture lifecycle](#venture-lifecycle)), and the daily reconcile posts it, which a launch test's checkout area reads. Every other call, including every call once the venture leaves `incubating`, goes through a live connector ([`SERVES`](../../packages/executor/executor.ts)). A preview names the venture's `azure-containerapps` connector in `approved`, `tested` or `live`, so the first preview can make it `tested`. An executor that has no connector loaded for a call loads its connectors again once before it refuses `no_connector`, since `control` writes these rows while the executor runs.

## Memory claim lifecycle

A claim's state is the `status` field in its file's frontmatter. `control`'s brain publisher is the only writer, and it makes each transition below as one git commit.

| From | Trigger | To |
|---|---|---|
| none | a role proposes a claim with its source and scope | `proposed` |
| `proposed` | a designated reviewer verifies the source | `verified` |
| `proposed` | the reviewer rejects it | `rejected` |
| `verified` | a contradiction is found, by a verifier of its scope or by `control`'s monthly sweep | `contested` |
| `verified` | its review deadline passes | `expired` |
| `contested`, `expired` | revalidated | `verified` |
| `contested`, `expired` | replaced by a newer claim | `superseded` |
| `verified`, `contested`, `expired` | the reviewer withdraws it with no replacement | `withdrawn` |

`rejected`, `superseded` and `withdrawn` are terminal.

| State | Current retrieval | Historical review |
|---|---|---|
| `verified` | yes | yes |
| `proposed` | no. Only its author and reviewer see it. | yes |
| `contested` | no. Its dependent decisions are listed for revalidation. | yes |
| `expired` | no, until revalidated | yes |
| `rejected`, `superseded`, `withdrawn` | no | yes |

## Event envelope

Every row in `event` has these fields:

| Field | Meaning |
|---|---|
| `id` | `evt_` ULID |
| `chain` | `accounting` or `general`, which decides its retention. See [two chains, two retentions](17-audit-and-transcripts.md#two-chains-two-retentions). |
| `seq` | gapless position in its chain, assigned by `append_event()` |
| `type` | dotted name, such as `budget.reserved` |
| `at` | the database clock when `append_event()` runs, to the second |
| `entity`, `business` | scope. `business` is null for entity-wide events. |
| `actor` | the role id and the process that wrote it |
| `correlation` | the task or case this belongs to |
| `causation` | the event that caused it |
| `policy_version` | the policy in force |
| `external_ref` | the provider's id, if any |
| `payload` | typed per `type` |
| `prev_hash`, `hash` | the previous event's hash, and this event's SHA-256 over `prev_hash` and its canonical JSON. See [audit](17-audit-and-transcripts.md). |

The launch event types:

`task.created`, `task.claimed`, `task.waiting`, `task.reopened`, `task.done`, `task.failed`, `task.cancelled`, `evaluation.recorded`, `action.requested`, `approval.requested`, `approval.decided`, `action.transitioned`, `delegation.signed`, `challenge.recorded`, `vendor.recorded`, `owner.decisions_signed`, `treasury.reviewed`, `treasury.rejected`, `reservation.requested`, `reservation.settled`, `reservation.released`, `suspense.opened`, `suspense.cleared`, `feed.synced`, `deposit.cleared`, `debit.unmatched`, `obligation.opened`, `obligation.paid`, `obligation.cancelled`, `ceiling.set`, `financing.recorded`, `journal.posted`, `period.closed`, `capability.issued`, `action.executed`, `action.ambiguous`, `action.settled`, `specialist.consulted`, `consult.answered`, `consult.passed_up`, `case.opened`, `case.referred`, `case.decided`, `case.reopened`, `hold.placed`, `hold.released`, `connector.activated`, `connector.revoked`, `venture.transitioned`, `venture.move_proposed`, `account.confirmed`, `lesson.published`, `owner.exception_opened`, `owner.exception_cleared`, `owner.stop`, `owner.resume`, `policy.published`, `cycle.started`, `cycle.completed`, `cycle.missed`, `watchdog.alert`, `standing_authorization.signed`, `standing_authorization.expired`, `task_type.promoted`, `task_type.demoted`, `improvement.proposed`, `improvement.decided`, `staffing.requested`, `staffing.decided`, `worker.hired`, `worker.resized`, `worker.retired`, `envelope.moved`, `objective.transitioned`, `ticket.transitioned`, `release.deployed`, `release.rolled_back`, `change.approved`, `change.applied`, `followup.opened`, `followup.acted`, `followup.escalated`, `followup.closed`, `agent_run.started`, `agent_run.finished`, `agent.tool_called`, `agent.tool_answered`, `provider.called`, `platform.deployed`, `audit.segment_written`, `audit.verified`, `audit.chain_broken`, `effect.unexplained`, `transcript.held`, `transcript.released`, `transcript.viewed`, `result.viewed`, `transcript.purged`, `provisioning.planned`, `provisioning.step_done`, `provisioning.step_failed`, `subscription.started`, `subscription.renewal_due`, `subscription.renewed`, `subscription.cancelled`, `subscription.ended`, `library.submitted`, `library.approved`, `library.deprecated`, `library.withdrawn`, `library.instance_recorded`, `library.update_opened`, `owner.passkey_enrolled`, `owner.passkey_removed`, `backfill.truncated`, `card.limit_recorded`, `change.planned`, `change.voted`, `change.review_opened`, `change.delegated`, `change.failed`, `change.expired`, `task.judged`, `task_type.incident_reviewed`, `task.capped`, `idea.filed`, `idea.moved`, `experiment.registered`, `forecast.archived`, `capital.memo`, `research.business_opened`, `claim.proposed`, `claim.transitioned`, `brain.commit_malformed`, `backup.finished`, `effects.read`, `provisioning.step_started`, `provisioning.step_torn_down`, `subscription.registered`, `subscription.renewal_decided`, `simulation.finished`, `idea.card_merged`, `pattern_card.filed`, `evidence_pack.filed`, `model_record.filed`, `simulation.submitted`, `simulation.reported`, `idea.owner_minutes_overridden`, `experiment.graded`, `owner_capital.limit_set`, `owner_capital.proposed`, `pitch.filed`, `pitch.challenged`, `funding.decided`, `readiness.reviewed`, `idea.budget_overridden`, `release.checked`, `fix.reviewed`, `synthetic.checked`, `ci.read`, `release.previewed`, `fix.read`, `fix.merged`, `fix.merge_refused`, `image_build.queued`, `image_build.ended`, `ci.exceptions_set`, `repository.archived`, `release.write_failed`, `contact.recorded`, `offer.registered`, `offer.filed`, `launch.tested`, `connector.transitioned`, `statement.imported`.

The console, the timeline and the office map are projections of this one stream. A projection never writes back.
