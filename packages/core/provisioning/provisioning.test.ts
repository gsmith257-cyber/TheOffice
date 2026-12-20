// Build plan PR-12g, the pure rules: node --test packages/core/provisioning/provisioning.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BROKEN } from "../../../spec/provisioning/broken.ts";
import { accountReaders } from "../connector/account.ts";
import { exceptionsOf } from "./license.ts";
import { check, itemKind, type Limits, nextSteps, parsePlan, type ProvisioningPlan, type StepState, teardownOrder } from "./plan.ts";
import { addMonths, LIFECYCLE, noticeDeadline, type Registered, review, SUBSCRIPTION_STATES, transition } from "./subscription.ts";

const read = (p: string) => JSON.parse(readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8"));
const operating = read("spec/policy/operating.launch.json");
const limits: Limits = {
	forecast_horizon_months: read("spec/treasury/policy.launch.json").forecast_horizon_months,
	max_owner_minutes_per_launch: operating.provisioning.max_owner_minutes_per_launch,
	self_hosted_idle_minutes_before_stop: operating.provisioning.self_hosted_idle_minutes_before_stop,
	self_hosted_security_patch_days: operating.provisioning.self_hosted_security_patch_days,
	// The registry's account readers, and the example's data provider, whose connector the example plan assumes.
	account_readers: [...accountReaders(), "data-api"],
};
const plans = { example: read("spec/provisioning/example.json") as ProvisioningPlan, gitlab: read("spec/provisioning/company-gitlab.json") as ProvisioningPlan };
const parsed = (raw: unknown): ProvisioningPlan => {
	const p = parsePlan(raw);
	return p.ok ? p.value : assert.fail(p.errors.join("; "));
};

test("both example plans parse and pass", () => {
	for (const p of Object.values(plans)) assert.deepEqual(check(parsed(p), limits), []);
});

test("each broken plan parses and is refused with the model's code", () => {
	for (const b of BROKEN) {
		const p = structuredClone(plans[b.base]);
		b.mutate(p);
		assert.ok(check(parsed(p), limits).some((x) => x.code === b.code), b.name);
	}
});

test("a plan of the wrong shape is refused before the checks", () => {
	assert.equal(parsePlan("plan").ok, false);
	const noNeeds = structuredClone(plans.example) as unknown as { steps: Record<string, unknown>[] };
	delete noNeeds.steps[0]!.needs;
	const p = parsePlan(noNeeds);
	assert.deepEqual(p.ok ? [] : p.errors, ["steps[0].needs is not a list of step ids"]);
	const badPacket = structuredClone(plans.example);
	(badPacket.steps.find((s) => s.id === "mailbox")!.packet as unknown as Record<string, unknown>).steps = "sign up";
	assert.equal(parsePlan(badPacket).ok, false);
});

test("only hosting, domains and mailboxes renew with nobody deciding", () => {
	const p = structuredClone(plans.example);
	p.steps.find((s) => s.id === "domain")!.on_no_decision = "renew";
	p.steps.find((s) => s.id === "app")!.on_no_decision = "renew";
	assert.deepEqual(check(p, limits), []);
	p.steps.find((s) => s.id === "data_plan")!.on_no_decision = "renew";
	assert.deepEqual(check(p, limits), [{ step: "data_plan", code: "renew_not_allowed" }]);
	assert.deepEqual(plans.example.steps.map((s) => [s.id, itemKind(s)]).filter(([, k]) => k), [["runner", "hosting"], ["app", "hosting"], ["db", "hosting"], ["domain", "domain"], ["dns", "hosting"], ["data_plan", "license"]]);
});

test("steps start once their needs are done, and owner exceptions open together", () => {
	const p = plans.example;
	const state = new Map<string, StepState>();
	assert.deepEqual(nextSteps(p, state), { ready: ["repo", "db", "domain", "checkout"], exceptions: ["mailbox", "data_account"], blocked: [] });
	// An owner exception that needs another step holds the whole batch until that step is done.
	const waits = structuredClone(p);
	waits.steps.find((s) => s.id === "mailbox")!.needs = ["dns"];
	assert.deepEqual(nextSteps(waits, state).exceptions, []);
	for (const id of ["domain", "dns"]) state.set(id, "done");
	assert.deepEqual(nextSteps(waits, state).exceptions, ["mailbox", "data_account"]);
	// A failed step blocks what needs it, and those after it, and nothing else.
	const failed = new Map<string, StepState>([["repo", "done"], ["app", "failed"], ["dns", "done"], ["checkout", "done"]]);
	const next = nextSteps(p, failed);
	assert.deepEqual(next.blocked, ["checks"]);
	assert.ok(next.ready.includes("runner"));
	assert.deepEqual(nextSteps(p, new Map([...failed, ["checks", "blocked"]])).blocked, []);
});

test("teardown takes every step down after each step that needs it", () => {
	for (const p of Object.values(plans)) {
		const order = teardownOrder(p);
		assert.equal(order.length, p.steps.length);
		for (const s of p.steps) for (const n of s.needs) assert.ok(order.indexOf(n) > order.indexOf(s.id), `${n} after ${s.id}`);
	}
});

test("the lifecycle is the table of 18 and nothing more", () => {
	assert.deepEqual(
		LIFECYCLE.map((r) => `${r.from} ${r.trigger} ${r.to}`),
		["active review_opened renewal_due", "renewal_due renew active", "renewal_due cancel cancelled", "renewal_due deadline_cancel cancelled", "renewal_due deadline_renew active", "active cancel cancelled", "cancelled term_ended ended", "active unbought ended", "renewal_due unbought ended"],
	);
	for (const s of SUBSCRIPTION_STATES) assert.equal(transition(s, "unbought") === "ended", s === "active" || s === "renewal_due");
	for (const s of SUBSCRIPTION_STATES) assert.equal(transition(s, "term_ended") === null, s !== "cancelled");
	assert.equal(transition("ended", "renew"), null);
	assert.equal(transition("active", "deadline_cancel"), null);
	assert.equal(addMonths("2027-01-31", 1), "2027-02-28");
	assert.equal(addMonths("2026-12-11", 12), "2027-12-11");
});

const sub = (over: Partial<Registered> = {}): Registered => ({ id: "sub_a", state: "active", renews_on: "2027-01-11", notice_days: 0, on_no_decision: "cancel", ends_on: null, idle_since: "2027-01-05", cancel_task_open: false, ...over });
const L = { renewal_review_days: operating.provisioning.renewal_review_days, idle_days_before_cancel: operating.provisioning.idle_days_before_cancel };

test("the notice deadline is the notice period before the renewal date, and at least the day before it", () => {
	assert.deepEqual([noticeDeadline("2027-01-11", 0), noticeDeadline("2027-01-11", 1), noticeDeadline("2027-01-11", 30)], ["2027-01-10", "2027-01-10", "2026-12-12"]);
});

test("a review opens renewal_review_days before the notice deadline, and on_no_decision applies the day after the deadline", () => {
	assert.deepEqual(review([sub()], "2026-12-27", L), [{ subscription: "sub_a", act: "open_review", deadline: "2027-01-10" }]);
	assert.deepEqual(review([sub()], "2026-12-26", L), []);
	assert.deepEqual(review([sub({ notice_days: 30 })], "2026-11-28", L), [{ subscription: "sub_a", act: "open_review", deadline: "2026-12-12" }]);
	// A decision counts through the deadline day.
	assert.deepEqual(review([sub({ state: "renewal_due" })], "2027-01-10", L), []);
	assert.deepEqual(review([sub({ state: "renewal_due", notice_days: 30 })], "2026-12-12", L), []);
	assert.deepEqual(review([sub({ state: "renewal_due", notice_days: 30 })], "2026-12-13", L), [{ subscription: "sub_a", act: "no_decision", trigger: "deadline_cancel" }]);
	assert.deepEqual(review([sub({ state: "renewal_due" })], "2027-01-11", L), [{ subscription: "sub_a", act: "no_decision", trigger: "deadline_cancel" }]);
	assert.deepEqual(review([sub({ state: "renewal_due", on_no_decision: "renew" })], "2027-01-11", L), [{ subscription: "sub_a", act: "no_decision", trigger: "deadline_renew" }]);
	assert.deepEqual(review([sub({ state: "cancelled", ends_on: "2027-01-11" })], "2027-01-11", L), [{ subscription: "sub_a", act: "end" }]);
	assert.deepEqual(review([sub({ state: "ended", ends_on: "2027-01-11" })], "2027-03-11", L), []);
});

test("a subscription unused for idle_days_before_cancel gets one cancel task", () => {
	const idle = sub({ renews_on: "2027-06-01", idle_since: "2026-11-01" });
	assert.deepEqual(review([idle], "2026-11-30", L), []);
	assert.deepEqual(review([idle], "2026-12-01", L), [{ subscription: "sub_a", act: "idle_cancel" }]);
	assert.deepEqual(review([{ ...idle, cancel_task_open: true }], "2026-12-01", L), []);
	assert.deepEqual(review([{ ...idle, state: "cancelled", ends_on: "2027-06-01" }], "2026-12-01", L), []);
});

test("only an allowing decision on a license_exception case of the business makes an exception, and a reopening ends it", () => {
	const ev = (type: string, business: string | null, payload: Record<string, unknown>) => ({ type, business, payload });
	const events = [
		ev("case.opened", "biz_a", { case: "c1", reason: "license_exception", dependency: "readline-gpl@2.0.0" }),
		ev("case.opened", "biz_a", { case: "c2", reason: "license_exception", dependency: "blocked@1.0.0" }),
		ev("case.opened", "biz_b", { case: "c3", reason: "license_exception", dependency: "other@1.0.0" }),
		ev("case.opened", "biz_a", { case: "c4", reason: "terms_review", dependency: "terms@1.0.0" }),
		ev("case.opened", "biz_a", { case: "c5", reason: "license_exception", dependency: "reopened@1.0.0" }),
		ev("case.opened", "biz_a", { case: "c6", reason: "license_exception", dependency: "again@1.0.0" }),
		ev("case.decided", "biz_a", { case: "c1", outcome: "allow_with_conditions" }),
		ev("case.decided", "biz_a", { case: "c2", outcome: "block" }),
		ev("case.decided", "biz_b", { case: "c3", outcome: "allow" }),
		ev("case.decided", "biz_a", { case: "c4", outcome: "allow" }),
		ev("case.decided", "biz_a", { case: "c5", outcome: "allow" }),
		ev("case.reopened", "biz_a", { case: "c5" }),
		ev("case.reopened", "biz_a", { case: "c6" }),
		ev("case.decided", "biz_a", { case: "c6", outcome: "allow" }),
	];
	assert.deepEqual(exceptionsOf(events, "biz_a"), ["again@1.0.0", "readline-gpl@2.0.0"]);
	assert.deepEqual(exceptionsOf(events, "biz_b"), ["other@1.0.0"]);
});
