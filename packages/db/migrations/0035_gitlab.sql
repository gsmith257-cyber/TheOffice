set role office_owner;

-- The internal GitLab (docs/spec/18-venture-infrastructure.md#the-internal-gitlab, build plan PR-12h).

-- Every GitLab write runs under a capability: the adapter lists no write it may send without one, so each write's
-- provider.called row needs its action request (migration 0013). PR-12e adds the actions that carry them.
insert into capability_operation values
	('gitlab', 'projects.create'), ('gitlab', 'projects.archive'), ('gitlab', 'tokens.create'), ('gitlab', 'tokens.revoke'),
	('gitlab', 'runners.create'), ('gitlab', 'runners.delete');

reset role;
