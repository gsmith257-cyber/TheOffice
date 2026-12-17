// What a mutation suite reads from a planted copy's failed `node --test` run, from its TAP output on stdout. A test
// that failed catches the plant, and every failure is named, test files included. When only test files failed, no
// test ran to catch the plant: the copy did not load, so the plant is broken and the suite must fail until it is
// fixed. When nothing is named, the output's tail is kept so a reader can see why.
export type Failure = { broken: boolean; text: string };

export function failure(err: unknown): Failure {
	const e = err as { stdout?: unknown; stderr?: unknown };
	const out = String(e.stdout ?? err);
	const tail = `${out}${String(e.stderr ?? "")}`.slice(-1500);
	const names = [...out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1]!);
	if (names.some((n) => !n.endsWith(".test.ts"))) return { broken: false, text: names.join("; ") };
	return { broken: names.length > 0, text: `${names.length ? `${names.join("; ")} did not load` : "the suite failed"}: ${tail}` };
}

// A plant's line when its copy's tests failed. A suite fails on every line that starts with FAIL or BROKEN.
export const caught = (name: string, f: Failure): string => (f.broken ? `BROKEN ${name}: ${f.text}` : `ok   ${name}: fails ${f.text}`);
export const failsSuite = (line: string): boolean => line.startsWith("FAIL") || line.startsWith("BROKEN");
