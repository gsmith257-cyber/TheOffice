# TheOffice specification

TheOffice is the control plane for a portfolio of small online businesses that agents run. The owner supplies capital and a charter. Agents find, fund, operate and close ventures. The control plane decides what they may spend, see, sign and change.

Where a rule can be executed, the executable form in [`spec/`](../../spec/) wins over the prose, and CI compares the two.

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
| [13 Status](13-status.md) | what works, what nobody has proven, and what is not built |
| [14 Operating loop](14-operating-loop.md) | the daily, weekly and monthly cycles, the watchdog, task types, cost levers, the owner's week, the improvement loop, the nightly rehearsal |
| [15 Gate register](15-gates.md) | every rule that code enforces, with its mechanism and its test |
| [16 Objectives and delivery](16-objectives-and-delivery.md) | objectives, development, releases, QA tickets, infrastructure change plans, the venture board |
| [17 Audit and transcripts](17-audit-and-transcripts.md) | the hash-chained audit trail, its write-once anchors and provider reconciliation, and 30-day agent transcripts |
| [18 Venture infrastructure](18-venture-infrastructure.md) | how a venture gets its source host, runners, hosting, domain, tools, licenses and subscriptions, the owner's one sitting, and the teardown |
| [19 Company library](19-company-library.md) | reuse before you create: legal templates, brands, designs, code, infrastructure plans and vendor packets, versioned, kept when a venture closes |
| [Role skills](../../roles/README.md) | one skill per job: what each runtime role receives, produces and must never do |
| [ADR 0001](adr/0001-postgres-modular-monolith.md) | why one Postgres and four processes split by credential |
| [ADR 0002](adr/0002-markdown-brain-with-faiss.md) | why the brain is Markdown files searched with Faiss |
| [ADR 0003](adr/0003-postgres-paid-from-first-pilot.md) | why Postgres stays, and why it costs nothing before the first live pilot |
| [ADR 0004](adr/0004-runtime-on-plan-usage.md) | why agents run through Claude Code and Codex, on a plan login or an API key, and what the providers' terms say |

## Check the executable parts

```sh
node spec/treasury/vectors.ts          # 42 scenarios, 332 steps
node spec/treasury/mutations.ts         # 66 broken rules, each must fail the vectors
node spec/research/power.ts --example  # experiment error rates
node spec/research/power.ts --check    # the error rates against exact sums, up to the largest design of 10,000 sales
node spec/policy/check.ts              # the operating policy, and the credit-split table against it
node spec/loop/check.ts                # the accountability chain: who must act on unfinished work
node spec/research/simulate.ts --check # the pilot simulation against exact answers
node spec/roles/lint.ts                # every role skill against its contract
node spec/audit/check.ts               # the audit chain: tampering cases, golden hashes, retention
node spec/audit/mutations.ts           # 20 broken audit rules, each must fail the check
node spec/provisioning/check.ts        # launch and internal-tool plans: both examples pass, 31 broken plans are refused
node spec/library/check.ts             # the company library: item checks, reuse before create, update tasks
spec/treasury/tla/check.sh             # TLC model check of the reservation protocol. Needs Java. CI runs it.
```

Node 22.18 or later runs the `.ts` files directly.
