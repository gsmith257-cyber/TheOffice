// The synthetic checks' runner (build plan PR-12e): each check in checks.json opens its pages in order against a site
// and stops at the first step that answers the wrong status or lacks an expected text. A failed check carries the step,
// what it got and what it missed as its ticket's evidence. `get` is the only I/O: production wires an HTTPS fetch of the
// venture's live site, and the tests and the nightly rehearsal serve site/ or a fake app's revision.
import { readFileSync } from "node:fs";

export type Step = { path: string; status: number; contains: readonly string[] };
export type Check = { name: string; breaks: readonly ("checkout" | "customer_data" | "security")[]; severity: "S1" | "S2" | "S3" | "S4"; steps: readonly Step[] };
export type Answer = { status: number; body: string };
export type Get = (url: string) => Promise<Answer>;
export type Result = { check: string; passed: boolean; evidence: { step: string; status: number | null; missing: readonly string[]; error?: string } | null };

export const CHECKS: readonly Check[] = JSON.parse(readFileSync(new URL("./checks.json", import.meta.url), "utf8")).checks;
export const SITE = new URL("./site/", import.meta.url);

export async function runCheck(c: Check, base: string, get: Get): Promise<Result> {
	for (const s of c.steps) {
		const url = new URL(s.path, base).toString();
		let a: Answer;
		try {
			a = await get(url);
		} catch (e) {
			return { check: c.name, passed: false, evidence: { step: url, status: null, missing: s.contains, error: (e as Error).message.slice(0, 200) } };
		}
		const missing = s.contains.filter((t) => !a.body.includes(t));
		if (a.status !== s.status || missing.length) return { check: c.name, passed: false, evidence: { step: url, status: a.status, missing } };
	}
	return { check: c.name, passed: true, evidence: null };
}

export const runChecks = (base: string, get: Get, checks: readonly Check[] = CHECKS): Promise<Result[]> => Promise.all(checks.map((c) => runCheck(c, base, get)));

// A site's files as an answer to `get`: a fixture site or a revision's files.
export const serveFiles = (files: Readonly<Record<string, string>>): Get => async (url) => {
	const path = new URL(url).pathname.replace(/^\//, "");
	const body = files[path];
	return body === undefined ? { status: 404, body: "not found" } : { status: 200, body };
};

export const siteFiles = (): Record<string, string> => Object.fromEntries(["index.html", "signup.html", "checkout.html", "style.css"].map((f) => [f, readFileSync(new URL(f, SITE), "utf8")]));
