set role office_owner;

-- The internal GitLab (docs/spec/18-venture-infrastructure.md#the-internal-gitlab, build plan PR-12h).

-- Every GitLab write runs under a capability: the adapter lists no write it may send without one, so each write's
-- provider.called row needs its action request (migration 0013). PR-12e adds the actions that carry them.
insert into capability_operation values
	('gitlab', 'projects.create'), ('gitlab', 'projects.archive'), ('gitlab', 'tokens.create'), ('gitlab', 'tokens.revoke'),
	('gitlab', 'runners.create'), ('gitlab', 'runners.delete');

-- The executor's applier checks again at the provider call (packages/control/infra/README.md). A change that check
-- stopped before any call went is withdrawn, so it is no longer in flight, and a retry starts the same row again.
alter table change_attempt add column withdrawn_at timestamptz(3);

-- A restarted executor counts a self-hosted tool's backup day from the last backup.finished it appended, so it reads
-- those rows (docs/spec/07-security.md). Its column grant still limits what it reads of one.
create policy event_executor_backups on event for select to office_executor using (type = 'backup.finished');

reset role;
