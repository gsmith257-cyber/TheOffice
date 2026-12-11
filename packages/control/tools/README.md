# Agent tools

`@theoffice/control-tools` is control's side of the company's MCP server: the agent tools of the [runtime contract](../../../docs/spec/06-agents-and-models.md#runtime-contract), served as `office_control`. It implements part of build plan [PR-12](../../../docs/spec/13-build-plan.md#pr-12-runner-and-model-gateway). The runner starts one bridge per session ([`packages/runner`](../../runner/README.md)).

| File | Holds |
|---|---|
| `tools.ts` | the eight tools and their input schemas, and the answer an agent gets |
| `server.ts` | `toolServer`: serves `/tool` and `/hook` over HTTP on the control host, and writes each call's record before its effect, in one transaction |
| `mcp.ts` | the stdio MCP bridge a session starts, with its run's id and key |
| `hook.ts` | the managed `PreToolUse` and `SubagentStart` hook of a sandbox |

The package has unit tests only. Its calls against Postgres run in the runner's database tests (`packages/runner/runner.db.test.ts`), which start a real tool server on a scratch database.

## The rules

- A call names its run and the run's key. control answers it only when the key's SHA-256 matches `agent_run.tool_key_sha256` and the run has not finished, so one session cannot act as another run. A wrong key or a finished run is refused, and the refusal is recorded. control reads the run's end again inside the call's transaction, under the chain heads it then holds until it commits. The runner writes `agent_run.finished` under the same heads, so a call that reaches control as its run finishes is refused as `run_finished`, and nothing a run does commits after its end. A hook call checks the same way, and records its refusal the same way.
- Every call, allowed or refused, writes `agent.tool_called` with the run, the tool, `via` (`mcp` or `hook`), the SHA-256 of the input, `allowed` and, when refused, the reason. A call or hook whose run id names no run (`unknown_run`) has no run to record against, and writes nothing. For an MCP call, one transaction on one connection writes that row first, then the call's effect, then `agent.tool_answered` with the `agent.tool_called` row's id and the SHA-256 of the answer. Only after it commits does control answer. When the record cannot be written or the transaction does not commit, nothing of the call stays, the endpoint answers 503 and the bridge returns an error with no result (G-70).
- A tool the run's task type did not grant is refused as `not_granted`.
- `query` reads the `task` view: the run's task, its type, its business and the reports attached to it. More views come with the records behind them.
- `report` writes a `task_report` row: the task, its kind, such as `venture.daily_report`, the body and its SHA-256.
- `request_action` hands the draft to authority, as the run's role on the run's task. authority's `prepare` reads and checks it before the transaction, and the request is written inside it, as a savepoint, after the call's record. A `mail.send` carries its drafted body: control stores it in `mail_body` keyed by its SHA-256 and puts that hash in the draft, so the approval covers exactly this body ([PR-11](../../connectors/m365-mail/README.md)). A draft that names another hash is refused as `body_mismatch`. A new message to a customer, which leaves through [SendGrid](../../connectors/sendgrid/README.md), starts its body with the subject line, then a blank line. The SendGrid adapter refuses any other body before the provider call.
- `decide` hands the decision to authority's `decide`, as the run's role, inside the call's transaction. An id that names no action request is refused as `unknown_request`.
- `submit`, `consult` and `propose_claim` answer `not_built` until their records land: tasks and the other internal records with PR-12a and later, consults with PR-12c, claims with PR-13.
- `propose_improvement` files an `agent` item in the [improvement backlog](../improvement/README.md): the problem, 1 to 20 distinct task, run or event ids of the run's entity as evidence, the proposed change and a registered metric. Any other field is refused as `bad_input`, so the tool has no path to a prompt, playbook, policy, task type or code. It writes the item and one signal, with the plan usage of the cited runs and of the runs of the cited tasks.
- A hook call is allowed only for a sandboxed run. It commits its row with no answer digest, since the call has not run, and the hook exits 2, which blocks the call, unless control answered 200. A hook that cannot run at all blocks the call too, since the runner's managed `PreToolUse` handler sets `"onFailure": "block"` ([`sandbox.ts`](../../runner/sandbox.ts)). A `SubagentStart` call only records: Claude Code does not let that event block, so the `Agent` call that starts the subagent is the gate.
