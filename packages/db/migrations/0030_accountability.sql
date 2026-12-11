set role office_owner;

-- Build plan PR-12f: follow-ups (docs/spec/14-operating-loop.md#accountability, gates G-61 to G-63).
-- packages/control/accountability writes every row here as office_control, in the watchdog pass's transaction or with
-- the action it records, each change with its followup.* event. The rules are in packages/core/accountability. To a
-- caller that skips control, the triggers below refuse a follow-up opened closed, acted on or above level 1; a close
-- or a hold-off with no answering action; a reopening; a climb of more than one level, or with a close; an acting role
-- that changes without its turn; a turn written by any role; and an action on a closed follow-up. They make assign's
-- and extend's moves on the task.

-- A follow-up (fup_): one item not getting done, its kind, the record the item is (`source`), and the role that must act
-- now (`acting_role`) at its `level` of the chain. `task` repeats the item when it is a task, so the task's row holds it.
-- An escalation moves acting_role up one level with a fresh due_at; a counted action sets acted_until, its own deadline;
-- a pass closes the follow-up when its condition clears. One open follow-up per item.
alter table followup add column entity text not null references entity;
alter table followup add column business text references business;
alter table followup add column kind text not null check (kind in ('unassigned', 'stalled', 'capacity', 'overdue_ticket', 'objective_at_risk', 'objective_no_data'));
alter table followup add column source text not null check (source in ('task', 'ticket', 'key_result', 'business'));
alter table followup add column item text not null;
alter table followup add column priority text not null check (priority in ('P0', 'P1', 'P2', 'P3'));
alter table followup add column level integer not null check (level >= 0);
alter table followup add column opened_at timestamptz not null;
-- held_since: when the current acting role's turn began, the opening or the latest escalation.
alter table followup add column held_since timestamptz not null;
alter table followup add column due_at timestamptz not null;
alter table followup add column acted_until timestamptz;
alter table followup add column closed_at timestamptz;
alter table followup add check ((source = 'task') = (task is not null));
alter table followup add check (task is null or task = item);
create unique index followup_open_item on followup (item) where closed_at is null;
create index followup_open_business on followup (entity, business) where closed_at is null;

-- G-63's record (docs/spec/14-operating-loop.md#managing-the-managers): each role's turn holding a follow-up, from the
-- opening or the escalation that gave it the follow-up to the close or escalation that ended it. outcome: closed;
-- lapsed, it climbed or was handed up with no action at its level by its due time, even if a later action held off
-- the climb; climbed, it acted in time, but the condition outlived the action's own deadline; handed_up, it escalated
-- the follow-up itself in time. The database writes every row from followup's own
-- changes, and no role may write one, so the record is the follow-ups' history and nothing else. The venture board
-- reads it, and never the event log.
create table followup_turn (
	followup text not null references followup,
	level integer not null check (level >= 0),
	role text not null references role,
	opened_at timestamptz not null,
	due_at timestamptz not null,
	ended_at timestamptz,
	outcome text check (outcome in ('closed', 'lapsed', 'climbed', 'handed_up')),
	check ((ended_at is null) = (outcome is null)),
	primary key (followup, level)
);
create index followup_turn_role on followup_turn (role, opened_at);
create index followup_turn_lapsed on followup_turn (ended_at) where outcome = 'lapsed';

create function followup_opens() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
	insert into public.followup_turn (followup, level, role, opened_at, due_at) select id, level, acting_role, held_since, due_at from new_rows;
	return null;
end $$;
create trigger followup_opens after insert on followup referencing new table as new_rows for each statement execute function followup_opens();

-- A follow-up opens open and unanswered, at level 0, or 1 for a repeat (core's open).
create function followup_starts() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if new.closed_at is not null or new.acted_until is not null or new.level not in (0, 1) then
		raise exception 'follow-up % opens open, unanswered, at level 0 or 1', new.id using errcode = '23514', constraint = 'followup_starts';
	end if;
	return new;
end $$;
create trigger followup_starts before insert on followup for each row execute function followup_starts();

-- control changes only acting_role, level, held_since, due_at, acted_until and closed_at (grants.sql). A closed
-- follow-up stays closed, and the role that must act changes only one level up at a time, with the turn it starts. G-62:
-- it closes only once an answering action (any but a recovery plan, core's `answered`) is recorded, never in the climb
-- itself, and its escalation is held off no later than an action at its level holds it.
create function followup_moves() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if old.closed_at is not null then
		raise exception 'follow-up % is closed', old.id using errcode = '55000';
	end if;
	if new.level <> old.level and new.level <> old.level + 1 then
		raise exception 'follow-up % climbs one level at a time', old.id using errcode = '23514', constraint = 'followup_moves';
	end if;
	if (new.acting_role is distinct from old.acting_role) <> (new.level = old.level + 1) or (new.held_since is distinct from old.held_since) <> (new.level = old.level + 1) then
		raise exception 'follow-up %: a new acting role and turn are the next level, and the next level a new acting role and turn', old.id using errcode = '23514', constraint = 'followup_moves';
	end if;
	if new.closed_at is not null and (new.level <> old.level or not exists (select from public.followup_action a where a.followup = old.id and a.action <> 'recovery_plan')) then
		raise exception 'follow-up % closes only after an answering action, and not as it climbs', old.id using errcode = '23514', constraint = 'followup_moves';
	end if;
	if new.acted_until is not null and new.acted_until is distinct from old.acted_until and not exists (select from public.followup_action a where a.followup = old.id and a.level = new.level and a.until >= new.acted_until) then
		raise exception 'follow-up % is held off only as long as an action at its level holds it', old.id using errcode = '23514', constraint = 'followup_moves';
	end if;
	return new;
end $$;
create trigger followup_moves before update on followup for each row execute function followup_moves();

-- Each statement's turns, from the new rows alone (followup_moves has checked each move): a close ends the turn at
-- its level, and a climb ends the turn below it and starts its own. The lapse rule is core's step: a climb is a lapse
-- when no action other than an unaccepted recovery plan was recorded at the level it leaves by that turn's due time,
-- as control's openFollowUps reads it. Set-based, so a pass that moves 10,000 follow-ups runs two writes here.
create function followup_turns() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
	update public.followup_turn t set ended_at = case when t.level = n.level then n.closed_at else n.held_since end, outcome = case
			when t.level = n.level then 'closed'
			when not exists (select from public.followup_action a where a.followup = n.id and a.level = t.level and a.action <> 'recovery_plan' and a.at <= t.due_at) then 'lapsed'
			when exists (select from public.followup_action a where a.followup = n.id and a.level = t.level and a.action = 'escalate') then 'handed_up'
			else 'climbed' end
	from new_rows n
	where t.followup = n.id and t.ended_at is null and (t.level = n.level - 1 or (t.level = n.level and n.closed_at is not null));
	insert into public.followup_turn (followup, level, role, opened_at, due_at)
	select n.id, n.level, n.acting_role, n.held_since, n.due_at from new_rows n
	where n.closed_at is null and not exists (select from public.followup_turn t where t.followup = n.id and t.level = n.level);
	return null;
end $$;
create trigger followup_turns after update on followup referencing new table as new_rows for each statement execute function followup_turns();

-- G-62: a typed action on a follow-up, numbered from 1 per follow-up, at the level it was recorded. `until` is when a
-- counted action stops holding off escalation; a recovery plan has none until the role above accepts it.
create table followup_action (
	followup text not null references followup,
	n integer not null check (n > 0),
	action text not null check (action in ('assign', 'hire', 'unblock', 'replan', 'extend', 'recovery_plan', 'accept', 'escalate')),
	by_role text not null references role,
	level integer not null check (level >= 0),
	body jsonb not null,
	until timestamptz,
	at timestamptz not null,
	primary key (followup, n)
);

-- An action applies to an open follow-up only. assign and extend are the two that move the follow-up's own task:
-- control may change only a task's state, so the database makes these two moves, as p0_task_follows_owner does for a
-- ticket's owner. assign gives the task to an active worker of the follow-up's entity and of the task's business, or
-- for company work of the task's department (its owner's, or its lead's: control's references()), and extend moves
-- its deadline later. The action row, with its followup.acted event, is the record.
create function followup_action_applies() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
	f public.followup;
	k public.task;
begin
	select * into f from public.followup where id = new.followup for update;
	if f.closed_at is not null then
		raise exception 'follow-up % is closed', f.id using errcode = '55000';
	end if;
	if new.action not in ('assign', 'extend') then
		return new;
	end if;
	select * into k from public.task where id = f.task for update;
	if not found then
		raise exception 'follow-up %: % acts on a task', f.id, new.action using errcode = '23514', constraint = 'followup_action_applies';
	end if;
	if new.action = 'assign' then
		if not exists (
			select from public.worker w where w.role = new.body ->> 'worker' and w.state = 'active' and w.entity = f.entity and w.business is not distinct from k.business
				and (k.business is not null or w.department is not distinct from coalesce((select o.department from public.worker o where o.role = k.owner_role),
					(select case r.name when 'research_lead' then 'research' when 'controller' then 'finance' when 'compliance' then 'compliance' when 'platform_lead' then 'platform' end from public.role r where r.id = k.owner_role)))
		) then
			raise exception 'follow-up %: % is no active worker of the task''s entity and business or department', f.id, new.body ->> 'worker' using errcode = '23514', constraint = 'followup_action_applies';
		end if;
		update public.task set owner_role = new.body ->> 'worker' where id = k.id;
	else
		if (new.body ->> 'deadline')::timestamptz <= k.deadline then
			raise exception 'follow-up %: an extension moves the deadline later', f.id using errcode = '23514', constraint = 'followup_action_applies';
		end if;
		update public.task set deadline = (new.body ->> 'deadline')::timestamptz where id = k.id;
	end if;
	return new;
end $$;
create trigger followup_action_applies before insert on followup_action for each row execute function followup_action_applies();
