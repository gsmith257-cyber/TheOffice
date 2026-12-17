set role office_owner;

-- G-81 (docs/spec/19-company-library.md#reuse-before-you-create): a task's result is the report of its type's output
-- kind, which control writes beside `reusable_kind` as it loads the registry. Only a report of that kind is a result the
-- library search must come before, so a run that notes its progress before it searches is not late. A type the loaded
-- registry no longer holds keeps the kind it was last written with, and one written before this column has none: then
-- any report but the search record counts, as migration 0039 had it.
alter table task_type add column result_kind text check (result_kind ~ '^[a-z_]+(\.[a-z_]+)*$');

-- 0039's library_search_problem with that reading of a result, in the two places it looks for one: the run a person's
-- acceptance judges, and the late check. Everything else is as 0039 wrote it.
create or replace function library_search_problem(p_run text, p_task text) returns text language plpgsql stable set search_path = public, pg_temp as $$
declare
	r jsonb;
	d jsonb;
	st text;
	s library_search;
	k text := (select tt.result_kind from task t join task_type tt on tt.id = t.task_type where t.id = p_task);
	j text := coalesce(p_run, (select run from task_report where task = p_task and kind <> 'library.search' and kind = coalesce(k, kind) order by recorded_at desc, run desc, n desc limit 1));
	e text := coalesce((select entity from agent_run where id = p_run), (select b.entity from task t join business b on b.id = t.business where t.id = p_task));
begin
	select body into r from task_report
	where kind = 'library.search' and (case when p_run is null then task = p_task else run = p_run end)
	order by run = j desc, recorded_at desc, n desc limit 1;
	d := r -> 'decision';
	if jsonb_typeof(r -> 'query') is distinct from 'string' or jsonb_typeof(r -> 'considered') is distinct from 'array'
		or exists (select from jsonb_array_elements(r -> 'considered') c where jsonb_typeof(c) <> 'string')
		or jsonb_typeof(d) is distinct from 'object'
		or not ((d ->> 'kind' = 'new' and jsonb_typeof(d -> 'reason') = 'string')
			or (d ->> 'kind' in ('reuse', 'adapt') and jsonb_typeof(d -> 'item') = 'string' and jsonb_typeof(d -> 'version') = 'string'))
		-- A query with no letter or decimal digit: ICU's [[:alnum:]] is Unicode's L and Nd on any cluster locale, as core's.
		or not ((r ->> 'query') collate "und-x-icu" ~ '[[:alnum:]]') then
		return 'missing_search';
	end if;
	if d ->> 'kind' = 'new' then
		if d ->> 'reason' ~ '^\s*$' then return 'new_without_reason'; end if;
	else
		select v.status into st from library_version v join library_item i on i.id = v.item where v.item = d ->> 'item' and v.version = d ->> 'version' and i.entity = e;
		if st is null then return 'unknown_item'; end if;
		if not (r -> 'considered') ? (d ->> 'item') then return 'decision_not_considered'; end if;
		if not (st = 'approved' or (st = 'deprecated' and d ->> 'kind' = 'adapt')) then return 'not_reusable'; end if;
	end if;
	select * into s from library_search where jsonb_typeof(r -> 'search') = 'string' and id::text = r ->> 'search' and entity = e;
	if s.id is null then return 'search_not_logged'; end if;
	if s.run is null or (p_run is not null and s.run <> p_run) or (p_run is null and not exists (select from agent_run where id = s.run and task = p_task)) then return 'search_other_run'; end if;
	-- The search comes before the work: none of the judged run's results was recorded before the search, and a search of
	-- another run of the task is stale.
	j := coalesce(j, s.run);
	if exists (select from task_report where run = j and kind <> 'library.search' and kind = coalesce(k, kind) and recorded_at < s.searched_at) then return 'search_after_result'; end if;
	if s.run <> j then return 'stale_search'; end if;
	if s.kind is distinct from (select tt.reusable_kind from task t join task_type tt on tt.id = t.task_type where t.id = p_task) then return 'search_other_kind'; end if;
	if s.query <> r ->> 'query' then return 'query_mismatch'; end if;
	if exists (select from jsonb_array_elements_text(r -> 'considered') c where not s.hits @> jsonb_build_array(jsonb_build_object('item', c)))
		or (d ->> 'kind' <> 'new' and not s.hits @> jsonb_build_array(jsonb_build_object('item', d ->> 'item'))) then
		return 'not_in_search';
	end if;
	if d ->> 'kind' = 'new' and exists (select from jsonb_array_elements(s.hits) h where h ->> 'status' = 'approved' and not (r -> 'considered') ? (h ->> 'item')) then
		return 'hits_not_considered';
	end if;
	return null;
end $$;
