set role office_owner;

-- Build plan PR-12: the runner, the plan-usage ledger, the company's MCP tools and the feed cycle's processor backfill.

-- A run names its entity, which every event of the run carries, the SHA-256 of the key its MCP server and sandbox hooks
-- present to control, whether it runs in a sandbox, and the MCP tools its task type grants. control answers a tool
-- call or a hook only for an unfinished run whose key matches (packages/control/tools/server.ts).
alter table agent_run add column entity text references entity;
alter table agent_run add column tool_key_sha256 text check (tool_key_sha256 ~ '^[0-9a-f]{64}$');
alter table agent_run add column sandbox boolean not null default false;
alter table agent_run add column tools text[] not null default '{}'
	check (tools <@ array['query', 'submit', 'decide', 'request_action', 'consult', 'propose_claim', 'propose_improvement', 'report']);

-- The plan accounts the owner signed in on the runner, one route each (ADR 0004). The runner records what each tool
-- last reported about the account's week, a limit-reached pause until its reset, and a warning or suspension, which
-- takes the account out of routing.
create table plan_account (
	id text primary key check (id ~ '^[a-z][a-z0-9-]{0,31}$'),
	tool text not null check (tool in ('claude-code', 'codex')),
	route_order integer not null unique check (route_order > 0),
	used_bps integer check (used_bps between 0 and 10000),
	week_resets_at timestamptz,
	paused_until timestamptz,
	removed text check (removed in ('warned', 'suspended')),
	reported_at timestamptz,
	check ((used_bps is null) = (week_resets_at is null))
);

-- A warning or a suspension is final for every role: the account leaves routing until the owner acts (ADR 0004), and
-- the owner brings an account back by signing it in under a new id, so this row stays as the record of what happened
-- (packages/runner/README.md#live-runbook).
create function plan_account_removal_is_final() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	raise exception 'plan_account %: a % account leaves routing until the owner acts', old.id, old.removed using errcode = '55000';
end $$;

create trigger plan_account_removal_final before update on plan_account
for each row when (old.removed is not null and new.removed is distinct from old.removed) execute function plan_account_removal_is_final();

-- The usage ledger: each run's estimate, reserved against its account at dispatch, and the usage the runner recorded
-- when it finished.
create table plan_usage (
	run text primary key references agent_run,
	account text not null references plan_account,
	priority text not null check (priority in ('P0', 'P1', 'P2', 'P3')),
	estimate_bps integer not null check (estimate_bps between 0 and 10000),
	used_bps integer check (used_bps between 0 and 10000),
	reserved_at timestamptz not null default now()
);
create index plan_usage_account on plan_usage (account, reserved_at);

-- A run's recorded usage is final: used_bps goes from null to a value once, when the run finishes.
create function plan_usage_is_final() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	raise exception 'plan_usage %: a finished run''s usage is final', old.run using errcode = '55000';
end $$;

create trigger plan_usage_final before update on plan_usage
for each row when (old.used_bps is not null) execute function plan_usage_is_final();

-- What the report tool attaches to a task: an artifact or a result, such as venture.daily_report.
create table task_report (
	run text not null references agent_run,
	n integer not null check (n > 0),
	task text not null references task,
	kind text not null check (kind ~ '^[a-z_]+(\.[a-z_]+)*$'),
	body jsonb not null,
	body_sha256 text not null check (body_sha256 ~ '^[0-9a-f]{64}$'),
	recorded_at timestamptz not null default now(),
	primary key (run, n)
);

-- The processor backfills the feed cycle finished: one per connector and cycle, and one per lifted owner stop, which
-- the unique index keeps to once. A backfill a stop refused leaves no row, so the next cycle runs it again.
create table backfill_run (
	connector text not null references connector,
	stop text references hold,
	since timestamptz not null,
	stored integer not null check (stored >= 0),
	finished_at timestamptz not null
);
create unique index backfill_run_once_per_stop on backfill_run (connector, stop) where stop is not null;
create index backfill_run_latest on backfill_run (connector, finished_at) where stop is null;

-- An evaluation record under G-36: the key is the SHA-256 over the skill, the task type, the tier binding and the tools,
-- and the runner starts a run only when replay, shadow and canary records for its key passed.
alter table evaluation add column key_sha256 text check (key_sha256 ~ '^[0-9a-f]{64}$');
alter table evaluation add column stage text check (stage in ('replay', 'shadow', 'canary'));
alter table evaluation add column passed boolean;
alter table evaluation add column recorded_at timestamptz;
alter table evaluation add check ((key_sha256 is null) = (stage is null) and (stage is null) = (passed is null));

reset role;
