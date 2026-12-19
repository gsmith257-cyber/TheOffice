// The Results page (docs/spec/14-operating-loop.md#results-the-owner-accepts): the results that wait on the owner's
// acceptance, oldest first, for this entity only, each field shown only when its data class lets the owner read it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/results.db.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type BusinessId, type LegalEntityId, newId, type RoleId } from "../core/ids.ts";
import { after, before, test } from "../db/db-test.ts";
import { client, type Harness, harness, OWNER } from "./harness.ts";

let w: Harness;
before(async () => {
	w = await harness("results");
});
after(async () => {
	await w?.close();
});

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const day = () => new Date(Date.now() + 86_400_000).toISOString() as never;
// A task of `type` in `business`, owned by `role`, whose run finished with `body` as its result of `kind`, unless
// `finished` is false. Returns the task and the run.
async function ran(x: { type?: string; entity?: LegalEntityId; business: BusinessId; role: RoleId; kind?: string; body: object; finished?: boolean }) {
	const o = await w.tasks.open({ type: x.type ?? "mail.inbound", entity: x.entity ?? w.entity, business: x.business, owner: x.role, creator: null, input: x.type ? { business: x.business, day: "2026-12-19", state: "operating" } : {}, deadline: day() });
	assert.ok(o.ok, JSON.stringify(o));
	return { task: o.task, run: await report(o.task, x) };
}
async function report(task: string, x: { entity?: LegalEntityId; role: RoleId; kind?: string; body: object; finished?: boolean }) {
	const run = newId("agent_run");
	await w.s.admin.query(`insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, ${x.finished === false ? "null" : "now()"})`, [run, task, x.role, x.entity ?? w.entity]);
	const body = JSON.stringify(x.body);
	await w.s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, $3, $4, $5)", [run, task, x.kind ?? "mail.handled", body, sha(body)]);
	return run;
}
const handled = (lead: string, extra: object = {}) => ({ lead, requests: [], summary: `The customer at someone@customers.example.com asks about ${lead}.`, ...extra });
const tasksOn = (html: string) => [...html.matchAll(/data-task="([^"]+)"/g)].map((m) => m[1]);

test("the Results page lists each result that waits on the owner, oldest first, for this entity only: an owner-accepted type's or one outside the registry, whose open task's newest run finished with it and no acceptance came since; customer personal fields are withheld and named, and values are escaped", async () => {
	const [biz, other] = w.businesses as [BusinessId, BusinessId];
	const gmOther = newId("role") as RoleId;
	await w.s.admin.query("insert into role values ($1, $2, 'gm')", [gmOther, other]);
	const first = await ran({ business: biz, role: w.role.gm, body: handled("AAMk-first<script>alert(1)</script>", { contact_change: { order: "ord-<b>7</b>" } }) });
	const second = await ran({ business: other, role: gmOther, body: handled("AAMk-second") });
	// Outside the registry: the harness's own task type, with any report as its result. No field declares a class.
	const manual = await report(w.task, { role: w.role.worker, kind: "note.filed", body: { note: "done by hand" } });
	// None of these waits: a run still going, a newer run with no result yet, a result accepted since, a cancelled task,
	// a type a check accepts, and another entity's task.
	await ran({ business: biz, role: w.role.gm, body: handled("AAMk-running"), finished: false });
	const redo = await ran({ business: biz, role: w.role.gm, body: handled("AAMk-redo") });
	await w.s.admin.query("insert into agent_run (id, task, role, entity) values ($1, $2, $3, $4)", [newId("agent_run"), redo.task, w.role.gm, w.entity]);
	const judged = await ran({ business: biz, role: w.role.gm, body: handled("AAMk-judged") });
	await w.s.admin.query("insert into task_acceptance (task, task_type, claimant, via, accepted, reason, reviewer, usage_bps) select $1, task_type, $2, 'person', false, 'no', $3, 0 from task where id = $1", [judged.task, w.role.gm, w.role.owner]);
	const cancelled = await ran({ business: biz, role: w.role.gm, body: handled("AAMk-cancelled") });
	await w.s.admin.query("update task set state = 'cancelled' where id = $1", [cancelled.task]);
	await ran({ type: "gm.daily_review", business: biz, role: w.role.gm, kind: "venture.daily_report", body: { summary: "fine" } });
	const elsewhere = newId("legal_entity") as LegalEntityId;
	const theirs = newId("business") as BusinessId;
	const theirGm = newId("role") as RoleId;
	await w.s.admin.query("insert into entity values ($1, 'Elsewhere LLC')", [elsewhere]);
	await w.s.admin.query("insert into policy_version select $1, $2, 1, document, 'fixture' from policy_version where entity = $3", [newId("policy_version"), elsewhere, w.entity]);
	await w.s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Elsewhere Co', 'operating')", [theirs, elsewhere]);
	await w.s.admin.query("insert into role values ($1, $2, 'gm')", [theirGm, theirs]);
	await ran({ entity: elsewhere, business: theirs, role: theirGm, body: handled("AAMk-theirs") });

	const c = client(w.base);
	await c.signIn();
	const page = await c.get("/results");
	assert.equal(page.status, 200);
	assert.deepEqual(tasksOn(page.html), [first.task, second.task, w.task], "oldest first, and nothing that does not wait");
	assert.ok(!page.html.includes("<script>alert(1)"), "a value is escaped");
	assert.ok(page.html.includes("AAMk-first&lt;script&gt;alert(1)&lt;/script&gt;"));
	assert.ok(page.html.includes("ord-&lt;b&gt;7&lt;/b&gt;"));
	assert.ok(!page.html.includes("customers.example.com"), "the customer personal summary is withheld");
	assert.match(page.html, /Withheld: summary, customer personal data/);
	assert.match(page.html, /Accepting opens Compliance&#39;s contact-change task for the customer whose sale names order ord-&lt;b&gt;7&lt;\/b&gt;/);
	assert.match(page.html, /Withheld: note, no declared data class/);
	assert.ok(page.html.includes("Quiet Hours Audio") && page.html.includes("Ledgerline Templates"));
	assert.ok(manual);
});

test("the owner accepts a result in the console: control records a person's acceptance by the owner with the owner's session on task.judged and runs the type's acceptance, here Compliance's contact-change task; a rejection files its reason and leaves the task open; a second post, a post without the CSRF token or signed in, another entity's task and a rejection with no reason change nothing", async () => {
	const biz = w.businesses[0] as BusinessId;
	const [mail, stripe, compliance, customer] = [newId("connector"), newId("connector"), newId("role"), newId("customer")];
	await w.s.admin.query("insert into connector (id, business, provider, state) values ($1, $3, 'm365-mail', 'live'), ($2, $3, 'stripe', 'live')", [mail, stripe, biz]);
	await w.s.admin.query("insert into role values ($1, null, 'compliance')", [compliance]);
	await w.s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, order_ref, occurred_at, customer) values ($1, 'evt_R6a', $2, $3, 'charge.succeeded', 'ch_R6a', 2900, 'ord-R6-1', '2026-12-01T10:00:00Z', $4)", [stripe, w.entity, biz, customer]);
	const lead = "AAMk-R6-change";
	const change = await ran({ business: biz, role: w.role.gm, body: handled(lead, { contact_change: { order: "ord-R6-1" } }) });
	await w.s.admin.query(
		`insert into mail_message (connector, business, mailbox, folder, graph_id, internet_message_id, from_address, reply_to, subject, body, body_sha256, received_at, task)
		values ($1, $2, 'support@venture.example.com', 'inbox', $3, $4, 'new@customers.example.com', '{}', 'New address', 'Please use this address.', $5, now(), $6)`,
		[mail, biz, lead, `<${lead}@mail.example>`, sha("Please use this address."), change.task],
	);
	const redo = await ran({ business: biz, role: w.role.gm, body: handled("AAMk-R6-redo") });
	const elsewhere = (await w.s.admin.query("select t.id as task, a.id as run from task t join agent_run a on a.task = t.id join business b on b.id = t.business where b.name = 'Elsewhere Co'")).rows[0];
	assert.ok(elsewhere, "the first test's other entity's task");
	const state = async () => ({
		acceptances: Number((await w.s.admin.query("select count(*) from task_acceptance")).rows[0].count),
		judged: Number((await w.s.admin.query("select count(*) from event where type = 'task.judged'")).rows[0].count),
		compliance: (await w.s.admin.query("select t.input from task t join task_type y on y.id = t.task_type where y.name = 'compliance.contact_change'")).rows.map((r) => r.input),
	});
	const banner = (html: string) => /<p class="banner (?:done|refused)" role="status">([^<]*)<\/p>/.exec(html)?.[1];
	const c = client(w.base);
	await c.signIn();
	const before = await state();

	// Changes nothing: signed out, no CSRF token, a rejection with no reason, another entity's task.
	assert.equal((await client(w.base).post("/results/judge", { task: change.task, run: change.run, outcome: "accepted" })).status, 401);
	c.forgetCsrf();
	assert.equal((await c.post("/results/judge", { task: change.task, run: change.run, outcome: "accepted" })).status, 403);
	await c.signIn();
	assert.match(banner((await c.post("/results/judge", { task: redo.task, run: redo.run, outcome: "rejected", reason: "   " })).html) ?? "", /A rejection needs a reason of 1 to 500 characters/);
	assert.match(banner((await c.post("/results/judge", { task: elsewhere.task, run: elsewhere.run, outcome: "accepted" })).html) ?? "", /no longer waits on you/);
	assert.deepEqual(await state(), before);

	// Accept: one person's acceptance by the owner, the owner's session on task.judged, and Compliance's task opened.
	const accepted = await c.post("/results/judge", { task: change.task, run: change.run, outcome: "accepted" });
	assert.equal(banner(accepted.html), "Accepted the mail.inbound result for Ledgerline Templates.");
	assert.ok(!accepted.html.includes(`data-task="${change.task}"`), "the accepted result waits no more");
	assert.equal(w.accepts.at(-1)?.run, change.run, "the console names the run whose result the owner judged");
	const row = (await w.s.admin.query("select via, accepted, reviewer, run from task_acceptance where task = $1", [change.task])).rows;
	assert.deepEqual(row, [{ via: "person", accepted: true, reviewer: w.role.owner, run: null }]);
	const judged = (await w.s.admin.query("select payload from event where type = 'task.judged' and payload ->> 'task' = $1", [change.task])).rows.map((r) => r.payload);
	assert.equal(judged.length, 1);
	assert.equal(judged[0].by, w.role.owner);
	assert.equal(judged[0].session.oid, OWNER.oid);
	assert.match(judged[0].session.id, /^[A-Za-z0-9_-]{22}$/);
	assert.ok(Date.parse(judged[0].session.signed_in_at) <= Date.now());
	assert.deepEqual((await state()).compliance, [...before.compliance, { customer, lead }]);

	// The same post again is refused and changes nothing.
	const once = await state();
	assert.match(banner((await c.post("/results/judge", { task: change.task, run: change.run, outcome: "accepted" })).html) ?? "", /no longer waits on you/);
	assert.deepEqual(await state(), once);

	// Reject: the reason is filed as an improvement signal and the task stays open for a redo.
	const rejected = await c.post("/results/judge", { task: redo.task, run: redo.run, outcome: "rejected", reason: "It promised a refund <today>." });
	assert.equal(banner(rejected.html), "Rejected the mail.inbound result for Ledgerline Templates. Its task stays open for a redo.");
	assert.deepEqual((await w.s.admin.query("select via, accepted, reason, reviewer from task_acceptance where task = $1", [redo.task])).rows, [{ via: "person", accepted: false, reason: "It promised a refund <today>.", reviewer: w.role.owner }]);
	assert.equal((await w.s.admin.query("select state from task where id = $1", [redo.task])).rows[0].state, "open");
	assert.equal(Number((await w.s.admin.query("select count(*) from improvement_signal where ref = $1", [redo.task])).rows[0].count), 1);
	const reason = (await w.s.admin.query("select payload from event where type = 'task.judged' and payload ->> 'task' = $1", [redo.task])).rows[0].payload;
	assert.deepEqual([reason.accepted, reason.reason, reason.session.oid], [false, "It promised a refund <today>.", OWNER.oid]);
});
