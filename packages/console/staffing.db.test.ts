// The Staffing page through the console's own route (build plan PR-12c): each route's allowances from the Workers share
// down, the workers and their state, and the open staffing requests with where each is routed and whether the
// Controller answered. It shows one entity's staffing only, and escapes every name. Its own database, so the routes
// and policy version it adds reach no other test.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/staffing.db.test.ts
import assert from "node:assert/strict";
import { after, before } from "node:test";
import { newId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { test } from "../db/db-test.ts";
import { client, type Harness, harness } from "./harness.ts";
import { staffingFixture } from "./staffing.fixture.ts";

let w: Harness;
let f: Awaited<ReturnType<typeof staffingFixture>>;
before(async () => {
	w = await harness("staffing");
	f = await staffingFixture(w);
});
after(() => w.close());

// The text of each table row, tags dropped, and the one that starts with `first`.
const rows = (html: string) => html.split("<tr").slice(1).map((x) => (x.slice(x.indexOf(">") + 1).split("</tr>")[0] as string).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
const row = (html: string, first: string) => rows(html).find((r) => r.startsWith(first)) ?? null;
// The row that names a worker's or a request's id.
const named = (html: string, id: string) => rows(html).find((r) => r.includes(id)) ?? "";
const UTC = String.raw`\d{4}-\d\d-\d\d \d\d:\d\d UTC`;

test("the Staffing route shows each route's allowances from the Workers share down, the workers and their state, and the open requests with where each is routed", async () => {
	const c = client(w.base);
	assert.equal((await c.signIn()).status, 200);
	const { status, html } = await c.get("/staffing");
	assert.equal(status, 200);
	assert.match(html, /<a href="\/staffing" aria-current="page">Staffing<\/a>/);
	// policy_version holds treasury keys only (publishPolicy refuses any other), so the share and the limits below come
	// from the operating policy the console was started with, never from the policy in force.
	const inForce = (await w.s.admin.query("select document from policy_version where entity = $1 order by version desc limit 1", [w.entity])).rows[0].document;
	assert.deepEqual([inForce.staffing, inForce.inference_split_bps, inForce.plan_usage], [undefined, undefined, undefined]);
	assert.match(html, /Workers may use 17\.50% of each route\. A GM hires at most 5 workers per venture and a department lead 8, at strong tier or below/);
	assert.match(html, /A worker with no task for 14 days retires, and its allowance returns\./);
	// claude-a: the CEO pool is the 1,750 bps share less Ledgerline's 400 (raised by nothing yet), finance's 600 and the
	// director's 350. Quiet Hours Audio's 50 there joined the director's pool when the CEO moved it naming codex-a.
	const [claude, codex] = html.split("<caption>").slice(1) as [string, string];
	assert.match(claude, /^Route claude-a/);
	assert.equal(row(claude, "CEO pool"), "CEO pool the route's Workers share 17.50% 13.50% to 3 holders 4.00%");
	assert.equal(row(claude, "Finance department"), "Finance department 6.00% 2.00% to 1 worker 4.00%");
	assert.equal(row(claude, "Ledgerline Templates"), "Ledgerline Templates 4.00% 4.00% to 2 workers 0.00%");
	assert.match(claude, /<tr class="full"><td class="name">Ledgerline Templates/);
	assert.equal(row(claude, `Director ${f.director}`), `Director ${f.director} 3.50% 0.50% to its ventures 3.00%`);
	assert.equal(row(claude, "Quiet Hours Audio"), `Quiet Hours Audio from director ${f.director} 0.50% 0.00% to 0 workers 0.50%`);
	// codex-a: the retired worker's 100 bps went back to Quiet Hours Audio, in the director's pool.
	assert.match(codex, /^Route codex-a/);
	assert.equal(row(codex, "CEO pool"), "CEO pool the route's Workers share 17.50% 3.50% to 1 holder 14.00%");
	assert.equal(row(codex, `Director ${f.director}`), `Director ${f.director} 3.50% 3.00% to its ventures 0.50%`);
	assert.equal(row(codex, "Quiet Hours Audio"), `Quiet Hours Audio from director ${f.director} 3.00% 0.00% to 0 workers 3.00%`);
	assert.match(named(html, f.support), new RegExp(`^support worker ${f.support} Ledgerline Templates fast 1\\.50% route claude-a active Hired ${UTC}$`));
	assert.match(named(html, f.triage), /^support worker \S+ Ledgerline Templates strong 2\.50% route claude-a active/);
	assert.match(named(html, f.retired), new RegExp(`Quiet Hours Audio fast 1\\.00% route codex-a retired Retired by its manager ${UTC}$`));
	assert.match(html, /<tr class="retired"><td class="name">/);
	assert.match(html, /Retired workers stay listed for 30 days\./);
	assert.match(named(html, f.frontier), new RegExp(`^Hire a support worker at frontier, 2\\.00% Needs 2\\.00% more on route claude-a ${f.frontier} Ledgerline Templates CEO waiting No decision without it ${UTC}$`));
	assert.match(named(html, f.more), new RegExp(`^Raise the allowance Needs 15\\.00% more on route claude-a ${f.more} Ledgerline Templates Owner as a policy change recommends rejection ${UTC}$`));
	// Oldest request first.
	assert.ok(html.indexOf(f.frontier) < html.indexOf(f.more));
});

test("the Staffing page shows only its own entity's staffing", async () => {
	const other = newId("legal_entity");
	const biz = newId("business");
	const [gm, wk] = [newId("role"), newId("role")];
	const stf = newId("staffing_request");
	await w.s.admin.query("insert into entity values ($1, 'Other LLC')", [other]);
	await w.s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Other Venture')", [biz, other]);
	await w.s.admin.query("insert into role values ($1, $3, 'gm'), ($2, $3, 'worker')", [gm, wk, biz]);
	await w.s.admin.query("insert into staffing_allowance (entity, route, holder, business, amount_bps, set_by, set_at) values ($1, 'claude-a', 'venture', $2, 900, $3, now())", [other, biz, gm]);
	await w.s.admin.query("insert into staffing_request (id, business, requester, entity, act, decider, filed_at) values ($1, $2, $3, $4, 'hire', 'self', now())", [stf, biz, gm, other]);
	await w.s.admin.query(
		"insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at) values ($1, $2, $3, 'support', '{support.reply}', 'fast', 'claude-a', 900, 'active', $4, $5, now())",
		[wk, other, biz, gm, stf],
	);
	// And a routed request of the other entity's that waits on a decision, a copy of one of this entity's.
	const q = newId("action_request");
	await w.s.admin.query(
		"insert into action_request select (jsonb_populate_record(null::action_request, to_jsonb(a) || jsonb_build_object('id', $1::text, 'entity', $2::text, 'business', $3::text))).* from action_request a where a.state = 'pending_approval' limit 1",
		[q, other, biz],
	);
	await w.s.admin.query("insert into staffing_request (id, business, requester, entity, act, allowance_bps, route, decider, need_bps, facts, action_request, filed_at) values ($1, $2, $3, $4, 'allowance', 900, 'claude-a', 'ceo', 900, '{}', $5, now())", [newId("staffing_request"), biz, gm, other, q]);
	const c = client(w.base);
	await c.signIn();
	const { html } = await c.get("/staffing");
	assert.doesNotMatch(html, /Other Venture|9\.00%/);
	assert.ok(!html.includes(wk));
	assert.equal(row(html.split("<caption>")[1] ?? "", "CEO pool"), "CEO pool the route's Workers share 17.50% 13.50% to 3 holders 4.00%");
});

test("a name on the Staffing page is escaped", async () => {
	await w.s.admin.query("update business set name = $2 where id = $1", [w.businesses[1], `<script>alert("x")</script> & Co`]);
	try {
		const c = client(w.base);
		await c.signIn();
		const { html } = await c.get("/staffing");
		assert.ok(!html.includes(`<script>alert`));
		assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; Co/);
	} finally {
		await w.s.admin.query("update business set name = $2 where id = $1", [w.businesses[1], w.names[1]]);
	}
});

test("the owner's approval on the Approvals page runs staffing's apply: an escalated hire is hired, and staffing.decided carries the owner's session", async () => {
	const at = new Date().toISOString() as Instant;
	const filed = (await w.s.admin.query("select action_request, facts from staffing_request where id = $1", [f.frontier])).rows[0];
	// The Controller answers and the CEO passes the decision up to the owner, who decides it as the CEO would (06).
	assert.equal((await f.x.input({ by: w.role.controller, request: f.frontier, input: { facts: filed.facts, recommendation: "approve", reason: "support is queueing" }, at })).ok, true);
	assert.equal((await w.a.escalate({ request: filed.action_request, by: w.role.ceo, at })).ok, true);
	const c = client(w.base);
	await c.signIn();
	assert.match((await c.post("/approvals/decide", { request: filed.action_request, outcome: "approved" })).html, /Approved staffing\.request for Ledgerline Templates\./);
	assert.deepEqual((await w.s.admin.query("select tier, state, allowance_bps from worker where request = $1", [f.frontier])).rows, [{ tier: "frontier", state: "active", allowance_bps: 200 }]);
	const payload = async (type: string) => (await w.s.admin.query("select payload from event where type = $1 and payload ->> 'action_request' = $2", [type, filed.action_request])).rows.map((r) => r.payload);
	const [[decided], [approval]] = [await payload("staffing.decided"), await payload("approval.decided")];
	assert.deepEqual([decided?.applied, decided?.by, decided?.session], ["hired", w.role.owner, approval?.session]);
	assert.ok(approval?.session?.id);
});
