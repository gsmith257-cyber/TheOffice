// What a mutation suite reads from a planted copy's failed `node --test` run, on real runs of small test files.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { caught, type Failure, failsSuite, failure, judged, targetLines, unmutatedFails } from "./mutants.ts";

const run = promisify(execFile);
// A nested run must not inherit this run's test-child context, or it reports to its parent instead of printing TAP.
const { NODE_TEST_CONTEXT: _, ...env } = process.env;
let runs = 0;
const kept: string[] = [];
after(() => kept.forEach((file) => rmSync(join(file, ".."), { recursive: true, force: true })));

// The line a suite prints for a plant whose copy runs these test files, as the suites run them.
async function lineFor(files: Record<string, string>, args = ["--test", "--test-force-exit", "--test-concurrency=1"], timeout = 0): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), "mutants-test-"));
	runs = 0;
	const tests = async (): Promise<Failure | null> => {
		runs++;
		try {
			await run(process.execPath, [...args, ...Object.keys(files).filter((f) => f.endsWith(".test.ts"))], { cwd: dir, env, timeout, killSignal: "SIGKILL" });
			return null;
		} catch (err) {
			return failure(err);
		}
	};
	try {
		for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
		const failed = await judged(tests);
		const line = failed ? caught("plant", failed) : "the tests passed";
		kept.push(...[...line.matchAll(/the whole output is in (\S+), /g)].map((m) => m[1]!));
		return line;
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
	const line = await lineFor({ "b.test.ts": `${header}import { f } from "./m.ts";\ntest("uses f", () => assert.equal(f(), 1));\n`, "m.ts": "export const f = () => { await 1; return 1; };\n" });
	assert.match(line, /^BROKEN plant: b\.test\.ts did not load/);
	assert.match(line, /await/);
	assert.equal(failsSuite(line), true);
});

test("a run stopped by a signal is broken, not caught: a kill is not a catch", async () => {
	const files = { "a.test.ts": `${header}test("never ends", async () => { await new Promise(() => setInterval(() => {}, 1000)); });\n` };
	const line = await lineFor(files, ["--test", "--experimental-test-isolation=none"], 1500);
	assert.match(line, /^BROKEN plant: /);
	assert.equal(failsSuite(line), true);
});

test("a run that fails and names no test is broken, not caught", async () => {
	const files = { "a.test.ts": `${header}test("passes", () => {});\ntest("exits", () => { process.exit(1); });\n` };
	const line = await lineFor(files, ["--test", "--experimental-test-isolation=none"]);
	assert.match(line, /^BROKEN plant: the run exited 1 and named no test/);
	assert.equal(failsSuite(line), true);
});

test("a run that cancels every test names each one, and catches the plant", async () => {
	const line = await lineFor({ "a.test.ts": `${header}test("hangs", async () => { await new Promise(() => {}); });\ntest("never reached", () => {});\n` });
	assert.match(line, /^ok {3}plant: fails hangs; never reached$/);
});

test("a test file that ran tests and then failed is broken, and the line says it named no failing test", async () => {
	const line = await lineFor({ "a.test.ts": `${header}test("first", () => {});\nawait Promise.resolve();\nthrow new Error("planted");\n` });
	assert.match(line, /^BROKEN plant: a\.test\.ts failed and named no failing test, after 1 other test ran/);
	assert.doesNotMatch(line, /did not load/);
});

// With no test to run, node does not wait for the setup, so the cleanup finds nothing set up.
test("a run whose test pattern matches nothing, and whose cleanup then fails, is broken, not caught", async () => {
	const files = {
		"hooks.ts": 'import { after, before } from "node:test";\nexport const cleanup = (fn: () => void) => after(fn, { timeout: 1000 });\nexport const setup = (fn: () => unknown) => before(fn, { timeout: 1000 });\n',
		"a.test.ts": `${header}import { cleanup, setup } from "./hooks.ts";\nlet s: { drop(): void };\nsetup(async () => {\n\tawait new Promise((r) => setTimeout(r, 200));\n\ts = { drop() {} };\n});\ncleanup(() => s.drop());\ntest("the planted rule", () => {});\n`,
	};
	const line = await lineFor(files, ["--test", "--test-force-exit", "--test-name-pattern=no such test"]);
	assert.match(line, /^BROKEN plant: .*hooks\.ts/);
	assert.equal(failsSuite(line), true);
});

// The copy does not load on its first run only, as a run under load can fail without naming its test.
const flaky = `${header}import { existsSync, writeFileSync } from "node:fs";\nif (!existsSync("ran")) {\n\twriteFileSync("ran", "");\n\tthrow new Error("the first run");\n}\ntest("the planted rule", () => assert.equal(1, 2));\n`;

test("a broken run is run once more, and a rerun that names a failing test catches the plant", async () => {
	const line = await lineFor({ "a.test.ts": flaky });
	assert.match(line, /^ok {3}plant: fails the planted rule, caught on the rerun$/);
	assert.equal(runs, 2);
	assert.equal(failsSuite(line), false);
});

test("a broken run whose rerun passes is judged by the rerun: the plant's tests pass", async () => {
	const line = await lineFor({ "a.test.ts": flaky.replace("assert.equal(1, 2)", "assert.equal(1, 1)") });
	assert.equal(line, "the tests passed");
	assert.equal(runs, 2);
});

test("a plant broken on its rerun too stays broken and fails the suite", async () => {
	const line = await lineFor({ "a.test.ts": `${header}throw new Error("every run");\ntest("the planted rule", () => assert.equal(1, 2));\n` });
	assert.match(line, /^BROKEN plant: a\.test\.ts did not load, on the rerun too/);
	assert.equal(runs, 2);
	assert.equal(failsSuite(line), true);
});

test("a broken line names a file that keeps the run's whole output, not only its tail", async () => {
	const line = await lineFor({ "a.test.ts": `${header}import "./m.ts";\ntest("a", () => {});\n`, "m.ts": `throw new Error("first line of a long error ${"x".repeat(4000)}");\n` });
	const file = /the whole output is in (\S+), and it ends: /.exec(line)?.[1];
	assert.ok(file, line.slice(0, 300));
	try {
		const whole = readFileSync(file, "utf8");
		assert.match(whole, /first line of a long error/);
		assert.ok(whole.length > 4000);
	} finally {
		rmSync(join(file, ".."), { recursive: true, force: true });
	}
});

test("a suite whose unmutated copy fails says why: the line keeps the end of the run's output", async () => {
	const dir = mkdtempSync(join(tmpdir(), "mutants-test-"));
	try {
		writeFileSync(join(dir, "a.test.ts"), `${header}import "./missing.ts";\ntest("a", () => {});\n`);
		const err = await run(process.execPath, ["--test", "a.test.ts"], { cwd: dir, env }).then(() => assert.fail("the copy passed"), (e: unknown) => e);
		const line = unmutatedFails(failure(err));
		assert.match(line, /^FAIL the unmutated copy fails: a\.test\.ts did not load\n/);
		assert.match(line, /ERR_MODULE_NOT_FOUND/);
		assert.equal(failsSuite(line), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a suite fails on every FAIL and BROKEN line, and on no other", () => {
	assert.equal(failsSuite("FAIL plant: the suite still passes"), true);
	assert.equal(failsSuite("BROKEN plant: a.test.ts did not load: SyntaxError"), true);
	assert.equal(failsSuite("ok   plant: fails a test"), false);
	assert.equal(failsSuite("equiv plant: the suite passes, as expected: the reason"), false);
});

test("--check fails a plant whose target text appears twice or not at all, counted after the plant's earlier edits", () => {
	const dir = mkdtempSync(join(tmpdir(), "mutants-check-"));
	try {
		writeFileSync(join(dir, "a.ts"), "const x = 1;\nconst y = 2;\nconst y = 2;\n");
		const lines = targetLines(dir, [
			{ name: "once", file: "a.ts", from: "const x = 1;", to: "const x = 0;" },
			{ name: "twice", file: "a.ts", from: "const y = 2;", to: "const y = 0;" },
			{ name: "missing", file: "a.ts", from: "const z = 3;", to: "" },
			{ name: "also twice", file: "a.ts", from: "const x = 1;", to: "", also: { from: "const y = 2;", to: "" } },
			{ name: "edits in turn", file: "a.ts", edits: [["const x = 1;", "const w = 1;"], ["const w = 1;", ""]] },
		]);
		assert.deepEqual(lines, [
			"FAIL twice: the target text appears 2 times in a.ts, not once",
			"FAIL missing: the target text appears 0 times in a.ts, not once",
			"FAIL also twice: the target text appears 2 times in a.ts, not once",
			"3 of 5 plants' targets are not in the code once",
		]);
		assert.deepEqual(targetLines(dir, [{ name: "once", file: "a.ts", edits: [["const x = 1;", ""]] }]), ["all 1 plants' targets appear once"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a target in a database function that a later migration replaces fails --check, and one beside it does not", () => {
	const dir = mkdtempSync(join(tmpdir(), "mutants-replaced-"));
	try {
		mkdirSync(join(dir, "migrations"));
		const rule = (word: string, name = "rule") => `create ${word} function ${name}() returns text language sql as $$\n\tselect '${name} one'\n$$;\n`;
		writeFileSync(join(dir, "migrations", "0001_a.sql"), `create table t (a text);\n${rule("")}${rule("", "rules")}create index i on t (a);\n`);
		writeFileSync(join(dir, "migrations", "0002_b.sql"), rule("or replace").toUpperCase().replace("'RULE ONE'", "'rule two'"));
		const at = (name: string, file: string, from: string) => ({ name, file: `migrations/${file}`, from, to: "" });
		assert.deepEqual(targetLines(dir, [at("old", "0001_a.sql", "'rule one'"), at("current", "0002_b.sql", "'rule two'"), at("longer name", "0001_a.sql", "'rules one'"), at("table", "0001_a.sql", "create table t"), at("index", "0001_a.sql", "create index i")]), [
			"FAIL old: 0002_b.sql replaces the function of migrations/0001_a.sql that it plants in",
			"1 of 5 plants' targets are not in the code once",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a suite answers --check before anything after it runs, and exits 1 on a duplicate target", async () => {
	const dir = mkdtempSync(join(tmpdir(), "mutants-check-"));
	try {
		writeFileSync(join(dir, "a.ts"), "const x = 1;\nconst y = 2;\nconst y = 2;\n");
		const suite = (from: string) =>
			`import { answerCheck } from ${JSON.stringify(new URL("./mutants.ts", import.meta.url).href)};\nanswerCheck(${JSON.stringify(dir)}, [{ name: "p", file: "a.ts", from: ${JSON.stringify(from)}, to: "" }]);\nthrow new Error("the suite went on to read DATABASE_URL");\n`;
		writeFileSync(join(dir, "once.ts"), suite("const x = 1;"));
		writeFileSync(join(dir, "twice.ts"), suite("const y = 2;"));
		const once = await run(process.execPath, [join(dir, "once.ts"), "--check", "a plant name"], { env });
		assert.equal(once.stdout, "all 1 plants' targets appear once\n");
		await assert.rejects(run(process.execPath, [join(dir, "twice.ts"), "--check"], { env }), (err: { code?: number; stdout?: string }) => {
			assert.equal(err.code, 1);
			assert.equal(err.stdout, "FAIL p: the target text appears 2 times in a.ts, not once\n1 of 1 plants' targets are not in the code once\n");
			return true;
		});
		await assert.rejects(run(process.execPath, [join(dir, "once.ts")], { env }), /the suite went on to read DATABASE_URL/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// A suite runs once a week, or by hand, so a plant whose text a change moved would go unseen until then. Each suite's
// own `--check` reads its plants and runs no test.
test("every suite's plants name a text that is in the code once, and a workflow runs the suite", async () => {
	const root = fileURLToPath(new URL("../..", import.meta.url));
	const found = (dir: string): string[] =>
		readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
			const path = join(dir, e.name);
			if (e.isDirectory()) return e.name === "node_modules" || e.name.startsWith(".") ? [] : found(path);
			return e.name === "mutations.ts" || path === join("rehearsal", "plants.ts") ? [path] : [];
		});
	const suites = ["packages", "rehearsal", "spec"].flatMap(found);
	assert.ok(suites.length >= 25, `${suites.length} suites`);
	const workflows = ["ci.yml", "nightly.yml"].map((f) => readFileSync(join(root, ".github", "workflows", f), "utf8")).join("\n");
	assert.deepEqual(suites.filter((s) => !workflows.includes(s)), [], "no workflow runs these suites");
	const stale: string[] = [];
	const check = async (): Promise<void> => {
		for (let s = suites.pop(); s; s = suites.pop()) {
			const out = await run(process.execPath, [s, "--check"], { cwd: root, env: { ...env, DATABASE_URL: "none" } }).then(
				(r) => (/^all [1-9]\d* plants' targets appear once$/m.test(r.stdout) ? "" : r.stdout),
				(e) => String(e.stdout || e.stderr),
			);
			if (out) stale.push(`${s}: ${out}`);
		}
	};
	await Promise.all([check(), check(), check()]);
	assert.deepEqual(stale, []);
});
