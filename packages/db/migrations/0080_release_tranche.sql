set role office_owner;

-- G-19: the kind of an operating venture's next tranche, as packages/core/authority/kinds.ts holds it. Its GM asks and
-- the CEO alone decides (docs/spec/10-research-and-ventures.md#the-next-tranche).
insert into action_kind (kind, money_rail, permission, effect, standing_cover, approval, approvers, stop_runbook, rail, runbook) values
	('venture.release_tranche', false, 'spend', 'internal', false, 'all', '{ceo}', false, null, false);
