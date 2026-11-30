set role office_owner;

create or replace function append_event(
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
	perform from public.chain_head order by chain collate "C" for update;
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

create or replace function restore_events(p_events jsonb) returns bigint language plpgsql security definer set search_path = public, pg_temp as $$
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
	perform from public.chain_head order by chain collate "C" for update;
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
