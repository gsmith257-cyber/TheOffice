// DESIGN.md's clear space, measured on every page and state the console serves, at 1280 and 390 px wide: each button, and
// link drawn as one, stands 8px clear of its neighbours and of the card or table edge around it, and no page is wider
// than the window. The rule is spacing.js. Rows seeded here fill the pages that an empty company leaves empty, and a
// second console on a bare company shows the empty states. It runs on throwaway databases with the fake Entra tenant.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/console/live/pages.live.ts
// SHOTS=<folder> also writes each page's screenshot.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { chromium, type Page } from "playwright-core";
import { type FeedSource, reconcile } from "../../audit/reconcile.ts";
import { fileStore } from "../../audit/store.ts";
import { transcriptName } from "../../audit/transcripts.ts";
import { verifyAll, writeSegments } from "../../audit/trail.ts";
import { openCase, referCase, tx as caseTx } from "../../control/compliance/cases.ts";
import { delivery } from "../../control/delivery/delivery.ts";
import { improvementControl } from "../../control/improvement/improvement.ts";
import { approveFromStep, propose } from "../../control/provisioning/connectors.ts";
import { OWNER_DECISION_IDS } from "../../core/authority/owner-decisions.ts";
import { softPasskey } from "../../core/authority/soft-passkey.ts";
import { newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { syncRegistry } from "../../core/metrics/registry.ts";
import { seed } from "../board/fixture.ts";
import { type Harness, harness, type Vendor } from "../harness.ts";
import { staffingFixture } from "../staffing.fixture.ts";
import { measure } from "./browser.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const found: string[] = [];
let measured = 0;
const browser = await chromium.launch();

async function signedIn(w: Harness): Promise<Page> {
	const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 })).newPage();
	await page.goto(`${w.base}/`);
	await page.getByRole("link", { name: "Sign in with Microsoft" }).click();
	await page.waitForURL(/\/$/);
	return page;
}
// One page or state: `path` opens it, `then` puts it into the state, and it is measured.
const seer = (w: Harness, page: Page) => async (name: string, path: string | null, then?: () => Promise<unknown>) => {
	if (path) await page.goto(`${w.base}${path}`);
	await then?.();
	measured += await measure(page, name, found);
};
const run = (page: Page, script: string) => page.evaluate(script);
// Submits a form as its passkey would sign it: the harness's enrolled passkey signs the body the page shows.
async function sign(w: Harness, page: Page, action: string) {
	const body = (await run(page, `document.querySelector('form[action="${action}"] input[name=body]').value`)) as string;
	await run(page, `(() => { const f = document.querySelector('form[action="${action}"]'); f.elements.signature.value = ${JSON.stringify(w.signBody(body))}; setTimeout(() => f.submit()); })()`);
	await page.waitForURL(/\/(permissions|standing|decisions|policy|batch)$/);
	await page.waitForLoadState();
}
// Submits a form past the browser's own checks, so the console's and control's refusals show.
const submit = async (page: Page, selector: string) => {
	await run(page, `(() => { const f = document.querySelector('${selector}'); setTimeout(() => f.submit()); })()`);
	await page.waitForLoadState();
};

async function rich(): Promise<void> {
	const w = await harness("pages");
	const audit = mkdtempSync(join(tmpdir(), "console-pages-"));
	const url = new URL(w.s.url);
	url.username = "office_audit";
	const job = new pg.Pool({ connectionString: url.toString(), max: 2 });
	job.on("error", () => {});
	const runnerUrl = new URL(w.s.url);
	runnerUrl.username = "office_runner";
	const runner = new pg.Pool({ connectionString: runnerUrl.toString(), max: 2 });
	try {
		const [biz, other] = w.businesses as unknown as [string, string];
		// Approvals: six renewals wait on the owner. Two more are approved and reserved, for the policy's flagged list.
		const requests: Awaited<ReturnType<typeof w.submit>>[] = [];
		for (const v of ["example-analytics", "example-search", "example-hosting", "example-backup", "example-storage", "example-analytics"] as Vendor[]) requests.push(await w.submit(v));
		const small = await w.submitOnce();
		for (const [r, approver] of [[await w.submit("example-hosting"), w.role.owner], [small, null]] as const) {
			const at = new Date().toISOString() as never;
			const who = approver ?? (await w.s.admin.query("select r.id from approval_hop h join role r on r.name = any (h.approvers) where h.action_request = $1 order by h.hop desc, r.id limit 1", [r.request])).rows[0].id;
			await w.a.decide({ request: r.request, approver: who, outcome: { outcome: "approved", expires_at: w.purchase().expires_at as never }, at });
			await w.a.reserve({ request: r.request, at });
		}
		// An approved purchase the owner makes by hand, with what to buy.
		const buy = async () => {
			const at = new Date().toISOString() as never;
			const terms = { period: "once", unit_cents: 2000, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 };
			const instructions = "1. Sign in to the vendor and open Domains, then Register.\n2. Register the name for one year, with privacy protection on and auto-renew off.\n3. Leave every add-on off, such as mailboxes or a site builder, and pay the price shown here.";
			const r = await w.a.submit({ requester: w.role.worker, task: w.task, draft: w.purchase({ vendor: "example-domains", terms, instructions }), at });
			assert.ok(r.ok, JSON.stringify(r));
			assert.ok((await w.a.decide({ request: r.value.request, approver: w.role[r.value.approvers[0] as "gm"], outcome: { outcome: "approved", expires_at: w.purchase().expires_at as never }, at })).ok);
			assert.ok((await w.a.reserve({ request: r.value.request, at })).ok);
			assert.ok((await w.a.askOwner({ request: r.value.request, at })).ok);
		};
		await buy();
		// The weekly batch: exceptions of each kind, one older than 7 days, one with a long question.
		for (const [i, act, days] of [[1, "Confirm the search renewal the CEO escalated", 0], [3, "Open the backup vendor account: packet attached", 9], [4, "Confirm the storage plan change made in the provider portal", 1]] as const)
			await w.s.admin.query("insert into owner_exception (id, business, deadline, act, action_request, opened_at) values ($1, $2, now() + interval '7 days', $3, $4, now() - make_interval(days => $5))", [newId("owner_exception"), biz, act, requests[i]?.request, days]);
		const question = newId("owner_exception");
		await w.s.admin.query("insert into owner_exception (id, business, deadline, act, opened_at) values ($1, $2, now() + interval '7 days', 'Answer a question no role could', now())", [question, biz]);
		await w.s.admin.query("insert into consult (id, entity, business, task, asked_by, question, asked_at, asked_to, due_at, owner_exception) values ($1, $2, $3, $4, $5, $6, now(), $7, now() + interval '2 days', $8)", [newId("consult"), w.entity, biz, w.task, w.role.worker, "Do we offer a refund after the fourteenth day when the buyer says the download never worked? The terms do not say, and the support case waits.", w.role.owner, question]);
		// The company's objective in force, and the next quarter's, which waits on the owner.
		const objectives = delivery({ pool: w.s.control, tasks: { open: async () => assert.fail("no task opens here") }, policy: operating });
		for (const [statement, days, goals, approved] of [
			["Sell to the first strangers within the launch budget", 12, [["venture.orders", 0, 40], ["venture.contribution", 0, 125_000]], true],
			["Hold the first venture's refund rate down while Research settles six more hypotheses", 100, [["venture.refund_rate_bps", 900, 400], ["research.hypotheses_settled", 2, 8]], false],
		] as const) {
			const deadline = new Date(Date.now() + days * DAY).toISOString();
			const at = new Date().toISOString();
			const r = await objectives.propose({ entity: w.entity, by: w.role.ceo, level: "company", department: null, business: null, parent: null, statement, deadline, key_results: goals.map(([metric, baseline, target]) => ({ metric, baseline, target, deadline })), at });
			assert.ok(r.ok, JSON.stringify(r));
			if (approved) assert.ok((await objectives.approve({ entity: w.entity, objective: r.objective, by: w.role.owner, at })).ok);
		}
		// Two cases Compliance referred: a claim counsel decides, and a vendor's terms, which the owner does.
		const compliance = (await w.s.admin.query("select id from role where name = 'compliance'")).rows[0]?.id ?? (await w.s.admin.query("insert into role values ($1, null, 'compliance') returning id", [newId("role")])).rows[0].id;
		const cx = { entity: w.entity, policyVersion: (await w.s.admin.query("select id from policy_version where entity = $1 order by version desc limit 1", [w.entity])).rows[0].id, role: compliance, tz: "UTC" };
		for (const [reason, activity, to, asks] of [
			["advertising_claim", "A landing page that says the product cuts bookkeeping time in half", "counsel", "whether the study behind the claim is enough for an advertising claim to consumers in the United States"],
			["vendor_terms", "An account at Example Data, whose rows the first venture's report is built from", "owner", "the terms allow resale of derived work, and say nothing of automated access"],
		] as const) {
			const at = new Date().toISOString() as never;
			await caseTx(w.s.control, async (db) => {
				const k = await openCase(db, cx, biz as never, { reason, activity, authorities: ["16 C.F.R. Part 255"], affected: null, review_on: new Date(Date.now() + 90 * DAY).toISOString().slice(0, 10) }, at);
				await referCase(db, cx, k.case, { to, reason: asks }, at);
			});
		}
		const card = newId("owner_exception");
		await w.s.admin.query("insert into owner_exception (id, deadline, act, opened_at) values ($1, now() + interval '7 days', 'Raise the company card''s monthly limit', now())", [card]);
		await w.s.control.query("select append_event($1, 'owner.exception_opened', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3, null, null)", [newId("event"), w.entity, { owner_exception: card, card_backstop_cents: 500_000 }]);
		// The CEO's request for more of the owner's cash in the venture.
		const cash = newId("owner_exception");
		const answer = "Decide the CEO's request for more of your cash in this venture";
		await w.s.admin.query("insert into owner_exception (id, business, deadline, act) values ($1, $2, now() + interval '7 days', $3)", [cash, w.businesses[0], answer]);
		const ask = { proposal: 1, forecast: newId("forecast"), commitment_cents: 40_000, loss_cents: 12_000, concentration: "checked", downside_limit_cents: 50_000, concentration_limit_bps: 6_000, venture_committed_cents: 20_000, portfolio_committed_cents: 80_000, purpose: "A second search channel for the templates that already sell, three weeks at the price the first one paid for an order.", stop_condition: "Two weeks in a row in which an order costs more than $40 to win." };
		await w.s.control.query("select append_event($1, 'owner.exception_opened', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4, null, null)", [newId("event"), w.entity, w.businesses[0], { owner_exception: cash, act: answer, owner_capital: ask }]);
		// An idea's market test, which waits on the owner before its idea can be pitched.
		const trial = newId("owner_exception");
		const may = "Decide whether to test an idea on real customers, for up to $105.00";
		await w.s.admin.query("insert into owner_exception (id, business, deadline, act) values ($1, null, now() + interval '7 days', $2)", [trial, may]);
		const market_test = { experiment: newId("experiment"), idea: newId("idea"), hypothesis: "Bookkeepers with ten or more clients pay $49 a month for a service that chases receipts, at no more than $30 of advertising each.", pass_at_least: 6, window_days: 90, refund_policy: "Full refund within 30 days, no questions asked.", spend_ceiling_cents: 8_000, stack_cents: 2_500, max_cents: 10_500, false_fail_bps: 969, false_pass_bps: 956 };
		await w.s.control.query("select append_event($1, 'owner.exception_opened', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3, null, null)", [newId("event"), w.entity, { owner_exception: trial, act: may, market_test }]);
		// The CEO's proposal to sign a standing authorization for a plan's renewals.
		const proposed = newId("owner_exception");
		const act = "Decide the CEO's proposed standing authorization: purchase from example-hosting";
		const past = [58, 27].map((days) => ({ request: newId("action_request"), at: new Date(Date.now() - days * DAY).toISOString(), cents: 33_600, state: "succeeded" }));
		await w.s.admin.query("insert into owner_exception (id, business, deadline, act, opened_at) values ($1, $2, now() + interval '7 days', $3, now())", [proposed, biz, act]);
		await w.s.control.query("select append_event($1, 'owner.exception_opened', $2, $3, (select id from policy_version where entity = $2 order by version desc limit 1), $4, null, null)", [newId("event"), w.entity, biz, { owner_exception: proposed, act, standing: { kind: "purchase", business: biz, counterparty: "example-hosting", caps: { per_action_cents: 33_600, period_cents: 33_600, period_days: 30 }, conditions: [{ condition: "plan", period: "month", unit_cents: 2_800, min_term_months: 12 }], days: 90, reason: "The hosting plan renews on the same terms each month, and you approved each of the last two renewals within a day.", past: { requests: 2, cents: 67_200, missed: 1, instances: past } } }]);
		await w.s.admin.query("insert into owner_capital_limit (entity, field, value, set_by, title, set_at, reason) values ($1, 'downside_limit_cents', 150000, $2, 'ceo', now(), 'The spring launch needs more room for its low case than the launch default leaves it')", [w.entity, w.role.ceo]);

		// Results the owner accepts: one with a withheld customer field, one with none the console may show.
		const reported = async (task: string, role: string, kind: string, body: object) => {
			const id = newId("agent_run");
			const text = JSON.stringify(body);
			await w.s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [id, task, role, w.entity]);
			await w.s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, $3, $4, $5)", [id, task, kind, text, sha(text)]);
			return id;
		};
		const mail = await w.tasks.open({ type: "mail.inbound", entity: w.entity, business: biz as never, owner: w.role.gm, creator: null, input: {}, deadline: new Date(Date.now() + DAY).toISOString() as never });
		assert.ok(mail.ok);
		await reported(mail.task, w.role.gm, "mail.handled", { lead: "AAMkADM3NjQ1-change-of-address-with-a-long-unbroken-mail-identifier-0f2a9c4b7e1d", contact_change: { order: "ord-20261" }, requests: [], summary: "The customer asks to move receipts to a new address." });
		await reported(w.task, w.role.worker, "note.filed", { note: "Done by hand: the listing page was corrected." });

		// Staffing, the venture board, its metrics and the improvement items.
		await staffingFixture(w);
		await seed(w);
		await syncRegistry(w.s.control);
		for (const [type, level, runs, accepted, levelRuns] of [["gm.daily_review", "L1", 14, 12, 14], ["support.reply", "L2", 210, 205, 40], ["finance.match", "L3", 900, 899, 100]] as const) {
			await w.s.admin.query("insert into task_type (id, name, automation_level) values ($1, $2, 'per_business') on conflict (name) do nothing", [newId("task_type"), type]);
			await w.s.admin.query("insert into task_type_state (task_type, entity, business, level, runs, accepted, usage_bps, level_runs, level_accepted) select id, $2, $3, $4, $5, $6, 320, $7, $7 from task_type where name = $1 on conflict do nothing", [type, w.entity, biz, level, runs, accepted, levelRuns]);
		}
		const item = newId("improvement_item");
		await w.s.admin.query("insert into improvement_item (id, metric, entity, business, source, source_key, problem, evidence, proposed_change, filed_at) values ($1, 'loop.rejected_results', $2, $3, 'rejected_result', 'rejected/x', 'Support notes miss the refund rule: 4 of 20 were sent back', '[]', 'State the refund rule in the support playbook', $4)", [item, w.entity, biz, ago(9)]);
		await w.s.admin.query("insert into improvement_signal (item, entity, ref, usage_bps, at) values ($1, $2, 'x', 3, $3)", [item, w.entity, ago(9)]);
		await improvementControl({ pool: w.s.control, policy: operating.loop.improvement }).review({ entity: w.entity, planned: ago(8), at: ago(8) });

		// Provider logins that two businesses have accounts under.
		for (const [provider, business] of [["m365-mail", biz], ["m365-mail", other], ["stripe", other]]) await w.s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, $3, 'live') on conflict do nothing", [newId("connector"), business, provider]);
		// A proposal, and one a launch plan made whose secrets wait on the owner.
		const now = { entity: w.entity, at: new Date().toISOString() as Instant };
		await caseTx(w.s.control, (c) => propose(c, { ...now, role: w.role.gm }, biz as never, { provider: "example-crm", purpose: "keep the customer list with each customer's plan and renewal day", hours_saved_month: 6, saved_cents_month: 0, projected_use: "about 200 contacts a month", scopes: ["contacts.read"] }));
		await caseTx(w.s.control, async (c) => approveFromStep(c, { ...now, role: null }, biz as never, "sendgrid", (await c.query("select id from event order by seq desc limit 1")).rows[0].id));

		// The operating loop: a completed and a missed cycle, and two open alerts.
		for (const [loop, business, state] of [["reconcile.daily", null, "missed"], ["venture.daily_review", biz, "completed"], ["audit.verification", null, "completed"], ["subscription.daily_review", null, "completed"]] as const)
			await w.s.admin.query("insert into cycle_run (id, loop, entity, business, planned_at, state, output, reason, deadline, recorded_at) values ($1, $2, $3, $4, now(), $5, $6, $7, now(), now())", [newId("cycle_run"), loop, w.entity, business, state, state === "completed" ? {} : null, state === "missed" ? "output does not parse: venture.daily_report.tasks is string, not array" : null]);
		for (const [key, check, subject] of [["cycles/reconcile.daily", "cycles", "reconcile.daily has no completed run since its deadline passed"], ["feed/stale", "feed", "The bank feed is older than 24 hours"]] as const)
			await w.s.control.query("select append_event($1, 'watchdog.alert', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3, null, null)", [newId("event"), w.entity, { key, check, subject, state: "open", to: [{ title: "controller" }, { title: "owner" }] }]);

		// The office: tasks in two venture rooms and a shared one, in several states.
		const policy = (await w.s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id;
		const append = (type: string, task: string | null, role: string | null, payload: object, business: string | null) =>
			(type.startsWith("agent_run.") ? runner : w.s.control).query("select append_event($1, $2, $3, $4, $5, $6, $7, $8)", [newId("event"), type, w.entity, business, policy, { ...(task ? { task } : {}), ...payload }, role, task]);
		for (const [type, owner, business, then] of [
			["venture.daily_review", w.role.gm, biz, ["task.claimed", "agent_run.started"]],
			["support.reply_with_a_very_long_task_type_name", w.role.worker, biz, ["task.claimed", "task.waiting"]],
			["venture.refresh", w.role.gm, other, ["task.claimed"]],
			["finance.close", w.role.controller, null, ["task.claimed"]],
		] as const) {
			const task = newId("task");
			const tty = (await w.s.admin.query("insert into task_type (id, name, automation_level) values ($1, $2, 'manual') on conflict (name) do update set name = excluded.name returning id", [newId("task_type"), type])).rows[0].id;
			await w.s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, owner]);
			await append("task.created", task, owner, { task_type: type }, business);
			for (const e of then) await append(e, task, owner, {}, business);
			if (type === "venture.daily_review") await append("task.claimed", task, w.role.worker, {}, business);
		}

		// Audit: both chains written and verified, one effect the trail does not explain, and a stored transcript.
		const ctx = { db: job, store: fileStore(audit, { accounting: 2557, general: 365, "insights-activity-logs": 365, runs: 30 }), entity: w.entity };
		await writeSegments(ctx);
		await verifyAll(ctx);
		const feed: FeedSource = { connector: "processor", read: async () => ({ connector: "processor", effects: [{ connector: "processor", provider: "stripe", kind: "charge", ref: "ch_3QK9fixtureUnexplainedCharge", at: new Date().toISOString(), amount_cents: 900 }] }) };
		await reconcile(ctx, [feed], new Date(Date.now() - DAY), new Date());
		const transcript = `${JSON.stringify({ type: "user", text: "Close the books for the month and report any difference." })}\n${JSON.stringify({ type: "assistant", text: "The bank and ledger agree. ".repeat(12) })}\n`;
		const stored = newId("agent_run");
		await w.transcriptStore.create("runs", transcriptName(stored), Buffer.from(transcript));
		await w.s.admin.query("insert into agent_run (id, role, entity, finished_at, transcript_sha256) values ($1, $2, $3, now(), $4)", [stored, w.role.controller, w.entity, sha(transcript)]);

		// A message that waits on the owner, with its text.
		const letter = "Hi Ada,\n\nThank you for writing. Your spring pack is attached to the order page, and the link opens it for 30 days.\n\nWrite back if a file does not open, and we send you a new link the same day.\n\nLedgerline Templates";
		await w.s.admin.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, now())", [sha(letter), letter]);
		const message = newId("action_request");
		await w.s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'pending_approval')", [message, mail.task, w.role.gm, sha(message), { kind: "mail.send", entity: w.entity, business: biz, to: { customer: "cus_long_unbroken_customer_identifier_0f2a9c4b7e1d" }, data: ["customer_personal", "business_internal"], purpose: { transactional: { order: "in_1QxLongInvoiceIdentifier0f2a9c4b7e1d" } }, body_sha256: sha(letter), recipient_sha256: sha("x"), in_pattern: true, thread: null, contact: "4", expires_at: new Date(Date.now() + DAY).toISOString() }]);
		await w.s.admin.query("insert into approval_hop (action_request, hop, approvers, reason) values ($1, 1, '{owner}', 'routed')", [message]);

		const page = await signedIn(w);
		const see = seer(w, page);
		await see("cash", "/");
		await see("approvals", "/approvals");
		await see("approvals-open", "/approvals", () => run(page, "for (const d of document.querySelectorAll('.inbox details')) d.open = true"));
		await see("batch", "/batch");
		await see("batch-objective-drop", "/batch", async () => {
			await page.locator("#company-objective .reject > summary").first().click();
			await page.locator("#company-objective .reject[open] textarea").first().fill("No venture sells yet, so aim at settled tests before revenue.");
		});
		await see("batch-open", "/batch", () => run(page, "for (const d of document.querySelectorAll('.batch details')) d.open = true"));
		// One item opens at a time, so each kind of form is a state of its own.
		for (const [name, has] of [["question", ":has(textarea[name=answer])"], ["test", ":has(select[name=test_outcome])"], ["card", ":has(input[name=card_limit])"], ["case", ":has(select[name=case_outcome]):not(:has(.checks))"], ["terms", ":has(.checks)"], ["proposal", ":has(form.propose)"], ["capital", ":has(select[name=capital_outcome])"], ["purchase", ":has(select[name=hand_outcome])"]] as const)
			await see(`batch-${name}`, "/batch", () => run(page, `document.querySelector(${JSON.stringify(`.batch details${has}`)}).open = true`));
		await see("batch-proposal-sign", "/batch", async () => {
			await run(page, "document.querySelector('.batch details:has(form.propose)').open = true");
			await page.locator("form.propose button").first().click();
			await page.getByRole("button", { name: "Sign with passkey" }).waitFor();
		});
		await see("batch-limit-sign", "/batch", async () => {
			await page.getByLabel("New value").fill("2500");
			await page.getByLabel("Reason").fill("Room for the spring launch");
			await page.getByRole("button", { name: "Review and sign" }).click();
			await page.getByRole("button", { name: "Sign with passkey" }).waitFor();
		});

		await see("results", "/results");
		await see("results-reject", "/results", async () => {
			await page.locator(".reject > summary").first().click();
			await page.locator(".reject[open] textarea").first().fill("The reply leaves out the refund rule, so the customer will ask again.");
		});
		await see("results-shown", "/results", async () => {
			await page.getByRole("button", { name: /^Show the withheld/ }).first().click();
			await page.locator(".banner.done").waitFor();
		});

		await see("ventures", "/ventures");
		await see("venture-board", `/ventures/${biz}`);
		await see("venture-table", `/ventures/${biz}?view=table`);
		await see("venture-other", `/ventures/${other}`);
		await see("task-types", "/task-types");
		await see("task-types-open", "/task-types", () => run(page, "for (const d of document.querySelectorAll('#improvements details')) d.open = true"));
		await see("task-types-refused", "/task-types", async () => {
			await run(page, "document.querySelector('#improvements details').open = true");
			await submit(page, "#improvements form");
			await page.locator(".banner.refused").waitFor();
		});
		await see("staffing", "/staffing");
		await see("loop", "/loop");

		await see("office", "/office");
		const desk = (await run(page, "document.querySelector('[data-desk-box]')?.dataset.deskBox")) as string;
		await see("office-desk", `/office?desk=${encodeURIComponent(desk)}`);

		await see("audit", "/audit");
		await see("transcript", "/audit", async () => {
			await run(page, `document.querySelector('input[name=run][value="${stored}"]').closest('form').querySelector('input[name=reason]').value = 'Checking the month close'`);
			await run(page, `(() => { const f = document.querySelector('input[name=run][value="${stored}"]').closest('form'); setTimeout(() => f.submit()); })()`);
			await page.locator("pre.transcript").waitFor();
		});
		// An audit hold in force: the chain verifies again, then it is broken, then the owner releases the hold.
		await w.s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by) values ($1, 'entity', $2, 'audit', 'fixture')", [newId("hold"), w.entity]);
		await see("audit-held", "/audit");
		await job.query("select append_event($1, 'audit.chain_broken', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [newId("event"), w.entity, { chain: "general", seq: 2, reason: "hash_mismatch" }]);
		await see("audit-broken", "/audit");
		await see("audit-released", "/audit", async () => {
			await page.getByRole("button", { name: "Release the audit hold" }).click();
			await page.locator(".banner.done").waitFor();
		});

		await see("accounts", "/accounts");
		await see("accounts-revoke", "/accounts", async () => {
			const form = page.locator("#connectors tr:has(.pill:not(.warn)) details:has(form)").first();
			await form.locator("summary").click();
			await form.locator("textarea").fill("Its restricted key was pasted into a support reply");
		});
		await see("accounts-revoked", "/accounts", async () => {
			const form = page.locator("#connectors tr:has(.pill:not(.warn)) details:has(form)").first();
			await form.locator("summary").click();
			await form.locator("textarea").fill("Its restricted key was pasted into a support reply");
			await form.locator("button").click();
			await page.locator(".banner.done").waitFor();
		});
		await see("accounts-said", "/accounts", async () => {
			await page.getByRole("button", { name: "I can recover the Microsoft 365 login" }).click();
			await page.locator(".banner.done").waitFor();
		});
		await see("accounts-price", "/accounts", async () => {
			await run(page, "for (const d of document.querySelectorAll('#vendors details')) d.open = d === document.querySelector('#vendors details')");
			const form = page.locator("#vendors details form").first();
			await form.locator("input[name=amount]").fill("29.00");
			await form.locator("input[name=source]").fill("https://billing0.example.com/pricing");
		});
		await see("accounts-refused", "/accounts", async () => {
			const form = 'form[action="/accounts/vendor"]';
			await run(page, `(() => { const f = document.querySelector('${form}'); f.elements.merchant.value = 'Example'; f.elements.vendor.value = 'example-new'; f.elements.checkout_domain.value = 'billing.example.com'; f.elements.payment_ref.value = '4111111111111111'; })()`);
			await submit(page, form);
			await page.locator(".banner.refused").waitFor();
		});

		await see("statement", "/statement");
		const csv = join(audit, "statement.csv");
		writeFileSync(csv, "Date,Description,Amount,Status\n2026-11-03,PAPER SUPPLY CO ACH WITHDRAWAL REF 0009912877 MONTHLY ORDER,-4.50,Posted\n2026-11-04,PENDING HOLD,-1.00,Pending\n2026-11-05,UNKNOWN CREDIT,2.00,Posted\n");
		await see("statement-deposit", "/statement", async () => {
			await page.getByLabel("Amount, dollars").fill("500");
			await page.getByLabel("Day you send it").fill(new Date().toISOString().slice(0, 10));
			await page.getByLabel("Sender's name, as your bank prints it").fill("Example Owner");
			await page.getByRole("button", { name: "Record deposit" }).click();
			await page.locator(".banner.done").waitFor();
		});
		await see("statement-imported", "/statement", async () => {
			await page.locator('input[type="file"]').setInputFiles(csv);
			await page.getByRole("button", { name: "Upload statement" }).click();
			await page.locator(".statement-result").waitFor();
		});
		await see("statement-refused", "/statement", async () => {
			writeFileSync(csv, "When,What,How much\n2026-11-03,PAPER SUPPLY CO,-4.50\n");
			await page.locator('input[type="file"]').setInputFiles(csv);
			await page.getByRole("button", { name: "Upload statement" }).click();
			await page.locator(".statement-result").waitFor();
		});

		await see("permissions", "/permissions");
		await see("permissions-sign", "/permissions", async () => {
			await page.getByRole("button", { name: /^Review and sign all/ }).click();
			await page.getByRole("button", { name: "Sign with passkey" }).waitFor();
		});
		await see("permissions-take-back", "/permissions", async () => {
			await page.getByRole("button", { name: /^Take back what/ }).first().click();
			await page.getByRole("button", { name: "Sign with passkey" }).waitFor();
		});

		await see("standing", "/standing");
		const draft = async () => {
			await page.getByLabel("Counterparty").fill("example-hosting");
			await page.getByLabel("Per-action cap, dollars").fill("40");
			await page.getByLabel("Period cap, dollars").fill("120");
		};
		await see("standing-filled", "/standing", draft);
		await see("standing-refused", "/standing", async () => {
			await draft();
			await run(page, "document.querySelector('[name=days]').value = '0'");
			await submit(page, 'form[action="/standing/draft"]');
			await page.locator(".banner.refused").waitFor();
		});
		await see("standing-sign", "/standing", async () => {
			await draft();
			await page.getByRole("button", { name: "Review and sign" }).click();
			await page.getByRole("button", { name: "Sign with passkey" }).waitFor();
		});
		await sign(w, page, "/standing/sign");
		await see("standing-signed", null);

		await see("decisions", "/decisions");
		await see("decisions-refused", "/decisions", async () => {
			await page.locator("#document").fill("{ not json");
			await page.getByRole("button", { name: "Review and sign" }).click();
			await page.locator(".banner.refused").waitFor();
		});
		await page.goto(`${w.base}/decisions`);
		await page.locator("#document").fill(JSON.stringify(Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: `as the charter says for ${id}`, decided_on: "2026-11-30", review_on: "2027-11-30" }])), null, 2));
		await page.getByRole("button", { name: "Review and sign" }).click();
		await page.getByRole("button", { name: "Sign with passkey" }).waitFor();
		measured += await measure(page, "decisions-sign", found);
		await sign(w, page, "/decisions/sign");
		await see("decisions-signed", null);

		await see("policy", "/policy");
		const doc = JSON.parse(await page.inputValue("#document"));
		await see("policy-refused", null, async () => {
			await page.locator("#document").fill(JSON.stringify({ ...doc, free_cash_shares_bps: { ...doc.free_cash_shares_bps, pilot: 4999 } }, null, 2));
			await page.getByRole("button", { name: "Preview" }).click();
			await page.locator(".banner.refused").waitFor();
		});
		const lower = { ...doc, single_action_limits: Object.fromEntries(Object.entries(doc.single_action_limits as Record<string, object>).map(([k, v]) => [k, { ...v, max_cents: k === "owner" ? 20_000_000 : 500 }])) };
		await see("policy-preview", "/policy", async () => {
			await page.locator("#document").fill(JSON.stringify(lower, null, 2));
			await page.getByRole("button", { name: "Preview" }).click();
			await page.getByRole("button", { name: "Sign with passkey" }).waitFor();
		});
		await see("policy-waiting", null, async () => {
			await run(page, "navigator.credentials.get = () => new Promise(() => {})");
			await page.getByRole("button", { name: "Sign with passkey" }).click();
			await page.getByText("Confirm with your passkey").waitFor();
		});
		await sign(w, page, "/policy/publish");
		await see("policy-published", null);

		await see("passkey", "/passkey");
		// A second passkey, so the list has two rows, then the line a waiting prompt puts beside a button.
		assert.ok((await w.a.enrollPasskey(w.operatorSigns(softPasskey("localhost", w.base, w.entity).record))).ok);
		await see("passkey-two", "/passkey", async () => {
			await run(page, "navigator.credentials.get = () => new Promise(() => {})");
			await page.getByRole("button", { name: "Remove", exact: true }).first().click();
			await page.getByText("Confirm with your passkey").waitFor();
		});

		// Stops last, so only the pages below carry the stop banner.
		await see("cash-stopped", "/", async () => {
			await page.getByRole("button", { name: `Stop ${w.names[1]}` }).click();
			await page.locator(".banner.done").waitFor();
			await page.getByRole("button", { name: "Stop the entity" }).click();
			await page.locator(".banner.done").waitFor();
		});
		await see("cash-stopped-again", "/", async () => {
			await page.getByRole("button", { name: "Stop the entity" }).click();
			await page.locator(".banner").first().waitFor();
		});
		// The Controller's and Compliance's holds, and the audit's, on the Cash page, then one released.
		await w.s.admin.query("insert into hold (id, scope, scope_ref, class, kind, placed_by) values ($1, 'entity', $4, 'treasury', null, 'fixture'), ($2, 'action_class', $5, 'compliance', 'purchase', 'fixture'), ($3, 'entity', $4, 'audit', null, 'fixture')", [
			newId("hold"),
			newId("hold"),
			newId("hold"),
			w.entity,
			w.businesses[1],
		]);
		await see("cash-held", "/");
		await see("cash-hold-released", "/", async () => {
			await page.getByRole("button", { name: "Release the treasury hold on the entity" }).click();
			await page.locator(".banner.done").waitFor();
		});
		await see("batch-stopped", "/batch");
		await see("approvals-stopped", "/approvals");
		await see("approvals-approved", "/approvals", async () => {
			await page.locator(`tr[id="${requests[0]?.request}"] button[value="rejected"]`).click();
			await page.locator(".banner").nth(1).waitFor();
		});
	} finally {
		await job.end();
		await runner.end();
		await w.close();
		rmSync(audit, { recursive: true, force: true });
	}
}

// A company with no rows but its two businesses and no passkey: every list's empty state, and what a page says when
// nothing can sign.
async function bare(): Promise<void> {
	const w = await harness("pages_bare", { enrolled: false });
	try {
		const signin = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 })).newPage();
		await signin.goto(`${w.base}/`);
		measured += await measure(signin, "signin", found);
		await signin.goto(`${w.base}/auth/callback?error=access_denied`);
		measured += await measure(signin, "signin-failed", found);
		const page = await signedIn(w);
		const see = seer(w, page);
		for (const path of ["approvals", "batch", "results", "task-types", "staffing", "loop", "office", "audit", "statement", "standing", "decisions", "passkey", "ventures"]) await see(`empty-${path}`, `/${path}`);
		await see("empty-venture", `/ventures/${w.businesses[1]}`);
		await see("unenrolled-sign", "/permissions", async () => {
			await page.getByRole("button", { name: /^Review and sign all/ }).click();
			await page.locator(".banner.refused").waitFor();
		});
	} finally {
		await w.close();
	}
}

try {
	await rich();
	await bare();
} finally {
	await browser.close();
}
console.log(`${measured} page states measured`);
for (const line of found) console.log(line);
assert.equal(found.length, 0, `${found.length} places break the clear-space rule, listed above`);
