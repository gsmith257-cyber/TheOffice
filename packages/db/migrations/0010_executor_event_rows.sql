set role office_owner;

-- The executor runs treasury's recheck, whose loader reads open suspense items from `event`
-- (docs/spec/07-security.md). Its column grant limits what it reads of a row, and these policies limit which rows:
-- office_executor sees suspense events only, and every other reader of `event` sees every row. The owner is not
-- subject to them, so append_event(), restore_events(), lock_chain_heads() and verify_chains(), which run as the
-- owner, read the whole log. That holds only while row security is not forced on the owner.
alter table event enable row level security;
create policy event_readers on event for select to office_control, office_console, office_audit using (true);
create policy event_executor_suspense on event for select to office_executor using (type in ('suspense.opened', 'suspense.cleared'));

reset role;
