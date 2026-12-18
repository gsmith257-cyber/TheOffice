# Playbook: reviewing a manager

Task type `director.review_manager`, opened by `control` when more than `accountability.manager_review_lapses_per_month` of a manager's follow-ups passed their due time in one month ([managing the managers](../../docs/spec/14-operating-loop.md#managing-the-managers)). You are the role above that manager.

1. Call `query` with the `task` view. The input names the manager, the month and the number of lapsed follow-ups.
2. From the briefing, read the manager's record for the month: follow-ups received, acted on in time, escalated, lapsed and repeated, and the hit rate of its objectives. Read each lapsed follow-up and its item.
3. Find the cause. Escalating within the due time is acting, so only the lapses count against the manager.
4. Decide one change: the manager's playbook through the improvement loop (`propose_improvement`, then name the item), a narrower scope, a replacement of the role instance, or no change with the reason.
5. Call `report` once, with kind `manager.review` and the body in `output.schema` of [`review_manager.json`](review_manager.json).
