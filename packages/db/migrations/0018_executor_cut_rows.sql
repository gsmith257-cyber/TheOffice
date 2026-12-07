set role office_owner;

-- The processor's receiver records a payout's items cut as backfill.truncated once per event and payout, however often
-- a webhook or a backfill meets it again, so office_executor reads the backfill.truncated rows it appends
-- (docs/spec/07-security.md). It changes no row; its column grant still limits what it reads of one.
create policy event_executor_truncated on event for select to office_executor using (type = 'backfill.truncated');

reset role;
