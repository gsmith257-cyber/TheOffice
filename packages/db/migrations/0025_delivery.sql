set role office_owner;

-- Build plan PR-12d: objectives, key results and tickets (docs/spec/16-objectives-and-delivery.md). packages/control/delivery
-- writes every row here as office_control, each change with its objective.transitioned or ticket.transitioned event. The
-- rules are in packages/core/objectives and packages/core/tickets; the triggers below refuse the same changes when a
-- caller skips control.

-- G-53: the metrics a key result may name. PR-15b's metric registry (docs/spec/12-metrics-and-office.md#data-dictionary-entry)
-- will fill this table from its data dictionary; until then control registers each metric by name.
create table metric (
	name text primary key check (name ~ '^[a-z][a-z0-9_]{0,63}$'),
	description text not null check (length(description) between 1 and 500),
	registered_at timestamptz not null default now()
);

-- A metric's value for one scope as of a time. Nobody updates a reading: a correction is a later row for the same time.
-- A venture's reading names the venture's own entity.
alter table business add constraint business_id_entity unique (id, entity);
create table metric_reading (
	metric text not null references metric,
	entity text not null references entity,
	business text references business,
	foreign key (business, entity) references business (id, entity),
	value bigint not null,
	as_of timestamptz not null,
	recorded_at timestamptz not null default now()
);
create index metric_reading_scope on metric_reading (metric, entity, coalesce(business, ''), as_of desc, recorded_at desc);

-- Objectives: who set one, at which level, and its lifecycle. A venture objective names its business and a department
-- objective its department.
alter table objective alter column deadline type timestamptz;
alter table objective add column entity text not null references entity;
alter table objective add column level text not null check (level in ('company', 'venture', 'department'));
alter table objective add column department text check (department in ('research', 'finance', 'compliance', 'platform'));
alter table objective add column parent text references objective;
alter table objective add column statement text not null check (length(statement) between 1 and 500);
alter table objective add column owner_role text not null references role;
alter table objective add column state text not null default 'draft' check (state in ('draft', 'active', 'achieved', 'missed', 'dropped'));
alter table objective add column approved_by text references role;
alter table objective add column reason text check (length(reason) between 1 and 2000);
alter table objective add column proposed_at timestamptz not null default now();
alter table objective add column started_at timestamptz;
alter table objective add column decided_at timestamptz;
alter table objective add check ((level = 'venture') = (business is not null));
alter table objective add check ((level = 'department') = (department is not null));
alter table objective add check ((state = 'draft') = (approved_by is null) and (state = 'draft') = (started_at is null));
alter table objective add check ((state = 'dropped') = (reason is not null));
alter table objective add check ((state in ('achieved', 'missed', 'dropped')) = (decided_at is not null));
alter table objective add check (parent is distinct from id);
create index objective_scope on objective (entity, business, state);

-- G-53: a key result names a registered metric, its baseline, a numeric target that differs from the baseline and a
-- deadline. The target's side of the baseline is its direction: above it, the metric meets the target at or above it.
alter table key_result alter column deadline type timestamptz;
alter table key_result add column baseline bigint not null;
alter table key_result add foreign key (metric) references metric (name);
alter table key_result add check (target <> baseline);
create index key_result_objective on key_result (objective);

-- Tickets. A ticket filed before these columns, or by a migration, has the defaults: a new bug that breaks nothing.
alter table ticket add column kind text not null default 'bug' check (kind in ('bug', 'feature', 'chore'));
alter table ticket add column state text not null default 'new' check (state in ('new', 'triaged', 'in_progress', 'in_review', 'verifying', 'closed', 'duplicate', 'wont_fix'));
alter table ticket add column breaks text[] not null default '{}' check (breaks <@ array['checkout', 'customer_data', 'security']);
alter table ticket add column summary text check (length(summary) between 1 and 200);
alter table ticket add column source text check (source in ('synthetic_check', 'error_monitoring', 'support_case', 'release_check', 'rehearsal'));
alter table ticket add column found_by text check (length(found_by) between 1 and 200);
alter table ticket add column evidence jsonb not null default '{}';
alter table ticket add column key_result text references key_result;
alter table ticket add column filed_by text references role;
alter table ticket add column filed_at timestamptz not null default now();
alter table ticket add column due_at timestamptz;
alter table ticket add column claimed_by text references role;
alter table ticket add column fixers text[] not null default '{}';
alter table ticket add column pull_request text check (length(pull_request) between 1 and 200);
alter table ticket add column released_in text check (length(released_in) between 1 and 200);
alter table ticket add column verified_by text references role;
alter table ticket add column verified_on text check (length(verified_on) between 1 and 200);
alter table ticket add column duplicate_of text references ticket;
alter table ticket add column reason text check (length(reason) between 1 and 2000);
alter table ticket add column p0_task text references task;
alter table ticket add column changed_at timestamptz not null default now();
alter table ticket add check (severity in ('S1', 'S2', 'S3', 'S4'));
alter table ticket add check (cardinality(breaks) = 0 or severity = 'S1');
alter table ticket add check ((kind = 'feature') = (key_result is not null));
alter table ticket add check (severity <> 'S4' or due_at is null);
alter table ticket add check (state = 'new' or (severity = 'S4') = (due_at is null));
alter table ticket add check ((state = 'duplicate') = (duplicate_of is not null) and duplicate_of is distinct from id);
alter table ticket add check (state <> 'wont_fix' or reason is not null);
alter table ticket add check (state not in ('in_progress', 'in_review', 'verifying', 'closed') or claimed_by is not null);
alter table ticket add check (state not in ('in_review', 'verifying', 'closed') or pull_request is not null);
alter table ticket add check (state not in ('verifying', 'closed') or released_in is not null);
alter table ticket add check ((state = 'closed') = (verified_by is not null) and (state = 'closed') = (verified_on is not null));
-- SOD-11 and G-54: the developer who wrote the fix never verifies it. `fixers` is every role that claimed the ticket,
-- kept by ticket_rules(); office_control cannot write it.
alter table ticket add check (verified_by is null or verified_by <> all (fixers));
-- An S1 is a P0 task's work from triage until QA closes it. Control opens the task when it files the S1.
alter table ticket add check (severity <> 'S1' or state not in ('triaged', 'in_progress', 'in_review') or p0_task is not null);
create index ticket_board on ticket (business, state);
-- The board marks a task P0 when a ticket links it as its P0 task.
create index ticket_p0_task on ticket (p0_task);

-- G-53: an objective starts as a draft with a deadline no later than its parent's, is approved with one to three key
-- results, and reaches achieved or missed only at its deadline, by the verdict objective_verdict() reads from the
-- metric. Nobody marks it by hand: an update that names another state is refused.
create function objective_verdict(p_objective text) returns text language sql stable set search_path = public, pg_temp as $$
	with kr as (
		select k.baseline, k.target, (
			select r.value from metric_reading r
			where r.metric = k.metric and r.entity = o.entity and r.business is not distinct from o.business and r.as_of <= k.deadline
			order by r.as_of desc, r.recorded_at desc limit 1
		) as value
		from key_result k join objective o on o.id = k.objective
		where k.objective = p_objective
	)
	select case
		when count(*) = 0 or bool_or(value is null) then null
		when bool_and(case when target > baseline then value >= target else value <= target end) then 'achieved'
		else 'missed'
	end from kr
$$;

create function objective_rules() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	p public.objective;
	n integer;
begin
	if tg_op = 'INSERT' then
		if new.state <> 'draft' then
			raise exception 'objective %: an objective starts as a draft (G-53)', new.id using errcode = '23514';
		end if;
		if new.parent is not null then
			select * into p from public.objective where id = new.parent;
			if p.entity <> new.entity or new.deadline > p.deadline then
				raise exception 'objective %: its deadline is no later than its parent''s, in the same entity (G-53)', new.id using errcode = '23514';
			end if;
		end if;
		return new;
	end if;
	if (old.state, new.state) not in (('draft', 'active'), ('active', 'achieved'), ('active', 'missed'), ('active', 'dropped')) then
		raise exception 'objective %: no transition from % to % (docs/spec/16-objectives-and-delivery.md#objectives)', new.id, old.state, new.state using errcode = '23514';
	end if;
	if new.state = 'active' then
		select count(*) into n from public.key_result where objective = new.id;
		if n not between 1 and 3 then
			raise exception 'objective %: an objective has one to three key results, not % (G-53)', new.id, n using errcode = '23514';
		end if;
	elsif new.state in ('achieved', 'missed') and (now() < new.deadline or public.objective_verdict(new.id) is distinct from new.state) then
		raise exception 'objective %: control decides % only from the metric at the deadline, and nobody marks it by hand (G-53)', new.id, new.state using errcode = '23514';
	end if;
	return new;
end $$;
create trigger objective_rules before insert or update on objective for each row execute function objective_rules();

-- G-53: key results are set while their objective is a draft, at most three, each due no later than the objective.
create function key_result_rules() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	o public.objective;
begin
	select * into o from public.objective where id = new.objective for update;
	if o.state <> 'draft' then
		raise exception 'key result %: objective % is %, and its key results are set while it is a draft (G-53)', new.id, o.id, o.state using errcode = '23514';
	end if;
	if new.deadline > o.deadline then
		raise exception 'key result %: its deadline is no later than objective %''s (G-53)', new.id, o.id using errcode = '23514';
	end if;
	if (select count(*) from public.key_result where objective = o.id) >= 3 then
		raise exception 'key result %: objective % already has three key results (G-53)', new.id, o.id using errcode = '23514';
	end if;
	return new;
end $$;
create trigger key_result_rules before insert on key_result for each row execute function key_result_rules();

-- G-54: a ticket is filed new and moves only along the ticket lifecycle, each move changing only its own columns:
-- triage sets the severity, what an S1 breaks, the owner (a role of the ticket's venture), the due time and the P0
-- task; a reopening restarts the due time and may open a P0 task; a review names its pull request, shipping its
-- release, verifying its verifier and check, a duplicate its original and won't-fix its reason. A claimant, a role of
-- the ticket's venture or an entity-wide role, joins `fixers`, a reopening clears the claim, the fix and the verification, only a QA role closes a ticket, on the released
-- code, and a duplicate links a ticket of its own venture. A ticket control files is owned by a role of its venture,
-- and an S1 comes with its P0 task. Rows the owner role writes, as migrations and fixtures do, keep the defaults. A
-- P0 task a ticket names, from any writer, is its own: a live developer.fix_s1_ticket task of its venture for it. That
-- is checked when the ticket names a new one, and when an S1 is reopened, since its task may have ended meanwhile.
create function ticket_rules() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	changed text[];
	allowed text[];
begin
	if new.p0_task is not null and (new.p0_task is distinct from old.p0_task
		or new.severity = 'S1' and new.state = 'triaged' and old.state in ('verifying', 'closed')) and not exists (
		select from public.task k join public.task_type tt on tt.id = k.task_type
		where k.id = new.p0_task and k.business = new.business and tt.name = 'developer.fix_s1_ticket' and k.input ->> 'ticket' = new.id
			and k.state in ('open', 'claimed', 'waiting')
	) then
		raise exception 'ticket %: its P0 task is a live developer.fix_s1_ticket task of its venture for it (G-54)', new.id using errcode = '23514';
	end if;
	if tg_op = 'INSERT' then
		if new.state <> 'new' or new.claimed_by is not null or cardinality(new.fixers) > 0 or new.verified_by is not null then
			raise exception 'ticket %: a ticket is filed new, unclaimed and unverified (G-54)', new.id using errcode = '23514';
		end if;
		if current_user = 'office_control' and (new.severity = 'S1' and new.p0_task is null
			or not exists (select from public.role r where r.id = new.owner_role and r.business = new.business)) then
			raise exception 'ticket %: a ticket is filed for a role of its venture, and an S1 with its P0 task (G-54)', new.id using errcode = '23514';
		end if;
		return new;
	end if;
	if (old.state, new.state) not in (
		('new', 'triaged'), ('new', 'duplicate'), ('triaged', 'duplicate'), ('triaged', 'in_progress'), ('in_progress', 'in_review'),
		('in_review', 'verifying'), ('verifying', 'closed'), ('verifying', 'triaged'), ('closed', 'triaged'), ('new', 'wont_fix'), ('triaged', 'wont_fix')
	) then
		raise exception 'ticket %: no transition from % to % (docs/spec/16-objectives-and-delivery.md#qa-and-tickets)', new.id, old.state, new.state using errcode = '23514';
	end if;
	changed := array_remove(array[
		case when new.severity is distinct from old.severity then 'severity' end,
		case when new.breaks is distinct from old.breaks then 'breaks' end,
		case when new.owner_role is distinct from old.owner_role then 'owner_role' end,
		case when new.due_at is distinct from old.due_at then 'due_at' end,
		case when new.p0_task is distinct from old.p0_task then 'p0_task' end,
		case when new.pull_request is distinct from old.pull_request then 'pull_request' end,
		case when new.released_in is distinct from old.released_in then 'released_in' end,
		case when new.verified_by is distinct from old.verified_by then 'verified_by' end,
		case when new.verified_on is distinct from old.verified_on then 'verified_on' end,
		case when new.duplicate_of is distinct from old.duplicate_of then 'duplicate_of' end,
		case when new.reason is distinct from old.reason then 'reason' end
	], null);
	-- A claim's claimed_by is not listed: any move that sets it makes the claimant a fixer (SOD-11, below).
	allowed := case
		when old.state = 'new' and new.state = 'triaged' then array['severity', 'breaks', 'owner_role', 'due_at', 'p0_task']
		when new.state = 'triaged' then array['due_at', 'p0_task']
		when new.state = 'duplicate' then array['duplicate_of']
		when new.state = 'in_review' then array['pull_request']
		when new.state = 'verifying' then array['released_in']
		when new.state = 'closed' then array['verified_by', 'verified_on']
		when new.state = 'wont_fix' then array['reason']
		else array[]::text[]
	end;
	if not changed <@ allowed then
		raise exception 'ticket %: a move from % to % changes only %, not % (G-54)', new.id, old.state, new.state, allowed, changed using errcode = '23514';
	end if;
	if new.owner_role is distinct from old.owner_role and not exists (select from public.role r where r.id = new.owner_role and r.business = new.business) then
		raise exception 'ticket %: its owner is a role of its venture (G-54)', new.id using errcode = '23514';
	end if;
	if new.claimed_by is distinct from old.claimed_by and new.claimed_by is not null
		and not exists (select from public.role r where r.id = new.claimed_by and (r.business = new.business or r.business is null)) then
		raise exception 'ticket %: its claimant is a role of its venture or an entity-wide role (G-54)', new.id using errcode = '23514';
	end if;
	-- SOD-11: every role that ever holds the claim is a fixer, whichever move hands it the claim.
	new.fixers := case when new.claimed_by is not null and not (new.claimed_by = any (old.fixers)) then old.fixers || new.claimed_by else old.fixers end;
	if new.state = 'triaged' and old.state in ('verifying', 'closed') then
		new.claimed_by := null;
		new.pull_request := null;
		new.released_in := null;
		new.verified_by := null;
		new.verified_on := null;
	end if;
	if new.state = 'closed' and (new.verified_on is distinct from new.released_in or not exists (
		select from public.role r where r.id = new.verified_by and r.name = 'qa' and (r.business is null or r.business = new.business)
	)) then
		raise exception 'ticket %: a QA role closes a ticket when its check passes on the released code (G-54)', new.id using errcode = '23514';
	end if;
	if new.state = 'duplicate' and not exists (select from public.ticket t where t.id = new.duplicate_of and t.business = new.business) then
		raise exception 'ticket %: a duplicate links a ticket of the same venture', new.id using errcode = '23514';
	end if;
	new.changed_at := now();
	return new;
end $$;
create trigger ticket_rules before insert or update on ticket for each row execute function ticket_rules();

-- An S1's P0 task is held by the ticket's owner: when triage changes the owner, the ticket's own live P0 task moves to
-- it. Control may change only a task's state, so the database makes this one move, and the ticket's
-- ticket.transitioned event, which names the owner and the P0 task, is its record.
create function p0_task_follows_owner() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
	update public.task k set owner_role = new.owner_role from public.task_type tt
	where k.id = new.p0_task and tt.id = k.task_type and tt.name = 'developer.fix_s1_ticket' and k.business = new.business and k.input ->> 'ticket' = new.id
		and k.owner_role <> new.owner_role and k.state in ('open', 'claimed', 'waiting');
	return null;
end $$;
create trigger p0_task_follows_owner after update of owner_role on ticket for each row
when (new.p0_task is not null and old.owner_role is distinct from new.owner_role) execute function p0_task_follows_owner();

-- An S1 that breaks checkout or customer data holds checkout for its venture until its fix ships: from filing until the
-- ticket reaches verifying, and again when it is reopened. The hold is read from the tickets, so it has no row of its
-- own; checkout_held() is what the board and control read. The executor's hosted-checkout call commits its
-- provider.called row before it leaves (G-70), so refusing that row holds the call. The row says it is a checkout
-- with `checkout: true`, which the executor copies from the connector manifest's flag on the operation, so the hold
-- never rests on an operation's name. A restore under the write freeze replays history and is not held.
create function checkout_held(p_business text) returns boolean language sql stable set search_path = public, pg_temp as $$
	select exists (
		select from ticket
		where business = p_business and severity = 'S1' and breaks && array['checkout', 'customer_data'] and state in ('new', 'triaged', 'in_progress', 'in_review')
	)
$$;

create function hold_checkout() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if new.payload -> 'checkout' = 'true'::jsonb and public.checkout_held(new.business)
		and not (select w.frozen from public.write_freeze w) then
		raise exception 'checkout is held for business % until its S1 fix ships (docs/spec/16-objectives-and-delivery.md#qa-and-tickets)', new.business using errcode = '23514';
	end if;
	return new;
end $$;
create trigger hold_checkout before insert on event for each row when (new.type = 'provider.called') execute function hold_checkout();

reset role;
