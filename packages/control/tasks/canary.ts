// What a run counts for in its evaluation key's canary (G-36), as SQL over a run `a`, so the runner's bound
// (packages/runner/ledger.ts) and control's record (evaluations.ts) count the same runs. It reads only what office_runner
// may, as due.ts does.
//
// accepted, rejected: the run's verdict, also a person's, which names the task and covers the run that was its newest when
//           recorded, or no result at all from a run that succeeded, which nobody will judge.
// pending:  the run goes, or its result waits for a verdict.
// void:     a session that failed before it attached a result, which says nothing of the key; a run that reported its
//           task waits on an answer; or a result whose task closed before anyone judged it. A void run counts for
//           nothing, so another takes its place.
//
// A trial is no run of a canary: whoever counts one leaves them out.
const RESULT = "exists (select from task_report p where p.run = a.id and p.kind <> 'library.search' and p.kind = coalesce((select y.result_kind from task y0 join task_type y on y.id = y0.task_type where y0.id = a.task), p.kind))";
const BY_PERSON = `(select x.accepted from task_acceptance x where x.task = a.task and x.run is null and x.recorded_at >= a.finished_at
	and not exists (select from agent_run b where b.task = a.task and b.id <> a.id and b.finished_at > a.finished_at and b.finished_at <= x.recorded_at) order by x.recorded_at limit 1)`;
export const CANARY_SQL = `(case coalesce((select x.accepted from task_acceptance x where x.run = a.id), ${BY_PERSON})
	when true then 'accepted' when false then 'rejected' else
	case when a.finished_at is null then 'pending'
	when ${RESULT} then case when (select t.state in ('open', 'claimed', 'waiting') from task t where t.id = a.task) then 'pending' else 'void' end
	when a.outcome = 'failed' or exists (select from task_report p where p.run = a.id and p.kind = 'task.blocked') then 'void' else 'rejected' end end)`;

// What a trial `a` counts for in its key's shadow stage (L157), by the last result it attached. One whose session failed
// says nothing of the key, and counts as a failed run of its task instead (due.ts), which bounds how often it is tried.
export const TRIAL_SQL = `(case when a.finished_at is null then 'pending' when a.outcome = 'failed' then 'void'
	when (select x.accepted from trial_result x where x.run = a.id order by x.n desc limit 1) then 'accepted' else 'rejected' end)`;
