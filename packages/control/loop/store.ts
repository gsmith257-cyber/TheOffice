// The loop on Postgres, as office_control: cycle runs, the watchdog pass, and the read the console shows. Business
// rules stay in cycles.ts and watchdog.ts; this file loads their snapshot, records what they decide, places the
// treasury and audit holds through the authority port, and opens the Controller's P0 task through the task port.
import pg from "pg";
import type { SignedCapability } from "../../core/authority/capability.ts";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import type { AccountVerified } from "../../core/connector/account.ts";
import type { BankRead } from "../../core/connector/bank.ts";
import { MICROS_PER_CENT } from "../../core/cents.ts";
import { type BusinessId, type ConnectorId, type CycleRunId, type LegalEntityId, newId, type OwnerExceptionId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import type { Check } from "../../connectors/m365-mail/isolation.ts";
import type { CheckoutPort } from "../compliance/checkout.ts";
import { type GitLabWork, gitlabWork } from "../delivery/gitlab-work.ts";
import { fileAlerts } from "../improvement/improvement.ts";
import type { InfraPort } from "../infra/infra.ts";
import { spendIn } from "../ledger/inference.ts";
import type { FilesPort } from "../library/library.ts";
import type { WebPort } from "../../core/web/sites.ts";
import { retireIdle, watchStaffing } from "../staffing/staffing.ts";
import type { taskControl } from "../tasks/tasks.ts";
import type { Preview } from "../tools/server.ts";
import { type Outcome, treasury } from "../treasury/treasury.ts";
import { cardBackstop } from "./card.ts";
import { addDays, CYCLES, type Cycle, cycleNamed, type Owner, dayOf, deadlineOf, outputProblems, plan, zoned } from "./cycles.ts";
import type { Heartbeat } from "./heartbeat.ts";
import { moneyProblems } from "./money.ts";
import { readAccounts } from "../../runner/ledger.ts";
import { usedBps, weekStart } from "../../runner/usage.ts";
import { type Alert, type AuditOpen, type Limits, noProjectAlert, pass, type Priority, type Run, type Snapshot, when } from "./watchdog.ts";

export type LoopConfig = {
	// office_control's pool. Each cycle run also opens one session of its own with these settings, for its claim.
	pool: pg.Pool;
	entity: LegalEntityId;
	// The entity's IANA time zone: every cycle time is local.
	tz: string;
	// The cycles the watchdog watches, each from the time its producer went live, so a cycle no code runs yet is never
	// counted missed.
	live: Readonly<Record<string, Instant>>;
	limits: Limits;
	// Places the treasury hold on the entity, through control's authority (its placeHold), in the watchdog pass's own
	// transaction (db): the pass holds its connection and the entity's watchdog lock, so a hold that asked the pool for
	// another connection would wait forever on a pool no larger than the passes running at once.
	treasuryHold: (at: Instant, db: pg.PoolClient) => Promise<unknown>;
	// G-69: places the audit hold on the entity, which only the owner releases, the same way. G-71: opens the
	// Controller's P0 task for an unexplained effect, in the pass's transaction too. A pass that must act and lacks its
	// port throws, so it records nothing and writes no heartbeat, and the dead-man's switch emails the owner.
	auditHold?: (at: Instant, db: pg.PoolClient) => Promise<unknown>;
	controllerTasks?: ControllerTasks;
	// Writes a dead-man's switch heartbeat: heartbeat.ts's heartbeats() in production.
	beat: (beat: Heartbeat, at: Instant) => Promise<void>;
	// The detection pass (packages/control/accountability), run at the end of each watchdog pass in its
	// transaction (db), which holds the entity's watchdog lock and the chain heads, so the follow-ups commit with the pass.
	accountability?: (db: pg.PoolClient, at: Instant) => Promise<unknown>;
	registry?: readonly Cycle[];
};

type Pending = { type: string; business: string | null; payload: object };

export type Recorded = { ok: true; run: CycleRunId; state: "completed" | "missed" } | { ok: false; reason: "unknown_cycle" | "already_recorded" };

// The processor.backfill cycle's port: the runner's feedCycle, which runs in the executor's process as office_executor
// because each backfill reads Stripe through the executor's `call`. It returns each backfill it ran.
export type ProcessorBackfill = () => Promise<readonly object[]>;

// The internal GitLab's cycle ports, which run in the executor's process: the self_hosted.version_check cycle's
// upgrades due (packages/executor/infra/version.ts versionCheck), and the runners.dispatch cycle's runner executions
// started, with whether the VM ran at that minute (packages/executor/infra/runners.ts dispatchPort).
export type UpgradeDue = { tool: string; current: string; latest: string; behind: number; security: { tag: string } | null; due_by: string };
export type GitLabPort = () => Promise<readonly UpgradeDue[]>;
// G-79: the version check opens each upgrade due as a task of this type, through control's task opener, for the entity's
// Platform lead (lead, a role id).
export const UPGRADE_TASK_TYPE = "platform.self_hosted_upgrade";
export type UpgradeTasks = { tasks: Pick<ReturnType<typeof taskControl>, "open">; lead: RoleId };
// G-71: the Controller's P0 task for an unexplained effect (task-types/controller/unexplained_effect.json), opened through
// control's task opener for the entity's Controller (controller, a role id), due p0_ceo_hours after the pass that
// raises the effect's alert. The P0 check escalates it from there.
export const UNEXPLAINED_TASK_TYPE = "controller.unexplained_effect";
export type ControllerTasks = { tasks: Pick<ReturnType<typeof taskControl>, "open">; controller: RoleId };
// The dispatch minute's port, with the GitLab work control has for it (packages/control/delivery/gitlab-work.ts).
export type DispatchPort = (work: GitLabWork) => Promise<{ started: readonly object[]; running: boolean }>;
// The synthetic.hourly cycle port: delivery's releases.hourly (packages/control/delivery/release.ts), which runs
// each operating venture's checks on its live site at the run's time, rolls back the venture's latest release when a
// check fails within the hour after it or at the first run that checks it, and files or keeps the failure's ticket. A
// venture whose run fails fails the run once every other venture's checks have run.
export type SyntheticPort = (at: Instant) => Promise<{ failed: readonly string[]; rolled_back: readonly string[]; tickets: readonly string[] }>;
// The executor's cycle ports, as control's process reaches them over the executor's internal port
// (executorPorts in packages/executor). effects: the executor's scheduled effects-feed read of each live connector over
// [since, until), for the audit job's reconciliation.
export type ExecutorPorts = {
	backfill: ProcessorBackfill;
	versions: GitLabPort;
	dispatch: DispatchPort;
	// The bank.feed cycle's read of the entity's checking account (05's bank feed).
	bankFeed(): Promise<BankRead>;
	effects(since: Instant, until: Instant): Promise<readonly { connector: ConnectorId; ok: boolean; effects?: number }[]>;
	// The executor's deployer's rollback (delivery's Rollback), the mail.subscriptions cycle's renewals, and the
	// mail.isolation_test cycle's report of the configured mailbox's app.
	rollback(r: { business: string; release: string; check: string; at: string }): Promise<{ revision: string }>;
	// The deployer's preview of a CI-green commit, which a venture's developer asks for through the agent tools.
	preview: Preview;
	mailSubscriptions(at: Instant): Promise<{ renewed: number; created: number; skipped?: { connector: string; business: string | null }[] }>;
	mailIsolation(at: Instant): Promise<{ ok: boolean; mailbox: string; code: 0 | 1 | 2 | 3; checks: Check[] }>;
	// The executor's run of an issued capability: so far the deployer's release of a deploy.release.
	execute(capability: SignedCapability): Promise<unknown>;
	// The executor's run of an approved library.publish: the version's protected tag in the library group.
	libraryPublish(capability: SignedCapability): Promise<unknown>;
	// A design or code version's files at its commit, for the `library` view (packages/executor/library/tags.ts `read`).
	libraryFiles?: FilesPort;
	// A research run's read of a public page or source.
	web?: WebPort;
	// A sandboxed task's project token, which the executor mints on the task's venture's project once control checked
	// the task (packages/control/delivery/sandbox.ts). A venture with no GitLab project yet answers `no_project`.
	sandboxToken?(x: { business: string; task: string }): Promise<{ project: string; value: string; expires_at: string } | { ok: false; reason: "no_project" }>;
	// The executor's run of one resource's change of a delegated plan, and its lookups of changes whose answer was
	// lost, for control/infra's minute driver.
	infraApply?: InfraPort;
	// A customer's hosted checkout session, which control's checkoutEndpoint asks for once the gate passed.
	checkout?: CheckoutPort;
	// Whether the account an owner exception asked for answers at its provider, by the provider's manifest's account
	// read. Provisioning's verify asks it; without it, no owner exception's step is done.
	verifyAccount?(x: { provider: string; business: BusinessId | null; packet: unknown }): Promise<AccountVerified>;
	// The names among a connector's vault secrets that the executor's vault does not hold, names only and never a
	// value, which the owner's clear of the connector's vault exception asks first.
	vaultAbsent?(x: { connector: ConnectorId; names: string[] }): Promise<{ absent: string[] }>;
};

// How far back a pass looks for runs: a week for the second-miss rule, and a day more.
const LOOKBACK_MS = 8 * 86_400_000;
const CLOSED = ["commercially_closed", "financially_closed"];
const ms = (t: unknown) => (t instanceof Date ? t.getTime() : Date.parse(String(t)));
// A port the pass must act through: one it lacks fails the pass rather than skip the act.
const port = <T>(p: T | undefined, name: string): T => {
	if (p === undefined) throw new Error(`the watchdog has no ${name} port`);
	return p;
};
const iso = (t: number) => new Date(t).toISOString() as Instant;

async function tx<T>(pool: pg.Pool, body: (c: pg.PoolClient) => Promise<T>): Promise<T> {
	const c = await pool.connect();
	try {
		await c.query("begin");
		const v = await body(c);
		await c.query("commit");
		return v;
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
}

// G-33: whether the daily review of a business is recorded missed on the control plane's day of `at`.
export async function reviewMissed(db: pg.Pool | pg.ClientBase, x: { entity: string; business: string; tz: string; at: number }): Promise<boolean> {
	const day = dayOf(x.at, x.tz);
	const r = await db.query(
		"select from cycle_run where entity = $1 and loop = 'venture.daily_review' and business = $2 and state = 'missed' and planned_at >= $3 and planned_at < $4",
		[x.entity, x.business, iso(zoned(day, "00:00", x.tz)), iso(zoned(addDays(day, 1), "00:00", x.tz))],
	);
	return (r.rowCount ?? 0) > 0;
}

// The ventures the executor found no GitLab project for. control's sandbox port records one as the open alert of the
// watchdog's `sandbox` check, once per business, and the pass keeps that alert open until a gitlab.create_project for
// the business executes with its effect confirmed after it, then clears it. Both events are on the general chain, so
// their seq orders them. business: only that venture's record, if any.
const NO_PROJECT = "sandbox/no_project/";
export async function noProjects(db: pg.Pool | pg.ClientBase, entity: string, business: string | null = null): Promise<string[]> {
	const rows = (
		await db.query(
			`select a.business from (
				select distinct on (payload ->> 'key') substr(payload ->> 'key', ${NO_PROJECT.length + 1}) as business, payload ->> 'state' as state, seq from event
				where entity = $1 and type = 'watchdog.alert' and starts_with(payload ->> 'key', '${NO_PROJECT}') order by payload ->> 'key', seq desc
			) a where a.state = 'open' and ($2::text is null or a.business = $2) and not exists (
				select from event x join action_request r on r.id = x.payload ->> 'action_request'
				where x.entity = $1 and x.type = 'action.executed' and x.business = a.business and x.seq > a.seq
				and r.action ->> 'kind' = 'gitlab.create_project' and x.payload ->> 'trigger' = 'effect_confirmed'
			) order by 1`,
			[entity, business],
		)
	).rows;
	return rows.map((r) => String(r.business));
}

// G-54: each open ticket of the entity's ventures whose due time has come by `now` (watchdog.ts tickets). The open states
// are the ones 0025's S1 hold counts.
export async function dueTickets(db: pg.Pool | pg.ClientBase, entity: string, now: number): Promise<{ id: string; business: string; severity: string; due: number }[]> {
	const r = await db.query(
		`select t.id, t.business, t.severity, t.due_at from ticket t join business b on b.id = t.business
			where b.entity = $1 and t.state in ('new', 'triaged', 'in_progress', 'in_review') and t.due_at <= $2 order by t.id`,
		[entity, new Date(now).toISOString()],
	);
	return r.rows.map((t) => ({ id: String(t.id), business: String(t.business), severity: String(t.severity), due: new Date(t.due_at).getTime() }));
}

// G-47: each scope's row of the latest nightly rebuild, which wrote them all at one time.
async function brainRebuild(db: pg.Pool | pg.ClientBase, entity: string): Promise<{ scope: string; chunks: number; seconds: number; p95_ms: number | null }[]> {
	return (await db.query("select scope, chunks, seconds, p95_ms from brain_rebuild where entity = $1 and at = (select max(at) from brain_rebuild where entity = $1) order by scope", [entity])).rows;
}

// G-36: each task type whose newest evaluation record is a failed shadow or canary (evaluations.ts). A record of another
// version, or of the type on another tool, is newer than the failure and ends it.
async function stoppedTypes(db: pg.Pool | pg.ClientBase, entity: string): Promise<{ type: string; key: string; stage: string; at: number }[]> {
	const r = await db.query(
		`select * from (select distinct on (e.payload ->> 'task_type') e.payload ->> 'task_type' as type, e.payload ->> 'evaluation_key' as key, e.payload ->> 'stage' as stage, (e.payload ->> 'passed')::boolean as passed, e.at
			from event e where e.entity = $1 and e.type = 'evaluation.recorded' order by e.payload ->> 'task_type', e.seq desc) x where not x.passed and x.stage in ('shadow', 'canary') order by x.type`,
		[entity],
	);
	return r.rows.map((x) => ({ type: String(x.type), key: String(x.key), stage: String(x.stage), at: ms(x.at) }));
}

// The connectors the latest completed mail.subscriptions run skipped (mail.ts keepSubscriptions), less those a revoke
// explains, by the connector's state, or an open hold on the connector or its business.
async function skippedSubscriptions(db: pg.Pool | pg.ClientBase, entity: string): Promise<{ connector: string; business: string | null }[]> {
	const rows = (
		await db.query(
			`select k ->> 'connector' as connector, k ->> 'business' as business
			from (select output from cycle_run where entity = $1 and loop = 'mail.subscriptions' and state = 'completed' order by planned_at desc limit 1) r,
				jsonb_array_elements(coalesce(r.output -> 'skipped', '[]'::jsonb)) k
			where not exists (select from connector c where c.id = k ->> 'connector' and c.state = 'revoked')
			and not exists (select from hold h where h.released_at is null and (h.scope = 'connector' and h.scope_ref = k ->> 'connector' or h.scope = 'business' and h.scope_ref = k ->> 'business'))
			order by 1`,
			[entity],
		)
	).rows;
	return rows.map((r) => ({ connector: String(r.connector), business: r.business == null ? null : String(r.business) }));
}

// Records a venture with no GitLab project, once: under the watchdog's lock, so a pass sees it or not at all, the
// sandbox alert to the Platform lead and its improvement item, timed by the database's clock. False when an open
// record already names the business.
export async function recordNoProject(pool: pg.Pool, entity: string, business: string): Promise<boolean> {
	return tx(pool, async (c) => {
		await c.query("select pg_advisory_xact_lock(hashtext('theoffice watchdog'), hashtext($1))", [entity]);
		if ((await noProjects(c, entity, business)).length) return false;
		const a = noProjectAlert(business);
		const at = ((await c.query("select now() as at")).rows[0].at as Date).toISOString();
		await c.query("select lock_chain_heads()");
		await c.query("select append_event($1, 'watchdog.alert', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3)", [
			newId("event"),
			entity,
			{ key: a.key, state: "open", check: a.check, to: a.to, subject: a.subject, acts: [] },
		]);
		await fileAlerts(c, entity, [a], at);
		return true;
	});
}

export function loop(cfg: LoopConfig) {
	const { pool, entity } = cfg;
	const registry = cfg.registry ?? CYCLES;

	const policyOf = async (c: pg.ClientBase) => (await c.query("select id from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0]?.id;

	async function append(c: pg.ClientBase, type: string, business: string | null, payload: object): Promise<void> {
		await c.query("select append_event($1, $2, $3, $4, $5, $6)", [newId("event"), type, entity, business, await policyOf(c), payload]);
	}

	// A transaction that takes the chain heads before it touches any other row, as every writer here does.
	const locked = <T>(body: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
		tx(pool, async (c) => {
			await c.query("select lock_chain_heads()");
			return body(c);
		});

	// Inserts the run once; false when it was already recorded. The caller holds the chain heads.
	async function insertRun(c: pg.ClientBase, r: { id: CycleRunId; cycle: string; business: string | null; planned: number; deadline: number; started: number | null; state: "completed" | "missed"; output: unknown; reason: string | null; at: Instant }): Promise<boolean> {
		const ins = await c.query(
			`insert into cycle_run (id, loop, planned_at, entity, business, deadline, started_at, state, output, reason, recorded_at)
			values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) on conflict on constraint cycle_run_once do nothing`,
			[r.id, r.cycle, iso(r.planned), entity, r.business, iso(r.deadline), r.started === null ? null : iso(r.started), r.state, r.output === null ? null : JSON.stringify(r.output), r.reason, r.at],
		);
		return ins.rowCount === 1;
	}

	// The runs a pass records missed, in one statement, so a pass after an outage of days costs one round trip: the ids of
	// those not already recorded. The caller holds the chain heads.
	async function insertMissed(c: pg.ClientBase, runs: readonly { id: CycleRunId; cycle: string; business: string | null; planned: number; deadline: number }[], at: Instant): Promise<Set<string>> {
		if (!runs.length) return new Set();
		const r = await c.query(
			`insert into cycle_run (id, loop, planned_at, entity, business, deadline, started_at, state, output, reason, recorded_at)
			select id, loop, planned_at, $1, business, deadline, null, 'missed', null, 'deadline passed', $2
			from unnest($3::text[], $4::text[], $5::timestamptz[], $6::text[], $7::timestamptz[]) as x(id, loop, planned_at, business, deadline)
			on conflict on constraint cycle_run_once do nothing returning id`,
			[entity, at, runs.map((x) => x.id), runs.map((x) => x.cycle), runs.map((x) => iso(x.planned)), runs.map((x) => x.business), runs.map((x) => iso(x.deadline))],
		);
		return new Set(r.rows.map((x) => String(x.id)));
	}

	// A run started: cycle.started, which the console shows until the run is recorded.
	async function start(name: string, business: string | null, planned: Instant, at: Instant): Promise<void> {
		await tx(pool, (c) => append(c, "cycle.started", business, { cycle: name, planned_at: planned, at }));
	}

	// A run's output: cycle.completed when it parses (G-33) and arrives by the deadline, else cycle.missed with the
	// reason. Output that does not parse is no report, on time or late: its event keeps only the schema's problems.
	// Output that parses after the deadline is refused as the run's output, whether or not the watchdog has recorded the
	// run missed yet; a cycle.missed event keeps it, so a late money check's problems still reach the watchdog.
	async function complete(name: string, business: string | null, planned: Instant, output: unknown, at: Instant, started: Instant | null = null): Promise<Recorded> {
		const c0 = cycleNamed(name, registry);
		if (!c0) return { ok: false, reason: "unknown_cycle" };
		const p = Date.parse(planned);
		const deadline = deadlineOf(c0, p, cfg.tz);
		const problems = outputProblems(c0, output);
		const invalid = problems.length ? { reason: `output does not parse: ${problems.join("; ")}`, event: { reason: "output_invalid", problems } } : null;
		const late = { reason: `output after its deadline ${when(deadline)}`, event: { reason: "output_late", output } };
		const missed = invalid ?? (Date.parse(at) > deadline ? late : null);
		const state = missed ? "missed" : "completed";
		const id = newId("cycle_run") as CycleRunId;
		const r = await locked(async (c): Promise<Recorded> => {
			if (await insertRun(c, { id, cycle: name, business, planned: p, deadline, started: started === null ? null : Date.parse(started), state, output: missed ? null : output, reason: missed?.reason ?? null, at })) {
				await append(c, missed ? "cycle.missed" : "cycle.completed", business, { cycle: name, cycle_run: id, planned_at: planned, ...missed?.event });
				return { ok: true, run: id, state };
			}
			// A pass recorded the run missed before its output came, so the output is late. It counts all the same, once:
			// the run keeps the pass's record, and a second cycle.missed keeps the output.
			const passed = await c.query(
				`select r.id from cycle_run r where r.entity = $1 and r.loop = $2 and r.business is not distinct from $3::text and r.planned_at = $4 and r.state = 'missed'
				and not exists (select from event e where e.entity = $1 and e.type = 'cycle.missed' and e.payload ->> 'cycle_run' = r.id and e.payload ->> 'reason' <> 'deadline_passed')`,
				[entity, name, business, planned],
			);
			const run = passed.rows[0]?.id as CycleRunId | undefined;
			if (!run) return { ok: false, reason: "already_recorded" };
			await append(c, "cycle.missed", business, { cycle: name, cycle_run: run, planned_at: planned, ...(invalid ?? late).event });
			return { ok: true, run, state: "missed" };
		});
		if (r.ok && r.state === "completed" && c0.beat) await cfg.beat(c0.beat, at);
		return r;
	}

	// The classes in `by` of the holds in force on the entity or the portfolio, which refuse every provider call of a held
	// cycle's run that they can refuse (03's holds).
	async function refusing(by: readonly string[]): Promise<string[]> {
		const r = await pool.query(
			`select distinct class from hold where class = any($2) and released_at is null
			and (scope = 'portfolio' or (scope = 'entity' and scope_ref = $1)) order by class`,
			[entity, by],
		);
		return r.rows.map((x) => String(x.class));
	}

	// One run end to end: started, its body, then its output. The run first claims its planned time with a lock held until
	// it is recorded, so two calls for one planned time take turns, and a run already recorded completed does nothing: a
	// second call calls no body. A body that throws records nothing and releases the claim, so a later call runs it again
	// and the watchdog records the run missed at its deadline. A cycle that declares a held output is the exception: when
	// its body throws while the owner stop or an audit hold is in force, the run completes with that output and the hold
	// classes as `refused`. The claim is a session of its own, opened with the pool's settings and ended with the run,
	// which releases its lock: started, the body and the output draw on the whole pool, so a run never waits on a pool it
	// holds a connection of.
	async function run(name: string, business: string | null, planned: Instant, body: () => Promise<unknown>, now: () => Instant): Promise<Recorded> {
		const claim = new pg.Client(pool.options);
		await claim.connect();
		try {
			await claim.query("select pg_advisory_lock(hashtext('theoffice cycle run'), hashtext($1))", [`${entity}/${name}/${business ?? "-"}/${Date.parse(planned)}`]);
			const done = await claim.query("select from cycle_run where entity = $1 and loop = $2 and business is not distinct from $3::text and planned_at = $4 and state = 'completed'", [entity, name, business, planned]);
			if (done.rowCount) return { ok: false, reason: "already_recorded" };
			const started = now();
			await start(name, business, planned, started);
			const output = await body().catch(async (e: unknown) => {
				const held = cycleNamed(name, registry)?.held;
				const refused = held ? await refusing(held.by) : [];
				if (!held || !refused.length) throw e;
				return { ...held.output, refused };
			});
			return await complete(name, business, planned, output, now(), started);
		} finally {
			await claim.end();
		}
	}

	// The daily money check (G-15): its problems are the run's output, and the pass that follows acts on them.
	async function moneyCheck(planned: Instant, at: Instant): Promise<{ problems: string[]; alerts: Alert[] }> {
		const c = await pool.connect();
		let problems: string[];
		try {
			await c.query("begin isolation level repeatable read read only");
			problems = await moneyProblems(c, entity, at);
			await c.query("commit");
		} finally {
			c.release();
		}
		await complete("money.invariants", null, planned, { problems }, at);
		return { problems, alerts: (await watch(at)).raised };
	}

	// The weekly treasury review: treasury.reviewed, then the card backstop against the envelopes it left (G-17).
	async function review(planned: Instant, at: Instant): Promise<{ outcome: Outcome; card: OwnerExceptionId | null; recorded: Recorded }> {
		const outcome = await treasury(pool, entity).review({ key: `${entity}/review/${planned}`, at });
		const card = await locked((c) => cardBackstop(c, entity, at, append));
		const recorded = await complete("treasury.weekly_review", null, planned, { event: outcome.kind === "rejected" ? `treasury.rejected ${outcome.reason}` : "treasury.reviewed" }, at);
		return { outcome, card, recorded };
	}

	// Other modules' daily jobs, each run as its cycle: compliance's case review, whose reopen is reopenDue under
	// the compliance role (G-48) on the run's local day, and the change plans' expiry, infra's expire(). A job that throws or
	// is refused records nothing, so the watchdog records the run missed at its deadline.
	const reviewCases = (planned: Instant, at: Instant, reopen: (at: Instant, day: string) => Promise<readonly string[]>) =>
		run("compliance.case_review", null, planned, async () => ({ reopened: await reopen(at, dayOf(Date.parse(at), cfg.tz)) }), () => at);
	const expirePlans = (planned: Instant, at: Instant, expire: (r: { at: Instant }) => Promise<{ ok: true; value: readonly string[] } | { ok: false; reason: string }>) =>
		run(
			"infra.plan_expiry",
			null,
			planned,
			async () => {
				const r = await expire({ at });
				if (!r.ok) throw new Error(`plan expiry refused: ${r.reason}`);
				return { expired: r.value };
			},
			() => at,
		);
	// The weekly improvement review, run as its cycle: improvement's review ranks the backlog and assigns builders,
	// and its output is the assignments.
	const reviewImprovements = (planned: Instant, at: Instant, review: (x: { entity: string; planned: Instant; at: Instant }) => Promise<readonly object[]>) =>
		run("improvement.weekly_review", null, planned, async () => ({ assigned: await review({ entity, planned, at }) }), () => at);
	// The processor backfill, run as its cycle through the executor entry's port (packages/executor/entry.ts
	// processorBackfill). Its output is every backfill it ran, a refused one included, which the next run retries.
	const backfillProcessors = (planned: Instant, at: Instant, backfill: ProcessorBackfill) => run("processor.backfill", null, planned, async () => ({ backfilled: await backfill() }), () => at);
	// The internal GitLab's daily version check and runner dispatch, each run as its cycle through its executor port, the same way.
	// Each upgrade the check finds due is a task for the Platform lead, due when the upgrade is, kept while one for that
	// tool and version is open (G-79): the run's output names each upgrade's task. A refused task fails the run.
	const checkVersions = (planned: Instant, at: Instant, check: GitLabPort, up: UpgradeTasks) =>
		run(
			"self_hosted.version_check",
			null,
			planned,
			async () => {
				const upgrades = await check();
				const tasks: string[] = [];
				for (const u of upgrades) tasks.push(await upgradeTask(u, up));
				return { upgrades, tasks };
			},
			() => at,
		);
	async function upgradeTask(u: UpgradeDue, up: UpgradeTasks): Promise<string> {
		const open = await pool.query(
			"select t.id from task t join task_type tt on tt.id = t.task_type where tt.name = $1 and t.owner_role = $2 and t.state in ('open', 'claimed', 'waiting') and t.input ->> 'tool' = $3 and t.input ->> 'latest' = $4",
			[UPGRADE_TASK_TYPE, up.lead, u.tool, u.latest],
		);
		if (open.rows[0]) return String(open.rows[0].id);
		const input = { tool: u.tool, current: u.current, latest: u.latest, behind: u.behind, ...(u.security ? { security: u.security.tag } : {}) };
		const r = await up.tasks.open({ type: UPGRADE_TASK_TYPE, entity, business: null, owner: up.lead, creator: null, input, deadline: u.due_by });
		if (!r.ok) throw new Error(`the ${u.tool} ${u.latest} upgrade task was refused: ${r.reason}: ${r.message}`);
		return r.task;
	}
	const dispatchRunners = (planned: Instant, at: Instant, dispatch: DispatchPort) => run("runners.dispatch", null, planned, async () => dispatch(await gitlabWork(pool, entity, at)), () => at);
	// The hourly synthetic checks, run as their cycle through delivery's port.
	const checkSites = (planned: Instant, at: Instant, check: SyntheticPort) => run("synthetic.hourly", null, planned, () => check(at), () => at);
	// The daily subscription review, provisioning's review() (packages/control/provisioning): review tasks, the
	// notice deadlines nobody decided, ended terms and idle cancel tasks, on the run's local day.
	const reviewSubscriptions = (planned: Instant, at: Instant, review: (r: { at: Instant }) => Promise<{ renewal_due: readonly string[]; cancel: readonly string[] }>) =>
		run("subscription.daily_review", null, planned, () => review({ at }), () => at);

	async function snapshot(at: Instant, db: pg.Pool | pg.ClientBase = pool): Promise<Snapshot> {
		const now = Date.parse(at);
		// The research business is no venture (03): no business cycle runs for it.
		const businesses = (await db.query("select id from business where entity = $1 and state <> all($2) and not research order by id", [entity, CLOSED])).rows.map((r) => String(r.id));
		// A coalescing cycle's runs are planned from its last completed one, however old, so its outage keeps its start; its
		// completed rows are not read.
		const coalescing = registry.filter((c) => c.coalesce).map((c) => c.name);
		const lastDone = new Map<string, number>();
		for (const r of (await db.query("select loop, max(planned_at) as at from cycle_run where entity = $1 and loop = any($2) and state = 'completed' group by loop", [entity, coalescing])).rows) lastDone.set(r.loop, ms(r.at));
		const recorded = new Map<string, "completed" | "missed">();
		for (const r of (await db.query("select loop, business, planned_at, state from cycle_run where entity = $1 and planned_at >= $2 and (loop <> all($3) or state <> 'completed')", [entity, iso(now - LOOKBACK_MS), coalescing])).rows)
			recorded.set(`${r.loop}/${r.business ?? "-"}/${ms(r.planned_at)}`, r.state);
		const runs: Run[] = registry.flatMap((c) => {
			const since = cfg.live[c.name];
			if (!since) return [];
			const from = c.coalesce ? Math.max(Date.parse(since), (lastDone.get(c.name) ?? -Infinity) + 1) : Math.max(Date.parse(since), now - LOOKBACK_MS);
			return plan(c, cfg.tz, from, now, businesses)
				.filter((p) => p.deadline <= now)
				.map((p) => ({ ...p, owner: c.owner, state: recorded.get(`${p.cycle}/${p.business ?? "-"}/${p.planned}`) ?? null, ...(c.coalesce ? { coalesce: true } : {}) }));
		});
		// The ventures a director supervises: those whose staffing rows name a director's pool (06's staffing allowances).
		const directors = new Set((await db.query("select distinct business from staffing_allowance where entity = $1 and holder = 'venture' and pool is not null", [entity])).rows.map((r) => String(r.business)));
		// A task's priority class is the one it opened with; a task opened before it has none. A task was created
		// when its task.created event was written, and a task outside any business is the entity's whose event opened
		// it.
		const tasks = (
			await db.query(
				`select t.id, tt.name as type, t.priority, t.business, r.name as owner, t.owner_role as role, t.state, t.deadline, c.at as created from task t join task_type tt on tt.id = t.task_type
				join role r on r.id = t.owner_role left join business b on b.id = t.business
				left join (select payload ->> 'task' as task, min(at) as at from event where entity = $1 and type = 'task.created' group by 1) c on c.task = t.id
				where t.state in ('open', 'claimed', 'waiting') and (b.entity = $1 or (t.business is null and c.task is not null))`,
				[entity],
			)
		).rows.map((t) => ({ id: String(t.id), type: String(t.type), business: t.business as string | null, owner: t.owner as RoleTitle, role: String(t.role), priority: (t.priority as Priority | null) ?? null, state: String(t.state), created: t.created === null ? null : ms(t.created), deadline: ms(t.deadline) }));
		// The bank feed: its time, what the latest read of the bank did not add up by, and the lines still in suspense.
		const feed = (
			await db.query(
				`select (select feed_as_of from treasury where entity = $1) as as_of,
					(select (output ->> 'difference_cents')::bigint::text from cycle_run where entity = $1 and loop = 'bank.feed' and state = 'completed' and (output ->> 'read')::boolean order by planned_at desc limit 1) as difference,
					min(o.at) as since, count(*)::int as lines
				from event o where o.entity = $1 and o.type = 'suspense.opened'
				and not exists (select from event c where c.entity = o.entity and c.type = 'suspense.cleared' and c.payload ->> 'item' = o.payload ->> 'item' and c.seq > o.seq)`,
				[entity],
			)
		).rows[0];
		const exceptions = (
			await db.query(
				`select x.id, min(e.at) as opened from owner_exception x join event e on e.type = 'owner.exception_opened' and e.payload ->> 'owner_exception' = x.id
				where x.cleared_at is null and e.entity = $1 group by x.id`,
				[entity],
			)
		).rows.map((x) => ({ id: String(x.id), opened: ms(x.opened) }));
		// The latest money check that reported: one on time, or one late whose output parsed, which its cycle.missed event
		// keeps. Output that did not parse is no report.
		const m = (
			await db.query(
				`select planned_at, problems from (
					select planned_at, output -> 'problems' as problems from cycle_run where entity = $1 and loop = 'money.invariants' and state = 'completed'
					union all
					select (payload ->> 'planned_at')::timestamptz, payload -> 'output' -> 'problems' from event
					where entity = $1 and type = 'cycle.missed' and payload ->> 'cycle' = 'money.invariants' and payload ->> 'reason' = 'output_late'
				) m order by planned_at desc limit 1`,
				[entity],
			)
		).rows[0];
		// Every plan account, counted as the runner counts it. The accounts serve every entity.
		const accounts = (await readAccounts(db, now)).map((a) => ({
			id: a.id,
			used_bps: usedBps(a, now),
			week_start: weekStart(a, now),
			warning: a.state.kind === "removed" && a.state.reason === "warned",
			suspended: a.state.kind === "removed" && a.state.reason === "suspended",
			...(a.trouble ? { trouble: a.trouble } : {}),
		}));
		const x = await spendIn(db, entity, at);
		// Cap hits in the lookback, each by the role at its cap and the control plane's day: one alert per role, cap and day
		// until it leaves the window.
		const caps = (await db.query("select payload, at from event where entity = $1 and type = 'task.capped' and at >= $2 order by seq", [entity, iso(now - LOOKBACK_MS)])).rows.map((r) => ({ cap: String(r.payload.cap), role: String(r.payload.role), day: dayOf(ms(r.at), cfg.tz) }));
		return {
			now,
			day: dayOf(now, cfg.tz),
			runs,
			directors,
			tasks,
			accounts,
			spend: x?.held ? { month: x.month, used_cents: Math.ceil((x.spent_micros + x.going_micros) / MICROS_PER_CENT), ...x.held } : null,
			feed: { as_of: feed.as_of ? ms(feed.as_of) : null, difference: Number(feed.difference ?? 0), suspense: feed.lines ? { since: ms(feed.since), lines: feed.lines } : null },
			exceptions,
			caps,
			...(await watchStaffing(db, entity, at)),
			money: m ? { planned: ms(m.planned_at), problems: m.problems as string[] } : null,
			backups: await latestBackups(db),
			ran: await ranSinceGoodBackup(db, now),
			audit: await auditOpen(db, entity),
			actions: await stuckActions(db, entity),
			noProject: await noProjects(db, entity),
			skipped: await skippedSubscriptions(db, entity),
			tickets: await dueTickets(db, entity, now),
			brain: await brainRebuild(db, entity),
			stopped: await stoppedTypes(db, entity),
		};
	}

	// Each self-hosted tool's latest backup.finished, which the executor records for every backup, and the first of
	// the failures in a row it ends, if it failed.
	async function latestBackups(db: pg.Pool | pg.ClientBase): Promise<Snapshot["backups"]> {
		const rows = (
			await db.query(
				`select distinct on (payload ->> 'tool') payload, (select min((f.payload ->> 'at')::timestamptz) from event f where f.entity = $1 and f.type = 'backup.finished'
					and f.payload ->> 'tool' = event.payload ->> 'tool' and f.payload ->> 'ok' = 'false' and f.seq > coalesce((select max(g.seq) from event g where g.entity = $1
					and g.type = 'backup.finished' and g.payload ->> 'tool' = event.payload ->> 'tool' and g.payload ->> 'ok' = 'true'), 0)) as since
				from event where entity = $1 and type = 'backup.finished' order by payload ->> 'tool', seq desc`,
				[entity],
			)
		).rows;
		return rows.map(({ payload: p, since }) => ({ tool: String(p.tool), at: Date.parse(p.at), ok: p.ok === true, command: String(p.command), since: since === null ? Date.parse(p.at) : ms(since) }));
	}

	// The minutes the runner dispatch found the GitLab VM running since its latest good backup, within the lookback:
	// the one self-hosted tool whose running the loop sees.
	async function ranSinceGoodBackup(db: pg.Pool | pg.ClientBase, now: number): Promise<Snapshot["ran"]> {
		const r = (
			await db.query(
				`with good as (select max((payload ->> 'at')::timestamptz) as at from event where entity = $1 and type = 'backup.finished' and payload ->> 'tool' = 'gitlab' and payload ->> 'ok' = 'true')
				select good.at as since, (select count(*)::int from cycle_run r where r.entity = $1 and r.loop = 'runners.dispatch' and r.state = 'completed' and r.output ->> 'running' = 'true'
					and r.planned_at > coalesce(good.at, '-infinity') and r.planned_at >= $2) as minutes from good`,
				[entity, iso(now - LOOKBACK_MS)],
			)
		).rows[0];
		return r.minutes ? [{ tool: "gitlab", since: r.since === null ? null : ms(r.since), minutes: r.minutes }] : [];
	}

	// The open alerts, by key: the latest watchdog.alert of each key says open or cleared.
	async function openAlerts(c: pg.Pool | pg.ClientBase): Promise<Set<string>> {
		const rows = (
			await c.query(
				`select key from (select distinct on (payload ->> 'key') payload ->> 'key' as key, payload ->> 'state' as state from event
				where entity = $1 and type = 'watchdog.alert' order by payload ->> 'key', seq desc) latest where state = 'open'`,
				[entity],
			)
		).rows;
		return new Set(rows.map((r) => String(r.key)));
	}

	// One watchdog pass: every run past its deadline with nothing recorded is recorded missed, each new alert is raised
	// once, and an alert whose condition is gone is cleared. Passes of one entity take turns: a pass holds the entity's
	// watchdog lock from before it reads until it commits, so a pass that overlaps another reads that one's alerts and
	// raises none of them again. A treasury hold is placed in the pass's transaction, before its alert is recorded, so
	// the hold and its alert commit together or not at all, and the pass asks the pool for no second connection.
	async function watch(at: Instant): Promise<{ raised: Alert[]; cleared: string[] }> {
		const r = await tx(pool, async (c) => {
			await c.query("select pg_advisory_xact_lock(hashtext('theoffice watchdog'), hashtext($1))", [entity]);
			const all = pass(await snapshot(at, c), cfg.limits);
			// An alert with no recipient only carries its acts, such as a short outage's missed run: it is never raised.
			const alerts = all.filter((a) => a.to.length);
			const before = await openAlerts(c);
			const raised = alerts.filter((a) => !before.has(a.key));
			const acts = raised.flatMap((a) => a.acts);
			if (acts.some((x) => x.act === "treasury_hold")) await cfg.treasuryHold(at, c);
			if (acts.some((x) => x.act === "audit_hold")) await port(cfg.auditHold, "auditHold")(at, c);
			const now = new Set(alerts.map((a) => a.key));
			const cleared = [...before].filter((k) => !now.has(k));
			await c.query("select lock_chain_heads()");
			// A raised idle-worker alert retires its worker in this pass, through staffing's own retirement.
			const retire = raised.flatMap((a) => a.acts.flatMap((x) => (x.act === "retire" ? [x.role] : [])));
			if (retire.length) await retireIdle(c, entity, at, cfg.limits.idle_worker_days, retire);
			for (const x of acts) if (x.act === "controller_task") await controllerTask(x.effect, at, c);
			const missed = all.flatMap((a) => a.acts.flatMap((x) => (x.act === "record_missed" ? [{ id: newId("cycle_run") as CycleRunId, x }] : [])));
			const runs = missed.map(({ id, x }) => ({ id, cycle: x.run.cycle, business: x.run.business, planned: x.run.planned, deadline: x.run.deadline }));
			const inserted = await insertMissed(c, runs, at);
			const events: Pending[] = missed
				.filter(({ id }) => inserted.has(id))
				.map(({ id, x }) => ({ type: "cycle.missed", business: x.run.business, payload: { cycle: x.run.cycle, cycle_run: id, planned_at: iso(x.run.planned), reason: "deadline_passed", ...(x.missed === undefined ? {} : { missed: x.missed }) } }));
			for (const a of raised)
				events.push({ type: "watchdog.alert", business: a.to.find((r) => r.business)?.business ?? null, payload: { key: a.key, state: "open", check: a.check, to: a.to, subject: a.subject, acts: a.acts.filter((x) => x.act !== "record_missed") } });
			for (const key of cleared) events.push({ type: "watchdog.alert", business: null, payload: { key, state: "cleared" } });
			await appendAll(c, events);
			if (cfg.accountability) await cfg.accountability(c, at);
			await fileAlerts(c, entity, raised, at);
			return { raised, cleared };
		});
		await cfg.beat("watchdog", at);
		return r;
	}

	async function controllerTask(effect: { ref: string; connector: string; kind: string }, at: Instant, c: pg.PoolClient): Promise<void> {
		const ct = port(cfg.controllerTasks, "controllerTasks");
		const deadline = iso(Date.parse(at) + cfg.limits.p0_ceo_hours * 3_600_000);
		// The task names the entity's open treasury hold, which this pass placed with the effect's alert, so the
		// playbook's last step can release it with `decide` once the cause is reported.
		const hold = (await c.query("select id from hold where scope = 'entity' and scope_ref = $1 and class = 'treasury' and released_at is null order by placed_at desc, id desc limit 1", [entity])).rows[0]?.id;
		if (typeof hold !== "string") throw new Error(`the Controller's task for ${effect.ref} names no open treasury hold`);
		const r = await ct.tasks.open({ type: UNEXPLAINED_TASK_TYPE, entity, business: null, owner: ct.controller, creator: null, input: { ...effect, hold }, deadline }, c);
		if (!r.ok) throw new Error(`the Controller's task for ${effect.ref} was refused: ${r.reason}: ${r.message}`);
	}

	// A pass's events in one append_events() call, chained in the given order: it takes the chain heads and writes
	// each once, so a pass that raises 10,000 alerts costs one round trip and time in proportion to its events.
	async function appendAll(c: pg.ClientBase, events: readonly Pending[]): Promise<void> {
		if (!events.length) return;
		await c.query("select count(*) from append_events($1, $2, $3, $4, $5, $6::jsonb[])", [
			entity,
			await policyOf(c),
			events.map(() => newId("event")),
			events.map((e) => e.type),
			events.map((e) => e.business),
			events.map((e) => JSON.stringify(e.payload)),
		]);
	}

	return { start, complete, run, moneyCheck, review, reviewCases, expirePlans, reviewImprovements, backfillProcessors, checkVersions, dispatchRunners, checkSites, snapshot, watch, reviewSubscriptions };
}

export type Loop = ReturnType<typeof loop>;

// The watchdog's schedule: a pass every `minutes` (the policy's loop.watchdog_interval_minutes) on the clock given, and
// each pass writes the watchdog heartbeat. A pass that throws goes to `failed` and the next tick runs as usual; passes
// that keep failing write no heartbeat, and the dead-man's switch emails the owner. Control's main starts it.
export type Clock = { now(): Instant; every(ms: number, tick: () => void): () => void };
export const systemClock: Clock = {
	now: () => new Date().toISOString() as Instant,
	every: (ms, tick) => {
		const t = setInterval(tick, ms);
		return () => clearInterval(t);
	},
};
export function watchEvery(l: Pick<Loop, "watch">, minutes: number, clock: Clock, failed: (e: unknown) => void): () => void {
	return clock.every(minutes * 60_000, () => void l.watch(clock.now()).catch(failed));
}

// What the console shows: each cycle's last recorded run, and the open alerts. It reads only, so the console's own
// role runs it.
export async function loopStatus(pool: pg.Pool, entity: LegalEntityId): Promise<{
	// reason: why a missed run was missed, as cycle_run stores it. owner: the registry's owner of the cycle.
	runs: { cycle: string; business: string | null; planned_at: Instant; state: string; recorded_at: Instant; reason: string | null; owner: Owner | null }[];
	alerts: { key: string; check: string; to: unknown; subject: string; raised_at: Instant }[];
}> {
	const runs = (
		await pool.query(
			`select distinct on (loop, business) loop as cycle, business, planned_at, state, recorded_at, reason from cycle_run where entity = $1 order by loop, business, planned_at desc`,
			[entity],
		)
	).rows.map((r) => ({ cycle: String(r.cycle), business: r.business as string | null, planned_at: iso(ms(r.planned_at)), state: String(r.state), recorded_at: iso(ms(r.recorded_at)), reason: r.reason as string | null, owner: cycleNamed(String(r.cycle))?.owner ?? null }));
	const alerts = (
		await pool.query(
			`select * from (select distinct on (payload ->> 'key') payload, at from event where entity = $1 and type = 'watchdog.alert' order by payload ->> 'key', seq desc) latest
			where payload ->> 'state' = 'open' order by at, payload ->> 'key'`,
			[entity],
		)
	).rows.map((r) => ({ key: String(r.payload.key), check: String(r.payload.check), to: r.payload.to, subject: String(r.payload.subject), raised_at: iso(ms(r.at)) }));
	return { runs, alerts };
}

// The entity's actions whose capability the executor claimed and that have not ended: no receipt records their
// outcome, or control has not moved the request past ready, executing or ambiguous. The watchdog's actions check
// alerts on those past their capability's expiry and the landing bound.
export async function stuckActions(db: pg.Pool | pg.ClientBase, entity: LegalEntityId): Promise<NonNullable<Snapshot["actions"]>> {
	return (
		await db.query(
			`select q.id, q.action ->> 'kind' as kind, q.state, k.expires_at, exists (select from receipt r where r.action_request = q.id) as outcome
			from capability k join action_request q on q.id = k.action_request
			where q.action ->> 'entity' = $1 and k.claimed_at is not null
			and (q.state in ('ready', 'executing', 'ambiguous') or not exists (select from receipt r where r.action_request = q.id))
			order by k.expires_at, q.id`,
			[entity],
		)
	).rows.map((r) => ({ request: String(r.id), kind: String(r.kind), state: String(r.state), expires: ms(r.expires_at), outcome: r.outcome === true }));
}

// The audit job's open findings, read by the watchdog and by the console's audit view, so both mean the same by open.
// A chain is broken while its latest verdict is audit.chain_broken. An effect.unexplained is open until a treasury hold
// placed on its entity after it is released: the Controller releases that hold once the cause is found and recorded
// (docs/spec/17-audit-and-transcripts.md#reconciling-against-the-providers). Events keep whole seconds and the two sit
// in different chains, so "after" is a later second: a hold placed in the effect's own second leaves it open.
export async function auditOpen(db: pg.Pool | pg.ClientBase, entity: LegalEntityId): Promise<AuditOpen> {
	const broken = (
		await db.query(
			`select * from (select distinct on (payload ->> 'chain') type, payload, at from event where entity = $1 and type in ('audit.verified', 'audit.chain_broken') order by payload ->> 'chain', seq desc) latest
			where type = 'audit.chain_broken' order by payload ->> 'chain'`,
			[entity],
		)
	).rows.map((r) => ({ chain: String(r.payload.chain), seq: Number(r.payload.seq), reason: String(r.payload.reason), at: ms(r.at) }));
	const unexplained = (
		await db.query(
			`select u.external_ref, u.payload, u.at from event u
			where u.entity = $1 and u.type = 'effect.unexplained' and not exists (
				select from event p join event r on r.type = 'hold.released' and r.payload ->> 'hold' = p.payload ->> 'hold'
				where p.type = 'hold.placed' and p.entity = u.entity and p.payload ->> 'class' = 'treasury' and p.at > u.at)
			order by u.at, u.external_ref`,
			[entity],
		)
	).rows.map((r) => ({ ref: String(r.external_ref), connector: String(r.payload.connector), kind: String(r.payload.kind), at: ms(r.at) }));
	return { broken, unexplained };
}
