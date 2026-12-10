# Evaluations

An evaluation decides whether a changed skill, task type, tool list or model binding may run, under gate G-36 in the [gate register](../docs/spec/15-gates.md). The evaluation runner is [`packages/runner/eval.ts`](../packages/runner/eval.ts), from build plan [PR-12](../docs/spec/13-build-plan.md#pr-12-runner-and-model-gateway). The evaluation sets themselves are task-type files, which [PR-12a](../docs/spec/13-build-plan.md#pr-12a-task-type-registry-and-the-automation-ladder) adds.

## The key

An evaluation record is keyed by the SHA-256 over everything a run loads: `roles/COMMON.md`, the role skill's content, the task type with the content hash of its file, playbook and evaluation set, the sorted tool list, the tier, the binding's tool, model, agent model, effort, context size and data terms, and the pins in `roles/third-party.json` of the third-party skills the skill uses with the command each opens the session with (`evaluationKey` in `packages/runner/run.ts`). The runner refuses a run whose key lacks a passing record for each of `replay`, `shadow` and `canary`, as `no_evaluation`, so an edited skill or task-type file runs only after its own evaluation passes. Both the runner and the evaluation runner refuse a request whose `task_type_sha256` is not 64 lower-case hex digits, as `no_task_type_hash`, so no two versions of a task type share a key. `adhoc` has no evaluation set, so no key of an `adhoc` run passes, and the runner refuses each one with `no_evaluation` until PR-12b gives it an evaluation path or a stated exemption.

## A set

A set holds cases of one skill, task type, tier and tool list. Each case is a run request, with a briefing built from a fixture. Fixtures never hold a real customer's data, as [agent transcripts](../docs/spec/17-audit-and-transcripts.md#agent-transcripts) says. The set names its acceptance check, the task type's own, and the share of cases that must pass.

`evaluate` runs each case on the candidate, judges each finished run with the acceptance check, and hands the stage's record to control, which writes it to `evaluation` with its key, stage and result. `replay` runs the cases against past successes, failures and a held-out set; `shadow` runs it beside the live version on live inputs, with its results discarded; `canary` runs it on a small permitted slice, per [model tiers](../docs/spec/06-agents-and-models.md#model-tiers).
