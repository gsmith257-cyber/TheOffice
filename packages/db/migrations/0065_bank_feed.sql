set role office_owner;

-- The automatic bank feed (docs/spec/05-treasury.md#bank-feed, lead decision L121): the executor reads the entity's one
-- checking account at Mercury with the two reads of packages/connectors/mercury/manifest.json. The bank belongs to the
-- entity and to no business, so it is no connector row, and 0047's event_chain records its provider.called rows only
-- once tool_operation lists them.
insert into tool_operation (provider, operation) values
	('mercury', 'accounts.list'),
	('mercury', 'transactions.list');

-- Treasury reads the entity's open suspense items on every request it decides, control on every tick, and the watchdog on
-- every pass. Without an index each read scans every event of the entity: 1.6 ms at 7,300 events and 19 ms at 73,000, one
-- in a hundred of them a suspense item. With it, 0.2 ms and 2.2 ms. The index holds only the suspense events, by entity
-- and item, the newest first.
create index event_suspense on event (entity, (payload ->> 'item'), seq desc) where type in ('suspense.opened', 'suspense.cleared');
