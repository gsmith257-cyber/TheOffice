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
| `query` | Read-only views: the ledger, the venture's metrics, the brain directories the role may read, by browsing or by search, the task's evidence |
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
| OpenAI organization | the plan's API credits benefit: $500 per monthly billing period on the $500 Pro tier | verified on 29 November 2026. The first grant is prorated, credits expire at the end of each cycle, the plan links to one API organization that the plan owner must own, and Codex usage through API keys is excluded. Service credits are non-transferable. |

- The gateway counts only balances that have actually posted and been verified. It never counts a nominal grant.
- The two Claude organizations are two separate routes. Their balances never combine.
- The provider's credit terms say credits "may only be used by the holder of the Anthropic account to which the Credits are associated." If a venture is a separate legal entity, whether the owner's plan credits may fund its API use is owner decision O-7 in the [charter](01-charter.md). Until the owner decides, runtime inference uses no plan credits.
- Paid API fallback, extra usage and auto-recharge stay off at launch. The cash overage cap is $0, set by `paid_inference_overage_cents_per_month` in the treasury policy. When a route runs out, its work queues.

## Inference budget

At the illustrative rate of $0.04 per call of 10,000 input and 2,000 output tokens on a strong-tier model, $100 of credit is about 2,500 calls a month, or about 80 a day. That rate is from the pricing page checked on 29 November 2026. Treat it as an order of magnitude, and recompute it from the registry.

The launch split of each route's monthly credit is `inference_split_bps` in `spec/policy/operating.launch.json`, which the owner signs under O-14. `node spec/policy/check.ts` fails when this table and the file disagree:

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

## Hiring workers

A worker is a role identity that a GM hires to run named task types. A hire costs credit, not cash. Each worker has a monthly credit allowance on one provider route. A worker runs only when it has a task, so hiring one starts no process.

### Staffing allowances

Each route's monthly `Workers` share from the table above flows down in layers:

| Holder | Allowance | Set by |
|---|---|---|
| CEO staffing pool | the route's `Workers` share, minus what is assigned below it | the policy split |
| Director pool | a slice of the CEO pool, for the ventures that director supervises | the CEO, at the weekly capital review |
| Venture staffing allowance | a slice for one venture's workers | the CEO, or a director within its pool |
| Worker allowance | one worker's monthly credit | the venture's GM |

- An assigned allowance never exceeds the unassigned part of the layer above it. A venture's worker allowances never sum to more than the venture's staffing allowance.
- At launch no director exists, so the CEO assigns venture allowances directly.
- Allowances reset with the route's credit cycle. Paid overage stays off, so no staffing decision can spend cash.
- A worker that needs a paid tool goes through a normal spend request in [treasury](05-treasury.md).

### Who decides a hire

| The request | Decider | Condition |
|---|---|---|
| hire, resize or retire a worker within the venture's unassigned staffing allowance | the GM | the venture's worker cap and the GM's tier cap hold |
| more staffing allowance for a venture, within the director's unassigned pool | the director | none |
| more allowance than the director's pool holds, or a request from a venture with no director | the CEO | the decision must cite the Controller's input |
| more credit than the route holds this month | the owner | only as a policy change that enables paid overage. The Controller's input states its cash cost. |

A hire within the GM's own allowance is an allocation of authority the level above already granted. The GM decides it alone and the decision record names the GM, the same way the CEO sets a venture tranche in [treasury](05-treasury.md#ceilings). A request beyond that allowance goes up one level at a time, and a level that cannot cover it passes it on.

### The Controller's input

Every staffing request the CEO decides carries the Controller's input. The Controller answers the request as a consult within one business day, with:

- the route's balance and its forecast burn to the end of the credit cycle
- each venture's assigned and used staffing allowance
- the accepted results per credit of the requesting venture's current workers
- the cash cost, which is zero while paid overage is off
- a recommendation

The input informs the decision. The CEO decides. `control` refuses to record a CEO staffing decision without the Controller's input attached. A late input leaves the request waiting, and the watchdog flags it.

### Limits and retirement

The limits are the `staffing` section of `spec/policy/operating.launch.json`.

| Limit | Launch default |
|---|---|
| active workers per venture | 5 |
| highest tier a GM may hire | strong. A frontier-tier worker needs the CEO. |
| automatic retirement | after 14 days with no task |

- Each hire names its task types. A worker runs only those task types, and a task type that touches money or customer data still starts at L1 on the [automation ladder](14-operating-loop.md#the-automation-ladder).
- When a worker's allowance is spent, its tasks wait. The GM can raise the allowance within the venture's staffing allowance.
- After 10 tasks, a worker whose acceptance rate is 10 points below its task types' average is flagged in the GM's daily review. The GM retires it or narrows its task types.
- A retired worker's unspent allowance returns to the venture's staffing allowance.

A staffing request (`stf_`) names the business, the requester, the task types, the tier, the allowance, the route, and the justification: the accepted results expected per month and the queued tasks the worker would take.

## Costs in the books

Report three numbers separately:

- cash paid by the entity
- credit and subscription usage by provider route
- economic profit after the allocated cost of the supplied subscriptions

An included call is never charged both as an API expense and as an allocated subscription cost.
