// The Results page (docs/spec/14-operating-loop.md#results-the-owner-accepts): the results that wait on the owner's
// acceptance (G-34), as office_console reads them. The owner accepts the results of a task type whose file names the
// owner as its person, and of a task of a type outside the registry that is not adhoc. A result waits while its task is
// open, the task's newest run finished with its type's result, and no acceptance was recorded since that result. Each
// field shows only when its data class is one the spec lets the owner read; the others are named and withheld.
import type pg from "pg";
import type { DataClass } from "../core/authority/kinds.ts";
import type { AgentRunId, BusinessId, TaskId } from "../core/ids.ts";
import type { Registry } from "../core/tasks/registry.ts";
import type { Schema } from "../core/tasks/schema.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { TASK_ENTITY } from "../control/briefings/load.ts";
import type { OwnerSession } from "../control/authority/authority.ts";
import { type Html, h, when } from "./page.ts";

// The classes spec 04's data-flow table lets the owner read: public data, a business's internal data, whose supervisors
// the owner heads, and the owner's own. Customer personal data and payment references name no owner there, and a field
// with no declared class fails closed.
export const SHOWN: ReadonlySet<DataClass> = new Set(["public", "business_internal", "owner_private"]);

// The console's port to the results: the registry control loaded, and control's acceptByPerson, which records the
// owner's acceptance or rejection of the named run's result with the owner's session on its task.judged event.
export type ResultsPort = {
	registry: Registry;
	accept(x: { task: string; run: string; by: string; accepted: boolean; reason: string | null; session: OwnerSession }): Promise<{ ok: true } | { ok: false; reason: string }>;
};
// A rejection's reason, as acceptByPerson stores it on task.judged.
export const REASON_MAX = 500;

// Each refusal in the owner's words. not_waiting and reason_required are the console's own; the rest are control's.
const LIBRARY = "its run's library search record does not hold, so the library may already hold this work (G-81)";
export const REFUSED: Readonly<Record<string, string>> = {
	not_waiting: "That result no longer waits on you: it was accepted or rejected already, a newer run replaced it, or its task is not this entity's.",
	reason_required: `A rejection needs a reason of 1 to ${REASON_MAX} characters, which the redo starts from.`,
	self_review: "Control refused: you own this task, so you may not accept its result.",
	wrong_person: "Control refused: another person accepts this task type's results.",
	not_person_accepted: "Control refused: a check or a reviewer accepts this task type's results, not a person.",
	unknown_task: "Control refused: no such task.",
	already_judged: "Control refused: that result was accepted or rejected already, perhaps in another window.",
	stale_result: "Control refused: a newer run replaced that result. Reload the page to see the newest one.",
	not_open: "Control refused: the task is closed.",
	no_entity: "Control refused: the task has no business and no record of the entity that opened it.",
	unknown_reviewer: "Control refused: your role is not on file.",
	...Object.fromEntries(
		["missing_search", "search_not_logged", "search_other_run", "search_other_kind", "search_after_result", "stale_search", "query_mismatch", "not_in_search", "not_reusable", "unknown_item", "decision_not_considered", "hits_not_considered", "new_without_reason"].map((r) => [r, `Control refused: ${LIBRARY}: ${r.replaceAll("_", " ")}.`]),
	),
};

// One leaf of a result: its path, its declared class, and its text when that class is shown, else null.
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

// Each leaf of the result against its schema, in the schema's order, then any key the schema does not name.
export function fieldsOf(schema: Schema | null, value: unknown, path = ""): Field[] {
	const at = (k: string | number) => (typeof k === "number" ? `${path} ${k + 1}` : path ? `${path}.${k}` : k);
	// A part no schema covers is walked too, so each of its leaves is named and withheld.
	if ((schema === null || schema.type === "object") && value && typeof value === "object" && !Array.isArray(value)) {
		const o = value as Record<string, unknown>;
		const props: Readonly<Record<string, Schema>> = schema?.properties ?? {};
		const keys = [...Object.keys(props).filter((k) => k in o), ...Object.keys(o).filter((k) => !(k in props))];
		return keys.flatMap((k) => fieldsOf(props[k] ?? null, o[k], at(k)));
	}
	if ((schema === null || schema.type === "array") && Array.isArray(value)) return value.flatMap((v, i) => fieldsOf(schema?.items ?? null, v, at(i)));
	const dataClass = schema && "dataClass" in schema ? schema.dataClass : null;
	const leaf = value !== null && typeof value === "object" ? JSON.stringify(value) : String(value);
	return [{ path: path || "result", dataClass, value: dataClass && SHOWN.has(dataClass) ? leaf : null }];
}

export async function waitingResults(pool: pg.Pool, entity: string, registry: Registry): Promise<Waiting[]> {
	const types = [...registry.types.values()];
	const owners = types.filter((t) => t.acceptance.kind === "person" && t.acceptance.role === "owner").map((t) => t.name);
	const r = await pool.query(
		`select n.task, n.run, n.business, b2.name as business_name, n.type, p.body, p.recorded_at from (
			select distinct on (t.id) t.id as task, t.business, tt.name as type, tt.result_kind, a.id as run, a.finished_at
			from task t join task_type tt on tt.id = t.task_type left join business b on b.id = t.business join agent_run a on a.task = t.id
			where ${TASK_ENTITY} = $1 and t.state in ('open', 'claimed', 'waiting')
			and (tt.name = any($2::text[]) or (tt.name <> all($3::text[]) and not exists (select from adhoc_work w where w.task = t.id)))
			order by t.id, a.started_at desc, a.id desc
		) n
		left join business b2 on b2.id = n.business
		cross join lateral (select body, recorded_at from task_report x where x.run = n.run and x.kind <> 'library.search' and x.kind = coalesce(n.result_kind, x.kind) order by recorded_at desc, x.n desc limit 1) p
		where n.finished_at is not null and not exists (select from task_acceptance x where x.task = n.task and x.recorded_at >= p.recorded_at)
		order by p.recorded_at, n.task collate "C"`,
		[entity, owners, types.map((t) => t.name)],
	);
	return r.rows.map((x) => {
		const t = registry.types.get(x.type);
		return {
			task: x.task,
			run: x.run,
			business: x.business,
			businessName: x.business_name,
			taskType: x.type,
			recordedAt: new Date(x.recorded_at).toISOString() as Instant,
			fields: fieldsOf(t?.output.schema ?? null, x.body),
			next: (NEXT[x.type] ?? (() => NOTHING))(x.body ?? {}),
		};
	});
}

const CLASS: Record<DataClass, string> = {
	public: "public",
	business_internal: "business internal",
	customer_personal: "customer personal data",
	payment_reference: "a payment reference",
	secrets: "a secret",
	owner_private: "owner private",
	agent_transcript: "an agent transcript",
};
// A field's path as the owner reads it: contact_change.order is "contact change, order"; requests 2 is the second.
const label = (path: string) => path.replaceAll("_", " ").replaceAll(".", ", ");

// Accept, or Reject with a reason, for exactly the run whose result the row shows.
function decide(w: Waiting, csrf: string): Html {
	const what = `${w.taskType} for ${w.businessName ?? "the entity"}`;
	const ids = h`<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="task" value="${w.task}"><input type="hidden" name="run" value="${w.run}">`;
	return h`<div class="decide"><form method="post" action="/results/judge" class="inline">${ids}<button name="outcome" value="accepted" class="primary" aria-label="${`Accept ${what}`}">Accept</button></form>
<details class="reject"><summary>Reject</summary><form method="post" action="/results/judge" class="reason">${ids}<label>Why it falls short<textarea name="reason" rows="3" required maxlength="${REASON_MAX}" placeholder="what the redo must fix"></textarea></label><button name="outcome" value="rejected" class="danger" aria-label="${`Reject ${what}`}">Reject with this reason</button></form></details></div>`;
}

function result(w: Waiting, csrf: string): Html {
	const shown = w.fields.filter((f) => f.value !== null);
	const withheld = w.fields.filter((f) => f.value === null);
	return h`<li class="result" data-task="${w.task}"><div class="head"><span class="kind">${w.taskType}</span><span class="sub">${w.businessName ?? "Entity-wide"} · recorded ${when(w.recordedAt)}</span></div>
${shown.length ? h`<dl class="item">${shown.map((f) => h`<div><dt>${label(f.path)}</dt><dd>${f.value}</dd></div>`)}</dl>` : ""}
${withheld.length ? h`<p class="withheld">Withheld: ${withheld.map((f, i) => h`${i ? "; " : ""}${label(f.path)}, ${f.dataClass ? CLASS[f.dataClass] : "no declared data class"}`)}. The spec does not yet let the console show this class to the owner.</p>` : ""}
<p class="next">${w.next}</p>${decide(w, csrf)}</li>`;
}

export function resultsPage(rows: readonly Waiting[] | null, csrf: string): Html {
	if (!rows) return h`<p class="empty">This console is not wired to the task-type registry, so it cannot list the results you accept.</p>`;
	return h`<p class="meta intro">Results only you accept: a task type whose file names the owner, and work of a type outside the registry. Oldest first. Each shows its fields, those of a class the console may show you, and what accepting runs.</p>
${rows.length ? h`<ol class="results">${rows.map((w) => result(w, csrf))}</ol>` : h`<p class="empty">Nothing waits on your acceptance. A result lands here when the run of a task you accept finishes with it.</p>`}`;
}
