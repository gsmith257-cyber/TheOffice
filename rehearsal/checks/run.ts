// The fixture site that the tests and the nightly rehearsal serve to the synthetic checks, whose runner is
// packages/control/checks/run.ts (F8). It re-exports the runner for the tests that run the checks against the fixture.
import { readFileSync } from "node:fs";
import type { Get } from "../../packages/control/checks/run.ts";

export { CHECKS, runChecks } from "../../packages/control/checks/run.ts";

export const SITE = new URL("./site/", import.meta.url);

// A site's files as an answer to `get`: a fixture site or a revision's files.
export const serveFiles = (files: Readonly<Record<string, string>>): Get => async (url) => {
	const path = new URL(url).pathname.replace(/^\//, "");
	const body = files[path];
	return body === undefined ? { status: 404, body: "not found" } : { status: 200, body };
};

export const siteFiles = (): Record<string, string> => Object.fromEntries(["index.html", "signup.html", "checkout.html", "style.css"].map((f) => [f, readFileSync(new URL(f, SITE), "utf8")]));
