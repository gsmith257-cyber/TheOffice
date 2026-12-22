set role office_owner;

-- A draft its reviewer turns down ends there, with the reason, so its author hears of it and the inbox asks nobody again
-- (docs/spec/14-operating-loop.md#the-inbox, L131). Both functions are 0025's and 0039's with that one move added.

-- An objective: the level above drops a draft. It was never approved and never started.
alter table objective drop constraint objective_check2;
alter table objective add constraint objective_approved check (
	(approved_by is null) = (started_at is null)
	and case state when 'draft' then approved_by is null when 'dropped' then true else approved_by is not null end
);
create or replace function objective_rules() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	p public.objective;
	n integer;
begin
	if tg_op = 'INSERT' then
		if new.state <> 'draft' then
			raise exception 'objective %: an objective starts as a draft (G-53)', new.id using errcode = '23514';
		end if;
		if new.parent is not null then
			select * into p from public.objective where id = new.parent;
			if p.entity <> new.entity or new.deadline > p.deadline then
				raise exception 'objective %: its deadline is no later than its parent''s, in the same entity (G-53)', new.id using errcode = '23514';
			end if;
		end if;
		return new;
	end if;
	if (old.state, new.state) not in (('draft', 'active'), ('draft', 'dropped'), ('active', 'achieved'), ('active', 'missed'), ('active', 'dropped')) then
		raise exception 'objective %: no transition from % to % (docs/spec/16-objectives-and-delivery.md#objectives)', new.id, old.state, new.state using errcode = '23514';
	end if;
	if new.state = 'active' then
		select count(*) into n from public.key_result where objective = new.id;
		if n not between 1 and 3 then
			raise exception 'objective %: an objective has one to three key results, not % (G-53)', new.id, n using errcode = '23514';
		end if;
	elsif new.state in ('achieved', 'missed') and (now() < new.deadline or public.objective_verdict(new.id) is distinct from new.state) then
		raise exception 'objective %: control decides % only from the metric at the deadline, and nobody marks it by hand (G-53)', new.id, new.state using errcode = '23514';
	end if;
	return new;
end $$;

-- A library version: its kind's reviewer, or Compliance for one that states a policy, withdraws a draft. The row names
-- the reviewer who turned it down, who is never its author, and no approval.
alter table library_version drop constraint library_version_check;
alter table library_version add constraint library_version_approved check (case status when 'draft' then approved_at is null when 'withdrawn' then true else approved_at is not null end);
create or replace function library_version_moves() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	k text := (select kind from library_item where id = new.item);
begin
	if tg_op = 'INSERT' then
		if new.status <> 'draft' then
			raise exception 'library %@%: a version is submitted as a draft (G-82)', new.item, new.version using errcode = '23514';
		end if;
		if exists (select from library_version where item = new.item and string_to_array(version, '.')::integer[] >= string_to_array(new.version, '.')::integer[]) then
			raise exception 'library %@%: version_not_newer', new.item, new.version using errcode = '23514';
		end if;
		if (k = 'support') <> (new.states_policy is not null) or new.policy_reviewer is not null then
			raise exception 'library %@%: a support version, and only one, says whether it states a policy', new.item, new.version using errcode = '23514';
		end if;
		if (k = 'code') <> (new.dependencies is not null) then
			raise exception 'library %@%: a code version, and only one, lists its dependencies', new.item, new.version using errcode = '23514';
		end if;
		return new;
	end if;
	if (new.item, new.version, new.title, new.description, new.owner_role, new.author, new.license, new.terms_case, new.files, new.variables, new.fits, new.provenance, new.submitted_at, new.states_policy, new.dependencies, new.nearest)
		is distinct from (old.item, old.version, old.title, old.description, old.owner_role, old.author, old.license, old.terms_case, old.files, old.variables, old.fits, old.provenance, old.submitted_at, old.states_policy, old.dependencies, old.nearest) then
		raise exception 'library %@%: a version''s content never changes; submit a new version (G-82)', old.item, old.version using errcode = '23514';
	end if;
	-- Compliance's approval of a policy-stating support draft is recorded once, and the draft stays a draft.
	if old.status = 'draft' and new.status = 'draft' and old.states_policy and old.policy_reviewer is null and new.policy_reviewer is not null
		and (new.reviewer, new.counsel, new.approved_at) is not distinct from (old.reviewer, old.counsel, old.approved_at)
		and (select name from role where id = new.policy_reviewer) = 'compliance' then
		return new;
	end if;
	if not ((old.status, new.status) in (('draft', 'approved'), ('draft', 'withdrawn'), ('approved', 'deprecated'), ('approved', 'withdrawn'), ('deprecated', 'withdrawn'))) then
		raise exception 'library %@%: wrong_state % to %', old.item, old.version, old.status, new.status using errcode = '23514';
	end if;
	if old.status = 'draft' and new.status = 'withdrawn' and (new.approved_at, new.counsel) is distinct from (old.approved_at, old.counsel) then
		raise exception 'library %@%: a draft turned down was never approved', old.item, old.version using errcode = '23514';
	end if;
	if new.policy_reviewer is distinct from old.policy_reviewer or (old.status <> 'draft' and (new.reviewer, new.counsel, new.approved_at) is distinct from (old.reviewer, old.counsel, old.approved_at)) then
		raise exception 'library %@%: its approval never changes', old.item, old.version using errcode = '23514';
	end if;
	if new.status = 'approved' and old.status = 'draft' and new.states_policy and new.policy_reviewer is null then
		raise exception 'library %@%: policy_unreviewed', new.item, new.version using errcode = '23514';
	end if;
	if old.status = 'draft' and new.status = 'approved' and exists (select from library_version where item = new.item and status = 'approved' and string_to_array(version, '.')::integer[] > string_to_array(new.version, '.')::integer[]) then
		raise exception 'library %@%: older_than_approved', new.item, new.version using errcode = '23514';
	end if;
	-- Counsel confirms a template's text in a Markdown file in playbooks/ (the registry's are in playbooks/templates/),
	-- where the launch gate compares it with the text it renders. The path has no dot segment, so it never leaves there.
	if new.status = 'approved' and new.reviewer is not null and k = 'legal' and not exists (select from jsonb_array_elements(new.files) f where f ->> 'sha256' = new.counsel ->> 'sha256' and f ->> 'path' ~ '^playbooks/([a-z0-9-]+/)*[a-z0-9-]+\.md$') then
		raise exception 'library %@%: legal_unconfirmed', new.item, new.version using errcode = '23514';
	end if;
	if new.status = 'deprecated' and not exists (select from library_version where item = new.item and status = 'approved' and string_to_array(version, '.')::integer[] > string_to_array(new.version, '.')::integer[]) then
		raise exception 'library %@%: deprecated only once a newer version is approved', new.item, new.version using errcode = '23514';
	end if;
	return new;
end $$;

-- The teardown a GM started is carried on by control each minute, under the task that started it.
alter table provisioning_plan add column teardown_task text references task;

-- The executor removes a plan's resource by its id (packages/executor/infra/applier.ts), under the change's grant as
-- deployment.put does, and reads whether it is gone.
insert into tool_operation (provider, operation) values
	('azure-deployments', 'resource.delete'), ('azure-deployments', 'resource.get'), ('azure-deployments', 'child.delete'),
	('azure-deployments', 'child.get'), ('azure-deployments', 'grandchild.delete'), ('azure-deployments', 'grandchild.get');
