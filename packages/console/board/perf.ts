// Build plan PR-12d, Perf: how long a venture's board takes to load with 500 open tickets, and where the time goes. It
// times the whole HTTP load, the board's reads alone and the page render alone, 20 runs each after one warm-up, first
// as seeded and again after 50,000 task.created events of another business, with the machine's load average beside
// each. It fails when a p95 passes the 1 s target, or when the reads slow down with the event log: the board reads
// records, never the log. Postgres runs at its own JIT setting. The browser's own load time is measured by the live
// walkthrough.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/console/board/perf.ts
import { readFileSync } from "node:fs";
import { loadavg } from "node:os";
import { client, harness } from "../harness.ts";
import { layout } from "../page.ts";
import { boardOf, boardPage } from "./board.ts";
import { seed } from "./fixture.ts";

const RUNS = 20;
const OPEN = 500;
const EVENTS = 50_000;
const TARGET_MS = 1000;
const { accountability } = JSON.parse(readFileSync(new URL("../../../spec/policy/operating.launch.json", import.meta.url), "utf8"));
const quantile = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))] as number;
const load = () => loadavg().map((x) => x.toFixed(2)).join(" ");
async function time(f: () => Promise<unknown>): Promise<number[]> {
	await f();
	const out: number[] = [];
	for (let i = 0; i < RUNS; i++) {
		const t0 = performance.now();
		await f();
		out.push(performance.now() - t0);
	}
	return out;
}
const failures: string[] = [];
function report(name: string, xs: number[]): number[] {
	const [p50, p95, max] = [0.5, 0.95, 1].map((q) => quantile(xs, q).toFixed(1));
	console.log(`${name}: p50 ${p50} ms, p95 ${p95} ms, max ${max} ms; load average ${load()}`);
	if (quantile(xs, 0.95) > TARGET_MS) failures.push(`${name}: p95 ${p95} ms is over ${TARGET_MS} ms`);
	return xs;
}

const w = await harness("board_perf");
try {
	const f = await seed(w, OPEN - 6);
	const c = client(w.base);
	await c.signIn();
	const at = new Date().toISOString();
	const b = (await boardOf(w.consolePool, w.entity, f.biz, at, accountability, "America/Denver"))!;
	if (b.tickets.length !== OPEN) throw new Error(`the board shows ${b.tickets.length} open tickets, not ${OPEN}`);
	const html = layout({ title: b.name, path: `/ventures/${f.biz}`, owner: "Owner", csrf: "x", notice: null, stops: 0 }, boardPage(b, "board")).length;
	console.log(`${OPEN} open tickets, ${(html / 1024).toFixed(0)} KiB of HTML, ${RUNS} runs each`);
	const pass = async (label: string) => {
		for (const view of ["board", "table"] as const)
			report(`${label}HTTP load, ${view} view`, await time(async () => {
				const r = await c.get(`/ventures/${f.biz}${view === "table" ? "?view=table" : ""}`);
				if (r.status !== 200) throw new Error(`status ${r.status}`);
			}));
		const reads = report(`${label}reads alone`, await time(() => boardOf(w.consolePool, w.entity, f.biz, at, accountability, "America/Denver")));
		report(`${label}portfolio HTTP load`, await time(() => c.get("/ventures")));
		return quantile(reads, 0.5);
	};
	const before = await pass("");
	report("render alone", await time(async () => boardPage(b, "board")));

	// Another business's task.created events, appended as control appends them, so the event log is no longer small.
	const t0 = performance.now();
	await w.s.control.query(
		`select count(append_event('evt_' || upper(substr(md5(i::text || random()::text), 1, 26)), 'task.created', $1, $2, (select id from policy_version where entity = $1 order by version desc limit 1),
			jsonb_build_object('task', t, 'task_type', 'adhoc', 'priority', 'P0'), null, t))
		from (select i, 'task_' || upper(substr(md5('t' || i::text || random()::text), 1, 26)) as t from generate_series(1, $3::int) i) g`,
		[w.entity, f.other, EVENTS],
	);
	await w.s.admin.query("analyze");
	console.log(`appended ${EVENTS} task.created events of another business in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
	const after = await pass(`with ${EVENTS} other events, `);
	if (after > 2 * before + 20) failures.push(`the reads' p50 went from ${before.toFixed(1)} ms to ${after.toFixed(1)} ms with ${EVENTS} other events: the board reads the event log`);
} finally {
	await w.close();
}
if (failures.length) {
	console.log(`FAIL\n${failures.join("\n")}`);
	process.exit(1);
}
console.log("ok: every p95 is under 1 s, and the event log does not slow the board");
