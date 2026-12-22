// Build plan PR-16, Perf: commits task.created events at 10 a second through append_event() while Chromium shows the
// office, and measures for each event the time from its commit to the moment its row appears in the timeline table.
// Both clocks are this machine's wall clock: Node's Date.now() when the append returns, which is just after the commit,
// and the page's performance.timeOrigin + performance.now() when a MutationObserver sees the row. Fails unless every
// event renders within 2 seconds.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/console/office/perf.ts [events]
import assert from "node:assert/strict";
import { loadavg } from "node:os";
import pg from "pg";
import { chromium } from "playwright-core";
import { type BusinessId, newId, type TaskId } from "../../core/ids.ts";
import { harness } from "../harness.ts";
import { appender, officePage, pageErrors, until } from "./browser.ts";

const EVENTS = Number(process.argv[2] ?? 300);
const RATE = 10;
const LIMIT_MS = 2000;

const w = await harness("office_perf");
const url = new URL(w.s.url);
url.username = "office_runner";
const runner = new pg.Pool({ connectionString: url.toString(), max: 2 });
const append = appender(w, runner);
const browser = await chromium.launch();
try {
	const [ledger] = w.businesses as [BusinessId];
	const tty = (await w.s.admin.query("insert into task_type (id, name, automation_level) values ($1, 'perf.tick', 'manual') returning id", [newId("task_type")])).rows[0].id;
	const tasks: TaskId[] = [];
	for (let i = 0; i < EVENTS; i++) {
		const id = newId("task") as TaskId;
		await w.s.admin.query("insert into task (id, business, task_type, owner_role, deadline) values ($1, $2, $3, $4, now() + interval '1 day')", [id, ledger, tty, w.role.worker]);
		tasks.push(id);
	}
	const page = await officePage(browser, w.base, { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
	await page.evaluate(`(() => {
		window.seen = {};
		const note = (n) => { if (n.nodeType === 1) for (const r of n.matches("tr[data-task]") ? [n] : n.querySelectorAll("tr[data-task]")) window.seen[r.dataset.task] ??= performance.timeOrigin + performance.now(); };
		new MutationObserver((ms) => { for (const m of ms) m.addedNodes.forEach(note); }).observe(document.body, { childList: true, subtree: true });
		return true;
	})()`);
	const before = loadavg();
	const committed = new Map<TaskId, number>();
	const start = Date.now();
	for (const [i, id] of tasks.entries()) {
		const due = start + (i * 1000) / RATE;
		if (due > Date.now()) await new Promise((r) => setTimeout(r, due - Date.now()));
		await append("task.created", id, w.role.worker, ledger);
		committed.set(id, Date.now());
	}
	const offered = (EVENTS * 1000) / (Date.now() - start);
	const last = tasks.at(-1) as TaskId;
	await until(page, `window.seen[${JSON.stringify(last)}] !== undefined`, LIMIT_MS * 5);
	const seen = await page.evaluate<Record<string, number>>("window.seen");
	const lags = tasks.map((id) => (seen[id] ?? Number.POSITIVE_INFINITY) - (committed.get(id) as number)).sort((a, b) => a - b);
	const at = (q: number) => lags[Math.min(lags.length - 1, Math.ceil(q * lags.length) - 1)] as number;
	const after = loadavg();
	const fmt = (l: number[]) => l.map((x) => x.toFixed(2)).join(" ");
	const server = (await w.s.admin.query<{ v: string; c: string }>("select current_setting('server_version') as v, datcollate as c from pg_database where datname = current_database()")).rows[0];
	console.log(`postgres ${server?.v}, collation ${server?.c}`);
	console.log(`${EVENTS} task.created events at ${offered.toFixed(1)} a second (target ${RATE})`);
	console.log(`commit-to-render lag in Chromium: p50 ${at(0.5).toFixed(0)} ms, p95 ${at(0.95).toFixed(0)} ms, max ${at(1).toFixed(0)} ms, min ${at(1 / lags.length).toFixed(0)} ms`);
	console.log(`load average (1, 5, 15 min): before ${fmt(before)}, after ${fmt(after)}`);
	assert.equal(lags.filter((l) => !Number.isFinite(l)).length, 0, "every event rendered");
	assert.ok(at(1) < LIMIT_MS, `max lag ${at(1)} ms is under ${LIMIT_MS} ms`);
	assert.deepEqual(pageErrors, []);
	console.log(`every event rendered within ${LIMIT_MS} ms`);
} finally {
	await browser.close();
	await runner.end();
	await w.close();
}
