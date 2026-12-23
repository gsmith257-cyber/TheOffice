# Playbook: send a contact change's confirmation

Task type `compliance.contact_confirmation`. `control` opens it when the venture's GM approves a `customer.change_contact`, in the approval's own transaction, once per approval ([task types](../../docs/spec/14-operating-loop.md#task-types)). The approval recorded the customer's new address pending. You are Compliance. The input names the customer. No address is in your input, and none may be in anything you send ([gate G-25](../../docs/spec/15-gates.md)).

1. Call `query` with the `task` view for your task's business.
2. Call `request_action` with a `mail.send` to the input's `customer`, naming the business, `data: ["customer_personal"]`, no purpose and an `expires_at`, and send no body. While the customer's latest contact is pending, the only message to them is its confirmation: `control` names the body the approval stored, which carries the confirmation link and names the new address only masked, and sends it to the old address, the latest confirmed contact ([data-flow table](../../docs/spec/04-authority.md#data-flow-table)). The approver the authority routes it to decides it, and `control`'s dispatch sends it through the executor.
3. When `control` refuses the request, request nothing else, and say why in your summary. A refusal `contact_pending` means a newer change replaced the one this task was opened for.
4. Call `report` once, with kind `contact_confirmation.requested` and a body that fits the schema under "Your report": the request id, if you made one, and a summary that names no address.
