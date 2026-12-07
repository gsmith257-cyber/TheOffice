# Runner

`@theoffice/runner` runs each agent as a headless Claude Code or Codex session on one of the owner's plan accounts, per [ADR 0004](../../docs/spec/adr/0004-runtime-on-plan-usage.md). It implements build plan [PR-12](../../docs/spec/13-build-plan.md#pr-12-runner-and-model-gateway). control's side of the agent tools is [`packages/control/tools`](../control/tools/README.md).

| File | Holds |
|---|---|
| `usage.ts` | the plan-usage ledger's rule: which account takes new work, and what a usage or limit signal does to an account (G-56) |
| `ledger.ts` | the ledger on Postgres as `office_runner`: `plan_account`, `plan_usage`, the `agent_run` row and the `agent_run.started` and `agent_run.finished` events, and the evaluation check |
| `registry.ts` | the model registry: each tier bound to a model per tool, with prices, context and data terms. The API-key route is in the shape and refused when on (G-32). pstack's model settings come from it. |
| `skills.ts` | loads a role skill and stages a session's working directory: `COMMON.md`, the one skill, and the plain third-party skills it uses; a plugin loads with `--plugin-dir` (G-67) |
| `launch.ts` | the command line of a session, and the start check every command line passes |
| `stream.ts` | the usage and limit signals and the outcome in a session's stream |
| `transcript.ts` | the transcript-store interface and the local write-once store, until PR-09c adds Azure's (G-72) |
| `run.ts` | one run, start to finish |
| `sandbox.ts` | the managed settings that install the sandbox hooks |
| `eval.ts` | the evaluation runner of G-36 |
| `feed.ts` | the processor backfill's schedule in the feed cycle |
| `fake-cli.ts` | a fake `claude` and `codex` for the tests. No test starts a real CLI or uses an account. |
| `perf.ts` | the Perf item: overhead per tool call |

## One run

1. The role must be in the skill's `runs_as`, the tier needs a binding on a tool that loads the skill's third-party skills, the binding's data terms must cover the input's data classes (G-37), and the evaluation key, the SHA-256 over the skill, the task type, the tier binding and the tools, needs passing `replay`, `shadow` and `canary` records (G-36). Each refusal comes before any row or session.
2. `usage.ts` places the work. Usage is in basis points of an account's weekly limit. An account's week is the larger of what the tool last reported for it, which includes the owner's builder sessions, and what the ledger holds for agent runs. New work stays on the first account in route order whose week stays at or under `plan_usage.switch_at_bps` with the run's estimate. Past that on every account, P2 and P3 work queues, P1 runs on the account with the most room up to `plan_usage.p0_p1_only_at_bps`, and P0 up to the limit. On every account, agent runs together stay within the limit minus `plan_usage.builder_reserve_bps`, and work other than P0 also leaves `p0_reserved_bps` of it. A limit-reached signal pauses the account until the reset it names. A warning or a suspension removes it.
3. The working directory gets `COMMON.md` and the one skill, in `.claude/skills/<skill>/` for Claude Code or in `AGENTS.md` for Codex. A development session also gets pstack's model settings, written from the registry, in `.claude/rules/pstack-models.md`, and opens with `/pstack:poteto-mode` and the task.
4. `launch.ts` builds the command line and `checkLaunch` refuses one that turns a built-in tool on outside a sandbox, passes an API key or `--bare`, loses the transcript or subagent text, or keeps a session file. The session's environment holds only `PATH`, `LANG`, `TZ`, the account's config folder and, in a sandbox, the hook's run id and key. A session whose first event shows a built-in tool outside a sandbox is stopped.
5. One transaction writes `agent_run`, the run's reservation in `plan_usage` and `agent_run.started`. The stream passes through the core redactor's `transcript` profile into the transcript store. When the session ends, one transaction writes the run's end, the transcript's SHA-256, the usage, the account's new signals and `agent_run.finished` with its outcome and the transcript's hash and size. A run whose transcript did not store fails. The working directory is then deleted.

Each run's MCP server is `packages/control/tools/mcp.ts`, started with the run's id and a random key whose SHA-256 is in `agent_run`. control answers only that key, only while the run is open.

## The feed cycle

`feedCycle` runs in the executor's process, as `office_executor`, because the backfill reads Stripe through the executor's `call`. For each live processor connector it runs `backfill` from a day before the last cycle's backfill finished, or Stripe's 30 days for the first, and once for each lifted owner stop that covered the connector's business, from the stop's start. A finished backfill leaves a `backfill_run` row. A refused one leaves none, so the next cycle runs it again. PR-09a's loop calls `feedCycle` on each bank feed sync.

## Commands

```sh
pnpm --filter @theoffice/runner test                                   # tsc and the unit tests
DATABASE_URL=postgresql://postgres@localhost:5432/office pnpm --filter @theoffice/runner test:db
DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/runner/perf.ts 500
node packages/runner/sandbox.ts '<hook command>'                        # the sandbox image's managed-settings.json
```

## Perf

`perf.ts` times 500 tool calls through the MCP bridge to control and back on a scratch database, with no model in the loop, so the whole time is the gateway's overhead. On 7 December 2026, on a 4-core build container with a load average near 3.8 and local Postgres 16 with `fsync` on: p50 3.4 ms, p95 6.5 ms, p99 10.7 ms and max 27 ms on the C cluster, and about the same on the en_US.UTF-8 one. control's endpoint alone took p50 2.8 to 3.3 ms, and the `agent.tool_called` commit alone p50 1.0 to 1.3 ms, so the three reads and the commit control does per call set the number, and the bridge adds about half a millisecond. The build plan's bound is 50 ms.

## Live runbook

These are the operator's steps, on the `runner` host, with the plan accounts the owner signed in. A builder never runs them: builders hold no account. Record each answer in this section, with the date and the tool's version.

1. **Sign in once per account.** For each Claude account, the owner runs `CLAUDE_CONFIG_DIR=/var/lib/runner/accounts/claude-N claude` and signs in with the plan's login, then exits. For the ChatGPT account, `CODEX_HOME=/var/lib/runner/accounts/chatgpt codex login`. Check that no `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `CODEX_API_KEY` is set in the runner's environment.
2. **One run per account.** Point the registry at real models for the `strong` tier, then run the GM daily review fixture once on each account: put the other accounts out of routing with `update plan_account set removed = 'warned'` on a scratch database, and back again after. Each run must finish `succeeded`, file its `venture.daily_report`, and leave nothing under the account folder's `projects/` or `sessions/`.
3. **Usage and limit signals.** From each run's stored transcript, record every event that carries usage or limits: for Claude Code, `rate_limit_event` with its `rate_limit_info` fields and `rateLimitType` values, `system/api_retry` with its `error`, and the `result` event's `usage`; for Codex, `turn.completed`'s `usage` and any rate-limit event. Compare the weekly figure with the account's usage page, and with `plan_account.used_bps` and the run's `plan_usage` row. Fix `stream.ts` to the fields seen, if they differ from what it reads now, before the first pilot. The OpenAI plan's limits are unverified until this step.
4. **Complete transcripts.** For each run, check that the transcript holds one `tool_use` for every `agent.tool_called` event of the run, by `tool` and input digest. On Claude Code, run a sandboxed developer fixture whose task starts one subagent, and check that the subagent's text and thinking are in the stream with `parent_tool_use_id` set.
5. **Flags.** Confirm on each tool's installed version, and record the version: Claude Code `-p`, `--output-format stream-json`, `--verbose`, `--forward-subagent-text`, `--no-session-persistence`, `--tools ""`, `--strict-mcp-config`, `--mcp-config`, `--permission-mode dontAsk`, `--allowedTools mcp__office`, `--append-system-prompt-file`, `--plugin-dir` and `--max-turns`, from the [CLI reference](https://code.claude.com/docs/en/cli-reference.md) and [headless mode](https://code.claude.com/docs/en/headless.md), read 7 December 2026. Codex `exec --json --ephemeral --skip-git-repo-check`, and the `-c features.shell_tool=false`, `features.unified_exec=false`, `features.view_image=false` overrides, from Codex's source (`codex-rs/exec/src/cli.rs` and `codex-rs/features/src/lib.rs`, read 7 December 2026), since its documentation site could not be reached from the build environment. `--sandbox read-only`, `-m` and `web_search="disabled"` are unverified: check that the Codex session's stream shows no shell, exec, image or web search tool, and that the MCP tools load. Check whether Codex can load pstack, as [development](../../docs/spec/16-objectives-and-delivery.md#development-work-runs-in-poteto-mode) asks.
6. **Sandbox hooks.** In the sandbox image, install `node packages/runner/sandbox.ts` output at `/etc/claude-code/managed-settings.json`, and check that `allowManagedHooksOnly` is honored, that a `PreToolUse` hook exiting 2 blocks the call, and that `SubagentStart` fires, per the [hooks reference](https://code.claude.com/docs/en/hooks.md). PR-12e builds the sandbox image.
