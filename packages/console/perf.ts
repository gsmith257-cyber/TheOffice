// Build plan PR-09, Perf: how long the approvals inbox takes to load with 500 open requests, and where the time goes.
// It times the whole HTTP load, the inbox query alone, and the page render alone, then repeats at 2,000 and 5,000
// open requests to show how the load grows.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/console/perf.ts
import { reads } from "./read.ts";
import { client, harness } from "./harness.ts";
import { inboxPage, layout } from "./page.ts";

const RUNS = 20;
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

const w = await harness("perf");
try {
	const c = client(w.base);
	await c.signIn();
	const r = reads(w.consolePool, w.entity);
	for (const n of [500, 2000, 5000]) {
		await w.fill(n);
		const rows = await r.inbox();
		const html = layout({ title: "Approvals", path: "/approvals", owner: "Owner", csrf: "x", notice: null, stops: 0 }, inboxPage(rows, "x", 0));
		const plan = await w.s.admin.query(
			`explain (analyze, format json) select r.id, r.action, r.digest, b.name as business_name, ro.name as requester, h.hop from action_request r
			cross join lateral (select hop, approvers from approval_hop x where x.action_request = r.id order by hop desc limit 1) h
			join role ro on ro.id = r.requester left join business b on b.id = r.action ->> 'business'
			where r.state = 'pending_approval' and r.action ->> 'entity' = $1 and 'owner' = any (h.approvers) order by r.action ->> 'expires_at', r.id collate "C"`,
			[w.entity],
		);
		console.log(`${rows.length} open requests, ${(html.length / 1024).toFixed(0)} KiB of HTML, ${RUNS} runs each`);
		console.log(`  whole HTTP load: ${stats(await time(() => c.get("/approvals")))}`);
		console.log(`  inbox query as office_console: ${stats(await time(() => r.inbox()))}; Postgres execution ${plan.rows[0]["QUERY PLAN"][0]["Execution Time"].toFixed(1)} ms`);
		console.log(`  render: ${stats(await time(async () => layout({ title: "Approvals", path: "/approvals", owner: "Owner", csrf: "x", notice: null, stops: 0 }, inboxPage(rows, "x", 0))))}`);
	}
} finally {
	await w.close();
}
