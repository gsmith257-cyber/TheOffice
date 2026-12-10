set role office_owner;

-- Build plan PR-12b: the scheduler's priority classes and the fan-out caps (docs/spec/14-operating-loop.md#scheduling-and-usage).

-- A task's priority class, set once when it opens (docs/spec/03-domain-model.md#task-lifecycle). Tasks opened before
-- this column, and the mail tasks outside the registry, have none, and the scheduler's queue holds only classed tasks.
alter table task add column priority text check (priority in ('P0', 'P1', 'P2', 'P3'));

-- The fan-out caps: a task has at most loop.fan_out.children_per_task children, and the tree at most
-- loop.fan_out.tree_depth levels, as the parent's entity's latest policy version says. A policy that does not say
-- refuses every child. A lock per parent makes sibling inserts take turns, so two racing children cannot both be the
-- one past the cap. control's open() turns this refusal into task.capped, addressed to the supervisor.
create function task_fan_out_capped() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	fan jsonb;
	children int;
	depth int;
begin
	perform pg_advisory_xact_lock(hashtextextended('task.children ' || new.parent, 0));
	select p.document -> 'loop' -> 'fan_out' into fan from task t left join business b on b.id = t.business
		join policy_version p on p.entity = coalesce(b.entity, (select e.entity from event e where e.type = 'task.created' and e.correlation = t.id limit 1))
		where t.id = new.parent order by p.version desc limit 1;
	if jsonb_typeof(fan -> 'children_per_task') is distinct from 'number' or jsonb_typeof(fan -> 'tree_depth') is distinct from 'number' then
		raise exception 'task %: fan_out_cap: the policy states no fan-out caps for the entity of task %', new.id, new.parent using errcode = '23514';
	end if;
	select count(*) into children from task where parent = new.parent and id <> new.id;
	if children >= (fan ->> 'children_per_task')::int then
		raise exception 'task %: fan_out_cap children_per_task: task % already has % children', new.id, new.parent, children using errcode = '23514';
	end if;
	with recursive up (id, parent, n) as (
		select id, parent, 2 from task where id = new.parent
		union all select t.id, t.parent, up.n + 1 from task t join up on t.id = up.parent
	) select max(n) into depth from up;
	if depth > (fan ->> 'tree_depth')::int then
		raise exception 'task %: fan_out_cap tree_depth: it would be level % under task %', new.id, depth, new.parent using errcode = '23514';
	end if;
	return new;
end $$;

create trigger task_fan_out before insert or update of parent on task
for each row when (new.parent is not null) execute function task_fan_out_capped();

reset role;
