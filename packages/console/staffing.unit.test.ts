// The Staffing page's rendering without a database: its empty states, and a policy in force that carries no staffing
// section, so no rule or share is stated that the policy does not hold.
import assert from "node:assert/strict";
import { test } from "node:test";
import { staffingPage } from "./staffing.ts";

test("with nothing assigned, hired or requested, each section says what lands there", () => {
	const { html } = staffingPage({ allowances: [], workers: [], requests: [] }, null);
	assert.match(html, /No allowance is assigned yet\. The CEO assigns each venture and department/);
	assert.match(html, /No worker is hired yet\./);
	assert.match(html, /No staffing request is waiting\./);
	assert.doesNotMatch(html, /Workers may use|<table/);
});

test("without the staffing section in the policy, the CEO pool's share and what is left of it read as unknown", () => {
	const { html } = staffingPage({ allowances: [{ route: "claude-a", holder: "department", name: "Finance department", pool: null, amountBps: 600, assignedBps: 0, workers: 0 }], workers: [], requests: [] }, null);
	assert.match(html, /<tr class="pool"><td class="name">CEO pool <span class="sub">the route's Workers share<\/span><\/td><td class="n amount"><strong>–<\/strong>/);
	assert.match(html, /6\.00% <span class="sub">to 1 holder<\/span><\/td><td class="n left">–/);
});
