// The company's own evaluation cases (task-types/*/*.eval.json) as a replay reads them (L150): every registered type has
// one a session can replay, its accepted result passes it, and its answers are of calls the type's role can make.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskType } from "../core/tasks/registry.ts";
import { loadTaskTypes } from "../control/tasks/load.ts";
import { replayable } from "../control/tasks/replay.ts";
import { recordsOf } from "../control/tools/records.ts";
import { isSubmitKind } from "../control/tools/tools.ts";
import { viewsOf } from "../control/tools/views.ts";
import { caseProblem, titleOf } from "./replay.ts";

const types = loadTaskTypes();
const cases = (t: TaskType) => replayable(t).map((c) => ({ c, name: `${t.name}: ${c.name}` }));

test("L150: every registered task type has a case a session can replay, and the case's own result passes it", () => {
	assert.deepEqual([...types.types.values()].filter((t) => !replayable(t).length).map((t) => t.name), []);
	assert.deepEqual([...types.types.values()].flatMap((t) => cases(t).flatMap(({ c, name }) => [c.accepted ? null : "a replay's own result must be one its type accepts", caseProblem(t, c, c.output, types)].filter((p) => p !== null).map((p) => `${name}: ${p}`))), []);
});

// Why an answer is of no call the type's role can make, or null. A review also reads the views of the run's own author.
function uncallable(t: TaskType, a: { tool: string; of: string | null; ask: Record<string, unknown> }, author?: TaskType): string | null {
	const title = titleOf(t);
	const { submit, decide, request_action = [] } = recordsOf(title, true);
	if (a.tool === "query") {
		const view = [...viewsOf(title), ...(author ? viewsOf(titleOf(author)) : [])].find((v) => v.view === a.of);
		if (!view) return `${title} reads no view ${a.of}`;
		const stray = Object.keys(a.ask).filter((k) => !(k in (view.asks ?? {})));
		return stray.length ? `the view ${a.of} takes no ${stray.join(", ")}` : null;
	}
	if (a.tool === "submit") return isSubmitKind(a.of) || submit.some((r) => r.kind === a.of) ? null : `${title} submits no ${a.of}`;
	if (a.tool === "request_action") return request_action.some((r) => r.kind === a.of) ? null : `${title} requests no ${a.of}`;
	// control's own server answers a request, a follow-up, a hold, a suspense key and QA's check of a preview; the rest
	// are records'.
	if (a.tool === "decide" && a.of !== null) return /^(req|fup|hold)_|^[0-9a-f]{64}$/.test(a.of) || (title === "qa" && /^[a-z0-9-]+--[0-9a-f]{12}$/.test(a.of)) || decide.some((r) => a.of!.startsWith(r.request.slice(2, -3))) ? null : `${title} decides no ${a.of}`;
	return null;
}

test("L150: a case answers only calls the type's role can make", () => {
	assert.deepEqual([...types.types.values()].flatMap((t) => cases(t).flatMap(({ c, name }) => c.replay!.answers.flatMap((a) => uncallable(t, a, types.types.get((c.input as { task_type?: string }).task_type ?? "")) ?? []).map((p) => `${name}: ${p}`))), []);
	const t = types.types.get("gm.daily_review")!;
	const ask = {};
	assert.deepEqual([["query", "close"], ["submit", "idea.move"], ["request_action", "infra.nothing"], ["decide", "tkt_01JF6Q3M8V0000000000000001"]].map(([tool, of]) => uncallable(t, { tool: tool!, of: of!, ask })), ["gm reads no view close", "gm submits no idea.move", "gm requests no infra.nothing", "gm decides no tkt_01JF6Q3M8V0000000000000001"]);
	assert.equal(uncallable(t, { tool: "query", of: "objectives", ask: { month: "2026-12" } }), "the view objectives takes no month");
});
