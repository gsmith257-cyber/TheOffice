set role office_owner;

-- Whether a closing venture's repository is due to be archived (docs/spec/18-venture-infrastructure.md#teardown, lead
-- decision L147): its plan's teardown has reached the step that made it, and the executor has not archived it yet.
-- control names the venture to the executor, which asks this too before it sends GitLab anything. It is a definer's
-- because the executor reads no provisioning plan.
create function repository_due(p_business text) returns boolean language sql stable security definer set search_path = public, pg_temp as $$
	select exists (
		select from provisioning_plan p join provisioning_step s on s.plan = p.id join business b on b.id = p.business
		where p.business = p_business and b.state in ('winding_down', 'commercially_closed', 'financially_closed') and s.kind = 'configure' and s.teardown = 'started'
			and exists (select from jsonb_array_elements(p.body -> 'steps') d where d ->> 'id' = s.step and d -> 'creates' ->> 'kind' = 'repository')
	) and not exists (select from event e where e.type = 'repository.archived' and e.business = p_business)
$$;

-- The executor reads its own archives, so its runner minute leaves an archived project alone.
create policy event_executor_repositories on event for select to office_executor using (type = 'repository.archived');
