import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { actionRequestLifecycle } from "./action-request.ts";
import { checkLifecycle, type Lifecycle } from "./lifecycle.ts";

const without = (l: Lifecycle, i: number): Lifecycle => ({ ...l, rows: l.rows.filter((_, j) => j !== i) });

test("the action request lifecycle passes", () => {
	assert.deepEqual(checkLifecycle(actionRequestLifecycle), []);
	assert.equal(new Set(actionRequestLifecycle.rows.map((r) => r.event)).size, actionRequestLifecycle.rows.length);
});

test("deleting the ambiguous to failed row fails the check", () => {
	const i = actionRequestLifecycle.rows.findIndex((r) => r.from === "ambiguous" && r.to === "failed");
	assert.deepEqual(checkLifecycle(without(actionRequestLifecycle, i)), [{ code: "unused_event", event: "no_effect_found" }]);
});

test("deleting any single row fails the check", () => {
	actionRequestLifecycle.rows.forEach((r, i) => assert.notDeepEqual(checkLifecycle(without(actionRequestLifecycle, i)), [], `${r.from} -> ${r.to}`));
});

test("the rows are the domain model's action request table", () => {
	const doc = readFileSync(new URL("../../../docs/spec/03-domain-model.md", import.meta.url), "utf8");
	const section = doc.slice(doc.indexOf("## Action request lifecycle"), doc.indexOf("## Venture lifecycle"));
	const table = [...section.matchAll(/^\| `?(\w+)`? \| [^|]+ \| `(\w+)`/gm)].map((m) => `${m[1]} -> ${m[2]}`);
	assert.deepEqual(actionRequestLifecycle.rows.map((r) => `${r.from} -> ${r.to}`), table);
});

const toy: Lifecycle = {
	name: "toy",
	states: { open: { terminal: false }, done: { terminal: true } },
	events: ["start", "finish"],
	rows: [
		{ from: "none", event: "start", to: "open", actor: "a", guard: "" },
		{ from: "open", event: "finish", to: "done", actor: "a", guard: "" },
	],
};
const row = (from: string, event: string, to: string) => ({ from, event, to, actor: "a", guard: "" });

test("each defect gets its named error", () => {
	assert.deepEqual(checkLifecycle(toy), []);
	assert.deepEqual(checkLifecycle({ ...toy, rows: [...toy.rows, row("open", "finish", "gone")] }), [{ code: "unknown_state", row: 2, state: "gone" }]);
	assert.deepEqual(checkLifecycle({ ...toy, rows: [...toy.rows, row("limbo", "finish", "done")] }), [{ code: "unknown_state", row: 2, state: "limbo" }]);
	assert.deepEqual(checkLifecycle({ ...toy, rows: [...toy.rows, row("none", "finish", "none")] }), [{ code: "unknown_state", row: 2, state: "none" }]);
	assert.deepEqual(checkLifecycle({ ...toy, rows: [...toy.rows, row("open", "skip", "done")] }), [{ code: "unknown_event", row: 2, event: "skip" }]);
	assert.deepEqual(checkLifecycle({ ...toy, events: [...toy.events, "pause"] }), [{ code: "unused_event", event: "pause" }]);
	assert.deepEqual(checkLifecycle({ ...toy, states: { ...toy.states, lost: { terminal: true } } }), [{ code: "unreachable_state", state: "lost" }]);
	assert.deepEqual(checkLifecycle({ ...toy, states: { ...toy.states, stuck: { terminal: false } }, events: [...toy.events, "stall"], rows: [...toy.rows, row("open", "stall", "stuck")] }), [{ code: "dead_end", state: "stuck" }]);
	assert.deepEqual(checkLifecycle({ ...toy, events: [...toy.events, "reopen"], rows: [...toy.rows, row("done", "reopen", "open")] }), [{ code: "terminal_exit", row: 2, state: "done" }]);
});
