// The audit job against Postgres (build plan PR-09c, Unit): each tampering case of spec/audit/check.ts made in the
// database is caught with the model's reason and seq, a money event lands in the accounting chain and its container, a
// rewrite after the last segment passes until the next segment anchors it, and transcripts keep, purge and record reads.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/audit/audit.db.test.ts
import assert from "node:assert/strict";
import pg from "pg";
import { copy, rehashFrom, TAMPERINGS } from "../../spec/audit/cases.ts";
import { canonical, type Event, segments } from "../../spec/audit/chain.ts";
import { newId } from "../core/ids.ts";
import { after, before, test } from "../db/db-test.ts";
import { refusal, type Scratch, scratch } from "./fixture.ts";
import { Refused } from "./store.ts";
import { auditOpen } from "../control/loop/store.ts";
import type { AccountCode } from "../control/ledger/chart.ts";
import { closePeriod, pair, postEntry } from "../control/ledger/ledger.ts";
import type { IsoDate } from "../control/ledger/statement.ts";
import type { LegalEntityId, RoleId } from "../core/ids.ts";
import { closeArchive, closeArchives } from "./close.ts";
import { explained, type FeedSource, gapFeed, LAUNCH_GAPS, reconcile } from "./reconcile.ts";
import { breakName, dbLog, segmentName, verifyAll, writeSegments } from "./trail.ts";
import { blobTranscripts, CitationRefused, purgeTranscripts, readTranscript, recordCitation, recordHold, recordRelease, transcriptName } from "./transcripts.ts";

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
	assert.deepEqual(await purgeTranscripts(spy, 30, s.clock.now), { purged: [], refused: [] }, "nothing is purged before day 30");
	assert.equal(attempts, 0, "no delete is attempted before day 30");
	await recordHold(s.control, s.entity, runs[1]!, "case_a", "cited by an open compliance case");
	await recordHold(s.control, s.entity, runs[2]!, "case_b", "an S1 incident");
	await recordRelease(s.control, s.entity, runs[2]!, "case_b");
	s.clock.now = new Date(Date.now() + 31 * 86_400_000);
	const { purged } = await purgeTranscripts(s.ctx, 30, s.clock.now);
	assert.deepEqual(purged.sort(), [runs[0]!, runs[2]!].sort(), "the unheld and the released transcripts go on day 31; the held one stays");
	assert.ok(await s.store.get("runs", transcriptName(runs[1]!)));
	assert.equal(Number((await s.admin.query("select count(*) as n from event where type = 'transcript.purged'")).rows[0].n), 2);
	await assert.rejects(s.store.remove("runs", transcriptName(runs[1]!)), (e) => e instanceof Refused && e.code === "held");

	const viewed = async () => Number((await s.admin.query("select count(*) as n from event where type = 'transcript.viewed'")).rows[0].n);
	const gm = newId("role");
	await s.admin.query("insert into role values ($1, null, 'gm')", [gm]);
	assert.deepEqual(await readTranscript(s.control, s.store, s.entity, { role: gm }, runs[1]!, "curious"), { ok: false, reason: "not_permitted" });
	assert.equal(await viewed(), 0, "a refused read records nothing and shows nothing");
	const r = await readTranscript(s.control, s.store, s.entity, { role: s.role }, runs[1]!, "case review");
	assert.ok(r.ok && r.text.includes(runs[1]!));
	assert.equal(await viewed(), 1);
	const last = (await s.admin.query("select actor, payload from event where type = 'transcript.viewed' order by seq desc limit 1")).rows[0];
	assert.deepEqual(last.payload, { run: runs[1], reader: s.role, title: "owner", reason: "case review" });
	assert.equal(last.actor, `${s.role}@office_control`);
	assert.equal((await refusal(s.audit.query("select append_event($1, 'transcript.viewed', $2, null, (select id from policy_version where entity = $2), '{}')", [newId("event"), s.entity]))).code, "42501", "only control records a read");
});

test("G-73: besides the owner, a role reads only a run its own case or challenge cites, its title is its role's, and an audit cannot cite yet", async () => {
	const role = async (title: string) => {
		const id = newId("role");
		await s.admin.query("insert into role values ($1, null, $2)", [id, title]);
		return id;
	};
	const [compliance, other, reviewer, gm] = [await role("compliance"), await role("compliance"), await role("independent_reviewer"), await role("gm")];
	const [byCase, byChallenge] = [newId("agent_run"), newId("agent_run")];
	for (const run of [byCase, byChallenge]) {
		await s.admin.query("insert into agent_run (id, role, entity) values ($1, $2, $3)", [run, gm, s.entity]);
		const w = await blobTranscripts(s.store).open(run);
		await w.write(`{"type":"result","run":"${run}"}\n`);
		await w.finish();
	}
	const kase = newId("compliance_case");
	await s.admin.query("insert into compliance_case (id) values ($1)", [kase]);
	// A challenge of the reviewer's on an action request; the request itself is not what this test reads.
	const request = newId("action_request");
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		await c.query("set local session_replication_role = replica");
		await c.query("insert into challenge values ($1, $2, now() - interval '1 hour', now(), 'route-b', 'route-a', 2, false)", [request, reviewer]);
		await c.query("commit");
	} finally {
		c.release();
	}
	await recordCitation(s.control, byCase, { type: "compliance_case", id: kase }, compliance);
	await recordCitation(s.control, byChallenge, { type: "challenge", id: request }, reviewer);

	const read = (reader: string, run: string) => readTranscript(s.control, s.store, s.entity, { role: reader }, run, "cited");
	const denied = { ok: false, reason: "not_permitted" };
	const before = Number((await s.admin.query("select count(*) as n from event where type = 'transcript.viewed'")).rows[0].n);
	assert.ok((await read(compliance, byCase)).ok, "Compliance reads the run its case cites");
	assert.deepEqual(await read(compliance, byChallenge), denied, "not a run only a challenge cites");
	assert.deepEqual(await read(other, byCase), denied, "another Compliance role's case is not this one's");
	assert.ok((await read(reviewer, byChallenge)).ok, "the independent reviewer reads the run its challenge cites");
	assert.deepEqual(await read(reviewer, byCase), denied, "not a run only a case cites");
	assert.deepEqual(await read(gm, byCase), denied, "no other title reads, cited or not");
	assert.deepEqual(await read(newId("role"), byCase), denied, "an unknown role reads nothing");
	const rows = (await s.admin.query("select payload from event where type = 'transcript.viewed' order by seq")).rows.slice(before).map((x) => [x.payload.run, x.payload.title]);
	assert.deepEqual(rows, [[byCase, "compliance"], [byChallenge, "independent_reviewer"]], "each permitted read is recorded with the role's own title, and no refused one");

	await assert.rejects(recordCitation(s.control, byCase, { type: "audit", id: "audit_a" }, reviewer), (e) => e instanceof CitationRefused && e.record_type === "audit" && /independent reviewer's audit/.test(e.message), "an audit cannot cite: its record does not exist yet");
	assert.equal((await refusal(recordCitation(s.control, byCase, { type: "challenge", id: request }, compliance))).code, "23503", "a challenge's citation names its challenger");
	assert.equal((await refusal(recordCitation(s.control, byCase, { type: "compliance_case", id: newId("compliance_case") }, compliance))).code, "23503", "a case that does not exist cites nothing");
	assert.equal(Number((await s.admin.query("select count(*) as n from transcript_citation")).rows[0].n), 2);
});

test("a closed period's ledger export is archived once in the accounting container, and the store refuses a second archive of it", async () => {
	const ctx = { entity: s.entity as LegalEntityId, policyVersion: (await s.admin.query("select id from policy_version where entity = $1", [s.entity])).rows[0].id, role: s.role as RoleId };
	const c = await s.control.connect();
	try {
		await postEntry(c, ctx, { effectiveOn: "2026-11-20" as IsoDate, memo: "hosting", legs: pair("5400" as AccountCode, "1000" as AccountCode, 1_200) });
		await postEntry(c, ctx, { effectiveOn: "2026-11-03" as IsoDate, memo: "owner financing", legs: pair("1000" as AccountCode, "3000" as AccountCode, 50_000) });
		await postEntry(c, ctx, { effectiveOn: "2026-12-01" as IsoDate, memo: "the next period", legs: pair("5400" as AccountCode, "1000" as AccountCode, 300) });
		await closePeriod(c, ctx, "2026-11");
	} finally {
		c.release();
	}
	const [archived, ...more] = await closeArchives(s.ctx);
	assert.deepEqual(more, [], "only the closed period is archived");
	// One accounting container holds every entity's books, so the name carries the entity.
	assert.equal(archived?.blob, `close/${s.entity}/2026-11.json`);
	const body = JSON.parse((await s.store.get("accounting", `close/${s.entity}/2026-11.json`))!.toString("utf8"));
	assert.equal(body.period, "2026-11");
	assert.equal(body.closed_by, (await s.admin.query("select event from closed_period where entity = $1", [s.entity])).rows[0].event);
	assert.deepEqual(
		body.entries.map((e: { effective_on: string; memo: string; postings: { account: string; amount_cents: number }[] }) => [e.effective_on, e.memo, e.postings.map((p) => [p.account, p.amount_cents])]),
		[
			["2026-11-03", "owner financing", [["1000", 50_000], ["3000", -50_000]]],
			["2026-11-20", "hosting", [["5400", 1_200], ["1000", -1_200]]],
		],
		"the period's entries in date order, each with its postings; December's stays out",
	);
	assert.deepEqual(await closeArchives(s.ctx), [], "a second run archives nothing");
	await assert.rejects(closeArchive(s.ctx, "2026-11"), (e) => e instanceof Refused && e.code === "exists", "the store refuses a second archive of the period");
	await assert.rejects(closeArchive(s.ctx, "2026-12"), /2026-12 is not a closed period/, "an open period has no archive");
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
	// The test makes the accounting events it tampers with, so it passes alone as well as after the tests above.
	await s.events(3, "reservation.settled");
	const seq = Number((await s.admin.query("select max(seq) as n from event where chain = 'accounting'")).rows[0].n);
	await verifyAll(s.ctx);
	assert.deepEqual((await open()).broken, []);
	await tamper(`update event set payload = payload || '{"x": 1}' where chain = 'accounting' and seq = ${seq}`);
	await verifyAll(s.ctx);
	assert.deepEqual((await open()).broken.map((b) => [b.chain, b.seq, b.reason]), [["accounting", seq, "hash_mismatch"]]);
	await tamper(`update event set payload = payload - 'x' where chain = 'accounting' and seq = ${seq}`);
	await verifyAll(s.ctx);
	assert.deepEqual((await open()).broken, [], "a later audit.verified closes the break");

	const hold = async (type: "hold.placed" | "hold.released", id: string) =>
		s.control.query("select append_event($1, $2, $3, null, (select id from policy_version where entity = $3), $4)", [newId("event"), type, s.entity, JSON.stringify(type === "hold.placed" ? { hold: id, class: "treasury", scope: { scope: "entity", entity: s.entity } } : { hold: id })]);
	// Events keep whole seconds, so each step that must come after another waits into the next second.
	const nextSecond = () => new Promise((r) => setTimeout(r, 1_100));
	const early = newId("hold");
	await hold("hold.placed", early);
	await nextSecond();
	const feed: FeedSource = { connector: "processor", read: async () => ({ connector: "processor", effects: [{ connector: "processor", provider: "stripe", kind: "refund", ref: "re_a", at: new Date().toISOString(), amount_cents: 500 }] }) };
	await reconcile({ db: s.audit, entity: s.entity }, [feed], new Date(Date.now() - 86_400_000), new Date());
	assert.deepEqual((await open()).unexplained.map((u) => u.ref), ["stripe:re_a"]);
	await hold("hold.released", early);
	assert.deepEqual((await open()).unexplained.map((u) => u.ref), ["stripe:re_a"], "a hold placed before the effect does not answer it");
	const later = newId("hold");
	await nextSecond();
	await hold("hold.placed", later);
	await hold("hold.released", later);
	assert.deepEqual((await open()).unexplained, [], "the release of a treasury hold placed after it closes the effect");
});

test("G-71: the processor's and the mailbox's feeds are read, not gaps; a kind the trail cannot explain yet is a gap, never unexplained", async () => {
	assert.deepEqual(Object.keys(LAUNCH_GAPS), ["sendgrid"], "only SendGrid's adapter lacks a window read");
	const now = new Date();
	const at = now.toISOString();
	const effect = (connector: string, provider: string, kind: string, ref: string) => ({ connector, provider, kind, ref, at, amount_cents: null });
	const read = (connector: string, effects: ReturnType<typeof effect>[]): FeedSource => ({ connector, read: async () => ({ connector, effects }) });
	const feeds = [
		...Object.keys(LAUNCH_GAPS).map(gapFeed),
		read("con_stripe_g71", [effect("con_stripe_g71", "stripe", "charge", "ch_g71a"), effect("con_stripe_g71", "stripe", "charge", "ch_g71b"), effect("con_stripe_g71", "stripe", "payout", "po_g71"), effect("con_stripe_g71", "stripe", "refund", "re_g71")]),
		read("con_mail_g71", [effect("con_mail_g71", "m365-mail", "sent", "message:person-g71")]),
	];
	const r = await reconcile({ db: s.audit, entity: s.entity }, feeds, new Date(now.getTime() - 86_400_000), new Date(now.getTime() + 1_000));
	assert.deepEqual(r.unexplained.map((e) => `${e.provider}:${e.ref}`).sort(), ["m365-mail:message:person-g71", "stripe:ch_g71a", "stripe:ch_g71b", "stripe:re_g71"]);
	assert.deepEqual(
		r.gaps.map((g) => [g.connector, g.gap.replace(/:.*/, "")]),
		[
			["sendgrid", "Email Activity's message list takes at most 1000 messages a request and offers no next page, filters by a message's last event time rather than when it was sent, and lists no message's unique_args, so a window read can neither page a day's send log nor name a send by the key its receipt holds"],
			["con_stripe_g71", "1 stripe payout effect not reconciled"],
		],
	);
	const recorded = (await s.audit.query("select external_ref from event where type = 'effect.unexplained' and external_ref like '%g71%' order by 1")).rows.map((x) => x.external_ref);
	assert.deepEqual(recorded, ["m365-mail:message:person-g71", "stripe:ch_g71a", "stripe:ch_g71b", "stripe:re_g71"], "no gapped kind is recorded unexplained");
});

test("G-71: a Stripe charge is explained only when its order names a hosted checkout its own connector opened", async () => {
	const business = newId("business");
	const [mine, other] = [newId("connector"), newId("connector")];
	await s.admin.query("insert into business (id, entity, name) values ($1, $2, 'Shop')", [business, s.entity]);
	await s.admin.query("insert into connector (id, business, provider, state) values ($1, $3, 'stripe', 'live'), ($2, $3, 'stripe', 'live')", [mine, other, business]);
	const executor = new pg.Pool({ connectionString: s.url("office_executor"), max: 1 });
	try {
		// Each checkout's provider.called row, as the executor's call() writes it, with the call's key in plain.
		for (const [connector, order] of [[mine, "ord_mine"], [other, "ord_other"]])
			await executor.query("select append_event($1, 'provider.called', $2, $3, (select id from policy_version where entity = $2), $4)", [
				newId("event"),
				s.entity,
				business,
				{ connector, operation: "checkout", key: `checkout/${order}`, request_sha256: "0".repeat(64) },
			]);
	} finally {
		await executor.end();
	}
	const at = new Date().toISOString();
	const charge = (ref: string, order?: string) => ({ connector: mine, provider: "stripe", kind: "charge", ref, at, amount_cents: 4900, ...(order ? { order } : {}) });
	const effects = [charge("ch_ordmine", "ord_mine"), charge("ch_orddash"), charge("ch_ordnone", "ord_none"), charge("ch_ordother", "ord_other")];
	const feed: FeedSource = { connector: mine, read: async () => ({ connector: mine, effects }) };
	const r = await reconcile({ db: s.audit, entity: s.entity }, [feed], new Date(Date.now() - 86_400_000), new Date(Date.now() + 1_000));
	assert.equal(r.matched, 1, "the sale its own checkout opened is explained");
	assert.deepEqual(
		r.unexplained.map((e) => e.ref),
		["ch_orddash", "ch_ordnone", "ch_ordother"],
		"a charge with no order, one whose order no checkout opened, and one whose checkout another connector opened are unexplained",
	);
});

test("an effect is explained only once the trail also holds a provider.called row for its capability", async () => {
	// The executor records the call before its execution, so the trail lacks the call only when a row went missing. The
	// rows go in by hand, past the head, in a transaction that is rolled back.
	const c = await s.admin.connect();
	try {
		await c.query("begin");
		const txn = newId("external_transaction");
		await c.query("insert into external_transaction (id, entity, provider, provider_ref, amount_cents) values ($1, $2, 'stripe', 'ch_v8', 900)", [txn, s.entity]);
		await c.query("set local session_replication_role = replica");
		const row = (seq: number, type: string, payload: unknown) =>
			c.query(
				`insert into event (id, chain, seq, type, at, entity, actor, policy_version, payload, prev_hash, hash)
				values ($1, 'general', $2, $3, now(), $4, 'office_executor', (select id from policy_version where entity = $4), $5, repeat('0', 64), md5($1) || md5($3))`,
				[newId("event"), seq, type, s.entity, JSON.stringify(payload)],
			);
		await row(1_000_001, "action.executed", { transaction: txn, capability: "cap_v8" });
		const effect = { connector: "processor", provider: "stripe", kind: "charge", ref: "ch_v8", at: new Date().toISOString(), amount_cents: 900 };
		const db = c as unknown as pg.Pool;
		assert.deepEqual([...(await explained(db, [effect]))], [], "a transaction and its execution without the call are not the whole story");
		await row(1_000_002, "provider.called", { capability: "cap_v8", operation: "charges" });
		assert.deepEqual([...(await explained(db, [effect]))], ["stripe:ch_v8"]);
	} finally {
		await c.query("rollback");
		c.release();
	}
});

async function storedRun(): Promise<string> {
	const run = newId("agent_run");
	const w = await blobTranscripts(s.store).open(run);
	await w.write(`{"type":"result","run":"${run}"}\n`);
	await w.finish();
	return run;
}

test("a read whose transcript.viewed record fails returns no text", async () => {
	s.clock.now = new Date();
	const run = await storedRun();
	const control = s.control;
	const recordFails = { query: (sql: string, args?: unknown[]) => (sql.includes("'transcript.viewed'") ? Promise.reject(new Error("the record did not commit")) : control.query(sql, args)) } as unknown as pg.Pool;
	await assert.rejects(readTranscript(recordFails, s.store, s.entity, { role: s.role }, run, "case review"), /the record did not commit/);
});

test("a read reason longer than the console form's 200 characters is refused on the server and records nothing", async () => {
	s.clock.now = new Date();
	const run = await storedRun();
	const viewed = async () => Number((await s.admin.query("select count(*) as n from event where type = 'transcript.viewed' and payload ->> 'run' = $1", [run])).rows[0].n);
	assert.deepEqual(await readTranscript(s.control, s.store, s.entity, { role: s.role }, run, "x".repeat(201)), { ok: false, reason: "no_reason" });
	assert.equal(await viewed(), 0);
	assert.equal((await readTranscript(s.control, s.store, s.entity, { role: s.role }, run, "x".repeat(200))).ok, true);
	assert.equal(await viewed(), 1);
});

test("a transcript with two holds stays held when one is released, and goes once both are", async () => {
	s.clock.now = new Date();
	const run = await storedRun();
	await recordHold(s.control, s.entity, run, "case_c", "cited by an open compliance case");
	await recordHold(s.control, s.entity, run, "case_d", "an S1 incident");
	await recordRelease(s.control, s.entity, run, "case_c");
	s.clock.now = new Date(Date.now() + 31 * 86_400_000);
	assert.ok(!(await purgeTranscripts(s.ctx, 30, s.clock.now)).purged.includes(run), "case_d still holds it");
	assert.ok(await s.store.get("runs", transcriptName(run)));
	await recordRelease(s.control, s.entity, run, "case_d");
	assert.ok((await purgeTranscripts(s.ctx, 30, s.clock.now)).purged.includes(run));
});
