# Shared memory

Memory holds durable, sourced claims and the artifacts behind them. It never holds authority. A retrieved claim can inform a decision, but it cannot approve one.

## Scopes

| Scope | Holds | Published by | Retrieved by |
|---|---|---|---|
| Task scratch | the plan, short-lived notes, artifact references | the assigned role | that role and its supervisor. It expires 7 days after the task closes. |
| Role library | methods and evaluations for a role | designated reviewers | members of the role |
| Venture | the offer, customer commitments, experiments, economics, approved vendors, decisions | the GM, verified by a reviewer | roles of that business and their supervisors. Customer data has its own limits. |
| Department | research evidence, accounting procedures, compliance playbooks, specialist opinions | department reviewers | department members and authorized case participants |
| Portfolio | the portfolio thesis, comparable unit economics, allocation decisions, published lessons | the CEO, verified by the independent reviewer | the CEO, directors within their mandate, and the owner |

A lesson crosses business boundaries only as a published, redacted claim in the portfolio scope. Raw customer records, mail and case files stay in their source systems.

## Storage and enforcement

- Claims and their access rules are rows in Postgres. Artifacts are in object storage under the business prefix. Discovery uses `pgvector` in the same database.
- Row-level security filters by entity, business, scope and data class before the similarity search runs. The source read applies the same filters again. A vector match grants no access.
- Financial facts come from the ledger, not from memory. Current obligations come from the compliance case register.
- Secrets never enter memory.

## Claims

A claim stores its owner, scope, source and version, observation date, confidence, jurisdiction if relevant, verification date, review deadline, the claim it supersedes and the decisions that cite it. Its lifecycle and the retrieval rule for each state are in the [domain model](03-domain-model.md).

- Documents and inbound mail enter as untrusted evidence. Only the publishing workflow turns evidence into a verified claim, and only a reviewer who is not the author verifies it.
- On a contradiction, the claim moves to `contested`. `control` lists the decisions that cite it, assigns revalidation and notifies the affected GMs.

## Review windows

| Claim kind | Review deadline |
|---|---|
| Prices, provider capabilities, model availability | 30 days, or at once on a provider notice |
| Law, sanctions lists, provider terms | rechecked at each transaction that depends on them, whatever the calendar says |
| Other claims | 180 days |

A weekly job samples the most-retrieved claims for re-verification. A monthly job sweeps for contradictions and stale citations.

## Measuring memory

- retrieval errors on a fixed set of business questions, run weekly
- sampled citation accuracy
- how often an expired or contested claim influenced an action. The target is zero, and each case opens a review.
