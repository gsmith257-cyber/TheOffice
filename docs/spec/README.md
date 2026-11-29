# TheOffice specification

TheOffice is the control plane for a portfolio of small online businesses that agents run. The owner supplies capital and a charter. Agents find, fund, operate and close ventures. The control plane decides what they may spend, see, sign and change.

This spec replaces the source plan in [`docs/source/`](../source/chatgpt-architecture-2026-11-29.md). The [review](review/chatgpt-plan-review.md) lists each verified defect in the source plan and where this spec fixes it.

## Read in this order

| Document | Covers |
|---|---|
| [01 Charter](01-charter.md) | the objective, owner inputs, launch constraints, non-goals, owner decisions |
| [02 Architecture](02-architecture.md) | processes, data flow, deployment, hosting cost |
| [03 Domain model](03-domain-model.md) | ids, records, every lifecycle, the event envelope |
| [04 Authority](04-authority.md) | roles, permission kinds, approvals, separation of duties, escalation |
| [05 Treasury](05-treasury.md) | money rules, normative and executable |
| [06 Agents and models](06-agents-and-models.md) | the runtime contract, model tiers, subscriptions, inference budgets |
| [07 Security](07-security.md) | trust boundaries, untrusted input, secrets, provider accounts, the owner stop |
| [08 Connectors](08-connectors.md) | the manifest, launch connectors, mail |
| [09 The brain](09-memory.md) | the Markdown brain: layout, scopes, claim files, search with Faiss, enforcement |
| [10 Research and ventures](10-research-and-ventures.md) | the pipeline, experiment registration, sampling, capital review |
| [11 Legal and compliance](11-legal-compliance.md) | cases, playbooks, the launch gate |
| [12 Metrics and office](12-metrics-and-office.md) | the data dictionary, views, the live office |
| [13 Build plan](13-build-plan.md) | pull requests in landing order, with verification for each |
| [14 Operating loop](14-operating-loop.md) | the daily, weekly and monthly cycles, the watchdog, task types, cost levers, the owner's week, the improvement loop, the nightly rehearsal |
| [ADR 0001](adr/0001-postgres-modular-monolith.md) | why one Postgres and four processes split by credential |
| [ADR 0002](adr/0002-markdown-brain-with-faiss.md) | why the brain is Markdown files searched with Faiss |
| [ADR 0003](adr/0003-postgres-paid-from-first-pilot.md) | why Postgres stays, and why it costs nothing before the first live pilot |

## Check the executable parts

```sh
node spec/treasury/vectors.ts          # 19 scenarios, 114 steps
spec/treasury/mutations.sh             # 13 broken rules, each must fail the vectors
node spec/research/power.ts --example  # experiment error rates
spec/treasury/tla/check.sh             # TLC model check. Needs Java. Not yet run.
```

Node 22.18 or later runs the `.ts` files directly.

## Status

| Part | State |
|---|---|
| Treasury rules | executable for the reserve, envelopes, ceilings, approval limits, velocity cap and recheck. The vectors pass, and each of the 13 mutations in `spec/treasury/mutations.sh` fails them. Holdback and recurring-cost amounts are prose only. The model takes those obligations as given events, and PR-05 and PR-10 add their first tests. |
| Reservation protocol | modeled in TLA+. Not yet model-checked. |
| Infrastructure prices | database and VM list prices checked on 29 November 2026, in [ADR 0003](adr/0003-postgres-paid-from-first-pilot.md). Other items are priced at PR-18. |
| OpenAI subscription claims | unverified. The review session could not reach the provider. |
| Legal citations in the launch gate | from search summaries. Counsel confirms them in build plan PR-14. |

The decision trail for this spec is [`.audit/spec-v1.tsv`](../../.audit/spec-v1.tsv).
