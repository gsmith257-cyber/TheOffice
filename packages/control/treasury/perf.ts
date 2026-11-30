// Perf baseline for PR-05: reservation latency at 20 concurrent requests, on a throwaway database.
// It alternates runs at concurrency 1 and 20, counts every outcome and row, and samples lock waits during the runs.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/treasury/perf.ts [runs]
import { newId, type ReservationId } from "../../core/ids.ts";
import type { Instant, VendorKey } from "../../core/treasury/keys.ts";
import { fund, scratch, world } from "./fixture.ts";

const runs = Number(process.argv[2] ?? 5);
const ROUNDS = 10;
const s = await scratch("perf");
try {
	const w = await world(s);
	const biz = await w.business();
	const at = new Date().toISOString() as Instant;
	await fund(w, 1_000_000_000, at);
	let n = 0;
	const prepare = async () => {
		const i = n++;
		const reservation = newId("reservation") as ReservationId;
		const request = {
			key: `perf/${i}`,
			reservation,
			actionRequest: await w.actionRequest(biz),
			business: biz,
			vendor: `perf-vendor-${i}` as VendorKey,
			category: "pilot" as const,
			ceilings: [],
			terms: { period: "once" as const, unit_cents: 100, min_term_months: 0, fees_cents: 0, tax_cents: 0, usage_cap_cents: 0 },
			approver: "owner" as const,
			at,
		};
		return async () => {
			const t = performance.now();
			const o = await w.t.reserve(request);
			return { ms: performance.now() - t, ok: o.kind === "applied", reservation };
		};
	};
	const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)] as number;
	const f = (x: number) => x.toFixed(1);

	// What control backends wait on, sampled every 2 ms: the mean count per wait event.
	async function sampled(work: () => Promise<void>): Promise<string> {
		let samples = 0;
		const waits = new Map<string, number>();
		let done = false;
		const sampler = (async () => {
			while (!done) {
				const r = await s.admin.query("select wait_event_type || ':' || wait_event as w, count(*)::int as n from pg_stat_activity where usename = 'office_control' and wait_event_type = 'Lock' group by 1");
				for (const x of r.rows) waits.set(x.w, (waits.get(x.w) ?? 0) + x.n);
				samples++;
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
		})();
		await work();
		done = true;
		await sampler;
		return [...waits].map(([w, k]) => `${w} ${f(k / samples)}`).join(", ") || "none";
	}

	// Run timing covers only the reserve() calls: the action request rows are inserted before each round.
	async function run(concurrency: number) {
		const ms: number[] = [];
		let errors = 0;
		let busy = 0;
		const made: ReservationId[] = [];
		const open = (await s.admin.query("select count(*)::int as n from reservation where state = 'open'")).rows[0].n;
		const waits = await sampled(async () => {
			for (let r = 0; r < ROUNDS; r++) {
				const batch = await Promise.all(Array.from({ length: concurrency }, prepare));
				const t = performance.now();
				const done = await Promise.all(batch.map((go) => go()));
				busy += performance.now() - t;
				for (const x of done) (x.ok ? ms : (errors++, ms)).push(x.ms);
				made.push(...done.map((x) => x.reservation));
			}
		});
		// Release this run's reservations, untimed, so every run starts with the same open reservations.
		for (const r of made.splice(0)) await w.t.release({ key: `perf/release/${r}`, reservation: r, at });
		return { concurrency, n: ms.length, errors, p50: pct(ms, 50), p95: pct(ms, 95), perRequest: busy / ms.length, open, waits };
	}

	for (let i = 0; i < 2; i++) await (await prepare())();
	const results: Awaited<ReturnType<typeof run>>[] = [];
	for (let i = 0; i < runs; i++) for (const c of [1, 20]) results.push(await run(c));
	const rows = (await s.admin.query("select count(*)::int as n from reservation where state = 'open'")).rows[0].n;
	const released = (await s.admin.query("select count(*)::int as n from reservation where state = 'released'")).rows[0].n;
	const server = (await s.admin.query("select current_setting('server_version') as v, datcollate as c, current_setting('synchronous_commit') as sc from pg_database where datname = current_database()")).rows[0];
	console.log(`postgres ${server.v}, collation ${server.c}, synchronous_commit ${server.sc}, ${runs} runs per side, ${ROUNDS} rounds per run`);
	for (const r of results)
		console.log(`c=${String(r.concurrency).padStart(2)} n=${r.n} errors=${r.errors} open before=${r.open} p50=${f(r.p50)}ms p95=${f(r.p95)}ms wall per request=${f(r.perRequest)}ms lock waits: ${r.waits}`);
	for (const c of [1, 20]) {
		const side = results.filter((r) => r.concurrency === c);
		const med = (k: "p50" | "p95") => pct(side.map((r) => r[k]), 50);
		const range = (k: "p50" | "p95") => `${f(Math.min(...side.map((r) => r[k])))} to ${f(Math.max(...side.map((r) => r[k])))}`;
		console.log(`concurrency ${c}: median p50 ${f(med("p50"))} ms (range ${range("p50")}), median p95 ${f(med("p95"))} ms (range ${range("p95")})`);
	}
	console.log(`open reservations left: ${rows}, released: ${released}, requests sent: ${n}, errors: ${results.reduce((a, r) => a + r.errors, 0)}`);
} finally {
	await s.drop();
}
