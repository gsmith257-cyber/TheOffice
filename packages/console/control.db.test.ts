// The console's calls to control (D11 b, L73, L88): office_console cannot read a result's body, and control serves the
// waiting results with every withheld value null, so the Results page holds none without Show.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/control.db.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadTaskTypes } from "../control/tasks/load.ts";
import { waitingResults } from "../control/tasks/waiting.ts";
import { type BusinessId, newId } from "../core/ids.ts";
import { after, before, test } from "../db/db-test.ts";
import { client, type Harness, harness } from "./harness.ts";

let w: Harness;
before(async () => {
	w = await harness("control");
});
after(async () => {
	await w?.close();
});

const registry = loadTaskTypes();
// The customer personal text a mail.inbound result's summary holds.
const ADDRESS = "ada.withheld@customers.example.com";

// A mail.inbound task of the first business whose run finished with a mail.handled result that waits on the owner.
async function waitingOne(lead: string) {
	const o = await w.tasks.open({ type: "mail.inbound", entity: w.entity, business: w.businesses[0] as BusinessId, owner: w.role.gm, creator: null, input: {}, deadline: new Date(Date.now() + 86_400_000).toISOString() as never });
	assert.ok(o.ok, JSON.stringify(o));
	const run = newId("agent_run");
	await w.s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [run, o.task, w.role.gm, w.entity]);
	const text = JSON.stringify({ lead, requests: [], summary: `The customer at ${ADDRESS} asks about ${lead}.` });
	await w.s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'mail.handled', $3, $4)", [run, o.task, text, createHash("sha256").update(text).digest("hex")]);
	return { task: o.task, run };
}

test("I3 (L73): office_console cannot read task_report.body, and control serves the waiting results with every withheld value null, so the Results page holds none without Show", async () => {
	const { task } = await waitingOne("AAMk-withheld-a");
	await assert.rejects(w.consolePool.query("select body from task_report limit 1"), (e: { code?: string }) => e.code === "42501", "office_console reads no result body");
	const rows = await waitingResults(w.s.control, w.entity, registry);
	const row = rows.find((r) => r.task === task);
	assert.ok(row?.fields.some((f) => f.path === "summary" && f.dataClass === "customer_personal" && f.value === null), JSON.stringify(row));
	assert.ok(!JSON.stringify(rows).includes(ADDRESS), "no withheld value leaves control");
	const c = client(w.base);
	await c.signIn();
	const page = await c.get("/results");
	assert.ok(page.html.includes(`data-task="${task}"`), "the page lists the result");
	assert.ok(!page.html.includes(ADDRESS), "and withholds its customer personal field");
});
