-- An account that an API key pays for by the token, beside the plan logins (docs/spec/adr/0004-runtime-on-plan-usage.md).
-- Its runs cost cash: each holds a ceiling when it starts and records its cost when it ends, both in millionths of a
-- dollar. A plan account's runs have neither.
set role office_owner;

alter table plan_account add column billing text not null default 'plan' check (billing in ('plan', 'api_key'));
-- Why the provider last turned the account away, until a session on it gets an answer again.
alter table plan_account add column trouble text check (trouble in ('no_credit', 'sign_in_refused'));

alter table plan_usage add column ceiling_micros bigint check (ceiling_micros > 0);
alter table plan_usage add column cost_micros bigint check (cost_micros >= 0);
alter table plan_usage add check (case when ceiling_micros is null then cost_micros is null else (cost_micros is null) = (used_bps is null) end);
create index plan_usage_cash on plan_usage (reserved_at) where ceiling_micros is not null;

-- What API-key runs may cost in a month. The owner signs the cap in the treasury policy, and `cap_cents` is as much of it
-- as treasury holds money for, which control writes. The runner starts a run on an API key only within it
-- (docs/spec/05-treasury.md#paid-inference).
create table inference_budget (
	entity text primary key references entity,
	month text not null check (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
	cap_cents bigint not null check (cap_cents >= 0),
	signed_cents bigint not null check (signed_cents >= cap_cents),
	updated_at timestamptz not null
);

-- Treasury holds one obligation for it at a time.
create unique index obligation_inference on obligation (entity) where kind = 'inference' and closed_at is null;
-- The bookings of what runs cost, of which only the latest is read.
create index event_inference on event (entity, seq) where type = 'journal.posted' and payload ? 'inference';

insert into account values ('2400', 'Inference payable');

reset role;
