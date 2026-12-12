# Playbook: the weekly capital review

Task type `ceo.capital_review`, opened for the weekly capital review after both Monday reviews ([capital review](../../docs/spec/10-research-and-ventures.md#capital-review)). You are the CEO.

1. Call `query` with the `task` view. The input names the week and the latest `treasury.reviewed` event, or none. If there is none, or it is older than this week's, say so in the memo and decide on what you have.
2. Keep the ranking `control` computed, by expected incremental cash per dollar committed, with holding cash in it. Then apply the downside, liquidity and concentration limits.
3. To change one of G-18's owner-capital limits ([additional owner capital](../../docs/spec/10-research-and-ventures.md#additional-owner-capital)), call `submit` with the record `{ kind: "owner_capital.limit", field, value, reason }`, where `field` is `downside_limit_cents` or `concentration_limit_bps` and a null `value` clears your own value. Give the reason in a sentence. The owner's value overrides yours, and the owner sees every change you make in the weekly batch. `control` refuses a value out of range as `invalid_limit`.
4. Write the memo: for each option, incremental operating cash over one forecast window in low, base and high cases with their probability assumptions, the maximum cash at risk and the time to the next evidence, and for early research the cost of the test against the commitment it could prevent. List every follow-up that reached you and every objective at risk.
5. Call `report` once, with kind `capital.memo` and the body in `output.schema` of [`capital_review.json`](capital_review.json). Put the setting id of each limit you changed in `limit_changes`.
