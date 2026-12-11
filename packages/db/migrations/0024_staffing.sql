set role office_owner;

-- Build plan PR-12c: staffing allowances per route, worker records and their lifecycle, staffing requests with their
-- routing and the Controller's input (docs/spec/06-agents-and-models.md#hiring-workers). Every allowance is basis
-- points of one route's weekly limit, as plan_usage is. packages/core/staffing holds the rules; these constraints are
-- the ones a direct write cannot get around.

-- G-19: the staffing request kind, as packages/core/authority/kinds.ts holds it. control routes it to the director, the
-- CEO, or the owner as a policy change.
insert into action_kind (kind, money_rail, permission, effect, standing_cover, approval, approvers, stop_runbook, rail, runbook) values
	('staffing.request', false, 'staff', 'internal', false, 'routed', null, false, null, false);

-- The layered allowances below each route's Workers share: a director pool, a venture's allowance (from its director's
-- pool, or from the CEO pool when `pool` is null), or a department's. The CEO pool is the share less these, which the
-- operating policy sets, so control checks it. One row per holder and route; control updates its amount, and the CEO a
-- venture's pool.
create table staffing_allowance (
	entity text not null references entity,
	route text not null references plan_account,
	holder text not null check (holder in ('director', 'venture', 'department')),
	business text references business,
	department text check (department in ('research', 'finance', 'compliance', 'platform')),
	director text references role,
	pool text references role,
	amount_bps integer not null check (amount_bps between 0 and 10000),
	set_by text not null references role,
	set_at timestamptz not null,
	check ((holder = 'venture') = (business is not null)),
	check ((holder = 'department') = (department is not null)),
	check ((holder = 'director') = (director is not null)),
	check (pool is null or holder = 'venture')
);
create unique index staffing_allowance_holder on staffing_allowance (entity, route, holder, coalesce(business, department, director));

-- A staffing request (stf_): what the hiring manager, the CEO or a director decided alone (`self`), or a request beyond
-- that, which names its action request, the decider control routed it to, and the StaffingFacts snapshot (G-38).
alter table staffing_request add column entity text references entity;
alter table staffing_request add column department text check (department in ('research', 'finance', 'compliance', 'platform'));
alter table staffing_request add column director text references role;
alter table staffing_request add column act text check (act in ('hire', 'resize', 'retire', 'assign', 'allowance'));
alter table staffing_request add column worker text references role;
alter table staffing_request add column skill text check (skill ~ '^[a-z][a-z0-9-]{0,63}$');
alter table staffing_request add column task_types text[];
alter table staffing_request add column tier text check (tier in ('small', 'fast', 'strong', 'frontier'));
alter table staffing_request add column allowance_bps integer check (allowance_bps between 0 and 10000);
alter table staffing_request add column route text references plan_account;
alter table staffing_request add column justification jsonb;
alter table staffing_request add column decider text check (decider in ('self', 'director', 'ceo', 'owner'));
alter table staffing_request add column need_bps integer check (need_bps >= 0);
alter table staffing_request add column facts jsonb;
alter table staffing_request add column action_request text unique references action_request;
alter table staffing_request add column filed_at timestamptz;
alter table staffing_request add check ((decider = 'self') = (action_request is null));
alter table staffing_request add check ((decider = 'self') = (facts is null));

-- A hired worker: its own `worker` role, the holder it draws on, its hire's skill, task types, tier, route and weekly
-- allowance, and its lifecycle state (docs/spec/03-domain-model.md#worker-lifecycle).
create table worker (
	role text primary key references role,
	entity text not null references entity,
	business text references business,
	department text check (department in ('research', 'finance', 'compliance', 'platform')),
	skill text not null check (skill ~ '^[a-z][a-z0-9-]{0,63}$'),
	task_types text[] not null check (cardinality(task_types) > 0),
	tier text not null check (tier in ('small', 'fast', 'strong', 'frontier')),
	route text not null references plan_account,
	allowance_bps integer not null check (allowance_bps between 1 and 10000),
	state text not null check (state in ('active', 'paused', 'retired')),
	manager text not null references role,
	request text not null references staffing_request,
	hired_at timestamptz not null,
	retired_at timestamptz,
	retired_reason text check (retired_reason in ('manager', 'idle')),
	check ((business is null) <> (department is null)),
	check ((state = 'retired') = (retired_at is not null)),
	check ((state = 'retired') = (retired_reason is not null))
);
create index worker_holder on worker (entity, route, coalesce(business, department)) where state <> 'retired';
create index task_owner_role on task (owner_role);

-- The worker lifecycle's moves (G-39): a worker starts active, active and paused trade places, either retires, and
-- retired is terminal. With three states, an active insert and no change to a retired row are the whole check.
create function worker_lifecycle() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if tg_op = 'INSERT' then
		if new.state <> 'active' then
			raise exception 'worker %: a hire starts active, not %', new.role, new.state using errcode = '55000';
		end if;
	elsif old.state = 'retired' then
		raise exception 'worker %: retired is terminal', old.role using errcode = '55000';
	end if;
	return new;
end $$;
create trigger worker_lifecycle before insert or update on worker for each row execute function worker_lifecycle();

-- An assigned allowance never exceeds the part of the layer above it that is unassigned: a holder's non-retired workers
-- never sum past its allowance on the route, and a director's ventures never sum past its pool. Each check locks the
-- row it sums against first, so two writes for the last of one allowance take turns, and the second's sum, a statement
-- of its own, sees the first. That holds only under READ COMMITTED, where each statement reads a snapshot taken after
-- the lock: under REPEATABLE READ or SERIALIZABLE the sum reads the transaction's first snapshot, which can predate a
-- write that committed while it waited, and SERIALIZABLE detects no conflict with a READ COMMITTED writer. So a write
-- that a sum checks runs under READ COMMITTED only, as control's own transactions do.
create function staffing_fits() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	cap integer;
	used bigint;
	moved boolean;
begin
	if tg_table_name = 'worker' then
		if new.state = 'retired' then
			return new;
		end if;
	end if;
	if current_setting('transaction_isolation') <> 'read committed' then
		raise exception '%: staffing allowances are written under read committed, not %', tg_table_name, current_setting('transaction_isolation') using errcode = '25000';
	end if;
	if tg_table_name = 'worker' then
		select amount_bps into cap from staffing_allowance a where a.entity = new.entity and a.route = new.route
			and ((new.business is not null and a.holder = 'venture' and a.business = new.business) or (new.department is not null and a.holder = 'department' and a.department = new.department))
			for update;
		select coalesce(sum(allowance_bps), 0) into used from worker w where w.entity = new.entity and w.route = new.route and w.state <> 'retired' and w.role <> new.role
			and w.business is not distinct from new.business and w.department is not distinct from new.department;
		if used + new.allowance_bps > coalesce(cap, 0) then
			raise exception 'worker %: workers would hold % of an allowance of % bps', new.role, used + new.allowance_bps, coalesce(cap, 0) using errcode = '23514';
		end if;
		return new;
	end if;
	-- A director pool, and the pool a venture is in, belong to a role titled director.
	if coalesce(new.director, new.pool) is not null and (select name from role where id = coalesce(new.director, new.pool)) is distinct from 'director' then
		raise exception 'staffing allowance on %: % names a role titled %, not a director', new.route, coalesce(new.director, new.pool), (select name from role where id = coalesce(new.director, new.pool)) using errcode = '23514';
	end if;
	-- Only the CEO puts a venture in a director's pool, moves it to another or takes it back to the CEO pool
	-- (docs/spec/06-agents-and-models.md#staffing-allowances). A new row in the pool of the director that already
	-- supervises the venture on another route is no move. An upsert fires this as an insert first, then as the update it
	-- becomes.
	if new.holder = 'venture' then
		if tg_op = 'UPDATE' then
			moved := new.pool is distinct from old.pool;
		else
			moved := new.pool is not null and not exists (select from staffing_allowance a where a.entity = new.entity and a.business = new.business and a.pool = new.pool);
		end if;
		if moved and (select name from role where id = new.set_by) is distinct from 'ceo' then
			raise exception 'staffing allowance %: only the CEO puts a venture in a director''s pool or moves it', new.business using errcode = '23514';
		end if;
	end if;
	if new.holder in ('venture', 'department') then
		select coalesce(sum(allowance_bps), 0) into used from worker w where w.entity = new.entity and w.route = new.route and w.state <> 'retired'
			and w.business is not distinct from new.business and w.department is not distinct from new.department;
		if used > new.amount_bps then
			raise exception 'staffing allowance %: below the % bps its workers hold', coalesce(new.business, new.department), used using errcode = '23514';
		end if;
	end if;
	if new.pool is not null then
		select amount_bps into cap from staffing_allowance a where a.entity = new.entity and a.route = new.route and a.holder = 'director' and a.director = new.pool for update;
		select coalesce(sum(amount_bps), 0) into used from staffing_allowance a where a.entity = new.entity and a.route = new.route and a.pool = new.pool and a.business <> new.business;
		if used + new.amount_bps > coalesce(cap, 0) then
			raise exception 'staffing allowance %: director pool % would hold % of % bps', new.business, new.pool, used + new.amount_bps, coalesce(cap, 0) using errcode = '23514';
		end if;
	end if;
	if new.holder = 'director' then
		select coalesce(sum(amount_bps), 0) into used from staffing_allowance a where a.entity = new.entity and a.route = new.route and a.pool = new.director;
		if used > new.amount_bps then
			raise exception 'director pool %: below the % bps its ventures hold', new.director, used using errcode = '23514';
		end if;
	end if;
	return new;
end $$;
create trigger worker_within_allowance before insert or update on worker for each row execute function staffing_fits();
create trigger staffing_allowance_fits before insert or update on staffing_allowance for each row execute function staffing_fits();

-- A venture has one supervisor: every director pool that holds it, on any route, is one director's; the CEO pool is no
-- supervisor (docs/spec/06-agents-and-models.md#staffing-allowances). A move takes the venture's rows on every route in
-- one transaction, so the check is deferred to commit and judges the state the transaction leaves. The lock on the
-- venture makes two transactions' checks take turns, and the second's count, a statement after the lock under READ
-- COMMITTED (staffing_fits refuses any other level), sees the first's commit.
create function staffing_one_supervisor() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	perform pg_advisory_xact_lock(hashtext('theoffice staffing supervisor'), hashtext(new.business));
	if (select count(distinct a.pool) from staffing_allowance a where a.entity = new.entity and a.business = new.business) > 1 then
		raise exception 'staffing allowance %: a venture has one supervisor, and its routes name more than one director''s pool', new.business using errcode = '23514';
	end if;
	return null;
end $$;
create constraint trigger staffing_one_supervisor after insert or update of pool on staffing_allowance deferrable initially deferred
	for each row when (new.pool is not null) execute function staffing_one_supervisor();

-- G-38: the Controller's input on a routed staffing request. Its numbers are the snapshot control filed, and it adds a
-- recommendation; one input per request.
create table staffing_input (
	staffing_request text primary key references staffing_request,
	controller text not null references role,
	facts jsonb not null,
	recommendation text not null check (recommendation in ('approve', 'reject')),
	reason text not null check (length(reason) between 1 and 2000),
	recorded_at timestamptz not null
);

create function staffing_input_matches() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	filed jsonb;
begin
	if (select name from role where id = new.controller) is distinct from 'controller' then
		raise exception 'staffing input on %: only the Controller answers the consult', new.staffing_request using errcode = '23514';
	end if;
	select facts into filed from staffing_request where id = new.staffing_request;
	if filed is null or canonical_json(filed) <> canonical_json(new.facts) then
		raise exception 'staffing input on %: its numbers differ from the StaffingFacts snapshot (G-38)', new.staffing_request using errcode = '23514';
	end if;
	return new;
end $$;
create trigger staffing_input_matches before insert on staffing_input for each row execute function staffing_input_matches();

-- docs/spec/04-authority.md#separation-of-duties: a CEO staffing decision cites the Controller's input, and the owner's
-- policy change states its cash cost there too. A director decides only the requests of ventures in its own pool, which
-- control stores on the request. Whatever path writes the decision, the row meets both.
create function decision_staffing_input() returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
	stf text;
	title text;
begin
	select action ->> 'staffing' into stf from action_request where id = new.action_request and action ->> 'kind' = 'staffing.request';
	if stf is null then
		return new;
	end if;
	select name into title from role where id = new.approver;
	if title in ('ceo', 'owner') and not exists (select from staffing_input where staffing_request = stf) then
		raise exception 'decision on %: a CEO or owner staffing decision cites the Controller''s input', new.action_request using errcode = '23514';
	end if;
	if title = 'director' and (select director from staffing_request where id = stf) is distinct from new.approver then
		raise exception 'decision on %: only the director whose pool holds the venture decides it', new.action_request using errcode = '23514';
	end if;
	return new;
end $$;
create trigger decision_staffing_input before insert on decision for each row execute function decision_staffing_input();

reset role;
