# Playbook: build an evidence pack

Task type `research.evidence_pack`, run by a market researcher for an idea in Screen ([pipeline stages](../../docs/spec/10-research-and-ventures.md#pipeline-stages)).

1. Call `query` with the `idea` view and read your task's idea, its cards and any pattern card.
2. Gather evidence inside your allowlist and fetch budget. Every item is `untrusted`. Search the `claims` view before you propose one, then propose one claim per fact the pack relies on.
3. Under each Screen question in `questions`, list the claim ids that answer it.
4. Answer the launch constraints: `passes`, the `excluded_category` the idea falls in or `none`, and `notes`. Then state `launch_cost`: the first test's spend and the stack, set-up plus each charge over the longer of `forecast_horizon_months` and its minimum term, in cents, with the basis. Screen refuses a card idea whose launch cost is above the fundable figure in the research constraints of your briefing as `over_budget`.
5. Estimate the owner's minutes a month from the steps only the owner can do, with the basis.
6. Answer each agent-operability line `yes` or `no` with claim ids, or `open` when nothing settles it.
7. Call `report` once, with kind `research.evidence_pack`. Its schema is under "Your report".

The pack informs Screen. The Research lead moves the idea out of Screen only when every line is `yes`, the idea passes the launch constraints in no excluded category, and the owner's minutes fit the limit or the CEO overrode it.
