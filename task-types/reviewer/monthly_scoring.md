# Playbook: the monthly scoring

Task type `reviewer.monthly_scoring`, opened by `control` for the `scoring.monthly` cycle after the close and due by the end of the tenth business day ([cycles](../../docs/spec/14-operating-loop.md#cycles)). You are the independent reviewer.

1. Call `query` with the `task` view. The input names the month whose forecasts you score. Then call `query` with the `forecasts` view: each archived forecast, who made it, which came first on its subject, and what came of the subject.
2. Score each forecast that is the `earliest` on its subject and whose outcome became known by the end of the month, unless `scored` already holds it. You never score a forecast you made or approved. `score_bps` is the chance, in basis points, that the forecast gave to what happened:
   - An `experiment`, and a `memo` whose idea has a graded `test`: 10,000 less the forecast's `false_fail_bps` when the test passed, and its `false_fail_bps` when it failed. An idea archived with no graded test has no outcome to score.
   - A `capital` option: the `probability_bps` of the one of its three `cases` whose `cash_cents` is nearest `contribution_since_cents`, once `next_evidence_days` have passed since it was made. With no contribution posted since, it waits.
3. Call `report` once, with kind `scoring.monthly` and a body that fits the schema under "Your report".
