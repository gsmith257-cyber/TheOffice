do $$
begin
	if not exists (select from pg_roles where rolname = 'office_owner') then
		create role office_owner;
	end if;
	alter role office_owner nologin nocreatedb nocreaterole noinherit;
	-- Only a superuser may name these three, so a run names them only to take one away.
	if exists (select from pg_roles where rolname = 'office_owner' and (rolsuper or rolreplication or rolbypassrls)) then
		alter role office_owner nosuperuser noreplication nobypassrls;
	end if;
end $$;
grant create on schema public to office_owner;
set role office_owner;

create function is_id(v text, prefix text) returns boolean language sql immutable parallel safe set search_path = public, pg_temp
return v ~ ('^' || prefix || '_[0-9A-HJKMNP-TV-Z]{26}$');

create table entity (
	id text primary key check (is_id(id, 'ent')),
	name text not null
);

create table business (
	id text primary key check (is_id(id, 'biz')),
	entity text not null references entity,
	name text not null,
	state text not null default 'incubating' check (state in ('incubating', 'operating', 'watch', 'turnaround', 'winding_down', 'commercially_closed', 'financially_closed'))
);

create table environment (
	id text primary key check (is_id(id, 'env')),
	business text not null references business,
	kind text not null check (kind in ('dev', 'prod')),
	unique (business, kind)
);

create table policy_version (
	id text primary key check (is_id(id, 'pol')),
	entity text not null references entity,
	version integer not null check (version > 0),
	document jsonb not null,
	signature text not null,
	unique (entity, version)
);

create table role (
	id text primary key check (is_id(id, 'role')),
	business text references business,
	name text not null
);

create table delegation (
	id text primary key check (is_id(id, 'dlg')),
	role text not null references role,
	kind text not null,
	scope jsonb not null,
	limits jsonb not null,
	version integer not null check (version > 0),
	signature text not null
);

create table task_type (
	id text primary key check (is_id(id, 'tty')),
	name text not null unique,
	automation_level text not null
);

create table task (
	id text primary key check (is_id(id, 'task')),
	business text references business,
	task_type text not null references task_type,
	owner_role text not null references role,
	parent text references task,
	deadline timestamptz not null,
	state text not null default 'open' check (state in ('open', 'claimed', 'waiting', 'done', 'failed', 'cancelled'))
);

create table agent_run (
	id text primary key check (is_id(id, 'run')),
	task text references task,
	role text not null references role,
	started_at timestamptz not null default now(),
	finished_at timestamptz,
	transcript_sha256 text check (transcript_sha256 ~ '^[0-9a-f]{64}$')
);

create function agent_run_is_final() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	raise exception 'agent_run %: a finished run cannot change', old.id using errcode = '55000';
end $$;

create trigger agent_run_final before update on agent_run
for each row when (old.finished_at is not null) execute function agent_run_is_final();

create table action_request (
	id text primary key check (is_id(id, 'req')),
	task text not null references task,
	requester text not null references role,
	digest text not null check (digest ~ '^[0-9a-f]{64}$'),
	action jsonb not null,
	state text not null default 'pending_approval' check (state in ('pending_approval', 'approved', 'rejected', 'returned', 'expired', 'ready', 'executing', 'succeeded', 'failed', 'ambiguous')),
	unique (id, requester, digest)
);

create table standing_authorization (
	id text primary key check (is_id(id, 'sta')),
	entity text not null references entity,
	caps jsonb not null,
	expires_at timestamptz not null,
	signature text not null
);

create table decision (
	id text primary key check (is_id(id, 'dec')),
	action_request text not null,
	requester text not null,
	digest text not null,
	approver text not null references role,
	outcome text not null check (outcome in ('approved', 'rejected', 'returned')),
	standing_authorization text references standing_authorization,
	decided_at timestamptz not null default now(),
	foreign key (action_request, requester, digest) references action_request (id, requester, digest),
	constraint approver_is_not_requester check (approver <> requester)
);

create table capability (
	id text primary key check (is_id(id, 'cap')),
	action_request text not null unique references action_request,
	nonce text not null unique,
	expires_at timestamptz not null,
	claimed_at timestamptz
);

create table ceiling (
	id text primary key check (is_id(id, 'cel')),
	business text not null references business,
	kind text not null check (kind in ('tranche', 'experiment_loss', 'vendor')),
	limit_cents bigint not null check (limit_cents >= 0),
	used_cents bigint not null default 0 check (used_cents >= 0)
);

create table reservation (
	id text primary key check (is_id(id, 'res')),
	action_request text not null unique references action_request,
	amount_cents bigint not null check (amount_cents > 0),
	state text not null default 'open' check (state in ('open', 'settled', 'released')),
	settled_cents bigint check (settled_cents >= 0)
);

create table obligation (
	id text primary key check (is_id(id, 'obl')),
	entity text not null references entity,
	business text references business,
	kind text not null,
	amount_cents bigint not null check (amount_cents > 0),
	due_on date,
	closed_at timestamptz
);

create table external_transaction (
	id text primary key check (is_id(id, 'txn')),
	entity text not null references entity,
	provider text not null,
	provider_ref text not null,
	amount_cents bigint not null,
	posted_at timestamptz,
	unique (provider, provider_ref)
);

create table receipt (
	id text primary key check (is_id(id, 'rcp')),
	action_request text not null references action_request,
	capability text not null references capability,
	result jsonb not null,
	recorded_at timestamptz not null default now()
);

create table compliance_case (
	id text primary key check (is_id(id, 'case')),
	business text references business,
	state text not null default 'open' check (state in ('open', 'referred', 'decided')),
	review_on date
);

create table hold (
	id text primary key check (is_id(id, 'hold')),
	scope text not null check (scope in ('action_class', 'connector', 'business', 'entity', 'portfolio')),
	scope_ref text,
	class text not null,
	placed_by text not null,
	released_at timestamptz
);

create table connector (
	id text primary key check (is_id(id, 'con')),
	business text not null references business,
	provider text not null,
	state text not null default 'proposed' check (state in ('proposed', 'approved', 'tested', 'live', 'revoked'))
);

create table experiment (
	id text primary key check (is_id(id, 'exp')),
	business text not null references business,
	hypothesis text not null
);

create table evaluation (
	id text primary key check (is_id(id, 'evl')),
	subject text not null
);

create table owner_exception (
	id text primary key check (is_id(id, 'ox')),
	business text references business,
	deadline timestamptz not null,
	cleared_at timestamptz
);

create table cycle_run (
	id text primary key check (is_id(id, 'cyc')),
	loop text not null,
	planned_at timestamptz not null
);

create table improvement_item (
	id text primary key check (is_id(id, 'imp')),
	metric text not null
);

create table staffing_request (
	id text primary key check (is_id(id, 'stf')),
	business text references business,
	requester text not null references role
);

create table objective (
	id text primary key check (is_id(id, 'obj')),
	business text references business,
	deadline date not null
);

create table key_result (
	id text primary key check (is_id(id, 'kr')),
	objective text not null references objective,
	metric text not null,
	target bigint not null,
	deadline date not null
);

create table ticket (
	id text primary key check (is_id(id, 'tkt')),
	business text not null references business,
	owner_role text not null references role,
	severity text not null
);

create table change_plan (
	id text primary key check (is_id(id, 'chg')),
	business text references business,
	requester text not null references role
);

create table followup (
	id text primary key check (is_id(id, 'fup')),
	task text references task,
	acting_role text not null references role
);

create table library_item (
	id text primary key check (is_id(id, 'lib')),
	name text not null
);

create table provisioning_plan (
	id text primary key check (is_id(id, 'prv')),
	business text not null references business
);

create table subscription (
	id text primary key check (is_id(id, 'sub')),
	business text not null references business,
	owner_role text not null references role,
	renews_on date
);

create table event_type (
	type text primary key check (type ~ '^[a-z_]+(\.[a-z_]+)+$'),
	inserter name not null,
	accounting boolean not null,
	needs_action_request boolean not null,
	check (not (accounting and needs_action_request))
);

create table action_kind (
	kind text primary key check (kind ~ '^[a-z_]+(\.[a-z_]+)*$'),
	money_rail boolean not null
);

create table write_freeze (
	only_row boolean primary key default true check (only_row),
	frozen boolean not null default false
);
insert into write_freeze default values;

create table event (
	id text primary key check (is_id(id, 'evt')),
	chain text not null check (chain in ('accounting', 'general')),
	seq bigint not null check (seq > 0),
	type text not null references event_type,
	at timestamptz(0) not null,
	entity text not null references entity,
	business text references business,
	actor text not null,
	correlation text check (is_id(correlation, 'task') or is_id(correlation, 'case')),
	causation text check (is_id(causation, 'evt')),
	policy_version text not null references policy_version,
	external_ref text,
	payload jsonb not null,
	prev_hash text not null check (prev_hash ~ '^[0-9a-f]{64}$'),
	hash text not null unique check (hash ~ '^[0-9a-f]{64}$'),
	unique (chain, seq)
);

create table chain_head (
	chain text primary key check (chain in ('accounting', 'general')),
	seq bigint not null check (seq >= 0),
	hash text not null check (hash ~ '^[0-9a-f]{64}$')
);
insert into chain_head values ('accounting', 0, repeat('0', 64)), ('general', 0, repeat('0', 64));

create function event_is_append_only() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	raise exception 'event is append-only: % refused', tg_op using errcode = '55000';
end $$;

create trigger event_append_only before update or delete or truncate on event
for each statement execute function event_is_append_only();

create function canonical_json(v jsonb) returns text language plpgsql immutable parallel safe set search_path = public, pg_temp as $$
begin
	case jsonb_typeof(v)
	when 'object' then
		return '{' || coalesce((select string_agg(to_json(k)::text || ':' || public.canonical_json(v -> k), ',' order by k collate "C") from jsonb_object_keys(v) k), '') || '}';
	when 'array' then
		return '[' || coalesce((select string_agg(public.canonical_json(x), ',' order by i) from jsonb_array_elements(v) with ordinality a(x, i)), '') || ']';
	when 'number' then
		if v::numeric <> trunc(v::numeric) or abs(v::numeric) > 9007199254740991 then
			raise exception 'canonical_json: % is not a safe integer', v using errcode = '22023';
		end if;
		return trunc(v::numeric)::text;
	when 'string' then
		return to_json(v #>> '{}')::text;
	when 'boolean' then
		return v::text;
	else
		return 'null';
	end case;
end $$;

create function event_json(e event) returns jsonb language sql stable parallel safe set search_path = public, pg_temp
return to_jsonb(e) || jsonb_build_object('at', to_char(e.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'));

create function event_hash(e event) returns text language sql stable parallel safe set search_path = public, pg_temp
return encode(sha256(convert_to(e.prev_hash || E'\n' || canonical_json(event_json(e) - 'prev_hash' - 'hash'), 'UTF8')), 'hex');

create function event_chain(p_type text, p_entity text, p_business text, p_payload jsonb) returns text language plpgsql stable set search_path = public, pg_temp as $$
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
		if t.needs_action_request then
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

create function append_event(
	p_id text,
	p_type text,
	p_entity text,
	p_business text,
	p_policy_version text,
	p_payload jsonb,
	p_role_id text default null,
	p_correlation text default null,
	p_causation text default null,
	p_external_ref text default null
) returns event language plpgsql security definer set search_path = public, pg_temp as $$
declare
	t public.event_type;
	e public.event;
	frozen boolean;
begin
	if p_role_id is not null and not is_id(p_role_id, 'role') then
		raise exception 'append_event: % is not a role id', p_role_id using errcode = '22023';
	end if;
	select * into t from public.event_type where type = p_type;
	if not found then
		raise exception 'append_event: unknown event type %', p_type using errcode = '22023';
	end if;
	if t.inserter <> session_user then
		raise exception 'append_event: % may not insert %', session_user, p_type using errcode = '42501';
	end if;
	select w.frozen into frozen from public.write_freeze w for share;
	if frozen then
		raise exception 'append_event: writes are frozen' using errcode = '55000';
	end if;
	e.chain := public.event_chain(p_type, p_entity, p_business, p_payload);
	update public.chain_head set seq = seq + 1 where chain = e.chain returning seq, hash into e.seq, e.prev_hash;
	e.id := p_id;
	e.type := p_type;
	e.at := date_trunc('second', clock_timestamp());
	e.entity := p_entity;
	e.business := p_business;
	e.actor := concat_ws('@', p_role_id, session_user);
	e.correlation := p_correlation;
	e.causation := p_causation;
	e.policy_version := p_policy_version;
	e.external_ref := p_external_ref;
	e.payload := p_payload;
	e.hash := event_hash(e);
	insert into public.event select e.*;
	update public.chain_head set hash = e.hash where chain = e.chain;
	return e;
end $$;

create function restore_events(p_events jsonb) returns bigint language plpgsql security definer set search_path = public, pg_temp as $$
declare
	r public.event;
	t public.event_type;
	head public.chain_head;
	frozen boolean;
	n bigint := 0;
begin
	if session_user <> 'office_audit' then
		raise exception 'restore_events: % may not restore events', session_user using errcode = '42501';
	end if;
	select w.frozen into frozen from public.write_freeze w for share;
	if not frozen then
		raise exception 'restore_events: writes are open' using errcode = '55000';
	end if;
	for r in select * from jsonb_populate_recordset(null::public.event, p_events) order by chain, seq loop
		select * into head from public.chain_head where chain = r.chain for update;
		if not found then
			raise exception 'restore_events: % names no chain', r.id using errcode = '22023';
		end if;
		select * into t from public.event_type where type = r.type;
		if not found then
			raise exception 'restore_events: % has unknown event type %', r.id, r.type using errcode = '22023';
		end if;
		if r.chain is distinct from public.event_chain(r.type, r.entity, r.business, r.payload) then
			raise exception 'restore_events: % is on the % chain, and its type and payload put it on the other', r.id, r.chain using errcode = '22023';
		end if;
		if r.actor is distinct from t.inserter and not (is_id(split_part(r.actor, '@', 1), 'role') and r.actor = split_part(r.actor, '@', 1) || '@' || t.inserter) then
			raise exception 'restore_events: % has actor %, and % is inserted by %', r.id, r.actor, r.type, t.inserter using errcode = '22023';
		end if;
		if r.at > clock_timestamp() or r.at < (select at from public.event where chain = r.chain and seq = head.seq) then
			raise exception 'restore_events: % has at %, which is in the future or before the % chain head', r.id, r.at, r.chain using errcode = '22023';
		end if;
		if r.seq is distinct from head.seq + 1 then
			raise exception 'restore_events: % has seq %, and the % chain is at seq %', r.id, r.seq, r.chain, head.seq using errcode = '22023';
		end if;
		if r.prev_hash is distinct from head.hash then
			raise exception 'restore_events: % does not link to the % chain head', r.id, r.chain using errcode = '22023';
		end if;
		if r.hash is distinct from event_hash(r) then
			raise exception 'restore_events: the hash of % is not the hash of its fields', r.id using errcode = '22023';
		end if;
		insert into public.event select r.*;
		update public.chain_head set seq = r.seq, hash = r.hash where chain = r.chain;
		n := n + 1;
	end loop;
	return n;
end $$;

create function verify_chains() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
	head public.chain_head;
	e public.event;
	n bigint;
	prev text;
begin
	for head in select * from public.chain_head order by chain loop
		n := 0;
		prev := repeat('0', 64);
		for e in select * from public.event where chain = head.chain order by seq loop
			n := n + 1;
			if e.seq <> n or e.prev_hash <> prev or e.hash <> event_hash(e) then
				raise exception 'write_freeze: the % chain breaks at seq %', head.chain, e.seq using errcode = 'XX001';
			end if;
			prev := e.hash;
		end loop;
		if head.seq <> n or head.hash <> prev then
			raise exception 'write_freeze: the % chain head is not its last event', head.chain using errcode = 'XX001';
		end if;
	end loop;
	return new;
end $$;

create trigger write_freeze_verifies before update on write_freeze
for each row when (old.frozen and not new.frozen) execute function verify_chains();

create table journal_entry (
	id text primary key check (is_id(id, 'jnl')),
	entity text not null references entity,
	effective_on date not null,
	period text not null check (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	source_event text not null references event,
	policy_version text not null references policy_version,
	memo text not null
);

create table posting (
	entry text not null references journal_entry,
	line smallint not null check (line > 0),
	account text not null,
	business text references business,
	amount_cents bigint not null check (amount_cents <> 0),
	primary key (entry, line)
);

create function journal_entry_balances() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	entry_id text := coalesce(to_jsonb(new) ->> 'entry', to_jsonb(new) ->> 'id', to_jsonb(old) ->> 'entry');
	n bigint;
	total numeric;
begin
	select count(*), sum(amount_cents) into n, total from public.posting where entry = entry_id;
	if n < 2 then
		raise exception 'journal entry % has % postings, and needs at least two', entry_id, n using errcode = '23514';
	end if;
	if total <> 0 then
		raise exception 'journal entry % does not balance: its postings sum to % cents', entry_id, total using errcode = '23514';
	end if;
	return null;
end $$;

create constraint trigger posting_balances after insert or update or delete on posting
deferrable initially deferred for each row execute function journal_entry_balances();

create constraint trigger journal_entry_has_postings after insert on journal_entry
deferrable initially deferred for each row execute function journal_entry_balances();

reset role;
