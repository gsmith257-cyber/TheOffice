set role office_owner;

-- The operating loop (docs/spec/14-operating-loop.md, build plan PR-09a).

-- One planned run of a cycle from the registry in packages/control/loop, recorded once, when its output parsed or when
-- it missed its deadline. Nobody updates a row: a run that missed stays missed, and its late output is refused. A
-- business cycle, such as a GM's daily review, has a row per business.
alter table cycle_run add column entity text not null references entity;
alter table cycle_run add column business text references business;
alter table cycle_run add column deadline timestamptz not null;
alter table cycle_run add column started_at timestamptz;
alter table cycle_run add column state text not null check (state in ('completed', 'missed'));
alter table cycle_run add column output jsonb;
alter table cycle_run add column reason text;
alter table cycle_run add column recorded_at timestamptz not null;
alter table cycle_run
	add check ((state = 'completed') = (output is not null)),
	add check ((state = 'missed') = (reason is not null)),
	add constraint cycle_run_once unique nulls not distinct (entity, loop, business, planned_at);

-- G-70: a mail connector's subscription writes run through the executor entry's inbound calls, which the adapter's
-- writesWithoutCapability lists, so their provider.called rows carry no action request. Every other mail write still
-- needs one.
delete from capability_operation where provider = 'm365-mail' and operation in ('subscription.create', 'subscription.renew');

reset role;
