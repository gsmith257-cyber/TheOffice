// db-test.ts holds every database test to 30 s, so each package's DB test files must use it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("db-test.ts", import.meta.url));
const packages = resolve(dirname(helper), "..");

// A package's files, as paths relative to it, subfolders included.
function filesIn(pkg: string, sub = ""): string[] {
	return readdirSync(join(pkg, sub), { withFileTypes: true })
		.filter((e) => e.name !== "node_modules")
		.flatMap((e) => (e.isDirectory() ? filesIn(pkg, join(sub, e.name)) : [join(sub, e.name)]));
}

// Each package's test:db script names its files, by path or by a pattern such as "*.db.test.ts" or "**/*.db.test.ts".
function dbTestFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.name === "node_modules") continue;
		const pkg = join(dir, entry.name);
		const json = join(pkg, "package.json");
		const script: string | undefined = existsSync(json) ? JSON.parse(readFileSync(json, "utf8")).scripts?.["test:db"] : undefined;
		if (!script) {
			out.push(...dbTestFiles(pkg));
			continue;
		}
		for (const arg of script.split(" ").map((a) => a.replaceAll('"', "")).filter((a) => a.endsWith(".ts"))) {
			const glob = arg.replaceAll(".", "\\.").replaceAll("**/", "\0").replaceAll("*", "[^/]*").replaceAll("\0", "(?:.*/)?");
			const found = filesIn(pkg).filter((f) => new RegExp(`^${glob}$`).test(f));
			assert.ok(found.length, `${json}: test:db names ${arg}, which matches no file`);
			out.push(...found.map((f) => join(pkg, f)));
		}
	}
	return out;
}

// The node:test exports that create tests, and its hooks. A DB test file takes them only through db-test.ts, so each
// test and hook gets its timeout. It may take anything else from node:test, such as mock.
const MAKES_TESTS = new Set(["default", "describe", "it", "only", "skip", "suite", "test", "todo", "after", "afterEach", "before", "beforeEach"]);

// The source with its comments blanked and its strings kept, so a comment that names node:test is not a use.
const code = (source: string) =>
	source.replace(/("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (_, str?: string) => str ?? " ");

// A test-creating export reaches a file through any import of node:test but a braced one that names none of them, and
// through any mention of node:test outside an import statement, such as a dynamic import or a re-export.
function nodeTestLeaks(source: string): string[] {
	const src = code(source);
	const imports = [...src.matchAll(/import\s+([^;]*?)\s+from\s+["']node:test["']/g)].map((m) => m[1] as string);
	const mentions = src.match(/["'`]node:test["'`]/g)?.length ?? 0;
	const named = (what: string) => what.slice(1, -1).split(",").map((n) => n.trim().split(/\s+as\s+/)[0]!.replace(/^(["'])(.*)\1$/, "$2"));
	const leaks = imports.filter((what) => !/^\{[^}]*\}$/.test(what) || named(what).some((n) => MAKES_TESTS.has(n)));
	return mentions > imports.length ? [...leaks, "node:test outside an import statement"] : leaks;
}

// The same leaks in the local modules a file imports, and in theirs, db-test.ts left out.
function leaksThroughImports(file: string, seen = new Set<string>()): string[] {
	const out: string[] = [];
	for (const m of readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["'`](\.{1,2}\/[^"'`]+)["'`]/g)) {
		const dep = resolve(dirname(file), m[1] as string);
		if (dep === helper || seen.has(dep) || !existsSync(dep)) continue;
		seen.add(dep);
		out.push(...nodeTestLeaks(readFileSync(dep, "utf8")).map((leak) => `${dep}: ${leak}`), ...leaksThroughImports(dep, seen));
	}
	return out;
}

test("every package's DB test file takes test from db-test.ts, and node:test's test reaches it no other way", () => {
	const files = dbTestFiles(packages);
	assert.ok(files.length >= 10, `found only ${files.join(", ")}`);
	for (const file of files) {
		const source = readFileSync(file, "utf8");
		const from = /^import \{ (?:[\w, ]+, )?test \} from "([^"]+)";$/m.exec(source)?.[1];
		assert.equal(from && resolve(dirname(file), from), helper, `${file} takes test from ${from ?? "elsewhere"}`);
		assert.deepEqual(nodeTestLeaks(source), [], `${file} takes a test-creating export from node:test`);
		assert.deepEqual(leaksThroughImports(file), [], `${file} reaches node:test's test through a local module`);
	}
});

test("the check finds node:test's test however a file imports it", () => {
	const named = 'import { mock } from "node:test";\n';
	for (const ok of [
		"",
		'import { mock } from "node:test";',
		"import { mock as m } from 'node:test';",
		"// The executor never imports `node:test`.",
		'/* No "node:test" here,\n   nor `node:test`. */',
		'const url = "https://example.com/"; // `node:test`',
	])
		assert.deepEqual(nodeTestLeaks(named + ok), [], ok);
	for (const leak of [
		'import { after, before, test as nodeTest } from "node:test";',
		"import {\n\tafter,\n\ttest,\n} from 'node:test';",
		'import nt, { after } from "node:test";',
		'import * as nt from "node:test";',
		'import nt from "node:test";',
		'const nt = await import("node:test");',
		'import { after, it } from "node:test";',
		'import { after, default as nt } from "node:test";',
		"import { after, \"test\" as nt } from 'node:test';",
		"const nt = (await import(`node:test`)).test;",
		"// A comment before it.\nconst nt = (await import(`node:test`)).test; // and after it",
		'const url = "https://example.com/"; const nt = await import("node:test");',
		'import { describe, mock } from "node:test";',
		'import { suite } from "node:test";',
		'import { only } from "node:test";',
		'import { after, before } from "node:test";',
		"import { afterEach as ae, beforeEach, mock } from 'node:test';",
	])
		assert.notDeepEqual(nodeTestLeaks(named + leak), [], leak);
});

test("the check follows a DB test file's local imports, so a module that hands on node:test's test under another name is found", () => {
	const dir = mkdtempSync(join(tmpdir(), "office-db-test-"));
	try {
		const file = join(dir, "x.db.test.ts");
		writeFileSync(file, `import { after } from "node:test";\nimport { test } from ${JSON.stringify(helper)};\nimport { t2 } from "./sub/t2.ts";\n`);
		writeFileSync(join(dir, "plain.ts"), "export const one = 1;\n");
		mkdirSync(join(dir, "sub"));
		// The leak is two imports away: x.db.test.ts takes t2 from t2.ts, which takes it from t3.ts.
		const t3 = join(dir, "sub", "t3.ts");
		writeFileSync(join(dir, "sub", "t2.ts"), 'import { one } from "../plain.ts";\nexport { t3 as t2 } from "./t3.ts";\n');
		writeFileSync(t3, 'export { test as t3 } from "node:test";\n');
		assert.deepEqual(leaksThroughImports(file), [`${t3}: node:test outside an import statement`]);
		writeFileSync(t3, 'import { one } from "../plain.ts";\nexport const t3 = one;\n');
		assert.deepEqual(leaksThroughImports(file), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// A test file run as node --test runs it: its TAP output and how long it took. Without the variable node --test sets
// for this file, the child runs its own test file.
function runFile(file: string): Promise<{ out: string; seconds: number }> {
	const { NODE_TEST_CONTEXT: _, ...env } = process.env;
	const started = Date.now();
	return new Promise((done) =>
		execFile(process.execPath, ["--test", "--test-force-exit", "--test-reporter=tap", file], { encoding: "utf8", timeout: 90_000, env }, (_e, stdout, stderr) =>
			done({ out: stdout + stderr, seconds: (Date.now() - started) / 1000 }),
		),
	);
}

test("a test that hangs fails after 30 s, by name, and the file's next test still runs; a before() hook that hangs fails its file after 30 s", async () => {
	const dir = mkdtempSync(join(tmpdir(), "office-db-test-"));
	try {
		const tests = join(dir, "hang.test.mjs");
		writeFileSync(tests, `import { test } from ${JSON.stringify(helper)};\ntest("hangs", () => new Promise(() => setInterval(() => {}, 1000)));\ntest("runs after it", () => {});\n`);
		const hooks = join(dir, "hook.test.mjs");
		writeFileSync(hooks, `import { before, test } from ${JSON.stringify(helper)};\nbefore(() => new Promise(() => setInterval(() => {}, 1000)));\ntest("after a hook that hangs", () => {});\n`);
		const [t, h] = await Promise.all([runFile(tests), runFile(hooks)]);
		assert.match(t.out, /^not ok 1 - hangs$/m, t.out);
		assert.match(t.out, /test timed out after 30000ms/);
		assert.match(t.out, /^ok 2 - runs after it$/m);
		assert.match(h.out, /^not ok 1 - after a hook that hangs$/m, h.out);
		assert.match(h.out, /failed running before hook/);
		for (const r of [t, h]) assert.ok(r.seconds >= 30 && r.seconds < 60, `the run took ${r.seconds} s`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// The first job's lists of what to leave out and the second's of what to run must match, or a package's database tests
// run in both jobs or, worse, in none.
test("CI's two database jobs run every package's database tests once", () => {
	const ci = readFileSync(resolve(packages, "../.github/workflows/ci.yml"), "utf8");
	const names = (re: RegExp) => [...ci.matchAll(re)].map((m) => m[1]!).sort();
	const [left, run] = [names(/--filter '!(@theoffice\/[\w-]+)'/g), names(/--filter (@theoffice\/[\w-]+)(?=[^\n]*(?:\\\n[^\n]*)*test:db)/g)];
	assert.ok(run.length > 1, "the second job names its packages");
	assert.deepEqual(left, run);
	const known = readdirSync(packages, { recursive: true, encoding: "utf8" })
		.filter((f) => f.endsWith("package.json") && !f.includes("node_modules"))
		.map((f) => JSON.parse(readFileSync(join(packages, f), "utf8")) as { name: string; scripts?: Record<string, string> })
		.filter((p) => p.scripts?.["test:db"])
		.map((p) => p.name);
	assert.deepEqual(run.filter((n) => !known.includes(n)), [], "a package with no database tests, or a misspelled one");
});
