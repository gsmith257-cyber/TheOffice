# Evaluations

An evaluation decides whether a changed skill, task type, tool list or model binding may run, under gate G-36 in the [gate register](../docs/spec/15-gates.md). [Evaluation stages](../docs/spec/06-agents-and-models.md#evaluation-stages) says what each stage proves and who records it. The evaluation sets are task-type files, `task-types/<area>/<task>.eval.json` ([task types](../task-types/README.md)).

## The key

A record is keyed by the SHA-256 over everything a run loads (`evaluationKey` in [`packages/runner/run.ts`](../packages/runner/run.ts)):

- `roles/COMMON.md`, the role skill and, for a sandboxed type, `roles/SANDBOX.md`
- the task type, with the content hash of its file, playbook and evaluation set
- the sorted tool list and the tier
- the binding's tool, model, agent model, effort, context size and data terms
- the pin of each third-party skill the skill uses, with the command it opens the session with

So an edited skill or task-type file runs only after its own evaluation passes. The runner and the evaluation runner refuse a request whose `task_type_sha256` is not 64 lower-case hex digits, as `no_task_type_hash`. `adhoc` has no evaluation set and borrows the records of a registered type that loads what it loads.

## Replay a task type

The operator runs this on the machine that holds the accounts, plan logins or API keys. A builder never does: builders hold no account.

```sh
node packages/runner/replay.ts --type gm.daily_review --setup setup.json --cli /usr/local/bin/claude
node packages/runner/replay.ts --all --setup setup.json --cli /usr/local/bin/claude
```

| Argument | Means |
|---|---|
| `--type <name>` or `--all` | the task types to replay. `--type` may repeat. |
| `--setup <file>` | the runner's own `RUNNER_SETUP` file: the model registry, the accounts, the third-party skills' folder and the folder for the sessions' transcripts |
| `--cli <path>` | the `claude` or `codex` program |
| `--tool claude-code` or `--tool codex` | the binding to replay on, `claude-code` when absent. Run a type once for each tool the registry may route it to. |
| `--max-usd <n>` | the most the replay may cost, for a setup whose account on that tool is an API key. The command asks for it then, and a session whose [ceiling](../docs/spec/06-agents-and-models.md#api-key-accounts) no longer fits does not start. |
| `--repo <folder>` | the checkout to read and to write the results in, this one when absent |

1. Each case with a `replay` runs as one real session. A tool server on the machine's own loopback answers its calls from the case. The command holds no database, `control` or executor address, so it touches nothing in production. It uses plan usage like any other session, or costs money on an API key. The company's budget for [paid inference](../docs/spec/05-treasury.md#paid-inference) does not count a replay, so its cost shows as a difference between the provider's bill and the books.
2. A deterministic check, the case's `expect`, and for a reviewer's or a person's type a real review session judge the result.
3. A type that passes gets its result file, `evaluations/<task type>/<content sha256>.json`. A second tool's replay adds its key to the same file. A type that fails writes nothing, and the command prints each case with the reason.
4. Commit the files in the pull request that changed the task type or the role. `control` records them when it starts from that commit. A type that is already live then runs its [trials](../docs/spec/06-agents-and-models.md#trials-on-live-tasks).

It exits 0 when every type passed, 1 when one failed, and 2 when a replay could not run to its end, such as with no room on an account. Exit 2 says nothing about a task type: run it again.

## A set

Fixtures never hold a real customer's data, as [agent transcripts](../docs/spec/17-audit-and-transcripts.md#agent-transcripts) says. `pass_bps` is the share of cases that must pass. [A case a session can replay](../task-types/README.md#a-case-a-session-can-replay) gives the format.
