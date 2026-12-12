// The Staffing page's rendering without a database: its empty states, and an operating policy that does not parse, so no
// rule or share is stated that no policy holds, and the column labels its stacked cells carry at phone width.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Instant } from "../core/treasury/keys.ts";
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
	assert.match(html, /<tr class="pool"><td class="name">CEO pool <span class="sub">the route's Workers share<\/span><\/td><td class="n amount" data-label="Allowance"><strong>–<\/strong>/);
	assert.match(html, /6\.00% <span class="sub">to 1 holder<\/span><\/td><td class="n left" data-label="Unassigned">–/);
});

test("each cell after a row's first names its column, so the stacked cells at phone width keep their labels; the intro has its own class", () => {
	const at = "2026-12-10T09:00:00.000Z" as Instant;
	const { html } = staffingPage(
		{
			allowances: [{ route: "claude-a", holder: "venture", name: "Ledgerline", pool: null, amountBps: 400, assignedBps: 100, workers: 1 }],
			workers: [{ role: "rol_1", holderName: "Ledgerline", skill: "support", tier: "fast", route: "claude-a", allowanceBps: 100, state: "active", hiredAt: at, retiredAt: null, retiredReason: null }],
			requests: [{ id: "stf_1", holderName: "Ledgerline", act: "hire", skill: "support", tier: "frontier", allowanceBps: 200, needBps: 200, route: "claude-a", decider: "ceo", returned: false, approvers: ["ceo"], recommendation: null, filedAt: at }],
		},
		null,
	);
	assert.match(html, /^<p class="meta intro">/);
	const tables = [...html.matchAll(/<table class="(\w+)">([\s\S]*?)<\/table>/g)];
	assert.deepEqual(
		tables.map(([, name]) => name),
		["allowances", "workers", "requests"],
	);
	for (const [, name, body] of tables) {
		const heads = [...body!.matchAll(/<th scope="col"[^>]*>([^<]+)<\/th>/g)].map((m) => m[1]!.replace("&#39;", "'"));
		const rows = [...body!.matchAll(/<tr(?: class="[^"]*")?>(<td[\s\S]*?)<\/tr>/g)];
		assert.ok(rows.length > 0, name);
		for (const [, row] of rows) assert.deepEqual([...row!.matchAll(/<td class="[^"]*"(?: data-label="([^"]+)")?>/g)].map((m) => m[1]?.replace("&#39;", "'")), [undefined, ...heads.slice(1)], `${name}: ${row}`);
	}
	assert.doesNotMatch(html, /class="label"/);
});
