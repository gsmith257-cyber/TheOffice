set role office_owner;

-- The cash terms of one entity's treasury, as packages/core/treasury keeps them in its State.
-- Every treasury transaction locks this row after append_event(), so one entity's treasury changes one at a time.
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

-- Each treasury input's idempotency key, spent once whatever its outcome.
create table treasury_key (
	entity text not null references treasury,
	id text not null,
	outcome text not null,
	event text references event,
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

-- The core's bank-feed, obligation and ceiling inputs go on the accounting chain, at the operator's decision.
insert into event_type (type, inserter, accounting, needs_action_request) values
	('ceiling.set', 'office_control', true, false),
	('debit.unmatched', 'office_control', true, false),
	('deposit.cleared', 'office_control', true, false),
	('feed.synced', 'office_control', true, false),
	('obligation.cancelled', 'office_control', true, false),
	('obligation.opened', 'office_control', true, false),
	('obligation.paid', 'office_control', true, false);
