// Control's process on Postgres (build plan PR-17): G-31's start check through the entry, one virtual Monday on the
// rehearsal's offset clock with fake executor ports, and control's port for the executor host's forwards.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/loop/main.db.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "../../db/db-test.ts";
import { OWNER_DECISION_IDS } from "../../core/authority/owner-decisions.ts";
import { signDocument } from "../../core/authority/signed.ts";
import { type LegalEntityId, newId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { loopClock, offsetClock } from "../../../rehearsal/clock.ts";
import { authority } from "../authority/authority.ts";
import { type Scratch, scratch, world as treasuryWorld } from "../treasury/fixture.ts";
import { addDays, CYCLES, dayOf, plan, zoned } from "./cycles.ts";
import type { Heartbeat } from "./heartbeat.ts";
import { type ControlDeps, type ControlEnv, macOf, MAC_HEADER, startControl } from "./main.ts";

const TZ = "America/Denver";
const MIN = 60_000;
const at = (t: number) => new Date(t).toISOString() as Instant;
const owner = generateKeyPairSync("ed25519");
const signing = generateKeyPairSync("ed25519");
const INTERNAL = randomBytes(32).toString("base64url");
const keys = { owner: owner.publicKey, signing: signing.privateKey, internal: INTERNAL, unsubscribe: randomBytes(32) };
const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
// The cycles no producer runs in control's process yet, as the startup log names them.
const MISSING = ["reconcile.daily", "venture.daily_review", "research.weekly_review", "capital.weekly_review", "close.monthly", "scoring.monthly", "audit.segment", "audit.verification", "transcript.purge", "mail.subscriptions", "mail.isolation_test"];

let s: Scratch;
let controlUrl: string;
before(async () => {
	s = await scratch("main");
	const u = new URL(s.url);
	u.username = "office_control";
	controlUrl = u.toString();
});
after(async () => {
	await s.drop();
});

// An entity with its treasury policy and the company's roles, and, unless `without` names one, every owner decision
// signed by the owner key.
async function world(without?: string) {
	const w = await treasuryWorld(s);
	for (const t of ["owner", "ceo", "controller", "compliance", "platform_lead"]) await s.admin.query("insert into role values ($1, null, $2)", [newId("role"), t]);
	const a = authority({ pool: s.control, entity: w.entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating: { challenge: { funding_share_of_limit_basis_bps: 0, wind_down: true, connector_data_class_change: true }, auto_approve_action_kinds: [] }, claims: async () => new Map() });
	const decisions = Object.fromEntries(OWNER_DECISION_IDS.filter((id) => id !== without).map((id) => [id, { answer: `as the charter says for ${id}`, decided_on: "2026-11-30", review_on: "2027-11-30" }]));
	const r = await a.signOwnerDecisions(signDocument({ editor: "owner", effective_at: "2026-11-30T00:00:00.000Z", decisions }, owner.privateKey));
	assert.ok(r.ok, JSON.stringify(r));
	return w.entity;
}

const env = (entity: LegalEntityId, OFFICE_ENV: ControlEnv["OFFICE_ENV"]): ControlEnv => ({ OFFICE_ENV, DATABASE_URL: controlUrl, ENTITY: entity, ENTITY_TZ: TZ, PORT: 0, EXECUTOR_INTERNAL: "http://127.0.0.1:9", SITES_DOMAIN: "sites.test" });
const fakePorts: ControlDeps["ports"] = { backfill: async () => [], versions: async () => [], dispatch: async () => ({ started: [], running: false }), effects: async () => [] };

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
		ventureSources: {},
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
	const wired = CYCLES.filter((x) => !MISSING.includes(x.name));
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
	for (const name of ["treasury.weekly_review", "money.invariants", "library.updates", "venture.evaluation", "brain.bundle", "brain.reverify", "synthetic.hourly"])
		assert.ok(rows.some((r) => r.loop === name && r.state === "completed"), `${name} ran that day`);
	assert.deepEqual(rows.filter((r) => MISSING.includes(r.loop)), [], "no cycle without a producer is recorded");
	assert.ok(beats.filter((b) => b === "watchdog").length >= 24 + 1, "the watchdog passed at each jump of 15 minutes or more");
	assert.deepEqual(c.findings.filter((f) => f.startsWith("cycle ")).map((f) => f.split(":")[0]), MISSING.map((m) => `cycle ${m}`));
	for (const f of c.findings) assert.ok(log.includes(`control: finding: ${f}`), `the startup log names ${f}`);
	assert.deepEqual(fetched, [], "no venture operates, so no site was fetched");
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
	} finally {
		await c.stop();
	}
});
