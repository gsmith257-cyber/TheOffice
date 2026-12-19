// The owner's recorded read of a waiting result's withheld fields (docs/spec/14-operating-loop.md#results-the-owner-accepts,
// L70 b'): control's showResult records result.viewed before it returns a customer personal or payment field, and the
// console shows those values only in Show's own response.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/show.db.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { OwnerSession } from "../control/authority/authority.ts";
import { loadTaskTypes } from "../control/tasks/load.ts";
import { showResult } from "../control/tasks/waiting.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../core/ids.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { after, before, test } from "../db/db-test.ts";
import { client, type Harness, harness, OWNER } from "./harness.ts";

let w: Harness;
before(async () => {
	w = await harness("show");
});
after(async () => {
	await w?.close();
});

const registry = loadTaskTypes();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const day = () => new Date(Date.now() + 86_400_000).toISOString() as never;
// The customer personal text a mail.inbound result's summary holds, with markup that must reach the page escaped.
const ADDRESS = "jane.doe@customers.example.com";
const summary = (lead: string) => `The customer at ${ADDRESS} <script>alert(1)</script> asks about ${lead}.`;

// A mail.inbound task in `business`, owned by `role`, whose run finished with a mail.handled result.
async function ran(business: BusinessId, role: RoleId, lead: string, entity: LegalEntityId = w.entity) {
	const o = await w.tasks.open({ type: "mail.inbound", entity, business, owner: role, creator: null, input: {}, deadline: day() });
	assert.ok(o.ok, JSON.stringify(o));
	return { task: o.task, run: await report(o.task, role, entity, { lead, requests: [], summary: summary(lead) }) };
}
async function report(task: string, role: RoleId, entity: LegalEntityId, body: object, kind = "mail.handled") {
	const run = newId("agent_run");
	await w.s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [run, task, role, entity]);
	const text = JSON.stringify(body);
	await w.s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, $3, $4, $5)", [run, task, kind, text, sha(text)]);
	return run;
}
const viewed = async () => (await w.s.admin.query("select actor, business, payload from event where type = 'result.viewed' order by seq")).rows;
const events = async () => Number((await w.s.admin.query("select count(*) from event")).rows[0].count);
const banner = (html: string) => /<p class="banner (?:done|refused)" role="status">([^<]*)<\/p>/.exec(html)?.[1];

test("control's showResult returns a waiting result's customer personal field only after it records result.viewed with the task, the run, the field's path, the purpose and the owner's session, never a value; a result that no longer waits, a stale run, another entity's task, a role other than the owner and a result with nothing withheld are refused and write nothing", async () => {
	const biz = w.businesses[0] as BusinessId;
	const session: OwnerSession = { id: "sess-show-a", oid: OWNER.oid, signed_in_at: new Date().toISOString() as Instant };
	const show = (x: { task: string; run: string }, by: string = w.role.owner) => showResult(w.s.control, registry, w.entity, { ...x, by, session });
	const first = await ran(biz, w.role.gm, "AAMk-show-first");

	const r = await show(first);
	assert.deepEqual(r, { ok: true, fields: [{ path: "summary", dataClass: "customer_personal", text: summary("AAMk-show-first") }] });
	const [record, ...more] = await viewed();
	assert.equal(more.length, 0);
	assert.equal(record.actor, `${w.role.owner}@office_control`, "control records it, as the owner");
	assert.equal(record.business, biz);
	assert.deepEqual(record.payload, { task: first.task, run: first.run, task_type: "mail.inbound", fields: ["summary"], purpose: "judge_waiting_result", session });
	assert.ok(!JSON.stringify(record.payload).includes(ADDRESS), "the record holds no value");

	// Each refusal writes nothing.
	const stale = await ran(biz, w.role.gm, "AAMk-show-stale");
	await report(stale.task, w.role.gm, w.entity, { lead: "AAMk-show-stale", requests: [], summary: "a newer answer" });
	const judged = await ran(biz, w.role.gm, "AAMk-show-judged");
	await w.s.admin.query("insert into task_acceptance (task, task_type, claimant, via, accepted, reason, reviewer, usage_bps) select $1, task_type, $2, 'person', false, 'no', $3, 0 from task where id = $1", [judged.task, w.role.gm, w.role.owner]);
	const elsewhere = newId("legal_entity") as LegalEntityId;
	const theirs = newId("business") as BusinessId;
	const theirGm = newId("role") as RoleId;
	await w.s.admin.query("insert into entity values ($1, 'Elsewhere Show LLC')", [elsewhere]);
	await w.s.admin.query("insert into policy_version select $1, $2, 1, document, 'fixture' from policy_version where entity = $3", [newId("policy_version"), elsewhere, w.entity]);
	await w.s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Elsewhere Show Co', 'operating')", [theirs, elsewhere]);
	await w.s.admin.query("insert into role values ($1, $2, 'gm')", [theirGm, theirs]);
	const other = await ran(theirs, theirGm, "AAMk-show-theirs", elsewhere);
	const plain = await report(w.task, w.role.worker, w.entity, { note: "done by hand" }, "note.filed");
	const before = await events();
	assert.deepEqual(await show(stale), { ok: false, reason: "not_waiting" }, "a newer run replaced the result");
	assert.deepEqual(await show(judged), { ok: false, reason: "not_waiting" }, "an acceptance came since");
	assert.deepEqual(await show(other), { ok: false, reason: "not_waiting" }, "another entity's task");
	assert.deepEqual(await show(first, w.role.gm), { ok: false, reason: "not_owner" });
	assert.deepEqual(await show({ task: w.task, run: plain }), { ok: false, reason: "nothing_withheld" });
	assert.equal(await events(), before);
});

test("without Show no console page renders a withheld value: the Results page names the field and offers Show, and a query string, a refused judge post and every other page show none of it", async () => {
	const biz = w.businesses[0] as BusinessId;
	const row = await ran(biz, w.role.gm, "AAMk-show-pages");
	const c = client(w.base);
	await c.signIn();
	const page = await c.get("/results");
	assert.ok(page.html.includes(`data-task="${row.task}"`));
	assert.match(page.html, /Withheld: summary, customer personal data/);
	assert.ok(page.html.includes(`<form method="post" action="/results/show"`), "a row with a withheld field offers Show");
	const seen: string[] = [];
	for (const path of ["/", "/approvals", "/batch", "/loop", "/task-types", "/standing", "/policy", "/decisions", "/staffing", "/ventures", "/audit", "/results", `/results?task=${row.task}&run=${row.run}&show=1`]) {
		const r = await c.get(path);
		assert.equal(r.status, 200, path);
		if (r.html.includes(ADDRESS)) seen.push(path);
	}
	const judged = await c.post("/results/judge", { task: row.task, run: row.run, outcome: "rejected", reason: " " });
	if (judged.html.includes(ADDRESS)) seen.push("/results/judge");
	assert.deepEqual(seen, []);
	assert.equal((await viewed()).filter((v) => v.payload.task === row.task).length, 0);
});

test("Show: signed out is 401 and without the CSRF token 403, both recording nothing; Show records result.viewed with the owner's session and shows the summary, escaped, in its own response only; the next page withholds it again, a second Show records a second read, and a result that no longer waits is refused", async () => {
	const biz = w.businesses[0] as BusinessId;
	const row = await ran(biz, w.role.gm, "AAMk-show-page");
	const reads = async () => (await viewed()).filter((v) => v.payload.task === row.task);
	assert.equal((await client(w.base).post("/results/show", { task: row.task, run: row.run })).status, 401);
	const c = client(w.base);
	await c.signIn();
	c.forgetCsrf();
	assert.equal((await c.post("/results/show", { task: row.task, run: row.run })).status, 403);
	await c.signIn();
	assert.equal((await reads()).length, 0);

	const shown = await c.post("/results/show", { task: row.task, run: row.run });
	assert.equal(shown.status, 200);
	assert.ok(shown.html.includes(`${ADDRESS} &lt;script&gt;alert(1)&lt;/script&gt; asks about AAMk-show-page.`), "the summary is on the page, escaped");
	assert.ok(!shown.html.includes("<script>alert(1)"));
	assert.match(banner(shown.html) ?? "", /recorded as result\.viewed/);
	assert.ok(!shown.url.includes(ADDRESS) && !shown.url.includes("AAMk"), "no value in the URL");
	const [first] = await reads();
	assert.deepEqual([first.payload.fields, first.payload.session.oid, first.actor], [["summary"], OWNER.oid, `${w.role.owner}@office_control`]);
	assert.match(first.payload.session.id, /^[A-Za-z0-9_-]{22}$/);

	assert.ok(!(await c.get("/results")).html.includes(ADDRESS), "reloading the page shows it no more");
	assert.ok((await c.post("/results/show", { task: row.task, run: row.run })).html.includes(ADDRESS));
	assert.equal((await reads()).length, 2, "a second Show records a second read");

	await report(row.task, w.role.gm, w.entity, { lead: "AAMk-show-page", requests: [], summary: "a redo" });
	const refused = await c.post("/results/show", { task: row.task, run: row.run });
	assert.match(banner(refused.html) ?? "", /no longer waits on you/);
	assert.ok(!refused.html.includes(ADDRESS));
	assert.equal((await reads()).length, 2);
});
