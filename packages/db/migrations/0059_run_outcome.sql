set role office_owner;

-- A run's end, which the runner writes with finished_at and transcript_sha256 in the one update
-- that finishes the run, so agent_run_final refuses any later change to it. 14's redo rule
-- (packages/control/tasks/due.ts) reads it in place of agent_run.finished's payload, so the runner's queue takes only
-- due tasks and never reads an event. It is null while the run goes. No run has finished in production before this
-- migration, so no row needs it filled.
alter table agent_run add column outcome text check (outcome in ('succeeded', 'failed'));
