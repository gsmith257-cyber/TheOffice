// db-test.ts holds every database test to 30 s, so each package's DB test files must use it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

// node:test's test reaches a file through any import of node:test but one that names only other exports.
function nodeTestLeaks(source: string): string[] {
	const imports = [...source.matchAll(/import\s+([^;]*?)\s+from\s+["']node:test["']/g)].map((m) => m[1] as string);
	const mentions = source.match(/["']node:test["']/g)?.length ?? 0;
	const leaks = imports.filter((what) => !/^\{[^}]*\}$/.test(what) || /(^|[{,])\s*test\b/.test(what));
	return mentions > imports.length ? [...leaks, "node:test outside an import statement"] : leaks;
}

test("every package's DB test file takes test from db-test.ts, and node:test's test reaches it no other way", () => {
	const files = dbTestFiles(packages);
	assert.ok(files.length >= 10, `found only ${files.join(", ")}`);
	for (const file of files) {
		const source = readFileSync(file, "utf8");
		const from = /^import \{ test \} from "([^"]+)";$/m.exec(source)?.[1];
		assert.equal(from && resolve(dirname(file), from), helper, `${file} takes test from ${from ?? "elsewhere"}`);
		assert.deepEqual(nodeTestLeaks(source), [], `${file} imports node:test's test`);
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
	])
		assert.notDeepEqual(nodeTestLeaks(named + leak), [], leak);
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
