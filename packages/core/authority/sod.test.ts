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

const untested = (tested: Set<string>) => Object.keys(SOD).filter((id) => !tested.has(id));

test("G-22: every separation-of-duties id has a test", () => {
	const tested = testedIds(tests(join(root, "packages")));
	assert.deepEqual(untested(tested), []);
	tested.delete("SOD-12");
	assert.deepEqual(untested(tested), ["SOD-12"], "a rule whose test is gone fails the check");
});
