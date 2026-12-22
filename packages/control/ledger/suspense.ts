// The Controller's work on suspense (docs/spec/05-treasury.md#reconciliation-and-close): while a bank line sits there
// unexplained, treasury commits nothing. control opens one controller.suspense task for the lines that wait, the
// Controller reads them with the suspense view, and clears each with `decide` (packages/control/tools/server.ts).
import type pg from "pg";
import type { LegalEntityId, PolicyVersionId, ReservationId, RoleId } from "../../core/ids.ts";
import type { Instant, SuspenseKey } from "../../core/treasury/keys.ts";
import type { taskControl } from "../tasks/tasks.ts";
import { CHART, isAccountCode } from "./chart.ts";
import { clearSuspenseIn, type Db, openSuspense, Refused, TAKEN } from "./ledger.ts";
import type { IsoDate } from "./statement.ts";

export const SUSPENSE_TASK_TYPE = "controller.suspense";
const ITEM = /^[0-9a-f]{64}$/;
export const isSuspenseItem = (v: unknown): v is SuspenseKey => typeof v === "string" && ITEM.test(v);

// What the Controller needs to explain each open line: the line as the bank wrote it, the reservations a debit may pay,
// the owner's signed answer on the deposit (O-1), and the accounts a clearing may name.
export async function suspenseView(db: Db, entity: LegalEntityId): Promise<object> {
	const open = await openSuspense(db, entity);
	const lines = new Map(
		(await db.query("select key, to_char(posted_on, 'YYYY-MM-DD') as posted_on, amount_cents::text as amount, description from statement_line where entity = $1 and key = any($2::text[])", [entity, open.map((o) => o.item)])).rows.map((r) => [r.key as string, r]),
	);
	const reservations = (
		await db.query(
			`select r.id as reservation, r.state, coalesce(r.settled_cents, r.amount_cents)::text as amount, r.business, q.action ->> 'merchant' as merchant, q.action ->> 'account' as account
			from reservation r left join business b on b.id = r.business left join action_request q on q.id = r.action_request
			where coalesce(r.entity, b.entity) = $1 and r.state in ('open', 'settled') and not ${TAKEN} order by r.id desc limit 200`,
			[entity],
		)
	).rows.map(({ amount, ...r }) => ({ ...r, amount_cents: Number(amount) }));
	const signed = (await db.query("select document from owner_decision_record where entity = $1 order by version desc limit 1", [entity])).rows[0]?.document;
	return {
		items: open.map((o) => {
			const l = lines.get(o.item);
			return { item: o.item, posted_on: l?.posted_on, amount_cents: Number(l?.amount), description: l?.description, owner: o.owner, deadline: o.deadline };
		}),
		reservations,
		owner_deposit: signed ? ((JSON.parse(String(signed)) as { decisions?: Record<string, { answer?: string }> }).decisions?.["O-1"]?.answer ?? null) : null,
		accounts: CHART,
	};
}

export type Clearing = { account: unknown; reservation?: unknown };
// One clearing, as the acting role, in a savepoint of the caller's transaction: a refusal leaves none of it, so the
// call's own rows still commit (G-70). clearSuspenseIn checks that the role owns the item.
export async function clearItem(db: Db, x: { entity: LegalEntityId; policyVersion: PolicyVersionId; by: RoleId; item: SuspenseKey; at: Instant } & Clearing): Promise<{ ok: true } | { ok: false; reason: string; message: string }> {
	if (!isAccountCode(x.account)) return { ok: false, reason: "unknown_account", message: `the account is one of ${Object.keys(CHART).join(", ")}` };
	await db.query("savepoint clear_suspense");
	try {
		await clearSuspenseIn(db, { entity: x.entity, policyVersion: x.policyVersion, role: x.by }, x.item, x.account, x.at.slice(0, 10) as IsoDate, x.reservation as ReservationId | undefined);
		await db.query("release savepoint clear_suspense");
		return { ok: true };
	} catch (e) {
		await db.query("rollback to savepoint clear_suspense");
		if (e instanceof Refused) return { ok: false, reason: e.reason ?? "not_cleared", message: e.message };
		throw e;
	}
}

// Opens the Controller's task while a line is in suspense and no such task is unfinished: at once for a line no earlier
// task named, and once a day for one that is still open after its task ended. One task covers every line that waits, so
// the first read of an old account opens one task and not one a line.
export async function openSuspenseTask(pool: pg.Pool, tasks: Pick<ReturnType<typeof taskControl>, "open">, x: { entity: LegalEntityId; controller: RoleId; hours: number; at: Instant }): Promise<{ opened: string | null }> {
	const c = await pool.connect();
	try {
		const open = await openSuspense(c, x.entity);
		const newest = open.at(-1)?.item;
		if (!newest) return { opened: null };
		const day = x.at.slice(0, 10);
		const has = await c.query(
			`select from task t join task_type y on y.id = t.task_type where y.name = $1 and t.owner_role = $2
			and (t.state in ('open', 'claimed', 'waiting') or (t.input ->> 'newest' = $3 and t.input ->> 'day' = $4)) limit 1`,
			[SUSPENSE_TASK_TYPE, x.controller, newest, day],
		);
		if (has.rowCount) return { opened: null };
		const r = await tasks.open({ type: SUSPENSE_TASK_TYPE, entity: x.entity, business: null, owner: x.controller, creator: null, input: { newest, day, lines: open.length }, deadline: new Date(Date.parse(x.at) + x.hours * 3_600_000).toISOString() });
		if (!r.ok) throw new Error(`the ${SUSPENSE_TASK_TYPE} task was refused: ${r.reason}: ${r.message}`);
		return { opened: r.task };
	} finally {
		c.release();
	}
}
