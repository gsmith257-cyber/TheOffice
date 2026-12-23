# Charter and launch scope

## Objective

Generate sustained cash after operating costs, while keeping the reserve and every customer obligation covered.

The CEO may leave capital idle. Starting a venture, growing revenue and keeping agents busy earn no credit on their own.

## Owner inputs

| Input | Launch value |
|---|---|
| Company | one legal entity. Its name goes in the setup command, not in this file. |
| Opening cash | $500, cleared, in the entity's operating account. The owner adds no more, so the company manages within it. |
| Plan accounts | the owner's Claude and ChatGPT plans. Read [ADR 0004](adr/0004-runtime-on-plan-usage.md) before you choose this. |
| Identity and mail | the owner's Entra and Microsoft 365 tenant |
| Hosting | Azure resources the company runs and pays for from its own account |
| Owner time | one weekly batch of about 30 minutes, plus holds and stops as they happen. See the [operating loop](14-operating-loop.md#the-owners-week). |
| Legal operator | a U.S.-based owner |

## Launch constraints

These are defaults. The owner can change each one in a signed policy version.

- One legal entity and one pilot venture.
- Customers in the United States only. Checkout blocks other billing countries.
- Any business model the agents can operate themselves: software, digital products, services the agents deliver, and physical goods fulfilled by partners with APIs, such as print-on-demand, dropshipping or third-party logistics. A venture qualifies when it passes the agent-operability test in [research](10-research-and-ventures.md#the-agent-operability-test).
- Excluded categories, because each needs a license, a professional, or liability the agents cannot carry: regulated financial services, health, legal services, gambling, adult content, firearms, crypto assets, lending, employment, political content, and products for children or that collect children's data. The owner can change this list under O-5.
- No sensitive personal data: no health data, government ids, precise location or biometrics.
- Customer-facing agents say they are AI.

Agents never do these at launch:

- create a provider account, pass KYC or enroll MFA. The one exception is the virtual mailbox under O-11.
- sign a contract
- send a bank transfer
- see or store card numbers
- change a payee, a customer's contact on file, or a connector's scopes

## Non-goals for launch

Each of these waits until an observed need justifies it. [ADR 0001](adr/0001-postgres-modular-monolith.md) gives the exit criteria for the deferred tools.

- multiple legal entities, international customers, export-controlled products
- Temporal, OPA, QuickBooks Online, Metabase, a separate vector database
- automated Exchange provisioning and automated vendor signup
- SMS
- a game-engine rendering of the office. The launch office view is a lightweight room map.

## First milestone

One independently verified paid order from an unrelated customer. The order is delivered, refundable, and reconciled in the books, with its acquisition, fulfillment and agent costs visible. Fund a second venture only after the first runtime has shown a successful sale and a clean, controlled shutdown in rehearsal.

## Owner decisions

These are the answers this project launches with. If you run your own office, they are your starting point: the setup command drafts a record from this table, and you edit and sign it. Each decision has a review date. Other documents cite these ids.

| Id | Decision | Status | Answer, or the default if still open |
|---|---|---|---|
| O-1 | The legal entity, and the legal form of the $500 deposit | decided | A single-member LLC. Registration and the EIN are owner acts. The deposit is an equity contribution, decided 30 November 2026. |
| O-2 | The bank, the card issuer, and the card's monthly limit | decided | Mercury: a business checking account with capped virtual cards, limited to $100 a month, decided 30 November 2026. |
| O-3 | The merchant processor | decided | Stripe, decided 30 November 2026. A venture whose bill of materials chooses Shopify as its storefront uses Shopify's own checkout and payments instead, once Shopify's connector passes the same processor checks. See [venture infrastructure](18-venture-infrastructure.md#the-standard-stack). |
| O-4 | The domain and tenant, and where the owner and recovery mailboxes live | decided | The owner sets up Outlook in Microsoft 365, and a private recovery email linked to the admin account, outside the tenant that agents' apps can reach. The domain is chosen at business setup. |
| O-5 | Permitted categories and customer jurisdictions | decided | any business model that passes the agent-operability test, minus the excluded categories. Customers are in the United States only, decided 30 November 2026. The owner may widen this later by signing a policy change. A change reopens the export and international cases, and their playbooks must exist before any non-U.S. sale. |
| O-6 | Who resolves professional exceptions: counsel, an accountant | decided in part | Decided 30 November 2026: a licensed attorney and an accountant review the company's work, and nothing goes live without them. Counsel confirms each legal template once: the terms of service, privacy policy, refund policy, automatic-renewal terms, email footer, AI disclosure, shipping and service terms, and the launch-gate citations. The accountant confirms the chart of accounts, sales tax set-up, tax filings and the 7-year accounting retention. Open: who they are, and how they are engaged and paid. Both must be named before the first live pilot, and before any physical-goods venture incubates. |
| O-7 | How runtime inference is paid | decided | through Claude Code and Codex, on plan logins, API keys or both, switching accounts as each nears its weekly limit. An API key spends at most the monthly cap of O-9. [ADR 0004](adr/0004-runtime-on-plan-usage.md) quotes the providers' terms. |
| O-8 | Who pays for hosting | decided | the company, from its own account. It runs its own hosting through change plans the review board approves. See [objectives and delivery](16-objectives-and-delivery.md#infrastructure-changes). |
| O-9 | The treasury policy: reserve, weights, approval limits, velocity cap, holdbacks, review cadence, and the paid inference overage cap | decided | `spec/treasury/policy.launch.json` as written, with paid overage at $0, decided 30 November 2026. |
| O-10 | The first offer's refund policy | decided | a 14-day full refund, decided 30 November 2026. |
| O-11 | The postal address that commercial email must carry | decided | Agents may choose and buy a virtual mailbox from a commercial mail receiving agency. The owner completes the provider's identity steps, such as USPS Form 1583. |
| O-12 | Who holds the bank token, and outbound transfers | decided | The CEO and the Controller hold the bank token under dual control. Outbound transfers stay blocked at launch. See [treasury](05-treasury.md#payment-rails). The automatic [bank feed](05-treasury.md#bank-feed) reads the account with a separate Read Only token, which the owner creates. |
| O-13 | The weekly owner batch slot, and the channel for watchdog and dead-man's switch alerts | decided | Friday morning, and email to the owner's private address, decided 30 November 2026. |
| O-14 | Staffing limits and the split of each route's usage among roles | decided | the `staffing` and `inference_split_bps` sections of `spec/policy/operating.launch.json` as written, decided 30 November 2026. |
| O-15 | Whether brain text may go to a hosted embedding service | decided | no, decided 30 November 2026. An open-weight model runs inside the `brain` worker. See [the brain](09-memory.md#search). |
| O-16 | The operating loop's defaults | decided | the `loop`, `plan_usage`, `tickets`, `review_board`, `challenge`, `accountability`, `experiments`, `research_team`, `provisioning`, `library`, `audit` and `auto_approve_action_kinds` sections of `spec/policy/operating.launch.json` as written, decided 30 November 2026. |
| O-17 | Email services | decided | SendGrid for outbound email, and Outlook shared mailboxes for inbound and support mail. The owner creates both accounts. |
| O-18 | The source host for venture repositories | decided | a self-managed GitLab Community Edition on the company's Azure network, reachable only inside it, decided by the owner on 29 November 2026. Other tools may be self-hosted the same way. Agents get tokens scoped to one project. This control-plane repository stays on GitHub for builders. See [the internal GitLab](18-venture-infrastructure.md#the-internal-gitlab). |
| O-19 | How long agent transcripts are kept | decided | 30 days, `audit.transcript_retention_days`, longer only under a legal hold. See [audit](17-audit-and-transcripts.md#agent-transcripts). |
| O-20 | How long the audit trail is kept | decided | accounting records for 7 years, `audit.accounting_retention_days`, and the general audit trail for 1 year, `audit.general_retention_days`, decided 30 November 2026. Locking a retention policy cannot be undone, though it can be lengthened. See [two chains, two retentions](17-audit-and-transcripts.md#two-chains-two-retentions). |
| O-21 | The owner's access to GitLab's web interface | decided | none at launch, decided 30 November 2026: the console shows merge requests, pipelines and issues, and break-glass access is SSH through Azure Bastion. A point-to-site VPN can be added later at extra cost. See [the internal GitLab](18-venture-infrastructure.md#the-internal-gitlab). |
| O-22 | G-18's downside and concentration limits for additional owner capital | decided | the launch defaults `downside_limit_cents` 50000 ($500) and `concentration_limit_bps` 6000 (60%) in `ventures.owner_capital` of `spec/policy/operating.launch.json`. The CEO sets them, and the owner's value overrides the CEO's, decided 12 December 2026. See [additional owner capital](10-research-and-ventures.md#additional-owner-capital). |
