# Agents, models and inference budgets

This document covers how runtime agents run, which models they use, and how inference is paid for. Builder agents, the ones that write this repository's code, are covered in the [build plan](13-build-plan.md) and in `AGENTS.md`.

## Runtime contract

An agent run is one task executed under one role identity.

```ts
interface AgentRun {
	role: RoleId;
	task: TaskId;
	tier: ModelTier; // "frontier" | "strong" | "fast" | "small"
	route: ProviderRoute; // which provider organization pays
	budget: { maxCalls: number; maxInputTokens: number; maxOutputTokens: number; maxCreditCents: number };
	tools: ToolName[]; // drawn from the fixed set below
}
```

Runtime agents have these tools and no others:

| Tool | Does |
|---|---|
| `query` | Read-only views: the ledger, the venture's metrics, the role's memory scope, the task's evidence |
| `request_action` | Submit a typed `ActionRequest` to `control` |
| `consult` | Open a question to a specialist role or a compliance case |
| `propose_claim` | Propose a memory claim with its source |
| `propose_improvement` | File an item in the improvement backlog, with its evidence |
| `report` | Attach an artifact or a result to the task |

No tool executes an external effect. See [authority](04-authority.md) and [security](07-security.md).

## Scheduling

Agents wake on events and on the cycles in the [operating loop](14-operating-loop.md#cycles). They do not run continuously. Each run starts from a computed briefing, not from raw history, and runs a registered task type.

Deterministic code does arithmetic, reconciliation, schema checks, routing and scheduling. A model call is for judgment and language only. Recurring work moves down the automation ladder in the operating loop until code does it.

## Model tiers

Role definitions name a tier, not a model. The model registry binds each tier to a concrete model per provider at deploy time. The registry stores the model id, the provider route, the published per-token prices with their check date, the context and latency limits, and the data-handling terms.

- A task type uses the least expensive tier that passes that task type's evaluation on held-out inputs, within its latency and data-handling limits.
- One retry on the next tier up is allowed when it fits the budget. The evaluation tracks whether retries raised acceptance enough to pay for themselves.
- A change of model, prompt, tool or playbook ships through an evaluation: replay against past successes, failures and a held-out set, then shadow, then a canary on a small permitted slice. Promotion needs quality, risk and cost per accepted result inside thresholds. Rules and models version and roll back independently.

## The supplied subscriptions are builder seats

The owner supplies one top-tier ChatGPT plan and two Claude Max plans. The provider pages checked on 29 November 2026 say:

- "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK."
- "Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider."
- The consumer terms prohibit access "through automated or non-human means, whether through a bot, script, or otherwise" except through an API key or where explicitly permitted.

The rule that follows:

- Subscription seats run builder sessions that the owner starts, in Claude Code, Cursor or Codex. They build this repository through pull requests.
- Runtime agents never use subscription sign-in. They use API keys held by the `runner`.
- An automated coordinator that dispatches work to builders uses API-key authentication, not a subscription session.

## Runtime inference is paid from posted credits

The Claude Max plan includes monthly credits for the Claude Platform: $100 a month on Max, per the provider's page. Each plan links to one Console organization, and each organization takes credits from one plan. Credits expire at the end of each billing cycle, and with no other credits "API requests stop until your next monthly credits arrive."

| Provider route | Funded by | Verified |
|---|---|---|
| Claude Console organization A | Max plan 1 monthly credits | amount and mechanics verified from the provider page. Posted balance not yet verified. |
| Claude Console organization B | Max plan 2 monthly credits | same as A |
| OpenAI organization | the ChatGPT plan's API grant, if one exists | not verified. The provider's pages could not be reached from the review session. |

- The gateway counts only balances that have actually posted and been verified. It never counts a nominal grant.
- The two Claude organizations are two separate routes. Their balances never combine.
- The provider's credit terms say credits "may only be used by the holder of the Anthropic account to which the Credits are associated." If a venture is a separate legal entity, whether the owner's plan credits may fund its API use is owner decision O-7 in the [charter](01-charter.md). Until the owner decides, runtime inference uses no plan credits.
- Paid API fallback, extra usage and auto-recharge stay off at launch. The cash overage cap is $0. When a route runs out, its work queues.

## Inference budget

At the illustrative rate of $0.04 per call of 10,000 input and 2,000 output tokens on a strong-tier model, $100 of credit is about 2,500 calls a month, or about 80 a day. That rate is from the pricing page checked on 29 November 2026. Treat it as an order of magnitude, and recompute it from the registry.

The launch split of each route's monthly credit:

| Use | Share of the route |
|---|---|
| GM daily reviews and customer cases | 35% |
| Workers | 25% |
| Research | 15% |
| CEO, independent challenge and evaluation | 15% |
| Controller and Compliance | 5% |
| Nightly rehearsal | 5% |

- The gateway reserves each call's worst-case cost against the route before dispatch, then reconciles with the provider's reported usage.
- Caps apply per task, per role per day, per business and per route.
- The priority classes, backpressure thresholds, prompt caching, Batch API use and fan-out caps are in the [operating loop](14-operating-loop.md#scheduling-and-inference-cost).

## Costs in the books

Report three numbers separately:

- cash paid by the entity
- credit and subscription usage by provider route
- economic profit after the allocated cost of the supplied subscriptions

An included call is never charged both as an API expense and as an allocated subscription cost.
