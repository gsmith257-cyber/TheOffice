set role office_owner;

-- Build plan PR-12b: the scheduler's priority classes and the fan-out caps (docs/spec/14-operating-loop.md#scheduling-and-usage).

-- A task's priority class, set once when it opens (docs/spec/03-domain-model.md#task-lifecycle). Tasks opened before
-- this column, and the mail tasks outside the registry, have none, and the scheduler's queue holds only classed tasks.
alter table task add column priority text check (priority in ('P0', 'P1', 'P2', 'P3'));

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
-- cap refusal into task.capped, addressed to the supervisor.
create function task_fan_out_capped() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	cap fan_out_limit;
	children int;
	depth int;
begin
	if current_setting('transaction_isolation') <> 'read committed' then
		raise exception 'task %: a child task is inserted under read committed, not %', new.id, current_setting('transaction_isolation');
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
	with recursive up (id, parent, n) as (
		select id, parent, 2 from task where id = new.parent
		union all select t.id, t.parent, up.n + 1 from task t join up on t.id = up.parent
	) select max(n) into depth from up;
	if depth > cap.tree_depth then
		raise exception 'task %: fan_out_cap tree_depth: it would be level % under task %', new.id, depth, new.parent using errcode = '23514';
	end if;
	return new;
end $$;

create trigger task_fan_out before insert or update of parent on task
for each row when (new.parent is not null) execute function task_fan_out_capped();

reset role;
