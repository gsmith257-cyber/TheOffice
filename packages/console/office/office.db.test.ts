// The office on Postgres (build plan PR-16): events appended through append_event() as the processes that own them,
// read back as office_console through the console's own pages. Each run creates its own database and drops it.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/office/office.db.test.ts
import assert from "node:assert/strict";
import { after, before } from "node:test";
import pg from "pg";
import { test } from "../../db/db-test.ts";
import { type BusinessId, type LegalEntityId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { client, type Harness, harness } from "../harness.ts";

let w: Harness;
let policy: string;
// The runner writes agent_run.* events, so they go through a pool that logs in as office_runner.
let runner: pg.Pool;
before(async () => {
	w = await harness("office");
	policy = (await w.s.admin.query("select id from policy_version where entity = $1", [w.entity])).rows[0].id;
	const url = new URL(w.s.url);
	url.username = "office_runner";
	runner = new pg.Pool({ connectionString: url.toString(), max: 2 });
});
after(async () => {
	await runner.end();
	await w.close();
});

// One event as control writes it: its role on the envelope and its task as the correlation. Returns its position.
async function append(type: string, task: TaskId | null, role: RoleId | null, payload: object = {}, o: { entity?: LegalEntityId; business?: BusinessId | null; policy?: string } = {}) {
	const r = await (type.startsWith("agent_run.") ? runner : w.s.control).query("select (e).chain, (e).seq from (select append_event($1, $2, $3, $4, $5, $6, $7, $8) as e) x", [
		newId("event"),
		type,
		o.entity ?? w.entity,
		o.business === undefined ? w.businesses[0] : o.business,
		o.policy ?? policy,
		{ ...(task ? { task } : {}), ...payload },
		role,
		task,
	]);
	return r.rows[0] as { chain: string; seq: string };
}
async function newTask(owner: RoleId, type: string, business: BusinessId | null = w.businesses[0] as BusinessId, entity: LegalEntityId = w.entity) {
	const task = newId("task") as TaskId;
	const tty = (await w.s.admin.query("insert into task_type (id, name, automation_level) values ($1, $2, 'manual') on conflict (name) do update set name = excluded.name returning id", [newId("task_type"), type])).rows[0].id;
	await w.s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, owner]);
	await append("task.created", task, owner, { task_type: type }, { entity, business });
	return task;
}
const signedIn = async () => {
	const c = client(w.base);
	await c.signIn();
	return c;
};
// A region as /office/live sends it: its whole markup, or the changed items of its keyed lists.
type Sent = { hash: string; html?: string; lists?: [id: string, order: string[] | null, items: [key: string, html: string][]][] };
const live = async (c: Awaited<ReturnType<typeof signedIn>>, since: string) => {
	const r = await c.raw(`/office/live?since=${since}`);
	assert.equal(r.status, 200);
	return (await r.json()) as { cursor: string; regions: Record<string, Sent>; handoffs: { event: string; from: string; to: string; text: string }[] };
};
const cursorOf = (html: string) => /data-cursor="([^"]+)"/.exec(html)?.[1] as string;

test("Result on Postgres: a replayed event stream shows its handoffs in order, and the live feed sends each once", async () => {
	const c = await signedIn();
	const review = await newTask(w.role.gm, "venture.daily_review");
	await append("task.claimed", review, w.role.gm);
	await append("agent_run.started", review, w.role.gm);
	const start = cursorOf((await c.get("/office")).html);
	const first = await append("task.claimed", review, w.role.worker);
	const close = await newTask(w.role.controller, "finance.close", null);
	await append("task.claimed", close, w.role.controller, {}, { business: null });
	const second = await append("task.claimed", close, w.role.ceo, {}, { business: null });
	const page = await c.get("/office");
	assert.equal(page.status, 200);
	assert.match(page.html, /<h1>Office<\/h1>/);
	const order = [...page.html.matchAll(/data-handoff="([^"]+)"/g)].map((m) => m[1]);
	const ids = (await w.s.admin.query("select id from event where type = 'task.claimed' and entity = $1 and (chain, seq) in (($2, $3), ($4, $5)) order by seq", [w.entity, first.chain, first.seq, second.chain, second.seq])).rows.map((r) => r.id);
	assert.deepEqual(order, ids, "the page lists both handoffs in commit order");
	assert.match(page.html, /venture\.daily_review<\/strong> from GM to Worker, Ledgerline Templates/);
	assert.match(page.html, /finance\.close<\/strong> from Controller to CEO, Executive review/);

	const sent = await live(c, start);
	assert.deepEqual(sent.handoffs.map((x) => x.event), ids, "a page that saw the stream before both handoffs animates both");
	await append("task.waiting", close, w.role.ceo, {}, { business: null });
	await newTask(w.role.gm, "venture.refresh");
	const quiet = await live(c, sent.cursor);
	assert.deepEqual(quiet.handoffs, [], "events that move no task between roles animate nothing");
	assert.notEqual(quiet.cursor, sent.cursor);
	assert.match(quiet.regions.timeline?.html ?? "", /venture\.refresh/);
	assert.equal((await c.raw("/office/live?since=nonsense")).status, 400);
});

test("An idle poll sends the cursor alone, and a change sends only the regions it changed", async () => {
	const c = await signedIn();
	const t = await newTask(w.role.gm, "venture.idle_check");
	await append("task.claimed", t, w.role.gm);
	const page = (await c.get("/office")).html;
	// The page carries a hash of each region it shows. The script sends them back with each poll.
	const hashes = Object.fromEntries([...page.matchAll(/data-region="(\w+)" data-hash="([^"]+)"/g)].map((m) => [m[1], m[2]]));
	assert.deepEqual(Object.keys(hashes).sort(), ["building", "counts", "handoffs", "panel", "timeline"]);
	const poll = async (since: string, have: Record<string, string>) => {
		const r = await c.raw(`/office/live?${new URLSearchParams({ since, ...have })}`);
		assert.equal(r.status, 200);
		const body = await r.text();
		return { bytes: body.length, ...(JSON.parse(body) as { cursor: string; regions: Record<string, Sent>; handoffs: unknown[] }) };
	};
	// Each keyed list a region sent: its order (null when unchanged) and the keys of the items it sent.
	const lists = (s: Sent | undefined) => Object.fromEntries((s?.lists ?? []).map(([id, order, items]) => [id, { order, keys: items.map(([k]) => k) }]));
	const idle = await poll(cursorOf(page), hashes);
	assert.deepEqual(idle.regions, {}, "nothing changed, so no region is sent");
	assert.equal(idle.cursor, cursorOf(page));
	assert.ok(idle.bytes < 100, `an idle poll is ${idle.bytes} bytes`);
	await append("task.waiting", t, w.role.gm);
	const moved = await poll(idle.cursor, hashes);
	assert.deepEqual(Object.keys(moved.regions).sort(), ["building", "timeline"], "a wait changes the desk and the row, not the counts, the panel or the handoffs");
	// Earlier tests left other tasks open. The wait sends the task's row alone, in place, and its desk and its chip.
	assert.deepEqual(lists(moved.regions.timeline), { rows: { order: null, keys: [t] } });
	assert.match(moved.regions.timeline?.lists?.[0]?.[2][0]?.[1] ?? "", /venture\.idle_check<\/a><\/td><td data-label="State"><span class="pill s-waiting">/);
	const gm = `${w.businesses[0]}/${w.role.gm}`;
	assert.deepEqual(Object.values(lists(moved.regions.building)).map((l) => l.keys), [[gm], [t]], "the building sends the GM's desk and the task's chip");
	assert.match(moved.regions.building?.lists?.[1]?.[2][0]?.[1] ?? "", /<li class="chip s-waiting" data-task="[^"]+" data-key="[^"]+">/);
	const after = await poll(moved.cursor, { ...hashes, building: moved.regions.building?.hash ?? "", timeline: moved.regions.timeline?.hash ?? "" });
	assert.deepEqual(after.regions, {});
	// The task ends: its row and its chip leave the lists' order, and nothing else is sent.
	await append("task.done", t, w.role.gm);
	const done = await poll(after.cursor, { ...hashes, building: moved.regions.building?.hash ?? "", timeline: moved.regions.timeline?.hash ?? "" });
	const rows = lists(done.regions.timeline).rows;
	assert.deepEqual(rows?.keys, []);
	assert.equal(rows?.order?.includes(t), false, "the ended task's row leaves the timeline");
	// Without hashes, as after a desk changes, every region is sent whole.
	const whole = await poll(done.cursor, {});
	assert.deepEqual(Object.keys(whole.regions).sort(), ["building", "counts", "handoffs", "panel", "timeline"]);
	assert.ok(Object.values(whole.regions).every((s) => s.html !== undefined && s.lists === undefined));
});

test("The map and the table show the same tasks, read as office_console", async () => {
	const c = await signedIn();
	const page = (await c.get("/office")).html;
	const tasks = (from: string, to: string) => new Set([...page.slice(page.indexOf(from), page.indexOf(to, page.indexOf(from))).matchAll(/data-task="([^"]+)"/g)].map((m) => m[1]));
	const map = tasks('id="office-building"', 'id="desk-panel"');
	assert.ok(map.size >= 3);
	assert.deepEqual(map, tasks('id="office-timeline"', "</table>"));
	assert.equal((await w.consolePool.query("select current_user as u")).rows[0].u, "office_console");
});

test("Another entity's events never appear", async () => {
	const other = newId("legal_entity") as LegalEntityId;
	const biz = newId("business") as BusinessId;
	const stranger = newId("role") as RoleId;
	const otherPolicy = newId("policy_version");
	await w.s.admin.query("insert into entity values ($1, 'Other LLC')", [other]);
	await w.s.admin.query("insert into policy_version (id, entity, version, document, signature) select $1, $2, 1, document, signature from policy_version where id = $3", [otherPolicy, other, policy]);
	await w.s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Other Venture', 'operating')", [biz, other]);
	await w.s.admin.query("insert into role values ($1, $2, 'gm')", [stranger, biz]);
	const task = newId("task") as TaskId;
	const tty = (await w.s.admin.query("insert into task_type (id, name, automation_level) values ($1, 'their.private_task', 'manual') returning id", [newId("task_type")])).rows[0].id;
	await w.s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, biz, tty, stranger]);
	await append("task.created", task, stranger, {}, { entity: other, business: biz, policy: otherPolicy });
	await append("task.claimed", task, stranger, {}, { entity: other, business: biz, policy: otherPolicy });
	// An entity-wide task of the other entity, which names no business this office could fail to find.
	const ceo = newId("role") as RoleId;
	await w.s.admin.query("insert into role values ($1, null, 'ceo')", [ceo]);
	const wide = newId("task") as TaskId;
	await w.s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, null, $2, $3, now() + interval '1 day')", [wide, tty, ceo]);
	await append("task.created", wide, ceo, {}, { entity: other, business: null, policy: otherPolicy });
	const c = await signedIn();
	const page = (await c.get("/office")).html;
	for (const s of [task, wide, "their.private_task", "Other Venture", biz]) assert.ok(!page.includes(s), `the office shows ${s}`);
	const all = JSON.stringify(await live(c, "g0.a0"));
	assert.ok(!all.includes(task) && !all.includes(wide));
});

test("Fields outside the allow-list never reach the page: a reasoning trace, a credential, the owner's session", async () => {
	const c = await signedIn();
	const t = await newTask(w.role.worker, "support.reply");
	await append("task.claimed", t, w.role.worker, { reasoning: "<script>alert('x')</script> chain of thought", api_key: "sk-live-0000", note: "internal" });
	// A real owner stop through control carries the owner's session: its Entra object id must not show.
	const stop = await w.a.stop({ scope: { scope: "business", business: w.businesses[1] as BusinessId, except: [] }, owner: w.role.owner, at: new Date().toISOString() as Instant, session: { id: "sess-public-id", oid: "11111111-2222-4333-8444-555555555555", signed_in_at: new Date().toISOString() as Instant } });
	assert.ok(stop.ok);
	const page = (await c.get("/office")).html;
	for (const s of ["chain of thought", "alert(", "sk-live-0000", "internal", "11111111-2222-4333-8444-555555555555", "sess-public-id"]) assert.ok(!page.includes(s), `the office shows ${s}`);
	assert.match(page, /support\.reply/);
	if (stop.ok) await w.a.releaseHold({ hold: stop.value, by: w.role.owner, at: new Date().toISOString() as Instant });
});

test("A stop holds the desks it covers, and the desk panel links to the console's own controls", async () => {
	const c = await signedIn();
	const t = await newTask(w.role.gm, "venture.pricing");
	await append("task.claimed", t, w.role.gm);
	const stop = await w.a.stop({ scope: { scope: "business", business: w.businesses[0] as BusinessId, except: [] }, owner: w.role.owner, at: new Date().toISOString() as Instant });
	assert.ok(stop.ok);
	const desk = `${w.businesses[0]}/${w.role.gm}`;
	const page = (await c.get(`/office?desk=${encodeURIComponent(desk)}`)).html;
	assert.match(page, /class="desk s-held"/);
	const panel = page.slice(page.indexOf('id="desk-panel"'), page.indexOf("</aside>"));
	assert.match(panel, /<h2 id="desk-title" tabindex="-1">GM, Ledgerline Templates<\/h2>/);
	assert.match(panel, /href="\/">Stop or resume on Cash/);
	// A poll from that page keeps the desk it shows.
	const polled = await c.raw(`/office/live?${new URLSearchParams({ since: cursorOf(page), desk })}`);
	assert.match(((await polled.json()) as { regions: { panel: { html: string } } }).regions.panel.html, /<h2 id="desk-title" tabindex="-1">GM, Ledgerline Templates<\/h2>/);
	if (stop.ok) assert.ok((await w.a.releaseHold({ hold: stop.value, by: w.role.owner, at: new Date().toISOString() as Instant })).ok);
	assert.match((await c.get("/office")).html, /<a href="\/office" aria-current="page">Office<\/a>/);
});

// A page's poll with the region hashes the page shows, for the desk it shows.
const pollFrom = (c: Awaited<ReturnType<typeof signedIn>>, page: string, desk = "") => {
	const hashes = Object.fromEntries([...page.matchAll(/data-region="(\w+)" data-hash="([^"]+)"/g)].map((m) => [m[1], m[2]]));
	return async () => ((await (await c.raw(`/office/live?${new URLSearchParams({ since: cursorOf(page), desk, ...hashes })}`)).json()) as { regions: Record<string, Sent> }).regions;
};

test("When the clock moves on with no event, the next poll gets the regions that show the time", async () => {
	const c = await signedIn();
	await newTask(w.role.director, "venture.clock_check");
	const desk = `${w.businesses[0]}/${w.role.director}`;
	const page = (await c.get(`/office?desk=${encodeURIComponent(desk)}`)).html;
	assert.match(page, /in 24 h/);
	const poll = pollFrom(c, page, desk);
	assert.deepEqual(await poll(), {});
	try {
		w.skew(2 * 3_600_000);
		assert.match(JSON.stringify((await poll()).panel ?? null), /in 22 h/, "two hours later the deadline is 22 hours away");
	} finally {
		w.skew(0);
	}
});

test("A renamed venture shows on the next poll with no event", async () => {
	const c = await signedIn();
	const poll = pollFrom(c, (await c.get("/office")).html);
	assert.deepEqual(await poll(), {});
	await w.s.admin.query("update business set name = 'Quiet Hours Radio' where id = $1", [w.businesses[1]]);
	try {
		assert.match(JSON.stringify((await poll()).building ?? null), /Quiet Hours Radio/);
	} finally {
		await w.s.admin.query("update business set name = 'Quiet Hours Audio' where id = $1", [w.businesses[1]]);
	}
});

// Last in the file: the research business and its task stay.
test("The research business is no venture: it gets no floor, and its tasks sit in the shared Research room (03, 12)", async () => {
	const research = newId("business") as BusinessId;
	await w.s.admin.query("insert into business (id, entity, name, state, research) values ($1, $2, 'Lab Bench', 'incubating', true)", [research, w.entity]);
	const task = await newTask(w.role.worker, "research.experiment_step", research);
	const html = (await (await signedIn()).get("/office")).html;
	assert.doesNotMatch(html, /Lab Bench/);
	assert.match(html, new RegExp(`<section class="room shared" aria-labelledby="room-research" data-room="research">[\\s\\S]*?data-desk="research/${w.role.worker}"[\\s\\S]*?</section>`));
	assert.match(html, new RegExp(`<tr data-task="${task}"[^>]*><td data-label="Since">[\\s\\S]*?<td data-label="Room">Research</td>`));
});
