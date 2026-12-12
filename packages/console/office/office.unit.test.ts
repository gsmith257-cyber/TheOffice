// The office projection and page on a fixture event stream (build plan PR-16): its Result and Unit items, entity
// scoping, the payload allow-list and escaping. No database: the rows are what the console's read returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type BusinessId, type LegalEntityId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type pg from "pg";
import { officePage, regions } from "./page.ts";
import { officeFeed } from "./read.ts";
import { after, type EventRow, type Facts, initial, type OfficeEvent, parseEvent, replay, type TaskFacts, view } from "./project.ts";

const E = newId("legal_entity") as LegalEntityId;
const OTHER = newId("legal_entity") as LegalEntityId;
const B1 = newId("business") as BusinessId;
const B2 = newId("business") as BusinessId;
const B9 = newId("business") as BusinessId;
const role = { gm: newId("role"), worker: newId("role"), controller: newId("role"), ceo: newId("role"), stranger: newId("role") };
const T = { review: newId("task"), reply: newId("task"), close: newId("task"), theirs: newId("task"), loud: newId("task"), audit: newId("task"), shipped: newId("task") };
const AT = Date.parse("2026-12-10T09:00:00Z");
const NOW = "2026-12-10T10:00:00.000Z" as Instant;

let seq = 0;
type Opt = { task?: TaskId; role?: RoleId | null; business?: BusinessId | null; entity?: LegalEntityId; payload?: Record<string, unknown>; chain?: string; at?: number };
const ev = (type: string, o: Opt = {}): EventRow => {
	seq++;
	return {
		id: `evt_${String(seq).padStart(26, "0")}`,
		chain: o.chain ?? "general",
		seq,
		type,
		at: new Date(o.at ?? AT + seq * 1000),
		entity: o.entity ?? E,
		business: o.business === undefined ? B1 : o.business,
		actor: o.role ? `${o.role}@office_control` : "office_control",
		correlation: o.task ?? null,
		payload: { ...(o.task ? { task: o.task } : {}), ...o.payload },
		request_task: null,
	};
};
const fact = (owner: RoleId, type: string): TaskFacts => ({ owner, type, deadline: "2026-12-11T09:00:00.000Z" as Instant, parent: null });
const facts: Facts = {
	tasks: new Map([
		[T.review, fact(role.gm, "venture.daily_review")],
		[T.reply, fact(role.worker, "support.reply")],
		[T.close, fact(role.controller, "finance.close")],
		[T.theirs, fact(role.stranger, "their.secret_task")],
		[T.loud, fact(role.worker, "<b>bold</b> & 'quoted'")],
		[T.audit, fact(role.worker, "quiet.audit")],
		[T.shipped, fact(role.gm, "venture.shipped")],
	]),
	roles: new Map([
		[role.gm, "gm"],
		[role.worker, "worker"],
		[role.controller, "controller"],
		[role.ceo, "ceo"],
		[role.stranger, "stranger"],
	]),
	businesses: new Map([
		[B1, "Ledgerline Templates"],
		[B2, "Quiet Hours Audio"],
	]),
	research: new Set(),
};

// The fixture stream: three handoffs among other changes, another entity's task, and a payload with fields the office
// must never show.
seq = 0;
const STREAM: EventRow[] = [
	ev("task.created", { task: T.review, role: role.gm }),
	ev("task.claimed", { task: T.review, role: role.gm }),
	ev("agent_run.started", { task: T.review, role: role.gm, chain: "accounting" }),
	ev("task.created", { task: T.reply, role: role.worker }),
	ev("task.claimed", { task: T.review, role: role.worker }),
	ev("task.created", { task: T.close, role: role.controller, business: null }),
	ev("task.claimed", { task: T.close, role: role.controller, business: null }),
	ev("task.claimed", { task: T.close, role: role.ceo, business: null }),
	ev("task.waiting", { task: T.review, role: role.worker }),
	ev("task.claimed", { task: T.review, role: role.gm }),
	ev("task.created", { task: T.theirs, role: role.stranger, entity: OTHER, business: B9 }),
	ev("task.created", { task: T.loud, role: role.worker, payload: { reasoning: "secret plan: undercut the vendor", credential: "sk-live-XYZ", task_type: "<script>alert(1)</script>" } }),
	ev("task.created", { task: T.audit, role: role.worker, business: B2 }),
	ev("cycle.missed", { business: B2, payload: { cycle: "venture.daily_review" } }),
	ev("task.created", { task: T.shipped, role: role.gm }),
	ev("task.claimed", { task: T.shipped, role: role.gm }),
	ev("task.done", { task: T.shipped, role: role.gm }),
];
const HANDOFF_EVENTS = [STREAM[4], STREAM[7], STREAM[9]].map((r) => (r as EventRow).id);

const parse = (rows: EventRow[]) => rows.map((r) => parseEvent(r, E)).filter((e): e is OfficeEvent => e !== null);
const pageOf = (o: ReturnType<typeof view>, desk: string | null = null) => officePage(o, regions(o, desk, NOW), desk, NOW).html;
const render =(rows: EventRow[], desk: string | null = null) => {
	const o = view(replay(parse(rows)), facts);
	return { o, html: pageOf(o, desk) };
};
const region = (html: string, id: string, until: string) => html.slice(html.indexOf(`id="${id}"`), html.indexOf(until, html.indexOf(`id="${id}"`)));
const tasksIn = (html: string) => new Set([...html.matchAll(/data-task="([^"]+)"/g)].map((m) => m[1]));

test("Result: replaying a fixture event stream shows the handoffs in order", () => {
	const { o, html } = render(STREAM);
	assert.deepEqual(
		o.handoffs.map((h) => [h.event, h.fromName, h.toName]),
		[
			[HANDOFF_EVENTS[0], "gm", "worker"],
			[HANDOFF_EVENTS[1], "controller", "ceo"],
			[HANDOFF_EVENTS[2], "worker", "gm"],
		],
	);
	const list = region(html, "office-handoffs", "</ol>");
	assert.deepEqual([...list.matchAll(/data-handoff="([^"]+)"/g)].map((m) => m[1]), HANDOFF_EVENTS, "the page lists the handoffs in event order");
	assert.match(list, /daily_review<\/strong> from GM to Worker, Ledgerline Templates/);
	assert.match(list, /finance\.close<\/strong> from Controller to CEO, Executive review/);
});

test("Unit: a handoff animates only when its event exists", () => {
	// The same changes of hands without a task.claimed by another role: a first claim by a role that does not own the
	// task, a wait and a run by other roles, and a reclaim by the same role. None is a handoff.
	seq = 100;
	const t = newId("task") as TaskId;
	const quiet = [
		ev("task.created", { task: t, role: role.gm }),
		ev("task.claimed", { task: t, role: role.worker }),
		ev("task.waiting", { task: t, role: role.gm }),
		ev("agent_run.started", { task: t, role: role.ceo }),
		ev("task.claimed", { task: t, role: role.worker }),
	];
	assert.deepEqual(view(replay(parse(quiet)), facts).handoffs, []);
	// The page animates what /office/live sends: the handoffs after the cursor it last saw.
	const s = replay(parse(STREAM.slice(0, 6)));
	const seen = { ...s.cursor };
	replay(parse(STREAM.slice(6)), s);
	const o = view(s, facts);
	assert.deepEqual(after(o.handoffs, seen).map((h) => h.event), HANDOFF_EVENTS.slice(1), "only the handoffs whose events came after the page's cursor");
	assert.deepEqual(after(o.handoffs, o.cursor), [], "no handoff to animate once the page has seen every event");
	replay(parse([ev("task.waiting", { task: T.close, role: role.ceo }), ev("task.created", { task: newId("task") as TaskId, role: role.gm })]), s);
	assert.deepEqual(after(view(s, facts).handoffs, o.cursor), [], "events that move tasks without a handoff animate nothing");
	assert.match(region(pageOf(o), "office-building", 'class="ground"'), /id="desk-[^"]+"/, "the desks a baton travels between carry their ids");
});

// Batch 2 combine stage C: an event's time is to the second (append_event), so tasks changed in one second share it.
// The timeline still lists the latest change first, by the office's order of events, so the order the page shows does
// not change when the latest task changes again a second later (office.db's idle poll failed on that once).
test("Unit: tasks changed within one second are listed latest change first, by the office's order of events", () => {
	const [first, second] = [newId("task"), newId("task")].sort() as [TaskId, TaskId];
	const both: Facts = { ...facts, tasks: new Map([...facts.tasks, [first, fact(role.gm, "venture.first")], [second, fact(role.gm, "venture.second")]]) };
	const order = (rows: EventRow[]) => view(replay(parse(rows)), both).tasks.map((t) => t.id);
	const created = [ev("task.created", { task: first, role: role.gm, at: AT }), ev("task.created", { task: second, role: role.gm, at: AT })];
	assert.deepEqual(order(created), [second, first]);
	assert.deepEqual(order([...created, ev("task.claimed", { task: second, role: role.gm, at: AT + 1000 })]), [second, first]);
	assert.deepEqual(order([...created, ev("task.claimed", { task: first, role: role.gm, at: AT })]), [first, second]);
});

test("Unit: the map and the table show the same tasks", () => {
	const { o, html } = render(STREAM);
	const map = tasksIn(region(html, "office-building", 'id="desk-panel"'));
	const table = tasksIn(region(html, "office-timeline", "</table>"));
	assert.equal(map.size, 5);
	assert.ok(!map.has(T.shipped), "a done task leaves the map");
	assert.deepEqual(map, table);
	assert.deepEqual(map, new Set(o.tasks.map((t) => t.id)));
	// Each state looks different: its own class on the desk.
	const states = new Set([...region(html, "office-building", 'id="desk-panel"').matchAll(/class="desk s-(\w+)"/g)].map((m) => m[1]));
	assert.deepEqual(states, new Set(["working", "idle", "offline"]), "the GM's run is in flight, the worker's tasks wait unclaimed, and Quiet Hours missed its cycle");
});

test("Each avatar state comes from its event and looks different", () => {
	seq = 200;
	const t = { w: newId("task"), q: newId("task"), h: newId("task"), off: newId("task"), i: newId("task") };
	const f: Facts = { ...facts, tasks: new Map(Object.values(t).map((id) => [id, fact(role.gm, `type.${id.slice(-4)}`)])) };
	const roles = [role.gm, role.worker, role.controller, role.ceo, role.stranger];
	const rows = [
		...Object.values(t).flatMap((id, i) => [ev("task.created", { task: id, role: roles[i] ?? null, business: id === t.off ? B2 : id === t.h ? null : B1 })]),
		ev("task.claimed", { task: t.w, role: role.gm }),
		ev("agent_run.started", { task: t.w, role: role.gm }),
		ev("task.claimed", { task: t.q, role: role.worker }),
		ev("agent_run.started", { task: t.q, role: role.worker }),
		ev("task.waiting", { task: t.q, role: role.worker }),
		ev("cycle.missed", { business: B2, payload: { cycle: "venture.daily_review" } }),
	];
	const by = (o: ReturnType<typeof view>) => Object.fromEntries(o.tasks.map((x) => [x.id, x.state]));
	const s = replay(parse(rows));
	assert.deepEqual(by(view(s, f)), { [t.w]: "working", [t.q]: "waiting", [t.h]: "idle", [t.off]: "offline", [t.i]: "idle" });
	const hold = newId("hold");
	replay(parse([ev("hold.placed", { business: null, payload: { hold, scope: { scope: "business", business: B1, except: [] }, class: "treasury" } })]), s);
	assert.deepEqual(by(view(s, f)), { [t.w]: "held", [t.q]: "held", [t.h]: "idle", [t.off]: "offline", [t.i]: "held" }, "a hold on the business holds its desks only");
	replay(parse([ev("owner.stop", { business: null, payload: { hold: newId("hold"), scope: { scope: "entity", entity: E } } })]), s);
	assert.ok(Object.values(by(view(s, f))).every((x) => x === "held"), "an entity stop holds every desk");
	replay(parse([ev("cycle.started", { business: B2, payload: { cycle: "venture.daily_review" } }), ev("hold.released", { business: null, payload: { hold } })]), s);
	assert.equal(by(view(s, f))[t.w], "held", "the stop still holds after the hold is released");
	const html = pageOf(view(s, f));
	assert.match(html, /class="desk s-held"/);
});

test("A time from another day shows its date, each timeline cell names its column, and a desk names its tasks", () => {
	const o = view(replay(parse(STREAM)), facts);
	assert.match(region(pageOf(o), "office-timeline", "</table>"), /<td data-label="Since"><time datetime="2026-12-10T09:00:\d\d\.000Z">09:00:\d\d<\/time><\/td><td data-label="Room">/);
	const tomorrow = "2026-12-11T10:00:00.000Z" as Instant;
	assert.match(region(officePage(o, regions(o, null, tomorrow), null, tomorrow).html, "office-timeline", "</table>"), /<time datetime="2026-12-10T09:00:\d\d\.000Z">2026-12-10 09:00<\/time>/);
	// Every cell of every row names its column, in the header's order.
	const table = region(pageOf(o), "office-timeline", "</table>");
	const heads = [...table.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map((m) => m[1]);
	const rows = table.split("<tr data-task=").slice(1);
	assert.equal(rows.length, o.tasks.length);
	for (const row of rows) assert.deepEqual([...row.matchAll(/<td(?: data-label="([^"]+)")?>/g)].map((m) => m[1]), heads);
	assert.match(pageOf(o), /aria-label="Worker: Offline\. Task: quiet\.audit\."/);
});

test("A portfolio stop, its resume and a venture's next cycle each show on the desks", () => {
	seq = 800;
	const t = { w: newId("task") as TaskId, off: newId("task") as TaskId };
	const f: Facts = { ...facts, tasks: new Map([[t.w, fact(role.gm, "type.w")], [t.off, fact(role.worker, "type.off")]]) };
	const s = replay(
		parse([
			ev("task.created", { task: t.w, role: role.gm }),
			ev("task.claimed", { task: t.w, role: role.gm }),
			ev("agent_run.started", { task: t.w, role: role.gm }),
			ev("task.created", { task: t.off, role: role.worker, business: B2 }),
			ev("cycle.missed", { business: B2 }),
		]),
	);
	const by = () => Object.fromEntries(view(s, f).tasks.map((x) => [x.id, x.state]));
	assert.deepEqual(by(), { [t.w]: "working", [t.off]: "offline" });
	const stop = newId("hold");
	replay(parse([ev("owner.stop", { business: null, payload: { hold: stop, scope: { scope: "portfolio" } } })]), s);
	assert.deepEqual(by(), { [t.w]: "held", [t.off]: "held" }, "a portfolio stop holds every desk");
	replay(parse([ev("owner.resume", { business: null, payload: { hold: stop } })]), s);
	assert.deepEqual(by(), { [t.w]: "working", [t.off]: "offline" }, "the resume returns each desk to its own state");
	replay(parse([ev("cycle.started", { business: B2 })]), s);
	assert.deepEqual(by(), { [t.w]: "working", [t.off]: "idle" }, "the venture's next cycle brings its desks back online");
});

test("A desk shows its strongest task's state, and the timeline lists the latest change first", () => {
	seq = 900;
	const t = { old: newId("task") as TaskId, mid: newId("task") as TaskId, late: newId("task") as TaskId };
	const f: Facts = { ...facts, tasks: new Map(Object.entries(t).map(([k, id]) => [id, fact(role.worker, `type.${k}`)])) };
	const o = view(
		replay(
			parse([
				ev("task.created", { task: t.old, role: role.worker }),
				ev("task.claimed", { task: t.old, role: role.worker }),
				ev("agent_run.started", { task: t.old, role: role.worker }),
				ev("task.created", { task: t.mid, role: role.worker }),
				ev("task.created", { task: t.late, role: role.worker }),
			]),
		),
		f,
	);
	const desk = o.rooms.flatMap((r) => r.desks).find((d) => d.tasks.length === 3);
	assert.deepEqual(desk?.tasks.map((x) => x.state), ["idle", "idle", "working"]);
	assert.equal(desk?.state, "working", "one working task makes the desk working, whatever its place");
	const rows = [...region(pageOf(o), "office-timeline", "</table>").matchAll(/<tr data-task="([^"]+)"/g)].map((m) => m[1]);
	assert.deepEqual(rows, [t.late, t.mid, t.old], "the table's rows, latest change first");
});

// Each chain commits in seq order, but the two chains record no order between them within one second. Every
// interleaving of two chains' events that keeps each chain's own order.
const merges = (a: EventRow[], b: EventRow[]): EventRow[][] =>
	!a.length || !b.length ? [[...a, ...b]] : [...merges(a.slice(1), b).map((m) => [a[0] as EventRow, ...m]), ...merges(a, b.slice(1)).map((m) => [b[0] as EventRow, ...m])];
const interleavings = (rows: EventRow[]) => merges(rows.filter((r) => r.chain === "general"), rows.filter((r) => r.chain === "accounting"));
// The office after the events arrive one poll at a time, in the given order.
const polled = (rows: EventRow[]) => {
	const s = initial();
	for (const r of rows) replay(parse([r]), s);
	return view(s, facts);
};

test("A run that starts on one chain and finishes on the other in the same second leaves its task idle", () => {
	// office v1's probe: the run's start names a money-rail request, so it is on the accounting chain, and its finish
	// is on the general chain in the same second.
	seq = 500;
	const t = newId("task") as TaskId;
	const second = AT + 600_000;
	const rows = [
		ev("task.created", { task: t, role: role.gm, at: second - 2000 }),
		ev("task.claimed", { task: t, role: role.gm, at: second - 1000 }),
		ev("agent_run.started", { task: t, role: role.gm, chain: "accounting", at: second }),
		ev("agent_run.finished", { task: t, role: role.gm, at: second }),
	];
	for (const order of interleavings(rows)) {
		const types = order.map((r) => r.type).join(", ");
		assert.equal(view(replay(parse(order)), facts).tasks[0]?.state, "idle", `one batch: ${types}`);
		assert.equal(polled(order).tasks[0]?.state, "idle", `one poll each: ${types}`);
	}
});

test("The office is the same however the two chains interleave", () => {
	seq = 600;
	const S = AT + 7_200_000;
	const t = { run: newId("task") as TaskId, wait: newId("task") as TaskId, pass: newId("task") as TaskId, gone: newId("task") as TaskId };
	const hold = newId("hold");
	const rows = [
		ev("task.created", { task: t.run, role: role.gm, business: B2, at: S - 3000 }),
		ev("task.created", { task: t.wait, role: role.worker, at: S - 3000 }),
		ev("task.created", { task: t.pass, role: role.gm, at: S - 3000 }),
		ev("task.created", { task: t.gone, role: role.gm, at: S - 3000 }),
		ev("task.claimed", { task: t.run, role: role.gm, business: B2, at: S - 2000 }),
		ev("task.claimed", { task: t.pass, role: role.gm, at: S - 2000 }),
		ev("task.claimed", { task: t.gone, role: role.gm, at: S - 2000 }),
		ev("cycle.missed", { business: B2, at: S - 1000 }),
		ev("task.claimed", { task: t.wait, role: role.worker, at: S }),
		ev("agent_run.finished", { task: t.run, role: role.gm, business: B2, at: S }),
		ev("hold.released", { business: null, payload: { hold }, at: S }),
		ev("task.claimed", { task: t.gone, role: role.worker, at: S + 1000 }),
		ev("hold.placed", { business: null, chain: "accounting", payload: { hold, scope: { scope: "entity", entity: E } }, at: S - 1000 }),
		ev("task.done", { task: t.gone, role: role.gm, chain: "accounting", at: S - 1000 }),
		ev("agent_run.started", { task: t.run, role: role.gm, business: B2, chain: "accounting", at: S }),
		ev("task.waiting", { task: t.wait, role: role.worker, chain: "accounting", at: S }),
		ev("task.claimed", { task: t.pass, role: role.worker, chain: "accounting", at: S }),
		ev("cycle.started", { business: B2, chain: "accounting", at: S }),
	];
	const all = interleavings(rows);
	assert.equal(all.length, 18_564);
	const first = view(replay(parse(rows)), facts);
	const by = (o: ReturnType<typeof view>) => Object.fromEntries(o.tasks.map((x) => [x.id, x.state]));
	// The run finished, the hold was released, the venture's next cycle started, and the wait came after the claim:
	// within one second the office takes the general chain first.
	assert.deepEqual(by(first), { [t.run]: "idle", [t.wait]: "waiting", [t.pass]: "idle" });
	assert.deepEqual(
		first.handoffs.map((h) => [h.task, h.fromName, h.toName]),
		[[t.pass, "gm", "worker"]],
		"a claim after the task ended is not a handoff",
	);
	for (const order of all) {
		const types = order.map((r) => `${r.chain[0]}${r.seq}`).join(" ");
		assert.deepEqual(view(replay(parse(order)), facts), first, `one batch: ${types}`);
		assert.deepEqual(polled(order), first, `one poll each: ${types}`);
	}
});

test("Reading an event again changes nothing", () => {
	const once = replay(parse(STREAM));
	const twice = replay(parse(STREAM), replay(parse(STREAM)));
	assert.deepEqual(view(twice, facts), view(once, facts));
	// The last event of each chain read again, as a cursor that re-reads its own position would.
	const again = replay(parse([STREAM[2] as EventRow, STREAM.at(-1) as EventRow]), replay(parse(STREAM)));
	assert.deepEqual(view(again, facts), view(once, facts));
	// A run's finish read again does not cancel out the next run's start.
	seq = 950;
	const t = newId("task") as TaskId;
	const f: Facts = { ...facts, tasks: new Map([[t, fact(role.worker, "venture.rerun")]]) };
	const run = [ev("task.created", { task: t, role: role.worker }), ev("task.claimed", { task: t, role: role.worker }), ev("agent_run.started", { task: t, role: role.worker }), ev("agent_run.finished", { task: t, role: role.worker })];
	const s = replay(parse(run));
	replay(parse([run[3] as EventRow]), s);
	replay(parse([ev("agent_run.started", { task: t, role: role.worker })]), s);
	assert.equal(view(s, f).tasks.find((x) => x.id === t)?.state, "working");
});

test("A task that ended stays ended", () => {
	seq = 700;
	const t = newId("task") as TaskId;
	const rows = [ev("task.created", { task: t, role: role.gm }), ev("task.claimed", { task: t, role: role.gm }), ev("task.done", { task: t, role: role.gm })];
	const late = [ev("task.claimed", { task: t, role: role.worker }), ev("task.waiting", { task: t, role: role.worker }), ev("agent_run.started", { task: t, role: role.worker })];
	const s = replay(parse(rows));
	replay(parse(late), s);
	const o = view(s, facts);
	assert.ok(!o.tasks.some((x) => x.id === t), "an event after the task's end does not bring it back");
	assert.ok(!o.handoffs.some((h) => h.task === t), "nor makes a handoff");
	assert.deepEqual(view(replay(parse([...rows, ...late])), facts).tasks.map((x) => x.id).includes(t), false);
});

test("Another entity's events never appear", () => {
	const { o, html } = render(STREAM);
	assert.equal(parseEvent(STREAM[10] as EventRow, E), null);
	assert.ok(!o.tasks.some((t) => t.id === T.theirs));
	assert.doesNotMatch(html, new RegExp(`${T.theirs}|their\\.secret_task|stranger`, "i"));
	// A task event of this entity that names a business it does not own shows nowhere.
	seq = 300;
	const lost = newId("task") as TaskId;
	const o2 = view(replay(parse([ev("task.created", { task: lost, role: role.gm, business: B9 })])), facts);
	assert.ok(!o2.tasks.some((t) => t.id === lost));
});

test("A payload field outside the allow-list is never rendered, and every value is escaped", () => {
	const { o, html } = render(STREAM, `${B1}/${role.worker}`);
	const loud = o.tasks.find((t) => t.id === T.loud);
	assert.ok(loud, "the task itself shows");
	for (const secret of ["secret plan", "undercut", "sk-live-XYZ", "alert(1)", "reasoning", "credential"]) assert.ok(!html.includes(secret), `the page shows ${secret}`);
	assert.ok(!html.includes("<b>bold</b>"), "a task type is escaped");
	assert.ok(html.includes("&lt;b&gt;bold&lt;/b&gt; &amp; &#39;quoted&#39;"));
	const e = parseEvent(STREAM[11] as EventRow, E) as OfficeEvent;
	assert.deepEqual(Object.keys(e).sort(), ["at", "business", "chain", "id", "role", "seq", "task", "type"], "parseEvent keeps no payload field of task.created");
});

test("The desk panel shows what 12 lists, and says what no event carries", () => {
	seq = 400;
	const t = T.reply;
	const req = newId("action_request");
	const rows = [...STREAM, { ...ev("action.requested", { role: role.worker, payload: { action_request: req, kind: "purchase", digest: "x" } }), request_task: t }, { ...ev("approval.requested", { payload: { action_request: req, hop: 1, approvers: ["owner"], reason: "routed" } }), request_task: t }];
	const html = render(rows, `${B1}/${role.worker}`).html;
	const p = region(html, "desk-panel", "</aside>");
	assert.match(p, /Worker, Ledgerline Templates/);
	assert.match(p, /<dt>Requested decision<\/dt><dd>purchase, waiting on owner<\/dd>/);
	assert.match(p, new RegExp(`href="/approvals#${req}"`));
	for (const dt of ["Current spend", "Remaining authority", "Last heartbeat"]) assert.match(p, new RegExp(`<dt>${dt}</dt><dd><span class="na">Not available</span>`));
	assert.match(p, /<dt>Next deadline<\/dt><dd>2026-12-11 09:00 UTC, in 23 h<\/dd>/);
	assert.match(p, /href="\/batch"/);
	assert.equal(initial().handoffs.size, 0);
});

// The feed renders each desk once per minute, however many pages poll, and keeps no render past its minute: a full
// render at 2,000 open tasks holds about 7.8 MB, so renders of past minutes would pile up (README, open items).
test("The feed reuses a render within its minute and keeps none from an earlier minute", () => {
	const feed = officeFeed({} as pg.Pool, E);
	const at = (m: number) => `2026-12-10T10:0${m}:30.000Z` as Instant;
	const first = feed.office(null, at(0)).rendered;
	assert.equal(feed.office(null, "2026-12-10T10:00:59.000Z" as Instant).rendered, first);
	assert.notEqual(feed.office(null, at(1)).rendered, first);
	assert.notEqual(feed.office(null, at(0)).rendered, first);
});
