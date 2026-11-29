# Operating an agent-run portfolio of businesses

**Architecture and build plan · 29 November 2026**

The owner supplies capital and a charter. A portfolio CEO decides which businesses merit that capital. Each funded business has a general manager, a budget, customers, obligations, and its own profit and loss statement. Agents run research, execution, purchasing, legal triage, and bookkeeping. A small software control plane enforces what those agents can authorize, spend, see, and change.

The objective is sustained **cash generation after operating costs**, subject to a reserve floor and obligations to customers. The CEO can leave capital idle. Starting a new business, increasing revenue, and keeping an agent busy earn no credit on their own.

**Launch resources.** $500 in cleared operating cash, one owner-supplied top-tier ChatGPT plan, two owner-supplied Claude Max plans and one pilot. The owner can change all cash thresholds and subscription settings. Treasury recalculates spending capacity from bank activity.

**Engineering repository.** Use [gsmith257-cyber/TheOffice](https://github.com/gsmith257-cyber/TheOffice) as the canonical repository for the entire codebase, company-authored agent skills, and the configuration that selects third-party skills.

**Reading guide.** [Builder setup](#builder-setup-and-required-pstack-workflow) · [Organization](#1-the-organization-and-its-authority) · [Escalation](#2-how-work-and-escalation-flow) · [Research](#3-the-research-department-is-the-investment-pipeline) · [Intervention](#4-intervene-shut-down-and-improve) · [Memory](#5-the-shared-brain) · [Runtime](#6-runtime-and-security-architecture) · [Money](#7-treasury-accounting-and-procurement) · [Outlook](#8-connector-factory-and-outlook) · [Legal](#9-legal-and-compliance-operations) · [Office and KPIs](#10-management-tracking-model-cost-and-the-live-office) · [Rollout](#11-build-sequence-and-acceptance-tests)

## 1. The organization and its authority

| Role | Model starting point | Decision it owns | Evidence it produces |
|---|---|---|---|
| Owner | Human, outside routine operations | Starting capital, charter, permitted activities and markets, risk limits, account ownership and recovery, emergency stop | Versioned mandate, authorized signer and exception instructions |
| Portfolio CEO | [model], with [model] available for an independent challenge | Fund, expand, pause, wind down, or reallocate among ventures inside the charter | Capital decision, downside, next review, rationale for declining alternatives |
| Portfolio director | [model] for operating reviews, [model] or [model] for contested decisions | Supervise GMs, allocate delegated funds, intervene in underperformance | Portfolio review, turnaround mandate, recommendation to CEO |
| Research director | [model] or [model] for thesis and investment review, [model] for routine supervision | Set research agenda, select experiments, submit evidence to CEO | Ranked pipeline and investment memos, including rejected ideas |
| Business GM | [model] for planning and exceptions, [model] for recurring reviews after evaluation | Own one venture's economics, service delivery, workers, budget and vendor requests | Operating plan, forecast, scorecard and decision log |
| Workers | [model] for multistep coding, research, marketing operations and support. [model]-class or another evaluated low-cost model for extraction, classification and routing | Complete a bounded task with a stated cost ceiling, deadline and acceptance test | Tested change, completed order, resolved case, or cited finding |
| Legal and compliance | [model] for specialist reviews, frontier reviewer for material ambiguity, smaller models for intake | Interpret approved playbooks, identify obligations, place or release holds under defined authority | Sourced case decision with jurisdiction, scope, owner and review date |
| Accounting and finance | Small models for receipt extraction, [model] for close exceptions, deterministic code for journals and limits | Reconcile, close and report. Treasury executes approved payments | Source-linked books, cash forecast, discrepancies, budget availability |
| Platform operations and independent evaluation | [model] for implementation, [model] or [model] for major changes | Maintain connectors and workflows, replay failures, test proposed changes | Tested release, evaluation results, rollback record |

Directors and GMs are stable identities. Model calls and workers start on demand and go idle between events. A higher model tier improves the reasoning budget on a difficult task. The identity, delegation, and signed approval determine its authority. A worker using [model] for one difficult analysis retains its worker permissions.

Run an independent challenge for decisions that cross a configurable materiality threshold. Give the challenger the underlying evidence before it sees the proposer's conclusion. Independence also requires a separate identity, write permissions, and evidence source. The proposing agent cannot approve its own expenditure or grade its own investment result.

At initial scale, one portfolio director can supervise all GMs. Research, finance and legal are shared departments. Activate additional directors when review deadlines or the size of capital decisions justify the cost. A second business can have a different legal owner, Microsoft tenant or bank relationship. Model **legal entity → business → environment** explicitly from day one.

## 2. How work and escalation flow

Use a durable task record with a named owner. Keep its conversation, decisions, evidence and resulting external actions linked. Use internal queues for delegation and consultation. Outlook handles external correspondence.

| Situation | Route | Completion condition |
|---|---|---|
| Worker knows how and has authority | Worker → tool gateway | External result or accepted artifact is attached to the task |
| Worker needs a specialist | Any role → named legal, export, international, compliance, finance or research queue | Specialist returns findings, scope and any hold to the originating task |
| Evidence or guidance is missing | Worker → GM → director → CEO, one level at a time | Lowest competent level resolves the question and returns a decision down the same thread |
| Expense exceeds delegation | GM → director → CEO, stopping at the first authorized approver | Budget service reserves funds and binds approval to the exact purchase |
| A red flag creates immediate exposure | Direct alert to compliance or treasury and affected GM, then incident notification up the chain | Scoped freeze takes effect and an independent reviewer decides release or wind-down |
| Provider requires an owner, signer, card administrator or licensed professional | Current role → owner exception inbox with deep link and exact requested act | Completion is verified against the provider and the original workflow resumes |

Each request carries the business, task and parent decision IDs, requester, action, amount and term if any, facts, evidence links, attempted resolution, options, recommendation, reason for escalation, and response deadline. Signed service identity identifies the sender. A consultant's response offers guidance. A financial approval or release from a hold is a separate, explicitly authorized event.

Give each task a maximum tool budget, one bounded evidence-gathering pass where appropriate, a maximum number of handoffs, and an expiry. Stop a request bouncing between the same two roles by returning it with the missing field or routing it to the next authority. When a deadline passes, defer the affected action and notify the next accountable role. The scheduler continues unrelated work. The dashboard shows the blocked decision, its owner and its age.

## 3. The research department is the investment pipeline

Give Research its own capped experimentation budget. Its incentive is to make accurate investment recommendations and retire weak hypotheses cheaply. Track forecast accuracy even for ventures it recommends against when subsequent evidence becomes available.

| Stage | Work and evidence | Capital decision |
|---|---|---|
| Source | Scan lawful public sources, marketplaces, search demand, reviews, competitor pricing, support complaints and previous internal experiments. Group duplicate ideas by buyer and problem. | Fund a short market screen |
| Screen | Name the paying buyer, existing substitute, purchase trigger, reachable channel, delivery method and key dependencies. Check geography, legal fit, data rights, platform terms and ability to automate fulfillment. | Rank candidates for validation or archive with reasons |
| Model | Estimate reachable demand bottom-up. Model price, acquisition cost, fulfillment, refunds, payment fees, model/tool spend, support, fixed costs, cash timing and plausible downside. Vary the two assumptions most likely to change the decision. | Choose the cheapest test that could disprove the thesis |
| Test | Register hypothesis, denominator, pass/fail threshold, time window, spend ceiling, refund policy where relevant and evidence required. Run interviews, a truthful landing page, paid pilot, or limited live delivery as appropriate. | Independent analyst checks raw results and uncertainty |
| Pitch | Compare candidates with expanding the best current business and holding cash. Include conflicting findings, confidence, maximum loss, first tranche, next milestone, wind-down cost and operator playbook. | CEO signs fund, defer, retest or decline |
| Incubate | Provision business ID, GM, isolated workspace, ledger dimensions, mailbox, budget and recovery inventory. Ship one sellable offer. Verify checkout, fulfillment, support and refund. | Release only the pilot tranche |
| Scale | Demonstrate repeatable customer acquisition, delivery, positive contribution and sufficient cash through the collection cycle. Compare incremental return against competing uses of the funds. | Release another tranche, raise operating limits or keep the business at its current size |

Use a research analyst, unit-economics analyst, experiment operator, and independent reviewer as roles. They can run as separate tasks. Source counts help identify concentration. Independent customer behavior and reconciled paid receipts carry more weight than multiple articles derived from the same source. Separate forecast figures, observed performance and unverifiable claims in every memo.

At the weekly capital review, compare the next dollar across ventures. For each proposed tranche, show incremental operating cash over the same forecast window in low, base and high cases, probability assumptions, maximum cash at risk and time to the next evidence. Rank the options by expected incremental cash per dollar committed, then apply downside, liquidity and concentration limits. For early research, compare the cost of the test with the larger commitment its results could prevent. Accounting supplies actuals and archives the original forecasts so Research cannot revise its track record after the fact.

**Example pilot.** Research proposes a $49/month specialist data digest under terms allowing commercial reuse. Suppose delivery, payments, expected refunds, support and models total $9 per subscriber-month, leaving $40 before acquisition and fixed costs. A measured $60 acquisition cost would take 1.5 paid months to recover if the subscriber stays. Use the $80 research envelope for the first demand test. For instance, the director can approve a $60 acquisition experiment at launch. One $60 acquisition with an initial $40 contribution requires retention to recover its cost. If early evidence warrants more testing, the CEO can fund a separate pilot milestone from the pilot envelope. Capture spend, visitors, paid orders, refunds and first renewals. Five independent sales across the funded cohorts provide an initial signal of willingness to pay. A second independent cohort and enough renewal history to test payback are conditions for a scale decision. At $90 acquisition cost the same offer needs 2.25 paid months. If subscribers consistently leave after month one, the GM must change the offer or end the pilot. All figures are illustrative.

## 4. Intervene, shut down and improve

Set thresholds when funding each experiment, with the time window and minimum useful sample size appropriate to that business. Evaluate early experiments on learning and loss caps. Evaluate established operations on contribution, cash and reliability. Keep a missing or stale payment feed distinct from a true drop in sales.

| State | Example trigger | Authorized response and exit |
|---|---|---|
| Operating | Inside budget and agreed performance band | GM continues. Director reviews on schedule. |
| Watch | Two sufficiently sampled periods below the contribution target, rising refunds, or one material operational miss | GM checks data freshness and diagnoses by cohort/channel. Increase review frequency. |
| Turnaround | Verified deterioration with a testable cause and enough runway | Director authorizes a dated recovery experiment with one incremental spend cap, a named owner and exit thresholds. Freeze expansion. |
| Hold | Suspected credential compromise, prohibited sale, material unreconciled cash discrepancy or reserve breach | Freeze affected writes, payouts or campaigns immediately. Preserve evidence. Permit explicitly scoped support, refunds or remediation. |
| Wind-down | Recovery deadline missed, thesis falsified, loss cap exhausted, or confirmed red flag makes continued operation untenable | CEO records decision. Stop new commitments, preserve funds for obligations, notify affected customers, settle orders/refunds, cancel renewals, close out assets and credentials, and reconcile. |
| Archived | Accounting and compliance verify settlements, retention schedule and remaining contingent liabilities | Preserve records and delayed dispute monitoring. Return available capital. Publish reviewed lessons and create tests for other ventures. |

A shutdown has two completion points. **Commercial closure** stops sales and acquisition. **Financial and legal closure** follows final payouts, dispute windows, open claims, taxes and retention obligations. Keep an authorized support/refund path and an owner throughout. Formal dissolution of an incorporated entity is a separate legal action.

For every material result, record the original prediction, actual outcome, likely cause, competing explanations, and where the lesson might transfer. A second reviewer checks it. Run proposed changes to prompts, models, tools or playbooks against historical successes, failures and a held-out task set. Shadow the live workflow, then canary it on a small permitted slice. Promote when quality, risk and cost-per-accepted-result meet thresholds. Version and roll back rules and models independently. Changes to the owner charter, spending ceilings, verifier identity or access boundaries require the authority that owns those controls.

## 5. The shared brain

| Memory scope | Typical contents | Who may publish and retrieve |
|---|---|---|
| Worker scratch | Task plan, short-lived observations, artifact references | Assigned worker and task supervisor, expires at task close plus a short debugging window |
| Role library | Methods and evaluations for research, support, engineering, finance or legal | Role members retrieve approved entries. Designated reviewers publish. |
| Venture and GM | Offer, customer commitments, experiments, economics, approved vendors and operating decisions | Same business and scoped supervisors, with additional restrictions for customer data |
| Department | Research evidence, accounting procedures, jurisdictional playbooks, specialist opinions | Department members and specifically authorized case participants |
| Director and CEO | Portfolio thesis, comparable unit economics, allocation decisions, reviewed lessons from multiple ventures | Directors within mandate, CEO across portfolio, owner with appropriate access |

Use Postgres for authoritative records and access policy, object storage for source artifacts, and a scoped text/vector index for discovery. Enforce tenant, business, role and classification filters before retrieval and apply them again when reading sources. A vector match grants no access. Retrieve financial facts directly from the ledger and current obligations from the policy registry. Keep raw customer records, mail and legal case files in their source systems when practical. Publish redacted, generalizable lessons across business boundaries. Reserve secrets for the vault.

A durable claim stores owner, scope, source/version, observation date, confidence, jurisdiction if relevant, verification date, review deadline, superseded claim and linked decisions. Its lifecycle is proposed → verified → contested, expired or superseded. Expired material remains available for historical review. Current recommendations exclude it until revalidated.

Give volatile claims short review windows. As initial settings, recheck prices and API capabilities within 30 days or upon provider notice, sample heavily reused claims weekly, and run a monthly contradiction and stale-citation sweep. Recheck current law or sanctions data at the applicable transaction, irrespective of the routine calendar. On contradiction, quarantine the claim, identify dependent decisions, assign revalidation, and notify affected GMs. Track retrieval errors on a fixed set of business questions, sampled citation accuracy and how often stale claims influenced action. Documents and incoming mail enter as untrusted evidence. Only an authorized publishing workflow can turn a claim into a playbook.

## 6. Runtime and security architecture

For the $500 launch, reuse existing authorized hosting, Entra and Microsoft 365 capacity where available. Run the durable job queue, budget journal, double-entry accounting and owner views on one modest deployment with backups and isolated worker credentials. Enable paid infrastructure or accounting SaaS only after quoting its cash cost within the $60 opening tools allocation. Provider onboarding or required licenses draw from that allocation if business-paid. Use the table below as the growth path.

An Azure-first implementation fits an operator already using Entra and Microsoft 365. Start with one repository, one deployment pipeline, a modular TypeScript application and isolated worker pools. Treat each security boundary below as a distinct identity even when several modules share deployment infrastructure.

| Component | Implementation as volume justifies it | Responsibility |
|---|---|---|
| Durable workflows | Temporal, scheduled and event-driven workers | Business lifecycle, task handoffs, timers, human handbacks and retries |
| Agent and model gateway | OpenAI and Anthropic SDK adapters, model registry, typed task contracts | Select by task, data class, quality threshold and cost. Reserve inference budget before a run. |
| System of record | Managed PostgreSQL with row-level controls, object storage with retention, optional pgvector | Organizations, delegations, tasks, decisions, artifacts, knowledge and event outbox |
| Policy and tool gateway | Server-side typed actions, versioned policy engine such as OPA, managed identities | Verify identity, business scope, authority, budget, connector and action parameters. Issue a short-lived capability. |
| External execution | SDK/API adapters first, then isolated Playwright browser jobs when a supported flow needs UI | Enforce recipient, destination, merchant, amount and data-flow restrictions at execution. |
| Accounting and BI | QuickBooks Online plus internal commitments journal, read-only reporting views and Metabase | Canonical books by entity, operating budgets by venture, reconciled management metrics |
| Owner console | Web application with Entra authentication, event stream and replay | Portfolio map, figures, drill-down, exceptions, account inventory, pause and recovery |

### Builder setup and required pstack workflow

All builders work from an authorized checkout of **TheOffice**. Keep application code, agent definitions, company-owned skills, infrastructure, policy schemas, evaluations and architecture decisions together. This gives each release a Git revision that identifies the code and skill instructions used to produce it. Production secrets stay in the vault. [TheOffice repository](https://github.com/gsmith257-cyber/TheOffice)

**Standing builder instruction.** During bootstrap, put this instruction in the root `AGENTS.md` and reference it from each builder's startup brief:

> Install pstack from the official `cursor/plugins` repository in your builder environment. Complete its model setup. Start every substantive implementation, debugging, refactoring, performance or skill-authoring task with `poteto-mode`. Give it the intended outcome, relevant files or evidence, the verification condition and the task budget. Record the selected playbook and verification result with the change.

**Install in the client that will do the work.** For the supplied subscriptions, use the official Claude Code integration as the launch path. Use the Cursor instructions for builders already provisioned with Cursor. Run these commands in the indicated client. [Upstream pstack install guide](https://github.com/cursor/plugins/tree/main/pstack#install) · [Official Claude Code adapter](https://github.com/cursor/plugins/blob/main/pstack/docs/harness/claude-code.md)

| Builder client | Install once per builder environment | Configure, then start work |
|---|---|---|
| Claude Code | Run `/plugin marketplace add cursor/plugins`, then `/plugin install pstack@cursor-plugins`. | Run `/pstack:setup-pstack`. Start tasks with `/pstack:poteto-mode`. |
| Cursor | Run `/add-plugin pstack`. | Run `/setup-pstack`. Select `/poteto-mode` in the slash menu before entering the task. |

During setup, select models covered by the assigned provider route. Apply the same task budget to the parent run, delegated work and reviews combined. Use [model] for routine implementation and the approved higher-tier model for work that warrants it. Keep the launch policy's $0 cash API overage in force. A GPT/Codex coordinator can send a scoped task to the provisioned Claude Code builder and consume its verification result. This gives the portfolio a working pstack path with its existing subscriptions.

**First-run check.** In a fresh builder session, invoke the client-specific mode with this task: “Read section 7 of the architecture. Explain how much can be committed from $300 of cleared cash with $40 outstanding. Cite the rule and make no edits.” Verify that the client loaded `poteto-mode`, selected an investigation playbook, returned **$160**, and left the working tree unchanged. Attach the installed pstack version or upstream revision and the result to the bootstrap record. A missing command or failed check routes the task to a working builder while Platform fixes the environment. [Official poteto-mode skill](https://github.com/cursor/plugins/blob/main/pstack/skills/poteto-mode/SKILL.md)

For company-authored skills, keep the source and representative evaluations in TheOffice. For upstream pstack, track its source URL, tested revision or plugin version, and client-specific installation instructions in the repository. Test upgrades against the first-run check and a representative build before rolling them out. For example, a treasury change should demonstrate that two simultaneous purchases cannot reserve the same remaining funds. Link that evidence from the pull request.

For a purchase, the path is request → signed decision → reserve funds atomically → validated gateway call → provider receipt → settlement and reconciliation. Bind approval to business, vendor, action, amount, currency, time period, maximum volume, request digest and expiry. Recheck authority immediately before execution. A changed beneficiary, destination, scope or material term invalidates approval.

Create durable IDs for entities, ventures, roles, task runs, cases, connectors, subscriptions, budgets, reservations, actions, external transactions, memory claims and evaluations. Each event carries its business, legal entity, correlation ID, actor, policy version, timestamp and external reference. Use an outbox to publish committed events. De-duplicate webhooks. Apply idempotency keys where supported. When an external write times out and the provider lacks idempotency, look it up by reference or reconcile it before retrying. Quarantine an ambiguous result. A new workflow run must not become a second purchase.

**Containment.** Give each business an isolated production identity, storage scope, queue, vault scope, browser profile and financial cost center. Separate development from production. Restrict network egress and block browser access to internal infrastructure. Incoming pages, messages, attachments and vendor-provided instructions may provide facts, but only the control plane authorizes tools. Use clean, disposable browser sessions, destination allowlists, sandboxed attachments and redacted traces. Keep agent-authored connector code out of privileged workers. Review dependencies, pin versions and sign the tested connector before activation.

**Owner access.** Maintain an account directory with provider URL, business, named human owner login, assigned worker identity, recovery email, renewal date and vault reference. Clicking an account opens its official admin page or the relevant item in the owner's password manager. For Shopify, put the owner account under your control with hardware-backed MFA and let a scoped store app handle catalog or order operations. Keep machine credentials and OAuth refresh tokens in Azure Key Vault, with short-lived access through the broker. Provide owner data-plane access through a separately controlled, audited role. Keep human passwords/passkeys and recovery codes in an owner-controlled password manager with offline recovery. A non-exportable machine identity may have no printable secret. The owner can take control through the provider account and rotate or revoke the integration. Keep recovery mailboxes out of every agent's mailbox scope. Exercise takeover and revocation before scaling.

**Resilience.** On provider outage, preserve task state, use an evaluated fallback that meets the data policy or pause that task, and shed low-value workloads first. On stale financial data, stop fresh commitments whose headroom cannot be established. Test point-in-time restores, event replay and reconciliation before restoring writes. The owner can pause one action class, one business, or the whole portfolio out of band. Stop queued jobs and revoke capabilities. Also cancel scheduled vendor campaigns and freeze applicable payment rails. Track remaining provider-side commitments until cancellation is confirmed.

## 7. Treasury, accounting and procurement

The owner supplies **$500 of opening cash** and separately supplies **one top-tier ChatGPT plan and two Claude Max plans**. Start with one active pilot. Treat the initial deposit as financing according to its actual legal form. Treasury activates the cash budget when the bank confirms the deposit. Seat renewals default to owner-paid. Switching a renewal to company-paid immediately reserves its actual upcoming charge. A second figure on the dashboard shows venture economics after the cost of the owner-supplied plans, even when the bank account never pays their invoices.

### Cash available for new commitments

Use the legal entity's designated operating account. Let **B** be its reconciled, cleared and unrestricted cash, excluding credit lines, pending deposits, unsettled processor payouts and money held for others. Let **O** be protected obligations and active commitments that still need cash from B, including refunds, taxes, accrued bills, card holds and known renewals. Normalize the bank's posted and available balances, then count each deduction once. A card authorization already deducted from the selected bank balance needs no second deduction. When a $20 reservation settles, replace the reservation with the bank debit atomically.

- **Reserve target** = the larger of $100 or 20% of B. Round this target up to the next cent.
- **Free cash for new commitments (F)** = the larger of zero or B minus the reserve target minus O.
- **Effective approval** = the smallest of the role's per-action limit, F, the unspent authorized business/category amount, remaining experiment or vendor ceiling, and any configured rolling spend limit.
- Receive bank and processor events, reconcile at least daily, and recheck immediately before an external purchase. When rechecking an already reserved action, credit its own valid reservation back for that comparison. All competing actions continue to see those funds as committed. If the feed is older than the configured freshness limit or a discrepancy affects headroom, pause new discretionary commitments. Settlement, refunds out of earmarked money and work already covered by a verified model allowance can continue through their own controls.

| Use | Default rule | At $500 with no open obligations |
|---|---|---:|
| Protected reserve | Greater of $100 or 20% of cleared cash | $100 |
| Tools and infrastructure | 15% of F | $60 |
| Market research and validation | 20% of F | $80 |
| First paid pilot | 50% of F | $200 |
| Unallocated capital | 15% of F, released by the CEO against a milestone | $60 |

Weights apply to money available for new assignments. A new cash event changes headroom immediately. Treasury shrinks unused authority first. It gives newly available money the configured target split across categories, with cent-rounding residuals going to unallocated capital. Preserve signed commitments and previously consumed experiment limits. Recalculating a target never restarts a pilot's loss allowance. Permit a CEO reallocation within policy if evidence supports it. At or below the reserve and obligations line, free cash is zero. The dashboard shows any shortfall to pay existing obligations even though discretionary capacity is floored at zero.

| Bank scenario | Cleared cash | Uncovered obligations | Reserve target | Free cash | GM / director / CEO single-action limit before category caps |
|---|---:|---:|---:|---:|---:|
| Opening funding | $500 | $0 | $100 | $400 | $20 / $60 / $100 |
| Cash draws down with a bill outstanding | $300 | $40 | $100 | $160 | $8 / $24 / $40 |
| Profitable orders have paid out and obligations are covered | $800 | $0 | $160 | $640 | $32 / $96 / $160 |
| Reserve and bills absorb the balance | $120 | $30 | $100 | $0 | $0 / $0 / $0 |

At launch the GM can approve up to **5% of F, capped at $50** per action. Directors get **15%, capped at $150**. The CEO gets **25%, capped at $250**. Round limits down to cents. Workers may execute an already approved purchase. Aggregate related requests, include fees, taxes, usage caps and the full non-cancellable term, and check higher authority when the total exceeds a delegation. Hard limits, funding source and changes to the owner's risk mandate remain under owner control. The operator may change ceilings as the portfolio matures.

### Owner settings and reinvestment

Put Budget settings in the owner console. Show a side-by-side preview at the current bank balance before saving. Persist a signed policy version, effective time and editor. Apply new settings to the next discretionary decision. Flag outstanding commitments that exceed a newly lowered limit. Retain the original decision and its policy version for audit.

The following block is the initial policy in USD. Monetary amounts are integer cents and shares are basis points. The production service stores provider entitlements and their expirations separately from this cash policy.

```yaml
currency: USD
opening_owner_funding_cents: 50000
initial_active_pilots: 1
reserve: {floor_cents: 10000, share_bps: 2000}
free_cash_shares_bps: {tools: 1500, research: 2000, pilot: 5000, unallocated: 1500}
single_action_limits:
  gm:       {share_of_free_cash_bps: 500,  max_cents: 5000}
  director: {share_of_free_cash_bps: 1500, max_cents: 15000}
  ceo:      {share_of_free_cash_bps: 2500, max_cents: 25000}
bank_feed_max_age_hours: 24
rolling_30d_discretionary_cap_cents: null
subscription_payer: owner
subscriptions: {chatgpt_top_tier: 1, claude_max: 2}
cash_api_overage_cap_cents_per_month: 0
automatic_external_top_up: false
```

The owner can change the reserve floor/percentage, category weights, role and rolling ceilings, freshness interval, subscriptions, payer and paid overage. Budget settings apply separately to each legal entity. An affiliated business’s bank balance never funds a purchase without a separately authorized transfer. Validate nonnegative integer caps, category weights totaling 10,000 basis points, ordered role ceilings and per-entity scope. The opening funding field is the launch instruction. Thereafter use cleared transactions as the source of cash. Record later owner deposits as new financing events. Editing a setting cannot create a deposit or rewrite historical cash.

Settled operating receipts increase usable cash automatically after fulfillment liabilities, reserve and outstanding commitments are covered. A funding request is a separate decision. As a starting rule, the CEO may propose additional owner cash or seats after **five unrelated paying customers and two consecutive 30-day periods of positive contribution after direct costs**, with reconciled receipts, no unresolved material financial or compliance issue, and a concrete use for the next tranche. Show contribution and portfolio profit after allocated subscription costs, plus the expected incremental return, downside and stop condition. These thresholds are editable and never trigger an automatic withdrawal from an owner's bank. Early pilot results may be reported at any time.

**Bank connection.** At bootstrap the owner establishes or links the business account using the provider's supported identity and consent process and designates which rail may spend. Keep the primary reserve inaccessible to purchasing. Give accounting a read-only feed. A separate treasury executor handles narrowly approved disbursements. For an eligible Mercury account, a human can pre-create capped agent cards and delegate a card to a purchasing broker. Only a human can create those cards, increase their limits or unfreeze them. The broker injects card details into the eligible checkout through an isolated payment flow. Mask payment fields and keep card data, especially CVC, out of storage, telemetry, screenshots and model context. An isolated runner that handles raw card data requires a payment-data scope review. Prefer hosted or tokenized payment flows when supported.

A bank feed alone does not provide a payment rail. For an existing bank, evaluate its business API, capped card product and compatible payment processor independently. Plaid Auth can provide verified account information for use with a processor. Mercury's direct-send endpoint skips dashboard approvals. Its request-to-send path requires an eligible dashboard approver different from the token creator. Keep direct-send credentials outside the initial agent system. Make provider approval an explicit action when that rail is chosen. For incoming cash, connect a supported merchant processor, direct payouts to the verified business account, and match gross sales, fees, refunds and net deposits.

**Purchasing example.** A worker needs US order-status SMS. It compares Twilio, Telnyx and the existing commerce platform's native notification feature at the projected volume, using current dated quotes. Include carrier fees, registration, number rental, throughput, consent records, delivery receipts, cancellation, data retention and integration effort. Suppose an SMS trial has a verified $15 all-in ceiling, with at least $15 remaining in the applicable envelope. At opening the GM can approve up to $20. Treasury reserves $15 before activation. The connector uses synthetic recipients during testing and verifies consent and any required registration before going live. A $45 total commitment would route to the director at opening. An $85 commitment would route to the CEO and would also require enough money in the relevant category. A $340 non-cancellable annual term exceeds launch authority and would require an owner decision. Reservation, actual invoice, settlement, release of any excess and renewal deadline share one procurement ID.

**Accounting close.** Ingest order data, bank/card feeds, processor settlements, invoices and receipts mailed to each business. Match order → gross receipt → fees/refunds → payout → bank; match approved commitment → vendor invoice → payment → bank. Stage unknown items in suspense with an owner and deadline. Use the launch double-entry ledger, or the accounting platform once migrated, as the official general ledger and the internal system for commitments and operating dimensions. Maintain evidence for every posting, independent review for adjustments, and close-period locks. Close monthly with a trial balance, P&L by venture, balance sheet and cash flow by entity, tax items, unresolved variances and a rolling 13-week cash forecast. Use documented shared-cost allocation. If multiple legal entities exist, maintain separate books and bank ownership, record intercompany transfers and eliminate them on consolidation. Finance may identify, reconcile or dispute a payment. The payment executor cannot mark its own exception resolved.

## 8. Connector factory and Outlook

Agents should actively look for missing capabilities. The GM records hours or dollars the connection would save, projected usage, and minimum required permissions. The connector registry answers whether another business already vetted the provider. Reuse the adapter; issue a separate credential and contract for the requesting business.

Every connector manifest declares owner, vendor, official endpoints, SDK version, allowed operations and domains, input/output schema, data classification, authentication method, secret references, scopes, price and rate limits, retry behavior, required approvals, audit fields, expiry, revocation and recovery steps. Lifecycle is proposed → compared → funded → sandbox-tested → scoped → live → reviewed or revoked. The platform team can autonomously activate a connector matching approved patterns and budget after its independent tests pass. A new class of sensitive access, a change to policy, or a provider-only manual step creates a specific escalation. Connector authors cannot grant themselves production scopes.

**Microsoft 365 connector.** Use the company's verified tenant ID and domain, an Entra app registration for each security boundary, and separate Exchange Online provisioning from everyday Graph operations. Existing mailboxes can be enrolled independently. A single Outlook login shared by agents would collapse these boundaries.

| Capability | Implementation | Enforcement and verification |
|---|---|---|
| Bootstrap company mail | Owner or delegated tenant admin verifies domain, establishes billing and licenses, grants initial admin consent and registers service identities. Configure SPF, DKIM and DMARC according to domain setup. | Record tenant ID, permitted domains, recovery admins and evidence in the owner inventory. Keep owner and recovery mailboxes outside agent scope. |
| Create a business inbox | Dedicated Exchange provisioner creates a shared mailbox such as support@venture.example or billing@venture.example, or an alias if routing and permissions are identical. | Keep shared-mailbox direct sign-in blocked. Use separate mailboxes where access differs. Apply naming, license and quota policy. Wait for provisioning, then run delivery and isolation tests. |
| Create an actual Microsoft 365 user account when needed | A separate directory provisioner calls Graph to create the user, sets usage location and assigns an available Exchange-enabled license. Poll for mailbox readiness. | Isolate directory and license permissions, restrict callable operations, budget recurring seats and prevent role grants. Use real user identities only where permitted. |
| Read and write current mail | Per-business app reads approved folders/messages, creates drafts, replies, files mail, handles attachments and sends approved messages through Graph. | Use appropriate Exchange application roles such as Mail.Read, Mail.ReadWrite and Mail.Send with scoped assignments. Mail.ReadWrite alone does not send. Grant only needed operations. |
| Calendar | Read availability and permitted events. Create, reschedule or cancel events via Graph. | Use a scoped calendar role for enrolled business mailboxes and apply recipient policy to invitations. |
| Receive changes | Subscribe to supported message and calendar changes, verify webhook authenticity using the subscription secret and applicable validation, renew before expiry and consume lifecycle events. | De-duplicate events and recover missed items with supported delta queries or bounded resync. Persist cursors by mailbox, folder or calendar window. Verify coverage before enabling push. |
| Enroll and remove access | Map connector identity to a tagged Exchange management scope or administrative boundary that matches the business. | Check effective permissions and run a live allowed-mailbox and denied-neighbor test. Entra's organization-wide grants combine with Exchange RBAC grants. Remove overlapping tenant-wide mail grants. Retest after propagation. |

For vendor signup, create a case tied to an authorized provider and a dedicated business onboarding address. Correlate the expected verification email to that case, verify sender and destination against the provider workflow, and consume one-time material only inside the session broker. Give workers a success/failure result. Separate routine signup mail from account-recovery, legal and treasury inboxes. Route personal attestations, provider-required MFA, contractual signatures outside delegated authority, and identity checks to the designated person with a resumable handback. A shared inbox does not authorize access to an owner's one-time code.

**Other initial adapters:** the model providers, bank read feed, capped purchasing rail, merchant processor, accounting, object storage and policy/audit logging. Add Shopify when an approved venture needs a storefront, and SMS when customer needs justify it. For each integration, record the exact manual bootstrap steps and expected future owner interventions.

## 9. Legal and compliance operations

Any worker, GM, director or the CEO can open a case directly with these four specialists. Policy automatically opens one on a triggering event. A case records activity, legal entity, product, jurisdictions, data categories, counterparties, evidence, primary authorities, effective dates, uncertainty, affected action and next review.

| Specialist | Typical triggers | Output |
|---|---|---|
| U.S. law agent | U.S. launch, terms or refund policy change, advertising claim, regulated offering, IP or privacy issue | Applicable federal/state questions, sourced analysis, approved-playbook match or counsel referral |
| U.S. exports agent | Cross-border software/data delivery, new destination/end user/end use, restricted-party match, classification uncertainty | Classification and end-use review, screening evidence, authorization status and scoped hold if unresolved |
| International law agent | Selling into a new country, local consumer rights, cross-border personal data, local tax or contract questions | Country-specific conditions, permitted activities, local adviser referral and expiry |
| Compliance agent | New campaign or connector, changed vendor terms, missing consent, overdue filing, failed control | Obligation register, block/allow-with-conditions decision, evidence collection and follow-up test |

Treat U.S. export controls and Treasury sanctions as distinct checks. A negative name search alone cannot resolve product classification, end use, ownership or license requirements. Compliance maps each applicable requirement to a preventive gate or evidence-producing task. Finance owns tax calculations and calendars with professional support where needed. Run periodic monitoring for changes to law, sanctions data, provider terms and product scope.

Keep legal research distinct from an authorized signature, a license determination requiring professional judgment, representation or a filing that needs an attestation. Assign such cases to qualified counsel, the authorized signer or the relevant provider. Pre-authorize ordinary operations within reviewed playbooks. The owner gets a specific case only when a substantive decision or personal action is required. A managerial budget approval cannot release a legal hold.

## 10. Management tracking, model cost and the live office

Deliver the task system, finance view and event timeline during platform bootstrap. Give the owner and agents the same metric definitions. Publish read-only APIs so the CEO and GMs can query exactly what the dashboard shows. Pin the denominator, time window, inclusion rules, source and freshness for every metric.

| View | Metrics and decisions |
|---|---|
| Portfolio | Settled cash, protected cash, spendable headroom, commitments, net operating cash flow, consolidated operating profit, runway under base/downside forecasts, capital by stage |
| Business GM | Net revenue after refunds/discounts, contribution after attributable delivery, payment, support, acquisition and AI costs, operating profit after overhead, refund rate, cohort retention, payback and remaining tranche |
| Research | Cash and time per validated or rejected hypothesis, forecast vs. outcome, independent paid customers, tests abandoned at their loss cap, probability calibration across a sufficient sample |
| Worker and model | Accepted outcomes per dollar, audited quality and rework, time to accepted result, timeout/error rate, handoffs per resolved case and necessity of escalation on sampled cases |
| Finance and compliance | Unmatched money by amount and age, missing receipts, overdue close tasks, outstanding holds, upcoming renewals, owner actions and review deadlines |
| Platform | Inference, search, browser, SaaS, cloud and storage cost by task/business; reserved vs. billed spend; policy denials, retries and anomalous spend velocity |

A contribution measure used by the GM includes acquisition and variable model/tool costs. Define it explicitly in the data dictionary and use the same definition for cohorts. Compare operating cash flow against actual bank movements after excluding financing and transfers. Show shared overhead and runway at portfolio level even if no venture has yet generated revenue. Give dashboard authors read-only ledger access and independent reviewers control of metric definitions.

Run near-real-time budget and legal gates, a daily GM exception review, weekly capital allocation, and monthly accounting close and memory review. Wake the CEO between reviews for a material event. Each role also has a service metric it can influence. Support is measured on verified resolution and repeat contacts, engineering on accepted releases and regressions, procurement on realized total cost and vendor reliability, and directors on incremental return and speed of intervention. Pair each productivity metric with a quality measure and audit a random sample. Preserve the ability to escalate a legitimate problem without penalizing the worker for doing so.

Price inference from actual input, output, cache, tools and provider bills. Reserve maximum call cost at dispatch, reconcile at completion, and apply per-task, daily, business and portfolio caps. Use the least expensive model **that passes that task's evaluation** on representative, held-out inputs and meets its latency and data-handling requirements. Use deterministic software for calculations, reconciliations, schema checks and simple routing. Permit one higher-tier retry when it fits the budget and changes the expected outcome. Track whether the retry improved acceptance enough to cover its cost.

Illustration using published standard short-context rates. One call using 10,000 uncached input tokens and 2,000 billed output tokens is approximately $0.16 on [model] or [model], $0.08 on [model] and $0.04 on [model]. These numbers exclude tools, cache effects, extra calls and higher billable output. One worker doing 40 such [model] calls costs $1.60 in inference. Four at [model] cost $0.64. Compare the total cost of reaching the same accepted result. Refresh model availability and pricing in the registry at deployment and on vendor changes.

### Subscription capacity and API spend

Maintain a separate entitlement record for each of the three supplied plans. Store the actual tier, owner-authorized provider organization, models and products covered, claim status, verified balance or quota, expiration/reset, payer, last sync and whether paid fallback is enabled. Assign service identities to tasks, with provider keys held by the gateway. Holders complete any required account linking through their own provider sign-in. Roles share a task queue and operate within the organization and use cases for which the plan was granted.

| Owner-supplied resource | Suggested work | What the scheduler can count |
|---|---|---|
| 1 top-tier ChatGPT plan | CEO allocation decisions, independent portfolio reviews and hard engineering | Eligible signed-in Work/Codex usage where supported. Use the linked organization's verified grant for covered OpenAI API calls, including the Responses API. The Pro 500 full-period grant is $500. OpenAI's benefit excludes Codex usage via API keys. |
| Claude Max plan 1 | Director, GM and specialist research | The authorized account's included usage in supported clients or the Claude Agent SDK, plus the linked Console organization's verified API credit for eligible API-key tasks. Max lists $100 per billing cycle. |
| Claude Max plan 2 | Operations, coding, QA and independent review | Track a second eligible plan and its separately linked Console organization. Each Claude Console organization can receive a grant from only one plan. Enforce its own caps, assignments and expiry. |

The nominal full-period API grants total **$700** with one Pro 500 and two plans actually named Claude Max. If both Claude subscriptions are the higher **Ultra** tier, the corresponding total is **$900**. The gateway uses only amounts actually posted, after verification. The providers describe a seven-day eligibility wait for new qualifying plans, and OpenAI prorates its first grant. Monthly grants expire. The two Claude grants require separate eligible organization links and cannot be treated as one spendable provider balance. Keep personal credentials outside runtime jobs. Use approved scoped service credentials for API-based production.

Reserve estimated worst-case usage against the specific funded provider route before dispatch. Prefer included capacity or an applicable verified grant. Observe model-specific quotas and reset times. When a route is exhausted, queue the work or use another authorized, eligible route for that task. Leave paid API fallback, extra usage and auto-recharge off at launch. The default cash overage is **$0**. An owner-approved paid allowance is a cap inside the tools budget. Any paid call must pass both the cash gate and the model gate.

Report three numbers separately: cash paid by the business, subscription/credit usage by provider, and economic profit after the allocated cost of the supplied subscriptions. Use actual invoices and the share dedicated to this operation, with an additional full-cost view for dedicated subscriptions. Avoid double-charging an included model call as both an API expense and allocated subscription expense. Meter provider list-price consumption for routing and forecasting.

**Live office.** Use a 2D office map with a room per business and shared rooms for research, executive review, legal and finance. Each active agent has an avatar labeled with its current role and task; waiting, held, idle and off-line states remain distinct. Animate a handoff only when the event log records it. Selecting a desk shows the decision requested, evidence links, current spend, remaining authority, dependency and next deadline. For long-running jobs, show last heartbeat and its age. Support a chronological table and keyboard navigation as equivalent views. At launch, use a React dashboard and a lightweight room map; add richer game rendering later without changing the event contract.

Emit events such as task.claimed, specialist.consulted, approval.requested, budget.reserved, connector.activated, action.settled, hold.placed, venture.closed and lesson.published. Project the same append-only stream into the live map, searchable timeline and replay. On reconnect, fetch from the last cursor and show a stale indicator until caught up. Show working summaries, actions and evidence. The visualization needs no private model reasoning or credentials. Owner actions include drill-down, pause/resume with reason, revoke a connector, open the vault, change a budget by signed policy and clear a human-only exception. Controls go through the same policy service and are audited.

## 11. Build sequence and acceptance tests

| Milestone | Deliverable | Exit test |
|---|---|---|
| 0. Prepare the builder environment | TheOffice checkout, root builder instructions, official pstack installation and model configuration | A fresh builder session passes the read-only $160 poteto-mode check in section 6 and records the installed version. |
| 1. Bootstrap the control plane | Charter, identities, secret broker, model gateway, task bus, event log, spend reservations, dashboard and owner stop | Two authorized purchases racing for the last $15 of an allocated category cannot both commit $10. Run the four bank-balance scenarios in section 7. Replay a pending-to-settled debit and verify free cash changes only once. A manager cannot raise its own cap. Killing a job releases or reconciles outstanding reservations. |
| 2. Build the back office | Outlook provisioning and runtime, receipt ingestion, accounting sandbox, bank feed, purchasing broker and recovery directory | Business A cannot read Business B's inbox. An owner can log into a sample vendor, revoke the agent and recover independently. A duplicated invoice and webhook post once. |
| 3. Rehearse an entire venture | Research memo, competing recommendation, pilot, signup, charge, refund, close, memory review and office replay using test systems | A simulated sale, fee, payout and refund reconcile end to end. Exhausting model credits queues paid API work with zero bank spend at the default overage setting. A timed-out purchase does not duplicate. Revoked or expired guidance disappears from current retrieval. |
| 4. First live pilot | Owner funds the entity, activates needed providers and launches one low-fixed-cost offer with a capped tranche | An unrelated customer pays, receives the promised service and appears in reconciled books. GM can report all-in contribution and explain the cash difference. |
| 5. Prove oversight and replication | Run a turnaround and wind-down drill, restore backups, launch a second isolated venture and evaluate shared learning | Closure preserves refunds and records. The second GM retrieves the approved lesson and cannot access the first venture's raw customer data. Owner stop also halts externally scheduled work or reports residual exposure. |
| 6. Scale selectively | Add connector types, more directors or stronger models where observed bottlenecks justify them | Compare incremental contribution and service quality against the prior process. Revoke expansions that fail their agreed economics. |

**Owner bootstrap decisions.** Confirm the legal entity, $500 opening deposit, subscription payer and budget period, reserve floor, permitted business categories and jurisdictions, the bank/merchant account and Microsoft tenant, the scope of CEO signing/spending authority, and who may resolve owner-only or professional exceptions. Store each as a configurable setting with a review date. The opening cash and subscription counts are the owner’s inputs. The reserve, allocations, approval limits and performance thresholds are editable launch defaults. The architecture assumes a U.S.-based operator, an isolated Azure/Entra deployment and one pilot at launch. Each business can later have its own legal entity, provider accounts and geography.

**First production milestone:** one independently verified paid order, delivered and reconciled, with its full acquisition, fulfillment and agent costs visible. Fund a second business after the first runtime demonstrates both a successful sale and a clean controlled shutdown in rehearsal.

## Implementation references

Provider behavior and pricing were checked on 29 November 2026. Revalidate against the live tenant, account entitlements, vendor terms and selected jurisdiction during implementation.

- Model availability, task profiles and published rates. [OpenAI [model]](https://developers.openai.com/api/docs/models/[model]) · [OpenAI model selection](https://developers.openai.com/api/docs/guides/model-selection) · [Anthropic model comparison](https://platform.claude.com/docs/en/models/[model]-5-2/overview)
- Subscription benefits and account linking. [OpenAI Pro tiers](https://help.openai.com/en/articles/9793128-about-chatgpt-pro-tiers) · [OpenAI API grant and eligible usage](https://help.openai.com/en/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions) · [Claude monthly API grants and organization limits](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans) · [Claude Agent SDK billing routes](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
- Durable activities and retries. [Temporal activity definition](https://docs.temporal.io/activity-definition)
- Vault authorization and owner recovery. [Azure Key Vault RBAC](https://learn.microsoft.com/en-us/azure/key-vault/general/rbac-guide) · [Entra emergency access](https://learn.microsoft.com/en-us/entra/identity/role-based-access-control/security-emergency-access)
- Mailbox and directory provisioning. [Exchange shared mailboxes](https://learn.microsoft.com/en-us/exchange/collaboration-exo/shared-mailboxes) · [Exchange user mailboxes](https://learn.microsoft.com/en-us/exchange/recipients-in-exchange-online/create-user-mailboxes) · [Graph user creation](https://learn.microsoft.com/en-us/graph/api/user-post-users?view=graph-rest-1.0) · [Graph license assignment](https://learn.microsoft.com/en-us/graph/api/user-assignlicense?view=graph-rest-1.0) · [App-only Exchange administration](https://learn.microsoft.com/en-us/powershell/exchange/app-only-auth-powershell-v2)
- Runtime mail, calendar and notification scopes. [Exchange application RBAC](https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac) · [Outlook change notifications](https://learn.microsoft.com/en-us/graph/outlook-change-notifications-overview) · [Lifecycle recovery](https://learn.microsoft.com/en-us/graph/change-notifications-lifecycle-events)
- Banking and monetary controls. [Mercury agent cards](https://support.mercury.com/hc/en-us/articles/51299754284948-Agent-cards-Giving-AI-agents-a-card-of-their-own) · [Mercury send-money paths](https://docs.mercury.com/docs/send-money) · [Plaid Auth](https://plaid.com/docs/auth/)
- Commerce and accounting. [Shopify access scopes](https://shopify.dev/docs/api/usage/access-scopes) · [Store ownership and roles](https://help.shopify.com/en/manual/your-account/users/roles/roles-managed-by-shopify) · [QuickBooks Online accounting API](https://developer.intuit.com/app/developer/qbo/docs/) · [QuickBooks attachments](https://static.developer.intuit.com/output_html/qbo/docs/workflows/attach-images-and-notes.html)
- Legal and communications research starting points. [BIS end-use and end-user controls](https://www.bis.gov/licensing/guidance-on-end-user-and-end-use-controls-and-us-person-controls) · [OFAC Sanctions List Service](https://ofac.treasury.gov/sanctions-list-service) · [FTC commercial email guide](https://www.ftc.gov/business-guidance/resources/can-spam-act-compliance-guide-business) · [Twilio messaging policy](https://www.twilio.com/en-us/legal/messaging-policy) · [Twilio A2P 10DLC](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc)
