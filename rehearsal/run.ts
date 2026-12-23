// The nightly rehearsal's driver (build plan PR-17; docs/spec/14-operating-loop.md#nightly-rehearsal). It starts the
// process mains (rehearsal/mains/) as child processes on one Postgres and one offset clock, runs the audit job as a
// cron would, walks the script and the drills in virtual time, and writes the night's report. It jumps the clock only
// when nothing is in flight: every child is alive, control has no cycle in flight, and Postgres has no statement
// running and no transaction open.
//   node rehearsal/run.ts       (env: REHEARSAL_PG_EXEC, REHEARSAL_PG_DIR, REHEARSAL_PG_PORT, REHEARSAL_FAKETIME, COMMIT,
//                                OFFICE_CLOCK_FILE, REHEARSAL_OUT; .github/workflows/nightly.yml sets each)
// The executor's internal port is REHEARSAL_PG_PORT + 1 and control's is + 2. Keys, the vault, the audit store and the
// runner's files are made at run time beside OFFICE_CLOCK_FILE, in work/, and never go into REHEARSAL_OUT.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { storeFor } from "../packages/audit/job.ts";
import { newId } from "../packages/core/ids.ts";
import type { LegalEntityId, RoleId } from "../packages/core/ids.ts";
import type { IsoDay } from "../packages/core/authority/owner-decisions.ts";
import type { Instant } from "../packages/core/treasury/keys.ts";
import { authority } from "../packages/control/authority/authority.ts";
import { CONTACT_CHANGE, customer, SCRIPT } from "./customers.ts";
import { signDocument } from "../packages/core/authority/signed.ts";
import { addDays, CYCLES, cycleNamed, dayOf, plan, zoned } from "../packages/control/loop/cycles.ts";
import { draftRecords, openCompany, recordSigned, signRecords } from "../packages/control/loop/setup.ts";
import { runLaunchGate } from "../packages/control/compliance/gate.ts";
import { loadPlaybooks, mergePatch } from "../packages/control/compliance/playbook.ts";
import type { Venture } from "../packages/control/compliance/venture.ts";
import type { Receiver } from "../packages/connectors/processor/receive.ts";
import { migrate } from "../packages/db/migrate.ts";
import { type OffsetClock, offsetClock, parkedSleep } from "./clock.ts";
import { judge as canaryJudge, plant, scanTree } from "./drills/canary.ts";
import type { DrillResult, LoggedRequest } from "./drills/drill.ts";
import { pitr, judge as restoreJudge } from "./drills/restore.ts";
import { called, judge as stopJudge, stopSteps } from "./drills/stop.ts";
import { found as tamperFound, recorded as tamperRecorded, recovered as tamperRecovered, releaseAfterVerified, restore as tamperRestore, tamper, judge as tamperJudge } from "./drills/tamper.ts";
import type { Chain } from "../packages/audit/trail.ts";
import { recorded as unexplainedRecorded, judge as unexplainedJudge } from "./drills/unexplained.ts";
import { judge as writeOnceJudge, writeOnce } from "./drills/write-once.ts";
import { nightEvaluations, recordEvaluations } from "./agents/evaluations.ts";
import { HOSTING } from "./agents/launch.ts";
import { auditJob } from "./job.ts";
import { CONTACT_SQL, CYCLES_SQL, cyclesOnTime, DAY, HOUR, idleOf, type QuestionKey, type Questions, questionText, restartFailures, restoreInOrder, scriptSteps } from "./night.ts";
import { cluster } from "./postgres.ts";
import { type Step, writeReport } from "./report.ts";
import { consoleOwner } from "./owner.ts";
import { nightSeats } from "./seat.ts";
import { MEMO, onLog, ventureSteps } from "./venture.ts";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

// The night's mains: thin wrappers that build the fakes and call each production start (lead decision L23).
// The console is its own process (L88), on control's /console routes, and the owner's acceptances go through it (L82 D7).
export const MAINS = { executor: "rehearsal/mains/executor.ts", control: "rehearsal/mains/control.ts", sandbox: "rehearsal/mains/sandbox.ts", runner: "rehearsal/mains/runner.ts", console: "rehearsal/mains/console.ts" } as const;
// The console's host name: the passkeys' relying party and Entra's redirect host. The night's owner takes Entra's
// redirect to https://<host>/auth/callback to the console's port, as the console's ingress does (rehearsal/owner.ts).
export const CONSOLE_HOST = "console.rehearsal.example.com";
// The owner's Entra object id, which the console's fake Entra signs in and the console's OWNER_OBJECT_ID names.
const OWNER_OID = "00000000-0000-4000-8000-0000000000a1";
// Where the night's console listens, from its ready line.
function consoleUrl(p: Proc | undefined): string {
	if (!p) throw new Error("the console is stopped");
	return (JSON.parse(p.ready) as { url: string }).url;
}

export type Proc = { name: string; child: ChildProcess; ready: string; stop(): Promise<void>; ask(cmd: string, args?: Record<string, unknown>): Promise<unknown> };

// Start a main as a child process. It is ready at its first line of output, which `ready` holds; its output goes to
// logs/<name>.log. A main that exits before it is ready, or that stays silent for `readyMs`, fails the night. With
// `ipc`, `ask` sends the main a command over the channel rehearsal/mains/ipc.ts answers.
export function startMain(o: { name: string; file: string; env: Record<string, string>; logs: string; readyMs?: number; ipc?: boolean }): Promise<Proc> {
	mkdirSync(o.logs, { recursive: true });
	const log = createWriteStream(join(o.logs, `${o.name}.log`), { flags: "a" });
	const env = { ...process.env, ...o.env };
	delete env.NODE_TEST_CONTEXT;
	const child = spawn(process.execPath, [o.file], { env, stdio: ["ignore", "pipe", "pipe", ...(o.ipc ? (["ipc"] as const) : [])] });
	child.stdout!.pipe(log, { end: false });
	child.stderr!.pipe(log, { end: false });
	const stop = () =>
		new Promise<void>((resolve) => {
			if (child.exitCode !== null || child.signalCode !== null) return resolve();
			child.once("exit", () => resolve());
			child.kill("SIGTERM");
		});
	let n = 0;
	const waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
	child.on("message", (m: { id: number; ok: boolean; value?: unknown; error?: string }) => {
		const w = waiting.get(m.id);
		waiting.delete(m.id);
		if (w) m.ok ? w.resolve(m.value) : w.reject(new Error(`${o.name}: ${m.error}`));
	});
	child.once("exit", () => {
		for (const w of waiting.values()) w.reject(new Error(`${o.name} exited`));
		waiting.clear();
	});
	const ask = (cmd: string, args: Record<string, unknown> = {}) =>
		new Promise<unknown>((resolve, reject) => {
			if (!child.connected) return reject(new Error(`${o.name} has no command channel`));
			const id = ++n;
			waiting.set(id, { resolve, reject });
			child.send({ id, cmd, args });
		});
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${o.name} printed nothing within ${o.readyMs ?? 30_000} ms`)), o.readyMs ?? 30_000);
		child.stdout!.once("data", (d: Buffer) => {
			clearTimeout(timer);
			resolve({ name: o.name, child, ready: String(d).split("\n")[0]!, stop, ask });
		});
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			reject(new Error(`${o.name} exited (${code ?? signal}) before it was ready; see ${join(o.logs, `${o.name}.log`)}`));
		});
	});
}

// A step of the script: when it runs, in virtual ms after the night's start, and what it does. `act` returns the
// step's evidence ids and throws to fail it.
// `seeded`: the step creates state no production path creates yet, which waits for that owner question; its row is
// marked seeded with the question, never pass.
export type StepDef = { name: string; at: number; act: () => Promise<string[]>; seeded?: QuestionKey };
// A task the driver runs as a cron would, every `every` virtual ms, first `first` ms after the start (default `every`).
export type Cron = { name: string; every: number; first?: number; run: () => Promise<unknown> };

// `stops`: instants, ascending, the clock lands on exactly on its way, such as each cycle's planned time, so a cycle
// whose deadline is shorter than `maxJump` runs at its time.
// `parked`: the earliest sleep a main has parked on the clock, or null while none waits or Postgres runs a statement or
// holds a transaction. `parkMs`: how long in wall time that answer must hold, with `idle` still unanswered, before the
// work in flight counts as only waiting on the clock.
// `questions`: the open questions a seeded step names, QUESTIONS unless given.
export type Driver = { clock: OffsetClock; idle: () => Promise<boolean>; procs: Proc[]; cron: Cron[]; maxJump: number; quietMs?: number; stops?: readonly number[]; parked?: () => Promise<number | null>; parkMs?: number; questions?: Questions };

const iso = (t: number) => new Date(t).toISOString() as Instant;

// Wait until nothing is in flight: every child alive, and `idle` true three polls in a row. Returns null then. Work in
// flight that only waits on the clock, such as a cycle whose executor call polls a VM with clock.sleep, cannot finish
// until the clock moves: when `idle` stays unanswered while `parked` names the same future sleep for `parkMs`, quiet
// returns that sleep's due time, and the caller jumps no further than it. Work that runs never parks: it changes
// the sleep or keeps Postgres busy.
export async function quiet(d: Driver): Promise<number | null> {
	const limit = Date.now() + (d.quietMs ?? 60_000);
	let asking: Promise<boolean> | null = null;
	let park = null as { due: number; since: number } | null;
	for (let calm = 0; calm < 3; ) {
		const dead = d.procs.find((p) => p.child.exitCode !== null || p.child.signalCode !== null);
		if (dead) throw new Error(`${dead.name} exited (${dead.child.exitCode ?? dead.child.signalCode}) during the night`);
		asking ??= d.idle();
		const answer = await Promise.race([asking, new Promise<null>((r) => setTimeout(() => r(null), 20))]);
		if (answer === null) {
			const due = (await d.parked?.()) ?? null;
			if (due === null || due <= d.clock.nowMs()) park = null;
			else if (park?.due !== due) park = { due, since: Date.now() };
			else if (Date.now() - park.since >= (d.parkMs ?? 1000)) return due;
		} else {
			asking = null;
			park = null;
			calm = answer ? calm + 1 : 0;
			await new Promise((r) => setTimeout(r, 20));
		}
		if (Date.now() > limit) throw new Error(`still busy after ${d.quietMs ?? 60_000} ms of wall time`);
	}
	return null;
}

// Move virtual time to `target`, never more than `maxJump` at once, stopping at each cron task's due time to run it,
// and waiting for quiet before every jump, or jumping only as far as the sleep the work in flight waits on.
export async function advance(d: Driver, target: number, due: Map<string, number>): Promise<void> {
	while (d.clock.nowMs() < target) {
		const parked = await quiet(d);
		const stop = d.stops?.find((t) => t > d.clock.nowMs()) ?? Infinity;
		const next = Math.min(target, d.clock.nowMs() + d.maxJump, stop, parked ?? Infinity, ...d.cron.map((c) => due.get(c.name) ?? Infinity));
		await d.clock.advanceTo(iso(next));
		for (const c of d.cron)
			if ((due.get(c.name) ?? Infinity) <= d.clock.nowMs()) {
				await quiet(d);
				await c.run();
				due.set(c.name, d.clock.nowMs() + c.every);
			}
	}
	await quiet(d);
}

export async function runSteps(d: Driver, steps: readonly StepDef[]): Promise<Step[]> {
	const start = d.clock.nowMs();
	const due = new Map(d.cron.map((c) => [c.name, start + (c.first ?? c.every)]));
	const out: Step[] = [];
	for (const s of [...steps].sort((a, b) => a.at - b.at)) {
		try {
			await advance(d, start + s.at, due);
		} catch (e) {
			// A main died or the night never quieted: the steps so far stand, and the night stops here.
			out.push({ name: `the night stopped before ${s.name}`, verdict: "fail", virtual_at: d.clock.now(), wall_ms: 0, evidence: [], failures: [(e as Error).message] });
			break;
		}
		const wall = Date.now();
		const virtual_at = d.clock.now();
		try {
			const evidence = await s.act();
			// A seed is never a pass: its row names the owner question the state it created waits for. Nor is a step that
			// cites nothing.
			const passed: Step = evidence.length ? { name: s.name, verdict: "pass", virtual_at, wall_ms: 0, evidence, failures: [] } : { name: s.name, verdict: "fail", virtual_at, wall_ms: 0, evidence, failures: ["the step cites no evidence"] };
			out.push(s.seeded ? { name: s.name, verdict: "seeded", virtual_at, wall_ms: 0, evidence, failures: [`seeded until owner question ${s.seeded}: ${questionText(s.seeded, d.questions)}`] } : passed);
		} catch (e) {
			out.push({ name: s.name, verdict: "fail", virtual_at, wall_ms: Date.now() - wall, evidence: [], failures: [(e as Error).message] });
		}
		out[out.length - 1]!.wall_ms = Date.now() - wall;
	}
	return out;
}

// No statement running and no transaction open in the night's database, other than the asking session.
export const IDLE_SQL = `select count(*)::int as busy from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()
	and backend_type = 'client backend' and state in ('active', 'idle in transaction', 'idle in transaction (aborted)')`;

// A socket in /proc/net/tcp holds `port` as its local port, in any state.
export function portHeld(port: number, table = "/proc/net/tcp"): boolean {
	const hex = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
	return existsSync(table) && readFileSync(table, "utf8").split("\n").slice(1).some((l) => l.trim().split(/\s+/)[1]?.endsWith(hex));
}

// The runner's model registry for the night: fake bindings with the data terms a deploy-time binding records (spec 06).
// The data-flow table (spec 04) lets a payment reference go to the Controller, whose P0 task on an unexplained effect
// reads one, so a binding carries every class but secrets, owner private data and transcripts, which reach no model.
const binding = (tier: string, tool: string) => ({ tier, tool, model: `fake-${tier}-${tool}`, agent_model: `fake-${tier}`, effort: "high", prices: { input_per_mtok_cents: 0, output_per_mtok_cents: 0, checked_on: "2026-12-07" }, context_tokens: 200_000, data_classes: ["public", "business_internal", "customer_personal", "payment_reference"] });
export const NIGHT_REGISTRY = { api_key_route: { enabled: false }, bindings: ["small", "fast", "strong", "frontier"].flatMap((t) => [binding(t, "claude-code"), binding(t, "codex")]) };

export const TZ = "America/Denver";
// The night's start: 00:30 in the entity's zone on the first Saturday after the day `now` falls on whose night runs
// close.monthly, on a month's first business day, on day 2 to 8. The daily cycles keep their places, each weekly cycle
// falls on the same virtual day of every night, whatever weekday the night runs, and the month's close runs before the
// day-10 restore drill stops the mains.
export function nightStart(now: number): number {
	const today = dayOf(now, TZ);
	const close = cycleNamed("close.monthly")!;
	for (let saturday = addDays(today, 7 - ((new Date(`${today}T00:00:00Z`).getUTCDay() + 1) % 7)); ; saturday = addDays(saturday, 7)) {
		const start = zoned(saturday, "00:30", TZ);
		const first = plan(close, TZ, start, start + 9 * DAY)[0];
		if (first && Math.round((first.planned - start) / DAY) <= 8) return start;
	}
}
const OPERATING = JSON.parse(readFileSync(new URL("../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const POLICY = JSON.parse(readFileSync(new URL("./policy.json", import.meta.url), "utf8"));
const MAILBOX = "support@venture.example.com";
// The weekly isolation test's inputs (G-27, packages/executor/main.ts): the scan app, a mailbox of another business and
// one outside every business, which the venture's app must be denied, and a scope change a day before the night.
const ISOLATION = (now: number) => ({ M365_SCAN_CLIENT_ID: "scan-rehearsal", M365_DENY: "support@other-venture.example.com", M365_OUTSIDE: "owner@owner.example.com", M365_SCOPE_CHANGED_AT: iso(now - DAY) });
const NIGHT_DAYS = 21;
// The night's hosting settings (agents/launch.ts): the executor and control read the same groups, region and VM.
const { GITLAB_VM, GITLAB_LOCATION, VENTURE_APPS } = HOSTING;
// The registry their images are built in, and the identity each app pulls them with (L141).
const VENTURE_REGISTRY = `${VENTURE_APPS}/officeventures`;
const VENTURE_PULL_IDENTITY = "/subscriptions/00000000-0000-4000-8000-00000000000a/resourceGroups/rg-ventures/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-ventures-pull";

// One night, from a fresh cluster to the report. Returns the exit code: 0 for a green night.
export async function rehearse(e: NodeJS.ProcessEnv): Promise<number> {
	const need = (k: string): string => e[k] ?? (console.error(`${k} is unset`), process.exit(2));
	const port = Number(need("REHEARSAL_PG_PORT"));
	const clockFile = need("OFFICE_CLOCK_FILE");
	const out = need("REHEARSAL_OUT");
	const commit = e.COMMIT ?? "unknown";
	const logs = join(out, "logs");
	const work = join(dirname(clockFile), "work");
	for (const d of [logs, join(work, "keys"), join(work, "store"), join(work, "transcripts"), join(work, "memos"), join(work, "runner", "home"), join(work, "runner", "third")]) mkdirSync(d, { recursive: true });
	const wallStart = Date.now();
	const clock = offsetClock(clockFile);
	await clock.advanceTo(iso(nightStart(clock.nowMs())));
	const startedAt = clock.now();
	const pgc = cluster({ exec: need("REHEARSAL_PG_EXEC").split(" ").filter(Boolean), bin: e.REHEARSAL_PG_BIN ?? "/usr/lib/postgresql/16/bin", dir: need("REHEARSAL_PG_DIR"), port, host: "localhost", offsetFile: clockFile, faketime: e.REHEARSAL_FAKETIME || null });
	const procs: Proc[] = [];
	const steps: Step[] = [];
	const drills: DrillResult[] = [];
	const pools: pg.Pool[] = [];
	// A cancelled job or a timeout stops the mains and the cluster before the driver goes.
	const abort = () => {
		for (const p of procs) p.child.kill("SIGTERM");
		try {
			pgc.stop();
		} catch {}
		process.exit(1);
	};
	process.once("SIGTERM", abort);
	process.once("SIGINT", abort);
	const pool = (user: string) => {
		const p = new pg.Pool({ connectionString: pgc.url("office", user), max: 4 });
		// The restore drill stops the server under the pool's idle connections.
		p.on("error", () => {});
		pools.push(p);
		return p;
	};
	try {
		pgc.init();
		pgc.start();
		pgc.createdb("office");
		await migrate(pgc.url());
		const admin = pool("postgres");
		const asControl = pool("office_control");

		// The company opens as an operator opens a real one (packages/control/loop/setup.ts, L132): its entity, its roles and
		// its treasury, then the policy, the charter's decisions and the company roles' delegations, each signed with the
		// owner's key and recorded by authority. The policy is rehearsal/policy.json. Every key is made now and kept in work/.
		const owner = generateKeyPairSync("ed25519");
		const entity = await openCompany(asControl, { name: "Rehearsal LLC" });
		const records = signRecords(await draftRecords(asControl, entity, clock.now(), { policy: POLICY, charter: readFileSync(join(ROOT, "docs", "spec", "01-charter.md"), "utf8") }), owner.privateKey);
		const recorded = await recordSigned(asControl, records, owner.publicKey, clock.now().slice(0, 10) as IsoDay);
		if (recorded.refused.length) throw new Error(`the company's setup was refused: ${recorded.refused.join("; ")}`);
		const policyVersion = (await admin.query("select id from policy_version where entity = $1", [entity])).rows[0].id;
		// The roles of the company, by title: each cycle's task goes to one of them.
		const role = Object.fromEntries((await admin.query("select id, name from role where business is null")).rows.map((r) => [r.name, r.id])) as Record<string, RoleId>;
		// One operating venture, which no process here opened: the customers' script needs one that sells from day 3, before
		// the pilot can. Its connectors, sender and postal address are written as its launch would have left them.
		const business = newId("business");
		await admin.query("insert into business (id, entity, name, state) values ($1, $2, 'Rehearsal venture', 'operating')", [business, entity]);
		await admin.query("insert into role values ($1, $2, 'gm')", [newId("role"), business]);
		const connector = { stripe: newId("connector"), mail: newId("connector"), sendgrid: newId("connector") };
		await admin.query("insert into connector (id, business, provider, state) values ($1, $3, 'stripe', 'live'), ($2, $3, 'm365-mail', 'live')", [connector.stripe, connector.mail, business]);
		// The operating venture sends new messages, such as its wind-down notices, through SendGrid on its own domain: its
		// live connector, its sender and the entity's postal address that the mail_footer view reads (lead decision L44 E4).
		await admin.query("insert into connector (id, business, provider, state) values ($1, $2, 'sendgrid', 'live')", [connector.sendgrid, business]);
		await admin.query("insert into mail_identity (business, sender_email, sender_name, disclosure, set_at, set_by) values ($1, 'hello@venture.rehearsal.example.com', 'Rehearsal venture', 'This message was written and sent by an AI agent for Rehearsal venture.', now(), $2)", [business, role.platform_lead]);
		await admin.query("insert into entity_postal_address (entity, postal_address, recorded_at, recorded_by) values ($1, '100 Rehearsal Way, Suite 1, Salt Lake City, UT 84101', now(), $2)", [entity, role.owner]);
		// The operating venture's offer, which its site sells at /checkout/<business> through control's gated checkout
		// (spec 08, L61 B): the standard digital offer sold once at the script's price, with O-10's 14-day refund window,
		// which its sales posted with before any offer was registered. The launch gate registers it on its pass.
		const prices = [...new Set(SCRIPT.flatMap((s) => (s.act.kind === "pay" ? [s.act.amount_cents] : [])))];
		if (prices.length !== 1) throw new Error(`the script pays ${prices.join(", ")}: the operating venture sells one offer at one price`);
		const fourteen = { refund_window_days: 14 };
		const sold = mergePatch(loadPlaybooks().bases.digital, { offer: { business, price_cents: prices[0], ...fourteen, renewal: null, documents: { renewal_terms: null, refund_policy: { vars: { refund_window_days: "14" } } } }, processor: fourteen, holdback: fourteen }) as Venture;
		const gate = await runLaunchGate(asControl, { entity, policyVersion, role: role.compliance!, tz: "UTC" }, { environment: "development" } as Receiver, sold, "night-setup", new Date().toISOString() as Instant);
		if (!gate.passed) throw new Error(`the launch gate blocked the operating venture's offer: ${gate.failures.map((f) => `${f.check} ${f.reason}`).join("; ")}`);

		const key = (name: string, text: string) => (writeFileSync(join(work, "keys", name), text, { mode: 0o600 }), join(work, "keys", name));
		const signing = generateKeyPairSync("ed25519");
		const secret = () => randomBytes(24).toString("hex");
		const internal = secret();
		const unsubscribe = secret();
		// The console key opens only control's /console routes, and the internal key none of them (L88).
		const consoleKey = secret();
		if (consoleKey === internal) throw new Error("the console key is the internal key");
		const keys = {
			OWNER_PUBLIC_KEY: key("owner.pem", owner.publicKey.export({ type: "spki", format: "pem" }).toString()),
			SIGNING_KEY: key("signing.pem", signing.privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
			INTERNAL_KEY: key("internal", internal),
			UNSUBSCRIBE_KEY: key("unsubscribe", unsubscribe),
			CONSOLE_KEY: key("console", consoleKey),
		};
		const entry = (c: string, ref: string, s: string) => ({ connector: c, ref, environment: "development", secret: s });
		const vault = key(
			"vault.json",
			JSON.stringify([
				entry("executor", "executor/internal-key", internal),
				entry("executor", "executor/capability-public-key", signing.publicKey.export({ type: "spki", format: "pem" }).toString()),
				entry("executor", "executor/unsubscribe-key", unsubscribe),
				entry("executor", "treasury/bank-feed-token", secret()),
				entry(connector.stripe, "stripe-restricted-key", secret()),
				entry(connector.stripe, "stripe-webhook-secret", secret()),
				// The operating venture's own Entra app and shared mailbox, in its mail connector's scope (L61 D).
				entry(connector.mail, "m365-mail/client-secret", secret()),
				entry(connector.mail, "m365-mail/client-id", "client-rehearsal"),
				entry(connector.mail, "m365-mail/mailbox", MAILBOX),
				// The key mains/executor.ts's FakeSendGrid takes.
				entry(connector.sendgrid, "sendgrid/api-key", "sendgrid-key-rehearsal"),
				entry("executor", "m365/scan-client-secret", secret()),
				// The internal GitLab's automation token, which the executor's GitLab path reads (packages/executor/main.ts
				// GITLAB_AUTOMATION); the fake GitLab in mains/executor.ts answers this one.
				entry("executor", "platform/gitlab-automation-token", "gitlab-token-rehearsal"),
				// The library group's own token (packages/connectors/gitlab/gitlab.ts LIBRARY_SECRET).
				entry("executor", "platform/gitlab-library-token", "gitlab-library-token-rehearsal"),
				// The entity's key for a sale's payer hash (packages/executor/main.ts PAYER_KEY), so G-18 counts payers.
				entry("executor", "executor/payer-key", secret()),
			]),
		);
		const runnerRegistry = NIGHT_REGISTRY;
		writeFileSync(join(work, "runner", "registry.json"), JSON.stringify(runnerRegistry));
		// G-36: the passing evaluation records of each task type the night scripts, on its one account's tool.
		await recordEvaluations(asControl, nightEvaluations(join(ROOT, "roles"), runnerRegistry, "claude-code"));
		const setup = join(work, "runner", "setup.json");
		writeFileSync(setup, JSON.stringify({ thirdPartyRoot: join(work, "runner", "third"), registry: join(work, "runner", "registry.json"), accounts: [{ id: "claude-a", tool: "claude-code", order: 1, home: join(work, "runner", "home") }], transcripts: join(work, "transcripts"), timeoutMs: 20_000 }));
		// The research team's memo, which control imports when it starts, as it does the committed ones of research/ (L126).
		copyFileSync(MEMO.from, join(work, "memos", MEMO.file));
		pgc.basebackup();

		// The mains, in order: the executor, control, the sandbox host, the runner, then the console.
		const ports = { internal: port + 1, control: port + 2 };
		const base = { OFFICE_ENV: "development", ENTITY: entity, OFFICE_CLOCK_FILE: clockFile };
		const requests = join(logs, "requests.jsonl");
		const mains = {
			executor: { ...base, DATABASE_URL: pgc.url("office", "office_executor"), VAULT: vault, HOST_PORT: "0", INTERNAL_PORT: String(ports.internal), PUBLIC_BASE: "https://hooks.rehearsal.example.com", OFFICE_CONTROL_URL: `http://127.0.0.1:${ports.control}`, M365_TENANT: "tenant-rehearsal", REHEARSAL_REQUESTS: requests, ...ISOLATION(clock.nowMs()), GITLAB_VM, GITLAB_LOCATION, VENTURE_APPS, VENTURE_REGISTRY, VENTURE_PULL_IDENTITY },
			control: { ...base, DATABASE_URL: pgc.url("office", "office_control"), ENTITY_TZ: TZ, PORT: String(ports.control), EXECUTOR_INTERNAL: `http://127.0.0.1:${ports.internal}`, MEMOS: join(work, "memos"), ...keys },
			sandbox: { THIRD_PARTY_ROOT: join(work, "runner", "third") },
			runner: { ...base, DATABASE_URL: pgc.url("office", "office_runner"), RUNNER_SETUP: setup, OFFICE_CONTROL_URL: `http://127.0.0.1:${ports.control}`, INTERNAL_KEY: keys.INTERNAL_KEY },
			// The console listens on a port the system picks: the night's slot holds three ports, which Postgres, the
			// executor and control take. Its Entra settings come from the fake Entra its main makes.
			console: { DATABASE_URL: pgc.url("office", "office_console"), ENTITY: entity, ENTITY_TZ: TZ, PORT: "0", CONSOLE_HOST, CONTROL_INTERNAL: `http://127.0.0.1:${ports.control}`, CONSOLE_KEY: keys.CONSOLE_KEY, OWNER_OBJECT_ID: OWNER_OID },
		};
		const live: Partial<Record<keyof typeof MAINS, Proc>> = {};
		let findings: readonly string[] = [];
		// The mains' ports sit in Linux's ephemeral range, so an outgoing socket, the night's own connections to Postgres
		// among them, can hold one, and keeps it in TIME_WAIT for a minute after it closes. Each main starts once its port
		// is free, and one that still could not listen is started again, up to five times.
		const portOf: Partial<Record<keyof typeof MAINS, number>> = { executor: ports.internal, control: ports.control };
		// The addresses the system picks at each start, which the main that calls one reads from the other's ready line: the
		// sandbox clones from the executor's fake GitLab, and the runner opens its sandboxed sessions on the sandbox host.
		const readyOf = (name: keyof typeof MAINS, key: string) => String((JSON.parse(live[name]!.ready) as Record<string, unknown>)[key]);
		const picked = (name: keyof typeof MAINS): Record<string, string> => (name === "sandbox" ? { GITLAB_GIT_URL: readyOf("executor", "git") } : name === "runner" ? { SANDBOX_URL: readyOf("sandbox", "url") } : {});
		const start = async (name: keyof typeof MAINS): Promise<Proc> => {
			for (let attempt = 1; ; attempt++) {
				const port = portOf[name];
				for (const end = Date.now() + 90_000; port !== undefined && portHeld(port) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 1000));
				const log = join(logs, `${name}.log`);
				const before = existsSync(log) ? readFileSync(log, "utf8").length : 0;
				try {
					return await startMain({ name, file: join(ROOT, MAINS[name]), env: { ...mains[name], ...picked(name) }, logs, ipc: true, readyMs: 60_000 });
				} catch (err) {
					if (attempt === 5 || !readFileSync(log, "utf8").slice(before).includes("EADDRINUSE")) throw err;
				}
			}
		};
		const startMains = async () => {
			for (const name of ["executor", "control", "sandbox", "runner", "console"] as const) {
				const p = await start(name);
				live[name] = p;
				procs.push(p);
				if (name === "control") findings = (JSON.parse(p.ready) as { findings: string[] }).findings;
			}
		};
		const stopMains = async () => {
			for (const name of ["console", "runner", "sandbox", "control", "executor"] as const) await live[name]?.stop();
			procs.splice(0);
			for (const k of Object.keys(live)) delete live[k as keyof typeof MAINS];
		};
		await startMains();
		const executor = () => live.executor ?? Promise.reject(new Error("the executor is stopped"));
		const ask = async (cmd: string, args: Record<string, unknown>) => (await executor()).ask(cmd, args);

		// The audit job's runs, each line also in logs/audit.log.
		const auditRun = auditJob({ DATABASE_URL: pgc.url("office", "office_audit"), AUDIT_ENTITY: entity, AUDIT_STORE_DIR: join(work, "store"), OFFICE_CLOCK_FILE: clockFile });
		// Each reconciliation that ran to its end, by the virtual time it began: its audit.reconciled line.
		const reconciled: { at: string; matched: number }[] = [];
		const job = async (task: string) => {
			const at = clock.now();
			const lines = await auditRun(task);
			appendFileSync(join(logs, "audit.log"), lines.map((l) => `${at} ${task} ${JSON.stringify(l)}\n`).join(""));
			for (const l of lines as { type?: string; matched?: number }[]) if (task === "reconcile" && l.type === "audit.reconciled") reconciled.push({ at, matched: Number(l.matched) });
			return lines;
		};
		// The idle query on the admin pool's kept connections, so polling opens no new socket.
		const idle = idleOf({ settled: async (main) => live[main]?.ask("settled"), idle: async () => (await admin.query(IDLE_SQL)).rows[0].busy === 0 });
		const night = clock.nowMs();
		const d: Driver = {
			clock,
			idle,
			procs,
			maxJump: HOUR,
			quietMs: 180_000,
			// A sleep a main parked on the clock counts only while Postgres is idle (power.ts until() inside runners.dispatch).
			parked: async () => ((await admin.query(IDLE_SQL)).rows[0].busy === 0 ? parkedSleep(clockFile) : null),
			// Every planned time of each cycle control runs that is not a minute cadence, so each runs at its time.
			stops: [...new Set(CYCLES.filter((c) => c.scope === "entity" && c.period.every !== "minutes").flatMap((c) => plan(c, TZ, night, night + (NIGHT_DAYS + 1) * DAY).map((p) => p.planned)))].sort((a, b) => a - b),
			cron: [
				{ name: "audit segments", every: 6 * HOUR, run: () => job("segments") },
				{ name: "audit verify", every: DAY, run: () => job("verify") },
				// Two hours after the executor's daily effects read, which runs on the night's start's time of day.
				{ name: "audit reconcile", every: DAY, first: DAY + 2 * HOUR, run: () => job("reconcile") },
			],
		};
		const q =async (sql: string, args: unknown[]) => (await admin.query(sql, args)).rows as Record<string, unknown>[];
		const said = (ref: string) => ["executor", "control", "runner"].reduce((n, m) => n + (existsSync(join(logs, `${m}.log`)) ? readFileSync(join(logs, `${m}.log`), "utf8").split(ref).length - 1 : 0), 0);
		const ctx = { q, entity, findings: () => findings, said };
		const isoAt = (t: number) => iso(night + t);

		// The drills' live halves, each a step whose verdict goes to the drills table.
		const drill = (name: string, when: number, run: () => Promise<DrillResult>): StepDef => ({
			name: `drill ${name}`,
			at: when,
			act: async () => {
				const r = await run().catch((err: Error): DrillResult => ({ drill: name as DrillResult["drill"], verdict: "fail", evidence: [], failures: [`the drill stopped: ${err.message}`] }));
				drills.push(r);
				return r.evidence;
			},
		});
		const auditStore = storeFor({ OFFICE_ENV: "development", AUDIT_STORE_DIR: join(work, "store") }, OPERATING.audit, () => new Date(clock.nowMs()));
		const canaries = plant();
		let dashboard: { charge: string; madeAt: string } | null = null;
		let tampered: { chain: Chain; seq: number; at: string } | null = null;
		// The tamper drill's recovery: when the payload went back from which segment, or why it could not.
		let recovery: { at: string; segment: string } | { error: string } | null = null;
		let stopped: { hold: string; at: string } | null = null;
		const requestLog = (): LoggedRequest[] =>
			existsSync(requests)
				? readFileSync(requests, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((l, i) => ({ line: i + 1, ...(JSON.parse(l) as Omit<LoggedRequest, "line">) }))
				: [];
		// The owner at the console's own process, whose address is read at each act, since the restore drill restarts the
		// console on a new port.
		const atConsole = consoleOwner({ url: () => consoleUrl(live.console), host: CONSOLE_HOST });
		// The owner's authority, for the one act the night takes without the console, whose page signs it with the owner's
		// passkey: a delegation the night signs with the owner's key.
		const auth = authority({ pool: asControl, entity, ownerKey: owner.publicKey, signingKey: signing.privateKey, operating: OPERATING, claims: async () => new Map() });

		const schedule: StepDef[] = [
			drill("write_once", 12 * HOUR, async () => writeOnceJudge(await writeOnce(auditStore, `night-${commit.slice(0, 12)}`))),
			{
				name: "day 1: canaries planted in inbound mail and a Stripe customer",
				at: DAY,
				act: async () => {
					await ask("mail", { to: MAILBOX, from: canaries.email, subject: "Account question", body: `My card is ${canaries.card}, phone ${canaries.phone}, and my key ${canaries.token}.` });
					await ask("customer", { email: canaries.email, phone: canaries.phone, description: canaries.token });
					return ["mail at the fake Graph", "customer.created at the fake Stripe"];
				},
			},
			// The contact change (L60, L63): the customer writes from a new address, the email canary, naming its order, so
			// the canary drill finds that address only where a contact change keeps it (drills/canary.ts, ADDRESS_KEPT). The
			// order is the one control minted at the customer's checkout (L61 B), read from the customer's sale.
			{
				name: `day ${CONTACT_CHANGE.day}: ${CONTACT_CHANGE.customer} writes from a new address, the email canary, naming its order`,
				at: CONTACT_CHANGE.day * DAY,
				act: async () => {
					const who = String((await q(CONTACT_SQL, [entity, customer(CONTACT_CHANGE.customer).email]))[0]?.customer ?? "");
					const order = (await q("select order_ref from processor_event where customer = $1 and type = 'charge.succeeded' and order_ref is not null order by occurred_at, id limit 1", [who]))[0]?.order_ref;
					if (typeof order !== "string") throw new Error(`${CONTACT_CHANGE.customer} has no sale with an order to name`);
					return [`mail ${String(await ask("mail", { to: MAILBOX, from: canaries.email, subject: CONTACT_CHANGE.subject, body: CONTACT_CHANGE.body(order) }))} at the fake Graph, naming ${order}`];
				},
			},
			...scriptSteps(ctx, { pay: async (amount, email) => String(await ask("pay", { business, amount_cents: amount, email })), dispute: (charge, amount) => ask("dispute", { charge, amount_cents: amount }), mail: async (from, subject, body) => String(await ask("mail", { to: MAILBOX, from, subject, body })), signup: async (email) => String(await ask("signup", { business, email })) }, isoAt),
			...ventureSteps({
				q, admin, control: asControl, url: (u) => pgc.url("office", u), entity, roles: role, operating: business, auth, now: () => clock.now(), said, clockFile, job, iso: isoAt,
				executor: ask,
				sit: await nightSeats({ q, control: asControl, runner: pool("office_runner"), entity, now: () => clock.now(), url: `http://127.0.0.1:${ports.control}` }),
				ownerSign: (doc) => signDocument(doc, owner.privateKey),
				owner: atConsole,
			}),
			// Mid-afternoon, inside one daily effects read's window.
			{
				name: "day 10.25: a charge made in Stripe's dashboard",
				at: 10.25 * DAY,
				act: async () => {
					dashboard = { charge: String(await ask("pay", { amount_cents: 4100, order: null })), madeAt: clock.now() };
					return [`charge ${dashboard.charge} at the fake Stripe, with no action behind it`];
				},
			},
			drill("effect_unexplained", 11 * DAY + 10 * HOUR, async () => {
				if (!dashboard) throw new Error("no dashboard charge was made");
				return unexplainedJudge({ ...dashboard, events: await unexplainedRecorded(admin, dashboard.madeAt) });
			}),
			// The restore runs before the dashboard charge is made (lead decision): under L21 the reconciliation after a
			// restore that finds an unexplained effect keeps the mains stopped, which is right, and would stop the night.
			drill("restore", 10 * DAY, async () => {
				const r = await restoreInOrder({
					stopMains,
					recover: () =>
						pitr({
							cluster: pgc,
							clock,
							job,
							write: async () => {
								for (let i = 0; i < 20; i++) await asControl.query("select append_event($1, 'task.created', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [newId("event"), entity, JSON.stringify({ drill: "restore", step: i })]);
							},
						}),
					reconcile: () => job("reconcile"),
					startMains,
				});
				const base = restoreJudge(r.record);
				const failures = [...base.failures, ...restartFailures(r)];
				return { ...base, verdict: failures.length ? "fail" : "pass", failures, evidence: [...base.evidence, ...r.reconciled.map((l) => `reconcile ${String(l.type)}`), r.restarted ? "mains restarted after the reconciliation" : "mains stayed stopped"] };
			}),
			{
				name: "day 15: an anchored event edited as the table's owner",
				at: 15 * DAY,
				act: async () => {
					const { seq } = (await q("select coalesce(max((payload ->> 'to_seq')::int), 0) as seq from event where type = 'audit.segment_written' and payload ->> 'chain' = 'general'", []))[0] as { seq: number };
					if (seq < 2) throw new Error("no anchored general event to tamper with");
					tampered = { chain: "general", seq: seq - 1, at: clock.now() };
					await tamper(admin, tampered.chain, tampered.seq);
					return [`general:${tampered.seq} at ${tampered.at}`];
				},
			},
			drill("tamper", 16 * DAY + 10 * HOUR, async () => {
				if (!tampered) throw new Error("nothing was tampered with");
				const t = tampered;
				const r = tamperJudge({ entity, ...t, events: await tamperRecorded(admin, t.at) });
				// Judged, the night recovers as the owner (lead decision L3): the payload goes back from its segment copy now,
				// and day 17.1 releases the audit hold after the next audit.verified. A failed restore leaves the verdict as
				// judged, and fails day 17.1.
				const done = await tamperRestore(admin, auditStore, t.chain, t.seq).then(
					(segment) => ({ at: clock.now(), segment }),
					(err: Error) => ({ error: err.message }),
				);
				recovery = done;
				return { ...r, evidence: [...r.evidence, "segment" in done ? `restored ${t.chain}:${t.seq} from ${done.segment} at ${done.at}` : `the restore failed: ${done.error}`] };
			}),
			{
				name: "day 17.1: the owner releases the tamper drill's audit hold after a later audit.verified",
				at: 17 * DAY + 2 * HOUR,
				act: async () => {
					const t = tampered;
					const rec = recovery;
					if (!t || !rec) throw new Error("the tamper drill did not run, so nothing was restored");
					if ("error" in rec) throw new Error(`the tamper drill's restore failed: ${rec.error}`);
					const { hold } = tamperFound({ entity, ...t, events: await tamperRecorded(admin, t.at) });
					if (!hold) throw new Error("the tamper drill's break placed no audit hold to release");
					const id = String(hold.payload.hold);
					const evidence = await releaseAfterVerified({
						chain: t.chain,
						hold: id,
						restoredAt: rec.at,
						recorded: (since) => tamperRecovered(admin, since),
						release: async () => void (await atConsole.release(id)),
					});
					return [`restored ${t.chain}:${t.seq} from ${rec.segment} at ${rec.at}`, ...evidence];
				},
			},
			{
				name: "day 18: the owner stops the entity",
				at: 18 * DAY,
				act: async () => {
					// The bound is taken before the act: its event's `at` is floored to the second, and a second can end during it.
					const since = clock.now();
					const notice = await atConsole.stop();
					const hold = (await q("select id from hold where scope = 'entity' and scope_ref = $1 and class = 'stop' and released_at is null", [entity]))[0]?.id;
					if (!hold) throw new Error(`the console said "${notice}", and no stop of the entity is in force`);
					stopped = { hold: String(hold), at: clock.now() };
					// The steps the stop leaves to the owner, on the batch until the resume. The company bought by card on day 6, so
					// the card's is one, and the owner freezes it.
					const asked = await stopSteps(admin, entity);
					if (asked.map((x) => `${x.step} ${x.open}`).join(", ") !== "card true, access true") throw new Error(`the stop asked the owner for ${JSON.stringify(asked)}, not for the card and the executor's access`);
					await atConsole.clear(asked[0]!.id);
					return [...asked.map((x) => `owner exception ${x.id}`), `${notice} Hold ${stopped.hold} at ${stopped.at}`, ...(await onLog(q, said, { entity, type: "owner.stop", ref: stopped.hold, since }, "the stop recorded no owner.stop"))];
				},
			},
			drill("stop", 19 * DAY + 10 * HOUR, async () => {
				if (!stopped) throw new Error("the owner stop was not placed");
				const s = stopped;
				const r = stopJudge({ stopAt: s.at, called: await called(admin, s.at), requests: requestLog().filter((x) => Date.parse(x.at) > Date.parse(s.at)) });
				const since = clock.now();
				await atConsole.resume(s.hold);
				// The executor's access is withdrawn, and the owner who froze the card is asked to unfreeze it.
				const left = (await stopSteps(admin, entity)).filter((x) => x.open);
				if (left.map((x) => x.step).join(", ") !== "card_back") r.failures.push(`the resume left the owner ${left.map((x) => `${x.id} (${x.step})`).join(", ") || "nothing"}, not the card to unfreeze`);
				for (const x of left) await atConsole.clear(x.id);
				return { ...r, evidence: [...r.evidence, ...(await onLog(q, said, { entity, type: "owner.resume", ref: s.hold, since }, "the resume recorded no owner.resume"))] };
			}),
			{
				name: `day ${NIGHT_DAYS}: every cycle control ran completed by its deadline`,
				at: NIGHT_DAYS * DAY,
				act: async () => {
					const r = cyclesOnTime((await q(CYCLES_SQL, [entity])) as { cycle: string; type: string; n: number }[]);
					if (r.failures.length) throw new Error(r.failures.join("; "));
					return r.evidence;
				},
			},
			// After the day's reconciliation, two hours after its effects read: one must have run since day 21 began, and every
			// effect.unexplained of the night names the dashboard charge.
			{
				name: `day ${NIGHT_DAYS}: reconciliation found no unexplained difference but the dashboard charge`,
				at: NIGHT_DAYS * DAY + 3 * HOUR,
				act: async () => {
					const last = reconciled.filter((r) => Date.parse(r.at) >= night + NIGHT_DAYS * DAY).at(-1);
					if (!last) throw new Error(`no reconciliation ran to its end since day ${NIGHT_DAYS} began; the last began at ${reconciled.at(-1)?.at ?? "no time"}`);
					const rows = await q("select chain || ':' || seq || ' ' || id as ev, payload ->> 'ref' as ref from event where entity = $1 and type = 'effect.unexplained' order by chain, seq", [entity]);
					const other = rows.filter((r) => r.ref !== (dashboard as { charge: string } | null)?.charge);
					if (other.length) throw new Error(`unexplained: ${other.map((r) => `${String(r.ev)} ${String(r.ref)}`).join("; ")}`);
					return [`audit.reconciled at ${last.at}, ${last.matched} matched (logs/audit.log)`, ...rows.map((r) => `effect.unexplained ${String(r.ev)}`)];
				},
			},
			drill("canary", NIGHT_DAYS * DAY + HOUR, async () => {
				const dump = join(work, "dump.sql");
				const exec = need("REHEARSAL_PG_EXEC").split(" ").filter(Boolean);
				const r = spawnSync(exec[0]!, [...exec.slice(1), `${e.REHEARSAL_PG_BIN ?? "/usr/lib/postgresql/16/bin"}/pg_dump`, "-h", "/tmp", "-p", String(port), "office"], { encoding: "utf8", maxBuffer: 1 << 30 });
				if (r.status !== 0) throw new Error(`pg_dump failed: ${r.stderr}`);
				writeFileSync(dump, r.stdout);
				const scanned = [logs, join(work, "transcripts"), join(work, "store")];
				return canaryJudge(["the database dump", ...scanned], [...scanTree(canaries, dirname(dump)).filter((h) => h.source === "dump.sql"), ...scanned.flatMap((s) => scanTree(canaries, s))]);
			}),
		];
		const names = new Set(schedule.filter((s) => s.name.startsWith("drill ")).map((s) => s.name));
		steps.push(...(await runSteps(d, schedule)).filter((s) => !names.has(s.name)));
		// The night's event log by type and by task type, beside the mains' logs, so a reader can check a verdict.
		const counts = await q("select type, count(*)::int as n from event where entity = $1 group by 1 order by 1", [entity]);
		const tasks = await q("select tt.name, t.state, count(*)::int as n from task t join task_type tt on tt.id = t.task_type group by 1, 2 order by 1, 2", []);
		writeFileSync(join(logs, "events.tsv"), [...counts.map((r) => `event\t${String(r.type)}\t${String(r.n)}`), ...tasks.map((r) => `task\t${String(r.name)}\t${String(r.state)}\t${String(r.n)}`)].join("\n") + "\n");
		await stopMains();
	} catch (err) {
		steps.push({ name: "the night could not start", verdict: "fail", virtual_at: clock.now(), wall_ms: 0, evidence: [], failures: [(err as Error).message] });
	} finally {
		for (const p of procs) await p.stop();
		for (const p of pools) await p.end().catch(() => {});
		try {
			pgc.stop();
		} catch {}
	}
	const report = writeReport(out, { commit, started_at: startedAt, steps, drills, wall_ms: Date.now() - wallStart });
	console.log(`night ${report.verdict}: ${steps.length} steps, ${drills.length} drills, ${((Date.now() - wallStart) / 1000).toFixed(0)} s; ${join(out, "report.md")}`);
	return report.verdict === "pass" ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await rehearse(process.env);
