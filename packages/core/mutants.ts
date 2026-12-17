// What a mutation suite reads from a planted copy's failed `node --test` run, from its TAP output on stdout. A named
// test that failed catches the plant, and so does a cancelled one: `node --test` names every test it cancels. A run
// that names only test files, or nothing, caught nothing, so the plant is broken and the suite must fail until it is
// fixed. A run stopped by a signal (a timeout, the OOM killer, a full output buffer) is broken too: a kill is not a
// catch. A failing test file counts as one test in the summary, so the files did not load when they are all the
// tests it counts.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Failure = { broken: boolean; text: string; output: string };

export function failure(err: unknown): Failure {
	const e = err as { stdout?: unknown; stderr?: unknown; signal?: unknown; code?: unknown };
	const out = String(e.stdout ?? err);
	const output = `${out}${String(e.stderr ?? "")}`;
	if (e.signal) return { broken: true, text: `killed by ${String(e.signal)}`, output };
	const names = [...out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1]!);
	if (names.some((n) => !n.endsWith(".test.ts"))) return { broken: false, text: names.join("; "), output };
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
