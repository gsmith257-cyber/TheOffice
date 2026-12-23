set role office_owner;

-- G-36's stage records in production (docs/spec/06-agents-and-models.md#evaluation-stages).
--
-- A run row names the evaluation key it started under. The runner bounds a new key's canary by counting its runs, and
-- control writes the canary's record from their verdicts. The key is null for runs from before this migration.
alter table agent_run add column evaluation_key text check (evaluation_key ~ '^[0-9a-f]{64}$');
create index agent_run_evaluation_key on agent_run (evaluation_key) where evaluation_key is not null;

-- How many cases or runs the stage judged. A shadow with no live version to run beside judged none. Null for a record
-- from before this migration.
alter table evaluation add column cases int check (cases >= 0);
create index evaluation_key_stage on evaluation (key_sha256, stage);
