// The runbook's owner-question table against QUESTIONS in night.ts: the table under "## Owner questions" in
// docs/runbooks/rehearsal.md holds one row per key, exactly the keys QUESTIONS holds, and each row's question and
// recommended answer are QUESTIONS' own words. A question added, dropped or reworded in one place fails here until the
// other says the same. QUESTIONS holds none since lane R3a7 deleted its last key (L57), so the checks also run on a
// test-local table and runbook.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { QUESTIONS, type Questions } from "./night.ts";

const RUNBOOK = new URL("../docs/runbooks/rehearsal.md", import.meta.url);
const HEADING = "## Owner questions";
const RECOMMENDED = "Recommended: ";
const HEADER = "| Key | Question | Bounded by | Recommended answer | Steps that wait |";

type Row = { key: string; question: string; bounded: string; recommended: string; steps: string };
type Asked = { key: string; question: string; recommended: string };

// Each key of a question table, a group's as `<group>/<name>`, with its question (the text up to its first question
// mark) and its recommended answer (the text after "Recommended: ").
function asked(questions: Questions): Asked[] {
	const flat: [string, string][] = [];
	for (const [key, value] of Object.entries(questions)) {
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
	assert.equal(table[0], HEADER, "the table's header");
	return table.slice(2).map((line) => {
		const cells = line.slice(1, -1).split("|").map((c) => c.trim());
		assert.equal(cells.length, 5, `a row has five cells: ${line}`);
		const [key = "", question = "", bounded = "", recommended = "", steps = ""] = cells;
		assert.match(key, /^`[^`]+`$/, `a row's key is in backticks: ${line}`);
		return { key: key.slice(1, -1), question, bounded, recommended, steps };
	});
}

// The table holds exactly the keys of `questions`, and each row words its question and recommended answer as the table's
// text does, and names what bounds it and what waits.
function check(questions: Questions, markdown: string): void {
	const table = rows(markdown);
	const keys = asked(questions).map((q) => q.key);
	const named = table.map((r) => r.key);
	assert.deepEqual(
		named.filter((k, i) => named.indexOf(k) !== i),
		[],
		"a key appears twice in the table",
	);
	assert.deepEqual(
		keys.filter((k) => !named.includes(k)),
		[],
		"keys of QUESTIONS missing from the runbook's table",
	);
	assert.deepEqual(
		named.filter((k) => !keys.includes(k)),
		[],
		"keys in the runbook's table that QUESTIONS does not hold",
	);
	const byKey = new Map(table.map((r) => [r.key, r]));
	for (const q of asked(questions)) {
		const row = byKey.get(q.key)!;
		assert.equal(row.question, q.question, `${q.key}: the question`);
		assert.equal(row.recommended, q.recommended, `${q.key}: the recommended answer`);
		assert.notEqual(row.bounded, "", `${q.key}: the spec lines that bound it`);
		assert.notEqual(row.steps, "", `${q.key}: the steps that wait for it`);
	}
}

test("the runbook's owner-question table holds exactly the keys of QUESTIONS, each worded as QUESTIONS words it", () => {
	check(QUESTIONS, readFileSync(RUNBOOK, "utf8"));
});

// A test-local table and runbook, since QUESTIONS holds none.
const ASKED = { "deploy-path": { preview: "Which process previews a commit? Recommended: the executor's preview port." }, signups: "Who records a first address? Recommended: control's /signup." };
const runbook = (...rowsOf: string[]) => ["intro", HEADING, "", HEADER, "|---|---|---|---|---|", ...rowsOf, "", "### Next"].join("\n");
const PREVIEW = "| `deploy-path/preview` | Which process previews a commit? | spec 16 | the executor's preview port. | day 2.71 |";
const SIGNUPS = "| `signups` | Who records a first address? | spec 07 | control's /signup. | day 3 |";

test("a table that matches its runbook passes, and a key missing, extra, twice or reworded fails", () => {
	check(ASKED, runbook(PREVIEW, SIGNUPS));
	check({}, runbook());
	assert.throws(() => check(ASKED, runbook(PREVIEW)), /keys of QUESTIONS missing from the runbook's table/);
	assert.throws(() => check({ signups: ASKED.signups }, runbook(PREVIEW, SIGNUPS)), /keys in the runbook's table that QUESTIONS does not hold/);
	assert.throws(() => check(ASKED, runbook(PREVIEW, SIGNUPS, SIGNUPS)), /a key appears twice in the table/);
	assert.throws(() => check(ASKED, runbook(PREVIEW, SIGNUPS.replace("Who records", "Which process records"))), /signups: the question/);
	assert.throws(() => check(ASKED, runbook(PREVIEW.replace("preview port.", "preview route."), SIGNUPS)), /deploy-path\/preview: the recommended answer/);
	assert.throws(() => check(ASKED, runbook(PREVIEW.replace("| spec 16 |", "|  |"), SIGNUPS)), /deploy-path\/preview: the spec lines that bound it/);
	assert.throws(() => check({ signups: "Who records a first address?" }, runbook(SIGNUPS)), /signups: the text has no recommended answer after its question/);
});

test("the parser reads a table and stops at the next heading", () => {
	const md = [
		"intro",
		HEADING,
		"",
		"Some text.",
		"",
		HEADER,
		"|---|---|---|---|---|",
		"| `a/b` | Why? | spec | do it. | day 1 |",
		"",
		"### Next",
		"| `c` | not | in | the | table |",
	].join("\n");
	assert.deepEqual(rows(md), [{ key: "a/b", question: "Why?", bounded: "spec", recommended: "do it.", steps: "day 1" }]);
	assert.throws(() => rows("no heading"), /no "## Owner questions" heading/);
});
