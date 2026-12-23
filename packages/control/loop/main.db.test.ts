// Control's process on Postgres: G-31's start check through the entry, one virtual Monday on the rehearsal's offset
// clock with fake executor ports, and control's port for the executor host's forwards.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/loop/main.db.test.ts
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { type BusinessId, type LegalEntityId, newId, type RoleId, type TaskId } from "../../core/ids.ts";
import { tagFile } from "../../core/library/library.ts";
import { METRICS } from "../../core/metrics/registry.ts";
import type { Receiver } from "../../connectors/processor/receive.ts";
import { recordContact } from "../../connectors/sendgrid/contact.ts";
import { runLaunchGate } from "../compliance/gate.ts";
import { loadPlaybooks, mergePatch } from "../compliance/playbook.ts";
import type { Venture } from "../compliance/venture.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { loopClock, offsetClock } from "../../../rehearsal/clock.ts";
import { delivery } from "../delivery/delivery.ts";
import { gitlabWork } from "../delivery/gitlab-work.ts";
import { authority } from "../authority/authority.ts";
import { fileStack } from "../infra/stack.ts";
import { library } from "../library/library.ts";
import { type Scratch, scratch, vectors, world as treasuryWorld } from "../treasury/fixture.ts";
import { treasury } from "../treasury/treasury.ts";
import { addDays, CYCLES, dayOf, plan, zoned } from "./cycles.ts";
import type { Heartbeat } from "./heartbeat.ts";
import { MAC_HEADER, macOf } from "../../core/mac.ts";
import { loadTaskTypes } from "../tasks/load.ts";
import { taskControl } from "../tasks/tasks.ts";
import { accepting, brainCycles, brainWorker, bundleDir, bundleStore, type ControlDeps, type ControlEnv, startControl, windDownNotice } from "./main.ts";
import { CONTROL_KEY, INTERNAL_KEY as EXECUTOR_INTERNAL_KEY, PAYER_KEY, startExecutor, UNSUBSCRIBE_KEY } from "../../executor/main.ts";
import { PROCESS_SCOPE } from "../../executor/vault.ts";

const TZ = "America/Denver";
const MIN = 60_000;
const at = (t: number) => new Date(t).toISOString() as Instant;
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const INTERNAL = randomBytes(32).toString("base64url");
const keys = { owner: owner.publicKey, signing: signing.privateKey, internal: INTERNAL, unsubscribe: randomBytes(32) };
const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const OPERATING = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
// The cycles whose output lands from elsewhere, an agent's report or the audit job's events: control starts each run
// and records it once that output lands.
const ELSEWHERE = ["venture.daily_review", "research.weekly_review", "capital.weekly_review", "close.monthly", "scoring.monthly", "audit.segment", "audit.verification", "transcript.purge"];
// Item 5: what a full start leaves as a finding, each waiting on a question.
const FINDINGS: string[] = [];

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

// The deploy a production start records (17's code and deploys).
const DEPLOY = { COMMIT: "c".repeat(40), IMAGE_DIGEST: `sha256:${"d".repeat(64)}` };
const env = (entity: LegalEntityId, OFFICE_ENV: ControlEnv["OFFICE_ENV"]): ControlEnv => ({ OFFICE_ENV, DATABASE_URL: controlUrl, ENTITY: entity, ENTITY_TZ: TZ, PORT: 0, EXECUTOR_INTERNAL: "http://127.0.0.1:9", SITES_DOMAIN: "sites.test", ...(OFFICE_ENV === "production" ? DEPLOY : {}) });
const fakePorts: ControlDeps["ports"] = {
	backfill: async () => [],
	versions: async () => [],
	dispatch: async () => ({ started: [], running: false }),
	bankFeed: async () => ({ ok: false, reason: "no_token" }),
	effects: async () => [],
	rollback: async () => ({ revision: "rev-a" }),
	preview: async () => ({ ok: false, reason: "ci_not_green" }),
	mailSubscriptions: async () => ({ renewed: 0, created: 0 }),
	mailIsolation: async () => ({ ok: true, mailbox: "support@a.example.com", code: 0, checks: [] }),
	execute: async () => ({ ok: false, reason: "unknown_capability" }),
	libraryPublish: async () => ({ ok: false, reason: "unknown_capability" }),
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

test("a production start with every decision runs one virtual Monday on the offset clock: each run due records by its deadline, the watchdog keeps its schedule, and every cycle without a producer is a finding", async () => {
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
	const ceo = (await s.admin.query("select id from role where name = 'ceo' and business is null order by id limit 1")).rows[0].id;
	const kit = await library({ pool: s.control, entity, allowed: [], policy: OPERATING.library }).submit({ role: ceo, kind: "brand", slug: "house-kit", business: null, version: "1.0.0", title: "House kit", description: "The company's logo.", owner_role: ceo, license: "company-owned", files: [{ path: "logo.svg", sha256: "a".repeat(64) }], provenance: { task: null, from: [] }, at: at(start) as never });
	assert.ok(kit.ok, JSON.stringify(kit));
	const cards = new Map<string, string>();
	const c = await startControl(env(entity, "production"), {
		clock: loopClock(clock),
		keys,
		ports: fakePorts,
		brain: { reverify: async () => ({ sampled: [] }), bundle: async () => ({ blob: "bundle-a" }), rebuild: async () => ({ expired: [], scopes: [] }), sweep: async () => ({ contested: [], stale: [] }), claims: async () => new Map(), card: async (x) => (cards.set(x.path, x.text), { ok: true, value: { path: x.path, commit: "a".repeat(40), changed: true } }) },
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
	for (const name of ["reconcile.daily", "treasury.weekly_review", "money.invariants", "library.updates", "venture.evaluation", "objectives.daily_review", "brain.bundle", "brain.rebuild", "brain.reverify", "synthetic.hourly", "mail.subscriptions", "mail.isolation_test"])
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
	assert.deepEqual([...cards.keys()], ["library/brand/house-kit/ITEM.md"], "library.updates wrote the library's card");
});

test("control opens a GM's daily review task and records the run when its report lands, and records the audit job's runs from its events", async () => {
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

test("a cadence override moves when control plans a cycle and when the watchdog records it missed", async () => {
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

test("each inbound message the executor stored opens its mail.inbound task for the business's GM on control's next tick, once", async () => {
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

// A business with a live Stripe connector. `sale` stores a sale of it paid at `when`, as the executor does.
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

test("reconcile.daily posts each stored sale once: the day's run posts each sale with its refund holdback and releases the holdback due, and the next day's run posts only the sale stored since", async () => {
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

test("reconcile.daily holds the policy's dispute_days to the window control is given: the Stripe manifest's 120 days unless the rehearsal gives its fake's 7", async () => {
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

// The fulfillment opener's session lock, held by the test so the opener is slow on purpose: the order the test asks for
// must not depend on which of the tick's steps is faster.
test("in a tick with a new paid sale of a digital offer and a due reconcile.daily, control opens the sale's venture.fulfill_order before the reconcile posts the sale, even when the opener is slow", async () => {
	const entity = await world();
	const x = await storedSales(entity);
	const business = (await s.admin.query("select business from connector where id = $1", [x.connector])).rows[0].business as string;
	await s.admin.query("insert into role values ($1, $2, 'gm')", [newId("role"), business]);
	const digest = "d".repeat(64);
	await s.admin.query("insert into offer (business, digest, kind, name, price_cents, refund_window_days, delivery_days, terms, registered_at) values ($1, $2, 'digital', 'digital offer', 2900, 14, 0, '{}', now())", [business, digest]);
	const midnight = zoned("2026-12-21", "00:00", TZ);
	let t = midnight - 30_000;
	const ticks: (() => void)[] = [];
	const log: string[] = [];
	const c = await startControl(env(entity, "development"), { clock: { now: () => at(t), every: (_ms, f) => (ticks.push(f), () => undefined) }, keys, ports: fakePorts, log: (l) => void log.push(l) });
	// One read of both records, so a posting with no task is seen as it is.
	const state = async () =>
		(
			await s.admin.query(
				"select (select count(*)::int from event where entity = $1 and type = 'journal.posted' and payload ->> 'processor_event' = $2) as posted, (select count(*)::int from task t join task_type y on y.id = t.task_type where y.name = 'venture.fulfill_order' and t.business = $3 and t.input ->> 'order' = 'ord_l69') as tasks",
				[entity, `${x.connector}/evt_l69`, business],
			)
		).rows[0] as { posted: number; tasks: number };
	const held = new pg.Client({ connectionString: s.url });
	await held.connect();
	try {
		await c.settled();
		// Paid after the start's tick, so midnight's tick is the first to see it, and the day's reconcile is due then.
		await s.admin.query(
			"insert into processor_event (connector, id, entity, business, type, charge, amount_cents, country, occurred_at, customer, offer, order_ref) values ($1, 'evt_l69', $2, $3, 'charge.succeeded', 'ch_l69', 2900, 'US', $4, $5, $6, 'ord_l69')",
			[x.connector, entity, business, at(midnight - 60 * MIN), newId("customer"), digest],
		);
		await held.query("select pg_advisory_lock(hashtext('theoffice fulfillment'))");
		t = midnight + 30_000;
		ticks[0]?.();
		// Up to 3 s for the reconcile to post while the opener waits on the lock.
		let seen = await state();
		for (const end = Date.now() + 3000; seen.posted === 0 && Date.now() < end; seen = await state()) await new Promise((r) => setTimeout(r, 50));
		await held.query("select pg_advisory_unlock(hashtext('theoffice fulfillment'))");
		await c.settled();
		assert.ok(!(seen.posted > 0 && seen.tasks === 0), `the reconcile posted the sale before its venture.fulfill_order opened: ${JSON.stringify(seen)}\n${log.join("\n")}`);
		assert.deepEqual(await state(), { posted: 1, tasks: 1 }, log.join("\n"));
	} finally {
		await held.end();
		await c.stop();
	}
});

// A control process on a clock that moves only when the test ticks it.
async function stepped(entity: LegalEntityId, t0: number, deps: Partial<ControlDeps> = {}) {
	let t = t0;
	const ticks: (() => void)[] = [];
	const log: string[] = [];
	const c = await startControl(env(entity, "development"), { clock: { now: () => at(t), every: (_ms, f) => (ticks.push(f), () => undefined) }, keys, ports: fakePorts, log: (l) => void log.push(l), ...deps });
	await c.settled();
	return {
		c,
		log,
		tick: async (by: number) => {
			t += by;
			ticks[0]?.();
			await c.settled();
		},
		// The watchdog's pass, which control schedules after its tick.
		watch: async () => {
			ticks[1]?.();
			await c.settled();
		},
	};
}

// An event the executor records, as office_executor.
async function executorEvent(entity: LegalEntityId, business: string, type: string, payload: object): Promise<string> {
	const id = newId("event");
	const executor = new pg.Pool({ connectionString: executorUrl, max: 1 });
	try {
		await executor.query("select append_event($1, $2, $3, $4, (select id from policy_version where entity = $3 order by version desc limit 1), $5)", [id, type, entity, business, payload]);
	} finally {
		await executor.end();
	}
	return id;
}

test("control's tick opens an incubating venture's gm.launch_plan task for its GM, once", async () => {
	const entity = await world();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture L', 'incubating')", [business, entity]);
	const gm = newId("role");
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
	const x = await stepped(entity, zoned("2026-12-14", "10:00", TZ) + 30_000);
	const tasks = async () => (await s.admin.query("select t.owner_role, t.input from task t join task_type y on y.id = t.task_type where y.name = 'gm.launch_plan' and t.business = $1", [business])).rows.map((r) => [r.owner_role, r.input]);
	try {
		assert.deepEqual(await tasks(), [[gm, { business }]], x.log.join("\n"));
		await x.tick(60_000);
		assert.deepEqual(await tasks(), [[gm, { business }]], "the next tick opens no second task");
	} finally {
		await x.c.stop();
	}
});

test("control's tick moves a Stripe connector a provisioning step made from approved to live once a call through it landed", async () => {
	const entity = await world();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture P')", [business, entity]);
	const connector = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'approved')", [connector, business]);
	const state = async () => (await s.admin.query("select state from connector where id = $1", [connector])).rows[0].state;
	const x = await stepped(entity, zoned("2026-12-14", "10:00", TZ) + 30_000);
	try {
		assert.equal(await state(), "approved", "no call through it has landed");
		// A preview call whose revision the executor recorded previewed has landed.
		const revision = "pilot-web--0123456789ab";
		const call = await executorEvent(entity, business, "provider.called", { connector, app: "pilot-web", preview: revision, run: "run-a", operation: "preview", call_sha256: "0".repeat(64) });
		await executorEvent(entity, business, "release.previewed", { app: "pilot-web", commit: "0123456789abcdef0123456789abcdef01234567", image: "registry.example/pilot-web@sha256:" + "1".repeat(64), revision, run: "run-a", at: at(Date.now()) });
		await x.tick(60_000);
		assert.equal(await state(), "live", x.log.join("\n"));
		const moves = (await s.admin.query("select payload from event where entity = $1 and type = 'connector.transitioned' and payload ->> 'connector' = $2 order by seq", [entity, connector])).rows.map((r) => [r.payload.from, r.payload.to, r.payload.evidence]);
		assert.deepEqual(moves, [["approved", "tested", call], ["tested", "live", call]]);
	} finally {
		await x.c.stop();
	}
});

test("a failed weekly isolation test holds every m365-mail connector the executor serves, an incubating venture's approved or tested one too, and no other", async () => {
	const entity = await world();
	const connector = async (state: "incubating" | "operating", provider: string, at: string) => {
		const [business, id] = [newId("business"), newId("connector")];
		await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, $3, $4)", [business, entity, `Fixture ${id.slice(-4)}`, state]);
		await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, $3, $4)", [id, business, provider, at]);
		return id;
	};
	// SERVES: a live connector, or a launch plan's partner connector in approved or tested while its venture incubates.
	const served = [await connector("incubating", "m365-mail", "approved"), await connector("incubating", "m365-mail", "tested"), await connector("operating", "m365-mail", "live")];
	const unserved = [await connector("incubating", "m365-mail", "proposed"), await connector("operating", "m365-mail", "approved"), await connector("incubating", "m365-mail", "revoked"), await connector("incubating", "sendgrid", "approved")];
	const failed = { ok: true, mailbox: "support@a.example.com", code: 1 as const, checks: [{ check: "graph", pass: false, detail: "another business's mailbox was read" }] };
	// Sunday 03:00 in the entity's zone, when the weekly isolation test is planned.
	const x = await stepped(entity, zoned("2026-12-13", "03:00", TZ) + 30_000, { ports: { ...fakePorts, mailIsolation: async () => failed } });
	try {
		await x.tick(60_000);
	} finally {
		await x.c.stop();
	}
	const run = (await s.admin.query("select state, output from cycle_run where entity = $1 and loop = 'mail.isolation_test'", [entity])).rows;
	assert.deepEqual(run.map((r) => [r.state, r.output?.code]), [["completed", 1]], x.log.join("\n"));
	const held = (await s.admin.query("select scope_ref from hold where scope = 'connector' and class = 'compliance' and released_at is null and scope_ref = any($1) order by scope_ref", [[...served, ...unserved]])).rows.map((r) => r.scope_ref);
	assert.deepEqual(held, [...served].sort(), "each served m365-mail connector is held, and no other");
});

// A live run of the venture's developer, a worker hired with the developer skill, and its tool key.
async function developerRun(entity: LegalEntityId, business: string) {
	const [role, gm, stf, route, task, run, key, tty] = [newId("role"), newId("role"), newId("staffing_request"), `route-${randomBytes(4).toString("hex")}`, newId("task"), newId("agent_run"), randomBytes(16).toString("hex"), newId("task_type")];
	await s.admin.query("insert into role values ($1, $2, 'worker'), ($3, $2, 'gm')", [role, business, gm]);
	await s.admin.query("insert into plan_account (id, tool, route_order) select $1, 'claude-code', coalesce(max(route_order), 0) + 1 from plan_account", [route]);
	await s.admin.query("insert into staffing_request (id, business, requester) values ($1, $2, $3)", [stf, business, gm]);
	await s.admin.query("insert into staffing_allowance (entity, route, holder, business, amount_bps, set_by, set_at) values ($1, $2, 'venture', $3, 100, $4, now())", [entity, route, business, gm]);
	await s.admin.query(
		"insert into worker (role, entity, business, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at) values ($1, $2, $3, 'developer', '{developer.release}', 'strong', $4, 50, 'active', $5, $6, now())",
		[role, entity, business, route, gm, stf],
	);
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, role]);
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, true, '{query,submit,request_action,report}')", [run, task, role, entity, createHash("sha256").update(key).digest("hex")]);
	return { run, key, role: role as RoleId };
}

test("control's port takes a developer's release.preview to the executor's preview port, and an executor that fails is a refusal the call records", async () => {
	const entity = await world();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture V')", [business, entity]);
	const { run, key } = await developerRun(entity, business);
	const GREEN = "0123456789abcdef0123456789abcdef01234567";
	const asked: unknown[] = [];
	const x = await stepped(entity, Date.parse("2026-12-09T15:00:00.000Z"), {
		ports: {
			...fakePorts,
			preview: async (r) => {
				asked.push(r);
				if (r.commit !== GREEN) throw new Error("the executor answered /deploy/preview with 500");
				return { ok: true, revision: `${r.app}--${r.commit.slice(0, 12)}` };
			},
		},
	});
	const submit = async (commit: string) =>
		(await fetch(`${x.c.url}/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ run, key, tool: "submit", input: { record: { kind: "release.preview", app: "pilot-web", commit } } }) })).json();
	try {
		assert.deepEqual(await submit(GREEN), { ok: true, result: { revision: `pilot-web--${GREEN.slice(0, 12)}` } });
		assert.deepEqual(asked, [{ business, app: "pilot-web", commit: GREEN }]);
		const failed = (await submit("f".repeat(40))) as { ok: boolean; refused?: string };
		assert.deepEqual([failed.ok, failed.refused], [false, "executor_unavailable"]);
		const called = (await s.admin.query("select payload ->> 'allowed' as allowed from event where type = 'agent.tool_called' and payload ->> 'run' = $1 order by seq", [run])).rows.map((r) => r.allowed);
		assert.deepEqual(called, ["true", "true"], "both calls are recorded");
	} finally {
		await x.c.stop();
	}
});

test("G-54: control's port moves a ticket as the calling developer, and control's tick sends it back when its approved fix could not be merged, and ships it once a release the executor deployed carries its fix, and files the venture's failed image build", async () => {
	const entity = await world();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture V', 'operating')", [business, entity]);
	const { run, key, role } = await developerRun(entity, business);
	const gm = (await s.admin.query("select id from role where business = $1 and name = 'gm'", [business])).rows[0].id as string;
	const start = Date.parse("2026-12-09T15:00:00.000Z");
	const d = delivery({ pool: s.control, tasks: { open: async () => assert.fail("an S3 opens no P0 task") } as never, policy: OPERATING });
	const filed = await d.file({ entity, business, by: gm, kind: "bug", severity: "S3", breaks: [], summary: "The signup button does nothing", source: "support_case", found_by: "a case", evidence: { case: 1 }, key_result: null, at: at(start) });
	const ticket = (filed as { ticket: string }).ticket;
	assert.equal((await d.triage({ entity, ticket, by: gm, severity: "S3", breaks: [], owner: role, at: at(start) })).ok, true);
	const row = async () => (await s.admin.query("select state, claimed_by, released_in from ticket where id = $1", [ticket])).rows[0];
	const x = await stepped(entity, start);
	try {
		const move = async (record: Record<string, unknown>) => (await fetch(`${x.c.url}/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ run, key, tool: "submit", input: { record: { ...record, ticket } } }) })).json();
		assert.deepEqual(await move({ kind: "ticket.claim" }), { ok: true, result: { state: "in_progress", checkout_held: false } });
		assert.deepEqual(await move({ kind: "ticket.open_review", pull_request: "!4" }), { ok: true, result: { state: "in_review", checkout_held: false } });
		await x.tick(60_000);
		assert.deepEqual(await row(), { state: "in_review", claimed_by: role, released_in: null }, "no release carries the fix yet");
		// QA approves the fix, and the executor's merge is refused: the next tick gives it back to its developer.
		const qa = newId("role");
		await s.admin.query("insert into role values ($1, $2, 'qa')", [qa, business]);
		const approved = await d.reviewFix({ entity, ticket, by: qa, commit: "7".repeat(40), approved: true, notes: "the test fails without the fix", at: at(start) });
		await s.admin.query("insert into fix_review_merge values ($1, false, null, 'ci_not_green', 'the pipeline is failed: office:test failed', now())", [(approved as { review: string }).review]);
		await x.tick(60_000);
		assert.deepEqual(await row(), { state: "in_progress", claimed_by: role, released_in: null }, x.log.join("\n"));
		assert.deepEqual(await move({ kind: "ticket.open_review", pull_request: "!4" }), { ok: true, result: { state: "in_review", checkout_held: false } });
		const [release, commit] = [newId("action_request"), "0123456789abcdef0123456789abcdef01234567"];
		await s.admin.query("insert into action_request (id, task, requester, digest, action, state) select $1, r.task, $2, $3, $4, 'succeeded' from agent_run r where r.id = $5", [release, role, "0".repeat(64), { kind: "deploy.release", entity, business, commit, app: "pilot-web", image: "img", rollback: null, fixes: [ticket], expires_at: at(start) }, run]);
		await s.admin.query("insert into fix_merge (business, ticket, merge_request, release_commit, merge_commit, merged_at, fixed, read_at) values ($1, $2, 4, $3, $3, now(), true, now())", [business, ticket, commit]);
		await executorEvent(entity, business, "release.deployed", { action_request: release, business, app: "pilot-web", commit, revision: `pilot-web--${commit.slice(0, 12)}`, at: at(Date.now()) });
		await x.tick(60_000);
		assert.deepEqual(await row(), { state: "verifying", claimed_by: role, released_in: release }, x.log.join("\n"));
		// The next commit's image does not build.
		await s.admin.query("insert into ci_result (business, commit_sha, pipeline, status, green, jobs, read_at) values ($1, $2, 2, 'success', true, '[]', now())", [business, "8".repeat(40)]);
		await s.admin.query("insert into image_build (business, commit_sha, queued_at) values ($1, $2, now())", [business, "8".repeat(40)]);
		await s.admin.query("update image_build set state = 'failed', detail = 'no script named build', ended_at = now() where business = $1", [business]);
		await x.tick(60_000);
		assert.deepEqual((await s.admin.query("select source, severity, state from ticket where business = $1 and id <> $2", [business, ticket])).rows, [{ source: "image_build", severity: "S2", state: "new" }], x.log.join("\n"));
	} finally {
		await x.c.stop();
	}
});

// A run of an entity-wide role on a task of its own, with the key its tool calls carry.
async function officeRun(entity: LegalEntityId, title: string, type: string) {
	const role = (await s.admin.query("select min(id) as id from role where business is null and name = $1", [title])).rows[0].id as RoleId;
	const tty = (await s.admin.query("insert into task_type values ($1, $2, 'reviewer') on conflict (name) do update set name = excluded.name returning id", [newId("task_type"), type])).rows[0].id;
	const [task, run, key] = [newId("task"), newId("agent_run"), randomBytes(16).toString("hex")];
	await s.admin.query("insert into task (id, task_type, owner_role, deadline) values ($1, $2, $3, now() + interval '1 day')", [task, tty, role]);
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, '{query,submit,decide,report,propose_claim}')", [run, task, role, entity, createHash("sha256").update(key).digest("hex")]);
	return { run, key, role };
}
const toolOf = (url: string, r: { run: string; key: string }) => async (tool: string, input: object) =>
	(await fetch(`${url}/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ run: r.run, key: r.key, tool, input }) })).json() as Promise<{ ok: boolean; result?: unknown; refused?: string }>;

test("control's port takes a question and a wait, and its minute passes an overdue question up and reopens a task whose wait is over", async () => {
	const entity = await world();
	const start = Date.parse("2026-12-09T15:00:00.000Z");
	const x = await stepped(entity, start);
	try {
		const lead = await officeRun(entity, "platform_lead", "fixture.asks");
		const tool = toolOf(x.c.url, lead);
		const task = (await s.admin.query("select task from agent_run where id = $1", [lead.run])).rows[0].task;
		await s.admin.query("update agent_run set tools = '{consult,report}' where id = $1", [lead.run]);
		// A task outside every business belongs to the entity whose task.created opened it.
		await s.control.query("select append_event($1, 'task.created', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), '{}', $3, $4)", [newId("event"), entity, lead.role, task]);
		const asked = (await tool("consult", { to: "controller", question: "Is the runner's plan paid?" })) as { ok: boolean; message?: string; result: { consult: string } };
		assert.equal(asked.ok, true, asked.message);
		const q = asked.result.consult;
		assert.equal((await tool("report", { kind: "task.blocked", body: { waits_on: [q], reason: "the plan decides it" } })).ok, true);
		await s.admin.query("update agent_run set finished_at = now(), outcome = 'succeeded' where id = $1", [lead.run]);
		const row = async () => (await s.admin.query("select r.name, c.hop from consult c join role r on r.id = c.asked_to where c.id = $1", [q])).rows[0];
		const state = async () => (await s.admin.query("select state from task where id = $1", [task])).rows[0].state;
		await x.tick(60_000);
		assert.deepEqual([await row(), await state()], [{ name: "controller", hop: 1 }, "waiting"], x.log.join("\n"));
		await x.tick(86_400_000);
		assert.deepEqual(await row(), { name: "ceo", hop: 2 }, x.log.join("\n"));
		await x.tick(7 * 86_400_000);
		assert.equal(await state(), "open", x.log.join("\n"));
	} finally {
		await x.c.stop();
	}
});

test("control's minute opens the inbox task of a role a record waits on, its acceptance reads the record again, and the view answers it", async () => {
	const entity = await world();
	const start = Date.parse("2026-12-09T15:00:00.000Z");
	const x = await stepped(entity, start);
	try {
		const [lead, controller] = [await officeRun(entity, "platform_lead", "fixture.asks"), await officeRun(entity, "controller", "fixture.sits")];
		// The file's worlds share the company roles, so an earlier test's inbox task may still be this Controller's open one.
		await s.admin.query("update task set state = 'cancelled' where owner_role = $1 and state = 'open'", [controller.role]);
		const asked = newId("consult");
		await s.admin.query("insert into consult (id, entity, task, asked_by, asked_to, question, asked_at, due_at) select $1, $2, r.task, r.role, $4, 'Is the runner paid?', $5, $6 from agent_run r where r.id = $3", [asked, entity, lead.run, controller.role, at(start), at(start + 5 * 3_600_000)]);
		const tasks = async () => (await s.admin.query("select t.id, t.input from task t join task_type y on y.id = t.task_type where y.name = 'controller.inbox' and t.input -> 'items' ? $1", [asked])).rows;
		await x.tick(60_000);
		assert.deepEqual(await tasks(), [], x.log.join("\n"));
		await x.tick(15 * 60_000);
		const [task, more] = await tasks();
		assert.deepEqual([task?.input, more], [{ items: [asked] }, undefined], x.log.join("\n"));
		// A run of that task reads the question in its view, and its report is held to the record.
		const run = await officeRun(entity, "controller", "controller.inbox");
		await s.admin.query("update agent_run set task = $2 where id = $1", [run.run, task.id]);
		const seen = (await toolOf(x.c.url, run)("query", { view: "inbox" })) as { ok: boolean; result: { waiting: { item: string; question: { question: string } }[] } };
		assert.deepEqual(seen.result.waiting.map((w) => [w.item, w.question.question]), [[asked, "Is the runner paid?"]]);
		assert.equal((await toolOf(x.c.url, run)("report", { kind: "inbox.worked", body: { done: [asked], left: [] } }) as { ok: boolean }).ok, true);
		await s.admin.query("update agent_run set finished_at = $2, outcome = 'succeeded' where id = $1", [run.run, at(start + 16 * 60_000)]);
		await x.tick(60_000);
		const [judged] = (await s.admin.query("select payload from event where entity = $1 and type = 'task.judged' and payload ->> 'run' = $2", [entity, run.run])).rows;
		assert.deepEqual([judged?.payload.accepted, judged?.payload.reason], [false, `the report calls ${asked} done, and it still waits on this role`], x.log.join("\n"));
	} finally {
		await x.c.stop();
	}
});

test("an empty company gets from no objective to its first idea: the CEO proposes, the owner approves, the CEO staffs Research, the Research lead hires and plans, and a creative's card waits on the lead", async () => {
	const entity = await world();
	const start = Date.parse("2026-12-09T15:00:00.000Z");
	const x = await stepped(entity, start, { keys: { ...keys, console: "console-key-a" } });
	try {
		const quarter = "2027-03-31T00:00:00.000Z";
		const route = "claude-objective";
		await s.admin.query("insert into plan_account (id, tool, route_order) select $1, 'claude-code', coalesce(max(route_order), 0) + 1 from plan_account", [route]);
		// The file's worlds share the company roles, so an earlier test's inbox task may still be one of theirs.
		await s.admin.query("update task set state = 'cancelled' where state = 'open' and business is null");
		type Session = { task: string; items: string[]; tool: ReturnType<typeof toolOf>; end(kind: string, body: object): Promise<void> };
		let clock = start;
		const tick = async (ms: number) => ((clock += ms), await x.tick(ms));
		// The session of the role's open task of a type, as the runner starts it, and its end with the type's report.
		const session = async (type: string): Promise<Session> => {
			const [task] = (await s.admin.query("select t.id, t.input, t.owner_role from task t join task_type y on y.id = t.task_type where y.name = $1 and t.state = 'open'", [type])).rows;
			assert.ok(task, `an open ${type} task: ${x.log.join("\n")}`);
			const run = { run: newId("agent_run"), key: randomBytes(16).toString("hex") };
			await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools, started_at) values ($1, $2, $3, $4, $5, false, $6, $7)", [run.run, task.id, task.owner_role, entity, createHash("sha256").update(run.key).digest("hex"), loadTaskTypes().types.get(type)!.tools, at(clock)]);
			const tool = toolOf(x.c.url, run);
			return {
				task: task.id,
				items: task.input.items,
				tool,
				end: async (kind, body) => {
					const r = await tool("report", { kind, body });
					assert.equal(r.ok, true, JSON.stringify(r));
					await s.admin.query("update agent_run set finished_at = $2, outcome = 'succeeded' where id = $1", [run.run, at(clock + 30_000)]);
					await tick(60_000);
				},
			};
		};
		const did = async (y: Session, tool: string, input: object): Promise<any> => {
			const r = await y.tool(tool, input);
			assert.equal(r.ok, true, JSON.stringify(r));
			return r.result;
		};
		const settled = (y: Session) => y.end("inbox.worked", { done: y.items, left: [] });
		const result = async (metric: string, objective: string) => (await s.admin.query("select id from key_result where objective = $1 and metric = $2", [objective, metric])).rows[0].id as string;

		// The CEO is asked first, and alone.
		await tick(60_000);
		await tick(15 * 60_000);
		const first = await session("ceo.inbox");
		assert.deepEqual(first.items, [`${entity}/company`]);
		assert.match((await did(first, "query", { view: "inbox" })).how["objective.missing"], /objective\.propose/);
		const { metrics } = await did(first, "query", { view: "objectives" });
		assert.deepEqual(metrics.find((m: { metric: string }) => m.metric === "research.ideas_advanced")?.unit, "count");
		const goal = (await did(first, "submit", { record: { kind: "objective.propose", statement: "Find a venture strangers pay", deadline: quarter, key_results: [{ metric: "research.hypotheses_settled", baseline: 0, target: 6, deadline: quarter }] } })).objective as string;
		await settled(first);
		// Nobody below the CEO is asked while the draft waits on the owner, who approves it in the console.
		await tick(16 * 60_000);
		assert.deepEqual((await s.admin.query("select item from inbox_item where entity = $1 and settled_at is null", [entity])).rows, []);
		const by = { id: "sess-owner-a", oid: "owner-object-a", signed_in_at: at(clock) };
		const post = async (args: object) => (await fetch(`${x.c.url}/console/objectives.decide`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer console-key-a" }, body: JSON.stringify({ session: by, args }) })).json();
		assert.deepEqual(await post({ objective: goal, outcome: "approved", reason: "", at: at(clock) }), { ok: true });

		// Then the CEO staffs Research, whose lead sets its own objective.
		await tick(60_000);
		await tick(15 * 60_000);
		const second = await session("ceo.inbox");
		assert.deepEqual(second.items, [goal]);
		const { routes } = await did(second, "query", { view: "staffing" });
		assert.deepEqual(routes.find((r: { route: string }) => r.route === route), { route, tool: "claude-code", billing: "plan", workers_share_bps: 1_750, unassigned_bps: 1_750 });
		await did(second, "submit", { record: { kind: "staffing.assign", department: "research", route, amount_bps: 1_000 } });
		assert.equal((await did(second, "query", { view: "staffing" })).routes.find((r: { route: string }) => r.route === route).unassigned_bps, 750);
		const lead = await session("research.inbox");
		assert.deepEqual(lead.items, [`${entity}/research`]);
		const month = "2027-01-15T00:00:00.000Z";
		const aim = (await did(lead, "submit", { record: { kind: "objective.propose", parent: goal, statement: "Fill the pipeline with testable ideas", deadline: month, key_results: [{ metric: "research.ideas_advanced", baseline: 0, target: 12, deadline: month }] } })).objective as string;
		await settled(lead);
		await did(second, "decide", { request: aim, decision: { outcome: "approved" } });
		await settled(second);

		// The lead hires a creative and plans its first task, on the department's own key result.
		await tick(16 * 60_000);
		const work = await session("research.inbox");
		assert.deepEqual(work.items, [aim]);
		await did(work, "submit", { record: { kind: "staffing.hire", skill: "creative", task_types: ["research.idea_card"], route, allowance_bps: 200 } });
		const creative = (await did(work, "query", { view: "staffing" })).workers[0].role as string;
		await did(work, "submit", { record: { kind: "task.plan", type: "research.idea_card", business: null, owner: creative, key_result: await result("research.ideas_advanced", aim), input: { lens: "a manual service agents could automate" }, deadline: at(clock + 2 * 86_400_000) } });
		await settled(work);
		const card = await session("research.idea_card");
		await card.end("research.idea_cards", { cards: [{ buyer: "Dental offices with one front desk", problem: "Insurance claims are refiled by hand", offer: "Claims refiled overnight", why_now: "Payers opened their portals to programs", evidence: ["web_00000000000000000000000001"], lens: "a manual service agents could automate" }], dropped: [] });

		// The card is an idea in Source, and moving it is the lead's next work. Each notice of an approval was told once.
		const [idea] = (await s.admin.query("select id, stage from idea where entity = $1", [entity])).rows;
		assert.equal(idea?.stage, "source", x.log.join("\n"));
		await tick(60_000);
		assert.deepEqual((await s.admin.query("select r.name, i.kind, i.item from inbox_item i join role r on r.id = i.role where i.entity = $1 and i.settled_at is null and i.kind <> 'objective.missing'", [entity])).rows, [{ name: "research_lead", kind: "idea.next", item: `${idea.id}/source` }]);
	} finally {
		await x.c.stop();
	}
});

// Every table's rows, by count and content, but the event log, whose rows a trial does add.
async function everything(): Promise<Record<string, string>> {
	const tables = (await s.admin.query("select tablename as t from pg_tables where schemaname = 'public' and tablename not in ('event', 'chain_head', 'trial_result', 'agent_run') order by 1")).rows.map((r) => r.t as string);
	const out: Record<string, string> = {};
	for (const t of tables) out[t] = Object.values((await s.admin.query(`select count(*)::int as n, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from ${t} x`)).rows[0]).join(" ");
	return out;
}

test("a trial works through control's port as a real session does, each call on what its earlier ones wrote, and leaves the records and the brain as they were, and control records what its result came to", async () => {
	const entity = await world();
	const start = Date.parse("2026-12-09T15:00:00.000Z");
	const dir = mkdtempSync(join(tmpdir(), "control-trial-"));
	const worker = { sync: async () => undefined, search: async () => ({ commit: null, hits: [] }), rebuild: async () => ({ commit: null, scopes: {} }) };
	const brain = brainCycles({ entity, dir: join(dir, "brain.git"), worker, bundles: bundleDir(join(dir, "bundles"), () => new Date()), at: () => at(Date.now()) });
	const blobs = new Map<string, Buffer>();
	const store = { get: async (c: string, name: string) => blobs.get(`${c}/${name}`) ?? null } as unknown as NonNullable<ControlDeps["transcripts"]>;
	const x = await stepped(entity, start, { brain, transcripts: store });
	try {
		await s.admin.query("update task set state = 'cancelled' where state = 'open' and business is null");
		await x.tick(60_000);
		await x.tick(15 * 60_000);
		const [task] = (await s.admin.query("select t.id, t.owner_role as role from task t join task_type y on y.id = t.task_type where y.name = 'ceo.inbox' and t.state = 'open'")).rows;
		assert.ok(task, x.log.join("\n"));
		const head = () => execFileSync("git", ["-C", join(dir, "brain.git"), "rev-parse", "main"], { encoding: "utf8" });
		// A session on the task, as the runner starts it.
		const session = async (trial: boolean, of = task as { id: string; role: string }, version = "7") => {
			const run = { run: newId("agent_run"), key: randomBytes(16).toString("hex") };
			await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools, evaluation_key, trial) values ($1, $2, $3, $4, $5, false, $6, $7, $8)", [run.run, of.id, of.role, entity, createHash("sha256").update(run.key).digest("hex"), ["query", "submit", "decide", "report", "consult", "propose_claim"], version.repeat(64), trial]);
			const tool = toolOf(x.c.url, run);
			return {
				run: run.run,
				tool,
				does: async (name: string, input: object): Promise<any> => {
					const r = await tool(name, input);
					assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
					return r.result;
				},
				results: async () => (await s.admin.query("select accepted, reason from trial_result where run = $1 order by n", [run.run])).rows,
				end: () => s.admin.query("update agent_run set finished_at = now(), outcome = 'succeeded' where id = $1", [run.run]),
			};
		};
		const calls = async (run: string) => (await s.admin.query("select type, payload from event where payload ->> 'run' = $1 and type like 'agent.tool%' order by seq", [run])).rows;
		const goal = { kind: "objective.propose", statement: "Find a venture strangers pay", deadline: "2027-03-31T00:00:00.000Z", key_results: [{ metric: "research.hypotheses_settled", baseline: 0, target: 6, deadline: "2027-03-31T00:00:00.000Z" }] };
		const claim = { path: "portfolio/trial.md", scope: "portfolio", title: "A trial leaves nothing", description: "A trial leaves nothing.", kind: "other", data_class: "business_internal", source: `evt_${"0".repeat(26)}`, observed_at: new Date().toISOString().slice(0, 10), confidence: "high", review_by: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10), body: "# A trial leaves nothing\n\nIts calls are rolled back.\n" };
		const worked = { kind: "inbox.worked", body: { done: [`${entity}/company`], left: [] } };

		const [before, tip] = [await everything(), head()];
		const trial = await session(true);
		// It says its item is done before it did it, as the records show.
		await trial.does("report", worked);
		const { objective } = await trial.does("submit", { record: goal });
		// Each later call sees it, under the id the session was told.
		const seen = async () => (await trial.does("query", { view: "objectives" })).objectives.map((o: { objective: string; statement: string }) => [o.objective, o.statement]);
		assert.deepEqual([await seen(), await seen()], [[[objective, goal.statement]], [[objective, goal.statement]]]);
		const proposed = await trial.does("propose_claim", claim);
		assert.equal((await trial.does("query", { view: "claims", claim: proposed.claim, historical: true })).claim.title, claim.title);
		assert.equal((await trial.tool("propose_claim", claim)).ok, false, "its own claim holds the path");
		const second = await trial.does("propose_claim", { ...claim, path: "portfolio/trial-b.md", title: "A second claim" });
		assert.equal((await trial.does("query", { view: "claims", claim: second.claim, historical: true })).claim.title, "A second claim");
		await trial.does("report", worked);
		await trial.end();
		assert.deepEqual(await everything(), before, "no table holds what it did");
		assert.equal(head(), tip, "nor does the brain");
		assert.deepEqual(await trial.results(), [
			{ accepted: false, reason: `the report calls ${entity}/company done, and it still waits on this role` },
			...Array(3).fill({ accepted: true, reason: null }),
			{ accepted: true, reason: null },
		], "its result is judged on what it did by then, again after each write");
		const trail = await calls(trial.run);
		assert.deepEqual([trail.filter((e) => e.type === "agent.tool_called").length, trail.filter((e) => e.type === "agent.tool_answered").length], [10, 10]);
		assert.ok(trail.filter((e) => e.type === "agent.tool_called").every((e) => e.payload.trial === true && e.payload.allowed === true));

		// The task is still due, and the real session after it does the same for good.
		assert.equal((await s.admin.query("select state from task where id = $1", [task.id])).rows[0].state, "open");
		const real = await session(false);
		const kept = await real.does("submit", { record: goal });
		await real.does("report", worked);
		await real.end();
		assert.deepEqual((await s.admin.query("select id from objective where entity = $1", [entity])).rows, [{ id: kept.objective }]);
		assert.deepEqual(await real.results(), []);
		assert.ok((await calls(real.run)).every((e) => e.payload.trial === undefined));

		// A question ends a trial as it ends a real session, and nobody is asked.
		const [asker, asked] = [await session(true), await everything()];
		const { consult } = await asker.does("consult", { to: "controller", question: "Is there cash for it?" });
		await asker.does("report", { kind: "task.blocked", body: { waits_on: [consult], reason: "the plan decides it" } });
		assert.equal((await asker.tool("report", { kind: "inbox.worked", body: { done: 1 } })).ok, false, "a report its schema refuses is refused");
		// Its run's name alone opens nothing.
		assert.equal((await toolOf(x.c.url, { run: asker.run, key: "0".repeat(32) })("query", { view: "task" })).refused, "bad_key");
		await asker.end();
		assert.deepEqual([await everything(), await asker.results()], [asked, [{ accepted: true, reason: null }]]);
		// Its key opens nothing once it ended.
		assert.equal((await asker.tool("query", { view: "task" })).refused, "run_finished");

		// A session record it read stays on record as read.
		const read = await officeRun(entity, "compliance", "fixture.reads");
		await s.admin.query("update agent_run set finished_at = now(), outcome = 'succeeded' where id = $1", [read.run]);
		const cited = await officeRun(entity, "platform_lead", "fixture.cited");
		await s.admin.query("update agent_run set finished_at = now(), transcript_sha256 = $2 where id = $1", [cited.run, "f".repeat(64)]);
		blobs.set(`runs/transcripts/${cited.run}.jsonl`, Buffer.from('{"type":"result"}\n'));
		const business = newId("business");
		await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Cited')", [business, entity]);
		const [reads] = (await s.admin.query("select task as id, role from agent_run where id = $1", [read.run])).rows;
		const [reader, unread] = [await session(true, reads, "8"), await everything()];
		const opened = await reader.does("submit", { record: { kind: "case.open", business, reason: "a claim in an advert", activity: "advertising", authorities: ["ftc_act_5"], review_on: "2027-02-01" } });
		await reader.does("submit", { record: { kind: "transcript.hold", run: cited.run, reason: "the advert's draft", case: opened.case } });
		assert.equal((await reader.does("query", { view: "transcript", run: cited.run, reason: "the advert's draft" })).text.value, '{"type":"result"}\n');
		await reader.end();
		assert.deepEqual(await everything(), unread);
		const views = (await s.admin.query("select actor, payload from event where entity = $1 and type = 'transcript.viewed'", [entity])).rows;
		assert.deepEqual(views.map((v) => [v.payload.run, v.payload.reader]), [[cited.run, read.role]]);

		// Three accepted trials pass the version's shadow at control's next pass, and three rejected fail another's. The
		// watchdog then tells the Platform lead and the owner that the type's work waits, until a newer version has a record.
		const stage = async (key: string) => (await s.admin.query("select stage, passed, cases from evaluation where key_sha256 = $1 and stage <> 'replay'", [key.repeat(64)])).rows;
		const replayed = (key: string) => s.control.query("insert into evaluation (id, subject, key_sha256, stage, passed, recorded_at) values ($1, 'ceo.inbox', $2, 'replay', true, now())", [newId("evaluation"), key.repeat(64)]);
		const stopped = async () => (await s.admin.query("select payload ->> 'key' as key, payload ->> 'state' as state from event where entity = $1 and type = 'watchdog.alert' and payload ->> 'key' like 'evaluations/%' order by seq", [entity])).rows.map((r) => [r.key, r.state]);
		await s.admin.query("update task set state = 'open' where id = $1", [task.id]);
		for (const version of ["7", "9"]) await replayed(version);
		for (let n = 0; n < 3; n++) {
			const worse = await session(true, task, "9");
			await worse.does("report", { kind: "inbox.worked", body: { done: [], left: [] } });
			await worse.end();
		}
		await x.tick(60_000);
		assert.deepEqual([await stage("7"), await stage("9")], [[], [{ stage: "shadow", passed: false, cases: 3 }]], x.log.join("\n"));
		await x.watch();
		assert.deepEqual(await stopped(), [["evaluations/ceo.inbox/shadow/999999999999", "open"]]);
		const third = await session(true);
		await third.does("report", worked);
		await third.end();
		await x.tick(60_000);
		assert.deepEqual(await stage("7"), [{ stage: "shadow", passed: true, cases: 3 }], x.log.join("\n"));
		assert.ok(x.log.some((l) => l.includes("ceo.inbox's shadow failed on 3 trials")) && x.log.some((l) => l.includes("ceo.inbox's shadow passed on 3 trials")), x.log.join("\n"));
		await x.watch();
		assert.deepEqual(await stopped(), ["open", "cleared"].map((state) => ["evaluations/ceo.inbox/shadow/999999999999", state]));
	} finally {
		await x.c.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("control's minute reserves each plan the board approved and runs on each teardown its GM started, and logs a refusal once", async () => {
	const entity = await world();
	const x = await stepped(entity, Date.parse("2026-12-09T15:00:00.000Z"));
	try {
		const business = newId("business");
		await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Quiet Hours')", [business, entity]);
		const run = await officeRun(entity, "platform_lead", "fixture.asks");
		const task = (await s.admin.query("select task from agent_run where id = $1", [run.run])).rows[0].task;
		const [plan, request, prov, gm] = [newId("change_plan"), newId("action_request"), newId("provisioning_plan"), newId("role")];
		await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
		// A plan that costs nothing, and a teardown of a venture that does not wind down, which is refused each minute.
		const body = { entity, business, expires_at: "2026-12-20T00:00:00.000Z" };
		await s.admin.query("insert into change_plan (id, business, requester, entity, digest, body, state, submitted_at) values ($1, $2, $3, $4, $5, $6, 'approved', now())", [plan, business, run.role, entity, "a".repeat(64), body]);
		await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'approved')", [request, task, run.role, "b".repeat(64), { kind: "infra.change", entity, business, plan, plan_digest: "a".repeat(64), amount_cents: 0, expires_at: "2026-12-20T00:00:00.000Z" }]);
		await s.admin.query("insert into provisioning_plan (id, business, entity, label, body, state, accepted_at, teardown_task) values ($1, $2, $3, 'launch', $4, 'tearing_down', now(), $5)", [prov, business, entity, { steps: [{ id: "repo", kind: "configure", needs: [] }] }, task]);
		await s.admin.query("insert into provisioning_step (plan, step, kind, owner_role, state) values ($1, 'repo', 'configure', $2, 'pending')", [prov, gm]);
		// A card change both titles approved, which the owner makes by hand: the same item each minute.
		const card = newId("action_request");
		await s.admin.query("insert into action_request (id, task, requester, digest, action, state) values ($1, $2, $3, $4, $5, 'ready')", [card, task, run.role, "c".repeat(64), { kind: "card.unfreeze", entity, card: "company card", expires_at: "2026-12-20T00:00:00.000Z" }]);
		await x.tick(60_000);
		await x.tick(60_000);
		assert.equal(x.log.filter((l) => l.includes(card) && l.includes("owner_exception")).length, 1, x.log.join("\n"));
		assert.equal((await s.admin.query("select state from change_plan where id = $1", [plan])).rows[0].state, "reserved", x.log.join("\n"));
		assert.deepEqual(x.log.filter((l) => l.includes(prov)), [`control: teardown ${prov} was refused not_winding_down`]);
	} finally {
		await x.c.stop();
	}
});

test("control pulls the bank feed on its cycle, an unexplained line opens the Controller's P0 task at the next tick, and the Controller's decide on control's port clears it", async () => {
	const entity = await world();
	const cash = async () => Number((await s.admin.query("select cleared_cents from treasury where entity = $1", [entity])).rows[0].cleared_cents);
	const opening = await cash();
	const run = async () => (await s.admin.query("select planned_at, state, output from cycle_run where entity = $1 and loop = 'bank.feed' order by planned_at", [entity])).rows.map((r) => [(r.planned_at as Date).toISOString(), r.state, r.output]);
	const statement = { ok: true as const, bank: "mercury", balance_cents: 500_00, transactions: [{ id: "txn-1", posted_at: at(Date.parse("2026-12-08T15:00:00.000Z")), amount_cents: 500_00, description: "Example Owner" }] };
	let reads = 0;
	const x = await stepped(entity, Date.parse("2026-12-09T15:59:30.000Z"), { ports: { ...fakePorts, bankFeed: async () => (reads++, statement) } });
	const tasks = async () => (await s.admin.query("select t.id, t.owner_role, t.priority, t.input from task t join task_type y on y.id = t.task_type where y.name = 'controller.suspense' and t.input ? 'newest' and exists (select from event e where e.entity = $1 and e.type = 'task.created' and e.payload ->> 'task' = t.id)", [entity])).rows;
	try {
		assert.equal(reads, 0, "the next pull is at 16:00");
		await x.tick(60_000);
		assert.deepEqual(await run(), [["2026-12-09T16:00:00.000Z", "completed", { read: true, lines: 1, matched: 0, suspense: 1, balance_cents: 500_00 }]], x.log.join("\n"));
		await x.tick(60_000);
		const [task, more] = await tasks();
		const item = (await s.admin.query("select key from statement_line where entity = $1", [entity])).rows[0].key;
		const controller = await officeRun(entity, "controller", "controller.suspense");
		assert.deepEqual([task?.owner_role, task?.priority, task?.input, more], [controller.role, "P0", { newest: item, day: "2026-12-09", lines: 1 }, undefined], x.log.join("\n"));
		assert.equal(reads, 1, "one pull a cycle");
		const tool = toolOf(x.c.url, controller);
		const view = await tool("query", { view: "suspense" });
		assert.deepEqual([(view.result as { items: { item: string }[] }).items.map((i) => i.item), (view.result as { owner_deposit: string }).owner_deposit], [[item], "as the charter says for O-1"]);
		assert.equal(await cash(), opening);
		assert.deepEqual(await tool("decide", { request: item, decision: { outcome: "cleared", account: "3000" } }), { ok: true, result: { item, cleared: true } });
		assert.equal(await cash(), opening + 500_00);
	} finally {
		await x.c.stop();
	}
});

test("control's minute holds the month's cap for runs on an API key, and the daily reconcile books what they cost the day before", async () => {
	const entity = await world();
	await s.admin.query("insert into policy_version values ($1, $2, 2, $3, 'fixture')", [newId("policy_version"), entity, { ...(vectors.policy as object), paid_inference_overage_cents_per_month: 20_00 }]);
	assert.equal((await treasury(s.control, entity).post({ type: "deposit.cleared", id: newId("event") as never, amount: 1_000_00, at: at(Date.parse("2026-12-08T12:00:00.000Z")) })).kind, "applied");
	const account = `key-${entity.slice(-6).toLowerCase()}`;
	await s.admin.query("insert into plan_account (id, tool, route_order, billing) values ($1, 'claude-code', 900, 'api_key')", [account]);
	const { run } = await officeRun(entity, "controller", "fixture.spends");
	await s.admin.query("update agent_run set started_at = '2026-12-09T19:00Z', finished_at = '2026-12-09T20:00Z' where id = $1", [run]);
	await s.admin.query("insert into plan_usage (run, account, priority, estimate_bps, used_bps, ceiling_micros, cost_micros, reserved_at) values ($1, $2, 'P1', 10, 10, 5000000, 1500000, '2026-12-09T19:00Z')", [run, account]);
	const spent = async () => (await s.admin.query("select p.account, p.amount_cents::int as n, to_char(j.effective_on, 'YYYY-MM-DD') as on from journal_entry j join posting p on p.entry = j.id where j.entity = $1 and p.account in ('5300', '2400') order by p.line", [entity])).rows.map((r) => [r.account, r.n, r.on]);
	// The daily reconcile runs at local midnight, 07:00 UTC.
	const x = await stepped(entity, Date.parse("2026-12-10T06:59:30.000Z"));
	try {
		const held = await s.admin.query("select o.amount_cents::int as n, b.cap_cents::int as cap from obligation o join inference_budget b on b.entity = o.entity where o.entity = $1 and o.kind = 'inference' and o.closed_at is null", [entity]);
		assert.deepEqual(held.rows, [{ n: 20_00, cap: 20_00 }], x.log.join("\n"));
		assert.deepEqual(await spent(), []);
		await x.tick(60_000);
		assert.deepEqual(await spent(), [["5300", 1_50, "2026-12-09"], ["2400", -1_50, "2026-12-09"]], x.log.join("\n"));
	} finally {
		await x.c.stop();
		await s.admin.query("delete from plan_usage where account = $1", [account]);
		await s.admin.query("delete from plan_account where id = $1", [account]);
	}
});

test("control's port reads a session to the role whose case cites it, from the transcript store, and the daily case review ends the hold of a decided case", async () => {
	const entity = await world();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Cited')", [business, entity]);
	const blobs = new Map<string, Buffer>();
	const store = { get: async (c: string, name: string) => blobs.get(`${c}/${name}`) ?? null } as unknown as NonNullable<ControlDeps["transcripts"]>;
	// Local midnight, when the case review runs, is 07:00 UTC.
	const x = await stepped(entity, Date.parse("2026-12-10T06:59:30.000Z"), { transcripts: store });
	try {
		const session = await officeRun(entity, "platform_lead", "fixture.cited");
		await s.admin.query("update agent_run set finished_at = now(), transcript_sha256 = $2 where id = $1", [session.run, "f".repeat(64)]);
		blobs.set(`runs/transcripts/${session.run}.jsonl`, Buffer.from('{"type":"result"}\n'));
		const tool = toolOf(x.c.url, await officeRun(entity, "compliance", "fixture.reads"));
		const facts = { reason: "a claim in an advert", activity: "advertising", authorities: ["ftc_act_5"], review_on: "2027-02-01" };
		const opened = (await tool("submit", { record: { kind: "case.open", business, ...facts } })) as { result: { case: string } };
		const ask = { view: "transcript", run: session.run, reason: "the advert's draft" };
		assert.equal((await tool("query", ask)).refused, "not_permitted");
		assert.equal((await tool("submit", { record: { kind: "transcript.hold", run: session.run, reason: ask.reason, case: opened.result.case } })).ok, true);
		assert.deepEqual(((await tool("query", ask)).result as { text: unknown }).text, { label: "untrusted", value: '{"type":"result"}\n' });
		await s.admin.query("update compliance_case set state = 'decided' where id = $1", [opened.result.case]);
		const released = async () => (await s.admin.query("select count(*)::int as n from event where entity = $1 and type = 'transcript.released' and payload ->> 'run' = $2", [entity, session.run])).rows[0].n;
		assert.equal(await released(), 0);
		await x.tick(60_000);
		assert.equal(await released(), 1, x.log.join("\n"));
	} finally {
		await x.c.stop();
	}
});

test("G-18: the CEO's weekly capital review changes an owner-capital limit through control's port", async () => {
	const entity = await world();
	const x = await stepped(entity, Date.parse("2026-12-09T15:00:00.000Z"));
	try {
		const ceo = toolOf(x.c.url, await officeRun(entity, "ceo", "ceo.capital_review"));
		const r = await ceo("submit", { record: { kind: "owner_capital.limit", field: "downside_limit_cents", value: 200_00, reason: "Two ventures share the week's cash." } });
		assert.equal(r.ok, true, JSON.stringify(r));
		const set = (await s.admin.query("select payload from event where entity = $1 and type = 'owner_capital.limit_set'", [entity])).rows;
		assert.deepEqual(set.map((e) => [e.payload.field, e.payload.value]), [["downside_limit_cents", 200_00]]);
	} finally {
		await x.c.stop();
	}
});

test("control's port answers the views its policy, treasury, library and brain hold, and refuses one the run's role does not read", async () => {
	const entity = await world();
	const dir = mkdtempSync(join(tmpdir(), "control-reads-"));
	const worker = { sync: async () => undefined, search: async () => ({ commit: null, hits: [] }), rebuild: async () => ({ commit: null, scopes: {} }) };
	const brain = brainCycles({ entity, dir: join(dir, "brain.git"), worker, bundles: bundleDir(join(dir, "bundles"), () => new Date()), at: () => at(Date.parse("2026-12-09T15:00:00.000Z")) });
	const x = await stepped(entity, Date.parse("2026-12-09T15:00:00.000Z"), { brain });
	try {
		const r = await officeRun(entity, "ceo", "ceo.capital_review");
		const ceo = toolOf(x.c.url, r);
		const read = async (view: string, ask: object = {}) => {
			const answer = await ceo("query", { view, ...ask });
			assert.equal(answer.ok, true, `${view}: ${JSON.stringify(answer)}`);
			return answer.result as Record<string, unknown>;
		};
		assert.deepEqual((await read("pipeline")).limits, OPERATING.loop.wip);
		assert.equal(typeof (await read("treasury")).free_cash_cents, "number");
		await read("library", { kind: "legal", search: "refund terms" });
		assert.equal((await s.admin.query("select count(*)::integer as n from library_search where run = $1", [r.run])).rows[0].n, 1, "the search is logged under the run");
		assert.match(String(await read("claims", { dir: "portfolio" })), /^# portfolio\n[^]*None current\.\n$/);
		assert.deepEqual((await read("change_plan")).change_plans, []);
		assert.equal((await ceo("query", { view: "close" })).refused, "not_yours");
	} finally {
		await x.c.stop();
	}
});

test("the runner's request for a live task holds the policy's limits, the brain's index, the records that wait on the role and each route's room", async () => {
	const entity = await world();
	const t = Date.parse("2026-12-09T15:00:00.000Z");
	const dir = mkdtempSync(join(tmpdir(), "control-briefs-"));
	const worker = { sync: async () => undefined, search: async () => ({ commit: null, hits: [] }), rebuild: async () => ({ commit: null, scopes: {} }) };
	const brain = brainCycles({ entity, dir: join(dir, "brain.git"), worker, bundles: bundleDir(join(dir, "bundles"), () => new Date()), at: () => at(t) });
	const x = await stepped(entity, t, { brain });
	try {
		const ceo = (await s.admin.query("select min(id) as id from role where business is null and name = 'ceo'")).rows[0].id;
		const task = newId("task");
		await s.admin.query("insert into task (id, task_type, owner_role, input, state, priority, deadline) select $1, id, $2, $3, 'open', 'P1', $4 from task_type where name = 'ceo.inbox'", [task, ceo, { items: [] }, at(t + 86_400_000)]);
		await s.control.query("select append_event($1, 'task.created', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), '{}', null, $3)", [newId("event"), entity, task]);
		const business = newId("business");
		await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Quiet Hours', 'incubating')", [business, entity]);
		const objective = newId("objective");
		await s.admin.query("insert into objective (id, entity, level, business, statement, owner_role, deadline, proposed_at) values ($1, $2, 'venture', $3, 'first ten orders', $4, $5, $6)", [objective, entity, business, ceo, at(t + 30 * 86_400_000), at(t)]);
		await s.admin.query("insert into plan_account (id, tool, route_order, used_bps, week_resets_at, reported_at) values ('claude-brief', 'claude-code', 9101, 1200, $1, $2) on conflict (id) do nothing", [at(t + 86_400_000), at(t)]);
		const r = await fetch(`${x.c.url}/runner/request`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${INTERNAL}` }, body: JSON.stringify({ task }) });
		const answer = (await r.json()) as { ok?: false; reason?: string; prompt: string };
		assert.equal(answer.ok, undefined, JSON.stringify(answer));
		for (const part of ["## Policy in force (pol_", '"single_action_limits":{', '"wip":{', "The index of portfolio:", objective, '"route":"claude-brief","state":"active","used_bps":1200']) assert.ok(answer.prompt.includes(part), `${part} in ${answer.prompt.slice(-3000)}`);
		assert.ok(!answer.prompt.includes('"watchdog":{"p0_ceo_hours"'), "how control works is not the agent's to plan by");
	} finally {
		await x.c.stop();
	}
});

test("control imports the memo folder's files as the Research lead when it starts and before the weekly research review, once each, and a memo it refuses is logged", async () => {
	const entity = await world();
	const dir = mkdtempSync(join(tmpdir(), "control-memos-"));
	const memos = new URL("../../../research/", import.meta.url);
	for (const f of ["grant-prospect-research.md", "merchant-feed-repair.md"]) writeFileSync(join(dir, f), readFileSync(new URL(f, memos)));
	writeFileSync(join(dir, "half.md"), "# Half a memo\n");
	writeFileSync(join(dir, "README.md"), "# Not a memo\n");
	const lead = (await s.admin.query("select min(id) as id from role where business is null and name = 'research_lead'")).rows[0].id;
	const imported = async () => (await s.admin.query("select actor, payload ->> 'source' as source from event where entity = $1 and type = 'idea.filed' order by seq", [entity])).rows;
	const want = ["research/grant-prospect-research.md", "research/merchant-feed-repair.md"].map((source) => ({ actor: `${lead}@office_control`, source }));
	for (const [start, line] of [["the first", /imported 2 research memos, 0 wait for room in Screen, research\/half\.md was refused /], ["the second", /imported 0 research memos/]] as const) {
		const x = await stepped(entity, Date.parse("2026-12-09T15:00:00.000Z"), { memos: dir });
		await x.c.stop();
		assert.deepEqual(await imported(), want, `${start} start`);
		assert.ok(x.log.some((l) => line.test(l)), x.log.join("\n"));
	}
	// A memo that lands while control runs waits for Monday 09:00's review.
	const x = await stepped(entity, zoned("2026-12-14", "08:58", TZ), { memos: dir });
	try {
		writeFileSync(join(dir, "website-chatbot.md"), readFileSync(new URL("website-chatbot.md", memos)));
		await x.tick(60_000);
		assert.deepEqual(await imported(), want);
		await x.tick(60_000);
		assert.deepEqual((await imported()).map((m) => m.source), [...want.map((m) => m.source), "research/website-chatbot.md"], x.log.join("\n"));
	} finally {
		await x.c.stop();
	}
});

test("control's entry files the stack's shipped templates once as the Platform lead, for an infra reviewer, and its log names each owner's setting a template still lacks", async () => {
	const entity = await world();
	const lead = (await s.admin.query("select min(id) as id from role where business is null and name = 'platform_lead'")).rows[0].id;
	const held = async () => (await s.admin.query("select i.name, v.version, v.status, v.author from library_item i join library_version v on v.item = i.id where i.entity = $1 order by i.name", [entity])).rows;
	const want = ["runner-job", "venture-app", "venture-dns-zone", "venture-domain"].map((name) => ({ name, version: "1.0.0", status: "draft", author: lead }));
	for (const line of [/filed venture-app@1\.0\.0, venture-dns-zone@1\.0\.0, venture-domain@1\.0\.0, runner-job@1\.0\.0 in the library as the Platform lead/, null]) {
		const x = await stepped(entity, Date.parse("2026-12-09T15:00:00.000Z"), { stack: true });
		await x.c.stop();
		assert.deepEqual(await held(), want);
		assert.equal(x.log.some((l) => (line ?? /in the library as the Platform lead/).test(l)), line !== null, x.log.join("\n"));
		assert.ok(!x.log.some((l) => /refused the shipped template/.test(l)), "a version the library holds is not sent again");
		assert.ok(x.c.findings.some((f) => f.startsWith("template runner-job: GITLAB_VM, GITLAB_LOCATION, CI_IMAGE, CI_IDENTITY_ID, KEY_VAULT_URL unset")), x.c.findings.join("\n"));
	}
	const other = await world();
	const no = await fileStack({ pool: s.control, entity: other, library: { submit: async () => ({ ok: false, reason: "scan" }) as never }, role: lead, at: at(Date.parse("2026-12-09T15:00:00.000Z")) });
	assert.deepEqual([no.filed, no.refused.length, no.refused[0]], [[], 4, "venture-app@1.0.0: scan"]);
});

test("control's daily pass at 07:00 stores each registered metric's reading, and the brain's rebuild and sweep run on their cycles", async () => {
	const entity = await world();
	const dir = mkdtempSync(join(tmpdir(), "control-brain-"));
	const worker = { sync: async () => undefined, search: async () => ({ commit: null, hits: [] }), rebuild: async () => ({ commit: "a".repeat(40), scopes: { portfolio: { chunks: 3, seconds: 3_660, p95_ms: 12 } } }) };
	const brain = brainCycles({ entity, dir: join(dir, "brain.git"), worker, bundles: bundleDir(join(dir, "bundles"), () => new Date()), at: () => at(Date.parse("2027-02-01T10:00:00.000Z")) });
	// Monday 1 February 2027 is the month's first business day: the rebuild is due at 03:00, the sweep at 04:00.
	const x = await stepped(entity, zoned("2027-02-01", "02:59", TZ), { brain });
	const run = async (loop: string) => (await s.admin.query("select state, output from cycle_run where entity = $1 and loop = $2 and planned_at >= $3", [entity, loop, at(zoned("2027-02-01", "00:00", TZ))])).rows;
	try {
		await x.tick(60_000);
		assert.deepEqual(await run("brain.rebuild"), [{ state: "completed", output: { commit: "a".repeat(40), expired: [], scopes: [{ scope: "portfolio", chunks: 3, seconds: 3_660, p95_ms: 12 }] } }], x.log.join("\n"));
		assert.deepEqual((await s.admin.query("select scope, chunks::int from brain_rebuild where entity = $1", [entity])).rows, [{ scope: "portfolio", chunks: 3 }]);
		await x.tick(60 * 60_000);
		await x.watch();
		// G-47: the 61-minute rebuild alerts, and the watchdog's alert files one improvement item that cites ADR 0002.
		const items = (await s.admin.query("select problem, evidence from improvement_item where entity = $1 and source = 'watchdog_alert' and source_key like 'watchdog/brain/%'", [entity])).rows;
		assert.deepEqual(items.map((i) => [i.problem, i.evidence.alerts]), [["The watchdog raised a brain alert: the brain's nightly rebuild took 61 minutes (ADR 0002)", ["brain/rebuild"]]]);
		assert.deepEqual(await run("brain.sweep"), [{ state: "completed", output: { contested: [], stale: [] } }], x.log.join("\n"));
		await x.tick(3 * 60 * 60_000);
		assert.deepEqual(await run("objectives.daily_review"), [{ state: "completed", output: { read: 1, decided: [], refused: [] } }], x.log.join("\n"));
		assert.equal((await s.admin.query("select count(distinct metric)::int as n from metric_reading where entity = $1", [entity])).rows[0].n, METRICS.length);
	} finally {
		await x.c.stop();
	}
});

test("G-29: an approval on control's port cites claims of the brain control was given: one still proposed is refused as stale, and once verified it is recorded with the decision", async () => {
	const entity = await world();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Fixture C', 'operating')", [business, entity]);
	const dir = mkdtempSync(join(tmpdir(), "control-cites-"));
	const worker = { sync: async () => undefined, search: async () => ({ commit: null, hits: [] }), rebuild: async () => ({ commit: null, scopes: {} }) };
	const brain = brainCycles({ entity, dir: join(dir, "brain.git"), worker, bundles: bundleDir(join(dir, "bundles"), () => new Date()), at: () => at(Date.now()) });
	const x = await stepped(entity, Date.now(), { brain });
	try {
		assert.deepEqual(x.c.findings.filter((f) => f.startsWith("port claims")), []);
		const [ceo, reviewer] = [await officeRun(entity, "ceo", "ceo.capital_review"), await officeRun(entity, "independent_reviewer", "reviewer.challenge")];
		const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
		const proposed = await toolOf(x.c.url, ceo)("propose_claim", { path: "portfolio/thesis-false.md", scope: "portfolio", title: "The thesis is false", description: "The thesis is false.", kind: "other", data_class: "business_internal", source: `evt_${"0".repeat(26)}`, observed_at: day(0), confidence: "high", review_by: day(30), body: "No order repeats." });
		assert.equal(proposed.ok, true, JSON.stringify(proposed));
		const claim = (proposed.result as { claim: string }).claim;
		// The wind-down waits for the CEO, with its challenge on record.
		const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating: OPERATING, claims: async () => new Map() });
		const yes = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => (r.ok ? r.value : assert.fail(r.reason));
		yes(await a.delegate(signDocument({ role: ceo.role, kind: "spend", scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey)));
		const gm = newId("role") as RoleId;
		await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
		const task = newId("task");
		await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, $2, id, $3, now() + interval '1 day' from task_type where name = 'ceo.capital_review'", [task, business, gm]);
		const { request } = yes(await a.submit({ requester: gm, task: task as never, draft: { kind: "venture.wind_down", entity, business, reason: "the thesis is false", expires_at: at(Date.now() + 3 * 86_400_000) }, at: at(Date.now()) }));
		yes(await a.recordChallenge({ request, challenge: { challenger: reviewer.role, evidence_at: at(Date.now() - 3_600_000), conclusion_at: at(Date.now()), challenger_route: "codex-a", proposer_route: "claude-a", routes_available: 2, changed_outcome: false } }));
		const approve = () => toolOf(x.c.url, ceo)("decide", { request, decision: { outcome: "approved", expires_at: at(Date.now() + 2 * 86_400_000) }, citations: [claim] });
		assert.equal((await approve()).refused, "stale_citation");
		const verified = await toolOf(x.c.url, reviewer)("decide", { request: claim, decision: { act: "verify" } });
		assert.equal(verified.ok, true, JSON.stringify(verified));
		const r = await approve();
		assert.equal(r.ok, true, JSON.stringify(r));
		assert.deepEqual((await s.admin.query("select c.claim from decision_citation c join decision d on d.id = c.decision where d.action_request = $1", [request])).rows, [{ claim }]);
	} finally {
		await x.c.stop();
	}
});

test("control's settled() waits on an in-flight /runner/mint until the executor's sandbox token port answers", async () => {
	const entity = await world();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture M')", [business, entity]);
	// An open qa.release_check task with no run: a sandboxed type, so control asks the executor for its token.
	await s.admin.query("insert into task_type (id, name, automation_level) values ($1, 'qa.release_check', 'manual') on conflict (name) do nothing", [newId("task_type")]);
	const [qa, task] = [newId("role"), newId("task")];
	await s.admin.query("insert into role values ($1, $2, 'qa')", [qa, business]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) select $1, $2, id, $3, now() + interval '1 day' from task_type where name = 'qa.release_check'", [task, business, qa]);
	// The executor's port answers only when the test says, as it does once its start of the GitLab VM ends.
	let answer: (t: { project: string; value: string; expires_at: string }) => void = () => undefined;
	const asked: unknown[] = [];
	const x = await stepped(entity, Date.parse("2026-12-09T15:00:00.000Z"), { ports: { ...fakePorts, sandboxToken: (b) => (asked.push(b), new Promise((resolve) => (answer = resolve))) } });
	try {
		const minted = fetch(`${x.c.url}/runner/mint`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${INTERNAL}` }, body: JSON.stringify({ task }) });
		const end = Date.now() + 10_000;
		while (!asked.length && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(asked, [{ business, task }]);
		let settled = false;
		const waiting = x.c.settled().then(() => (settled = true));
		await new Promise((r) => setTimeout(r, 200));
		assert.equal(settled, false, "settled() does not answer while the mint is in flight");
		answer({ project: `ventures/${business.toLowerCase()}`, value: "glpat-sandbox-a", expires_at: "2026-12-16" });
		await waiting;
		const r = await minted;
		assert.deepEqual([r.status, ((await r.json()) as { value?: string }).value], [200, "glpat-sandbox-a"]);
	} finally {
		await x.c.stop();
	}
});

test("control's authority asks a campaign's mail.send the launch gate about the business's registered offer: launch_gate until a gate run passes it, then a request", async () => {
	const entity = await world();
	const business = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture M')", [business, entity]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'sendgrid', 'live')", [newId("connector"), business]);
	const customer = newId("customer");
	await recordContact(s.control, { business, customer, address: "ada@customer.example.com", at: at(Date.now()) });
	const { run, key, role } = await developerRun(entity, business);
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating: OPERATING, claims: async () => new Map() });
	assert.equal((await a.delegate(signDocument({ role, kind: "data", scope: { entity }, limits: {}, version: 1, revoked: false }, owner.privateKey))).ok, true);
	const c = await startControl(env(entity, "development"), { clock: { now: () => at(Date.now()), every: () => () => undefined }, keys, ports: fakePorts, log: () => undefined });
	const campaign = async () =>
		(await (
			await fetch(`${c.url}/tool`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ run, key, tool: "request_action", input: { draft: { kind: "mail.send", entity, business, to: { customer }, data: ["customer_personal"], purpose: "campaign", expires_at: at(Date.now() + 7 * 86_400_000) }, body: "Our spring offer is open." } }),
			})
		).json()) as { ok: boolean; refused?: string };
	try {
		await c.settled();
		assert.equal((await campaign()).refused, "launch_gate", "no gate run has passed the business's offer");
		// A gate run reads only its receiver's environment, which a rehearsal's processor connector holds.
		const ctx = { entity, policyVersion: (await s.admin.query("select id from policy_version where entity = $1", [entity])).rows[0].id, role: (await s.admin.query("select id from role where name = 'compliance' order by id limit 1")).rows[0].id, tz: TZ };
		const venture = mergePatch(loadPlaybooks().bases.digital, { offer: { business } }) as Venture;
		assert.ok((await runLaunchGate(s.control, ctx, { environment: "development" } as Receiver, venture, "rehearsal_L41", at(Date.now()))).passed);
		const sent = await campaign();
		assert.equal(sent.ok, true, JSON.stringify(sent));
		assert.equal((await s.admin.query("select count(*)::int as n from action_request where action ->> 'kind' = 'mail.send' and action ->> 'business' = $1", [business])).rows[0].n, 1);
	} finally {
		await c.stop();
	}
});

test("control's /signup refuses a request without the internal key, and with it records the signup and signs the answer", async () => {
	const entity = await world();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture S')", [business, entity]);
	const x = await stepped(entity, Date.parse("2026-12-09T15:00:00.000Z"));
	const form = { method: "POST", url: `/signup/${business}`, body: "email=Ada%40Customers.example.com" };
	const post = (auth: string | null, body: unknown = form) => fetch(`${x.c.url}/signup`, { method: "POST", headers: { "content-type": "application/json", ...(auth === null ? {} : { authorization: auth }) }, body: JSON.stringify(body) });
	const contacts = async () => (await s.admin.query("select address, state from customer_contact where business = $1", [business])).rows.map((r) => [r.address, r.state]);
	try {
		assert.equal((await post(null)).status, 401, "without the key");
		assert.equal((await post(`Bearer ${INTERNAL}x`)).status, 401, "with another key");
		assert.deepEqual(await contacts(), [], "a refused forward records nothing");
		assert.equal((await post(`Bearer ${INTERNAL}`, { method: "POST", url: `/signup/${business}` })).status, 400, "a forward without the form's body");
		const r = await post(`Bearer ${INTERNAL}`);
		const text = await r.text();
		assert.equal(r.status, 200);
		assert.equal(r.headers.get(MAC_HEADER), macOf(INTERNAL, "/signup", text), "the answer is signed with the key");
		assert.equal(JSON.parse(text).status, 200);
		assert.deepEqual(await contacts(), [["ada@customers.example.com", "confirmed"]]);
	} finally {
		await x.c.stop();
	}
});

// Control's /checkout runs compliance/checkout.ts's endpoint on what the executor's host forwards, so a customer's
// checkout reaches the gate only with the internal key, and its answer is signed as the other forwards' are.
test("control's /checkout refuses a request without the internal key, and with it runs the gated checkout and signs the answer", async () => {
	const entity = await world();
	const business = newId("business");
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture K')", [business, entity]);
	const x = await stepped(entity, Date.parse("2026-12-09T15:00:00.000Z"));
	const form = { method: "POST", url: `https://hooks.rehearsal.example.com/checkout/${business}`, body: "email=ada%40customers.example.com" };
	const post = (auth: string | null, body: unknown = form) => fetch(`${x.c.url}/checkout`, { method: "POST", headers: { "content-type": "application/json", ...(auth === null ? {} : { authorization: auth }) }, body: JSON.stringify(body) });
	try {
		assert.equal((await post(null)).status, 401, "without the key");
		assert.equal((await post(`Bearer ${INTERNAL}x`)).status, 401, "with another key");
		assert.equal((await post(`Bearer ${INTERNAL}`, { method: "POST", url: form.url })).status, 400, "a forward without the form's body");
		const r = await post(`Bearer ${INTERNAL}`);
		const text = await r.text();
		assert.equal(r.status, 200);
		assert.equal(r.headers.get(MAC_HEADER), macOf(INTERNAL, "/checkout", text), "the answer is signed with the key");
		assert.deepEqual(JSON.parse(text), { status: 404, contentType: "text/plain; charset=utf-8", body: "nothing is for sale here" }, "no gate run has registered the business's offer");
		const malformed = await (await post(`Bearer ${INTERNAL}`, { ...form, url: "https://hooks.rehearsal.example.com/checkout/not-a-business" })).json();
		assert.deepEqual(malformed, { status: 404, contentType: "text/plain; charset=utf-8", body: "not found" }, "the endpoint reads the forwarded path");
	} finally {
		await x.c.stop();
	}
});

test("G-43: windDownNotice opens the venture GM's gm.wind_down_notice task on the move's connection with each confirmed customer, and refuses a venture with no GM", async () => {
	const entity = await world();
	const tasks = taskControl({
		pool: s.control,
		registry: loadTaskTypes(),
		policy: OPERATING.loop.ladder,
		briefingCap: OPERATING.loop.briefing_max_tokens,
		review: async () => assert.fail("no review here"),
		tz: TZ,
		caps: { tasks_per_role_per_day: Number.MAX_SAFE_INTEGER, open_tasks_per_role: Number.MAX_SAFE_INTEGER },
		now: () => Date.now(),
	});
	await tasks.sync();
	const hook = windDownNotice(tasks.open);
	const venture = async (gm: boolean) => {
		const business = newId("business");
		await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture W')", [business, entity]);
		const role = newId("role");
		if (gm) await s.admin.query("insert into role values ($1, $2, 'gm')", [role, business]);
		return { business, gm: role };
	};
	const w = await venture(true);
	const contact = (customer: string, address: string, confirmed: boolean) =>
		s.admin.query("insert into customer_contact (business, customer, address, state, recorded_at, confirmed_at) values ($1, $2, $3, $4, now(), $5)", [w.business, customer, address, confirmed ? "confirmed" : "pending", confirmed ? new Date() : null]);
	const ids: string[] = [newId("customer"), newId("customer")].sort();
	const [ca, cb] = [ids[0]!, ids[1]!];
	const cc = newId("customer");
	await contact(cb, "b@customers.example.com", true);
	await contact(ca, "a@customers.example.com", true);
	await contact(ca, "a2@customers.example.com", true);
	await contact(cc, "c@customers.example.com", false);
	// Ca's latest sale names its order, cb's only sale names none, and cc's contact is unconfirmed.
	const stripe = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'stripe', 'live')", [stripe, w.business]);
	const sale = (id: string, customer: string, order: string | null, on: string) =>
		s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, order_ref, occurred_at, customer) values ($1, $2, $3, $4, 'charge.succeeded', $5, 2900, $6, $7, $8)", [stripe, `evt_${id}`, entity, w.business, `ch_${id}`, order, on, customer]);
	await sale("a1", ca, "ord-a-1", "2026-12-01T10:00:00Z");
	await sale("a2", ca, "ord-a-2", "2026-12-05T10:00:00Z");
	await sale("b1", cb, null, "2026-12-02T10:00:00Z");
	await sale("c1", cc, "ord-c-1", "2026-12-03T10:00:00Z");
	const move = "2026-12-14T17:00:00.000Z";
	// The hook runs in the move's transaction: a rollback takes its task with it.
	const inMove = async (business: string, commit: boolean) => {
		const c = await s.control.connect();
		try {
			await c.query("begin");
			await hook(c, { entity, business: business as never, at: move });
			await c.query(commit ? "commit" : "rollback");
		} catch (e) {
			await c.query("rollback");
			throw e;
		} finally {
			c.release();
		}
	};
	const notices = async () => (await s.admin.query("select t.owner_role, t.input, t.deadline from task t join task_type y on y.id = t.task_type where y.name = 'gm.wind_down_notice' and t.business = $1", [w.business])).rows.map((r) => [r.owner_role, r.input, at((r.deadline as Date).getTime())]);
	await inMove(w.business, false);
	assert.deepEqual(await notices(), [], "a move that rolls back opens no task");
	await inMove(w.business, true);
	assert.deepEqual(await notices(), [[w.gm, { business: w.business, customers: [ca, cb], orders: [{ customer: ca, order: "ord-a-2" }] }, at(Date.parse(move) + 86_400_000)]]);
	const orphan = await venture(false);
	await assert.rejects(inMove(orphan.business, true), /has no GM/);
});

test("the owner's acceptance of a mail.inbound task whose report names a contact change opens Compliance's compliance.contact_change task for the customer whose sale names that order and the message's lead, once; an order no sale of the business names, or a report naming no change, opens none", async () => {
	const entity = await world();
	const tasks: ReturnType<typeof taskControl> = taskControl({
		pool: s.control,
		registry: loadTaskTypes(),
		policy: OPERATING.loop.ladder,
		briefingCap: OPERATING.loop.briefing_max_tokens,
		tz: TZ,
		caps: { tasks_per_role_per_day: Number.MAX_SAFE_INTEGER, open_tasks_per_role: Number.MAX_SAFE_INTEGER },
		now: () => Date.now(),
		onAccept: accepting((o, c) => tasks.open(o, c), () => Date.parse("2026-12-15T09:00:00.000Z")),
	});
	await tasks.sync();
	const [business, elsewhere, gm, mail, stripe, theirStripe] = [newId("business"), newId("business"), newId("role"), newId("connector"), newId("connector"), newId("connector")];
	await s.admin.query("insert into business (id, entity, name) values ($1, $3, 'Fixture C'), ($2, $3, 'Fixture D')", [business, elsewhere, entity]);
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $4, 'm365-mail', 'live'), ($2, $4, 'stripe', 'live'), ($3, $5, 'stripe', 'live')", [mail, stripe, theirStripe, business, elsewhere]);
	const customer = newId("customer");
	await recordContact(s.control, { business: business as BusinessId, customer, address: "old@customers.example.com", at: at(Date.now()) });
	const sale = (connector: string, of: string, id: string, order: string, buyer: string) =>
		s.admin.query("insert into processor_event (connector, id, entity, business, type, charge, amount_cents, order_ref, occurred_at, customer) values ($1, $2, $3, $4, 'charge.succeeded', $5, 2900, $6, '2026-12-01T10:00:00Z', $7)", [connector, `evt_${id}`, entity, of, `ch_${id}`, order, buyer]);
	await sale(stripe, business, "63a", "ord-63-1", customer);
	await sale(theirStripe, elsewhere, "63b", "ord-63-2", newId("customer"));
	const owner = (await s.admin.query("select min(id) as id from role where business is null and name = 'owner'")).rows[0].id as string;
	const compliance = (await s.admin.query("select min(id) as id from role where business is null and name = 'compliance'")).rows[0].id as string;
	// A mail.inbound task answering a message from the customer's new address, its run's mail.handled report naming
	// `order` as a contact change, or no change when it is null, and the owner's acceptance of it.
	const handled = async (order: string | null) => {
		const o = await tasks.open({ type: "mail.inbound", entity, business, owner: gm, creator: null, input: {}, deadline: at(Date.now() + 86_400_000) });
		assert.ok(o.ok, JSON.stringify(o));
		const [graph, run] = [`AAMk-${randomBytes(6).toString("hex")}`, newId("agent_run")];
		await s.admin.query(
			`insert into mail_message (connector, business, mailbox, folder, graph_id, internet_message_id, from_address, reply_to, subject, body, body_sha256, received_at, task)
			values ($1, $2, 'support@venture.example.com', 'inbox', $3, $4, 'new@customers.example.com', '{}', 'New address', 'Please use this address.', $5, now(), $6)`,
			[mail, business, graph, `<${graph}@mail.example>`, createHash("sha256").update("Please use this address.").digest("hex"), o.task],
		);
		await s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [run, o.task, gm, entity]);
		const body = JSON.stringify({ lead: graph, requests: [], summary: "The customer asks to change their contact.", ...(order === null ? {} : { contact_change: { order } }) });
		await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, 'mail.handled', $3, $4)", [run, o.task, body, createHash("sha256").update(body).digest("hex")]);
		const accept = async () => tasks.acceptByPerson({ task: o.task, run, by: owner, accepted: true, reason: null });
		assert.deepEqual(await accept(), { ok: true });
		return { graph, accept, task: o.task, run };
	};
	const changes = async () => (await s.admin.query("select t.owner_role, t.input, t.deadline from task t join task_type y on y.id = t.task_type where y.name = 'compliance.contact_change' and t.business = $1", [business])).rows.map((r) => [r.owner_role, r.input, at((r.deadline as Date).getTime())]);
	const named = await handled("ord-63-1");
	const opened = [[compliance, { customer, lead: named.graph }, "2026-12-16T09:00:00.000Z"]];
	assert.deepEqual(await changes(), opened);
	assert.equal(((await named.accept()) as { reason?: string }).reason, "already_judged");
	assert.deepEqual(await changes(), opened, "a second acceptance is refused already_judged and opens no second task");
	// The opener itself is idempotent: run again for the same accepted result, as a retried transaction would, it opens none.
	const again = await s.control.connect();
	try {
		await accepting((o, c) => tasks.open(o, c), () => Date.parse("2026-12-15T09:00:00.000Z"))["mail.inbound"]!(again, { task: named.task as TaskId, task_type: "mail.inbound", input: {}, run: named.run });
	} finally {
		again.release();
	}
	assert.deepEqual(await changes(), opened, "the opener, run again for the same result, opens no second task");
	await handled("ord-63-none");
	await handled("ord-63-2");
	await handled(null);
	assert.deepEqual(await changes(), opened, "an unknown order, another business's order, or no change opens none");
});

// A run of `role` on its own task of `business`, whose tool calls reach control's port with `key`.
async function runOf(entity: LegalEntityId, business: string, role: string) {
	const [task, tty] = [newId("task"), newId("task_type")];
	await s.admin.query("insert into task_type values ($1, $1, 'manual')", [tty]);
	await s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [task, business, tty, role]);
	return runIn(entity, task, role, "{query,request_action,decide,report}");
}
// A run of a task that exists, with the tools given.
async function runIn(entity: LegalEntityId, task: string, role: string, tools: string) {
	const [run, key] = [newId("agent_run"), randomBytes(16).toString("hex")];
	await s.admin.query("insert into agent_run (id, task, role, entity, tool_key_sha256, sandbox, tools) values ($1, $2, $3, $4, $5, false, $6)", [run, task, role, entity, createHash("sha256").update(key).digest("hex"), tools]);
	return { run, key };
}

// A business whose customer has a confirmed contact and wrote from a new address, with Compliance's and the GM's runs.
async function contactWorld() {
	const entity = await world();
	const business = newId("business") as BusinessId;
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Fixture C')", [business, entity]);
	const inbox = newId("connector");
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'm365-mail', 'live'), ($3, $2, 'sendgrid', 'live')", [inbox, business, newId("connector")]);
	const customer = newId("customer");
	const [OLD, NEW] = ["lin@customer.example.com", "lin.new@customer.example.org"];
	await recordContact(s.control, { business, customer, address: OLD, at: at(Date.now() - 60_000) });
	const lead = `msg-${randomBytes(6).toString("hex")}`;
	const body = "Please send my receipts to this address from now on.";
	await s.admin.query(
		`insert into mail_message (connector, business, mailbox, folder, graph_id, internet_message_id, from_address, reply_to, subject, body, body_sha256, received_at)
		values ($1, $2, 'support@fixture.example.com', 'inbox', $3, $4, $5, '{}', 'A new address', $6, $7, now())`,
		[inbox, business, lead, `<${lead}@mail.example.org>`, NEW, body, createHash("sha256").update(body).digest("hex")],
	);
	const gm = newId("role") as RoleId;
	await s.admin.query("insert into role values ($1, $2, 'gm')", [gm, business]);
	const compliance = (await s.admin.query("select min(id) as id from role where business is null and name = 'compliance'")).rows[0].id as RoleId;
	const a = authority({ pool: s.control, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating: OPERATING, claims: async () => new Map() });
	// The company's Compliance is the same role in every world here, so each world signs its delegation's next version.
	for (const role of [gm, compliance]) {
		const version = (await s.admin.query("select coalesce(max(version), 0)::int + 1 as v from delegation where role = $1 and kind = 'data'", [role])).rows[0].v;
		assert.equal((await a.delegate(signDocument({ role, kind: "data", scope: { entity }, limits: {}, version, revoked: false }, owner.privateKey))).ok, true);
	}
	const runs = { compliance: await runOf(entity, business, compliance), gm: await runOf(entity, business, gm) };
	const contacts = async () => (await s.admin.query("select address, state from customer_contact where business = $1 and customer = $2 order by recorded_at, seq", [business, customer])).rows.map((r) => `${r.address} ${r.state}`);
	return { entity, business, customer, lead, OLD, NEW, gm, compliance, runs, contacts };
}
type ToolAnswer = { ok: boolean; refused?: string; result?: Record<string, unknown> };
const toolCall = async (url: string, r: { run: string; key: string }, tool: string, input: unknown) =>
	(await (await fetch(`${url}/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...r, tool, input }) })).json()) as ToolAnswer;

test("the GM's approval of a customer.change_contact through control's port records the new address pending, not apply_missing", async () => {
	const x = await contactWorld();
	const c = await startControl(env(x.entity, "development"), { clock: { now: () => at(Date.now()), every: () => () => undefined }, keys, ports: fakePorts, log: () => undefined });
	try {
		await c.settled();
		const expires_at = at(Date.now() + 7 * 86_400_000);
		const asked = await toolCall(c.url, x.runs.compliance, "request_action", { draft: { kind: "customer.change_contact", entity: x.entity, business: x.business, customer: x.customer, lead: x.lead, expires_at } });
		assert.equal(asked.ok, true, JSON.stringify(asked));
		const decided = await toolCall(c.url, x.runs.gm, "decide", { request: asked.result!.request, decision: { outcome: "approved", expires_at } });
		assert.equal(decided.ok, true, JSON.stringify(decided));
		assert.deepEqual(await x.contacts(), [`${x.OLD} confirmed`, `${x.NEW} pending`]);
	} finally {
		await c.stop();
	}
});

test("control's minute hands an approved library version's publish to the executor's /library/publish, never to /execute", async () => {
	const x = await contactWorld();
	const t0 = Date.now();
	const [lead, reviewer] = [newId("role") as RoleId, newId("role") as RoleId];
	await s.admin.query("insert into role values ($1, null, 'platform_lead'), ($2, null, 'independent_reviewer')", [lead, reviewer]);
	const a = authority({ pool: s.control, entity: x.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating: OPERATING, claims: async () => new Map() });
	assert.equal((await a.delegate(signDocument({ role: reviewer, kind: "infra", scope: { entity: x.entity }, limits: {}, version: 1, revoked: false }, owner.privateKey))).ok, true);
	const shelf = library({ pool: s.control, entity: x.entity, allowed: ["MIT"], policy: OPERATING.library, publish: a.filePublish });
	const made = (await s.admin.query("select task from agent_run where id = $1", [x.runs.gm.run])).rows[0].task as string;
	const commit = "1".repeat(40);
	const item = await shelf.submit({
		role: lead, kind: "code", slug: "site-starter", business: null, version: "1.0.0", title: "Site starter", description: "A starter.", owner_role: lead, license: "company-owned", commit,
		files: [tagFile("site-starter", "1.0.0", commit)], provenance: { task: made, from: [] }, dependencies: [], at: at(t0),
	});
	assert.ok(item.ok, JSON.stringify(item));
	const published: { request: string; kind: string }[] = [];
	const st = await stepped(x.entity, t0, { ports: { ...fakePorts, execute: async (cap) => assert.fail(`/execute got ${cap.payload.kind}`), libraryPublish: async (cap) => (published.push({ request: cap.payload.request, kind: cap.payload.kind }), { ok: true }) } });
	try {
		const approved = await shelf.approve({ role: reviewer, item: item.value.item, version: "1.0.0", at: at(t0) });
		assert.ok(approved.ok && "publish" in approved.value, JSON.stringify(approved));
		await st.tick(60_000);
		await st.c.settled();
		assert.deepEqual(published[0], { request: approved.value.publish, kind: "library.publish" });
	} finally {
		await st.c.stop();
	}
});

test("control's dispatch minute says whether a sandboxed session of its entity runs, which keeps the internal GitLab's VM up", async () => {
	const entity = await world();
	const { run } = await officeRun(entity, "platform_lead", "developer.fix_ticket");
	const says = async () => (await gitlabWork(s.control, entity, new Date().toISOString() as Instant)).sandboxed;
	assert.equal(await says(), false, "a session with no shell needs no GitLab");
	await s.admin.query("update agent_run set sandbox = true where id = $1", [run]);
	assert.equal(await says(), true);
	assert.equal((await gitlabWork(s.control, newId("legal_entity"), new Date().toISOString() as Instant)).sandboxed, false, "another entity's");
	await s.admin.query("update agent_run set finished_at = now() where id = $1", [run]);
	assert.equal(await says(), false);
});

test("the approval opens Compliance's compliance.contact_confirmation, whose mail.send with no body, decided by its routed approver, control's dispatch hands to the executor bound to the old address and the masked confirmation", async () => {
	const x = await contactWorld();
	const t0 = Date.now();
	const executed: { request: string; kind: string }[] = [];
	const st = await stepped(x.entity, t0, { ports: { ...fakePorts, execute: async (cap) => (executed.push({ request: cap.payload.request, kind: cap.payload.kind }), { ok: true }) } });
	try {
		const expires_at = at(t0 + 7 * 86_400_000);
		const asked = await toolCall(st.c.url, x.runs.compliance, "request_action", { draft: { kind: "customer.change_contact", entity: x.entity, business: x.business, customer: x.customer, lead: x.lead, expires_at } });
		assert.equal(asked.ok, true, JSON.stringify(asked));
		const decided = await toolCall(st.c.url, x.runs.gm, "decide", { request: asked.result!.request, decision: { outcome: "approved", expires_at } });
		assert.equal(decided.ok, true, JSON.stringify(decided));
		// One P1 task of the company's Compliance, for the customer alone, due a day after the approval, whose task.created
		// committed with approval.decided.
		const opened = (
			await s.admin.query(
				"select t.id, t.owner_role, t.input, t.deadline, t.priority from task t join task_type y on y.id = t.task_type where y.name = 'compliance.contact_confirmation' and t.business = $1",
				[x.business],
			)
		).rows;
		assert.deepEqual(
			opened.map((t) => [t.owner_role, t.input, new Date(t.deadline).getTime(), t.priority]),
			[[x.compliance, { customer: x.customer }, t0 + 86_400_000, "P1"]],
		);
		const tx = async (type: string, key: string, id: unknown) => (await s.admin.query(`select xmin::text as x from event where type = $1 and payload ->> '${key}' = $2`, [type, id])).rows[0]?.x;
		assert.equal(await tx("task.created", "task", opened[0].id), await tx("approval.decided", "action_request", asked.result!.request), "the task opens in the decision's transaction");
		// Its run requests a mail.send with no body to the customer: it binds the old address's row and the pending contact's
		// confirmation body, which names the new address only masked, and it routes to the GM.
		const run = await runIn(x.entity, String(opened[0].id), x.compliance, "{query,request_action,report}");
		const mail = await toolCall(st.c.url, run, "request_action", { draft: { kind: "mail.send", entity: x.entity, business: x.business, to: { customer: x.customer }, data: ["customer_personal"], expires_at } });
		assert.equal(mail.ok, true, JSON.stringify(mail));
		const request = String(mail.result!.request);
		const action = (await s.admin.query("select action from action_request where id = $1", [request])).rows[0].action;
		const row = async (state: string) => (await s.admin.query("select seq::text as seq, confirmation_sha256 from customer_contact where business = $1 and customer = $2 and state = $3", [x.business, x.customer, state])).rows[0];
		const [old, pending] = [await row("confirmed"), await row("pending")];
		assert.deepEqual(
			[JSON.stringify(action).includes("@"), action.contact, action.recipient_sha256, action.body_sha256],
			[false, old.seq, createHash("sha256").update(x.OLD).digest("hex"), pending.confirmation_sha256],
		);
		const body = String((await s.admin.query("select body from mail_body where sha256 = $1", [action.body_sha256])).rows[0]?.body);
		assert.deepEqual([body.includes("{{confirm}}"), body.includes(x.NEW)], [true, false]);
		assert.deepEqual((await s.admin.query("select approvers from approval_hop where action_request = $1 order by hop desc limit 1", [request])).rows[0].approvers, ["gm"]);
		const approved = await toolCall(st.c.url, x.runs.gm, "decide", { request, decision: { outcome: "approved", expires_at } });
		assert.equal(approved.ok, true, JSON.stringify(approved));
		// The next minute's dispatch issues its capability and hands it to the executor's /execute.
		await st.tick(60_000);
		assert.deepEqual(executed, [{ request, kind: "mail.send" }], st.log.join("\n"));
	} finally {
		await st.c.stop();
	}
});

test("control's tick judges each finished run: a monthly close waits on an independent reviewer's task, once, and the review's accepted verdict closes its month on the next tick", async () => {
	const entity = await world();
	const tasks = taskControl({ pool: s.control, registry: loadTaskTypes(), policy: OPERATING.loop.ladder, briefingCap: OPERATING.loop.briefing_max_tokens, tz: TZ, caps: { tasks_per_role_per_day: Number.MAX_SAFE_INTEGER, open_tasks_per_role: Number.MAX_SAFE_INTEGER }, now: () => Date.now() });
	await tasks.sync();
	const controller = (await s.admin.query("select id from role where business is null and name = 'controller' order by id limit 1")).rows[0].id as string;
	const o = await tasks.open({ creator: null, type: "controller.monthly_close", entity, business: null, owner: controller, input: { period: "2026-07" }, deadline: at(Date.now() + 86_400_000) });
	assert.ok(o.ok, JSON.stringify(o));
	const ran = async (task: string, role: string, kind: string, body: object) => {
		const run = newId("agent_run");
		await s.admin.query("insert into agent_run (id, task, role, entity, finished_at) values ($1, $2, $3, $4, now())", [run, task, role, entity]);
		await s.admin.query("insert into task_report (run, n, task, kind, body, body_sha256) values ($1, 1, $2, $3, $4, $5)", [run, task, kind, JSON.stringify(body), createHash("sha256").update(JSON.stringify(body)).digest("hex")]);
		return run;
	};
	const run = await ran(o.task, controller, "close.package", { period: "2026-07", package: "Trial balance agrees with the ledger.", open_items: [] });
	const reviews = async () => (await s.admin.query("select t.id, t.owner_role, r.name from task t join task_type y on y.id = t.task_type join role r on r.id = t.owner_role where y.name = 'reviewer.acceptance' and t.input ->> 'run' = $1", [run])).rows;
	const closed = async () => (await s.admin.query("select from closed_period where entity = $1 and period = '2026-07'", [entity])).rowCount;
	const x = await stepped(entity, zoned("2026-12-14", "10:00", TZ) + 30_000);
	try {
		await x.tick(60_000);
		const parked = await reviews();
		assert.deepEqual(parked.map((r) => r.name), ["independent_reviewer"], x.log.join("\n"));
		assert.notEqual(parked[0].owner_role, controller);
		assert.equal(await closed(), 0, "no month closes before the verdict");
		await x.tick(60_000);
		assert.equal((await reviews()).length, 1, "the next tick opens no second review");
		await ran(parked[0].id, parked[0].owner_role, "review.verdict", { run, accepted: true, reason: "The package covers the input's month." });
		await x.tick(60_000);
		assert.deepEqual((await s.admin.query("select via, accepted, reviewer from task_acceptance where run = $1", [run])).rows, [{ via: "reviewer", accepted: true, reviewer: parked[0].owner_role }]);
		assert.equal(await closed(), 1, "the review's verdict closes the run's month");
	} finally {
		await x.c.stop();
	}
});

test("17: control's start records platform.deployed with its commit and image digest once per pair, and a development start without them records none and lists a finding", async () => {
	const entity = await world();
	const t = Date.parse("2026-12-09T15:00:00.000Z");
	const start = async (deploy: Partial<ControlEnv>) => {
		const c = await startControl({ ...env(entity, "development"), ...deploy }, { clock: { now: () => at(t), every: () => () => undefined }, keys, ports: fakePorts, log: () => undefined });
		await c.settled();
		await c.stop();
		return c.findings;
	};
	const deployed = async () => (await s.admin.query("select payload from event where entity = $1 and type = 'platform.deployed' order by seq", [entity])).rows.map((r) => r.payload);
	const bare = await start({});
	assert.deepEqual(await deployed(), []);
	assert.ok(bare.includes("deploy record: COMMIT and IMAGE_DIGEST are unset, so this start records no platform.deployed"), bare.join("\n"));
	const found = await start(DEPLOY);
	assert.deepEqual(found.filter((f) => f.startsWith("deploy record")), [], "a start that records its deploy lists no finding");
	await start(DEPLOY);
	const next = { ...DEPLOY, IMAGE_DIGEST: `sha256:${"e".repeat(64)}` };
	await start(next);
	assert.deepEqual(await deployed(), [
		{ commit: DEPLOY.COMMIT, image_digest: DEPLOY.IMAGE_DIGEST },
		{ commit: DEPLOY.COMMIT, image_digest: next.IMAGE_DIGEST },
	], "a restart of one deploy records nothing more, and a new image records its own");
});

test("17: a production start without its commit and image digest, or a start with a malformed or half-given one, is refused and records nothing", async () => {
	const entity = await world();
	const t = Date.parse("2026-12-09T15:00:00.000Z");
	// The start's refusals, or null when it started.
	const refused = (e: ControlEnv) =>
		startControl(e, { clock: { now: () => at(t), every: () => () => undefined }, keys, ports: fakePorts, log: () => undefined }).then(
			async (c) => (await c.stop(), null),
			(err: unknown) => (err as { refusals?: readonly string[] }).refusals ?? [String(err)],
		);
	const { COMMIT: _c, IMAGE_DIGEST: _i, ...bare } = env(entity, "production");
	assert.deepEqual(await refused(bare), ["commit_missing", "image_digest_missing"]);
	assert.deepEqual(await refused({ ...env(entity, "production"), COMMIT: "main" }), ["commit_invalid"]);
	assert.deepEqual(await refused({ ...env(entity, "development"), IMAGE_DIGEST: "d".repeat(64) }), ["commit_missing", "image_digest_invalid"]);
	assert.deepEqual(await refused({ ...env(entity, "development"), COMMIT: DEPLOY.COMMIT }), ["image_digest_missing"]);
	assert.equal((await s.admin.query("select count(*)::int as n from event where entity = $1 and type = 'platform.deployed'", [entity])).rows[0].n, 0);
	assert.equal((await s.admin.query("select count(*)::int as n from cycle_run where entity = $1", [entity])).rows[0].n, 0, "no cycle ran");
});

test("control's port answers the executor host's confirm and unsubscribe forwards only with the internal key, and signs each answer", async () => {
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

test("control's port serves the agent tools: a session's call reaches the tool server with its run's key and no internal key", async () => {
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
	writeFileSync(vault, JSON.stringify([own(EXECUTOR_INTERNAL_KEY, "internal-key-a"), own(CONTROL_KEY, signing.publicKey.export({ type: "spki", format: "pem" }).toString()), own(UNSUBSCRIBE_KEY, "unsubscribe-key-a"), own(PAYER_KEY, "payer-key-a")]));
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

test("control's entry runs its cycles through the executor's internal port with its key, on the clock file it names, and refuses an answer its key did not sign", async () => {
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

test("with BRAIN_WORKER_APP_ID control's brain worker client sends a token its managed identity minted for the worker's app, and without it none", async () => {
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

test("BRAIN_BUNDLES names the bundles container's URL or a directory, and a container is written once per name, listed and read with control's token", async () => {
	const blobs = new Map<string, Buffer>();
	const f = (async (url: string, init: { method: string; headers: Record<string, string>; body?: Buffer }) => {
		assert.equal(init.headers.authorization, "Bearer tok-a");
		const answer = (status: number, body: Buffer = Buffer.alloc(0)) => ({ status, headers: { get: () => null }, arrayBuffer: async () => new Uint8Array(body).buffer });
		const u = new URL(url);
		if (u.searchParams.get("comp") === "list") return answer(200, Buffer.from([...blobs.keys()].filter((k) => k.startsWith(`/bundles/${u.searchParams.get("prefix")}`)).map((k) => `<Blob><Name>${k.slice("/bundles/".length)}</Name><Properties><Creation-Time>Tue, 22 Dec 2026 02:00:00 GMT</Creation-Time></Properties></Blob>`).join("")));
		if (init.method === "GET") return blobs.has(u.pathname) ? answer(200, blobs.get(u.pathname)) : answer(404);
		if (blobs.has(u.pathname)) return answer(412);
		blobs.set(u.pathname, init.body as Buffer);
		return answer(201);
	}) as never;
	const store = bundleStore("https://brain.example/bundles", () => new Date(), async () => "tok-a", f);
	await store.create("brain/a.bundle", Buffer.from("one"));
	await assert.rejects(store.create("brain/a.bundle", Buffer.from("two")), /exists/);
	assert.deepEqual([[...blobs.keys()], (await store.list("brain/")).map((b) => b.name), String(await store.get("brain/a.bundle")), await store.get("brain/b.bundle")], [["/bundles/brain/a.bundle"], ["brain/a.bundle"], "one", null]);
	const dir = mkdtempSync(join(tmpdir(), "control-bundles-"));
	await bundleStore(dir, () => new Date(), async () => assert.fail("a directory needs no token")).create("brain/a.bundle", Buffer.from("one"));
	assert.ok(readdirSync(join(dir, "general"), { recursive: true }).map(String).some((b) => b.endsWith("a.bundle")));
});

test("with BRAIN_DIR, BRAIN_WORKER_URL and BRAIN_BUNDLES control's entry runs brain.reverify, brain.bundle and brain.rebuild, and without them the brain's four cycles stay findings", async () => {
	const [entity, other] = [await world(), await world()];
	// The brain worker's fake, with an empty search and rebuild. With no verified claim to sample, only the rebuild asks it.
	const worker = createServer((req, res) => {
		const answer = req.url === "/search" ? { commit: null, hits: [] } : req.url === "/rebuild" ? { commit: null, scopes: {} } : {};
		req.resume().once("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer)));
	});
	await new Promise<void>((resolve) => worker.listen(0, resolve));
	// 05:00 on a Sunday at least a day ahead: inside brain.reverify's window (Sunday 04:00, a day long), brain.bundle's
	// (02:00 to 06:00) and brain.rebuild's (03:00 to 06:00).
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
		const all = async () => (await Promise.all(["brain.reverify", "brain.bundle", "brain.rebuild"].map((c) => completed(entity, c)))).every((n) => n > 0);
		assert.ok(await until(all, 20_000), `brain.reverify, brain.bundle and brain.rebuild completed through the entry:\n${good.lines.join("\n")}`);
		assert.ok(await until(() => bare.lines.some((l) => l.startsWith("control: started")), 10_000), `the entry without BRAIN_BUNDLES started:\n${bare.lines.join("\n")}`);
		assert.ok(bare.lines.some((l) => l.startsWith("control: started") && l.endsWith("every cycle on its spec cadence")), `the entry sets no cadence override:\n${bare.lines.join("\n")}`);
	} finally {
		await Promise.all([good.stop(), bare.stop()]);
		await new Promise<void>((resolve) => worker.close(() => resolve()));
	}
	assert.deepEqual(good.lines.filter((l) => /finding: cycle brain\./.test(l)), [], "with all three set, no brain cycle is a finding");
	const blobs = readdirSync(join(bundles, "general"), { recursive: true }).map(String);
	assert.ok(blobs.some((b) => b.endsWith(".bundle")), `the nightly bundle is in BRAIN_BUNDLES: ${blobs.join(", ")}`);
	// The operator's restore command puts that bundle in a new folder, and never writes over a repository.
	const restore = (dir: string, ...args: string[]) =>
		spawnSync(process.execPath, [fileURLToPath(new URL("restore-brain.ts", import.meta.url)), ...args], { encoding: "utf8", env: { ...process.env, DATABASE_URL: controlUrl, ENTITY: entity, ...brainEnv, BRAIN_DIR: dir } });
	const fresh = join(mkdtempSync(join(tmpdir(), "control-restored-")), "brain.git");
	const done = restore(fresh);
	assert.equal(done.status, 0, done.stderr);
	const said = JSON.parse(done.stdout) as { blob: string; commit: string; events: unknown[]; malformed: unknown[] };
	// The library's cards may land in the brain after the bundle was made, so its commit is one of the brain's, not always
	// its newest.
	const commitsOf = (dir: string) => spawnSync("git", ["--git-dir", dir, "rev-list", "main"], { encoding: "utf8" }).stdout.trim().split("\n");
	assert.deepEqual([said.commit, said.events, said.malformed], [commitsOf(fresh)[0], [], []]);
	assert.ok(commitsOf(brainEnv.BRAIN_DIR).includes(said.commit), said.commit);
	const over = restore(brainEnv.BRAIN_DIR);
	assert.deepEqual([over.status, /is not empty/.test(over.stderr)], [2, true], over.stderr);
	assert.match(restore(join(tmpdir(), `never-${process.pid}`), "brain/none.bundle").stderr, /none\.bundle is not in the bundle store/);
	assert.deepEqual(
		bare.lines.filter((l) => /finding: cycle brain\./.test(l)).map((l) => l.replace(/: no brain was given.*/, "")),
		["control: finding: cycle brain.reverify", "control: finding: cycle brain.bundle", "control: finding: cycle brain.rebuild", "control: finding: cycle brain.sweep"],
		"with one variable missing, the brain's cycles stay findings",
	);
	assert.deepEqual([good, bare].map((e) => e.lines.some((l) => l.startsWith("control: finding: port claims"))), [false, true], "without a brain, no decision may cite a claim");
	assert.equal((await completed(other, "brain.reverify")) + (await completed(other, "brain.bundle")), 0);
});
