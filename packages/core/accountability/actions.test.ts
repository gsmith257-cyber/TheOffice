import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Action, checkAction, type Held, parseAction, step } from "./actions.ts";
import type { Finding, Org, Policy } from "./followups.ts";

const p: Policy & { manager_review_lapses_per_month: number } = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8")).accountability;
const t = (h: number) => new Date(Date.parse("2026-12-07T00:00:00Z") + h * 3_600_000).toISOString();
const launch: Org = { gmOf: { "biz-1": "gm-1" }, directorOf: { "biz-1": null }, deptLead: { research: "research-lead" }, ceo: "ceo", owner: "owner" };
const withDirector: Org = { ...launch, directorOf: { "biz-1": "dir-1" } };
const held = (over: Partial<Held> = {}): Held => ({
	id: "fup-1", kind: "stalled", item: "task-1", accountable: "gm-1", level: 0, openedAt: t(0), dueAt: t(24), acted: false, priority: "P1", source: "task", actedUntil: null, actedAtLevel: false, answered: false, held: false, ...over,
});
const stalled: Finding = { kind: "stalled", item: "task-1", accountable: "gm-1", priority: "P1" };
const task = { created: t(-10), deadline: t(0), original: t(0) };
const act = (a: unknown) => {
	const r = parseAction(a);
	assert.ok(r.ok, JSON.stringify(r));
	return r.value as Action;
};
const ctx = (over: Partial<Parameters<typeof checkAction>[2]> = {}) => ({ by: "gm-1", org: launch, p, now: t(2), item: task, extensions: 0, plan: null, ...over });
let n = 0;
const ids = () => `fup-new-${++n}`;

test("a comment is no action: it is refused, records nothing, and the follow-up escalates at its due time", () => {
	const comment = parseAction({ action: "comment", text: "looking into it" });
	assert.equal(comment.ok, false);
	assert.equal((comment as { reason?: string }).reason, "not_an_action");
	assert.equal((parseAction("on it") as { reason?: string }).reason, "not_an_action");
	const s = step({ findings: [stalled], open: [held()], history: [], lapses: new Map() }, launch, p, t(25), ids);
	assert.deepEqual(s.close, []);
	assert.deepEqual(s.escalate.map((e) => [e.to.accountable, e.lapsed]), [["ceo", true]]);
});

test("each typed action parses, and a malformed one is refused bad_action", () => {
	for (const a of [
		{ action: "assign", worker: "role-w" },
		{ action: "hire", request: "stf-1" },
		{ action: "unblock", input: "dec-1", note: "the approval it waited on" },
		{ action: "replan", tasks: ["task-2"] },
		{ action: "replan", cancel: "the customer withdrew" },
		{ action: "extend", deadline: t(5) },
		{ action: "recovery_plan", cause: "ads paused", steps: [{ what: "restart ads", owner: "gm-1", by: t(48) }], forecast: t(400) },
		{ action: "accept", plan: 1 },
		{ action: "escalate", reason: "needs more allowance than I hold" },
	])
		assert.equal(parseAction(a).ok, true, JSON.stringify(a));
	for (const a of [{ action: "replan", tasks: [] }, { action: "extend", deadline: "soon" }, { action: "recovery_plan", cause: "x", steps: [], forecast: t(1) }, { action: "escalate", reason: " " }])
		assert.equal((parseAction(a) as { reason?: string }).reason, "bad_action", JSON.stringify(a));
});

test("extend moves the deadline once, later and by no more than the work's original length; a second extension needs the role above", () => {
	const ext = (h: number) => act({ action: "extend", deadline: t(h) });
	assert.deepEqual(checkAction(held(), ext(10), ctx()), { ok: true, until: t(10), acts: true, handUp: null });
	assert.equal((checkAction(held(), ext(11), ctx()) as { reason: string }).reason, "too_long");
	assert.equal((checkAction(held(), ext(0), ctx()) as { reason: string }).reason, "not_later");
	assert.equal((checkAction(held(), ext(5), ctx({ extensions: 1 })) as { reason: string }).reason, "second_extension");
	assert.equal((checkAction(held(), ext(5), ctx({ extensions: 1, by: "research-lead" })) as { reason: string }).reason, "not_accountable", "a stranger is no actor, first");
	assert.equal(checkAction(held(), ext(5), ctx({ extensions: 1, by: "ceo" })).ok, true);
	// The original length stays the bound after a first extension moved the deadline.
	assert.equal((checkAction(held(), ext(21), ctx({ extensions: 1, by: "ceo", item: { ...task, deadline: t(10) } })) as { reason: string }).reason, "too_long");
});

test("the holder or the role above acts; a recovery plan acts only once the role above accepts it", () => {
	const kr = held({ kind: "objective_at_risk", item: "kr-1", source: "key_result", priority: "P2" });
	const plan = act({ action: "recovery_plan", cause: "ads paused", steps: [{ what: "restart ads", owner: "gm-1", by: t(48) }], forecast: t(400) });
	const item = { created: t(0), deadline: t(400), original: t(400) };
	assert.deepEqual(checkAction(kr, plan, ctx({ item })), { ok: true, until: null, acts: false, handUp: null });
	assert.equal((checkAction(kr, act({ action: "accept", plan: 1 }), ctx({ item, plan: { accepted: false } })) as { reason: string }).reason, "not_role_above");
	assert.deepEqual(checkAction(kr, act({ action: "accept", plan: 1 }), ctx({ item, by: "ceo", plan: { accepted: false } })), { ok: true, until: t(400), acts: true, handUp: null });
	assert.equal((checkAction(kr, act({ action: "accept", plan: 1 }), ctx({ item, by: "ceo", plan: null })) as { reason: string }).reason, "no_plan");
	assert.equal((checkAction(held(), act({ action: "unblock", input: "dec-1", note: "approved" }), ctx({ by: "research-lead" })) as { reason: string }).reason, "not_accountable");
	assert.equal((checkAction(kr, act({ action: "assign", worker: "role-w" }), ctx()) as { reason: string }).reason, "wrong_item");
	assert.deepEqual(checkAction(held(), act({ action: "assign", worker: "role-w" }), ctx()), { ok: true, until: t(26), acts: true, handUp: null });
});

test("escalate hands the follow-up up at once and counts as acting; only its holder escalates, and the owner has nothing above", () => {
	const r = checkAction(held(), act({ action: "escalate", reason: "needs a hire beyond my allowance" }), ctx({ org: withDirector }));
	assert.ok(r.ok);
	assert.deepEqual([r.handUp?.accountable, r.handUp?.level, r.handUp?.dueAt, r.acts], ["dir-1", 1, t(26), true]);
	assert.equal((checkAction(held(), act({ action: "escalate", reason: "x" }), ctx({ org: withDirector, by: "dir-1" })) as { reason: string }).reason, "not_accountable", "the role above acts on the work itself");
	assert.equal((checkAction(held({ accountable: "owner", level: 2 }), act({ action: "escalate", reason: "x" }), ctx({ by: "owner" })) as { reason: string }).reason, "at_owner");
});

test("an action holds off escalation until its own deadline; then the follow-up climbs, and that is no lapse", () => {
	const acted = held({ actedUntil: t(30), actedAtLevel: true });
	assert.deepEqual(step({ findings: [stalled], open: [acted], history: [], lapses: new Map() }, launch, p, t(29), ids).escalate, []);
	assert.deepEqual(step({ findings: [stalled], open: [acted], history: [], lapses: new Map() }, launch, p, t(31), ids).escalate.map((e) => [e.to.accountable, e.lapsed]), [["ceo", false]]);
});

test("a follow-up closes only through a typed action: the pass after one closes it once its condition clears, and a hire waits for the worker's claim", () => {
	const quiet = step({ findings: [], open: [held()], history: [], lapses: new Map() }, launch, p, t(2), ids);
	assert.deepEqual([quiet.close, quiet.escalate], [[], []], "its condition cleared with no action: it stays open");
	const late = step({ findings: [], open: [held()], history: [], lapses: new Map() }, launch, p, t(25), ids);
	assert.deepEqual(late.escalate.map((e) => [e.to.accountable, e.lapsed]), [["ceo", true]], "and climbs at its due time as a lapse");
	const answered = held({ answered: true, actedUntil: t(26), actedAtLevel: true });
	assert.deepEqual(step({ findings: [], open: [answered], history: [], lapses: new Map() }, launch, p, t(2), ids).close.map((f) => f.id), ["fup-1"]);
	// An action at a lower level still answers it: the role above that inherits it closes nothing new.
	assert.deepEqual(step({ findings: [], open: [held({ answered: true, accountable: "ceo", level: 1 })], history: [], lapses: new Map() }, launch, p, t(30), ids).close.map((f) => f.id), ["fup-1"]);
	assert.deepEqual(step({ findings: [stalled], open: [answered], history: [], lapses: new Map() }, launch, p, t(2), ids).close, [], "its condition holds: it stays open");
	const hired = held({ answered: true, held: true, actedUntil: t(26), actedAtLevel: true });
	const s = step({ findings: [], open: [hired], history: [], lapses: new Map() }, launch, p, t(2), ids);
	assert.deepEqual([s.close, s.open, s.escalate], [[], [], []]);
});

test("one follow-up per item: a finding on an item with an open follow-up opens nothing", () => {
	const s = step({ findings: [stalled, { ...stalled, kind: "unassigned" }], open: [held()], history: [], lapses: new Map() }, launch, p, t(2), ids);
	assert.deepEqual(s.open, []);
	const fresh = step({ findings: [stalled], open: [], history: [], lapses: new Map() }, launch, p, t(2), ids);
	assert.deepEqual(fresh.open.map((f) => [f.item, f.accountable, f.level, f.dueAt, f.source, f.priority]), [["task-1", "gm-1", 0, t(26), "task", "P1"]]);
});

test("a fixture GM ignores a stalled task: with no director it reaches the CEO, then the owner, and there it stops climbing", () => {
	const s1 = step({ findings: [stalled], open: [], history: [], lapses: new Map() }, launch, p, t(0), ids);
	const fu = s1.open[0]!;
	const asHeld = (f: typeof fu): Held => ({ ...f, actedUntil: null, actedAtLevel: false, answered: false, held: false });
	const s2 = step({ findings: [stalled], open: [asHeld(fu)], history: [], lapses: new Map() }, launch, p, t(25), ids);
	assert.deepEqual(s2.escalate.map((e) => e.to.accountable), ["ceo"]);
	const s3 = step({ findings: [stalled], open: [asHeld({ ...fu, ...s2.escalate[0]!.to })], history: [], lapses: new Map() }, launch, p, t(50), ids);
	assert.deepEqual(s3.escalate.map((e) => [e.from.accountable, e.to.accountable]), [["ceo", "owner"]]);
	const s4 = step({ findings: [stalled], open: [asHeld({ ...fu, ...s3.escalate[0]!.to })], history: [], lapses: new Map() }, launch, p, t(100), ids);
	assert.deepEqual(s4.escalate, []);
});

test("G-63: the fourth lapse of a manager in a month opens one review by the role above, and the third and fifth open none", () => {
	const lapse = (before: number, org = launch, who = "gm-1") => step({ findings: [stalled], open: [held({ accountable: who })], history: [], lapses: new Map([[who, before]]) }, org, p, t(25), ids).review;
	assert.equal(p.manager_review_lapses_per_month, 3);
	assert.deepEqual(lapse(2), []);
	assert.deepEqual(lapse(3), [{ manager: "gm-1", reviewer: "ceo", lapses: 4 }]);
	assert.deepEqual(lapse(4), []);
	assert.deepEqual(lapse(3, withDirector), [{ manager: "gm-1", reviewer: "dir-1", lapses: 4 }]);
	assert.deepEqual(lapse(3, launch, "ceo"), [{ manager: "ceo", reviewer: "owner", lapses: 4 }]);
	// An acted-on follow-up that climbs after its action's deadline is no lapse.
	assert.deepEqual(step({ findings: [stalled], open: [held({ actedUntil: t(24.5), actedAtLevel: true })], history: [], lapses: new Map([["gm-1", 3]]) }, launch, p, t(25), ids).review, []);
});
