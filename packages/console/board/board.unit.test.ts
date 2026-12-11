// The venture board's keyboard (static/board.js) on a stand-in document: the ticket columns keep one tab stop, the arrow
// keys move within a column and to the nearest ticket of the next column that has any, Home and End jump to a
// column's ends, and other keys are left to the browser.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { board } from "../static/board.js";

type Handler = (e: { key: string; target?: Card; preventDefault(): void }) => void;
class Card {
	tabIndex = -1;
	readonly name: string;
	constructor(name: string) {
		this.name = name;
	}
	focus() {
		doc.activeElement = this;
	}
}
const doc: { activeElement: Card | null; querySelector(s: string): unknown } = { activeElement: null, querySelector: () => null };

test("Board: the arrow keys, Home and End move one tab stop through the ticket columns", () => {
	const cols = [["a1", "a2"], [], ["c1"], ["d1", "d2", "d3"], []].map((c) => c.map((n) => new Card(n)));
	const handlers: Record<string, Handler> = {};
	const area = {
		querySelectorAll: () => cols.map((cards) => ({ querySelectorAll: () => cards })),
		addEventListener: (type: string, f: Handler) => {
			handlers[type] = f;
		},
	};
	doc.querySelector = (s) => (s === "[data-board]" ? area : null);
	(globalThis as { document?: unknown }).document = doc;
	board();
	const press = (key: string) => {
		let prevented = false;
		handlers.keydown!({ key, preventDefault: () => (prevented = true) });
		return [doc.activeElement?.name, prevented];
	};
	cols[0]![0]!.focus();
	handlers.focusin!({ key: "", target: cols[0]![0]!, preventDefault() {} });
	assert.deepEqual(press("ArrowDown"), ["a2", true]);
	assert.deepEqual(press("ArrowDown"), ["a2", true]);
	assert.deepEqual(press("ArrowRight"), ["c1", true]);
	assert.deepEqual(press("ArrowRight"), ["d1", true]);
	assert.deepEqual(press("End"), ["d3", true]);
	assert.deepEqual(press("ArrowUp"), ["d2", true]);
	assert.deepEqual(press("ArrowRight"), ["d2", true]);
	assert.deepEqual(press("ArrowLeft"), ["c1", true]);
	assert.deepEqual(press("ArrowLeft"), ["a1", true]);
	assert.deepEqual(press("Home"), ["a1", true]);
	assert.deepEqual(press("Tab"), ["a1", false]);
	assert.deepEqual(cols.flat().filter((c) => c.tabIndex === 0).map((c) => c.name), ["a1"]);
	// Tabbing in lands where the owner left off.
	cols[3]![2]!.focus();
	handlers.focusin!({ key: "", target: cols[3]![2]!, preventDefault() {} });
	assert.deepEqual(cols.flat().filter((c) => c.tabIndex === 0).map((c) => c.name), ["d3"]);
	delete (globalThis as { document?: unknown }).document;
});

// The console's stylesheet sets no text under 12px: its root is 15px, so no font size is under 0.8rem.
test("Board: no text in the console's stylesheet is set under 12px", () => {
	const css = readFileSync(new URL("../static/console.css", import.meta.url), "utf8");
	const root = Number(/html \{[^}]*font-size: (\d+)px/.exec(css)?.[1]);
	assert.equal(root, 15);
	const small = [...css.matchAll(/([^{}]+)\{[^}]*font-size: ([\d.]+)rem/g)].filter((m) => Number(m[2]) * root < 12).map((m) => m[1]!.trim());
	assert.deepEqual(small, []);
});

// A task type can be one long unbroken name. At 1280 px a 210-character type set the tasks-in-flight table 1,817 px
// wide, past its panel, and squeezed each task id to three characters a line.
test("Board: a task type in the tasks-in-flight table wraps at every width, so one long name cannot widen the table", () => {
	const css = readFileSync(new URL("../static/console.css", import.meta.url), "utf8");
	const wide = css.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, "");
	assert.match(wide, /table\.inflight (th \+ )?td[^{]*\{[^}]*overflow-wrap: anywhere/);
});

// An objective's statement and its recovery plan's cause and steps are agent-written, and can hold a long unbroken token
// such as a path or a URL. One 136-character statement set the board 1,482 px wide at 1280 and 1,234 px at 390.
test("Board: an objective's statement and its recovery plan wrap at every width, so one long token cannot widen the board", () => {
	const css = readFileSync(new URL("../static/console.css", import.meta.url), "utf8");
	const wide = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, "");
	const wraps = (selector: string) =>
		[...wide.matchAll(/([^{}]+)\{([^}]*)\}/g)].some((m) => m[1]!.split(",").some((s) => s.trim() === selector) && /overflow-wrap: anywhere/.test(m[2]!));
	assert.deepEqual(
		[".objective-head h3", ".plan"].filter((s) => !wraps(s)),
		[],
	);
});
