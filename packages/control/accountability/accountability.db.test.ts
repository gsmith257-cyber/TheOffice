// Build plan PR-12f against Postgres: detection in every watchdog pass, follow-ups up the chain to the owner's batch,
// typed actions and their effects (G-61, G-62), the manager review (G-63), and a detection pass at 10,000 open tasks.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/accountability/accountability.db.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadavg } from "node:os";
import pg from "pg";
import { reads } from "../../console/read.ts";
import { type LegalEntityId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { dayOf, zoned } from "../loop/cycles.ts";
import { loop } from "../loop/store.ts";
import { limitsOf } from "../loop/watchdog.ts";
import { loadTaskTypes } from "../tasks/load.ts";
import { taskControl } from "../tasks/tasks.ts";
import { toolServer } from "../tools/server.ts";
import { close, type Scratch, scratch, world as treasuryWorld } from "../treasury/fixture.ts";
import { boardOf, boardPage } from "../../console/board/board.ts";
import { accountability, monthOf } from "./accountability.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const TZ = "America/Denver";
const H = 3_600_000;
const at = (t: number) => new Date(t).toISOString() as Instant;
const registry = loadTaskTypes();

let s: Scratch;
let consolePool: pg.Pool;
before(async () => {
	s = await scratch("accountability");
	const u = new URL(s.url);
	u.username = "office_console";
	consolePool = new pg.Pool({ connectionString: u.toString(), max: 2 });
});
after(async () => {
	await close(consolePool);
	await s.drop();
});

// An entity with one business, its GM and a worker role, the CEO and the owner, and a watchdog loop whose passes end
// with the accountability pass, as production wires it. The fixture business's own task is cancelled, so only what a
// test adds is open.
async function world() {
	const w = await treasuryWorld(s);
	const biz = await w.business();
	await s.admin.query("update task set state = 'cancelled' where business = $1", [biz]);
	const tty = (await s.admin.query("select task_type from task where business = $1", [biz])).rows[0].task_type as string;
	const role = { owner: newId("role"), ceo: newId("role"), gm: newId("role"), worker: newId("role") } as Record<"owner" | "ceo" | "gm" | "worker", RoleId>;
	await s.admin.query("insert into role values ($1, null, 'owner'), ($2, null, 'ceo'), ($3, $5, 'gm'), ($4, $5, 'worker')", [role.owner, role.ceo, role.gm, role.worker, biz]);
	const tc = taskControl({
		pool: s.control,
		registry,
		policy: operating.loop.ladder,
		briefingCap: operating.loop.briefing_max_tokens,
		review: async () => ({ reviewer: role.ceo, accepted: true, reason: null }),
		tz: TZ,
		caps: { tasks_per_role_per_day: Number.MAX_SAFE_INTEGER, open_tasks_per_role: Number.MAX_SAFE_INTEGER },
	});
	await tc.sync();
	const cfg = {
		pool: s.control,
		entity: w.entity,
		roles: { ceo: role.ceo, owner: role.owner, leads: {} },
		tz: TZ,
		policy: operating.accountability,
		open_tasks_per_role: operating.loop.wip.open_tasks_per_role,
		tasks: tc,
	};
	const acc = accountability(cfg);
	const l = loop({
		pool: s.control,
		entity: w.entity,
		tz: TZ,
		live: {},
		limits: limitsOf(operating, { bank_feed_max_age_hours: 48 }),
		treasuryHold: async () => null,
		beat: async () => {},
		accountability: acc.pass,
	});
	const append = (type: string, business: string | null, payload: object, by: RoleId | null, task: string | null) =>
		s.control.query("select append_event($1, $2, $3, $4, $5, $6, $7, $8)", [newId("event"), type, w.entity, business, w.policyId, payload, by, task]);
	// A task of the business with its task.created event, whose time is the database clock.
	const task = async (o: { owner: RoleId; priority: string; deadline: number; business?: string }) => {
		const id = newId("task");
		const business = o.business ?? biz;
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline, priority) values ($1, $2, $3, $4, $5, $6)", [id, business, tty, o.owner, at(o.deadline), o.priority]);
		await append("task.created", business, { task: id }, o.owner, id);
		return id;
	};
	// A claim with its lease, as the job queue records it.
	const claim = async (id: string, by: RoleId, lease: number) => {
		await s.admin.query("update task set state = 'claimed' where id = $1", [id]);
		await append("task.claimed", biz, { task: id, lease_minutes: lease }, by, id);
	};
	// A route with an allowance for the business, and hires on it that the GM decided itself.
	const route = `acct-${biz.slice(-10).toLowerCase()}`;
	let routed = false;
	const hire = async (worker: RoleId | null) => {
		if (!routed) {
			await s.admin.query("insert into plan_account (id, tool, route_order) select $1, 'codex', coalesce(max(route_order), 0) + 1 from plan_account", [route]);
			await s.admin.query("insert into staffing_allowance (entity, route, holder, business, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, 5000, $4, now())", [w.entity, route, biz, role.ceo]);
			routed = true;
		}
		const request = newId("staffing_request");
		await s.admin.query(
			`insert into staffing_request (id, business, requester, entity, act, skill, task_types, tier, allowance_bps, route, decider, filed_at)
			values ($1, $2, $3, $4, 'hire', 'support', array['support.note'], 'fast', 100, $5, 'self', now())`,
			[request, biz, role.gm, w.entity, route],
		);
		if (worker)
			await s.admin.query(
				`insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at)
				values ($1, $2, $3, 'support', array['support.note'], 'fast', $4, 100, 'active', $5, $6, now())`,
				[worker, w.entity, biz, route, role.gm, request],
			);
		return request;
	};
	return { ...w, biz, tty, role, tc, cfg, acc, l, append, task, claim, hire };
}
type World = Awaited<ReturnType<typeof world>>;

const open = async (w: { entity: LegalEntityId }) =>
	(await s.admin.query("select id, kind, item, acting_role, level, acted_until from followup where entity = $1 and closed_at is null order by opened_at, kind, item", [w.entity])).rows;
const events = async (w: { entity: LegalEntityId }, type: string) => (await s.admin.query("select payload from event where entity = $1 and type = $2 order by seq", [w.entity, type])).rows.map((r) => r.payload);
const act = (w: World, followup: string, by: RoleId, action: unknown, t: number) => w.acc.act({ followup, by, action, at: at(t) });
// A fixture row written by the superuser with the triggers off, for a record no control path here makes cheaply.
const raw = async (sql: string, params: unknown[]) => {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session_replication_role = replica");
		await c.query(sql, params);
		await c.query("commit");
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
};

test("Result: a fixture GM ignores a stalled task; the follow-up reaches the CEO with no director active, then the owner's batch", async () => {
	const w = await world();
	// A director whose pool holds no venture: no director supervises this GM, so the chain goes to the CEO.
	await s.admin.query("insert into role values ($1, null, 'director')", [newId("role")]);
	const t0 = Date.now();
	const task = await w.task({ owner: w.role.worker, priority: "P1", deadline: t0 + 30 * 24 * H });
	await w.claim(task, w.role.worker, 60);
	await w.l.watch(at(t0 + H));
	assert.deepEqual(await open(w), [], "one lease without progress is no stall");
	// Two and a half leases: past two, and short of three by more than the second the database rounds an event's time to.
	await w.l.watch(at(t0 + 2.5 * H));
	const [f] = await open(w);
	assert.deepEqual([f.kind, f.item, f.acting_role, f.level], ["stalled", task, w.role.gm, 0], "two leases without progress: the GM's follow-up");
	// The GM records nothing. Its 24 hours pass and the follow-up moves to the CEO, then the CEO's 24 hours to the owner.
	await w.l.watch(at(t0 + 26 * H));
	assert.equal((await open(w))[0].level, 0, "not yet due");
	await w.l.watch(at(t0 + 28 * H));
	assert.deepEqual((await open(w)).map((x) => [x.id, x.acting_role, x.level]), [[f.id, w.role.ceo, 1]]);
	await w.l.watch(at(t0 + 53 * H));
	assert.deepEqual((await open(w)).map((x) => [x.id, x.acting_role, x.level]), [[f.id, w.role.owner, 2]]);
	const batch = await reads(consolePool, w.entity).batch(at(t0 + 53 * H));
	assert.equal(batch.length, 1);
	assert.match(batch[0]!.act, new RegExp(`act on follow-up ${f.id}: stalled on ${task}`));
	// At the owner it stops: no further climb, no second exception.
	await w.l.watch(at(t0 + 80 * H));
	assert.deepEqual((await open(w)).map((x) => [x.acting_role, x.level]), [[w.role.owner, 2]]);
	assert.equal((await reads(consolePool, w.entity).batch(at(t0 + 80 * H))).length, 1);
	assert.deepEqual(
		(await events(w, "followup.escalated")).map((e) => [e.from, e.to, e.lapsed]),
		[
			[w.role.gm, w.role.ceo, true],
			[w.role.ceo, w.role.owner, true],
		],
	);
});

test("Unit: a comment does not close a follow-up, records nothing, and the follow-up still escalates", async () => {
	const w = await world();
	const t0 = Date.now();
	const task = await w.task({ owner: w.role.gm, priority: "P1", deadline: t0 + 30 * 24 * H });
	await w.l.watch(at(t0 + 5 * H));
	const [f] = await open(w);
	assert.deepEqual([f.kind, f.item, f.acting_role], ["unassigned", task, w.role.gm]);
	for (const comment of [{ action: "comment", text: "on it" }, { text: "on it" }, "on it"]) {
		const r = await act(w, f.id, w.role.gm, comment, t0 + 6 * H);
		assert.equal(r.ok ? "" : r.reason, "not_an_action");
	}
	assert.equal((await s.admin.query("select count(*)::int as n from followup_action where followup = $1", [f.id])).rows[0].n, 0);
	assert.deepEqual(await events(w, "followup.acted"), []);
	// The work is claimed after all, but only a typed action closes a follow-up: with a comment alone it stays open.
	await w.claim(task, w.role.worker, 6000);
	await w.l.watch(at(t0 + 10 * H));
	assert.deepEqual((await open(w)).map((x) => [x.id, x.level]), [[f.id, 0]], "still open");
	await w.l.watch(at(t0 + 30 * H));
	assert.deepEqual((await open(w)).map((x) => [x.id, x.acting_role]), [[f.id, w.role.ceo]]);
	assert.equal((await events(w, "followup.escalated"))[0].lapsed, true);
	// The CEO records the action that answers it, and the next pass, finding the work claimed, closes it.
	assert.ok((await act(w, f.id, w.role.ceo, { action: "unblock", input: task, note: "the worker claimed it" }, t0 + 31 * H)).ok);
	await w.l.watch(at(t0 + 32 * H));
	assert.deepEqual(await open(w), []);
});

test("Unit: a hire keeps a follow-up open after its work clears, until a worker that hire brought claims work", async () => {
	const w = await world();
	const t0 = Date.now();
	// Five unclaimed tasks past their day: each task's follow-up, and the business's capacity follow-up.
	const tasks = [];
	for (let i = 0; i < 5; i++) tasks.push(await w.task({ owner: w.role.gm, priority: "P2", deadline: t0 + 30 * 24 * H }));
	await w.l.watch(at(t0 + 25 * H));
	const capacity = (await open(w)).find((x) => x.kind === "capacity");
	assert.deepEqual([capacity?.item, capacity?.acting_role], [w.biz, w.role.gm]);
	const request = await w.hire(null);
	const other = await w.hire(null);
	await s.admin.query("update staffing_request set business = null, department = 'research' where id = $1", [other]);
	assert.equal(((await act(w, capacity.id, w.role.gm, { action: "hire", request: other }, t0 + 25.5 * H)) as { reason: string }).reason, "wrong_request");
	const r = await act(w, capacity.id, w.role.gm, { action: "hire", request }, t0 + 25.5 * H);
	assert.ok(r.ok, JSON.stringify(r));
	// Two tasks are cancelled: four unclaimed tasks are no capacity finding, but the hire's worker has claimed nothing.
	await s.admin.query("update task set state = 'cancelled' where id = any($1)", [tasks.slice(0, 2)]);
	await w.l.watch(at(t0 + 26 * H));
	assert.ok((await open(w)).some((x) => x.id === capacity.id), "the hire holds it open");
	// The worker is hired, but has claimed nothing yet. A claim by another role is no claim by the hire's worker.
	const hired = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'worker')", [hired, w.biz]);
	await s.admin.query(
		`insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at)
		select $1, entity, business, skill, task_types, tier, route, allowance_bps, 'active', $2, id, now() from staffing_request where id = $3`,
		[hired, w.role.gm, request],
	);
	await w.claim(tasks[2]!, w.role.gm, 60);
	await w.l.watch(at(t0 + 27 * H));
	assert.ok((await open(w)).some((x) => x.id === capacity.id), "no claim by the hired worker yet");
	await w.claim(tasks[3]!, hired, 60);
	await w.l.watch(at(t0 + 28 * H));
	assert.ok(!(await open(w)).some((x) => x.id === capacity.id), "the hired worker claimed work: the next pass closes it");
	assert.deepEqual((await events(w, "followup.closed")).filter((e) => e.followup === capacity.id).map((e) => e.reason), ["cleared"]);
	// Held, it never escalated: the hire's own day passed while it waited, which is no lapse.
	assert.deepEqual((await events(w, "followup.escalated")).filter((e) => e.followup === capacity.id), []);
});

test("Unit: assign and extend move the task through the database, and control cannot move a task's owner or deadline itself", async () => {
	const w = await world();
	await w.hire(w.role.worker);
	const t0 = Date.now();
	const loose = await w.task({ owner: w.role.gm, priority: "P1", deadline: t0 + 48 * H });
	await w.l.watch(at(t0 + 5 * H));
	const [f] = await open(w);
	await assert.rejects(s.control.query("update task set owner_role = $2 where id = $1", [loose, w.role.worker]), /permission denied/);
	await assert.rejects(s.control.query("update task set deadline = deadline + interval '1 day' where id = $1", [loose]), /permission denied/);
	const stranger = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'worker')", [stranger, w.biz]);
	assert.equal(((await act(w, f.id, w.role.gm, { action: "assign", worker: stranger }, t0 + 5.5 * H)) as { reason: string }).reason, "not_a_worker");
	assert.equal(((await act(w, f.id, w.role.worker, { action: "assign", worker: w.role.worker }, t0 + 5.5 * H)) as { reason: string }).reason, "not_accountable");
	const r = await act(w, f.id, w.role.gm, { action: "assign", worker: w.role.worker }, t0 + 5.5 * H);
	assert.ok(r.ok, JSON.stringify(r));
	assert.equal((await s.admin.query("select owner_role from task where id = $1", [loose])).rows[0].owner_role, w.role.worker);
	// A direct write of an action does what the action does, and no more: a closed follow-up takes none.
	await assert.rejects(s.control.query("insert into followup_action (followup, n, action, by_role, level, body, until, at) values ($1, 9, 'assign', $2, 0, $3, null, now())", [f.id, w.role.gm, { action: "assign", worker: stranger }]), /no active worker/);

	// A claimed task two hours long passes its deadline: the GM extends it once, by no more than its length. A task's
	// deadline is kept to the second.
	const t1 = Math.ceil(Date.now() / 1000) * 1000;
	const late = await w.task({ owner: w.role.worker, priority: "P1", deadline: t1 + 2 * H });
	await w.claim(late, w.role.worker, 600);
	await w.l.watch(at(t1 + 3 * H));
	const g = (await open(w)).find((x) => x.item === late);
	assert.equal(g?.kind, "stalled");
	assert.equal(((await act(w, g.id, w.role.gm, { action: "extend", deadline: at(t1 + 6 * H) }, t1 + 3 * H)) as { reason: string }).reason, "too_long");
	assert.equal(((await act(w, g.id, w.role.gm, { action: "extend", deadline: at(t1 + H) }, t1 + 3 * H)) as { reason: string }).reason, "not_later");
	assert.ok((await act(w, g.id, w.role.gm, { action: "extend", deadline: at(t1 + 3.5 * H) }, t1 + 3 * H)).ok);
	assert.equal(Date.parse((await s.admin.query("select deadline from task where id = $1", [late])).rows[0].deadline), t1 + 3.5 * H);
	await w.l.watch(at(t1 + 3.2 * H));
	assert.ok(!(await open(w)).some((x) => x.item === late), "the work is back inside its deadline: the next pass closes the follow-up");
	// The new deadline passes too: the GM's second extension is refused, and the CEO's is the role above's to give.
	await w.l.watch(at(t1 + 3.6 * H));
	const h = (await open(w)).find((x) => x.item === late);
	assert.ok(h && h.id !== g.id);
	assert.equal(((await act(w, h.id, w.role.gm, { action: "extend", deadline: at(t1 + 4 * H) }, t1 + 3.6 * H)) as { reason: string }).reason, "second_extension");
	assert.ok((await act(w, h.id, w.role.ceo, { action: "extend", deadline: at(t1 + 4 * H) }, t1 + 3.6 * H)).ok);
	assert.deepEqual(
		(await events(w, "followup.acted")).map((e) => [e.action, e.by]),
		[
			["assign", w.role.gm],
			["extend", w.role.gm],
			["extend", w.role.ceo],
		],
	);
});

test("decide: a role's decide tool on a fup_ id records the typed action as act does, and refuses a comment as not_an_action", async () => {
	const w = await world();
	const t1 = Math.ceil(Date.now() / 1000) * 1000;
	const late = await w.task({ owner: w.role.worker, priority: "P1", deadline: t1 + 2 * H });
	await w.claim(late, w.role.worker, 600);
	await w.l.watch(at(t1 + 3 * H));
	const g = (await open(w)).find((x) => x.item === late)!;
	const key = "7".repeat(64);
	const run = newId("agent_run");
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{decide}')", [run, late, w.role.gm, w.entity, createHash("sha256").update(key).digest("hex")]);
	// The call and its act wait at most 5 s for a lock, so an act that left the call's transaction for its own, and waited
	// on the locks that transaction holds, fails here instead of hanging the suite.
	const u = new URL(s.url);
	u.username = "office_control";
	const timed = new pg.Pool({ connectionString: u.toString(), max: 2, options: "-c lock_timeout=5000" });
	const decide = (decision: unknown) => toolServer({ pool: timed, authority: null, now: () => at(t1 + 3 * H), accountability: accountability({ ...w.cfg, pool: timed }) }).call({ run, key, tool: "decide", input: { request: g.id, decision } });
	assert.deepEqual(await decide({ action: "comment", text: "on it" }), { ok: false, refused: "not_an_action", message: `control refused the action: a follow-up takes one of assign, hire, unblock, replan, extend, recovery_plan, accept, escalate; a comment closes nothing` });
	assert.equal((await s.admin.query("select count(*)::int as n from followup_action where followup = $1", [g.id])).rows[0].n, 0);
	assert.deepEqual(await decide({ action: "extend", deadline: at(t1 + 3.5 * H) }), { ok: true, result: { followup: g.id, n: 1, until: at(t1 + 3.5 * H) } });
	assert.equal(Date.parse((await s.admin.query("select deadline from task where id = $1", [late])).rows[0].deadline), t1 + 3.5 * H);
	assert.deepEqual((await events(w, "followup.acted")).map((e) => [e.followup, e.action, e.by]), [[g.id, "extend", w.role.gm]]);
	// A second extension through decide is refused as act refuses it, and the next pass closes the answered follow-up.
	assert.equal(((await decide({ action: "extend", deadline: at(t1 + 4 * H) })) as { refused: string }).refused, "second_extension");
	await close(timed);
	await w.l.watch(at(t1 + 3.2 * H));
	assert.ok(!(await open(w)).some((x) => x.id === g.id));
});

test("G-62: only the holder escalates; the role above's escalate is refused, and the follow-up and the GM's turn stay as they were", async () => {
	const w = await world();
	const t0 = Date.now();
	await w.task({ owner: w.role.gm, priority: "P1", deadline: t0 + 30 * 24 * H });
	await w.l.watch(at(t0 + 5 * H));
	const [f] = await open(w);
	assert.equal(((await act(w, f.id, w.role.ceo, { action: "escalate", reason: "the CEO cannot fix it either" }, t0 + 6 * H)) as { reason: string }).reason, "not_accountable");
	assert.deepEqual((await open(w)).map((x) => [x.id, x.acting_role, x.level]), [[f.id, w.role.gm, 0]]);
	assert.deepEqual((await s.admin.query("select level, outcome from followup_turn where followup = $1", [f.id])).rows, [{ level: 0, outcome: null }]);
	assert.deepEqual(await events(w, "followup.escalated"), []);
});

test("Unit: the database keeps one open follow-up per item, a closed one closed, and moves one up one level at a time", async () => {
	const w = await world();
	const t0 = Date.now();
	await w.task({ owner: w.role.gm, priority: "P1", deadline: t0 + 30 * 24 * H });
	await w.l.watch(at(t0 + 5 * H));
	const [f] = await open(w);
	await assert.rejects(
		s.control.query(
			`insert into followup (id, task, acting_role, entity, business, kind, source, item, priority, level, opened_at, held_since, due_at)
			select $1, task, acting_role, entity, business, kind, source, item, priority, 0, opened_at, held_since, due_at from followup where id = $2`,
			[newId("follow_up"), f.id],
		),
		(e: { code?: string }) => e.code === "23505",
	);
	const moves = (e: { constraint?: string }) => e.constraint === "followup_moves";
	await assert.rejects(s.control.query("update followup set level = level + 2, acting_role = $2 where id = $1", [f.id, w.role.owner]), moves);
	await assert.rejects(s.control.query("update followup set level = level + 2 where id = $1", [f.id]), moves);
	await assert.rejects(s.control.query("update followup set acting_role = $2 where id = $1", [f.id, w.role.ceo]), moves);
	await assert.rejects(s.control.query("update followup set item = 'x' where id = $1", [f.id]), /permission denied/);
	assert.ok((await act(w, f.id, w.role.gm, { action: "unblock", input: f.item, note: "the input is attached" }, t0 + 5.5 * H)).ok);
	await s.control.query("update followup set closed_at = now() where id = $1", [f.id]);
	await assert.rejects(s.control.query("update followup set closed_at = null where id = $1", [f.id]), (e: { code?: string }) => e.code === "55000");
	assert.equal(((await act(w, f.id, w.role.gm, { action: "escalate", reason: "not mine" }, t0 + 6 * H)) as { reason: string }).reason, "closed");
});

test("Unit: the database opens a follow-up only open and unanswered at level 0 or 1, and closes or holds it off only through an answering action", async () => {
	const w = await world();
	const t0 = Date.now();
	const insert = async (o: { level?: number; role?: RoleId; closed?: boolean; acted?: boolean }) => {
		const task = await w.task({ owner: w.role.gm, priority: "P1", deadline: t0 + 30 * 24 * H });
		const id = newId("follow_up");
		await s.control.query(
			`insert into followup (id, task, acting_role, entity, business, kind, source, item, priority, level, opened_at, held_since, due_at, acted_until, closed_at)
			values ($1, $2, $3, $4, $5, 'unassigned', 'task', $2, 'P1', $6, now(), now(), now() + interval '1 day', case when $8 then now() + interval '400 days' end, case when $7 then now() end)`,
			[id, task, o.role ?? w.role.gm, w.entity, w.biz, o.level ?? 0, o.closed ?? false, o.acted ?? false],
		);
		return { id, task };
	};
	const starts = (e: { constraint?: string }) => e.constraint === "followup_starts";
	await assert.rejects(insert({ closed: true }), starts);
	await assert.rejects(insert({ level: 2, role: w.role.owner }), starts);
	await assert.rejects(insert({ acted: true }), starts);
	await insert({ level: 1, role: w.role.ceo });
	const f = await insert({});
	const turns = async () => (await s.admin.query("select level, role, outcome from followup_turn where followup = $1 order by level", [f.id])).rows.map((t) => [t.level, t.role, t.outcome]);
	const moves = (e: { constraint?: string }) => e.constraint === "followup_moves";
	const close = () => s.control.query("update followup set closed_at = now() where id = $1", [f.id]);
	await assert.rejects(close(), moves, "no action answers it");
	await assert.rejects(s.control.query("update followup set acted_until = now() + interval '400 days' where id = $1", [f.id]), moves, "no action holds it off");
	await s.control.query("insert into followup_action (followup, n, action, by_role, level, body, until, at) values ($1, 1, 'recovery_plan', $2, 0, '{}', null, now())", [f.id, w.role.gm]);
	await assert.rejects(close(), moves, "a recovery plan alone answers nothing");
	assert.ok((await act(w, f.id, w.role.gm, { action: "unblock", input: f.task, note: "the input is attached" }, t0)).ok);
	await assert.rejects(s.control.query("update followup set acted_until = acted_until + interval '1 day' where id = $1", [f.id]), moves, "no later than its action's own deadline");
	await assert.rejects(s.control.query("update followup set level = 1, acting_role = $2, held_since = now() + interval '1 hour', closed_at = now() + interval '1 hour' where id = $1", [f.id, w.role.ceo]), moves, "a climb and a close at once");
	assert.deepEqual(await turns(), [[0, w.role.gm, null]]);
	await close();
	assert.deepEqual(await turns(), [[0, w.role.gm, "closed"]]);
});

test("Unit: the database's assign gives a company task only to an active worker of the follow-up's entity and the task's department", async () => {
	const [w, w2] = [await world(), await world()];
	const t0 = Date.now();
	const lead = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, 'research_lead')", [lead]);
	const task = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline, priority) values ($1, null, $2, $3, $4, 'P1')", [task, w.tty, lead, at(t0 + 30 * 24 * H)]);
	const fup = newId("follow_up");
	await s.control.query(
		`insert into followup (id, task, acting_role, entity, business, kind, source, item, priority, level, opened_at, held_since, due_at) values ($1, $2, $3, $4, null, 'unassigned', 'task', $2, 'P1', 0, now(), now(), now() + interval '1 day')`,
		[fup, task, lead, w.entity],
	);
	// Department workers with no hire behind them.
	const route = `dept-${lead.slice(-10).toLowerCase()}`;
	await s.admin.query("insert into plan_account (id, tool, route_order) select $1, 'codex', coalesce(max(route_order), 0) + 1 from plan_account", [route]);
	const worker = async (entity: LegalEntityId, department: string) => {
		const role = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, null, 'worker')", [role]);
		await raw(
			`insert into worker (role, entity, business, department, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at)
			values ($1, $2, null, $3, 'support', array['support.note'], 'fast', $4, 100, 'active', $5, 'stfreq_fixture', now())`,
			[role, entity, department, route, lead],
		);
		return role;
	};
	const assign = (n: number, to: RoleId) =>
		s.control.query("insert into followup_action (followup, n, action, by_role, level, body, until, at) values ($1, $2, 'assign', $3, 0, $4, now() + interval '1 day', now())", [fup, n, lead, { action: "assign", worker: to }]);
	const applies = (e: { constraint?: string }) => e.constraint === "followup_action_applies";
	await assert.rejects(assign(1, await worker(w2.entity, "research")), applies, "another entity's worker");
	await assert.rejects(assign(1, await worker(w.entity, "finance")), applies, "another department's worker");
	const researcher = await worker(w.entity, "research");
	await assign(1, researcher);
	assert.equal((await s.admin.query("select owner_role from task where id = $1", [task])).rows[0].owner_role, researcher);
});

// The 15th of next month at noon, where the control plane is: a month every lapse of a test falls in.
const midNextMonth = () => {
	const [y, m] = dayOf(Date.now(), TZ).split("-").map(Number) as [number, number];
	return zoned(m === 12 ? `${y + 1}-01-15` : `${y}-${String(m + 1).padStart(2, "0")}-15`, "12:00", TZ);
};

test("G-63: a GM's fourth lapse in the month opens one review task for the CEO, its third none, and the CEO's goes to the owner's batch", async () => {
	const w = await world();
	const T = midNextMonth();
	const reviewsOf = async () =>
		(await s.admin.query("select t.owner_role, t.input, t.business from task t join task_type y on y.id = t.task_type where y.name = 'ceo.review_manager' and t.input ->> 'manager' = $1", [w.role.gm])).rows;
	const ceoReviews = async (t: number) => (await reads(consolePool, w.entity).batch(at(t))).filter((b) => b.act.startsWith("review the CEO")).map((b) => b.act);
	// Three P0 tasks lapse within the hour; the fourth, a P1, a day later, in another pass.
	for (let i = 0; i < 3; i++) await w.task({ owner: w.role.gm, priority: "P0", deadline: T + 30 * 24 * H });
	await w.task({ owner: w.role.gm, priority: "P1", deadline: T + 30 * 24 * H });
	await w.l.watch(at(T));
	assert.equal((await open(w)).filter((x) => x.kind === "unassigned").length, 4);
	await w.l.watch(at(T + 2 * H));
	assert.deepEqual(await reviewsOf(), [], "three lapses open no review");
	// The CEO lets the three lapse too.
	await w.l.watch(at(T + 4 * H));
	assert.deepEqual(await ceoReviews(T + 4 * H), []);
	await w.l.watch(at(T + 25 * H));
	assert.deepEqual(await reviewsOf(), [{ owner_role: w.role.ceo, business: null, input: { manager: w.role.gm, month: dayOf(T, TZ).slice(0, 7), lapses: 4 } }]);
	const gm = (await boardOf(consolePool, w.entity, w.biz, at(T + 25 * H), operating.accountability, TZ))!.managers.find((m) => m.role === w.role.gm)!;
	assert.deepEqual([gm.received, gm.lapsed, gm.actedInTime], [4, 4, 0]);
	// The CEO's fourth: the owner reviews the CEO, in the batch, beside the four follow-ups that reached it.
	await w.l.watch(at(T + 50 * H));
	assert.deepEqual(await ceoReviews(T + 50 * H), [`review the CEO: 4 follow-ups passed their due time in ${dayOf(T, TZ).slice(0, 7)}`]);
	assert.equal((await reads(consolePool, w.entity).batch(at(T + 50 * H))).filter((b) => b.act.startsWith("act on follow-up")).length, 4);
	// Later passes in the month open no second review.
	await w.l.watch(at(T + 52 * H));
	assert.equal((await reviewsOf()).length, 1);
	assert.equal((await ceoReviews(T + 52 * H)).length, 1);
});

test("G-63: a GM under a director is reviewed by that director", async () => {
	const w = await world();
	const director = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, null, 'director')", [director]);
	const route = `pool-${director.slice(-10).toLowerCase()}`;
	await s.admin.query("insert into plan_account (id, tool, route_order) select $1, 'codex', coalesce(max(route_order), 0) + 1 from plan_account", [route]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, director, amount_bps, set_by, set_at) values ($1, $2, 'director', $3, 0, $4, now())", [w.entity, route, director, w.role.ceo]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, business, pool, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, $4, 0, $5, now())", [w.entity, route, w.biz, director, w.role.ceo]);
	const T = midNextMonth();
	for (let i = 0; i < 4; i++) await w.task({ owner: w.role.gm, priority: "P0", deadline: T + 30 * 24 * H });
	await w.l.watch(at(T));
	await w.l.watch(at(T + 2 * H));
	assert.deepEqual(
		(await open(w)).map((x) => x.acting_role),
		Array(4).fill(director),
	);
	const reviews = (await s.admin.query("select t.owner_role, y.name from task t join task_type y on y.id = t.task_type where y.name like '%.review_manager' and t.input ->> 'manager' = $1", [w.role.gm])).rows;
	assert.deepEqual(reviews, [{ owner_role: director, name: "director.review_manager" }]);
});

test("Board: the venture board shows each open follow-up with the role that must act, its level and when it climbs, and each manager's month as its turns record it", async () => {
	const w = await world();
	const T = midNextMonth();
	const [acted, ignored, handed] = [await w.task({ owner: w.role.gm, priority: "P1", deadline: T + 30 * 24 * H }), await w.task({ owner: w.role.gm, priority: "P1", deadline: T + 30 * 24 * H }), await w.task({ owner: w.role.gm, priority: "P1", deadline: T + 30 * 24 * H })];
	await w.l.watch(at(T + 5 * H));
	const id = Object.fromEntries((await open(w)).map((x) => [x.item, x.id as string]));
	// The GM answers one in time, hands one up, and lets one lapse.
	assert.ok((await act(w, id[acted]!, w.role.gm, { action: "unblock", input: acted, note: "the input is attached" }, T + 6 * H)).ok);
	assert.ok((await act(w, id[handed]!, w.role.gm, { action: "escalate", reason: "needs a second worker" }, T + 6 * H)).ok);
	await w.l.watch(at(T + 30 * H));
	const turns = async (item: string) => (await s.admin.query("select level, role, outcome from followup_turn where followup = $1 order by level", [id[item]])).rows.map((t) => [t.level, t.role, t.outcome]);
	assert.deepEqual(await turns(acted), [[0, w.role.gm, null]]);
	assert.deepEqual(await turns(ignored), [[0, w.role.gm, "lapsed"], [1, w.role.ceo, null]]);
	assert.deepEqual(await turns(handed), [[0, w.role.gm, "handed_up"], [1, w.role.ceo, null]]);
	const board = (await boardOf(consolePool, w.entity, w.biz, at(T + 31 * H), operating.accountability, TZ))!;
	// Soonest to climb first; the two that climb at the same instant in either order.
	const rows = board.followups.map((f) => [f.climbsAt, f.item, f.holder, f.level]);
	assert.deepEqual(rows.slice(2), [[at(T + 54 * H), ignored, "ceo", 1]]);
	assert.deepEqual(rows.slice(0, 2).sort(), [[at(T + 30 * H), acted, "gm", 0], [at(T + 30 * H), handed, "ceo", 1]].sort());
	// What the board shows is the record: each role's month counted from followup_turn directly.
	const record = async (role: string) =>
		(
			await s.admin.query(
				`select count(*)::int as received, count(*) filter (where outcome = 'lapsed')::int as lapsed, count(*) filter (where outcome = 'handed_up')::int as handed_up,
				count(*) filter (where exists (select from followup_action a where a.followup = t.followup and a.level = t.level and a.by_role = t.role and a.at <= t.due_at))::int as acted
				from followup_turn t join followup f on f.id = t.followup where f.entity = $1 and t.role = $2`,
				[w.entity, role],
			)
		).rows[0];
	assert.deepEqual(
		board.managers.map((m) => [m.role, m.received, m.actedInTime, m.handedUp, m.lapsed, m.repeated]),
		[[w.role.gm, 3, 2, 1, 1, 0], [w.role.ceo, 2, 0, 0, 0, 0]],
	);
	for (const m of board.managers) assert.deepEqual([m.received, m.lapsed, m.handedUp, m.actedInTime], Object.values(await record(m.role)));
	const { html } = boardPage(board, "board");
	const panel = html.split('id="followups"')[1]!.split("</section>")[0]!;
	assert.match(panel, /Follow-ups <span class="sub">3 open<\/span>/);
	assert.match(panel, new RegExp(`Unassigned task <span class="id">${ignored}</span></th><td><span class="label">must act </span>CEO <span class="sub">one level up</span>`));
	assert.match(html.split('id="managers"')[1]!, /<th scope="row">GM<\/th><td class="n">3<span class="label"> received<\/span><\/td><td class="n">2<span class="label"> acted in time<\/span>/);
	// Only the database writes a turn: control can neither add one nor rewrite one, and a climb without its turn is refused.
	await assert.rejects(s.control.query("insert into followup_turn (followup, level, role, opened_at, due_at) values ($1, 5, $2, now(), now())", [id[acted], w.role.owner]), /permission denied/);
	await assert.rejects(s.control.query("update followup_turn set outcome = 'closed', ended_at = now() where followup = $1", [id[ignored]]), /permission denied/);
	await assert.rejects(s.control.query("update followup set level = level + 1, acting_role = $2 where id = $1", [id[acted], w.role.ceo]), (e: { constraint?: string }) => e.constraint === "followup_moves");
});

test("Board: a recovery plan alone is no action at its level, so the turn lapses, and an action after the turn's due time is no action in time", async () => {
	const w = await world();
	const T = midNextMonth();
	const [planned, late] = [await w.task({ owner: w.role.gm, priority: "P1", deadline: T + 30 * 24 * H }), await w.task({ owner: w.role.gm, priority: "P1", deadline: T + 30 * 24 * H })];
	await w.l.watch(at(T + 5 * H));
	const id = Object.fromEntries((await open(w)).map((x) => [x.item, x.id as string]));
	// The turn rule reads the action rows alone, so a recovery plan written straight to the table stands for one the GM
	// filed and the role above never accepted.
	const plan = { action: "recovery_plan", cause: "the supplier is late", steps: [{ what: "switch suppliers", owner: "worker", by: at(T + 48 * H) }], forecast: at(T + 96 * H) };
	await s.admin.query("insert into followup_action (followup, n, action, by_role, level, body, until, at) values ($1, 1, 'recovery_plan', $2, 0, $3, null, $4)", [id[planned], w.role.gm, plan, at(T + 6 * H)]);
	// Due at T + 29 h; the GM answers half an hour late, before the pass that would move it.
	assert.ok((await act(w, id[late]!, w.role.gm, { action: "unblock", input: late, note: "the input is attached" }, T + 29.5 * H)).ok);
	await w.l.watch(at(T + 30 * H));
	const turns = async (item: string) => (await s.admin.query("select level, role, outcome from followup_turn where followup = $1 order by level", [id[item]])).rows.map((t) => [t.level, t.role, t.outcome]);
	assert.deepEqual(await turns(planned), [[0, w.role.gm, "lapsed"], [1, w.role.ceo, null]]);
	assert.deepEqual(await turns(late), [[0, w.role.gm, null]]);
	const gm = (await boardOf(consolePool, w.entity, w.biz, at(T + 31 * H), operating.accountability, TZ))!.managers.find((m) => m.role === w.role.gm)!;
	assert.deepEqual([gm.received, gm.actedInTime, gm.lapsed], [2, 0, 1]);
});

test("G-63: an action after its turn's due time holds off the climb, but the turn still lapses when it climbs", async () => {
	const w = await world();
	const T = midNextMonth();
	const task = await w.task({ owner: w.role.gm, priority: "P1", deadline: T + 30 * 24 * H });
	await w.l.watch(at(T + 5 * H));
	const [f] = await open(w);
	// Due at T + 29 h. The GM unblocks five minutes late, and the pass after it leaves the follow-up with the GM.
	assert.ok((await act(w, f.id, w.role.gm, { action: "unblock", input: task, note: "late" }, T + 29 * H + 5 * 60_000)).ok);
	await w.l.watch(at(T + 29 * H + 10 * 60_000));
	assert.deepEqual((await open(w)).map((x) => x.level), [0]);
	// The unblock's own day passes with the task still unclaimed: the follow-up climbs, and the GM's turn lapsed.
	await w.l.watch(at(T + 54 * H));
	const turns = (await s.admin.query("select level, role, outcome from followup_turn where followup = $1 order by level", [f.id])).rows.map((t) => [t.level, t.role, t.outcome]);
	assert.deepEqual(turns, [[0, w.role.gm, "lapsed"], [1, w.role.ceo, null]]);
	assert.deepEqual((await events(w, "followup.escalated")).map((e) => e.lapsed), [true]);
	const gm = (await boardOf(consolePool, w.entity, w.biz, at(T + 55 * H), operating.accountability, TZ))!.managers.find((m) => m.role === w.role.gm)!;
	assert.deepEqual([gm.received, gm.actedInTime, gm.lapsed], [1, 0, 1]);
});

test("G-63: an escalate after the due time is a lapse, and the fourth in the month opens the review", async () => {
	const w = await world();
	const T = midNextMonth();
	for (let i = 0; i < 3; i++) await w.task({ owner: w.role.gm, priority: "P1", deadline: T + 30 * 24 * H });
	await w.l.watch(at(T + 5 * H));
	const late = await w.task({ owner: w.role.gm, priority: "P1", deadline: T + 30 * 24 * H });
	await w.l.watch(at(T + 10 * H));
	const f = (await open(w)).find((x) => x.item === late)!;
	// Three lapse at T + 29 h, and no review yet; the fourth is the GM's escalate, five minutes after its due time.
	await w.l.watch(at(T + 30 * H));
	assert.equal((await open(w)).filter((x) => x.level === 1).length, 3);
	const reviews = async () => (await s.admin.query("select t.input from task t join task_type y on y.id = t.task_type where y.name = 'ceo.review_manager' and t.input ->> 'manager' = $1", [w.role.gm])).rows.map((r) => r.input.lapses);
	assert.deepEqual(await reviews(), []);
	assert.ok((await act(w, f.id, w.role.gm, { action: "escalate", reason: "needs another worker" }, T + 34 * H + 5 * 60_000)).ok);
	const turns = (await s.admin.query("select level, outcome from followup_turn where followup = $1 order by level", [f.id])).rows.map((t) => [t.level, t.outcome]);
	assert.deepEqual(turns, [[0, "lapsed"], [1, null]]);
	assert.deepEqual((await events(w, "followup.escalated")).filter((e) => e.followup === f.id).map((e) => e.lapsed), [true]);
	assert.deepEqual(await reviews(), [4]);
});

test("Unit: detection judges a key result by the readings dated at or before the pass, never a later one", async () => {
	const w = await world();
	const t0 = Date.now();
	const [objective, kr] = [newId("objective"), newId("key_result")];
	await s.admin.query("insert into metric (name, description) values ('acct_signups', 'signups, for the accountability tests') on conflict do nothing");
	await raw(
		"insert into objective (id, business, deadline, entity, level, statement, owner_role, state, approved_by, proposed_at, started_at) values ($1, $2, $3, $4, 'venture', 'Reach 100 signups', $5, 'active', $6, $7, $7)",
		[objective, w.biz, at(t0 + 90 * 24 * H), w.entity, w.role.gm, w.role.ceo, at(t0 - 30 * 24 * H)],
	);
	await raw("insert into key_result (id, objective, metric, target, deadline, baseline) values ($1, $2, 'acct_signups', 100, $3, 0)", [kr, objective, at(t0 + 90 * 24 * H)]);
	// At the pass the latest reading is ten days old, so the key result has no data; the one dated a day later is not yet known.
	await s.admin.query("insert into metric_reading (metric, entity, business, value, as_of) values ('acct_signups', $1, $2, 10, $3), ('acct_signups', $1, $2, 40, $4)", [w.entity, w.biz, at(t0 - 10 * 24 * H), at(t0 + 24 * H)]);
	await w.l.watch(at(t0));
	assert.deepEqual((await open(w)).map((x) => [x.kind, x.item, x.acting_role]), [["objective_no_data", kr, w.role.gm]]);
});

test("Unit: a hire holds its follow-up only while its request stands, and only an active worker's claim releases it", async () => {
	const w = await world();
	const t0 = Date.now();
	const tasks = [];
	for (let i = 0; i < 5; i++) tasks.push(await w.task({ owner: w.role.gm, priority: "P2", deadline: t0 + 30 * 24 * H }));
	await w.l.watch(at(t0 + 25 * H));
	const capacity = (await open(w)).find((x) => x.kind === "capacity")!;
	const request = await w.hire(null);
	assert.ok((await act(w, capacity.id, w.role.gm, { action: "hire", request }, t0 + 25.5 * H)).ok);
	await s.admin.query("update task set state = 'cancelled' where id = any($1)", [tasks.slice(0, 2)]);
	// The hire's worker claims work, but it is paused: no active worker of the hire has claimed.
	const hired = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'worker')", [hired, w.biz]);
	await raw(
		`insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at)
		select $1, entity, business, skill, task_types, tier, route, allowance_bps, 'paused', $2, id, now() from staffing_request where id = $3`,
		[hired, w.role.gm, request],
	);
	await w.claim(tasks[2]!, hired, 60);
	await w.l.watch(at(t0 + 26 * H));
	assert.ok((await open(w)).some((x) => x.id === capacity.id), "a paused worker's claim releases nothing");
	// The hire's approval is refused: it holds nothing, and the next pass closes the answered follow-up.
	const refused = newId("action_request");
	await raw("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, '{}', 'rejected')", [refused, tasks[0], w.role.gm, "0".repeat(64)]);
	await raw("update staffing_request set decider = 'ceo', facts = '{}', action_request = $2 where id = $1", [request, refused]);
	await w.l.watch(at(t0 + 27 * H));
	assert.ok(!(await open(w)).some((x) => x.id === capacity.id), "a rejected hire holds nothing");
});

test("Unit: assign refuses a worker that already holds the most open tasks a role may", async () => {
	const w = await world();
	await w.hire(w.role.worker);
	const t0 = Date.now();
	await w.task({ owner: w.role.gm, priority: "P1", deadline: t0 + 48 * H });
	await w.l.watch(at(t0 + 5 * H));
	const [f] = await open(w);
	// The worker's open tasks, with no task.created event, so detection leaves them alone.
	const ids = Array.from({ length: operating.loop.wip.open_tasks_per_role }, () => newId("task"));
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline, priority) select unnest($1::text[]), $2, $3, $4, $5, 'P3'", [ids, w.biz, w.tty, w.role.worker, at(t0 + 30 * 24 * H)]);
	assert.equal(((await act(w, f.id, w.role.gm, { action: "assign", worker: w.role.worker }, t0 + 5.5 * H)) as { reason: string }).reason, "no_room");
});

test("Unit: a P0 follow-up that reaches the owner is due within the P0 hour, not the week", async () => {
	const w = await world();
	const t0 = Date.now();
	const id = newId("task");
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline, priority) values ($1, null, $2, $3, $4, 'P0')", [id, w.tty, w.role.ceo, at(t0 + 30 * 24 * H)]);
	await w.append("task.created", null, { task: id }, w.role.ceo, id);
	await w.l.watch(at(t0 + H));
	await w.l.watch(at(t0 + 2.5 * H));
	const ox = (await s.admin.query("select deadline, opened_at from owner_exception where act like $1", [`%${id}%`])).rows;
	assert.deepEqual(ox.map((r) => Date.parse(r.deadline) - Date.parse(r.opened_at)), [operating.accountability.followup_due_hours.P0 * H]);
});

test("Unit: G-63's month is the control plane's: a UTC month's first hours are still the month before in Denver", () => {
	assert.equal(monthOf("2026-12-01T06:30:00Z", TZ).month, "2026-11");
	assert.equal(monthOf("2026-12-01T07:00:00Z", TZ).month, "2026-12");
});

test("Unit: a wait is progress: a claimed task that waited within its last two leases is not stalled", async () => {
	const w = await world();
	const task = await w.task({ owner: w.role.worker, priority: "P1", deadline: Date.now() + 30 * 24 * H });
	// One-minute leases. The database keeps an event's time to the second, so the wait comes three seconds later.
	await w.claim(task, w.role.worker, 1);
	await new Promise((r) => setTimeout(r, 3000));
	await w.append("task.waiting", w.biz, { task }, w.role.worker, task);
	const when = async (type: string) => Date.parse((await s.admin.query("select at from event where entity = $1 and correlation = $2 and type = $3", [w.entity, task, type])).rows[0].at);
	const [claimed, waited] = [await when("task.claimed"), await when("task.waiting")];
	assert.ok(waited - claimed >= 2000, `${waited - claimed} ms`);
	// Past two leases after the claim, and short of two after the wait.
	await w.l.watch(at(claimed + 121_500));
	assert.deepEqual(await open(w), []);
});

test("G-63: a lapse counts in the month its turn ended, not the month it began", async () => {
	const w = await world();
	const [y, m] = dayOf(Date.now(), TZ).split("-").map(Number) as [number, number];
	const month = m >= 11 ? `${y + 1}-${String(m - 10).padStart(2, "0")}` : `${y}-${String(m + 2).padStart(2, "0")}`;
	const first = zoned(`${month}-01`, "00:00", TZ);
	const reviews = async () => (await s.admin.query("select t.input from task t join task_type y on y.id = t.task_type where y.name = 'ceo.review_manager' and t.input ->> 'manager' = $1", [w.role.gm])).rows.map((r) => r.input);
	// Three follow-ups open four hours before the month and lapse in it; a fourth opens in it and lapses a pass later.
	for (let i = 0; i < 3; i++) await w.task({ owner: w.role.gm, priority: "P1", deadline: first + 30 * 24 * H });
	await w.l.watch(at(first - 4 * H));
	await w.task({ owner: w.role.gm, priority: "P1", deadline: first + 30 * 24 * H });
	await w.l.watch(at(first + 21 * H));
	assert.deepEqual(await reviews(), []);
	await w.l.watch(at(first + 46 * H));
	assert.deepEqual(await reviews(), [{ manager: w.role.gm, month, lapses: 4 }]);
});

// Each test gets 30 s (db-test.ts), so the seeding, the opening pass and the escalating pass are three tests on one world.
let perf: { w: World; t0: number; timed: (t: number) => Promise<number> };
test("Perf: 10,000 open tasks of one venture, each with its task.created event", async () => {
	const w = await world();
	const t0 = Date.now();
	const ids = Array.from({ length: 10_000 }, (_, i) => `task_${String(i + 1).padStart(26, "0")}`);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline, priority) select unnest($1::text[]), $2, $3, $4, $5, 'P2'", [ids, w.biz, w.tty, w.role.gm, at(t0 + 30 * 24 * H)]);
	await s.control.query("select count(*) from append_events($1, $2, $3, $4, $5, $6::jsonb[])", [
		w.entity,
		w.policyId,
		ids.map(() => newId("event")),
		ids.map(() => "task.created"),
		ids.map(() => w.biz),
		ids.map((task) => JSON.stringify({ task })),
	]);
	const timed = async (t: number) => {
		const start = performance.now();
		await w.l.watch(at(t));
		return Math.round(performance.now() - start);
	};
	assert.equal((await s.admin.query("select count(*)::int as n from task where business = $1 and state = 'open'", [w.biz])).rows[0].n, 10_000);
	perf = { w, t0, timed };
});

test("Perf: a detection pass finishes in under 10 seconds with 10,000 open tasks, opening a follow-up for each", async () => {
	const { w, t0, timed } = perf;
	// Every task passed its unclaimed day at once: 10,000 follow-ups and the capacity one open in one pass.
	const opening = await timed(t0 + 25 * H);
	assert.equal((await open(w)).length, 10_001);
	const quiet = await timed(t0 + 26 * H);
	console.log(`accountability perf: opening pass ${opening} ms, quiet pass ${quiet} ms, load average ${loadavg().map((x) => x.toFixed(2)).join(" ")}`);
	for (const ms of [opening, quiet]) assert.ok(ms < 10_000, `${ms} ms`);
});

test("Perf: a detection pass finishes in under 10 seconds escalating 10,000 follow-ups at once", async () => {
	const { w, t0, timed } = perf;
	// Two days later every one escalates to the CEO, and the GM's lapses open its review.
	const climbing = await timed(t0 + 74 * H);
	assert.equal((await s.admin.query("select count(*)::int as n from followup where entity = $1 and closed_at is null and acting_role = $2", [w.entity, w.role.ceo])).rows[0].n, 10_001);
	console.log(`accountability perf: escalating pass ${climbing} ms, load average ${loadavg().map((x) => x.toFixed(2)).join(" ")}`);
	assert.ok(climbing < 10_000, `${climbing} ms`);
	// The same fixture's watchdog pass without the accountability hook, for what detection adds to it.
	const bare = loop({ pool: s.control, entity: w.entity, tz: TZ, live: {}, limits: limitsOf(operating, { bank_feed_max_age_hours: 48 }), treasuryHold: async () => null, beat: async () => {} });
	const start = performance.now();
	await bare.watch(at(t0 + 75 * H));
	console.log(`accountability perf: the watchdog pass alone ${Math.round(performance.now() - start)} ms on the same fixture`);
});
