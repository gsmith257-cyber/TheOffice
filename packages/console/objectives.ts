// The company objective on the Weekly batch page (docs/spec/16-objectives-and-delivery.md#objectives, L144). The CEO
// proposes it each quarter and only the owner approves it. Every department's and venture's objective sits under it, and
// each planned task cites one of theirs, so nothing is planned until the owner has approved the first.
import type { ObjectiveView } from "./board/board.ts";
import { objective } from "./board/board.ts";
import { csrfField, type Html, h } from "./page.ts";

const REASON_MAX = 2000;

export function companyPanel(objectives: readonly ObjectiveView[], csrf: string): Html {
	const ids = (o: ObjectiveView) => h`${csrfField(csrf)}<input type="hidden" name="objective" value="${o.id}">`;
	const approve = (o: ObjectiveView) => h`<form method="post" action="/batch/objective" class="inline">${ids(o)}<button name="outcome" value="approved" class="primary">Approve</button></form>`;
	const drop = (o: ObjectiveView, label: string, send: string) =>
		h`<details class="reject"><summary>${label}</summary><form method="post" action="/batch/objective" class="reason">${ids(o)}<label>Why, for the CEO<textarea name="reason" rows="3" required maxlength="${REASON_MAX}"></textarea></label><button name="outcome" value="dropped" class="danger">${send}</button></form></details>`;
	const answers = (o: ObjectiveView) => h`<div class="decide">${o.state === "draft" ? h`${approve(o)}${drop(o, "Turn it down", "Turn it down with this reason")}` : drop(o, "Drop it", "Drop it with this reason")}</div>`;
	return h`<section class="panel" id="company-objective" aria-labelledby="company-objective-title"><h2 id="company-objective-title">Company objective</h2>
<p class="meta">The CEO proposes it each quarter. Departments and ventures set their own objectives under it, and they plan no work without one.</p>
${objectives.length ? h`<ol class="objectives">${objectives.map((o) => objective(o, answers(o)))}</ol>` : h`<p class="empty">None is in force, and none waits on you. The CEO is asked to propose one.</p>`}</section>`;
}
