set role office_owner;

-- The merchant processor's own records, as the executor received them (build plan PR-10). One row per verified
-- webhook event, keyed by the provider's event id, so a second delivery of an event changes nothing. Typed fields
-- only, never the raw body (G-25). A sale and a refund name their charge; a refund carries the charge's running
-- refund total; a payout carries what it paid out, each item read from the processor's balance transactions once the
-- processor reconciled it, from whichever of its two events said so first.
create table processor_event (
	connector text not null references connector,
	id text not null check (id ~ '^evt_[A-Za-z0-9]{1,64}$'),
	entity text not null references entity,
	business text not null references business,
	type text not null check (type in ('charge.succeeded', 'charge.refunded', 'payout.paid', 'payout.reconciliation_completed')),
	charge text check (charge ~ '^(ch|py)_[A-Za-z0-9]{1,64}$'),
	payout text check (payout ~ '^po_[A-Za-z0-9]{1,64}$'),
	amount_cents bigint not null check (amount_cents > 0),
	country text check (country ~ '^[A-Z]{2}$'),
	order_ref text check (order_ref ~ '^[A-Za-z0-9_-]{1,64}$'),
	occurred_at timestamptz not null,
	arrival_on date,
	items jsonb check (jsonb_typeof(items) = 'array'),
	received_at timestamptz not null default now(),
	primary key (connector, id),
	check ((type like 'payout.%') = (payout is not null and arrival_on is not null and items is not null)),
	check ((type like 'payout.%') = (charge is null))
);
create unique index processor_event_payout on processor_event (connector, payout) where payout is not null;
create index processor_event_charge on processor_event (connector, charge) where charge is not null;

-- What control posted from each processor event, once: the ledger entry, or none when the event brings nothing new,
-- and for a refund the charge's refund total after it.
create table processor_posting (
	connector text not null,
	event text not null,
	entry text unique references journal_entry,
	refunded_cents bigint check (refunded_cents > 0),
	primary key (connector, event),
	foreign key (connector, event) references processor_event
);

-- The holdbacks on each sale: the treasury obligation each one is, and when it releases. The obligation's closed_at
-- records the release. A refund closes the sale's refund holdback and opens one for what is left, so a sale may have
-- several refund holdbacks, at most one of them open.
create table holdback (
	obligation text primary key references obligation,
	connector text not null,
	sale text not null,
	kind text not null check (kind in ('refund', 'dispute')),
	releases_at timestamptz not null,
	foreign key (connector, sale) references processor_event
);

-- A bank line that a payout explains names it, so no second line takes the same payout.
alter table statement_line add column payout text;
alter table statement_line add constraint statement_line_payout unique (entity, payout);
alter table statement_line add constraint statement_line_one_record check (num_nonnulls(reservation, financing, payout) <= 1);

reset role;
