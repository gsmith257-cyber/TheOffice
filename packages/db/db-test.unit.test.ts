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

// Each package's test:db script names its files, by name or by a pattern such as "*.db.test.ts".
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
			const pattern = new RegExp(`^${arg.replaceAll(".", "\\.").replaceAll("*", ".*")}$`);
			out.push(...readdirSync(pkg).filter((f) => pattern.test(f)).map((f) => join(pkg, f)));
		}
	}
	return out;
}

test("every package's DB test file takes test from db-test.ts", () => {
	const files = dbTestFiles(packages);
	assert.ok(files.length >= 10, `found only ${files.join(", ")}`);
	for (const file of files) {
		const from = /^import \{ test \} from "([^"]+)";$/m.exec(readFileSync(file, "utf8"))?.[1];
		assert.equal(from && resolve(dirname(file), from), helper, `${file} takes test from ${from ?? "elsewhere"}`);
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
