// The Task types page through the console's own route (build plan PR-12a): it states the ladder thresholds of the
// policy in force, and reads plainly for a task type with no runs yet. Its own database, so the policy version it adds
// reaches no other test.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/tasktypes.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newId } from "../core/ids.ts";
import { syncRegistry } from "../core/metrics/registry.ts";
import { after, before, test } from "../db/db-test.ts";
import { improvementControl } from "../control/improvement/improvement.ts";
import { client, type Harness, harness, OWNER } from "./harness.ts";

const operating = JSON.parse(readFileSync(new URL("../../spec/policy/operating.launch.json", import.meta.url), "utf8"));

let w: Harness;
before(async () => {
	w = await harness("tasktypes");
});
after(() => w.close());

test("the Task types route states the ladder of the console's operating policy, never a policy version's, and a task type with no runs yet says so", async () => {
	const c = client(w.base);
	assert.equal((await c.signIn()).status, 200);
	// The harness's task control already synced the registry's types; a harness without it still gets the row.
	await w.s.admin.query("insert into task_type (id, name, automation_level) values ($1, 'gm.daily_review', 'per_business') on conflict (name) do nothing", [newId("task_type")]);
	await w.s.admin.query("insert into task_type_state (task_type, entity, business, level) select id, $2, $3, 'L1' from task_type where name = $1 on conflict do nothing", ["gm.daily_review", w.entity, w.businesses[0]]);
	// The policy in force holds treasury keys only, as publishPolicy keeps it; the ladder comes from the operating policy
	// file the console was started with.
	const { l2_min_runs, l2_min_accepted_bps } = operating.loop.ladder;
	const ladder = new RegExp(`No runs at L1 yet\\. L2 needs ${l2_min_runs} runs with at least ${l2_min_accepted_bps / 100}% accepted<`);
	const html = (await c.get("/task-types")).html;
	assert.match(html, /moves from L1 to L2 after 20 runs with at least 95% accepted and no money or data incident\. At L2 and L3 a reviewer checks 10% of results/);
	assert.match(html, ladder);
	// A policy version that carries a ladder of its own changes nothing.
	const now = (await w.s.admin.query("select document, version from policy_version where entity = $1 order by version desc limit 1", [w.entity])).rows[0];
	await w.s.admin.query("insert into policy_version values ($1, $2, $3, $4, 'fixture')", [newId("policy_version"), w.entity, now.version + 1, { ...now.document, loop: { ladder: { ...operating.loop.ladder, l2_min_runs: 99 } } }]);
	assert.match((await c.get("/task-types")).html, ladder);
});

test("L138: the owner reads each item assigned to builders with its task, and closes it with its merged pull request; an early or unmerged close is refused", async () => {
	const c = client(w.base);
	await c.signIn();
	assert.match((await c.get("/task-types")).html, /Nothing waits on a builder\./);
	const day = 86_400_000;
	const ago = (days: number) => new Date(Date.now() - days * day).toISOString();
	const [item, business] = [newId("improvement_item"), w.businesses[0]];
	await syncRegistry(w.s.control);
	await w.s.admin.query("insert into improvement_item (id, metric, entity, business, source, source_key, problem, evidence, proposed_change, filed_at) values ($1, 'loop.rejected_results', $2, $3, 'rejected_result', 'rejected/x', 'Support notes <miss> the refund rule', '{}', 'State the rule in the playbook.', $4)", [item, w.entity, business, ago(9)]);
	await w.s.admin.query("insert into improvement_signal (item, entity, ref, usage_bps, at) values ($1, $2, 'x', 3, $3)", [item, w.entity, ago(9)]);
	const review = improvementControl({ pool: w.s.control, policy: operating.loop.improvement });
	assert.deepEqual((await review.review({ entity: w.entity, planned: ago(8), at: ago(8) })).map((a) => a.item), [item]);
	const listed = (await c.get("/task-types")).html;
	assert.match(listed, new RegExp(`<li data-item="${item}">[\\s\\S]*Support notes &lt;miss&gt; the refund rule[\\s\\S]*/pstack:poteto-mode Improvement item ${item}`));
	// Another entity's assigned item, which this console never shows.
	const [entity, foreign] = [newId("legal_entity"), newId("improvement_item")];
	await w.s.admin.query("insert into entity (id, name) values ($1, 'Another company')", [entity]);
	await w.s.admin.query("insert into improvement_item (id, metric, entity, source, source_key, problem, evidence, proposed_change, filed_at) select $1, metric, $2, source, source_key, 'Not yours', evidence, proposed_change, filed_at from improvement_item where id = $3", [foreign, entity, item]);
	await w.s.admin.query("insert into improvement_review (entity, review, reviewed_at) select $1, review, reviewed_at from improvement_review where entity = $2", [entity, w.entity]);
	await w.s.admin.query("insert into improvement_assignment (item, entity, review, rank, usage_bps, signals, task, task_sha256, assigned_at) select $1, $2, review, rank, usage_bps, signals, t.task, encode(sha256(convert_to(t.task, 'UTF8')), 'hex'), assigned_at from improvement_assignment, replace(task, $3, $1) as t (task) where item = $3", [foreign, entity, item]);
	assert.doesNotMatch((await c.get("/task-types")).html, /Not yours/);
	const local = (iso: string) => new Date(iso).toLocaleString("sv-SE", { timeZone: "America/Denver" }).slice(0, 16).replace(" ", "T");
	const close = (merged_at: string, pull_request = "https://github.com/example/office/pull/7") => c.post("/task-types/close", { item, pull_request, merged_at });
	assert.match((await close(local(ago(3)), " ")).html, /Not closed: an item closes only with the pull request/);
	assert.match((await close("soon")).html, /Not closed: an item closes only after its pull request merged/);
	assert.match((await close(local(ago(-1)))).html, /Not closed: an item closes only after its pull request merged/);
	assert.match((await close(local(ago(9)))).html, /Not closed: the pull request merged before the item was assigned/);
	const done = await close(local(ago(3)));
	assert.match(done.html, /Closed\. Its metric read 0 before the assignment and 0 since the merge\./);
	assert.match(done.html, /Nothing waits on a builder\./);
	const row = (await w.s.admin.query("select x.pull_request, x.merged_at, x.closed_by, e.payload -> 'session' ->> 'oid' as oid from improvement_close x join event e on e.type = 'improvement.decided' and e.payload ->> 'item' = x.item and e.payload ->> 'decision' = 'closed' where x.item = $1", [item])).rows[0];
	assert.deepEqual([row.pull_request, local(row.merged_at), row.closed_by, row.oid], ["https://github.com/example/office/pull/7", local(ago(3)), w.role.owner, OWNER.oid]);
	assert.match((await close(local(ago(2)))).html, /Not closed: imp_\w+ is closed/);
});
