// Control's process. startControl runs G-31's start check before anything else, builds authority with staffing and
// treasury, runs every cycle in CYCLES whose producer it has on the clock given, starts the watchdog on the operating
// policy's interval, and serves control's port, where the executor's public host forwards the confirmation and
// unsubscribe links and a venture's signup form. Every time comes from deps.clock: nothing here reads the system
// clock. A cycle with no producer yet is a finding, listed in what startControl returns and in the startup log, never
// a silent skip.
//   OFFICE_ENV=production DATABASE_URL=postgresql://office_control@.../office ENTITY=ent_... ENTITY_TZ=America/Denver \
//   PORT=8443 EXECUTOR_INTERNAL=http://executor:8444 OWNER_PUBLIC_KEY=<pem> SIGNING_KEY=<pem> INTERNAL_KEY=<file> \
//   UNSUBSCRIBE_KEY=<file> COMMIT=<40 hex> IMAGE_DIGEST=sha256:<64 hex> [CONSOLE_KEY=<file>] \
//   [TRANSCRIPTS_ACCOUNT_URL=https://<transcripts>.blob.core.windows.net AUDIT_ACCOUNT_URL=https://<audit>.blob.core.windows.net] \
//   [SITES_DOMAIN=...] [HEARTBEAT_CONTAINER=https://...] [OFFICE_CLOCK_FILE=...] \
//   [VENTURE_APPS=<subscription>/<group> VENTURE_LOCATION=<region>] [GITLAB_VM=<resource id> GITLAB_LOCATION=<region>] \
//   [CI_IMAGE=<registry>.azurecr.io/<name>@sha256:<64 hex>] [CI_IDENTITY_ID=<resource id>] [KEY_VAULT_URL=https://...] [DOMAIN_REGISTRANT=<JSON>] \
//   [BRAIN_DIR=<bare repository> BRAIN_WORKER_URL=http://... BRAIN_BUNDLES=<container URL or directory> [BRAIN_WORKER_APP_ID=<the worker's app client id>]] node main.ts
import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { type IsoDay } from "../../core/authority/owner-decisions.ts";
import { accountReaders } from "../../core/connector/account.ts";
import type { Environment } from "../../core/connector/manifest.ts";
import { type ConnectorId, type LegalEntityId, type MemoryClaimId, newId, type PolicyVersionId, type RoleId } from "../../core/ids.ts";
import { MAC_HEADER, macOf, same } from "../../core/mac.ts";
import { parseBoardPolicy } from "../../core/infra/board.ts";
import { DEPARTMENTS, LEADS, parsePolicy as parseStaffing } from "../../core/staffing/staffing.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { parsePolicy as parseTreasury } from "../../core/treasury/policy.ts";
import { openTasks } from "../../connectors/m365-mail/store.ts";
import { unsubscribeEndpoint } from "../../connectors/m365-mail/unsubscribe.ts";
import { PARSED } from "../../connectors/processor/stripe.ts";
import { confirmEndpoint, signupEndpoint } from "../../connectors/sendgrid/contact.ts";
import { type CheckResult, type Dispatched, releaseDispatch, releases, type Rollback, type Sites } from "../delivery/release.ts";
import { sandboxTokens } from "../delivery/sandbox.ts";
import { delivery, objectivePort } from "../delivery/delivery.ts";
import { fileFailedBuilds, openReleaseTasks, returnFixes, shipFixes } from "../delivery/release-tasks.ts";
import { accountability, type CompanyRoles } from "../accountability/accountability.ts";
import { accountDirectory } from "../authority/accounts.ts";
import { authority, type ClaimSource } from "../authority/authority.ts";
import { fileStore } from "../../audit/store.ts";
import { type Brain as Publisher, brain } from "../brain/brain.ts";
import { type BundleStore, bundle, rebuild, reverify, sweep } from "../brain/cycles.ts";
import { httpWorker, managedIdentityToken, type Worker } from "../brain/worker.ts";
import { reopenDue } from "../compliance/cases.ts";
import { checkoutEndpoint } from "../compliance/checkout.ts";
import { launchOf } from "../compliance/gate.ts";
import { offerOf } from "../compliance/offers.ts";
import { improvementControl } from "../improvement/improvement.ts";
import { infra } from "../infra/infra.ts";
import { fileStack, stackFindings } from "../infra/stack.ts";
import { library } from "../library/library.ts";
import { connectorPort } from "../provisioning/connectors.ts";
import { provisioning } from "../provisioning/provisioning.ts";
import { staffing } from "../staffing/staffing.ts";
import { closeMonth } from "../tasks/close.ts";
import { recordCanaries, recordReplays, recordShadows } from "../tasks/evaluations.ts";
import { importMemos } from "../research/memos.ts";
import { loadTaskTypes, REPO } from "../tasks/load.ts";
import { type OnAccept, taskControl } from "../tasks/tasks.ts";
import { contactChange } from "../tools/contact.ts";
import { joinable } from "../tools/joined.ts";
import { records } from "../tools/records.ts";
import { type Preview, toolServer } from "../tools/server.ts";
import { views } from "../tools/views.ts";
import { openFulfillment } from "../ventures/fulfill.ts";
import { type VentureSources, ventures } from "../ventures/ventures.ts";
import { executorPorts } from "../../executor/main.ts";
import { SERVES } from "../../executor/executor.ts";
import { CHECKS, type Get, runChecks } from "../checks/run.ts";
import { loopClock, offsetClock } from "../../core/clock.ts";
import { CYCLES, type Cycle, cycleNamed, dayOf, deadlineOf, plan } from "./cycles.ts";
import { decisionEffects } from "./effects.ts";
import { type AgentCycle, agentOutput, auditOutput, monthBefore, openAgentTask, reconciled } from "./elsewhere.ts";
import { type Heartbeat, heartbeats } from "./heartbeat.ts";
import { isolationTest } from "./mail.ts";
import { type Clock, type ExecutorPorts, loop, systemClock, watchEvery } from "./store.ts";
import { limitsOf } from "./watchdog.ts";
import { azureStore, type Fetch as BlobFetch, type BlobStore } from "../../audit/store.ts";
import { readTranscript, settleCitations, storedTranscript } from "../../audit/transcripts.ts";
import { passOverdue } from "../tasks/consult.ts";
import { policySummary } from "../briefings/policy.ts";
import { INBOX_TYPES, type InboxConfig, openInboxTasks, unsettled } from "../tasks/inbox.ts";
import { reopen } from "../tasks/wait.ts";
import { showResult, waitingResults } from "../tasks/waiting.ts";
import { type Hosting, hostingRefusals } from "../tools/hosting.ts";
import { ownerCapitalLimits } from "../ventures/limits.ts";
import { CONSOLE_PREFIX, consoleListener } from "./console.ts";
import { bankFeed } from "../ledger/feed.ts";
import { holdInference } from "../ledger/inference.ts";
import { openSuspenseTask } from "../ledger/suspense.ts";
import { depositPort } from "../ledger/deposit.ts";
import { LIVE_BANKS, statementImport } from "../ledger/upload.ts";

const OPERATING = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));

export type ControlEnv = {
	OFFICE_ENV: Environment;
	DATABASE_URL: string;
	ENTITY: LegalEntityId;
	// The entity's IANA time zone, which every cycle time is local to.
	ENTITY_TZ: string;
	PORT: number;
	EXECUTOR_INTERNAL: string;
	// The ventures' live sites are https://<app>.<SITES_DOMAIN>. Without it the hourly synthetic checks have no producer.
	SITES_DOMAIN?: string;
	// The commit this control image was built from, 40 lowercase hex digits, and the image's digest, sha256:<64 hex>,
	// which the start records as platform.deployed (17's code and deploys). A production start needs both.
	COMMIT?: string;
	IMAGE_DIGEST?: string;
} & Hosting;

// Why the deploy's commit and image digest cannot be recorded: production needs both, a start that gives one needs the
// other, and each must be well formed.
function deployRefusals(env: ControlEnv): string[] {
	const needed = env.OFFICE_ENV === "production" || env.COMMIT !== undefined || env.IMAGE_DIGEST !== undefined;
	const check = (v: string | undefined, shape: RegExp, name: string) => (v === undefined ? (needed ? [`${name}_missing`] : []) : shape.test(v) ? [] : [`${name}_invalid`]);
	return [...check(env.COMMIT, /^[0-9a-f]{40}$/, "commit"), ...check(env.IMAGE_DIGEST, /^sha256:[0-9a-f]{64}$/, "image_digest")];
}

// 17's code and deploys: a deploy's first start records platform.deployed with its commit and image digest, once per
// pair, under the chain heads, so two replicas starting together record it once and a restart records nothing.
async function recordDeploy(pool: pg.Pool, entity: LegalEntityId, commit: string, image_digest: string): Promise<void> {
	const c = await pool.connect();
	try {
		await c.query("begin");
		await c.query("select lock_chain_heads()");
		const seen = await c.query("select from event where entity = $1 and type = 'platform.deployed' and payload ->> 'commit' = $2 and payload ->> 'image_digest' = $3", [entity, commit, image_digest]);
		if (!seen.rowCount) await c.query("select append_event($1, 'platform.deployed', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), $3::jsonb)", [newId("event"), entity, JSON.stringify({ commit, image_digest })]);
		await c.query("commit");
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
}

// owner: the owner's public key. signing: control's capability signing key. internal: the key the executor's internal
// port and control's port share. unsubscribe: the key that signs unsubscribe and confirmation links, the executor's
// executor/unsubscribe-key. `console` is the console key (CONSOLE_KEY, a file path): it opens only the /console
// routes, and without it they all answer 404.
export type ControlKeys = { owner: KeyObject; signing: KeyObject; internal: string; unsubscribe: Buffer; console?: string };
// `propose`, `transition` and `card`, when present, are the process's publisher's: the agent tools propose_claim and
// decide call the first two, and library.updates writes the library's cards with the third. `reads` is what the claims
// view reads, and `claims` what authority checks a decision's citations against (G-29).
export type Brain = { reverify(at: Instant): Promise<{ sampled: readonly MemoryClaimId[] }>; bundle(at: Instant): Promise<{ blob: string }>; propose?: Publisher["propose"]; transition?: Publisher["transition"]; card?: Publisher["card"]; reads?: Pick<Publisher, "browse" | "read" | "search">; claims?: ClaimSource; rebuild?: ReturnType<typeof rebuild>; sweep?: ReturnType<typeof sweep> };
// The brain's cycles on control's pool (packages/control/brain/cycles.ts), with the process's one publisher,
// which opens the repository first: it creates it with its layout when it is new, then replays what the database lacks.
export function brainCycles(o: { entity: LegalEntityId; dir: string; worker: Worker; bundles: BundleStore; at: () => Instant }): (pool: pg.Pool) => Promise<Brain> {
	return async (pool) => {
		const publisher = brain({ pool, entity: o.entity, dir: o.dir, worker: o.worker });
		await publisher.open(o.at());
		const cfg = { brain: publisher, pool, entity: o.entity, dir: o.dir, worker: o.worker, bundles: o.bundles };
		return { reverify: reverify(cfg), bundle: bundle(cfg), propose: publisher.propose, transition: publisher.transition, card: publisher.card, reads: publisher, rebuild: rebuild(cfg), sweep: sweep(cfg), claims: publisher.claims };
	};
}

// Where BRAIN_BUNDLES says the nightly bundles go: the URL of infra/brain's versioned `bundles` container, written with
// control's managed identity, or a directory.
export function bundleStore(where: string, now: () => Date, token: () => Promise<string>, f: BlobFetch = (url, init) => fetch(url, init)): BundleStore {
	if (!where.startsWith("https://")) return bundleDir(where, now);
	const store = azureStore(f, where.replace(/\/$/, ""), token);
	return { create: (n, body) => store.create("general", n, body), get: (n) => store.get("general", n), list: (p) => store.list("general", p) };
}

// The bundle store on a directory: the audit store's fileStore, its general container.
export function bundleDir(dir: string, now: () => Date): BundleStore {
	const store = fileStore(dir, { accounting: 1, general: 1, "insights-activity-logs": 1, runs: 1 }, now);
	return { create: (n, body) => store.create("general", n, body), get: (n) => store.get("general", n), list: (p) => store.list("general", p) };
}

// G-43's notice receipts (10's intervention and shutdown): the move to winding_down opens the venture GM's
// gm.wind_down_notice task on the move's own connection, listing each customer with a confirmed contact and the order
// of each one's latest sale, due a day after the move. A venture with no GM, or a task the registry refuses, refuses
// the move. Every process that builds ventures() passes this, so a move opens the task wherever it is made.
export function windDownNotice(open: ReturnType<typeof taskControl>["open"]): NonNullable<Parameters<typeof ventures>[0]["onWindingDown"]> {
	return async (c, x) => {
		const gm = (await c.query("select min(id) as id from role where business = $1 and name = 'gm'", [x.business])).rows[0]?.id;
		if (!gm) throw new Error(`venture ${x.business} has no GM to send its wind-down notices`);
		const customers = (await c.query(`select distinct customer collate "C" as customer from customer_contact where business = $1 and state = 'confirmed' order by 1`, [x.business])).rows.map((r) => String(r.customer));
		// The order of each such customer's latest sale of the venture, so its notice is transactional and names that
		// order. A customer with no sale that names an order gets a campaign, which asks the launch gate.
		const orders = (
			await c.query(
				`select customer, order_ref from (select distinct on (customer) customer, order_ref from processor_event
				where entity = $1 and business = $2 and type = 'charge.succeeded' and order_ref is not null and customer = any($3)
				order by customer, occurred_at desc, id desc) latest order by customer collate "C"`,
				[x.entity, x.business, customers],
			)
		).rows.map((r) => ({ customer: String(r.customer), order: String(r.order_ref) }));
		const r = await open({ type: "gm.wind_down_notice", entity: x.entity, business: x.business, owner: gm, creator: null, input: { business: x.business, customers, orders }, deadline: iso(Date.parse(x.at) + 86_400_000) }, c);
		if (!r.ok) throw new Error(`venture ${x.business}'s wind-down notice task was refused: ${r.reason}: ${r.message}`);
	};
}

// The contact change (04's data-flow table): the owner's acceptance of a mail.inbound task whose mail.handled report
// names `contact_change: { order }` opens Compliance's compliance.contact_change task on the acceptance's own
// connection, for the customer whose sale of the message's business names that order and the lead of
// the message the task answers, due a day later. An order no sale of the business names opens none, and a lead that
// already has its task opens no second one: task.judged's chain-head lock orders two acceptances. A task the registry
// refuses refuses the acceptance.
function contactChangeTask(open: ReturnType<typeof taskControl>["open"], now: () => number): OnAccept {
	return async (c, x) => {
		const order = (await c.query(`select body -> 'contact_change' ->> 'order' as "order" from task_report where task = $1 and kind = 'mail.handled' order by run collate "C" desc, n desc limit 1`, [x.task])).rows[0]?.order;
		if (typeof order !== "string") return;
		const m = (await c.query("select b.entity, m.business, m.graph_id from task t join business b on b.id = t.business join mail_message m on m.task = t.id and m.business = t.business where t.id = $1 and m.from_address is not null", [x.task])).rows[0];
		if (!m) return;
		const customer = (await c.query("select customer from processor_event where entity = $1 and business = $2 and type = 'charge.succeeded' and order_ref = $3 and customer is not null order by occurred_at, id limit 1", [m.entity, m.business, order])).rows[0]?.customer;
		if (!customer) return;
		const opened = await c.query("select from task t join task_type y on y.id = t.task_type where y.name = 'compliance.contact_change' and t.business = $1 and t.input ->> 'lead' = $2", [m.business, m.graph_id]);
		if (opened.rowCount) return;
		const compliance = (await c.query("select min(id) as id from role where business is null and name = 'compliance'")).rows[0]?.id;
		if (!compliance) throw new Error("the company has no compliance role to open a contact change");
		const r = await open({ type: "compliance.contact_change", entity: m.entity, business: m.business, owner: compliance, creator: null, input: { customer, lead: m.graph_id }, deadline: iso(now() + 86_400_000) }, c);
		if (!r.ok) throw new Error(`the contact change task of task ${x.task} was refused: ${r.reason}: ${r.message}`);
	};
}

// What an accepted result does, in the transaction that records its acceptance: the monthly close's acceptance closes
// its month (packages/control/tasks/close.ts), and the owner's acceptance of a mail.inbound task that hands a contact
// change to Compliance opens Compliance's task. Every process that builds taskControl passes this.
export function accepting(open: ReturnType<typeof taskControl>["open"], now: () => number): Record<string, OnAccept> {
	return { "controller.monthly_close": closeMonth, "mail.inbound": contactChangeTask(open, now) };
}

export type ControlDeps = {
	clock: Clock;
	ports: ExecutorPorts;
	keys: ControlKeys;
	// The brain's two cycles, or a factory that builds them on control's own pool (brainCycles).
	brain?: Brain | ((pool: pg.Pool) => Brain | Promise<Brain>);
	ventureSources?: Partial<VentureSources>;
	fetchFn?: typeof fetch;
	// Where the committed replay results are (evaluations/), which is this process's own files unless a test gives a folder.
	repo?: string;
	// The folder of research memos, research/ in the entry. Without it control imports none.
	memos?: string;
	// The entry files the stack's shipped infra templates in the library at its start. Without it control files none.
	stack?: boolean;
	// Replaces the rollback of a release whose check failed, which is otherwise the executor's (ports.rollback).
	rollback?: Rollback;
	// The dead-man's switch store, heartbeat.ts's heartbeats() in production.
	beat?: (beat: Heartbeat, at: Instant) => Promise<void>;
	// A cadence and deadline in minutes that replace a cycle's spec ones, for both the tick and the watchdog. Only the
	// rehearsal's wrapper sets it, so a cycle such as runners.dispatch keeps up with the clock's hour jumps. The entry
	// never does, and reads no variable for it.
	cadence?: Readonly<Record<string, { everyMinutes: number; deadlineMinutes: number }>>;
	// The processor connector manifest's disputes.window_days, which G-14 holds the policy's dispute_days to when the
	// daily reconcile posts sales and releases holdbacks: the Stripe manifest's unless the rehearsal gives its fake's.
	disputeDays?: number;
	log?: (line: string) => void;
	// The transcript store the owner's transcript reads on the /console routes come from, the audit job's azureStore in
	// production. Without it they answer not_stored.
	transcripts?: BlobStore;
};
export type Control = { url: string; findings: readonly string[]; settled(): Promise<void>; stop(): Promise<void> };

// The brain worker's client for control's entry. The worker answers only a request with an Entra token for its own app
// (packages/brain/auth.py), so with BRAIN_WORKER_APP_ID, the worker's application client id, control's managed identity
// mints one for that app. Without it no token is sent, which only a worker started with --no-auth answers.
export function brainWorker(e: Readonly<Record<string, string | undefined>>, url: string): Worker {
	return httpWorker(url, e.BRAIN_WORKER_APP_ID ? managedIdentityToken(e.BRAIN_WORKER_APP_ID, e) : undefined);
}

export class StartRefused extends Error {
	readonly refusals: readonly string[];
	constructor(refusals: readonly string[]) {
		super(`control may not start: ${refusals.join(", ")}`);
		this.refusals = refusals;
	}
}

// Why each cycle no producer here runs has none yet.
export const MISSING: Readonly<Record<string, string>> = {
	"synthetic.hourly": "SITES_DOMAIN is unset, so no venture's site can be reached",
	"brain.reverify": "no brain was given (packages/control/brain/cycles.ts)",
	"brain.bundle": "no brain was given (packages/control/brain/cycles.ts)",
	"brain.rebuild": "no brain was given (packages/control/brain/cycles.ts)",
	"brain.sweep": "no brain was given (packages/control/brain/cycles.ts)",
};

const ROLES = ["owner", "ceo", "controller", "compliance", "platform_lead", "research_lead"] as const;
const CLOSED = ["commercially_closed", "financially_closed"];
// The audit job's cycles, whose runs control reads from the job's events (elsewhere.ts auditOutput).
const AUDIT_CYCLES = ["audit.segment", "audit.verification", "transcript.purge"];
const NEEDED = ["owner", "ceo", "controller", "compliance", "platform_lead"] as const;
const BACK_MS = 8 * 86_400_000;
const BODY_LIMIT = 16 * 1024;
// The tool server's own limit on a call's body (tools/server.ts).
const TOOL_BODY_LIMIT = 400_000;
const iso = (t: number) => new Date(t).toISOString() as Instant;

type Producer = (planned: Instant, at: Instant) => Promise<unknown>;

export async function startControl(env: ControlEnv, deps: ControlDeps): Promise<Control> {
	const { clock, keys } = deps;
	const { ENTITY: entity, ENTITY_TZ: tz } = env;
	const log = deps.log ?? ((line: string) => console.log(line));
	const failed = (e: unknown) => log(`control: ${e instanceof Error ? e.message : String(e)}`);
	const fetchFn = deps.fetchFn ?? fetch;
	const disputeDays = deps.disputeDays ?? PARSED.disputes!.window_days;
	const overridden = Object.keys(deps.cadence ?? {});
	const unknown = overridden.filter((name) => !cycleNamed(name));
	if (unknown.length) throw new Error(`cadence override for no such cycle: ${unknown.join(", ")}`);
	const cycles: readonly Cycle[] = CYCLES.map((c) => {
		const o = deps.cadence?.[c.name];
		return o ? { ...c, period: { every: "minutes" as const, minutes: o.everyMinutes }, deadline: { minutes: o.deadlineMinutes } } : c;
	});
	// An agent's submit or decide lends the operation it calls its own connection (tools/joined.ts), so every module here
	// is built on this pool.
	const joined = joinable(new pg.Pool({ connectionString: env.DATABASE_URL, max: 20 }));
	const { pool } = joined;
	try {
		// A campaign's mail.send asks the launch gate about the business's registered offer, in control's
		// environment.
		const accounts = accountDirectory({ pool, entity });
		// The brain's claims, set below once the brain is built. Until then authority knows none.
		let claims: ClaimSource = async () => new Map();
		let reads: Brain["reads"] | null = null;
		const a = authority({ pool, entity, ownerKey: keys.owner, signingKey: keys.signing, operating: OPERATING, claims: (ids) => claims(ids), launch: launchOf(pool, env.OFFICE_ENV), ...(deps.ports.vaultAbsent ? { vaultAbsent: deps.ports.vaultAbsent } : {}) });
		// G-31: before control serves anything.
		const refusals = await a.startRefusals(env.OFFICE_ENV, dayOf(Date.parse(clock.now()), tz) as IsoDay);
		if (refusals.length) throw new StartRefused(refusals);

		const role: Partial<Record<(typeof ROLES)[number], RoleId>> = {};
		for (const r of (await pool.query("select name, min(id) as id from role where business is null and name = any($1) group by name", [ROLES])).rows) role[r.name as (typeof ROLES)[number]] = r.id as RoleId;
		const lacking = NEEDED.filter((t) => !role[t]).map((t) => `role_missing:${t}`);
		const doc = (await pool.query("select document from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0]?.document;
		const treasuryPolicy = doc === undefined ? null : parseTreasury(doc);
		if (!treasuryPolicy?.ok) lacking.push("treasury_policy_missing");
		const staffingPolicy = parseStaffing(OPERATING);
		const board = parseBoardPolicy(OPERATING.review_board);
		if (!staffingPolicy.ok || !board.ok) lacking.push("operating_policy_invalid");
		lacking.push(...deployRefusals(env), ...hostingRefusals(env));
		// The console key must not open the internal routes, so it may not be the internal key.
		if (keys.console !== undefined && keys.console === keys.internal) lacking.push("console_key_is_internal_key");
		if (lacking.length || !treasuryPolicy?.ok || !staffingPolicy.ok || !board.ok) throw new StartRefused(lacking);
		if (env.COMMIT && env.IMAGE_DIGEST) await recordDeploy(pool, entity, env.COMMIT, env.IMAGE_DIGEST);
		const r = role as Record<(typeof NEEDED)[number], RoleId> & { research_lead?: RoleId };
		const company: CompanyRoles = { ceo: r.ceo, owner: r.owner, leads: Object.fromEntries(DEPARTMENTS.flatMap((d) => (role[LEADS[d] as (typeof ROLES)[number]] ? [[d, role[LEADS[d] as (typeof ROLES)[number]]]] : []))) };

		const registry = loadTaskTypes();
		// What waits on each role, for the inbox tasks, their acceptance and the `inbox` view (14's inbox).
		const waits: InboxConfig = { entity, tz, board: board.value.members, challenge: OPERATING.challenge, wip: OPERATING.loop.wip, inbox: OPERATING.loop.inbox };
		const staff = staffing({ pool, entity, authority: a, registry, policy: staffingPolicy.value });
		const tasks: ReturnType<typeof taskControl> = taskControl({
			pool,
			registry,
			policy: OPERATING.loop.ladder,
			briefingCap: OPERATING.loop.briefing_max_tokens,
			briefing: { inbox: waits, brain: () => reads ?? null, switchAtBps: OPERATING.plan_usage.switch_at_bps },
			// No reviewer port: control's judging pass parks a run a reviewer accepts on a reviewer.acceptance task, and the
			// reviewer run's accepted verdict records it (docs/spec/14-operating-loop.md#task-types).
			tz,
			caps: { tasks_per_role_per_day: OPERATING.loop.fan_out.tasks_per_role_per_day, open_tasks_per_role: OPERATING.loop.wip.open_tasks_per_role },
			now: () => Date.parse(clock.now()),
			onAccept: accepting((o, c) => tasks.open(o, c), () => Date.parse(clock.now())),
			settled: Object.fromEntries(INBOX_TYPES.map((t) => [t, ({ task, output }) => unsettled(pool, waits, task, output as { done?: string[] }, clock.now())])),
		});
		await tasks.sync();
		// G-36: the committed replay results of the content this process serves, before the runner asks for any of it.
		const evaluations = await recordReplays(pool, { entity, repo: deps.repo ?? REPO, registry });
		if (evaluations.missing.length) log(`control: ${evaluations.missing.length} of ${registry.types.size} task types have no passing replay, so the runner refuses them: ${evaluations.missing.join("; ")}`);
		// G-23: the GM's approval of a customer.change_contact records the new address pending, in the decision's
		// transaction, and opens Compliance's compliance.contact_confirmation task there. control's port serves the
		// link's /confirm below.
		contactChange({ pool, authority: a, linkKey: keys.unsubscribe, open: tasks.open });
		const inf = infra({ pool, entity, authority: a, board: board.value, tz });
		const prov = provisioning({
			pool,
			entity,
			tz,
			infra: inf,
			tasks,
			roles: company,
			limits: { forecast_horizon_months: treasuryPolicy.value.forecast_horizon_months, ...OPERATING.provisioning, account_readers: accountReaders() },
			// The executor reads the account an owner exception asked for at its provider. Without its port, or while
			// it does not answer, nothing verifies.
			verify: async (r) => {
				const v = (await deps.ports.verifyAccount?.({ provider: r.provider, business: r.business, packet: r.packet })) ?? { ok: false, reason: "executor_unavailable" };
				return v.ok ? { verified: true, account: v.account } : { verified: false, reason: v.reason };
			},
		});
		const lib = library({ pool, entity, allowed: OPERATING.provisioning.open_source_allowed, policy: OPERATING.library, open: tasks.open, publish: a.filePublish });
		if (deps.stack) {
			const s = await fileStack({ pool, entity, library: lib, role: r.platform_lead, at: clock.now() });
			if (s.filed.length) log(`control: filed ${s.filed.join(", ")} in the library as the Platform lead, for an infra reviewer to approve`);
			for (const x of s.refused) log(`control: the library refused the shipped template ${x}`);
		}
		const improvement = improvementControl({ pool, policy: { ...OPERATING.loop.improvement } });
		const acc = accountability({ pool, entity, roles: company, tz, policy: OPERATING.accountability, open_tasks_per_role: OPERATING.loop.wip.open_tasks_per_role, tasks });
		// The executor's deployer rolls a release back (its /rollback route), unless a test gives its own.
		const rollback: Rollback = deps.rollback ?? ((x) => deps.ports.rollback(x));
		const tickets = delivery({ pool, tasks, policy: OPERATING });
		const rel = releases({ pool, delivery: tickets, checks: CHECKS, rollback });
		// G-42 and G-43: ventures() reads each close record through closeSources(pool); deps.ventureSources replaces
		// a source, and the four the spec names no record for answer null until the owner decides.
		const ven = ventures({ pool, policy: OPERATING.ventures, ...(deps.ventureSources ? { sources: deps.ventureSources } : {}), ownerKey: keys.owner, now: () => clock.now(), onWindingDown: windDownNotice(tasks.open) });

		decisionEffects({ joined, authority: a, ventures: ven });

		const by = r.controller;
		const hold = (cls: "treasury" | "audit") => async (at: Instant, db: pg.PoolClient) => {
			const placed = await a.placeHold({ scope: { scope: "entity", entity }, class: cls, by, at }, db);
			if (!placed.ok) throw new Error(`the ${cls} hold was refused: ${JSON.stringify(placed)}`);
			return placed;
		};

		// The cycles a producer here runs, and since when each has been live (filled in below, before the first pass).
		const producers = new Map<string, Producer>();
		const live: Record<string, Instant> = {};
		const l = loop({
			pool,
			entity,
			tz,
			registry: cycles,
			live,
			limits: limitsOf(OPERATING, treasuryPolicy.value),
			treasuryHold: hold("treasury"),
			auditHold: hold("audit"),
			controllerTasks: { tasks, controller: r.controller },
			beat: deps.beat ?? (async () => undefined),
			accountability: (db, at) => acc.pass(db, at),
		});
		const now = () => clock.now();
		// The brain's cycles, built on this pool when deps gives a factory (the entry's brainCycles), so control opens one pool.
		const mind = typeof deps.brain === "function" ? await deps.brain(pool) : deps.brain;
		if (mind?.claims) claims = mind.claims;
		reads = mind?.reads ?? null;
		const proposeClaim = mind?.propose;
		// QA's release check (decide with a revision) and the GM's launch plan (submit provisioning.plan) reach their owners
		// through the same route as every other tool call.
		// A developer's preview of a green commit goes to the executor's deployer. An executor that does not answer is a
		// refusal the developer's call records, not a call that fails unrecorded.
		const preview: Preview = (x) => deps.ports.preview(x).catch((e: unknown) => ({ ok: false as const, reason: "executor_unavailable", detail: e instanceof Error ? e.message : String(e) }));
		// The G-18 owner-capital limits, which the CEO changes through the tools and the owner in the console.
		const capital = ownerCapitalLimits({ pool, entity, ownerKey: keys.owner });
		// The records and decisions of tools/records.ts, on the modules above.
		const filed = records({
			joined,
			entity,
			tz,
			authority: a,
			staffing: staff,
			registry,
			delivery: tickets,
			tasks,
			library: lib,
			ventures: ven,
			infra: inf,
			provisioning: prov,
			brain: mind?.transition ? { transition: mind.transition } : null,
			research: { policy: OPERATING, holdbacks: treasuryPolicy.value.holdbacks, manifests: accounts.manifests },
			hosting: env,
		});
		const site = (app: string) => `https://${app}.${env.SITES_DOMAIN}`;
		const seen = views({ joined, entity, tz, registry, wip: OPERATING.loop.wip, workersShare: staffingPolicy.value.workers_share_bps, board: OPERATING.review_board.members, hosting: env, ...(env.SITES_DOMAIN ? { site } : {}), inbox: waits, environment: env.OFFICE_ENV, library: lib, libraryFiles: deps.ports.libraryFiles ?? null, web: deps.ports.web ?? null, brain: mind?.reads ?? null, transcript: deps.transcripts ? storedTranscript(deps.transcripts) : null });
		const agentTools = toolServer({ trials: { within: joined.within, judge: tasks.judgeTrial }, records: filed, views: seen, pool, authority: a, now, accountability: acc, brain: proposeClaim ? { propose: proposeClaim } : null, delivery: { checkPreview: rel.checkPreview, preview }, provisioning: prov, tasks, tickets, limits: capital, suspense: true, asks: { tz, ...OPERATING.loop.inbox } });
		const policyVersion = async () => String((await pool.query("select id from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0].id);
		const get: Get = async (url) => {
			const res = await fetchFn(url, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
			return { status: res.status, body: await res.text() };
		};
		// Each operating venture's live site, by its latest deployed release's app.
		const sites: Sites = async () => {
			const rows = (
				await pool.query(
					`select b.id as business, (select d.payload ->> 'app' from event d where d.business = b.id and d.type = 'release.deployed' order by d.seq desc limit 1) as app
					from business b where b.entity = $1 and b.state = 'operating' order by b.id`,
					[entity],
				)
			).rows.filter((x) => x.app);
			return Promise.all(rows.map(async (x) => ({ business: String(x.business), results: (await runChecks(site(String(x.app)), get)) as CheckResult[] })));
		};
		// The agent cycles (14's cycle table): the task type each run opens, for the role the table names, with its input,
		// and the cycle's output from the task's report. The scoring's second half, the Platform lead's refresh of the
		// evaluation sets and the model registry, has no task type yet.
		const roleOf = async (business: string | null, name: string): Promise<string | null> => (await pool.query("select min(id) as id from role where business is not distinct from $1::text and name = $2", [business, name])).rows[0]?.id ?? null;
		const week = async (_b: string | null, p: number) => ({ week: dayOf(p, tz) });
		const month = (key: string) => async (_b: string | null, p: number) => ({ [key]: monthBefore(dayOf(p, tz)) });
		const asIs = (x: Record<string, unknown>) => x;
		// The committed memos, imported as the Research lead now and before each weekly research review.
		const takeMemos = async () => {
			const [memos, role] = [deps.memos, r.research_lead];
			if (!memos || !role) return;
			const m = await importMemos(pool, { entity, policyVersion: (await policyVersion()) as PolicyVersionId, role }, OPERATING, memos, now());
			if (m.imported.length + m.refused.length) log(`control: imported ${m.imported.length} research memos, ${m.waiting.length} wait for room in Screen${m.refused.map((x) => `, ${x.source} was refused ${x.reason}`).join("")}`);
		};
		await takeMemos();
		const agents: Record<string, AgentCycle> = {
			"venture.daily_review": {
				type: "gm.daily_review",
				kind: "venture.daily_report",
				owner: (b) => roleOf(b, "gm"),
				input: async (b, p) => ({ business: b, day: dayOf(p, tz), state: (await pool.query("select state from business where id = $1", [b])).rows[0].state }),
				output: (x) => ({ state: x.state, metric_changes: x.metric_changes, exceptions: x.exceptions, tasks: x.tasks_planned, staffing_requests: x.staffing_requests, decisions: x.decisions_requested }),
			},
			"research.weekly_review": { type: "research.weekly_review", kind: "research.ranking", owner: () => roleOf(null, "research_lead"), input: week, output: asIs },
			"capital.weekly_review": {
				type: "ceo.capital_review",
				kind: "capital.memo",
				owner: () => roleOf(null, "ceo"),
				input: async (b, p) => ({ ...(await week(b, p)), treasury_review: (await pool.query("select id from event where entity = $1 and type = 'treasury.reviewed' order by at desc, seq desc limit 1", [entity])).rows[0]?.id ?? "none" }),
				output: asIs,
			},
			"close.monthly": { type: "controller.monthly_close", kind: "close.package", owner: () => roleOf(null, "controller"), input: month("period"), output: asIs },
			"scoring.monthly": { type: "reviewer.monthly_scoring", kind: "scoring.monthly", owner: () => roleOf(null, "independent_reviewer"), input: month("month"), output: asIs },
		};
		const elsewhere = [...Object.keys(agents), ...AUDIT_CYCLES];
		// At the planned time: the agent's task, opened once for each business of a business cycle or once for the entity,
		// and cycle.started. A business with no GM opens nothing, so the watchdog records its review missed.
		const begin =
			(name: string): Producer =>
			async (planned) => {
				if (name === "research.weekly_review") await takeMemos();
				const c = cycleNamed(name, cycles) as Cycle;
				const p = Date.parse(planned);
				const deadline = deadlineOf(c, p, tz);
				const businesses = c.scope === "business" ? (await pool.query("select id from business where entity = $1 and state <> all($2) and not research order by id", [entity, CLOSED])).rows.map((x) => String(x.id)) : [null];
				for (const b of businesses) {
					const agent = agents[name];
					if (agent && !(await openAgentTask(pool, entity, tasks.open, agent, b, p, deadline))) continue;
					const started = await pool.query("select from event where entity = $1 and type = 'cycle.started' and payload ->> 'cycle' = $2 and business is not distinct from $3::text and payload ->> 'planned_at' = $4", [entity, name, b, planned]);
					if (!started.rowCount) await l.start(name, b, planned, now());
				}
			};
		// Each run started and not yet recorded: its output once the task's report or the audit job's events have landed.
		async function collect(): Promise<void> {
			const at = Date.parse(clock.now());
			const open = (
				await pool.query(
					`select e.payload ->> 'cycle' as cycle, e.business, e.payload ->> 'planned_at' as planned, min(e.payload ->> 'at') as started from event e
					where e.entity = $1 and e.type = 'cycle.started' and e.payload ->> 'cycle' = any($2) and e.at >= $3
					and not exists (select from cycle_run r where r.entity = $1 and r.loop = e.payload ->> 'cycle' and r.business is not distinct from e.business and r.planned_at = (e.payload ->> 'planned_at')::timestamptz)
					group by 1, 2, 3 order by 3, 1, 2`,
					[entity, elsewhere, iso(at - BACK_MS)],
				)
			).rows;
			for (const x of open) {
				const p = Date.parse(x.planned);
				const deadline = deadlineOf(cycleNamed(x.cycle, cycles) as Cycle, p, tz);
				const agent = agents[x.cycle];
				const out = agent ? await agentOutput(pool, agent, x.business, deadline) : await auditOutput(pool, entity, x.cycle, p, deadline, at, OPERATING.audit.transcript_retention_days);
				if (out) await l.complete(x.cycle, x.business, x.planned, out, now(), x.started);
			}
		}

		const table: Record<string, Producer | null> = {
			...Object.fromEntries(elsewhere.map((name) => [name, begin(name)])),
			// The daily reconcile: each stored processor event posted once and each holdback due released, as the Controller,
			// then the day's matched statement lines and the suspense list, from the bank import's matching.
			"reconcile.daily": (p) =>
				l.run(
					"reconcile.daily",
					null,
					p,
					async () => reconciled(pool, { entity, policyVersion: (await policyVersion()) as PolicyVersionId, role: r.controller }, { planned: Date.parse(p), at: now(), tz, offerOf: offerOf(pool), disputeDays }),
					now,
				),
			"treasury.weekly_review": (p, at) => l.review(p, at),
			"money.invariants": (p, at) => l.moneyCheck(p, at),
			"improvement.weekly_review": (p, at) => l.reviewImprovements(p, at, (x) => improvement.review(x)),
			"compliance.case_review": (p, at) => l.reviewCases(p, at, async (t, day) => {
				const reopened = await reopenDue(pool, { entity, policyVersion: await policyVersion(), role: r.compliance, tz }, t, day, []);
				await settleCitations(pool, entity);
				return reopened;
			}),
			"infra.plan_expiry": (p, at) => l.expirePlans(p, at, (x) => inf.expire(x)),
			"subscription.daily_review": (p, at) => l.reviewSubscriptions(p, at, (x) => prov.review(x)),
			// The entity's bank account, read by the executor and imported as the Controller.
			"bank.feed": (p) => l.run("bank.feed", null, p, bankFeed({ pool, entity, controller: r.controller, policyVersion, read: () => deps.ports.bankFeed() }), now),
			"processor.backfill": (p, at) => l.backfillProcessors(p, at, deps.ports.backfill),
			"self_hosted.version_check": (p, at) => l.checkVersions(p, at, deps.ports.versions, { tasks, lead: r.platform_lead }),
			"runners.dispatch": (p, at) => l.dispatchRunners(p, at, deps.ports.dispatch),
			// The mail cycles, through the executor entry, which makes and records every Graph call (G-70): the
			// hourly renewals, and the weekly isolation test, whose failed check holds for Compliance every mail
			// connector the executor serves (SERVES), an incubating venture's approved or tested one as well as a
			// live one (G-27).
			"mail.subscriptions": (p) => l.run("mail.subscriptions", null, p, () => deps.ports.mailSubscriptions(now()), now),
			"mail.isolation_test": (p) =>
				l.run(
					"mail.isolation_test",
					null,
					p,
					async () => {
						const mail = (await pool.query(`select c.id from connector c join business b on b.id = c.business where b.entity = $1 and c.provider = 'm365-mail' and ${SERVES} order by c.id`, [entity])).rows.map((x) => x.id as ConnectorId);
						const held = async (connector: ConnectorId) => {
							const h = await a.placeHold({ scope: { scope: "connector", connector }, class: "compliance", by: r.compliance, at: now() });
							if (!h.ok) throw new Error(`the hold on ${connector} was refused: ${JSON.stringify(h)}`);
						};
						const { code, checks } = await isolationTest(() => deps.ports.mailIsolation(now()), held, mail);
						return { code, checks };
					},
					now,
				),
			"synthetic.hourly": env.SITES_DOMAIN ? (p, at) => l.checkSites(p, at, (t) => rel.hourly({ entity, at: t, sites })) : null,
			// G-83: the library's update tasks, as their cycle, then each item's card in the brain (docs/spec/19-company-library.md).
			"library.updates": (p) => l.run("library.updates", null, p, async () => ({ ...(await lib.updates(now())), cards_refused: mind?.card ? (await lib.cards(now(), { card: mind.card })).refused : [] }), now),
			"brain.reverify": mind ? (p) => l.run("brain.reverify", null, p, async () => ({ sampled: (await mind.reverify(now())).sampled }), now) : null,
			"brain.bundle": mind ? (p) => l.run("brain.bundle", null, p, async () => ({ blob: (await mind.bundle(now())).blob }), now) : null,
			"brain.rebuild": mind?.rebuild ? (p) => l.run("brain.rebuild", null, p, () => mind.rebuild!(now()), now) : null,
			"brain.sweep": mind?.sweep ? (p) => l.run("brain.sweep", null, p, () => mind.sweep!(now()), now) : null,
			"objectives.daily_review": (p) => l.run("objectives.daily_review", null, p, () => tickets.review({ entity, at: now() }), now),
			// G-42: each operating venture's evaluation, after the day's processor backfill.
			"venture.evaluation": ven
				? (p) =>
						l.run(
							"venture.evaluation",
							null,
							p,
							async () => {
								const at = now();
								const evaluated: object[] = [];
								for (const b of (await pool.query("select id from business where entity = $1 and state = 'operating' order by id", [entity])).rows) {
									const v = await ven.evaluate({ entity, business: b.id, at });
									if (!v.ok) throw new Error(`venture ${b.id}'s evaluation was refused: ${v.reason}`);
									evaluated.push({ business: b.id, verdict: v.verdict, moved: v.moved });
								}
								return { evaluated };
							},
							now,
						)
				: null,
		};
		const findings: string[] = [];
		for (const c of cycles) {
			const p = table[c.name];
			// A business cycle's producer starts the run of each business itself.
			if (p) producers.set(c.name, p);
			else findings.push(`cycle ${c.name}: ${MISSING[c.name] ?? "no producer"}`);
		}
		if (!deps.beat) findings.push("port heartbeat: no heartbeat store, so the dead-man's switch hears nothing");
		if (!env.COMMIT) findings.push("deploy record: COMMIT and IMAGE_DIGEST are unset, so this start records no platform.deployed");
		if (deps.stack) findings.push(...stackFindings(env));
		if (!mind?.claims) findings.push("port claims: authority reads no memory claims, so a decision that cites one is refused");

		// Each cycle run here is live from its first recorded run, or from now.
		const start = Date.parse(clock.now());
		const first = new Map<string, number>();
		for (const x of (await pool.query("select loop, min(planned_at) as at from cycle_run where entity = $1 group by loop", [entity])).rows) first.set(String(x.loop), (x.at as Date).getTime());
		for (const name of producers.keys()) live[name] = iso(Math.min(first.get(name) ?? start, start));
		const wired = cycles.filter((c) => producers.has(c.name));

		// In-flight work, so a driver can wait until nothing runs (settled) and stop waits for it.
		const inflight = new Set<Promise<unknown>>();
		const track = <T>(p: Promise<T>): Promise<T> => {
			inflight.add(p);
			const done = () => void inflight.delete(p);
			p.then(done, done);
			return p;
		};
		// Each cycle's next planned time not yet run, and the cycles running now.
		const next = new Map<string, number>();
		const busy = new Set<string>();
		async function runDue(c: Cycle, due: number[], upTo: number): Promise<void> {
			busy.add(c.name);
			try {
				for (const planned of due) {
					try {
						const out = await producers.get(c.name)!(iso(planned), clock.now());
						const rec = (out as { recorded?: unknown } | undefined)?.recorded ?? out;
						if (rec && typeof rec === "object" && "ok" in rec && rec.ok === true && "state" in rec && rec.state === "missed") log(`control: ${c.name} at ${iso(planned)} was recorded missed`);
					} catch (e) {
						// Retried from this run at the next tick, while its deadline has not passed.
						next.set(c.name, planned);
						failed(e);
						return;
					}
				}
				next.set(c.name, upTo + 1);
			} finally {
				busy.delete(c.name);
			}
		}
		// Every minute: each idle cycle's runs planned up to now whose deadline has not passed, in order. A coalescing
		// cycle runs only its latest. A run whose deadline passed is the watchdog's to record missed. A tick in the same
		// minute as the last plans nothing: a jump of the rehearsal's clock fires a tick for each minute it skips, all at
		// one instant, and planning is the tick's whole cost.
		let minute = Number.NaN;
		// The tick's second step: the dispatch of approved actions and each cycle's runs planned up to `t`, settled together.
		function write(t: number): Promise<unknown> {
			releasing ??= track(releaseDue(clock.now()).then(logDispatched).catch(failed)).finally(() => (releasing = null));
			const runs: Promise<unknown>[] = [releasing];
			for (const c of wired) {
				if (busy.has(c.name)) continue;
				// A business cycle is planned once a period here; its producer starts the run of each business.
				const all = plan(c.scope === "business" ? { ...c, scope: "entity" } : c, tz, next.get(c.name) ?? start - BACK_MS, t + 1).filter((p) => p.deadline > t);
				const due = (c.coalesce ? all.slice(-1) : all).map((p) => p.planned);
				if (due.length) runs.push(track(runDue(c, due, t)));
				else next.set(c.name, t + 1);
			}
			return Promise.allSettled(runs);
		}
		// The tick runs in two steps, the second once the first has settled, failed or not (14's scheduler):
		// 1. each stored sale of a digital offer opens its venture.fulfill_order task once, so its customer gets the order
		// , before any cycle acts on the sale: reconcile.daily posts it only after its task opened;
		// 2. the cycle runs and the dispatch of approved actions. The launch plan's and each release's tasks open
		// beside them, from the records each waits on (16's releases), so evidence a cycle or the dispatch writes
		// opens its task at the next tick. Run after them, the first gm.launch_tests opened on the reconcile's
		// posting before the delivery, and row 2.08 failed in the night. The tick's other steps read no record a
		// cycle or the dispatch writes in the same tick, so they start at once.
		function tick(): void {
			const t = Date.parse(clock.now());
			if (Math.floor(t / 60_000) === minute) return;
			minute = Math.floor(t / 60_000);
			const opened = (fulfilling ??= track(openFulfillment(pool, tasks, entity, clock.now()).catch(failed)).finally(() => (fulfilling = null)));
			void track(opened.then(() => write(t)).catch(failed));
			opening ??= track(openReleaseTasks(pool, tasks, clock.now()).catch(failed)).finally(() => (opening = null));
			// A release the executor deployed ships the tickets it fixes, which ends an S1's checkout hold (16's tickets).
			shipping ??= track(shipFixes(pool, tickets, entity, clock.now()).catch(failed)).finally(() => (shipping = null));
			// A reviewed fix the executor could not merge goes back to its developer.
			returning ??= track(returnFixes(pool, tickets, entity, clock.now()).catch(failed)).finally(() => (returning = null));
			// A venture's image the executor could not build is a ticket for its developer.
			filing ??= track(fileFailedBuilds(pool, tickets, entity, clock.now()).catch(failed)).finally(() => (filing = null));
			// Bank lines in suspense, which stop every commitment, open the Controller's P0 task (05's reconciliation).
			explaining ??= track(openSuspenseTask(pool, tasks, { entity, controller: r.controller, hours: OPERATING.loop.watchdog.p0_ceo_hours, at: clock.now() }).catch(failed)).finally(() => (explaining = null));
			// What API-key runs may cost this month stays held (05's paid inference).
			holding ??= track(holdInference(pool, entity, clock.now()).catch(failed)).finally(() => (holding = null));
			collecting ??= track(collect().catch(failed)).finally(() => (collecting = null));
			// Each inbound message the executor recorded opens its mail.inbound task, a P0 customer obligation (14's task
			// types), within the minute; the executor only stores mail.
			inbox ??= track(openTasks(pool, entity).catch(failed)).finally(() => (inbox = null));
			// Each connector a provisioning step made moves on from its first call that landed (18's connectors).
			moving ??= track(prov.connectors({ at: clock.now() }).catch(failed)).finally(() => (moving = null));
			// Each delegated change plan's next change, through the executor's /infra/apply once reconciliation
			// settled the changes whose answer was lost. Each plan the board and its spend approver approved is
			// reserved first, and each closing venture's teardown runs on.
			reserving ??= track(
				inf
					.reserveApproved({ at: clock.now() })
					.then((x) => note("change plan", x.refused))
					.then(() => prov.carryTeardowns({ at: clock.now() }))
					.then((x) => note("teardown", x))
					.catch(failed),
			).finally(() => (reserving = null));
			if (deps.ports.infraApply) applying ??= track(inf.drive({ port: deps.ports.infraApply, at: clock.now() }).then((d) => d.applied.forEach((x) => log(`control: change ${x.plan} ${x.resource}: ${x.result}`))).catch(failed)).finally(() => (applying = null));
			void track(a.advance(clock.now()).catch(failed));
			// Each finished run's result is judged (G-34): by its check, by the sample, or parked on a reviewer's task whose
			// accepted verdict accepts it, onAccept included.
			judging ??= track(tasks.judgeFinished(entity).then(logRefused).then(stages).catch(failed)).finally(() => (judging = null));
			// A question nobody answered in time goes up a level (04's escalation), and a task whose records are settled goes on
			// (14's waiting tasks).
			asking ??= track(passOverdue(pool, { entity, tz, at: clock.now() }).then(() => reopen(pool, { entity, at: clock.now(), days: OPERATING.loop.inbox.wait_days })).catch(failed)).finally(() => (asking = null));
			// The records that wait on a role open its inbox task (14's inbox).
			handing ??= track(openInboxTasks(pool, tasks, waits, clock.now()).then((o) => o.refused.forEach((r) => once(r, `an inbox task was refused: ${r}`))).catch(failed)).finally(() => (handing = null));
		}
		let asking: Promise<unknown> | null = null;
		let handing: Promise<unknown> | null = null;
		let judging: Promise<unknown> | null = null;
		let shipping: Promise<unknown> | null = null;
		let returning: Promise<unknown> | null = null;
		let filing: Promise<unknown> | null = null;
		let explaining: Promise<unknown> | null = null;
		let holding: Promise<unknown> | null = null;
		// G-36: the finished trials decide each evaluation key that is in its shadow stage, and the pass's verdicts each one in
		// its canary.
		const stages = async () =>
			[...(await recordShadows(pool, { entity, policy: OPERATING.loop.shadow })), ...(await recordCanaries(pool, { entity, policy: OPERATING.loop.canary }))].forEach((e) =>
				log(`control: ${e.subject}'s ${e.stage} ${e.passed ? "passed" : "failed"} on ${e.cases} ${e.stage === "shadow" ? "trials" : "runs"}`),
			);
		const logRefused = (j: { refused: readonly { run: string; reason: string }[] }) => j.refused.forEach((r) => log(`control: judging ${r.run} was refused ${r.reason}`));
		let collecting: Promise<unknown> | null = null;
		let inbox: Promise<unknown> | null = null;
		let opening: Promise<unknown> | null = null;
		let fulfilling: Promise<unknown> | null = null;
		let moving: Promise<unknown> | null = null;
		let applying: Promise<unknown> | null = null;
		let reserving: Promise<unknown> | null = null;
		// An outcome the next minute meets again, such as a refusal or a request that waits on the owner, is logged once.
		const said = new Map<string, string>();
		const once = (subject: string, line: string) => {
			if (said.get(subject) !== line) log(`control: ${line}`);
			said.set(subject, line);
		};
		const note = (what: string, refused: readonly { plan: string; reason: string }[]) => refused.forEach((x) => once(x.plan, `${what} ${x.plan} was refused ${x.reason}`));
		// Every minute: each approved action the executor runs, a deploy.release, a mail.send or a refund among them,
		// is reserved and issued, and the executor runs its capability (docs/spec/03-domain-model.md, the ready row).
		// A pass that finds the last one running waits.
		const releaseDue = releaseDispatch({ pool, entity, authority: a, execute: (c) => deps.ports.execute(c), publish: (c) => deps.ports.libraryPublish(c) });
		const mintFor = sandboxTokens({ pool, entity, mint: deps.ports.sandboxToken ? (x) => deps.ports.sandboxToken!(x) : undefined });
		const checkout = checkoutEndpoint(pool, { entity, environment: env.OFFICE_ENV, open: deps.ports.checkout ?? null, now: () => clock.now() });
		const logDispatched = (sent: readonly Dispatched[]) => sent.forEach((d) => once(d.request, `${d.kind} ${d.request}: ${JSON.stringify(d.outcome)}`));
		let releasing: Promise<unknown> | null = null;
		let pass: Promise<unknown> | null = null;
		// A pass that finds the last one still running waits on it rather than start a second.
		const watchdog = { watch: (at: Instant) => (pass ??= track(l.watch(at)).finally(() => (pass = null))) };
		const stops = [clock.every(60_000, tick), watchEvery(watchdog as Pick<typeof l, "watch">, OPERATING.loop.watchdog_interval_minutes, clock, failed)];
		tick();

		// The console's own process calls these with the console key, with the owner's role where a read records one.
		if (keys.console && !deps.transcripts) findings.push("console: no transcript store is given, so the owner's transcript reads answer not_stored");
		const serveConsole = consoleListener(keys.console, {
			accounts,
			authority: a,
			financing: depositPort({ pool, entity, policyVersion }),
			improvements: { close: (x) => improvement.close({ ...x, entity, by: r.owner }) },
			objectives: objectivePort(tickets, entity, r.owner!),
			connectors: connectorPort(pool, entity, r.owner!),
			statement: statementImport({ pool, entity, banks: LIVE_BANKS, controller: r.controller, owner: r.owner, policyVersion }),
			transcripts: { read: async (by, run, reason) => (deps.transcripts ? readTranscript(pool, deps.transcripts, entity, { role: r.owner, session: by }, run, reason) : { ok: false, reason: "not_stored" }) },
			capital,
			results: { waiting: () => waitingResults(pool, entity, registry), accept: (x) => tasks.acceptByPerson(x) },
			withheld: { read: (by, task, run) => showResult(pool, registry, entity, { task, run, by: r.owner, session: by }) },
		});
		const server = createServer((req, res) => void serve(req, res).catch((e) => (failed(e), res.headersSent || res.writeHead(500).end())));
		async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
			const path = new URL(req.url ?? "/", "http://control").pathname;
			// The body as text, or null once it passes `limit` characters.
			const read = async (limit: number): Promise<string | null> => {
				let raw = "";
				for await (const chunk of req) {
					raw += chunk;
					if (raw.length > limit) return null;
				}
				return raw;
			};
			// The agent tools (G-70): a session's MCP bridge (tools/mcp.ts) posts each call with its run's id and key, which
			// the tool server checks and records before any effect, so these two paths take no internal key.
			if ((path === "/tool" || path === "/hook") && req.method === "POST") {
				const raw = await read(TOOL_BODY_LIMIT);
				if (raw === null) return void res.writeHead(413).end();
				const call = JSON.parse(raw);
				const [status, out] = path === "/tool" ? [200, await agentTools.call(call)] : await agentTools.hook(call).then((h) => [h.allowed ? 200 : 403, h] as const);
				return void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(out));
			}
			if (path.startsWith(CONSOLE_PREFIX)) return serveConsole(path, req, res);
			const handler = path === "/confirm" ? confirmEndpoint : path === "/unsubscribe" ? unsubscribeEndpoint : null;
			if ((!handler && path !== "/signup" && path !== "/checkout" && path !== "/runner/request" && path !== "/runner/mint" && path !== "/releases/recheck") || req.method !== "POST") return void res.writeHead(404).end();
			if (!same(req.headers.authorization ?? "", `Bearer ${keys.internal}`)) return void res.writeHead(401).end();
			const raw = await read(BODY_LIMIT);
			if (raw === null) return void res.writeHead(413).end();
			const body = JSON.parse(raw) as { method?: unknown; url?: unknown; body?: unknown; task?: unknown; action?: unknown; release?: unknown };
			let answer: unknown;
			if (handler) {
				if (typeof body.method !== "string" || typeof body.url !== "string") return void res.writeHead(400).end();
				answer = await handler(pool, keys.unsubscribe, { method: body.method, url: body.url }, clock.now());
			} else if (path === "/signup") {
				// A venture's signup form, which the executor's public host forwards with the form's body.
				if (typeof body.method !== "string" || typeof body.url !== "string" || typeof body.body !== "string") return void res.writeHead(400).end();
				answer = await signupEndpoint(pool, { method: body.method, url: body.url, body: body.body }, clock.now());
			} else if (path === "/checkout") {
				// A customer's checkout, which the executor's public host forwards with its absolute URL and body:
				// the launch gate and the checkout hold run before the executor opens any session.
				if (typeof body.method !== "string" || typeof body.url !== "string" || typeof body.body !== "string") return void res.writeHead(400).end();
				answer = await checkout({ method: body.method, url: body.url, body: body.body });
			} else if (path === "/releases/recheck") {
				// G-60 at the switch, for the executor's deployer: the database's release_refusal() of the signed action for its
				// request (holds, the owner stop and G-60's facts), or null when the release may go.
				if (typeof body.action !== "object" || body.action === null || typeof body.release !== "string") return void res.writeHead(400).end();
				answer = { refusal: (await pool.query("select release_refusal($1::jsonb, $2) as why", [JSON.stringify(body.action), body.release])).rows[0].why ?? null };
			} else if (path === "/runner/mint") {
				// The runner's ask for a sandboxed task's project token, which the executor mints once control
				// checked the task.
				if (typeof body.task !== "string") return void res.writeHead(400).end();
				// In flight until the executor answers, which may wait on its start of the GitLab VM, so settled() counts it.
				answer = await track(mintFor(body.task));
			} else {
				// The runner's request for a task's run, with control's briefing, or the refusal.
				if (typeof body.task !== "string") return void res.writeHead(400).end();
				const inForce = (await pool.query("select id, document from policy_version where entity = $1 order by version desc limit 1", [entity])).rows[0];
				answer = await tasks.request(body.task, { entity, policy: policySummary(inForce.id, inForce.document, OPERATING) });
			}
			const text = JSON.stringify(answer);
			res.writeHead(200, { "content-type": "application/json", [MAC_HEADER]: macOf(keys.internal, path, text) }).end(text);
		}
		await new Promise<void>((resolve) => server.listen(env.PORT, resolve));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		log(`control: started for ${entity} at ${iso(start)}, ${producers.size} of ${CYCLES.length} cycles run here, ${findings.length} findings, ${overridden.length ? `cadence set for ${overridden.join(", ")}` : "every cycle on its spec cadence"}`);
		for (const f of findings) log(`control: finding: ${f}`);

		async function settled(): Promise<void> {
			while (inflight.size) await Promise.allSettled([...inflight]);
		}
		return {
			url,
			findings,
			settled,
			stop: async () => {
				for (const s of stops) s();
				await new Promise<void>((resolve) => server.close(() => resolve()));
				await settled();
				await pool.end();
			},
		};
	} catch (e) {
		await pool.end();
		throw e;
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const e = process.env;
	const need = (k: string): string => {
		const v = e[k];
		if (!v) {
			console.error(`control: ${k} is unset`);
			process.exit(2);
		}
		return v;
	};
	const officeEnv = need("OFFICE_ENV");
	if (officeEnv !== "production" && officeEnv !== "development") {
		console.error(`control: OFFICE_ENV is ${officeEnv}, not production or development`);
		process.exit(2);
	}
	const env: ControlEnv = {
		OFFICE_ENV: officeEnv,
		DATABASE_URL: need("DATABASE_URL"),
		ENTITY: need("ENTITY") as LegalEntityId,
		ENTITY_TZ: need("ENTITY_TZ"),
		PORT: Number(need("PORT")),
		EXECUTOR_INTERNAL: need("EXECUTOR_INTERNAL"),
		...(e.SITES_DOMAIN ? { SITES_DOMAIN: e.SITES_DOMAIN } : {}),
		...(e.VENTURE_APPS ? { VENTURE_APPS: e.VENTURE_APPS } : {}),
		...(e.VENTURE_LOCATION ? { VENTURE_LOCATION: e.VENTURE_LOCATION } : {}),
		...(e.GITLAB_VM ? { GITLAB_VM: e.GITLAB_VM } : {}),
		...(e.GITLAB_LOCATION ? { GITLAB_LOCATION: e.GITLAB_LOCATION } : {}),
		...(e.KEY_VAULT_URL ? { KEY_VAULT_URL: e.KEY_VAULT_URL } : {}),
		...(e.CI_IMAGE ? { CI_IMAGE: e.CI_IMAGE } : {}),
		...(e.CI_IDENTITY_ID ? { CI_IDENTITY_ID: e.CI_IDENTITY_ID } : {}),
		...(e.DOMAIN_REGISTRANT ? { DOMAIN_REGISTRANT: e.DOMAIN_REGISTRANT } : {}),
		...(e.COMMIT ? { COMMIT: e.COMMIT } : {}),
		...(e.IMAGE_DIGEST ? { IMAGE_DIGEST: e.IMAGE_DIGEST } : {}),
	};
	const keys: ControlKeys = {
		owner: createPublicKey(readFileSync(need("OWNER_PUBLIC_KEY"), "utf8")),
		signing: createPrivateKey(readFileSync(need("SIGNING_KEY"), "utf8")),
		internal: readFileSync(need("INTERNAL_KEY"), "utf8").trim(),
		unsubscribe: Buffer.from(readFileSync(need("UNSUBSCRIBE_KEY"), "utf8").trim(), "utf8"),
		...(e.CONSOLE_KEY ? { console: readFileSync(e.CONSOLE_KEY, "utf8").trim() } : {}),
	};
	// The owner's transcript reads, from the transcripts account with control's managed identity, as the audit job reads.
	const transcripts = e.TRANSCRIPTS_ACCOUNT_URL
		? azureStore((url, init) => fetch(url, init), { audit: e.AUDIT_ACCOUNT_URL ?? "", transcripts: e.TRANSCRIPTS_ACCOUNT_URL }, async () => (await import("../../audit/job.ts")).storageToken(e, fetch))
		: undefined;
	// The nightly rehearsal's compressed clock, when it names its offset file; else the system clock.
	const clock: Clock = e.OFFICE_CLOCK_FILE ? loopClock(offsetClock(e.OFFICE_CLOCK_FILE)) : systemClock;
	const beat = e.HEARTBEAT_CONTAINER ? heartbeats(fetch, e.HEARTBEAT_CONTAINER, async () => (await import("../../audit/job.ts")).storageToken(e, fetch)) : undefined;
	try {
		// The executor's internal port, through its own client, which sends the key and refuses an answer it did not sign.
		const ports: ExecutorPorts = executorPorts(env.EXECUTOR_INTERNAL, async () => keys.internal, fetch);
		// The brain's cycles, when the brain share's mount, the worker's address and the bundles' place are all given.
		const brainDep =
			e.BRAIN_DIR && e.BRAIN_WORKER_URL && e.BRAIN_BUNDLES
				? { brain: brainCycles({ entity: env.ENTITY, dir: e.BRAIN_DIR, worker: brainWorker(e, e.BRAIN_WORKER_URL), bundles: bundleStore(e.BRAIN_BUNDLES, () => new Date(clock.now()), async () => (await import("../../audit/job.ts")).storageToken(e, fetch)), at: () => clock.now() }) }
				: {};
		const control = await startControl(env, { clock, keys, ports, memos: join(REPO, "research"), stack: true, ...brainDep, ...(beat ? { beat } : {}), ...(transcripts ? { transcripts } : {}) });
		const stop = () => void control.stop().then(() => process.exit(0));
		process.once("SIGTERM", stop);
		process.once("SIGINT", stop);
	} catch (err) {
		if (!(err instanceof StartRefused)) throw err;
		console.log(err.refusals.join("\n"));
		process.exit(1);
	}
}
