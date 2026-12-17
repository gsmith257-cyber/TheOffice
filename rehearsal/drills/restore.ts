// The point-in-time restore drill (build plan PR-17, Live; docs/spec/07-security.md#backups-restore-and-replay). The
// night's cluster archives its WAL from a base backup taken at the start. The drill writes events and anchors them,
// recovers the cluster to a virtual time before the latest of them, runs the audit job's `restore`, and passes only when
// every anchored event the recovery lost is back, row for row, nothing unanchored was invented, and writes reopened.
//   node rehearsal/drills/restore.ts --port 54744 --dir /tmp/pg-restore --faketime /path/to/libfaketime.so.1
// runs the drill alone on a fresh local cluster, and prints its result and timings.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { newId } from "../../packages/core/ids.ts";
import type { Instant } from "../../packages/core/treasury/keys.ts";
import { migrate } from "../../packages/db/migrate.ts";
import { offsetClock, type OffsetClock } from "../clock.ts";
import { type AuditJob, auditJob } from "../job.ts";
import { cluster, type Cluster } from "../postgres.ts";
import { type DrillResult, judged, type Row } from "./drill.ts";

export type RestoreRecord = {
	target: string;
	// Each chain's last anchored seq when the recovery ran.
	anchored: Record<string, number>;
	lost: Row[];
	after: Row[];
	job: Record<string, unknown>[];
	frozen: boolean;
};

const key = (r: Row) => `${r.chain}:${r.seq}`;
const same = (a: Row, b: Row) => JSON.stringify(a) === JSON.stringify(b);

export function judge(r: RestoreRecord): DrillResult {
	const failures: string[] = [];
	const after = new Map(r.after.map((x) => [key(x), x]));
	const anchoredLost = r.lost.filter((x) => x.seq <= (r.anchored[x.chain] ?? 0));
	if (!anchoredLost.length) failures.push("the recovery lost no anchored event, so the drill proved nothing");
	for (const x of anchoredLost) {
		const back = after.get(key(x));
		if (!back) failures.push(`${key(x)} (${x.id}) was not rebuilt`);
		else if (!same(back, x)) failures.push(`${key(x)} was rebuilt with other fields or another hash`);
	}
	for (const x of r.lost.filter((y) => y.seq > (r.anchored[y.chain] ?? 0))) if (after.get(key(x))?.id === x.id) failures.push(`${key(x)} was never anchored and came back`);
	if (!r.job.some((l) => l.type === "audit.restored")) failures.push(`the job did not restore: ${JSON.stringify(r.job)}`);
	if (r.frozen) failures.push("writes are still frozen");
	return judged("restore", failures, [`target ${r.target}`, ...anchoredLost.map((x) => `${key(x)} ${x.hash}`)]);
}

const COLUMNS = `id, chain, seq::int as seq, type, to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at, entity, payload, hash`;
const rowsAfter = (c: Cluster, target: string) => c.query<Row>(`select ${COLUMNS} from event where at > $1 order by chain, seq`, [target]);

// The drill on a cluster whose base backup was taken earlier. `write` makes the events the recovery will lose.
export async function pitr(o: { cluster: Cluster; clock: OffsetClock; job: AuditJob; write: () => Promise<void> }): Promise<RestoreRecord> {
	await o.job("segments");
	// A whole second after everything kept, since the recovery target and `at` are both to the second, and an hour
	// before the events to lose.
	const target = new Date(Math.ceil(o.clock.nowMs() / 1000) * 1000 + 1000).toISOString() as Instant;
	await o.clock.advanceTo(new Date(Date.parse(target) + 3_600_000).toISOString() as Instant);
	await o.write();
	await o.job("segments");
	const anchored = Object.fromEntries(
		(await o.cluster.query<{ chain: string; to: number }>("select payload ->> 'chain' as chain, max((payload ->> 'to_seq')::int) as to from event where type = 'audit.segment_written' group by 1")).map((x) => [
			x.chain,
			x.to,
		]),
	);
	const lost = await rowsAfter(o.cluster, target);
	await o.cluster.archiveNow();
	await o.cluster.recover(target);
	const job = await o.job("restore");
	const after = await rowsAfter(o.cluster, target);
	const { frozen } = (await o.cluster.query<{ frozen: boolean }>("select frozen from write_freeze"))[0]!;
	return { target, anchored, lost, after, job, frozen };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values: a } = parseArgs({ options: { port: { type: "string" }, dir: { type: "string" }, faketime: { type: "string" }, events: { type: "string", default: "40" } } });
	if (!a.port || !a.dir) throw new Error("usage: node rehearsal/drills/restore.ts --port <n> --dir <folder> [--faketime <libfaketime.so.1>] [--events <n>]");
	const wall = Date.now();
	const clockDir = join(a.dir, "clock");
	mkdirSync(clockDir, { recursive: true });
	spawnSync("chown", ["postgres", a.dir]);
	const clock = offsetClock(join(clockDir, "offset"));
	const c = cluster({ exec: ["runuser", "-u", "postgres", "--"], bin: "/usr/lib/postgresql/16/bin", dir: join(a.dir, "pg"), port: Number(a.port), host: "localhost", offsetFile: join(clockDir, "offset"), faketime: a.faketime ?? null });
	spawnSync("runuser", ["-u", "postgres", "--", "mkdir", "-p", join(a.dir, "pg")]);
	c.init();
	c.start();
	try {
		c.createdb("office");
		await migrate(c.url());
		const entity = newId("legal_entity");
		await c.query("insert into entity values ($1, 'Rehearsal LLC')", [entity]);
		await c.query("insert into policy_version values ($1, $2, 1, '{}', 'rehearsal')", [newId("policy_version"), entity]);
		c.basebackup();
		const control = new pg.Pool({ connectionString: c.url("office", "office_control"), max: 2 });
		// The recovery stops the server under the pool's idle connections.
		control.on("error", () => {});
		const write = async (n: number) => {
			for (let i = 0; i < n; i++)
				await control.query("select append_event($1, 'task.created', $2, null, (select id from policy_version where entity = $2), $3)", [newId("event"), entity, JSON.stringify({ step: i })]);
		};
		const job = auditJob({ DATABASE_URL: c.url("office", "office_audit"), AUDIT_ENTITY: entity, AUDIT_STORE_DIR: join(a.dir, "store"), OFFICE_CLOCK_FILE: join(clockDir, "offset") });
		const n = Number(a.events);
		await write(n);
		await clock.advanceTo(new Date(clock.nowMs() + 86_400_000).toISOString() as Instant);
		await write(n);
		const drillStart = Date.now();
		const record = await pitr({ cluster: c, clock, job, write: () => write(n) });
		await control.end();
		const result = judge(record);
		console.log(JSON.stringify({ ...result, lost: record.lost.length, after: record.after.length, anchored: record.anchored, target: record.target, job: record.job, drill_ms: Date.now() - drillStart, wall_ms: Date.now() - wall }, null, 1));
		process.exitCode = result.verdict === "pass" ? 0 : 1;
	} finally {
		c.stop();
	}
}
