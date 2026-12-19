// The Task types page through the console's own route (build plan PR-12a): it states the ladder thresholds of the
// policy in force, and reads plainly for a task type with no runs yet. Its own database, so the policy version it adds
// reaches no other test.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/tasktypes.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newId } from "../core/ids.ts";
import { after, before, test } from "../db/db-test.ts";
import { client, type Harness, harness } from "./harness.ts";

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
