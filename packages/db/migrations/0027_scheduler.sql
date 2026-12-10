set role office_owner;

-- Build plan PR-12b: the scheduler's priority classes and the fan-out caps (docs/spec/14-operating-loop.md#scheduling-and-usage).

-- A task's priority class, set once when it opens (docs/spec/03-domain-model.md#task-lifecycle). Tasks of other types
-- opened before this column have none, and the scheduler's queue holds only classed tasks.
alter table task add column priority text check (priority in ('P0', 'P1', 'P2', 'P3'));

-- The mail connector opens its two task types with no class (packages/connectors/m365-mail/store.ts). An inbound
-- message is a customer obligation, P0 in docs/spec/14-operating-loop.md#scheduling-and-usage, so the P0 watchdog check
-- sees it. A draft a reply left is the mailbox's daily upkeep, P1: it stays unsent while it waits.
create function task_mail_priority() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	new.priority := coalesce(new.priority, (select case name when 'mail.inbound' then 'P0' when 'mail.draft_left' then 'P1' end from task_type where id = new.task_type));
	return new;
end $$;
create trigger task_mail_priority before insert on task for each row when (new.priority is null) execute function task_mail_priority();
update task t set priority = case y.name when 'mail.inbound' then 'P0' else 'P1' end from task_type y where y.id = t.task_type and y.name in ('mail.inbound', 'mail.draft_left') and t.priority is null;

-- The fan-out caps the trigger below enforces. policy_version holds only the treasury keys publishPolicy reads (G-08),
-- so the operating policy's loop.fan_out cannot come from it: grants.sql, which every migration run applies, writes
-- this one row from spec/policy/operating.launch.json (packages/db/grants.ts), and grants.ts --check fails when the
-- two differ. Without the row every child is refused.
create table fan_out_limit (
	id boolean primary key default true check (id),
	children_per_task integer not null check (children_per_task >= 0),
	tree_depth integer not null check (tree_depth >= 1)
);

-- A task has at most children_per_task children, and the tree at most tree_depth levels. A lock per parent makes
-- sibling inserts take turns, and the count runs after it. That holds only under READ COMMITTED, where each statement
-- here reads a snapshot taken after the lock: under REPEATABLE READ or SERIALIZABLE the transaction's snapshot can
-- predate a sibling that a READ COMMITTED transaction added while this one waited, and SERIALIZABLE does not detect a
-- conflict with a READ COMMITTED writer. So a child is inserted under READ COMMITTED only. control's open() turns a
-- cap refusal into task.capped, addressed to the supervisor. A task moved under another parent takes its subtree
-- along, so the move counts the subtree's deepest task, and it is refused under a task of that subtree, which would
-- close the tree into a loop. Only the owner moves a task: control holds no update on task.parent. Moves take turns on
-- one lock, so two moves cannot close a loop that neither sees, and a move holds the children lock of every task it
-- moves, so no child lands under its subtree while it counts it. Both walks stop at a loop already in the rows.
create function task_fan_out_capped() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	cap fan_out_limit;
	children int;
	depth int;
	below int := 0;
	loops boolean := false;
	locked int := -1;
	moved int;
begin
	if current_setting('transaction_isolation') <> 'read committed' then
		raise exception 'task %: a child task is inserted under read committed, not %', new.id, current_setting('transaction_isolation');
	end if;
	if tg_op = 'UPDATE' then
		perform pg_advisory_xact_lock(hashtextextended('task.reparent', 0));
	end if;
	perform pg_advisory_xact_lock(hashtextextended('task.children ' || new.parent, 0));
	select * into cap from fan_out_limit;
	if not found then
		raise exception 'task %: fan_out_cap no_limits: no fan_out_limit row states the caps for task %', new.id, new.parent using errcode = '23514';
	end if;
	select count(*) into children from task where parent = new.parent and id <> new.id;
	if children >= cap.children_per_task then
		raise exception 'task %: fan_out_cap children_per_task: task % already has % children', new.id, new.parent, children using errcode = '23514';
	end if;
	if tg_op = 'UPDATE' then
		-- Each statement here reads after the locks before it, so the walk repeats until it finds no task it has not locked.
		loop
			with recursive down (id) as (
				select new.id
				union all select t.id from task t join down on t.parent = down.id
			) cycle id set looped using path
			select count(*) into moved from down, pg_advisory_xact_lock(hashtextextended('task.children ' || down.id, 0)) where not looped;
			exit when moved = locked;
			locked := moved;
		end loop;
		with recursive down (id, n) as (
			select new.id, 0
			union all select t.id, down.n + 1 from task t join down on t.parent = down.id
		) cycle id set looped using path
		select max(n), bool_or(id = new.parent or looped) into below, loops from down;
		if loops then
			raise exception 'task %: fan_out_cap cycle: task % is in its own subtree', new.id, new.parent using errcode = '23514';
		end if;
	end if;
	with recursive up (id, parent, n) as (
		select id, parent, 2 from task where id = new.parent
		union all select t.id, t.parent, up.n + 1 from task t join up on t.id = up.parent
	) cycle id set looped using path
	select max(n), bool_or(looped) into depth, loops from up;
	if loops then
		raise exception 'task %: fan_out_cap cycle: task % is in a loop of parents', new.id, new.parent using errcode = '23514';
	end if;
	if depth + below > cap.tree_depth then
		raise exception 'task %: fan_out_cap tree_depth: under task % its subtree would reach level %', new.id, new.parent, depth + below using errcode = '23514';
	end if;
	return new;
end $$;

create trigger task_fan_out before insert or update of parent on task
for each row when (new.parent is not null) execute function task_fan_out_capped();

-- The fan-out trigger counts a parent's children, and the watchdog and briefings find a task's events by correlation.
create index task_parent on task (parent) where parent is not null;
create index event_correlation on event (correlation) where correlation is not null;

reset role;
