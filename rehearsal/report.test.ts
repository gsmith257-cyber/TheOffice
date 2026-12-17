// The night's report: one failed step or drill fails the night, the files hold every step and drill, and nothing the
// redactor would remove survives into either file.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { plant } from "./drills/canary.ts";
import { judged } from "./drills/drill.ts";
import { type Night, verdictOf, writeReport } from "./report.ts";

const night = (): Night => ({
	commit: "c".repeat(40),
	started_at: "2027-01-01T00:00:00.000Z",
	wall_ms: 1_500_000,
	steps: [{ name: "Charge", verdict: "pass", virtual_at: "2027-01-05T10:00:00.000Z", wall_ms: 1200, evidence: ["general:118 evt_a", "receipt rcp_a"], failures: [] }],
	drills: [judged("stop", [], ["stop 2027-01-10T00:00:00Z"]), judged("write_once", [], ["drills/write-once/a.json"])],
});

test("a night passes only with steps, all passing, and every drill passing", () => {
	assert.equal(verdictOf(night()), "pass");
	assert.equal(verdictOf({ ...night(), steps: [] }), "fail", "a night that ran nothing proves nothing");
	assert.equal(verdictOf({ ...night(), drills: [...night().drills, judged("tamper", ["no audit hold on ent_a"], [])] }), "fail");
	const n = night();
	n.steps[0]!.verdict = "fail";
	assert.equal(verdictOf(n), "fail");
});

test("the report files hold each step and drill with its evidence, redacted", () => {
	const c = plant();
	const n = night();
	n.steps[0]!.evidence.push(`customer ${c.email} paid with ${c.card} using ${c.token}`);
	const dir = mkdtempSync(join(tmpdir(), "report-"));
	const r = writeReport(dir, n);
	assert.equal(r.verdict, "pass");
	const json = readFileSync(join(dir, "report.json"), "utf8");
	const md = readFileSync(join(dir, "report.md"), "utf8");
	for (const text of [json, md]) {
		for (const secret of [c.email, c.card, c.token]) assert.ok(!text.includes(secret), `${secret} leaked`);
		assert.match(text, /redacted:email/);
	}
	assert.deepEqual(JSON.parse(json).steps[0].evidence.slice(0, 2), ["general:118 evt_a", "receipt rcp_a"]);
	assert.match(md, /^# Nightly rehearsal: passed/);
	assert.match(md, /\| Charge \| pass \| 2027-01-05T10:00:00.000Z \| 1.2 s \| general:118 evt_a; receipt rcp_a/);
	assert.match(md, /\| stop \| pass \|/);
	assert.match(md, /1500.0 s of wall time/);
});
