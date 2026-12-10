set role office_owner;

-- Build plan PR-09b, gate G-55: infrastructure change plans (docs/spec/16-objectives-and-delivery.md#infrastructure-changes).
-- packages/control/infra writes every row here as office_control, one transaction per command, each with its event.

-- The change plan replaces the 0001 stub. `body` holds every field the board checks, as packages/core/infra/plan.ts
-- parses it, and `digest` is the SHA-256 of its canonical JSON, so a changed field is a new digest that needs new votes.
-- A null business is company hosting, which belongs to no venture.
alter table change_plan add column entity text not null references entity;
alter table change_plan add column digest text not null check (digest ~ '^[0-9a-f]{64}$');
alter table change_plan add column body jsonb not null;
alter table change_plan add column state text not null default 'submitted' check (state in ('submitted', 'approved', 'rejected', 'returned', 'reserved', 'delegated', 'applied', 'failed', 'expired'));
alter table change_plan add column submitted_at timestamptz(3) not null;
alter table change_plan add check (entity = body ->> 'entity' and business is not distinct from body ->> 'business');

-- One seat's vote on one digest. A seat votes once per digest, and so does a role.
create table change_vote (
	plan text not null references change_plan,
	digest text not null check (digest ~ '^[0-9a-f]{64}$'),
	role text not null references role,
	title text not null,
	vote text not null check (vote in ('approve', 'reject', 'return')),
	checks text[],
	fields text[],
	voted_at timestamptz(3) not null,
	primary key (plan, digest, title),
	unique (plan, digest, role),
	check ((vote = 'reject') = (checks is not null) and (vote = 'return') = (fields is not null))
);

-- The S1 path: the CEO approved the plan alone, and the board reviews it by `due_at`, one business day later in the
-- control plane's time zone.
create table change_review (
	plan text primary key references change_plan,
	ticket text not null references ticket,
	approved_by text not null references role,
	opened_at timestamptz(3) not null,
	due_at timestamptz(3) not null check (due_at > opened_at)
);

-- The infra grant: the delegation of one reserved plan to one named worker, scoped to exactly the plan's region and
-- resources, with an expiry no later than the plan's.
create table infra_grant (
	plan text primary key references change_plan,
	digest text not null check (digest ~ '^[0-9a-f]{64}$'),
	worker text not null references role,
	region text not null,
	resources jsonb not null,
	issued_by text not null references role,
	issued_at timestamptz(3) not null,
	expires_at timestamptz(3) not null check (expires_at > issued_at)
);

-- A change in flight: control commits this row before it calls the executor's applier for the resource. Until the
-- resource's result is recorded, the daily run neither expires nor frees the plan, since the resource may have changed.
create table change_attempt (
	plan text not null references infra_grant,
	resource text not null,
	started_at timestamptz(3) not null,
	primary key (plan, resource)
);

-- What the executor's applier returned for each resource of a delegated plan. The board's record of the plan links to
-- these rows through `plan`.
create table change_result (
	plan text not null references infra_grant,
	resource text not null,
	change text not null check (change in ('create', 'resize', 'remove', 'start', 'stop')),
	worker text not null references role,
	receipt text not null,
	outcome text not null check (outcome in ('succeeded', 'failed')),
	applied_at timestamptz(3) not null,
	primary key (plan, resource),
	foreign key (plan, resource) references change_attempt
);

-- PR-09b decision D2: a reservation, and the subscription it belongs to, names either a business or, for company
-- hosting, only its entity (docs/spec/05-treasury.md#approval-limits).
alter table reservation add column entity text references entity;
alter table reservation alter column business drop not null;
alter table reservation add check (num_nonnulls(business, entity) = 1);
alter table subscription add column entity text references entity;
alter table subscription alter column business drop not null;
alter table subscription add check (num_nonnulls(business, entity) = 1);

-- G-19: the infra.change kind, as ACTION_KINDS holds it. Its spend approver is routed by the reserved amount and
-- decides under its `spend` delegation (decision D3); the board's two of three, under `infra`, is a separate approval
-- that control checks before treasury reserves.
insert into action_kind (kind, money_rail, permission, effect, standing_cover, approval, approvers, stop_runbook, rail, runbook) values
	('infra.change', false, 'spend', 'external', false, 'routed', null, false, null, false);

reset role;
