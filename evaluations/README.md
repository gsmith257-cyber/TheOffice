# Replay results

Each file here is the committed result of one passing replay: `evaluations/<task type>/<content sha256>.json`. The replay command writes it, and nobody edits it by hand.

- [Evaluation stages](../docs/spec/06-agents-and-models.md#evaluation-stages) says what a replay proves, and what follows it.
- [The replay command](../evals/README.md#replay-a-task-type) says how to run one.
- `control` reads this folder when it starts, and records a passing replay for each evaluation key a current result names. A result made from another version of the task type, its skill, `roles/COMMON.md` or, for a sandboxed type, `roles/SANDBOX.md` counts for nothing. The folder ships in the control image.
- Commit the new results in the pull request that changes a task type or a role. CI job G-36 names each one that is missing, and fails on it once the repository variable `REPLAY_GATE` is `on`.
