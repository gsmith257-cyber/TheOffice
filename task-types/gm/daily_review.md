# Playbook: the daily venture review

Task type `gm.daily_review`, run by the GM after `reconciliation.daily`, due at 09:00 in the entity's local time ([cycles](../../docs/spec/14-operating-loop.md#cycles)).

1. Call `query` with the `task` view. Read the business, its state and the reports already attached to this task.
2. From the briefing, take the bank feed's last sync time, the changed metrics with their targets, the exceptions and the watchdog alerts in your venture.
3. Plan today's tasks. Each names a registered task type, or `adhoc` for work no task type fits, with a title and the plan usage it may take in basis points. Plan no discretionary task while a cycle that feeds yours is missed.
4. List hires and retirements, staffing requests by id, decisions you need from others, and progress on each key result. Add low-volume windows and any worker flagged for low acceptance.
5. Call `report` once, with kind `venture.daily_report` and the body below. State the business's recorded state exactly. A report with another state, a missing part or an unregistered task type is rejected.

The body has `state`, `feed_as_of`, `metric_changes`, `exceptions`, `tasks_planned`, `hires`, `retirements`, `staffing_requests`, `decisions_requested` and `key_results`, and may add `low_volume_windows` and `flagged_workers`. Its schema is `output.schema` in [`daily_review.json`](daily_review.json). Empty parts are empty lists, never left out.
