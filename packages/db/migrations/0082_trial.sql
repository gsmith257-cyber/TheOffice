set role office_owner;

-- G-36's shadow stage on live inputs (docs/spec/06-agents-and-models.md#evaluation-stages, L157). A changed version of a
-- task type that is live first runs as trials: sessions on the type's due tasks whose every call control answers as it
-- would for real and then rolls back. A trial counts as no run of its task, unless its session failed.
alter table agent_run add column trial boolean not null default false;
alter table agent_run add constraint agent_run_trial_key check (not trial or evaluation_key is not null);

-- What each result a trial attached came to, which is all control keeps of it. The trial's last row decides.
create table trial_result (
	run text not null references agent_run,
	n int not null check (n > 0),
	accepted boolean not null,
	reason text check (accepted or reason is not null),
	recorded_at timestamptz not null,
	primary key (run, n)
);
