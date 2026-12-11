set role office_owner;

-- Build plan PR-12f: follow-ups (docs/spec/14-operating-loop.md#accountability, gates G-61 to G-63).
-- packages/control/accountability writes every row here as office_control, in the watchdog pass's transaction or with
-- the action it records, each change with its followup.* event. The rules are in packages/core/accountability; the
-- triggers below refuse the changes a caller that skips control could make.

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
alter table followup add column due_at timestamptz not null;
alter table followup add column acted_until timestamptz;
alter table followup add column closed_at timestamptz;
alter table followup add check ((source = 'task') = (task is not null));
alter table followup add check (task is null or task = item);
create unique index followup_open_item on followup (item) where closed_at is null;
create index followup_open_business on followup (entity, business) where closed_at is null;

-- control changes only acting_role, level, due_at, acted_until and closed_at (grants.sql). A closed follow-up stays
-- closed, and the role that must act changes only one level up at a time.
create function followup_moves() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if old.closed_at is not null then
		raise exception 'follow-up % is closed', old.id using errcode = '55000';
	end if;
	if new.level <> old.level and new.level <> old.level + 1 then
		raise exception 'follow-up % climbs one level at a time', old.id using errcode = '23514', constraint = 'followup_moves';
	end if;
	if (new.acting_role is distinct from old.acting_role) <> (new.level = old.level + 1) then
		raise exception 'follow-up %: a new acting role is the next level, and the next level a new acting role', old.id using errcode = '23514', constraint = 'followup_moves';
	end if;
	return new;
end $$;
create trigger followup_moves before update on followup for each row execute function followup_moves();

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
-- ticket's owner. assign gives the task to an active worker of the task's business or department, and extend moves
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
		if not exists (select from public.worker w where w.role = new.body ->> 'worker' and w.state = 'active' and w.business is not distinct from k.business) then
			raise exception 'follow-up %: % is no active worker of the task''s business', f.id, new.body ->> 'worker' using errcode = '23514', constraint = 'followup_action_applies';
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
