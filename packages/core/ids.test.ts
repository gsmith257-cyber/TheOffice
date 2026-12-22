import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ID_PREFIXES, idsFrom, newId, parseId, ulid } from "./ids.ts";

test("the prefix table matches the domain model's Ids table", () => {
	const doc = readFileSync(new URL("../../docs/spec/03-domain-model.md", import.meta.url), "utf8");
	const section = doc.slice(doc.indexOf("## Ids"), doc.indexOf("## Ownership"));
	const prefixes = [...section.matchAll(/^\| `([a-z]+)_` \|/gm)].map((m) => m[1]);
	assert.equal(prefixes.length, 49);
	assert.deepEqual(Object.keys(ID_PREFIXES), prefixes);
	assert.equal(new Set(Object.values(ID_PREFIXES)).size, 49);
});

test("ulid encodes the timestamp and 80 random bits in Crockford base32", () => {
	assert.equal(ulid(1469918176385, new Uint8Array(10)), "01ARYZ6S410000000000000000");
	assert.equal(ulid(1469918176385, new Uint8Array(10).fill(255)), "01ARYZ6S41ZZZZZZZZZZZZZZZZ");
	assert.equal(ulid(2 ** 48 - 1, new Uint8Array(10).fill(255)), "7ZZZZZZZZZZZZZZZZZZZZZZZZZ");
});

test("newId makes distinct ids that parseId accepts for their own kind only", () => {
	const ids = Array.from({ length: 1000 }, () => newId("task"));
	assert.equal(new Set(ids).size, 1000);
	for (const id of ids) {
		assert.match(id, /^task_[0-9A-HJKMNP-TV-Z]{26}$/);
		assert.deepEqual(parseId("task", id), { ok: true, value: id });
		assert.equal(parseId("business", id).ok, false);
	}
	for (const kind of Object.values(ID_PREFIXES)) assert.equal(parseId(kind, newId(kind)).ok, true);
});

test("L157: newId takes its time and its random bits from a source while one answers, and from the clock otherwise", () => {
	const ones = { now: 1469918176385, random: new Uint8Array(10).fill(255) };
	let from: typeof ones | null = ones;
	idsFrom(() => from);
	try {
		assert.equal(newId("task"), "task_01ARYZ6S41ZZZZZZZZZZZZZZZZ");
		assert.equal(newId("business"), "biz_01ARYZ6S41ZZZZZZZZZZZZZZZZ");
		from = null;
		assert.notEqual(newId("task"), newId("task"));
		assert.ok(newId("task") > "task_01ARYZ6S41ZZZZZZZZZZZZZZZZ");
	} finally {
		idsFrom(null);
	}
});

test("parseId refuses anything but its prefix and a canonical ULID", () => {
	const body = "01ARYZ6S41TSV4RRFFQ69G5FAV";
	const refused: [unknown, string][] = [
		[42, "task id must be a string"],
		[null, "task id must be a string"],
		[`biz_${body}`, "task id must start with task_"],
		[body, "task id must start with task_"],
		[`task${body}`, "task id must start with task_"],
		[`task_${body.slice(1)}`, "task id must end in a 26-character uppercase ULID"],
		[`task_${body}0`, "task id must end in a 26-character uppercase ULID"],
		[`task_${body.toLowerCase()}`, "task id must end in a 26-character uppercase ULID"],
		[`task_${body.slice(0, 25)}U`, "task id must end in a 26-character uppercase ULID"],
		[`task_8${body.slice(1)}`, "task id must end in a 26-character uppercase ULID"],
	];
	for (const [raw, error] of refused) assert.deepEqual(parseId("task", raw), { ok: false, errors: [error] }, String(raw));
	assert.deepEqual(parseId("task", 1, "steps[2].task"), { ok: false, errors: ["steps[2].task must be a string"] });
});
