set role office_owner;

-- The audit job's purge of the general chain (docs/spec/17-audit-and-transcripts.md#two-chains-two-retentions, build
-- plan PR-09c).

-- Where the general chain's retained log starts: the seq and head hash of the last purged segment, one row per purge.
-- The audit job writes the same checkpoint to the accounting container before it purges. Only purge_general_events()
-- inserts a row, and a trigger refuses every change, even the table owner's.
create table chain_checkpoint (
	chain text not null check (chain = 'general'),
	seq bigint not null check (seq > 0),
	hash text not null check (hash ~ '^[0-9a-f]{64}$'),
	purged_at timestamptz not null,
	primary key (chain, seq)
);

create function chain_checkpoint_is_append_only() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	raise exception 'chain_checkpoint is append-only: % refused', tg_op using errcode = '55000';
end $$;

create trigger chain_checkpoint_append_only before update or delete or truncate on chain_checkpoint
for each statement execute function chain_checkpoint_is_append_only();

-- UPDATE and TRUNCATE stay refused for everyone. A DELETE passes only when the statement runs as the table's owner from
-- inside purge_general_events(), the caller this trigger reads from the call stack. event_purge_bounds() then checks
-- each deleted row.
create or replace function event_is_append_only() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	stack text;
begin
	if tg_op = 'DELETE' and current_user = (select pg_get_userbyid(c.relowner) from pg_class c where c.oid = tg_relid) then
		get diagnostics stack = pg_context;
		if split_part(stack, E'\n', 3) ~ '^PL/pgSQL function purge_general_events\(bigint,text\) line [0-9]+ at SQL statement$' then
			return null;
		end if;
	end if;
	raise exception 'event is append-only: % refused', tg_op using errcode = '55000';
end $$;

-- Every row a delete removed must be a general event at or below the checkpoint stored in this same transaction.
create function event_purge_bounds() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	cp bigint;
	bad record;
begin
	select max(c.seq) into cp from public.chain_checkpoint c
	where c.chain = 'general' and c.xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296;
	select p.chain, p.seq into bad from purged p where p.chain <> 'general' or cp is null or p.seq > cp order by p.chain, p.seq limit 1;
	if found then
		raise exception 'event is append-only: the % event at seq % is not a general event at or below a checkpoint stored in this transaction', bad.chain, bad.seq using errcode = '55000';
	end if;
	return null;
end $$;

create trigger event_purge_bounds after delete on event referencing old table as purged
for each statement execute function event_purge_bounds();

-- Delete the general events up to the end of a written segment, and store its head as the chain's checkpoint, in one
-- transaction. The audit job alone may call it, while writes are open. It takes both chain heads in the usual order, so
-- it waits for appends in flight and verify_chains() never sees half a purge.
create function purge_general_events(p_seq bigint, p_hash text) returns bigint language plpgsql security definer set search_path = public, pg_temp as $$
declare
	frozen boolean;
	head bigint;
	last bigint;
	n bigint;
begin
	if session_user <> 'office_audit' then
		raise exception 'purge_general_events: % may not purge events', session_user using errcode = '42501';
	end if;
	select w.frozen into frozen from public.write_freeze w for share;
	if frozen then
		raise exception 'purge_general_events: writes are frozen' using errcode = '55000';
	end if;
	perform from public.chain_head order by chain collate "C" for update;
	select h.seq into head from public.chain_head h where h.chain = 'general';
	select coalesce(max(c.seq), 0) into last from public.chain_checkpoint c where c.chain = 'general';
	if p_seq is null or p_seq <= last or p_seq > head then
		raise exception 'purge_general_events: seq % is not after the general checkpoint at % and at or below the head at %', p_seq, last, head using errcode = '22023';
	end if;
	if not exists (
		select from public.event s
		where s.chain = 'general' and s.type = 'audit.segment_written' and s.seq > p_seq
			and s.payload ->> 'chain' = 'general' and s.payload ->> 'to_seq' = p_seq::text and s.payload ->> 'head_hash' = p_hash
	) then
		raise exception 'purge_general_events: no written general segment ends at seq % with head %', p_seq, p_hash using errcode = '22023';
	end if;
	if not exists (select from public.event e where e.chain = 'general' and e.seq = p_seq and e.hash = p_hash) then
		raise exception 'purge_general_events: the general event at seq % does not have the anchored hash %', p_seq, p_hash using errcode = '22023';
	end if;
	insert into public.chain_checkpoint (chain, seq, hash, purged_at) values ('general', p_seq, p_hash, clock_timestamp());
	delete from public.event where chain = 'general' and seq <= p_seq;
	get diagnostics n = row_count;
	return n;
end $$;

-- The unfreeze's check starts each chain from its latest checkpoint, or from seq 0 and the genesis hash.
create or replace function verify_chains() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
	head public.chain_head;
	e public.event;
	n bigint;
	prev text;
begin
	for head in select * from public.chain_head order by chain loop
		select c.seq, c.hash into n, prev from public.chain_checkpoint c where c.chain = head.chain order by c.seq desc limit 1;
		if not found then
			n := 0;
			prev := repeat('0', 64);
		end if;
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

reset role;
