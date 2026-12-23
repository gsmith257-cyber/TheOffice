// The Task types page (build plan PR-12a): each task type's acceptance rate and its place on the automation ladder,
// per business, as control's task_type_state holds them (G-35), and the improvement items the weekly review assigned to
// builders, each with the owner's form that closes it (L138). It reads as office_console. Only control moves a task type
// on the ladder, and no form here asks it to.
import type pg from "pg";
import type { LadderPolicy, Level } from "../core/tasks/ladder.ts";
import { csrfField, type Html, h, when } from "./page.ts";

export type TaskTypeRow = { taskType: string; businessName: string | null; level: Level; held: boolean; runs: number; accepted: number; usageBps: number; levelRuns: number; levelAccepted: number };

export async function taskTypeRows(pool: pg.Pool, entity: string): Promise<TaskTypeRow[]> {
	const r = await pool.query(
		`select tt.name, b.name as business_name, s.level, s.incident is not null as held, s.runs, s.accepted, s.usage_bps, s.level_runs, s.level_accepted
		from task_type_state s join task_type tt on tt.id = s.task_type left join business b on b.id = s.business
		where s.entity = $1 order by tt.name collate "C", b.name collate "C" nulls first`,
		[entity],
	);
	return r.rows.map((x) => ({ taskType: x.name, businessName: x.business_name, level: x.level, held: x.held, runs: x.runs, accepted: x.accepted, usageBps: Number(x.usage_bps), levelRuns: x.level_runs, levelAccepted: x.level_accepted }));
}

export type AssignedItem = { item: string; businessName: string | null; problem: string; metric: string; task: string; assignedAt: string };

// The items assigned to builders and not closed, oldest review first, in the review's own rank.
export async function assignedItems(pool: pg.Pool, entity: string): Promise<AssignedItem[]> {
	const r = await pool.query(
		`select a.item, b.name as business_name, i.problem, i.metric, a.task, a.assigned_at from improvement_assignment a join improvement_item i on i.id = a.item left join business b on b.id = i.business
		where a.entity = $1 and not exists (select from improvement_close x where x.item = a.item) order by a.review, a.rank`,
		[entity],
	);
	return r.rows.map((x) => ({ item: x.item, businessName: x.business_name, problem: x.problem, metric: x.metric, task: x.task, assignedAt: new Date(x.assigned_at).toISOString() }));
}

export function assignedPage(items: readonly AssignedItem[], csrf: string, tz: string): Html {
	const row = (x: AssignedItem) => h`<li data-item="${x.item}"><details><summary><span>${x.problem}</span> <span class="sub">${x.businessName ?? "The whole company"}, assigned ${when(x.assignedAt)}</span></summary>
<p>Give a builder this task:</p><pre class="transcript">${x.task}</pre>
<form method="post" action="/task-types/close" class="grid">${csrfField(csrf)}<input type="hidden" name="item" value="${x.item}">
<label class="wide">Pull request that fixed it <input name="pull_request" maxlength="200" autocomplete="off" required></label>
<label>Merged at, ${tz} time <input name="merged_at" type="datetime-local" required></label>
<p class="meta wide">Closing reads ${x.metric} since the merge and for as long before the assignment, so leave the change a few days first.</p>
<p><button class="primary">Close it</button></p></form></details></li>`;
	return h`<section class="panel" id="improvements" aria-labelledby="improvements-title"><h2 id="improvements-title">Improvements for builders</h2>
<p>Each Wednesday the improvement review picks the problems that cost most. A builder makes each change as a pull request, and you close the item once it merged.</p>
${items.length ? h`<ul class="plain">${items.map(row)}</ul>` : h`<p class="empty">Nothing waits on a builder.</p>`}</section>`;
}

// The ladder thresholds of the operating policy (ConsoleConfig.operating): its `loop.ladder`, or null without one.
export const ladderOf = (operating: unknown): LadderPolicy | null => (operating as { loop?: { ladder?: LadderPolicy } } | null)?.loop?.ladder ?? null;

const rate = (accepted: number, runs: number) => (runs ? `${Math.floor((100 * accepted) / runs)}%` : "–");
const LEVEL: Record<Level, string> = { L1: "every result reviewed", L2: "a sample reviewed", L3: "code does the work" };
// adhoc never steps the ladder: a reviewer accepts every adhoc result.
const isAdhoc = (r: TaskTypeRow) => r.taskType === "adhoc";

function next(r: TaskTypeRow, p: LadderPolicy | null): string {
	if (isAdhoc(r)) return "The third repeat of the same work proposes a task type";
	if (r.held) return "Held after an incident until that incident's review decides";
	if (r.level === "L3") return "Agents handle only the exceptions code raises";
	if (r.level === "L2") return p ? `L3 once code passes the evaluation set and replays the last ${p.l3_replay_runs} runs` : "L3 once code passes the evaluation set and the replay";
	if (!r.levelRuns) return p ? `No runs at L1 yet. L2 needs ${p.l2_min_runs} runs with at least ${p.l2_min_accepted_bps / 100}% accepted` : "No runs at L1 yet";
	return p ? `${r.levelRuns} of ${p.l2_min_runs} runs, ${rate(r.levelAccepted, r.levelRuns)} accepted of the ${p.l2_min_accepted_bps / 100}% needed for L2` : `${r.levelRuns} runs at L1, ${rate(r.levelAccepted, r.levelRuns)} accepted`;
}

const level = (r: TaskTypeRow) => (isAdhoc(r) ? h`<span class="pill">none</span> <span class="sub">off the ladder, every result reviewed</span>` : h`<span class="pill level-${r.level.toLowerCase()}">${r.level}</span> <span class="sub">${LEVEL[r.level]}</span>`);

export function taskTypesPage(rows: readonly TaskTypeRow[], ladder: LadderPolicy | null = null): Html {
	const intro = ladder
		? `A task type moves from L1 to L2 after ${ladder.l2_min_runs} runs with at least ${ladder.l2_min_accepted_bps / 100}% accepted and no money or data incident. At L2 and L3 a reviewer checks ${ladder.l2_sample_bps / 100}% of results. An incident moves it back one level, or holds it at L1, until that incident's review.`
		: "A task type moves up the automation ladder as its results are accepted. An incident moves it back one level, or holds it at L1, until that incident's review.";
	return h`<p class="meta">${intro} Runs counts every judged run. Accepted counts those a deterministic check or a reviewer accepted, or that passed their schema unsampled at L2 or L3. Usage is a share of one plan account's weekly limit.</p>
${rows.length
	? h`<section class="panel tasktypes-wrap"><table class="tasktypes"><thead><tr><th scope="col">Task type</th><th scope="col">Business</th><th scope="col">Level</th><th scope="col" class="n">Accepted of runs</th><th scope="col" class="n">Usage per accepted</th><th scope="col">Next</th></tr></thead><tbody>
${rows.map((r) => h`<tr${r.held ? h` class="held"` : ""}><td class="name">${r.taskType}</td><td class="business">${r.businessName ?? "entity-wide"}</td><td class="level">${level(r)}</td><td class="n rate"><strong data-field="acceptance">${rate(r.accepted, r.runs)}</strong> <span class="sub">${r.accepted} of ${r.runs}</span></td><td class="n usage">${r.accepted ? `${(r.usageBps / r.accepted / 100).toFixed(2)}%` : "–"}<span class="label"> usage per accepted</span></td><td class="next${r.held ? " warn" : ""}">${next(r, ladder)}</td></tr>`)}</tbody></table></section>`
	: h`<p class="empty">No task type has run yet. Each finished run's result is judged and counted here.</p>`}`;
}
