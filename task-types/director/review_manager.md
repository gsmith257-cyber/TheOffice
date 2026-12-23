# Playbook: reviewing a manager

Task type `director.review_manager`, opened by `control` when more than `accountability.manager_review_lapses_per_month` of a manager's follow-ups passed their due time in one month ([managing the managers](../../docs/spec/14-operating-loop.md#managing-the-managers)). You are the role above that manager.

1. Call `query` with the `task` view. The input names the manager, the month and the number of lapsed follow-ups.
2. Call `query` with the `manager` view. It answers each follow-up turn that ended in the month, with its item, its outcome and what the manager did, and the manager's objectives with their latest readings. For a GM, read its venture in the `venture` view.
3. Find the cause. Escalating within the due time is acting, so only the lapses count against the manager.
4. Decide one change: the manager's playbook through the improvement loop (`propose_improvement`, then name the item), a narrower scope, a replacement of the role instance, or no change with the reason.
5. Call `report` once, with kind `manager.review` and a body that fits the schema under "Your report".
