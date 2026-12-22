// Build plan PR-12b's Perf item: usage per accepted result for the GM daily review on the same fixture week, with and
// without the briefing cap, on the fake CLI (fake-cli.ts). No real CLI, account or model is used, so the numbers come
// from a stated usage model, not from plan usage:
//   - The fake reports FAKE_USAGE_MODEL's usage: each turn sends the prompt and every tool result so far again, at one
//     token per three UTF-8 bytes, and writes 200 tokens.
//   - The fake GM needs its open work, metrics and alerts for the review. For each of them the briefing left out, it
//     calls `query` once, and the answer is that section's text. Claims and the budget it does without.
//   - It then reports the day's state, and the task type's own check (venture.daily_report) judges the report.
//   - Every turn's input counts at full price, the fixed part included. A provider's prompt cache would charge the
//     repeated prefix less on each later turn, and the uncapped briefing repeats the larger prefix, so the model
//     overstates the cap's saving in usage; it is a saving in tokens sent.
//   - The fixture draws the size of every section within what the loader makes: at most every registered metric, 10
//     claims of 600 characters, and up to 110 open tasks.
// Each seed draws a different fixture week: seven days of projections whose sizes vary, so some days are over the cap.
//   node packages/runner/scheduler/perf.ts [seeds]
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { compose, type Projections, sections } from "../../control/briefings/briefing.ts";
import { METRICS } from "../../core/metrics/registry.ts";
import { CHECKS } from "../../core/tasks/accept.ts";

const here = new URL(".", import.meta.url).pathname;
const repo = join(here, "../../..");

// The stub MCP server the fake CLI talks to: `query` answers with a left-out section's text, `report` keeps the body.
if (process.argv[2] === "--mcp") {
	const left: Record<string, string> = JSON.parse(readFileSync(process.env.PERF_SECTIONS!, "utf8"));
	const tools = [{ name: "query", inputSchema: { type: "object" } }, { name: "report", inputSchema: { type: "object" } }];
	for await (const line of createInterface({ input: process.stdin })) {
		const m = JSON.parse(line);
		const args = m.params?.arguments ?? {};
		if (m.method === "tools/call" && m.params.name === "report") writeFileSync(process.env.PERF_REPORT!, JSON.stringify(args.body));
		const result = m.method === "tools/list" ? { tools } : m.method === "tools/call" ? { content: [{ type: "text", text: m.params.name === "query" ? (left[args.view] ?? "") : "ok" }] } : {};
		process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n`);
	}
	process.exit(0);
}

const SEEDS = Number(process.argv[3] ?? process.argv[2] ?? 5);
const CAP: number = JSON.parse(readFileSync(join(repo, "spec/policy/operating.launch.json"), "utf8")).loop.briefing_max_tokens;
const playbook = readFileSync(join(repo, "task-types/gm/daily_review.md"), "utf8");
const NEEDED = ["work", "metrics", "alerts"];

// A small seeded generator (mulberry32), so a seed draws the same week every run.
function rng(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}
const words = (r: () => number, n: number) => Array.from({ length: n }, () => ["refund", "listing", "supplier", "margin", "carrier", "review", "invoice", "return"][Math.floor(r() * 8)]).join(" ");

function week(seed: number): { day: string; state: string; p: Projections }[] {
	const r = rng(seed);
	const n = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
	return Array.from({ length: 7 }, (_, d) => {
		const day = `2026-12-${String(7 + d).padStart(2, "0")}`;
		return {
			day,
			state: "operating",
			p: {
				work: { tasks: Array.from({ length: n(3, 110) }, (_, i) => ({ id: `tsk_${d}_${i}`, type: "support.reply", priority: `P${n(0, 3)}`, deadline: `${day}T17:00:00Z` })), decisions: [], waiting: [], more: 0 },
				metrics: Array.from({ length: n(2, METRICS.length) }, (_, i) => ({ metric: METRICS[i]!.name, business: "biz_fixture", value: n(1, 900), as_of: `${day}T06:00:00Z`, change: n(-90, 90), since: `${day}T00:00:00Z`, targets: [] })),
				alerts: { watchdog: Array.from({ length: n(0, 12) }, (_, i) => ({ key: `tasks/tsk_${d}_${i}`, subject: words(r, n(6, 20)), at: `${day}T06:00:00Z` })), capped: [], holds: [], exceptions: [] },
				claims: { index: null, verified: Array.from({ length: 10 }, (_, i) => ({ claim: `clm_${i}`, path: `ventures/biz_fixture/claims/c${i}.md`, title: words(r, 4), passage: words(r, n(30, 80)) })) },
				budget: { task: { calls: 20, tokens: 60000, usage_bps: 20 }, role: null, routes: [{ route: "claude-a", state: "active" as const, used_bps: n(0, 9000), left_before_switch_bps: n(0, 8000), week_resets_at: null }] },
			},
		};
	});
}

const tmp = mkdtempSync(join(tmpdir(), "sched-perf-"));
cpSync(join(here, "../fake-cli.ts"), join(tmp, "fake-cli.ts"));
writeFileSync(join(tmp, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(tmp, "fake-cli.ts")}" "$@"\n`);
chmodSync(join(tmp, "claude"), 0o755);

// One GM daily review on the fake CLI: its usage in tokens, and whether its report was accepted.
function review(d: { day: string; state: string; p: Projections }, cap: number): { tokens: number; accepted: boolean; dropped: number } {
	const all = sections(d.p);
	const b = compose({ fixed: [playbook, `## Task tsk_review_${d.day}\n\n${JSON.stringify({ business: "biz_fixture", day: d.day, state: d.state })}`], sections: all, cap });
	if (!b.ok) throw new Error(`the fixed part is over the cap on ${d.day}`);
	const left = Object.fromEntries(all.filter((s) => b.briefing.dropped.includes(s.name)).map((s) => [s.name, s.text]));
	const body = { state: d.state, feed_as_of: `${d.day}T06:40:00Z`, metric_changes: [], exceptions: [], tasks_planned: [], hires: [], retirements: [], staffing_requests: [], decisions_requested: [], key_results: [] };
	const steps = [...NEEDED.filter((v) => v in left).map((view) => ({ tool: "query", input: { view } })), { tool: "report", input: { kind: "venture.daily_report", body } }];
	writeFileSync(join(tmp, "left.json"), JSON.stringify(left));
	writeFileSync(join(tmp, "mcp.json"), JSON.stringify({ mcpServers: { office: { command: process.execPath, args: [new URL(import.meta.url).pathname, "--mcp"], env: { PERF_SECTIONS: join(tmp, "left.json"), PERF_REPORT: join(tmp, "report.json") } } } }));
	const out = spawnSync(join(tmp, "claude"), ["-p", `${b.briefing.text}\n\nFAKE:${JSON.stringify(steps)}`, "--mcp-config", join(tmp, "mcp.json"), "--no-session-persistence", "--tools", ""], { env: { PATH: process.env.PATH, FAKE_USAGE_MODEL: "1" }, encoding: "utf8", cwd: tmp });
	const result = out.stdout.trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.type === "result");
	const report = JSON.parse(readFileSync(join(tmp, "report.json"), "utf8"));
	const accepted = result.subtype === "success" && CHECKS["venture.daily_report"]!({ state: d.state }, report, { types: new Map() }) === null;
	return { tokens: result.usage.input_tokens + result.usage.output_tokens, accepted, dropped: b.briefing.dropped.length };
}

const rows: { seed: number; capped: number; uncapped: number; over: number }[] = [];
for (let seed = 1; seed <= SEEDS; seed++) {
	const days = week(seed);
	const per = (cap: number) => {
		const runs = days.map((d) => review(d, cap));
		return { perAccepted: runs.reduce((n, x) => n + x.tokens, 0) / runs.filter((x) => x.accepted).length, over: runs.filter((x) => x.dropped).length };
	};
	const c = per(CAP);
	rows.push({ seed, capped: Math.round(c.perAccepted), uncapped: Math.round(per(Number.POSITIVE_INFINITY).perAccepted), over: c.over });
}
rmSync(tmp, { recursive: true, force: true });
const stat = (xs: number[]) => {
	const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
	return { mean: Math.round(mean), min: Math.min(...xs), max: Math.max(...xs), sd: Math.round(Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (xs.length - 1))) };
};
for (const r of rows) console.log(`seed ${r.seed}: ${r.over} of 7 days over the cap; tokens per accepted review ${r.capped} with the cap, ${r.uncapped} without, difference ${r.uncapped - r.capped}`);
const [c, u, diff] = [stat(rows.map((r) => r.capped)), stat(rows.map((r) => r.uncapped)), stat(rows.map((r) => r.uncapped - r.capped))];
console.log(`with the cap:    mean ${c.mean}, sd ${c.sd}, range ${c.min} to ${c.max} tokens per accepted review over ${SEEDS} seeds`);
console.log(`without the cap: mean ${u.mean}, sd ${u.sd}, range ${u.min} to ${u.max}`);
console.log(`saving per seed (without minus with): mean ${diff.mean}, sd ${diff.sd}, range ${diff.min} to ${diff.max}`);
