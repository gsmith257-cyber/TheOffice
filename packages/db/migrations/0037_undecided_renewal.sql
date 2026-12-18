set role office_owner;

-- An undecided renewal review is a follow-up (docs/spec/18-venture-infrastructure.md#subscriptions-and-licenses, gate
-- G-76): a subscription the notice deadline renewed, with nobody deciding, opens one follow-up of kind
-- `undecided_renewal` for the role above its accountable role, and it climbs the accountability chain like any other
-- (docs/spec/14-operating-loop.md#accountability). Its item is the subscription.
alter table followup drop constraint followup_kind_check;
alter table followup add constraint followup_kind_check check (kind in ('unassigned', 'stalled', 'capacity', 'overdue_ticket', 'objective_at_risk', 'objective_no_data', 'undecided_renewal'));
alter table followup drop constraint followup_source_check;
alter table followup add constraint followup_source_check check (source in ('task', 'ticket', 'key_result', 'business', 'subscription'));

-- The watchdog pass reads each renewing subscription's latest renewal decision, a role's or the deadline's, from its
-- events.
create index event_renewal_decided on event ((payload ->> 'subscription'), seq) where type = 'subscription.renewal_decided';

reset role;
