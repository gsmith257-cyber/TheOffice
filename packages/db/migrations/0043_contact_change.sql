-- G-23's contact change as its own action kind (docs/spec/04-authority.md#data-flow-table): a customer's new address,
-- recorded pending in customer_contact until the customer confirms it through the old one. control records it on the
-- approval, so the kind is internal and gets no capability. packages/core/authority/kinds.ts holds the same row.
insert into action_kind (kind, money_rail, permission, effect, standing_cover, approval, approvers, stop_runbook, rail, runbook) values
	('customer.change_contact', false, 'data', 'internal', false, 'routed', null, false, null, false);
