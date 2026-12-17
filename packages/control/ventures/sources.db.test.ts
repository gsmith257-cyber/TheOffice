// The close records' sources against Postgres (gate G-43): each source that has a record finds the business's live one
// and refuses the close, another business's never does, and with none left the close passes. A source with no record
// answers null, so the close refuses as record_missing.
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

test("G-43: a record the spec names no source for answers null, never none, so the close refuses as record_missing", async () => {
	const sources = closeSources(s.control);
	const { business, close } = await winding();
	const c = await s.control.connect();
	try {
		for (const k of ["launchUntested", "liveCampaigns", "customersWithoutNotice", "payingCustomers"] as const) assert.equal(await sources[k](c, business), null, k);
		assert.equal(await sources.liveCheckouts(c, business), 0);
		assert.equal(await sources.liveSubscriptions(c, business), 0);
	} finally {
		c.release();
	}
	// ventures() reads these sources when it is given none: with nothing live, only the missing records refuse.
	assert.deepEqual(await ventures({ pool: s.control, policy }).move(close), { ok: false, reason: "record_missing" });
	assert.deepEqual(await ventures({ pool: s.control, policy, sources: { customersWithoutNotice: async () => 0, liveCampaigns: async () => 0 } }).move(close), { ok: true, from: "winding_down", to: "commercially_closed" });
});
