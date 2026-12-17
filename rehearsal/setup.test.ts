// The night's fixed inputs: the rehearsal policy is the launch policy with only the dispute window shortened, and the
// customers' script does each thing the spec's rehearsal lists.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CUSTOMERS, customer, SCRIPT } from "./customers.ts";
import { DISPUTE_DAYS, FILE, rehearsalPolicy } from "./policy.ts";

test("policy.json is the launch policy with a 7-day dispute window, and nothing else changed", () => {
	const launch = JSON.parse(readFileSync(new URL("../spec/treasury/policy.launch.json", import.meta.url), "utf8"));
	const rehearsal: { holdbacks: Record<string, unknown> } = JSON.parse(readFileSync(FILE, "utf8"));
	assert.deepEqual(rehearsal, rehearsalPolicy(), "policy.json is stale: run node rehearsal/policy.ts --write");
	assert.equal(DISPUTE_DAYS, 7);
	assert.deepEqual({ ...rehearsal, holdbacks: { ...rehearsal.holdbacks, dispute_days: launch.holdbacks.dispute_days } }, launch);
});

test("the customers sign up, pay, ask, request a refund, cancel and open one dispute, in day order", () => {
	assert.deepEqual([...new Set(SCRIPT.map((s) => s.act.kind))].sort(), ["ask", "cancel", "confirm", "dispute", "pay", "refund_request", "signup"]);
	assert.equal(SCRIPT.filter((s) => s.act.kind === "dispute").length, 1);
	assert.deepEqual(SCRIPT.map((s) => s.day), [...SCRIPT.map((s) => s.day)].sort((a, b) => a - b));
	for (const s of SCRIPT) assert.ok(customer(s.customer));
	for (const c of CUSTOMERS) assert.match(c.email, /@customers\.example\.com$/);
});
