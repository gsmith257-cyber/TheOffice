import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkLifecycle } from "../lifecycle/lifecycle.ts";
import { type Actor, checkSeverity, dueAt, holdsCheckout, may, mayFile, needsP0, p0Work, type TicketView, ticketLifecycle } from "./tickets.ts";

const root = new URL("../../../", import.meta.url);
const spec = readFileSync(new URL("docs/spec/16-objectives-and-delivery.md", root), "utf8");
const policy = JSON.parse(readFileSync(new URL("spec/policy/operating.launch.json", root), "utf8")).tickets;

test("the ticket lifecycle is the ticket table of docs/spec/16, and it checks", () => {
	const section = spec.split("## QA and tickets")[1]?.split("\n## ")[0] ?? "";
	const table = [...section.matchAll(/^\| ((?:none|`\w+`)(?:, `\w+`)*) \| [^|]+ \| `(\w+)`/gm)].flatMap((m) => [...m[1]!.matchAll(/\w+/g)].map((f) => `${f[0]} -> ${m[2]}`));
	assert.deepEqual(ticketLifecycle.rows.map((r) => `${r.from} -> ${r.to}`), table);
	assert.deepEqual(checkLifecycle(ticketLifecycle), []);
});

test("due times are the policy's, from filing, and an S4 waits for the next planned release", () => {
	const filed = "2026-12-07T10:00:00.000Z";
	assert.deepEqual(policy, { s1_due_hours: 4, s2_due_days: 2, s3_due_days: 14 });
	assert.deepEqual((["S1", "S2", "S3", "S4"] as const).map((s) => dueAt(s, filed, policy)), ["2026-12-07T14:00:00.000Z", "2026-12-09T10:00:00.000Z", "2026-12-21T10:00:00.000Z", null]);
});

test("an S1, and only an S1, names what it breaks; one that breaks checkout or customer data holds checkout until its fix ships", () => {
	assert.equal(checkSeverity("S1", ["checkout"]), null);
	assert.equal(checkSeverity("S1", [])?.reason, "bad_breaks");
	assert.equal(checkSeverity("S2", ["security"])?.reason, "bad_breaks");
	assert.equal(checkSeverity("S5", [])?.reason, "bad_severity");
	assert.equal(checkSeverity("S1", ["checkout", "checkout"])?.reason, "bad_breaks");
	const held = (state: string, breaks: string[], severity = "S1") => holdsCheckout({ severity, state, breaks } as never);
	assert.deepEqual(["new", "triaged", "in_progress", "in_review", "verifying", "closed", "wont_fix"].map((s) => held(s, ["customer_data"])), [true, true, true, true, false, false, false]);
	assert.deepEqual([held("new", ["security"]), held("new", ["checkout", "security"]), held("new", [], "S2")], [false, true, false]);
	assert.deepEqual(["new", "in_review", "verifying"].map((state) => needsP0({ severity: "S1", state } as never)), [true, true, false]);
});

test("an S1's P0 task is P0 work while the ticket is an open S1, until QA closes it", () => {
	const work = (state: string, severity = "S1") => p0Work({ severity, state } as never);
	assert.deepEqual(["new", "triaged", "in_progress", "in_review", "verifying", "closed", "duplicate", "wont_fix"].map((s) => work(s)), [true, true, true, true, true, false, false, false]);
	assert.deepEqual(["S2", "S3", "S4"].map((s) => work("triaged", s)), [false, false, false]);
});

const biz = "biz_a";
const qa: Actor = { role: "role_qa", title: "qa", business: biz };
const dev: Actor = { role: "role_dev", title: "worker", business: biz };
const gm: Actor = { role: "role_gm", title: "gm", business: biz };
const view = (x: Partial<TicketView>): TicketView => ({ business: biz, state: "verifying", owner_role: "role_dev", claimed_by: "role_dev", fixers: ["role_dev"], released_in: "rel_9", ...x });
const why = (...a: Parameters<typeof may>) => may(...a)?.reason ?? null;

test("SOD-11 and G-54: QA verifies a fix on the released code, and the developer who wrote it never does", () => {
	const passed = { passed: true, on: "rel_9" };
	assert.equal(why("verify", view({}), qa, passed), null);
	assert.equal(why("verify", view({}), dev, passed), "self_verification");
	// A QA role that claimed the ticket wrote the fix too.
	assert.equal(why("verify", view({ fixers: ["role_dev", "role_qa"] }), qa, passed), "self_verification");
	assert.equal(why("verify", view({}), gm, passed), "not_qa");
	assert.equal(why("verify", view({}), { ...qa!, business: "biz_b" }, passed), "not_qa");
	assert.equal(why("verify", view({}), qa, { passed: false, on: "rel_9" }), "check_not_passed");
	assert.equal(why("verify", view({}), qa, { passed: true, on: "rel_8" }), "check_not_passed");
	assert.equal(why("verify", view({ state: "in_review" }), qa, passed), "wrong_state");
});

test("each move is its actor's: QA or the GM triages, the owner claims, the claimant opens review, control ships, the GM declines", () => {
	assert.equal(mayFile(null, biz, "synthetic_check"), null);
	assert.equal(mayFile(qa, biz, "synthetic_check")?.reason, "not_a_check", "only the hourly checks file a check's ticket");
	assert.equal(mayFile(gm, biz, "synthetic_check")?.reason, "not_a_check");
	assert.equal(mayFile(null, biz, "image_build"), null);
	for (const by of [qa, gm]) assert.equal(mayFile(by, biz, "image_build")?.reason, "not_a_check", "only control files a failed build's ticket");
	assert.equal(mayFile(qa, biz, "release_check"), null);
	assert.equal(mayFile(dev, biz, "support_case"), null);
	assert.equal(mayFile(dev, biz, "release_check")?.reason, "not_qa_or_gm");
	assert.equal(mayFile(qa, "biz_b", "release_check")?.reason, "not_qa_or_gm");
	assert.equal(why("triage", view({ state: "new" }), qa), null);
	assert.equal(why("triage", view({ state: "new" }), dev), "not_qa_or_gm");
	assert.equal(why("claim", view({ state: "triaged", claimed_by: null }), dev), null);
	assert.equal(why("claim", view({ state: "triaged", claimed_by: null }), qa), "not_owner");
	assert.equal(why("open_review", view({ state: "in_progress" }), dev), null);
	assert.equal(why("open_review", view({ state: "in_progress" }), qa), "not_claimant");
	assert.equal(why("ship", view({ state: "in_review" }), null), null);
	// L140: QA, or control after a refused merge, sends a fix back, and no developer of it does.
	assert.equal(why("request_changes", view({ state: "in_review" }), qa), null);
	assert.equal(why("request_changes", view({ state: "in_review" }), null), null);
	assert.equal(why("request_changes", view({ state: "in_review" }), dev), "self_review");
	assert.equal(why("request_changes", view({ state: "in_review", fixers: ["role_dev", "role_qa"] }), qa), "self_review");
	assert.equal(why("request_changes", view({ state: "in_review" }), gm), "not_qa");
	assert.equal(why("request_changes", view({ state: "in_review" }), { ...qa!, business: "biz_b" }), "not_qa");
	assert.equal(why("request_changes", view({ state: "verifying" }), qa), "wrong_state");
	assert.equal(why("ship", view({ state: "in_review" }), dev), "not_control");
	assert.equal(why("wont_fix", view({ state: "triaged" }), gm), null);
	assert.equal(why("wont_fix", view({ state: "triaged" }), qa), "not_gm");
	assert.equal(why("reopen", view({ state: "closed" }), null), null);
	assert.equal(why("claim", view({ state: "closed" }), dev), "wrong_state");
});
