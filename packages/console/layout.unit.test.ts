// The console's layout at phone width, from its stylesheet and its pages' markup. A page's content must never make the
// page scroll sideways: that pushed nav links past the screen's right edge on the Cash and Standing pages at 390 px.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cashPage, standingPage } from "./page.ts";
import type { Cash, StandingRow } from "./read.ts";

const css = readFileSync(new URL("static/console.css", import.meta.url), "utf8");

test("Console: the page column is never wider than the screen, so no page's content can push the nav off it", () => {
	// A plain 1fr track is at least as wide as its content's narrowest layout, so one wide table widened the whole shell.
	const tracks = [...css.matchAll(/\.shell \{[^}]*grid-template-columns: ([^;]+);/g)].map((m) => m[1] as string);
	assert.equal(tracks.length, 2, "the desktop and the phone layout");
	for (const t of tracks) assert.match(t, /minmax\(0, 1fr\)$/);
});

test("Console: a table on the Cash or Standing page that is too wide for a phone scrolls inside its own box", () => {
	assert.match(css, /\.table-wrap \{[^}]*overflow-x: auto/);
	const derived = { cleared: 2_000_000, reserveTarget: 400_000, obligations: 0, freeCash: 1_600_000, shortfall: 0, envelopes: { tools: 0, research: 0, pilot: 0, unallocated: 0 }, ceilings: {}, limits: { gm: 5_000, director: 15_000, ceo: 25_000, owner: 1_600_000 } };
	const cash = { at: "2026-12-11T00:00:00.000Z", policy: { id: "pv", version: 1 }, derived, feedAsOf: null, openSuspense: 0, businesses: [{ id: "biz_a", name: "Quiet Hours Audio", state: "operating", stop: null }] } as unknown as Cash;
	const standing = { id: "sta_a", kind: "purchase", businessName: "Quiet Hours Audio", counterparty: "example-hosting", caps: { per_action_cents: 33_600, period_cents: 67_200, period_days: 30 }, signedAt: "2026-12-11T00:00:00.000Z", expiresAt: "2027-03-11T00:00:00.000Z", live: true } as unknown as StandingRow;
	for (const [page, html] of [
		["Cash", cashPage(cash, [], ["purchase"], "x").html],
		["Standing", standingPage([standing], [{ id: "biz_a", name: "Quiet Hours Audio" }], ["purchase"], "x").html],
	] as const) {
		// A two-column money table fits any phone; every other table sits in a box of its own that scrolls.
		const tables = [...html.matchAll(/<table( class="[^"]*")?>/g)].filter((m) => m[1] !== ' class="num"');
		assert.ok(tables.length > 0, page);
		for (const m of tables) assert.ok(html.slice(0, m.index).endsWith('<div class="table-wrap">'), `${page}: ${html.slice(m.index, m.index + 120)}`);
	}
});
