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

reset role;
