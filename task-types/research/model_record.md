# Playbook: build a model record

Task type `research.model_record`, run by a quant analyst for an idea in Model ([pipeline stages](../../docs/spec/10-research-and-ventures.md#pipeline-stages)).

1. Call `query` with the `idea` view and read your task's idea, its evidence pack, any pattern card, its earlier model records, and the simulation report that sent it back, if there is one. The `claims` view answers a claim the pack cites.
2. Give each assumption in `simulation` a low, a base and a high value, low at most base at most high, and its source: a claim id, or `forecast`.
3. Record the business shape. Only `subscription` has simulation code.
4. Propose the cheapest test that could disprove the thesis in `test`. Its spend ceiling is its loss cap, and its pass rule is the simulation's signal, so `simulation` states neither. The good and bad acquisition costs come from this model. Simulate the spend the test makes: the months times the monthly spend at most the spend ceiling, and the months, at 30 days each, within the window. The registration takes this test as it is. State `launch_cost.stack_cents`, the stack: set-up plus each charge over the longer of `forecast_horizon_months` and its minimum term, so an annual plan counts 12 months, with its basis. The spend ceiling plus the stack must fit the fundable figure in the research constraints of your briefing, or `control` files the record but refuses the idea's move into Simulate as `over_budget`, unless the CEO overrides it for this record.
5. Write the downside and the two assumptions most likely to change the decision.
6. Call `report` once, with kind `research.model_record`. Its schema is under "Your report". A record never changes: to correct one, file a new record with `replaces`.
