// Build plan PR-12d, Perf: how long a venture's board takes to load with 500 open tickets, and where the time goes. It
// times the whole HTTP load, the board's reads alone and the page render alone, 20 runs each after one warm-up, and
// prints the machine's load average beside them. The browser's own load time is measured by the live walkthrough.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/console/board/perf.ts
import { loadavg } from "node:os";
import { client, harness } from "../harness.ts";
import { layout } from "../page.ts";
import { boardOf, boardPage } from "./board.ts";
import { seed } from "./fixture.ts";

const RUNS = 20;
const OPEN = 500;
const stats = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	const at = (q: number) => (s[Math.min(s.length - 1, Math.floor(q * s.length))] as number).toFixed(1);
	return `p50 ${at(0.5)} ms, p95 ${at(0.95)} ms, max ${at(1)} ms`;
};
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
const load = () => loadavg().map((x) => x.toFixed(2)).join(" ");

const w = await harness("board_perf");
try {
	const f = await seed(w, OPEN - 6);
	const c = client(w.base);
	await c.signIn();
	const at = new Date().toISOString();
	const b = (await boardOf(w.consolePool, w.entity, f.biz, at))!;
	if (b.tickets.length !== OPEN) throw new Error(`the board shows ${b.tickets.length} open tickets, not ${OPEN}`);
	const html = layout({ title: b.name, path: `/ventures/${f.biz}`, owner: "Owner", csrf: "x", notice: null, stops: 0 }, boardPage(b, "board")).length;
	console.log(`${OPEN} open tickets, ${(html / 1024).toFixed(0)} KiB of HTML, ${RUNS} runs each; load average before ${load()}`);
	for (const view of ["board", "table"] as const) {
		const http = await time(async () => {
			const r = await c.get(`/ventures/${f.biz}${view === "table" ? "?view=table" : ""}`);
			if (r.status !== 200) throw new Error(`status ${r.status}`);
		});
		console.log(`HTTP load, ${view} view: ${stats(http)}`);
	}
	console.log(`reads alone: ${stats(await time(() => boardOf(w.consolePool, w.entity, f.biz, at)))}`);
	console.log(`render alone: ${stats(await time(async () => boardPage(b, "board")))}`);
	console.log(`portfolio HTTP load: ${stats(await time(() => c.get("/ventures")))}`);
	console.log(`load average after ${load()}`);
} finally {
	await w.close();
}
