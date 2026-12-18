// Build plan PR-12d's Result and its Board items through the console's own routes: the owner opens a venture's board
// and sees its objectives with progress, its tickets by status and severity and its tasks in flight, and the
// portfolio view lists every venture. The board is the signed-in entity's only, escapes every recorded text, and its
// ticket columns are one tab stop with a table view of the same tickets.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/board/board.db.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { REPO } from "../../control/tasks/load.ts";
import { newId } from "../../core/ids.ts";
import { after, before, test } from "../../db/db-test.ts";
import { client, type Harness, harness } from "../harness.ts";
import { boardOf, boardPage, portfolioRows } from "./board.ts";
import { type Seeded, seed } from "./fixture.ts";

const { accountability } = JSON.parse(readFileSync(`${REPO}/spec/policy/operating.launch.json`, "utf8"));

let w: Harness;
let f: Seeded;
let c: ReturnType<typeof client>;
before(async () => {
	w = await harness("board");
	f = await seed(w);
	c = client(w.base);
	assert.equal((await c.signIn()).status, 200);
});
after(() => w.close());

// The text of each ticket column on a board page, by its heading.
const columns = (html: string) =>
	Object.fromEntries([...html.matchAll(/<section class="column" data-col aria-labelledby="col-(\w+)">([\s\S]*?)<\/section>/g)].map((m) => [m[1], m[2] as string]));
// A time this many days before the file's start; a negative count is in the future. One clock for the file, so a test
// that names the same day twice gets the same instant: read twice from Date.now(), a key result's deadline could fall a
// millisecond after its objective's and be refused as after_objective (the R10 flake).
const NOW = Date.now();
const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
// A stored reading of the second venture at a value the test picks: the board reads what is stored, and control's one
// writer computes registered metrics from sales the second venture does not have.
const stored = (metric: string, value: number, as_of: string) =>
	w.s.admin.query("insert into metric_reading (metric, entity, business, value, as_of) values ($1, $2, $3, $4, $5)", [metric, w.entity, f.other, value, as_of]);

test("PR-12d Result: the owner opens a venture's board and sees its objectives with progress, its tickets by status and severity, and its tasks in flight", async () => {
	const r = await c.get(`/ventures/${f.biz}`);
	assert.equal(r.status, 200);
	const html = r.html;
	assert.match(html, /<h1>Ledgerline Templates<\/h1>/);
	assert.match(html, /<a href="\/ventures" aria-current="page">Ventures<\/a>/);
	// Objectives: the active one with each key result's progress against its pace line, one behind it, and the draft.
	assert.match(html, /Grow to 40 paying customers while refunds fall<\/h3><span class="pill">active<\/span>/);
	assert.match(html, /<span class="metric">Paid orders<\/span><span class="kr-figures">35 as of <time datetime="[^"]+">[\d-]+<\/time> <span class="sub">from 12 to 40 by/);
	assert.match(html, /<span class="done" style="--w:82(\.\d+)?%"><\/span>[\s\S]*?82% of the way, pace 33%<\/p>/, "the bar's width and its figure both follow the reading");
	assert.match(html, /<li class="kr at-risk">[\s\S]*?<span class="metric">Refund rate<\/span>[\s\S]*?10% of the way, pace 33% · <strong class="late">behind its pace line<\/strong>/);
	assert.match(html, /Launch the annual plan<\/h3><span class="pill">draft<\/span>[\s\S]*?0% of the way, pace starts when approved<\/p>/);
	// Tickets as columns by status, each with its severity.
	const col = columns(html);
	assert.deepEqual(Object.keys(col), ["new", "triaged", "in_progress", "in_review", "verifying"]);
	assert.match(col.new!, /sev-s1[\s\S]*Checkout returns a 500 for annual plans[\s\S]*sev-s4[\s\S]*Footer link underline sits too low/);
	assert.match(col.new!, /<span class="pill stop">P0<\/span>[\s\S]*<p class="holds">Holds checkout<\/p>/);
	assert.match(col.triaged!, /sev-s3/);
	assert.match(col.in_progress!, /sev-s2[\s\S]*Receipt email shows the wrong plan[\s\S]*Worker · filed 3 d ago · <strong class="late">overdue 24 h<\/strong>/);
	assert.match(col.in_review!, /Download page is slow on mobile/);
	assert.match(col.verifying!, /Coupon field rejects valid codes/);
	assert.doesNotMatch(html, /Playlist export drops the last track/);
	assert.match(html, /<p class="banner stop" role="status">Checkout is held\./);
	// Tasks in flight: the S1's P0 task held by the GM, and the venture's other open task held by the worker.
	const tasks = html.split('id="tasks"')[1]!.split("</section>")[0]!;
	assert.match(tasks, /Tasks in flight <span class="sub">2, 1 P0<\/span>/);
	assert.match(tasks, new RegExp(`${f.tickets.s1.p0_task}</span> <span class="pill stop">P0</span></th><td>developer\\.fix_s1_ticket</td><td><span class="label">held by </span>GM</td><td>open</td>`));
	assert.match(tasks, new RegExp(`${w.task}</span></th><td>[^<]+</td><td><span class="label">held by </span>Worker</td>`));
	assert.match(html, /<li><strong>Checkout<\/strong> <span class="sub">held by an open S1 ticket until its fix ships<\/span><\/li>/);
});

test("PR-12d Result: the portfolio view lists every venture with its objectives' status and its open S1 and S2 count", async () => {
	const r = await c.get("/ventures");
	assert.equal(r.status, 200);
	const rows = [...r.html.matchAll(/<tr><th scope="row"><a href="\/ventures\/(biz_\w+)">([^<]+)<\/a><\/th>([\s\S]*?)<\/tr>/g)].map((m) => [m[1], m[2], m[3]!.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|")]);
	assert.deepEqual(rows, [
		[f.biz, "Ledgerline Templates", "|Operating|1 active, 1 draft |1 at risk|1| open S1|2| open S2|Checkout |Held|"],
		[f.other, "Quiet Hours Audio", "|Operating|none yet|0| open S1|1| open S2|Checkout |Open|"],
	]);
});

test("Board: the research business is no venture, so the portfolio lists no row for it and it has no board (03)", async () => {
	const research = newId("business");
	await w.s.admin.query("insert into business (id, entity, name, state, research) values ($1, $2, 'Research', 'incubating', true)", [research, w.entity]);
	try {
		assert.deepEqual((await portfolioRows(w.s.admin, w.entity, new Date().toISOString(), accountability)).map((v) => v.name), ["Ledgerline Templates", "Quiet Hours Audio"]);
		assert.equal((await c.get(`/ventures/${research}`)).status, 404);
	} finally {
		await w.s.admin.query("delete from business where id = $1", [research]);
	}
});

test("Board: another entity's business, or a path that names no business, is not found", async () => {
	const ent = newId("legal_entity");
	const far = newId("business");
	await w.s.admin.query("insert into entity values ($1, 'Other LLC')", [ent]);
	await w.s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Not Yours', 'operating')", [far, ent]);
	assert.equal((await c.get(`/ventures/${far}`)).status, 404);
	assert.equal((await c.get(`/ventures/${newId("business")}`)).status, 404);
	assert.equal((await c.get(`/ventures/${f.biz.toLowerCase()}`)).status, 404);
	assert.equal((await c.get(`/ventures/${f.biz}/x`)).status, 404);
	assert.doesNotMatch((await c.get("/ventures")).html, /Not Yours/);
	// Signed out, the board is not shown.
	const stranger = client(w.base);
	const out = await stranger.raw(`/ventures/${f.biz}`);
	assert.notEqual(out.status, 200);
});

test("Board: every recorded text is escaped, in the board and in the table view", async () => {
	for (const path of [`/ventures/${f.biz}`, `/ventures/${f.biz}?view=table`]) {
		const html = (await c.get(path)).html;
		assert.doesNotMatch(html, /<img src=x/);
		assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; breaks the &quot;pricing&quot; table &amp; more/);
	}
});

test("Board: the ticket columns are one tab stop with a key guide, and the table view gives the same tickets", async () => {
	const board = (await c.get(`/ventures/${f.biz}`)).html;
	const stops = [...board.matchAll(/data-card tabindex="(-?\d)"/g)].map((m) => m[1]);
	assert.equal(stops.length, 6);
	assert.deepEqual(stops.filter((s) => s === "0").length, 1);
	assert.match(board, /<div class="columns" data-board aria-describedby="board-keys">/);
	assert.match(board, /<p class="sub" id="board-keys">Arrow keys move between tickets and columns\./);
	assert.match(board, /<a href="\?view=board" aria-current="page">Board<\/a><a href="\?view=table">Table<\/a>/);
	const table = (await c.get(`/ventures/${f.biz}?view=table`)).html;
	assert.match(table, /<a href="\?view=board">Board<\/a><a href="\?view=table" aria-current="page">Table<\/a>/);
	const ids = (html: string) => [...html.matchAll(/<span class="id">(tkt_\w+)<\/span>|<p class="id">(tkt_\w+)<\/p>/g)].map((m) => m[1] ?? m[2]).sort();
	assert.deepEqual(ids(table), ids(board));
	assert.equal(ids(board).length, 6);
	assert.match(table, /<th scope="row"><span class="summary">Receipt email shows the wrong plan<\/span> <span class="id">tkt_\w+<\/span><\/th><td><span class="pill sev-s2"[^>]*>S2<\/span><\/td><td>In progress<\/td>/);
});

// Files on the other venture, after the portfolio test reads its counts. By direct SQL a ticket can leave S1 or close
// while its P0 task stays live, and the board marks P0 only an open S1's ticket and task.
test("Board: a ticket and its task are marked P0 only while the ticket is an open S1 (rv1's S2)", async () => {
	const file = async () => {
		const t = await f.d.file({ entity: w.entity, business: f.other, by: null, kind: "bug", severity: "S1", breaks: ["security"], summary: "Admin page needs no sign-in", source: "synthetic_check", found_by: "synthetic check: admin", evidence: { status: 200 }, key_result: null, at: new Date().toISOString() });
		assert.ok(t.ok);
		return t;
	};
	const [open, down, dup] = [await file(), await file(), await file()];
	await w.s.control.query("update ticket set state = 'triaged', severity = 'S3', breaks = '{}', due_at = now() + interval '14 days' where id = $1", [down.ticket]);
	await w.s.control.query("update ticket set state = 'duplicate', duplicate_of = $2 where id = $1", [dup.ticket, open.ticket]);
	const html = (await c.get(`/ventures/${f.other}`)).html;
	const p0 = (id: string) => new RegExp(`${id}</span> <span class="pill stop">P0</span>`);
	const tasks = html.split('id="tasks"')[1]!.split("</section>")[0]!;
	assert.match(tasks, /Tasks in flight <span class="sub">3, 1 P0<\/span>/);
	assert.match(tasks, p0(open.p0_task!));
	assert.doesNotMatch(tasks, p0(down.p0_task!));
	assert.doesNotMatch(tasks, p0(dup.p0_task!));
	const col = columns(html);
	assert.match(col.new!, /sev-s1[\s\S]*<span class="pill stop">P0<\/span>/);
	assert.match(col.triaged!, /sev-s3/);
	assert.doesNotMatch(col.triaged!, /pill stop">P0/);
	assert.doesNotMatch((await c.get(`/ventures/${f.other}?view=table`)).html, new RegExp(`${down.ticket}</span> <span class="pill stop">P0`));
});

test("Board: a draft's key result is never at risk, and the same key result is once its objective is active (rv1's R10)", async () => {
	// Yesterday's readings, at each baseline: a key result with no reading in its data window has no data, not a pace.
	await stored("venture.orders", 0, daysAgo(1));
	await stored("venture.refund_rate_bps", 300, daysAgo(1));
	// Fifteen of twenty days gone and no progress: far behind its pace line once it starts.
	const o = await f.d.propose({ entity: w.entity, by: f.gmOther, level: "venture", department: null, business: f.other, parent: null, statement: "Reach 100 playlist subscribers", deadline: daysAgo(-5), at: daysAgo(15), key_results: [{ metric: "venture.orders", baseline: 0, target: 100, deadline: daysAgo(-5) }] });
	assert.ok(o.ok);
	const kr = async () => (await c.get(`/ventures/${f.other}`)).html.split("Reach 100 playlist subscribers")[1]!.match(/<li class="(kr[^"]*)">/)![1];
	assert.equal(await kr(), "kr");
	assert.ok((await f.d.approve({ entity: w.entity, objective: o.objective, by: w.role.ceo, at: daysAgo(15) })).ok);
	assert.equal(await kr(), "kr at-risk");
});

test("Board: the at-risk grace counts on the objective's time, so a key result due before its objective ends waits for it (14)", async () => {
	// Its own pace line is at 75%, but only 15 of the objective's 95 days have passed, inside the quarter's grace.
	const o = await f.d.propose({ entity: w.entity, by: f.gmOther, level: "venture", department: null, business: f.other, parent: null, statement: "Grow playlist sales by spring", deadline: daysAgo(-80), at: daysAgo(15), key_results: [{ metric: "venture.refund_rate_bps", baseline: 300, target: 100, deadline: daysAgo(-5) }] });
	assert.ok(o.ok);
	assert.ok((await f.d.approve({ entity: w.entity, objective: o.objective, by: w.role.ceo, at: daysAgo(15) })).ok);
	const html = (await c.get(`/ventures/${f.other}`)).html.split("Grow playlist sales by spring")[1]!;
	// A key result shows its metric's display name, and its figures in the metric's unit.
	assert.match(html, /^<\/h3>[\s\S]*?<li class="kr"><div class="kr-head"><span class="metric">Refund rate<\/span><span class="kr-figures">[^]*?<span class="sub">from 3\.00% to 1\.00% by[\s\S]*?0% of the way, pace 75%<\/p>/);
});

test("Board: the pace line and the grace count from the objective's approval, not its proposal (rv2's N4)", async () => {
	// Proposed 20 days ago and approved 2 days ago, due in 8: 20% of its time has passed, inside the quarter's grace.
	const o = await f.d.propose({ entity: w.entity, by: f.gmOther, level: "venture", department: null, business: f.other, parent: null, statement: "Sign 20 playlist curators", deadline: daysAgo(-8), at: daysAgo(20), key_results: [{ metric: "venture.orders", baseline: 0, target: 20, deadline: daysAgo(-8) }] });
	assert.ok(o.ok);
	assert.ok((await f.d.approve({ entity: w.entity, objective: o.objective, by: w.role.ceo, at: daysAgo(2) })).ok);
	const html = (await c.get(`/ventures/${f.other}`)).html.split("Sign 20 playlist curators")[1]!;
	assert.match(html, /^<\/h3>[\s\S]*?<li class="kr"><div class="kr-head"><span class="metric">Paid orders<\/span>[\s\S]*?0% of the way, pace 20%<\/p>/);
});

test("Board: none of the board's or the portfolio's reads, nor any function they call, reads the event log (SF1, rv1's R22, rv2's N3)", async () => {
	const reads: { text: string; values: unknown[] | undefined }[] = [];
	const spy = { query: (text: string, values?: unknown[]) => (reads.push({ text, values }), w.s.admin.query(text, values)) } as unknown as pg.Pool;
	const at = new Date().toISOString();
	assert.ok(await boardOf(spy, w.entity, f.biz, at, accountability, "America/Denver"));
	await portfolioRows(spy, w.entity, at, accountability);
	const relations = new Set<string>();
	for (const r of reads) {
		const plan = (await w.s.admin.query(`explain (format json) ${r.text}`, r.values)).rows[0]["QUERY PLAN"];
		for (const m of JSON.stringify(plan).matchAll(/"Relation Name":"(\w+)"/g)) relations.add(m[1]!);
	}
	// The board's venture, its metrics, objectives, tickets, recent closes, tasks, holds, follow-ups and managers; the
	// portfolio's ventures and objectives.
	assert.equal(reads.length, 11);
	assert.ok(["ticket", "task", "followup", "followup_action", "followup_turn"].every((r) => relations.has(r)), [...relations].join(", "));
	assert.ok(!relations.has("event"), [...relations].join(", "));
	// EXPLAIN cannot see into a function with a SET clause, such as checkout_held(): Postgres does not inline it, so its
	// body never shows in a plan. So neither the functions the reads call nor the functions those call name `event`.
	const bodies = new Map<string, string>();
	for (let texts = reads.map((r) => r.text); texts.length; ) {
		const names = [...new Set(texts.flatMap((t) => [...t.matchAll(/(\w+)\s*\(/g)].map((m) => m[1]!)))].filter((n) => !bodies.has(n));
		const found = (await w.s.admin.query("select proname, prosrc from pg_proc where pronamespace = 'public'::regnamespace and proname = any ($1)", [names])).rows;
		for (const f of found) bodies.set(f.proname, f.prosrc);
		texts = found.map((f) => f.prosrc);
	}
	assert.ok(bodies.has("checkout_held"), [...bodies.keys()].join(", "));
	for (const [name, body] of bodies) assert.doesNotMatch(body, /\bevent\b/, name);
});

test("Board: a key result is judged by detection's own rule: the grace share is not rounded, and data older than its window is no data, not behind pace (PR-12f)", async () => {
	// Approved 30 days ago with 100 days to run, flat at its baseline: 24.996% of its time gone at `early`, 40% at `late`.
	const o = await f.d.propose({ entity: w.entity, by: f.gmOther, level: "venture", department: null, business: f.other, parent: null, statement: "Bring playlist refunds to 1% by summer", deadline: daysAgo(-70), at: daysAgo(30), key_results: [{ metric: "venture.refund_rate_bps", baseline: 300, target: 100, deadline: daysAgo(-70) }] });
	assert.ok(o.ok);
	assert.ok((await f.d.approve({ entity: w.entity, objective: o.objective, by: w.role.ceo, at: daysAgo(30) })).ok);
	await stored("venture.refund_rate_bps", 300, daysAgo(6.004));
	const kr = async (at: string) => (await boardOf(w.consolePool, w.entity, f.other, at, accountability, "America/Denver"))!.objectives.find((x) => x.id === o.objective)!.krs[0]!;
	const early = await kr(daysAgo(5.004));
	assert.deepEqual([early.atRisk, early.stale], [false, false], "inside the quarter's grace by 0.004 points, which rounding to basis points would erase");
	const late = await kr(daysAgo(-10));
	assert.deepEqual([late.atRisk, late.stale], [false, true], "11 days without a reading: no data, as detection opens objective_no_data and not objective_at_risk");
	assert.match(boardPage((await boardOf(w.consolePool, w.entity, f.other, daysAgo(-10), accountability, "America/Denver"))!, "board").html.split("Bring playlist refunds to 1% by summer")[1]!, /^<\/h3>[\s\S]*?<li class="kr">[\s\S]*?no reading in its data window/);
	// A reading dated after the board's instant is not yet known at it.
	await stored("venture.refund_rate_bps", 120, daysAgo(-10.5));
	assert.deepEqual([(await kr(daysAgo(-10))).stale, (await kr(daysAgo(-11))).stale], [true, false]);
	// A refund rate above the baseline moved the key result away from its target: the board says how far, with judge()'s
	// unclamped share, where a clamped figure would read "0% of the way" beside "behind its pace line".
	await stored("venture.refund_rate_bps", 330, daysAgo(-11.5));
	const away = await kr(daysAgo(-11.6));
	assert.deepEqual([away.share, away.atRisk], [-0.15, true]);
	const page = boardPage((await boardOf(w.consolePool, w.entity, f.other, daysAgo(-11.6), accountability, "America/Denver"))!, "board").html;
	assert.match(page.split("Bring playlist refunds to 1% by summer")[1]!, /^<\/h3>[\s\S]*?<p class="sub">moved away from its target by 15% of the planned change, pace 41%/);
});

test("Board: an at-risk key result shows its latest recovery plan, awaiting the role above until it accepts", async () => {
	const kr = (await w.s.admin.query("select k.id from key_result k join objective o on o.id = k.objective where o.business = $1 and o.state = 'active' and k.metric = 'venture.refund_rate_bps'", [f.biz])).rows[0].id as string;
	const fup = newId("follow_up");
	await w.s.admin.query(
		`insert into followup (id, acting_role, entity, business, kind, source, item, priority, level, opened_at, held_since, due_at)
		values ($1, $2, $3, $4, 'objective_at_risk', 'key_result', $5, 'P2', 0, now(), now(), now() + interval '48 hours')`,
		[fup, w.role.gm, w.entity, f.biz, kr],
	);
	const plan = { action: "recovery_plan", cause: "a <b>billing</b> bug double-charged annual plans", steps: [{ what: "refund the double charges", owner: "worker", by: daysAgo(-3) }], forecast: daysAgo(-20) };
	await w.s.admin.query("insert into followup_action (followup, n, action, by_role, level, body, until, at) values ($1, 1, 'recovery_plan', $2, 0, $3, null, now())", [fup, w.role.gm, plan]);
	const refunds = async () => (await c.get(`/ventures/${f.biz}`)).html.split('<span class="metric">Refund rate</span>')[1]!.split("</li>\n")[0]!;
	assert.match(await refunds(), /<strong>Recovery plan<\/strong> <span class="pill warn">awaiting the role above<\/span>[\s\S]*a &lt;b&gt;billing&lt;\/b&gt; bug double-charged annual plans[\s\S]*<li>refund the double charges <span class="sub">worker, by/);
	await w.s.admin.query("insert into followup_action (followup, n, action, by_role, level, body, until, at) values ($1, 2, 'accept', $2, 0, $3, now() + interval '30 days', now())", [fup, w.role.ceo, { action: "accept", plan: 1 }]);
	assert.match(await refunds(), /<strong>Recovery plan<\/strong> <span class="pill ok">accepted<\/span>/);
	const panel = (await c.get(`/ventures/${f.biz}`)).html.split('id="followups"')[1]!.split("</section>")[0]!;
	assert.match(panel, new RegExp(`Key result behind pace <span class="id">${kr}</span></th><td><span class="label">must act </span>GM <span class="sub">first holder</span>`));
	await w.s.admin.query("update followup set closed_at = now() where id = $1", [fup]);
});

// Changes the seeded venture, so it runs last.
test("Board: only the venture's own holds, a P0 mark only while its task is in flight, and each task held by its claimant", async () => {
	const [mine, theirs] = [newId("hold"), newId("hold")];
	await w.s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by) values ($1, 'business', $2, 'compliance', 'fixture'), ($3, 'business', $4, 'compliance', 'fixture')", [mine, f.biz, theirs, f.other]);
	// A claimed task is held by the role whose run is open on it, and the run is named.
	const run = newId("agent_run");
	await w.s.admin.query("insert into agent_run (id, task, role, entity) values ($1, $2, $3, $4)", [run, w.task, w.role.gm, w.entity]);
	await w.s.admin.query("update task set state = 'claimed' where id = $1", [w.task]);
	await w.s.admin.query("update task set state = 'cancelled' where id = $1", [f.tickets.s1.p0_task]);
	const html = (await c.get(`/ventures/${f.biz}`)).html;
	assert.match(html, new RegExp(`<span class="id">${mine}</span>`));
	assert.doesNotMatch(html, new RegExp(theirs));
	assert.doesNotMatch(columns(html).new!, /pill stop">P0/);
	const tasks = html.split('id="tasks"')[1]!.split("</section>")[0]!;
	assert.match(tasks, /Tasks in flight <span class="sub">1<\/span>/);
	assert.match(tasks, new RegExp(`${w.task}</span></th><td>[^<]+</td><td><span class="label">held by </span>GM <span class="id">${run}</span></td><td>claimed</td>`));
	assert.doesNotMatch((await c.get(`/ventures/${f.biz}?view=table`)).html, /pill stop">P0/);
});
