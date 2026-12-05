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

-- The provider operations only a capability may call: each moves money or changes what a customer is billed. A
-- provider.called row with no action request may name none of them, in any letter case, and no capability or nonce,
-- so every provider call a capability covers belongs to its action request, and a refund's lands in the accounting
-- chain with it (docs/spec/17-audit-and-transcripts.md). A read, or a hosted checkout, which moves no money, records
-- without one. A row the rule cannot classify needs one too: an operation that is not a plain name, or a connector
-- that is missing or unknown. The processor's tests check this list against every connector manifest.
create table capability_operation (
	provider text not null,
	operation text not null,
	primary key (provider, operation)
);
insert into capability_operation values ('stripe', 'pause'), ('stripe', 'refund'), ('stripe', 'void_invoice');

-- G-19: a runbook kind is several calls its adapter plans in rounds. Each stop runbook kind is one, and so is
-- billing.resume, which owner.resume opens for each billing pause a stop left (docs/spec/07-security.md#the-owner-stop).
-- It is owner-approved and not a stop runbook kind, so a stop still in force blocks it. One pause has at most one live
-- resume, so a second owner.resume over the same business opens none.
alter table action_kind add column runbook boolean not null default false;
update action_kind set runbook = true where stop_runbook;
insert into action_kind (kind, money_rail, permission, effect, standing_cover, approval, approvers, stop_runbook, rail, runbook) values
	('billing.resume', false, 'data', 'external', false, 'all', '{owner}', false, null, true);
create unique index action_request_one_resume on action_request ((action ->> 'pause'))
where action ->> 'kind' = 'billing.resume' and state not in ('rejected', 'returned', 'expired', 'failed');

create or replace function event_chain(p_type text, p_entity text, p_business text, p_payload jsonb) returns text language plpgsql stable set search_path = public, pg_temp as $$
declare
	t public.event_type;
	req text := p_payload ->> 'action_request';
	r record;
begin
	select * into t from public.event_type where type = p_type;
	if not found then
		raise exception 'unknown event type %', p_type using errcode = '22023';
	end if;
	if req is null then
		if t.needs_action_request or (p_type = 'provider.called' and (p_payload ? 'capability' or p_payload ? 'nonce'
			or jsonb_typeof(p_payload -> 'operation') is distinct from 'string' or (p_payload ->> 'operation') !~ '^[A-Za-z0-9_.-]{1,64}$'
			or not exists (select from public.connector c where c.id = p_payload ->> 'connector')
			or exists (
				select from public.capability_operation o join public.connector c on c.provider = o.provider
				where c.id = p_payload ->> 'connector' and lower(o.operation) = lower(p_payload ->> 'operation')
			))) then
			raise exception '% needs an action_request in its payload', p_type using errcode = '22023';
		end if;
		return case when t.accounting then 'accounting' else 'general' end;
	end if;
	select tk.business, b.entity, coalesce(k.money_rail, false) as money_rail into r
	from public.action_request q
	join public.task tk on tk.id = q.task
	left join public.business b on b.id = tk.business
	left join public.action_kind k on k.kind = q.action ->> 'kind'
	where q.id = req;
	if not found then
		raise exception 'action request % does not exist', req using errcode = '22023';
	end if;
	if r.business is distinct from p_business or r.entity <> p_entity then
		raise exception 'action request % belongs to business % of entity %, not business % of entity %', req, r.business, r.entity, p_business, p_entity using errcode = '22023';
	end if;
	return case when t.accounting or r.money_rail then 'accounting' else 'general' end;
end $$;

reset role;
