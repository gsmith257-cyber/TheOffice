-- The account directory (docs/spec/07-security.md#provider-accounts-belong-to-the-owner): what the owner said of each
-- account at a provider, one row each time. The latest row of an account counts. A row with no business is the company's
-- account, or the owner's login at a provider where each business has its own (packages/core/connector/directory.ts).
create table account_directory (
	seq bigint generated always as identity primary key,
	entity text not null references entity,
	provider text not null check (provider ~ '^[a-z0-9][a-z0-9-]{0,59}$'),
	business text references business,
	-- Whether the owner can recover it: the login and its recovery address are the owner's, outside every agent's reach.
	recoverable boolean not null,
	owner_login text not null check (owner_login ~ '\S'),
	recovery_email text not null check (recovery_email ~ '\S'),
	-- What the machines sign in with, and where the vault keeps it: names, never a secret.
	machine_identity text not null check (machine_identity ~ '\S'),
	vault_refs text[] not null,
	renews_on date,
	confirmed_by text not null references role,
	confirmed_at timestamptz not null
);
create index account_directory_latest on account_directory (entity, provider, business, seq desc);

create function account_directory_owner() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if tg_op <> 'INSERT' then
		raise exception 'account_directory: a row never changes; the owner records a new one' using errcode = '55000';
	end if;
	if not exists (select from role where id = new.confirmed_by and name = 'owner') then
		raise exception 'account_directory: only the owner confirms an account (G-24)' using errcode = '23514';
	end if;
	if new.business is not null and not exists (select from business where id = new.business and entity = new.entity) then
		raise exception 'account_directory: % is no business of %', new.business, new.entity using errcode = '23514';
	end if;
	return new;
end $$;
create trigger account_directory_owner before insert or update or delete on account_directory for each row execute function account_directory_owner();
