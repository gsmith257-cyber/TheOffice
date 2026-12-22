set role office_owner;

-- control's side of library.publish (docs/spec/19-company-library.md#design-and-code): a design or code version names the
-- commit its tag is made from, so the approval files the publish of exactly that commit. The card pins only the commit
-- id's SHA-256, which cannot be read back.
alter table library_version add column commit_sha text;

-- A design or code version is one tag of its own project, at the commit it names. No other kind names a commit, and the
-- commit never changes, as the rest of a version's content (0039's library_version_moves).
create function library_version_tag() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	i record;
begin
	if tg_op = 'UPDATE' then
		if new.commit_sha is distinct from old.commit_sha then
			raise exception 'library %@%: a version''s content never changes; submit a new version (G-82)', old.item, old.version using errcode = '23514';
		end if;
		return new;
	end if;
	select kind, name into i from library_item where id = new.item;
	if i.kind in ('design', 'code') then
		if coalesce(new.commit_sha, '') !~ '^[0-9a-f]{40}$'
			or new.files is distinct from jsonb_build_array(jsonb_build_object('path', format('gitlab:library/%s@v%s', i.name, new.version), 'sha256', encode(sha256(convert_to(new.commit_sha, 'UTF8')), 'hex'))) then
			raise exception 'library %@%: not_its_tag', new.item, new.version using errcode = '23514';
		end if;
	elsif new.commit_sha is not null then
		raise exception 'library %@%: not_its_tag', new.item, new.version using errcode = '23514';
	end if;
	return new;
end $$;
create trigger library_version_tag before insert or update on library_version for each row execute function library_version_tag();

-- One project in the library group per design or code item: two items of one slug would publish to one project.
create unique index library_item_project on library_item (entity, name) where kind in ('design', 'code');
-- The publishes of one version, which its approval and the update job read.
create index action_request_library on action_request ((action ->> 'item'), (action ->> 'version')) where action ->> 'kind' = 'library.publish';
