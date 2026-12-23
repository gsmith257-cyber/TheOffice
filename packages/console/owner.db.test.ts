// The owner's commands and the console's own guards on Postgres: every stop scope 07-security names, the owner's
// session on each command's event (17-audit), the owner decision record (G-31), the policy editor's flag on open
// reservations (05-treasury), the passkey pages, and the session, cookie, sign-in and banner rules.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/owner.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "../db/db-test.ts";
import { canonical } from "../core/authority/digest.ts";
import { OWNER_DECISION_IDS } from "../core/authority/owner-decisions.ts";
import { signDocument } from "../core/authority/signed.ts";
import { softPasskey } from "../core/authority/soft-passkey.ts";
import { type ActionRequestId, newId } from "../core/ids.ts";
import { type Ctx, openCase, referCase, reopenCase, tx as caseTx } from "../control/compliance/cases.ts";
import { type Ctx as ConnectorCtx, approveFromStep, propose } from "../control/provisioning/connectors.ts";
import { marketTest } from "../control/research/market-fixture.ts";
import { termsAllow } from "../control/research/terms.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { client, type Harness, harness, OWNER, PLAN } from "./harness.ts";
import { reads } from "./read.ts";

let w: Harness;
before(async () => {
	w = await harness("owner");
});
after(() => w.close());

const rows = async (sql: string, values: unknown[] = []) => (await w.s.admin.query(sql, values)).rows;
const signedIn = async () => {
	const c = client(w.base);
	assert.equal((await c.signIn()).status, 200);
	return c;
};
const field = (html: string, name: string) =>
	(new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "").replace(/&(quot|#39|lt|gt|amp);/g, (_, e: string) => ({ quot: '"', "#39": "'", lt: "<", gt: ">", amp: "&" })[e] as string);

test("The owner stops and resumes one action class, one business, the entity and the whole portfolio from the console", async () => {
	const c = await signedIn();
	const home = await c.get("/");
	for (const scope of ["action_class", "business", "entity", "portfolio"]) assert.match(home.html, new RegExp(`name="scope" value="${scope}"`), scope);
	const [biz, other] = w.businesses as unknown as [string, string];
	const stops: [Record<string, string>, string][] = [
		[{ scope: "action_class", business: biz, kind: "purchase" }, "purchase at Ledgerline Templates"],
		[{ scope: "business", business: other }, "Quiet Hours Audio"],
		[{ scope: "entity" }, "the entity"],
		[{ scope: "portfolio" }, "the whole portfolio"],
	];
	for (const [fields, label] of stops) {
		const r = await c.post("/stop", fields);
		assert.match(r.html, /Stopped\. No new capability/, label);
		assert.match(r.html, new RegExp(`Stopped: ${label}, since`), label);
	}
	const held = await rows("select id, scope, scope_ref, kind from hold where class = 'stop' and released_at is null order by placed_at, id");
	assert.deepEqual(
		held.map((h) => [h.scope, h.scope_ref, h.kind]),
		[
			["action_class", biz, "purchase"],
			["business", other, null],
			["entity", w.entity, null],
			["portfolio", null, null],
		],
	);
	for (const h of held) assert.match((await c.post("/resume", { hold: h.id })).html, /Resumed\./);
	assert.equal((await rows("select count(*)::int as n from hold where class = 'stop' and released_at is null"))[0].n, 0);
	// A stop that names nothing real is refused, and nothing is placed.
	for (const fields of [{ scope: "business", business: "biz_00000000000000000000000000" }, { scope: "business", business: "" }, { scope: "action_class", business: biz, kind: "teleport" }]) {
		const r = await c.post("/stop", fields);
		assert.match(r.html, /Control refused: unknown target\./, JSON.stringify(fields));
	}
	assert.equal((await c.post("/stop", { scope: "connector" })).status, 400);
	assert.equal((await rows("select count(*)::int as n from hold where class = 'stop' and released_at is null"))[0].n, 0);
});

test("L162: the Cash page lists each hold in force with its release, except an audit hold, which it sends to the Audit page, and the owner releases a hold whose own releaser is blocked by it", async () => {
	const c = await signedIn();
	assert.doesNotMatch((await c.get("/")).html, /id="holds"/, "no hold, no panel");
	const place = async (scope: object, cls: "compliance" | "treasury" | "audit", by: string) => {
		const r = await w.a.placeHold({ scope: scope as never, class: cls, by: by as never, at: new Date().toISOString() as never });
		return r.ok ? r.value : assert.fail(JSON.stringify(r));
	};
	const connector = "con_00000000000000000000000001";
	await rows("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'proposed')", [connector, w.businesses[0]]);
	const [money, sale, account, trail] = [
		await place({ scope: "entity", entity: w.entity }, "treasury", w.role.controller),
		await place({ scope: "action_class", business: w.businesses[0], kind: "purchase" }, "compliance", w.role.controller),
		await place({ scope: "connector", connector }, "compliance", w.role.controller),
		await place({ scope: "entity", entity: w.entity }, "audit", w.role.controller),
	];
	// Another company's hold is not this one's.
	await rows("insert into entity values ('ent_00000000000000000000000009', 'Other LLC')");
	await rows("insert into hold (id, scope, scope_ref, class, placed_by) values ('hold_00000000000000000000000009', 'entity', 'ent_00000000000000000000000009', 'treasury', 'fixture')");
	const panel = /<section class="panel" aria-labelledby="holds">.*?<\/section>/s.exec((await c.get("/")).html)?.[0] ?? assert.fail("no holds panel");
	assert.deepEqual([...panel.matchAll(/<li><span>(.*?), since/g)].map((m) => m[1]), ["Treasury hold on the entity", "Compliance hold on purchase at Ledgerline Templates", "Compliance hold on stripe at Ledgerline Templates", "Audit hold on the entity"]);
	assert.deepEqual([...panel.matchAll(/name="hold" value="([^"]+)"/g)].map((m) => m[1]), [money, sale, account], "each has its release, but the audit hold");
	assert.match(panel, /<a href="\/audit">Release it on the Audit page<\/a>/);
	// The Controller asked for something the entity's hold covers, so only the owner can release it (SOD-03).
	const [q] = await rows("insert into action_request (id, task, requester, digest, action, state) values ('req_00000000000000000000000009', $1, $2, $3, $4, 'pending_approval') returning id", [w.task, w.role.controller, "9".repeat(64), { kind: "purchase", entity: w.entity, business: null }]);
	const now = new Date().toISOString() as never;
	const own = await w.a.releaseHold({ hold: money, by: w.role.controller as never, at: now });
	assert.deepEqual(own, { ok: false, reason: "blocked_requester" });
	for (const hold of [money, sale, account]) assert.match((await c.post("/holds/release", { hold })).html, /Released\. What it held is decided again\./);
	const log = await rows("select payload from event where type = 'hold.released' order by seq");
	assert.deepEqual(log.slice(-3).map((e) => [e.payload.hold, Boolean(e.payload.session?.oid)]), [money, sale, account].map((h) => [h, true]), "each on the log with the owner's session");
	assert.match((await c.post("/holds/release", { hold: money })).html, /Control refused: wrong state/);
	await c.post("/audit/release", { hold: trail });
	assert.doesNotMatch((await c.get("/")).html, /id="holds"/);
	await rows("delete from action_request where id = $1", [q.id]);
});

test("L162: a stop of the entity says the owner's own steps are on the Weekly batch, which links each to where it is done, and the resume takes them away", async () => {
	const c = await signedIn();
	assert.doesNotMatch((await c.post("/stop", { scope: "business", business: w.businesses[0] as string })).html, /Weekly batch\.<\/p>/, "a business's stop leaves the owner no step");
	assert.match((await c.post("/stop", { scope: "entity" })).html, /Stopped\. No new capability in that scope will be issued\. The steps only you can do are on the Weekly batch\./);
	const batch = (await c.get("/batch")).html;
	// An item older than 7 days comes after the stop's two steps, the card's first.
	const [old] = await rows("insert into owner_exception (id, business, deadline, act, opened_at) values ('ox_' || lpad('7', 26, '0'), $1, now(), 'Sign the old packet', now() - interval '9 days') returning id", [w.businesses[0]]);
	const items = [...(await c.get("/batch")).html.matchAll(/<li class="[^"]*" data-exception="[^"]+"><details><summary><span class="what"><strong>(.{12})/g)].map((m) => m[1]);
	assert.deepEqual(items.slice(0, 3), ["Freeze the c", "If someone m", "Sign the old"]);
	await rows("update owner_exception set cleared_at = now() where id = $1", [old.id]);
	assert.match(batch, /If someone may have got in, cut the executor off in Azure/);
	assert.match(batch, /<dt>Where<\/dt><dd><a href="https:\/\/portal\.azure\.com\/" rel="noreferrer">portal\.azure\.com<\/a><\/dd>/);
	for (const h of await rows("select id from hold where class = 'stop' and released_at is null")) await c.post("/resume", { hold: h.id });
	assert.doesNotMatch((await c.get("/batch")).html, /cut the executor off in Azure/);
});

test("Every console command's event carries the owner's session: its id, the owner's object id and the sign-in time", async () => {
	const c = await signedIn();
	const req = await w.submit("example-storage");
	assert.match((await c.post("/approvals/decide", { request: req.request, outcome: "rejected" })).html, /Rejected purchase for Ledgerline Templates\./);
	await c.post("/stop", { scope: "portfolio" });
	const hold = (await rows("select id from hold where scope = 'portfolio' and released_at is null"))[0].id;
	await c.post("/resume", { hold });
	const ox = (await rows("insert into owner_exception (id, business, deadline, act) values ('ox_' || lpad('1', 26, '0'), $1, now() + interval '7 days', 'Sign the packet') returning id", [w.businesses[0]]))[0].id;
	assert.match((await c.post("/batch/clear", { exception: ox, active_seconds: "30", postal_address: " PMB 100, 1 Main St, Dover, DE 19901 " })).html, /with the postal address\./);
	assert.deepEqual(await rows("select postal_address, recorded_by from entity_postal_address where entity = $1", [w.entity]), [{ postal_address: "PMB 100, 1 Main St, Dover, DE 19901", recorded_by: w.role.owner }]);
	// The exception that asks for the card's limit asks for it on the page, and records what the owner enters.
	const card = (await rows("insert into owner_exception (id, deadline, act) values ('ox_' || lpad('2', 26, '0'), now() + interval '7 days', 'Set the card limit') returning id"))[0].id;
	await w.s.control.query("select append_event($1, 'owner.exception_opened', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [newId("event"), w.entity, { owner_exception: card, act: "Set the card limit", card_backstop_cents: 90_000 }]);
	assert.match((await c.get("/batch")).html, /The card&#39;s monthly limit now, dollars <input name="card_limit"|The card's monthly limit now, dollars <input name="card_limit"/);
	assert.match((await c.post("/batch/clear", { exception: card, card_limit: "lots" })).html, /Control refused: invalid card limit\./);
	assert.match((await c.post("/batch/clear", { exception: card, card_limit: "900" })).html, /with the card(&#39;|')s \$900\.00 limit\./);
	assert.deepEqual((await rows("select payload -> 'limit_cents' as cents, payload -> 'session' ->> 'oid' as oid from event where type = 'card.limit_recorded'")), [{ cents: 90_000, oid: OWNER.oid }]);
	const policy = await c.post("/policy/preview", { document: JSON.stringify((await rows("select document from policy_version where entity = $1 order by version desc limit 1", [w.entity]))[0].document) });
	const body = field(policy.html, "body");
	assert.match((await c.post("/policy/publish", { body, signature: w.signBody(body) })).html, /Published\./);
	const draft = await c.post("/standing/draft", { business: w.businesses[0] as string, kind: "purchase", counterparty: "example-unused", per_action: "10", period: "20", period_days: "30", days: "30", plan_unit: "", plan_term: "" });
	const terms = field(draft.html, "body");
	assert.match((await c.post("/standing/sign", { body: terms, signature: w.signBody(terms) })).html, /Signed\./);
	const sta = (await rows("select id from standing_authorization where entity = $1 and counterparty = 'example-unused'", [w.entity]))[0].id;
	// Each command's own event, found by what it names. Events sit on two chains, so seq alone does not order them.
	const version = String((await rows("select max(version) as v from policy_version where entity = $1", [w.entity]))[0].v);
	const named: [string, string, string][] = [
		["approval.decided", "action_request", req.request],
		["owner.stop", "hold", hold],
		["owner.resume", "hold", hold],
		["owner.exception_cleared", "owner_exception", ox],
		["policy.published", "version", version],
		["standing_authorization.signed", "standing_authorization", sta],
	];
	const events = [];
	for (const [type, key, value] of named) events.push(...(await rows("select type, payload -> 'session' as session from event where type = $1 and payload ->> $2 = $3", [type, key, value])));
	assert.deepEqual(events.map((e) => e.type), named.map(([type]) => type));
	const first = events[0].session;
	assert.equal(first.oid, OWNER.oid);
	assert.match(first.id, /^[A-Za-z0-9_-]{22}$/);
	assert.ok(Date.parse(first.signed_in_at) <= Date.now());
	for (const e of events) assert.deepEqual(e.session, first, e.type);
	// Another sign-in is another session.
	const c2 = await signedIn();
	await c2.post("/stop", { scope: "portfolio" });
	const again = await rows("select payload -> 'session' as session, payload ->> 'hold' as hold from event where type = 'owner.stop' order by seq desc limit 1");
	assert.notEqual(again[0].session.id, first.id);
	await c2.post("/resume", { hold: again[0].hold });
});

test("G-31: the owner signs the owner decision record from the console with the passkey, and control's start check reads it", async () => {
	const c = await signedIn();
	const page = await c.get("/decisions");
	assert.equal(page.status, 200);
	assert.match(page.html, /O-7/);
	const decisions = Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: `as the charter says for ${id}`, decided_on: "2026-11-30", review_on: "2027-11-30" }]));
	const bad = await c.post("/decisions/preview", { document: JSON.stringify({ ...decisions, "O-99": decisions["O-1"] }) });
	assert.equal(bad.status, 422);
	assert.match(bad.html, /O-99 is not an owner decision id/);
	const preview = await c.post("/decisions/preview", { document: JSON.stringify(decisions) });
	const body = field(preview.html, "body");
	assert.deepEqual(JSON.parse(body).decisions, decisions);
	assert.match((await c.post("/decisions/sign", { body, signature: w.signBody(body, { flags: 0x01 }) })).html, /Control refused: owner signature required\./, "an assertion without user verification");
	assert.match((await c.post("/decisions/sign", { body, signature: w.signBody(body) })).html, /Signed\. The owner decision record is version 1\./);
	assert.deepEqual(await w.a.startRefusals("production", "2026-12-04" as never), []);
	const e = await rows("select payload from event where type = 'owner.decisions_signed'");
	assert.equal(e[0].payload.session.oid, OWNER.oid);
	assert.match((await c.get("/decisions")).html, /Version 1/);
	// A new version is what the page shows, not the first.
	const next = field((await c.post("/decisions/preview", { document: JSON.stringify({ ...decisions, "O-1": { ...decisions["O-1"], answer: "changed at the review" } }) })).html, "body");
	assert.match((await c.post("/decisions/sign", { body: next, signature: w.signBody(next) })).html, /Signed\. The owner decision record is version 2\./);
	const page2 = (await c.get("/decisions")).html;
	assert.match(page2, /Version 2 is in force\./);
	assert.match(page2, /<td>O-1<\/td><td>changed at the review<\/td>/);
});

test("The policy preview flags each open reservation the proposed policy would not approve", async () => {
	const c = await signedIn();
	// A $20 one-off approved by the GM, then reserved: open, approved under the GM's limit.
	const small = await w.submitOnce();
	const at = new Date().toISOString() as never;
	assert.ok((await w.a.decide({ request: small.request, approver: w.role.gm, outcome: { outcome: "approved", expires_at: w.purchase().expires_at as never }, at })).ok);
	const reserved = await w.a.reserve({ request: small.request, at });
	assert.ok(reserved.ok && reserved.value.reservation);
	const policy = (await rows("select document from policy_version where entity = $1 order by version desc limit 1", [w.entity]))[0].document;
	const same = await c.post("/policy/preview", { document: JSON.stringify(policy) });
	assert.match(same.html, /No open reservation needs a higher approver under this policy\./);
	const lower = { ...policy, single_action_limits: { ...policy.single_action_limits, gm: { ...policy.single_action_limits.gm, max_cents: 1500 } } };
	const flagged = await c.post("/policy/preview", { document: JSON.stringify(lower) });
	assert.match(flagged.html, new RegExp(`<tr data-reservation="${reserved.value.reservation}"><td>Ledgerline Templates</td><td>example-domains</td><td class="n" data-label="Reserved">\\$20\\.00</td><td data-label="Approved by">GM</td><td data-label="Would need">Director</td>`));
});

test("The owner releases by hand a one-off reservation the policy in force would not approve, and the console shows a subscription's months without a Release (05-treasury)", async () => {
	const h = await harness("release");
	try {
		const c = client(h.base);
		await c.signIn();
		const q = async (sql: string, values: unknown[] = []) => (await h.s.admin.query(sql, values)).rows;
		const at = new Date().toISOString() as never;
		const once = await h.submitOnce();
		assert.ok((await h.a.decide({ request: once.request, approver: h.role.gm, outcome: { outcome: "approved", expires_at: h.purchase().expires_at as never }, at })).ok);
		const reserved = await h.a.reserve({ request: once.request, at });
		assert.ok(reserved.ok && reserved.value.reservation);
		const one = reserved.value.reservation;
		const plan = await h.submit("example-hosting");
		assert.ok((await h.a.decide({ request: plan.request, approver: h.role.owner, outcome: { outcome: "approved", expires_at: h.purchase().expires_at as never }, at })).ok);
		assert.ok((await h.a.reserve({ request: plan.request, at })).ok);
		const months = (await q("select id from reservation where action_request = $1 order by month", [plan.request])).map((r) => r.id as string);
		const row = (html: string, id: string) => new RegExp(`<tr data-reservation="${id}">.*?</tr>`).exec(html)?.[0] ?? "";
		const policy = (await q("select document from policy_version where entity = $1 order by version desc limit 1", [h.entity]))[0].document;
		// A GM limit below the one-off and a reserve floor that leaves almost nothing free: neither is approved now.
		const high = { ...policy, reserve: { ...policy.reserve, floor_cents: 1_990_000 }, single_action_limits: { ...policy.single_action_limits, gm: { ...policy.single_action_limits.gm, max_cents: 1500 } } };
		const preview = await c.post("/policy/preview", { document: JSON.stringify(high) });
		assert.ok(row(preview.html, one), "the preview flags the one-off");
		for (const m of months) assert.match(row(preview.html, m), /Cancel the subscription to end it/, m);
		assert.doesNotMatch(preview.html, /action="\/reservations\/release"/, "nothing is released before the policy is in force");
		assert.match((await c.post("/reservations/release", { reservation: one })).html, /Control refused: not flagged\./, "the policy in force still approves it");
		const body = field(preview.html, "body");
		assert.match((await c.post("/policy/publish", { body, signature: h.signBody(body) })).html, /Published\./);
		const page = (await c.get("/policy")).html;
		assert.match(row(page, one), /<form method="post" action="\/reservations\/release">/);
		for (const m of months) {
			assert.match(row(page, m), /Cancel the subscription to end it/, m);
			assert.doesNotMatch(row(page, m), /<form/, m);
		}
		assert.match((await c.post("/reservations/release", { reservation: months[0] as string })).html, /Control refused: subscription month\./);
		assert.match((await c.post("/reservations/release", { reservation: one })).html, /Released\. Its money is free again\./);
		assert.deepEqual((await q("select state, count(*)::int as n from reservation where action_request in ($1, $2) group by state order by state", [once.request, plan.request])), [{ state: "open", n: 12 }, { state: "released", n: 1 }]);
		assert.equal((await q("select payload from event where type = 'reservation.released' and payload ->> 'reservation' = $1", [one]))[0].payload.session.oid, OWNER.oid);
		assert.match((await c.post("/reservations/release", { reservation: "res_00000000000000000000000000" })).html, /Control refused: treasury rejected\./);
	} finally {
		await h.close();
	}
});

test("The policy page offers no Release for a flagged one-off whose capability an executor already claimed (05-treasury)", async () => {
	const h = await harness("claimed");
	try {
		const c = client(h.base);
		await c.signIn();
		const q = async (sql: string, values: unknown[] = []) => (await h.s.admin.query(sql, values)).rows;
		const at = new Date().toISOString() as never;
		const once = await h.submitOnce();
		assert.ok((await h.a.decide({ request: once.request, approver: h.role.gm, outcome: { outcome: "approved", expires_at: h.purchase().expires_at as never }, at })).ok);
		const reserved = await h.a.reserve({ request: once.request, at });
		assert.ok(reserved.ok && reserved.value.reservation);
		const one = reserved.value.reservation;
		assert.ok((await h.a.issue({ request: once.request, at })).ok);
		// The executor's claim: the capability's claimed_at, which control's release checks.
		await q("update capability set claimed_at = now() where action_request = $1", [once.request]);
		const policy = (await q("select document from policy_version where entity = $1 order by version desc limit 1", [h.entity]))[0].document;
		const high = { ...policy, single_action_limits: { ...policy.single_action_limits, gm: { ...policy.single_action_limits.gm, max_cents: 1500 } } };
		const body = field((await c.post("/policy/preview", { document: JSON.stringify(high) })).html, "body");
		assert.match((await c.post("/policy/publish", { body, signature: h.signBody(body) })).html, /Published\./);
		const row = new RegExp(`<tr data-reservation="${one}">.*?</tr>`).exec((await c.get("/policy")).html)?.[0] ?? "";
		assert.match(row, /An executor claimed it/);
		assert.doesNotMatch(row, /<form/);
		assert.match((await c.post("/reservations/release", { reservation: one })).html, /Control refused: capability claimed\./);
	} finally {
		await h.close();
	}
});

test("A flagged company hosting reservation, which names no business, shows as Company hosting, and its subscription's months are kept like a venture's (PR-09b D2)", async () => {
	const h = await harness("company");
	try {
		const c = client(h.base);
		await c.signIn();
		const q = async (sql: string, values: unknown[] = []) => (await h.s.admin.query(sql, values)).rows;
		const at = new Date().toISOString() as Instant;
		const [task, request] = [newId("task"), newId("action_request") as ActionRequestId];
		await q("insert into task (id, business, task_type, owner_role, deadline) select $1, null, task_type, owner_role, deadline from task where id = $2", [task, h.task]);
		await q("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'approved')", [request, task, h.role.worker, "0".repeat(64), { kind: "infra.change" }]);
		const o = await h.t.subscribe({ key: `${request}/reserve`, subscription: newId("subscription") as never, owner: h.role.worker, actionRequest: request, business: null, vendor: h.hosting, category: "tools", ceilings: [], approver: "ceo", at, terms: { ...PLAN, min_term_months: 0 } });
		assert.deepEqual(o, { kind: "applied" });
		const months = (await q("select id from reservation where action_request = $1 order by month", [request])).map((r) => r.id as string);
		const kept = await reads(h.consolePool, h.entity).kept();
		assert.deepEqual(months.map((m) => kept.get(m)), months.map(() => "subscription_month"));
		const policy = (await q("select document from policy_version where entity = $1 order by version desc limit 1", [h.entity]))[0].document;
		// Limits that rise up the ladder, with the CEO's below one $28 month: the owner would approve each now.
		const limits = policy.single_action_limits;
		const max = (title: string, max_cents: number) => ({ ...limits[title], max_cents });
		const high = { ...policy, single_action_limits: { gm: max("gm", 500), director: max("director", 1000), ceo: max("ceo", 1500) } };
		const preview = await c.post("/policy/preview", { document: JSON.stringify(high) });
		for (const m of months) assert.match(new RegExp(`<tr data-reservation="${m}">.*?</tr>`).exec(preview.html)?.[0] ?? "", /^<tr data-reservation="[^"]+"><td>Company hosting<\/td>.*Cancel the subscription to end it/, m);
	} finally {
		await h.close();
	}
});

test("The passkey page enrolls the owner's passkey in the browser, and no page takes a private key", async () => {
	const c = await signedIn();
	const page = await c.get("/passkey");
	assert.equal(page.status, 200);
	assert.match(page.html, /data-enroll data-rp-id="localhost"/);
	assert.match(page.html, new RegExp(`<li><code>${w.authenticator.passkey.credentialId}</code>`));
	assert.equal((await c.get("/key")).status, 404);
	for (const path of ["/", "/approvals", "/batch", "/standing", "/policy", "/decisions", "/passkey", "/static/console.js", "/static/passkey.js"]) {
		const html = (await c.get(path)).html;
		assert.doesNotMatch(html, /pkcs8|importKey|name="(private|key)"/i, path);
	}
	const module = await c.get("/static/passkey.js");
	assert.equal(module.status, 200, "console.js imports ./passkey.js, so the console serves it");
	assert.equal(module.html, readFileSync(new URL("./static/passkey.js", import.meta.url), "utf8"));
});

test("The console serves each script and stylesheet its pages load, the sign-in page's too, and each module those import, as that file's bytes with a type the browser accepts", async () => {
	const c = await signedIn();
	const pages = await Promise.all(["/", "/approvals", "/batch", "/standing", "/policy", "/decisions", "/passkey"].map(async (path) => (await c.get(path)).html));
	const signin = (await client(w.base).get("/")).html;
	assert.match(signin, /<title>Sign in /);
	// Each path, with the content type a browser needs before it runs a module or applies a stylesheet.
	const JS = /^(text|application)\/javascript(;|$)/;
	const CSS = /^text\/css(;|$)/;
	const loads = new Map<string, RegExp>();
	for (const [tag, name] of [...pages, signin].join("").matchAll(/<(script|link)\b[^>]*>/g)) {
		const attr = (a: string) => new RegExp(`\\s${a}="([^"]*)"`).exec(tag)?.[1];
		const src = attr("src");
		const href = attr("href");
		if (name === "script" && src) loads.set(src, JS);
		if (name === "link" && attr("rel") === "stylesheet" && href) loads.set(href, CSS);
	}
	assert.ok(loads.has("/static/console.js") && loads.has("/static/console.css"), [...loads.keys()].join(", "));
	// A Map's loop also visits what the loop adds, so each import is fetched in turn.
	for (const [path, type] of loads) {
		const r = await c.raw(path);
		assert.equal(r.status, 200, path);
		assert.match(r.headers.get("content-type") ?? "", type, path);
		const text = await r.text();
		assert.equal(text, readFileSync(new URL(`.${path}`, import.meta.url), "utf8"), path);
		if (path.endsWith(".js")) for (const [, rel] of text.matchAll(/^import .* from "(\.\/[^"]+)";$/gm)) loads.set(new URL(rel as string, `http://console${path}`).pathname, JS);
	}
	assert.ok(loads.has("/static/passkey.js") && loads.has("/static/timer.js"), [...loads.keys()].join(", "));
});

test("The owner enrolls a first passkey through the operator's step, adds a second that the first signs, and removes the first; a record the first signed stays in force until then", async () => {
	const h = await harness("passkeys", { enrolled: false });
	try {
		const c = client(h.base);
		await c.signIn();
		const a = h.authenticator;
		const empty = await c.get("/passkey");
		assert.match(empty.html, /No passkey is enrolled yet/);
		assert.match(empty.html, /<form method="post" action="\/passkey\/enroll"/, "the operator's signed record is pasted here");
		assert.match((await c.post("/passkey/enroll", { document: canonical({ ...a.record, signature: a.sign(canonical(a.record)) }) })).html, /Control refused: owner signature required\./, "a passkey cannot enroll itself");
		assert.match((await c.post("/passkey/enroll", { document: signDocument(a.record, h.owner.privateKey) })).html, /Enrolled\./);
		const decisions = Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: "x", decided_on: "2026-11-30", review_on: "2027-11-30" }]));
		const body = field((await c.post("/decisions/preview", { document: JSON.stringify(decisions) })).html, "body");
		assert.match((await c.post("/decisions/sign", { body, signature: a.sign(body) })).html, /Signed\./);
		const today = "2026-12-05" as never;
		assert.deepEqual(await h.a.startRefusals("production", today), []);
		const b = softPasskey("localhost", h.base, h.entity);
		const one = await c.get("/passkey");
		assert.match(one.html, new RegExp(`data-enroll data-rp-id="localhost" data-owner="[^"]*" data-credentials="${a.passkey.credentialId}"`), "the enrolled passkey signs the next one");
		assert.match((await c.post("/passkey/enroll", { body: canonical(b.record), signature: b.sign(canonical(b.record)) })).html, /Control refused: owner signature required\./);
		assert.match((await c.post("/passkey/enroll", { body: canonical(b.record), signature: a.sign(canonical(b.record)) })).html, /Enrolled\./);
		assert.deepEqual(await h.a.startRefusals("production", today), [], "replacing the passkey keeps the record A signed in force");
		const two = await c.get("/passkey");
		assert.match(two.html, new RegExp(`data-credentials="${a.passkey.credentialId} ${b.passkey.credentialId}"`));
		const removal = field(two.html, "body");
		assert.deepEqual(Object.keys(JSON.parse(removal)), ["credential_id", "entity", "removed_at"]);
		assert.equal(JSON.parse(removal).entity, h.entity, "the removal names the console's entity");
		assert.match(two.html, new RegExp(`data-enroll [^>]*data-entity="${h.entity}"`), "and so does the record the browser builds for a new passkey");
		assert.equal(JSON.parse(removal).credential_id, a.passkey.credentialId);
		assert.match((await c.post("/passkey/remove", { body: removal, signature: b.sign(removal) })).html, /Removed\./);
		assert.doesNotMatch((await c.get("/passkey")).html, new RegExp(`data-credentials="[^"]*${a.passkey.credentialId}`));
		assert.equal((await h.a.startRefusals("production", today)).length, OWNER_DECISION_IDS.length, "the README's stated effect: what A signed no longer verifies");
		const events = (await h.s.admin.query("select type, payload from event where type like 'owner.passkey_%' order by chain, seq")).rows;
		assert.deepEqual(events.map((e) => [e.type, e.payload.session.oid]), [["owner.passkey_enrolled", OWNER.oid], ["owner.passkey_enrolled", OWNER.oid], ["owner.passkey_removed", OWNER.oid]]);
	} finally {
		await h.close();
	}
});

test("The owner who lost the only passkey removes it with the owner key from the passkey page, enrolls a new one the same way, and signs with it", async () => {
	const h = await harness("recovery");
	try {
		const c = client(h.base);
		await c.signIn();
		const a = h.authenticator.passkey.credentialId;
		const page = (await c.get("/passkey")).html;
		const shown = new RegExp(`<pre class="doc" data-removal="${a}">([^<]*)</pre>`).exec(page)?.[1] ?? "";
		const record = shown.replace(/&(quot|#39|lt|gt|amp);/g, (_, e: string) => ({ quot: '"', "#39": "'", lt: "<", gt: ">", amp: "&" })[e] as string);
		assert.deepEqual(Object.keys(JSON.parse(record || "{}")), ["credential_id", "entity", "removed_at"], "the page shows the removal record's canonical body for the operator");
		assert.equal(record, canonical(JSON.parse(record)));
		assert.match(page, /<form method="post" action="\/passkey\/remove" class="editor">.*<textarea id="document" name="document"/s, "and a box for the record the operator signs with the owner key");
		assert.doesNotMatch(page, /pkcs8|importKey|name="(private|key)"/i, "the page never asks for a private key");
		// The operator's step, offline: passkey.ts signs the record with the owner key.
		assert.match((await c.post("/passkey/remove", { document: h.operatorSigns(JSON.parse(record)) })).html, /Removed\./);
		const again = await c.post("/passkey/remove", { document: h.operatorSigns(JSON.parse(record)) });
		assert.deepEqual([again.status, /Control refused: wrong state\./.test(again.html)], [200, true], "a second removal of the same passkey is refused, not an error");
		const none = (await c.get("/passkey")).html;
		assert.match(none, /No passkey is enrolled yet/);
		const b = softPasskey("localhost", h.base, h.entity);
		assert.match((await c.post("/passkey/enroll", { document: h.operatorSigns(b.record) })).html, /Enrolled\./);
		const decisions = Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: "x", decided_on: "2026-11-30", review_on: "2027-11-30" }]));
		const body = field((await c.post("/decisions/preview", { document: JSON.stringify(decisions) })).html, "body");
		assert.match((await c.post("/decisions/sign", { body, signature: h.authenticator.sign(body) })).html, /Control refused: owner signature required\./, "the lost passkey signs nothing");
		assert.match((await c.post("/decisions/sign", { body, signature: b.sign(body) })).html, /Signed\. The owner decision record is version 1\./);
		assert.deepEqual(await h.a.startRefusals("production", "2026-12-05" as never), []);
	} finally {
		await h.close();
	}
});

test("The passkey page lists the passkeys control verifies, not the owner_passkey rows: a forged enrollment or removal row changes nothing", async () => {
	const h = await harness("forged");
	try {
		const c = client(h.base);
		await c.signIn();
		const a = h.authenticator.passkey.credentialId;
		const credentials = async () => (/data-enroll data-rp-id="localhost" data-owner="[^"]*" data-credentials="([^"]*)"/.exec((await c.get("/passkey")).html)?.[1] ?? "").split(" ").filter(Boolean);
		// office_control inserts rows that the owner key and no enrolled passkey signed.
		const forged = softPasskey("localhost", h.base, h.entity);
		await h.s.control.query("insert into owner_passkey (entity, credential_id, act, document) values ($1, $2, 'enrolled', $3)", [h.entity, forged.passkey.credentialId, canonical({ ...forged.record, signature: forged.sign(canonical(forged.record)) })]);
		assert.deepEqual(await credentials(), [a], "a forged enrollment is not listed");
		// The owner loses the only real passkey: with the forged row left, the page offers Create again.
		assert.match((await c.post("/passkey/remove", { document: h.operatorSigns({ credential_id: a, entity: h.entity, removed_at: new Date().toISOString() }) })).html, /Removed\./);
		const none = (await c.get("/passkey")).html;
		assert.match(none, /No passkey is enrolled yet/);
		assert.match(none, /<button class="primary">Create a passkey<\/button>/);
		assert.doesNotMatch(none, /action="\/passkey\/remove"/);
		const b = softPasskey("localhost", h.base, h.entity);
		assert.match((await c.post("/passkey/enroll", { document: h.operatorSigns(b.record) })).html, /Enrolled\./);
		await h.s.control.query("insert into owner_passkey (entity, credential_id, act, document) values ($1, $2, 'removed', '{}')", [h.entity, b.passkey.credentialId]);
		assert.deepEqual(await credentials(), [b.passkey.credentialId], "a forged removal hides no passkey control still accepts");
		assert.match((await c.post("/passkey/remove", { document: h.operatorSigns({ credential_id: b.passkey.credentialId, entity: h.entity, removed_at: new Date().toISOString() }) })).html, /Removed\./, "nor blocks the owner's signed removal");
		assert.deepEqual(await credentials(), []);
	} finally {
		await h.close();
	}
});

test("When the start check would refuse the owner decision record, the decisions page names the version, why, and that it must be signed again", async () => {
	const h = await harness("decision_state");
	try {
		const c = client(h.base);
		await c.signIn();
		const a = h.authenticator;
		const b = softPasskey("localhost", h.base, h.entity);
		assert.match((await c.post("/passkey/enroll", { body: canonical(b.record), signature: a.sign(canonical(b.record)) })).html, /Enrolled\./);
		const decisions = Object.fromEntries(OWNER_DECISION_IDS.map((id) => [id, { answer: "x", decided_on: "2026-11-30", review_on: "2027-11-30" }]));
		const sign = async (d: unknown, by: typeof b) => {
			const body = field((await c.post("/decisions/preview", { document: JSON.stringify(d) })).html, "body");
			return (await c.post("/decisions/sign", { body, signature: by.sign(body) })).html;
		};
		assert.match(await sign(decisions, a), /Signed\. The owner decision record is version 1\./);
		const today = new Date().toISOString().slice(0, 10) as never;
		assert.deepEqual(await h.a.startRefusals("production", today), []);
		assert.match((await c.get("/decisions")).html, /Version 1 is in force\./);
		const removal = canonical({ credential_id: a.passkey.credentialId, entity: h.entity, removed_at: new Date().toISOString() });
		assert.match((await c.post("/passkey/remove", { body: removal, signature: b.sign(removal) })).html, /Removed\./);
		assert.equal((await h.a.startRefusals("production", today)).length, OWNER_DECISION_IDS.length, "start refuses the record the removed passkey signed");
		const refused = (await c.get("/decisions")).html;
		assert.doesNotMatch(refused, /Version 1 is in force/);
		assert.match(refused, /Version 1 is not in force: its signature no longer verifies[^<]*Production will not start until you sign it again/);
		assert.match(await sign({ ...decisions, "O-3": { ...decisions["O-3"], review_on: "2026-01-01" } }, b), /Signed\. The owner decision record is version 2\./);
		assert.deepEqual(await h.a.startRefusals("production", today), ["owner_decision_stale:O-3"]);
		assert.match((await c.get("/decisions")).html, /Version 2 is signed, but production will not start: O-3 is past its review date\. Sign a new version that answers it\./);
	} finally {
		await h.close();
	}
});

test("The inbox shows only this entity's requests", async () => {
	const c = await signedIn();
	const mine = await w.submit("example-hosting");
	const theirs = (
		await rows(
			`insert into action_request (id, task, requester, digest, action, state)
			select 'req_' || lpad('9', 26, '9'), task, requester, encode(sha256(convert_to(digest || 'x', 'UTF8')), 'hex'), jsonb_set(action, '{entity}', '"ent_00000000000000000000000000"'), state
			from action_request where id = $1 returning id`,
			[mine.request],
		)
	)[0].id;
	await rows("insert into approval_hop (action_request, hop, approvers, reason) values ($1, 1, '{owner}', 'routed')", [theirs]);
	const inbox = await c.get("/approvals");
	assert.match(inbox.html, new RegExp(`id="${mine.request}"`));
	assert.doesNotMatch(inbox.html, new RegExp(theirs));
});

test("Every page sends the content security policy, and the session cookie is HttpOnly and SameSite", async () => {
	const anon = client(w.base);
	const start = await anon.raw("/signin");
	assert.match(start.headers.getSetCookie().join(), /office_signin=[^;]+; Path=\/; HttpOnly; SameSite=Lax/);
	const c = await signedIn();
	for (const path of ["/", "/approvals", "/batch", "/standing", "/policy", "/decisions", "/passkey"]) {
		const r = await c.raw(path);
		assert.equal(r.status, 200, path);
		assert.equal(r.headers.get("content-security-policy"), "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", path);
		assert.equal(r.headers.get("x-content-type-options"), "nosniff");
	}
	const idp = await fetch((await anon.raw("/signin")).headers.get("location") ?? "", { redirect: "manual" });
	const callback = await anon.raw(idp.headers.get("location") ?? "");
	assert.match(callback.headers.getSetCookie().join(), /office_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=28800/);
});

test("A session ends after eight hours, and a sign-in's state works once", async () => {
	const c = await signedIn();
	w.skew(8 * 3_600_000 + 1000);
	try {
		assert.match((await c.get("/")).html, /Sign in with Microsoft/);
		assert.equal((await c.post("/stop", { scope: "portfolio" })).status, 401);
	} finally {
		w.skew(0);
	}
	assert.match((await c.get("/")).html, /Sign in with Microsoft/, "an expired session stays ended");
	// The tenant answers the same authorize URL twice with two codes for one state. The second must not sign in.
	const start = await fetch(`${w.base}/signin`, { redirect: "manual" });
	const cookie = start.headers.getSetCookie()[0]?.split(";")[0] ?? "";
	const authorize = start.headers.get("location") ?? "";
	const callback = async () => (await fetch(authorize, { redirect: "manual" })).headers.get("location") ?? "";
	assert.equal((await fetch(await callback(), { headers: { cookie }, redirect: "manual" })).status, 303, "the first callback signs in");
	assert.equal((await fetch(await callback(), { headers: { cookie }, redirect: "manual" })).status, 401, "the same sign-in state a second time");
	assert.equal((await fetch(await callback(), { redirect: "manual" })).status, 401, "a callback without its sign-in cookie");
	// A sign-in's state lapses after 10 minutes.
	const late = await fetch(`${w.base}/signin`, { redirect: "manual" });
	const lateCookie = late.headers.getSetCookie()[0]?.split(";")[0] ?? "";
	const lateCallback = (await fetch(late.headers.get("location") ?? "", { redirect: "manual" })).headers.get("location") ?? "";
	w.skew(10 * 60_000 + 1000);
	try {
		assert.equal((await fetch(lateCallback, { headers: { cookie: lateCookie }, redirect: "manual" })).status, 401, "a sign-in state older than 10 minutes");
	} finally {
		w.skew(0);
	}
});

test("Pending sign-ins are bounded: a flood of sign-in starts drops the oldest, and a fresh one still signs in", async () => {
	const first = client(w.base);
	const idp = await fetch((await first.raw("/signin")).headers.get("location") ?? "", { redirect: "manual" });
	for (let i = 0; i < 200; i++) await fetch(`${w.base}/signin`, { redirect: "manual" });
	assert.equal((await first.raw(idp.headers.get("location") ?? "")).status, 401, "the oldest pending sign-in was dropped");
	assert.equal((await client(w.base).signIn()).status, 200);
});

test("Banners come from the console's own outcome, never from the URL", async () => {
	const c = await signedIn();
	const r = await c.get("/?refused=call_support_at_evil.example&done=Your%20account%20is%20verified");
	assert.doesNotMatch(r.html, /evil\.example|account is verified/);
	const stopped = await c.post("/stop", { scope: "portfolio" });
	assert.match(stopped.html, /Stopped\. No new capability/);
	assert.doesNotMatch((await c.get("/")).html, /Stopped\. No new capability/, "a banner shows once");
	const hold = (await rows("select id from hold where scope = 'portfolio' and released_at is null"))[0].id;
	await c.post("/resume", { hold });
});

test("A malformed form is refused, not answered with a server error", async () => {
	const c = await signedIn();
	const fields = { business: w.businesses[0] as string, kind: "purchase", counterparty: "example-hosting", per_action: "336", period: "672", period_days: "30", plan_unit: "28", plan_term: "12" };
	const r = await c.post("/standing/draft", { ...fields, days: "abc" });
	assert.equal(r.status, 200);
	assert.match(r.html, /Control refused: lasts must be a whole number of days\./);
	for (const path of ["/policy/preview", "/decisions/preview"]) {
		const draft = await c.post(path, { document: "{ not json" });
		assert.equal(draft.status, 422, path);
		assert.match(draft.html, /the document is not JSON/, path);
	}
	c.forgetCsrf("é".repeat(32));
	assert.equal((await c.post("/stop", { scope: "portfolio" })).status, 403, "a same-length multibyte CSRF value");
});

test("L149: the owner approves or declines the CEO's request for more cash on its batch item, which shows what it was compared with", async () => {
	const c = await signedIn();
	const [biz] = w.businesses as unknown as [string];
	const policyVersion = (await rows("select id from policy_version where entity = $1 order by version desc limit 1", [w.entity]))[0].id;
	const before = (await rows("select state from business where id = $1", [biz]))[0].state;
	const admin = await w.s.admin.connect();
	const state = (to: string) => admin.query("set session_replication_role = replica").then(() => admin.query("update business set state = $2 where id = $1", [biz, to])).then(() => admin.query("reset session_replication_role"));
	await state("operating");
	const [had] = await rows("select limit_cents::int as cents from ceiling where business = $1 and kind = 'tranche'", [biz]);
	const ask = async (over: Record<string, unknown> = {}) => {
		const ox = newId("owner_exception");
		const owner_capital = { proposal: 1, forecast: newId("forecast"), commitment_cents: 40_000, loss_cents: 12_000, concentration: "checked", downside_limit_cents: 50_000, concentration_limit_bps: 6_000, venture_committed_cents: 20_000, portfolio_committed_cents: 80_000, purpose: "a <second> channel", stop_condition: "stop at a $120 loss", ...over };
		await rows("insert into owner_exception (id, business, deadline, act) values ($1, $2, now() + interval '7 days', 'decide the cash')", [ox, biz]);
		await w.s.control.query("select append_event($1, 'owner.exception_opened', $2, $3, $4, $5)", [newId("event"), w.entity, biz, policyVersion, { owner_exception: ox, act: "decide the cash", owner_capital }]);
		return ox;
	};
	const item = async (ox: string) => new RegExp(`<li[^>]*data-exception="${ox}">[^]*?</form></details></li>`).exec((await c.get("/batch")).html)![0];
	const done = async (ox: string) => (await rows("select cleared_at is not null as done from owner_exception where id = $1", [ox]))[0].done;
	const tranche = async () => (await rows("select limit_cents::int as cents from ceiling where business = $1 and kind = 'tranche'", [biz]))[0]?.cents ?? 0;
	try {
		const ox = await ask();
		const li = await item(ox);
		assert.match(li, /<span class="n">\$400\.00<\/span>/, "it sorts by the cash it asks for");
		assert.match(li, /\$400\.00\. All this venture may ever spend rises from \$200\.00 to \$600\.00\./);
		assert.match(li, /a &lt;second&gt; channel/);
		assert.match(li, /stop at a \$120 loss/);
		assert.match(li, /It loses \$120\.00 in the CEO&#39;s low case\. The limit is \$500\.00\./);
		assert.match(li, /50\.0% of the money committed to ventures\. The limit is 60\.00%\./);
		assert.doesNotMatch(li, /Postal address/);
		assert.match(await item(await ask({ loss_cents: 0, concentration: "single_venture", portfolio_committed_cents: 20_000 })), /It loses nothing[^]*No other venture holds money, so there is no share to limit\./);
		assert.match((await c.post("/batch/clear", { exception: ox })).html, /Control refused: capital decision required\./, "Done alone answers nothing");
		assert.match((await c.post("/batch/clear", { exception: ox, capital_outcome: "" })).html, /capital decision required/);
		assert.match((await c.post("/batch/clear", { exception: ox, capital_outcome: "declined", capital_reason: " " })).html, /capital reason required/);
		assert.equal(await done(ox), false);
		assert.match((await c.post("/batch/clear", { exception: ox, capital_outcome: "declined", capital_reason: "after March" })).html, /recorded, and the CEO reads why you declined\./);
		assert.deepEqual([await done(ox), await tranche()], [true, had?.cents ?? 0]);
		const yes = await ask();
		assert.match((await c.post("/batch/clear", { exception: yes, capital_outcome: "approved", capital_reason: "" })).html, /recorded, and the venture&#39;s tranche is raised\./);
		assert.deepEqual([await done(yes), await tranche()], [true, (had?.cents ?? 0) + 40_000]);
	} finally {
		await state(before);
		admin.release();
	}
});

test("L163: the owner makes an approved purchase from its batch item, which says what to buy, at what price and where, and answers whether it was bought", async () => {
	const c = await signedIn();
	const at = () => new Date().toISOString() as Instant;
	const terms = { period: "once", unit_cents: 2000, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 };
	// A purchase names every tranche its venture holds, such as the one the test above raised.
	const ceilings = (await rows("select id from ceiling where business = $1", [w.businesses[0]])).map((x) => x.id);
	const asked = async (over: Record<string, unknown> = {}) => {
		const sub = await w.a.submit({ requester: w.role.worker, task: w.task, draft: w.purchase({ vendor: "example-domains", terms, ceilings, ...over }), at: at() });
		assert.ok(sub.ok, JSON.stringify(sub));
		const { request, approvers } = sub.value;
		assert.ok((await w.a.decide({ request, approver: w.role[approvers[0] as "gm"], outcome: { outcome: "approved", expires_at: new Date(Date.now() + 2 * 86_400_000).toISOString() as Instant }, at: at() })).ok);
		const held = await w.a.reserve({ request, at: at() });
		assert.ok(held.ok, JSON.stringify(held));
		const ask = await w.a.askOwner({ request, at: at() });
		assert.ok(ask.ok, JSON.stringify(ask));
		return { request, ox: ask.value.owner_exception };
	};
	const item = async (ox: string) => new RegExp(`<li[^>]*data-exception="${ox}">[^]*?</form></details></li>`).exec((await c.get("/batch")).html)![0];
	const stateOf = async (request: string) => (await rows("select state from action_request where id = $1", [request]))[0].state;
	const one = await asked({ instructions: "Buy the <Starter> plan.\nTurn auto-renew off." });
	const li = await item(one.ox);
	assert.match(li, /<span class="n">\$20\.00<\/span>/, "it sorts by the money it holds");
	assert.match(li, /What to buy<\/dt><dd class="question">Buy the &lt;Starter&gt; plan\.\nTurn auto-renew off\.<\/dd>/);
	assert.match(li, /Price<\/dt><dd>\$20\.00 once<\/dd>/);
	assert.match(li, /Pay with<\/dt><dd>[a-z0-9-]+, only at the address below<\/dd>/);
	assert.match(li, /Where<\/dt><dd><a href="https:\/\/[^"/]+\/" rel="noreferrer">/, "it links the vendor's own site");
	assert.doesNotMatch(li, /Postal address/);
	assert.match((await c.post("/batch/clear", { exception: one.ox })).html, /Control refused: outcome required\./, "Done alone answers nothing");
	assert.match((await c.post("/batch/clear", { exception: one.ox, hand_outcome: "not_done", hand_reason: " " })).html, /outcome reason required/);
	assert.equal(await stateOf(one.request), "ready");
	assert.match((await c.post("/batch/clear", { exception: one.ox, hand_outcome: "done", hand_reason: "" })).html, /recorded, and the request is recorded as done\./);
	assert.equal(await stateOf(one.request), "succeeded");
	const two = await asked();
	assert.match(await item(two.ox), /The request does not say\./);
	assert.match((await c.post("/batch/clear", { exception: two.ox, hand_outcome: "not_done", hand_reason: "It costs more now" })).html, /recorded, and the role that asked reads why\./);
	assert.equal(await stateOf(two.request), "failed");
	// A card change says what to do and where, and has no purchase's facts.
	const task = newId("task") as typeof w.task;
	await rows("insert into task (id, business, task_type, owner_role, deadline) select $1, null, task_type, owner_role, deadline from task where id = $2", [task, w.task]);
	const card = await w.a.submit({ requester: w.role.gm, task, draft: { kind: "card.unfreeze", entity: w.entity, business: null, card: "card-1", expires_at: new Date(Date.now() + 2 * 86_400_000).toISOString() as Instant }, at: at() });
	assert.ok(card.ok, JSON.stringify(card));
	const { request } = card.value;
	for (const by of ["ceo", "controller"] as const) assert.ok((await w.a.decide({ request, approver: w.role[by], outcome: { outcome: "approved", expires_at: new Date(Date.now() + 2 * 86_400_000).toISOString() as Instant }, at: at() })).ok);
	assert.ok((await w.a.reserve({ request, at: at() })).ok);
	const ask = await w.a.askOwner({ request, at: at() });
	assert.ok(ask.ok, JSON.stringify(ask));
	const three = await item(ask.value.owner_exception);
	assert.match(three, /Unfreeze the card card-1 at Mercury/);
	assert.match(three, /Did you do it\?/);
	assert.match(three, /href="https:\/\/app\.mercury\.com\/"/);
	assert.doesNotMatch(three, /What to buy|Did you buy it/);
	assert.match((await c.post("/batch/clear", { exception: ask.value.owner_exception, hand_outcome: "done", hand_reason: "" })).html, /recorded as done\./);
	assert.equal(await stateOf(request), "succeeded");
});

test("L148: the CEO's proposed standing authorization is signed from its batch item with the terms shown there, and the item then says so", async () => {
	const c = await signedIn();
	const [biz] = w.businesses as unknown as [string];
	const policyVersion = (await rows("select id from policy_version where entity = $1 order by version desc limit 1", [w.entity]))[0].id;
	const ox = newId("owner_exception");
	const standing = { kind: "purchase", business: biz, counterparty: "example-<hosting>", caps: { per_action_cents: 33_605, period_cents: 67_210, period_days: 30 }, conditions: [{ condition: "plan", period: "month", unit_cents: 2_800, min_term_months: 12 }], days: 60, reason: "You approved the plan's last two renewals", past: { requests: 2, cents: 67_210, missed: 1, instances: [{ request: newId("action_request"), at: "2026-11-02T09:00:00.000Z", cents: 33_605, state: "pending_approval" }, { request: newId("action_request"), at: "2026-12-02T09:00:00.000Z", cents: 33_605, state: "succeeded" }] } };
	await rows("insert into owner_exception (id, business, deadline, act) values ($1, $2, now() + interval '7 days', 'decide the proposal')", [ox, biz]);
	await w.s.control.query("select append_event($1, 'owner.exception_opened', $2, $3, $4, $5)", [newId("event"), w.entity, biz, policyVersion, { owner_exception: ox, act: "decide the proposal", standing }]);
	const item = (html: string) => new RegExp(`<li[^>]*data-exception="${ox}">[^]*?</form></details></li>`).exec(html)![0];
	const li = item((await c.get("/batch")).html);
	assert.match(li, /purchase from example-&lt;hosting&gt;, only at \$28\.00 a month for at least 12 months/);
	assert.match(li, /\$336\.05 each, \$672\.10 in any 30 days/);
	assert.match(li, /60 days from your signature/);
	assert.match(li, /It would have approved 2 requests that came to you, \$672\.10 in all, and left you 1 outside its terms\./);
	assert.match(li, /2026-11-02 09:00 UTC · \$336\.05 · pending approval/);
	assert.doesNotMatch(li, /Postal address/);
	// Its form opens the document the owner signs, with the proposal's own terms.
	const fields = Object.fromEntries([...li.split("</form>")[0]!.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!.replaceAll("&lt;", "<").replaceAll("&gt;", ">")]));
	const { csrf: _, ...asked } = fields;
	const sign = (await c.post("/standing/draft", asked)).html;
	const body = JSON.parse(/<textarea[^>]*>([^<]*)<|<pre[^>]*>([^<]*)</.exec(sign)!.slice(1).find(Boolean)!.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">"));
	assert.deepEqual([body.kind, body.business, body.counterparty, body.caps, body.conditions, (Date.parse(body.expires_at) - Date.parse(body.signed_at)) / 86_400_000], ["purchase", biz, standing.counterparty, standing.caps, standing.conditions, 60]);
	// Signed, the item says when and offers no second signature. Done closes it.
	await rows("insert into standing_authorization (entity, owner, kind, business, counterparty, caps, conditions, signed_at, expires_at, id, signature) values ($1, $2, 'purchase', $3, $4, $5, $6, now(), now() + interval '60 days', $7, 'x')", [w.entity, w.role.owner, biz, standing.counterparty, standing.caps, JSON.stringify(standing.conditions), newId("standing_authorization")]);
	const signed = item((await c.get("/batch")).html);
	assert.match(signed, /You signed one for this on /);
	assert.doesNotMatch(signed, /\/standing\/draft/);
	await c.post("/batch/clear", { exception: ox });
	assert.equal((await rows("select cleared_at is not null as done from owner_exception where id = $1", [ox]))[0].done, true);
});

// Nothing else decides a referred case, so until this page took the decision every case no playbook covers held its
// action for good, and no vendor's terms could be cited (L145).
test("L145: the owner records the decision on a referred case, which frees the action it held and says what a vendor's terms allow", async () => {
	const c = await signedIn();
	const [biz] = w.businesses as unknown as [string];
	const compliance = (await rows("select id from role where name = 'compliance'"))[0]?.id ?? (await rows("insert into role values ($1, null, 'compliance') returning id", [newId("role")]))[0].id;
	const policyVersion = (await rows("select id from policy_version where entity = $1 order by version desc limit 1", [w.entity]))[0].id;
	const cx: Ctx = { entity: w.entity, policyVersion, role: compliance, tz: "UTC" };
	const at = new Date().toISOString() as Instant;
	const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
	const referred = async (reason: string, activity: string, affected: "purchase" | null, to: "counsel" | "owner") => {
		const id = await caseTx(w.s.control, async (db) => (await openCase(db, cx, biz as never, { reason, activity, authorities: ["ftc.reviews"], affected, review_on: day(30) }, at)).case);
		await caseTx(w.s.control, (db) => referCase(db, cx, id, { to, reason: "no playbook covers it" }, at));
		return { id, ox: (await rows("select payload ->> 'owner_exception' as ox from event where type = 'owner.exception_opened' and payload ->> 'case' = $1", [id]))[0].ox as string };
	};
	const claim = await referred("advertising_claim", "a page that says it cuts bookkeeping time in half", "purchase", "counsel");
	const holds = () => rows("select h.id from hold h where h.scope_ref = $1 and h.class = 'compliance' and h.released_at is null", [biz]);
	assert.equal((await holds()).length, 1);
	const page = (await c.get("/batch")).html;
	assert.match(page, new RegExp(`The decision on case ${claim.id}`));
	assert.match(page, /a page that says it cuts bookkeeping time in half/);
	assert.match(page, /Name of the counsel who decided/);
	assert.match(page, /ftc\.reviews/);
	const word = { exception: claim.ox, case_outcome: "allow_with_conditions", conditions: "Say how it was measured\r\n\r\nKeep the study on file", decided_by: "R. Alvarez", decided_on: day(0), review_on: day(90) };
	const says = async (over: Record<string, string>, reason: RegExp) => assert.match((await c.post("/batch/clear", { ...word, ...over })).html, reason, JSON.stringify(over));
	// Done alone clears no referred case, and neither does a decision that names nobody, no day it could have been made on,
	// or conditions its outcome does not take.
	assert.match((await c.post("/batch/clear", { exception: claim.ox })).html, /Control refused: case undecided\./);
	await says({ decided_by: " " }, /invalid case decision/);
	await says({ case_outcome: "" }, /invalid case decision/);
	await says({ conditions: "" }, /invalid case decision/);
	await says({ case_outcome: "allow" }, /invalid case decision/);
	await says({ review_on: day(0) }, /invalid case decision/);
	await says({ decided_on: day(-9) }, /no human decision/);
	assert.equal((await rows("select state from compliance_case where id = $1", [claim.id]))[0].state, "referred");
	assert.equal((await rows("select count(*)::int as n from owner_exception where id = $1 and cleared_at is null", [claim.ox]))[0].n, 1, "a refused decision clears nothing");
	await says({}, /with the decision on the case\./);
	const decided = (await rows("select payload, actor from event where type = 'case.decided' and payload ->> 'case' = $1", [claim.id]))[0];
	assert.deepEqual(
		{ ...decided.payload, case: null },
		{ outcome: "allow_with_conditions", conditions: ["Say how it was measured", "Keep the study on file"], review_on: day(90), human: { by: "counsel", name: "R. Alvarez", decided_on: day(0) }, owner_exception: claim.ox, case: null },
	);
	assert.equal(decided.actor, `${w.role.owner}@office_control`);
	assert.equal((await holds()).length, 0, "the action it held is free again");
	// Reopened and sent to another person, the case takes that person's decision.
	await caseTx(w.s.control, async (db) => {
		await reopenCase(db, cx, claim.id, "the tax treatment of the refund it promises", at);
		await referCase(db, cx, claim.id, { to: "accountant", reason: "whether the refund it promises is taxed" }, at);
	});
	const again = (await rows("select payload ->> 'owner_exception' as ox from event where type = 'owner.exception_opened' and payload ->> 'case' = $1 order by seq desc limit 1", [claim.id]))[0].ox;
	assert.match((await c.get("/batch")).html, /Name of the accountant who decided/);
	await says({ exception: again, decided_by: "L. Chen" }, /with the decision on the case\./);
	assert.equal((await rows("select payload -> 'human' ->> 'by' as by from event where type = 'case.decided' and payload ->> 'case' = $1 order by seq desc limit 1", [claim.id]))[0].by, "accountant");
	// An exception that asks for no case takes no decision on one.
	const plain = (await rows("insert into owner_exception (id, business, deadline, act) values ($1, $2, now() + interval '7 days', 'Sign the packet') returning id", [newId("owner_exception"), biz]))[0].id;
	await says({ exception: plain }, /Control refused: no case\./);
	assert.match((await c.post("/batch/clear", { exception: plain })).html, /Done\./);

	// A vendor's terms: the decision says what they allow, and only then can an onboarding packet cite the case.
	const vendor = await referred("vendor_terms", "an account at Example Data", null, "owner");
	const form = (await c.get("/batch")).html;
	assert.match(form, /Your name/);
	assert.match(form, /name="automated_access"/);
	const allow = { exception: vendor.ox, case_outcome: "allow", decided_by: "Pat Owner", decided_on: day(0), review_on: day(90) };
	assert.match((await c.post("/batch/clear", allow)).html, /Control refused: terms facts missing\./);
	assert.equal(await termsAllow(w.s.control, w.entity, vendor.id), false);
	assert.match((await c.post("/batch/clear", { ...allow, data_classes: "business_internal, customer_contact", automated_access: "on", agent_use: "on", commercial_use: "on" })).html, /with the decision on the case\./);
	assert.equal(await termsAllow(w.s.control, w.entity, vendor.id), true);
	const facts = (await rows("select payload from event where type = 'case.decided' and payload ->> 'case' = $1", [vendor.id]))[0].payload;
	assert.deepEqual([facts.data_classes, facts.agent_use], [["business_internal", "customer_contact"], true]);
	const barred = await referred("vendor_terms", "an account at Example Scraper", null, "owner");
	assert.match((await c.post("/batch/clear", { ...allow, exception: barred.ox, data_classes: "", automated_access: "on", commercial_use: "on" })).html, /with the decision on the case\./);
	assert.equal(await termsAllow(w.s.control, w.entity, barred.id), false, "an unticked box is a no");
});

// Nothing in production could revoke a connector, so no venture could finish closing and no leaked key could be cut off (L146).
test("L146: the owner reads each venture's connectors and revokes one with a reason, and the batch then asks for the key it left at the provider", async () => {
	const c = await signedIn();
	const biz = w.businesses[0] as never;
	const cx = (role: string | null): ConnectorCtx => ({ entity: w.entity, role: role as never, at: new Date().toISOString() as Instant });
	const made = async (provider: string) => {
		const evidence = (await rows("select id from event order by seq desc limit 1"))[0].id;
		await caseTx(w.s.control, (db) => approveFromStep(db, cx(null), biz, provider, evidence));
		return (await rows("select id from connector where business = $1 and provider = $2 and state = 'approved'", [biz, provider]))[0].id as string;
	};
	const wish = { provider: "example-crm", purpose: "keep the <customer> list", hours_saved_month: 6, saved_cents_month: 0, projected_use: "200 contacts", scopes: ["contacts.read"] };
	const crm = await caseTx(w.s.control, (db) => propose(db, cx(w.role.gm), biz, wish));
	const sendgrid = await made("sendgrid");
	const row = (html: string, id: string) => html.split("<tr>").find((r) => r.includes(id)) ?? "";
	const page = (await c.get("/accounts")).html;
	assert.ok(crm.ok);
	assert.match(row(page, crm.value.connector), /example-crm.*proposed.*The Platform lead compares providers and decides\..*For: keep the &lt;customer&gt; list/s);
	assert.match(row(page, sendgrid), /SendGrid.*approved.*It waits on you in the weekly batch/s);
	assert.match(row(page, sendgrid), /action="\/accounts\/revoke"/);

	// A reason is asked for before control is, and an unknown connector is refused.
	assert.equal((await c.post("/accounts/revoke", { connector: sendgrid, reason: "  " })).status, 400);
	assert.match((await c.post("/accounts/revoke", { connector: "con_none", reason: "x" })).html, /Control refused: unknown connector\./);
	// Its key never reached the vault, so revoking it withdraws the ask and asks for nothing more.
	const open = () => rows("select o.act from owner_exception o join event e on e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = o.id where e.payload ->> 'connector' = $1 and o.cleared_at is null", [sendgrid]);
	assert.equal((await open()).length, 1);
	const said = (await c.post("/accounts/revoke", { connector: sendgrid, reason: "we moved the mail" })).html;
	assert.match(said, /Revoked\. Nothing goes through it from now on\./);
	assert.match(said.replace(/\s+/g, " "), /Revoked: we moved the mail\./);
	assert.deepEqual(await open(), []);
	const event = (await rows("select actor, payload from event where type = 'connector.transitioned' and payload ->> 'connector' = $1 order by seq desc limit 1", [sendgrid]))[0];
	assert.deepEqual([event.actor.split("@")[0], event.payload.to, event.payload.reason, event.payload.session.oid], [w.role.owner, "revoked", "we moved the mail", OWNER.oid]);
	assert.ok(!said.includes(`value="${sendgrid}"`), "a revoked one has no Revoke");
	assert.match((await c.post("/accounts/revoke", { connector: sendgrid, reason: "again" })).html, /Control refused: wrong state\./);
	assert.deepEqual(await rows("select state from connector where id = $1", [crm.value.connector]), [{ state: "proposed" }]);

	// A revoked one leaves the page after 30 days.
	const later = new Date(Date.now() + 31 * 86_400_000).toISOString() as Instant;
	const seen = async (at: Instant) => (await reads(w.consolePool, w.entity).connectors(at)).map((k) => k.id);
	assert.ok((await seen(new Date().toISOString() as Instant)).includes(sendgrid));
	assert.deepEqual((await seen(later)).filter((id) => [sendgrid, crm.value.connector].includes(id)), [crm.value.connector]);
});

test("L165: a connector's keys are asked for by their Key Vault names, and an answer before they are there names each one that is missing", async () => {
	const c = await signedIn();
	const biz = w.businesses[0] as never;
	const evidence = (await rows("select id from event order by seq desc limit 1"))[0].id;
	await caseTx(w.s.control, (db) => approveFromStep(db, { entity: w.entity, role: null, at: new Date().toISOString() as Instant }, biz, "stripe", evidence));
	const { id } = (await rows("select id from connector where business = $1 and provider = 'stripe' and state = 'approved'", [biz]))[0];
	const { exception, act } = (await rows("select payload ->> 'owner_exception' as exception, payload ->> 'act' as act from event where type = 'owner.exception_opened' and payload ->> 'connector' = $1", [id]))[0];
	const [key, hook] = ["stripe-restricted-key", "stripe-webhook-secret"].map((n) => `${id.replace("_", "-")}--${n}`) as [string, string];
	assert.ok(act.includes(`: ${key}, ${hook}.`), act);
	assert.ok((await c.get("/batch")).html.includes(key));
	const cleared = async () => (await rows("select cleared_at is not null as cleared from owner_exception where id = $1", [exception]))[0].cleared;
	const done = async () => (await c.post("/batch/clear", { exception, active_seconds: "60" })).html;
	assert.match(await done(), new RegExp(`Not done: Key Vault holds no secret tagged for this environment under ${key} or ${hook}\\.`));
	w.vault.add(`${id} stripe-restricted-key`);
	assert.match(await done(), new RegExp(`Not done: Key Vault holds no secret tagged for this environment under ${hook}\\.`));
	assert.equal(await cleared(), false);
	w.vault.add(`${id} stripe-webhook-secret`);
	assert.match(await done(), /Done\. 1 owner minute recorded/);
	assert.equal(await cleared(), true);
});

test("L164: the owner approves or declines an idea's market test on its batch item, which says what it risks, how it is judged and that nobody has bought anything", async () => {
	const c = await signedIn();
	const ask = async (over: Record<string, unknown> = {}) => {
		const { idea, experiment } = await marketTest(w.s, { entity: w.entity, business: newId("business"), owner: w.role.owner });
		await rows("delete from test_approval where experiment = $1", [experiment]);
		const market_test = { experiment, idea, hypothesis: "bookkeepers pay $49 for <receipts>", pass_at_least: 6, window_days: 60, refund_policy: "full refund within 30 days", spend_ceiling_cents: 8_000, stack_cents: 2_500, max_cents: 10_500, false_fail_bps: 969, false_pass_bps: 1_250, ...over };
		const ox = newId("owner_exception");
		await rows("insert into owner_exception (id, business, deadline, act) values ($1, null, now() + interval '7 days', 'decide the test')", [ox]);
		await w.s.control.query("select append_event($1, 'owner.exception_opened', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [newId("event"), w.entity, { owner_exception: ox, act: "decide the test", market_test }]);
		return { ox, experiment };
	};
	const item = async (ox: string) => new RegExp(`<li[^>]*data-exception="${ox}">[^]*?</form></details></li>`).exec((await c.get("/batch")).html)![0];
	const kept = async (experiment: string) => (await rows("select outcome, max_cents::int as max, reason from test_approval where experiment = $1", [experiment]))[0];
	const { ox, experiment } = await ask();
	const li = await item(ox);
	assert.match(li, /<span class="n">\$105\.00<\/span>/, "it sorts by the most it can cost");
	for (const said of [
		"bookkeepers pay $49 for &lt;receipts&gt;",
		"Research and a simulation only. Nobody has bought this yet.",
		"with $80.00, charged once, as its price",
		"$105.00: $80.00 of advertising and $25.00 of services.",
		"6 customers pay within 60 days of the first advert.",
		"A bad idea passes 13% of the time, and a good one fails 10% of the time.",
		"full refund within 30 days",
		"the Research lead, who pitches the idea if you approve",
		'<a href="/accounts">Accounts</a>',
	])
		assert.ok(li.includes(said), said);
	assert.doesNotMatch(li, /Postal address/);
	assert.match(await item((await ask({ pass_at_least: 1 })).ox), /1 customer pays within/);
	assert.match((await c.post("/batch/clear", { exception: ox })).html, /Control refused: test decision required\./, "Done alone answers nothing");
	assert.match((await c.post("/batch/clear", { exception: ox, test_outcome: "" })).html, /test decision required/);
	assert.match((await c.post("/batch/clear", { exception: ox, test_outcome: "declined", test_reason: " " })).html, /test reason required/);
	assert.equal(await kept(experiment), undefined);
	assert.match((await c.post("/batch/clear", { exception: ox, test_outcome: "declined", test_reason: "try $40 first" })).html, /recorded, and the Research lead reads why you declined\./);
	assert.deepEqual(await kept(experiment), { outcome: "declined", max: 10_500, reason: "try $40 first" });
	const yes = await ask();
	assert.match((await c.post("/batch/clear", { exception: yes.ox, test_outcome: "approved", test_reason: "" })).html, /recorded, and the Research lead may pitch the idea\./);
	assert.deepEqual(await kept(yes.experiment), { outcome: "approved", max: 10_500, reason: null });
});
