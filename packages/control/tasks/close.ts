// The monthly close's acceptance (docs/spec/05-treasury.md#ledger): when control accepts a controller.monthly_close
// result, it closes the month the task's input names, in the acceptance's transaction, so the month closes with the
// acceptance or not at all. The report's own period is never read, so a package that names another month closes only
// the input's. A month already closed stays closed and records nothing again: closed_period refuses a second row, and
// nothing reopens it. The chain heads, taken first, make two acceptances of one month take turns.
//
// The writes are ledger's closePeriodIn, period.closed and its closed_period row, on the acceptance's connection.
import type { PolicyVersionId, RoleId } from "../../core/ids.ts";
import { TASK_ENTITY as ENTITY } from "../briefings/load.ts";
import { closePeriodIn } from "../ledger/ledger.ts";
import type { OnAccept } from "./tasks.ts";

export const closeMonth: OnAccept = async (c, x) => {
	const { period } = x.input as { period: string };
	await c.query("select lock_chain_heads()");
	const t = (
		await c.query(
			`select ${ENTITY} as entity, t.owner_role, (select p.id from policy_version p where p.entity = ${ENTITY} order by p.version desc limit 1) as policy
			from task t left join business b on b.id = t.business where t.id = $1`,
			[x.task],
		)
	).rows[0];
	if ((await c.query("select from closed_period where entity = $1 and period = $2", [t.entity, period])).rowCount) return;
	await closePeriodIn(c, { entity: t.entity, policyVersion: t.policy as PolicyVersionId, role: t.owner_role as RoleId }, period);
};
