set role office_owner;

-- Build plan PR-13a: the company library (docs/spec/19-company-library.md, gates G-81 to G-83). control writes every
-- row; the brain's library/ directory holds each item's card, which control renders from these rows.

-- An item: its kind, its slug (`name`), and the business it belongs to, or none for a company item. Its versions carry
-- everything else.
alter table library_item add column entity text not null references entity;
alter table library_item add column kind text not null check (kind in ('legal', 'brand', 'design', 'code', 'infra', 'vendor', 'support'));
alter table library_item add column business text references business;
alter table library_item add constraint library_item_slug check (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(name) <= 80);
create unique index library_item_once on library_item (entity, kind, coalesce(business, ''), name);

-- Each file of a version names its path and its SHA-256: a file in object storage, a template in playbooks/, or a
-- GitLab tag in the library group (gitlab:library/<slug>@v<version>, pinned by the SHA-256 of the tag's commit id).
create function library_files_pinned(f jsonb) returns boolean language sql immutable set search_path = public, pg_temp as $$
	select jsonb_typeof(f) = 'array' and jsonb_array_length(f) > 0 and not exists (
		select from jsonb_array_elements(f) e
		where jsonb_typeof(e) <> 'object' or jsonb_typeof(e -> 'path') is distinct from 'string' or coalesce(e ->> 'sha256', '') !~ '^[0-9a-f]{64}$'
	)
$$;

-- G-82: one row per version. A draft has no reviewer; every later state names one who is not its author. The lifecycle
-- trigger below allows only 19's moves.
create table library_version (
	item text not null references library_item,
	version text not null check (version ~ '^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$'),
	status text not null check (status in ('draft', 'approved', 'deprecated', 'withdrawn')),
	title text not null check (length(title) between 1 and 200 and title !~ '[[:cntrl:]]'),
	description text not null check (length(description) between 1 and 2000),
	owner_role text not null references role,
	author text not null references role,
	reviewer text references role,
	counsel jsonb check (counsel is null or (jsonb_typeof(counsel -> 'confirmed_by') = 'string' and coalesce(counsel ->> 'confirmed_on', '') ~ '^\d{4}-\d{2}-\d{2}$' and coalesce(counsel ->> 'sha256', '') ~ '^[0-9a-f]{64}$')),
	license text not null check (length(license) between 1 and 200 and license !~ '[[:cntrl:]]'),
	terms_case text references compliance_case,
	files jsonb not null check (library_files_pinned(files)),
	variables text[] not null default '{}',
	fits jsonb not null default '{}' check (jsonb_typeof(fits) = 'object'),
	provenance jsonb not null check (jsonb_typeof(provenance) = 'object'),
	submitted_at timestamptz not null,
	approved_at timestamptz,
	withdrawn_reason text check (length(withdrawn_reason) between 1 and 500),
	primary key (item, version),
	constraint library_version_not_self check (reviewer is distinct from author),
	constraint library_version_reviewed check ((status = 'draft') = (reviewer is null)),
	check ((status = 'draft') = (approved_at is null)),
	check ((status = 'withdrawn') = (withdrawn_reason is not null))
);
-- The library search's text, as control's search query writes it (packages/control/library/library.ts).
create index library_version_search on library_version using gin (to_tsvector('english', title || ' ' || description || ' ' || fits::text));
create index library_version_status on library_version (status, item);

-- G-82 and 19's lifecycle: a version is submitted as a draft and newer than every version of its item; a draft is
-- approved, an approved version is deprecated only once a newer one is approved, and an approved or deprecated version
-- is withdrawn. Nothing else changes. An approved legal version carries counsel's confirmation of one of its files.
create function library_version_moves() returns trigger language plpgsql set search_path = public, pg_temp as $$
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
		return new;
	end if;
	if (new.item, new.version, new.title, new.description, new.owner_role, new.author, new.license, new.terms_case, new.files, new.variables, new.fits, new.provenance, new.submitted_at)
		is distinct from (old.item, old.version, old.title, old.description, old.owner_role, old.author, old.license, old.terms_case, old.files, old.variables, old.fits, old.provenance, old.submitted_at) then
		raise exception 'library %@%: a version''s content never changes; submit a new version (G-82)', old.item, old.version using errcode = '23514';
	end if;
	if not ((old.status, new.status) in (('draft', 'approved'), ('approved', 'deprecated'), ('approved', 'withdrawn'), ('deprecated', 'withdrawn'))) then
		raise exception 'library %@%: wrong_state % to %', old.item, old.version, old.status, new.status using errcode = '23514';
	end if;
	if old.status <> 'draft' and (new.reviewer, new.counsel, new.approved_at) is distinct from (old.reviewer, old.counsel, old.approved_at) then
		raise exception 'library %@%: its approval never changes', old.item, old.version using errcode = '23514';
	end if;
	if old.status = 'draft' and new.status = 'approved' and exists (select from library_version where item = new.item and status = 'approved' and string_to_array(version, '.')::integer[] > string_to_array(new.version, '.')::integer[]) then
		raise exception 'library %@%: older_than_approved', new.item, new.version using errcode = '23514';
	end if;
	if new.status = 'approved' and new.reviewer is not null and k = 'legal' and not exists (select from jsonb_array_elements(new.files) f where f ->> 'sha256' = new.counsel ->> 'sha256') then
		raise exception 'library %@%: legal_unconfirmed', new.item, new.version using errcode = '23514';
	end if;
	if new.status = 'deprecated' and not exists (select from library_version where item = new.item and status = 'approved' and string_to_array(version, '.')::integer[] > string_to_array(new.version, '.')::integer[]) then
		raise exception 'library %@%: deprecated only once a newer version is approved', new.item, new.version using errcode = '23514';
	end if;
	return new;
end $$;
create trigger library_version_moves before insert or update on library_version for each row execute function library_version_moves();

-- G-83: each venture's use of an item, at a version, with the variables it filled. Append-only: a venture that moves to
-- a newer version records a new instance, and its newest is the one in use. Only an approved version is taken.
create table library_instance (
	seq bigint generated by default as identity primary key,
	business text not null references business,
	item text not null,
	version text not null,
	variables jsonb not null default '{}' check (jsonb_typeof(variables) = 'object'),
	task text not null references task,
	recorded_at timestamptz not null,
	foreign key (item, version) references library_version
);
create index library_instance_current on library_instance (business, item, seq desc);

create function library_instance_approved() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if (select status from library_version where item = new.item and version = new.version) <> 'approved' then
		raise exception 'library %@%: not_reusable: a venture takes an approved version', new.item, new.version using errcode = '23514';
	end if;
	if (select business from task where id = new.task) is distinct from new.business then
		raise exception 'library %@%: the instance''s task is not of business %', new.item, new.version, new.business using errcode = '23514';
	end if;
	return new;
end $$;
create trigger library_instance_approved before insert on library_instance for each row execute function library_instance_approved();

-- G-83: the update task a new or withdrawn version opens, once per instance, target and urgency: a venture with a
-- routine update open whose version is then withdrawn gets a second, urgent one. `to_version` is null for a withdrawn
-- version with no approved successor yet. A newer target supersedes the open task of the same instance and urgency:
-- control cancels that task and names the new one in `superseded_by`.
create table library_update (
	business text not null references business,
	item text not null references library_item,
	from_version text not null,
	to_version text,
	task text not null unique references task,
	due_at timestamptz not null,
	blocks_checkout boolean not null,
	opened_at timestamptz not null,
	superseded_by text references task check (superseded_by <> task),
	foreign key (item, from_version) references library_version,
	foreign key (item, to_version) references library_version
);
create unique index library_update_once on library_update (business, item, from_version, coalesce(to_version, ''), blocks_checkout);

-- G-83: an update task is met only when the venture's newest instance of the item is at the task's `to` version or a
-- newer one, never on the GM's report alone. The reason it is not met, or null.
create function library_update_problem(p_task text) returns text language sql stable set search_path = public, pg_temp as $$
	select case
		when t.input ->> 'to' is null then 'no_successor'
		when n.version is null or string_to_array(n.version, '.')::integer[] < string_to_array(t.input ->> 'to', '.')::integer[] then 'not_moved'
	end
	from task t left join lateral (select version from library_instance where business = t.business and item = t.input ->> 'item' order by seq desc limit 1) n on true
	where t.id = p_task
$$;

create function task_acceptance_library_update() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	p text;
begin
	if (select name from task_type where id = new.task_type) is distinct from 'gm.library_update' then return new; end if;
	p := library_update_problem(new.task);
	if p is not null then
		raise exception 'task %: an update task is met only once the venture records the new version (G-83): %', new.task, p using errcode = '23514';
	end if;
	return new;
end $$;
create trigger task_acceptance_library_update before insert on task_acceptance for each row when (new.accepted) execute function task_acceptance_library_update();

-- G-81: a task type whose output the library holds, which control writes as it loads the registry.
alter table task_type add column reusable_kind text check (reusable_kind in ('legal', 'brand', 'design', 'code', 'infra', 'vendor', 'support'));

-- A result of such a type that control rejects for its search record is judged `library`, before any reviewer.
alter table task_acceptance drop constraint task_acceptance_via_check;
alter table task_acceptance add constraint task_acceptance_via_check check (via in ('schema', 'check', 'reviewer', 'sample', 'person', 'library'));
alter table task_acceptance add constraint task_acceptance_library_rejects check (via <> 'library' or not accepted);

-- acceptResult (spec/library/library.ts) on the newest `library.search` report of the run, or of the task for a
-- person's acceptance: the code it refuses with, or null.
create function library_search_problem(p_run text, p_task text) returns text language plpgsql stable set search_path = public, pg_temp as $$
declare
	r jsonb;
	d jsonb;
	st text;
begin
	select body into r from task_report
	where kind = 'library.search' and (case when p_run is null then task = p_task else run = p_run end)
	order by recorded_at desc, n desc limit 1;
	d := r -> 'decision';
	if jsonb_typeof(r -> 'query') is distinct from 'string' or jsonb_typeof(r -> 'considered') is distinct from 'array'
		or exists (select from jsonb_array_elements(r -> 'considered') c where jsonb_typeof(c) <> 'string')
		or jsonb_typeof(d) is distinct from 'object'
		or not ((d ->> 'kind' = 'new' and jsonb_typeof(d -> 'reason') = 'string')
			or (d ->> 'kind' in ('reuse', 'adapt') and jsonb_typeof(d -> 'item') = 'string' and jsonb_typeof(d -> 'version') = 'string'))
		or r ->> 'query' ~ '^\s*$' then
		return 'missing_search';
	end if;
	if d ->> 'kind' = 'new' then
		return case when d ->> 'reason' ~ '^\s*$' then 'new_without_reason' end;
	end if;
	select status into st from library_version where item = d ->> 'item' and version = d ->> 'version';
	if st is null then return 'unknown_item'; end if;
	if not (r -> 'considered') ? (d ->> 'item') then return 'decision_not_considered'; end if;
	if st = 'approved' or (st = 'deprecated' and d ->> 'kind' = 'adapt') then return null; end if;
	return 'not_reusable';
end $$;

create function task_acceptance_reuse() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	k text := (select reusable_kind from task_type where id = new.task_type);
	p text;
begin
	if k is null then return new; end if;
	p := library_search_problem(new.run, new.task);
	if p is not null then
		raise exception 'task %: a % result is accepted only with a library search record (G-81): %', new.task, k, p using errcode = '23514';
	end if;
	return new;
end $$;
create trigger task_acceptance_reuse before insert on task_acceptance for each row when (new.accepted) execute function task_acceptance_reuse();

-- The library group's tag writes are GitLab writes like any other (0035): a provider.called row for one needs its
-- action request.
insert into capability_operation values ('gitlab', 'library.tags.create'), ('gitlab', 'library.protected_tags.create');

reset role;
