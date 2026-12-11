// Perf for build plan PR-09c: verifying one million events takes under 5 minutes. It loads a million accounting events
// straight into a scratch database, anchors them in segments of 28, about 15 minutes of events at a million a year,
// and times the job's verification of both chains. Prints the time, the load average and the memory high-water mark.
//   DATABASE_URL=postgresql://postgres@localhost:5432/postgres node packages/audit/perf.ts [events]
import { loadavg } from "node:os";
import { canonical, type Event, GENESIS, hashOf, segments } from "../../spec/audit/chain.ts";
import { newId } from "../core/ids.ts";
import { scratch } from "./fixture.ts";
import { segmentName, verifyAll } from "./trail.ts";

const N = Number(process.argv[2] ?? 1_000_000);
const s = await scratch("perf");
try {
	const policy = (await s.admin.query("select id from policy_version where entity = $1", [s.entity])).rows[0].id as string;
	let t = performance.now();
	let log: Event[] = [];
	let prev = GENESIS;
	for (let i = 0; i < N; i++) {
		const unsigned = { chain: "accounting" as const, id: newId("event"), type: "reservation.settled", at: "2026-12-11T00:00:00Z", entity: s.entity, business: null, actor: "office_control", correlation: null, causation: null, policy_version: policy, external_ref: null, payload: { amount_cents: i, digest: `d${i}` }, seq: i + 1, prev_hash: prev };
		prev = hashOf(unsigned);
		log.push({ ...unsigned, hash: prev });
	}
	console.log(`built ${N} events in ${Math.round(performance.now() - t)} ms`);
	t = performance.now();
	for (let i = 0; i < N; i += 10_000) await s.admin.query("insert into event select * from jsonb_populate_recordset(null::event, $1)", [JSON.stringify(log.slice(i, i + 10_000))]);
	await s.admin.query("update chain_head set seq = $1, hash = $2 where chain = 'accounting'", [N, log[N - 1]!.hash]);
	await s.admin.query("vacuum analyze event");
	console.log(`loaded in ${Math.round(performance.now() - t)} ms`);
	t = performance.now();
	for (const seg of segments(log, 28)) await s.store.create("accounting", segmentName("accounting", seg.from_seq, seg.to_seq), Buffer.from(canonical(seg)));
	console.log(`anchored ${Math.ceil(N / 28)} segments in ${Math.round(performance.now() - t)} ms`);
	log = [];
	const before = loadavg();
	t = performance.now();
	const verdicts = await verifyAll(s.ctx);
	const ms = Math.round(performance.now() - t);
	console.log(JSON.stringify({ events: N, verify_ms: ms, verdicts: verdicts.map((v) => [v.chain, v.break, v.head_seq]), load_before: before.map((x) => x.toFixed(2)), load_after: loadavg().map((x) => x.toFixed(2)), rss_mb: Math.round(process.resourceUsage().maxRSS / 1024) }));
	if (verdicts.some((v) => v.break) || ms >= 300_000) process.exitCode = 1;
} finally {
	await s.drop();
}
