// The console on Postgres: its pages, the preview against a real treasury state, its part of G-08, G-10 and G-70, and
// the pages' speed. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/console.db.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "../db/db-test.ts";
import { zoned } from "../control/loop/cycles.ts";
import { loop } from "../control/loop/store.ts";
import { limitsOf } from "../control/loop/watchdog.ts";
import { vectors } from "../control/treasury/fixture.ts";
import { softPasskey } from "../core/authority/soft-passkey.ts";
import { type LegalEntityId, newId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { derive } from "../core/treasury/treasury.ts";
import { money } from "./page.ts";
import { client, type Harness, harness } from "./harness.ts";

const LIMITS = limitsOf(JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8")), { bank_feed_max_age_hours: 48 });

let w: Harness;
before(async () => {
	w = await harness("db");
});
after(() => w.close());

const count = async (sql: string, values: unknown[] = []) => Number((await w.s.admin.query(sql, values)).rows[0].n);
const signedIn = async () => {
	const c = client(w.base);
	const r = await c.signIn();
	assert.equal(r.status, 200);
	assert.match(r.html, /<h1>Cash<\/h1>/, "sign-in lands on the cash view");
	return { c, home: r };
};
// The figure or table cell a data attribute marks, as cents.
const shown = (html: string, attr: string) => {
	const m = new RegExp(`${attr}>([^<]+)<`).exec(html);
	return m ? (m[1] as string) : null;
};

test("Result: the owner signs in, sees free cash and the envelopes, approves a request, and stops and resumes a business", async () => {
	const { c, home } = await signedIn();
	const { state, policy } = await w.t.snapshot(new Date().toISOString() as never);
	const d = derive(state, policy);
	assert.ok(d.freeCash > 0);
	assert.equal(shown(home.html, 'data-field="freeCash"'), money(d.freeCash));
	for (const k of ["tools", "research", "pilot", "unallocated"] as const) assert.equal(shown(home.html, `data-envelope="${k}"`), money(d.envelopes[k]), k);

	const req = await w.submit();
	assert.deepEqual(req.approvers, ["owner"]);
	const small = await w.submitOnce();
	assert.notDeepEqual(small.approvers, ["owner"], "a $20 purchase routes below the owner");
	const inbox = await c.get("/approvals");
	assert.match(inbox.html, new RegExp(`id="${req.request}"`));
	assert.doesNotMatch(inbox.html, new RegExp(small.request), "a request routed to another role is not the owner's");
	// What the request asks for, field by field, before its buttons.
	const line = inbox.html.slice(inbox.html.indexOf(`id="${req.request}"`)).split("</tr>")[0]!;
	assert.match(line, /<dt>category<\/dt><dd>tools<\/dd>/);
	assert.doesNotMatch(line, /<dt>(kind|entity|business|expires at)<\/dt>|as it would be sent/);
	const approved = await c.post("/approvals/decide", { request: req.request, outcome: "approved" });
	assert.match(approved.html, /Approved purchase for Ledgerline Templates/);
	const dec = await w.s.admin.query("select approver, outcome from decision where action_request = $1", [req.request]);
	assert.deepEqual(dec.rows, [{ approver: w.role.owner, outcome: "approved" }]);
	assert.equal((await w.s.admin.query("select state from action_request where id = $1", [req.request])).rows[0].state, "approved");

	const biz = w.businesses[1] as string;
	const stopped = await c.post("/stop", { scope: "business", business: biz });
	assert.match(stopped.html, /Stopped\. No new capability/);
	assert.match(stopped.html, /<span class="pill stop">Stopped<\/span>/);
	const hold = (await w.s.admin.query("select id from hold where class = 'stop' and scope_ref = $1 and released_at is null", [biz])).rows[0]?.id;
	assert.ok(hold, "control placed the stop");
	assert.equal(await count("select count(*) as n from event where type = 'owner.stop' and payload ->> 'hold' = $1", [hold]), 1);
	const resumed = await c.post("/resume", { hold });
	assert.match(resumed.html, /Resumed\./);
	assert.equal(await count("select count(*) as n from hold where id = $1 and released_at is not null and released_by = $2", [hold, w.role.owner]), 1);
	assert.equal(await count("select count(*) as n from event where type = 'owner.resume' and payload ->> 'hold' = $1", [hold]), 1);
});

test("the owner reads the text of the message they approve, escaped, and what each field of a request says", async () => {
	const { c } = await signedIn();
	const body = "Hi Ada,\n<b>Your refund</b> is on its way.";
	const hash = createHash("sha256").update(body).digest("hex");
	await w.s.admin.query("insert into mail_body (sha256, body, recorded_at) values ($1, $2, now())", [hash, body]);
	const src = (await w.s.admin.query("select task, requester from action_request where id = $1", [(await w.submitOnce()).request])).rows[0];
	const put = async (draft: object) => {
		const id = newId("action_request");
		await w.s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'pending_approval')", [id, src.task, src.requester, createHash("sha256").update(id).digest("hex"), { entity: w.entity, business: w.businesses[0], expires_at: new Date(Date.now() + 86_400_000).toISOString(), ...draft }]);
		await w.s.admin.query("insert into approval_hop (action_request, hop, approvers, reason) values ($1, 1, '{owner}', 'routed')", [id]);
		return id;
	};
	const mail = await put({ kind: "mail.send", to: { customer: "cus_a" }, body_sha256: hash, data: ["customer_personal", "business_internal"], recipient_sha256: "a".repeat(64), in_pattern: false, contact: "3", purpose: { transactional: { order: "in_a" } } });
	const tranche = await put({ kind: "venture.release_tranche", amount_cents: 1_234_500, purpose: "ads", stop_condition: "no sale in 14 days", sizing: { share_bps: 250, renews: false, refs: [] } });
	try {
		const html = (await c.get("/approvals")).html;
		const line = (id: string) => html.slice(html.indexOf(`id="${id}"`)).split("</tr>")[0]!;
		assert.ok(line(mail).includes('<pre class="doc message">Hi Ada,\n&lt;b&gt;Your refund&lt;/b&gt; is on its way.</pre>'), line(mail));
		const facts = (id: string) => [...line(id).matchAll(/<dt>([^<]*)<\/dt><dd>([^<]*)<\/dd>/g)].map((m) => [m[1], m[2]]);
		assert.deepEqual(facts(mail), [["to", "customer cus_a"], ["data", "customer_personal; business_internal"], ["purpose", "transactional order in_a"]]);
		assert.deepEqual(facts(tranche), [["sizing", "refs none, renews no, share 2.5%"], ["purpose", "ads"], ["amount", "$12,345.00"], ["stop condition", "no sale in 14 days"]]);
		assert.doesNotMatch(line(tranche), /as it would be sent/);
	} finally {
		await w.s.admin.query("delete from approval_hop where action_request = any ($1)", [[mail, tranche]]);
		await w.s.admin.query("delete from action_request where id = any ($1)", [[mail, tranche]]);
	}
});

test("The Cash page keeps the research business's stop and shows it as research, not a venture stage (03)", async () => {
	const research = newId("business");
	await w.s.admin.query("insert into business (id, entity, name, state, research) values ($1, $2, 'Research', 'incubating', true)", [research, w.entity]);
	try {
		const { home } = await signedIn();
		const row = home.html.split('<h2 id="biz">')[1]?.split("<tr><td>Research</td>")[1]?.split("</tr>")[0] ?? "";
		assert.match(row, /^<td>research<\/td>/);
		assert.match(row, new RegExp(`name="business" value="${research}"><button class="danger">Stop Research</button>`));
	} finally {
		await w.s.admin.query("delete from business where id = $1", [research]);
	}
});

test("The Cash page shows what agents' API keys cost this month against the owner's limit, and each account's state, once one is set up", async () => {
	const { c, home } = await signedIn();
	assert.doesNotMatch(home.html, /Agent spend/);
	const month = new Date().toISOString().slice(0, 7);
	const page = async () => (await c.get("/")).html.split('<h2 id="spend">')[1]?.split("</section>")[0]?.replace(/\s+/g, " ") ?? "";
	try {
		await w.s.admin.query("insert into plan_account (id, tool, route_order, billing, trouble) values ('key-a', 'claude-code', 9101, 'api_key', null), ('key-b', 'codex', 9102, 'api_key', 'no_credit')");
		assert.match(await page(), /Set within a minute/);
		await w.s.admin.query("insert into inference_budget (entity, month, cap_cents, signed_cents, updated_at) values ($1, $2, 0, 0, now())", [w.entity, month]);
		assert.match(await page(), /The limit is \$0\.00, so no session starts on an API key/);
		await w.s.admin.query("update inference_budget set cap_cents = 4000, signed_cents = 10000");
		const run = newId("agent_run");
		await w.s.admin.query("insert into agent_run (id, role, entity) values ($1, $2, $3)", [run, w.role.ceo, w.entity]);
		await w.s.admin.query("insert into plan_usage (run, account, priority, estimate_bps, used_bps, ceiling_micros, cost_micros) values ($1, 'key-a', 'P1', 10, 1, 3000000, 1234000)", [run]);
		const html = await page();
		assert.equal(shown(html, 'data-field="agentSpend"'), "$1.23");
		assert.equal(shown(html, 'data-field="agentCap"'), "$100.00");
		assert.match(html, /Free cash covers \$40\.00 of the limit/);
		assert.match(html, /<td>key-a<\/td><td>claude-code<\/td><td><span class="pill">Ready<\/span>/);
		assert.match(html, /<td>key-b<\/td><td>codex<\/td><td><span class="pill stop">No credit left at its provider<\/span>/);
	} finally {
		await w.s.admin.query("truncate plan_usage, inference_budget");
		await w.s.admin.query("delete from plan_account where id in ('key-a', 'key-b')");
	}
});

test("Without the owner's session or with a stale form, nothing reaches control", async () => {
	const anon = client(w.base);
	const home = await anon.get("/");
	assert.match(home.html, /Sign in with Microsoft/);
	assert.equal((await anon.post("/stop", { scope: "portfolio" })).status, 401);
	w.idp.user = { oid: "00000000-0000-4000-8000-0000000000bb", name: "Someone Else" };
	try {
		const r = await client(w.base).signIn();
		assert.equal(r.status, 401);
		assert.match(r.html, /Sign-in failed: not_owner/);
	} finally {
		w.idp.user = { oid: "00000000-0000-4000-8000-0000000000aa", name: "Fixture Owner" };
	}
	const { c } = await signedIn();
	c.forgetCsrf();
	assert.equal((await c.post("/stop", { scope: "portfolio" })).status, 403);
	assert.equal(await count("select count(*) as n from hold where scope = 'portfolio'"), 0);
});

test("Unit and G-08: a policy whose shares do not sum to 10,000 is refused before anything is signed, and a valid one publishes", async () => {
	const { c } = await signedIn();
	const before = await count("select count(*) as n from policy_version where entity = $1", [w.entity]);
	const policy = (await w.s.admin.query("select document from policy_version where entity = $1 order by version desc limit 1", [w.entity])).rows[0].document;
	const bad = { ...policy, free_cash_shares_bps: { ...policy.free_cash_shares_bps, pilot: 4999 } };
	const refused = await c.post("/policy/preview", { document: JSON.stringify(bad) });
	assert.equal(refused.status, 422);
	assert.match(refused.html, /free_cash_shares_bps must sum to 10000/);
	assert.doesNotMatch(refused.html, /data-sign/, "no signing form for a refused policy");

	const good = { ...policy, reserve: { ...policy.reserve, floor_cents: 20_000 } };
	const preview = await c.post("/policy/preview", { document: JSON.stringify(good) });
	assert.equal(preview.status, 200);
	const body = (/name="body" value="([^"]+)"/.exec(preview.html)?.[1] ?? "").replaceAll("&quot;", '"');
	assert.deepEqual(JSON.parse(body).policy, good);
	// The browser's passkey signs the body's digest; here the harness's software authenticator does.
	assert.match(preview.html, new RegExp(`data-sign data-rp-id="localhost" data-credentials="${w.authenticator.passkey.credentialId}"`));
	for (const signature of [softPasskey("localhost", w.base, w.entity).sign(body), w.authenticator.sign(body, { origin: "http://localhost:1" }), w.authenticator.sign(body.replace("20000", "20001"))]) {
		const forged = await c.post("/policy/publish", { body, signature });
		assert.match(forged.html, /Control refused: owner signature required/);
	}
	const published = await c.post("/policy/publish", { body, signature: w.signBody(body) });
	assert.match(published.html, /Published\./);
	assert.equal(await count("select count(*) as n from policy_version where entity = $1", [w.entity]), before + 1);
	assert.equal((await w.s.admin.query("select document from policy_version where entity = $1 order by version desc limit 1", [w.entity])).rows[0].document.reserve.floor_cents, 20_000);
});

test("Unit: the preview page shows derive() of the treasury state control reads", async () => {
	const { c } = await signedIn();
	const policy = (await w.s.admin.query("select document from policy_version where entity = $1 order by version desc limit 1", [w.entity])).rows[0].document;
	const proposed = { ...policy, single_action_limits: { ...policy.single_action_limits, ceo: { share_of_free_cash_bps: 3000, max_cents: 40_000 } } };
	const page = await c.post("/policy/preview", { document: JSON.stringify(proposed) });
	const { state, policy: current } = await w.t.snapshot(new Date().toISOString() as never);
	const rows = new Map([...page.html.matchAll(/<tr><td>([^<]+)<\/td><td[^>]*>([^<]*)<\/td><td[^>]*>([^<]*)<\/td>/g)].map((m) => [m[1], [m[2], m[3]]]));
	const now = derive(state, current);
	const next = derive(state, { ...current, single_action_limits: { ...current.single_action_limits, ceo: { share_of_free_cash_bps: 3000, max_cents: 40_000 as never } } });
	assert.deepEqual(rows.get("Free cash"), [money(now.freeCash), money(next.freeCash)]);
	assert.deepEqual(rows.get("Limit: CEO"), [money(now.limits.ceo), money(next.limits.ceo)]);
	assert.notEqual(now.limits.ceo, next.limits.ceo, "the proposal moves the CEO's limit");
});

test("G-10: resuming a stop with an open reconciliation difference is refused, and succeeds once it clears", async () => {
	const { c } = await signedIn();
	const biz = w.businesses[0] as string;
	await c.post("/stop", { scope: "business", business: biz });
	const hold = (await w.s.admin.query("select id from hold where class = 'stop' and scope_ref = $1 and released_at is null", [biz])).rows[0].id;
	const at = new Date().toISOString();
	assert.equal((await w.t.post({ type: "suspense.opened", id: "g10/open", item: "g10-item", amount: 1200, at } as never)).kind, "applied");
	const home = await c.get("/");
	assert.match(home.html, /1 open reconciliation difference/);
	const refused = await c.post("/resume", { hold });
	assert.match(refused.html, /Control refused: open suspense\./);
	assert.equal(await count("select count(*) as n from hold where id = $1 and released_at is null", [hold]), 1);
	assert.equal(await count("select count(*) as n from event where type = 'owner.resume' and payload ->> 'hold' = $1", [hold]), 0);
	assert.equal((await w.t.post({ type: "suspense.cleared", id: "g10/clear", item: "g10-item", at: new Date().toISOString() } as never)).kind, "applied");
	assert.match((await c.post("/resume", { hold })).html, /Resumed\./);
});

test("The weekly batch lists open owner exceptions by the value each blocks, and Done records the owner minutes", async () => {
	const { c } = await signedIn();
	const small = await w.submit("example-storage");
	const large = await w.submit("example-analytics");
	const ox = async (req: string, act: string, opened: string) =>
		(await w.s.admin.query("insert into owner_exception (id, business, deadline, act, action_request, opened_at) values ($5, $1, now() + interval '7 days', $2, $3, $4) returning id", [w.businesses[0], act, req, opened, newId("owner_exception")])).rows[0].id;
	// The smaller one is older, so only the blocked value puts the larger one first.
	const oxSmall = await ox(small.request, "Decide the $26 plan renewal", new Date(Date.now() - 2 * 86_400_000).toISOString());
	const oxLarge = await ox(large.request, "Decide the $31 plan renewal", new Date().toISOString());
	// One older than 7 days goes on top, whatever it blocks (14-operating-loop's watchdog).
	const stale = await w.submit("example-storage");
	const oxStale = await ox(stale.request, "Decide the stale $26 plan renewal", new Date(Date.now() - 8 * 86_400_000).toISOString());
	const batch = await c.get("/batch");
	assert.ok(batch.html.indexOf(oxLarge) < batch.html.indexOf(oxSmall), "the larger blocked value comes first");
	assert.ok(batch.html.indexOf(oxStale) < batch.html.indexOf(oxLarge), "an item older than 7 days comes before every other");
	assert.match(batch.html, new RegExp(`<li class="overdue" data-exception="${oxStale}">`));
	assert.equal((batch.html.match(/<li class="overdue"/g) ?? []).length, 1, "only the stale item is marked");
	await c.post("/batch/clear", { exception: oxStale });
	// Each item shows the exact act, its deep link and what resumes when it is done (14-operating-loop).
	assert.match(batch.html, new RegExp(`<a href="/approvals#${large.request}">`));
	// A request that has left pending_approval is no longer in Approvals, so its item links nowhere.
	assert.ok((await w.a.decide({ request: small.request, approver: w.role.owner, outcome: { outcome: "rejected", reason: "not now" }, at: new Date().toISOString() as never })).ok);
	const decided = (await c.get("/batch")).html;
	assert.match(decided, new RegExp(`data-exception="${oxSmall}"`));
	assert.doesNotMatch(decided, new RegExp(`href="/approvals#${small.request}"`));
	assert.match(batch.html, /Resumes: the worker&#39;s task .*purchase request from Example Analytics waits on this/);
	assert.match(batch.html, new RegExp(`data-exception="${oxLarge}"`));
	// The browser counts the active seconds on the item; two and a half minutes of a ten-minute session record three.
	w.skew(10 * 60_000);
	const done = await c.post("/batch/clear", { exception: oxLarge, active_seconds: "150" }).finally(() => w.skew(0));
	assert.match(done.html, /Done\. 3 owner minutes recorded\./);
	const minutes = async (ox: string) => (await w.s.admin.query("select payload ->> 'minutes' as m from event where type = 'owner.exception_cleared' and payload ->> 'owner_exception' = $1", [ox])).rows.map((r) => Number(r.m));
	assert.deepEqual(await minutes(oxLarge), [3]);
	assert.equal(await count("select count(*) as n from owner_exception where id = $1 and cleared_at is not null", [oxLarge]), 1);
	assert.doesNotMatch((await c.get("/batch")).html, new RegExp(oxLarge));
	// A browser that claims hours on a session minutes old records no more than the session's age, and one that sends
	// nothing records the one-minute minimum.
	const third = await ox((await w.submit("example-search")).request, "Decide the $29 plan renewal", new Date().toISOString());
	await c.post("/batch/clear", { exception: oxSmall, active_seconds: String(6 * 3600) });
	assert.ok((await minutes(oxSmall))[0] as number <= 2, `recorded ${await minutes(oxSmall)} minutes on a session under two minutes old`);
	await c.post("/batch/clear", { exception: third });
	assert.deepEqual(await minutes(third), [1]);
});

test("The standing authorization editor refuses an excluded act, and a signed one approves the next covered request", async () => {
	const { c } = await signedIn();
	const fields = { business: w.businesses[0] as string, kind: "purchase", counterparty: "example-hosting", per_action: "336", period: "672", period_days: "30", days: "90", plan_unit: "28", plan_term: "12" };
	const tooLong = await c.post("/standing/draft", { ...fields, days: "91" });
	assert.match(tooLong.html, /Control refused: expiry over 90 days/);
	const excluded = await c.post("/standing/draft", { ...fields, kind: "account.create" });
	assert.match(excluded.html, /excluded act/);
	const draft = await c.post("/standing/draft", fields);
	const body = (/name="body" value="([^"]+)"/.exec(draft.html)?.[1] ?? "").replaceAll("&quot;", '"');
	assert.equal(JSON.parse(body).caps.per_action_cents, 33_600);
	const signed = await c.post("/standing/sign", { body, signature: w.signBody(body) });
	assert.match(signed.html, /Signed\. Covered requests/);
	assert.match(signed.html, /<span class="pill ok">Live<\/span>/);
	const next = await w.submit();
	assert.equal(next.state, "approved");
	assert.match(String(next.standing), /^sta_/);
});

test("G-70: each console command's change and its event commit in one transaction", async () => {
	const { c } = await signedIn();
	const xmin = async (sql: string, values: unknown[]) => String((await w.s.admin.query(sql, values)).rows[0]?.xmin);
	const eventXmin = (type: string, key: string, value: string) => xmin(`select xmin from event where type = $1 and payload ->> '${key}' = $2 order by seq desc limit 1`, [type, value]);

	const req = (await w.s.admin.query("select id from action_request where state = 'pending_approval' limit 1")).rows[0]?.id ?? (await w.submit("example-search")).request;
	await c.post("/approvals/decide", { request: req, outcome: "rejected" });
	const dec = await xmin("select xmin from decision where action_request = $1", [req]);
	assert.equal(dec, await eventXmin("approval.decided", "action_request", req), "decide");

	await c.post("/stop", { scope: "portfolio" });
	const hold = (await w.s.admin.query("select id from hold where scope = 'portfolio' and released_at is null")).rows[0].id;
	assert.equal(await xmin("select xmin from hold where id = $1", [hold]), await eventXmin("owner.stop", "hold", hold), "stop");
	await c.post("/resume", { hold });
	assert.equal(await xmin("select xmin from hold where id = $1", [hold]), await eventXmin("owner.resume", "hold", hold), "resume");

	const policies = Number((await w.s.admin.query("select max(version) as v from policy_version where entity = $1", [w.entity])).rows[0].v);
	const pid = (await w.s.admin.query("select id from policy_version where entity = $1 and version = $2", [w.entity, policies])).rows[0].id;
	assert.equal(await xmin("select xmin from policy_version where id = $1", [pid]), await eventXmin("policy.published", "policy_version", pid), "publish");
	const sta = (await w.s.admin.query("select id from standing_authorization where entity = $1 limit 1", [w.entity])).rows[0].id;
	assert.equal(await xmin("select xmin from standing_authorization where id = $1", [sta]), await eventXmin("standing_authorization.signed", "standing_authorization", sta), "standing");
	const ox = (await w.s.admin.query("select id from owner_exception where cleared_at is not null limit 1")).rows[0].id;
	assert.equal(await xmin("select xmin from owner_exception where id = $1", [ox]), await eventXmin("owner.exception_cleared", "owner_exception", ox), "clear");
});

test("the loop page shows each cycle's last run, a missed run's reason and owner, and the open alerts, for this entity only", async () => {
	const { c } = await signedIn();
	const H = 3_600_000;
	const now = Date.now();
	const iso = (t: number) => new Date(t).toISOString() as Instant;
	const today = iso(zoned(iso(now).slice(0, 10), "00:00", "UTC"));
	// Today's outputs arrive at 01:00, by every deadline here, whatever the time of day the test runs.
	const by = iso(Date.parse(today) + H);
	// The loop as control runs it. Each cycle is watched from 40 hours ago, so at least one of its daily runs is past
	// its deadline whatever the time of day.
	const control = (entity: LegalEntityId, cycle: string) =>
		loop({ pool: w.s.control, entity, tz: "UTC", live: { [cycle]: iso(now - 40 * H) }, limits: LIMITS, treasuryHold: async () => undefined, beat: async () => undefined });

	// This entity: nothing ran reconcile.daily, a GM's daily report did not parse, and the subscription review completed.
	const mine = control(w.entity, "reconcile.daily");
	assert.equal((await mine.complete("subscription.daily_review", null, today, { renewal_due: [], cancel: [] }, by)).ok, true);
	const report = { state: "operating", metric_changes: [], exceptions: [], tasks: "none", staffing_requests: [], decisions: [] };
	const bad = await mine.complete("venture.daily_review", w.businesses[0] as string, today, report, by);
	assert.equal(bad.ok && bad.state, "missed");
	// Yesterday's audit verification, due at 09:00, reported at 10:00.
	const yesterday = Date.parse(today) - 24 * H;
	assert.equal(await mine.complete("audit.verification", null, iso(yesterday), { verified: true, findings: [] }, iso(yesterday + 10 * H)).then((r) => r.ok && r.state), "missed");
	const { raised } = await mine.watch(iso(now));
	const alert = raised.find((a) => a.check === "cycles");
	assert.ok(alert, "the missed reconciliation raises an alert");

	// Another entity in the same database, with its own runs and alerts.
	const other = newId("legal_entity") as LegalEntityId;
	await w.s.admin.query("insert into entity values ($1, 'Other LLC')", [other]);
	await w.s.admin.query("insert into policy_version values ($1, $2, 1, $3, 'fixture')", [newId("policy_version"), other, vectors.policy]);
	const theirs = control(other, "transcript.purge");
	assert.equal((await theirs.complete("self_hosted.version_check", null, today, { upgrades: [] }, by)).ok, true);
	const foreign = (await theirs.watch(iso(now))).raised;
	assert.ok(foreign.length > 0, "the other entity has open alerts");

	const page = await c.get("/loop");
	assert.equal(page.status, 200);
	assert.match(page.html, /<h1>Operating loop<\/h1>/);
	assert.match(page.html, /<a href="\/loop" aria-current="page">/);
	const row = (attr: string) => new RegExp(`<tr ${attr}>(.*?)</tr>`, "s").exec(page.html)?.[1] ?? "";
	const cells = (html: string) => [...html.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((m) => (m[1] as string).replace(/<[^>]+>/g, "").trim());

	// The last run of each cycle: its planned time, owner and state, and a missed run's reason.
	const last = (await w.s.admin.query("select planned_at from cycle_run where entity = $1 and loop = 'reconcile.daily' order by planned_at desc limit 1", [w.entity])).rows[0].planned_at as Date;
	const shownAt = (t: Date | string) => `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
	assert.deepEqual(cells(row('data-run="reconcile.daily/"')), ["reconcile.daily", "Entity", "Controller", shownAt(last), "Missed", "deadline passed"]);
	assert.deepEqual(cells(row(`data-run="venture.daily_review/${w.businesses[0]}"`)), [
		"venture.daily_review",
		"Ledgerline Templates",
		"GM",
		shownAt(today),
		"Missed",
		"output does not parse: venture.daily_report.tasks is string, not array",
	]);
	assert.deepEqual(cells(row('data-run="audit.verification/"')), ["audit.verification", "Entity", "Audit job", shownAt(iso(yesterday)), "Missed", `output after its deadline ${shownAt(iso(yesterday + 9 * H))}`]);
	assert.match(page.html, /when its output arrives after the deadline/, "the explainer names late output");
	assert.deepEqual(cells(row('data-run="subscription.daily_review/"')), ["subscription.daily_review", "Entity", "Control process", shownAt(today), "Completed", ""]);
	assert.ok(page.html.indexOf('data-run="venture.daily_review/') < page.html.indexOf('data-run="subscription.daily_review/'), "missed runs come first");

	// The open alert and whom it went to: the Controller's supervisor, and the owner too after a second miss this week.
	const to = ["CEO", ...(alert.to.some((r) => r.title === "owner") ? ["Owner"] : [])].join(", ");
	assert.deepEqual(cells(row(`data-alert="${alert.key}"`)).slice(0, 3), [alert.subject, "Missed cycle", to]);

	// Nothing of the other entity's.
	for (const cycle of ["transcript.purge", "self_hosted.version_check"]) assert.doesNotMatch(page.html, new RegExp(cycle.replace(".", "\\.")), cycle);
	for (const a of foreign) assert.doesNotMatch(page.html, new RegExp(`data-alert="${a.key}"`), a.key);
});

test("The console's own database role cannot write", async () => {
	for (const sql of ["insert into hold (id, scope, class, placed_by) values ('hold_x', 'portfolio', 'stop', 'role_x')", "update action_request set state = 'approved'", "select append_event('evt_x', 'owner.stop', null, null, null, '{}'::jsonb, null)"])
		await assert.rejects(w.consolePool.query(sql), /permission denied/, sql);
});

test("Perf: the approvals inbox loads in under 1 second with 500 open requests", async () => {
	assert.equal(await w.fill(500), 500);
	const { c } = await signedIn();
	const times: number[] = [];
	for (let i = 0; i < 7; i++) {
		const t0 = performance.now();
		const r = await c.get("/approvals");
		times.push(performance.now() - t0);
		assert.equal((r.html.match(/<tr id="req_/g) ?? []).length, 500);
	}
	times.sort((a, b) => a - b);
	console.log(`perf: inbox with 500 open requests, 7 loads over HTTP: median ${(times[3] as number).toFixed(1)} ms, slowest ${(times[6] as number).toFixed(1)} ms`);
	assert.ok((times[6] as number) < 1000, `slowest load ${times[6]} ms`);
});
