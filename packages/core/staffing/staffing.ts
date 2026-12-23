// Staffing (docs/spec/06-agents-and-models.md#hiring-workers): the layered allowances per route, who decides a hire,
// the caps, the worker lifecycle and the Controller's input. Pure: packages/control/staffing loads the rows, runs
// these rules under the chain heads, and writes the outcome with its event.
//
// Every allowance is basis points of one route's weekly limit, as the runner's plan_usage is. A route is a plan_account.
import type { RoleTitle } from "../authority/kinds.ts";
import type { Lifecycle } from "../lifecycle/lifecycle.ts";
import type { Parsed } from "../parse.ts";
import { TIERS, type Tier } from "../tasks/registry.ts";

export const DEPARTMENTS = ["research", "finance", "compliance", "platform"] as const;
export type Department = (typeof DEPARTMENTS)[number];
// Each department's lead, who hires its workers.
export const LEADS: Readonly<Record<Department, RoleTitle>> = { research: "research_lead", finance: "controller", compliance: "compliance", platform: "platform_lead" };

// The title a hire's identity takes. QA has its own, so that a release check and a ticket's verification can ask for it,
// and no developer's role passes as QA's (docs/spec/16-objectives-and-delivery.md#qa-and-tickets).
export const hiredTitle = (skill: string): RoleTitle => (skill === "qa" ? "qa" : "worker");

// Who holds an allowance a worker draws on.
export type Holder = { kind: "venture"; business: string } | { kind: "department"; department: Department };
export const holderKey = (h: Holder): string => (h.kind === "venture" ? `venture:${h.business}` : `department:${h.department}`);

// The `staffing` section of the operating policy, and the route's Workers share from its split.
export type StaffingPolicy = {
	max_active_workers_per_venture: number;
	max_active_workers_per_department: number;
	max_gm_hire_tier: Tier;
	idle_days_before_retirement: number;
	flag_after_tasks: number;
	flag_below_average_points: number;
};
export type Policy = { staffing: StaffingPolicy; workers_share_bps: number };

const nat = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

// The operating policy's staffing section and split. The route's Workers share is the `workers` use's share of what
// is left after the builder reserve (docs/spec/06-agents-and-models.md#inference-budget): 1,750 bps at launch.
export function parsePolicy(operating: unknown): Parsed<Policy> {
	const o = operating as { staffing?: Record<string, unknown>; inference_split_bps?: { workers?: unknown }; plan_usage?: { builder_reserve_bps?: unknown } } | null;
	const s = o?.staffing ?? {};
	const errors: string[] = [];
	for (const k of ["max_active_workers_per_venture", "max_active_workers_per_department", "idle_days_before_retirement", "flag_after_tasks", "flag_below_average_points"]) if (!nat(s[k])) errors.push(`staffing.${k} must be a nonnegative integer`);
	if (!(TIERS as readonly unknown[]).includes(s.max_gm_hire_tier)) errors.push(`staffing.max_gm_hire_tier must be one of ${TIERS.join(", ")}`);
	const workers = o?.inference_split_bps?.workers;
	const reserve = o?.plan_usage?.builder_reserve_bps;
	if (!nat(workers) || workers > 10_000) errors.push("inference_split_bps.workers must be basis points");
	if (!nat(reserve) || reserve > 10_000) errors.push("plan_usage.builder_reserve_bps must be basis points");
	if (errors.length) return { ok: false, errors };
	return { ok: true, value: { staffing: s as StaffingPolicy, workers_share_bps: Math.floor(((10_000 - (reserve as number)) * (workers as number)) / 10_000) } };
}

export const tierAbove = (tier: Tier, cap: Tier): boolean => TIERS.indexOf(tier) > TIERS.indexOf(cap);
// A hire's tier is at least the highest tier its task types name, so a hire cannot understate it to pass the tier cap.
export const tierOf = (taskTypeTiers: readonly Tier[]): Tier | null => taskTypeTiers.reduce<Tier | null>((a, t) => (a === null || tierAbove(t, a) ? t : a), null);

// One route's layers, as control reads them. `workers` holds the non-retired workers on the route. `supervisors` holds
// each supervised venture's director, from its allowances on every route of the entity.
export type Layers = {
	route: string;
	share_bps: number;
	directors: readonly { director: string; amount_bps: number }[];
	ventures: readonly { business: string; pool: string | null; amount_bps: number }[];
	departments: readonly { department: Department; amount_bps: number }[];
	workers: readonly { role: string; holder: Holder; allowance_bps: number }[];
	supervisors: readonly { business: string; director: string }[];
};
export type Layer = Holder | { kind: "director"; director: string } | { kind: "ceo" };

const sum = (xs: readonly { amount_bps?: number; allowance_bps?: number }[]) => xs.reduce((a, x) => a + (x.amount_bps ?? x.allowance_bps ?? 0), 0);
export const amountOf = (l: Layers, h: Layer): number =>
	h.kind === "ceo"
		? l.share_bps
		: h.kind === "director"
			? (l.directors.find((d) => d.director === h.director)?.amount_bps ?? 0)
			: h.kind === "venture"
				? (l.ventures.find((v) => v.business === h.business)?.amount_bps ?? 0)
				: (l.departments.find((d) => d.department === h.department)?.amount_bps ?? 0);
// The pool a venture is in on the route: where it holds an allowance, that allowance's; where it holds none yet, its
// supervisor's, since a venture has one supervisor on every route; else the CEO pool (null).
export function poolOf(l: Layers, business: string): string | null {
	const held = l.ventures.find((v) => v.business === business);
	return held ? held.pool : (l.supervisors.find((s) => s.business === business)?.director ?? null);
}

// What a layer has not assigned to the layer below it. An assigned allowance never exceeds the unassigned part of the
// layer above it (docs/spec/06-agents-and-models.md#staffing-allowances).
export function assignedOf(l: Layers, h: Layer): number {
	if (h.kind === "ceo") return sum(l.directors) + sum(l.ventures.filter((v) => v.pool === null)) + sum(l.departments);
	if (h.kind === "director") return sum(l.ventures.filter((v) => v.pool === h.director));
	return sum(l.workers.filter((w) => holderKey(w.holder) === holderKey(h)));
}
export const unassigned = (l: Layers, h: Layer): number => amountOf(l, h) - assignedOf(l, h);

// A holder's hiring manager: a venture's GM, a department's lead. control checks the GM's business too.
export const managerTitle = (h: Holder): RoleTitle => (h.kind === "venture" ? "gm" : LEADS[h.department]);

export type HireRefusal = "over_allowance" | "worker_cap" | "tier_cap";

// A hire or a resize the hiring manager decides alone: inside the holder's unassigned allowance, the worker cap and the
// tier cap. `replaces_bps` is a resized worker's allowance, which the new one replaces; a resize adds no worker. A
// manager lowers any worker's allowance, whatever its tier; a worker past the tier cap rises only by retiring it and
// requesting a new hire.
export function hireRefusal(x: { holder: Holder; tier: Tier; allowance_bps: number; replaces_bps?: number; workers: number; layers: Layers; policy: StaffingPolicy }): HireRefusal | null {
	const lowers = x.replaces_bps !== undefined && x.allowance_bps <= x.replaces_bps;
	if (!lowers && tierAbove(x.tier, x.policy.max_gm_hire_tier)) return "tier_cap";
	if (x.replaces_bps === undefined && x.workers + 1 > capOf(x.holder, x.policy)) return "worker_cap";
	if (x.allowance_bps - (x.replaces_bps ?? 0) > unassigned(x.layers, x.holder)) return "over_allowance";
	return null;
}
export const capOf = (h: Holder, p: StaffingPolicy): number => (h.kind === "venture" ? p.max_active_workers_per_venture : p.max_active_workers_per_department);

// Who decides a request beyond the manager's own authority (docs/spec/06-agents-and-models.md#who-decides-a-hire).
export type Decider = "director" | "ceo" | "owner";
export type RouteRefusal = "within_authority" | "worker_cap" | "nothing_asked";

// How much a holder's allowance must rise for a request: a hire's allowance less the holder's unassigned room, or the
// whole amount an allowance request asks. Computed when the request is filed, to route it, and again when it is
// approved, since the holder's own hires and retirements move its room in between.
export const needOf = (x: { act: "hire" | "allowance"; holder: Holder; allowance_bps: number; layers: Layers }): number =>
	x.act === "hire" ? Math.max(0, x.allowance_bps - unassigned(x.layers, x.holder)) : x.allowance_bps;

// `need_bps`: how much the holder's allowance must rise. The owner decides when the holder's allowance would exceed the
// route's whole Workers share, which no allocation inside the route can cover: a policy change. A department, a tier
// above the cap, and a venture its director's pool cannot cover go to the CEO.
export function routeRequest(x: { holder: Holder; tier: Tier | null; need_bps: number; hire: boolean; workers: number; layers: Layers; policy: StaffingPolicy }): { ok: true; decider: Decider } | { ok: false; reason: RouteRefusal } {
	const tierOk = x.tier === null || !tierAbove(x.tier, x.policy.max_gm_hire_tier);
	if (x.hire && x.workers + 1 > capOf(x.holder, x.policy)) return { ok: false, reason: "worker_cap" };
	if (x.need_bps <= 0 && !x.hire) return { ok: false, reason: "nothing_asked" };
	if (x.need_bps <= 0 && tierOk) return { ok: false, reason: "within_authority" };
	if (amountOf(x.layers, x.holder) + x.need_bps > x.layers.share_bps) return { ok: true, decider: "owner" };
	if (x.holder.kind === "department" || !tierOk) return { ok: true, decider: "ceo" };
	const pool = poolOf(x.layers, x.holder.business);
	return { ok: true, decider: pool !== null && x.need_bps <= unassigned(x.layers, { kind: "director", director: pool }) ? "director" : "ceo" };
}

// The allowance moves an approval makes: the holder rises by what the request needs now, from its director's pool, and
// the CEO tops the director's pool up from the CEO pool when it decides. A need grown past the one approved, because
// the holder spent its room since filing, is refused `over_allowance`; an approval the pool no longer holds is refused
// `pool_short`; a venture the CEO moved to another pool since filing is refused `pool_moved`; and the owner's approval
// of a policy change moves nothing here.
export type Raise = { need_bps: number; holder_to: number; director: { director: string; to: number } | null };
// Why an approval cannot take effect, so the decision is not recorded. `not_read_committed`: the decider's transaction
// runs under another isolation level, where the staffing triggers refuse its writes.
export type ApplyRefusal = "pool_short" | "over_allowance" | "worker_cap" | "pool_moved" | "not_read_committed";
export function raiseFor(x: { decider: Decider; terms: Pick<StaffingTerms, "act" | "holder" | "allowance_bps" | "need_bps" | "director">; layers: Layers }): { ok: true; value: Raise } | { ok: false; reason: "pool_short" | "over_allowance" | "pool_moved" | "policy_change" } {
	if (x.decider === "owner") return { ok: false, reason: "policy_change" };
	const { holder } = x.terms;
	if (holder.kind === "venture" && poolOf(x.layers, holder.business) !== x.terms.director) return { ok: false, reason: "pool_moved" };
	const need = needOf({ ...x.terms, layers: x.layers });
	if (need > x.terms.need_bps) return { ok: false, reason: "over_allowance" };
	const holder_to = amountOf(x.layers, holder) + need;
	const pool = holder.kind === "venture" ? poolOf(x.layers, holder.business) : null;
	if (pool === null) return x.decider === "ceo" && need <= unassigned(x.layers, { kind: "ceo" }) ? { ok: true, value: { need_bps: need, holder_to, director: null } } : { ok: false, reason: "pool_short" };
	const short = Math.max(0, need - unassigned(x.layers, { kind: "director", director: pool }));
	if (short > 0 && (x.decider === "director" || short > unassigned(x.layers, { kind: "ceo" }))) return { ok: false, reason: "pool_short" };
	return { ok: true, value: { need_bps: need, holder_to, director: short > 0 ? { director: pool, to: amountOf(x.layers, { kind: "director", director: pool }) + short } : null } };
}

// The CEO's and a director's allocations: a director pool, a venture's or a department's staffing allowance.
export type Target = { kind: "director"; director: string } | { kind: "venture"; business: string; pool: string | null } | { kind: "department"; department: Department };
// Only the CEO puts a venture in a director's pool, the pool of the ventures that director supervises, moves it to
// another, or takes it back to the CEO pool: a director allocates only to ventures already in its own. A venture has one
// supervisor, so a move is one act over the venture: on the route named and on every other route it holds an allowance
// (`elsewhere`, those routes' layers), it joins the new pool with its whole allowance there, which must fit each.
export type AssignRefusal = "not_allocator" | "over_pool" | "below_assigned";
// Whether assigning the target moves its venture into another pool on this route.
export const moves = (l: Layers, t: Target): boolean => t.kind === "venture" && poolOf(l, t.business) !== t.pool;
export function assignRefusal(x: { by: RoleTitle; role: string; target: Target; amount_bps: number; layers: Layers; elsewhere: readonly Layers[] }): AssignRefusal | null {
	const t = x.target;
	const joins = (l: Layers) => moves(l, t);
	if ((joins(x.layers) || x.elsewhere.some(joins)) && x.by !== "ceo") return "not_allocator";
	const above: Layer = t.kind === "venture" && t.pool !== null ? { kind: "director", director: t.pool } : { kind: "ceo" };
	const allowed = x.by === "ceo" || (above.kind === "director" && x.by === "director" && x.role === above.director);
	if (!allowed) return "not_allocator";
	if (x.amount_bps - (joins(x.layers) ? 0 : amountOf(x.layers, t)) > unassigned(x.layers, above)) return "over_pool";
	if (x.elsewhere.some((l) => joins(l) && amountOf(l, t) > unassigned(l, above))) return "over_pool";
	if (x.amount_bps < assignedOf(x.layers, t)) return "below_assigned";
	return null;
}

// The worker lifecycle (docs/spec/03-domain-model.md#worker-lifecycle). Each guard is a trigger of 03's table, word for
// word, which core's test checks. control makes every move through nextWorkerState.
export type WorkerState = "active" | "paused" | "retired";
export type WorkerEvent = "hired" | "allowance_spent" | "hold_placed" | "allowance_raised" | "cycle_reset" | "hold_released" | "retired_by_manager" | "idle";
export const workerLifecycle: Lifecycle<WorkerState, WorkerEvent> = {
	name: "worker",
	states: { active: { terminal: false }, paused: { terminal: false }, retired: { terminal: true } },
	events: ["hired", "allowance_spent", "hold_placed", "allowance_raised", "cycle_reset", "hold_released", "retired_by_manager", "idle"],
	rows: [
		{ from: "none", event: "hired", to: "active", actor: "the decider in who decides a hire", guard: "a staffing request is approved" },
		{ from: "active", event: "allowance_spent", to: "paused", actor: "control", guard: "its allowance is spent" },
		{ from: "active", event: "hold_placed", to: "paused", actor: "control", guard: "a hold covers it" },
		{ from: "paused", event: "allowance_raised", to: "active", actor: "control", guard: "the allowance is raised" },
		{ from: "paused", event: "cycle_reset", to: "active", actor: "control", guard: "the cycle resets" },
		{ from: "paused", event: "hold_released", to: "active", actor: "control", guard: "the hold is released" },
		{ from: "active", event: "retired_by_manager", to: "retired", actor: "the GM or department lead who hired it", guard: "its hiring manager retires it" },
		{ from: "paused", event: "retired_by_manager", to: "retired", actor: "the GM or department lead who hired it", guard: "its hiring manager retires it" },
		{ from: "active", event: "idle", to: "retired", actor: "control", guard: "14 days pass with no task" },
		{ from: "paused", event: "idle", to: "retired", actor: "control", guard: "14 days pass with no task" },
	],
};
export const nextWorkerState = (from: WorkerState | "none", e: WorkerEvent): WorkerState | null => workerLifecycle.rows.find((r) => r.from === from && r.event === e)?.to ?? null;

export const DAY_MS = 86_400_000;
// A worker with no open task whose last task, or its hire, is `days` whole days of elapsed time before `now`. Times are
// instants on control's clock, so no time zone enters: 14 days is 14 * 24 hours.
export const isIdle = (w: { open_tasks: number; last_task: number }, now: number, days: number): boolean => w.open_tasks === 0 && now - w.last_task >= days * DAY_MS;

// G-38: the numbers a CEO decides on, which control computes from the usage ledger and the staffing tables when the
// request is filed. The Controller's input copies them and adds only a recommendation.
export type StaffingFacts = {
	request: string;
	as_of: string;
	// Each route's usage this week, and its forecast to the weekly reset at this week's rate.
	routes: readonly { route: string; used_bps: number; forecast_bps: number; week_resets_at: string | null; workers_share_bps: number }[];
	// Each director pool's, venture's and department's allowance, what it assigned below it, and what its workers used
	// this week.
	allowances: readonly { route: string; holder: string; amount_bps: number; assigned_bps: number; used_bps: number }[];
	// The requesting venture's or department's current workers: accepted results and the usage they took.
	workers: readonly { worker: string; accepted: number; usage_bps: number }[];
	// The most the asked allowance can cost in a month on a route an API key pays for: its share of the treasury policy's
	// paid_inference_overage_cents_per_month. Zero on a plan route.
	cash_cost_cents: number;
};

// The forecast to the reset: this week's usage at this week's rate. With no report of the week, the usage itself.
export function forecastBps(used: number, resetsAt: number | null, now: number): number {
	if (resetsAt === null) return used;
	const elapsed = now - (resetsAt - 7 * DAY_MS);
	return elapsed <= 0 ? used : Math.ceil((used * 7 * DAY_MS) / elapsed);
}

export type ControllerInput = { facts: StaffingFacts; recommendation: "approve" | "reject"; reason: string };

// The Controller's input at the boundary. Its facts are compared with the snapshot by canonical JSON, by the caller.
export function parseInput(raw: unknown): Parsed<ControllerInput> {
	const r = raw as Record<string, unknown> | null;
	const errors: string[] = [];
	if (typeof r !== "object" || r === null || Array.isArray(r)) return { ok: false, errors: ["input must be an object"] };
	for (const k of Object.keys(r)) if (!["facts", "recommendation", "reason"].includes(k)) errors.push(`input.${k} is not a field`);
	if (typeof r.facts !== "object" || r.facts === null) errors.push("input.facts must be the StaffingFacts snapshot");
	if (r.recommendation !== "approve" && r.recommendation !== "reject") errors.push("input.recommendation must be approve or reject");
	if (typeof r.reason !== "string" || r.reason.length < 1 || r.reason.length > 2000) errors.push("input.reason must be 1 to 2000 characters");
	return errors.length ? { ok: false, errors } : { ok: true, value: r as ControllerInput };
}

// What a staffing.request action names: the stf_ record control filed, which the request's digest covers.
export type StaffingTerms = {
	request: string;
	act: "hire" | "allowance";
	holder: Holder;
	requester: string;
	skill: string | null;
	task_types: readonly string[];
	tier: Tier | null;
	allowance_bps: number;
	route: string;
	need_bps: number;
	decider: Decider;
	// The director whose pool holds the venture when the request is filed: the only director who may decide it. Null for
	// a department and a venture in the CEO pool.
	director: string | null;
	justification: { accepted_per_month: number; queued_tasks: number };
	facts_sha256: string;
};
