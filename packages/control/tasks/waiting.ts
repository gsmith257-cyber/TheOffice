// The results that wait on the owner's acceptance (docs/spec/14-operating-loop.md#results-the-owner-accepts): one query,
// which control runs both for the console's Results page, served on its /console routes with every withheld value
// null (L73, L88), and for the owner's recorded read of a waiting result's withheld fields (L70). office_console cannot
// read task_report.body. Spec 04's data-flow table names the owner, through `showResult` only, for a waiting result's
// customer personal data and payment references.
import type pg from "pg";
import type { DataClass } from "../../core/authority/kinds.ts";
import { type AgentRunId, type BusinessId, newId, type TaskId } from "../../core/ids.ts";
import type { Registry } from "../../core/tasks/registry.ts";
import type { Schema } from "../../core/tasks/schema.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { OwnerSession } from "../authority/authority.ts";
import { TASK_ENTITY } from "../briefings/load.ts";

// The classes the Results page withholds from a waiting result and the owner reads only through `showResult`.
export const VIEWABLE: ReadonlySet<DataClass> = new Set(["customer_personal", "payment_reference"]);
// The classes spec 04's data-flow table lets the owner read on the page: public data, a business's internal data, whose
// supervisors the owner heads, and the owner's own. A field with no declared class fails closed.
export const SHOWN: ReadonlySet<DataClass> = new Set(["public", "business_internal", "owner_private"]);

// One leaf of a waiting result as the console receives it: its path, its declared class, and its text when that class
// is shown, else null.
export type Field = { path: string; dataClass: DataClass | null; value: string | null };
export type Waiting = {
	task: TaskId;
	// The run whose result the page shows. The owner's post names it, so a decision covers exactly what the page showed.
	run: AgentRunId;
	business: BusinessId | null;
	businessName: string | null;
	taskType: string;
	recordedAt: Instant;
	fields: Field[];
	// What accepting it runs next, said without running it.
	next: string;
};

// What a person-accepted type's acceptance runs, in control's taskControl onAccept (packages/control/loop/main.ts
// `accepting`), as a sentence over the result. results.db.test.ts checks that every hook a person-accepted type has
// is here.
export const NEXT: Readonly<Record<string, (result: Record<string, unknown>) => string>> = {
	"mail.inbound": (r) => {
		const order = (r.contact_change as { order?: unknown } | undefined)?.order;
		return typeof order === "string"
			? `Accepting opens Compliance's contact-change task for the customer whose sale names order ${order}, with this message as its lead.`
			: "Accepting opens nothing else. The answer's own requests wait on their approvers either way.";
	},
};
const NOTHING = "Accepting opens nothing else.";

// Each leaf of the result against its schema, with its text only when its class is shown.
export function fieldsOf(schema: Schema | null, value: unknown): Field[] {
	return leavesOf(schema, value).map((f) => ({ path: f.path, dataClass: f.dataClass, value: f.dataClass && SHOWN.has(f.dataClass) ? f.text : null }));
}

// The results that wait on the owner, as control serves them to the console: a withheld field's value is null before it
// leaves control, so only Show's recorded read returns it.
export async function waitingResults(db: pg.Pool, entity: string, registry: Registry): Promise<Waiting[]> {
	return (await waiting(db, entity, registry)).map((x) => ({
		task: x.task,
		run: x.run,
		business: x.business,
		businessName: x.business_name,
		taskType: x.type,
		recordedAt: new Date(x.recorded_at).toISOString() as Instant,
		fields: fieldsOf(registry.types.get(x.type)?.output.schema ?? null, x.body),
		next: (NEXT[x.type] ?? (() => NOTHING))((x.body ?? {}) as Record<string, unknown>),
	}));
}
// What the owner reads them for, which result.viewed names: judging that waiting result, and nothing else.
export const PURPOSE = "judge_waiting_result";

// One leaf of a result: its path, its declared class, and its text. A leaf has a class only where its schema declares
// one, so a classed leaf's path is made of the schema's own names and item numbers, never of the result's text.
export type Leaf = { path: string; dataClass: DataClass | null; text: string };

// Each leaf of the result against its schema, in the schema's order, then any key the schema does not name.
export function leavesOf(schema: Schema | null, value: unknown, path = ""): Leaf[] {
	const at = (k: string | number) => (typeof k === "number" ? `${path} ${k + 1}` : path ? `${path}.${k}` : k);
	// A part no schema covers is walked too, so each of its leaves is named, with no class.
	if ((schema === null || schema.type === "object") && value && typeof value === "object" && !Array.isArray(value)) {
		const o = value as Record<string, unknown>;
		const props: Readonly<Record<string, Schema>> = schema?.properties ?? {};
		const keys = [...Object.keys(props).filter((k) => k in o), ...Object.keys(o).filter((k) => !(k in props))];
		return keys.flatMap((k) => leavesOf(props[k] ?? null, o[k], at(k)));
	}
	if ((schema === null || schema.type === "array") && Array.isArray(value)) return value.flatMap((v, i) => leavesOf(schema?.items ?? null, v, at(i)));
	const dataClass = schema && "dataClass" in schema ? schema.dataClass : null;
	return [{ path: path || "result", dataClass, text: value !== null && typeof value === "object" ? JSON.stringify(value) : String(value) }];
}

export type WaitingRow = { task: TaskId; run: AgentRunId; business: BusinessId | null; business_name: string | null; type: string; body: unknown; recorded_at: Date };

// A result waits on the owner while its task, of this entity, is open, claimed or waiting; its type file names the owner
// as the person who accepts it, or its type is outside the registry and it is not adhoc work; the task's newest run
// finished and recorded its type's result (a library search record does not count); and no acceptance was recorded
// since that result. Oldest first. `only` narrows it to one task's result of the run the page showed.
export async function waiting(db: pg.Pool | pg.PoolClient, entity: string, registry: Registry, only?: { task: string; run: string }): Promise<WaitingRow[]> {
	const types = [...registry.types.values()];
	const owners = types.filter((t) => t.acceptance.kind === "person" && t.acceptance.role === "owner").map((t) => t.name);
	const r = await db.query<WaitingRow>(
		`select n.task, n.run, n.business, b2.name as business_name, n.type, p.body, p.recorded_at from (
			select distinct on (t.id) t.id as task, t.business, tt.name as type, tt.result_kind, a.id as run, a.finished_at
			from task t join task_type tt on tt.id = t.task_type left join business b on b.id = t.business join agent_run a on a.task = t.id
			where ${TASK_ENTITY} = $1 and t.state in ('open', 'claimed', 'waiting')
			and (tt.name = any($2::text[]) or (tt.name <> all($3::text[]) and not exists (select from adhoc_work w where w.task = t.id)))
			and ($4::text is null or t.id = $4)
			order by t.id, a.started_at desc, a.id desc
		) n
		left join business b2 on b2.id = n.business
		cross join lateral (select body, recorded_at from task_report x where x.run = n.run and x.kind <> 'library.search' and x.kind = coalesce(n.result_kind, x.kind) order by recorded_at desc, x.n desc limit 1) p
		where n.finished_at is not null and not exists (select from task_acceptance x where x.task = n.task and x.recorded_at >= p.recorded_at)
		and ($5::text is null or n.run = $5)
		order by p.recorded_at, n.task collate "C"`,
		[entity, owners, types.map((t) => t.name), only?.task ?? null, only?.run ?? null],
	);
	return r.rows;
}

export type Viewed = { ok: true; fields: Leaf[] } | { ok: false; reason: "not_owner" | "not_waiting" | "nothing_withheld" };

// The owner's read of a waiting result's withheld fields (L70 b'). In one transaction: `by` must be the owner's role,
// and the result must still wait on the owner in this entity, on the run the page showed. Control then records
// `result.viewed` with the task, the run, the fields' paths (never their values), the purpose and the owner's session,
// and returns the fields only once that record has committed. It asks for no reason: the purpose is the record's. A
// refusal writes nothing.
export async function showResult(pool: pg.Pool, registry: Registry, entity: string, x: { task: string; run: string; by: string; session: OwnerSession }): Promise<Viewed> {
	const c = await pool.connect();
	try {
		await c.query("begin");
		const owner = (await c.query("select from role where id = $1 and name = 'owner' and business is null", [x.by])).rowCount === 1;
		const row = owner ? (await waiting(c, entity, registry, x))[0] : undefined;
		const fields = row ? leavesOf(registry.types.get(row.type)?.output.schema ?? null, row.body).filter((f) => f.dataClass !== null && VIEWABLE.has(f.dataClass)) : [];
		const refused = !owner ? "not_owner" : !row ? "not_waiting" : fields.length ? null : "nothing_withheld";
		if (refused || !row) {
			await c.query("rollback");
			return { ok: false, reason: refused ?? "not_waiting" };
		}
		await c.query("select append_event($1, 'result.viewed', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4, $5)", [
			newId("event"),
			entity,
			row.business,
			JSON.stringify({ task: row.task, run: row.run, task_type: row.type, fields: fields.map((f) => f.path), purpose: PURPOSE, session: x.session }),
			x.by,
		]);
		await c.query("commit");
		return { ok: true, fields };
	} catch (e) {
		await c.query("rollback").catch(() => undefined);
		throw e;
	} finally {
		c.release();
	}
}
