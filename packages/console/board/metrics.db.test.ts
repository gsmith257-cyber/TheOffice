// Build plan PR-15b's metric Unit item, gate G-44: on a fixture ledger, the read-only API and the console return the
// same value for every registered metric, both from the registry's one read.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/board/metrics.db.test.ts
import assert from "node:assert/strict";
import { newId } from "../../core/ids.ts";
import { METRICS, readMetric } from "../../core/metrics/registry.ts";
import { after, before, test } from "../../db/db-test.ts";
import { client, type Harness, harness } from "../harness.ts";

let w: Harness;
let c: ReturnType<typeof client>;
let biz: string;
const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();

// A balanced ledger entry for the venture, dated a day, as the ledger posts a processor event.
async function entry(day: string, legs: [string, number][]): Promise<void> {
	const q = await w.s.admin.connect();
	try {
		await q.query("begin");
		const id = newId("journal_entry");
		await q.query(
			"insert into journal_entry (id, entity, effective_on, period, source_event, policy_version, memo) values ($1, $2, $3, to_char($3::date, 'YYYY-MM'), (select id from event where entity = $2 order by seq limit 1), (select id from policy_version where entity = $2 order by version desc limit 1), 'fixture')",
			[id, w.entity, day],
		);
		for (const [i, [account, cents]] of legs.entries()) await q.query("insert into posting (entry, line, account, business, amount_cents) values ($1, $2, $3, $4, $5)", [id, i + 1, account, biz, cents]);
		await q.query("commit");
	} catch (e) {
		await q.query("rollback");
		throw e;
	} finally {
		q.release();
	}
}

before(async () => {
	w = await harness("metrics");
	c = client(w.base);
	assert.equal((await c.signIn()).status, 200);
	biz = w.businesses[0]!;
	const con = newId("connector");
	await w.s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [con, biz]);
	for (const [i, refunded] of [false, true, false].entries()) {
		await w.s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, $2, $3, $4, 'charge.succeeded', $5, 4900, $6)", [con, `evt_s${i}`, w.entity, biz, `ch_m${i}`, ago(3 - i)]);
		if (refunded) await w.s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, occurred_at) values ($1, $2, $3, $4, 'charge.refunded', $5, 4900, $6)", [con, `evt_r${i}`, w.entity, biz, `ch_m${i}`, ago(1)]);
	}
	// Three sales of $49, one refunded, and the payout's fees.
	await entry(ago(3).slice(0, 10), [["1100", 14_700], ["4000", -14_700]]);
	await entry(ago(1).slice(0, 10), [["4900", 4_900], ["1100", -4_900]]);
	await entry(ago(1).slice(0, 10), [["5100", 456], ["1100", -456]]);
});
after(() => w.close());

test("PR-15b Unit, G-44: the API and the console return the same value for every registered venture metric, and no loop metric", async () => {
	const api = await c.get(`/api/ventures/${biz}/metrics`);
	assert.equal(api.status, 200);
	const json = JSON.parse(api.html) as { metrics: { metric: string; value: number; as_of: string | null; source: string }[] };
	const page = await c.get(`/ventures/${biz}`);
	assert.equal(page.status, 200);
	const shown = new Map([...page.html.matchAll(/<data value="(-?\d+)" data-metric="([a-z_.]+)">([^<]+)<\/data>/g)].map((m) => [m[2], { value: Number(m[1]), text: m[3] }]));
	// The registry also holds the loop's metrics, which are the company's: a venture board and its API show none of them.
	const venture = METRICS.filter((m) => m.view === "venture").map((m) => m.name);
	assert.ok(METRICS.some((m) => m.view === "loop" && m.name.startsWith("loop.")), "the registry holds the loop's metrics");
	assert.deepEqual(json.metrics.map((m) => m.metric), venture);
	assert.deepEqual([...shown.keys()], venture);
	assert.deepEqual([...json.metrics.map((m) => m.metric), ...shown.keys()].filter((n) => n?.startsWith("loop.")), []);
	for (const m of json.metrics) assert.equal(shown.get(m.metric)!.value, m.value, m.metric);
	// The fixture ledger's values, derived from the records above.
	assert.deepEqual(Object.fromEntries(json.metrics.map((m) => [m.metric, m.value])), {
		"venture.orders": 3,
		"venture.refunded_orders": 1,
		"venture.refund_rate_bps": 3333,
		"venture.net_revenue": 9_800,
		"venture.contribution": 9_344,
	});
	assert.deepEqual(Object.fromEntries([...shown].map(([k, x]) => [k, x.text])), { "venture.orders": "3", "venture.refunded_orders": "1", "venture.refund_rate_bps": "33.33%", "venture.net_revenue": "$98.00", "venture.contribution": "$93.44" });
	// Each row names the metric by its display name, and shows its freshness as an age, as the registry says.
	assert.match(page.html, /<th scope="row">Paid orders <span class="id">venture\.orders<\/span><\/th><td class="n"><data value="3" data-metric="venture\.orders">3<\/data><\/td><td><time datetime="[^"]+">24 h ago<\/time><\/td>/);
});

test("G-44: a ledger range counts its start day's postings with that day's orders, and consecutive ranges count each day once", async () => {
	const scope = { entity: w.entity, business: biz };
	const first = new Date((await w.s.admin.query("select min(occurred_at) as at from processor_event where business = $1", [biz])).rows[0].at).toISOString();
	const read = async (from: string, to: string) => Object.fromEntries(await Promise.all(["venture.orders", "venture.net_revenue"].map(async (m) => [m, (await readMetric(w.s.admin, m, scope, from, to)).value])));
	const now = new Date().toISOString();
	assert.deepEqual(await read(first, now), { "venture.orders": 3, "venture.net_revenue": 9_800 });
	assert.deepEqual(await read("-infinity", first), { "venture.orders": 0, "venture.net_revenue": 0 });
});

test("L144: the research metrics count each idea's step forward and each graded test, for the company and for one venture", async () => {
	const event = (type: string, business: string | null, payload: object) =>
		w.s.control.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5, $6, null)", [newId("event"), type, w.entity, business, payload, w.role.ceo]);
	const idea = newId("idea");
	// Forward, back to Model for a new record and forward again, which counts once, archived; and the venture's own step.
	for (const [from, to] of [["source", "screen"], ["screen", "model"], ["model", "simulate"], ["simulate", "model"], ["model", "simulate"], ["simulate", "archived"]]) await event("idea.moved", null, { idea, from, to, reason: null });
	await event("idea.moved", biz, { idea, from: "pitch", to: "incubate", reason: null });
	await event("idea.moved", null, { idea: newId("idea"), from: "source", to: "screen", reason: null });
	await event("idea.moved", null, { idea: newId("idea"), from: "simulate", to: "model", reason: null });
	for (const passed of [true, false]) await event("experiment.graded", null, { experiment: newId("experiment"), idea, observed: 1, passed });
	const read = async (metric: string, business: string | null) => (await readMetric(w.s.admin, metric, { entity: w.entity, business }, "-infinity", new Date(Date.now() + 60_000).toISOString())).value;
	assert.deepEqual([await read("research.ideas_advanced", null), await read("research.ideas_advanced", biz)], [5, 1]);
	assert.deepEqual([await read("research.hypotheses_settled", null), await read("research.hypotheses_settled", biz)], [2, 0]);
});

test("G-44: the API answers only for the signed-in entity's ventures", async () => {
	const ent = newId("legal_entity");
	const far = newId("business");
	await w.s.admin.query("insert into entity values ($1, 'Other LLC')", [ent]);
	await w.s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Not Yours', 'operating')", [far, ent]);
	assert.equal((await c.get(`/api/ventures/${far}/metrics`)).status, 404);
	assert.equal((await c.get(`/api/ventures/${newId("business")}/metrics`)).status, 404);
	assert.equal((await client(w.base).get(`/api/ventures/${biz}/metrics`)).url.endsWith("/"), true);
});
