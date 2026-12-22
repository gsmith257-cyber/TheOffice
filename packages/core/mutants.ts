// What a mutation suite reads from a planted copy's failed `node --test` run, from its TAP output on stdout. A named
// test that failed catches the plant, and so does a cancelled one: `node --test` names every test it cancels. A run
// that names only test files, or nothing, caught nothing, so the plant is broken and the suite must fail until it is
// fixed. A run stopped by a signal (a timeout, the OOM killer, a full output buffer) is broken too: a kill is not a
// catch. A failing test file counts as one test in the summary, so the files did not load when they are all the
// tests it counts. A failed hook goes by the file it was set in, any .ts file, so a test pattern that matches no test,
// whose file then fails only in its after(), caught nothing either.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export type Failure = { broken: boolean; text: string; output: string };

export function failure(err: unknown): Failure {
	const e = err as { stdout?: unknown; stderr?: unknown; signal?: unknown; code?: unknown };
	const out = String(e.stdout ?? err);
	const output = `${out}${String(e.stderr ?? "")}`;
	if (e.signal) return { broken: true, text: `killed by ${String(e.signal)}`, output };
	const names = [...out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1]!);
	if (names.some((n) => !n.endsWith(".ts"))) return { broken: false, text: names.join("; "), output };
	if (!names.length) return { broken: true, text: `the run exited ${String(e.code)} and named no test`, output };
	const ran = Number(/^# tests (\d+)$/m.exec(out)?.[1] ?? 0) - names.length;
	const files = names.join("; ");
	return { broken: true, text: ran > 0 ? `${files} failed and named no failing test, after ${ran} other test${ran === 1 ? "" : "s"} ran` : `${files} did not load`, output };
}

// Runs a planted copy's tests, and runs them once more when the first run is broken: under load a run can fail
// without naming its test. Null when the tests pass.
export async function judged(tests: () => Promise<Failure | null>): Promise<Failure | null> {
	const first = await tests();
	if (!first?.broken) return first;
	const second = await tests();
	return second && { ...second, text: `${second.text}, ${second.broken ? "on the rerun too" : "caught on the rerun"}` };
}

// A plant's line when its copy's tests failed. A broken line names a file that keeps the run's whole output. A suite
// fails on every line that starts with FAIL or BROKEN.
export function caught(name: string, f: Failure): string {
	if (!f.broken) return `ok   ${name}: fails ${f.text}`;
	const file = join(mkdtempSync(join(tmpdir(), "broken-plant-")), "output.txt");
	writeFileSync(file, f.output);
	return `BROKEN ${name}: ${f.text}; the whole output is in ${file}, and it ends: ${f.output.slice(-1500)}`;
}
export const failsSuite = (line: string): boolean => line.startsWith("FAIL") || line.startsWith("BROKEN");

// The line a suite prints when its unmutated copy's tests fail, with the end of the run's output: a copy that lacks a
// file the tests read fails here, before any plant runs, and the output names the file.
export const unmutatedFails = (f: Failure): string => `FAIL the unmutated copy fails: ${f.text}\n${f.output.slice(-1500)}`;

// A plant's target texts in its file, in the order its suite plants them: `from`, then `also`, or each of `edits`.
type Edit = readonly [from: string, to: string];
export type Target = { name: string; file: string } & ({ from: string; to: string; also?: { from: string; to: string } } | { edits: readonly Edit[] });

// The later migration that replaces the SQL function around `at` in the migration at `path`, or null. No test can catch
// a plant there, since the database runs only the later body.
function replacedBy(path: string, source: string, at: number): string | null {
	if (basename(dirname(path)) !== "migrations") return null;
	const defines = (name: string) => new RegExp(`\\bcreate\\s+(?:or\\s+replace\\s+)?function\\s+(?:public\\.)?(${name})\\b`, "gi");
	for (const f of source.matchAll(defines("\\w+"))) {
		const quote = /\$\w*\$/.exec(source.slice(f.index));
		if (!quote || at < f.index) continue;
		const body = f.index + quote.index + quote[0].length;
		if (at < source.indexOf(quote[0], body)) {
			const later = readdirSync(dirname(path)).filter((m) => m.endsWith(".sql") && m > basename(path)).sort();
			return later.find((m) => defines(f[1]!).test(readFileSync(join(dirname(path), m), "utf8"))) ?? null;
		}
	}
	return null;
}

// What `--check` prints for these plants, with each `file` read under `root`: a FAIL line for each plant whose target
// text does not appear exactly once, counted after the plant's earlier edits as the suite's own plant step counts it, or
// stands in a function that a later migration replaces, then a summary line.
export function targetLines(root: string, targets: readonly Target[]): string[] {
	const bad = targets.flatMap((t) => {
		const edits: readonly Edit[] = "edits" in t ? t.edits : [[t.from, t.to], ...(t.also ? [[t.also.from, t.also.to] as const] : [])];
		let source = readFileSync(join(root, t.file), "utf8");
		for (const [from, to] of edits) {
			const n = source.split(from).length - 1;
			if (n !== 1) return [`FAIL ${t.name}: the target text appears ${n} times in ${t.file}, not once`];
			const later = replacedBy(join(root, t.file), source, source.indexOf(from));
			if (later) return [`FAIL ${t.name}: ${later} replaces the function of ${t.file} that it plants in`];
			source = source.replace(from, () => to);
		}
		return [];
	});
	return [...bad, bad.length ? `${bad.length} of ${targets.length} plants' targets are not in the code once` : `all ${targets.length} plants' targets appear once`];
}

// `--check`, the same in every suite. Each suite calls this with all its plants before it reads DATABASE_URL, copies
// anything or reads its plant names. With `--check` among the arguments it prints targetLines and exits, 1 on a FAIL
// line. It runs no test and opens no database.
export function answerCheck(root: string, targets: readonly Target[]): void {
	if (!process.argv.slice(2).includes("--check")) return;
	const lines = targetLines(root, targets);
	console.log(lines.join("\n"));
	process.exit(lines.some(failsSuite) ? 1 : 0);
}

// A copy of the whole repository to plant in, with each package's node_modules linked to the original. A suite that
// listed the folders its tests read went stale each time one of them imported another package.
export function wholeCopy(root: string, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cpSync(root, dir, { recursive: true, filter: (src) => ![".git", ".claude", "node_modules", "rehearsal-out"].includes(basename(src)) && !basename(src).startsWith(".mutant-") });
	for (const p of ["", ...["packages", "packages/control", "packages/connectors"].flatMap((g) => readdirSync(join(root, g)).map((d) => join(g, d)))]) {
		const modules = join(root, p, "node_modules");
		if (existsSync(modules) && existsSync(join(dir, p))) symlinkSync(modules, join(dir, p, "node_modules"));
	}
	return dir;
}
