set role office_owner;

-- Build plan PR-15c: the research team (docs/spec/10-research-and-ventures.md#the-research-team). The specialists'
-- records, the simulation runs and the independent reviewer's grade. packages/control/research writes every row but a
-- run's result, which packages/runner/simulation records once.

-- An idea comes from a memo, keyed by its path, or from an idea card, keyed by its buyer and problem. A card whose key
-- matches an idea that is not archived merges into it, so the index allows one such idea per key.
alter table idea alter column source drop not null;
alter table idea alter column digest drop not null;
alter table idea add column card_key text check (length(card_key) between 3 and 4100);
alter table idea add constraint idea_from_memo_or_card check ((source is null) = (digest is null) and (source is null) = (card_key is not null));
create unique index idea_one_live_card_key on idea (entity, card_key) where stage <> 'archived';
-- G-40: the CEO's override of an owner-time estimate over the limit, by role.
alter table idea add column owner_minutes_override text references role;

-- Every card filed: the one that filed its idea, and each duplicate that merged into it. Its author can never move the
-- idea (G-66).
create table idea_card (
	id text primary key check (is_id(id, 'card')),
	entity text not null references entity,
	idea text not null references idea,
	author text not null references role,
	card jsonb not null check (jsonb_typeof(card) = 'object'),
	merged boolean not null,
	filed_at timestamptz not null
);
create index idea_card_idea on idea_card (idea);
create unique index idea_card_one_filing on idea_card (idea) where not merged;

-- G-64: a pattern card states, for this pattern, each kind of expression it does not copy, as text that is not blank. A
-- missing item reads as null, which the coalesce turns into a refusal.
create table pattern_card (
	id text primary key check (is_id(id, 'pat')),
	entity text not null references entity,
	idea text not null references idea,
	author text not null references role,
	card jsonb not null check (coalesce(
		jsonb_typeof(card #> '{not_copied,names}') = 'string' and card #>> '{not_copied,names}' ~ '\S'
		and jsonb_typeof(card #> '{not_copied,trademarks}') = 'string' and card #>> '{not_copied,trademarks}' ~ '\S'
		and jsonb_typeof(card #> '{not_copied,logos}') = 'string' and card #>> '{not_copied,logos}' ~ '\S'
		and jsonb_typeof(card #> '{not_copied,text}') = 'string' and card #>> '{not_copied,text}' ~ '\S'
		and jsonb_typeof(card #> '{not_copied,images}') = 'string' and card #>> '{not_copied,images}' ~ '\S'
		and jsonb_typeof(card #> '{not_copied,designs}') = 'string' and card #>> '{not_copied,designs}' ~ '\S'
		and jsonb_typeof(card #> '{not_copied,data}') = 'string' and card #>> '{not_copied,data}' ~ '\S',
		false
	)),
	filed_at timestamptz not null
);
create index pattern_card_idea on pattern_card (idea);

-- An idea's latest evidence pack is the one whose evidence_pack.filed event came last, since two packs may carry one
-- filing instant.
create table evidence_pack (
	id text primary key check (is_id(id, 'evp')),
	entity text not null references entity,
	idea text not null references idea,
	author text not null references role,
	pack jsonb not null check (jsonb_typeof(pack) = 'object'),
	filed_at timestamptz not null
);
create index evidence_pack_idea on evidence_pack (idea);

-- A model record never changes: a simulation report cites it. A new record names the one it replaces, and the indexes
-- keep each idea's records one chain, so its latest is the one nothing replaces.
create table model_record (
	id text primary key check (is_id(id, 'mdl')),
	entity text not null references entity,
	idea text not null references idea,
	author text not null references role,
	record jsonb not null check (jsonb_typeof(record -> 'simulation') = 'object' and jsonb_typeof(record -> 'test') = 'object'),
	replaces text references model_record,
	filed_at timestamptz not null
);
create index model_record_idea on model_record (idea);
create unique index model_record_first on model_record (idea) where replaces is null;
create unique index model_record_replaced_once on model_record (replaces);

-- G-65: control files a run with its model record, variant, seed, run count, CPU cap and holdback policy. The runner reads
-- the model record by id, runs the code, and records the code version, the inputs it ran, the CPU time and the result,
-- or why it failed. A finished run never changes.
create table simulation_run (
	id text primary key check (is_id(id, 'sim')),
	entity text not null references entity,
	idea text not null references idea,
	model text not null references model_record,
	variant jsonb not null check (jsonb_typeof(variant) = 'object'),
	rerun_of text references simulation_run,
	seed bigint not null check (seed between 0 and 4294967295),
	runs integer not null check (runs between 1 and 10000000),
	cpu_seconds_max integer not null check (cpu_seconds_max between 1 and 3600),
	holdbacks jsonb not null check (jsonb_typeof(holdbacks) = 'object'),
	submitted_by text not null references role,
	submitted_at timestamptz not null,
	state text not null default 'submitted' check (state in ('submitted', 'succeeded', 'failed')),
	code_version text check (code_version ~ '^[0-9a-f]{64}$'),
	inputs jsonb,
	result jsonb,
	cpu_ms integer check (cpu_ms >= 0),
	failure text check (failure in ('sandbox_unavailable', 'cpu_cap', 'wall_cap', 'crashed', 'bad_output')),
	finished_at timestamptz,
	check ((state = 'submitted') = (finished_at is null)),
	check ((state = 'succeeded') = (result is not null)),
	check ((state = 'failed') = (failure is not null)),
	check (state <> 'succeeded' or num_nulls(code_version, inputs, cpu_ms) = 0)
);
create index simulation_run_idea on simulation_run (idea);
-- A model record has one base run that is submitted or succeeded (G-65), so a marginal result is not drawn again on new
-- seeds until it passes. A failed one leaves the index and may be retried. A rerun of the base run has its variant too.
create unique index simulation_run_one_base on simulation_run (model) where variant ->> 'kind' = 'base' and rerun_of is null and state <> 'failed';

create function simulation_run_is_final() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	if old.state <> 'submitted' then
		raise exception 'simulation run % is finished: % refused', old.id, tg_op using errcode = '55000';
	end if;
	return new;
end $$;
create trigger simulation_run_final before update on simulation_run for each row execute function simulation_run_is_final();

-- The simulation analyst's report. control computes the Simulate rule from the base run and the model record's test,
-- whose spend ceiling is the loss cap, and the check holds the stored numbers to it (G-66). It also holds the test's
-- error rates, which control computes with power.ts's sum.
create table simulation_report (
	id text primary key check (is_id(id, 'srp')),
	entity text not null references entity,
	idea text not null references idea,
	model text not null references model_record,
	base_run text not null references simulation_run,
	rerun text not null references simulation_run,
	author text not null references role,
	report jsonb not null check (jsonb_typeof(report) = 'object'),
	expected_loss_cents bigint not null check (expected_loss_cents >= 0),
	loss_cap_cents bigint not null check (loss_cap_cents > 0),
	signal_chance_bps integer not null check (signal_chance_bps between 0 and 10000),
	min_signal_chance_bps integer not null check (min_signal_chance_bps between 0 and 10000),
	passes boolean not null,
	false_fail_bps integer not null check (false_fail_bps between 0 and 10000),
	false_pass_bps integer not null check (false_pass_bps between 0 and 10000),
	filed_at timestamptz not null,
	check (passes = (expected_loss_cents <= loss_cap_cents and signal_chance_bps >= min_signal_chance_bps))
);
create unique index simulation_report_model on simulation_report (model);

-- G-40: the independent reviewer's grade of an experiment's raw results. control computes `passed` from the observed paid
-- orders and the registered pass rule.
alter table experiment add column graded_by text references role;
alter table experiment add column observed jsonb check (jsonb_typeof(observed) = 'object');
alter table experiment add column passed boolean;
alter table experiment add column graded_at timestamptz;
alter table experiment add constraint experiment_graded_whole check (num_nulls(graded_by, observed, passed, graded_at) in (0, 4));
alter table experiment add constraint experiment_graded_registered check (graded_by is null or registration is not null);
create function experiment_grade_is_final() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
	raise exception 'experiment %: its grade is final', old.id using errcode = '55000';
end $$;
create trigger experiment_grade_final before update on experiment for each row
when (old.graded_by is not null and (new.graded_by, new.observed, new.passed, new.graded_at) is distinct from (old.graded_by, old.observed, old.passed, old.graded_at))
execute function experiment_grade_is_final();
