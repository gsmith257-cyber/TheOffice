-- L164: an idea's market test runs as a live pilot of the venture it becomes, once the owner approves it. The owner answers
-- each registered test once, and what they approve is the most its venture's first tranche may hold.
set role office_owner;

create table test_approval (
	experiment text primary key references experiment,
	owner_exception text not null unique references owner_exception,
	outcome text not null check (outcome in ('approved', 'declined')),
	max_cents bigint not null check (max_cents > 0),
	reason text check (length(reason) between 1 and 500),
	decided_by text not null references role,
	decided_at timestamptz not null,
	check (outcome = 'approved' or reason is not null)
);

-- A test's window starts when the first purchase that names it was made, and its spend is what those purchases cost.
create index event_action_succeeded on event ((payload ->> 'action_request')) where type = 'action.transitioned' and payload ->> 'to' = 'succeeded';
create index action_request_experiment on action_request ((action ->> 'experiment')) where action ->> 'kind' = 'purchase' and action ->> 'experiment' is not null;
