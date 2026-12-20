// The Results page (docs/spec/14-operating-loop.md#results-the-owner-accepts): the results that wait on the owner's
// acceptance (G-34), as control serves them (L73, L88). The owner accepts the results of a task type whose file names the
// owner as its person, and of a task of a type outside the registry that is not adhoc. Control sends each field's text
// only when its data class is one the spec lets the owner read on the page; the others arrive named, with no value, and
// office_console cannot read a result's body at all.
import type { DataClass } from "../core/authority/kinds.ts";
import type { Leaf, Viewed, Waiting } from "../control/tasks/waiting.ts";
import { VIEWABLE } from "../control/tasks/waiting.ts";
import type { OwnerSession } from "../control/authority/authority.ts";
import { type Html, h, when } from "./page.ts";

// The console's port to the results: control's waiting results for the owner's session, with every withheld value
// null, and control's acceptByPerson, which records the owner's acceptance or rejection of the named run's result with
// the owner's session on its task.judged event.
export type ResultsPort = {
	waiting(by: OwnerSession): Promise<Waiting[]>;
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
${withheld.length ? h`<p class="withheld">Withheld: ${withheld.map((f, i) => h`${i ? "; " : ""}${label(f.path)}, ${f.dataClass ? CLASS[f.dataClass] : "no declared data class"}`)}. ${viewable(w) ? "Show reads the customer personal and payment fields through control, which records the read with your session." : "The console does not show this class."}</p>` : ""}${viewable(w) ? showForm(w, csrf) : ""}
<p class="next">${w.next}</p>${decide(w, csrf)}</li>`;
}

export function resultsPage(rows: readonly Waiting[] | null, csrf: string): Html {
	if (!rows) return h`<p class="empty">This console is not wired to the task-type registry, so it cannot list the results you accept.</p>`;
	return h`<p class="meta intro">Results only you accept: a task type whose file names the owner, and work of a type outside the registry. Oldest first. Each shows its fields, those of a class the console may show you, and what accepting runs.</p>
${rows.length ? h`<ol class="results">${rows.map((w) => result(w, csrf))}</ol>` : h`<p class="empty">Nothing waits on your acceptance. A result lands here when the run of a task you accept finishes with it.</p>`}`;
}

// The owner's read of a row's withheld fields: control's showResult, with the owner's role and this session.
export type WithheldPort = { read(by: OwnerSession, task: string, run: string): Promise<Viewed> };

// A row offers Show while it withholds a field of a class that control's recorded read returns.
const viewable = (w: Waiting) => w.fields.some((f) => f.value === null && f.dataClass !== null && VIEWABLE.has(f.dataClass));

// Show names the row's task and run, so control reads exactly the result the row shows.
function showForm(w: Waiting, csrf: string): Html {
	return h`<form method="post" action="/results/show" class="show"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="task" value="${w.task}"><input type="hidden" name="run" value="${w.run}"><button aria-label="${`Show the withheld fields of ${w.taskType} for ${w.businessName ?? "the entity"}`}">Show</button></form>`;
}

// The rows, with the fields control returned for one of them filled in. Only Show's own response renders them, so a
// value never reaches a URL, the session or a later page.
export function withShown(rows: readonly Waiting[], task: string, run: string, fields: readonly Leaf[]): Waiting[] {
	const text = new Map(fields.map((f) => [f.path, f.text]));
	return rows.map((w) => (w.task === task && w.run === run ? { ...w, fields: w.fields.map((f) => (f.value === null && text.has(f.path) ? { ...f, value: text.get(f.path) ?? null } : f)) } : w));
}
