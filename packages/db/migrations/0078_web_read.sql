set role office_owner;

-- What a research task read of the public web (docs/spec/08-connectors.md#web-fetch, lead decision L143). The executor
-- writes the row before it asks the site, so a task's count holds however the read ends, and ends it once: with the
-- page's text and the SHA-256 of what the site sent, or with why there is none. A row never changes after that, so what
-- a claim cites stays what its author read. The text is redacted before it is stored, and it is untrusted.
create table web_read (
	id text primary key check (is_id(id, 'web')),
	entity text not null references entity,
	task text not null references task,
	run text not null references agent_run,
	at timestamptz not null,
	host text not null,
	url text not null check (url like 'https://%' and length(url) <= 4000),
	-- The search it ran, or null for a page.
	source text,
	ended_at timestamptz,
	refusal text check (refusal in ('robots', 'not_public', 'redirected', 'http_error', 'unsupported', 'no_answer')),
	detail text check (length(detail) between 1 and 500),
	final_url text,
	title text,
	body text check (length(body) <= 100000),
	sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
	truncated boolean,
	links text[],
	check ((refusal is null) = (detail is null)),
	check ((body is null) = (sha256 is null) and (body is null) = (final_url is null) and (body is null) = (truncated is null) and (body is null) = (links is null)),
	check ((ended_at is null) = (refusal is null and body is null) and not (refusal is not null and body is not null))
);
create index web_read_task on web_read (task);
create index web_read_host on web_read (host, at);

-- It reads agent_run, which the executor may not.
create function web_read_rules() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
	if tg_op = 'UPDATE' then
		if old.ended_at is not null then
			raise exception 'web read %: a read that ended never changes', old.id using errcode = '55000';
		end if;
		return new;
	end if;
	if new.ended_at is not null then
		raise exception 'web read %: a read starts before it ends', new.id using errcode = '23514';
	end if;
	if not exists (select from agent_run r where r.id = new.run and r.task = new.task and r.entity = new.entity and r.finished_at is null) then
		raise exception 'web read %: run % is no open run of task %', new.id, new.run, new.task using errcode = '23514';
	end if;
	return new;
end $$;
create trigger web_read_rules before insert or update on web_read for each row execute function web_read_rules();

-- The reader's calls, recorded as 0047's company tools record theirs.
insert into tool_operation (provider, operation) values ('web', 'page.get'), ('web', 'search.get'), ('web', 'robots.get');
