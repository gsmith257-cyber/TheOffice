// The audit job against Postgres (build plan PR-09c, Unit): each tampering case of spec/audit/check.ts made in the
// database is caught with the model's reason and seq, a money event lands in the accounting chain and its container, a
// rewrite after the last segment passes until the next segment anchors it, and transcripts keep, purge and record reads.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/audit/audit.db.test.ts
import assert from "node:assert/strict";
import { copy, rehashFrom, TAMPERINGS } from "../../spec/audit/cases.ts";
import { canonical, type Event, segments } from "../../spec/audit/chain.ts";
import { newId } from "../core/ids.ts";
import { after, before, test } from "../db/db-test.ts";
import { refusal, type Scratch, scratch } from "./fixture.ts";
import { Refused } from "./store.ts";
import { auditOpen } from "../control/loop/store.ts";
import type { LegalEntityId } from "../core/ids.ts";
import { type FeedSource, reconcile } from "./reconcile.ts";
import { breakName, dbLog, segmentName, verifyAll, writeSegments } from "./trail.ts";
import { blobTranscripts, purgeTranscripts, readTranscript, recordHold, recordRelease, transcriptName } from "./transcripts.ts";

let s: Scratch;
before(async () => {
	s = await scratch("job");
});
after(async () => s.drop());

const accounting = async (): Promise<Event[]> => {
	const c = await s.admin.connect();
	try {
		const out: Event[] = [];
		for await (const page of dbLog(c, "accounting", { seq: 0, hash: "0".repeat(64) }).pages()) out.push(...page);
		return out;
	} finally {
		c.release();
	}
};
// Make the accounting chain exactly `log`, as a database administrator could, with the triggers off for the session.
async function rewrite(log: Event[]): Promise<void> {
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session_replication_role = replica");
		await c.query("delete from event where chain = 'accounting'");
		await c.query("insert into event select * from jsonb_populate_recordset(null::event, $1)", [JSON.stringify(log)]);
		const head = log[log.length - 1]!;
		await c.query("update chain_head set seq = $1, hash = $2 where chain = 'accounting'", [head.seq, head.hash]);
		await c.query("commit");
	} catch (e) {
		await c.query("rollback");
		throw e;
	} finally {
		c.release();
	}
}
const verdictOf = async () => (await verifyAll(s.ctx)).find((v) => v.chain === "accounting")!.break;

test("a money event lands in the accounting chain, and its segment in the accounting container", async () => {
	await s.events(2, "reservation.settled");
	await s.events(1);
	const chains = (await s.admin.query("select type, chain from event order by chain, seq")).rows.map((r) => `${r.type} ${r.chain}`);
	assert.deepEqual(chains, ["reservation.settled accounting", "reservation.settled accounting", "task.created general"]);
	const written = await writeSegments(s.ctx);
	// The general segment takes the accounting segment's own record, which the job wrote just before it.
	assert.deepEqual(written, [{ chain: "accounting", from_seq: 1, to_seq: 2 }, { chain: "general", from_seq: 1, to_seq: 2 }]);
	assert.ok(await s.store.get("accounting", segmentName("accounting", 1, 2)));
	assert.deepEqual((await s.store.list("general", "segments/")).map((b) => b.name), [segmentName("general", 1, 2)]);
	assert.deepEqual(await writeSegments(s.ctx), [{ chain: "general", from_seq: 3, to_seq: 3 }], "a second run anchors only the job's own new record");
});

test("each tampering case of spec/audit/check.ts, made in the database, is caught with the model's reason and seq", async () => {
	await s.events(18, "reservation.settled");
	const log = await accounting();
	assert.equal(log.length, 20);
	// The case's anchors: events 1 to 15 in segments of 5, as check.ts cuts them. Earlier segments of this chain go.
	s.clock.now = new Date(Date.now() + 3000 * 86_400_000);
	for (const b of await s.store.list("accounting", "segments/accounting/")) await s.store.remove("accounting", b.name);
	s.clock.now = new Date();
	for (const seg of segments(log.slice(0, 15), 5)) await s.store.create("accounting", segmentName("accounting", seg.from_seq, seg.to_seq), Buffer.from(canonical(seg)));
	assert.equal(await verdictOf(), null, "the intact chain verifies");
	// The inserted event's id must be a real event id in the table, so it takes one and is hashed again, as the case does.
	const id = (l: Event[]) => {
		const at = l.findIndex((e) => e.id === "evt_fake");
		return at < 0 ? l : rehashFrom(l.map((e, i) => (i === at ? { ...e, id: newId("event") } : e)), at);
	};
	for (const [name, make, reason, seq] of TAMPERINGS) {
		const tampered = make(log);
		// A table keeps no order but seq, so it cannot hold the model's swapped pair. Two events trade places by trading
		// their seq values instead, and the break moves from the model's seq_gap@4 to prev_mismatch@4 (lead decision,
		// 11 December 2026; G-69's test cell and packages/audit/README.md say the same).
		const stored = name === "swap two events" ? copy(log).map((e) => (e.seq === 4 ? { ...e, seq: 5 } : e.seq === 5 ? { ...e, seq: 4 } : e)) : id(tampered);
		await rewrite(stored);
		const br = await verdictOf();
		if (name === "swap two events") assert.deepEqual(br, { seq: 4, reason: "prev_mismatch" }, name);
		else assert.deepEqual(br, { seq, reason }, name);
		const recorded = (await s.admin.query("select payload from event where type = 'audit.chain_broken' order by seq desc limit 1")).rows[0].payload;
		assert.deepEqual(recorded, { chain: "accounting", seq: br!.seq, reason: br!.reason }, `${name}: the break is recorded`);
		assert.ok(await s.store.get("accounting", breakName("accounting", br!)), `${name}: the marker the owner's alert watches is written`);
	}
	await rewrite(log);
	// The known blind spot: a rewrite after the last segment passes, and the next segment anchors it.
	const tail = rehashFrom(copy(log).map((e, i) => (i === 17 ? { ...e, payload: { ...(e.payload as object), amount_cents: 1 } } : e)), 17);
	await rewrite(tail);
	assert.equal(await verdictOf(), null, "a rewrite after the last segment passes verification, as the model says");
	const next = segments(tail.slice(15), 5)[0]!;
	await s.store.create("accounting", segmentName("accounting", next.from_seq, next.to_seq), Buffer.from(canonical(next)));
	await rewrite(log);
	assert.deepEqual(await verdictOf(), { seq: 18, reason: "segment_mismatch" }, "once anchored, undoing the rewrite is a break");
	await rewrite(tail);
	assert.equal(await verdictOf(), null);
});

test("a transcript under 30 days cannot be deleted, a held one survives its retention, a released one is purged, and every read records transcript.viewed", async () => {
	const runs = [newId("agent_run"), newId("agent_run"), newId("agent_run")];
	const writer = blobTranscripts(s.store);
	for (const run of runs) {
		const w = await writer.open(run);
		await w.write(`{"type":"result","run":"${run}"}\n`);
		await w.finish();
	}
	await assert.rejects(async () => (await writer.open(runs[0]!)).finish(), (e) => e instanceof Refused && e.code === "exists", "a second transcript for a run is refused");
	s.clock.now = new Date(Date.now() + 10 * 86_400_000);
	await assert.rejects(s.store.remove("runs", transcriptName(runs[0]!)), (e) => e instanceof Refused && e.code === "retained");
	// The job itself keeps them, not only the store's refusal: it attempts no delete.
	let attempts = 0;
	const spy = { ...s.ctx, store: { ...s.store, remove: (c: "runs", n: string) => (attempts++, s.store.remove(c, n)) } };
	assert.deepEqual(await purgeTranscripts(spy, 30, s.clock.now), [], "nothing is purged before day 30");
	assert.equal(attempts, 0, "no delete is attempted before day 30");
	await recordHold(s.control, s.entity, runs[1]!, "case_a", "cited by an open compliance case");
	await recordHold(s.control, s.entity, runs[2]!, "case_b", "an S1 incident");
	await recordRelease(s.control, s.entity, runs[2]!, "case_b");
	s.clock.now = new Date(Date.now() + 31 * 86_400_000);
	const purged = await purgeTranscripts(s.ctx, 30, s.clock.now);
	assert.deepEqual(purged.sort(), [runs[0]!, runs[2]!].sort(), "the unheld and the released transcripts go on day 31; the held one stays");
	assert.ok(await s.store.get("runs", transcriptName(runs[1]!)));
	assert.equal(Number((await s.admin.query("select count(*) as n from event where type = 'transcript.purged'")).rows[0].n), 2);
	await assert.rejects(s.store.remove("runs", transcriptName(runs[1]!)), (e) => e instanceof Refused && e.code === "held");

	const viewed = async () => Number((await s.admin.query("select count(*) as n from event where type = 'transcript.viewed'")).rows[0].n);
	assert.deepEqual(await readTranscript(s.control, s.store, s.entity, { role: s.role, title: "gm" }, runs[1]!, "curious"), { ok: false, reason: "not_permitted" });
	assert.deepEqual(await readTranscript(s.control, s.store, s.entity, { role: s.role, title: "compliance" }, runs[1]!, "not cited"), { ok: false, reason: "not_permitted" });
	assert.equal(await viewed(), 0, "a refused read records nothing and shows nothing");
	const r = await readTranscript(s.control, s.store, s.entity, { role: s.role, title: "owner" }, runs[1]!, "case review");
	assert.ok(r.ok && r.text.includes(runs[1]!));
	const cited = await readTranscript(s.control, s.store, s.entity, { role: s.role, title: "independent_reviewer" }, runs[1]!, "audit cites it", true);
	assert.ok(cited.ok);
	assert.equal(await viewed(), 2);
	const last = (await s.admin.query("select actor, payload from event where type = 'transcript.viewed' order by seq desc limit 1")).rows[0];
	assert.deepEqual(last.payload, { run: runs[1], reader: s.role, title: "independent_reviewer", reason: "audit cites it" });
	assert.equal(last.actor, `${s.role}@office_control`);
	assert.equal((await refusal(s.audit.query("select append_event($1, 'transcript.viewed', $2, null, (select id from policy_version where entity = $2), '{}')", [newId("event"), s.entity]))).code, "42501", "only control records a read");
});

test("control's watchdog and the console read a break as open until the chain verifies again, and an unexplained effect as open until a treasury hold placed after it is released", async () => {
	const open = () => auditOpen(s.admin, s.entity as LegalEntityId);
	const tamper = async (sql: string) => {
		const c = await s.admin.connect();
		try {
			await c.query("begin");
			await c.query("set local session_replication_role = replica");
			await c.query(sql);
			await c.query("commit");
		} finally {
			c.release();
		}
	};
	await verifyAll(s.ctx);
	assert.deepEqual((await open()).broken, []);
	await tamper("update event set payload = payload || '{\"x\": 1}' where chain = 'accounting' and seq = 3");
	await verifyAll(s.ctx);
	assert.deepEqual((await open()).broken.map((b) => [b.chain, b.seq, b.reason]), [["accounting", 3, "hash_mismatch"]]);
	await tamper("update event set payload = payload - 'x' where chain = 'accounting' and seq = 3");
	await verifyAll(s.ctx);
	assert.deepEqual((await open()).broken, [], "a later audit.verified closes the break");

	const hold = async (type: "hold.placed" | "hold.released", id: string) =>
		s.control.query("select append_event($1, $2, $3, null, (select id from policy_version where entity = $3), $4)", [newId("event"), type, s.entity, JSON.stringify(type === "hold.placed" ? { hold: id, class: "treasury", scope: { scope: "entity", entity: s.entity } } : { hold: id })]);
	// Events keep whole seconds, so each step that must come after another waits into the next second.
	const nextSecond = () => new Promise((r) => setTimeout(r, 1_100));
	const early = newId("hold");
	await hold("hold.placed", early);
	await nextSecond();
	const feed: FeedSource = { connector: "processor", read: async () => ({ connector: "processor", effects: [{ connector: "processor", provider: "stripe", kind: "charge", ref: "ch_a", at: new Date().toISOString(), amount_cents: 500 }] }) };
	await reconcile({ db: s.audit, entity: s.entity }, [feed], new Date(Date.now() - 86_400_000), new Date());
	assert.deepEqual((await open()).unexplained.map((u) => u.ref), ["stripe:ch_a"]);
	await hold("hold.released", early);
	assert.deepEqual((await open()).unexplained.map((u) => u.ref), ["stripe:ch_a"], "a hold placed before the effect does not answer it");
	const later = newId("hold");
	await nextSecond();
	await hold("hold.placed", later);
	await hold("hold.released", later);
	assert.deepEqual((await open()).unexplained, [], "the release of a treasury hold placed after it closes the effect");
});
