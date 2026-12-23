# Authority, approvals and escalation

This document defines who may do what. Agents reason and request. `control` decides, and the executor acts. An agent never holds a provider credential, so an agent that ignores its instructions can still only ask.

## Roles at launch

Roles are data, not code. A role is a stable identity with delegations. Each job a role does has a skill in [`roles/`](../../roles/README.md), which tells the agent how to do it. Model calls run under the role's identity, whatever model tier they use. A worker that uses a frontier model for one hard analysis keeps worker permissions.

| Role | Instances | Active at launch | Notes |
|---|---|---|---|
| Owner | 1 human | yes | Charter, capital, accounts, policy, emergency stop, every human-only act |
| CEO | 1 | yes | Funds, pauses and winds down ventures. Covers the director role until that role is activated. Sets [G-18](10-research-and-ventures.md#additional-owner-capital)'s downside and concentration limits, and the owner's value overrides the CEO's, by the owner's decision of 12 December 2026, [O-22](01-charter.md#owner-decisions): "set one for G-18 and allow it to be configured by me and the CEO, mine overrides CEO." Those limits are not the policy the owner alone changes. |
| Director | 0 | no | The owner activates the role, on the CEO's recommendation, when three ventures run or when GM reviews miss their deadlines two weeks in a row. |
| Research lead | 1 | yes | Runs the pipeline and the research team: creatives, market researchers, pattern analysts, quant analysts and simulation analysts. See [the research team](10-research-and-ventures.md#the-research-team). |
| GM | 1 per venture | yes | Owns one venture's economics, delivery, workers and vendor requests. `control` adds it in the transaction that moves the venture into Incubate. |
| Worker | hired by a GM or a department lead | yes | Bounded tasks of named task types, under one skill, each with a cost ceiling, deadline and acceptance test. See [hiring workers](06-agents-and-models.md#hiring-workers). |
| Controller | 1 | yes | Reconciliation, close, forecasts archive. Deterministic code does the arithmetic. |
| Compliance | 1 | yes | Cases, holds and playbooks. Covers U.S. law, export and international intake at launch. |
| Independent reviewer | 1 | yes | A separate identity for challenges and result grading |
| Review board | 3 roles | yes | The Platform lead, the Controller and the independent reviewer. Approves infrastructure change plans, two of three, never the requester. |
| QA | at least 1 per venture that ships software | yes | Files tickets and verifies fixes. See [objectives and delivery](16-objectives-and-delivery.md#qa-and-tickets). |
| Platform lead | 1 | yes | Leads the platform department: the company's hosting and self-hosted internal tools such as GitLab, their uptime, patches and backups, and their cost. Writes and reviews infrastructure change plans and sits on the review board. |
| Builders | builder agents | yes | Builder agents in this repository, not runtime agents. They change code through pull requests. |

An inactive role collapses upward. A request routed to the director goes to the CEO until a director exists.

## Permission kinds

A delegation grants one kind of permission. A grant of one kind never implies another.

| Kind | Governs | Judged by |
|---|---|---|
| `spend` | committing money | the treasury limits, envelopes and ceilings in [treasury](05-treasury.md) |
| `data` | sending a data class to a recipient class | the data-flow table below |
| `scope` | granting a connector a scope or a new class of access | the connector's reviewed pattern. A wider scope goes to the owner. |
| `hold.release` | releasing one hold class | Compliance or treasury, never the role whose request the hold blocks |
| `policy` | changing policy, standing delegations, verifier identity or access boundaries | the owner only. Delegating one approved change plan to a named worker is an `infra` grant, not a policy change. |
| `consult` | asking a specialist | any role |
| `infra` | creating, resizing and removing hosting resources | an approved change plan whose cost treasury reserved, and an infra grant scoped to it, which a GM, a director or, for company hosting, the CEO issues to a named worker under the issuer's own owner-signed `infra` delegation. See [infrastructure changes](16-objectives-and-delivery.md#infrastructure-changes). |
| `staff` | hiring, resizing and retiring workers, and moving staffing allowance | the staffing allowances and the routing in [hiring workers](06-agents-and-models.md#who-decides-a-hire) |

### What the owner delegates

A role decides only what the owner signed for it. `control` refuses any other decision as `no_delegation`, and the request keeps waiting, so a company whose delegations nobody signed approves nothing. Each role needs these kinds for the decisions this spec gives it:

| Role | Needs | For |
|---|---|---|
| CEO, director, GM | `spend`, `data`, `scope`, `staff`, `infra` | the requests routed to it, its hires, its venture's releases, and the infra grants it issues |
| Controller | `spend`, `infra` | card actions, a ledger correction another role asked for, and its vote on the review board |
| Independent reviewer | `spend`, `infra` | the Controller's ledger corrections, its vote on the review board, and the library's code items |
| Platform lead | `infra` | its vote on the review board, and the library's code items |
| A designer worker | `infra` | the library's design items another designer wrote |

A hold release and a consult need no delegation: the separation of duties below names who may release each hold, and any role may answer a question asked of it.

- One owner signature may cover several delegations. `control` records them all together, or none of them, and each row keeps the whole signed document.
- A delegation reaches the entity and carries no limit of its own. The limits are treasury's, the staffing allowances' and the review board's. `control` refuses a document that names a limit or a narrower scope, because nothing would check it, and one that delegates `policy`.
- A change is a new version. Taking a permission back is a version marked revoked. It holds from that moment: for the next decision, and for the check `control` makes at capability issue and again at execution.
- The owner signs the company's first delegations at [its setup](#opening-the-company). After that, the console's Permissions page shows what each role may decide and what waits on the owner, and the owner's passkey signs one role's delegations or every waiting role's at once. A new venture's GM and a new designer wait there until the owner signs. The Approvals page says so while any role waits.

### Opening the company

A production `control` starts only for a company whose owner signed a treasury policy and every [owner decision](01-charter.md#owner-decisions) (G-31). The console can take neither until `control` runs, so the operator opens the company from a checkout, once, before the first deploy. `packages/control/loop/setup.ts` has three steps, so the owner's private key never meets the database:

1. `open` writes the entity, its launch roles and its empty treasury, each only if missing. It prints what the owner has still to sign: the launch policy, the charter's decisions with a review date each, and the delegations above. The owner reads it and corrects any answer or date.
2. `sign` checks every record and signs it with the owner key. It needs no database.
3. `record` hands the signed records to `control`'s own authority module, which checks each signature against the owner's public key. Then it prints what a production start would still refuse.

Each step may run again. A database holds one company, because a company role belongs to no entity, and `open` refuses a second. `open --director` adds the director once the owner activates that role.

A zero-dollar action is still judged. Sending mail, granting a scope and changing a customer's contact details are `data` or `scope` actions, and they never pass because their amount is zero.

## Data-flow table

| Data class | May go to | Never to |
|---|---|---|
| public | anyone | |
| business internal | roles of the same business, and its supervisors | another business, the public |
| customer personal: name, email, order history | that customer's contact on file, and a vendor whose connector manifest declares the class | any other address, another business |
| payment reference: charge and payout ids | the merchant processor, the Controller and the finance workers it hires, support workers and the GM answering a `mail.inbound` task, for the charges of the customer who wrote | customers other than the payer, the public |
| customer personal or payment reference in a result that waits on the owner's acceptance | the owner, only through `control`'s read of that result, which checks that it still waits in the owner's entity and records `result.viewed` with the owner's session before it returns the fields, so the owner can judge it ([results the owner accepts](14-operating-loop.md#results-the-owner-accepts), L70) | the console's own reads and pages, any URL or log, and the `result.viewed` record, which names the fields and never their values. `office_console` holds no SELECT on `task_report`, so the console's role cannot read a result's body. The Results page lists the waiting results that `control` serves to the console (`results.waiting`), and `control` nulls each withheld field before the answer leaves it (L73, L88) |
| secrets | the executor's vault scope | any model context, log, trace or message |
| owner private: recovery codes, owner mail | the owner | any agent |
| agent transcript: a whole session, which can hold customer personal data | the transcript store of its business, the owner, the independent reviewer or Compliance when an audit, challenge or case cites it, and the fixture job | any other role or job, another business, and any model context other than the run of the role whose audit, challenge or case cites it. A fixture holds synthetic customer data only. |

Changing a customer's contact on file is its own action, and giving back an address on file before is a change like any other. The customer confirms it through the old contact: a link sent to the old address. Each change has its own link, which confirms that change alone, and only while no newer change has replaced it. Until confirmed, that link is the only message to the customer, and no message to the customer goes to the new address. Mail that arrives from the new address is a lead's, and a reply to it carries public and business-internal data only.

A contact change is the action kind `customer.change_contact`. Compliance alone requests it, from its `compliance.contact_change` task (L63). The venture's support run hands a change to Compliance when the customer writes from the new address and names their order: its `mail.handled` report names `contact_change: { order }`, and the owner's acceptance of that report opens Compliance's task with the customer whose sale of the business names that order and the message's lead ([task types](14-operating-loop.md#task-types)). Compliance's draft names the customer and the `lead`, the Graph id of the message the customer sent from the new address, and never an address, so no agent's session or transcript holds one (L60, gate G-25). A customer who asks from the old address is asked to write once from the new one. `control` reads the lead as a reply reads its lead: an inbound message of the business with a sender, or the draft is refused `unknown_lead`. The lead's sender is the new address, and a lead sent from the customer's latest contact is refused `no_change`. The digest covers the new address and the confirmed contact it replaces. The stored action holds neither address (gate G-25), and binds the lead's `mail_message` by connector, mailbox and Graph id in `thread`, as a reply does. `control` writes the lead's sender to a `contact_request` row in the transaction that records the request, so a submit that records nothing leaves no row (L58), and the action binds that row by its `seq` and the address's SHA-256 in `requested`. It binds the confirmed contact as a message binds its recipient: by its `customer_contact` row's `seq` in `previous.contact` and its address's SHA-256 in `previous.sha256`. The venture's GM approves it as an in-pattern data decision, through `control`'s port, whose process registers the change's apply on its authority, so no approval is refused `apply_missing` (L65). The approval reads the `contact_request` row the action binds, records its address pending only when it hashes to `requested.sha256`, and changes no contact on file. A missing row is refused `not_filed` and another address `digest_mismatch`, and either refusal undoes the decision. The approval's answer names the pending contact's state and confirmation hash, never its address. In the same transaction the approval opens Compliance's `compliance.contact_confirmation` task with the customer, P1 and due a day later, so the task opens with the approval or not at all (L65). When the registry refuses the task, the apply answers the typed refusal `confirmation_refused`, and the authority passes it back to the approver with nothing written: no decision, no pending contact and no task (L68). Compliance's run requests a `mail.send` to that customer with no body, which the authority routes as any message to a customer and `control`'s dispatch sends through the executor. It carries the change's confirmation link to the old address, in a body that names the new address only masked ([`mail_body`](07-security.md#who-writes-each-table)), and only the customer's POST to that link confirms the change.

## Approval binds the whole action

Every external effect is a typed `ActionRequest`. Its digest is the SHA-256 of its canonical JSON, after every reference is resolved. The digest covers every field the executor will use:

- the business, the action kind and the amount with its currency, term and maximum volume
- the resolved destination: the merchant and checkout domain, a message's recipient, bound by its row and its address's SHA-256 as below, the refund's original charge id, or the connector scopes
- the content reference, such as a message body hash
- the expiry

The executor uses only the fields in the approved action. It resolves nothing at execution time, with one exception: a message's recipient address, which a stored `mail.send` never holds (gate G-25). A `mail.send` binds its one recipient by an immutable row: a reply binds its lead's `mail_message` by connector, mailbox and Graph id in `thread`, and a new message binds the `customer_contact` row that resolution chose, by its `seq` in `contact`. It also binds `recipient_sha256`, the SHA-256 of that row's address, which the digest covers. The executor reads that one row at send time and sends only when its address hashes to `recipient_sha256`. A missing row or another address is refused, `recipient_missing` or `recipient_mismatch`, with no provider call. Neither table rewrites or removes an address, so a contact change recorded after the approval leaves the approved message bound to the address its approver approved. A contact change is bound the same way and is not the executor's: its new address is its `contact_request` row and that address's SHA-256, which `control` reads and checks when the approval applies it ([data-flow table](#data-flow-table)). A changed field means a new digest, and an approval covers exactly one digest.

Payment details have their own gate:

- At launch no agent can send a bank transfer. Card payments on owner-created vendor accounts and processor refunds are the only rails.
- Refunds go only to the original charge, through the processor.
- Changing a vendor's payment details or checkout domain is the action `vendor.update_payment_details`. Only the owner approves it, after confirming the change with the vendor through a channel on file. The new details can be used 72 hours later.
- An inbound message never changes a payee. A message that asks for one opens a compliance case.

## Separation of duties

Each rule is a database constraint or a check in `control`, and each has a test in the build plan.

| Rule | Enforced by |
|---|---|
| Each act has one named decider. A wind-down is the CEO's, after an independent challenge. The venture's GM requests it from a task of its own venture, since `venture.wind_down`'s approval is the CEO's alone and a fixed approver never requests what it decides ([intervention and shutdown](10-research-and-ventures.md#intervention-and-shutdown)). A venture's next tranche works the same way: its GM requests `venture.release_tranche`, and the CEO decides it, after an independent challenge when it is material ([the next tranche](10-research-and-ventures.md#the-next-tranche)). A hold release is Compliance's or the Controller's, by hold class. | the routing table below |
| An approver is never the requester. | check constraint on `decision` |
| The role whose request a hold blocks cannot release it. | `hold.release` check |
| A budget approval cannot release a hold. | separate permission kinds |
| The executor cannot mark its own exception resolved. | the Controller's role owns reconciliation rows |
| A claim's author cannot verify it. | the brain publisher's pre-commit check, and a nightly lint over the brain |
| An investment proposer cannot grade its own result. | `control` archives forecasts for the Controller, and the independent reviewer grades them |
| A connector author cannot grant its own production scopes. | `scope` grants come from a different role |
| A CEO staffing decision, and the owner's staffing policy change, cites the Controller's input. | `control` refuses the decision without the consult attached, and a trigger on `decision` refuses the row |
| A staffing decision's effects commit with the decision, whichever path decides it. | authority's `decide` runs the apply staffing registers for `staffing.request` in the decision's transaction, and refuses the decision when none is registered |
| A change plan's requester never approves it. | the review board's decision check |
| A developer never reviews or verifies its own fix. | the ticket lifecycle's `in_review` and `verifying` guards, and the triggers behind them, which refuse every role that ever held the ticket's claim |
| A card action needs both the CEO and the Controller. Another role requests it, usually the GM or the Platform lead whose vendor needs the card. | the action kind's two fixed approvers, neither of whom may request it |
| Only an owner signature changes policy. | `policy_version` requires the owner's signature, an effective time after the latest version's, and a signature no earlier version carries |

## Routing a decision

`routeApprover` in [treasury](05-treasury.md) picks the approver for a spend. For the other kinds:

- `infra`: the review board's votes, the CEO's S1 approval and the infra grant each need the role's own `infra` delegation. A plan's cost is an `infra.change` request, which is a `spend` kind: its approver is routed by `routeApprover` on the reserved amount and decides under its `spend` delegation, as for a purchase (decision D3), and company hosting, which names no business, routes from the CEO up. The board's two of three is a separate required approval of the plan, and treasury reserves nothing before it. As for a capability, a revoked `infra` delegation of the grant's issuer, a revoked `spend` delegation of the spend approver, or a spend approval past its expiry stops the change before each provider call (G-20). See [infrastructure changes](16-objectives-and-delivery.md#infrastructure-changes). A reviewer who approves a design or code library item needs it too, because that approval also decides the [publish of the item's tag](19-company-library.md#design-and-code).
- `data` and `scope` actions inside the reviewed pattern go to the GM of the business. Outside the pattern, they go to the owner.
- `hold.release` goes to Compliance for compliance holds and to the Controller for treasury holds. The owner can release either. An `audit` hold, placed when the audit trail fails verification, only the owner releases.
- `staff` goes to the GM within the venture's staffing allowance, then to the director whose pool holds the venture and no other director, then to the CEO with the Controller's input, then to the owner. See [hiring workers](06-agents-and-models.md#who-decides-a-hire).
- `policy` goes to the owner.
- A request that would route to the owner, and that a live standing authorization covers, is approved under that authorization. The decision records its `sta_` id. Treasury still checks envelopes, ceilings and the velocity cap. See the [operating loop](14-operating-loop.md#standing-authorizations).

## Escalating a question

A question is a request for evidence or guidance, not for authority. A task asks one with `consult`, as a `cst_` record: of the CEO, a director, a GM, the Controller, Compliance, the Independent reviewer, the Research lead or the Platform lead, or of one of Compliance's specialties, or on an open compliance case. A task has at most `loop.inbox.questions_per_task` open questions, 5 at launch.

- The answer is due in one business day. The asked role answers with `decide`, once, or passes the question up. [The inbox](14-operating-loop.md#the-inbox) brings the question to it.
- Questions move one level at a time: worker, GM, director where the venture has one, CEO, owner. `control` passes up a question nobody answered in time, each time for one more business day.
- A question that would go back to the role that asked it lapses. That role then decides on what it has, and says so.
- A question that reaches the owner becomes an owner exception in [the weekly batch](14-operating-loop.md#the-weekly-batch), due in 7 days. The owner clears it only with an answer, which `control` records on the question in the same transaction.
- The asking task reads each question with its answer in its `task` view. A question on a case also shows in the `case` view. A task that cannot go on without the answer [waits for it](14-operating-loop.md#what-a-task-waits-on).

A request for an approval moves up in the same steps, with these rules of its own:

- Each request carries the business, the task and its parent decision, the requester, the action, the amount and term, the facts, the evidence links, the attempted resolution, the options, a recommendation, the reason for escalating and a response deadline.
- A role can return a request for missing information only by naming fields of the request schema. A free-text bounce is rejected.
- A role cannot return the same request twice for the same field. The second time, it must answer or escalate.
- A kind with fixed approvers never escalates: a card action, a wind-down, or an act that is the owner's alone. Only its approvers may decide it, so nobody above them could. A second return of such a request for the same field rejects it back to its requester with the reason `returned_twice`. The requester can file a new request, except for a `billing.resume`: once the owner rejects one, by a second return or otherwise, a submitted resume of its pause is refused as `resume_rejected`, whoever asks, and only the owner's next `owner.resume` that covers the pause opens a fresh one. See [the owner stop](07-security.md#the-owner-stop).
- Each request has a hop cap of 4. At the cap it goes to the owner exceptions inbox.
- A requester sends a returned request again as a new one that names it in `resubmits`, once, with the missing fields filled in.
- A consultant's answer is guidance. An approval or a hold release is a separate, explicitly authorized event.
- Work that is not getting done escalates by follow-up, not by question. See [accountability](14-operating-loop.md#accountability).

## Independent challenge

A decision that crosses the materiality threshold gets an independent challenge before it is signed. At launch the threshold is any funding decision above 25% of the limit basis from the last treasury review, any wind-down, and any change to a connector's data classes. The values are the `challenge` section of `spec/policy/operating.launch.json`.

- The challenger gets the evidence before it sees the proposer's conclusion.
- The challenger runs under its own identity, with its own read path to the evidence. Where two providers are available, it runs on a different provider than the proposer.
- The decision record keeps the challenge and whether it changed the outcome.

## The owner exceptions inbox

Some acts only a person can do. An agent opens an owner exception (`ox_`) and its task waits.

| Act | Why it is human-only |
|---|---|
| Creating a provider account, passing KYC, enrolling MFA | Providers require a person, and the account's recovery must stay with the owner. Agents prepare an onboarding packet for each one, as [venture infrastructure](18-venture-infrastructure.md) describes. |
| Any outbound bank transfer | No second human exists to approve one |
| Making an approved purchase at a vendor, cancelling a subscription on a vendor's billing page, or changing the company's card | No connector does it yet, and no agent holds a card or a vendor's login. Unlike the other acts here, a connector may take it over ([by hand](03-domain-model.md#what-the-owner-carries-out-by-hand)). |
| Signing a contract outside delegated authority | Legal capacity |
| A professional judgment: a legal opinion, a license determination, a tax filing | Professional responsibility |
| A policy change | The owner owns the controls |

Each exception names the business, the exact act, a deep link to the provider page, the deadline and the workflow it resumes. The workflow resumes after `control` verifies the act at the provider where it can.

An exception that passes its deadline fails the task that waits on it, with the reason recorded. The action is never taken by default. The console lists open exceptions by age.

The CEO gathers open exceptions into the owner's weekly batch, sorted by the value each blocks. A standing authorization can replace the owner's approval of a repeated spend or data action. It can never replace an act in the table above. It may approve a purchase the owner then makes by hand.
