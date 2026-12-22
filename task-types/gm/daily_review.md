# Playbook: the daily venture review

Task type `gm.daily_review`, run by the GM after `reconciliation.daily`, due at 09:00 in the entity's local time ([cycles](../../docs/spec/14-operating-loop.md#cycles)).

1. Call `query` with the `task` view. Read the business, its state and the reports already attached to this task. Then read the `venture` view, for the bank feed's last sync time (`feed_as_of`), the last reconciliation, each metric's two latest readings, your workers and the open tickets.
2. Read the `objectives` view for each key result's target and latest reading, and take the exceptions and the watchdog alerts in your venture from the briefing.
3. Plan today's tasks, each with `submit`, record kind `task.plan`, or `task.adhoc` for work no task type fits. In your report each names its registered task type, or `adhoc`, with a title and the plan usage it may take in basis points. The `task_types` view lists the types with their input, and who may own a task you plan. Plan no discretionary task while a cycle that feeds yours is missed.
4. Read the `requests`, `staffing` and `connectors` views. Decide each request that waits on you with `decide`, and hire, retire or ask for more with `submit`. If your venture still needs a connector that was revoked, submit a `provisioning.plan` whose step makes a new one. List hires and retirements, staffing requests by id, decisions you need from others, and progress on each key result. Add low-volume windows and any worker flagged for low acceptance.
5. Call `report` once, with kind `venture.daily_report` and the body below. State the business's recorded state exactly. A report with another state, a missing part or an unregistered task type is rejected.

The body has `state`, `feed_as_of`, `metric_changes`, `exceptions`, `tasks_planned`, `hires`, `retirements`, `staffing_requests`, `decisions_requested` and `key_results`, and may add `low_volume_windows` and `flagged_workers`. Its schema is under "Your report". Empty parts are empty lists, never left out.
