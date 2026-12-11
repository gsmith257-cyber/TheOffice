// The Staffing page (build plan PR-12c): the allowances on each route, from the Workers share down to each venture and
// department, the workers and their state, and the staffing requests that wait on a decision with where each is routed
// (docs/spec/06-agents-and-models.md#hiring-workers). It reads as office_console and offers no command: control's
// staffing hires, and a routed request is decided in the approver's own place.
import type pg from "pg";
import type { Policy } from "../core/staffing/staffing.ts";
import type { Instant } from "../core/treasury/keys.ts";
import { type Html, h, role, when } from "./page.ts";

export type AllowanceRow = { route: string; holder: "director" | "venture" | "department"; name: string; pool: string | null; amountBps: number; assignedBps: number; workers: number };
export type WorkerRow = { role: string; holderName: string; skill: string; tier: string; route: string; allowanceBps: number; state: "active" | "paused" | "retired"; hiredAt: Instant; retiredAt: Instant | null; retiredReason: "manager" | "idle" | null };
export type RequestRow = { id: string; holderName: string; act: "hire" | "allowance"; skill: string | null; tier: string | null; allowanceBps: number | null; needBps: number; route: string; decider: "director" | "ceo" | "owner"; returned: boolean; approvers: string[]; recommendation: "approve" | "reject" | null; filedAt: Instant };
export type StaffingView = { allowances: AllowanceRow[]; workers: WorkerRow[]; requests: RequestRow[] };

// How long a retired worker stays on the page, so an automatic retirement is seen before it drops off.
const RETIRED_SHOWN_DAYS = 30;
const at = (d: Date | null) => (d ? (d.toISOString() as Instant) : null);
const holderName = (r: { business_name: string | null; department: string | null; director?: string | null }) =>
	r.business_name ?? (r.department ? `${role(r.department)} department` : `Director ${r.director}`);

export async function staffingView(pool: pg.Pool, entity: string, now: Instant): Promise<StaffingView> {
	const [a, w, q] = await Promise.all([
		pool.query(
			`select a.route, a.holder, a.department, a.director, a.pool, a.amount_bps, b.name as business_name,
				coalesce(case a.holder
					when 'director' then (select sum(v.amount_bps) from staffing_allowance v where v.entity = a.entity and v.route = a.route and v.holder = 'venture' and v.pool = a.director)
					else (select sum(k.allowance_bps) from worker k where k.entity = a.entity and k.route = a.route and k.state <> 'retired' and k.business is not distinct from a.business and k.department is not distinct from a.department)
				end, 0)::integer as assigned_bps,
				(select count(*) from worker k where k.entity = a.entity and k.route = a.route and k.state <> 'retired' and a.holder <> 'director' and k.business is not distinct from a.business and k.department is not distinct from a.department)::integer as workers
			from staffing_allowance a left join business b on b.id = a.business
			where a.entity = $1 order by a.route collate "C", a.holder collate "C", coalesce(b.name, a.department, a.director) collate "C"`,
			[entity],
		),
		pool.query(
			`select k.role, k.department, b.name as business_name, k.skill, k.tier, k.route, k.allowance_bps, k.state, k.hired_at, k.retired_at, k.retired_reason
			from worker k left join business b on b.id = k.business
			where k.entity = $1 and (k.state <> 'retired' or k.retired_at >= $2::timestamptz - make_interval(days => $3))
			order by array_position(array['active', 'paused', 'retired'], k.state), coalesce(b.name, k.department) collate "C", k.role collate "C"`,
			[entity, now, RETIRED_SHOWN_DAYS],
		),
		pool.query(
			`select r.id, r.department, r.director, b.name as business_name, r.act, r.skill, r.tier, r.allowance_bps, r.need_bps, r.route, r.decider, r.filed_at,
				q.state = 'returned' as returned, i.recommendation,
				(select h.approvers from approval_hop h where h.action_request = q.id order by h.hop desc limit 1) as approvers
			from staffing_request r join action_request q on q.id = r.action_request left join business b on b.id = r.business
			left join staffing_input i on i.staffing_request = r.id
			where r.entity = $1 and q.state in ('pending_approval', 'returned') order by r.filed_at, r.id collate "C"`,
			[entity],
		),
	]);
	return {
		allowances: a.rows.map((r) => ({ route: r.route, holder: r.holder, name: holderName(r), pool: r.pool, amountBps: r.amount_bps, assignedBps: r.assigned_bps, workers: r.workers })),
		workers: w.rows.map((r) => ({ role: r.role, holderName: holderName(r), skill: r.skill, tier: r.tier, route: r.route, allowanceBps: r.allowance_bps, state: r.state, hiredAt: at(r.hired_at)!, retiredAt: at(r.retired_at), retiredReason: r.retired_reason })),
		requests: q.rows.map((r) => ({ id: r.id, holderName: holderName(r), act: r.act, skill: r.skill, tier: r.tier, allowanceBps: r.allowance_bps, needBps: r.need_bps, route: r.route, decider: r.decider, returned: r.returned, approvers: r.approvers ?? [], recommendation: r.recommendation, filedAt: at(r.filed_at)! })),
	};
}

const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

// One route's table: the CEO pool first (the route's Workers share, less what directors, ventures with no director and
// departments hold), then each holder with what it has given out and what is left.
function routeTable(route: string, rows: readonly AllowanceRow[], shareBps: number | null): Html {
	const top = rows.filter((r) => r.holder !== "venture" || r.pool === null).reduce((s, r) => s + r.amountBps, 0);
	const left = (r: AllowanceRow) => r.amountBps - r.assignedBps;
	// Each cell after the first carries its column's label, which the stacked layout at phone width shows above it.
	const holderRow = (r: AllowanceRow) =>
		h`<tr${left(r) <= 0 ? h` class="full"` : ""}><td class="name">${r.name}${r.pool ? h`<span class="sub"> from director ${r.pool}</span>` : ""}</td><td class="n amount" data-label="Allowance"><strong>${pct(r.amountBps)}</strong></td><td class="n" data-label="Assigned">${pct(r.assignedBps)} <span class="sub">${r.holder === "director" ? "to its ventures" : `to ${count(r.workers, "worker")}`}</span></td><td class="n left" data-label="Unassigned">${pct(left(r))}</td></tr>`;
	return h`<table class="allowances"><caption>Route ${route}</caption><thead><tr><th scope="col">Holder</th><th scope="col" class="n">Allowance</th><th scope="col" class="n">Assigned</th><th scope="col" class="n">Unassigned</th></tr></thead><tbody>
<tr class="pool"><td class="name">CEO pool <span class="sub">the route's Workers share</span></td><td class="n amount" data-label="Allowance"><strong>${shareBps === null ? "–" : pct(shareBps)}</strong></td><td class="n" data-label="Assigned">${pct(top)} <span class="sub">to ${count(rows.filter((r) => r.holder !== "venture" || r.pool === null).length, "holder")}</span></td><td class="n left" data-label="Unassigned">${shareBps === null ? "–" : pct(shareBps - top)}</td></tr>
${rows.map(holderRow)}</tbody></table>`;
}

const STATE: Record<WorkerRow["state"], string> = { active: "ok", paused: "warn", retired: "" };
function workerState(w: WorkerRow): Html {
	const since = w.state === "retired" && w.retiredAt ? `${w.retiredReason === "idle" ? "Retired when idle" : "Retired by its manager"} ${when(w.retiredAt)}` : `Hired ${when(w.hiredAt)}`;
	return h`<span class="pill${STATE[w.state] ? ` ${STATE[w.state]}` : ""}">${w.state}</span> <span class="sub">${since}</span>`;
}

// What a request asks, its shortfall, and its id below.
function asks(r: RequestRow): Html {
	const what = r.act === "hire" ? `Hire a ${r.skill} worker at ${r.tier}, ${pct(r.allowanceBps ?? 0)}` : "Raise the allowance";
	return h`<strong>${what}</strong><span class="sub line">Needs ${pct(r.needBps)} more on route ${r.route}</span><span class="id">${r.id}</span>`;
}

function routedTo(r: RequestRow): Html {
	if (r.returned) return h`Returned to the requester`;
	const who = r.approvers.map(role).join(" or ");
	return r.decider === "owner" ? h`${who}<span class="sub line">as a policy change</span>` : h`${who}`;
}

// The Controller's input: a CEO or owner decision is refused without it (G-38), so its absence is a warning there.
function input(r: RequestRow): Html {
	if (r.recommendation) return h`<span class="pill${r.recommendation === "approve" ? " ok" : ""}">recommends ${r.recommendation === "approve" ? "approval" : "rejection"}</span>`;
	return r.decider === "director" ? h`<span class="sub">not needed</span>` : h`<span class="pill warn">waiting</span><span class="sub line">No decision without it</span>`;
}

export function staffingPage(v: StaffingView, policy: Policy | null): Html {
	const routes = [...new Set(v.allowances.map((a) => a.route))];
	const p = policy?.staffing;
	const rules = p
		? `A GM hires at most ${p.max_active_workers_per_venture} workers per venture and a department lead ${p.max_active_workers_per_department}, at ${p.max_gm_hire_tier} tier or below, within its own allowance. A request beyond that goes to the venture's director, or to the CEO with no director, and to the owner when it needs more than the route's Workers share. A worker with no task for ${p.idle_days_before_retirement} days retires, and its allowance returns.`
		: "A GM or department lead hires within its own allowance. A request beyond it goes to the venture's director, or to the CEO with no director, and to the owner when it needs more than the route's Workers share.";
	return h`<p class="meta intro">Each allowance is a share of one route's weekly limit.${policy ? ` Workers may use ${pct(policy.workers_share_bps)} of each route.` : ""} ${rules}</p>
<section class="panel staffing-wrap" aria-labelledby="allowances"><h2 id="allowances">Allowances</h2>${
		routes.length
			? routes.map((r) => routeTable(r, v.allowances.filter((a) => a.route === r), policy?.workers_share_bps ?? null))
			: h`<p class="empty">No allowance is assigned yet. The CEO assigns each venture and department its share of a route's Workers share, and each lands here.</p>`
	}</section>
<section class="panel staffing-wrap" aria-labelledby="workers"><h2 id="workers">Workers</h2>${
		v.workers.length
			? h`<table class="workers"><thead><tr><th scope="col">Worker</th><th scope="col">Holder</th><th scope="col">Tier</th><th scope="col" class="n">Allowance</th><th scope="col">State</th></tr></thead><tbody>
${v.workers.map((w) => h`<tr${w.state === "retired" ? h` class="retired"` : ""}><td class="name">${w.skill} worker<span class="id">${w.role}</span></td><td class="holder" data-label="Holder">${w.holderName}</td><td class="tier" data-label="Tier">${w.tier}</td><td class="n" data-label="Allowance">${pct(w.allowanceBps)} <span class="sub">route ${w.route}</span></td><td class="state" data-label="State">${workerState(w)}</td></tr>`)}</tbody></table>`
			: h`<p class="empty">No worker is hired yet. A GM or department lead hires one within its allowance, and each lands here with its state.</p>`
	}${v.workers.some((w) => w.state === "retired") ? h`<p class="meta">Retired workers stay listed for ${RETIRED_SHOWN_DAYS} days.</p>` : ""}</section>
<section class="panel staffing-wrap" aria-labelledby="requests"><h2 id="requests">Open staffing requests</h2>${
		v.requests.length
			? h`<table class="requests"><thead><tr><th scope="col">Asks</th><th scope="col">For</th><th scope="col">Routed to</th><th scope="col">Controller's input</th><th scope="col">Filed</th></tr></thead><tbody>
${v.requests.map((r) => h`<tr><td class="asks">${asks(r)}</td><td class="holder" data-label="For">${r.holderName}</td><td class="routed" data-label="Routed to">${routedTo(r)}</td><td class="input" data-label="Controller's input">${input(r)}</td><td class="when" data-label="Filed">${when(r.filedAt)}</td></tr>`)}</tbody></table>`
			: h`<p class="empty">No staffing request is waiting. A request beyond a manager's allowance lands here with where it is routed.</p>`
	}</section>`;
}
