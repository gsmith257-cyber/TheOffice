set role office_owner;

-- Build plan PR-12g, gates G-74 to G-76: provisioning plans, onboarding packets and the subscription register
-- (docs/spec/18-venture-infrastructure.md). packages/control/provisioning writes every row here as office_control, one
-- transaction per command, each with its event.

-- The provisioning plan replaces the 0001 stub. `body` is the plan as control accepted it, which
-- packages/core/provisioning/plan.ts checks; `label` is the id its author gave it. A null business is a company plan,
-- such as the internal GitLab, which belongs to no venture.
alter table provisioning_plan add column entity text not null references entity;
alter table provisioning_plan alter column business drop not null;
alter table provisioning_plan add column label text not null;
alter table provisioning_plan add column body jsonb not null;
alter table provisioning_plan add column state text not null default 'running' check (state in ('running', 'tearing_down'));
alter table provisioning_plan add column accepted_at timestamptz(3) not null;
-- One plan per business and label, and one per label for the company: a retried accept finds the plan it stored.
alter table provisioning_plan add unique nulls not distinct (entity, business, label);

-- One row per step of a plan. A step runs through its own path, and the row names that path's record: the change plan
-- the board reviews, the owner exception that carries its packet, or the purchase request. `subscription` is the
-- register record a change plan's or a purchase's reservation made. `teardown` follows the step at wind-down, and
-- `removal_plan` is the change plan that removes what a change plan created.
create table provisioning_step (
	plan text not null references provisioning_plan,
	step text not null,
	kind text not null check (kind in ('change_plan', 'purchase', 'owner_exception', 'configure')),
	owner_role text not null references role,
	state text not null default 'pending' check (state in ('pending', 'started', 'done', 'failed', 'blocked')),
	change_plan text unique references change_plan,
	owner_exception text unique references owner_exception,
	action_request text unique references action_request,
	subscription text unique references subscription,
	reason text,
	teardown text not null default 'none' check (teardown in ('none', 'waiting', 'started', 'done')),
	removal_plan text unique references change_plan,
	primary key (plan, step),
	check (change_plan is null or kind = 'change_plan'),
	check (removal_plan is null or kind = 'change_plan'),
	check (owner_exception is null or kind = 'owner_exception'),
	check (action_request is null or kind = 'purchase')
);

-- The onboarding packet an owner exception carries for a new vendor's account: the vendor and plan with a dated quote,
-- the cancellation path, the terms case and the sign-up steps.
alter table owner_exception add column packet jsonb;

-- The subscription register. Treasury inserts the record with its reservation (G-75) and it starts `active`; a
-- provisioning step then fills the register's fields once. `ends_on` is the day a cancelled subscription's term ends.
alter table subscription add column state text not null default 'active' check (state in ('active', 'renewal_due', 'cancelled', 'ended'));
alter table subscription add column vendor text;
alter table subscription add column plan_name text;
alter table subscription add column seats integer check (seats > 0);
alter table subscription add column unit_cents bigint check (unit_cents >= 0);
alter table subscription add column billing_period text check (billing_period = 'month');
alter table subscription add column cancellation text;
alter table subscription add column notice_days integer check (notice_days >= 0);
alter table subscription add column data_classes text[];
alter table subscription add column terms_case text;
alter table subscription add column item_kind text check (item_kind in ('hosting', 'domain', 'mailbox', 'tool', 'license'));
alter table subscription add column on_no_decision text check (on_no_decision in ('renew', 'cancel'));
alter table subscription add column provisioning_plan text references provisioning_plan;
alter table subscription add column step text;
alter table subscription add column registered_at timestamptz(3);
alter table subscription add column last_used_on date;
alter table subscription add column ends_on date;
alter table subscription add column review_task text references task;
alter table subscription add column cancel_task text references task;
-- The day the daily review first saw the last idle cancel task closed, which starts a fresh idle window.
alter table subscription add column cancel_closed_on date;
alter table subscription add check (registered_at is null or (vendor is not null and plan_name is not null and seats is not null and unit_cents is not null and billing_period is not null and cancellation is not null and notice_days is not null and data_classes is not null and item_kind is not null and on_no_decision is not null and renews_on is not null));
-- G-76: only hosting, domains and mailboxes renew with nobody deciding.
alter table subscription add check (on_no_decision is distinct from 'renew' or item_kind in ('hosting', 'domain', 'mailbox'));
alter table subscription add check ((state in ('cancelled', 'ended')) = (ends_on is not null));
alter table subscription add check (state <> 'renewal_due' or review_task is not null);

-- The lifecycle table of 18, as packages/core/provisioning/subscription.ts LIFECYCLE holds it: no other move, and the
-- register's fields are written once.
create function subscription_lifecycle() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if new.state is distinct from old.state and (old.state, new.state) not in (('active', 'renewal_due'), ('renewal_due', 'active'), ('renewal_due', 'cancelled'), ('active', 'cancelled'), ('cancelled', 'ended')) then
		raise exception 'subscription % cannot move from % to %', old.id, old.state, new.state using errcode = '23514';
	end if;
	if old.registered_at is not null and (new.owner_role, new.vendor, new.plan_name, new.seats, new.unit_cents, new.billing_period, new.cancellation, new.notice_days, new.data_classes, new.terms_case, new.item_kind, new.on_no_decision, new.provisioning_plan, new.step, new.registered_at)
		is distinct from (old.owner_role, old.vendor, old.plan_name, old.seats, old.unit_cents, old.billing_period, old.cancellation, old.notice_days, old.data_classes, old.terms_case, old.item_kind, old.on_no_decision, old.provisioning_plan, old.step, old.registered_at) then
		raise exception 'subscription % is registered: its register fields are written once', old.id using errcode = '23514';
	end if;
	return new;
end $$;
create trigger subscription_lifecycle before update on subscription for each row execute function subscription_lifecycle();

reset role;
