set role office_owner;

-- A treasury transaction must hold both chain heads before it locks a treasury row, and it knows which event it
-- appends only once the core has decided. So it calls this first. It takes the write freeze and the heads as
-- append_event() does, accounting first, and append_event() later in the same transaction finds them already held.
create function lock_chain_heads() returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare
	frozen boolean;
begin
	select w.frozen into frozen from public.write_freeze w for share;
	if frozen then
		raise exception 'lock_chain_heads: writes are frozen' using errcode = '55000';
	end if;
	perform from public.chain_head order by chain collate "C" for update;
end $$;

-- The cash terms of one entity's treasury, as packages/core/treasury keeps them in its State.
-- Every treasury transaction locks this row after lock_chain_heads(), so one entity's treasury changes one at a time.
create table treasury (
	entity text primary key references entity,
	cleared_cents bigint not null default 0,
	reserve_share_cents bigint not null default 0 check (reserve_share_cents >= 0),
	limit_basis_cents bigint not null default 0 check (limit_basis_cents >= 0),
	feed_as_of timestamptz(3)
);

create table envelope (
	entity text not null references treasury,
	category text not null check (category in ('tools', 'research', 'pilot', 'unallocated')),
	remaining_cents bigint not null default 0 check (remaining_cents >= 0),
	cut_cents bigint not null default 0 check (cut_cents >= 0),
	primary key (entity, category)
);

-- Each treasury input's idempotency key, spent once whatever its outcome, and the event that records the outcome:
-- the input's own type when applied, treasury.rejected when rejected. Treasury reads it to find a duplicate.
create table treasury_key (
	entity text not null references treasury,
	id text not null,
	event text not null references event,
	primary key (entity, id)
);

alter table ceiling add column experiment text references experiment;
alter table ceiling add column vendor text;
alter table ceiling add check ((kind = 'experiment_loss') = (experiment is not null));
alter table ceiling add check ((kind = 'vendor') = (vendor is not null));

alter table subscription add column monthly_cents bigint not null check (monthly_cents > 0);
alter table subscription add column min_term_months integer not null check (min_term_months >= 0);

-- A subscription reserves one row per month of its horizon, all under the action request that approved it.
alter table reservation add column business text not null references business;
alter table reservation add column vendor text not null;
alter table reservation add column category text not null check (category in ('tools', 'research', 'pilot', 'unallocated'));
alter table reservation add column approver text not null check (approver in ('gm', 'director', 'ceo', 'standing', 'owner'));
alter table reservation add column ceilings text[] not null;
alter table reservation add column requested_at timestamptz(3) not null;
alter table reservation add column subscription text references subscription;
alter table reservation add column month integer check (month > 0);
alter table reservation add check ((subscription is null) = (month is null));
alter table reservation add unique (subscription, month);
alter table reservation drop constraint reservation_action_request_key;
create unique index reservation_one_per_purchase on reservation (action_request) where subscription is null;
-- Treasury checks that an action request has no reservation yet before it reserves.
create index reservation_action_request on reservation (action_request);
