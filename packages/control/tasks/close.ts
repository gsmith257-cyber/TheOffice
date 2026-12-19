// The monthly close's acceptance (docs/spec/05-treasury.md#ledger): when control accepts a controller.monthly_close
// result, it closes the month the task's input names, in the acceptance's transaction, so the month closes with the
// acceptance or not at all. The report's own period is never read, so a package that names another month closes only
// the input's. A month already closed stays closed and records nothing again: closed_period refuses a second row, and
// nothing reopens it. The chain heads, taken first, make two acceptances of one month take turns.
//
// These are ledger's closePeriod writes, period.closed and its closed_period row. closePeriod opens and commits its own
// transaction, so it cannot run inside the acceptance's.
import { newId } from "../../core/ids.ts";
import { TASK_ENTITY as ENTITY } from "../briefings/load.ts";
import type { OnAccept } from "./tasks.ts";

export const closeMonth: OnAccept = async (c, x) => {
	const { period } = x.input as { period: string };
	await c.query("select lock_chain_heads()");
	const t = (await c.query(`select ${ENTITY} as entity, t.owner_role from task t left join business b on b.id = t.business where t.id = $1`, [x.task])).rows[0];
	if ((await c.query("select from closed_period where entity = $1 and period = $2", [t.entity, period])).rowCount) return;
	const event = newId("event");
	await c.query("select append_event($1, 'period.closed', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3, $4, $5)", [event, t.entity, { period }, t.owner_role, x.task]);
	await c.query("insert into closed_period (entity, period, event) values ($1, $2, $3)", [t.entity, period, event]);
};
