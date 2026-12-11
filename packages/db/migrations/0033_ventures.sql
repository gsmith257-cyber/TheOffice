set role office_owner;

-- Build plan PR-15b: the venture lifecycle (docs/spec/03-domain-model.md#venture-lifecycle), gates G-42 and G-43.
-- packages/control/ventures records each move here with its venture.transitioned event, in one transaction, after the
-- guards in packages/core/ventures pass. The trigger below refuses a state change that has no transition row in the
-- same transaction, and checks again what the database can read: the table, the watch evaluation, holds, the CEO's
-- wind-down request and the dispute window.

-- G-44: the metric registry (packages/core/metrics) fills the metric table with the data dictionary's names, which are
-- dotted, as `venture.contribution` (docs/spec/12-metrics-and-office.md#data-dictionary-entry).
alter table metric drop constraint metric_name_check;
alter table metric add constraint metric_name_check check (name ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$' and length(name) <= 64);

-- G-42: each evaluation of the automatic trigger, with the windows and the payment feed it read.
create table venture_evaluation (
	business text not null references business,
	evaluated_at timestamptz not null,
	verdict text not null check (verdict in ('watch', 'low_volume', 'data_incident', 'none')),
	reason text check (reason in ('stale_feed', 'missing_feed', 'operational_miss', 'refund_rate', 'contribution', 'unsampled_window')),
	feed_as_of timestamptz,
	windows jsonb not null check (jsonb_typeof(windows) = 'array'),
	check ((verdict = 'none') = (reason is null)),
	check ((verdict = 'data_incident') = (reason in ('stale_feed', 'missing_feed'))),
	primary key (business, evaluated_at)
);

-- A watch venture's recovery experiment: dated, with a spend ceiling (a treasury ceiling on its experiment) and exit
-- thresholds. The director authorizes it, and it moves the venture to turnaround.
create table venture_recovery (
	experiment text primary key references experiment,
	business text not null references business,
	authorized_by text not null references role,
	authorized_at timestamptz not null,
	deadline timestamptz not null check (deadline > authorized_at),
	spend_ceiling_cents bigint not null check (spend_ceiling_cents > 0),
	exit_contribution_cents bigint not null,
	exit_refund_rate_bps integer not null check (exit_refund_rate_bps between 0 and 10000)
);

-- Every move of a venture, write-once. A move into winding_down names the CEO's approved venture.wind_down request;
-- financially_closed names both the Controller and Compliance.
create table venture_transition (
	id bigint generated always as identity primary key,
	business text not null references business,
	from_state text not null,
	event text not null,
	to_state text not null,
	decided_by text references role,
	verified_by text references role,
	evaluated_at timestamptz,
	request text references action_request,
	recovery text references venture_recovery,
	at timestamptz not null,
	tx bigint not null default txid_current(),
	foreign key (business, evaluated_at) references venture_evaluation,
	check ((event = 'watch_triggered') = (evaluated_at is not null)),
	check ((event = 'watch_triggered') = (decided_by is null)),
	check ((to_state = 'winding_down') = (request is not null)),
	check ((event = 'recovery_authorized') = (recovery is not null)),
	check ((event = 'financially_closed') = (verified_by is not null)),
	check (verified_by <> decided_by)
);
create index venture_transition_business on venture_transition (business, id);

create function venture_state_rules() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	t public.venture_transition;
	days integer;
	last_sale timestamptz;
begin
	select * into t from public.venture_transition where business = new.id and tx = txid_current() order by id desc limit 1;
	if not found or t.from_state <> old.state or t.to_state <> new.state then
		raise exception 'business %: a venture moves from % to % only with its transition record (G-42, G-43)', new.id, old.state, new.state using errcode = '23514';
	end if;
	if (t.from_state, t.event, t.to_state) not in (
		('incubating', 'launched', 'operating'), ('incubating', 'pilot_failed', 'winding_down'),
		('operating', 'watch_triggered', 'watch'), ('watch', 'recovered', 'operating'), ('watch', 'recovery_authorized', 'turnaround'),
		('watch', 'no_testable_cause', 'winding_down'), ('turnaround', 'exit_met', 'operating'), ('turnaround', 'turnaround_failed', 'winding_down'),
		('operating', 'thesis_falsified', 'winding_down'), ('watch', 'thesis_falsified', 'winding_down'),
		('winding_down', 'commercially_closed', 'commercially_closed'), ('commercially_closed', 'financially_closed', 'financially_closed')
	) then
		raise exception 'business %: no transition % from % to % (docs/spec/03-domain-model.md#venture-lifecycle)', new.id, t.event, old.state, new.state using errcode = '23514';
	end if;
	if t.event = 'watch_triggered' and not exists (select from public.venture_evaluation where business = new.id and evaluated_at = t.evaluated_at and verdict = 'watch') then
		raise exception 'business %: operating moves to watch only from a watch evaluation (G-42)', new.id using errcode = '23514';
	end if;
	-- docs/spec/03-domain-model.md#holds: under a hold a venture can still move to winding_down, and nowhere else.
	if new.state <> 'winding_down' and exists (
		select from public.hold h where h.released_at is null
		and (h.scope = 'portfolio' or (h.scope = 'entity' and h.scope_ref = new.entity) or (h.scope = 'business' and h.scope_ref = new.id))
	) then
		raise exception 'business %: a hold stops every move but winding_down (docs/spec/03-domain-model.md#holds)', new.id using errcode = '23514';
	end if;
	if new.state = 'winding_down' and not exists (
		select from public.action_request q join public.task k on k.id = q.task
		where q.id = t.request and k.business = new.id and q.action ->> 'kind' = 'venture.wind_down' and q.state in ('approved', 'ready', 'executing', 'succeeded')
	) then
		raise exception 'business %: a wind-down needs the CEO''s approved venture.wind_down (docs/spec/04-authority.md)', new.id using errcode = '23514';
	end if;
	-- G-43: the dispute window runs the treasury policy's dispute_days from the last sale.
	if new.state = 'financially_closed' then
		select (document -> 'holdbacks' ->> 'dispute_days')::integer into days from public.policy_version where entity = new.entity order by version desc limit 1;
		select max(occurred_at) into last_sale from public.processor_event where business = new.id and type = 'charge.succeeded';
		if last_sale is not null and (days is null or now() < last_sale + make_interval(days => days)) then
			raise exception 'business %: dispute_window_open until % (G-43)', new.id, last_sale + make_interval(days => coalesce(days, 0)) using errcode = '23514';
		end if;
	end if;
	return new;
end $$;
create trigger venture_state_rules before update of state on business for each row when (old.state is distinct from new.state) execute function venture_state_rules();

reset role;
