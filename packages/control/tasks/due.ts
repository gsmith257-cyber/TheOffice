// 14's redo rule as SQL over a task `t`, with $2 the run cap, `loop.max_runs_per_task` (L72, L82). control's request
// and the sandbox mint ask it of one task (tasks.ts dueRuns), the runner's queue of the entity's tasks
// (packages/runner/main.ts), and control's judging pass ends each spent task with it, so the rule stays one rule. It
// reads only what office_runner may: agent_run, task, task_type, task_acceptance's verdict columns and task_report's
// kind, never a report's body.
//
// A task is due a run while it is open, none of its runs is going, none was accepted, and it has no run yet or, under
// the cap, a newest run that finished `failed`, that finished with no result of its type's result kind (L72: any report
// but a library search or a blocker for a type with none), or whose result a check, a reviewer or a person rejected. A person's
// verdict names no run, so it covers the newest run once recorded after that run finished. The same task at the cap is
// spent. An S1's P0 task is due none before triage names its developer (G-54).
//
// A run that reported `task.blocked` put its task in `waiting` (wait.ts). Once the task is open again it is due its next
// run, and the blocked one counts as no attempt.
//
// Nor does a trial of a changed task type (L157), whose work control rolled back, unless its session failed: then it is a
// failed run like any other. A task a trial has runs no other session meanwhile.
const BLOCKED = "exists (select from task_report p where p.run = r.id and p.kind = 'task.blocked')";
const TRIED = "(r.trial and r.outcome is distinct from 'failed')";
export const RUNS_SQL = `(select count(*) from agent_run r where r.task = t.id and not ${BLOCKED} and not ${TRIED})`;
const IDLE = "t.state = 'open' and not exists (select from agent_run r where r.task = t.id and r.finished_at is null) and not exists (select from task_acceptance x where x.task = t.id and x.accepted)";
const REDO = `exists (select from (select r.id, r.finished_at, r.outcome from agent_run r where r.task = t.id and not ${TRIED} order by r.started_at desc, r.id desc limit 1) n
	where n.outcome = 'failed'
	or not exists (select from task_report p where p.run = n.id and p.kind not in ('library.search', 'task.blocked') and p.kind = coalesce((select y.result_kind from task_type y where y.id = t.task_type), p.kind))
	or exists (select from task_acceptance x where x.run = n.id and not x.accepted)
	or exists (select from task_acceptance x where x.task = t.id and x.via = 'person' and not x.accepted and x.recorded_at >= n.finished_at))`;
const TRIAGED = "not exists (select from ticket x where x.p0_task = t.id and x.state = 'new')";
export const DUE_SQL = `${IDLE} and (${RUNS_SQL} = 0 or (${RUNS_SQL} < $2 and ${REDO})) and ${TRIAGED}`;
export const SPENT_SQL = `${IDLE} and ${RUNS_SQL} >= $2 and ${REDO}`;
