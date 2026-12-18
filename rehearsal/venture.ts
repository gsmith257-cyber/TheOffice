// The night's venture lifecycle (build plan PR-17; the planner's script): one idea from the research team's memo through
// its competing recommendation and pilot, and the night's operating venture through turnaround, wind-down and close,
// then the memory review and the office replay. Each step acts through the package entry the spec names, as the role
// that owns the act, on the night's database and clock, and its evidence is a query on the event log. A main's log is
// never evidence. Where a step's path stops at a record the owner has still to name, the step fails with that reason.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import pg from "pg";
import { newId, type BusinessId, type IdeaId, type LegalEntityId, type MemoryClaimId, type PolicyVersionId, type RoleId, type TaskId } from "../packages/core/ids.ts";
import type { Instant } from "../packages/core/treasury/keys.ts";
import type { Authority } from "../packages/control/authority/authority.ts";
import { brain } from "../packages/control/brain/brain.ts";
import { fakeWorker } from "../packages/control/brain/worker.ts";
import { runLaunchGate } from "../packages/control/compliance/gate.ts";
import { delivery } from "../packages/control/delivery/delivery.ts";
import { loadPlaybooks } from "../packages/control/compliance/playbook.ts";
import type { Venture as Offered } from "../packages/control/compliance/venture.ts";
import { draftCapitalMemo, fileCapitalMemo } from "../packages/control/research/capital.ts";
import { challengePitch, decideFunding, filePitch, incubate, type IncubatePolicy, type ManifestOf } from "../packages/control/research/incubate.ts";
import { costRecord, type Ctx, importMemo, moveIdea, registerExperiment } from "../packages/control/research/research.ts";
import { digestModel, operating, simulate } from "../packages/control/research/team-fixture.ts";
import { fileModelRecord, gradeExperiment, overrideBudget } from "../packages/control/research/team.ts";
import { loadTaskTypes } from "../packages/control/tasks/load.ts";
import { taskControl } from "../packages/control/tasks/tasks.ts";
import { closeSources } from "../packages/control/ventures/sources.ts";
import { ventures } from "../packages/control/ventures/ventures.ts";
import { treasury } from "../packages/control/treasury/treasury.ts";
import { officeFeed } from "../packages/console/office/read.ts";
import type { Office } from "../packages/console/office/project.ts";
import { DAY, HOUR, type Query, QUESTIONS } from "./night.ts";
import type { StepDef } from "./run.ts";

const ROOT = new URL("..", import.meta.url);
const POLICY = operating as IncubatePolicy;
const MEMO = readFileSync(new URL("packages/control/research/fixtures/data-digest.md", ROOT), "utf8");
const SOURCE = "research/rehearsal-digest.md";
const manifest = (name: string) => JSON.parse(readFileSync(new URL(`packages/connectors/${name}/manifest.json`, ROOT), "utf8"));
// The partners' manifests with the owner's recovery date set, as the owner command sets it.
const recoverable = (m: { account: object }) => ({ ...m, account: { ...m.account, owner_recoverable_verified_at: "2026-12-01T00:00:00.000Z" } });
const MANIFESTS: Record<string, unknown> = { stripe: recoverable(manifest("processor")), sendgrid: recoverable(manifest("sendgrid")) };
const manifestOf: ManifestOf = (p) => MANIFESTS[p];
// $300 of owner cash: a $200 limit basis, so the $80 tranche is material and the pitch needs its challenge (G-28).
const FUNDING_CENTS = 30_000;
const TRANCHE_CENTS = 8_000;

// The close stops here until the owner names a record for each of these (closeSources answers null for them).
export const OWNER_RECORDS = "close records wait for owner decisions (launch tests, campaigns, notice receipts, unrelated paying customers)";
export const LAUNCH_RECORD = "the launch waits for an owner decision on the launch-test record (closeSources' launchUntested answers null)";

export const LOGGED_SQL = `select chain || ':' || seq || ' ' || id as ev from event
	where entity = $1 and type = $2 and at >= $3::timestamptz and strpos(payload::text, $4) > 0 order by chain, seq`;

// The step's record on the event log: each event of `type` naming `ref`, since `since`. With none, the step fails with
// `why`, and quotes how often the mains' logs name the ref, which is no evidence.
export async function onLog(q: Query, said: (ref: string) => number, x: { entity: string; type: string; ref: string; since: string }, why: string): Promise<string[]> {
	const rows = await q(LOGGED_SQL, [x.entity, x.type, x.since, x.ref]);
	if (rows.length) return rows.map((r) => `${x.type} ${String(r.ev)}`);
	throw new Error(`no ${x.type} naming ${x.ref} since ${x.since} (the mains' logs name it ${said(x.ref)} times, which is not evidence): ${why}`);
}

export type Move = { ok: true; from: string; to: string } | { ok: false; reason: string };
// The commercial close's verdict: it passes only on the move itself. Until the owner names the four records it is
// refused record_missing, which is that owner decision; any other refusal is a defect on the close's path.
export function closeOutcome(m: Move): string[] {
	if (m.ok) return [`moved ${m.from} -> ${m.to}`];
	throw new Error(m.reason === "record_missing" ? OWNER_RECORDS : `the close was refused ${m.reason}, before the records the owner has to name`);
}

// The office's map and table show the same tasks: each task at one desk of one room, and each in the table once.
export function officeDisagrees(o: Pick<Office, "rooms" | "tasks">): string[] {
	const map = o.rooms.flatMap((r) => r.desks.flatMap((d) => d.tasks.map((t) => t.id as string)));
	const table = o.tasks.map((t) => t.id as string);
	const twice = (xs: string[]) => xs.filter((x, i) => xs.indexOf(x) !== i);
	return [
		...map.filter((t) => !table.includes(t)).map((t) => `${t} is on the map but not in the table`),
		...table.filter((t) => !map.includes(t)).map((t) => `${t} is in the table but not on the map`),
		...twice(map).map((t) => `${t} sits at two desks`),
		...twice(table).map((t) => `${t} is in the table twice`),
	];
}

// The brain's bare repository, its bundles and the worker's index, under the night's work folder beside the clock file.
export const brainPaths = (clockFile: string) => {
	const at = join(dirname(clockFile), "work", "brain");
	return { dir: join(at, "brain.git"), bundles: join(at, "bundles"), index: join(at, "index") };
};

export type VentureWorld = {
	q: Query;
	// The superuser: only for rows a process the night does not run would write, each named where it is used.
	admin: pg.Pool;
	control: pg.Pool;
	url(user: string): string;
	entity: LegalEntityId;
	roles: Readonly<Record<string, RoleId>>;
	// The night's operating venture, the customers' (run.ts).
	operating: string;
	auth: Authority;
	now(): Instant;
	said(ref: string): number;
	clockFile: string;
	job(task: string): Promise<Record<string, unknown>[]>;
	iso(t: number): string;
};

const one = async <T>(r: Promise<{ ok: true; value: T } | { ok: false; reason: string; field?: string | null }>, what: string): Promise<T> => {
	const x = await r;
	if (x.ok) return x.value;
	throw new Error(`${what} was refused: ${x.reason}${x.field ? ` (${x.field})` : ""}`);
};

export function ventureSteps(w: VentureWorld): StepDef[] {
	const v = ventures({ pool: w.control, policy: (operating as unknown as { ventures: never }).ventures, sources: closeSources(w.control), now: w.now });
	const policyVersion = async () => String((await w.q("select id from policy_version where entity = $1 order by version desc limit 1", [w.entity]))[0]!.id) as PolicyVersionId;
	const ctx = async (role: RoleId): Promise<Ctx> => ({ entity: w.entity, policyVersion: await policyVersion(), role });
	const log = (type: string, ref: string, since: number, why: string) => onLog(w.q, w.said, { entity: w.entity, type, ref, since: w.iso(since) }, why);
	// Tickets as control files them (spec 16): its delivery module over its task control, as control's main builds them.
	const loop = (operating as unknown as { loop: { ladder: never; briefing_max_tokens: number; fan_out: { tasks_per_role_per_day: number }; wip: { open_tasks_per_role: number } } }).loop;
	const tickets = () =>
		delivery({
			pool: w.control,
			policy: operating as never,
			tasks: taskControl({
				pool: w.control,
				registry: loadTaskTypes(),
				policy: loop.ladder,
				briefingCap: loop.briefing_max_tokens,
				review: async () => {
					throw new Error("the night reviews no run");
				},
				tz: "UTC",
				caps: { tasks_per_role_per_day: loop.fan_out.tasks_per_role_per_day, open_tasks_per_role: loop.wip.open_tasks_per_role },
				now: () => Date.parse(w.now()),
			}),
		});
	// The research team and the independent reviewer: hired as the staffing tables hold them, as team-fixture.ts does,
	// since no staffing decision in the night hires them.
	const hired: Partial<Record<"lead" | "reviewer" | "quant" | "sims", RoleId>> = {};
	const hire = async (): Promise<Record<"lead" | "reviewer" | "quant" | "sims", RoleId>> => {
		if (hired.lead) return hired as Record<"lead" | "reviewer" | "quant" | "sims", RoleId>;
		const role = async (title: string) => {
			const id = newId("role") as RoleId;
			await w.admin.query("insert into role values ($1, null, $2)", [id, title]);
			return id;
		};
		hired.lead = await role("research_lead");
		hired.reviewer = await role("independent_reviewer");
		const route = "research-a";
		await w.admin.query("insert into plan_account (id, tool, route_order) values ($1, 'claude-code', 900) on conflict do nothing", [route]);
		await w.admin.query("insert into staffing_allowance (entity, route, holder, department, amount_bps, set_by, set_at) values ($1, $2, 'department', 'research', 10000, $3, now())", [w.entity, route, w.roles.ceo]);
		const request = newId("staffing_request");
		await w.admin.query("insert into staffing_request (id, business, requester) values ($1, null, $2)", [request, hired.lead]);
		for (const [k, type, skill] of [["quant", "research.model_record", "quant-analyst"], ["sims", "research.simulation_report", "simulation-analyst"]] as const) {
			hired[k] = await role("worker");
			await w.admin.query(
				`insert into worker (role, entity, department, skill, task_types, tier, route, allowance_bps, state, manager, request, hired_at)
				values ($1, $2, 'research', $3, $4, 'strong', $5, 1, 'active', $6, $7, now())`,
				[hired[k], w.entity, skill, [type], route, hired.lead, request],
			);
		}
		return hired as Record<"lead" | "reviewer" | "quant" | "sims", RoleId>;
	};

	let idea: IdeaId | null = null;
	let memoEvent: string | null = null;
	let pilot: BusinessId | null = null;
	let gm: RoleId | null = null;
	let claim: MemoryClaimId | null = null;
	const need = <T>(x: T | null, what: string): T => {
		if (x === null) throw new Error(`no ${what}: an earlier step failed`);
		return x;
	};
	const steps: StepDef[] = [];
	const step = (day: number, name: string, act: () => Promise<string[]>) => steps.push({ name: `venture day ${day}: ${name}`, at: day * DAY, act });

	// Research memo: the owner funds the entity, then the Research lead imports the research team's R-01 memo, which
	// parseMemo reads and files as an idea in Screen with its forecast.
	step(0.25, "research memo: the Research lead imports the team's memo", async () => {
		const t = await hire();
		const at = w.now();
		const funds = treasury(w.control, w.entity);
		for (const e of [
			{ type: "feed.synced", id: `${w.entity}/venture-feed`, at },
			{ type: "deposit.cleared", id: `${w.entity}/venture-deposit`, amount: FUNDING_CENTS, at },
			{ type: "treasury.reviewed", id: `${w.entity}/venture-review`, at },
		]) {
			const o = await funds.post(e as never);
			if (o.kind !== "applied") throw new Error(`the owner's funding ${e.type} was ${JSON.stringify(o)}`);
		}
		idea = (await one(importMemo(w.control, await ctx(t.lead), operating, { source: SOURCE, markdown: MEMO, at }), "importMemo")).idea;
		return log("idea.filed", SOURCE, 0, "importMemo filed no idea");
	});

	// Competing recommendation: spec 10's independent challenge of the pitch (G-28), which the planner mapped to
	// recordChallenge on the capital memo. The idea goes through Model, Simulate and its registered test into Pitch first.
	step(0.5, "competing recommendation: the independent reviewer challenges the pitch", async () => {
		const t = await hire();
		const id = need(idea, "idea");
		const at = w.now();
		const s = { admin: w.admin, control: w.control } as never;
		const ceo = await ctx(w.roles.ceo!);
		const lead = await ctx(t.lead);
		const raise = async () => {
			const record = await costRecord(w.control, (await w.q("select id, stage, card_key from idea where id = $1", [id]))[0] as never);
			if (record) await one(overrideBudget(w.control, ceo, { idea: id, record, up_to_cents: 100_000_000, reason: "the rehearsal's pilot" }, at), "the CEO's budget override");
		};
		await raise();
		await one(moveIdea(w.control, lead, operating, { idea: id, to: "model" }), "the move to Model");
		const facts = (await w.q("select facts from idea where id = $1", [id]))[0]!.facts as { model: { good_cac_cents: number; bad_cac_cents: number } };
		const model = await one(fileModelRecord(w.control, await ctx(t.quant), digestModel(id, (m) => Object.assign(m.test, { good_cac_cents: facts.model.good_cac_cents, bad_cac_cents: facts.model.bad_cac_cents })), at), "the model record");
		await raise();
		await one(moveIdea(w.control, lead, operating, { idea: id, to: "simulate" }), "the move to Simulate");
		// The runner main runs no simulation: team-fixture's simulate records each run's result as the runner would.
		if (!(await simulate(s, { sims: await ctx(t.sims) } as never, id, model as never, at))) throw new Error("the simulation report did not pass");
		const experiment = newId("experiment");
		await one(registerExperiment(w.control, lead, operating, { experiment, idea: id }, at), "the registration");
		await one(gradeExperiment(w.control, await ctx(t.reviewer), { experiment: experiment as never, paid_orders: 6, spend_cents: 28_000, notes: "six paid orders" }, at), "the grade");
		await one(moveIdea(w.control, lead, operating, { idea: id, to: "pitch" }), "the move to Pitch");
		await one(filePitch(w.control, lead, { idea: id, name: "Rehearsal digest", stack_budget_cents: 1_000, offer_kind: "digital", partners: ["stripe", "sendgrid"], owner_minutes: 0 }, at), "the pitch");
		const options = [{ subject: id, commitment_cents: TRANCHE_CENTS, cases: { low: { cash_cents: -TRANCHE_CENTS, probability_bps: 3000 }, base: { cash_cents: TRANCHE_CENTS, probability_bps: 5000 }, high: { cash_cents: 3 * TRANCHE_CENTS, probability_bps: 2000 } }, max_cash_at_risk_cents: TRANCHE_CENTS, next_evidence_days: 30 }];
		const draft = await one(draftCapitalMemo(w.control, w.entity, operating, options, at), "the capital memo's draft");
		memoEvent = (await one(fileCapitalMemo(w.control, ceo, operating, { options, ranking: draft.ranking.map((o) => o.subject), review: draft.review?.event ?? null }, at), "the capital memo")).event;
		await one(challengePitch(w.control, await ctx(t.reviewer), { idea: id, evidence_at: w.iso(0.4 * DAY), conclusion_at: at, challenger_route: "codex-a", proposer_route: "claude-a", routes_available: 2, changed_outcome: false }, at), "the challenge");
		return [...(await log("pitch.filed", id, 0, "the Research lead filed no pitch")), ...(await log("pitch.challenged", id, 0, "challengePitch recorded nothing"))];
	});

	// Pilot: the CEO's funding decision names the challenge, and incubate opens the venture on the lifecycle's funded row.
	step(0.75, "pilot: the CEO funds the challenged pitch and the venture enters Incubate", async () => {
		const t = await hire();
		const id = need(idea, "idea");
		const at = w.now();
		const ceo = await ctx(w.roles.ceo!);
		await one(decideFunding(w.control, ceo, POLICY, { idea: id, outcome: "fund", memo: need(memoEvent, "capital memo"), reason: "the best use of the pilot envelope", challenger: t.reviewer }, at), "the funding decision");
		pilot = (await one(incubate(w.control, ceo, POLICY, { idea: id }, manifestOf, at), "incubate")).business;
		// Its GM, as a staffing hire would add it.
		gm = newId("role") as RoleId;
		await w.admin.query("insert into role values ($1, $2, 'gm')", [gm, pilot]);
		return [...(await log("funding.decided", id, 0, "decideFunding recorded nothing")), ...(await log("venture.transitioned", pilot, 0, "incubate opened no venture"))];
	});

	// Pilot: the launch gate, which runs only in the rehearsal environment (spec 11), on the standard digital offer.
	step(1, "pilot: the launch gate runs in the rehearsal environment", async () => {
		const b = need(pilot, "pilot venture");
		const base = loadPlaybooks().bases.digital as Offered;
		const offer = { ...base, offer: { ...base.offer, business: b } } as Offered;
		const run = await runLaunchGate(w.control, { ...(await ctx(w.roles.compliance!)), tz: "UTC" } as never, { environment: "development" } as never, offer, `night-${w.iso(0)}`, w.now());
		if (!run.passed) throw new Error(`the gate blocked the offer: ${run.failures.map((f) => `${f.check} ${f.reason}`).join("; ")}`);
		return log("case.decided", run.case, 0, "the gate decided no case");
	});

	// Pilot: the venture's preview and release on the fake Container Apps, and control's hourly synthetic checks of its
	// site. Each record a process writes on the way, on the event log.
	step(1.5, "pilot: provisioning, preview and release, and the hourly synthetic checks", async () => {
		const b = need(pilot, "pilot venture");
		const found: string[] = [];
		const missing: string[] = [];
		for (const [type, why] of [
			["change.planned", "no provisioning plan was made for the venture: provisioning() runs in control only for the subscription review, and no role's tool files a launch plan"],
			["release.deployed", "no release of the venture was deployed: no task asks for a deploy.release, and the executor's deployer runs only with VENTURE_APPS set"],
		] as const) {
			const rows = await w.q(LOGGED_SQL, [w.entity, type, w.iso(0), b]);
			if (rows.length) found.push(...rows.map((r) => `${type} ${String(r.ev)}`));
			else missing.push(`no ${type}: ${why}`);
		}
		const site = await w.q("select count(*)::int as n from event where entity = $1 and type = 'cycle.completed' and payload ->> 'cycle' = 'synthetic.hourly'", [w.entity]);
		if (!site[0]!.n) missing.push("no synthetic.hourly run: control has no SITES_DOMAIN in the night, and no venture has a deployed site to check");
		if (missing.length) throw new Error(missing.join("; "));
		return found;
	});

	// Pilot: the GM's launch, verified by the venture's director. Its launch-test record is one the owner has to name.
	step(2, "pilot: the GM launches the venture", async () => {
		const b = need(pilot, "pilot venture");
		const r = await v.move({ entity: w.entity, business: b as never, event: "launched", by: need(gm, "GM"), verifiedBy: w.roles.ceo!, at: w.now() });
		if (r.ok) return log("venture.transitioned", b, 0, "the launch recorded no transition");
		throw new Error(r.reason === "record_missing" ? LAUNCH_RECORD : `the launch was refused ${r.reason}`);
	});

	// The research team through the runner: control opens the Research lead's weekly review, the runner runs it on the
	// fake CLI with rehearsal/agents' script, and the ranking lands as the cycle's output.
	step(4, "research memo: the research team's weekly ranking lands through the runner", async () => {
		await hire();
		return log("cycle.completed", '"cycle": "research.weekly_review"', 0, "the Research lead's weekly review produced no ranking: control opens its task, and the runner's session reports the ranking through control's /tool");
	});

	// Memory review: the CEO proposes a portfolio lesson, the independent reviewer verifies it, it expires at its review
	// date, and a current search counts its retrieval for the weekly sample. control's brain cycles run on the worker.
	step(2.5, "memory review: a claim is proposed and verified", async () => {
		const t = await hire();
		const paths = brainPaths(w.clockFile);
		const b = brain({ pool: w.control, entity: w.entity, dir: paths.dir, worker: fakeWorker(paths.dir) });
		const at = w.now();
		await b.open(at);
		// Due before the second Sunday's brain.reverify (day 9.15), whose G-45 expire moves it to expired: the restore drill
		// on day 12 stops the mains, and they stay stopped while its reconciliation finds an unexplained effect.
		const reviewBy = w.iso(4 * DAY).slice(0, 10);
		const p = await b.propose({ role: w.roles.ceo!, draft: { path: "portfolio/rehearsal-refunds-early.md", scope: "portfolio", title: "Refunds arrive early", description: "Refunds arrive early.", kind: "other", data_class: "business_internal", source: `evt_${"0".repeat(26)}`, observed_at: at.slice(0, 10), confidence: "medium", review_by: reviewBy, body: "Most refund requests arrive within two days of the first charge." }, at });
		if (!p.ok) throw new Error(`the claim was refused: ${p.reason}`);
		claim = p.value.claim as MemoryClaimId;
		const verified = await b.transition({ role: t.reviewer, claim, act: "verify", at });
		if (!verified.ok) throw new Error(`the verify was refused: ${verified.reason}`);
		await b.search({ role: w.roles.ceo!, scopes: ["portfolio"], query: "refund requests first two days", limit: 5, mode: "current", at });
		return [...(await log("claim.proposed", claim, 0, "no claim was proposed")), ...(await log("claim.transitioned", claim, 0, "no claim was verified")), ...(await log("claim.transitioned", '"act": "verify"', 0, "no transition was a verify"))];
	});
	step(9.5, "memory review: the claim expires, and the weekly re-verification and nightly bundle run", async () => {
		const c = need(claim, "claim");
		const out = await log("claim.transitioned", '"act": "expire"', 0, "G-45's expire, which brain.reverify runs first, expired nothing");
		for (const cycle of ["brain.reverify", "brain.bundle"]) out.push(...(await log("cycle.completed", `"cycle": "${cycle}"`, 0, `control ran no ${cycle}: it needs BRAIN_DIR, BRAIN_WORKER_URL and BRAIN_BUNDLES, and the brain worker`)));
		return out;
	});

	// The operational miss the turnaround starts from. A 21-day night closes no 30-day window, so G-42's contribution and
	// refund-rate triggers cannot fire, and spec 10 counts "an S1 ticket filed in the window" as a material operational
	// miss: the GM files cus-b's day-5 mail, a paid order with no download link, as an S1 that breaks checkout. It comes
	// after the night's last sale, since the S1 holds the venture's checkout until its fix ships.
	step(10.5, "operational miss: the GM files cus-b's undelivered order as an S1", async () => {
		const b = w.operating;
		const gm = (await w.q("select min(id) as id from role where business = $1 and name = 'gm'", [b]))[0]?.id as RoleId;
		const asked = (await w.q("select graph_id from mail_message where business = $1 order by received_at limit 1", [b]))[0]?.graph_id;
		const filed = await tickets().file({
			entity: w.entity,
			business: b,
			by: gm,
			kind: "bug",
			severity: "S1",
			breaks: ["checkout"],
			summary: "A paid order sent no download link",
			source: "support_case",
			found_by: "cus-b's mail of day 5",
			evidence: { mail: asked ?? null, customer: "cus-b" },
			key_result: null,
			at: w.now(),
		});
		if (!filed.ok) throw new Error(`the S1 was refused: ${JSON.stringify(filed)}`);
		return log("ticket.transitioned", filed.ticket, 0, "the S1 recorded no ticket.transitioned");
	});

	// Turnaround: control's daily evaluation moves the operating venture to watch (G-42), then its director authorizes a
	// dated recovery experiment, which moves it to turnaround.
	step(12, "turnaround: control's evaluation moves the venture to watch, and its director authorizes recovery", async () => {
		const b = w.operating;
		const watched = await w.q(LOGGED_SQL, [w.entity, "venture.transitioned", w.iso(0), '"to": "watch"']);
		if (!watched.some(() => true)) {
			const verdicts = await w.q("select verdict, reason, count(*)::int as n from venture_evaluation where business = $1 group by 1, 2 order by 1, 2", [b]);
			throw new Error(`control's evaluation never moved ${b} to watch; its verdicts: ${verdicts.map((r) => `${String(r.verdict)} ${String(r.reason)} x${String(r.n)}`).join(", ") || "none"}`);
		}
		const at = w.now();
		const r = await v.authorizeRecovery({ entity: w.entity, business: b as never, by: w.roles.ceo!, hypothesis: "a clearer download page cuts the refund requests", deadline: w.iso(15 * DAY) as Instant, spend_ceiling_cents: 2_000, exit_contribution_cents: 0, exit_refund_rate_bps: 1_000, at } as never);
		if (!(r as { ok: boolean }).ok) throw new Error(`the recovery was refused: ${JSON.stringify(r)}`);
		return [...watched.map((x) => `venture.transitioned ${String(x.ev)}`), ...(await log("venture.transitioned", '"to": "turnaround"', 0, "the recovery recorded no move"))];
	});

	// Wind-down: the CEO requests venture.wind_down from its capital review task, the independent reviewer challenges
	// it, the CEO approves, and the CEO's move to winding_down cites the approved request.
	step(13, "wind-down: the CEO's venture.wind_down, after its challenge", async () => {
		const t = await hire();
		const b = w.operating;
		const at = w.now();
		// authority takes a request only from a task in the request's business (authority.ts, wrong_business).
		const task = (await w.q("select id from task where owner_role = $1 and business = $2 order by deadline desc limit 1", [w.roles.ceo, b]))[0]?.id as TaskId | undefined;
		if (!task) throw new Error(`the CEO holds no task in ${b} to request the wind-down from: owner question: ${QUESTIONS["wind-down-task"]}`);
		const sub = await w.auth.submit({ requester: w.roles.ceo!, task, draft: { kind: "venture.wind_down", entity: w.entity, business: b, reason: "the recovery did not move the refund rate", expires_at: w.iso(16 * DAY) }, at });
		if (!sub.ok) throw new Error(`the wind-down request was refused: ${JSON.stringify(sub)}`);
		const request = sub.value.request;
		const ch = await w.auth.recordChallenge({ request, challenge: { challenger: t.reviewer, evidence_at: w.iso(12.9 * DAY) as Instant, conclusion_at: at, challenger_route: "codex-a", proposer_route: "claude-a", routes_available: 2, changed_outcome: false } });
		if (!ch.ok) throw new Error(`the challenge was refused: ${JSON.stringify(ch)}`);
		const d = await w.auth.decide({ request, approver: w.roles.ceo!, outcome: { outcome: "approved", expires_at: w.iso(20 * DAY) as Instant }, challenger: t.reviewer, at });
		if (!d.ok) throw new Error(`the CEO's approval was refused: ${JSON.stringify(d)}`);
		const state = String((await w.q("select state from business where id = $1", [b]))[0]!.state);
		const event = state === "turnaround" ? "turnaround_failed" : state === "watch" ? "no_testable_cause" : "thesis_falsified";
		const m = await v.move({ entity: w.entity, business: b as never, event: event as never, by: w.roles.ceo!, request, at: w.now() });
		if (!m.ok) throw new Error(`the move to winding_down was refused: ${m.reason}`);
		return [...(await log("challenge.recorded", request, 0, "no challenge was recorded")), ...(await log("venture.transitioned", '"to": "winding_down"', 0, "no move to winding_down"))];
	});

	// Close: the GM's commercial close, verified by the director, then the Controller's monthly close and its archive.
	step(14, "close: the venture closes commercially", async () => {
		const b = w.operating;
		const state = String((await w.q("select state from business where id = $1", [b]))[0]?.state);
		if (state !== "winding_down") throw new Error(`the venture is ${state}, not winding_down: the commercial close follows the day-13 wind-down, and its failure is that step's`);
		const gmOf = (await w.q("select min(id) as id from role where business = $1 and name = 'gm'", [b]))[0]?.id as RoleId;
		return closeOutcome((await v.move({ entity: w.entity, business: b as never, event: "commercially_closed", by: gmOf, verifiedBy: w.roles.ceo!, at: w.now() })) as Move);
	});
	step(17, "close: the Controller's monthly close, and its archive", async () => {
		// close.monthly runs on the month's first business day (2027-01-04 in a night that starts mid-December), and its
		// package is the Controller's agent session's report, whose script the agent-cycle stage writes.
		const started = (await w.q("select count(*)::int as n from event where entity = $1 and type = 'cycle.started' and payload ->> 'cycle' = 'close.monthly'", [w.entity]))[0]?.n as number;
		const out = await log(
			"cycle.completed",
			'"cycle": "close.monthly"',
			0,
			started
				? `close.monthly started ${started} time(s), and its close.package waits on the Controller's agent session, whose script the agent-cycle stage writes`
				: "control started no close.monthly: it runs on the month's first business day, and control runs then only when the mains are up after the restore drill",
		);
		const archived = (await w.job("close")).filter((l) => l.type === "audit.close_archived");
		if (!archived.length) throw new Error(`closeArchive archived nothing: no period of the entity is closed, though the Controller's close package landed (${out.join(", ")}): owner question: ${QUESTIONS["month-close"]}`);
		return [...out, ...archived.map((a) => `${String(a.blob)} ${String(a.sha256)}`)];
	});

	// Office replay: the console's projection over every event of the night, as office_console reads it.
	step(20.5, "office replay: the map and the table agree, and the lag is measured", async () => {
		const pool = new pg.Pool({ connectionString: w.url("office_console"), max: 2 });
		try {
			const feed = officeFeed(pool, w.entity);
			const head = await w.q("select chain, max(seq)::int as seq, max(at) as at from event where entity = $1 group by chain", [w.entity]);
			const started = Date.now();
			await feed.refresh();
			const lag = Date.now() - started;
			const { office } = feed.office(null, w.now());
			const bad = officeDisagrees(office);
			if (bad.length) throw new Error(`the map and the table disagree: ${bad.join("; ")}`);
			return [`replayed to g${office.cursor.general}.a${office.cursor.accounting} in ${lag} ms of wall time`, ...head.map((h) => `${String(h.chain)} head ${String(h.seq)}`), `${office.tasks.length} tasks on the map and in the table`];
		} finally {
			await pool.end();
		}
	});
	return steps;
}
