// Gate G-22: every separation-of-duties id has a test whose name carries it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SOD } from "./sod.ts";

const root = new URL("../../../", import.meta.url).pathname;

function* tests(dir: string): Generator<string> {
	for (const f of readdirSync(dir)) {
		if (f === "node_modules") continue;
		const p = join(dir, f);
		if (statSync(p).isDirectory()) yield* tests(p);
		else if (f.endsWith(".test.ts")) yield p;
	}
}

// The ids that test names carry: test("... SOD-03 ...", ...).
function testedIds(files: Iterable<string>): Set<string> {
	const ids = new Set<string>();
	for (const f of files)
		for (const m of readFileSync(f, "utf8").matchAll(/\btest\(\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/g)) for (const id of (m[1] ?? m[2] ?? m[3] ?? "").match(/\bSOD-\d\d\b/g) ?? []) ids.add(id);
	return ids;
}

function untested(sod: Record<string, { rule: string; pending?: string }>, tested: Set<string>, landed: Set<string>): string[] {
	return Object.entries(sod).flatMap(([id, r]) => {
		if (tested.has(id)) return [];
		if (r.pending && !landed.has(r.pending)) return [];
		return [r.pending ? `${id} has no test, and ${r.pending} has landed` : `${id} has no test`];
	});
}

const landed = new Set<string>((JSON.parse(readFileSync(join(root, "docs/spec/plan.json"), "utf8")).prs as { id: string; landed_by?: string }[]).filter((p) => p.landed_by).map((p) => p.id));

test("G-22: every separation-of-duties id has a test", () => {
	assert.deepEqual(untested(SOD, testedIds(tests(join(root, "packages"))), landed), []);
});

test("G-22: removing a rule's test, or landing a pending rule's PR without one, fails the check", () => {
	const tested = testedIds(tests(join(root, "packages")));
	const without = new Set([...tested].filter((id) => id !== "SOD-12"));
	assert.deepEqual(untested(SOD, without, landed), ["SOD-12 has no test"]);
	assert.deepEqual(untested(SOD, tested, new Set([...landed, "PR-13"])), ["SOD-06 has no test, and PR-13 has landed"]);
});

// Batch 2 combine: SOD-11 has its tests (delivery.db.test.ts, tickets.test.ts), so it is pending on no PR. The check
// passes with them, and fails without them whether or not PR-12d has landed.
test("G-22: SOD-11 is pending on no PR, so its tests pass the check and removing them fails it before PR-12d lands", () => {
	const tested = testedIds(tests(join(root, "packages")));
	assert.ok(tested.has("SOD-11"));
	assert.equal("pending" in SOD["SOD-11"], false);
	const without = new Set([...tested].filter((id) => id !== "SOD-11"));
	const before = new Set([...landed].filter((id) => id !== "PR-12d"));
	assert.deepEqual(untested(SOD, without, before), ["SOD-11 has no test"]);
	assert.deepEqual(untested(SOD, tested, before), []);
});
