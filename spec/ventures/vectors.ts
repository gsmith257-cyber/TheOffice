// Golden scenarios for the automatic `watch` trigger, gate G-42. Each `expect` is stated in
// docs/spec/10-research-and-ventures.md#sufficiently-sampled-windows or docs/spec/15-gates.md.
//   node spec/ventures/vectors.ts          check the rules against every expectation and against vectors.json
//   node spec/ventures/vectors.ts --write  regenerate vectors.json after an intended rule change
import { readFileSync, writeFileSync } from "node:fs";
import { type Bounds, cutWindows, evaluateVentureTriggers, parseFeed, type VenturePolicy, type Verdict, type Window } from "../../packages/core/ventures/triggers.ts";

const policy: VenturePolicy = JSON.parse(readFileSync(new URL("../policy/operating.launch.json", import.meta.url), "utf8")).ventures;

const T0 = Date.parse("2026-01-01T00:00:00Z");
const day = (d: number) => new Date(T0 + d * 86_400_000).toISOString();
const hoursBefore = (at: string, h: number) => new Date(Date.parse(at) - h * 3_600_000).toISOString();
// A closed window of `days` days ending where the previous one ended.
function windows(...ws: { days: number; orders: number; refunded?: number; contribution: number; misses?: number; open?: boolean }[]): Window[] {
	let start = 0;
	return ws.map((w) => {
		const out = { start: day(start), end: day(start + w.days), closed: !w.open, orders: w.orders, refunded_orders: w.refunded ?? 0, contribution_cents: w.contribution, misses: w.misses ?? 0 };
		start += w.days;
		return out;
	});
}
const NOW = day(200);
const fresh = { last_sync: hoursBefore(NOW, 2), now: NOW };
const low = windows({ days: 30, orders: 40, contribution: -5_000 }, { days: 30, orders: 35, contribution: -1 });

type Scenario =
	| { name: string; source: string; evaluate: { windows: Window[]; last_sync: string | null; now: string }; expect: Verdict }
	| { name: string; source: string; cut: { orders: string[]; from: string; now: string }; expect: Bounds[] };

const scenarios: Scenario[] = [
	{ name: "a 30-hour-old feed with a low window", source: "G-42: a 30-hour-old feed with a low window gives data_incident and no transition", evaluate: { windows: low, last_sync: hoursBefore(NOW, 30), now: NOW }, expect: { verdict: "data_incident", reason: "stale_feed" } },
	{ name: "no feed at all", source: "10: a stale or missing payment feed is a data incident", evaluate: { windows: low, last_sync: null, now: NOW }, expect: { verdict: "data_incident", reason: "missing_feed" } },
	{ name: "a feed exactly the maximum age old", source: "policy: payment_feed_max_age_hours; at the maximum the feed is still fresh", evaluate: { windows: low, last_sync: hoursBefore(NOW, 24), now: NOW }, expect: { verdict: "watch", reason: "contribution" } },
	{ name: "two sampled windows below target", source: "10: two consecutive sufficiently sampled windows below target", evaluate: { windows: low, ...fresh }, expect: { verdict: "watch", reason: "contribution" } },
	{ name: "one sampled window below target", source: "10: the trigger needs two consecutive windows", evaluate: { windows: windows({ days: 30, orders: 40, contribution: 9_000 }, { days: 30, orders: 35, contribution: -1 }), ...fresh }, expect: { verdict: "none", reason: null } },
	{ name: "a window at the target", source: "03: below the contribution target; at it is inside the band", evaluate: { windows: windows({ days: 30, orders: 40, contribution: -5_000 }, { days: 30, orders: 35, contribution: 0 }), ...fresh }, expect: { verdict: "none", reason: null } },
	{ name: "a low unsampled window before a low sampled one", source: "10: a low-volume window never triggers watch on contribution alone", evaluate: { windows: windows({ days: 90, orders: 29, contribution: -5_000 }, { days: 30, orders: 30, contribution: -5_000 }), ...fresh }, expect: { verdict: "none", reason: null } },
	{ name: "90 days with 29 orders", source: "10: a window that reaches 90 days with fewer than 30 orders goes to the GM's review as low volume", evaluate: { windows: windows({ days: 90, orders: 29, contribution: -5_000 }), ...fresh }, expect: { verdict: "low_volume", reason: "unsampled_window" } },
	{ name: "a refund rate above its threshold at 10 orders", source: "10: a refund-rate trigger needs at least 10 orders in the window", evaluate: { windows: windows({ days: 90, orders: 10, refunded: 2, contribution: 500 }), ...fresh }, expect: { verdict: "watch", reason: "refund_rate" } },
	{ name: "a high refund rate at 9 orders", source: "10: fewer than 10 orders never trigger on refunds", evaluate: { windows: windows({ days: 90, orders: 9, refunded: 5, contribution: 500 }), ...fresh }, expect: { verdict: "low_volume", reason: "unsampled_window" } },
	{ name: "a refund rate exactly at its threshold", source: "03: a refund rate above its threshold", evaluate: { windows: windows({ days: 30, orders: 30, refunded: 3, contribution: 500 }), ...fresh }, expect: { verdict: "none", reason: null } },
	{ name: "an undelivered order in the open window", source: "10: an operational miss triggers watch at once", evaluate: { windows: windows({ days: 30, orders: 40, contribution: 9_000 }, { days: 10, orders: 3, contribution: 100, misses: 1, open: true }), ...fresh }, expect: { verdict: "watch", reason: "operational_miss" } },
	{ name: "an operational miss behind a stale feed", source: "10: the GM checks freshness before any trigger is evaluated", evaluate: { windows: windows({ days: 10, orders: 3, contribution: 100, misses: 1, open: true }), last_sync: hoursBefore(NOW, 30), now: NOW }, expect: { verdict: "data_incident", reason: "stale_feed" } },
	{ name: "no closed window yet", source: "10: nothing to judge until a window closes", evaluate: { windows: windows({ days: 12, orders: 4, contribution: -900, open: true }), ...fresh }, expect: { verdict: "none", reason: null } },
	{ name: "30 orders in the first 10 days", source: "10: a window is at least 30 days", cut: { orders: Array.from({ length: 30 }, (_, i) => day(i / 3)), from: day(0), now: day(40) }, expect: [{ start: day(0), end: day(30), closed: true }, { start: day(30), end: day(40), closed: false }] },
	{ name: "the 30th order on day 45", source: "10: a window extends past 30 days until it reaches 30 orders", cut: { orders: Array.from({ length: 30 }, (_, i) => day((45 * (i + 1)) / 30)), from: day(0), now: day(50) }, expect: [{ start: day(0), end: new Date(Date.parse(day(45)) + 1).toISOString(), closed: true }, { start: new Date(Date.parse(day(45)) + 1).toISOString(), end: day(50), closed: false }] },
	{ name: "12 orders in 100 days", source: "10: a window extends up to 90 days", cut: { orders: Array.from({ length: 12 }, (_, i) => day(i * 8)), from: day(0), now: day(100) }, expect: [{ start: day(0), end: day(90), closed: true }, { start: day(90), end: day(100), closed: false }] },
	{ name: "no orders for 200 days", source: "10: a window that reaches 90 days closes with what it holds", cut: { orders: [], from: day(0), now: day(200) }, expect: [{ start: day(0), end: day(90), closed: true }, { start: day(90), end: day(180), closed: true }, { start: day(180), end: day(200), closed: false }] },
];

const failures: string[] = [];
const traces = scenarios.map((s) => {
	const actual = "evaluate" in s ? evaluateVentureTriggers(s.evaluate.windows, parseFeed(s.evaluate.last_sync, s.evaluate.now, policy.payment_feed_max_age_hours), policy) : cutWindows(s.cut.orders, s.cut.from, s.cut.now, policy.window);
	if (JSON.stringify(actual) !== JSON.stringify(s.expect)) failures.push(`${s.name}: got ${JSON.stringify(actual)}, want ${JSON.stringify(s.expect)}`);
	return { scenario: s.name, source: s.source, ...("evaluate" in s ? { evaluate: s.evaluate } : { cut: s.cut }), result: actual };
});

const file = new URL("vectors.json", import.meta.url);
const body = `${JSON.stringify({ policy, scenarios: traces }, null, "\t")}\n`;
if (process.argv.includes("--write")) {
	if (failures.length) {
		console.error(`not writing: ${failures.join("\n")}`);
		process.exit(1);
	}
	writeFileSync(file, body);
	console.log(`wrote ${scenarios.length} scenarios to spec/ventures/vectors.json`);
} else {
	let onDisk = "";
	try {
		onDisk = readFileSync(file, "utf8");
	} catch {}
	if (onDisk !== body) failures.push("vectors.json is out of date: run node spec/ventures/vectors.ts --write");
	console.log(failures.length ? failures.join("\n") : `ok: ${scenarios.length} scenarios`);
	process.exit(failures.length ? 1 : 0);
}
