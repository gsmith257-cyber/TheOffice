set role office_owner;

-- A faster append_events() (docs/spec/17-audit-and-transcripts.md#how-the-trail-resists-tampering), for the watchdog
-- pass's bound in build plan PR-09a: under 10 seconds with 10,000 open tasks, with every hook of the pass set. The pass
-- that raises 10,000 alerts and opens 10,000 follow-ups appended about 20,800 events at about 0.45 ms each. Half of
-- that was the hash, and nearly all the rest was one insert statement per event and a read of event_type per event.
-- Every event keeps its id, type, chain, seq, at, actor, policy_version, payload, prev_hash and hash, in the same order.

-- Canonical JSON as 0001 defines it, with the same text for every value: an object's or array's string, boolean and
-- null members print as jsonb prints them, which escapes a string as to_json() does, and its integers as trunc() does.
-- Only nested objects and arrays, and numbers that are not safe integers, call the function again, and that call
-- raises the same error for the same number. 0001 called the function once per member, and each call of a function
-- that pins its search_path sets the path and restores it.
create or replace function canonical_json(v jsonb) returns text language plpgsql immutable parallel safe set search_path = public, pg_temp as $$
begin
	case jsonb_typeof(v)
	when 'object' then
		return '{' || coalesce((select string_agg(to_json(k)::text || ':' || case jsonb_typeof(x)
			when 'object' then public.canonical_json(x)
			when 'array' then public.canonical_json(x)
			when 'number' then case when x::numeric = trunc(x::numeric) and abs(x::numeric) <= 9007199254740991 then trunc(x::numeric)::text else public.canonical_json(x) end
			else x::text end, ',' order by k collate "C") from jsonb_each(v) e(k, x)), '') || '}';
	when 'array' then
		return '[' || coalesce((select string_agg(case jsonb_typeof(x)
			when 'object' then public.canonical_json(x)
			when 'array' then public.canonical_json(x)
			when 'number' then case when x::numeric = trunc(x::numeric) and abs(x::numeric) <= 9007199254740991 then trunc(x::numeric)::text else public.canonical_json(x) end
			else x::text end, ',' order by i) from jsonb_array_elements(v) with ordinality a(x, i)), '') || ']';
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

-- Many events of one entity in one call, as append_event() appends each: the same type and inserter checks, the same
-- chain, a gapless seq, the previous hash and the hash, in the order given, and each event's at read from the clock as
-- its row is built. It takes the heads once, reads each given type's inserter once, builds every row before it inserts
-- any, inserts them all in one statement in the order given, and writes each chain's head once. A refusal of one event
-- is the one append_event() makes, with the same code and message. With two bad events, a type, inserter or chain
-- refusal of either comes before a refusal that the insert raises, such as a duplicate id or an unknown business.
create or replace function append_events(p_entity text, p_policy_version text, p_ids text[], p_types text[], p_businesses text[], p_payloads jsonb[])
returns setof event language plpgsql security definer set search_path = public, pg_temp as $$
declare
	inserters jsonb;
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
		e.chain := public.event_chain(p_types[i], p_entity, p_businesses[i], p_payloads[i]);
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

reset role;
