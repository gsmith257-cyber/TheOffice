# ADR 0004: Run the agents on plan usage through Claude Code and Codex

Status: accepted by the owner on 29 November 2026, with the risk below recorded. Supersedes the rule in the first version of [agents and models](../06-agents-and-models.md) that runtime agents use API keys funded by posted credits.

## Context

The owner supplies two Claude Max plans and one top-tier ChatGPT plan. The owner decided that runtime agents should use the usage these plans include, through the Claude Code and Codex command-line tools, switching between accounts as each nears its weekly limit, and should not use API credits.

## The risk the owner accepted

The provider pages read on 29 November 2026 say this. The quotes are in `docs/spec/review/evidence/money/rerun.log`.

- Anthropic: "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK."
- Anthropic: "Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider."
- Anthropic's consumer terms prohibit, "Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it, to access the Services through automated or non-human means, whether through a bot, script, or otherwise."
- OpenAI's terms of use prohibit using the services to "Automatically or programmatically extract data or Output", and say "You may not share your account credentials or make your account available to anyone else".

A provider may therefore limit or suspend an account that runs the company's agents. Switching accounts as each nears its weekly limit may also be read as working around the limits. An account that is suspended takes every agent run on it down with it.

## Decision

- The `runner` executes each agent run as a headless Claude Code or Codex session, signed in with one of the owner's plan accounts. Each account is one route.
- A route's budget is the account's usage limits: its weekly limit and any shorter window. The runner records each run's usage from what the tool reports. PR-12 confirms which usage and limit signals each tool exposes.
- New work moves to the next account with room when the current account passes the switch threshold. Work never pushes an account past its limit. A limit-reached signal pauses the account until its reset.
- A share of each account's weekly limit is held back for builder sessions that the owner starts.
- No API keys and no API credits are used. The API-key route stays in the gateway, switched off, so a move to API keys is a policy change, not a rebuild. Paid overage stays at $0.
- Agents never create accounts, share them, or sign in. The owner signs each tool in once on the `runner`, and the session tokens live in the `runner`'s vault scope.
- Each session runs with its built-in shell, file and web tools off, and only the company's MCP server on, which exposes the agent tools. Developer workers are the exception, as [objectives and delivery](../16-objectives-and-delivery.md#development) describes.

The thresholds and the builder share are the `plan_usage` section of `spec/policy/operating.launch.json`.

## Consequences

- Runtime inference costs no cash. Capacity is bounded by three accounts' weekly limits.
- A suspended or warned account is removed from routing at once. Its work queues, and the watchdog alerts the CEO and the owner.
- Revisit this decision when a provider changes its terms or limits, or when any account receives a warning.
