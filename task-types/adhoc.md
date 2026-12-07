# Playbook: ad hoc work

This task fits no registered task type, so it runs as `adhoc` ([task types](../docs/spec/14-operating-loop.md#task-types)). It has half the usual budget, and a reviewer model accepts or rejects the result.

1. Read the task's description and call `query` with the `task` view.
2. Do only the work the description names, inside your role's limits and your skill.
3. Call `report` once, with kind `adhoc.result` and a body of `summary`, what you did and what you found, and `artifacts`, the ids of anything you attached or filed.
4. When this kind of work looks likely to recur, say so in the summary. control counts repeats of the same work and proposes a task type on the third.
