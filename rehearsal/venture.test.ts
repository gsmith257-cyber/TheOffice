// The venture lifecycle's judgments on recorded data: a step's evidence is the event log and never a main's log, the
// close passes only on the move, and the office's map and table must show the same tasks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { nightEvaluations } from "./agents/evaluations.ts";
import { SCRIPTS, scripted } from "./agents/scripts.ts";
import { loadTaskTypes } from "../packages/control/tasks/load.ts";
import { bindingFor, parseRegistry } from "../packages/runner/registry.ts";
import { evaluationKey } from "../packages/runner/run.ts";
import { NIGHT_REGISTRY, nightStart, ROOT, TZ } from "./run.ts";
import { BUSINESS_EVENTS_SQL, businessEvents, claimReviewBy, closeOutcome, LAUNCH_TESTS, LOGGED_SQL, launchRefused, OWNER_RECORDS, officeDisagrees, onLog, PILOT_PITCH, type VentureWorld, ventureSteps } from "./venture.ts";
import { stackFindings, stackRefusals } from "../packages/control/infra/stack.ts";
import { HOSTING, LAUNCH_PLAN_ACT, launchPlan, PILOT_DOMAIN, PILOT_MAILBOX, PILOT_SENDER } from "./agents/launch.ts";
import { check, type ProvisioningStep, totals } from "../packages/core/provisioning/plan.ts";
import { accountReaders } from "../packages/core/connector/account.ts";
import { type Schema, validate } from "../packages/core/tasks/schema.ts";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { nothingSeen, read } from "../packages/runner/stream.ts";
import { type Account, offPeakFrom } from "../packages/runner/usage.ts";
import { weekReport } from "./agents/scripts.ts";
import { CONTACT_CHANGE, SCRIPT } from "./customers.ts";
import { DAY, HOUR } from "./night.ts";
import { Refused, type Sit, seatOf, WAITING_SQL } from "./seat.ts";
import { addDays, cycleNamed, plan, zoned } from "../packages/control/loop/cycles.ts";
import { type Day, deadlineOf } from "../packages/control/brain/claim.ts";
import { CHECKS } from "../packages/core/tasks/accept.ts";

// Day 9.5 cites the day 2.5 claim's expire, the brain.reverify that ran it, and day 9's brain.bundle, day 4 the Research
// lead's Monday review, and day 17 the month's close. The cycles run on their own schedule, so these steps hold only
// when the night starts on a weekday that puts each weekly cycle before its step, and in a week that puts the month's
// first business day, close.monthly's run, on day 2 to 8, before the day-10 restore drill stops the mains.
test("night start: a night run at any time on any day from 2026-12-20 to 2027-12-31 starts at 00:30 on a Saturday, so close.monthly runs on day 2 to 8, a brain.reverify expires the day 2.5 claim by day 9.5, day 9 runs a brain.bundle, and the research review runs by day 4", () => {
	const reverify = cycleNamed("brain.reverify")!;
	const bundle = cycleNamed("brain.bundle")!;
	const research = cycleNamed("research.weekly_review")!;
	const close = cycleNamed("close.monthly")!;
	const local = new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: TZ });
	const fails: string[] = [];
	for (let day = "2026-12-20"; day <= "2027-12-31"; day = addDays(day, 1))
		for (const hm of ["00:10", "23:50"]) {
			const run = zoned(day, hm, TZ);
			const start = nightStart(run);
			const at = `a night run ${day} ${hm}`;
			if (local.format(start) !== "Sat 00:30" || start - run < 0.5 * HOUR || start - run > 36 * DAY) fails.push(`${at} starts ${local.format(start)}, ${((start - run) / DAY).toFixed(2)} days later`);
			const closes = plan(close, TZ, start, start + 21 * DAY);
			const first = closes.length ? Math.round((closes[0]!.planned - start) / DAY) : null;
			if (first === null || first < 2 || first > 8) fails.push(`${at}: close.monthly runs on day ${first ?? "none of the night"}, not day 2 to 8`);
			const due = Date.parse(deadlineOf(claimReviewBy(new Date(start + 2.5 * DAY).toISOString()) as Day));
			assert.ok(due > start + 2.5 * DAY, "the claim is current when it is proposed");
			if (!plan(reverify, TZ, due, start + 9.5 * DAY).length) fails.push(`${at}: no brain.reverify from the claim's due time to day 9.5`);
			if (plan(bundle, TZ, start + 9 * DAY, start + 9.5 * DAY).length !== 1) fails.push(`${at}: no one brain.bundle on day 9`);
			if (!plan(research, TZ, start, start + 4 * DAY).length) fails.push(`${at}: no research review before day 4`);
		}
	assert.deepEqual(fails, []);
});

// The driver's own process keeps the machine's time, and the night can start 36 days after it: a launch pass stamped with
// the machine's date was past its 30-day review as the night began.
test("the night never dates a record by the machine's clock", () => {
	const dir = join(ROOT, "rehearsal");
	const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !/(?:\.test|plants)\.ts$|node_modules/.test(f));
	assert.ok(files.includes("run.ts") && files.includes(join("drills", "drill.ts")), "it reads the driver and its drills");
	assert.deepEqual(files.filter((f) => /new Date\(\s*(?:Date\.now\(\)\s*)?\)/.test(readFileSync(join(dir, f), "utf8"))), []);
});

test("agents: each scripted task type, and only those, gets a passing replay and shadow, and no canary, under the key the runner computes for control's request on the night's binding (G-36)", () => {
	const roles = join(ROOT, "roles");
	const b = (tier: string, tool: string, model = `fake-${tier}-${tool}`) => ({ tier, tool, model, agent_model: `fake-${tier}`, effort: "high", prices: { input_per_mtok_cents: 0, output_per_mtok_cents: 0, checked_on: "2026-12-07" }, context_tokens: 200_000, data_classes: ["public"] });
	const registry = { api_key_route: { enabled: false }, bindings: ["small", "fast", "strong", "frontier"].flatMap((t) => [b(t, "claude-code"), b(t, "codex")]) };
	const records = nightEvaluations(roles, registry, "claude-code");
	const t = loadTaskTypes(undefined, roles).types.get("gm.daily_review")!;
	const runner = evaluationKey(roles, { skill: t.skill, task_type: t.name, task_type_sha256: t.sha256, tier: t.tier, tools: [...t.tools].reverse(), sandbox: t.sandbox }, bindingFor(parseRegistry(registry), t.tier, "claude-code")!);
	assert.deepEqual(records.filter((r) => r.subject === "gm.daily_review").map((r) => [r.evaluation.key, r.evaluation.stage, r.evaluation.passed]), [[runner, "replay", true], [runner, "shadow", true]]);
	assert.deepEqual([...new Set(records.map((r) => r.subject))].sort(), Object.keys(SCRIPTS).sort(), "no unscripted task type is recorded");
	const other = nightEvaluations(roles, { ...registry, bindings: registry.bindings.map((x) => ({ ...x, model: `${x.model}-b` })) }, "claude-code");
	assert.notEqual(other[0]!.evaluation.key, records[0]!.evaluation.key, "another binding is another key, with no record");
});

test("agents: the night's binding carries every data class a scripted task type reads, so the runner's G-37 check refuses none of them", () => {
	const types = loadTaskTypes(undefined, join(ROOT, "roles")).types;
	const registry = parseRegistry(NIGHT_REGISTRY);
	const beyond = Object.keys(SCRIPTS).flatMap((name) => {
		const t = types.get(name)!;
		const allowed = bindingFor(registry, t.tier, "claude-code")!.data_classes;
		return t.touches.data_classes.filter((c) => !allowed.includes(c)).map((c) => `${name} reads ${c}`);
	});
	assert.deepEqual(beyond, []);
	assert.ok(registry.bindings.every((b) => !b.data_classes.some((c) => ["secrets", "owner_private", "agent_transcript"].includes(c))), "no binding takes a class that never reaches a model");
});

test("agents: the Research lead's session gets its script after the briefing, ranking the ideas the briefing names", () => {
	const idea = "idea_01MA3DWTX362WV2GGKEGGTGGA6";
	const prompt = `playbook\n\n## Task tsk_a\n\n{"week":"2027-01-18"}\n\nthe pipeline: ${idea}, ${idea}`;
	const monday = Date.parse("2027-01-18T16:00:00Z");
	const r = scripted({ task: "tsk_a", task_type: "research.weekly_review", prompt }, monday);
	const at = r.prompt.indexOf("FAKE:");
	assert.equal(r.prompt.slice(0, at), `${prompt}\n\n`, "the briefing is kept as control built it");
	assert.deepEqual(JSON.parse(r.prompt.slice(at + 5)), [
		{ rate_limit: { status: "allowed", rateLimitType: "seven_day", utilization: 0.1, resetsAt: Date.parse("2027-01-19T00:00:00Z") / 1000 } },
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "research.ranking", body: { week: "2027-01-18", ranking: [idea], registrations: [], archived: [] } } },
	]);
	const other = { task: "tsk_b", task_type: "ceo.review_manager", prompt };
	assert.equal(scripted(other, monday), other, "a task type with no script runs as control asked");
});

// The GM's mail.inbound session run through the runner's fake CLI against a stand-in for control's tools: query answers
// the task's business, read_message the message with SUBJECT and the customer's one sale, and request_action a request id.
const MAIL_SERVER = `
let k = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
	const m = JSON.parse(l);
	const out = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
	if (m.method === "initialize") return out({});
	if (m.method === "tools/list") return out({ tools: ["query", "read_message", "request_action", "submit", "decide", "report"].map((name) => ({ name })) });
	const r = m.params.name === "request_action" ? { request: "req_" + "0".repeat(25) + ++k } : { query: { task: { id: "task_a", business: "biz_a" } }, read_message: { message: { lead: "AAMk-a", label: "untrusted", subject: process.env.SUBJECT, body: process.env.BODY }, customer: "cust_a", charges: [{ charge: "ch_a", amount_cents: 2900 }] }, submit: { plan: "prv_" + "0".repeat(26), revision: "pilot-web--0123456789ab" }, decide: { preview_check: "17", tickets: [] }, report: { report: 1 } }[m.params.name];
	out({ content: [{ type: "text", text: JSON.stringify({ ok: true, result: r }) }], isError: false });
});`;
// The GM's launch tests: control's launch_tests view with the checkout test's sale and no other candidate, and the areas
// control answers on file once the record is in.
const LAUNCH_SERVER = `
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
	const m = JSON.parse(l);
	const out = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
	if (m.method === "initialize") return out({});
	if (m.method === "tools/list") return out({ tools: ["query", "submit", "report"].map((name) => ({ name })) });
	const r = { query: { tested: [], sale: "evt_a", candidates: { checkout: [], refund: [], fulfillment: [], support: [] } }, submit: { tested: [{ area: "checkout", evidence: "evt_a" }] }, report: { report: 1 } }[m.params.name];
	out({ content: [{ type: "text", text: JSON.stringify({ ok: true, result: r }) }], isError: false });
});`;
// The same view once the refund and support areas have candidates, newest first, and the three areas control answers
// on file once the record is in, in its order.
const LAUNCH_SERVER_AREAS = LAUNCH_SERVER.replace('refund: [], fulfillment: [], support: []', 'refund: ["evt_r2", "evt_r1"], fulfillment: [], support: ["evt_s"]').replace(
	'tested: [{ area: "checkout", evidence: "evt_a" }]',
	'tested: [{ area: "checkout", evidence: "evt_a" }, { area: "refund", evidence: "evt_r2" }, { area: "support", evidence: "evt_s" }]',
);
// A ticket's session: control's ticket view of an S1 in a venture with one developer.
const TICKET_SERVER = LAUNCH_SERVER.replace(/query: \{.*?\} \}, submit: \{.*?\] \}/, () => 'query: { ticket: { id: "tkt_a", severity: "S1", breaks: ["checkout"], state: "new" }, owners: [{ role: "role_dev", as: "developer", open_tickets: 0 }, { role: "role_gm", as: "gm", open_tickets: 1 }] }, submit: { state: "moved" }');
function mailSession(subject: string, task_type = "mail.inbound", input: unknown = {}, server = MAIL_SERVER, body = ""): { name: string; input: Record<string, unknown> }[] {
	const dir = mkdtempSync(join(tmpdir(), "mail-inbound-"));
	try {
		const config = join(dir, "mcp.json");
		writeFileSync(config, JSON.stringify({ mcpServers: { office: { command: process.execPath, args: ["-e", server], env: { SUBJECT: subject, BODY: body } } } }));
		const r = scripted({ task: "task_a", task_type, prompt: `playbook\n\n## Task task_a\n\n${JSON.stringify(input)}` }, Date.parse("2027-01-01T08:30:00Z"));
		const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "CLAUDE_CONFIG_DIR" && k !== "NODE_TEST_CONTEXT"));
		const out = spawnSync(process.execPath, [join(ROOT, "packages/runner/fake-cli.ts"), "-p", r.prompt, "--mcp-config", config], { encoding: "utf8", env, cwd: dir, timeout: 30_000 });
		assert.equal(out.status, 0, out.stderr);
		const events = out.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; message?: { content: { type: string; name: string; input: Record<string, unknown> }[] } });
		return events.filter((e) => e.type === "assistant").flatMap((e) => e.message!.content.filter((b) => b.type === "tool_use").map((b) => ({ name: b.name.replace("mcp__office__", ""), input: b.input })));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("the GM's mail.inbound session replies to the lead read_message names, refunds the listed charge only when the message asks, and reports each request id in the task type's output", () => {
	const output = loadTaskTypes(undefined, join(ROOT, "roles")).types.get("mail.inbound")!.output;
	const requestId = /^req_[0-9A-HJKMNP-TV-Z]{26}$/;
	const expires_at = "2027-01-08T08:30:00.000Z";
	const refund = mailSession("Refund, please");
	assert.deepEqual(refund.map((c) => c.name), ["query", "read_message", "request_action", "request_action", "report"]);
	assert.deepEqual((refund[2]!.input as { draft: unknown }).draft, { kind: "mail.send", business: "biz_a", to: { lead: "AAMk-a" }, data: ["business_internal"], expires_at }, "the reply goes on the message's own thread");
	assert.deepEqual(refund[3]!.input, { draft: { kind: "refund", business: "biz_a", charge: "ch_a", amount_cents: 2900, expires_at } }, "the refund names the original charge read_message lists");
	const report = refund[4]!.input as { kind: string; body: { lead: string; requests: string[]; summary: string } };
	assert.equal(report.kind, output.kind);
	assert.deepEqual([report.body.lead, report.body.requests], ["AAMk-a", ["req_00000000000000000000000001", "req_00000000000000000000000002"]]);
	assert.ok(report.body.requests.every((r) => requestId.test(r)), "each request id matches the output schema");
	const question = mailSession("Where is my download?");
	assert.deepEqual(question.map((c) => c.name), ["query", "read_message", "request_action", "report"], "a question is answered with no refund");
	assert.deepEqual((question[3]!.input as { body: { requests: string[] } }).body.requests, ["req_00000000000000000000000001"]);
});

test("the GM's launch tests session records the checkout test's sale its launch_tests view names, and reports the areas control answers in the task type's output", () => {
	const output = loadTaskTypes(undefined, join(ROOT, "roles")).types.get("gm.launch_tests")!.output;
	const calls = mailSession("", "gm.launch_tests", { business: "biz_a", evidence: "evt_a" }, LAUNCH_SERVER);
	assert.deepEqual(calls.map((c) => c.name), ["query", "submit", "report"]);
	assert.deepEqual(calls[0]!.input, { view: "launch_tests" });
	assert.deepEqual(calls[1]!.input, { record: { kind: "launch.tests", checkout: "evt_a" } }, "the record names the sale the view pairs the other areas with");
	const report = calls[2]!.input as { kind: string; body: { tested: string[]; summary: string } };
	assert.equal(report.kind, output.kind);
	assert.deepEqual(report.body.tested, ["checkout"], "the report names the area control answered, by name, as the output's schema takes it");
	const areas = (output.schema as unknown as { properties: { tested: { items: { enum: string[] } } } }).properties.tested.items.enum;
	assert.ok(report.body.tested.every((a) => areas.includes(a)), "each reported area is one the schema allows");
	assert.ok(report.body.summary.length > 0 && report.body.summary.length <= 2000);
});

test("the GM's launch plan session and each release session act once, then report their type's output kind with a body its schema accepts, naming what control answered the act", () => {
	const types = loadTaskTypes(undefined, join(ROOT, "roles")).types;
	const [commit, revision, request] = ["0123456789abcdef0123456789abcdef01234567", "pilot-web--0123456789ab", `req_${"0".repeat(26)}`];
	const sessions: [string, Record<string, unknown>, string, Record<string, unknown>][] = [
		["gm.launch_plan", { business: "biz_a" }, "submit", { plan: `prv_${"0".repeat(26)}` }],
		["qa.release_check", { business: "biz_a", commit, revision }, "decide", { revision, decision: "pass", preview_check: "17", tickets: [] }],
		["developer.release", { business: "biz_a", commit }, "submit", { commit, step: "previewed", ref: revision }],
		["developer.release", { business: "biz_a", commit, preview_check: "17" }, "request_action", { commit, step: "requested", ref: `req_${"0".repeat(25)}1` }],
		["gm.release_approval", { request }, "decide", { request, outcome: "approved" }],
	];
	for (const [type, input, act, named] of sessions) {
		const output = types.get(type)!.output;
		const calls = mailSession("", type, input);
		assert.deepEqual(calls.map((c) => c.name), [act, "report"], type);
		if (type === "qa.release_check") assert.deepEqual(calls[0]!.input, { request: revision, decision: { outcome: "pass", commit, findings: [] } }, "the check decides on the preview revision, as decide's schema takes it");
		const report = calls[1]!.input as { kind: string; body: Record<string, unknown> };
		assert.equal(report.kind, output.kind, type);
		assert.deepEqual(validate(output.schema as Schema, report.body), [], `${type}'s report body`);
		assert.deepEqual(Object.fromEntries(Object.keys(named).map((k) => [k, report.body[k]])), named, `${type}'s report names what control answered`);
	}
});

test("the GM's mail.inbound session hands a contact change to Compliance with the order the customer names and requests nothing, and Compliance's session requests the change naming its input's customer and the lead", () => {
	const inbound = loadTaskTypes(undefined, join(ROOT, "roles")).types.get("mail.inbound")!.output;
	// The order is the one control minted at the customer's checkout, so the session reads it from the message.
	const order = "ord_01MA7HYPNTRX470YRWRNKTEHY5";
	const handed = mailSession(CONTACT_CHANGE.subject, "mail.inbound", {}, MAIL_SERVER, `Hello. Please move the receipts for my order ${order} to this address.`);
	assert.deepEqual(handed.map((c) => c.name), ["query", "read_message", "report"], "a contact change gets no reply and no refund");
	const report = handed[2]!.input as { kind: string; body: Record<string, unknown> };
	assert.equal(report.kind, inbound.kind);
	assert.deepEqual(report.body, { lead: "AAMk-a", requests: [], summary: report.body.summary, contact_change: { order } }, "the hand-off names the order the message names");
	const change = loadTaskTypes(undefined, join(ROOT, "roles")).types.get("compliance.contact_change")!.output;
	const calls = mailSession(CONTACT_CHANGE.subject, "compliance.contact_change", { customer: "cust_a", lead: "AAMk-a" });
	assert.deepEqual(calls.map((c) => c.name), ["query", "read_message", "request_action", "report"]);
	assert.deepEqual(calls[2]!.input, { draft: { kind: "customer.change_contact", business: "biz_a", customer: "cust_a", lead: "AAMk-a", expires_at: "2027-01-08T08:30:00.000Z" } }, "the draft names the customer and the lead, never an address");
	const requested = calls[3]!.input as { kind: string; body: { requests: string[] } };
	assert.equal(requested.kind, change.kind);
	assert.deepEqual(requested.body.requests, ["req_00000000000000000000000001"]);
	// The night's other messages keep their branches: no subject of theirs carries the contact change's marker.
	for (const s of SCRIPT) if (s.act.kind === "ask") assert.ok(!s.act.subject.includes(CONTACT_CHANGE.marker));
});

test("Compliance's confirmation session requests a mail.send with no body to its input's customer, and reports the request", () => {
	const output = loadTaskTypes(undefined, join(ROOT, "roles")).types.get("compliance.contact_confirmation")!.output;
	const calls = mailSession("", "compliance.contact_confirmation", { customer: "cust_a" });
	assert.deepEqual(calls.map((c) => c.name), ["query", "request_action", "report"]);
	assert.deepEqual(calls[1]!.input, { draft: { kind: "mail.send", business: "biz_a", to: { customer: "cust_a" }, data: ["customer_personal"], expires_at: "2027-01-08T08:30:00.000Z" } }, "no body, so control names the pending contact's confirmation");
	const report = calls[2]!.input as { kind: string; body: { requests: string[] } };
	assert.equal(report.kind, output.kind);
	assert.deepEqual(report.body.requests, ["req_00000000000000000000000001"]);
});

test("the GM's launch tests session names the newest candidate of each area its view lists, leaves out an area with none, and reports every area control answers on file", () => {
	assert.notEqual(LAUNCH_SERVER_AREAS, LAUNCH_SERVER, "the server's view lists the refund and support candidates");
	const output = loadTaskTypes(undefined, join(ROOT, "roles")).types.get("gm.launch_tests")!.output;
	const calls = mailSession("", "gm.launch_tests", { business: "biz_a", evidence: "evt_s" }, LAUNCH_SERVER_AREAS);
	assert.deepEqual(calls.map((c) => c.name), ["query", "submit", "report"], "one report, the one for the number of areas on file");
	assert.deepEqual(calls[1]!.input, { record: { kind: "launch.tests", checkout: "evt_a", refund: "evt_r2", support: "evt_s" } }, "fulfillment lists no candidate, so the record leaves it out");
	const report = calls[2]!.input as { kind: string; body: { tested: string[]; summary: string } };
	assert.equal(report.kind, output.kind);
	assert.deepEqual(report.body.tested, ["checkout", "refund", "support"]);
	assert.ok(report.body.summary.startsWith("3 of 4 areas are on file") && report.body.summary.length <= 2000);
});

test("the GM's wind-down notice session sends one notice per listed customer, transactional on the customer's order or else a campaign, and reports each request id in the input's order", () => {
	const output = loadTaskTypes(undefined, join(ROOT, "roles")).types.get("gm.wind_down_notice")!.output;
	const calls = mailSession("", "gm.wind_down_notice", { business: "biz_a", customers: ["cust_a", "cust_b"], orders: [{ customer: "cust_a", order: "ord-a" }] });
	assert.deepEqual(calls.map((c) => c.name), ["query", "request_action", "request_action", "report"]);
	const drafts = calls.slice(1, 3).map((c) => c.input as { draft: { to: unknown; purpose: unknown; business: unknown; data: unknown }; body: string });
	assert.deepEqual(drafts.map((d) => [d.draft.business, d.draft.to, d.draft.purpose, d.draft.data]), [
		["biz_a", { customer: "cust_a" }, { transactional: { order: "ord-a" } }, ["business_internal"]],
		["biz_a", { customer: "cust_b" }, "campaign", ["business_internal"]],
	]);
	assert.ok(drafts.every((d) => /^[^\n]+\n\n/.test(d.body)), "a new message's body starts with its subject line, then a blank line");
	const report = calls[3]!.input as { kind: string; body: { requests: string[] } };
	assert.equal(report.kind, output.kind);
	assert.deepEqual(report.body.requests, ["req_00000000000000000000000001", "req_00000000000000000000000002"]);
});

test("the GM's fulfillment session requests one transactional mail.send to the customer its task names, by id and naming the order, holds no address, and reports the request", () => {
	const output = loadTaskTypes(undefined, join(ROOT, "roles")).types.get("venture.fulfill_order")!.output;
	const calls = mailSession("", "venture.fulfill_order", { business: "biz_a", customer: "cust_a", order: "ord-a" });
	assert.deepEqual(calls.map((c) => c.name), ["query", "request_action", "report"]);
	const { draft, body } = calls[1]!.input as { draft: Record<string, unknown>; body: string };
	assert.deepEqual([draft.kind, draft.business, draft.to, draft.purpose, draft.data], ["mail.send", "biz_a", { customer: "cust_a" }, { transactional: { order: "ord-a" } }, ["business_internal"]]);
	assert.ok(!JSON.stringify(calls).includes("@"), "the session holds no address: the executor binds the customer's contact row");
	assert.ok(/^[^\n]*ord-a[^\n]*\n\n/.test(body), "the body's subject line names the order");
	const report = calls[2]!.input as { kind: string; body: { request: string; summary: string } };
	assert.equal(report.kind, output.kind);
	assert.equal(report.body.request, "req_00000000000000000000000001");
});

test("agents: the Controller's unexplained-effect session reports the cause, then releases the treasury hold its task names, as the playbook's last step says", () => {
	const hold = "hold_01MA3Q30Q5MNYKNAA270PZ7K2G";
	const prompt = `playbook\n\n## Task tsk_c\n\n${JSON.stringify({ ref: "stripe:ch_dash", connector: "processor", kind: "charge", hold })}`;
	const r = scripted({ task: "tsk_c", task_type: "controller.unexplained_effect", prompt }, Date.parse("2026-12-29T10:30:00Z"));
	const steps = JSON.parse(r.prompt.slice(r.prompt.indexOf("FAKE:") + 5)) as { tool?: string; input?: Record<string, unknown> }[];
	assert.deepEqual(steps.map((s) => s.tool).filter(Boolean), ["query", "report", "decide"], "the release comes after the report");
	assert.deepEqual(steps.at(-1)?.input, { request: hold, decision: { outcome: "released" } });
});

test("agents: the Controller's suspense session reads the lines, clears the one its task names to owner financing, and reports it in the task type's output", () => {
	const newest = "3f".repeat(32);
	const prompt = `playbook\n\n## Task tsk_s\n\n${JSON.stringify({ newest, day: "2026-12-26", lines: 1 })}`;
	const r = scripted({ task: "tsk_s", task_type: "controller.suspense", prompt }, Date.parse("2026-12-26T09:00:00Z"));
	const steps = (JSON.parse(r.prompt.slice(r.prompt.indexOf("FAKE:") + 5)) as { tool?: string; input?: Record<string, unknown> }[]).filter((s) => s.tool);
	assert.deepEqual(steps.map((s) => s.tool), ["query", "decide", "report"]);
	assert.deepEqual([steps[0]!.input, steps[1]!.input], [{ view: "suspense" }, { request: newest, decision: { outcome: "cleared", account: "3000" } }]);
	const { output } = loadTaskTypes().types.get("controller.suspense")!;
	const report = steps[2]!.input as { kind: string; body: unknown };
	assert.deepEqual([report.kind, validate(output.schema as Schema, report.body)], [output.kind, []]);
});

test("agents: each scripted session reports its account's seven-day week as a real session does, so the Monday research review (P3) is placed off-peak by its deadline", () => {
	const seen = nothingSeen();
	const p3 = (JSON.parse(readFileSync(join(ROOT, "spec/policy/operating.launch.json"), "utf8")) as { plan_usage: { p3_after_week_bps: number } }).plan_usage;
	for (const start of ["2026-12-21T16:00:00Z", "2027-01-04T16:00:00Z"]) {
		const now = Date.parse(start);
		read("claude-code", { type: "rate_limit_event", rate_limit_info: weekReport(now - 3 * DAY).rate_limit }, seen);
		const usage = seen.signals.at(-1) as { kind: string; used_bps: number; week_resets_at: number };
		assert.equal(usage.kind, "usage", "the runner reads a seven-day report");
		const from = offPeakFrom({ reported: { used_bps: usage.used_bps, week_resets_at: usage.week_resets_at } } as unknown as Account, p3, now);
		assert.ok(from !== null && from <= now, `research.weekly_review at ${start} may run`);
		assert.ok(usage.week_resets_at > now && usage.week_resets_at <= now + 8 * HOUR, "the week resets after the review's 8-hour deadline starts");
	}
});

const x = { entity: "ent_a", type: "pitch.challenged", ref: "idea_a", since: "2027-01-16T07:30:00.000Z" };

test("venture: a step's evidence is its event on the log, and a main's log naming the ref is not evidence", async () => {
	const asked: unknown[][] = [];
	const found = await onLog(async (sql, args) => (asked.push([sql, ...args]), [{ ev: "general:7 evt_a" }]), () => 0, x, "unused");
	assert.deepEqual(found, ["pitch.challenged general:7 evt_a"]);
	assert.deepEqual(asked, [[LOGGED_SQL, "ent_a", "pitch.challenged", "2027-01-16T07:30:00.000Z", ["idea_a"]]]);
	await assert.rejects(onLog(async () => [], () => 3, x, "challengePitch recorded nothing"), /no pitch\.challenged naming idea_a .*name it 3 times, which is not evidence\): challengePitch recorded nothing/);
	// Several refs: the event names every one of them.
	const both: unknown[][] = [];
	const refs: readonly string[] = ["mcl_a", '"act": "expire"'];
	await onLog(async (sql, args) => (both.push([sql, ...args]), [{ ev: "general:9 evt_b" }]), () => 0, { ...x, type: "claim.transitioned", ref: refs }, "unused");
	assert.deepEqual(both, [[LOGGED_SQL, "ent_a", "claim.transitioned", "2027-01-16T07:30:00.000Z", refs]]);
	await assert.rejects(onLog(async () => [], () => 0, { ...x, ref: ["mcl_a", '"act": "expire"'] }, "no expire"), /naming mcl_a and "act": "expire" since/);
});

test("venture: a step's bound on the log is the whole second its instant falls in, since append_event stamps events to the second", async () => {
	const asked: unknown[][] = [];
	await onLog(async (sql, args) => (asked.push([sql, ...args]), [{ ev: "general:401 evt_a" }]), () => 0, { ...x, type: "provisioning.planned", ref: "prv_a", since: "2026-12-19T19:30:08.073Z" }, "unused");
	assert.deepEqual(asked, [[LOGGED_SQL, "ent_a", "provisioning.planned", "2026-12-19T19:30:08.000Z", ["prv_a"]]]);
});

test("venture: the release's dispatch order reads the business's events from the whole second its deploy started", async () => {
	const asked: unknown[][] = [];
	const types = await businessEvents(async (sql, args) => (asked.push([sql, ...args]), [{ type: "ci.read" }, { type: "release.previewed" }]), "biz_a", "2026-12-19T19:30:08.073Z");
	assert.deepEqual(types, ["ci.read", "release.previewed"]);
	assert.deepEqual(asked, [[BUSINESS_EVENTS_SQL, "biz_a", "2026-12-19T19:30:08.000Z"]]);
});

test("venture: the S1 that moves the venture to watch is filed after the night's last sale, and a daily evaluation runs before the turnaround judges the move (G-42)", () => {
	const world = { q: async () => [], control: null, entity: "ent_a", roles: {}, operating: "biz_a", now: () => "2027-01-01T00:00:00.000Z", said: () => 0, iso: (t: number) => new Date(t).toISOString() } as unknown as VentureWorld;
	const steps = ventureSteps(world);
	const at = (name: string) => steps.find((s) => s.name.includes(name))?.at ?? assert.fail(`no step ${name}`);
	const lastSale = Math.max(...SCRIPT.filter((s) => s.act.kind === "pay").map((s) => s.day)) * DAY;
	assert.ok(at("operational miss") > lastSale, "the S1 holds the venture's checkout, so no sale may follow it");
	assert.ok(at("turnaround") - at("operational miss") >= DAY, "control's venture.evaluation runs once a day");
});

test("venture: the GM's launch plan answers to the pitch's stack budget, carries each partner once and each pitched packet unchanged but for its id, and passes spec 18's checks at the night's limits", () => {
	const limits = { forecast_horizon_months: JSON.parse(readFileSync(new URL("./policy.json", import.meta.url), "utf8")).forecast_horizon_months, ...JSON.parse(readFileSync(new URL("../spec/policy/operating.launch.json", import.meta.url), "utf8")).provisioning, account_readers: accountReaders() };
	const example = JSON.parse(readFileSync(new URL("../spec/provisioning/example.json", import.meta.url), "utf8")) as { steps: ProvisioningStep[] };
	const { id: _, ...packet } = example.steps.find((s) => s.id === "data_account")!;
	for (const pitch of [{ ...PILOT_PITCH, packets: {} }, { ...PILOT_PITCH, partners: [...PILOT_PITCH.partners, "dataco"], packets: { dataco: packet } }]) {
		const plan = launchPlan({ business: "biz_a", app: "pilot-web", pitch });
		assert.deepEqual(check(plan, limits), []);
		assert.equal(plan.stack_budget_cents, pitch.stack_budget_cents);
		assert.ok(totals(plan, limits).committed_cents <= pitch.stack_budget_cents, "control refuses over_pitch_stack_budget");
		for (const p of pitch.partners) assert.equal(plan.steps.filter((s) => s.id === p).length, 1, `${p} is in the plan once`);
		for (const [p, s] of Object.entries(pitch.packets)) assert.deepEqual(plan.steps.find((x) => x.id === p), { ...s, id: p }, "control refuses pitch_packet_mismatch");
		assert.deepEqual(LAUNCH_PLAN_ACT(plan), [{ tool: "submit", input: { record: { kind: "provisioning.plan", plan } } }]);
	}
});

test("the pilot's plan buys its sending domain by change plan once its DNS zone stands, its SendGrid step waits for it, and its support mailbox's m365-mail connector comes from a configure step", () => {
	const limits = { forecast_horizon_months: JSON.parse(readFileSync(new URL("./policy.json", import.meta.url), "utf8")).forecast_horizon_months, ...JSON.parse(readFileSync(new URL("../spec/policy/operating.launch.json", import.meta.url), "utf8")).provisioning, account_readers: accountReaders() };
	const plan = launchPlan({ business: "biz_a", app: "pilot-web", pitch: { ...PILOT_PITCH, packets: {} } });
	const step = (id: string) => plan.steps.find((s) => s.id === id) ?? assert.fail(`no ${id} step`);
	const domain = step("domain");
	assert.deepEqual([domain.kind, domain.creates?.kind, domain.monthly_cents, domain.min_term_months, domain.on_no_decision, domain.connector], ["change_plan", "domain", 109, 12, "renew", undefined]);
	assert.deepEqual([step("mailbox").kind, step("mailbox").connector], ["configure", "m365-mail"]);
	assert.deepEqual(step("sendgrid").needs, ["domain"], "the sender is named on the domain the domain step bought");
	assert.deepEqual([step("dns").kind, step("dns").creates?.kind, step("dns").monthly_cents, domain.needs], ["change_plan", "resource", 50, ["dns"]], "the domain's record names its zone");
	assert.equal(totals(plan, limits).committed_cents, 300 * 3 + 50 * 3 + 109 * 12);
	// Spec 03 and STEP_CONNECTORS: an owner exception makes no connector, so the mailbox's connector cannot ride on one.
	const example = JSON.parse(readFileSync(new URL("../spec/provisioning/example.json", import.meta.url), "utf8")) as { steps: ProvisioningStep[] };
	const exception = { ...example.steps.find((s) => s.id === "mailbox")!, connector: "m365-mail" };
	assert.deepEqual(check({ ...plan, steps: plan.steps.map((s) => (s.id === "mailbox" ? exception : s)) }, limits).map((p) => [p.step, p.code]), [["mailbox", "connector_not_allowed"]]);
	// control can fill every shipped template from the night's settings, and the registrant accepted the domain's ending.
	assert.deepEqual([stackRefusals(HOSTING), stackFindings(HOSTING)], [[], []]);
	assert.deepEqual(Object.keys(JSON.parse(HOSTING.DOMAIN_REGISTRANT).agreements), [PILOT_DOMAIN.slice(PILOT_DOMAIN.indexOf(".") + 1)]);
	assert.ok(PILOT_SENDER.email.endsWith(`@${PILOT_DOMAIN}`) && PILOT_MAILBOX.endsWith(`@${PILOT_DOMAIN}`));
});

test("venture: a step that cannot act without an earlier one fails quoting that step's failure, so its row names the same owner question", async () => {
	const q = async (sql: string) => (sql.startsWith("select state from business") ? [{ state: "turnaround" }] : []);
	const world = { q, admin: { query: async () => ({ rows: [] }) }, control: null, entity: "ent_a", roles: { ceo: "role_ceo" }, operating: "biz_a", now: () => "2027-01-01T00:00:00.000Z", said: () => 0, iso: (t: number) => new Date(t).toISOString() } as unknown as VentureWorld;
	const steps = ventureSteps(world);
	const act = (name: string) => (steps.find((s) => s.name.includes(name)) ?? assert.fail(`no step ${name}`)).act();
	const question = "biz_a has no GM";
	await assert.rejects(act("wind-down: the GM's"), (e: Error) => e.message.includes(question));
	await assert.rejects(act("close: the venture closes commercially"), (e: Error) => e.message.startsWith("the venture is turnaround, not winding_down, because the day-13 wind-down failed: ") && e.message.includes(question));
});

test("row 1.58 passes only on a step_done naming provider azure and an azure vendor row naming verified", async () => {
	const done = '{"step": "azure_account", "verified": {"account": "sub_a", "provider": "azure"}}';
	const vendor = '{"vendor": "azure", "verified": {"account": "sub_a", "provider": "azure"}}';
	const night = (events: [string, string][]) => {
		const q = async (sql: string, args: unknown[]) => (sql === LOGGED_SQL ? events.filter(([type, payload]) => type === args[1] && (args[3] as string[]).every((r) => payload.includes(r))).map(() => ({ ev: "general:1 evt_a" })) : []);
		const world = { q, control: null, entity: "ent_a", roles: {}, operating: "biz_a", now: () => "2027-01-01T00:00:00.000Z", said: () => 0, iso: (t: number) => new Date(t).toISOString() } as unknown as VentureWorld;
		return (ventureSteps(world).find((s) => s.name.includes("verifies the company's Azure account")) ?? assert.fail("no Azure verify step")).act();
	};
	assert.deepEqual(await night([["provisioning.step_done", done], ["vendor.recorded", vendor]]), ["provisioning.step_done general:1 evt_a", "vendor.recorded general:1 evt_a"]);
	await assert.rejects(night([["provisioning.step_done", done.replace('"provider": "azure"', '"provider": "stripe"')], ["vendor.recorded", vendor]]), /did not verify the Azure account/);
	await assert.rejects(night([["provisioning.step_done", done], ["vendor.recorded", '{"vendor": "azure"}']]), /did not enter the vendor registry/);
});

test("venture: the commercial close passes only on its move, and record_missing fails with the owner's decisions", () => {
	assert.deepEqual(closeOutcome({ ok: true, from: "winding_down", to: "commercially_closed" }), ["moved winding_down -> commercially_closed"]);
	assert.throws(() => closeOutcome({ ok: false, reason: "record_missing" }), (e: Error) => e.message === OWNER_RECORDS);
	assert.throws(() => closeOutcome({ ok: false, reason: "live_checkout" }), /refused live_checkout, before the records/);
});

test("venture: the launch's launch_untested names each area with no launch test on file and those on file, and any other refusal is a defect on its path", () => {
	assert.throws(() => launchRefused("launch_untested", ["checkout"]), (e: Error) => e.message === `the launch was refused launch_untested: refund, fulfillment, support untested, checkout on file; ${LAUNCH_TESTS}`);
	assert.throws(() => launchRefused("launch_untested", []), (e: Error) => e.message.startsWith("the launch was refused launch_untested: checkout, refund, fulfillment, support untested, none on file;"));
	assert.throws(() => launchRefused("record_missing", []), (e: Error) => e.message === "the launch was refused record_missing");
});

test("venture: the office replay fails when its map and table disagree", () => {
	const desk = (key: string, ids: string[]) => ({ key, tasks: ids.map((id) => ({ id })) });
	const office = (map: string[][], table: string[]) => ({ rooms: [{ desks: map.map((ids, i) => desk(`d${i}`, ids)) }], tasks: table.map((id) => ({ id })) }) as never;
	assert.deepEqual(officeDisagrees(office([["tsk_a"], ["tsk_b"]], ["tsk_b", "tsk_a"])), []);
	assert.deepEqual(officeDisagrees(office([["tsk_a"]], ["tsk_a", "tsk_b"])), ["tsk_b is in the table but not on the map"]);
	assert.deepEqual(officeDisagrees(office([["tsk_a"], ["tsk_a", "tsk_c"]], ["tsk_a"])), ["tsk_c is on the map but not in the table", "tsk_a sits at two desks"]);
});

test("the triage session keeps the S1's severity, names the venture's developer as its owner, and reports a body its schema and control's ticket.triage check accept", () => {
	const input = { ticket: `tkt_${"0".repeat(26)}`, business: `biz_${"0".repeat(26)}` };
	const calls = mailSession("", "qa.triage_ticket", input, TICKET_SERVER);
	assert.deepEqual(calls.slice(0, 2), [
		{ name: "query", input: { view: "ticket" } },
		{ name: "submit", input: { record: { kind: "ticket.triage", ticket: input.ticket, severity: "S1", breaks: ["checkout"], owner: "role_dev" } } },
	]);
	const report = calls[2]!.input as { kind: string; body: Record<string, unknown> };
	const t = loadTaskTypes(undefined, join(ROOT, "roles")).types.get("qa.triage_ticket")!;
	assert.equal(report.kind, t.output.kind);
	assert.deepEqual(validate(t.output.schema as Schema, report.body), []);
	assert.equal(CHECKS["ticket.triage"]!(input, report.body, { types: new Map() } as never), null);
});

test("the S1's developer.fix_s1_ticket is scripted with passing replay and shadow records, and its session claims the ticket its task names, names its merge request, and reports a ticket.fix body that its schema and control's ticket.fix check accept", () => {
	const roles = join(ROOT, "roles");
	const type = "developer.fix_s1_ticket";
	const stages = nightEvaluations(roles, NIGHT_REGISTRY, "claude-code").filter((r) => r.subject === type);
	assert.deepEqual(stages.map((r) => [r.evaluation.stage, r.evaluation.passed]), [["replay", true], ["shadow", true]], "the runner refuses a type with no record no_evaluation, so the S1 would wait unfixed");
	const input = { ticket: `tkt_${"0".repeat(26)}`, business: `biz_${"0".repeat(26)}` };
	const calls = mailSession("", type, input, TICKET_SERVER);
	assert.deepEqual(calls.slice(0, 3), [
		{ name: "query", input: { view: "ticket" } },
		{ name: "submit", input: { record: { kind: "ticket.claim", ticket: input.ticket } } },
		{ name: "submit", input: { record: { kind: "ticket.open_review", ticket: input.ticket, pull_request: "!1" } } },
	]);
	const report = calls[3]!.input as { kind: string; body: Record<string, unknown> };
	const t = loadTaskTypes(undefined, roles).types.get(type)!;
	assert.equal(report.kind, t.output.kind);
	assert.deepEqual(validate(t.output.schema as Schema, report.body), []);
	assert.equal(CHECKS["ticket.fix"]!(input, report.body, { types: new Map() } as never), null, "control's ticket.fix check accepts the report");
	assert.notEqual(CHECKS["ticket.fix"]!({ ticket: `tkt_${"1".repeat(26)}` }, report.body, { types: new Map() } as never), null, "and refuses it for another ticket");
});

// The seats of a fake night: every call a session makes, answered by its tool's entry in `answers`.
function fakeSit(answers: Record<string, (input: Record<string, unknown>) => unknown>): { sit: Sit; made: { role: string; type: string; business: string | null; tool: string; input: Record<string, unknown> }[] } {
	const made: { role: string; type: string; business: string | null; tool: string; input: Record<string, unknown> }[] = [];
	const sit: Sit = async ({ role, type, business }, act) => {
		const call = async (tool: string, input: Record<string, unknown>) => (made.push({ role, type, business, tool, input }), answers[tool]?.(input) ?? {});
		return act(seatOf(`task_of_${role}`, `run_of_${role}`, call));
	};
	return { sit, made };
}
// A fake night whose pilot is open: the CEO funded its idea and it was incubated through the fake seats. `rows` answers
// a query by its opening words, and `unlogged` names what the log lacks: an event type, or one with the record it names.
async function pilotNight(o: { submits?: Record<string, unknown>; view?: (view: string) => unknown; rows?: Record<string, Record<string, unknown>[]>; unlogged?: string[] } = {}) {
	const submits: Record<string, unknown> = { "staffing.hire": { worker: "role_quant" }, "experiment.register": { experiment: "exp_a" }, "capital.draft": { review: null, ranking: [{ subject: "idea_a" }] }, "idea.incubate": { business: "biz_p" }, ...o.submits };
	const { sit, made } = fakeSit({
		submit: (i) => {
			const answer = submits[(i.record as { kind: string }).kind];
			return typeof answer === "function" ? answer() : answer;
		},
		report: () => ({ filed: { event: "evt_memo" } }),
		query: (i) => o.view?.(String(i.view)) ?? {},
		request_action: () => ({ request: "req_p" }),
	});
	const cleared: string[] = [];
	const confirmed: string[] = [];
	// What the owner recorded, answered and the bank then carried, in order.
	const owned: unknown[] = [];
	const q = async (sql: string, args: unknown[]) => {
		if (sql === LOGGED_SQL) return o.unlogged?.some((x) => `${String(args[1])} ${(args[3] as string[]).join(" ")}`.startsWith(x)) ? [] : [{ ev: `general:1 evt_${String(args[1])}` }];
		const own = Object.entries(o.rows ?? {}).find(([head]) => sql.startsWith(head));
		if (own) return own[1];
		if (sql.startsWith("select payload ->> 'idea' as id")) return [{ id: "idea_a" }];
		if (sql.startsWith("select payload ->> 'owner_exception' as exception")) return [{ exception: "oex_test" }];
		if (sql.startsWith("select min(id) as id from role")) return [{ id: "role_gm" }];
		if (sql.startsWith("select version, revoked from delegation")) return [{ version: 1, revoked: false }];
		if (sql.startsWith("select name from business")) return [{ name: "Quiet Digest" }];
		if (sql === WAITING_SQL) return [{ id: "task_of_role_gm", input: { items: [] } }];
		return [];
	};
	const owner = { clear: async (x: string, fields?: unknown) => (cleared.push(x), fields && owned.push([x, fields]), "Done."), vendor: async (v: unknown, once: unknown) => (owned.push([v, once]), "Recorded."), confirm: async (x: string) => (confirmed.push(x), "Confirmed.") };
	const roles = { ceo: "role_ceo", controller: "role_ctl", compliance: "role_cmp", platform_lead: "role_pl", research_lead: "role_rl", independent_reviewer: "role_rev", owner: "role_owner" };
	const world = { q, control: null, sit, owner, entity: "ent_a", roles, operating: "biz_a", now: () => "2027-01-04T08:00:00.000Z", said: () => 0, iso: (t: number) => new Date(t).toISOString(), executor: async (cmd: string, a: unknown) => (cmd === "bankLine" && owned.push(a), null) } as unknown as VentureWorld;
	const steps = ventureSteps(world);
	const act = (name: string) => (steps.find((s) => s.name.includes(name)) ?? assert.fail(`no step ${name}`)).act();
	for (const name of ["control imports the team's memo", "the CEO gives research its share", "the owner approves it on the Weekly batch", "the independent reviewer challenges the pitch", "the CEO funds the challenged pitch"]) await act(name);
	return { act, made, cleared, confirmed, owned };
}
const calls = (made: { role: string; tool: string; input: Record<string, unknown> }[], tool: string, kind?: string) => made.filter((m) => m.tool === tool && (kind === undefined || (m.input.record as { kind: string } | undefined)?.kind === kind));

test("the pilot is funded by the CEO, on the memo its own capital review filed, only after the reviewer's evidence and challenge", async () => {
	const { made } = await pilotNight();
	const said = made.map((m) => `${m.role} ${m.tool} ${String((m.input.record as { kind?: string } | undefined)?.kind ?? m.input.kind ?? m.input.request ?? m.input.view)}`);
	const from = said.indexOf("role_ceo submit capital.draft");
	assert.deepEqual(said.slice(from), ["role_ceo submit capital.draft", "role_ceo report capital.memo", "role_rev report challenge.evidence", "role_rev submit pitch.challenge", "role_ceo decide idea_a", "role_ceo submit idea.incubate"]);
	assert.equal((made.find((m) => m.tool === "decide")!.input.decision as { memo: string }).memo, "evt_memo");
});

test("the pilot's gate row passes only on the case Compliance's inbox names, run with the release check QA passed, and never on a blocked offer", async () => {
	const night = async (o: { passed?: boolean; named?: boolean; checked?: boolean }) => {
		const n = await pilotNight({
			submits: { "offer.file": { case: "case_a" }, "case.launch_check": { passed: o.passed ?? true, failures: [{ check: "privacy", reason: "no_policy" }] } },
			view: (v) => (v === "inbox" ? { waiting: o.named === false ? [] : [{ item: "case_a" }] } : {}),
			rows: { "select id::text from preview_check": o.checked === false ? [] : [{ id: "7" }] },
		});
		await n.act("the GM files the terms its venture sells on");
		return { ...n, gate: () => n.act("Compliance runs the launch gate") };
	};
	const ok = await night({});
	assert.deepEqual(await ok.gate(), ["case.decided general:1 evt_case.decided", "offer.registered general:1 evt_offer.registered"]);
	assert.deepEqual(calls(ok.made, "submit", "case.launch_check").map((m) => [m.role, m.input.record]), [["role_cmp", { kind: "case.launch_check", case: "case_a", preview_check: "7" }]]);
	const offer = calls(ok.made, "submit", "offer.file")[0]!.input.record as { messages: { text: string }[]; refund_window_days: number };
	assert.match(offer.messages[0]!.text, /^You are talking with an AI agent of Quiet Digest, not a person\./, "the venture's messages disclose the agent");
	await assert.rejects((await night({ passed: false })).gate(), /the gate blocked the offer: privacy no_policy/);
	await assert.rejects((await night({ named: false })).gate(), /Compliance's inbox does not name case_a/);
	await assert.rejects((await night({ checked: false })).gate(), /QA passed no release check of biz_p/);
});

test("the owner confirms each login on the Accounts page and clears the exception the company's own plan opened, and a clear control records nothing of fails", async () => {
	const rows = { "select owner_exception from provisioning_step": [{ owner_exception: "oex_azure" }] };
	const ok = await pilotNight({ submits: { "provisioning.plan": { plan: "prv_company" } }, rows });
	await ok.act("each login the company holds can be recovered");
	assert.deepEqual(ok.confirmed, ["azure", "stripe", "sendgrid", "m365-mail", "mercury", "gitlab"]);
	assert.deepEqual(await ok.act("the Platform lead's company plan asks the owner"), ["provisioning.planned general:1 evt_provisioning.planned", "owner.exception_cleared general:1 evt_owner.exception_cleared"]);
	assert.deepEqual(ok.cleared, ["oex_test", "oex_azure"]);
	assert.deepEqual(calls(ok.made, "submit", "provisioning.plan").map((m) => m.role), ["role_pl"], "a company plan is the Platform lead's");
	const silent = await pilotNight({ submits: { "provisioning.plan": { plan: "prv_company" } }, rows, unlogged: ['owner.exception_cleared "owner_exception": "oex_azure"'] });
	await assert.rejects(silent.act("the Platform lead's company plan asks the owner"), /the owner's clear recorded nothing/);
});

// An open pilot whose GM's inbox asks for the market test's advertising, and what the GM reads of the test.
const OPEN_PILOT = { inbox: { waiting: [{ item: "exp_a", kind: "experiment.run" }] }, venture: { ceilings: [{ ceiling: "cel_a", kind: "tranche" }], market_test: { loss_cap: "cel_x", results: { started_at: "2027-01-09T07:00:00.000Z", ends_at: "2027-03-10T07:00:00.000Z", paid_orders: 0, spend_cents: 2_000 } } } };

test("the purchase rows pass only on the item control opened for the approved request, the owner's answer on it and the bank's charge settling its reservation", async () => {
	const night = async (o: { rows?: Record<string, Record<string, unknown>[]>; unlogged?: string[]; view?: Record<string, unknown> } = {}) => {
		const n = await pilotNight({
			unlogged: o.unlogged ?? [],
			view: (v) => ({ ...OPEN_PILOT, ...o.view })[v as "inbox"] ?? {},
			rows: {
				"select q.id, q.action ->> 'kind' as kind, h.approvers": [{ id: "req_p", kind: "purchase", approvers: ["ceo"] }],
				"select payload ->> 'owner_exception' as id": [{ id: "oex_buy" }],
				"select id from reservation": [{ id: "res_a" }],
				...o.rows,
			},
		});
		n.made.length = n.owned.length = 0;
		return { ...n, ask: () => n.act("the owner records an advertising service and its price"), buy: () => n.act("the owner buys it at the vendor"), settle: () => n.act("settles the purchase's reservation") };
	};
	const ok = await night();
	assert.deepEqual(await ok.ask(), ["vendor.recorded general:1 evt_vendor.recorded", "approval.decided general:1 evt_approval.decided"]);
	assert.deepEqual(ok.made.map((m) => [m.role, m.tool]), [["role_gm", "query"], ["role_gm", "query"], ["role_gm", "request_action"], ["role_ceo", "decide"]], "the role above the GM approves it");
	const draft = ok.made[2]!.input.draft as { vendor: string; ceilings: string[]; experiment: string; instructions: string; terms: { unit_cents: number } };
	assert.deepEqual([draft.vendor, draft.ceilings, draft.experiment, draft.terms.unit_cents], ["example-ads", ["cel_a", "cel_x"], "exp_a", 2_000], "it pays for the test, on both the test's ceilings");
	assert.ok(draft.instructions);
	assert.deepEqual(await ok.buy(), ["action.transitioned general:1 evt_action.transitioned"]);
	assert.deepEqual(ok.owned.slice(1), [{ id: "rehearsal-card-charge", cents: -2_000, counterparty: "Example Ads" }, ["oex_buy", { hand_outcome: "done", hand_reason: "" }]]);
	assert.deepEqual(await ok.settle(), ["reservation.settled general:1 evt_reservation.settled"]);
	const never = await night({ rows: { "select payload ->> 'owner_exception' as id": [] } });
	await never.ask();
	await assert.rejects(never.buy(), /control never asked the owner to make purchase req_p/);
	assert.equal(never.owned.length, 1, "nothing is bought that control did not ask for");
	const unsettled = await night({ unlogged: ["reservation.settled"] });
	await unsettled.ask();
	await assert.rejects(unsettled.settle(), /the card's charge settled no purchase/);
	await assert.rejects((await night()).buy(), /no approved purchase/, "no request, no purchase");
	const unasked = await night({ view: { inbox: { waiting: [{ item: "exp_a", kind: "experiment.grade" }] } } });
	await assert.rejects(unasked.ask(), /the GM's inbox does not ask for exp_a's advertising/);
});

test("the market test's rows pass only on the item control opened for the owner, the owner's approval on it, what control counted from the purchase and the refusal of an early grade", async () => {
	const night = (o: { results?: object | null; grade?: () => unknown } = {}) => {
		const { venture } = OPEN_PILOT;
		const results = o.results === undefined ? venture.market_test.results : o.results;
		const early = () => {
			throw new Refused("window_open", "refused");
		};
		return pilotNight({ submits: { "experiment.grade": o.grade ?? early }, view: (v) => (v === "venture" ? { ...venture, market_test: { loss_cap: "cel_x", results } } : {}) });
	};
	const ok = await night();
	assert.deepEqual(ok.owned, [{ id: "rehearsal-owner-deposit", cents: 40_000, counterparty: "Rehearsal Owner" }, ["oex_test", { test_outcome: "approved", test_reason: "" }]]);
	const read = async (n: typeof ok) => n.act("the reviewer cannot grade it before its window ends");
	assert.deepEqual(await read(ok), ["exp_a runs from 2027-01-09T07:00:00.000Z to 2027-03-10T07:00:00.000Z, with 2000 cents spent and 0 orders", "experiment.grade refused window_open"]);
	assert.deepEqual(calls(ok.made, "submit", "experiment.grade").map((m) => m.role), ["role_rev"]);
	const was = OPEN_PILOT.venture.market_test.results;
	for (const results of [null, { ...was, started_at: null }, { ...was, spend_cents: 0 }, { ...was, paid_orders: 1 }]) await assert.rejects(night({ results }).then(read), /the test's results are/);
	await assert.rejects(night({ grade: () => ({ passed: true }) }).then(read), /the reviewer's early grade was taken/);
	await assert.rejects(night({ grade: () => { throw new Refused("test_not_run", "refused"); } }).then(read), /the reviewer's early grade was test_not_run/);
	await assert.rejects(night({ grade: () => { throw new Error("no answer"); } }).then(read), /^Error: no answer$/);
	await assert.rejects(pilotNight({ rows: { "select payload ->> 'owner_exception' as exception": [] } }), /control never asked the owner to approve exp_a/);
	await assert.rejects(pilotNight({ unlogged: ["owner.exception_cleared"] }), /the owner's answer on the test recorded nothing/);
});

test("the operating venture's project rows pass only on the Platform lead's own request from its inbox after the sandbox alert, approved by the role the authority routes it to, and the executor's confirmed gitlab.create_project, never on a project the fake GitLab merely holds", async () => {
	const night = (o: { alert: boolean; executed: boolean }) => {
		const { sit, made } = fakeSit({ request_action: () => ({ request: "req_a" }) });
		const q = async (sql: string, args: unknown[]) => {
			if (sql.startsWith("select p0_task from ticket")) return [{ p0_task: "task_p0" }];
			if (sql.startsWith("select q.id, q.action ->> 'kind' as kind, h.approvers")) return args[0] === "task_of_role_pl" ? [{ id: "req_a", kind: "gitlab.create_project", approvers: ["gm"] }] : [];
			if (sql.startsWith("select min(id) as id from role where business = $1 and name = 'gm'")) return [{ id: "role_gm" }];
			if (sql.startsWith("select version, revoked from delegation")) return [{ version: 1, revoked: false }];
			if (sql !== LOGGED_SQL) return [];
			const refs = (args[3] as string[]).join(" ");
			if (args[1] === "watchdog.alert") return o.alert && refs.includes('"key": "sandbox/no_project/biz_a"') ? [{ ev: "general:1 evt_alert" }] : [];
			if (args[1] === "action.executed") return o.executed && refs.includes('"action_request": "req_a"') && refs.includes('"trigger": "effect_confirmed"') ? [{ ev: "general:3 evt_executed" }] : [];
			return [{ ev: `general:2 evt_${String(args[1])}` }];
		};
		const world = { q, control: null, sit, entity: "ent_a", roles: { platform_lead: "role_pl" }, operating: "biz_a", now: () => "2027-01-11T00:00:00.000Z", said: () => 0, iso: (t: number) => new Date(t).toISOString(), executor: async (cmd: string) => (cmd === "project" ? { project: 7 } : null) } as unknown as VentureWorld;
		const steps = ventureSteps(world);
		const act = (name: string) => (steps.find((s) => s.name.includes(name)) ?? assert.fail(`no step ${name}`)).act();
		return { made, request: () => act("the Platform lead requests its gitlab.create_project"), project: () => act("the executor makes its project at the fake GitLab") };
	};
	const ok = night({ alert: true, executed: true });
	assert.deepEqual(await ok.request(), ["watchdog.alert general:1 evt_alert", "action.requested general:2 evt_action.requested", "approval.decided general:2 evt_approval.decided"]);
	assert.deepEqual(
		ok.made.map(({ role, type, business, tool, input }) => [role, type, business, tool, tool === "decide" ? input.request : (input.draft as { kind: string }).kind]),
		[
			["role_pl", "platform.inbox", "biz_a", "request_action", "gitlab.create_project"],
			["role_gm", "gm.inbox", "biz_a", "decide", "req_a"],
		],
		"the GM the authority routed the request to approves it",
	);
	assert.deepEqual(await ok.project(), ["action.executed general:3 evt_executed", "project 7 at the fake GitLab"]);
	const seeded = night({ alert: true, executed: false });
	await seeded.request();
	await assert.rejects(seeded.project(), /recorded no confirmed gitlab\.create_project/, "a project at the fake GitLab with no executed request is a seed");
	await assert.rejects(night({ alert: false, executed: true }).request(), /recorded no sandbox alert/, "the Platform lead acts on control's record of the missing project");
});

test("the merge row passes only when a QA who wrote no part of the fix approved it and main is at the commit they approved, merged by the executor", async () => {
	const commit = "a".repeat(40);
	const row = async (o: { reviewer?: string; approved?: boolean; merge_commit?: string | null; state?: string; main?: string }) => {
		const q = async (sql: string, args: unknown[]) => {
			if (sql.startsWith("select p0_task from ticket")) return [{ p0_task: "task_p0" }];
			if (sql.startsWith("select q.id, q.action ->> 'kind' as kind, h.approvers")) return [{ id: "req_a", kind: "gitlab.create_project", approvers: ["gm"] }];
			if (sql.startsWith("select min(id) as id from role where business = $1 and name = 'gm'")) return [{ id: "role_gm" }];
			if (sql.startsWith("select version, revoked from delegation")) return [{ version: 1, revoked: false }];
			if (sql.startsWith("select id, state, fixers from ticket")) return [{ id: "tkt_a", state: "in_review", fixers: ["role_gm"] }];
			if (sql.startsWith("select r.id::text")) return [{ id: "1", commit_sha: commit, approved: o.approved ?? true, reviewer: o.reviewer ?? "role_qa", reason: null, merge_commit: o.merge_commit === undefined ? commit : o.merge_commit }];
			return sql === LOGGED_SQL ? [{ ev: `general:1 evt_${String(args[1])}` }] : [];
		};
		const { sit } = fakeSit({ request_action: () => ({ request: "req_a" }) });
		const steps = ventureSteps({ q, control: null, sit, entity: "ent_a", roles: { platform_lead: "role_pl" }, operating: "biz_a", now: () => "2027-01-11T00:00:00.000Z", said: () => 0, iso: (t: number) => new Date(t).toISOString(), executor: async () => ({ state: o.state ?? "merged", main: o.main ?? commit }) } as never);
		const act = (name: string) => (steps.find((s) => s.name.includes(name)) ?? assert.fail(`no step ${name}`)).act();
		await act("the Platform lead requests its gitlab.create_project");
		return act("the executor merges that commit once its CI is green");
	};
	assert.deepEqual(await row({}), ["fix.reviewed general:1 evt_fix.reviewed", "fix.merged general:1 evt_fix.merged", `main at ${commit}, the commit role_qa reviewed`]);
	await assert.rejects(row({ reviewer: "role_gm" }), /no QA approved the fix/, "a fixer's review is none");
	await assert.rejects(row({ approved: false }), /no QA approved the fix/);
	await assert.rejects(row({ merge_commit: null, state: "opened" }), /did not reach main/);
	await assert.rejects(row({ main: "b".repeat(40) }), /not the reviewed/);
});

test("the owner's acceptance of the GM's answer goes through the console, and the row cites task.judged with the console session, never a judgment the night makes on its own pool", async () => {
	const night = (session: string | null) => {
		const accepts: [string, string | undefined][] = [];
		const q = async (sql: string) => {
			if (sql.startsWith("select t.id from task t join task_type tt on tt.id = t.task_type where t.business = $1 and tt.name = 'mail.inbound'")) return [{ id: "task_a" }];
			if (sql.startsWith("select run from task_report where task = $1 and kind = 'mail.handled'")) return [{ run: "run_a" }];
			if (sql.startsWith("select chain || ':' || seq || ' ' || id as ev, payload -> 'session'")) return [{ ev: "general:4 evt_judged", session }];
			return [];
		};
		const direct = async () => {
			throw new Error("the night judged a task on its own pool, not through the console");
		};
		const owner = { accept: async (task: string, run?: string) => (accepts.push([task, run]), { task, run: run ?? "run_a", notice: "Accepted." }) };
		const world = { q, control: { query: direct, connect: direct }, owner, entity: "ent_a", roles: { owner: "role_owner" }, operating: "biz_a", now: () => "2027-01-06T12:00:00.000Z", said: () => 0, iso: (t: number) => new Date(t).toISOString() } as unknown as VentureWorld;
		const step = ventureSteps(world).find((s) => s.name.includes("customer mail: the owner accepts the GM's answer")) ?? assert.fail("no customer mail acceptance step");
		return { accepts, act: () => step.act() };
	};
	const ok = night("ses_a");
	assert.deepEqual(await ok.act(), ["task.judged general:4 evt_judged with console session ses_a"]);
	assert.deepEqual(ok.accepts, [["task_a", "run_a"]], "the owner posts the answered task and its run at the console");
	await assert.rejects(night(null).act(), /names no console session/, "a judgment with no console session did not come through the console");
});
