// Build plan PR-12c's rules without a database: the layered allowances, who decides a request, the caps, the worker
// lifecycle and the idle clock. The database tests in packages/control/staffing run the same rules through control.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkLifecycle } from "../lifecycle/lifecycle.ts";
import { assignRefusal, DAY_MS, forecastBps, type Holder, hireRefusal, isIdle, managerTitle, type Layers, nextWorkerState, parseInput, parsePolicy, raiseFor, routeRequest, tierOf, unassigned, workerLifecycle } from "./staffing.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const parsed = parsePolicy(operating);
const { staffing: policy, workers_share_bps } = parsed.ok ? parsed.value : assert.fail(parsed.errors.join("; "));
const V: Holder = { kind: "venture", business: "biz_A" };
const R: Holder = { kind: "department", department: "research" };

// One route: the launch share, a 400 bps venture allowance with 300 assigned to two workers.
const layers = (over: Partial<Layers> = {}): Layers => ({
	route: "claude-1",
	share_bps: workers_share_bps,
	directors: [],
	ventures: [{ business: "biz_A", pool: null, amount_bps: 400 }],
	departments: [{ department: "research", amount_bps: 600 }],
	workers: [
		{ role: "role_1", holder: V, allowance_bps: 200 },
		{ role: "role_2", holder: V, allowance_bps: 100 },
	],
	...over,
});
const hire = (over: Partial<Parameters<typeof hireRefusal>[0]> = {}) => hireRefusal({ holder: V, tier: "strong", allowance_bps: 100, workers: 2, layers: layers(), policy, ...over });
// An approval of an allowance request for `need_bps` more.
const raise = (decider: "director" | "ceo" | "owner", need_bps: number, l = layers()) => raiseFor({ decider, terms: { act: "allowance", holder: V, allowance_bps: need_bps, need_bps }, layers: l });

test("the route's Workers share is the workers split of what the builder reserve leaves: 1,750 bps at launch", () => {
	assert.equal(workers_share_bps, 1750);
	assert.equal(unassigned(layers(), { kind: "ceo" }), 1750 - 400 - 600);
	assert.equal(unassigned(layers(), V), 100);
	const bad = parsePolicy({ ...operating, staffing: { ...operating.staffing, max_gm_hire_tier: "huge" } });
	assert.equal(bad.ok, false);
});

test("Unit: a GM hire that would push the venture's worker allowances past its staffing allowance is refused", () => {
	assert.equal(hire({ allowance_bps: 100 }), null);
	assert.equal(hire({ allowance_bps: 101 }), "over_allowance");
	// A resize replaces the worker's allowance: 200 to 300 fits the 100 left.
	assert.equal(hire({ allowance_bps: 300, replaces_bps: 200 }), null);
	assert.equal(hire({ allowance_bps: 301, replaces_bps: 200 }), "over_allowance");
});

test("Unit: a sixth worker in one venture is refused, and so is a GM's frontier-tier hire", () => {
	assert.equal(hire({ workers: 4, allowance_bps: 10 }), null);
	assert.equal(hire({ workers: 5, allowance_bps: 10 }), "worker_cap");
	assert.equal(hire({ tier: "frontier" }), "tier_cap");
	// A department holds 8, and its lead hires.
	assert.equal(hire({ holder: R, workers: 7, allowance_bps: 10 }), null);
	assert.equal(hire({ holder: R, workers: 8, allowance_bps: 10 }), "worker_cap");
	assert.deepEqual([managerTitle(V), managerTitle(R)], ["gm", "research_lead"]);
	// A hire's tier is the highest its task types name.
	assert.equal(tierOf(["fast", "strong", "small"]), "strong");
});

test("Unit: with no director, a GM's request beyond its allowance routes to the CEO", () => {
	const route = (over: Partial<Parameters<typeof routeRequest>[0]> = {}) => routeRequest({ holder: V, tier: "strong", need_bps: 50, hire: true, workers: 2, layers: layers(), policy, ...over });
	assert.deepEqual(route(), { ok: true, decider: "ceo" });
	assert.deepEqual(route({ need_bps: 0 }), { ok: false, reason: "within_authority" });
	assert.deepEqual(route({ need_bps: 0, tier: "frontier" }), { ok: true, decider: "ceo" });
	assert.deepEqual(route({ workers: 5 }), { ok: false, reason: "worker_cap" });
	assert.deepEqual(route({ holder: R }), { ok: true, decider: "ceo" });
	// Under a director whose pool covers the need, the director decides; a need past the pool goes to the CEO.
	const directed = layers({ directors: [{ director: "role_D", amount_bps: 600 }], ventures: [{ business: "biz_A", pool: "role_D", amount_bps: 400 }] });
	assert.deepEqual(route({ layers: directed, need_bps: 200 }), { ok: true, decider: "director" });
	assert.deepEqual(route({ layers: directed, need_bps: 201 }), { ok: true, decider: "ceo" });
	assert.deepEqual(route({ layers: directed, need_bps: 10, tier: "frontier" }), { ok: true, decider: "ceo" });
});

test("Unit: a request for more credit than the route holds routes to the owner as a policy change", () => {
	const route = (need_bps: number) => routeRequest({ holder: V, tier: "strong", need_bps, hire: false, workers: 2, layers: layers(), policy });
	assert.deepEqual(route(1750 - 400), { ok: true, decider: "ceo" });
	assert.deepEqual(route(1750 - 400 + 1), { ok: true, decider: "owner" });
	assert.deepEqual(raise("owner", 2000), { ok: false, reason: "policy_change" });
});

test("an approval raises the holder from its pool, and is refused once the pool no longer holds it", () => {
	assert.deepEqual(raise("ceo", 750), { ok: true, value: { need_bps: 750, holder_to: 1150, director: null } });
	assert.deepEqual(raise("ceo", 751), { ok: false, reason: "pool_short" });
	const directed = layers({ directors: [{ director: "role_D", amount_bps: 600 }], ventures: [{ business: "biz_A", pool: "role_D", amount_bps: 400 }] });
	assert.deepEqual(raise("director", 200, directed), { ok: true, value: { need_bps: 200, holder_to: 600, director: null } });
	assert.deepEqual(raise("director", 201, directed), { ok: false, reason: "pool_short" });
	// The CEO tops the director's pool up by what it lacks.
	assert.deepEqual(raise("ceo", 300, directed), { ok: true, value: { need_bps: 300, holder_to: 700, director: { director: "role_D", to: 700 } } });
});

test("an approved hire needs what the holder lacks now: more than approved is refused, less raises less", () => {
	// The venture has 100 unassigned. A 300 hire filed when it had none needs 200 now.
	const hire = (allowance_bps: number, need_bps: number) => raiseFor({ decider: "ceo", terms: { act: "hire", holder: V, allowance_bps, need_bps }, layers: layers() });
	assert.deepEqual(hire(300, 300), { ok: true, value: { need_bps: 200, holder_to: 600, director: null } });
	assert.deepEqual(hire(300, 200), { ok: true, value: { need_bps: 200, holder_to: 600, director: null } });
	assert.deepEqual(hire(300, 199), { ok: false, reason: "over_allowance" });
	assert.deepEqual(hire(100, 0), { ok: true, value: { need_bps: 0, holder_to: 400, director: null } });
});

test("allocations: the CEO sets pools and allowances inside its unassigned pool, never below what is assigned", () => {
	const a = (over: Partial<Parameters<typeof assignRefusal>[0]> = {}) => assignRefusal({ by: "ceo", role: "role_C", target: { kind: "venture", business: "biz_A", pool: null }, amount_bps: 500, layers: layers(), ...over });
	assert.equal(a(), null);
	assert.equal(a({ amount_bps: 400 + 750 }), null);
	assert.equal(a({ amount_bps: 400 + 751 }), "over_pool");
	assert.equal(a({ amount_bps: 299 }), "below_assigned");
	assert.equal(a({ by: "gm" }), "not_allocator");
	const directed = layers({ directors: [{ director: "role_D", amount_bps: 600 }], ventures: [{ business: "biz_A", pool: "role_D", amount_bps: 400 }] });
	const d = (role: string, amount_bps: number) => assignRefusal({ by: "director", role, target: { kind: "venture", business: "biz_A", pool: "role_D" }, amount_bps, layers: directed });
	assert.equal(d("role_D", 600), null);
	assert.equal(d("role_D", 601), "over_pool");
	assert.equal(d("role_E", 500), "not_allocator");
	// Only the CEO puts a venture in a director's pool, and the venture keeps it.
	const join = (by: "ceo" | "director", business: string, pool: string | null) => assignRefusal({ by, role: "role_D", target: { kind: "venture", business, pool }, amount_bps: 100, layers: directed });
	assert.equal(join("director", "biz_B", "role_D"), "not_allocator");
	assert.equal(join("ceo", "biz_B", "role_D"), null);
	assert.equal(join("ceo", "biz_A", null), "pool_fixed");
	assert.equal(join("ceo", "biz_A", "role_E"), "pool_fixed");
});

test("the worker lifecycle is the transition table of 03, and retired is terminal", () => {
	assert.deepEqual(checkLifecycle(workerLifecycle), []);
	// Each row of 03's table, with its From states and its triggers split out, is one row here.
	const doc = readFileSync(new URL("../../../docs/spec/03-domain-model.md", import.meta.url), "utf8");
	const section = doc.slice(doc.indexOf("## Worker lifecycle"), doc.indexOf("## Task lifecycle"));
	const table = [...section.matchAll(/^\| (none|`[^|]+) \| ([^|]+) \| `(\w+)` \|/gm)].flatMap(([, from, trigger, to]) =>
		from!.split(", ").flatMap((f) => trigger!.split(/, or |, /).map((g) => `${f.replaceAll("`", "")} | ${g} | ${to}`)),
	);
	assert.deepEqual(workerLifecycle.rows.map((r) => `${r.from} | ${r.guard} | ${r.to}`).sort(), table.sort());
	assert.equal(nextWorkerState("active", "idle"), "retired");
	assert.equal(nextWorkerState("paused", "allowance_raised"), "active");
	assert.equal(nextWorkerState("retired", "hired"), null);
	assert.equal(nextWorkerState("retired", "cycle_reset"), null);
});

test("Unit: a worker with no task for 14 days is idle, by elapsed time on control's clock", () => {
	const t0 = Date.parse("2026-03-01T12:00:00.000Z");
	assert.equal(isIdle({ open_tasks: 0, last_task: t0 }, t0 + 14 * DAY_MS - 1, 14), false);
	assert.equal(isIdle({ open_tasks: 0, last_task: t0 }, t0 + 14 * DAY_MS, 14), true);
	// Across the March daylight saving change in New York the rule still counts 14 * 24 hours.
	assert.equal(isIdle({ open_tasks: 1, last_task: t0 }, t0 + 30 * DAY_MS, 14), false);
});

test("G-38: the Controller's input has a snapshot, a recommendation and a reason, and nothing else", () => {
	assert.equal(parseInput({ facts: {}, recommendation: "approve", reason: "fits the week" }).ok, true);
	assert.equal(parseInput({ facts: {}, recommendation: "maybe", reason: "x" }).ok, false);
	assert.equal(parseInput({ facts: {}, recommendation: "approve", reason: "x", decide: true }).ok, false);
	assert.equal(forecastBps(1000, Date.parse("2026-12-08T00:00:00Z"), Date.parse("2026-12-04T12:00:00Z")), 2000);
	assert.equal(forecastBps(1000, null, 0), 1000);
});
