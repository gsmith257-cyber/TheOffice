// The runbook's owner-question table against QUESTIONS in night.ts: the table under "## Owner questions" in
// docs/runbooks/rehearsal.md holds one row per key, exactly the keys QUESTIONS holds, and each row's question and
// recommended answer are QUESTIONS' own words. A question added, dropped or reworded in one place fails here until the
// other says the same.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { QUESTIONS } from "./night.ts";

const RUNBOOK = new URL("../docs/runbooks/rehearsal.md", import.meta.url);
const HEADING = "## Owner questions";
const RECOMMENDED = "Recommended: ";

type Row = { key: string; question: string; bounded: string; recommended: string; steps: string };
type Asked = { key: string; question: string; recommended: string };

// Each key of QUESTIONS, a group's as `<group>/<name>`, with its question (the text up to its first question mark) and
// its recommended answer (the text after "Recommended: ").
function asked(): Asked[] {
	const flat: [string, string][] = [];
	for (const [key, value] of Object.entries(QUESTIONS)) {
		if (typeof value === "string") flat.push([key, value]);
		else for (const [name, text] of Object.entries(value)) flat.push([`${key}/${name}`, text]);
	}
	return flat.map(([key, text]) => {
		const end = text.indexOf("?");
		const at = text.indexOf(RECOMMENDED);
		assert.ok(end > 0, `${key}: the text asks no question`);
		assert.ok(at > end, `${key}: the text has no recommended answer after its question`);
		return { key, question: text.slice(0, end + 1), recommended: text.slice(at + RECOMMENDED.length) };
	});
}

// The rows of the first table in the runbook's owner-question section, which ends at the next heading. Each row has five
// cells, and its first is the key in backticks.
function rows(markdown: string): Row[] {
	const lines = markdown.split("\n");
	const start = lines.indexOf(HEADING);
	assert.ok(start >= 0, `the runbook has no "${HEADING}" heading`);
	const section: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (line.startsWith("#")) break;
		section.push(line);
	}
	const first = section.findIndex((l) => l.startsWith("|"));
	assert.ok(first >= 0, "the owner-question section holds no table");
	const table: string[] = [];
	for (const line of section.slice(first)) {
		if (!line.startsWith("|")) break;
		table.push(line);
	}
	assert.equal(table[0], "| Key | Question | Bounded by | Recommended answer | Steps that wait |", "the table's header");
	return table.slice(2).map((line) => {
		const cells = line.slice(1, -1).split("|").map((c) => c.trim());
		assert.equal(cells.length, 5, `a row has five cells: ${line}`);
		const [key = "", question = "", bounded = "", recommended = "", steps = ""] = cells;
		assert.match(key, /^`[^`]+`$/, `a row's key is in backticks: ${line}`);
		return { key: key.slice(1, -1), question, bounded, recommended, steps };
	});
}

test("the runbook's owner-question table holds exactly the keys of QUESTIONS", () => {
	const table = rows(readFileSync(RUNBOOK, "utf8")).map((r) => r.key);
	const keys = asked().map((q) => q.key);
	assert.deepEqual(
		table.filter((k, i) => table.indexOf(k) !== i),
		[],
		"a key appears twice in the table",
	);
	assert.deepEqual(
		keys.filter((k) => !table.includes(k)),
		[],
		"keys of QUESTIONS missing from the runbook's table",
	);
	assert.deepEqual(
		table.filter((k) => !keys.includes(k)),
		[],
		"keys in the runbook's table that QUESTIONS does not hold",
	);
});

test("each row words its question and recommended answer as QUESTIONS does, and names what bounds it and what waits", () => {
	const table = new Map(rows(readFileSync(RUNBOOK, "utf8")).map((r) => [r.key, r]));
	for (const q of asked()) {
		const row = table.get(q.key);
		if (!row) continue;
		assert.equal(row.question, q.question, `${q.key}: the question`);
		assert.equal(row.recommended, q.recommended, `${q.key}: the recommended answer`);
		assert.notEqual(row.bounded, "", `${q.key}: the spec lines that bound it`);
		assert.notEqual(row.steps, "", `${q.key}: the steps that wait for it`);
	}
});

test("the parser reads a table and stops at the next heading", () => {
	const md = [
		"intro",
		HEADING,
		"",
		"Some text.",
		"",
		"| Key | Question | Bounded by | Recommended answer | Steps that wait |",
		"|---|---|---|---|---|",
		"| `a/b` | Why? | spec | do it. | day 1 |",
		"",
		"### Next",
		"| `c` | not | in | the | table |",
	].join("\n");
	assert.deepEqual(rows(md), [{ key: "a/b", question: "Why?", bounded: "spec", recommended: "do it.", steps: "day 1" }]);
	assert.throws(() => rows("no heading"), /no "## Owner questions" heading/);
});
