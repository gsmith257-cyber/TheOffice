// A task that waits (docs/spec/03-domain-model.md#task-lifecycle, docs/spec/14-operating-loop.md#what-a-task-waits-on). A
// run that cannot go on reports `task.blocked` with the records it waits on. Its task is then `waiting`, due no run, until
// each record is settled or the wait is `loop.inbox.wait_days` old. control's minute then opens it again, and its next run
// reads what came of them. A blocked run is no result, and due.ts does not count it toward the redo cap.
import type pg from "pg";
import { ACTION_KINDS } from "../../core/authority/kinds.ts";
import { newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { TASK_ENTITY } from "../briefings/load.ts";

export const BLOCKED = "task.blocked";
type Db = pg.ClientBase;

const INTERNAL = Object.entries(ACTION_KINDS).filter(([, k]) => k.effect === "internal").map(([k]) => `'${k}'`).join(", ");
// The records a task may wait on, by id prefix: whether the record of $1 in entity $2 is settled, or no row. An internal
// request has its effect once approved.
const RECORDS: Readonly<Record<string, string>> = {
	cst: "select answer is not null or lapsed_at is not null as settled from consult where id = $1 and entity = $2",
	req: `select state not in ('pending_approval', 'approved', 'ready', 'executing', 'ambiguous') or (state = 'approved' and action ->> 'kind' in (${INTERNAL})) as settled from action_request where id = $1 and action ->> 'entity' = $2`,
	case: "select k.state = 'decided' as settled from compliance_case k join business b on b.id = k.business where k.id = $1 and b.entity = $2",
	ox: "select cleared_at is not null as settled from owner_exception x where id = $1 and exists (select from event e where e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id and e.entity = $2)",
	chg: "select state in ('applied', 'rejected', 'returned', 'failed', 'expired') as settled from change_plan where id = $1 and entity = $2",
	tkt: "select t.state in ('closed', 'duplicate', 'wont_fix') as settled from ticket t join business b on b.id = t.business where t.id = $1 and b.entity = $2",
	task: `select t.state in ('done', 'failed', 'cancelled') as settled from task t left join business b on b.id = t.business where t.id = $1 and ${TASK_ENTITY} = $2`,
};
const NAMES = "a question (cst_), a request (req_), a compliance case (case_), an owner exception (ox_), a change plan (chg_), a ticket (tkt_) or a task (task_)";
async function settled(c: Db | pg.Pool, entity: string, item: string): Promise<boolean | null> {
	const sql = RECORDS[/^([a-z]+)_/.exec(item)?.[1] ?? ""];
	return sql ? ((await c.query(sql, [item, entity])).rows[0]?.settled ?? null) : null;
}

const event = (c: Db, type: string, x: { entity: string; business: string | null; by: string | null; task: string }, payload: object) =>
	c.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6, $7)", [newId("event"), type, x.entity, x.business, payload, x.by, x.task]);

export type Blocking = { entity: string; run: string; task: string; by: string; body: Record<string, unknown>; at: Instant; max: number };
export async function block(c: Db, x: Blocking): Promise<{ ok: true } | { ok: false; reason: string; message: string }> {
	const { waits_on, reason, ...rest } = x.body;
	const items = waits_on as unknown[];
	if (Object.keys(rest).length || !Array.isArray(items) || items.length < 1 || items.length > 10 || !items.every((i) => typeof i === "string") || new Set(items).size !== items.length || typeof reason !== "string" || !/\S/.test(reason) || reason.length > 2_000)
		return { ok: false, reason: "bad_input", message: `${BLOCKED} holds waits_on, the ids of 1 to 10 records, and reason, what you need from them` };
	const t = (await c.query("select state, business from task where id = $1 for update", [x.task])).rows[0];
	if (t.state !== "open" && t.state !== "claimed") return { ok: false, reason: "wrong_state", message: `the task is ${t.state}` };
	const filed = await c.query("select from task_report p join task t on t.id = p.task join task_type y on y.id = t.task_type where p.run = $1 and p.kind <> 'library.search' and p.kind = coalesce(y.result_kind, p.kind)", [x.run]);
	if (filed.rowCount) return { ok: false, reason: "already_reported", message: "your run filed its result, which ends the task" };
	const waits = (await c.query("select count(distinct run)::int as n from task_wait where task = $1", [x.task])).rows[0].n;
	if (waits >= x.max) return { ok: false, reason: "too_many_waits", message: `the task waited ${waits} times: end it with its result, and say in it what is missing` };
	for (const i of items as string[]) {
		const done = i === x.task ? null : await settled(c, x.entity, i);
		if (done === null) return { ok: false, reason: "not_a_record", message: `${i.slice(0, 80)} is no record a task waits on: ${NAMES}` };
		if (done) return { ok: false, reason: "settled", message: `${i} is settled already: read it and go on` };
	}
	for (const i of items) await c.query("insert into task_wait (task, run, item, reason, since) values ($1, $2, $3, $4, $5)", [x.task, x.run, i, reason, x.at]);
	await c.query("update task set state = 'waiting' where id = $1", [x.task]);
	await event(c, "task.waiting", { ...x, business: t.business }, { task: x.task, run: x.run, waits_on: items });
	return { ok: true };
}

// control's minute: ends each wait whose record is settled, or that is older than `days`, and opens each waiting task
// that then waits on nothing. A task with no wait on file, such as one the mail connector set, is left alone.
export async function reopen(pool: pg.Pool, x: { entity: string; at: Instant; days: number }): Promise<string[]> {
	const waiting = (
		await pool.query(`select w.task, w.run, w.item, w.since from task_wait w join task t on t.id = w.task left join business b on b.id = t.business where w.ended_at is null and t.state = 'waiting' and ${TASK_ENTITY} = $1 order by w.task, w.since, w.item`, [x.entity])
	).rows as { task: string; run: string; item: string; since: Date }[];
	const old = Date.parse(x.at) - x.days * 86_400_000;
	const ends = new Map<string, { run: string; item: string; late: boolean }[]>();
	for (const w of waiting) {
		const done = await settled(pool, x.entity, w.item);
		if (done || w.since.getTime() <= old) ends.set(w.task, [...(ends.get(w.task) ?? []), { run: w.run, item: w.item, late: !done }]);
	}
	const opened: string[] = [];
	for (const [task, items] of ends) {
		const c = await pool.connect();
		try {
			await c.query("begin");
			// The heads first, as a tool call takes them before it takes a row (server.ts).
			await c.query("select lock_chain_heads()");
			const t = (await c.query("select state, business from task where id = $1 for update", [task])).rows[0];
			for (const i of items) await c.query("update task_wait set ended_at = $3 where run = $1 and item = $2 and ended_at is null", [i.run, i.item, x.at]);
			if (t.state === "waiting" && !(await c.query("select from task_wait where task = $1 and ended_at is null", [task])).rowCount) {
				await c.query("update task set state = 'open' where id = $1", [task]);
				const late = items.filter((i) => i.late).map((i) => i.item);
				await event(c, "task.reopened", { entity: x.entity, business: t.business, by: null, task }, { task, settled: items.filter((i) => !i.late).map((i) => i.item), ...(late.length ? { unsettled: late } : {}) });
				opened.push(task);
			}
			await c.query("commit");
		} catch (e) {
			await c.query("rollback").catch(() => {});
			throw e;
		} finally {
			c.release();
		}
	}
	return opened;
}

// What a task waited on, as its next run reads it.
export const waitsOf = async (c: Db | pg.Pool, task: string) => (await c.query("select item, reason, since, ended_at from task_wait where task = $1 order by since, item", [task])).rows;
