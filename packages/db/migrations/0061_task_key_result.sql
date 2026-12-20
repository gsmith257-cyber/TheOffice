set role office_owner;

-- Batch 8, lane T3 (gate G-53, docs/spec/16-objectives-and-delivery.md#objectives, lead decisions L88 and L94 D16 a):
-- the key result a planned task serves. `control` refuses to open a task a role creates without one, except P0 work,
-- and refuses one that is not a key result of an objective of the task's own entity and business
-- (packages/control/tasks/tasks.ts). Maintenance, the work control opens itself with no creator, cites none, so the
-- column stays null for it. The reference refuses a key result that does not exist. office_control's table-level
-- INSERT on task covers the column. No task cites one before this migration.
alter table task add column key_result text references key_result;
