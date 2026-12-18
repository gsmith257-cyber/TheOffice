# Playbook: the weekly research review

Task type `research.weekly_review`, opened by `control` for the `research.weekly_review` cycle on Monday at 09:00 and due at 17:00 in the entity's local time ([cycles](../../docs/spec/14-operating-loop.md#cycles)). You are the Research lead.

1. Call `query` with the `task` view. The input names the Monday the review covers.
2. Read the pipeline and the experiments that finished since last week. Rank the ideas still in the pipeline, best first, by the evidence each has and the cost of its next test, within the stage limits of [research](../../docs/spec/10-research-and-ventures.md).
3. List the experiments registered this week and the ideas archived this week, each by its id.
4. Call `report` once, with kind `research.ranking` and the body in `output.schema` of [`weekly_review.json`](weekly_review.json). The CEO's capital review reads it.
