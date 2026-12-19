// A red night's notice (lead decision L10): after each scheduled night, nightly.yml's notify job turns the night's result
// and the open issues labeled `rehearsal-red` into one decision. A red night opens one such issue, or comments on the
// open one; a green night closes every open one. The body is the night's redacted report.md, cut to the rows that did
// not pass, and goes through core's store redactor again. The job runs `gh` with the workflow's own token, so this file
// never handles a credential:
//   gh issue list --label rehearsal-red --state open --json number,title \
//     | node rehearsal/notify.ts --result <the rehearsal job's result> --run-url <url> --report report.md --body body.md
// It prints `open`, `comment <issue>`, `close <issue> ...` or `none`, and writes the body to --body.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { redact } from "../packages/core/redact/redact.ts";

// GitHub refuses an issue body or comment over 65,536 characters; the cut leaves room for the lines around the report.
const MAX_REPORT = 60_000;

export type Issue = { number: number; title: string };
export type Decision = { action: "open"; body: string } | { action: "comment"; issue: number; body: string } | { action: "close"; issues: number[]; body: string } | { action: "none" };

// The report's heading, its commit line, and each table's header and rows whose verdict is not `pass`, cut at a whole
// line. A row's cells are split on the pipes report.ts leaves unescaped.
export function redRows(report: string): string {
	const keep = report.split("\n").filter((l) => !l.startsWith("|") || l.startsWith("|---") || l.split(/(?<!\\)\|/)[2]?.trim() !== "pass");
	let out = "";
	for (const l of keep) {
		if (out.length + l.length + 1 > MAX_REPORT) return `${out}\n(cut here: the whole report is in the run's rehearsal-out artifact)\n`;
		out += `${l}\n`;
	}
	return out;
}

export function decide(o: { result: string; runUrl: string; report: string | null; open: readonly Issue[] }): Decision {
	const open = o.open.map((i) => i.number).sort((a, b) => a - b);
	// The rehearsal job did not run, so there is no night to report.
	if (o.result === "skipped") return { action: "none" };
	if (o.result === "success") return open.length ? { action: "close", issues: open, body: `The scheduled night passed: ${o.runUrl}` } : { action: "none" };
	const report = o.report === null ? "The night wrote no report.md. Read the run's Run the night step and its rehearsal-out artifact." : redRows(o.report);
	const body = redact(`The scheduled night ended ${o.result}: ${o.runUrl}\n\n${report}`, "store");
	return open.length ? { action: "comment", issue: open[0]!, body } : { action: "open", body };
}

// The issue list as `gh issue list --json number,title` prints it, or an error.
export function parseIssues(text: string): Issue[] {
	const v: unknown = JSON.parse(text);
	if (!Array.isArray(v) || !v.every((i) => Number.isInteger(i?.number) && typeof i?.title === "string")) throw new Error(`the issue list is not gh's JSON: ${text.slice(0, 200)}`);
	return v as Issue[];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values } = parseArgs({ options: { result: { type: "string" }, "run-url": { type: "string" }, report: { type: "string" }, body: { type: "string" } } });
	if (!values.result || !values["run-url"] || !values.report || !values.body) {
		console.error("usage: node rehearsal/notify.ts --result <result> --run-url <url> --report <report.md> --body <out> < issues.json");
		process.exit(2);
	}
	const d = decide({ result: values.result, runUrl: values["run-url"], report: existsSync(values.report) ? readFileSync(values.report, "utf8") : null, open: parseIssues(readFileSync(0, "utf8")) });
	writeFileSync(values.body, "body" in d ? d.body : "");
	console.log(d.action === "comment" ? `comment ${d.issue}` : d.action === "close" ? `close ${d.issues.join(" ")}` : d.action);
}
