set role office_owner;

-- A brand, vendor or support version's own text, { path: text }, one for each file the version pins
-- (docs/spec/19-company-library.md#item-cards): its reviewer reads what it approves, and a session that reuses it reads
-- the item, not a card that names a file nobody holds. A legal version's text is its playbooks/ file, an infra
-- version's is its template, and a design or code version's is at its commit. office_control's update grant leaves the
-- column out, so a version's text never changes.
create function library_texts_pinned(files jsonb, texts jsonb) returns boolean language sql immutable set search_path = pg_catalog, pg_temp as $$
	select jsonb_typeof(texts) = 'object' and (select count(*) from jsonb_object_keys(texts)) = jsonb_array_length(files)
		and not exists (select from jsonb_array_elements(files) f where encode(sha256(convert_to(texts ->> (f ->> 'path'), 'UTF8')), 'hex') is distinct from f ->> 'sha256')
$$;
alter table library_version add column texts jsonb check (texts is null or library_texts_pinned(files, texts));
