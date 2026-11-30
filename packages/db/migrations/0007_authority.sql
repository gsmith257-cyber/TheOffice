set role office_owner;

-- G-19: the action-kind registry, as ACTION_KINDS in packages/core/authority/kinds.ts holds it. A test in
-- packages/control/authority compares the rows with the registry. `approvers` is null for a routed kind.
alter table action_kind add column permission text not null check (permission in ('spend', 'data', 'scope', 'hold.release', 'policy', 'consult', 'infra', 'staff'));
alter table action_kind add column effect text not null check (effect in ('external', 'internal'));
alter table action_kind add column standing_cover boolean not null;
alter table action_kind add column approval text not null check (approval in ('routed', 'all', 'first'));
alter table action_kind add column approvers text[] check (cardinality(approvers) > 0);
alter table action_kind add column stop_runbook boolean not null;
alter table action_kind add column rail text check (rail in ('card', 'processor_refund'));
alter table action_kind add check ((approval = 'routed') = (approvers is null));
alter table action_kind add check (money_rail = (rail is not null));
insert into action_kind (kind, money_rail, permission, effect, standing_cover, approval, approvers, stop_runbook, rail) values
	('purchase', true, 'spend', 'external', true, 'routed', null, false, 'card'),
	('refund', true, 'spend', 'external', true, 'routed', null, false, 'processor_refund'),
	('mail.send', false, 'data', 'external', true, 'routed', null, false, null),
	('connector.grant_scope', false, 'scope', 'external', false, 'routed', null, false, null),
	('connector.set_data_classes', false, 'scope', 'external', false, 'routed', null, false, null),
	('vendor.update_payment_details', false, 'spend', 'internal', false, 'all', '{owner}', false, null),
	('card.create', false, 'spend', 'external', false, 'all', '{ceo,controller}', false, null),
	('card.raise_limit', false, 'spend', 'external', false, 'all', '{ceo,controller}', false, null),
	('card.unfreeze', false, 'spend', 'external', false, 'all', '{ceo,controller}', false, null),
	('billing.pause', false, 'data', 'external', false, 'all', '{owner}', true, null),
	('ads.pause', false, 'spend', 'external', false, 'all', '{owner}', true, null),
	('mail.cancel_scheduled', false, 'data', 'external', false, 'all', '{owner}', true, null),
	('ledger.correction', false, 'spend', 'internal', false, 'first', '{controller,independent_reviewer,owner}', false, null),
	('venture.wind_down', false, 'spend', 'internal', false, 'all', '{ceo}', false, null);

-- A returned request comes back as a new request with a new digest. It names the one it resubmits, so a second
-- return for the same field can be found and escalated.
alter table action_request add column resubmits text references action_request;

-- A GM or worker requests only for its own business: on another business's task its title would route as that
-- business's own.
create function action_request_requester_is_allowed() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	mine text := (select business from public.role where id = new.requester);
	theirs text := (select business from public.task where id = new.task);
begin
	if mine is not null and theirs is not null and mine <> theirs then
		raise exception 'action request %: requester % belongs to business %, and the task to %', new.id, new.requester, mine, theirs using errcode = '23514', constraint = 'requester_in_business';
	end if;
	return new;
end $$;

create trigger action_request_requester before insert on action_request
for each row execute function action_request_requester_is_allowed();

-- Each routing of a request is a hop, the first included. A decision names a title of the latest hop. The hop cap is 4.
create table approval_hop (
	action_request text not null references action_request,
	hop smallint not null check (hop between 1 and 4),
	approvers text[] not null check (cardinality(approvers) > 0),
	reason text not null check (reason in ('routed', 'returned_again', 'escalated')),
	primary key (action_request, hop)
);

-- G-28: a material decision rests on a challenge by another identity, which saw the evidence before the conclusion
-- and ran on another provider route where two were available.
create table challenge (
	action_request text not null references action_request,
	challenger text not null references role,
	evidence_at timestamptz(3) not null,
	conclusion_at timestamptz(3) not null,
	challenger_route text not null,
	proposer_route text not null,
	routes_available smallint not null check (routes_available > 0),
	changed_outcome boolean not null,
	primary key (action_request, challenger),
	check (evidence_at < conclusion_at),
	check (routes_available < 2 or challenger_route <> proposer_route)
);

-- An approval expires, a return names its fields, and every decision keeps the policy version it was made under.
alter table decision add column expires_at timestamptz(3);
alter table decision add column fields text[];
alter table decision add column reason text;
alter table decision add column policy_version text not null references policy_version;
alter table decision add column challenger text;
alter table decision add check ((outcome = 'approved') = (expires_at is not null));
alter table decision add check ((outcome = 'returned') = coalesce(cardinality(fields) > 0, false));
alter table decision add foreign key (action_request, challenger) references challenge (action_request, challenger);
alter table decision add constraint challenger_is_independent check (challenger <> requester and challenger <> approver);

-- G-29: the claims a decision cites. A claim's cited_by is computed from this table.
create table decision_citation (
	decision text not null references decision,
	claim text not null check (is_id(claim, 'clm')),
	primary key (decision, claim)
);

-- A decision names a title its kind allows and its request's latest hop routed it to, and a business-scoped
-- approver approves only its own business's requests. The approver-is-requester case is left to the check
-- constraint, which names it.
create function decision_is_allowed() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	q record;
	k public.action_kind;
	a public.role;
	routed text[];
begin
	if new.approver = new.requester then
		return new;
	end if;
	select r.action ->> 'kind' as kind, t.business into q from public.action_request r join public.task t on t.id = r.task where r.id = new.action_request;
	select * into k from public.action_kind where kind = q.kind;
	if not found then
		raise exception 'decision %: action kind % is not registered', new.id, q.kind using errcode = '23514';
	end if;
	select * into a from public.role where id = new.approver;
	if a.business is not null and a.business is distinct from q.business then
		raise exception 'decision %: approver % belongs to business %, and the request to %', new.id, new.approver, a.business, q.business using errcode = '23514';
	end if;
	select h.approvers into routed from public.approval_hop h where h.action_request = new.action_request order by h.hop desc limit 1;
	if not (a.name = any(coalesce(routed, k.approvers, '{}'))) or (k.approvers is not null and not (a.name = any(k.approvers))) then
		raise exception 'decision %: a % may not decide this % request', new.id, a.name, q.kind using errcode = '23514', constraint = 'eligible_approver';
	end if;
	return new;
end $$;

create trigger decision_allowed before insert on decision
for each row execute function decision_is_allowed();

-- Carried over from PR-06: a reversing entry rests on an approved, unexpired ledger.correction decision on the
-- entry it reverses, requested by the role that posts it. The ledger records the decision in the entry's
-- journal.posted event, and the decision trigger above already checked its approver.
create function correction_is_reviewed() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	d record;
begin
	select dc.outcome, dc.requester, dc.expires_at, q.action, split_part(e.actor, '@', 1) as poster, (select j.entity from public.journal_entry j where j.id = new.reverses) as reversed_entity into d
	from public.event e join public.decision dc on dc.id = e.payload ->> 'decision' join public.action_request q on q.id = dc.action_request
	where e.id = new.source_event;
	if not found or d.outcome <> 'approved' or d.expires_at <= now() or d.action ->> 'kind' <> 'ledger.correction' or d.action ->> 'entry' <> new.reverses
		or d.reversed_entity <> new.entity or d.requester <> d.poster then
		raise exception 'journal entry % reverses % without an approved ledger.correction decision on it by another role', new.id, new.reverses using errcode = '23514', constraint = 'reviewed_correction';
	end if;
	return new;
end $$;

create trigger journal_entry_correction before insert on journal_entry
for each row when (new.reverses is not null) execute function correction_is_reviewed();

-- G-20: a capability lives at most 10 minutes, and carries what control signed.
alter table capability add column issued_at timestamptz not null default now();
alter table capability add column payload jsonb not null;
alter table capability add column signature text not null;
alter table capability add constraint capability_lifetime check (expires_at > issued_at and expires_at <= issued_at + interval '10 minutes');

-- A delegation is revoked by a new version that says so.
alter table delegation add column revoked boolean not null default false;
alter table delegation add unique (role, kind, version);

-- Holds and the owner stop. A stop is a hold of class `stop`. A hold placed on one request names it, and that
-- request's requester never releases it.
alter table hold add column kind text references action_kind;
alter table hold add column except_kinds text[] not null default '{}';
alter table hold add column action_request text references action_request;
alter table hold add column placed_at timestamptz(3) not null default now();
alter table hold add column released_by text references role;
alter table hold add check (class in ('compliance', 'treasury', 'audit', 'stop'));
alter table hold add check ((scope = 'action_class') = (kind is not null));
alter table hold add check ((scope = 'portfolio') = (scope_ref is null));
alter table hold add check (not (scope = 'connector' and class = 'stop'));
alter table hold add check ((released_at is null) = (released_by is null));

create function hold_release_is_allowed() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	title text := (select name from public.role where id = new.released_by);
begin
	if old.released_at is not null then
		raise exception 'hold % is already released', old.id using errcode = '55000';
	end if;
	if not (title = any(case old.class when 'compliance' then array['compliance', 'owner'] when 'treasury' then array['controller', 'owner'] else array['owner'] end)) then
		raise exception 'hold %: a % may not release a % hold', old.id, title, old.class using errcode = '23514', constraint = 'hold_releaser';
	end if;
	if exists (select from public.action_request q where q.id = old.action_request and q.requester = new.released_by) then
		raise exception 'hold %: % requested the action it blocks', old.id, new.released_by using errcode = '23514', constraint = 'hold_releaser';
	end if;
	return new;
end $$;

create trigger hold_release before update on hold
for each row execute function hold_release_is_allowed();

-- An owner exception names the exact act, and the request it came from when one escalated into it.
alter table owner_exception add column act text not null;
alter table owner_exception add column action_request text references action_request;
alter table owner_exception add column opened_at timestamptz(3) not null default now();

-- The vendor registry (docs/spec/07-security.md#untrusted-input). A vendor enters it when the owner creates its
-- account. Its dated quote is what G-13 checks a purchase's price and term against.
create table vendor (
	entity text not null references entity,
	key text not null check (key ~ '^[a-z0-9][a-z0-9-]*$'),
	merchant text not null,
	primary key (entity, key)
);

create table vendor_quote (
	entity text not null,
	vendor text not null,
	quoted_at timestamptz(3) not null,
	period text not null check (period in ('once', 'month')),
	unit_cents bigint not null check (unit_cents >= 0),
	min_term_months integer not null check (min_term_months >= 0),
	source text not null,
	primary key (entity, vendor, quoted_at),
	foreign key (entity, vendor) references vendor
);

-- G-23: payment details are usable from `usable_from`, and the resolver reads only rows past it. The first row is the
-- owner's, from account creation. Every later row rests on the owner's approval of vendor.update_payment_details
-- for exactly these details, and is usable 72 hours after it.
create table payment_details (
	entity text not null,
	vendor text not null,
	checkout_domain text not null,
	payment_ref text not null,
	usable_from timestamptz(3) not null,
	decision text references decision,
	primary key (entity, vendor, usable_from),
	foreign key (entity, vendor) references vendor
);

create function payment_details_are_approved() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	d record;
begin
	if new.decision is null then
		if exists (select from public.payment_details p where p.entity = new.entity and p.vendor = new.vendor) then
			raise exception 'payment details of % change only under an owner-approved vendor.update_payment_details decision', new.vendor using errcode = '23514', constraint = 'approved_payment_details';
		end if;
		return new;
	end if;
	select dc.outcome, dc.decided_at, r.name as title, q.action into d
	from public.decision dc join public.role r on r.id = dc.approver join public.action_request q on q.id = dc.action_request
	where dc.id = new.decision;
	if d.outcome is distinct from 'approved' or d.title <> 'owner' or d.action ->> 'kind' <> 'vendor.update_payment_details' or d.action ->> 'entity' <> new.entity
		or d.action ->> 'vendor' <> new.vendor or d.action ->> 'checkout_domain' <> new.checkout_domain or d.action ->> 'payment_ref' <> new.payment_ref
		or new.usable_from < d.decided_at + interval '72 hours' then
		raise exception 'payment details of %: decision % does not approve them, or they are usable before 72 hours have passed', new.vendor, new.decision using errcode = '23514', constraint = 'approved_payment_details';
	end if;
	return new;
end $$;

create trigger payment_details_approved before insert on payment_details
for each row execute function payment_details_are_approved();

-- G-31: the owner decisions record, owner-signed like a policy version. A change is a new version.
create table owner_decision_record (
	entity text not null references entity,
	version integer not null check (version > 0),
	document text not null,
	primary key (entity, version)
);

reset role;
