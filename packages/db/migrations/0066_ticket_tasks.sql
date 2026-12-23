set role office_owner;

-- The agents' half of the ticket loop (docs/spec/16-objectives-and-delivery.md#qa-and-tickets, lead decision L122).
-- control opens one task for each stage of a ticket that waits on a role: qa.triage_ticket while it is new,
-- developer.fix_ticket or an S1's developer.fix_s1_ticket once it is triaged, and qa.verify_ticket once its fix shipped.

-- G-54: a ticket task's result is accepted only once the ticket itself moved past the task's stage, never on the
-- report alone, as library_update_problem holds an update task (0039). The reason it is not met, or null, also for a
-- task of any other type.
create function ticket_task_problem(p_task text) returns text language sql stable set search_path = public, pg_temp as $$
	select case
		when t.id is null then 'unknown_ticket'
		when y.name = 'qa.triage_ticket' and t.state = 'new' then 'not_triaged'
		when y.name in ('developer.fix_ticket', 'developer.fix_s1_ticket') and t.state in ('new', 'triaged', 'in_progress') then 'not_in_review'
		when y.name = 'qa.verify_ticket' and t.state = 'verifying' then 'not_verified'
	end
	from task k join task_type y on y.id = k.task_type left join ticket t on t.id = k.input ->> 'ticket' and t.business = k.business
	where k.id = p_task and y.name in ('qa.triage_ticket', 'developer.fix_ticket', 'developer.fix_s1_ticket', 'qa.verify_ticket')
$$;

create function task_acceptance_ticket() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	p text;
begin
	p := ticket_task_problem(new.task);
	if p is not null then
		raise exception 'task %: a ticket task is met only once its ticket moved (G-54): %', new.task, p using errcode = '23514';
	end if;
	return new;
end $$;
create trigger task_acceptance_ticket before insert on task_acceptance for each row when (new.accepted) execute function task_acceptance_ticket();
