// The console's audit and transcript views (build plan PR-09c, Result): the console shows each chain's head, its last
// segment and its last verification, and every open effect.unexplained. A transcript read records transcript.viewed
// before the text shows, and a read the owner gave no reason for, or of a run with no stored transcript, shows nothing.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/console/audit/audit.db.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { type FeedSource, reconcile } from "../../audit/reconcile.ts";
import { fileStore } from "../../audit/store.ts";
import { verifyAll, writeSegments } from "../../audit/trail.ts";
import { blobTranscripts } from "../../audit/transcripts.ts";
import { newId } from "../../core/ids.ts";
import { after, before, test } from "../../db/db-test.ts";
import { client, type Harness, harness } from "../harness.ts";

let w: Harness;
let job: pg.Pool;
let dir: string;
before(async () => {
	w = await harness("audit");
	const u = new URL(w.s.url);
	u.username = "office_audit";
	job = new pg.Pool({ connectionString: u.toString(), max: 2 });
	job.on("error", () => {});
	dir = mkdtempSync(join(tmpdir(), "console-audit-job-"));
});
after(async () => {
	await job.end();
	rmSync(dir, { recursive: true, force: true });
	await w.close();
});

const viewed = async () => (await w.s.admin.query("select payload from event where type = 'transcript.viewed' order by seq")).rows.map((r) => r.payload);

test("Result: the console shows each chain's head, last segment and last verification, and every open effect.unexplained", async () => {
	const ctx = { db: job, store: fileStore(dir, { accounting: 2557, general: 365, "insights-activity-logs": 365, runs: 30 }), entity: w.entity };
	const c = client(w.base);
	assert.equal((await c.signIn()).status, 200);
	let page = (await c.get("/audit")).html;
	assert.match(page, /<h1>Audit<\/h1>/);
	assert.match(page, /Not verified yet/, "before the job runs, the view says so");
	await writeSegments(ctx);
	await verifyAll(ctx);
	const feed: FeedSource = { connector: "processor", read: async () => ({ connector: "processor", effects: [{ connector: "processor", provider: "stripe", kind: "charge", ref: "ch_console_a", at: new Date().toISOString(), amount_cents: 900 }] }) };
	await reconcile(ctx, [feed], new Date(Date.now() - 86_400_000), new Date());
	const head = (await w.s.admin.query("select seq, hash from event where chain = 'accounting' order by seq desc limit 1")).rows[0];
	const segment = (await w.s.admin.query("select payload from event where type = 'audit.segment_written' and payload ->> 'chain' = 'accounting' order by seq desc limit 1")).rows[0].payload;
	page = (await c.get("/audit")).html;
	assert.match(page, new RegExp(`seq ${head.seq} <code class="hash">${String(head.hash).slice(0, 16)}</code>`), "the accounting chain's head");
	assert.match(page, new RegExp(`seq ${segment.from_seq} to ${segment.to_seq},`), "its last segment");
	assert.equal((page.match(/<span class="pill ok">Verified<\/span>/g) ?? []).length, 2, "each chain's last verification");
	assert.match(page, /<code>stripe:ch_console_a<\/code><\/th><td data-label="Connector">processor<\/td><td data-label="Effect">charge<\/td><td data-label="Reported">/, "the open unexplained effect, each cell naming its column for the narrow layout");
});

test("a broken chain's banner says the owner was alerted and whether the entity's audit hold is in force, the owner releases it there, and each run's cells name their columns", async () => {
	const ctx = { db: job, store: fileStore(dir, { accounting: 2557, general: 365, "insights-activity-logs": 365, runs: 30 }), entity: w.entity };
	await writeSegments(ctx);
	const first = Number((await w.s.admin.query("select min(seq) as m from event where chain = 'general'")).rows[0].m);
	const t = await w.s.admin.connect();
	try {
		await t.query("begin");
		await t.query("set local session_replication_role = replica");
		await t.query(`update event set payload = payload || '{"x": 1}' where chain = 'general' and seq = $1`, [first]);
		await t.query("commit");
	} finally {
		t.release();
	}
	await verifyAll(ctx);
	const run = newId("agent_run");
	await w.s.admin.query("insert into agent_run (id, role, entity, finished_at, transcript_sha256) values ($1, (select id from role limit 1), $2, now(), $3)", [run, w.entity, "a".repeat(64)]);
	const c = client(w.base);
	await c.signIn();
	const banner = (text: string) => new RegExp(`<p class="banner refused" role="alert">The general chain is broken at seq ${first}\\. You were alerted\\. ${text}</p>`);
	const none = banner("No audit hold is in force\\.");
	const held = banner("An audit hold pauses new commitments until you release it\\.");
	const page = (await c.get("/audit")).html;
	assert.match(page, none, "before the watchdog's pass, no hold");
	assert.match(page, new RegExp(`<code>${run}</code></th><td data-label="Finished">`), "the run's cells name their columns");
	// Another entity's audit hold and this entity's treasury hold are no audit hold on this entity.
	const other = newId("legal_entity");
	await w.s.admin.query("insert into entity values ($1, 'Other LLC')", [other]);
	const hold = async (scope: string, ref: string | null, cls: string) => {
		const id = newId("hold");
		await w.s.admin.query("insert into hold (id, scope, scope_ref, class, placed_by) values ($1, $2, $3, $4, 'fixture')", [id, scope, ref, cls]);
		return id;
	};
	const release = (id: unknown) => w.s.admin.query("update hold set released_at = now(), released_by = $2 where id = $1", [id, w.role.owner]);
	const others = [await hold("entity", other, "audit"), await hold("entity", w.entity, "treasury")];
	assert.match((await c.get("/audit")).html, none, "another entity's audit hold, or a hold of another class");
	for (const id of others) await release(id);
	// The watchdog's pass places the audit hold on the entity, as control's main does (G-69), and the banner reads it.
	const placed = await w.a.placeHold({ scope: { scope: "entity", entity: w.entity }, class: "audit", by: w.role.controller, at: new Date().toISOString() as never });
	assert.ok(placed.ok, JSON.stringify(placed));
	const waiting = (await c.get("/audit")).html;
	assert.match(waiting, held, "the hold in force");
	// The owner releases it on the page, whether or not the chain verifies again, and the page says which it is.
	const button = `<input type="hidden" name="hold" value="${placed.ok && placed.value}"><button type="submit" class="danger">Release the audit hold</button>`;
	assert.ok(waiting.includes(button), "the page offers the hold's release");
	assert.match(waiting, /releasing it now accepts the break as it stands/);
	const heal = async (sign: string) => {
		const u = await w.s.admin.connect();
		try {
			await u.query("begin");
			await u.query("set local session_replication_role = replica");
			await u.query(`update event set payload = ${sign} where chain = 'general' and seq = $1`, [first]);
			await u.query("commit");
		} finally {
			u.release();
		}
		await verifyAll(ctx);
	};
	await heal("payload - 'x'");
	const healed = (await c.get("/audit")).html;
	assert.doesNotMatch(healed, /chain is broken/, "the chain verifies again");
	assert.ok(healed.includes(button.replace('"danger"', '""')), "and the hold, which the check does not lift, is still there to release");
	assert.match(healed, /Every chain verifies again, so you can release it\./);
	const released = await c.post("/audit/release", { hold: String(placed.ok && placed.value) });
	assert.match(released.html, /Released\. New commitments are decided again\./);
	assert.doesNotMatch(released.html, /Release the audit hold/);
	const log = (await w.s.admin.query("select payload from event where type = 'hold.released' order by seq desc limit 1")).rows[0].payload;
	assert.deepEqual([log.hold, Boolean(log.session?.oid)], [placed.ok && placed.value, true], "the release is on the log with the owner's session");
	assert.match((await c.post("/audit/release", { hold: String(placed.ok && placed.value) })).html, /Control refused: wrong state/, "a hold is released once");
	await heal(`payload || '{"x": 1}'`);
	assert.match((await c.get("/audit")).html, none, "once released, no hold");
	// An audit hold on the portfolio pauses this entity's commitments too.
	const portfolio = await hold("portfolio", null, "audit");
	assert.match((await c.get("/audit")).html, held, "the portfolio's hold in force");
	await release(portfolio);
});

test("a transcript read from the console records transcript.viewed first, and a refused read shows and records nothing", async () => {
	const run = newId("agent_run");
	const other = newId("agent_run");
	const writer = await blobTranscripts(w.transcriptStore).open(run);
	await writer.write(`{"type":"result","note":"<script>x</script>"}\n`);
	await writer.finish();
	const c = client(w.base);
	await c.signIn();
	const before = (await viewed()).length;
	const noReason = await c.post("/audit/transcript", { run, reason: "  " });
	assert.doesNotMatch(noReason.html, /&lt;script&gt;x/, "no reason, no text");
	assert.match(noReason.html, /Control refused: no reason/);
	const missing = await c.post("/audit/transcript", { run: other, reason: "check" });
	assert.match(missing.html, /Control refused: not stored/);
	const forged = await c.post("/audit/transcript", { run: "../../etc/passwd", reason: "check" });
	assert.match(forged.html, /Control refused: not stored/);
	assert.equal((await viewed()).length, before, "a refused read records nothing");
	const r = await c.post("/audit/transcript", { run, reason: "review the run" });
	assert.equal(r.status, 200);
	assert.match(r.html, /&lt;script&gt;x&lt;\/script&gt;/, "the text shows, escaped");
	const last = (await viewed()).at(-1);
	assert.equal(last.run, run);
	assert.equal(last.reason, "review the run");
	assert.equal(last.title, "owner");
	assert.ok(last.session?.oid, "the event names the owner's console session");
	assert.doesNotMatch((await c.get("/audit")).html, /&lt;script&gt;x/, "the audit view never shows a transcript's text");
	// L157: a session whose work was taken back says so, and only then does the page explain it.
	assert.doesNotMatch((await c.get("/audit")).html, /trial/);
	const trial = newId("agent_run");
	await w.s.admin.query("insert into agent_run (id, role, entity, evaluation_key, trial) values ($1, $2, $3, $4, true)", [trial, w.role.gm, w.entity, "5".repeat(64)]);
	const listed = (await c.get("/audit")).html;
	assert.match(listed, new RegExp(`<code>${trial}</code> <span class="sub">trial</span>`));
	assert.match(listed, /A trial tested a changed agent on real work, and nothing it did was kept/);
});
