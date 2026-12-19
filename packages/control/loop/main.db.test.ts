// Control's process on Postgres (build plan PR-17): G-31's start check through the entry, one virtual Monday on the
// rehearsal's offset clock with fake executor ports, and control's port for the executor host's forwards.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/loop/main.db.test.ts
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { after, before, test } from "../../db/db-test.ts";
import { append as auditAppend } from "../../audit/trail.ts";
import { OWNER_DECISION_IDS } from "../../core/authority/owner-decisions.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type LegalEntityId, newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { loopClock, offsetClock } from "../../../rehearsal/clock.ts";
import { authority } from "../authority/authority.ts";
import { type Scratch, scratch, vectors, world as treasuryWorld } from "../treasury/fixture.ts";
import { addDays, CYCLES, dayOf, plan, zoned } from "./cycles.ts";
import type { Heartbeat } from "./heartbeat.ts";
import { MAC_HEADER, macOf } from "../../core/mac.ts";
import { brainWorker, type ControlDeps, type ControlEnv, startControl } from "./main.ts";
import { CONTROL_KEY, INTERNAL_KEY as EXECUTOR_INTERNAL_KEY, startExecutor, UNSUBSCRIBE_KEY } from "../../executor/main.ts";
import { PROCESS_SCOPE } from "../../executor/vault.ts";

const TZ = "America/Denver";
const MIN = 60_000;
const at = (t: number) => new Date(t).toISOString() as Instant;
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const INTERNAL = randomBytes(32).toString("base64url");
const keys = { owner: owner.publicKey, signing: signing.privateKey, internal: INTERNAL, unsubscribe: randomBytes(32) };
const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
// The cycles whose output lands from elsewhere, an agent's report or the audit job's events: control starts each run
// and records it once that output lands.
const ELSEWHERE = ["venture.daily_review", "research.weekly_review", "capital.weekly_review", "close.monthly", "scoring.monthly", "audit.segment", "audit.verification", "transcript.purge"];
// Item 5: what a full start leaves as a finding, each waiting on a question.
const FINDINGS = ["port claims: authority reads no memory claims, so a decision that cites one is refused (lane D)"];

let s: Scratch;
let controlUrl: string;
let executorUrl: string;
before(async () => {
	s = await scratch("main");
	const u = new URL(s.url);
	u.username = "office_control";
	controlUrl = u.toString();
	u.username = "office_executor";
	executorUrl = u.toString();
});
after(async () => {
	await s.drop();
});

// An entity with its treasury policy and the company's roles, and, unless `without` names one, every owner decision
// signed by the owner key.
async function world(without?: string) {
	const w = await treasuryWorld(s);
	for (const t of ["owner", "ceo", "controller", "compliance", "platform_lead", "research_lead", "independent_reviewer"]) await s.admin.query("insert into role values ($1, null, $2)", [newId("role"), t]);
	const a = authority({ pool: s.control, entity: w.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating: { challenge: { funding_share_of_limit_basis_bps: 0, wind_down: true, connector_data_class_change: true }, auto_approve_action_kinds: [] }, claims: async () => new Map() });
	const decisions = Object.fromEntries(OWNER_DECISION_IDS.filter((id) => id !== without).map((id) => [id, { answer: `as the charter says for ${id}`, decided_on: "2026-11-30", review_on: "2027-11-30" }]));
	const r = await a.signOwnerDecisions(signDocument({ editor: "owner", effective_at: "2026-11-30T00:00:00.000Z", decisions }, owner.privateKey));
	assert.ok(r.ok, JSON.stringify(r));
	return w.entity;
}

const env = (entity: LegalEntityId, OFFICE_ENV: ControlEnv["OFFICE_ENV"]): ControlEnv => ({ OFFICE_ENV, DATABASE_URL: controlUrl, ENTITY: entity, ENTITY_TZ: TZ, PORT: 0, EXECUTOR_INTERNAL: "http://127.0.0.1:9", SITES_DOMAIN: "sites.test" });
const fakePorts: ControlDeps["ports"] = {
	backfill: async () => [],
	versions: async () => [],
	dispatch: async () => ({ started: [], running: false }),
	effects: async () => [],
	rollback: async () => ({ revision: "rev-a" }),
	mailSubscriptions: async () => ({ renewed: 0, created: 0 }),
	mailIsolation: async () => ({ ok: true, mailbox: "support@a.example.com", code: 0, checks: [] }),
	execute: async () => ({ ok: false, reason: "unknown_capability" }),
};

test("G-31: starting control's process in production with O-7 unset exits 1 with owner_decision_missing:O-7, before it serves", async () => {
	const entity = await world("O-7");
	const dir = mkdtempSync(join(tmpdir(), "control-keys-"));
	const file = (name: string, text: string) => (writeFileSync(join(dir, name), text), join(dir, name));
	const r = spawnSync(process.execPath, [MAIN], {
		encoding: "utf8",
		// Inside the test's 30 s: a start that does not refuse serves until this ends it.
		timeout: 20_000,
		env: {
			PATH: process.env.PATH,
			OFFICE_ENV: "production",
			DATABASE_URL: controlUrl,
			ENTITY: entity,
			ENTITY_TZ: TZ,
			PORT: "0",
			EXECUTOR_INTERNAL: "http://127.0.0.1:9",
			OWNER_PUBLIC_KEY: file("owner.pem", owner.publicKey.export({ type: "spki", format: "pem" }).toString()),
			SIGNING_KEY: file("signing.pem", signing.privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
			INTERNAL_KEY: file("internal", INTERNAL),
			UNSUBSCRIBE_KEY: file("unsubscribe", "unsubscribe-key-a"),
		},
	});
	assert.equal(r.stdout.trim(), "owner_decision_missing:O-7", r.stderr);
	assert.equal(r.status, 1);
	assert.equal((await s.admin.query("select count(*)::int as n from cycle_run where entity = $1", [entity])).rows[0].n, 0, "no cycle ran");
});

test("PR-17: a production start with every decision runs one virtual Monday on the offset clock: each run due records by its deadline, the watchdog keeps its schedule, and every cycle without a producer is a finding", async () => {
	const entity = await world();
	// Monday 00:00 in the entity's zone, at least a day ahead of the wall clock: the offset only grows.
	let day = dayOf(Date.parse(new Date().toISOString()) + 86_400_000, TZ);
	while (new Date(`${day}T12:00:00Z`).getUTCDay() !== 1) day = addDays(day, 1);
	const monday = zoned(day, "00:00", TZ);
	const end = zoned(addDays(day, 1), "00:00", TZ);
	const clock = offsetClock(join(mkdtempSync(join(tmpdir(), "control-clock-")), "offset"));
	const start = monday - 5 * MIN;
	// A minute at a time until 00:15, so the every-minute dispatch keeps each minute, then an hour at a time, which is
	// how far a test of 30 s can go: every other cycle is due on the hour.
	const jumps: number[] = [];
	for (let t = start + MIN; t <= monday + 15 * MIN; t += MIN) jumps.push(t);
	for (let t = monday + 60 * MIN; t <= end; t += 60 * MIN) jumps.push(t);
	await clock.advanceTo(at(start));
	const beats: Heartbeat[] = [];
	const log: string[] = [];
	const fetched: string[] = [];
	const c = await startControl(env(entity, "production"), {
		clock: loopClock(clock),
		keys,
		ports: fakePorts,
		brain: { reverify: async () => ({ sampled: [] }), bundle: async () => ({ blob: "bundle-a" }) },
		fetchFn: async (url) => (fetched.push(String(url)), new Response("", { status: 200 })),
		rollback: async () => ({ revision: "rev-a" }),
		beat: async (b) => void beats.push(b),
		log: (line) => void log.push(line),
	});
	try {
		await c.settled();
		// Two seconds past each minute, so the minute's tick, registered a fraction of a second past one, is due.
		for (const t of jumps) {
			await clock.advanceTo(at(t + 2_000));
			await c.settled();
		}
	} finally {
		await c.stop();
	}
	const rows = (await s.admin.query("select loop, planned_at, state, recorded_at, reason from cycle_run where entity = $1", [entity])).rows;
	const recorded = new Map(rows.map((r) => [`${r.loop}/${(r.planned_at as Date).getTime()}`, r]));
	const wired = CYCLES.filter((x) => !ELSEWHERE.includes(x.name));
	for (const x of wired) {
		const missed = rows.filter((r) => r.loop === x.name && r.state === "missed").map((r) => (r.planned_at as Date).getTime());
		if (x.coalesce) {
			// A jump of an hour skips the minutes between, which the watchdog records missed as one outage; at a minute a
			// jump, none is.
			for (const t of jumps) assert.equal(recorded.get(`${x.name}/${t}`)?.state, "completed", `${x.name} ran at ${at(t)}`);
			assert.deepEqual(missed.filter((t) => t <= monday + 15 * MIN || jumps.includes(t)).map(at), [], `${x.name} missed no minute it was given`);
			continue;
		}
		assert.deepEqual(missed.map(at), [], `${x.name} missed no run`);
		const due = plan(x, TZ, start - 7 * 86_400_000, end + 1).filter((p) => p.deadline > start);
		for (const p of due) {
			const r = recorded.get(`${x.name}/${p.planned}`);
			assert.ok(r, `${x.name} at ${at(p.planned)} was recorded`);
			assert.equal(r.state, "completed", `${x.name} at ${at(p.planned)}: ${r.reason}`);
			assert.ok((r.recorded_at as Date).getTime() <= p.deadline, `${x.name} at ${at(p.planned)} recorded by its deadline ${at(p.deadline)}`);
		}
	}
	for (const name of ["reconcile.daily", "treasury.weekly_review", "money.invariants", "library.updates", "venture.evaluation", "brain.bundle", "brain.reverify", "synthetic.hourly", "mail.subscriptions", "mail.isolation_test"])
		assert.ok(rows.some((r) => r.loop === name && r.state === "completed"), `${name} ran that day`);
	// Control started each run of the day whose output comes from elsewhere: the research review, the capital review
	// and every audit segment, verification and purge.
	const started = new Set((await s.admin.query("select payload ->> 'cycle' as c, payload ->> 'planned_at' as p from event where entity = $1 and type = 'cycle.started'", [entity])).rows.map((r) => `${r.c}/${Date.parse(r.p)}`));
	for (const x of CYCLES.filter((y) => ELSEWHERE.includes(y.name) && y.scope === "entity"))
		for (const p of plan(x, TZ, monday, end).filter((q) => (q.planned - monday) % (60 * MIN) === 0)) assert.ok(started.has(`${x.name}/${p.planned}`), `${x.name} at ${at(p.planned)} was started`);
	assert.ok(beats.filter((b) => b === "watchdog").length >= 24 + 1, "the watchdog passed at each jump of 15 minutes or more");
	assert.deepEqual(c.findings, FINDINGS, "every cycle has its producer, and every port its dep");
	for (const f of c.findings) assert.ok(log.includes(`control: finding: ${f}`), `the startup log names ${f}`);
	assert.deepEqual(fetched, [], "no venture operates, so no site was fetched");
});

test("PR-17: control opens a GM's daily review task and records the run when its report lands, and records the audit job's runs from its events", async () => {
	const entity = await world();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture D', 'operating')", [business, entity]);
	const gm = newId("role");
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
	// An agent run whose transcript is past retention at the purge's planned time.
	const old = newId("agent_run");
	await s.admin.query("insert into agent_run (id, role, entity, started_at, finished_at, transcript_sha256) values ($1, $2, $3, now() - interval '50 days', now() - interval '50 days', $4)", [old, gm, entity, "b".repeat(64)]);
	// Monday 08:00:30 in the entity's zone: the daily review (due 09:00), the verification (09:00), the purge and the
	// 08:00 segment are open.
	let t = zoned("2026-12-14", "08:00", TZ) + 30_000;
	const ticks: (() => void)[] = [];
	const log: string[] = [];
	const c = await startControl(env(entity, "development"), { clock: { now: () => at(t), every: (_ms, f) => (ticks.push(f), () => undefined) }, keys, ports: fakePorts, log: (l) => void log.push(l) });
	const tick = async (by: number) => {
		t += by;
		ticks[0]?.();
		await c.settled();
	};
	const runs = async () => Object.fromEntries((await s.admin.query("select loop, state, output from cycle_run where entity = $1 and loop = any($2)", [entity, ELSEWHERE])).rows.map((r) => [r.loop, [r.state, r.output]]));
	// The audit job's events, appended as office_audit and dated at the control clock's time.
	const u = new URL(s.url);
	u.username = "office_audit";
	const audit = new pg.Pool({ connectionString: u.toString(), max: 1 });
	const append = async (type: string, payload: object) => {
		const seq = await auditAppend(audit, entity, type, payload);
		// The event's time on the test's clock: past the append-only trigger, as the release tests date their events.
		const c = await s.admin.connect();
		try {
			await c.query("begin");
			await c.query("set local session_replication_role = replica");
			await c.query("update event set at = $3 where entity = $1 and type = $2 and seq = $4", [entity, type, at(t), seq]);
			await c.query("commit");
		} finally {
			c.release();
		}
	};
	try {
		await c.settled();
		const task = (await s.admin.query("select t.id, t.owner_role, t.input, t.deadline from task t join task_type tt on tt.id = t.task_type where tt.name = 'gm.daily_review' and t.business = $1", [business])).rows;
		assert.equal(task.length, 1, `one daily review task for the business: ${log.filter((l) => !l.includes("finding")).join("\n")}`);
		assert.deepEqual([task[0].owner_role, task[0].input, task[0].deadline.getTime()], [gm, { business, day: "2026-12-14", state: "operating" }, zoned("2026-12-14", "09:00", TZ)]);
		await tick(60_000);
		assert.deepEqual(await runs(), {}, "nothing has landed, so no run is recorded");
		// The report lands, the audit job verifies both chains, writes a segment and purges the old transcript.
		const run = newId("agent_run");
		await s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [run, task[0].id, gm, entity]);
		const report = { state: "operating", feed_as_of: "2026-12-14T06:00:00Z", metric_changes: [], exceptions: [], tasks_planned: [], hires: [], retirements: [], staffing_requests: [], decisions_requested: [], key_results: [] };
		await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'venture.daily_report', $3, $4)", [run, task[0].id, report, "c".repeat(64)]);
		for (const chain of ["accounting", "general"]) await append("audit.verified", { chain, head_seq: 1, checkpoint_seq: 0 });
		await append("audit.segment_written", { chain: "general", from_seq: 1, to_seq: 2, head_hash: "d".repeat(64), blob: "general/0001.json", sha256: "e".repeat(64) });
		await tick(60_000);
		const r = await runs();
		assert.deepEqual(r["venture.daily_review"], ["completed", { state: "operating", metric_changes: [], exceptions: [], tasks: [], staffing_requests: [], decisions: [] }]);
		assert.deepEqual(r["audit.verification"], ["completed", { verified: true, findings: [] }]);
		assert.deepEqual(r["audit.segment"], ["completed", { segment: "general/0001.json" }]);
		assert.equal(r["transcript.purge"], undefined, "a transcript past retention is still there");
		await append("transcript.purged", { run: old, blob: `${old}.jsonl`, age_days: 50 });
		await tick(60_000);
		assert.deepEqual((await runs())["transcript.purge"], ["completed", { purged: 1, held: 0 }]);
	} finally {
		await c.stop();
		await audit.end();
	}
});

test("PR-17: a cadence override moves when control plans a cycle and when the watchdog records it missed", async () => {
	const entity = await world();
	const ten = zoned("2026-12-14", "10:00", TZ);
	const h = (n: number) => at(ten + n * 60 * MIN);
	let t = ten + 30_000;
	const ticks: (() => void)[] = [];
	const log: string[] = [];
	const c = await startControl(env(entity, "development"), {
		clock: { now: () => at(t), every: (_ms, f) => (ticks.push(f), () => undefined) },
		keys,
		ports: fakePorts,
		cadence: { "runners.dispatch": { everyMinutes: 60, deadlineMinutes: 120 } },
		log: (l) => void log.push(l),
	});
	try {
		await c.settled();
		// Three hours on at one instant: one tick, then the watchdog's pass.
		t += 3 * 60 * MIN;
		ticks[0]?.();
		ticks[1]?.();
		await c.settled();
	} finally {
		await c.stop();
	}
	const rows = async (state: string) => (await s.admin.query("select planned_at from cycle_run where entity = $1 and loop = 'runners.dispatch' and state = $2 order by planned_at", [entity, state])).rows.map((r) => at((r.planned_at as Date).getTime()));
	assert.deepEqual(await rows("completed"), [h(0), h(3)], "dispatch is planned on the hour, and the jump runs only its latest run");
	assert.deepEqual(await rows("missed"), [h(1)], "the watchdog records missed only the hourly run whose 2-hour deadline passed");
	assert.ok(log.some((l) => l.startsWith("control: started") && l.endsWith("cadence set for runners.dispatch")), `the start line names the override:\n${log.join("\n")}`);
	await assert.rejects(startControl(env(entity, "development"), { clock: { now: () => at(t), every: () => () => undefined }, keys, ports: fakePorts, cadence: { "runners.dispatchx": { everyMinutes: 60, deadlineMinutes: 120 } }, log: () => undefined }), /runners\.dispatchx/);
});

test("PR-17: each inbound message the executor stored opens its mail.inbound task for the business's GM on control's next tick, once", async () => {
	const entity = await world();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture M', 'operating')", [business, entity]);
	const gm = newId("role");
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
	const connector = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live')", [connector, business]);
	const stored = (graphId: string, received: string) =>
		s.admin.query(
			`insert into mail_message (connector, business, mailbox, folder, graph_id, internet_message_id, from_address, reply_to, subject, body, body_sha256, received_at)
			values ($1, $2, 'support@m.example.com', 'inbox', $3, $4, 'ada@customers.example.com', '{}', 'Where?', 'Where is it?', $5, $6)`,
			[connector, business, graphId, `<${graphId}@customers.example.com>`, "f".repeat(64), received],
		);
	let t = zoned("2026-12-14", "10:00", TZ) + 30_000;
	const ticks: (() => void)[] = [];
	const c = await startControl(env(entity, "development"), { clock: { now: () => at(t), every: (_ms, f) => (ticks.push(f), () => undefined) }, keys, ports: fakePorts, log: () => undefined });
	const tasks = async () =>
		(
			await s.admin.query(
				"select m.graph_id, t.owner_role, tt.name, e.payload -> 'mail' ->> 'graph_id' as named from mail_message m join task t on t.id = m.task join task_type tt on tt.id = t.task_type join event e on e.type = 'task.created' and e.payload ->> 'task' = t.id where m.business = $1 order by m.graph_id",
				[business],
			)
		).rows.map((r) => [r.graph_id, r.owner_role, r.name, r.named]);
	try {
		await c.settled();
		await stored("msg-a", at(t));
		t += 60_000;
		ticks[0]?.();
		await c.settled();
		assert.deepEqual(await tasks(), [["msg-a", gm, "mail.inbound", "msg-a"]], "the stored message opens its task within the minute");
		await stored("msg-b", at(t));
		t += 60_000;
		ticks[0]?.();
		await c.settled();
		assert.deepEqual(await tasks(), [["msg-a", gm, "mail.inbound", "msg-a"], ["msg-b", gm, "mail.inbound", "msg-b"]], "the next message opens its own, and the first opens no second");
	} finally {
		await c.stop();
	}
});

// A2: a business with a live Stripe connector. `sale` stores a sale of it paid at `when`, as the executor does.
async function storedSales(entity: LegalEntityId) {
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture R')", [business, entity]);
	const connector = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [connector, business]);
	return {
		sale: (n: number, when: number) =>
			s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, country, occurred_at) values ($1, $2, $3, $4, 'charge.succeeded', $5, 2900, 'US', $6)", [connector, `evt_r${n}`, entity, business, `ch_r${n}`, at(when)]),
		// Each sale's postings and the refund holdbacks treasury opened for it.
		posted: async () => (await s.admin.query("select event from processor_posting where connector = $1 order by event", [connector])).rows.map((r) => r.event),
		holdbacks: async () => (await s.admin.query("select payload ->> 'id' as id from event where entity = $1 and type = 'obligation.opened' order by seq", [entity])).rows.map((r) => r.id),
		connector,
	};
}

test("A2: reconcile.daily posts each stored sale once: the day's run posts each sale with its refund holdback and releases the holdback due, and the next day's run posts only the sale stored since", async () => {
	const entity = await world();
	const x = await storedSales(entity);
	const midnight = zoned("2026-12-14", "00:00", TZ);
	// Paid 20 days ago, so its 14-day refund window has closed: the run posts it, then releases its refund holdback into
	// its dispute holdback.
	await x.sale(0, midnight - 20 * 24 * 60 * MIN);
	await x.sale(1, midnight - 2 * 60 * MIN);
	let t = midnight + 30_000;
	const ticks: (() => void)[] = [];
	const log: string[] = [];
	const c = await startControl(env(entity, "development"), { clock: { now: () => at(t), every: (_ms, f) => (ticks.push(f), () => undefined) }, keys, ports: fakePorts, log: (l) => void log.push(l) });
	const runs = async () => (await s.admin.query("select planned_at, state from cycle_run where entity = $1 and loop = 'reconcile.daily' order by planned_at", [entity])).rows.map((r) => [at((r.planned_at as Date).getTime()), r.state]);
	try {
		await c.settled();
		assert.deepEqual(await runs(), [[at(midnight), "completed"]], log.join("\n"));
		assert.deepEqual(await x.posted(), ["evt_r0", "evt_r1"]);
		const first = [`${x.connector}/evt_r0/holdback.refund`, `${x.connector}/evt_r1/holdback.refund`, `${x.connector}/evt_r0/holdback.dispute`];
		assert.deepEqual(await x.holdbacks(), first);
		await x.sale(2, midnight + 12 * 60 * MIN);
		t += 24 * 60 * MIN;
		ticks[0]?.();
		await c.settled();
		assert.deepEqual(await runs(), [[at(midnight), "completed"], [at(midnight + 24 * 60 * MIN), "completed"]], log.join("\n"));
		assert.deepEqual(await x.posted(), ["evt_r0", "evt_r1", "evt_r2"], "each sale posts once");
		assert.deepEqual(await x.holdbacks(), [...first, `${x.connector}/evt_r2/holdback.refund`], "and each holdback opens once");
	} finally {
		await c.stop();
	}
});

test("A2: reconcile.daily holds the policy's dispute_days to the window control is given: the Stripe manifest's 120 days unless the rehearsal gives its fake's 7", async () => {
	const entity = await world();
	const policy = vectors.policy as { holdbacks: Record<string, unknown> };
	await s.admin.query("insert into policy_version values ($1, $2, 2, $3, 'fixture')", [newId("policy_version"), entity, { ...policy, holdbacks: { ...policy.holdbacks, dispute_days: 7 } }]);
	const x = await storedSales(entity);
	const midnight = zoned("2026-12-14", "00:00", TZ);
	await x.sale(1, midnight - 2 * 60 * MIN);
	const t = midnight + 30_000;
	const once = async (deps: Partial<ControlDeps>) => {
		const log: string[] = [];
		const c = await startControl(env(entity, "development"), { clock: { now: () => at(t), every: () => () => undefined }, keys, ports: fakePorts, log: (l) => void log.push(l), ...deps });
		await c.settled();
		await c.stop();
		return log;
	};
	const refused = await once({});
	assert.deepEqual(await x.posted(), [], "a 7-day policy under the manifest's 120 days posts nothing");
	assert.ok(refused.some((l) => l.includes("dispute")), refused.join("\n"));
	await once({ disputeDays: 7 });
	assert.deepEqual(await x.posted(), ["evt_r1"], "under the fake's 7 days the sale posts");
});

test("PR-17: control's port answers the executor host's confirm and unsubscribe forwards only with the internal key, and signs each answer", async () => {
	const entity = await world();
	const t = Date.parse("2026-12-09T15:00:00.000Z");
	const c = await startControl(env(entity, "development"), { clock: { now: () => at(t), every: () => () => undefined }, keys, ports: fakePorts, log: () => undefined });
	try {
		await c.settled();
		const post = (path: string, auth: string | null, body: unknown = { method: "GET", url: `${path}/not-a-token` }) =>
			fetch(`${c.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(auth === null ? {} : { authorization: auth }) }, body: JSON.stringify(body) });
		for (const path of ["/confirm", "/unsubscribe"]) {
			assert.equal((await post(path, null)).status, 401, `${path} without the key`);
			assert.equal((await post(path, `Bearer ${INTERNAL}x`)).status, 401, `${path} with another key`);
			const r = await post(path, `Bearer ${INTERNAL}`);
			const text = await r.text();
			assert.equal(r.status, 200);
			assert.equal(r.headers.get(MAC_HEADER), macOf(INTERNAL, path, text), `${path}'s answer is signed with the key`);
			assert.ok(JSON.parse(text).status >= 400, `${path}'s page refuses a link no key signed`);
		}
		assert.equal((await fetch(`${c.url}/confirm`)).status, 404, "a GET is no forward");
		// The runner's request for a task, behind the same key, answered with taskControl's refusal and signed.
		assert.equal((await post("/runner/request", null, { task: "task_a" })).status, 401, "the runner's request without the key");
		const r = await post("/runner/request", `Bearer ${INTERNAL}`, { task: "task_a" });
		const text = await r.text();
		assert.equal(r.headers.get(MAC_HEADER), macOf(INTERNAL, "/runner/request", text));
		assert.deepEqual(JSON.parse(text), { ok: false, reason: "unknown_task", message: "no task task_a" });
		// The deployer's release recheck: release_refusal() of the action for its request, behind the key, signed.
		const action = { kind: "deploy.release", entity, business: "biz_none", app: "app-a", commit: "a".repeat(40), image: "img", rollback: null, fixes: [], expires_at: at(t + 86_400_000) };
		const recheck = { action, release: "req_none" };
		assert.equal((await post("/releases/recheck", null, recheck)).status, 401, "the recheck without the key");
		const rr = await post("/releases/recheck", `Bearer ${INTERNAL}`, recheck);
		const rtext = await rr.text();
		assert.equal(rr.headers.get(MAC_HEADER), macOf(INTERNAL, "/releases/recheck", rtext));
		const why = (await s.control.query("select release_refusal($1::jsonb, $2) as why", [action, "req_none"])).rows[0].why;
		assert.ok(why, "the database refuses a release of no business");
		assert.deepEqual(JSON.parse(rtext), { refusal: why });
	} finally {
		await c.stop();
	}
});

test("PR-17: control's port serves the agent tools: a session's call reaches the tool server with its run's key and no internal key", async () => {
	const entity = await world();
	const t = Date.parse("2026-12-09T15:00:00.000Z");
	const c = await startControl(env(entity, "development"), { clock: { now: () => at(t), every: () => () => undefined }, keys, ports: fakePorts, log: () => undefined });
	try {
		await c.settled();
		const post = (path: string, body: unknown) => fetch(`${c.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		const tool = await post("/tool", { run: "run_00000000000000000000000000", key: "k", tool: "query", input: { view: "task" } });
		assert.equal(tool.status, 200, "a tool call needs no internal key");
		assert.deepEqual(await tool.json(), { ok: false, refused: "unknown_run", message: "no such run" }, "the tool server answers, and refuses a run that does not exist");
		// A tool call's body may pass the internal routes' 16 KiB limit: a 20 KiB report reaches the tool server too.
		const big = await post("/tool", { run: "run_00000000000000000000000000", key: "k", tool: "report", input: { kind: "venture.daily_report", body: { text: "a".repeat(20 * 1024) } } });
		assert.equal(big.status, 200, "a 20 KiB tool call is read whole");
		assert.equal(((await big.json()) as { refused?: string }).refused, "unknown_run");
		const hook = await post("/hook", { run: "run_00000000000000000000000000", key: "k", event: "PreToolUse", tool: "Bash", input: {} });
		assert.equal(hook.status, 403);
		assert.deepEqual(await hook.json(), { allowed: false, reason: "unknown_run" });
		assert.equal((await fetch(`${c.url}/tool`)).status, 404, "a GET is no tool call");
	} finally {
		await c.stop();
	}
});

// Control's entry as a development child process with its key files and the environment given. `lines` fills as it
// prints; stop() ends it and waits for its exit.
function entry(entity: LegalEntityId, internalKey: string, more: Readonly<Record<string, string>>) {
	const dir = mkdtempSync(join(tmpdir(), "control-entry-"));
	const file = (name: string, text: string) => (writeFileSync(join(dir, name), text), join(dir, name));
	const child = spawn(process.execPath, [MAIN], {
		env: {
			PATH: process.env.PATH,
			OFFICE_ENV: "development",
			DATABASE_URL: controlUrl,
			ENTITY: entity,
			ENTITY_TZ: TZ,
			PORT: "0",
			OWNER_PUBLIC_KEY: file("owner.pem", owner.publicKey.export({ type: "spki", format: "pem" }).toString()),
			SIGNING_KEY: file("signing.pem", signing.privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
			INTERNAL_KEY: file("internal", internalKey),
			UNSUBSCRIBE_KEY: file("unsubscribe", "unsubscribe-key-a"),
			...more,
		},
	});
	const lines: string[] = [];
	let rest = "";
	child.stdout.on("data", (d) => {
		const parts = (rest + String(d)).split("\n");
		rest = parts.pop() ?? "";
		lines.push(...parts);
	});
	child.stderr.on("data", (d) => void lines.push(`stderr: ${String(d)}`));
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	return { lines, stop: () => (child.kill("SIGTERM"), exited) };
}

// True once `done` holds, or false after `ms`.
async function until(done: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
	for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await done()) return true;
	return done();
}

// A real executor on a file vault, behind a proxy that passes each request and answer through and notes what it saw.
async function executorBehindProxy(entity: LegalEntityId) {
	const dir = mkdtempSync(join(tmpdir(), "control-executor-"));
	const own = (ref: string, secret: string) => ({ connector: PROCESS_SCOPE, ref, environment: "development", secret });
	const vault = join(dir, "vault.json");
	writeFileSync(vault, JSON.stringify([own(EXECUTOR_INTERNAL_KEY, "internal-key-a"), own(CONTROL_KEY, signing.publicKey.export({ type: "spki", format: "pem" }).toString()), own(UNSUBSCRIBE_KEY, "unsubscribe-key-a")]));
	const x = await startExecutor(
		{ OFFICE_ENV: "development", DATABASE_URL: executorUrl, ENTITY: entity, VAULT: vault, HOST_PORT: 0, INTERNAL_PORT: 0, PUBLIC_BASE: "https://hooks.example.com" },
		{ clock: { now: () => Date.now(), sleep: async () => undefined, every: () => () => undefined } },
	);
	const seen: { path: string; status: number; signed: boolean }[] = [];
	const proxy = createServer((req, res) => {
		void (async () => {
			let body = "";
			for await (const chunk of req) body += String(chunk);
			const r = await fetch(`${x.internal}${req.url}`, { method: "POST", headers: { authorization: req.headers.authorization ?? "", "content-type": "application/json" }, body });
			const text = await r.text();
			const mac = r.headers.get(MAC_HEADER);
			seen.push({ path: req.url ?? "", status: r.status, signed: mac !== null });
			res.writeHead(r.status, mac === null ? {} : { [MAC_HEADER]: mac }).end(text);
		})();
	});
	await new Promise<void>((resolve) => proxy.listen(0, resolve));
	return {
		url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
		seen,
		stop: async () => {
			await new Promise<void>((resolve) => proxy.close(() => resolve()));
			await x.stop();
		},
	};
}

test("PR-17: control's entry runs its cycles through the executor's internal port with its key, on the clock file it names, and refuses an answer its key did not sign", async () => {
	const [entity, other] = [await world(), await world()];
	const x = await executorBehindProxy(entity);
	// The clock file puts control at 03:00 three days ahead, inside processor.backfill's window (00:00 to 07:00).
	const day = dayOf(Date.now() + 3 * 86_400_000, TZ);
	const clockFile = join(mkdtempSync(join(tmpdir(), "control-clock-")), "offset");
	writeFileSync(clockFile, `+${Math.ceil((zoned(day, "03:00", TZ) - Date.now()) / 1000)}s`);
	const completed = async (e: LegalEntityId, loop: string) => (await s.admin.query("select planned_at from cycle_run where entity = $1 and loop = $2 and state = 'completed'", [e, loop])).rows.map((r) => (r.planned_at as Date).getTime());
	const good = entry(entity, "internal-key-a", { EXECUTOR_INTERNAL: x.url, OFFICE_CLOCK_FILE: clockFile });
	const wrong = entry(other, "internal-key-b", { EXECUTOR_INTERNAL: x.url });
	try {
		const both = async () => (await completed(entity, "processor.backfill")).length > 0 && (await completed(entity, "runners.dispatch")).length > 0;
		assert.ok(await until(both, 20_000), `control's backfill and dispatch completed through the executor:\n${good.lines.join("\n")}`);
		assert.ok(await until(() => wrong.lines.some((l) => l.includes("does not carry the key")), 5_000), `the answer to the wrong key is refused:\n${wrong.lines.join("\n")}`);
	} finally {
		await Promise.all([good.stop(), wrong.stop()]);
		await x.stop();
	}
	assert.deepEqual((await completed(entity, "processor.backfill")).map(at), [at(zoned(day, "00:00", TZ))], "the backfill ran for the clock file's day, not the wall clock's");
	for (const path of ["/backfill", "/dispatch"]) assert.ok(x.seen.some((r) => r.path === path && r.status === 200 && r.signed), `the executor answered ${path} and signed it`);
	assert.ok(x.seen.some((r) => r.status === 401 && !r.signed), "the executor refused the wrong key without a signature");
	assert.deepEqual([...(await completed(other, "processor.backfill")), ...(await completed(other, "runners.dispatch"))], [], "no run completed on an answer the key did not sign");
});

test("PR-17: with BRAIN_WORKER_APP_ID control's brain worker client sends a token its managed identity minted for the worker's app, and without it none", async () => {
	const asked: URL[] = [];
	const seen: (string | undefined)[] = [];
	const server = createServer((req, res) => {
		if (req.url?.startsWith("/identity")) {
			asked.push(new URL(req.url, "http://127.0.0.1"));
			const token = req.headers["x-identity-header"] === "header-a" ? "tok-brain-a" : "tok-wrong";
			return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: token, expires_on: String(Math.floor(Date.now() / 1000) + 3600) }));
		}
		seen.push(req.headers.authorization);
		req.resume().once("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ commit: null, hits: [] })));
	});
	await new Promise<void>((resolve) => server.listen(0, resolve));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const identity = { IDENTITY_ENDPOINT: `${base}/identity`, IDENTITY_HEADER: "header-a" };
	try {
		const q = { query: "a", scopes: ["general"] } as never;
		await brainWorker({ ...identity, BRAIN_WORKER_APP_ID: "00000000-0000-4000-8000-0000000000ab" }, base).search(q);
		await brainWorker(identity, base).search(q);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	assert.deepEqual(asked.map((u) => [u.searchParams.get("resource"), u.searchParams.get("api-version")]), [["00000000-0000-4000-8000-0000000000ab", "2019-08-01"]], "one token, for the worker's app");
	assert.deepEqual(seen, ["Bearer tok-brain-a", undefined], "the token goes to the worker, and no app id sends none");
});

test("PR-17: with BRAIN_DIR, BRAIN_WORKER_URL and BRAIN_BUNDLES control's entry runs brain.reverify and brain.bundle, and without them both stay findings", async () => {
	const [entity, other] = [await world(), await world()];
	// The brain worker's fake, with an empty search and rebuild. With no verified claim to sample, neither cycle asks it.
	const worker = createServer((req, res) => {
		const answer = req.url === "/search" ? { commit: null, hits: [] } : req.url === "/rebuild" ? { commit: null, scopes: {} } : {};
		req.resume().once("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer)));
	});
	await new Promise<void>((resolve) => worker.listen(0, resolve));
	// 05:00 on a Sunday at least a day ahead: inside brain.reverify's window (Sunday 04:00, a day long) and brain.bundle's
	// (02:00 to 06:00).
	let day = dayOf(Date.now() + 86_400_000, TZ);
	while (new Date(`${day}T12:00:00Z`).getUTCDay() !== 0) day = addDays(day, 1);
	const clockFile = join(mkdtempSync(join(tmpdir(), "control-clock-")), "offset");
	writeFileSync(clockFile, `+${Math.ceil((zoned(day, "05:00", TZ) - Date.now()) / 1000)}s`);
	const bundles = mkdtempSync(join(tmpdir(), "control-bundles-"));
	const brainEnv = { BRAIN_DIR: join(mkdtempSync(join(tmpdir(), "control-brain-")), "brain.git"), BRAIN_WORKER_URL: `http://127.0.0.1:${(worker.address() as AddressInfo).port}`, BRAIN_BUNDLES: bundles };
	const completed = async (e: LegalEntityId, loop: string) => (await s.admin.query("select 1 from cycle_run where entity = $1 and loop = $2 and state = 'completed'", [e, loop])).rows.length;
	// No executor answers: these cycles need none.
	const good = entry(entity, "internal-key-a", { EXECUTOR_INTERNAL: "http://127.0.0.1:9", OFFICE_CLOCK_FILE: clockFile, ...brainEnv });
	const bare = entry(other, "internal-key-a", { EXECUTOR_INTERNAL: "http://127.0.0.1:9", OFFICE_CLOCK_FILE: clockFile, BRAIN_DIR: brainEnv.BRAIN_DIR, BRAIN_WORKER_URL: brainEnv.BRAIN_WORKER_URL });
	try {
		const both = async () => (await completed(entity, "brain.reverify")) > 0 && (await completed(entity, "brain.bundle")) > 0;
		assert.ok(await until(both, 20_000), `brain.reverify and brain.bundle completed through the entry:\n${good.lines.join("\n")}`);
		assert.ok(await until(() => bare.lines.some((l) => l.startsWith("control: started")), 10_000), `the entry without BRAIN_BUNDLES started:\n${bare.lines.join("\n")}`);
		assert.ok(bare.lines.some((l) => l.startsWith("control: started") && l.endsWith("every cycle on its spec cadence")), `the entry sets no cadence override:\n${bare.lines.join("\n")}`);
	} finally {
		await Promise.all([good.stop(), bare.stop()]);
		await new Promise<void>((resolve) => worker.close(() => resolve()));
	}
	assert.deepEqual(good.lines.filter((l) => /finding: cycle brain\./.test(l)), [], "with all three set, neither brain cycle is a finding");
	const blobs = readdirSync(join(bundles, "general"), { recursive: true }).map(String);
	assert.ok(blobs.some((b) => b.endsWith(".bundle")), `the nightly bundle is in BRAIN_BUNDLES: ${blobs.join(", ")}`);
	assert.deepEqual(
		bare.lines.filter((l) => /finding: cycle brain\./.test(l)).map((l) => l.replace(/: no brain was given.*/, "")),
		["control: finding: cycle brain.reverify", "control: finding: cycle brain.bundle"],
		"with one variable missing, both brain cycles stay findings",
	);
	assert.equal((await completed(other, "brain.reverify")) + (await completed(other, "brain.bundle")), 0);
});
