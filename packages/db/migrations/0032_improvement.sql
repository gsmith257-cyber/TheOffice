set role office_owner;

-- Build plan PR-15a: the improvement backlog (docs/spec/14-operating-loop.md#improvement-loop). packages/control/improvement
-- writes every row here as office_control, and nobody updates or deletes one: an item is filed, then assigned by the
-- weekly review, then closed with its pull request and its metric's value before and after, each a row of its own.

-- An item's source, the problem's key (one open item per entity and key; a repeat adds a signal), and for an agent's
-- proposal the role and run that filed it. Items filed from here on name a registered metric and every part of the
-- item; the rows 0023's filings wrote before keep their free-text metric.
alter table improvement_item drop constraint improvement_item_source_check;
alter table improvement_item add constraint improvement_item_source_check
	check (source in ('adhoc_repeat', 'ladder_l2', 'watchdog_alert', 'rejected_result', 'incident', 'agent'));
alter table improvement_item add column source_key text check (length(source_key) between 1 and 300);
alter table improvement_item add column proposed_by text references role;
alter table improvement_item add column run text references agent_run;
alter table improvement_item add constraint improvement_item_metric foreign key (metric) references metric (name) not valid;
alter table improvement_item add constraint improvement_item_whole
	check (entity is not null and source is not null and length(problem) >= 1 and length(proposed_change) >= 1 and evidence is not null and filed_at is not null) not valid;
alter table improvement_item add constraint improvement_item_agent check ((source = 'agent') = (proposed_by is not null and run is not null)) not valid;
alter table improvement_item add constraint improvement_item_keyed check ((source = 'agent') = (source_key is null)) not valid;
create index improvement_item_key on improvement_item (entity, source_key) where source_key is not null;

-- Each source record that showed an item's problem, once: the first is the filing, a repeat while the item is open adds
-- a row. usage_bps is the plan usage it cost, as the runner's ledger counts it. The weekly review ranks by these rows.
create table improvement_signal (
	item text not null references improvement_item,
	entity text not null references entity,
	ref text not null check (length(ref) between 1 and 300),
	usage_bps bigint not null check (usage_bps >= 0),
	at timestamptz not null,
	primary key (item, ref)
);
create index improvement_signal_at on improvement_signal (entity, at);

-- Each weekly review that ran, once per entity and planned time, written with its assignments, so a second run of the
-- same review assigns nothing even when the first assigned none.
create table improvement_review (
	entity text not null references entity,
	review timestamptz not null,
	reviewed_at timestamptz not null,
	primary key (entity, review)
);

-- The weekly review's assignment of an item to builders, once per item: its rank in the review, what ranked it, and the
-- /pstack:poteto-mode task that cites the item id.
create table improvement_assignment (
	item text primary key references improvement_item,
	entity text not null references entity,
	review timestamptz not null,
	rank integer not null check (rank >= 1),
	usage_bps bigint not null check (usage_bps >= 0),
	signals integer not null check (signals >= 0),
	task text not null check (task like '/pstack:poteto-mode %' and length(task) <= 20000 and strpos(task, item) > 0),
	task_sha256 text not null check (task_sha256 ~ '^[0-9a-f]{64}$'),
	assigned_at timestamptz not null,
	unique (entity, review, rank),
	foreign key (entity, review) references improvement_review
);

-- An item closes only with a linked pull request and its metric's value before and after: before as of the
-- assignment, after as of a time after the merge. Only an assigned item closes, once.
create table improvement_close (
	item text primary key references improvement_assignment,
	entity text not null references entity,
	pull_request text not null check (length(btrim(pull_request)) between 1 and 200),
	merged_at timestamptz not null,
	metric text not null references metric,
	before_value bigint not null,
	before_as_of timestamptz not null,
	after_value bigint not null,
	after_as_of timestamptz not null,
	closed_by text not null references role,
	closed_at timestamptz not null,
	check (after_as_of >= merged_at and after_as_of > before_as_of and closed_at >= after_as_of)
);

create function improvement_close_check() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	a record;
begin
	select s.assigned_at, s.entity, i.metric into a from improvement_assignment s join improvement_item i on i.id = s.item where s.item = new.item;
	-- An item never assigned: the foreign key refuses it.
	if not found then
		return new;
	end if;
	if new.entity is distinct from a.entity or new.metric is distinct from a.metric then
		raise exception 'improvement %: a close names its item''s entity and metric', new.item using errcode = '23514';
	end if;
	if new.before_as_of > a.assigned_at or new.merged_at < a.assigned_at then
		raise exception 'improvement %: the before value is read as of the assignment, and the pull request merges after it', new.item using errcode = '23514';
	end if;
	return new;
end $$;
create trigger improvement_close_check before insert on improvement_close for each row execute function improvement_close_check();

-- One open item per entity and problem key, whoever inserts it: the insert takes the advisory lock that control's file()
-- takes on the key, and is refused while an item with the key is open. It replaces 0023's index of one item per adhoc
-- key ever, so adhoc work that recurs after its item closed files a new item.
drop index improvement_item_adhoc;
create function improvement_item_open() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if new.source_key is null then
		return new;
	end if;
	perform pg_advisory_xact_lock(hashtext('theoffice improvement'), hashtext(new.entity || '/' || new.source_key));
	if exists (select from improvement_item i where i.entity = new.entity and i.source_key = new.source_key and not exists (select from improvement_close x where x.item = i.id)) then
		raise exception 'improvement %: % already has an open item', new.id, new.source_key using errcode = '23505';
	end if;
	return new;
end $$;
create trigger improvement_item_open before insert on improvement_item for each row execute function improvement_item_open();

reset role;
