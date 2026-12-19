// The red-night notice on recorded inputs: the rehearsal job's result and gh's list of open rehearsal-red issues give
// one decision, and the body is the report's red rows, redacted again, cut under GitHub's limit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { plant, scanText } from "./drills/canary.ts";
import { decide, redRows } from "./notify.ts";

const RUN = "https://github.com/o/r/actions/runs/9001";
const REPORT = [
	"# Nightly rehearsal: FAILED",
	"",
	"Commit `aaaa`, started at virtual 2026-12-26T07:30:00.000Z, 250.0 s of wall time.",
	"",
	"| Step | Verdict | Virtual time | Wall | Evidence |",
	"|---|---|---|---|---|",
	"| day 1: canaries planted | pass | 2026-12-27T07:30:00.000Z | 0.1 s | mail at the fake Graph |",
	"| day 3: cus-a signs up, recorded | fail | 2026-12-29T07:30:00.000Z | 0.2 s | no contact.recorded \\| naming cus-a |",
	"| venture day 1.58: pilot: the venture's app, tagged for it, and its live azure-containerapps connector, written as an applied app step would leave them | seeded | 2026-12-27T20:30:00.000Z | 0.1 s | seeded until owner question deploy-path/connector-rows |",
	"",
	"| Drill | Verdict | Evidence |",
	"|---|---|---|",
	"| stop | pass | hold hld_a |",
	"| canary | fail | the email canary is in logs/executor.log at line 4 |",
	"",
].join("\n");

test("a red night opens the rehearsal-red issue, or comments on the oldest open one; a green night closes every open one; a skipped job does nothing", () => {
	const at = (result: string, open: number[]) => decide({ result, runUrl: RUN, report: REPORT, open: open.map((number) => ({ number, title: "Nightly rehearsal is red" })) });
	assert.equal(at("failure", []).action, "open");
	assert.deepEqual(at("failure", [12, 7]), { action: "comment", issue: 7, body: (at("failure", []) as { body: string }).body });
	assert.equal(at("cancelled", []).action, "open", "a cancelled night is red too: the deploy gate refuses it");
	assert.equal(at("cancelled", [7]).action, "comment");
	assert.deepEqual(at("success", [12, 7]), { action: "close", issues: [7, 12], body: `The scheduled night passed: ${RUN}` });
	assert.deepEqual(at("success", []), { action: "none" });
	assert.deepEqual(at("skipped", [7]), { action: "none" });
});

test("the body names the result and the run, and keeps the report's heading and every row that did not pass", () => {
	const d = decide({ result: "failure", runUrl: RUN, report: REPORT, open: [] });
	assert.ok("body" in d);
	assert.deepEqual(d.body.split("\n"), [
		`The scheduled night ended failure: ${RUN}`,
		"",
		"# Nightly rehearsal: FAILED",
		"",
		"Commit `aaaa`, started at virtual 2026-12-26T07:30:00.000Z, 250.0 s of wall time.",
		"",
		"| Step | Verdict | Virtual time | Wall | Evidence |",
		"|---|---|---|---|---|",
		"| day 3: cus-a signs up, recorded | fail | 2026-12-29T07:30:00.000Z | 0.2 s | no contact.recorded \\| naming cus-a |",
		"| venture day 1.58: pilot: the venture's app, tagged for it, and its live azure-containerapps connector, written as an applied app step would leave them | seeded | 2026-12-27T20:30:00.000Z | 0.1 s | seeded until owner question deploy-path/connector-rows |",
		"",
		"| Drill | Verdict | Evidence |",
		"|---|---|---|",
		"| canary | fail | the email canary is in logs/executor.log at line 4 |",
		"",
		"",
	]);
	const none = decide({ result: "failure", runUrl: RUN, report: null, open: [] });
	assert.ok("body" in none && none.body.includes("The night wrote no report.md"));
});

test("the body goes through the store redactor again, so a canary in a report never reaches the issue", () => {
	const c = plant();
	const d = decide({ result: "failure", runUrl: RUN, report: `${REPORT}| leak | fail | ${c.token} ${c.card} ${c.email} ${c.phone} |\n`, open: [] });
	assert.ok("body" in d);
	assert.deepEqual(scanText(c, "body", d.body), []);
	assert.ok(d.body.includes(RUN), "the run's link survives the redactor");
});

test("a long report is cut at a whole line under GitHub's 65,536-character limit", () => {
	const row = (i: number) => `| step ${i} | fail | t | 0 s | ${"x".repeat(200)} |`;
	const long = ["# Nightly rehearsal: FAILED", "", "| Step | Verdict | Virtual time | Wall | Evidence |", "|---|---|---|---|---|", ...Array.from({ length: 1000 }, (_, i) => row(i))].join("\n");
	const cut = redRows(long);
	assert.ok(cut.length < 61_000, `${cut.length} characters`);
	assert.match(cut, /\| step \d+ \| fail \| t \| 0 s \| x+ \|\n\n\(cut here: the whole report is in the run's rehearsal-out artifact\)\n$/);
	const d = decide({ result: "failure", runUrl: RUN, report: long, open: [] });
	assert.ok("body" in d && d.body.length <= 65_536);
});

test("the command reads gh's issue list on its input, prints the decision and writes the body; a list that is not gh's JSON fails", () => {
	const notify = fileURLToPath(new URL("./notify.ts", import.meta.url));
	const dir = mkdtempSync(join(tmpdir(), "notify-"));
	writeFileSync(join(dir, "report.md"), REPORT);
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	const exec = (result: string, input: string) => spawnSync(process.execPath, [notify, "--result", result, "--run-url", RUN, "--report", join(dir, "report.md"), "--body", join(dir, "body.md")], { input, encoding: "utf8", env });
	const red = exec("failure", JSON.stringify([{ number: 7, title: "Nightly rehearsal is red" }]));
	assert.equal(red.status, 0, red.stderr);
	assert.equal(red.stdout, "comment 7\n");
	assert.match(readFileSync(join(dir, "body.md"), "utf8"), /^The scheduled night ended failure: https:\/\/github.com\/o\/r\/actions\/runs\/9001\n/);
	assert.equal(exec("failure", "[]").stdout, "open\n");
	assert.equal(exec("success", JSON.stringify([{ number: 7, title: "t" }, { number: 3, title: "t" }])).stdout, "close 3 7\n");
	assert.equal(exec("success", "[]").stdout, "none\n");
	assert.notEqual(exec("failure", '{"message":"Bad credentials"}').status, 0, "an API error is not an empty list");
	assert.notEqual(exec("failure", '[{"title":"Nightly rehearsal is red"}]').status, 0, "an issue with no number is not gh's list");
});
