import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Parsed } from "../parse.ts";
import { parseInstant, parseKey } from "./keys.ts";
import { parsePolicy } from "./policy.ts";
import {
	EVENT_TYPES,
	RECHECK_RESULTS,
	REJECTIONS,
	apply,
	checkInvariants,
	derive,
	emptyState,
	parseEvent,
	parseRouteRequest,
	recheck,
	routeApprover,
	type State,
} from "./treasury.ts";

type Step = { event: { type: string }; outcome: string; derived: unknown } | { recheck: unknown; at: unknown; result: string } | { route: unknown; approver: string | null };
type Scenario = { scenario: string; source: string; steps: Step[] };

const vectors = JSON.parse(readFileSync(new URL("../../../spec/treasury/vectors.json", import.meta.url), "utf8")) as { policy: unknown; scenarios: Scenario[] };

const ok = <T>(r: Parsed<T>): T => (r.ok ? r.value : assert.fail(r.errors.join("; ")));
const policy = ok(parsePolicy(vectors.policy));
let replayed = 0;

for (const sc of vectors.scenarios)
	test(`vector: ${sc.scenario}`, () => {
		let s: State = emptyState();
		sc.steps.forEach((step, i) => {
			const where = `${sc.scenario} step ${i + 1}`;
			if ("event" in step) {
				const r = apply(s, policy, ok(parseEvent(step.event)));
				s = r.state;
				assert.equal(r.outcome.kind === "rejected" ? r.outcome.reason : r.outcome.kind, step.outcome, where);
				assert.deepEqual(derive(s, policy), step.derived, where);
				assert.deepEqual(checkInvariants(s, policy), [], where);
			} else if ("recheck" in step) {
				assert.equal(recheck(s, policy, ok(parseKey(step.recheck, "recheck")), ok(parseInstant(step.at, "at"))), step.result, where);
			} else {
				assert.equal(routeApprover(s, policy, ok(parseRouteRequest(step.route))), step.approver, where);
			}
			replayed++;
		});
	});

test("all 324 steps of the 41 scenarios replayed", () => {
	assert.equal(vectors.scenarios.length, 41);
	assert.equal(replayed, 324);
});

test("the vectors cover every event type, rejection and recheck result", () => {
	const steps = vectors.scenarios.flatMap((sc) => sc.steps);
	const types = new Set(steps.flatMap((s) => ("event" in s ? [s.event.type] : [])));
	const results = new Set(steps.flatMap((s) => ("event" in s ? [s.outcome] : "recheck" in s ? [s.result] : [])));
	assert.deepEqual(EVENT_TYPES.filter((t) => !types.has(t)), []);
	assert.deepEqual(REJECTIONS.filter((r) => !results.has(r)), []);
	assert.deepEqual(RECHECK_RESULTS.filter((r) => !results.has(r)), []);
});

for (const [gate, name] of [
	["G-09", "standing authorizations count toward the velocity cap"],
	["G-11", "routing skips inactive roles and the requester"],
	["G-58", "the CEO moves unspent authority between envelopes"],
])
	test(`${gate}: the vector "${name}" is replayed`, () => assert.ok(vectors.scenarios.some((sc) => sc.scenario === name)));
