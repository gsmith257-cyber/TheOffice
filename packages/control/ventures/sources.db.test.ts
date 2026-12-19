// The close records' sources against Postgres (gate G-43): each source finds the business's live record and refuses the
// close, another business's never does, and with none left the close passes. Every source answers a count.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/ventures/sources.db.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type BusinessId, newId, type RoleId } from "../../core/ids.ts";
import type { VenturePolicy } from "../../core/ventures/triggers.ts";
import { after, before, test } from "../../db/db-test.ts";
import { type Scratch, scratch, world } from "../treasury/fixture.ts";
import { CHECKOUT_LIVE_SECONDS, closeSources } from "./sources.ts";
import { ventures, type VentureSources } from "./ventures.ts";

const policy: VenturePolicy = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).ventures;
// The sources with no record, stubbed to say nothing is live, so each test sees one real source at a time.
const quiet: Pick<VentureSources, "launchUntested" | "liveCampaigns" | "customersWithoutNotice" | "payingCustomers"> = {
	launchUntested: async () => 0,
	liveCampaigns: async () => 0,
	customersWithoutNotice: async () => 0,
	payingCustomers: async () => 5,
};

let s: Scratch;
let w: Awaited<ReturnType<typeof world>>;
let ceo: RoleId;
before(async () => {
	s = await scratch("sources");
	w = await world(s);
	ceo = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, 'ceo')", [ceo]);
});
after(async () => {
	await s.drop();
});

async function venture(state: string): Promise<BusinessId> {
	const id = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture venture', $3)", [id, w.entity, state]);
	return id;
}
async function gm(business: BusinessId): Promise<RoleId> {
	const id = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'gm')", [id, business]);
	return id;
}
// A venture winding down, and its close: its GM decides, and the CEO verifies, standing in as director for a venture in
// the CEO pool.
async function winding() {
	const business = await venture("winding_down");
	return { business, close: { entity: w.entity, business, event: "commercially_closed", by: await gm(business), verifiedBy: ceo, at: new Date().toISOString() } as const };
}
// A provider.called row of the business, recorded the given seconds ago on the database's clock, as the executor writes
// it before a call: a hosted checkout's says so. Written directly, as delivery's test does, so its time can be in the
// past; its chain position and hash are placeholders no test here verifies.
let row = 0;
async function called(business: BusinessId, secondsAgo: number, checkout: boolean): Promise<void> {
	const n = ++row;
	await s.admin.query(
		`insert into event (id, chain, seq, type, at, entity, business, actor, policy_version, payload, prev_hash, hash)
		values ($1, 'general', $2, 'provider.called', now() - make_interval(secs => $3), $4, $5, 'office_executor', (select id from policy_version where entity = $4 limit 1), $6, repeat('0', 64), $7)`,
		[newId("event"), 2_000_000 + n, secondsAgo, w.entity, business, { connector: "con_fixture", operation: checkout ? "checkout" : "refund_lookup", ...(checkout ? { checkout: true } : {}) }, createHash("sha256").update(`sources-${n}`).digest("hex")],
	);
}

test("G-43: a hosted checkout that may still take a payment refuses commercially_closed; an expired one, another call or another business's checkout does not", async () => {
	const live = closeSources(s.control);
	const v = ventures({ pool: s.control, policy, sources: { ...quiet, liveSubscriptions: live.liveSubscriptions, liveCheckouts: live.liveCheckouts } });
	const { business, close } = await winding();
	// Opened a minute past Stripe's 24 hours: its session may have been created up to the landing bound later.
	await called(business, 24 * 3600 + 60, true);
	assert.deepEqual(await v.move(close), { ok: false, reason: "live_checkout" });
	const c = await s.control.connect();
	try {
		assert.equal(await live.liveCheckouts(c, business), 1);
	} finally {
		c.release();
	}
	const { business: quietOne, close: quietClose } = await winding();
	// Older than any session lives, a call that is no checkout, and a live checkout of another business: none blocks.
	await called(quietOne, CHECKOUT_LIVE_SECONDS + 60, true);
	await called(quietOne, 10, false);
	await called(business, 10, true);
	assert.deepEqual(await v.move(quietClose), { ok: true, from: "winding_down", to: "commercially_closed" });
});

test("G-43: a subscription that still renews refuses the close of its own business only", async () => {
	const live = closeSources(s.control);
	const v = ventures({ pool: s.control, policy, sources: { ...quiet, liveCheckouts: live.liveCheckouts, liveSubscriptions: live.liveSubscriptions } });
	const a = await winding();
	const b = await winding();
	await s.admin.query("insert into subscription (id, business, owner_role, renews_on, monthly_cents, min_term_months) values ($1, $2, $3, current_date + 20, 2900, 1)", [newId("subscription"), a.business, a.close.by]);
	assert.deepEqual(await v.move(a.close), { ok: false, reason: "live_subscription" });
	assert.deepEqual(await v.move(b.close), { ok: true, from: "winding_down", to: "commercially_closed" });
});

// Each source's record, written as its writer would, for one business.
const at = () => new Date().toISOString();
async function taskOf(business: BusinessId, type: string, owner: RoleId): Promise<string> {
	await s.admin.query("insert into task_type (id, name, automation_level) values ($1, $2, 'L1') on conflict (name) do nothing", [newId("task_type"), type]);
	const id = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, (select id from task_type where name = $3), $4, now() + interval '1 day')", [id, business, type, owner]);
	return id;
}
async function mailSend(task: string, requester: RoleId, x: { business: BusinessId; customer: string; state: string; thread?: boolean; expiresIn?: string; sale?: string }): Promise<void> {
	const action = {
		kind: "mail.send",
		entity: w.entity,
		business: x.business,
		to: { customer: x.customer },
		body_sha256: "0".repeat(64),
		data: ["customer_personal"],
		expires_at: new Date(Date.now() + 86_400_000 * (x.expiresIn === "past" ? -1 : 1)).toISOString(),
		in_pattern: false,
		thread: x.thread ? { connector: "con_x", mailbox: "m", message: "x" } : null,
		...(x.sale ? { purpose: { transactional: { charge: x.sale } }, sale: x.sale } : {}),
	};
	await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, $6)", [newId("action_request"), task, requester, createHash("sha256").update(newId("event")).digest("hex"), action, x.state]);
}
async function contact(business: BusinessId, customer: string, state: "confirmed" | "pending"): Promise<void> {
	await s.admin.query("insert into customer_contact (business, customer, address, state, recorded_at, confirmed_at) values ($1, $2, $3, $4, now(), $5)", [business, customer, `${customer.toLowerCase()}@example.com`, state, state === "confirmed" ? at() : null]);
}
let charge = 0;
async function sale(connector: string, business: BusinessId, payer: string | null, after?: "refunded" | "partly_refunded" | "disputed"): Promise<void> {
	const ch = `ch_s${++charge}`;
	const row = (type: string, amount: number, p: string | null) =>
		s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at, payer) values ($1, $2, $3, $4, $5, $6, $7, now(), $8)", [connector, `evt_s${charge}${type.replace(/\W/g, "")}`, w.entity, business, type, ch, amount, p]);
	await row("charge.succeeded", 2900, payer);
	if (after === "refunded") await row("charge.refunded", 2900, null);
	if (after === "partly_refunded") await row("charge.refunded", 1000, null);
	if (after === "disputed") await row("charge.dispute.created", 2900, null);
}

test("G-43 and G-18: each source answers a count from its own business's records, never null", async () => {
	const src = closeSources(s.control);
	const a = await winding();
	const b = await winding();
	const counts = async (business: BusinessId) => {
		const c = await s.control.connect();
		try {
			return Object.fromEntries(await Promise.all((["launchUntested", "liveCampaigns", "customersWithoutNotice", "payingCustomers"] as const).map(async (k) => [k, await src[k](c, business)])));
		} finally {
			c.release();
		}
	};
	assert.deepEqual(await counts(a.business), { launchUntested: 4, liveCampaigns: 0, customersWithoutNotice: 0, payingCustomers: 0 });

	// Launch tests: one row per area the GM's launch.tests record showed.
	for (const area of ["checkout", "refund"]) await s.admin.query("insert into launch_test (business, area, evidence, recorded_at, recorded_by) values ($1, $2, $3, now(), $4)", [a.business, area, newId("event"), a.close.by]);
	// Campaigns: an approved new message, and a live standing authorization for mail.send. A reply, a sent one, an expired
	// one, a wind-down notice and a transactional message about a sale (L41) are none.
	const work = await taskOf(a.business, "gm.daily_review", a.close.by);
	const notice = await taskOf(a.business, "gm.wind_down_notice", a.close.by);
	await mailSend(work, a.close.by, { business: a.business, customer: "cus_x", state: "approved" });
	await mailSend(work, a.close.by, { business: a.business, customer: "cus_x", state: "approved", sale: "ch_s1" });
	await mailSend(work, a.close.by, { business: a.business, customer: "cus_x", state: "approved", thread: true });
	await mailSend(work, a.close.by, { business: a.business, customer: "cus_x", state: "succeeded" });
	await mailSend(work, a.close.by, { business: a.business, customer: "cus_x", state: "approved", expiresIn: "past" });
	await mailSend(notice, a.close.by, { business: a.business, customer: "cus_y", state: "approved" });
	const owner = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, 'owner')", [owner]);
	await s.admin.query(
		`insert into standing_authorization (id, entity, owner, kind, business, counterparty, caps, conditions, signed_at, expires_at, signature)
		values ($1, $2, $3, 'mail.send', $4, 'cus_x', '{"per_action_cents": 1, "period_cents": 1, "period_days": 30}', '[]', now() - interval '1 day', now() + interval '1 day', 'sig')`,
		[newId("standing_authorization"), w.entity, owner, a.business],
	);
	// Notices: three confirmed customers and a pending one; a succeeded notice reaches one, and a sent ordinary message,
	// an unsent notice and another business's notice reach nobody.
	for (const [customer, state] of [["cus_x", "confirmed"], ["cus_y", "confirmed"], ["cus_z", "confirmed"], ["cus_p", "pending"]] as const) await contact(a.business, customer, state);
	await mailSend(notice, a.close.by, { business: a.business, customer: "cus_z", state: "succeeded" });
	const other = await taskOf(b.business, "gm.wind_down_notice", b.close.by);
	await mailSend(other, b.close.by, { business: b.business, customer: "cus_x", state: "succeeded" });
	// Paying customers: payers 1 and 2 pay twice and once; a sale refunded in full, a disputed one and one with no payer
	// count nobody; a part refund leaves its payer counted.
	const con = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'revoked')", [con, a.business]);
	const payer = (n: number) => String(n).repeat(64);
	await sale(con, a.business, payer(1));
	await sale(con, a.business, payer(1));
	await sale(con, a.business, payer(2), "partly_refunded");
	await sale(con, a.business, payer(3), "refunded");
	await sale(con, a.business, payer(4), "disputed");
	await sale(con, a.business, null);
	assert.deepEqual(await counts(a.business), { launchUntested: 2, liveCampaigns: 2, customersWithoutNotice: 2, payingCustomers: 2 });
	assert.deepEqual(await counts(b.business), { launchUntested: 4, liveCampaigns: 0, customersWithoutNotice: 0, payingCustomers: 0 });
	// ventures() reads these sources when it is given none: the campaigns and notices refuse a's close, and b closes.
	assert.deepEqual(await ventures({ pool: s.control, policy }).move(a.close), { ok: false, reason: "live_campaign" });
	assert.deepEqual(await ventures({ pool: s.control, policy }).move(b.close), { ok: true, from: "winding_down", to: "commercially_closed" });
});

test("L68: an approved, unsent contact confirmation is no campaign, so it does not block commercially_closed, and an approved, unsent campaign still does", async () => {
	const a = await winding();
	const b = await winding();
	// The confirmation's mail.send names no thread and no sale, as Compliance's compliance.contact_confirmation run
	// requests it (L65), so only its task type tells it from a campaign.
	const confirmation = await taskOf(a.business, "compliance.contact_confirmation", a.close.by);
	await mailSend(confirmation, a.close.by, { business: a.business, customer: "cus_c", state: "approved" });
	const work = await taskOf(b.business, "gm.daily_review", b.close.by);
	await mailSend(work, b.close.by, { business: b.business, customer: "cus_c", state: "approved" });
	assert.deepEqual(await ventures({ pool: s.control, policy }).move(a.close), { ok: true, from: "winding_down", to: "commercially_closed" });
	assert.deepEqual(await ventures({ pool: s.control, policy }).move(b.close), { ok: false, reason: "live_campaign" });
});
