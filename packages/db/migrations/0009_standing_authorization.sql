set role office_owner;

-- Standing authorizations (docs/spec/14-operating-loop.md#standing-authorizations), as StandingTerms in
-- packages/core/authority/standing.ts holds them. The owner signs every column but `id`; `signature` is the base64
-- Ed25519 signature over their canonical JSON. `caps` holds per_action_cents, period_cents and period_days.
alter table standing_authorization add column owner text not null references role;
alter table standing_authorization add column kind text not null references action_kind;
alter table standing_authorization add column business text not null references business;
alter table standing_authorization add column counterparty text not null check (counterparty <> '');
alter table standing_authorization add column conditions jsonb not null check (jsonb_typeof(conditions) = 'array');
alter table standing_authorization add column signed_at timestamptz(3) not null;
alter table standing_authorization add constraint standing_lifetime check (expires_at > signed_at and expires_at <= signed_at + interval '90 days');
-- A missing or null cap makes the comparisons null, which a check would pass, so null fails.
alter table standing_authorization add constraint standing_caps check (coalesce(
	(caps ->> 'per_action_cents')::bigint > 0
	and (caps ->> 'per_action_cents')::bigint <= (caps ->> 'period_cents')::bigint
	and (caps ->> 'period_days')::integer between 1 and 90,
	false
));
-- One authorization per signed set of terms. The signature covers exactly these columns, so the same terms are the
-- same document, however its signature is spelled, and a replay must not add a second period cap. A change is a new
-- authorization (docs/spec/07-security.md).
alter table standing_authorization add constraint standing_terms unique (entity, owner, kind, business, counterparty, caps, conditions, signed_at, expires_at);

-- The owner signs it, for a business of its entity, and for a kind whose registry row allows standing cover. A
-- human-only act, a policy change and a hold release have no such row.
create function standing_authorization_is_coverable() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if not exists (select from public.action_kind k where k.kind = new.kind and k.standing_cover) then
		raise exception 'standing authorization %: no standing authorization covers %', new.id, new.kind using errcode = '23514', constraint = 'standing_cover_kind';
	end if;
	if not exists (select from public.role r where r.id = new.owner and r.name = 'owner')
		or not exists (select from public.business b where b.id = new.business and b.entity = new.entity) then
		raise exception 'standing authorization %: the owner signs it, for a business of entity %', new.id, new.entity using errcode = '23514', constraint = 'standing_signer';
	end if;
	return new;
end $$;

create trigger standing_authorization_coverable before insert on standing_authorization
for each row execute function standing_authorization_is_coverable();

-- A decision under a standing authorization is an approval by the owner who signed it, of a request of its kind,
-- entity and business, made while it is live, and it expires no later than the authorization. control checks the
-- counterparty, the conditions and the caps under the chain-head lock.
create function decision_is_under_standing() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	s public.standing_authorization;
	q record;
begin
	select * into s from public.standing_authorization where id = new.standing_authorization;
	select r.action ->> 'kind' as kind, r.action ->> 'entity' as entity, t.business into q from public.action_request r join public.task t on t.id = r.task where r.id = new.action_request;
	if new.outcome <> 'approved' or new.approver <> s.owner or q.kind <> s.kind or q.entity <> s.entity or q.business is distinct from s.business
		or new.decided_at < s.signed_at or new.decided_at >= s.expires_at or new.expires_at > s.expires_at then
		raise exception 'decision %: standing authorization % does not cover it', new.id, new.standing_authorization using errcode = '23514', constraint = 'standing_cover';
	end if;
	return new;
end $$;

create trigger decision_standing before insert on decision
for each row when (new.standing_authorization is not null) execute function decision_is_under_standing();

reset role;
