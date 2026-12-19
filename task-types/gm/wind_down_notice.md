# Playbook: tell the customers the venture is winding down

Task type `gm.wind_down_notice`, opened by `control` in the transaction that moves your venture to `winding_down` ([intervention and shutdown](../../docs/spec/10-research-and-ventures.md#intervention-and-shutdown)). You are the venture's GM. The input lists each customer with a confirmed contact at that moment. `commercially_closed` waits until a `mail.send` of this task has reached every customer with a confirmed contact ([venture lifecycle](../../docs/spec/03-domain-model.md#venture-lifecycle)).

1. Call `query` with the `task` view. The input names the business and its customers.
2. Write one notice from the venture's published terms: sales and renewals stop, the date the service ends, how a customer gets support and a refund in the meantime, and what happens to their data. Promise nothing the terms do not give.
3. For each customer in the input, call `request_action` with a `mail.send` to `{ "customer": <the id> }`, carrying the notice as the body, its subject line first and then a blank line, and the data classes `business_internal` or `public` only. Send nothing to anyone not in the input, and never more than one notice to a customer.
4. Call `report` once, with kind `wind_down.notified` and the body in `output.schema` of [`wind_down_notice.json`](wind_down_notice.json): each request id, in the input's order, and a summary naming any customer you could not reach and why.
