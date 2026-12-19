set role office_owner;

-- A faster append of many events (docs/spec/17-audit-and-transcripts.md#how-the-trail-resists-tampering), for the
-- detection pass's bound in build plan PR-12f: under 10 seconds with 10,000 open tasks. The pass that opens or
-- escalates 10,000 follow-ups appends 10,000 events, at about 130 microseconds each on a builder container, nearly
-- all of it per event in append_events(). Every event keeps its id, type, chain, seq, at, actor, policy_version,
-- payload, prev_hash and hash, in the same order.

-- event_hash() took about 60 of those 130 microseconds: it built the whole event as jsonb with event_json(), then
-- canonical_json() took it apart again, and as a SQL function that pins its search_path it was planned and run as a
-- statement on every call. This one writes the event's own members in their canonical order and calls
-- canonical_json() for the payload alone. Every event hashes to the same text as before: the members are 0001's event
-- columns, by code point, without prev_hash and hash; a text member prints as to_json() prints it, as canonical_json()
-- prints a string; at is event_json()'s UTC to the second; seq prints as an integer, and one that is not safe gets
-- canonical_json()'s refusal; and a null member is null.
create or replace function event_hash(e event) returns text language plpgsql stable parallel safe set search_path = public, pg_temp as $$
begin
	return encode(sha256(convert_to(e.prev_hash || E'\n'
		|| '{"actor":' || coalesce(to_json(e.actor)::text, 'null')
		|| ',"at":' || coalesce(to_json(to_char(e.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))::text, 'null')
		|| ',"business":' || coalesce(to_json(e.business)::text, 'null')
		|| ',"causation":' || coalesce(to_json(e.causation)::text, 'null')
		|| ',"chain":' || coalesce(to_json(e.chain)::text, 'null')
		|| ',"correlation":' || coalesce(to_json(e.correlation)::text, 'null')
		|| ',"entity":' || coalesce(to_json(e.entity)::text, 'null')
		|| ',"external_ref":' || coalesce(to_json(e.external_ref)::text, 'null')
		|| ',"id":' || coalesce(to_json(e.id)::text, 'null')
		|| ',"payload":' || public.canonical_json(e.payload)
		|| ',"policy_version":' || coalesce(to_json(e.policy_version)::text, 'null')
		|| ',"seq":' || coalesce(case when e.seq between -9007199254740991 and 9007199254740991 then e.seq::text end, public.canonical_json(to_jsonb(e.seq)))
		|| ',"type":' || coalesce(to_json(e.type)::text, 'null')
		|| '}', 'UTF8')), 'hex');
end $$;

-- 0036's append_events, with one change: it asks event_chain() once per type for the events that name no action
-- request, other than provider.called, and gives the answer to the rest of the list's events of that type. event_chain()
-- took about 15 microseconds an event. For such an event it reads only the type's row: whether the type needs an action
-- request, and whether it is an accounting type. A provider.called row's chain depends on its payload, and an action
-- request's on the request, so each of those is still asked about alone. A change to event_chain() that reads more of
-- such an event changes this function with it.
create or replace function append_events(p_entity text, p_policy_version text, p_ids text[], p_types text[], p_businesses text[], p_payloads jsonb[])
returns setof event language plpgsql security definer set search_path = public, pg_temp as $$
declare
	inserters jsonb;
	chains jsonb := '{}';
	e public.event;
	es public.event[];
	frozen boolean;
	n int := coalesce(cardinality(p_ids), 0);
	acc public.chain_head;
	gen public.chain_head;
begin
	if n <> coalesce(cardinality(p_types), 0) or n <> coalesce(cardinality(p_businesses), 0) or n <> coalesce(cardinality(p_payloads), 0) then
		raise exception 'append_events: the arrays differ in length' using errcode = '22023';
	end if;
	select w.frozen into frozen from public.write_freeze w for share;
	if frozen then
		raise exception 'append_events: writes are frozen' using errcode = '55000';
	end if;
	perform from public.chain_head order by chain collate "C" for update;
	select * into acc from public.chain_head where chain = 'accounting';
	select * into gen from public.chain_head where chain = 'general';
	select jsonb_object_agg(t.type, t.inserter) into inserters from public.event_type t where t.type = any(p_types);
	for i in 1 .. n loop
		if not coalesce(inserters ? p_types[i], false) then
			raise exception 'append_events: unknown event type %', p_types[i] using errcode = '22023';
		end if;
		if inserters ->> p_types[i] <> session_user then
			raise exception 'append_events: % may not insert %', session_user, p_types[i] using errcode = '42501';
		end if;
		if p_types[i] <> 'provider.called' and p_payloads[i] ->> 'action_request' is null then
			e.chain := chains ->> p_types[i];
			if e.chain is null then
				e.chain := public.event_chain(p_types[i], p_entity, p_businesses[i], p_payloads[i]);
				chains := chains || jsonb_build_object(p_types[i], e.chain);
			end if;
		else
			e.chain := public.event_chain(p_types[i], p_entity, p_businesses[i], p_payloads[i]);
		end if;
		if e.chain = 'accounting' then
			e.seq := acc.seq + 1;
			e.prev_hash := acc.hash;
		else
			e.seq := gen.seq + 1;
			e.prev_hash := gen.hash;
		end if;
		e.id := p_ids[i];
		e.type := p_types[i];
		e.at := date_trunc('second', clock_timestamp());
		e.entity := p_entity;
		e.business := p_businesses[i];
		e.actor := session_user;
		e.policy_version := p_policy_version;
		e.payload := p_payloads[i];
		e.hash := event_hash(e);
		es[i] := e;
		if e.chain = 'accounting' then
			acc.seq := e.seq;
			acc.hash := e.hash;
		else
			gen.seq := e.seq;
			gen.hash := e.hash;
		end if;
	end loop;
	insert into public.event select * from unnest(es);
	update public.chain_head h set seq = x.seq, hash = x.hash from (values (acc.chain, acc.seq, acc.hash), (gen.chain, gen.seq, gen.hash)) x(chain, seq, hash)
	where h.chain = x.chain and h.seq <> x.seq;
	return query select * from unnest(es);
end $$;

-- 0001's checks on an event's hash and prev_hash, as a length and a character class: '^[0-9a-f]{64}$' took about 5
-- microseconds a row, since the regex engine builds a state for each of the 64 places on every match. The same rows
-- pass: exactly 64 characters, each a digit or a to f.
alter table event
	drop constraint event_hash_check,
	drop constraint event_prev_hash_check,
	add constraint event_hash_check check (length(hash) = 64 and hash ~ '^[0-9a-f]*$'),
	add constraint event_prev_hash_check check (length(prev_hash) = 64 and prev_hash ~ '^[0-9a-f]*$');

reset role;
