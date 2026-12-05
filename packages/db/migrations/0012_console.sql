set role office_owner;

-- The effective time the owner signed with each policy version. control records a version only when it takes effect
-- after the latest one, so a replayed earlier version is refused and cannot roll the policy back
-- (docs/spec/05-treasury.md#owner-settings). Versions recorded before this column have none.
alter table policy_version add column effective_at timestamptz(3);

-- The owner's passkeys (docs/spec/07-security.md#the-owners-signature). Each row is an owner-signed document: an
-- enrollment, which the owner key or an enrolled passkey signed, or a removal. Nothing updates a row; control reads
-- them in `seq` order and checks every signature again (passkeysOf in packages/core/authority/signed.ts).
create table owner_passkey (
	seq bigint generated always as identity primary key,
	entity text not null references entity,
	credential_id text not null,
	act text not null check (act in ('enrolled', 'removed')),
	document text not null,
	unique (entity, credential_id, act)
);

reset role;
