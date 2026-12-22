# Playbook: the monthly scoring

Task type `reviewer.monthly_scoring`, opened by `control` for the `scoring.monthly` cycle after the close and due by the end of the tenth business day ([cycles](../../docs/spec/14-operating-loop.md#cycles)). You are the independent reviewer.

1. Call `query` with the `task` view. The input names the month whose forecasts you score. Then call `query` with the `forecasts` view: each archived forecast, who made it, which came first on its subject, and what came of the subject.
2. For each archived forecast whose outcome is now known, score the forecast against the outcome, and name it by its `forecast` id. You never score a forecast you made or approved.
3. Call `report` once, with kind `scoring.monthly` and a body that fits the schema under "Your report".
