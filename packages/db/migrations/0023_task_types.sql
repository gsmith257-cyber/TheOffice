set role office_owner;

-- Build plan PR-12a: the task-type registry's state, acceptance and the adhoc rules (docs/spec/14-operating-loop.md#task-types).

-- G-35: a task type's place on the automation ladder and its stats, per business, or per entity for work outside any
-- business. Task-type files hold the definition only. `level_runs` and `level_accepted` count the judged runs since the
-- task type entered `level`; `incident` names the money or data incident that holds it, until that incident's review.
create table task_type_state (
	task_type text not null references task_type,
	entity text not null references entity,
	business text references business,
	level text not null check (level in ('L1', 'L2', 'L3')),
	level_runs integer not null default 0 check (level_runs >= 0),
	level_accepted integer not null default 0 check (level_accepted between 0 and level_runs),
	incident text check (length(incident) between 1 and 200),
	runs integer not null default 0 check (runs >= 0),
	accepted integer not null default 0 check (accepted between 0 and runs),
	usage_bps bigint not null default 0 check (usage_bps >= 0),
	changed_at timestamptz not null default now()
);
create unique index task_type_state_scope on task_type_state (task_type, entity, coalesce(business, ''));

-- An acceptance names a run of its own task and its task's own type: the composite foreign keys below need these keys.
alter table agent_run add constraint agent_run_id_task unique (id, task);
alter table task add constraint task_id_task_type unique (id, task_type);

-- G-34: one judgment per run. A rejected schema needs no reviewer, a deterministic check records its result, a reviewer
-- is never the claimant, and an unsampled L2 or L3 run records the draw that left it out of the sample. A person who
-- accepts a task names no run and no level: the task's type says a person accepts it, or the registry does not hold it.
create table task_acceptance (
	run text unique,
	task text not null references task,
	task_type text not null references task_type,
	claimant text not null references role,
	via text not null check (via in ('schema', 'check', 'reviewer', 'sample', 'person')),
	accepted boolean not null,
	reason text check (length(reason) <= 2000),
	reviewer text references role,
	draw_bps integer check (draw_bps between 0 and 9999),
	level text check (level in ('L1', 'L2', 'L3')),
	usage_bps integer not null check (usage_bps >= 0),
	recorded_at timestamptz not null default now(),
	foreign key (run, task) references agent_run (id, task),
	foreign key (task, task_type) references task (id, task_type),
	check ((via = 'person') = (run is null)),
	check ((via = 'person') = (level is null)),
	check ((via in ('reviewer', 'person')) = (reviewer is not null)),
	check (reviewer is distinct from claimant),
	check (via <> 'schema' or not accepted),
	check (via <> 'sample' or (accepted and draw_bps is not null))
);
create index task_acceptance_task_type on task_acceptance (task_type, recorded_at);
create index task_acceptance_task on task_acceptance (task);

-- G-34: a task is done only on a recorded acceptance of one of its runs.
create function task_done_needs_acceptance() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if not exists (select from task_acceptance where task = new.id and accepted) then
		raise exception 'task %: done needs an accepted result (G-34)', new.id using errcode = '23514';
	end if;
	return new;
end $$;
create trigger task_done_accepted before insert or update of state on task
for each row when (new.state = 'done') execute function task_done_needs_acceptance();

-- The task's input, which its task type's input schema checks and the judgment of its result reads.
alter table task add column input jsonb;

-- Each adhoc task's work: the role identity and the skill that run it, and its key, the SHA-256 over them and the
-- description with its ids and numbers set aside, so control can count repeats of the same work.
create table adhoc_work (
	task text primary key references task,
	entity text not null references entity,
	role text not null check (role ~ '^[a-z][a-z0-9-]{0,63}$'),
	skill text not null check (skill ~ '^[a-z][a-z0-9-]{0,63}$'),
	key_sha256 text not null check (key_sha256 ~ '^[0-9a-f]{64}$'),
	description text not null check (length(description) between 1 and 500),
	recorded_at timestamptz not null default now()
);
create index adhoc_work_key on adhoc_work (entity, key_sha256);

-- An improvement item names the problem, the evidence, a proposed change and the metric it should move. control files
-- one when the same adhoc work happens the third time, at most one per key, and one when a task type enters L2.
alter table improvement_item add column entity text references entity;
alter table improvement_item add column business text references business;
alter table improvement_item add column task_type text references task_type;
alter table improvement_item add column source text check (source in ('adhoc_repeat', 'ladder_l2'));
alter table improvement_item add column problem text check (length(problem) <= 2000);
alter table improvement_item add column evidence jsonb;
alter table improvement_item add column proposed_change text check (length(proposed_change) <= 2000);
alter table improvement_item add column adhoc_key text check (adhoc_key ~ '^[0-9a-f]{64}$');
alter table improvement_item add column filed_at timestamptz;
create unique index improvement_item_adhoc on improvement_item (entity, adhoc_key) where adhoc_key is not null;

reset role;
