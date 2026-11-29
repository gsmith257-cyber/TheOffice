# Review of the source plan

The source plan is [`docs/source/chatgpt-architecture-2026-11-29.md`](../../source/chatgpt-architecture-2026-11-29.md). Three adversarial reviewers attacked it on 29 November 2026, each starting from one lens: money, security and delivery. A finding survived only when its repro ran and showed the failure. The parent session then reran every suite. The rerun logs are in [`evidence/`](evidence/).

## What the source plan got right

The spec keeps most of the source plan's structure: the objective, the role ladder, the escalation fields, the research stages, the intervention states, the memory scopes and claims, the reservation-before-purchase path, the connector manifest, the Microsoft 365 boundary design, the metric views and the live office. Every static number in its section 7 tables, its purchasing example, its first-run check and its section 3 arithmetic reproduces. That is control M0 in the money log. Its inference cost illustration also matches the published prices on the review date. That is control M11.

The defects appear once money moves, once an attacker supplies a field, or once the plan is sequenced.

## Verdicts

- **VERIFIED**: the rerun shows the failure against the plan's own text or a prototype of its rule.

A rerun shows that a result reproduces. It does not show that the reviewer's prototype models the plan correctly. The parent session read one prototype in full, `approval_binding.py`, and checked the reviewers' claims about pstack and the treasury tables against its own reading. It did not audit the other scripts line by line.
- **PLAUSIBLE**: the failure is shown, but part of the evidence came from search summaries, because the review session's network blocked the primary page.

## Money

| Id | Finding | Verdict | Where the spec fixes it |
|---|---|---|---|
| M1 | A reserve recomputed as 20% of the balance moves free cash twice per debit. Spending then mints new authority, and only the $100 floor protects anything. | VERIFIED | Stored reserve, lowered only by the treasury review. [Treasury](../05-treasury.md#treasury-review). Vector "settling above the floor..." |
| M2 | "15% of F" has readings that disagree, and the literal one lets tools spend all free cash. | VERIFIED | Envelopes are stored state, and they always sum to F. [Treasury](../05-treasury.md#envelopes) |
| M3 | Shrinking and re-granting authority is undefined and path-dependent. A card hold that appears and drops moves authority between categories. | VERIFIED | Cuts are recorded and restored first. Vector "a card hold that appears and drops..." |
| M4 | Approval limits as a share of live F collapse as the budget is used. Five of seven in-budget commitments went to the owner. | VERIFIED | Limits come from the limit basis at the last review. A tranche is an allocation, not a purchase. [Treasury](../05-treasury.md#approval-limits) |
| M5 | "Recheck authority before execution" contradicts the rules on policy changes and signed commitments. | VERIFIED | The recheck tests freshness and cash coverage, not the approval again. [Treasury](../05-treasury.md#recheck-before-execution) |
| M6 | A refundable receipt is either spendable or owed, and the cheap reading breaches the reserve. | VERIFIED | Holdbacks per receipt. [Treasury](../05-treasury.md#receipts-and-holdbacks) |
| M7 | The section 3 pilot does not fit the section 7 envelopes. $280 buys four sales at a $60 acquisition cost. | VERIFIED | The experiment registration gate. The example is corrected in [research](../10-research-and-ventures.md). |
| M8 | The launch policy fails the plan's own validation rule: a null cap and no entity scope. | VERIFIED | `spec/treasury/policy.launch.json` has an entity and a non-null velocity cap. |
| M9 | The stack is a monthly bill, and the $60 tools envelope is granted once. | VERIFIED for the structure: a monthly bill against a one-time grant. The dollar figures are search-derived and unverified. | The recurring cost rule, owner decision O-8, and the smaller stack in [ADR 0001](../adr/0001-postgres-modular-monolith.md) |
| M10 | Consumer plan capacity for unattended runtime agents is not supported by the provider's published terms. No OpenAI claim could be checked. | VERIFIED for Claude, from fetched pages. NOT VERIFIED for OpenAI. | Subscriptions are builder seats. Runtime uses API keys funded by posted credits, and owner decision O-7 covers the entity question. [Agents and models](../06-agents-and-models.md) |

## Security

| Id | Finding | Verdict | Where the spec fixes it |
|---|---|---|---|
| SEC-1 | The approval does not bind the payee, so a vendor bank-detail swap pays an attacker under a valid approval. | VERIFIED | The digest covers the resolved destination, resolved from registries no agent can write. Payment detail changes are owner-only with a 72-hour wait. No bank transfers at launch. [Authority](../04-authority.md#approval-binds-the-whole-action) |
| SEC-2 | The refund destination is unbound, and refunds stay allowed during a hold. | VERIFIED | Refunds go only to the original charge. PR-10 tests it. |
| SEC-3 | Mail recipients are unbound, so someone posing as a customer receives that customer's data. | VERIFIED | The data-flow table and the verified contact change. [Authority](../04-authority.md#data-flow-table) |
| SEC-4 | Zero-dollar actions, including connector scope grants, skip the authority ladder. | VERIFIED | Permission kinds. [Authority](../04-authority.md#permission-kinds) |
| SEC-5 | Splitting a purchase avoids escalation. | VERIFIED | Related-spend aggregation and the velocity cap. Two vectors. |
| SEC-6 | The vendor onboarding mailbox is the provider's password-reset channel, so the agent controls owner recovery. | VERIFIED | The owner creates every provider account with an owner-held login. [Security](../07-security.md#provider-accounts-belong-to-the-owner) |
| SEC-7 | The Exchange provisioner can tag owner or recovery mailboxes into a business's scope, and the isolation test still passes. | VERIFIED on 29 November 2026: Microsoft's application RBAC page says exclusive management scopes don't restrict app access | No automated provisioner. Owner and recovery mailboxes live outside the tenant agents' apps reach, with no exclusive-scope fallback. The isolation test covers them. |
| SEC-8 | After the owner stop, charges continue and credentials stay live. | VERIFIED, by simulation against the cited docs | The stop runbook and an exit test of zero provider calls after the stop. [Security](../07-security.md#the-owner-stop) |
| SEC-9 | The bank's request-to-send approval path needs a second human the plan does not have. | VERIFIED, and Mercury's API reference also lets a write-scoped token create cards, raise limits and unfreeze them | No agent-initiated transfers, owner decision O-12. Every agent-reachable bank token is read-only, so the card limit stays a real backstop. |
| SEC-10 | SMS registration costs more than the $15 SMS ceiling. | PLAUSIBLE | SMS is deferred. [Connectors](../08-connectors.md#sms-is-deferred) |
| SEC-11 | Customer-facing legal duties are missing: AI disclosure, automatic renewal, commercial email, reviews, privacy. | VERIFIED for the absence. The citations are search-derived. | The launch gate. Counsel confirms the sources in PR-14. [Legal and compliance](../11-legal-compliance.md#launch-gate) |
| SEC-12 | Browser automation of provider sites conflicts with at least one provider's terms. | PLAUSIBLE | The manifest field `automated_access`. [Connectors](../08-connectors.md#manifest) |

## Delivery

| Id | Finding | Verdict | Where the spec fixes it |
|---|---|---|---|
| D1 | Milestone 0's exit test cannot pass, because no milestone puts the architecture document in the repository. | VERIFIED, from saved headless runs | The spec is committed, and the first-run check reads `docs/spec/05-treasury.md`. [`AGENTS.md`](../../../AGENTS.md) |
| D2 | An `AGENTS.md` instruction cannot start `poteto-mode`, because the skill disables model invocation. | VERIFIED | Every task starts with `/pstack:poteto-mode`. [`AGENTS.md`](../../../AGENTS.md) |
| D3 | pstack has no task budget, and one `poteto-mode` step needs a plugin the Claude Code marketplace lacks. | VERIFIED | The budget is defined as a reasoning level plus a cap the caller enforces. The skip line and `/simplify` replace the missing step. |
| D4 | Spending capacity is $0 for every milestone before milestone 4, and milestone 1 tests need a bank feed delivered in milestone 2. | VERIFIED | Build-phase costs are owner-paid (O-8). The fixture feed lands in PR-06. [Build plan](../13-build-plan.md) |
| D5 | A control plane that does nothing passes 7 of 10 exit tests in milestones 1 to 3. | VERIFIED | Every exit test asserts a positive result. [Build plan](../13-build-plan.md) |
| D6 | Exit tests depend on components no milestone delivers: the claim store and the compliance system. | VERIFIED | PR-13 and PR-14 land before the rehearsal. |
| D7 | Escalation routes approvals back to the requester, and has dead ends above the CEO and in "deferred". | VERIFIED | The approver is never the requester, the owner sits above the CEO, and an expired owner exception fails its task. [Authority](../04-authority.md) |
| D8 | Nothing in the venture lifecycle enters or returns to Operating, and one deterioration case has no rule. | VERIFIED | The full transition table. [Domain model](../03-domain-model.md#venture-lifecycle) |
| D9 | Claim and connector lifecycles have states with no exit, and milestone 3 tests an undefined state. | VERIFIED | Full tables with a retrieval rule per claim state. [Domain model](../03-domain-model.md#memory-claim-lifecycle) |
| D10 | "Five independent sales" cannot be bought with the envelopes, and it measures spend, not viability. | VERIFIED | The registration gate on error rates, and `spec/research/power.ts`. |
| D11 | The two-period watch trigger misfires at small volume, and the capital request gate passes a losing venture about one time in five within six months. | VERIFIED | Sufficiently sampled windows, and the 60-day, 30-order gate. [Research](../10-research-and-ventures.md#sufficiently-sampled-windows) |
| D12 | The plan assigns the wind-down and the hold release to two different deciders each. | VERIFIED | One named decider per act. [Authority](../04-authority.md#separation-of-duties) |

## Changes beyond the findings

These came from the architecture pass, not from a reviewer's finding.

- One Postgres database and four processes split by credential replace Temporal, OPA, QuickBooks Online and Metabase at launch. [ADR 0001](../adr/0001-postgres-modular-monolith.md) gives the exit criteria for each deferred tool.
- Holds are a separate layer over any lifecycle state, not a state of their own.
- Action requests name registry ids. `control` resolves them, so untrusted text never becomes a destination.
- Roles name model tiers, and a deploy-time registry binds tiers to models, so the spec does not age with each model release.
- An operating loop, added after the review: cycles with outputs and deadlines, a watchdog in plain code, task types with an automation ladder, inference cost levers, standing authorizations, an improvement loop that agents can feed but not apply, and a nightly rehearsal. See [operating loop](../14-operating-loop.md).
- An enforcement review on 29 November 2026 found 60 rules that depended on judgment, prose or memory. The [gate register](../15-gates.md) gives each a mechanism, a test and an owning PR. Two of them were defects in the reference model: the vectors missed 10 of 11 single-rule breaks, and standing authorizations skipped the velocity cap. Both are fixed, and the vectors now have a coverage gate and 31 mutations.
- A TLA+ model of the reservation protocol. It has not been run yet. Build plan PR-01 runs it.
- The core treasury rules are executable: `spec/treasury/model.ts` and 27 golden scenarios, and each of the 31 mutations in `spec/treasury/mutations.ts` fails them. Holdback and recurring-cost amounts are not yet modeled.

## Evidence

| Folder | Holds |
|---|---|
| `evidence/money/` | the money reviewer's scripts and `rerun.log`. The provider pages it quoted are not committed. The log shows each quote. |
| `evidence/security/` | the security reviewer's scripts, its search notes, and `rerun.log`. The fetched provider docs are not committed. |
| `evidence/delivery/` | the delivery reviewer's scripts and `rerun.log`. Three probes drove a live Claude Code session. The log replays their saved results. |

The scripts expect the review session's scratch layout. They are kept as written, except that model names are replaced by `[model]`. That replacement breaks `money/scripts/m11_inference.py`, whose price lookup keys on model names, and it means the live probes need a `MODEL` variable. The logs are the outputs the parent session reran before the replacement, with the same names replaced.
