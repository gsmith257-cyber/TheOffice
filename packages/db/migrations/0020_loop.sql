set role office_owner;

-- The operating loop (docs/spec/14-operating-loop.md, build plan PR-09a).

-- One planned run of a cycle from the registry in packages/control/loop, recorded once, when its output parsed or when
-- it missed its deadline. Nobody updates a row: a run that missed stays missed, and its late output is refused. A
-- business cycle, such as a GM's daily review, has a row per business.
alter table cycle_run add column entity text not null references entity;
alter table cycle_run add column business text references business;
alter table cycle_run add column deadline timestamptz not null;
alter table cycle_run add column started_at timestamptz;
alter table cycle_run add column state text not null check (state in ('completed', 'missed'));
alter table cycle_run add column output jsonb;
alter table cycle_run add column reason text;
alter table cycle_run add column recorded_at timestamptz not null;
alter table cycle_run
	add check ((state = 'completed') = (output is not null)),
	add check ((state = 'missed') = (reason is not null)),
	add constraint cycle_run_once unique nulls not distinct (entity, loop, business, planned_at);

-- Many events of one entity in one call, as append_event() appends each: the same type and inserter checks, the same
-- chain, a gapless seq, the previous hash and the hash, in the order given. append_event() updates a chain head twice
-- per event, and those row versions cannot be pruned before commit, so each later append in the transaction scans
-- more of them. This takes the heads once and writes each chain's head once, so a watchdog pass that raises 10,000
-- alerts costs time in proportion to its events.
create function append_events(p_entity text, p_policy_version text, p_ids text[], p_types text[], p_businesses text[], p_payloads jsonb[])
returns setof event language plpgsql security definer set search_path = public, pg_temp as $$
declare
	t public.event_type;
	e public.event;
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
	for i in 1 .. n loop
		select * into t from public.event_type where type = p_types[i];
		if not found then
			raise exception 'append_events: unknown event type %', p_types[i] using errcode = '22023';
		end if;
		if t.inserter <> session_user then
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
		insert into public.event select e.*;
		if e.chain = 'accounting' then
			acc.seq := e.seq;
			acc.hash := e.hash;
		else
			gen.seq := e.seq;
			gen.hash := e.hash;
		end if;
		return next e;
	end loop;
	update public.chain_head h set seq = x.seq, hash = x.hash from (values (acc.chain, acc.seq, acc.hash), (gen.chain, gen.seq, gen.hash)) x(chain, seq, hash)
	where h.chain = x.chain and h.seq <> x.seq;
end $$;

-- G-70: a mail connector's subscription writes run through the executor entry's inbound calls, which the adapter's
-- writesWithoutCapability lists, so their provider.called rows carry no action request. Every other mail write still
-- needs one.
delete from capability_operation where provider = 'm365-mail' and operation in ('subscription.create', 'subscription.renew');

reset role;
