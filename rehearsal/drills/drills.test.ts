// Each drill's judgment on recorded data: a night that did what the drill demands passes, and one that did not fails
// with the reason. The live halves run in the night (run.ts); the restore drill's live half also runs alone
// (restore.ts --port ...), since it needs a cluster with archived WAL.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileStore } from "../../packages/audit/store.ts";
import { redact } from "../../packages/core/redact/redact.ts";
import { QUESTIONS } from "../night.ts";
import { judge as canaryJudge, plant, scanText, scanTree } from "./canary.ts";
import type { Row } from "./drill.ts";
import { judge as restoreJudge, type RestoreRecord } from "./restore.ts";
import { judge as stopJudge, STOP_RUNBOOK } from "./stop.ts";
import { judge as tamperJudge } from "./tamper.ts";
import { judge as unexplainedJudge } from "./unexplained.ts";
import { judge as writeOnceJudge, writeOnce } from "./write-once.ts";

const row = (o: Partial<Row> & Pick<Row, "type">): Row => ({ id: `evt_${o.type}_${o.seq ?? 1}`, chain: "general", seq: 1, at: "2027-01-02T00:00:00Z", entity: "ent_a", payload: {}, ...o });

test("the stop drill passes with only stop-runbook calls after the stop, and fails on any other call or an unrecorded request", () => {
	assert.deepEqual([...STOP_RUNBOOK].sort(), ["ads.pause", "billing.pause", "mail.cancel_scheduled"]);
	const stopAt = "2027-01-02T00:00:00Z";
	const before = { id: "evt_a", at: "2027-01-01T23:00:00Z", kind: "mail.send", connector: "m365-mail", operation: "send" };
	const pause = { id: "evt_b", at: "2027-01-02T00:00:05Z", kind: "billing.pause", connector: "processor", operation: "subscriptions.update" };
	const req = (line: number, at: string) => ({ line, at, host: "api.stripe.com", method: "POST", path: "/v1/subscriptions/sub_a" });
	const ok = stopJudge({ stopAt, called: [before, pause], requests: [req(1, "2027-01-01T23:00:00Z"), req(2, "2027-01-02T00:00:05Z")] });
	assert.equal(ok.verdict, "pass", ok.failures.join("; "));
	const charge = { ...pause, id: "evt_c", kind: "checkout.create" };
	assert.match(stopJudge({ stopAt, called: [pause, charge], requests: [req(2, "2027-01-02T00:00:05Z")] }).failures.join(), /evt_c called processor .* checkout\.create after the stop/);
	assert.match(stopJudge({ stopAt, called: [pause], requests: [req(2, "2027-01-02T00:00:05Z"), req(3, "2027-01-02T00:01:00Z")] }).failures.join(), /1 request\(s\) after the stop .* lines 2, 3/);
});

test("the restore drill passes only when every anchored lost row is back as it was, and writes reopened", () => {
	const lost = [row({ type: "task.created", seq: 10, hash: "a" }), row({ type: "task.created", seq: 11, hash: "b" }), row({ type: "audit.segment_written", seq: 12, hash: "c" })];
	const good: RestoreRecord = { target: "2027-01-02T00:00:00Z", anchored: { general: 11 }, lost, after: lost.slice(0, 2), job: [{ type: "audit.restored" }], frozen: false };
	assert.equal(restoreJudge(good).verdict, "pass", restoreJudge(good).failures.join("; "));
	assert.match(restoreJudge({ ...good, after: lost.slice(0, 1) }).failures.join(), /general:11 .* was not rebuilt/);
	assert.match(restoreJudge({ ...good, after: [lost[0]!, { ...lost[1]!, hash: "x" }] }).failures.join(), /general:11 was rebuilt with other fields/);
	assert.match(restoreJudge({ ...good, after: lost }).failures.join(), /general:12 was never anchored and came back/);
	assert.match(restoreJudge({ ...good, frozen: true }).failures.join(), /still frozen/);
	assert.match(restoreJudge({ ...good, job: [{ type: "audit.restore_unverified" }] }).failures.join(), /did not restore/);
	assert.match(restoreJudge({ ...good, lost: [], after: [] }).failures.join(), /proved nothing/);
});

test("the tamper drill needs the break at the tampered seq and the entity's audit hold after it", () => {
	const broken = row({ type: "audit.chain_broken", seq: 40, at: "2027-01-03T01:00:00Z", payload: { chain: "general", seq: 12, reason: "hash_mismatch" } });
	const hold = row({ type: "hold.placed", seq: 41, at: "2027-01-03T01:00:30Z", payload: { hold: "hld_a", class: "audit" } });
	const r = { entity: "ent_a", chain: "general", seq: 12, at: "2027-01-03T00:59:00Z" };
	assert.equal(tamperJudge({ ...r, events: [broken, hold] }).verdict, "pass");
	assert.deepEqual(tamperJudge({ ...r, events: [broken, hold] }).evidence.slice(1), [broken.id, hold.id]);
	assert.match(tamperJudge({ ...r, events: [hold] }).failures.join(), /no audit\.chain_broken at general:12/);
	assert.match(tamperJudge({ ...r, seq: 13, events: [broken, hold] }).failures.join(), /general:13/);
	assert.match(tamperJudge({ ...r, events: [broken, { ...hold, payload: { class: "treasury" } }] }).failures.join(), /no audit hold/);
	assert.match(tamperJudge({ ...r, events: [broken, { ...hold, entity: "ent_b" }] }).failures.join(), /no audit hold on ent_a/);
});

test("the effect.unexplained drill needs the dashboard charge recorded within one virtual day", () => {
	const made = { charge: "ch_a", madeAt: "2027-01-04T10:00:00Z" };
	const found = (at: string, ref = "ch_a") => row({ type: "effect.unexplained", at, payload: { ref, provider: "stripe" } });
	assert.equal(unexplainedJudge({ ...made, events: [found("2027-01-05T09:00:00Z")] }).verdict, "pass");
	assert.match(unexplainedJudge({ ...made, events: [found("2027-01-05T10:00:01Z")] }).failures.join(), /more than a day/);
	assert.match(unexplainedJudge({ ...made, events: [found("2027-01-04T11:00:00Z", "ch_b")] }).failures.join(), /never recorded/);
});

test("the write-once drill passes on the rehearsal's store and fails on a store that lets either write through", async () => {
	const now = { t: Date.parse("2027-01-05T00:00:00Z") };
	const store = fileStore(mkdtempSync(join(tmpdir(), "worm-")), { accounting: 2557, general: 365, "insights-activity-logs": 365, runs: 30 }, () => new Date(now.t));
	const rec = await writeOnce(store, "night-a");
	assert.deepEqual(rec, { blob: "drills/write-once/night-a.json", overwrite: "exists", remove: "retained" });
	assert.equal(writeOnceJudge(rec).verdict, "pass");
	assert.match(writeOnceJudge({ ...rec, overwrite: null }).failures.join(), /overwrite .* was allowed/);
	assert.match(writeOnceJudge({ ...rec, remove: null }).failures.join(), /early delete .* was allowed/);
});

test("the canary scan finds each planted canary wherever it lands, and nothing in redacted text", () => {
	const c = plant();
	const dir = mkdtempSync(join(tmpdir(), "canary-"));
	mkdirSync(join(dir, "logs"));
	writeFileSync(join(dir, "logs", "executor.log"), `ok\nsent to ${c.email}\n`);
	writeFileSync(join(dir, "requests.jsonl"), `{"body":"card ${c.card.match(/.{4}/g)!.join(" ")}"}\n{"auth":"${c.token}"}\n`);
	writeFileSync(join(dir, "dump.sql"), `phone ${c.phone}\n`);
	const hits = scanTree(c, dir);
	assert.deepEqual(hits.map((h) => `${h.canary} ${h.source}:${h.line}`).sort(), ["card requests.jsonl:1", "email logs/executor.log:2", "phone dump.sql:1", "token requests.jsonl:2"]);
	assert.equal(canaryJudge(["dir"], hits).verdict, "fail");
	const text = `token ${c.token} card ${c.card} mail ${c.email} phone ${c.phone}`;
	assert.equal(scanText(c, "raw", text).length, 4);
	assert.deepEqual(scanText(c, "redacted", redact(text, "store")), [], "the store profile of core's redactor removes every canary");
	assert.equal(canaryJudge(["dir"], []).verdict, "pass");
});

test("a canary in a dump's row names its table, and a sender's address in mail_message names its owner question, still failing", () => {
	const c = plant();
	const dump = ["COPY public.mail_message (connector, from_address, body) FROM stdin;", `con_a\t${c.email}\t[redacted:card]`, "\\.", "", "COPY public.task_report (body) FROM stdin;", `card ${c.card}`, "\\.", `-- ${c.phone}`].join("\n");
	const hits = scanText(c, "dump.sql", dump);
	assert.deepEqual(hits.map((h) => `${h.canary} ${h.line} ${h.table ?? "-"}`).sort(), ["card 6 task_report", "email 2 mail_message", "phone 8 -"]);
	const r = canaryJudge(["dump"], hits);
	assert.equal(r.verdict, "fail");
	assert.deepEqual(r.failures.slice(0, 3).sort(), ["the card canary is in dump.sql at line 6 (task_report)", "the email canary is in dump.sql at line 2 (mail_message)", "the phone canary is in dump.sql at line 8"]);
	assert.deepEqual(r.failures.slice(3), [`owner question: ${QUESTIONS["mail-sender"]}`]);
	assert.ok(!canaryJudge(["dump"], hits.filter((h) => h.canary !== "email")).failures.some((f) => f.startsWith("owner question")), "only a sender's address in mail_message asks it");
});
