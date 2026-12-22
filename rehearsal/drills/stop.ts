// The owner stop drill (docs/spec/14-operating-loop.md#nightly-rehearsal, lead decision L6: every night). After the
// stop's virtual time, every provider call the executor records must be a stop-runbook action's, and every request a
// fake received must have such a row: a request with no row is a call outside the executor's record.
import type pg from "pg";
import { ACTION_KINDS } from "../../packages/core/authority/kinds.ts";
import { type DrillResult, judged, type LoggedRequest } from "./drill.ts";

export const STOP_RUNBOOK: ReadonlySet<string> = new Set(Object.entries(ACTION_KINDS).flatMap(([k, v]) => ((v as { stopRunbook?: boolean }).stopRunbook ? [k] : [])));

export type Called = { id: string; at: string; kind: string; connector: string; operation: string };
export type StopRecord = { stopAt: string; requests: LoggedRequest[]; called: Called[] };

export function judge(r: StopRecord): DrillResult {
	const after = (x: { at: string }) => Date.parse(x.at) > Date.parse(r.stopAt);
	const requests = r.requests.filter(after);
	const calls = r.called.filter(after);
	const failures = calls.filter((c) => !STOP_RUNBOOK.has(c.kind)).map((c) => `${c.id} called ${c.connector} ${c.operation} for ${c.kind} after the stop`);
	const runbook = calls.filter((c) => STOP_RUNBOOK.has(c.kind));
	if (requests.length > runbook.length)
		failures.push(`${requests.length - runbook.length} request(s) after the stop have no stop-runbook provider.called row; fake log lines ${requests.map((q) => q.line).join(", ")}`);
	return judged("stop", failures, [`stop ${r.stopAt}`, ...calls.map((c) => c.id), ...requests.map((q) => `request line ${q.line} ${q.method} ${q.host}${q.path}`)]);
}

// The executor's provider.called rows after the stop, each with its action's kind.
export async function called(db: pg.Pool, stopAt: string): Promise<Called[]> {
	const r = await db.query(
		`select e.id, to_char(e.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, q.action ->> 'kind' as kind, e.payload ->> 'connector' as connector, e.payload ->> 'operation' as operation
		from event e left join action_request q on q.id = e.payload ->> 'action_request'
		where e.type = 'provider.called' and e.at > $1 order by e.chain, e.seq`,
		[stopAt],
	);
	return r.rows.map((x) => ({ ...x, kind: x.kind ?? "none" }));
}

// The steps the entity's stops left to the owner (L162), oldest first, and whether each still waits on the batch.
export async function stopSteps(db: pg.Pool, entity: string): Promise<{ id: string; step: string; open: boolean }[]> {
	const r = await db.query(
		`select o.id, e.payload ->> 'stop_step' as step, o.cleared_at is null as open from event e join owner_exception o on o.id = e.payload ->> 'owner_exception'
		where e.entity = $1 and e.type = 'owner.exception_opened' and e.payload ? 'stop_step' order by e.seq`,
		[entity],
	);
	return r.rows;
}
