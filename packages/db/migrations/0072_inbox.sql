set role office_owner;

-- What waits on a role, the questions roles ask each other, and what a waiting task waits on
-- (docs/spec/14-operating-loop.md#the-inbox, docs/spec/04-authority.md#escalating-a-question,
-- docs/spec/03-domain-model.md#task-lifecycle).

-- A question to a role. The question never changes. Who must answer it moves up at most four times, and its answer is
-- written once, by the role it is asked of, or by the owner as they clear the exception it became.
create table consult (
	id text primary key check (is_id(id, 'cst')),
	entity text not null references entity,
	business text references business,
	task text not null references task,
	asked_by text not null references role,
	compliance_case text references compliance_case,
	specialty text check (specialty in ('us-law', 'export-sanctions', 'international')),
	question text not null check (question ~ '\S' and length(question) <= 4000),
	asked_at timestamptz not null,
	asked_to text not null references role,
	hop smallint not null default 1 check (hop between 1 and 5),
	due_at timestamptz not null,
	owner_exception text references owner_exception,
	answer text check (answer ~ '\S' and length(answer) <= 8000),
	answered_by text references role,
	answered_at timestamptz,
	-- Its last supervisor is the asker, so nobody is left to answer it.
	lapsed_at timestamptz,
	check ((answer is null) = (answered_by is null) and (answer is null) = (answered_at is null)),
	check (answer is null or lapsed_at is null)
);
create index consult_task on consult (task);
create index consult_case on consult (compliance_case) where compliance_case is not null;
create index consult_open on consult (entity, due_at) where answer is null and lapsed_at is null;

create function consult_moves() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if tg_op = 'DELETE' then
		raise exception 'consult: a question is never deleted' using errcode = '55000';
	end if;
	if old.answer is not null or old.lapsed_at is not null then
		raise exception 'consult: % is closed' , old.id using errcode = '55000';
	end if;
	if (new.id, new.entity, new.business, new.task, new.asked_by, new.compliance_case, new.specialty, new.question, new.asked_at)
		is distinct from (old.id, old.entity, old.business, old.task, old.asked_by, old.compliance_case, old.specialty, old.question, old.asked_at) then
		raise exception 'consult: a question never changes' using errcode = '55000';
	end if;
	if new.answer is not null and new.answered_by <> new.asked_to then
		raise exception 'consult: only the role % is asked of answers it', new.id using errcode = '23514';
	end if;
	return new;
end $$;
create trigger consult_moves before update or delete on consult for each row execute function consult_moves();

-- What a blocked run said its task waits on. control ends each row as the record settles, or once the wait is too old.
create table task_wait (
	task text not null references task,
	run text not null references agent_run,
	item text not null,
	reason text not null check (reason ~ '\S' and length(reason) <= 2000),
	since timestamptz not null,
	ended_at timestamptz,
	primary key (run, item)
);
create index task_wait_open on task_wait (task) where ended_at is null;

-- One row each time a record waits on a role, from the minute control first saw it to the minute it no longer did, and
-- the inbox task that last named it.
create table inbox_item (
	entity text not null references entity,
	role text not null references role,
	item text not null,
	kind text not null,
	task_type text not null,
	seen_at timestamptz not null,
	due_at timestamptz,
	task text references task,
	named_at timestamptz,
	settled_at timestamptz,
	primary key (role, item, kind, seen_at),
	check ((task is null) = (named_at is null))
);
create unique index inbox_item_waiting on inbox_item (role, item, kind) where settled_at is null;
