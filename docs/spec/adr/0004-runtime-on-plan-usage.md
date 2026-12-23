# ADR 0004: Run the agents through Claude Code and Codex, on a plan login or an API key

Status: accepted on 29 November 2026 for plan logins. API keys were added on 23 December 2026.

## Context

An agent run costs money. The Claude Code and Codex command-line tools can sign in with a plan whose usage is already paid for, or with an API key that is billed per token. The company starts with $500, so inference paid in cash would use up its capital before it earned any.

## Read your provider's terms first

Plans are sold for a person's own use, and each provider limits automated use. These quotes were read on 29 November 2026. They change, so read the current text.

- Anthropic: "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK."
- Anthropic: "Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider."
- Anthropic's consumer terms prohibit, "Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it, to access the Services through automated or non-human means, whether through a bot, script, or otherwise."
- OpenAI's terms of use prohibit using the services to "Automatically or programmatically extract data or Output", and say "You may not share your account credentials or make your account available to anyone else".

A provider may limit or suspend an account that these terms do not allow. An account that is suspended takes every agent run on it down with it. Whoever operates an office decides which kind of account its provider permits. If your plan's terms do not permit this use, give the office an [API key](../06-agents-and-models.md#api-key-accounts) instead. Anthropic's [Claude Code legal page](https://code.claude.com/docs/en/legal-and-compliance.md), read again on 23 December 2026, still says that developers building products or services should use API key authentication.

## Decision

- The `runner` executes each agent run as a headless Claude Code or Codex session on one account. Each account is one route.
- An account is a plan login or an API key. The owner chooses for each account, and an office may use both.
- A plan route's budget is the account's usage limits: its weekly limit and any shorter window. The runner records each run's usage from what the tool reports.
- New work moves to the next account with room when the current account passes the switch threshold. Work never pushes an account past its limit. A limit-reached signal pauses the account until its reset.
- A share of each account's weekly limit is held back for sessions that the owner starts.
- An API-key route's budget is money. The owner signs a monthly cap in the treasury policy, $0 at launch. Treasury holds the money before a run may use it, each run starts with a ceiling that fits, and the ledger books what each run cost. The registry's `api_key_route` must be on, or the runner refuses to start with a key. See [paid inference](../05-treasury.md#paid-inference).
- Agents never create accounts, share them, or sign in. The owner signs each tool in once on the `runner`, and the session tokens live in the `runner`'s vault scope.
- Each session runs with its built-in shell, file and web tools off, and only the company's MCP server on, which exposes the agent tools. Developer workers are the exception, as [objectives and delivery](../16-objectives-and-delivery.md#development) describes.

The thresholds and the owner's share are the `plan_usage` section of `spec/policy/operating.launch.json`.

## Consequences

- On plan logins, runtime inference costs no cash beyond the subscriptions, and capacity is bounded by the accounts' weekly limits. On an API key it costs cash, and capacity is bounded by the monthly cap and by free cash.
- What a run on an API key costs is an estimate by its tool and the registry's prices until the provider's bill arrives. A spend limit set at the provider is the backstop.
- A suspended or warned account is removed from routing at once. Its work queues, and the watchdog alerts the CEO and the owner.
- Revisit this decision when a provider changes its terms or limits, or when any account receives a warning.
