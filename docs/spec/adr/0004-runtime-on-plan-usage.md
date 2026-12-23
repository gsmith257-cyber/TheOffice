# ADR 0004: Run the agents on plan usage through Claude Code and Codex

Status: accepted on 29 November 2026.

## Context

An agent run costs money. The Claude Code and Codex command-line tools can sign in with a plan whose usage is already paid for, or with an API key that is billed per token. The company starts with $500, so inference paid in cash would use up its capital before it earned any.

## Read your provider's terms first

Plans are sold for a person's own use, and each provider limits automated use. These quotes were read on 29 November 2026. They change, so read the current text.

- Anthropic: "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK."
- Anthropic: "Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider."
- Anthropic's consumer terms prohibit, "Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it, to access the Services through automated or non-human means, whether through a bot, script, or otherwise."
- OpenAI's terms of use prohibit using the services to "Automatically or programmatically extract data or Output", and say "You may not share your account credentials or make your account available to anyone else".

A provider may limit or suspend an account that these terms do not allow. An account that is suspended takes every agent run on it down with it. Whoever operates an office decides which route its provider permits. If your plan's terms do not permit this use, build the API-key route first: until then the runner supports plan logins only.

## Decision

- The `runner` executes each agent run as a headless Claude Code or Codex session on one account. Each account is one route.
- A route's budget is the account's usage limits: its weekly limit and any shorter window. The runner records each run's usage from what the tool reports.
- New work moves to the next account with room when the current account passes the switch threshold. Work never pushes an account past its limit. A limit-reached signal pauses the account until its reset.
- A share of each account's weekly limit is held back for sessions that the owner starts.
- The API-key route is not built. The model registry has a place for it (`api_key_route`), and the runner refuses a registry that turns it on and a session that would see a key. Building it means a paid overage cap in the treasury, billing each run to the ledger, and a session start that passes a key. Paid overage starts at $0.
- Agents never create accounts, share them, or sign in. The owner signs each tool in once on the `runner`, and the session tokens live in the `runner`'s vault scope.
- Each session runs with its built-in shell, file and web tools off, and only the company's MCP server on, which exposes the agent tools. Developer workers are the exception, as [objectives and delivery](../16-objectives-and-delivery.md#development) describes.

The thresholds and the owner's share are the `plan_usage` section of `spec/policy/operating.launch.json`.

## Consequences

- Runtime inference costs no cash at launch. Capacity is bounded by the accounts' weekly limits.
- A suspended or warned account is removed from routing at once. Its work queues, and the watchdog alerts the CEO and the owner.
- Revisit this decision when a provider changes its terms or limits, or when any account receives a warning.
