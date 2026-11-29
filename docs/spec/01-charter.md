# Charter and launch scope

## Objective

Generate sustained cash after operating costs, while keeping the reserve and every customer obligation covered.

The CEO may leave capital idle. Starting a venture, growing revenue and keeping agents busy earn no credit on their own.

## Owner inputs

| Input | Launch value |
|---|---|
| Opening cash | $500, cleared, in the entity's operating account |
| Builder seats | one top-tier ChatGPT plan and two Claude Max plans, owner-paid |
| Identity and mail | the owner's Entra and Microsoft 365 tenant |
| Hosting | the owner's existing Azure subscription, where available |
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

- create a provider account, pass KYC or enroll MFA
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

The owner records each decision at bootstrap as a setting with a review date. Other documents cite these ids.

| Id | Decision | Default if the owner accepts it |
|---|---|---|
| O-1 | The legal entity, and the legal form of the $500 deposit: equity contribution or loan | a single-member LLC, equity contribution |
| O-2 | The bank, the card issuer, and the card's issuer-side monthly limit | a business checking account with capped virtual cards, limit $100 a month |
| O-3 | The merchant processor | a processor with hosted checkout, refunds to the original charge, and billing pause |
| O-4 | The domain and tenant, and where the owner and recovery mailboxes live | owner and recovery mailboxes outside the tenant that agents' apps can reach |
| O-5 | Permitted categories and customer jurisdictions | the launch constraints above |
| O-6 | Who resolves professional exceptions: counsel, an accountant | named before the first live pilot |
| O-7 | Whether the owner's plan credits may fund the entity's runtime inference | no plan credits until the owner decides. See [agents and models](06-agents-and-models.md). |
| O-8 | Who pays for build-phase hosting | owner-paid, outside treasury, recorded as allocated cost |
| O-9 | The treasury policy: reserve, weights, approval limits, velocity cap, holdbacks, review cadence, and the paid inference overage cap | `spec/treasury/policy.launch.json`, with paid overage at $0 |
| O-10 | The first offer's refund policy | a 14-day full refund |
| O-11 | The postal address that commercial email must carry | a virtual mailbox, owner-paid until revenue covers it |
| O-12 | Whether a second human may approve outbound transfers | none at launch, so no agent-initiated transfers |
| O-13 | The weekly owner batch slot, and the channel for watchdog and dead-man's switch alerts | Friday morning, and email to an owner address outside the agents' tenant |
| O-14 | Staffing limits: workers per venture, the highest tier a GM may hire, and the split of each route's credit among roles | the `staffing` and `inference_split_bps` sections of `spec/policy/operating.launch.json`: 5 workers, the strong tier, and the split in [agents and models](06-agents-and-models.md#inference-budget) |
| O-15 | Whether brain text may go to a hosted embedding service | no. An open-weight model runs inside the `brain` worker. See [the brain](09-memory.md#search). |
| O-16 | The operating loop's defaults: cycle times, work-in-progress limits, the one-hour owner-time cap per idea, the automation ladder thresholds and alert timings | the `loop`, `challenge` and `auto_approve_action_kinds` sections of `spec/policy/operating.launch.json`, described in the [operating loop](14-operating-loop.md) |
