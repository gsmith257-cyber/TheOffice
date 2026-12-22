// The console's calls to control (D11 b, L73, L88): office_console cannot read a result's body, and control serves the
// waiting results with every withheld value null; control's /console routes answer only the console key, only for the
// 29 allowlisted names, and sign each answer, which the console's client verifies; and the console's own main reads only
// its env and opens only the office_console pool.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/control.db.test.ts
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { OwnerSession } from "../control/authority/authority.ts";
import { CONSOLE_ROUTES, type ConsoleMethod } from "../control/loop/console.ts";
import { delivery } from "../control/delivery/delivery.ts";
import { bankFeed } from "../control/ledger/feed.ts";
import { clearSuspense } from "../control/ledger/ledger.ts";
import { referenceKey } from "../control/ledger/statement.ts";
import { LIVE_BANKS, STATEMENT_MAX_BYTES } from "../control/ledger/upload.ts";
import { type ControlDeps, StartRefused, startControl } from "../control/loop/main.ts";
import { loadTaskTypes } from "../control/tasks/load.ts";
import { waitingResults } from "../control/tasks/waiting.ts";
import { type BusinessId, newId, type RoleId } from "../core/ids.ts";
import { MAC_HEADER, macOf } from "../core/mac.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { after, before, test } from "../db/db-test.ts";
import { controlClient } from "./control.ts";
import { fakeEntra } from "./fake-entra.ts";
import { client, type Harness, harness, OWNER } from "./harness.ts";
import { CONSOLE_ENV, ConsoleRefused, consoleEnv, startConsole } from "./main.ts";
import { reads } from "./read.ts";
import { statementPage } from "./statement.ts";

let w: Harness;
before(async () => {
	w = await harness("control");
});
after(async () => {
	await w?.close();
});

const registry = loadTaskTypes();
// The customer personal text a mail.inbound result's summary holds.
const ADDRESS = "ada.withheld@customers.example.com";
const ALLOWED = ["decide", "stop", "releaseHold", "publishPolicy", "signStanding", "clearException", "signOwnerDecisions", "enrollPasskey", "removePasskey", "releaseReservation", "delegate", "startCheck", "passkeys", "transcripts.read", "capital.setByOwner", "capital.changes", "results.waiting", "results.accept", "withheld.read", "statement.import", "financing.record", "accounts.list", "accounts.confirm", "vendors.list", "vendors.record", "vendors.price", "improvements.close", "objectives.decide", "connectors.revoke"];
// Names outside the allowlist: Authority's other methods, prototype names, a prefix and a case change.
const OUTSIDE = ["submit", "registerVendor", "authorize", "toString", "constructor", "__proto__", "hasOwnProperty", "results", "transcripts.purge", "Decide", ""];
const INTERNAL_ROUTES = ["/runner/request", "/runner/mint", "/signup", "/checkout", "/releases/recheck", "/confirm", "/unsubscribe"];
const session = (): OwnerSession => ({ id: "sess-control-a", oid: OWNER.oid, signed_in_at: new Date().toISOString() as Instant });

// A mail.inbound task of the first business whose run finished with a mail.handled result that waits on the owner.
async function waitingOne(lead: string) {
	const o = await w.tasks.open({ type: "mail.inbound", entity: w.entity, business: w.businesses[0] as BusinessId, owner: w.role.gm, creator: null, input: {}, deadline: new Date(Date.now() + 86_400_000).toISOString() as never });
	assert.ok(o.ok, JSON.stringify(o));
	const run = newId("agent_run");
	await w.s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [run, o.task, w.role.gm, w.entity]);
	const text = JSON.stringify({ lead, requests: [], summary: `The customer at ${ADDRESS} asks about ${lead}.` });
	await w.s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'mail.handled', $3, $4)", [run, o.task, text, createHash("sha256").update(text).digest("hex")]);
	return { task: o.task, run };
}

test("I3 (L73): office_console cannot read task_report.body, and control serves the waiting results with every withheld value null, so the Results page holds none without Show", async () => {
	const { task } = await waitingOne("AAMk-withheld-a");
	await assert.rejects(w.consolePool.query("select body from task_report limit 1"), (e: { code?: string }) => e.code === "42501", "office_console reads no result body");
	const rows = await waitingResults(w.s.control, w.entity, registry);
	const row = rows.find((r) => r.task === task);
	assert.ok(row?.fields.some((f) => f.path === "summary" && f.dataClass === "customer_personal" && f.value === null), JSON.stringify(row));
	assert.ok(!JSON.stringify(rows).includes(ADDRESS), "no withheld value leaves control");
	const c = client(w.base);
	await c.signIn();
	const page = await c.get("/results");
	assert.ok(page.html.includes(`data-task="${task}"`), "the page lists the result");
	assert.ok(!page.html.includes(ADDRESS), "and withholds its customer personal field");
});

test("G-24: the owner confirms a provider login on the Accounts page, Approvals names the ones that wait, and a lost one says what stops", async () => {
	const c = client(w.base);
	assert.equal((await c.post("/accounts/confirm", { provider: "stripe", outcome: "recoverable" })).status, 401);
	await c.signIn();
	const waiting = (html: string) => Number(/Confirm that you can recover (\d+) provider logins/.exec(html)?.[1]);
	const before = waiting((await c.get("/approvals")).html);
	const page = await c.get("/accounts");
	assert.ok(before > 1 && page.html.includes(`${before} of ${before} logins wait on you.`), "no login is confirmed yet");
	const section = (html: string) => /<section class="panel" id="stripe"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
	assert.match(section(page.html), /Not confirmed/);

	const done = await c.post("/accounts/confirm", { provider: "stripe", business: "", renews_on: "2027-03-01", outcome: "recoverable" });
	assert.match(done.html, /Recorded: you can recover the Stripe login\./);
	assert.match(section(done.html), /Recoverable<\/span>[\s\S]*renews 2027-03-01/);
	assert.equal(waiting((await c.get("/approvals")).html), before - 1);
	const event = (await w.s.admin.query("select payload from event where entity = $1 and type = 'account.confirmed'", [w.entity])).rows;
	assert.equal(event.length, 1);
	assert.equal(event[0].payload.session.oid, OWNER.oid, "with the owner's session");

	assert.match((await c.post("/accounts/confirm", { provider: "stripe", business: "", renews_on: "2027-02-31", outcome: "recoverable" })).html, /Control refused: bad date\./);
	assert.equal((await c.post("/accounts/confirm", { provider: "stripe", business: "", outcome: "maybe" })).status, 400);
	const lost = await c.post("/accounts/confirm", { provider: "stripe", business: "", outcome: "lost" });
	assert.match(lost.html, /Recorded: the Stripe login is lost to you\. The executor holds every call through it\./);
	assert.match(section(lost.html), /Lost<\/span>/);
	assert.equal(waiting((await c.get("/approvals")).html), before);
});

test("L138: the owner adds a vendor account and its price on the Accounts page, a purchase then resolves to them, and what looks like a card number, a second set of payment details and a bad price are refused", async () => {
	const c = client(w.base);
	assert.equal((await c.post("/accounts/vendor", { vendor: "example-dns" })).status, 401);
	await c.signIn();
	const row = (html: string) => /<tr data-vendor="example-dns">[\s\S]*?<\/tr>/.exec(html)?.[0] ?? "";
	const add = { vendor: "Example-DNS", merchant: "Example DNS", checkout_domain: "Pay.example-dns.com", payment_ref: "Mercury card" };
	assert.match((await c.post("/accounts/vendor", { ...add, payment_ref: "4242 4242 4242 4242" })).html, /looks like a card number/);
	assert.match((await c.post("/accounts/vendor", { ...add, checkout_domain: "not a domain" })).html, /Not recorded: give a short name/);
	assert.equal(row((await c.get("/accounts")).html), "", "nothing refused is recorded");
	const added = await c.post("/accounts/vendor", add);
	assert.match(added.html, /Recorded: your Example DNS account\. Enter a price below/);
	assert.match(row(added.html), /Mercury card<span class="sub">pay\.example-dns\.com[\s\S]*No price/);
	assert.match((await c.post("/accounts/vendor", { ...add, payment_ref: "Another card" })).html, /already has payment details/);
	assert.match((await c.post("/accounts/price", { vendor: "example-dns", amount: "nine", period: "month", source: "its page" })).html, /Not recorded: give the price/);
	const priced = await c.post("/accounts/price", { vendor: "example-dns", amount: "9.50", period: "month", min_term_months: "12", source: "example-dns.com/pricing" });
	assert.match(priced.html, /Recorded: example-dns charges \$9\.50 a month, for at least 12 months\./);
	assert.match(row(priced.html), /\$9\.50 a month, for at least 12 months<span class="sub">read [\s\S]*example-dns\.com\/pricing/);
	const sessions = (await w.s.admin.query("select payload -> 'session' ->> 'oid' as oid from event where entity = $1 and type = 'vendor.recorded' and payload ->> 'vendor' = 'example-dns'", [w.entity])).rows;
	assert.deepEqual(sessions, [{ oid: OWNER.oid }, { oid: OWNER.oid }], "each with the owner's session");
});

test("L132: the owner signs what each role may decide on the Permissions page, one role or all that wait at once, and takes a permission back", async () => {
	const c = client(w.base);
	assert.equal((await c.post("/permissions/preview", { act: "grant", role: "" })).status, 401);
	await c.signIn();
	const field = (html: string, name: string) => (new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
	const row = (html: string, name: string) => new RegExp(`<tr><td class="name" data-label="Role">${name}[\\s\\S]*?</tr>`).exec(html)?.[0] ?? "";
	const page = (await c.get("/permissions")).html;
	// The harness signed spending for the CEO, the director and the GM. Everything else their roles need still waits.
	const waiting = Number(/>(\d+) of \d+ roles wait on your signature\./.exec(page)?.[1]);
	assert.ok(waiting >= 3, page.slice(0, 2000));
	assert.match(row(page, "CEO"), /Spending[\s\S]*data-label="Not signed"[\s\S]*Hiring[\s\S]*Take back/);
	assert.doesNotMatch(page, /data-label="Role">Owner/, "the owner needs no permission");
	assert.match((await c.get("/approvals")).html, new RegExp(`<a href="/permissions">Sign what ${waiting} roles may decide</a>`));

	// One role. The document names each kind at its next version, and nothing changes until it is signed.
	const ceo = await c.post("/permissions/preview", { act: "grant", role: w.role.ceo });
	assert.match(ceo.html, /<li>The CEO may decide [^<]*hiring, within its allowance[^<]*<\/li>/);
	const body = field(ceo.html, "body");
	const sent = JSON.parse(body);
	assert.deepEqual([sent.entity, sent.delegations.map((d: { role: string; kind: string; version: number; revoked: boolean }) => [d.role, d.kind, d.version, d.revoked])], [w.entity, ["data", "scope", "staff", "infra"].map((k) => [w.role.ceo, k, 1, false])]);
	assert.match((await c.post("/permissions/sign", { body, signature: "" })).html, /Control refused: owner signature required\./);
	assert.match(row((await c.get("/permissions")).html, "CEO"), /Review and sign/);
	const signed = (await c.post("/permissions/sign", { body, signature: w.signBody(body) })).html;
	assert.match(signed, /Signed\. The table below shows what each role may decide now\./);
	assert.match(row(signed, "CEO"), /data-label="Not signed">Nothing</);
	const events = (await w.s.admin.query("select payload from event where type = 'delegation.signed' and payload ->> 'role' = $1 and payload ? 'session'", [w.role.ceo])).rows;
	assert.deepEqual(events.map((e) => [e.payload.kind, e.payload.session.oid]), ["data", "scope", "staff", "infra"].map((k) => [k, OWNER.oid]));

	// Every role that still waits, in one signature.
	const all = await c.post("/permissions/preview", { act: "grant", role: "" });
	assert.doesNotMatch(all.html, /<li>The CEO may/, "the CEO waits on nothing");
	const rest = field(all.html, "body");
	const after = (await c.post("/permissions/sign", { body: rest, signature: w.signBody(rest) })).html;
	assert.match(after, /You signed for every role\./);
	assert.doesNotMatch((await c.get("/approvals")).html, /href="\/permissions">Sign what/);
	assert.match((await c.post("/permissions/preview", { act: "grant", role: "" })).html, /Control refused: nothing waits on your signature there\./);

	// Taken back: every kind the role held, at once, and the page offers it again without counting it as waiting.
	const back = await c.post("/permissions/preview", { act: "withdraw", role: w.role.director });
	assert.match(back.html, /<li>The Director may no longer decide /);
	const revoke = field(back.html, "body");
	assert.ok(JSON.parse(revoke).delegations.every((d: { revoked: boolean; role: string }) => d.revoked && d.role === w.role.director));
	const taken = (await c.post("/permissions/sign", { body: revoke, signature: w.signBody(revoke) })).html;
	assert.match(row(taken, "Director"), /Nothing yet[\s\S]*you took it back/);
	assert.match(taken, /You signed for every role\./);
	assert.equal((await c.post("/permissions/preview", { act: "withdraw", role: "" })).status, 400);
	assert.equal((await c.post("/permissions/preview", { act: "both", role: w.role.ceo })).status, 400);
});

test("04: a question no role answered shows whole in the batch, asks for an answer, and Done hands the answer to its asker's task", async () => {
	const c = client(w.base);
	await c.signIn();
	const [business, asker] = [w.businesses[0], w.role.worker];
	const [ox, q, task, type] = [newId("owner_exception"), newId("consult"), newId("task"), newId("task_type")];
	await w.s.admin.query("insert into task_type values ($1, 'fixture.asks', 'manual')", [type]);
	await w.s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '3 days')", [task, business, type, asker]);
	await w.s.admin.query("insert into owner_exception (id, business, deadline, act, opened_at) values ($1, $2, now() + interval '7 days', 'answer the worker', now())", [ox, business]);
	await w.s.admin.query("insert into consult (id, entity, business, task, asked_by, question, asked_at, asked_to, hop, due_at, owner_exception) values ($1, $2, $3, $4, $5, 'May we <b>sell</b> to schools?', now(), $6, 4, now() + interval '7 days', $7)", [q, w.entity, business, task, asker, w.role.owner, ox]);
	const item = (html: string) => new RegExp(`<li class="" data-exception="${ox}">[\\s\\S]*?</li>`).exec(html)?.[0] ?? "";
	const page = item((await c.get("/batch")).html);
	assert.match(page, /<dd class="question">May we &lt;b&gt;sell&lt;\/b&gt; to schools\?<\/dd>/);
	assert.match(page, /<textarea name="answer" required/);
	assert.doesNotMatch(page, /postal_address/, "a question asks for no postal address");
	assert.match(page, new RegExp(`Resumes: the worker&#39;s task ${task} \\(fixture\\.asks\\), whose question`));
	assert.match((await c.post("/batch/clear", { exception: ox, answer: " " })).html, /Control refused: /);
	assert.equal((await w.s.admin.query("select answer from consult where id = $1", [q])).rows[0].answer, null);
	assert.match((await c.post("/batch/clear", { exception: ox, answer: "Yes, with a purchase order." })).html, /Done\. 1 owner minute recorded, with your answer\./);
	const done = (await w.s.admin.query("select answer, answered_by from consult where id = $1", [q])).rows[0];
	assert.deepEqual([done.answer, done.answered_by], ["Yes, with a purchase order.", w.role.owner]);
	assert.equal(item((await c.get("/batch")).html), "");
});

test("L144: the weekly batch shows the CEO's company objective with its figures, and the owner approves it, turns it down or drops it there, with a reason and the owner's session", async () => {
	const c = client(w.base);
	await c.signIn();
	const d = delivery({ pool: w.s.control, tasks: { open: async () => assert.fail("no task opens here") }, policy: JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8")) });
	const at = () => new Date().toISOString();
	const by = new Date(Date.now() + 80 * 86_400_000).toISOString();
	const propose = async (statement: string, level: "company" | "department" = "company") => {
		const r = await d.propose({ entity: w.entity, by: level === "company" ? w.role.ceo : w.role.controller, level, department: level === "company" ? null : "finance", business: null, parent: null, statement, deadline: by, key_results: [{ metric: "venture.contribution", baseline: 0, target: 125_000, deadline: by }], at: at() });
		assert.ok(r.ok, JSON.stringify(r));
		return r.objective;
	};
	const panel = async () => /<section class="panel" id="company-objective"[\s\S]*?<\/section>/.exec((await c.get("/batch")).html)?.[0] ?? "";
	const row = async (o: string) => (await w.s.admin.query("select state, approved_by, reason from objective where id = $1", [o])).rows[0];
	assert.match(await panel(), /None is in force, and none waits on you\./);
	const [first, finance] = [await propose("Earn from <b>strangers</b>"), await propose("Close each month in time", "department")];
	const page = await panel();
	assert.match(page, /Earn from &lt;b&gt;strangers&lt;\/b&gt;/);
	assert.match(page, /from \$0\.00 to \$1,250\.00 by/);
	assert.doesNotMatch(page, /Close each month/, "a department's is the CEO's to approve");
	// The owner decides company objectives only, a turned-down draft needs a reason, and the outcome is one of two.
	assert.match((await c.post("/batch/objective", { objective: finance, outcome: "approved" })).html, /Not recorded: the ceo approves and drops a department objective\./);
	assert.match((await c.post("/batch/objective", { objective: first, outcome: "dropped", reason: " " })).html, /Not recorded: a dropped objective states its reason\./);
	assert.match((await c.post("/batch/objective", { objective: first, outcome: "achieved" })).html, /Not recorded: an objective is approved or dropped\./);
	assert.deepEqual(await row(first), { state: "draft", approved_by: null, reason: null });
	assert.match((await c.post("/batch/objective", { objective: first, outcome: "dropped", reason: "No venture sells yet" })).html, /Dropped\. The CEO reads your reason and proposes another\./);
	assert.deepEqual(await row(first), { state: "dropped", approved_by: null, reason: "No venture sells yet" });
	const second = await propose("Settle six hypotheses");
	assert.match((await c.post("/batch/objective", { objective: second, outcome: "approved" })).html, /Approved\. The CEO now gives each department its staff/);
	assert.deepEqual(await row(second), { state: "active", approved_by: w.role.owner, reason: null });
	const active = await panel();
	assert.match(active, /Drop it/);
	assert.doesNotMatch(active, />Approve</, "an objective in force is approved already");
	assert.match((await c.post("/batch/objective", { objective: second, outcome: "approved" })).html, /Not recorded: objective obj_\w+ is active\./);
	const events = (await w.s.admin.query("select payload from event where type = 'objective.transitioned' and payload ->> 'objective' = any ($1) and payload ->> 'from' <> 'none' order by seq", [[first, second]])).rows.map((e) => e.payload);
	assert.deepEqual(events.map((e) => [e.objective, e.to, e.session?.oid]), [[first, "dropped", OWNER.oid], [second, "active", OWNER.oid]]);
});

test("D11 b (L88, L99): the route table holds exactly the 29 allowlisted names, and the console's client reaches each one through control's routes over HTTP, every answer signed with the console key", async () => {
	assert.deepEqual(Object.keys(CONSOLE_ROUTES).sort(), [...ALLOWED].sort());
	const p = w.ports;
	const by = session();
	const at = new Date().toISOString() as Instant;
	const { task, run } = await waitingOne("AAMk-routes-a");
	// Each method's call: a read that answers, or a command that control refuses on its merits, which only control knows.
	const calls: Record<ConsoleMethod, () => Promise<unknown>> = {
		decide: () => p.control.decide({ request: "req_00000000000000000000000000" as never, approver: w.role.owner, at, session: by, outcome: { outcome: "rejected", reason: "fixture" } }),
		stop: () => p.control.stop({ scope: { scope: "entity", entity: w.entity }, owner: w.role.worker, at, session: by }),
		releaseHold: () => p.control.releaseHold({ hold: "hold_00000000000000000000000000" as never, by: w.role.owner, at, session: by }),
		publishPolicy: () => p.control.publishPolicy("{}", by),
		signStanding: () => p.control.signStanding("{}", by),
		clearException: () => p.control.clearException({ exception: "oex_00000000000000000000000000" as never, owner: w.role.owner, minutes: 1, at, session: by }),
		signOwnerDecisions: () => p.control.signOwnerDecisions("{}", by),
		enrollPasskey: () => p.control.enrollPasskey("{}", by),
		removePasskey: () => p.control.removePasskey("{}", by),
		releaseReservation: () => p.control.releaseReservation({ reservation: "rsv_00000000000000000000000000" as never, owner: w.role.owner, at, session: by }),
		delegate: () => p.control.delegate("{}", by),
		startCheck: () => p.control.startCheck(at.slice(0, 10) as never),
		passkeys: () => p.control.passkeys(),
		"transcripts.read": () => p.transcripts.read(by, "run_00000000000000000000000000", "fixture"),
		"capital.setByOwner": () => p.capital.setByOwner("{}", by),
		"capital.changes": () => p.capital.changes(),
		"results.waiting": () => p.results.waiting(by),
		"results.accept": () => p.results.accept({ task: "task_00000000000000000000000000", run, by: w.role.owner, accepted: true, reason: null, session: by }),
		"withheld.read": () => p.withheld.read(by, task, "run_00000000000000000000000000"),
		"statement.import": () => p.statement.import(by, { bank: "other-bank", csv: "" }),
		"financing.record": () => p.financing.record({ form: "gift" as never, amount_cents: 1, reference: "Fixture Owner", on: at.slice(0, 10), owner: w.role.owner, at, session: by }),
		"accounts.list": () => p.accounts.list(),
		"accounts.confirm": () => p.accounts.confirm({ provider: "no-such-provider", business: null, recoverable: true, renews_on: null, owner: w.role.owner, at, session: by }),
		"vendors.list": () => p.vendors.list(at),
		"vendors.record": () => p.vendors.record({ vendor: "Not A Key" as never, merchant: "Example", checkout_domain: "billing.example.com", payment_ref: "card", at, session: by }),
		"vendors.price": () => p.vendors.price({ vendor: "no-such-vendor" as never, quoted_at: at, period: "once", unit_cents: 100, min_term_months: 0, source: "its page", session: by }),
		"improvements.close": () => p.improvements.close({ item: "imp_none", pull_request: "PR 1", merged_at: at, at, session: by }),
		"objectives.decide": () => p.objectives.decide({ objective: "obj_none", outcome: "approved", reason: "", at, session: by }),
		"connectors.revoke": () => p.connectors.revoke({ connector: "con_none", reason: "fixture", at, session: by }),
	};
	const answers = Object.fromEntries(await Promise.all(Object.entries(calls).map(async ([m, call]) => [m, await call()] as const)));
	assert.equal(Object.keys(answers).length, 29);
	for (const m of ["decide", "stop", "releaseHold", "publishPolicy", "signStanding", "clearException", "signOwnerDecisions", "enrollPasskey", "removePasskey", "releaseReservation", "delegate", "capital.setByOwner", "results.accept", "withheld.read", "statement.import"])
		assert.equal((answers[m] as { ok: boolean }).ok, false, `${m}: ${JSON.stringify(answers[m])}`);
	assert.equal((answers.passkeys as string[]).length, 1, "the harness's enrolled passkey");
	assert.ok(Array.isArray((answers.startCheck as { refusals: unknown }).refusals));
	assert.ok(Array.isArray(answers["capital.changes"]));
	assert.deepEqual(answers["transcripts.read"], { ok: false, reason: "not_stored" });
	assert.deepEqual(answers["financing.record"], { ok: false, reason: "bad_form" });
	assert.deepEqual(answers["accounts.confirm"], { ok: false, reason: "unknown_provider" });
	assert.deepEqual([answers["vendors.record"], answers["vendors.price"]], [{ ok: false, reason: "invalid_vendor" }, { ok: false, reason: "unknown_vendor" }]);
	assert.equal((answers["improvements.close"] as { reason: string }).reason, "unknown_item");
	assert.equal((answers["objectives.decide"] as { reason: string }).reason, "unknown_objective");
	assert.deepEqual(answers["connectors.revoke"], { ok: false, reason: "unknown_connector" });
	assert.ok((answers["vendors.list"] as { vendor: string }[]).some((x) => x.vendor === "example-hosting"));
	assert.ok((answers["accounts.list"] as { provider: string }[]).some((x) => x.provider === "stripe"));
	assert.deepEqual(answers["withheld.read"], { ok: false, reason: "not_waiting" });
	assert.ok((answers["results.waiting"] as { task: string }[]).some((r) => r.task === task), "the waiting result");
});

test("I24 (L99): the Statement page states its limit, sends one bank's CSV to control's statement.import, and lists each line's outcome and each skipped row, a second upload records nothing new, and a file over 256 KB gets a page that says so", async () => {
	const c = client(w.base);
	await c.signIn();
	const page = await c.get("/statement");
	assert.ok(page.html.includes("one file of at most 256 KB") && page.html.includes('enctype="multipart/form-data"'), page.html);
	const csv = "Date,Description,Amount,Status\n2026-11-03,PAPER SUPPLY CO,-4.50,Posted\n2026-11-04,PENDING HOLD,-1.00,Pending\n";
	const file = { field: "file", name: "statement.csv", text: csv };
	const up = await c.upload("/statement", { bank: "synthetic" }, file);
	assert.equal(up.status, 200, up.html);
	assert.ok(up.html.includes("PAPER SUPPLY CO") && up.html.includes("In suspense for the Controller") && up.html.includes("not cleared: Pending"), up.html);
	const again = await c.upload("/statement", { bank: "synthetic" }, file);
	assert.ok(again.html.includes("Already imported, nothing recorded") && !again.html.includes("In suspense for the Controller"), again.html);
	const recorded = (await w.s.admin.query("select payload from event where entity = $1 and type = 'statement.imported' order by seq", [w.entity])).rows.map((r) => [r.payload.session?.oid, r.payload.suspense, r.payload.duplicates]);
	assert.deepEqual(recorded, [[OWNER.oid, 1, 0], [OWNER.oid, 0, 1]]);
	const big = await c.upload("/statement", { bank: "synthetic" }, { ...file, text: `${csv}${"x".repeat(300 * 1024)}` });
	assert.equal(big.status, 413);
	assert.ok(big.html.includes("larger than 256 KB"), big.html);
	c.forgetCsrf();
	assert.equal((await c.upload("/statement", { bank: "synthetic" }, file)).status, 403);
	assert.equal((await w.s.admin.query("select count(*)::int as n from event where entity = $1 and type = 'statement.imported'", [w.entity])).rows[0].n, 2);
});

test("I24 (L99): a file of exactly 256 KB reaches control's statement.import, though the form's other fields and its multipart framing make the body larger", async () => {
	const c = client(w.base);
	await c.signIn();
	const head = "Date,Description,Amount,Status\n";
	const row = "2026-11-05,PENDING HOLD,-1.00,Pending\n";
	const rows = Math.floor((STATEMENT_MAX_BYTES - head.length) / row.length) - 1;
	const pad = STATEMENT_MAX_BYTES - head.length - rows * row.length - "2026-11-05,,-1.00,Pending\n".length;
	const csv = `${head}${row.repeat(rows)}2026-11-05,${"P".repeat(pad)},-1.00,Pending\n`;
	assert.equal(Buffer.byteLength(csv), STATEMENT_MAX_BYTES);
	const up = await c.upload("/statement", { bank: "synthetic" }, { field: "file", name: "statement.csv", text: csv });
	assert.equal(up.status, 200, up.html.slice(0, 2000));
	assert.ok(!up.html.includes("larger than 256 KB") && up.html.includes("not cleared: Pending"), up.html.slice(0, 2000));
});

test("L121: the Statement page shows what the bank feed last read and what each line became, says what a failed read needs, and offers no upload in production", async () => {
	const c = client(w.base);
	await c.signIn();
	const { entity, s } = w;
	const run = async (minutes: number, output: object | null, reason: string | null = null) =>
		s.admin.query("insert into cycle_run (id, loop, entity, planned_at, state, output, reason, deadline, recorded_at) values ($1, 'bank.feed', $2, now() + $3 * interval '1 minute', $4, $5, $6, now(), now())", [newId("cycle_run"), entity, minutes, output ? "completed" : "missed", output, reason]);
	assert.match((await c.get("/statement")).html, /The feed has not run yet/);
	await run(1, { read: false, lines: 0, matched: 0, suspense: 0, reason: "no_token" });
	assert.match((await c.get("/statement")).html, /has no bank token[\s\S]*Read Only[\s\S]*executor--treasury-bank-feed-token/);
	await run(2, { read: false, lines: 0, matched: 0, suspense: 0, refused: ["stop"] });
	assert.match((await c.get("/statement")).html, /An owner stop held the read/);
	await run(3, null, "output_invalid");
	assert.match((await c.get("/statement")).html, /did not finish: output invalid\./);
	await run(4, { read: true, lines: 1, matched: 0, suspense: 0, balance_cents: 90_00, difference_cents: -10_00 });
	assert.match((await c.get("/statement")).html, /balance, \$90\.00, was \$10\.00 below what its lines add up to, so nothing was posted/);
	// Two lines, one of which the Controller clears.
	const controller = (await s.admin.query("select min(id) as id from role where name = 'controller' and business is null")).rows[0].id as RoleId;
	const policy = async () => String((await s.admin.query("select id from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0].id);
	const on = new Date().toISOString() as Instant;
	const known = Number((await s.admin.query("select coalesce(sum(amount_cents), 0) as n from statement_line where entity = $1", [entity])).rows[0].n);
	const feed = bankFeed({ pool: s.control, entity, controller, policyVersion: policy, read: async () => ({ ok: true, bank: "mercury", balance_cents: known + 75_00, transactions: [{ id: "txn-1", posted_at: on, amount_cents: 80_00, description: "Owner deposit <b>" }, { id: "txn-2", posted_at: on, amount_cents: -5_00, description: "Wire fee" }] }) });
	const read = await feed();
	assert.deepEqual([read.lines, read.suspense, read.difference_cents], [2, 2, undefined]);
	await run(5, read);
	const db = await s.control.connect();
	try {
		await clearSuspense(db, { entity, policyVersion: (await policy()) as never, role: controller }, referenceKey("mercury", "txn-1") as never, "3000", on.slice(0, 10) as never);
	} finally {
		db.release();
	}
	const page = await c.get("/statement");
	assert.ok(page.html.includes("The lines on file add up to the bank's balance") && page.html.includes("Owner deposit &lt;b&gt;"), page.html);
	assert.match(page.html, /Owner deposit[\s\S]*?\$80\.00[\s\S]*?Cleared to 3000 Owner financing/);
	assert.match(page.html, /Wire fee[\s\S]*?−\$5\.00[\s\S]*?In suspense/);
	assert.ok(!statementPage(await reads(s.admin, entity).feed(on), LIVE_BANKS, "csrf-a", null).html.includes("multipart/form-data"), "production maps no bank, so it takes no upload");
});

test("L135: the owner records a deposit on the Statement page with their session, sees it wait for its line, and is told what is wrong with one control refuses", async () => {
	const c = client(w.base);
	await c.signIn();
	const today = new Date().toISOString().slice(0, 10);
	const events = async () => (await w.s.admin.query("select split_part(actor, '@', 1) as by, payload from event where entity = $1 and type = 'financing.recorded' order by seq", [w.entity])).rows;
	const post = async (x: Record<string, string>) => (await c.post("/statement/deposit", { amount: "500.00", form: "equity", on: today, reference: "Fixture <Owner>", ...x })).html;
	assert.match(await post({ amount: "five" }), /The amount is dollars and cents, over zero\./);
	assert.match(await post({ reference: "Jo" }), /at least three letters or digits/);
	assert.match(await post({ on: "2026-02-30" }), /not a calendar date/);
	assert.deepEqual(await events(), []);
	const page = await post({});
	assert.match(page, /Recorded: your \$500\.00 deposit\./);
	assert.match(page, new RegExp(`${today}[\\s\\S]*?Fixture &lt;Owner&gt;[\\s\\S]*?equity[\\s\\S]*?\\$500\\.00[\\s\\S]*?Waiting for its line`));
	const [one, ...more] = await events();
	assert.deepEqual([one.by, one.payload.form, one.payload.amount, one.payload.on, one.payload.reference, one.payload.session.oid, more.length], [w.role.owner, "equity", 500_00, today, "Fixture <Owner>", OWNER.oid, 0]);
	assert.match(await post({}), /already recorded and waiting for its line/);
	assert.equal((await events()).length, 1);
});

test("D11 b (L88): the console's client refuses an answer whose MAC is missing or made with another key", async () => {
	let mac: string | null = null;
	const fake = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json", ...(mac ? { [MAC_HEADER]: mac } : {}) }).end("[]"));
	await new Promise<void>((done) => fake.listen(0, "127.0.0.1", done));
	const url = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
	try {
		await assert.rejects(controlClient(url, w.consoleKey).control.passkeys(), /does not carry the console key/, "no MAC");
		mac = macOf(randomBytes(32).toString("base64url"), "/console/passkeys", "[]");
		await assert.rejects(controlClient(url, w.consoleKey).control.passkeys(), /does not carry the console key/, "another key's MAC");
		mac = macOf(w.consoleKey, "/console/passkeys", "[]");
		assert.deepEqual(await controlClient(url, w.consoleKey).control.passkeys(), [], "the console key's MAC");
	} finally {
		fake.closeAllConnections();
		await new Promise<void>((done) => fake.close(() => done()));
	}
});

const FAKE_PORTS: ControlDeps["ports"] = {
	backfill: async () => [],
	versions: async () => [],
	dispatch: async () => ({ started: [], running: false }),
	bankFeed: async () => ({ ok: false, reason: "no_token" }),
	effects: async () => [],
	rollback: async () => ({ revision: "rev-a" }),
	preview: async () => ({ ok: false, reason: "ci_not_green" }),
	mailSubscriptions: async () => ({ renewed: 0, created: 0 }),
	mailIsolation: async () => ({ ok: true, mailbox: "support@a.example.com", code: 0, checks: [] }),
	execute: async () => ({ ok: false, reason: "unknown_capability" }),
	libraryPublish: async () => ({ ok: false, reason: "unknown_capability" }),
};

test("D11 b (L88): control's process answers /console/<name> 404 outside the allowlist and for every name without a console key, 401 with the internal key or no key, and its internal routes 401 to the console key; a console key equal to the internal key refuses the start", async () => {
	for (const t of ["compliance", "platform_lead"]) await w.s.admin.query("insert into role values ($1, null, $2)", [newId("role"), t]);
	const db = new URL(w.s.url);
	db.username = "office_control";
	const KEY = randomBytes(32).toString("base64url");
	const INTERNAL = randomBytes(32).toString("base64url");
	const start = (consoleKey?: string) =>
		startControl(
			{ OFFICE_ENV: "development", DATABASE_URL: db.toString(), ENTITY: w.entity, ENTITY_TZ: "America/Denver", PORT: 0, EXECUTOR_INTERNAL: "http://127.0.0.1:9" },
			{ clock: { now: () => new Date().toISOString() as Instant, every: () => () => undefined }, keys: { owner: w.owner.publicKey, signing: generateKeyPairSync("ed25519").privateKey, internal: INTERNAL, unsubscribe: randomBytes(32), ...(consoleKey ? { console: consoleKey } : {}) }, ports: FAKE_PORTS, log: () => undefined },
		);
	const post = (url: string, path: string, auth: string | null, body: unknown = { session: session(), args: null }) =>
		fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });
	const c = await start(KEY);
	try {
		for (const name of OUTSIDE) assert.equal((await post(c.url, `/console/${name}`, `Bearer ${KEY}`)).status, 404, `outside the allowlist: ${name}`);
		for (const name of ALLOWED) {
			assert.equal((await post(c.url, `/console/${name}`, null)).status, 401, `${name} with no key`);
			assert.equal((await post(c.url, `/console/${name}`, `Bearer ${INTERNAL}`)).status, 401, `${name} with the internal key`);
		}
		for (const path of INTERNAL_ROUTES) assert.equal((await post(c.url, path, `Bearer ${KEY}`, { task: "task_00000000000000000000000000", method: "POST", url: "/x", body: "" })).status, 401, `${path} with the console key`);
		const r = await post(c.url, "/console/passkeys", `Bearer ${KEY}`, { session: null, args: null });
		const text = await r.text();
		assert.equal(r.status, 200);
		assert.equal(r.headers.get(MAC_HEADER), macOf(KEY, "/console/passkeys", text), "the answer is signed with the console key");
		assert.equal((await post(c.url, "/console/results.waiting", `Bearer ${KEY}`, { session: null, args: null })).status, 400, "a route that needs the owner's session");
	} finally {
		await c.stop();
	}
	const bare = await start();
	try {
		for (const name of ALLOWED) assert.equal((await post(bare.url, `/console/${name}`, `Bearer ${KEY}`)).status, 404, `${name} with no console key set`);
	} finally {
		await bare.stop();
	}
	await assert.rejects(start(INTERNAL), (e: unknown) => e instanceof StartRefused && e.refusals.includes("console_key_is_internal_key"));
});

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const REPO = fileURLToPath(new URL("../..", import.meta.url));
// Every file the console's main loads, following each import that is not type-only.
function loads(file: string, seen = new Set<string>()): Set<string> {
	if (seen.has(file)) return seen;
	seen.add(file);
	for (const m of readFileSync(file, "utf8").matchAll(/(?:^|\n)import\s+(?!type\s)[^;]*?\sfrom\s+"(\.[^"]+)"|import\("(\.[^"]+)"\)/g)) loads(fileURLToPath(new URL(m[1] ?? m[2] ?? "", pathToFileURL(file))), seen);
	return seen;
}

test("D11 b (L88): the console's main reads only its own env, never INTERNAL_KEY, SIGNING_KEY or an owner key, loads no main and opens no pool but its own; it refuses a database role other than office_console and starts on office_console", async () => {
	const read = new Set<string>();
	const all: Record<string, string> = { ...Object.fromEntries(CONSOLE_ENV.map((k) => [k, "x"])), INTERNAL_KEY: "/i", SIGNING_KEY: "/s", OWNER_PUBLIC_KEY: "/o", OWNER_PRIVATE_KEY: "/p", UNSUBSCRIBE_KEY: "/u" };
	assert.ok(consoleEnv(new Proxy(all, { get: (o, k) => (read.add(String(k)), o[String(k)]) })).ok);
	assert.deepEqual([...read].sort(), [...CONSOLE_ENV].sort());
	const loaded = [...loads(MAIN)].map((f) => relative(REPO, f));
	assert.deepEqual(loaded.filter((f) => /(^|\/)main\.ts$/.test(f)), ["packages/console/main.ts"], "no other process's main");
	assert.deepEqual(loaded.filter((f) => /new pg\.Pool\(/.test(readFileSync(join(REPO, f), "utf8"))), ["packages/console/main.ts"], "no other pool");

	const dir = mkdtempSync(join(tmpdir(), "console-main-"));
	const keyFile = join(dir, "console-key");
	writeFileSync(keyFile, w.consoleKey);
	const as = (user: string) => {
		const u = new URL(w.s.url);
		u.username = user;
		return u.toString();
	};
	const env = { PORT: "0", CONSOLE_HOST: "localhost", CONTROL_INTERNAL: w.controlUrl, CONSOLE_KEY: keyFile, ENTITY: w.entity, ENTITY_TZ: "America/Denver", ENTRA_TENANT_ID: w.idp.tenantId, ENTRA_CLIENT_ID: w.idp.clientId, ENTRA_CLIENT_SECRET: w.idp.clientSecret, OWNER_OBJECT_ID: OWNER.oid };
	try {
		await assert.rejects(startConsole({ ...env, DATABASE_URL: as("office_control") }), ConsoleRefused, "control's role");
		await assert.rejects(startConsole({ ...env, DATABASE_URL: w.s.url }), ConsoleRefused, "a superuser");
		const c = await startConsole({ ...env, DATABASE_URL: as("office_console") }, { entraAuthority: w.idp.authority, secureCookies: false });
		try {
			const r = await fetch(`${c.url}/`);
			assert.equal(r.status, 200);
			assert.match(r.headers.get("content-type") ?? "", /text\/html/);
		} finally {
			await c.stop();
		}
		// B5 (L105): a console given a clock runs its sign-ins on it, as the night's does. Three days ahead of the wall, it
		// takes a token dated on its own clock and refuses one dated on the wall's, which its clock says has expired.
		const ahead = () => Date.now() + 3 * 86_400_000;
		const theirs = await fakeEntra({ oid: env.OWNER_OBJECT_ID, name: "Owner" }, ahead);
		try {
			for (const [idp, status] of [[theirs, 303], [w.idp, 401]] as const) {
				const c = await startConsole({ ...env, ENTRA_TENANT_ID: idp.tenantId, ENTRA_CLIENT_ID: idp.clientId, ENTRA_CLIENT_SECRET: idp.clientSecret, DATABASE_URL: as("office_console") }, { entraAuthority: idp.authority, secureCookies: false, now: () => new Date(ahead()).toISOString() as Instant });
				try {
					const start = await fetch(`${c.url}/signin`, { redirect: "manual" });
					const back = new URL((await fetch(start.headers.get("location")!, { redirect: "manual" })).headers.get("location")!);
					const done = await fetch(`${c.url}${back.pathname}${back.search}`, { redirect: "manual", headers: { cookie: start.headers.getSetCookie()[0]!.split(";")[0]! } });
					assert.equal(done.status, status, await done.text());
				} finally {
					await c.stop();
				}
			}
		} finally {
			await theirs.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
