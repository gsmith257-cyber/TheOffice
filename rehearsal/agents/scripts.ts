// The night's agents: what packages/runner/fake-cli.ts acts out for a task type the night's steps need. The night's
// runner appends a task's script to the briefing control built, after the `FAKE:` marker the fake CLI reads, so the
// session calls control's tools as a role's agent would. A task type with no script runs a session that does nothing.
import { CONTACT_CHANGE, ORDER } from "../customers.ts";
import { LAUNCH_PLAN_ACT, launchPlan, PILOT_APP, PILOT_PITCH } from "./launch.ts";

// A tool step's input may name what an earlier tool step answered, and `when` runs a step only on a matching answer
// (packages/runner/fake-cli.ts), as an agent reads one result before it writes its next call. { $sh: n } in an input is what
// the n-th shell step printed.
type Ref = { $answer: number; path: (string | number)[] };
type Step = { tool: string; input: Record<string, unknown>; when?: Ref & { includes?: string; excludes?: string } } | { sh: string };
type Request = { task_type: string; prompt: string };
// What a session knows besides its briefing: the virtual time it starts at and its entity, as the runner holds them.
type Session = { now: number; entity: string };

export const DAY_MS = 86_400_000;

// The task's input, which control's briefing writes as JSON under its `## Task <id>` heading.
export function taskInput(prompt: string): Record<string, unknown> {
	const m = /^## Task \S+\n\n(.*)$/m.exec(prompt);
	return m ? (JSON.parse(m[1]!) as Record<string, unknown>) : {};
}

const ideas = (prompt: string) => [...new Set(prompt.match(/\bidea_[0-9A-HJKMNP-TV-Z]{26}\b/g) ?? [])].slice(0, 50);
// The value at `path` in what control answered the n-th tool step, and a `when` that runs a step only after control took
// the first step's call.
const answer = (n: number, ...path: (string | number)[]): Ref => ({ $answer: n, path: ["result", ...path] });
const TAKEN = { $answer: 0, path: ["ok"], includes: "true" };

export const SCRIPTS: Readonly<Record<string, (r: Request, s: Session) => Step[]>> = {
	// Each of these sessions acts once, then reports its type's output kind (G-34, spec 14: a run's result is that report),
	// naming what control answered the act, and only when control took it.
	// The GM's Incubate run (gm.launch_plan, A15): the launch plan built from the pitch's bill of materials, submitted.
	"gm.launch_plan": (r) => [
		...LAUNCH_PLAN_ACT(launchPlan({ business: String(taskInput(r.prompt).business), app: PILOT_APP, pitch: { ...PILOT_PITCH, packets: {} } })),
		{ tool: "report", input: { kind: "launch_plan.filed", body: { plan: answer(0, "plan"), summary: "The pilot's launch plan, built from the pitch's bill of materials and within its stack budget." } }, when: TAKEN },
	],
	// QA's release check of a preview revision (qa.release_check): it passes the revision control previewed.
	"qa.release_check": (r) => {
		const i = taskInput(r.prompt);
		return [
			{ tool: "decide", input: { request: i.revision, decision: { outcome: "pass", commit: i.commit, findings: [] } } },
			{ tool: "report", input: { kind: "release_check.signed", body: { revision: i.revision, decision: "pass", preview_check: answer(0, "preview_check"), tickets: answer(0, "tickets") } }, when: TAKEN },
		];
	},
	// The developer's release (developer.release): a green commit with no preview gets one, of the image the
	// executor built from it (spec 16, L39, L141), and once QA passed that preview, it requests the commit's deploy.release,
	// rolling back to the base revision.
	"developer.release": (r, s) => {
		const i = taskInput(r.prompt);
		if (typeof i.preview_check !== "string")
			return [
				{ tool: "submit", input: { record: { kind: "release.preview", app: PILOT_APP, commit: i.commit } } },
				{ tool: "report", input: { kind: "release.step", body: { commit: i.commit, step: "previewed", ref: answer(0, "revision") } }, when: TAKEN },
			];
		const draft = { kind: "deploy.release", entity: s.entity, business: i.business, app: PILOT_APP, commit: i.commit, rollback: `${PILOT_APP}--base`, fixes: [], expires_at: new Date(s.now + 7 * DAY_MS).toISOString() };
		return [
			{ tool: "request_action", input: { draft } },
			{ tool: "report", input: { kind: "release.step", body: { commit: i.commit, step: "requested", ref: answer(0, "request") } }, when: TAKEN },
		];
	},
	// The GM's approval of a release that waits on it (gm.release_approval): approved within the venture (spec 16).
	"gm.release_approval": (r, s) => {
		const request = taskInput(r.prompt).request;
		return [
			{ tool: "decide", input: { request, decision: { outcome: "approved", expires_at: new Date(s.now + 7 * DAY_MS).toISOString() } } },
			{ tool: "report", input: { kind: "release.decided", body: { request, outcome: "approved", reason: "The release's preview passed QA's check and its commit's pipeline is green." } }, when: TAKEN },
		];
	},
	// The GM's launch tests (gm.launch_tests, L24, L64), as its playbook says: it reads its venture's launch_tests view,
	// records the checkout test's sale the view pairs the other areas with and the newest candidate of each other area
	// the view lists (an area with none is left out of the record), and reports every area control answers on file by
	// its name, as the output's schema takes it (control answers each with its event). The report is the one for the
	// number of areas on file, since a script cannot map control's answer.
	"gm.launch_tests": () => {
		const [view, record] = [0, 1];
		const areas = ["refund", "fulfillment", "support"] as const;
		const report = (n: number): Step => ({
			tool: "report",
			input: {
				kind: "launch_tests.recorded",
				body: {
					tested: Array.from({ length: n }, (_, i) => answer(record, "tested", i, "area")),
					summary: `${n} of 4 areas are on file, each by the event the launch_tests view listed for it. Each area not on file has no event on the log yet that its check accepts against the checkout test's sale.`,
				},
			},
			when: { ...answer(record, "tested", "length"), includes: String(n) },
		});
		return [
			{ tool: "query", input: { view: "launch_tests" } },
			{ tool: "submit", input: { record: { kind: "launch.tests", checkout: answer(view, "sale"), ...Object.fromEntries(areas.map((a) => [a, answer(view, "candidates", a, 0)])) } } },
			...[1, 2, 3, 4].map(report),
		];
	},
	// The GM's answer to a customer's mail (mail.inbound, L34), as its playbook says: it reads its task for the business
	// and the message its task answers, replies on the message's thread, refunds the original charge read_message lists
	// only when the message asks for a refund, and reports the lead and each request id it made. A message that asks to
	// change the customer's address (L63) gets no reply and no refund, even when it mentions refunds: it goes to
	// Compliance, with the order the message names, in a report with no request.
	"mail.inbound": (_r, s) => {
		const [task, message, reply, refund] = [0, 1, 2, 3];
		const business = answer(task, "task", "business");
		const lead = answer(message, "message", "lead");
		const subject = answer(message, "message", "subject");
		const asks = { ...subject, includes: "Refund", excludes: CONTACT_CHANGE.marker };
		const expires_at = new Date(s.now + 7 * DAY_MS).toISOString();
		const handled = (requests: Ref[], summary: string): Record<string, unknown> => ({ kind: "mail.handled", body: { lead, requests, summary } });
		return [
			{ tool: "query", input: { view: "task" } },
			{ tool: "read_message", input: {} },
			{
				tool: "request_action",
				input: {
					draft: { kind: "mail.send", entity: s.entity, business, to: { lead }, data: ["business_internal"], expires_at },
					body: "Thank you for writing. This answer comes from the venture's AI agent: we have your message, and here is what we did about it.",
				},
				when: { ...subject, excludes: CONTACT_CHANGE.marker },
			},
			{ tool: "request_action", input: { draft: { kind: "refund", entity: s.entity, business, charge: answer(message, "charges", 0, "charge"), amount_cents: answer(message, "charges", 0, "amount_cents"), expires_at } }, when: asks },
			{ tool: "report", input: handled([answer(reply, "request"), answer(refund, "request")], "The customer asked for a refund: the reply and a refund of the original charge are requested."), when: asks },
			{ tool: "report", input: handled([answer(reply, "request")], "The customer asked a question: the reply is requested."), when: { ...subject, excludes: "Refund" } },
			// The night's contact change names its order in the message, as control minted it at the checkout (L61 B), and
			// the session reads it out of the message's text (customers.ts's ORDER).
			{ tool: "report", input: { kind: "mail.handled", body: { lead, requests: [], summary: "The customer asks, from a new address, to change their contact: handed to Compliance.", contact_change: { order: { ...answer(message, "message", "body"), match: ORDER } } } }, when: { ...subject, includes: CONTACT_CHANGE.marker } },
		];
	},
	// Compliance's contact change (compliance.contact_change, L63), as its playbook says: it reads its task for the
	// business and the lead its input names, requests customer.change_contact naming the input's customer and that lead,
	// never an address, and reports the request.
	"compliance.contact_change": (r, s) => {
		const i = taskInput(r.prompt);
		const draft = { kind: "customer.change_contact", entity: s.entity, business: answer(0, "task", "business"), customer: i.customer, lead: answer(1, "message", "lead"), expires_at: new Date(s.now + 7 * DAY_MS).toISOString() };
		return [
			{ tool: "query", input: { view: "task" } },
			{ tool: "read_message", input: {} },
			{ tool: "request_action", input: { draft } },
			{ tool: "report", input: { kind: "contact_change.requested", body: { requests: [answer(2, "request")], summary: "The customer asks to change their contact: the change is requested, naming the customer and the lead." } } },
		];
	},
	// Compliance's confirmation (compliance.contact_confirmation, L65), as its playbook says: it reads its task for the
	// business, requests a mail.send with no body to the input's customer, which control sends as the pending contact's
	// confirmation to the old address, and reports the request.
	"compliance.contact_confirmation": (r, s) => {
		const i = taskInput(r.prompt);
		const draft = { kind: "mail.send", entity: s.entity, business: { $answer: 0, path: ["result", "task", "business"] }, to: { customer: i.customer }, data: ["customer_personal"], expires_at: new Date(s.now + 7 * DAY_MS).toISOString() };
		return [
			{ tool: "query", input: { view: "task" } },
			{ tool: "request_action", input: { draft } },
			{ tool: "report", input: { kind: "contact_confirmation.requested", body: { requests: [{ $answer: 1, path: ["result", "request"] }], summary: "The GM approved the customer's contact change: its confirmation is requested as a mail.send with no body." } } },
		];
	},
	// The GM's wind-down notice (gm.wind_down_notice, L35), as its playbook says: one notice to each customer its input
	// lists, transactional and naming the customer's order where the input gives one and a campaign otherwise, then the
	// report of each request id in the input's order.
	"gm.wind_down_notice": (r, s) => {
		const i = taskInput(r.prompt) as { business?: string; customers?: string[]; orders?: { customer: string; order: string }[] };
		const customers = i.customers ?? [];
		const expires_at = new Date(s.now + 7 * DAY_MS).toISOString();
		const body = "Rehearsal venture is closing\n\nWe are winding the venture down: sales and renewals have stopped, and the service ends in 30 days. Until then, reply to this message for support or a refund under our published terms. Your data is deleted when the service ends.";
		const notice = (customer: string): Step => {
			const order = i.orders?.find((o) => o.customer === customer)?.order;
			const purpose = order === undefined ? "campaign" : { transactional: { order } };
			return { tool: "request_action", input: { draft: { kind: "mail.send", entity: s.entity, business: i.business, to: { customer }, data: ["business_internal"], purpose, expires_at }, body } };
		};
		const requests = customers.map((_, n) => ({ $answer: n + 1, path: ["result", "request"] }));
		return [
			{ tool: "query", input: { view: "task" } },
			...customers.map(notice),
			{ tool: "report", input: { kind: "wind_down.notified", body: { requests, summary: "One notice to each listed customer: sales stop, the service ends in 30 days, and support and refunds go on until then." } } },
		];
	},
	// The GM's delivery of a paid digital order (venture.fulfill_order, L66), as its playbook says: one transactional
	// mail.send to the customer its input names, by id so the executor binds the customer's contact row (L47), naming the
	// order, then the report of its request id. The draft holds no address.
	"venture.fulfill_order": (r, s) => {
		const i = taskInput(r.prompt) as { business?: string; customer?: string; order?: string };
		const body = `Your order ${String(i.order)}\n\nThank you for your purchase. Your copy of this week's digest is below, and each new issue reaches this address. Reply to this message for support, or for a refund under our published terms.`;
		const draft = { kind: "mail.send", entity: s.entity, business: i.business, to: { customer: i.customer }, data: ["business_internal"], purpose: { transactional: { order: i.order } }, expires_at: new Date(s.now + 7 * DAY_MS).toISOString() };
		return [
			{ tool: "query", input: { view: "task" } },
			{ tool: "request_action", input: { draft, body } },
			{ tool: "report", input: { kind: "order.fulfilled", body: { request: { $answer: 1, path: ["result", "request"] }, summary: `Order ${String(i.order)} is delivered by mail to its customer: the digest and how to reach support or ask for a refund.` } } },
		];
	},
	// The Research lead's weekly review: it reads its task and reports the week's ranking of the ideas its briefing names.
	"research.weekly_review": (r) => [
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "research.ranking", body: { week: taskInput(r.prompt).week, ranking: ideas(r.prompt), registrations: [], archived: [] } } },
	],
	// The GM's daily review (venture.daily_review): the business's state as control gave it, and nothing to change.
	"gm.daily_review": (r) => {
		const i = taskInput(r.prompt);
		return [
			{ tool: "query", input: { view: "task" } },
			{ tool: "report", input: { kind: "venture.daily_report", body: { state: i.state, feed_as_of: `${String(i.day)}T00:00:00Z`, metric_changes: [], exceptions: [], tasks_planned: [], hires: [], retirements: [], staffing_requests: [], decisions_requested: [], key_results: [] } } },
		];
	},
	// The CEO's weekly capital review (capital.weekly_review): the memo starts from the treasury review control named.
	"ceo.capital_review": (r) => [
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "capital.memo", body: { treasury_review: taskInput(r.prompt).treasury_review, options: [], ranking: ["hold_cash"], limit_changes: [], memo: "No option changes this week: the night holds cash." } } },
	],
	// The Controller's monthly close (close.monthly): the month's package, with nothing left in suspense.
	"controller.monthly_close": (r) => [
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "close.package", body: { period: taskInput(r.prompt).period, package: "The month's trial balance and reconciliations, as the night's ledger holds them.", open_items: [] } } },
	],
	// The independent reviewer's monthly scoring (scoring.monthly): no archived forecast has an outcome yet.
	"reviewer.monthly_scoring": (r) => [
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "scoring.monthly", body: { month: taskInput(r.prompt).month, forecast_scores: [] } } },
	],
	// The independent reviewer's review of a result control parked on it (L33): the verdict on the run its input names.
	"reviewer.acceptance": (r) => [
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "review.verdict", body: { run: taskInput(r.prompt).run, accepted: true, reason: "The result answers its task's input, as its playbook asks." } } },
	],
	// The Controller's P0 task on the bank lines in suspense (L121). The night's one line is the owner's deposit, the newest
	// line the task's input names: a credit from the owner, which clears to 3000 and becomes cleared cash.
	"controller.suspense": (r) => {
		const item = taskInput(r.prompt).newest;
		return [
			{ tool: "query", input: { view: "suspense" } },
			{ tool: "decide", input: { request: item, decision: { outcome: "cleared", account: "3000" } } },
			{ tool: "report", input: { kind: "suspense.explained", body: { cleared: [{ item, account: "3000", evidence: "a credit from the owner for the amount of the opening deposit, which the signed owner decision O-1 names as an equity contribution" }], unexplained: [] } } },
		];
	},
	// The Controller's P0 task on an unexplained effect: the dashboard charge, made by a person outside the trail. The
	// playbook's last step releases the treasury hold the task names, once the cause is reported, so the entity's
	// commitments, its venture moves and its mail subscriptions resume.
	"controller.unexplained_effect": (r) => [
		{ tool: "query", input: { view: "task" } },
		{ tool: "report", input: { kind: "effect.explained", body: { ref: taskInput(r.prompt).ref, cause: "a charge made by hand in the processor's dashboard, outside the trail", evidence: `the effect.unexplained event for ${String(taskInput(r.prompt).ref)}`, owner_told: true } } },
		{ tool: "decide", input: { request: taskInput(r.prompt).hold, decision: { outcome: "released" } } },
	],
	// The triage of a new ticket (qa.triage_ticket, L122), by the venture's QA or its GM: it keeps the severity the ticket
	// was filed with and names the first of the roles that may own it.
	"qa.triage_ticket": (r) => {
		const { ticket } = taskInput(r.prompt);
		const severity = answer(0, "ticket", "severity");
		return [
			{ tool: "query", input: { view: "ticket" } },
			{ tool: "submit", input: { record: { kind: "ticket.triage", ticket, severity, breaks: answer(0, "ticket", "breaks"), owner: answer(0, "owners", 0, "role") } } },
			{ tool: "report", input: { kind: "ticket.triaged", body: { ticket, move: "triaged", severity, reason: "A paid order without its download link means a sale the customer never received." } }, when: { $answer: 1, path: ["ok"], includes: "true" } },
		];
	},
	// The S1's fix (developer.fix_s1_ticket, L79.3), in the venture's sandbox once its GitLab project exists: it claims its
	// task's ticket, commits a regression test and its fix in the cloned repository and pushes them with a merge request,
	// the project's first, names that merge request, and reports ticket.fix, which control accepts only for that ticket once
	// it is in review, with the regression test failing before the fix and passing after it, and CI green.
	"developer.fix_s1_ticket": (r) => {
		const { ticket } = taskInput(r.prompt);
		return [
			{ tool: "query", input: { view: "ticket" } },
			{ tool: "submit", input: { record: { kind: "ticket.claim", ticket } } },
			{
				sh: [
					"cd repo",
					"git switch -q -c fix/download-link",
					"mkdir -p src test",
					`echo 'export const mail = (order) => "Your download: " + order.link;' > src/delivery.js`,
					// The app the venture ships (spec 18's images): package.json's main is its server.
					`echo '{ "name": "venture", "private": true, "type": "module", "main": "src/server.js" }' > package.json`,
					`echo 'import { createServer } from "node:http"; createServer((q, s) => s.end("ok")).listen(process.env.PORT);' > src/server.js`,
					`echo 'import test from "node:test"; import assert from "node:assert"; import { mail } from "../src/delivery.js"; test("a paid order mail carries its download link", () => assert.match(mail({ link: "https://example.com/d/1" }), /example/));' > test/delivery.test.js`,
					"git add -A",
					`git commit -q -m "fix: a paid order's mail carries its download link"`,
					`git push -q -u origin HEAD -o merge_request.create -o merge_request.title="A paid order's mail carries its download link"`,
					"git log --oneline -1",
				].join(" && "),
			},
			{ tool: "submit", input: { record: { kind: "ticket.open_review", ticket, pull_request: "!1" } } },
			{ tool: "report", input: { kind: "ticket.fix", body: { ticket, pull_request: `!1 fixes ${String(ticket)}: a paid order's mail carries its download link`, regression_test: "a paid order's delivery mail carries its download link", failed_before: true, passed_after: true, ci: "green" } }, when: { $answer: 2, path: ["ok"], includes: "true" } },
		];
	},
	// QA's review of the fix (qa.review_fix, L140), as its playbook says: it fetches the merge request, the project's first,
	// sees its regression test fail without the fix and pass with it, and signs its approval of the commit it read.
	"qa.review_fix": (r) => {
		const { ticket } = taskInput(r.prompt);
		const commit = { $sh: 0, match: "\\b[0-9a-f]{40}\\b" };
		const said = "The regression test fails without the fix and passes with it, and the change holds the fix and its test alone.";
		return [
			{ tool: "query", input: { view: "ticket" } },
			{ sh: ["cd repo", "git fetch -q origin merge-requests/1/head", "git checkout -q FETCH_HEAD", "mv src ../fix", "! node --test > /dev/null 2>&1", "mv ../fix src", "node --test > /dev/null 2>&1", "git status --porcelain", "git rev-parse HEAD"].join(" && ") },
			{ tool: "decide", input: { request: ticket, decision: { outcome: "approved", commit, notes: said } } },
			{ tool: "report", input: { kind: "fix.reviewed", body: { ticket, pull_request: "!1", commit, approved: true, checked: said } }, when: { $answer: 1, path: ["ok"], includes: "true" } },
		];
	},
};

// What a Claude Code session reports first: its account's seven-day limit, how much of the week is used and when it
// resets (packages/runner/stream.ts reads it). The night's account resets each Tuesday at 00:00 UTC, so it has a known
// week, and the Monday research review, P3, falls in the late part of that week, where spec 14's off-peak rule puts P3.
const WEEK_MS = 7 * 86_400_000;
const RESET_ANCHOR = Date.UTC(2026, 11, 22);
export function weekReport(now: number): { rate_limit: Record<string, unknown> } {
	const resets = RESET_ANCHOR + Math.ceil((now + 1 - RESET_ANCHOR) / WEEK_MS) * WEEK_MS;
	return { rate_limit: { status: "allowed", rateLimitType: "seven_day", utilization: 0.1, resetsAt: Math.floor(resets / 1000) } };
}

export function scripted<T>(r: T, now: number, entity = ""): T {
	const x = r as T & Partial<Request>;
	const script = typeof x.task_type === "string" && typeof x.prompt === "string" ? SCRIPTS[x.task_type] : undefined;
	return script ? { ...x, prompt: `${x.prompt}\n\nFAKE:${JSON.stringify([weekReport(now), ...script(x as Request, { now, entity })])}` } : r;
}
