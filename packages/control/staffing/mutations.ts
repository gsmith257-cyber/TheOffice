// Plant one staffing defect at a time (build plan PR-12c, gate G-38) in a copy of packages/core, packages/db,
// packages/control, packages/runner and packages/console, and check that this package's database tests fail. Each Result and Unit item
// has at least one plant, in core's rule, in control, or in the migration's constraint that a direct write meets.
// Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/staffing/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
// The file is a path under packages/. `also` is a second edit in the same file.
// `console` runs the console's staffing tests instead of this package's, and `core` core's staffing unit tests.
// `equivalent` says why no test can catch the plant, which the run reports instead of failing.
type Mutation = { name: string; file: string; from: string; to: string; also?: { from: string; to: string }; console?: true; core?: true; equivalent?: string };

const CORE = "core/staffing/staffing.ts";
const CONTROL = "control/staffing/staffing.ts";
const DB = "db/migrations/0024_staffing.sql";
const AUTHORITY = "control/authority/authority.ts";
const all: Mutation[] = [
	// Result: a GM hires within its allowance; a request beyond it reaches the CEO with the Controller's input.
	{ name: "the CEO's approval of a hire raises the allowance and hires nobody", file: CONTROL, from: 'if (t.act !== "hire") return { ok: true, value: { applied: "raised", worker: null } };', to: 'return { ok: true, value: { applied: "raised", worker: null } };' },
	{ name: "the snapshot leaves out the allowances", file: CONTROL, from: "return { request, as_of: at, routes, allowances, workers,", to: "return { request, as_of: at, routes, allowances: [], workers," },
	{ name: "a GM hires into a department", file: CONTROL, from: 'if (!own) refuse("not_manager");', to: "" },
	{ name: "a department's manager is the GM", file: CORE, from: '(h.kind === "venture" ? "gm" : LEADS[h.department])', to: '"gm"' },
	// Unit: a hire past the venture's staffing allowance is refused.
	{ name: "core lets a hire past the unassigned allowance", file: CORE, from: 'if (x.allowance_bps - (x.replaces_bps ?? 0) > unassigned(x.layers, x.holder)) return "over_allowance";', to: "" },
	{ name: "the database lets workers sum past their allowance", file: DB, from: "if used + new.allowance_bps > coalesce(cap, 0) then", to: "if false then" },
	{ name: "the database lowers an allowance below its workers", file: DB, from: "if used > new.amount_bps then\n\t\t\traise exception 'staffing allowance %: below", to: "if false then\n\t\t\traise exception 'staffing allowance %: below" },
	{ name: "two direct writes for the last of an allowance do not take turns", file: DB, from: "a.department = new.department))\n\t\t\tfor update;", to: "a.department = new.department));" },
	{ name: "the triggers sum under REPEATABLE READ and SERIALIZABLE too", file: DB, from: "if current_setting('transaction_isolation') <> 'read committed' then", to: "if false then" },
	{ name: "control's staffing transaction skips the chain heads", file: CONTROL, from: '\t\t\tawait c.query(open);\n\t\t\tawait c.query("select lock_chain_heads()");', to: "\t\t\tawait c.query(open);" },
	// Unit: with no director, a GM's request beyond its allowance routes to the CEO.
	{ name: "a venture with no director routes to the director", file: CORE, from: "decider: pool !== null && x.need_bps <=", to: "decider: pool === null || x.need_bps <=" },
	{ name: "authority routes a staffing request to its director even when none is active", file: "core/authority/decision.ts", from: 'titles: [r.staff === "director" && !r.active.includes("director") ? "ceo" : r.staff]', to: 'titles: [r.staff === "ceo" ? "director" : r.staff]' },
	{ name: "a draft that names no filed request is accepted", file: "control/authority/authority.ts", from: 'return staffing && staffing.request === d.staffing ? { ...d, terms: staffing } : refuse("not_filed");', to: 'return { ...d, terms: staffing as StaffingTerms };' },
	// Unit: a CEO staffing decision without the Controller's input is refused.
	{ name: "authority decides for the CEO without the Controller's input", file: "control/authority/authority.ts", from: '(title === "ceo" || title === "owner") &&', to: "false &&" },
	{ name: "the database records a CEO staffing decision without the input", file: DB, from: "and not exists (select from staffing_input where staffing_request = stf) then", to: "and false then" },
	{ name: "control takes the Controller's input with other numbers", file: CONTROL, from: 'if (canonical(p.value.facts) !== canonical(r.facts)) refuse("facts_mismatch");', to: "" },
	{ name: "the database takes an input with other numbers", file: DB, from: "if filed is null or canonical_json(filed) <> canonical_json(new.facts) then", to: "if filed is null then" },
	{ name: "anyone answers the Controller's consult", file: CONTROL, from: 'if ((await who(c, x.by)).title !== "controller") refuse("not_controller");', to: "" },
	// Unit: a sixth worker in one venture is refused, and so is a GM's frontier-tier hire.
	{ name: "the worker cap lets a sixth in", file: CORE, from: "x.workers + 1 > capOf(x.holder, x.policy)) return \"worker_cap\";", to: 'x.workers > capOf(x.holder, x.policy)) return "worker_cap";' },
	{ name: "a GM hires at frontier", file: CORE, from: 'if (!lowers && tierAbove(x.tier, x.policy.max_gm_hire_tier)) return "tier_cap";', to: "" },
	{ name: "a hire's tier is its lowest task type's", file: CORE, from: "(a === null || tierAbove(t, a) ? t : a)", to: "(a === null || tierAbove(a, t) ? t : a)" },
	{ name: "a request lifts the worker cap", file: CORE, from: 'if (x.hire && x.workers + 1 > capOf(x.holder, x.policy)) return { ok: false, reason: "worker_cap" };', to: "" },
	{ name: "the worker cap counts active workers only", file: CONTROL, from: "select count(*)::integer as n from worker where entity = $1 and state <> 'retired'", to: "select count(*)::integer as n from worker where entity = $1 and state = 'active'" },
	// Unit: a worker with no task for 14 days is retired, and its allowance returns to the venture.
	{ name: "a worker retires only after more than 14 days", file: CORE, from: "now - w.last_task >= days * DAY_MS", to: "now - w.last_task > days * DAY_MS" },
	{ name: "a worker with an open task retires", file: CORE, from: "w.open_tasks === 0 && now", to: "now" },
	{ name: "retirement reads the wall clock, not the pass's time", file: CONTROL, from: "!isIdle(w, Date.parse(at), days)", to: "!isIdle(w, Date.now(), days)" },
	{ name: "a retired worker keeps its allowance", file: DB, from: "w.state <> 'retired' and w.role <> new.role", to: "w.role <> new.role" },
	{ name: "a retired worker comes back", file: DB, from: "if old.state = 'retired' then", to: "if false then" },
	{ name: "the watchdog's retire act retires nobody", file: "control/loop/store.ts", from: "if (retire.length) await retireIdle(c, entity, at, cfg.limits.idle_worker_days, retire);", to: "" },
	// Unit: a request for more credit than the route holds routes to the owner as a policy change.
	{ name: "more than the route holds goes to the CEO", file: CORE, from: 'if (amountOf(x.layers, x.holder) + x.need_bps > x.layers.share_bps) return { ok: true, decider: "owner" };', to: "" },
	{ name: "the owner's approval raises the allowance", file: CORE, from: 'if (x.decider === "owner") return { ok: false, reason: "policy_change" };', to: "" },
	{ name: "the owner's staffing decision needs no Controller input in control", file: "control/authority/authority.ts", from: '(title === "ceo" || title === "owner") &&', to: 'title === "ceo" &&' },
	{ name: "the database records the owner's staffing decision without the input", file: DB, from: "in ('ceo', 'owner') and not exists", to: "in ('ceo') and not exists" },
	// An approval recomputes the need against the allowances at approval.
	{ name: "an approval raises by the need filed", file: CORE, from: "const need = needOf({ ...x.terms, layers: x.layers });", to: "const need = x.terms.need_bps;" },
	{ name: "an approval passes a need grown past the one approved", file: CORE, from: 'if (need > x.terms.need_bps) return { ok: false, reason: "over_allowance" };', to: "" },
	// Director routing: the CEO puts a venture in a director's pool, only that director decides its requests, and the
	// title that decided moves the pools.
	{ name: "a director puts a venture in its own pool or moves it", file: CORE, from: 'if ((joins(x.layers) || x.elsewhere.some(joins)) && x.by !== "ceo") return "not_allocator";', to: "" },
	{ name: "the database lets a director put a venture in its pool", file: DB, from: "if moved and (select name from role where id = new.set_by) is distinct from 'ceo' then", to: "if false then" },
	{ name: "the database lets a write the CEO did not set change a venture's pool", file: DB, from: "moved := new.pool is distinct from old.pool;", to: "moved := false;" },
	{ name: "any director decides a staffing request", file: "control/authority/authority.ts", from: 'if (q.action.kind === "staffing.request" && title === "director" && q.action.terms.director !== role) return refuse("not_routed");', to: "" },
	{ name: "the database records another director's staffing decision", file: DB, from: "if title = 'director' and (select director from staffing_request where id = stf) is distinct from new.approver then", to: "if false then" },
	{ name: "a request names no pool director", file: CONTROL, from: 'const director = x.holder.kind === "venture" ? poolOf(layers, x.holder.business) : null;', to: "const director = null;" },
	{ name: "the pools move as the decider filed, not as the one who decided", file: CONTROL, from: "const raise = raiseFor({ decider, terms: t, layers });", to: "const raise = raiseFor({ decider: t.decider, terms: t, layers });" },
	// G-39: a worker starts active, and control moves it through the lifecycle's rows.
	{ name: "the database inserts a worker paused or retired", file: DB, from: "if new.state <> 'active' then", to: "if false then" },
	{ name: "a raised allowance leaves a paused worker paused", file: CONTROL, from: 'const state = (x.allowance_bps > w.allowance_bps && nextWorkerState(w.state, "allowance_raised")) || w.state;', to: "const state = w.state;" },
	// The PR-12c verifier's plants (v1), kept. V3 targets the CEO's named pool, since a director no longer places one.
	{ name: "V1 the database takes an input from any role", file: DB, from: "if (select name from role where id = new.controller) is distinct from 'controller' then", to: "if false then" },
	{ name: "V2 control takes an input on a decided request", file: CONTROL, from: 'if (r.state !== "pending_approval") refuse("wrong_state");', to: "" },
	{ name: "V3 the CEO's named pool is dropped on a venture's first assignment", file: CONTROL, from: "pool: t.pool === undefined ? poolOf(layers, t.business) : t.pool", to: "pool: poolOf(layers, t.business)" },
	{ name: "V4 a director's approval draws on the CEO pool", file: CORE, from: '(x.decider === "director" || short > unassigned', to: "(short > unassigned" },
	{ name: "V5 the watchdog's input check watches director requests only", file: CONTROL, from: "&& array['ceo', 'owner']", to: "&& array['director']" },
	{ name: "V6 idleness counts from the hire, never the last task", file: CONTROL, from: "last_task: Math.max(r.hired_at.getTime(), r.last_created ? r.last_created.getTime() : 0)", to: "last_task: r.hired_at.getTime()" },
	{ name: "V7 a claimed or waiting task is not open", file: CONTROL, from: "t.state in ('open', 'claimed', 'waiting')", to: "t.state in ('open')" },
	{ name: "V8 the snapshot counts usage from every week", file: CONTROL, from: "and p.reserved_at > ${WEEK_START}), 0)::integer as used", to: "and p.reserved_at > $2::timestamptz - interval '1000 days'), 0)::integer as used" },
	{ name: "V9 an approval skips the worker cap", file: CONTROL, from: 'if ((await workersOf(c, t.holder)) + 1 > capOf(t.holder, policy.staffing)) return { ok: false, reason: "worker_cap" };', to: "" },
	{ name: "V10 the database lets ventures sum past their director's pool", file: DB, from: "if used + new.amount_bps > coalesce(cap, 0) then", to: "if false then" },
	{ name: "V11 the database lowers a director pool below its ventures", file: DB, from: "if used > new.amount_bps then\n\t\t\traise exception 'director pool", to: "if false then\n\t\t\traise exception 'director pool" },
	{ name: "V12 anyone files a request for any holder", file: CONTROL, from: "await managerOf(c, x.by, x.holder);\n\t\t\tconst layers", to: "const layers" },
	{ name: "V13 a resize skips the tier cap", file: CORE, from: 'if (!lowers && tierAbove(x.tier, x.policy.max_gm_hire_tier)) return "tier_cap";', to: 'if (x.replaces_bps === undefined && tierAbove(x.tier, x.policy.max_gm_hire_tier)) return "tier_cap";' },
	{ name: "V14 the watchdog's retire act ignores the roles it was given", file: CONTROL, from: "if ((only && !only.includes(w.role)) || !isIdle", to: "if (!isIdle" },
	{ name: "C1 the console lists every entity's open requests", file: "console/staffing.ts", from: "where r.entity = $1 and q.state in", to: "where $1::text is not null and q.state in", console: true },
	{ name: "C2 the console lists every entity's workers", file: "console/staffing.ts", from: "where k.entity = $1 and (k.state", to: "where $1::text is not null and (k.state", console: true },
	{ name: "C3 the console lists every entity's allowances", file: "console/staffing.ts", from: "where a.entity = $1 order by", to: "where $1::text is not null order by", console: true },
	// The PR-12c fixer f3's rules. SF1: every path that decides a staffing request runs staffing's apply in its transaction.
	{ name: "F1 authority records a decision and skips the kind's apply", file: AUTHORITY, from: "const applied = apply ? await apply(c, {", to: "const applied = false && apply ? await apply(c, {" },
	{ name: "F2 authority decides a staffing request with no apply registered", file: AUTHORITY, from: 'if (!apply && APPLIED_KINDS.includes(q.action.kind)) return refuse("apply_missing");', to: "" },
	{ name: "F3 a refused apply leaves its decision recorded", file: AUTHORITY, from: "if (applied && !applied.ok) return refuse(applied.reason);", to: "" },
	{ name: "F4 staffing.decided leaves out the owner's console session", file: CONTROL, from: "...done.value, ...withSession(d.session) }", to: "...done.value }", console: true },
	// SF2: the CEO moves a venture between pools, a venture has one supervisor, and a request filed before a move is
	// refused when approved. F7 to F10 are restated after SF-A, where a move covers every route and the database judges
	// one supervisor at commit.
	{ name: "F5 an approval of a request filed under the venture's old pool draws on its new one", file: CORE, from: 'if (holder.kind === "venture" && poolOf(x.layers, holder.business) !== x.terms.director) return { ok: false, reason: "pool_moved" };', to: "" },
	{ name: "F7 core's move checks no other route's room in the pool it joins", file: CORE, from: 'if (x.elsewhere.some((l) => joins(l) && amountOf(l, t) > unassigned(l, above))) return "over_pool";', to: "" },
	{ name: "F8 control's move leaves the venture's other routes in the old pool", file: CONTROL, from: "for (const m of carried) await setAllowance(c, target, m.route, m.amount_bps, x.by, x.at);", to: "" },
	{ name: "F9 the database puts a venture in a second director's pool on another route", file: DB, from: "if (select count(distinct a.pool) from staffing_allowance a where a.entity = new.entity and a.business = new.business) > 1 then", to: "if false then" },
	{ name: "F10 two direct writes that put a venture in two pools do not take turns", file: DB, from: "\tperform pg_advisory_xact_lock(hashtext('theoffice staffing supervisor'), hashtext(new.business));\n", to: "" },
	{ name: "F11 a venture that moves pools keeps its allowance counted against the pool it joins", file: CORE, from: "x.amount_bps - (joins(x.layers) ? 0 : amountOf(x.layers, t))", to: "x.amount_bps - amountOf(x.layers, t)" },
	// The re-verifier's nits: control's staffing transaction is READ COMMITTED whatever the session's default, an
	// approval in another's transaction is refused typed, and core's lifecycle matches 03's Who column.
	{ name: "F12 control's staffing transaction begins at the session's default level", file: CONTROL, from: ': ["begin isolation level read committed", "commit", "rollback"]', to: ': ["begin", "commit", "rollback"]' },
	{ name: "F13 an approval writes under the decider's REPEATABLE READ", file: CONTROL, from: `if ((await c.query("select current_setting('transaction_isolation') as level")).rows[0].level !== "read committed") return { ok: false, reason: "not_read_committed" };`, to: "" },
	{ name: "F14 the idle retirement names the manager, not control", file: CORE, from: '{ from: "active", event: "idle", to: "retired", actor: "control"', to: '{ from: "active", event: "idle", to: "retired", actor: "the GM or department lead who hired it"', core: true },
	// N2: a GM lowers any worker's allowance, and a worker past the tier cap rises only as a new hire. V13 is its raise.
	{ name: "F15 a GM cannot lower a frontier worker's allowance", file: CORE, from: "const lowers = x.replaces_bps !== undefined && x.allowance_bps <= x.replaces_bps;", to: "const lowers = false;" },
	{ name: "F16 a frontier worker resized to the allowance it has meets the tier cap", file: CORE, from: "x.allowance_bps <= x.replaces_bps;", to: "x.allowance_bps < x.replaces_bps;" },
	// N3 and N4: the staffing page's intro has its own measure, and each stacked cell names its column at phone width.
	{ name: "F17 the staffing intro loses the class its measure hangs on", file: "console/staffing.ts", from: '<p class="meta intro">', to: '<p class="meta">', console: true },
	{ name: "F18 a worker's tier cell loses its column label", file: "console/staffing.ts", from: '<td class="tier" data-label="Tier">', to: '<td class="tier">', console: true },
	{ name: "F19 a request's input cell names another column", file: "console/staffing.ts", from: `data-label="Controller's input"`, to: `data-label="Input"`, console: true },
	// The PR-12c re-verifier's plants (rv1), kept, each against the code as it stands. R2's upsert is F6's slot: the move
	// the CEO now makes into a director's pool is lost if the upsert does not set it.
	{ name: "R1 the owner deciding an escalated request moves nothing, as if it were its own policy change", file: CONTROL, from: 'd.title === "owner" && t.decider === "owner" ? "owner" : "ceo"', to: 'd.title === "owner" ? "owner" : "ceo"' },
	{ name: "R2 a move leaves the venture in its old pool: the upsert drops it", file: CONTROL, from: "do update set pool = excluded.pool, amount_bps", to: "do update set amount_bps" },
	{ name: "R3 a request that lands exactly on the route's Workers share goes to the owner", file: CORE, from: 'if (amountOf(x.layers, x.holder) + x.need_bps > x.layers.share_bps) return { ok: true, decider: "owner" };', to: 'if (amountOf(x.layers, x.holder) + x.need_bps >= x.layers.share_bps) return { ok: true, decider: "owner" };' },
	{ name: "R4 the worker sum counts the row being updated, so a resize double-counts itself", file: DB, from: "w.state <> 'retired' and w.role <> new.role", to: "w.state <> 'retired'" },
	{ name: "R5 the decision trigger lets an owner staffing decision through without the Controller's input", file: DB, from: "if title in ('ceo', 'owner') and not exists", to: "if title in ('ceo') and not exists" },
	{ name: "R6 authority lets the owner decide a staffing request without the Controller's input", file: AUTHORITY, from: '(title === "ceo" || title === "owner") && !(await one(c, "select from staffing_input', to: '(title === "ceo") && !(await one(c, "select from staffing_input' },
	{ name: "R7 the worker sum pools every department on a route together", file: DB, from: "w.role <> new.role\n\t\t\tand w.business is not distinct from new.business and w.department is not distinct from new.department;", to: "w.role <> new.role\n\t\t\tand w.business is not distinct from new.business;" },
	{ name: "R8 the triggers accept SERIALIZABLE too, as the contract worded it", file: DB, from: "if current_setting('transaction_isolation') <> 'read committed' then", to: "if current_setting('transaction_isolation') not in ('read committed', 'serializable') then" },
	{ name: "R9 a staffing approval records no staffing.decided event", file: CONTROL, from: "if (done.ok) await decided(c, d.action.business", to: "if (false) await decided(c, d.action.business" },
	{ name: "R10 a director request whose director is not active stays routed to a director", file: "core/authority/decision.ts", from: 'titles: [r.staff === "director" && !r.active.includes("director") ? "ceo" : r.staff]', to: "titles: [r.staff]", equivalent: "a request routes to a director only when its venture's pool names a role titled director, which staffing_fits requires of every pool written by any path, and authority's active titles count every role row, so a director is always active for it" },
	// The PR-12c fixer f4's rules. SF-A: a move is one act over the venture, on every route, and the database judges one
	// supervisor at commit. Nit 5: on a route where a supervised venture holds nothing, it is in its director's pool.
	{ name: "G1 the one-supervisor check runs at each statement, not at commit", file: DB, from: "on staffing_allowance deferrable initially deferred", to: "on staffing_allowance not deferrable" },
	{ name: "G2 a director moves a venture whose allowance on another route sits in another pool", file: CORE, from: 'if ((joins(x.layers) || x.elsewhere.some(joins)) && x.by !== "ceo")', to: 'if (joins(x.layers) && x.by !== "ceo")', core: true },
	{ name: "G3 a supervised venture is in the CEO pool on a route where it holds nothing", file: CORE, from: "return held ? held.pool : (l.supervisors.find((s) => s.business === business)?.director ?? null);", to: "return held ? held.pool : null;" },
	{ name: "G4 the database takes a director's first row in the pool of the venture it supervises as a move", file: DB, from: "moved := new.pool is not null and not exists (select from staffing_allowance a where a.entity = new.entity and a.business = new.business and a.pool = new.pool);", to: "moved := new.pool is not null and not exists (select from staffing_allowance a where a.entity = new.entity and a.route = new.route and a.business = new.business and a.pool = new.pool);" },
	{ name: "G5 control reads no venture's supervisor", file: CONTROL, from: "supervisors: s.map((r) => ({ business: r.business, director: r.pool })),", to: "supervisors: []," },
	// The PR-12c re-verifier's plants (rv2), kept. RV2-4 to RV2-6 are restated against SF-A's code: control has no
	// supervisor lookup of its own now, so RV2-4 plants the refusal a control that counted the CEO pool would make, and the
	// database's one-supervisor check is the deferred constraint trigger.
	{ name: "RV2-1 authority refuses apply_missing for approvals only, so a rejection lands with no apply", file: AUTHORITY, from: 'if (!apply && APPLIED_KINDS.includes(q.action.kind)) return refuse("apply_missing");', to: 'if (!apply && APPLIED_KINDS.includes(q.action.kind) && r.outcome.outcome === "approved") return refuse("apply_missing");' },
	{ name: "RV2-2 authority runs the kind's apply for approvals only, so a rejection records no staffing.decided", file: AUTHORITY, from: "const applied = apply ? await apply(", to: 'const applied = apply && to === "approved" ? await apply(' },
	{ name: "RV2-3 the apply reads the session's default isolation, not the transaction's", file: CONTROL, from: "select current_setting('transaction_isolation') as level", to: "select current_setting('default_transaction_isolation') as level" },
	{ name: "RV2-4 control counts a CEO-pool row on another route as a supervisor", file: CONTROL, from: "const why = assignRefusal({", to: 'const why = target.kind === "venture" && target.pool !== null && elsewhere.some((l) => poolOf(l, target.business) === null) ? "two_supervisors" : assignRefusal({' },
	{ name: "RV2-5 the database counts a CEO-pool row on another route as a supervisor", file: DB, from: "count(distinct a.pool)", to: "count(distinct coalesce(a.pool, 'ceo'))" },
	{ name: "RV2-6 the supervisor lock is taken per route, not per venture", file: DB, from: "hashtext(new.business));", to: "hashtext(new.route));" },
	{ name: "RV2-7 pool_moved compares only a request filed under a director", file: CORE, from: 'if (holder.kind === "venture" && poolOf(x.layers, holder.business) !== x.terms.director)', to: 'if (holder.kind === "venture" && x.terms.director !== null && poolOf(x.layers, holder.business) !== x.terms.director)' },
	{ name: "RV2-7c pool_moved compares only a request filed under a director (core suite)", file: CORE, from: 'if (holder.kind === "venture" && poolOf(x.layers, holder.business) !== x.terms.director)', to: 'if (holder.kind === "venture" && x.terms.director !== null && poolOf(x.layers, holder.business) !== x.terms.director)', core: true },
	{ name: "RV2-8 the console's approval drops the owner's session", file: "console/server.ts", from: "approver: cfg.owner, at, session: by, outcome", to: "approver: cfg.owner, at, outcome", console: true },
	{ name: "RV2-9 the database lets anyone take a venture back to the CEO pool", file: DB, from: "moved := new.pool is distinct from old.pool;", to: "moved := new.pool is not null and new.pool is distinct from old.pool;" },
	// f4's rules from rv2's nits: one apply per kind, and a pool belongs to a role titled director.
	{ name: "G6 a second staffing on one authority replaces the first one's apply", file: AUTHORITY, from: "if (applies.has(kind)) throw new Error(`authority: ${kind} already has an apply registered`);", to: "" },
	{ name: "G7 the database takes a pool on a role of any title", file: DB, from: "if coalesce(new.director, new.pool) is not null and (select name from role where id = coalesce(new.director, new.pool)) is distinct from 'director' then", to: "if false then" },
	// The PR-12c re-verifier's plants (rv3), kept: a move covers every route a venture holds, at launch three; the title
	// check covers updates; an assignment that moves nothing carries nothing; a venture's own supervisor only.
	{ name: "RV3-1 a move carries only the first other route", file: CONTROL, from: "for (const m of carried) await setAllowance(", to: "for (const m of carried.slice(0, 1)) await setAllowance(" },
	{ name: "RV3-2 staffing.decided lists only the first carried route", file: CONTROL, from: "{ pool: target.pool, carried }", to: "{ pool: target.pool, carried: carried.slice(0, 1) }" },
	{ name: "RV3-3 core checks over_pool on the first other route only", file: CORE, from: "if (x.elsewhere.some((l) => joins(l) && amountOf(l, t) > unassigned(l, above)))", to: "if (x.elsewhere.slice(0, 1).some((l) => joins(l) && amountOf(l, t) > unassigned(l, above)))" },
	{ name: "RV3-3c core checks over_pool on the first other route only (core suite)", file: CORE, from: "if (x.elsewhere.some((l) => joins(l) && amountOf(l, t) > unassigned(l, above)))", to: "if (x.elsewhere.slice(0, 1).some((l) => joins(l) && amountOf(l, t) > unassigned(l, above)))", core: true },
	{ name: "RV3-5 the director-title check runs on insert only", file: DB, from: "if coalesce(new.director, new.pool) is not null and (select name", to: "if tg_op = 'INSERT' and coalesce(new.director, new.pool) is not null and (select name" },
	{ name: "RV3-6 an assignment rewrites the venture's rows on every route, moved or not", file: CONTROL, from: "const carried = elsewhere.filter((l) => moves(l, target))", to: 'const carried = elsewhere.filter((l) => target.kind === "venture")' },
	{ name: "RV3-4 a move leaves the venture's CEO-pool rows behind", file: CONTROL, from: "where entity = $1 and business = $2 and route <> $3 order by", to: "where entity = $1 and business = $2 and route <> $3 and pool is not null order by" },
	{ name: "RV3-7 a venture with no allowance on a route takes any venture's supervisor", file: CORE, from: "(l.supervisors.find((s) => s.business === business)?.director ?? null)", to: "(l.supervisors[0]?.director ?? null)" },
	{ name: "RV3-7c a venture with no allowance on a route takes any venture's supervisor (core suite)", file: CORE, from: "(l.supervisors.find((s) => s.business === business)?.director ?? null)", to: "(l.supervisors[0]?.director ?? null)", core: true },
	{ name: "RV3-8 a supervised venture's new row may name any director's pool without the CEO", file: DB, from: "and a.business = new.business and a.pool = new.pool);", to: "and a.business = new.business and a.pool is not null);", equivalent: "a new row in a second director's pool leaves the venture with two supervisors, which the deferred check refuses at commit, and only a move of its other rows (the CEO's) or a delete (office_control has none) could clear them" },
	{ name: "RV3-9 the one-supervisor check fires for CEO-pool rows too", file: DB, from: "for each row when (new.pool is not null) execute", to: "for each row execute", equivalent: "the check counts distinct pools, and count(distinct) ignores the null of a CEO-pool row, so firing on one gives the same answer" },
];

// The packages the tests import, with each package's node_modules linked to the original, and the spec files they read.
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "control-staffing-mutant-"));
	// audit: the console's harness reads transcripts through packages/audit since PR-09c. connectors, executor and
	// rehearsal: the harness imports control/loop/main.ts for `accepting` (L65), which loads the m365-mail store, the
	// executor's connector, and rehearsal/checks and rehearsal/clock.
	cpSync(join(repo, "rehearsal"), join(dir, "rehearsal"), { recursive: true, filter: (src) => basename(src) !== "node_modules" });
	if (existsSync(join(repo, "rehearsal", "node_modules"))) symlinkSync(join(repo, "rehearsal", "node_modules"), join(dir, "rehearsal", "node_modules"));
	if (existsSync(join(repo, "node_modules"))) symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
	for (const p of ["core", "db", "control", "runner", "console", "audit", "connectors", "executor"]) cpSync(join(repo, "packages", p), join(dir, "packages", p), { recursive: true, filter: (src) => !["node_modules"].includes(basename(src)) && !basename(src).startsWith(".mutant-") });
	// Every package the copy holds, so a package added above gets its node_modules too.
	for (const p of ["", "control", "connectors"].flatMap((p) => readdirSync(join(repo, "packages", p)).map((d) => join(p, d)))) {
		const modules = join(repo, "packages", p, "node_modules");
		if (existsSync(modules) && existsSync(join(dir, "packages", p))) symlinkSync(modules, join(dir, "packages", p, "node_modules"));
	}
	// task-types: control/research/constraints.ts reads the evidence pack's task type when it loads. roles and playbooks:
	// the loop's main reads playbooks/fixtures.json when it loads, as the accountability suite's copy does.
	for (const d of ["spec", "docs/spec", "task-types", "roles", "playbooks"]) cpSync(join(repo, d), join(dir, d), { recursive: true });
	return dir;
}

type Suite = "staffing" | "console" | "core";
const SUITES: Record<Suite, { cwd: string; files: (cwd: string) => string[] }> = {
	staffing: { cwd: "packages/control/staffing", files: (cwd) => readdirSync(cwd).filter((f) => f.endsWith(".db.test.ts")) },
	console: { cwd: "packages/console", files: () => ["staffing.db.test.ts", "staffing.unit.test.ts"] },
	core: { cwd: "packages/core", files: () => ["staffing/staffing.test.ts"] },
};

async function suite(dir: string, which: Suite = "staffing"): Promise<Failure | null> {
	const cwd = join(dir, SUITES[which].cwd);
	try {
		await run(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", ...SUITES[which].files(cwd)], { cwd, env: process.env, maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		return failure(err);
	}
}

async function mutant(m: Mutation): Promise<string> {
	let source = readFileSync(join(repo, "packages", m.file), "utf8");
	for (const e of m.also ? [m, m.also] : [m]) {
		const count = source.split(e.from).length - 1;
		if (count !== 1) return `FAIL ${m.name}: the target text appears ${count} times in ${m.file}, not once`;
		source = source.replace(e.from, () => e.to);
	}
	const dir = copy();
	try {
		writeFileSync(join(dir, "packages", m.file), source);
		const failed = await judged(() => suite(dir, m.console ? "console" : m.core ? "core" : "staffing"));
		return failed ? caught(m.name, failed) : m.equivalent ? `eq   ${m.name}: ${m.equivalent}` : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(join(repo, "packages"), all);
const names = process.argv.slice(2);
const mutations = names.length ? all.filter((m) => names.some((n) => m.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
const baseline = copy();
const broken = await Promise.resolve()
	.then(async () => (await suite(baseline)) ?? (await suite(baseline, "console")) ?? (await suite(baseline, "core")))
	.finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(unmutatedFails(broken));
	process.exit(1);
}
const lines: string[] = [];
for (const m of mutations) console.log((lines[lines.length] = await mutant(m)));
const survived = lines.filter(failsSuite).length;
const equivalent = lines.filter((l) => l.startsWith("eq")).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length - equivalent} mutations caught${equivalent ? `, and ${equivalent} equivalent` : ""}`);
process.exit(survived ? 1 : 0);
