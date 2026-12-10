// Build plan PR-12c's rules without a database: the layered allowances, who decides a request, the caps, the worker
// lifecycle and the idle clock. The database tests in packages/control/staffing run the same rules through control.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkLifecycle } from "../lifecycle/lifecycle.ts";
import { assignRefusal, DAY_MS, forecastBps, type Holder, hireRefusal, isIdle, managerTitle, type Layers, nextWorkerState, parseInput, parsePolicy, poolOf, raiseFor, routeRequest, tierOf, unassigned, workerLifecycle } from "./staffing.ts";

const operating = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const parsed = parsePolicy(operating);
const { staffing: policy, workers_share_bps } = parsed.ok ? parsed.value : assert.fail(parsed.errors.join("; "));
const V: Holder = { kind: "venture", business: "biz_A" };
const R: Holder = { kind: "department", department: "research" };

// One route: the launch share, a 400 bps venture allowance with 300 assigned to two workers.
const layers = (over: Partial<Layers> = {}): Layers => ({
	route: "claude-a",
	share_bps: workers_share_bps,
	directors: [],
	ventures: [{ business: "biz_A", pool: null, amount_bps: 400 }],
	departments: [{ department: "research", amount_bps: 600 }],
	workers: [
		{ role: "role_1", holder: V, allowance_bps: 200 },
		{ role: "role_2", holder: V, allowance_bps: 100 },
	],
	supervisors: [],
	...over,
});
const hire = (over: Partial<Parameters<typeof hireRefusal>[0]> = {}) => hireRefusal({ holder: V, tier: "strong", allowance_bps: 100, workers: 2, layers: layers(), policy, ...over });
// An approval of an allowance request for `need_bps` more.
// The request names the pool director it was filed under: the venture's pool in `l`, unless `director` is given.
const raise = (decider: "director" | "ceo" | "owner", need_bps: number, l = layers(), director = poolOf(l, "biz_A")) => raiseFor({ decider, terms: { act: "allowance", holder: V, allowance_bps: need_bps, need_bps, director }, layers: l });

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
	// A request filed under another pool than the venture's now is refused, whoever decides it; the owner's policy change
	// moves no pool.
	assert.deepEqual(raise("director", 10, directed, "role_E"), { ok: false, reason: "pool_moved" });
	assert.deepEqual(raise("ceo", 10, directed, null), { ok: false, reason: "pool_moved" });
	assert.deepEqual(raise("ceo", 10, layers(), "role_D"), { ok: false, reason: "pool_moved" });
	assert.deepEqual(raise("owner", 10, directed, null), { ok: false, reason: "policy_change" });
});

test("an approved hire needs what the holder lacks now: more than approved is refused, less raises less", () => {
	// The venture has 100 unassigned. A 300 hire filed when it had none needs 200 now.
	const hire = (allowance_bps: number, need_bps: number) => raiseFor({ decider: "ceo", terms: { act: "hire", holder: V, allowance_bps, need_bps, director: null }, layers: layers() });
	assert.deepEqual(hire(300, 300), { ok: true, value: { need_bps: 200, holder_to: 600, director: null } });
	assert.deepEqual(hire(300, 200), { ok: true, value: { need_bps: 200, holder_to: 600, director: null } });
	assert.deepEqual(hire(300, 199), { ok: false, reason: "over_allowance" });
	assert.deepEqual(hire(100, 0), { ok: true, value: { need_bps: 0, holder_to: 400, director: null } });
});

test("allocations: the CEO sets pools and allowances inside its unassigned pool, never below what is assigned", () => {
	const a = (over: Partial<Parameters<typeof assignRefusal>[0]> = {}) => assignRefusal({ by: "ceo", role: "role_C", target: { kind: "venture", business: "biz_A", pool: null }, amount_bps: 500, layers: layers(), elsewhere: [], ...over });
	assert.equal(a(), null);
	assert.equal(a({ amount_bps: 400 + 750 }), null);
	assert.equal(a({ amount_bps: 400 + 751 }), "over_pool");
	assert.equal(a({ amount_bps: 299 }), "below_assigned");
	assert.equal(a({ by: "gm" }), "not_allocator");
	const directed = layers({ directors: [{ director: "role_D", amount_bps: 600 }], ventures: [{ business: "biz_A", pool: "role_D", amount_bps: 400 }] });
	const d = (role: string, amount_bps: number) => assignRefusal({ by: "director", role, target: { kind: "venture", business: "biz_A", pool: "role_D" }, amount_bps, layers: directed, elsewhere: [] });
	assert.equal(d("role_D", 600), null);
	assert.equal(d("role_D", 601), "over_pool");
	assert.equal(d("role_E", 500), "not_allocator");
	// Only the CEO puts a venture in a director's pool, moves it to another, or takes it back to the CEO pool, and the
	// venture brings its whole allowance: biz_A's 400 fits role_E's empty 400 pool, and not a 399 one.
	const pools = (e: number) => layers({ directors: [{ director: "role_D", amount_bps: 600 }, { director: "role_E", amount_bps: e }], ventures: [{ business: "biz_A", pool: "role_D", amount_bps: 400 }] });
	const join = (by: "ceo" | "director", business: string, pool: string | null, l = directed, elsewhere: Layers[] = []) => assignRefusal({ by, role: "role_D", target: { kind: "venture", business, pool }, amount_bps: business === "biz_A" ? 400 : 100, layers: l, elsewhere });
	assert.equal(join("director", "biz_B", "role_D"), "not_allocator");
	assert.equal(join("ceo", "biz_B", "role_D"), null);
	assert.equal(join("director", "biz_A", null), "not_allocator");
	assert.equal(join("ceo", "biz_A", null), null);
	assert.equal(join("ceo", "biz_A", "role_E", pools(400)), null);
	assert.equal(join("ceo", "biz_A", "role_E", pools(399)), "over_pool");
	// A venture has one supervisor, so a move is one act over every route it holds: its 300 on a second route must fit
	// role_E's pool there too, and a director moves it on none.
	const second = (e: number, pool: string | null = "role_D", share_bps = workers_share_bps) => layers({ route: "claude-b", share_bps, directors: [{ director: "role_D", amount_bps: 300 }, { director: "role_E", amount_bps: e }], ventures: [{ business: "biz_A", pool, amount_bps: 300 }], departments: [], workers: [] });
	assert.equal(join("ceo", "biz_A", "role_E", pools(400), [second(300)]), null);
	assert.equal(join("ceo", "biz_A", "role_E", pools(400), [second(299)]), "over_pool");
	// Back to the CEO pool, which the second route's 300 has to fit too: a CEO pool of 300 there is all its directors'.
	assert.equal(join("ceo", "biz_A", null, directed, [second(0, "role_D", 300)]), "over_pool");
	// On a third route the venture's 300 must fit as well, though the second route fits: role_E's pool there, then the CEO's.
	const third = (...a: Parameters<typeof second>) => ({ ...second(...a), route: "claude-c" });
	assert.equal(join("ceo", "biz_A", "role_E", pools(400), [second(300), third(300)]), null);
	assert.equal(join("ceo", "biz_A", "role_E", pools(400), [second(300), third(299)]), "over_pool");
	assert.equal(join("ceo", "biz_A", null, directed, [second(0), third(0, "role_D", 600)]), null);
	assert.equal(join("ceo", "biz_A", null, directed, [second(0), third(0, "role_D", 599)]), "over_pool");
	// A route already in the pool it joins moves nothing there, and a route in another pool is a move, even when the one
	// named is not, so only the CEO makes it. (A venture sits in a director's pool and the CEO pool only by a direct write.)
	assert.equal(join("ceo", "biz_A", null, directed, [second(0, null, 300)]), null);
	assert.equal(join("director", "biz_A", "role_D", directed, [second(0, null)]), "not_allocator");
	// On a route where it holds nothing, a supervised venture is in its director's pool: role_D sets it there, inside its
	// pool, with no move, and naming another pool there is the CEO's move of the whole venture.
	const fresh = layers({ directors: [{ director: "role_D", amount_bps: 600 }, { director: "role_E", amount_bps: 600 }], ventures: [], workers: [], supervisors: [{ business: "biz_A", director: "role_D" }] });
	assert.equal(poolOf(fresh, "biz_A"), "role_D");
	assert.equal(poolOf(fresh, "biz_B"), null);
	assert.equal(join("director", "biz_A", "role_D", fresh, [second(0)]), null);
	assert.equal(join("director", "biz_A", "role_E", fresh, [second(300)]), "not_allocator");
	assert.equal(join("ceo", "biz_A", "role_E", fresh, [second(300)]), null);
});

test("one supervisor: a supervised venture's request on a route where it holds nothing goes to its director, and the approval raises it from that director's pool", () => {
	const fresh = layers({ directors: [{ director: "role_D", amount_bps: 300 }], ventures: [], workers: [], supervisors: [{ business: "biz_A", director: "role_D" }] });
	const route = (need_bps: number) => routeRequest({ holder: V, tier: null, need_bps, hire: false, workers: 0, layers: fresh, policy });
	assert.deepEqual(route(300), { ok: true, decider: "director" });
	assert.deepEqual(route(301), { ok: true, decider: "ceo" });
	assert.deepEqual(raise("director", 300, fresh), { ok: true, value: { need_bps: 300, holder_to: 300, director: null } });
	assert.deepEqual(raise("ceo", 350, fresh), { ok: true, value: { need_bps: 350, holder_to: 350, director: { director: "role_D", to: 350 } } });
	// Filed in the CEO pool before the CEO put the venture in role_D's pool elsewhere, it is refused as moved.
	assert.deepEqual(raise("ceo", 10, fresh, null), { ok: false, reason: "pool_moved" });
});

test("the worker lifecycle is the transition table of 03, and retired is terminal", () => {
	assert.deepEqual(checkLifecycle(workerLifecycle), []);
	// Each row of 03's table, with its From states and its triggers split out, is one row here, with its Who: one for
	// every trigger, or one per trigger in order when a row names as many.
	const doc = readFileSync(new URL("../../../docs/spec/03-domain-model.md", import.meta.url), "utf8");
	const section = doc.slice(doc.indexOf("## Worker lifecycle"), doc.indexOf("## Task lifecycle"));
	const plain = (s: string) => s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replaceAll("`", "");
	const table = [...section.matchAll(/^\| (none|`[^|]+) \| ([^|]+) \| `(\w+)` \| ([^|]+) \|/gm)].flatMap(([, from, trigger, to, who]) => {
		const triggers = trigger!.split(/, or |, /);
		const whos = who!.split(", or ").map(plain);
		return from!.split(", ").flatMap((f) => triggers.map((g, i) => `${plain(f)} | ${g} | ${to} | ${whos.length === triggers.length ? whos[i] : whos.join(", or ")}`));
	});
	assert.deepEqual(workerLifecycle.rows.map((r) => `${r.from} | ${r.guard} | ${r.to} | ${r.actor}`).sort(), table.sort());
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
