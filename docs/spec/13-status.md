# Status

TheOffice is built and tested against stand-ins. It has never run a real business. This page says what works, what nobody has proven, and what is missing.

## What works in this repository

- **The rules.** The treasury, audit, provisioning, library and accountability rules are small executable models in [`spec/`](../../spec/). Each has its own check. The treasury and audit models also have planted defects that the check must catch.
- **The processes.** `control`, the executor, the runner, the console, the brain and the audit job run on Postgres. Their tests use a real Postgres and a fake of each provider.
- **The nightly rehearsal.** It runs a synthetic company through about 30 virtual days: research, launch, sales, support, a release, wind-down and close, with six failure drills. Its providers are fakes and its agents are scripts. [The runbook](../runbooks/rehearsal.md) says how to run one.
- **The gates.** Every rule that code enforces is in the [gate register](15-gates.md), with its test.

## What nobody has proven

These need real accounts, so they are the operator's to prove. [The first live pilot runbook](../runbooks/first-pilot.md) takes them in order.

| Part | Where it stands |
|---|---|
| Azure | The deploy workflow and every template in `infra/` have run only against a fake `az` and in lint. |
| Stripe, SendGrid, Microsoft 365, Mercury, GitLab | Each connector was written from the provider's documentation and tested against a fake. None has made a real call. |
| Agent sessions | No role has been replayed on a real model account. Production refuses to start a task type until its replay has passed and is committed, so today it would refuse all 49. |
| Legal sources | [`playbooks/sources.json`](../../playbooks/sources.json) quotes each rule and says where it came from. No lawyer has confirmed any of them. |
| Prices | Infrastructure prices were read on 29 November 2026. Read them again before you buy. |
| The loop's numbers | Cycle deadlines, work-in-progress limits, ladder thresholds, alert timings and the 8,000-token briefing cap are starting values. Only a real month will show whether they are right. |

## What is not built

- Agents on an API key. The runner signs in only with a plan, and [your provider's terms](adr/0004-runtime-on-plan-usage.md#read-your-providers-terms-first) may not allow that for automated work. This is the most useful thing to add.
- The credit split between research, ventures and overhead is checked but not enforced per call ([G-30](15-gates.md#the-operating-loop-and-agents)).
- A task type's move to L3 trusts its caller about the replay of the last 50 runs ([G-35](15-gates.md#the-operating-loop-and-agents)).
- The conformance suite for the production database ([G-52](15-gates.md#compliance)).
- A launch path for physical goods and for offers that renew.
- A connector that buys something or runs advertising. The owner makes each approved purchase by hand.
- Creation of a library project in GitLab, and removal of a venture's old images.

These are good places to [contribute](../../CONTRIBUTING.md).
