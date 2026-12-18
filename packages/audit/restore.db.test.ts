// The audit job's restore against Postgres (docs/spec/07-security.md#backups-restore-and-replay). A copy of the database
// taken from a template before the last events stands for a point-in-time restore that lost them: the restore rebuilds
// the anchored ones from the segments, and they must be the rows that were lost. The nightly rehearsal's restore drill
// runs the same restore after a real recovery from archived WAL (rehearsal/drills/restore.ts).
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/audit/restore.db.test.ts
import assert from "node:assert/strict";
import pg from "pg";
import { newId } from "../core/ids.ts";
import { after, before, test } from "../db/db-test.ts";
import { ADMIN, refusal, type Scratch, scratch } from "./fixture.ts";
import { restore } from "./restore.ts";
import type { BlobStore } from "./store.ts";
import { writeSegments } from "./trail.ts";

let s: Scratch;
let copy: { name: string; audit: pg.Pool; control: pg.Pool } | undefined;
before(async () => {
	s = await scratch("restore");
});
after(async () => {
	await copy?.audit.end();
	await copy?.control.end();
	if (copy) {
		const r = new pg.Client({ connectionString: ADMIN });
		await r.connect();
		await r.query(`drop database if exists ${copy.name} with (force)`);
		await r.end();
	}
	await s.drop();
});

const urlOf = (db: string, user: string) => {
	const u = new URL(ADMIN);
	u.pathname = `/${db}`;
	u.username = user;
	return u.toString();
};
const COLUMNS = "id, chain, seq, type, at, entity, business, actor, correlation, causation, policy_version, external_ref, payload, prev_hash, hash";
const rows = (db: pg.Pool, from: number, to: number) => db.query(`select ${COLUMNS} from event where chain = 'general' and seq between $1 and $2 order by seq`, [from, to]).then((r) => r.rows);
const frozen = async (db: pg.Pool) => (await db.query("select frozen from write_freeze")).rows[0].frozen as boolean;

// The database as it stands now, copied from a template: what a recovery to this moment would bring back.
async function snapshot(): Promise<NonNullable<typeof copy>> {
	const source = new URL(s.url("postgres")).pathname.slice(1);
	const name = `${source}_pitr`;
	const r = new pg.Client({ connectionString: ADMIN });
	await r.connect();
	await r.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()", [source]);
	await r.query(`create database ${name} template ${source}`);
	await r.end();
	const pools = { name, audit: new pg.Pool({ connectionString: urlOf(name, "office_audit"), max: 2 }), control: new pg.Pool({ connectionString: urlOf(name, "office_control"), max: 2 }) };
	for (const p of [pools.audit, pools.control]) p.on("error", () => {});
	return pools;
}

test("a restore rebuilds the anchored events a point-in-time restore lost, row for row, and then reopens writes", async () => {
	await s.events(5);
	await writeSegments(s.ctx); // segment 1-5; its record is seq 6
	await s.events(3); // 7-9
	copy = await snapshot(); // the recovery target: the database through seq 9
	await s.events(4); // 10-13
	await writeSegments(s.ctx); // segment 6-13; its record, seq 14, is anchored by no segment
	const lost = await rows(s.admin, 10, 14);
	assert.equal(lost.length, 5);

	const out = await restore({ db: copy.audit, store: s.store, entity: s.entity });
	assert.deepEqual(out, { rebuilt: [{ chain: "general", from: 10, to: 13 }], verified: true });
	assert.deepEqual(await rows(copy.audit, 10, 14), lost.slice(0, 4), "the rebuilt rows are the lost rows, hashes included, and the unanchored record is not invented");
	assert.equal(await frozen(copy.audit), false);
	const next = await copy.control.query("select (e).seq, (e).prev_hash from append_event($1, 'task.created', $2, null, (select id from policy_version where entity = $2), '{}') e", [newId("event"), s.entity]);
	assert.deepEqual(next.rows[0], { seq: "14", prev_hash: lost[3].hash }, "writes reopen on the rebuilt head");
});

test("a restore with nothing lost rebuilds nothing and leaves writes open", async () => {
	assert.deepEqual(await restore(s.ctx), { rebuilt: [], verified: true });
	assert.equal(await frozen(s.admin), false);
});

test("a restore whose database disagrees with an anchored segment leaves writes frozen", async () => {
	// The store answers the first segment with one event's payload changed, as a database that kept a tampered row
	// would disagree with the anchor.
	const forged: BlobStore = {
		...s.store,
		async get(c, name) {
			const body = await s.store.get(c, name);
			if (!body || !name.endsWith("000000000001-000000000005.json")) return body;
			const seg = JSON.parse(body.toString("utf8"));
			seg.events[2].payload = { forged: true };
			return Buffer.from(JSON.stringify(seg));
		},
	};
	assert.deepEqual(await restore({ ...s.ctx, store: forged }), { rebuilt: [], verified: false });
	assert.equal(await frozen(s.admin), true);
	assert.equal((await refusal(s.events(1))).code, "55000", "appends stay refused");
	await s.admin.query("update write_freeze set frozen = false");
});
