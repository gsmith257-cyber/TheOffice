set role office_owner;

-- The effective time the owner signed with each policy version. control records a version only when it takes effect
-- after the latest one, so a replayed earlier version is refused and cannot roll the policy back
-- (docs/spec/05-treasury.md#owner-settings). Versions recorded before this column have none.
alter table policy_version add column effective_at timestamptz(3);

reset role;
