// db-test.ts holds every database test to 30 s, so each package's DB test files must use it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

// The hooks a DB test file may take from node:test. Anything else, such as test, its alias it or the default export,
// which are all one function, reaches the file only from db-test.ts.
const HOOKS = new Set(["after", "afterEach", "before", "beforeEach"]);

// node:test's test reaches a file through any import of node:test but one that names only hooks, and through any
// mention of node:test outside an import statement, such as a dynamic import or a re-export.
function nodeTestLeaks(source: string): string[] {
	const imports = [...source.matchAll(/import\s+([^;]*?)\s+from\s+["']node:test["']/g)].map((m) => m[1] as string);
	const mentions = source.match(/["'`]node:test["'`]/g)?.length ?? 0;
	const named = (what: string) => what.slice(1, -1).split(",").map((n) => n.trim().split(/\s+as\s+/)[0] as string).filter(Boolean);
	const leaks = imports.filter((what) => !/^\{[^}]*\}$/.test(what) || named(what).some((n) => !HOOKS.has(n)));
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
		const from = /^import \{ test \} from "([^"]+)";$/m.exec(source)?.[1];
		assert.equal(from && resolve(dirname(file), from), helper, `${file} takes test from ${from ?? "elsewhere"}`);
		assert.deepEqual(nodeTestLeaks(source), [], `${file} imports node:test's test`);
		assert.deepEqual(leaksThroughImports(file), [], `${file} reaches node:test's test through a local module`);
	}
});

test("the check finds node:test's test however a file imports it", () => {
	const named = 'import { after, before } from "node:test";\n';
	assert.deepEqual(nodeTestLeaks(named), []);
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
		writeFileSync(join(dir, "sub", "t2.ts"), 'import { one } from "../plain.ts";\nexport { test as t2 } from "node:test";\n');
		assert.equal(leaksThroughImports(file).length, 1);
		writeFileSync(join(dir, "sub", "t2.ts"), 'import { one } from "../plain.ts";\nexport const t2 = one;\n');
		assert.deepEqual(leaksThroughImports(file), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a test that hangs fails after 30 s, by name, and the file's next test still runs", () => {
	const dir = mkdtempSync(join(tmpdir(), "office-db-test-"));
	try {
		const file = join(dir, "hang.test.mjs");
		writeFileSync(file, `import { test } from ${JSON.stringify(helper)};\ntest("hangs", () => new Promise(() => setInterval(() => {}, 1000)));\ntest("runs after it", () => {});\n`);
		// Without the variable node --test sets for this file, the child runs its own test file.
		const { NODE_TEST_CONTEXT: _, ...env } = process.env;
		const started = Date.now();
		const r = spawnSync(process.execPath, ["--test", "--test-force-exit", "--test-reporter=tap", file], { encoding: "utf8", timeout: 90_000, env });
		const seconds = (Date.now() - started) / 1000;
		assert.match(r.stdout, /^not ok 1 - hangs$/m, r.stdout + r.stderr);
		assert.match(r.stdout, /test timed out after 30000ms/);
		assert.match(r.stdout, /^ok 2 - runs after it$/m);
		assert.ok(seconds >= 30 && seconds < 60, `the run took ${seconds} s`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
