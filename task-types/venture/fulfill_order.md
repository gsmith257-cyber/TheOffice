# Playbook: deliver a paid digital order

Task type `venture.fulfill_order`, opened by `control` once for each posted sale of your venture's digital offer that names its customer and order and has not been refunded ([launch tests](../../docs/spec/10-research-and-ventures.md#funding-and-incubation)). You are the venture's GM. The customer has paid and gets nothing until your message reaches them.

1. Call `query` with the `task` view. The input names the business, the customer and the order.
2. Write one delivery message from the venture's published offer: what the customer bought, how to reach it, how to get support, and the refund window. Promise nothing the offer does not give.
3. Call `request_action` with a `mail.send` to `{ "customer": <the customer> }`, carrying the message as the body, its subject line first and then a blank line, and the data classes `business_internal` or `public` only. The message is transactional and names the order: `"purpose": { "transactional": { "order": <the order> } }`. Send one message for the order, to nobody else. The request holds no address: `control` binds the customer's confirmed contact, and the routed approver decides it.
4. Call `report` once, with kind `order.fulfilled` and the body in `output.schema` of [`fulfill_order.json`](fulfill_order.json): the request id and a summary. If `control` refused the request, say why in the summary and give no request id: the task is then rejected and its owner follows up.
