// What a mutation suite reads from a planted copy's failed `node --test` run, on real runs of small test files.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { caught, failsSuite, failure } from "./mutants.ts";

const run = promisify(execFile);
// A nested run must not inherit this run's test-child context, or it reports to its parent instead of printing TAP.
const { NODE_TEST_CONTEXT: _, ...env } = process.env;

// The line a suite prints for a plant whose copy runs these test files, as the suites run them.
async function lineFor(files: Record<string, string>, args = ["--test", "--test-force-exit", "--test-concurrency=1"], timeout = 0): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), "mutants-test-"));
	try {
		for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
		await run(process.execPath, [...args, ...Object.keys(files).filter((f) => f.endsWith(".test.ts"))], { cwd: dir, env, timeout, killSignal: "SIGKILL" });
		return "the tests passed";
	} catch (err) {
		return caught("plant", failure(err));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const header = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\n';

test("a plant is caught when a test fails, and the line names that test", async () => {
	const line = await lineFor({ "a.test.ts": `${header}test("still passes", () => {});\ntest("the planted rule", () => assert.equal(1, 2));\n` });
	assert.match(line, /^ok {3}plant: fails the planted rule$/);
	assert.equal(failsSuite(line), false);
});

test("a plant whose copy does not load is broken, not caught, and the line keeps why", async () => {
	const line = await lineFor({
		"a.test.ts": `${header}test("a passes", () => {});\n`,
		"b.test.ts": `${header}import { f } from "./m.ts";\ntest("uses f", () => assert.equal(f(), 1));\n`,
		"m.ts": "export const f = () => { await 1; return 1; };\n",
	});
	assert.match(line, /^BROKEN plant: b\.test\.ts did not load: /);
	assert.match(line, /await/);
	assert.equal(failsSuite(line), true);
});

test("a run stopped by a signal is broken, not caught: a kill is not a catch", async () => {
	const files = { "a.test.ts": `${header}test("never ends", async () => { await new Promise(() => setInterval(() => {}, 1000)); });\n` };
	const line = await lineFor(files, ["--test", "--experimental-test-isolation=none"], 1500);
	assert.match(line, /^BROKEN plant: /);
	assert.equal(failsSuite(line), true);
});

test("a suite fails on every FAIL and BROKEN line, and on no other", () => {
	assert.equal(failsSuite("FAIL plant: the suite still passes"), true);
	assert.equal(failsSuite("BROKEN plant: a.test.ts did not load: SyntaxError"), true);
	assert.equal(failsSuite("ok   plant: fails a test"), false);
	assert.equal(failsSuite("equiv plant: the suite passes, as expected: the reason"), false);
});
