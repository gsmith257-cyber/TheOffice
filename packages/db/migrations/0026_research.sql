set role office_owner;

-- Build plan PR-15: the research pipeline (docs/spec/10-research-and-ventures.md). packages/control/research writes
-- these rows; its README describes the memo format and each refusal.

-- G-40: an idea and its stage. An idea comes from a research memo, `research/<name>.md`, keyed by its path, and keeps
-- the memo's parsed fields and the SHA-256 of the file it came from. Archived is the only stage with a reason.
create table idea (
	id text primary key check (is_id(id, 'idea')),
	entity text not null references entity,
	source text not null check (source ~ '^research/[A-Za-z0-9][A-Za-z0-9._-]*\.md$'),
	digest text not null check (digest ~ '^[0-9a-f]{64}$'),
	facts jsonb not null check (jsonb_typeof(facts) = 'object'),
	stage text not null check (stage in ('source', 'screen', 'model', 'simulate', 'test', 'pitch', 'incubate', 'scale', 'archived')),
	archived_reason text check (length(archived_reason) between 1 and 500),
	filed_by text not null references role,
	filed_at timestamptz not null,
	unique (entity, source),
	check ((stage = 'archived') = (archived_reason is not null))
);

-- The research business: an idea has no business until Incubate creates the venture's, so its experiment and its
-- loss-cap ceiling hang off one business per entity that control opens at the entity's first registration. It is not
-- a venture: its state stays at the default, and no lifecycle moves it.
alter table business add column research boolean not null default false;
alter table business add constraint business_research_not_venture check (not research or state = 'incubating');
create unique index business_one_research on business (entity) where research;

-- G-41: a registered experiment keeps the fields it was registered with and the error rates control computed. A row
-- with none of them is a bare experiment, as the treasury's fixtures insert; a registration sets them all.
alter table experiment add column idea text references idea;
alter table experiment add column registration jsonb;
alter table experiment add column false_fail_bps integer check (false_fail_bps between 0 and 10000);
alter table experiment add column false_pass_bps integer check (false_pass_bps between 0 and 10000);
alter table experiment add column registered_by text references role;
alter table experiment add column registered_at timestamptz;
alter table experiment add constraint experiment_registered_whole check (
	num_nulls(idea, registration, false_fail_bps, false_pass_bps, registered_by, registered_at) in (0, 6)
);

-- The forecast archive (docs/spec/10-research-and-ventures.md#capital-review). control writes each forecast in the
-- transaction that makes it, as the Controller's archive. Nothing changes one later: no role holds UPDATE or DELETE,
-- and the trigger refuses both even for the table's owner.
create table forecast (
	id text primary key check (is_id(id, 'fct')),
	entity text not null references entity,
	subject text not null check (subject ~ '^(idea|exp|biz)_[0-9A-HJKMNP-TV-Z]{26}$'),
	kind text not null check (kind in ('memo', 'experiment', 'capital')),
	prediction jsonb not null check (jsonb_typeof(prediction) = 'object'),
	made_by text not null references role,
	made_at timestamptz not null
);
create index forecast_subject on forecast (subject);

create function forecast_is_write_once() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	raise exception 'forecast is archived and write-once: % refused', tg_op using errcode = '55000';
end $$;

create trigger forecast_write_once before update or delete or truncate on forecast
for each statement execute function forecast_is_write_once();

-- G-41: no registered experiment exists without its forecast. Checked at commit, so control inserts both in one
-- transaction in either order.
create function experiment_has_forecast() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if new.registration is not null and not exists (select from forecast where subject = new.id and kind = 'experiment') then
		raise exception 'experiment %: registered with no archived forecast (G-41)', new.id using errcode = '23514';
	end if;
	return null;
end $$;

create constraint trigger experiment_forecast after insert on experiment
deferrable initially deferred for each row execute function experiment_has_forecast();
