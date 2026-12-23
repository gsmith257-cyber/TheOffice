set role office_owner;

-- L126: the records an agent makes with submit reach every operation the spec gives a role.
-- A venture move that two roles sign is proposed by the first and decided by the second
-- (docs/spec/03-domain-model.md#venture-lifecycle). control writes the proposal, which moves nothing. grants.json
-- names the event's writer.
create index event_move_proposed on event (business, seq) where type = 'venture.move_proposed';
