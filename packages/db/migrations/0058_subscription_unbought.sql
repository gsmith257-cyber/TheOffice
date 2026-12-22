set role office_owner;

-- R4a gap 4: a purchase's subscription starts when treasury reserves it, so one whose buying request then ends with
-- nothing bought (failed, expired or returned) ends at once, from active or renewal_due, without a cancellation
-- (docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses). The lifecycle table, as
-- packages/core/provisioning/subscription.ts LIFECYCLE holds it, gains those two moves; the rest of the trigger is 0031's.
create or replace function subscription_lifecycle() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if new.state is distinct from old.state and (old.state, new.state) not in (('active', 'renewal_due'), ('renewal_due', 'active'), ('renewal_due', 'cancelled'), ('active', 'cancelled'), ('cancelled', 'ended'), ('active', 'ended'), ('renewal_due', 'ended')) then
		raise exception 'subscription % cannot move from % to %', old.id, old.state, new.state using errcode = '23514';
	end if;
	if old.registered_at is not null and (new.owner_role, new.vendor, new.plan_name, new.seats, new.unit_cents, new.billing_period, new.cancellation, new.notice_days, new.data_classes, new.terms_case, new.item_kind, new.on_no_decision, new.provisioning_plan, new.step, new.registered_at)
		is distinct from (old.owner_role, old.vendor, old.plan_name, old.seats, old.unit_cents, old.billing_period, old.cancellation, old.notice_days, old.data_classes, old.terms_case, old.item_kind, old.on_no_decision, old.provisioning_plan, old.step, old.registered_at) then
		raise exception 'subscription % is registered: its register fields are written once', old.id using errcode = '23514';
	end if;
	return new;
end $$;

-- L82 D1 (a): the executor reads the company subscription with infra/subscription.json's account read, under its
-- managed identity, to verify the owner's Azure account. It is a company tool's read with no connector and no business,
-- so 0047's event_chain records its provider.called row only once tool_operation lists it.
insert into tool_operation (provider, operation) values ('azure', 'account.read');
