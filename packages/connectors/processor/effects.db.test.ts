// G-71 end to end on the fake Stripe: the executor reads the processor's effects feed for a window, and the audit
// job explains a sale its hosted checkout opened, by the order the charge carries, and reports a charge made in
// Stripe's dashboard, or one whose order no checkout opened, as unexplained.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/connectors/processor/effects.db.test.ts
import assert from "node:assert/strict";
import type { Instant } from "@theoffice/core/treasury/keys.ts";
import { virtualClock } from "@theoffice/executor/fake.ts";
import pg from "pg";
import { after, before, test } from "../../db/db-test.ts";
import { reconcile, storedFeed } from "../../audit/reconcile.ts";
import { close, hoursAfter, type Scratch, scratch } from "../../control/treasury/fixture.ts";
import { FakeStripe } from "./fake.ts";
import { openCheckout } from "./receive.ts";
import { processorWorld } from "./world.ts";

const SECRET = "whsec_fixture";
const TEST_KEY = ["rk", "_test_", "fixture0000000000000000"].join("");
const DAY = 86_400_000;
const T0 = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + DAY).toISOString() as Instant;
const SALE_AT = Math.floor((Date.now() - 2 * DAY) / 1000) * 1000;
const iso = (ms: number) => new Date(ms).toISOString() as Instant;

let s: Scratch;
let execPool: pg.Pool;
let auditPool: pg.Pool;
before(async () => {
	s = await scratch("effects");
	const as = (user: string) => Object.assign(new URL(s.url), { username: user }).toString();
	execPool = new pg.Pool({ connectionString: as("office_executor"), max: 4 });
	auditPool = new pg.Pool({ connectionString: as("office_audit"), max: 2 });
});
after(async () => {
	await close(execPool);
	await close(auditPool);
	await s.drop();
});

test("G-71: a sale through the hosted checkout is explained, and a charge made at Stripe or naming an order no checkout opened is unexplained, within one window", async () => {
	const sales = { t: SALE_AT };
	const fake = new FakeStripe(SECRET, () => sales.t);
	const w = await processorWorld({ s, execPool, transport: fake, credential: TEST_KEY, webhookSecret: SECRET, now: () => Math.floor(sales.t / 1000), clock: virtualClock(hoursAfter(T0, 1)), at: hoursAfter(T0, 1), fundedAt: iso(SALE_AT - DAY), expires: hoursAfter(T0, 24 * 7) });
	try {
		const offer = { order: "ord_g71_sale", name: "Digest", amount_cents: 4900, success_url: "https://shop.example.com/ok", cancel_url: "https://shop.example.com/no" };
		assert.match(await openCheckout(w.receiver, offer), /^https:\/\/checkout\.stripe\.com\//);
		const sale = fake.pay(4900, "US", offer.order).charge;
		sales.t += 60_000;
		const dashboard = fake.pay(3000, "US", null).charge;
		sales.t += 60_000;
		const unopened = fake.pay(2000, "US", "ord_g71_none").charge;
		const [since, until] = [iso(SALE_AT - 3_600_000), iso(SALE_AT + 3_600_000)];
		assert.deepEqual(await w.ex.readEffects(w.connector, since, until), { ok: true, effects: 3 });
		const r = await reconcile({ db: auditPool, entity: w.entity }, [storedFeed(auditPool, w.connector, 48)], new Date(since), new Date(until));
		assert.deepEqual(r.gaps, []);
		assert.equal(r.matched, 1, "the checkout's sale is explained");
		assert.deepEqual(r.unexplained.map((e) => [e.ref, e.order ?? null]).sort(), [[dashboard, null], [unopened, "ord_g71_none"]].sort());
		assert.ok(!r.unexplained.some((e) => e.ref === sale));
		const recorded = (await s.admin.query("select external_ref from event where type = 'effect.unexplained' order by 1")).rows.map((x) => x.external_ref);
		assert.deepEqual(recorded, [`stripe:${dashboard}`, `stripe:${unopened}`].sort());
	} finally {
		w.db.release();
	}
});
