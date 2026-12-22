// Build plan PR-13 on Postgres: the publisher, its replay, and control's scope checks around the brain worker. Each run
// creates its own database and repositories and drops them. CI uses the fake worker; with BRAIN_PYTHON set to a Python
// that has packages/brain/requirements.txt, each test starts the real worker instead.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/brain/brain.db.test.ts
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { isCurrentClaim } from "../../core/authority/citation.ts";
import { type BusinessId, type MemoryClaimId, newId, type RoleId } from "../../core/ids.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { after, before, test } from "../../db/db-test.ts";
import { type Scratch, scratch, world } from "../treasury/fixture.ts";
import { type Brain, brain, type Draft, type Mode, messageOf, type Write, writeOf } from "./brain.ts";
import { repo } from "./repo.ts";
import { fakeWorker, type Hit, httpWorker, type Worker } from "./worker.ts";

const T0 = "2026-12-10T12:00:00.000Z" as Instant;
const dayAfter = (t: Instant, days: number) => new Date(Date.parse(t) + days * 86_400_000).toISOString() as Instant;
const j = (...parts: string[]) => parts.join("");

let s: Scratch;
let entity: string;
const biz = { a: newId("business") as BusinessId, b: newId("business") as BusinessId };
const role = {
	gmA: newId("role") as RoleId,
	gmB: newId("role") as RoleId,
	workerA: newId("role") as RoleId,
	directorA: newId("role") as RoleId,
	directorB: newId("role") as RoleId,
	ceo: newId("role") as RoleId,
	reviewer: newId("role") as RoleId,
};
const A = `ventures/${biz.a}`;
const B = `ventures/${biz.b}`;
const stops: (() => void)[] = [];

before(async () => {
	s = await scratch("brain");
	const w = await world(s);
	entity = w.entity;
	for (const [id, name] of [[biz.a, "Candles"], [biz.b, "Digest"]]) await s.admin.query("insert into business (id, entity, name) values ($1, $2, $3)", [id, entity, name]);
	const rows: [RoleId, BusinessId | null, string][] = [
		[role.gmA, biz.a, "gm"],
		[role.gmB, biz.b, "gm"],
		[role.workerA, biz.a, "worker"],
		[role.directorA, biz.a, "director"],
		[role.directorB, biz.b, "director"],
		[role.ceo, null, "ceo"],
		[role.reviewer, null, "independent_reviewer"],
	];
	for (const r of rows) await s.admin.query("insert into role values ($1, $2, $3)", r);
});
after(async () => {
	for (const stop of stops) stop();
	await s.drop();
});

const draft = (path: string, scope: string, title: string, body: string, over: Partial<Draft> = {}): Draft => ({
	path,
	scope,
	title,
	description: `${title}.`,
	kind: "other",
	data_class: "business_internal",
	source: "evt_01JF0000000000000000000000",
	observed_at: "2026-12-01",
	confidence: "medium",
	review_by: "2027-05-01",
	body,
	...over,
});
const value = <T>(r: { ok: true; value: T } | { ok: false; reason: string; errors?: string[] }): T => (r.ok ? r.value : assert.fail(`${r.reason} ${r.errors?.join("; ") ?? ""}`));
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : r.reason);
const claimEvents = async () => Number((await s.admin.query("select count(*) from event where type like 'claim.%'")).rows[0].count);

// The real worker when BRAIN_PYTHON names a Python with the worker's requirements, else the fake.
async function workerFor(dir: string): Promise<Worker> {
	const python = process.env.BRAIN_PYTHON;
	if (!python) return fakeWorker(dir);
	const index = mkdtempSync(join(tmpdir(), "brain-index-"));
	const server = fileURLToPath(new URL("../../brain/server.py", import.meta.url));
	const p: ChildProcess = spawn(python, [server, "--repo", dir, "--index", index, "--port", "0", "--no-auth", "--hash-embedder", "256"], {
		stdio: ["ignore", "pipe", "inherit"],
		// No bytecode cache in packages/brain: the test leaves the tree as it found it.
		env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
	});
	stops.push(() => {
		p.kill();
		rmSync(index, { recursive: true, force: true });
	});
	const port = await new Promise<string>((resolve, reject) => {
		p.stdout?.on("data", (b: Buffer) => {
			const m = /listening (\d+)/.exec(b.toString());
			if (m) resolve(m[1] as string);
		});
		p.on("exit", (code) => reject(new Error(`the brain worker exited ${code}`)));
	});
	return httpWorker(`http://127.0.0.1:${port}`);
}

// A brain on a new repository, and the scopes control passed the worker on each search.
async function setup(wrap: (w: Worker) => Worker = (w) => w): Promise<{ b: Brain; dir: string; asked: string[][] }> {
	const home = mkdtempSync(join(tmpdir(), "brain-repo-"));
	const dir = join(home, "brain.git");
	stops.push(() => rmSync(home, { recursive: true, force: true }));
	await brain({ pool: s.control, entity: entity as never, dir, worker: fakeWorker(dir) }).open(T0);
	const inner = wrap(await workerFor(dir));
	const asked: string[][] = [];
	const worker: Worker = { ...inner, search: (q) => (asked.push([...q.scopes]), inner.search(q)) };
	const b = brain({ pool: s.control, entity: entity as never, dir, worker });
	return { b, dir, asked };
}

// A claim proposed and verified.
async function publish(b: Brain, author: RoleId, verifier: RoleId, d: Draft, at = T0) {
	const p = value(await b.propose({ role: author, draft: d, at }));
	value(await b.transition({ role: verifier, claim: p.claim as MemoryClaimId, act: "verify", at }));
	return p.claim as MemoryClaimId;
}

test("Result: a GM browses its venture's README.md, and its director's search returns a verified lesson published in portfolio/, which the GM does not read", async () => {
	const { b } = await setup();
	await publish(b, role.gmA, role.directorA, draft(`${A}/offer/refund-window.md`, A, "Refund requests cluster in the first 48 hours", "Nine of eleven refund requests arrived within 48 hours of the first charge."));
	await publish(b, role.ceo, role.reviewer, draft("portfolio/refunds-arrive-early.md", "portfolio", "Refunds arrive in the first two days", "Across ventures, most refund requests arrive within two days of the first charge."));

	const venture = value(await b.browse({ role: role.gmA, dir: A, at: T0 }));
	assert.match(venture, /\[offer\/\]\(offer\/README\.md\)/, "the venture's README lists its offer directory");
	const offer = value(await b.browse({ role: role.gmA, dir: `${A}/offer`, at: T0 }));
	assert.match(offer, /- \[Refund requests cluster in the first 48 hours\]\(refund-window\.md\): Refund requests cluster in the first 48 hours\./);

	// The GM reads its venture, not portfolio/ (09, scopes): a search that names portfolio/ comes back refused for it.
	const gm = value(await b.search({ role: role.gmA, scopes: [A, "portfolio"], query: "refund requests first two days", limit: 5, mode: "current", at: T0 }));
	assert.deepEqual(gm.refused, ["portfolio"]);
	assert.deepEqual(gm.hits.map((h) => h.path), [`${A}/offer/refund-window.md`]);
	// The venture's director reads both, and the published lesson comes back verified with its passage.
	const director = value(await b.search({ role: role.directorA, scopes: [A, "portfolio"], query: "refund requests within two days", limit: 5, mode: "current", at: T0 }));
	const lesson = director.hits.find((h) => h.path === "portfolio/refunds-arrive-early.md");
	assert.ok(lesson, JSON.stringify(director.hits));
	assert.equal(lesson.status, "verified");
	assert.match(lesson.passage, /most refund requests arrive within two days/);
});

test("Unit: current retrieval returns the verified claim and omits the proposed, contested, expired and withdrawn ones", async () => {
	const { b } = await setup();
	const make = (slug: string, over: Partial<Draft> = {}) => draft(`${A}/experiments/${slug}.md`, A, `Lighthouse beam note ${slug}`, `Lighthouse keepers log the ${slug} beam every night.`, over);
	await publish(b, role.gmA, role.directorA, make("verified"));
	value(await b.propose({ role: role.gmA, draft: make("proposed"), at: T0 }));
	const contested = await publish(b, role.gmA, role.directorA, make("contested"));
	value(await b.transition({ role: role.directorA, claim: contested, act: "contest", at: T0 }));
	const withdrawn = await publish(b, role.gmA, role.directorA, make("withdrawn"));
	value(await b.transition({ role: role.directorA, claim: withdrawn, act: "withdraw", at: T0 }));
	await publish(b, role.gmA, role.directorA, make("expired", { review_by: "2026-12-10" }), dayAfter(T0, -40));
	const later = dayAfter(T0, 1);
	// expire is control's daily job: it moves only the claim whose review_by has passed.
	assert.deepEqual((await b.expire(later)).map((m) => [m.path.split("/").pop(), m.status]), [["expired.md", "expired"]]);

	const names = (hits: { path: string }[]) => hits.map((h) => h.path.split("/").pop()).sort();
	const current = value(await b.search({ role: role.gmA, scopes: [A], query: "lighthouse keepers beam", limit: 20, mode: "current", at: later }));
	assert.deepEqual(names(current.hits), ["verified.md"]);
	const history = value(await b.search({ role: role.gmA, scopes: [A], query: "lighthouse keepers beam", limit: 20, mode: "historical", at: later }));
	assert.deepEqual(names(history.hits), ["contested.md", "expired.md", "proposed.md", "verified.md", "withdrawn.md"]);
	assert.equal(reason(await b.read({ role: role.gmA, path: `${A}/experiments/contested.md`, mode: "current", at: later })), "not_current");
	assert.equal(value(await b.read({ role: role.gmA, path: `${A}/experiments/contested.md`, mode: "historical", at: later })).claim.status, "contested");
	// A proposed claim shows only to its author and the scope's verifiers, even in historical review.
	const other = await b.search({ role: role.ceo, scopes: [A], query: "lighthouse keepers beam", limit: 20, mode: "historical", at: later });
	assert.ok(value(other).hits.some((h) => h.path.endsWith("proposed.md")), "the CEO verifies ventures");
});

test("Unit: business B's GM cannot retrieve business A's claims, even with an exact text match, and A's scope never reaches the worker", async () => {
	const { b, asked } = await setup();
	const text = "The Lisbon warehouse ships wholesale candles on Thursdays only.";
	await publish(b, role.gmA, role.directorA, draft(`${A}/vendors/lisbon-warehouse.md`, A, "Lisbon warehouse shipping day", text));
	await publish(b, role.gmB, role.ceo, draft(`${B}/offer/digest-schedule.md`, B, "Digest send day", "The digest goes out on Mondays."));
	asked.length = 0;

	const alone = value(await b.search({ role: role.gmB, scopes: [A], query: text, limit: 10, mode: "current", at: T0 }));
	assert.deepEqual([alone.hits, alone.refused], [[], [A]]);
	const both = value(await b.search({ role: role.gmB, scopes: [B, A], query: text, limit: 10, mode: "historical", at: T0 }));
	assert.ok(both.hits.every((h) => h.path.startsWith(`${B}/`)), JSON.stringify(both.hits));
	assert.deepEqual(both.refused, [A]);
	assert.deepEqual(asked, [[B]], "the worker was asked for B's scope only, and never for A's");
	assert.equal(reason(await b.read({ role: role.gmB, path: `${A}/vendors/lisbon-warehouse.md`, mode: "historical", at: T0 })), "forbidden_scope");
	assert.equal(reason(await b.browse({ role: role.gmB, dir: `${A}/vendors`, at: T0 })), "forbidden_scope");
	assert.equal(reason(await b.browse({ role: role.gmB, dir: `${A}/experiments`, at: T0 })), "forbidden_scope", "a directory with no claims yet is refused alike");
	assert.equal(reason(await b.browse({ role: role.gmA, dir: `${A}/experiments`, at: T0 })), "unknown_dir", "a reader of A learns it is empty");
	// The same exact text, searched by A's GM in A's scope, is found: the refusal is the scope, not the text.
	const own = value(await b.search({ role: role.gmA, scopes: [A], query: text, limit: 1, mode: "current", at: T0 }));
	assert.deepEqual(own.hits.map((h) => h.path), [`${A}/vendors/lisbon-warehouse.md`]);
});

test("Unit: a hit from a scope the caller did not ask for is dropped, even when the worker returns one and the caller may read it", async () => {
	const { b } = await setup((w) => ({ ...w, search: (q) => w.search({ ...q, scopes: [A, B] }) }));
	const text = "The Lisbon warehouse ships wholesale candles on Thursdays only.";
	await publish(b, role.gmA, role.directorA, draft(`${A}/vendors/lisbon-warehouse.md`, A, "Lisbon warehouse shipping day", text));
	const found = value(await b.search({ role: role.gmB, scopes: [B], query: text, limit: 10, mode: "historical", at: T0 }));
	assert.deepEqual(found.hits, []);
	const ceo = value(await b.search({ role: role.ceo, scopes: [B], query: text, limit: 10, mode: "historical", at: T0 }));
	assert.deepEqual(ceo.hits, [], "the CEO reads A, but asked for B only");
});

test("Unit: a hit whose passage is not in the claim control reads again is dropped, and a repeated hit comes back once", async () => {
	const secret = "Secret wholesale margin for candles is forty one percent.";
	let lie = (h: Hit) => h;
	const { b } = await setup((w) => ({ ...w, search: async (q) => w.search(q).then((r) => ({ ...r, hits: r.hits.map(lie) })) }));
	await publish(b, role.gmA, role.directorA, draft(`${A}/vendors/margin.md`, A, "Wholesale margin", secret));
	await publish(b, role.gmB, role.ceo, draft(`${B}/offer/digest.md`, B, "Digest send day", "The digest goes out on Mondays."));
	const ask = () => b.search({ role: role.gmB, scopes: [B], query: "digest mondays", limit: 5, mode: "current", at: T0 });
	assert.deepEqual(value(await ask()).hits.map((h) => h.passage), ["The digest goes out on Mondays."], "an honest worker's passage passes");
	lie = (h) => ({ ...h, passage: secret });
	assert.deepEqual(value(await ask()).hits, [], "A's text on B's path never reaches B's GM");
	lie = (h) => ({ ...h, score: secret as never });
	assert.deepEqual(value(await ask()).hits, [], "a score that is not a number is dropped too");
	const { b: twice } = await setup((w) => ({ ...w, search: async (q) => w.search(q).then((r) => ({ ...r, hits: [...r.hits, ...r.hits] })) }));
	await publish(twice, role.gmA, role.directorA, draft(`${A}/offer/dup.md`, A, "Dup note", "Candles dup note."));
	assert.equal(value(await twice.search({ role: role.gmA, scopes: [A], query: "candles dup", limit: 5, mode: "current", at: T0 })).hits.length, 1);
});

test("Unit: a lagging worker's hit that is no longer current is dropped from a current search by control's own check", async () => {
	const { b } = await setup((w) => ({ ...w, search: (q) => w.search({ ...q, current_at: null }) }));
	const claim = await publish(b, role.gmA, role.directorA, draft(`${A}/offer/lagging.md`, A, "Lagging note", "Candles lag note."));
	value(await b.transition({ role: role.directorA, claim, act: "contest", at: T0 }));
	const ask = async (mode: Mode) => value(await b.search({ role: role.gmA, scopes: [A], query: "candles lag", limit: 5, mode, at: T0 })).hits.map((h) => h.status);
	assert.deepEqual(await ask("current"), [], "the worker returned the contested claim; control dropped it");
	assert.deepEqual(await ask("historical"), ["contested"]);
});

test("Unit: the publisher refuses a file that holds an email address or a key-like string, and writes nothing", async () => {
	const { b, dir } = await setup();
	const git = repo(dir);
	const head = await git.head();
	const before = await claimEvents();
	const mail = await b.propose({ role: role.gmA, draft: draft(`${A}/offer/contact.md`, A, "Wholesale contact", `Write to ${j("buyer", "@", "example", ".com")} for wholesale orders.`), at: T0 });
	assert.deepEqual([reason(mail), mail.ok ? [] : mail.errors], ["scan", [`${A}/offer/contact.md: email`]]);
	const key = await b.propose({ role: role.gmA, draft: draft(`${A}/offer/processor.md`, A, "Processor setup", `The processor key is ${j("sk", "_live_", "51Hq8Lm2Np".repeat(3))} for now.`), at: T0 });
	assert.deepEqual([reason(key), key.ok ? [] : key.errors], ["scan", [`${A}/offer/processor.md: api-key`]]);
	const inTitle = await b.propose({ role: role.gmA, draft: draft(`${A}/offer/phone.md`, A, "Call 415 555 0134 for orders", "Orders by phone."), at: T0 });
	assert.equal(reason(inTitle), "scan");
	assert.equal(await git.head(), head, "no commit");
	assert.equal(await claimEvents(), before, "no event");
	value(await b.propose({ role: role.gmA, draft: draft(`${A}/offer/clean.md`, A, "Wholesale orders", "Wholesale orders go through the order form."), at: T0 }));
});

test("Unit: the publisher scans the file name and the commit message, and refuses a phone number or a key-like string in them", async () => {
	const { b, dir } = await setup();
	const git = repo(dir);
	const head = await git.head();
	const before = await claimEvents();
	const phone = await b.propose({ role: role.gmA, draft: draft(`${A}/offer/call-415-555-0134.md`, A, "Phone orders", "Orders by phone."), at: T0 });
	assert.deepEqual([reason(phone), phone.ok ? [] : phone.errors], ["scan", ["path: phone", "commit message: phone"]]);
	const slug = j("sk", "-proj-", "abcdefghij0123456789klmnop");
	const key = await b.propose({ role: role.gmA, draft: draft(`${A}/offer/${slug}.md`, A, "Processor note", "The processor is set up."), at: T0 });
	assert.deepEqual([reason(key), key.ok ? [] : key.errors], ["scan", ["path: api-key", "commit message: api-key"]]);
	assert.equal(await git.head(), head, "no commit");
	assert.equal(await claimEvents(), before, "no event");
});

test("Unit: killing control between a commit and its event is found and finished by the replay", async () => {
	const { b, dir } = await setup();
	const git = repo(dir);
	const d = draft(`${A}/decisions/thursday-shipping.md`, A, "Ship on Thursdays", "Shipping moves to Thursdays.");
	const url = String((s.control as unknown as { options: { connectionString: string } }).options.connectionString);
	const crash = spawnSync(process.execPath, [fileURLToPath(new URL("crash.ts", import.meta.url)), url, entity, dir, role.gmA, JSON.stringify(d), T0], { encoding: "utf8" });
	assert.equal(crash.signal, "SIGKILL", crash.stderr);

	const last = (await git.log()).at(-1);
	const parsed = writeOf(last?.message ?? "");
	assert.ok(last && parsed.ok, "the commit landed and names its event");
	const write = parsed.value;
	const row = async () => (await s.admin.query("select type, payload, actor from event where id = $1", [write.event])).rows[0];
	assert.equal(await row(), undefined, "control died before the event");

	assert.deepEqual(await b.replay(T0), { events: [write.event], malformed: [] });
	const e = await row();
	assert.deepEqual([e.type, e.actor], ["claim.proposed", `${role.gmA}@office_control`]);
	assert.deepEqual(e.payload, { claim: write.claim, path: d.path, scope: A, act: "propose", from: null, to: "proposed", commit: last.id });
	assert.deepEqual(await b.replay(T0), { events: [], malformed: [] }, "a second replay appends nothing");
	// The replay finished the write, so the claim moves on as any other.
	value(await b.transition({ role: role.directorA, claim: write.claim, act: "verify", at: T0 }));
});

test("Unit: a write commit with damaged trailers is skipped with one alert, and the replay goes on to the next commit", async () => {
	const { b, dir } = await setup();
	const git = repo(dir);
	const good: Write = { event: newId("event"), type: "claim.proposed", actor: role.gmA, claim: newId("memory_claim") as MemoryClaimId, path: `${A}/offer/x.md`, scope: A, business: biz.a, act: "propose", from: null, to: "proposed" };
	const noType = (await git.write(await git.head(), { "junk.txt": "x" }, messageOf(good).replace(/^Type: .*\n/m, ""), T0)) as string;
	const bare = (await git.write(noType, { "junk.txt": "y" }, "a commit with no trailers\n", T0)) as string;
	// Only the root commit may carry the layout message.
	const layout = (await git.write(bare, { "junk.txt": "w" }, "brain: layout\n", T0)) as string;
	const next: Write = { ...good, event: newId("event"), claim: newId("memory_claim") as MemoryClaimId, path: `${A}/offer/y.md` };
	await git.write(layout, { "junk.txt": "z" }, messageOf(next), T0);

	assert.deepEqual(await b.replay(T0), { events: [next.event], malformed: [noType, bare, layout] });
	const alerts = (await s.admin.query("select payload, actor from event where type = 'brain.commit_malformed' and payload ->> 'commit' = any($1) order by seq", [[noType, bare]])).rows;
	assert.deepEqual(alerts.map((r) => [r.payload.commit, r.payload.errors.includes("Type is missing"), r.payload.errors.includes("Event is missing")]), [[noType, true, false], [bare, true, true]]);
	assert.deepEqual(await b.replay(T0), { events: [], malformed: [] }, "a second replay appends nothing, and raises no alert again");
});

test("Unit: another instance's replay that appends a write's event first leaves the writer's call ok, with one event", async () => {
	const { dir } = await setup();
	const other = brain({ pool: s.control, entity: entity as never, dir, worker: fakeWorker(dir) });
	const b = brain({ pool: s.control, entity: entity as never, dir, worker: fakeWorker(dir), afterCommit: async () => void (await other.replay(T0)) });
	const path = `${A}/offer/replayed-first.md`;
	const r = await b.propose({ role: role.gmA, draft: draft(path, A, "Replayed first", "Candle note three."), at: T0 }).then(reason, (e: Error) => `threw: ${e.message}`);
	assert.equal(r, "ok");
	assert.equal(Number((await s.admin.query("select count(*) from event where type = 'claim.proposed' and payload ->> 'path' = $1", [path])).rows[0].count), 1);
});

test("Unit: two instances replaying at once append a missing event once and raise one alert for a malformed commit", async () => {
	const { dir } = await setup();
	const git = repo(dir);
	const w: Write = { event: newId("event"), type: "claim.proposed", actor: role.gmA, claim: newId("memory_claim") as MemoryClaimId, path: `${A}/offer/x.md`, scope: A, business: biz.a, act: "propose", from: null, to: "proposed" };
	const missing = (await git.write(await git.head(), { "junk.txt": "x" }, messageOf(w), T0)) as string;
	const bad = (await git.write(missing, { "junk.txt": "y" }, messageOf(w).replace(/^Type: .*\n/m, ""), T0)) as string;
	const one = brain({ pool: s.control, entity: entity as never, dir, worker: fakeWorker(dir) });
	const two = brain({ pool: s.control, entity: entity as never, dir, worker: fakeWorker(dir) });
	const both = await Promise.all([one.replay(T0), two.replay(T0)]);
	assert.deepEqual([both.flatMap((r) => r.events), both.flatMap((r) => r.malformed)], [[w.event], [bad]], "each is appended by one replay");
	const count = async (sql: string, v: string) => Number((await s.admin.query(sql, [v])).rows[0].count);
	assert.equal(await count("select count(*) from event where id = $1", w.event), 1);
	assert.equal(await count("select count(*) from event where type = 'brain.commit_malformed' and payload ->> 'commit' = $1", bad), 1);
});

const proposedAt = async (path: string) => Number((await s.admin.query("select count(*) from event where type = 'claim.proposed' and payload ->> 'path' = $1", [path])).rows[0].count);
// Returns once a session of the scratch database waits on a lock, or after 10 s.
async function lockWaiter(): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if ((await s.admin.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0].n) return;
		await new Promise((r) => setTimeout(r, 25));
	}
}

test("G-70: the replay takes a call's claim whose transaction ended without it off the branch, and appends no event for it", async () => {
	const { b, dir } = await setup();
	const git = repo(dir);
	const path = `${A}/offer/stopped-call.md`;
	const c = await s.control.connect();
	try {
		await c.query("begin");
		// control stops after the claim's commit and before the call commits: nothing runs the undo, and the database
		// rolls the transaction back.
		value(await b.propose({ role: role.gmA, draft: draft(path, A, "Stopped call", "Candle note from a stopped call."), at: T0 }, { db: c, onRollback: () => {} }));
	} finally {
		await c.query("rollback");
		c.release();
	}
	assert.equal((await git.files(await git.head())).has(path), true);
	assert.deepEqual(await b.replay(T0), { events: [], malformed: [] });
	assert.equal(await proposedAt(path), 0, "the replay appended the event of a call that did not commit");
	const files = await git.files(await git.head());
	assert.equal(files.has(path), false, "the claim of a call that did not commit stayed on the branch");
	const listing = (await git.blobs([files.get(`${A}/offer/README.md`) ?? ""])).get(files.get(`${A}/offer/README.md`) ?? "") ?? "";
	assert.ok(!listing.includes("stopped-call.md"), "the directory's README still lists the removed claim");
	assert.deepEqual(await b.replay(T0), { events: [], malformed: [] }, "a second replay finds nothing to do");
	assert.equal(await proposedAt(path), 0);
});

test("L126: a move whose call did not commit gives the claim back its earlier text, by the call's undo, under a later write, or by the replay", async () => {
	const { b, dir } = await setup();
	const git = repo(dir);
	const moved = async () => Number((await s.admin.query("select count(*)::int as n from event where type = 'claim.transitioned' and payload ->> 'act' = 'verify' and payload ->> 'path' like $1", [`${A}/offer/undone-%`])).rows[0].n);
	const statusOf = async (path: string) => /^status: (\w+)$/m.exec((await b.cardText(path)) ?? "")?.[1];
	const undone = async (slug: string, how: "undo" | "under" | "replay") => {
		const path = `${A}/offer/undone-${slug}.md`;
		const claim = value(await b.propose({ role: role.gmA, draft: draft(path, A, `Undone ${slug}`, `Candle note ${slug}.`), at: T0 })).claim;
		const undo: ((inDoubt: boolean) => Promise<unknown>)[] = [];
		const c = await s.control.connect();
		try {
			await c.query("begin");
			value(await b.transition({ role: role.directorA, claim, act: "verify", at: T0 }, { db: c, onRollback: (f) => undo.push(f) }));
			assert.equal(await statusOf(path), "verified");
			if (how === "under") await git.write(await git.head(), { [`${A}/offer/undone-other.txt`]: "x" }, "brain: card sops/x.md\n", T0);
		} finally {
			await c.query("rollback");
			c.release();
		}
		if (how === "replay") await b.replay(T0);
		else for (const f of undo) await f(false);
		assert.equal(await statusOf(path), "proposed", how);
	};
	for (const how of ["undo", "under", "replay"] as const) await undone(how, how);
	await b.replay(T0);
	assert.equal(await moved(), 0, "no move that did not commit has an event");
});

test("G-45: a removal the replay makes renders its folders' README.md at the replay's time, so a claim past its review_by is not listed", async () => {
	const { b, dir } = await setup();
	const git = repo(dir);
	await publish(b, role.gmA, role.directorA, draft(`${A}/offer/holiday-cutoff.md`, A, "Holiday order cutoff", "Holiday orders close on the fifteenth.", { review_by: "2026-12-20" }));
	const c = await s.control.connect();
	try {
		await c.query("begin");
		// control stops after the call's claim commits on T0 and before the call commits.
		value(await b.propose({ role: role.gmA, draft: draft(`${A}/offer/stopped-late.md`, A, "Stopped late", "Candle note from a stopped call."), at: T0 }, { db: c, onRollback: () => {} }));
	} finally {
		await c.query("rollback");
		c.release();
	}
	// control starts again eleven days later, past the verified claim's review_by day.
	assert.deepEqual(await b.replay(dayAfter(T0, 11)), { events: [], malformed: [] });
	const files = await git.files(await git.head());
	assert.equal(files.has(`${A}/offer/stopped-late.md`), false);
	const listing = (await git.blobs([files.get(`${A}/offer/README.md`) ?? ""])).get(files.get(`${A}/offer/README.md`) ?? "") ?? "";
	assert.match(listing, /^# ventures\/biz_/m);
	assert.doesNotMatch(listing, /Holiday order cutoff/, "the removal's README lists a claim past its review_by");
});

test("G-70: another control instance's replay waits for an open call: it keeps the claim of a call that commits, and takes off, with no event, the claim of one that does not", async () => {
	const { dir } = await setup();
	const git = repo(dir);
	const other = brain({ pool: s.control, entity: entity as never, dir, worker: fakeWorker(dir) });
	for (const end of ["commit", "rollback"] as const) {
		const path = `${A}/offer/open-call-${end}.md`;
		let replayed: Promise<unknown> = Promise.resolve("never started");
		// The other instance replays after the claim's commit and before its event, while the call's transaction is open.
		const b = brain({ pool: s.control, entity: entity as never, dir, worker: fakeWorker(dir), afterCommit: async () => {
			replayed = other.replay(T0).catch((e: Error) => `threw: ${e.message}`);
			await lockWaiter();
		} });
		const undo: ((inDoubt: boolean) => Promise<unknown>)[] = [];
		const c = await s.control.connect();
		try {
			await c.query("begin");
			value(await b.propose({ role: role.gmA, draft: draft(path, A, `Open call ${end}`, "Candle note from an open call."), at: T0 }, { db: c, onRollback: (f) => undo.push(f) }));
			await c.query(end);
		} finally {
			c.release();
		}
		for (const f of end === "rollback" ? undo : []) await f(false);
		assert.deepEqual(await replayed, { events: [], malformed: [] }, `${end}: the replay appended a call's event`);
		assert.equal(await proposedAt(path), end === "commit" ? 1 : 0, end);
		assert.equal((await git.files(await git.head())).has(path), end === "commit", end);
	}
});

test("Unit: a write on a head that moved lands nothing and says so, and the branch stays where the other writer put it", async () => {
	const { dir } = await setup();
	const git = repo(dir);
	const stale = (await git.head()) as string;
	const moved = await git.write(stale, { "a.txt": "a" }, "first\n", T0);
	assert.equal(await git.write(stale, { "b.txt": "b" }, "second\n", T0), null);
	assert.equal(await git.head(), moved);
});

test("Unit: two control instances writing at once each land or come back conflict, with one retry, and every commit has its event", async () => {
	const { b, dir } = await setup();
	// control's own pool, with each lock wait capped, so a call stuck behind another fails in bounded time.
	const u = new URL(s.url);
	u.username = "office_control";
	const pool = new pg.Pool({ connectionString: u.toString(), max: 10, options: "-c lock_timeout=10s" });
	stops.push(() => void pool.end());
	const b2 = brain({ pool, entity: entity as never, dir, worker: fakeWorker(dir) });
	const before = (await repo(dir).log()).length;
	const rs = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => (i % 2 ? b : b2).propose({ role: role.gmA, draft: draft(`${A}/offer/race-${i}.md`, A, `Race ${i}`, `Race note ${i}.`), at: T0 })));
	const shape = rs.map((r) => (r.status === "rejected" ? `threw: ${String(r.reason).slice(0, 120)}` : reason(r.value)));
	assert.ok(
		shape.every((x) => x === "ok" || x === "conflict"),
		JSON.stringify(shape),
	);
	const commits = (await repo(dir).log()).length - before;
	const events = Number((await s.admin.query("select count(*) from event where type = 'claim.proposed' and payload ->> 'path' like $1", [`${A}/offer/race-%`])).rows[0].count);
	assert.deepEqual([commits, events], [shape.filter((x) => x === "ok").length, shape.filter((x) => x === "ok").length]);
	assert.ok(shape.includes("ok"), "some write lands");
});

// A brain on `dir` whose writes find the branch moved by another writer, `moves.left` times in all.
function racing(dir: string) {
	const git = repo(dir);
	const moves = { left: 0 };
	const b = brain({
		pool: s.control,
		entity: entity as never,
		dir,
		worker: fakeWorker(dir),
		beforeWrite: async () => {
			if (moves.left === 0) return;
			moves.left--;
			await git.write(await git.head(), { [`moved-${moves.left}.txt`]: "x" }, "test: another writer\n", T0);
		},
	});
	return { b, git, moves };
}

test("Unit: a write that finds the branch moved once lands on its retry, and one that loses twice comes back conflict and writes nothing", async () => {
	const { dir } = await setup();
	const { b, git, moves } = racing(dir);
	moves.left = 1;
	const once = value(await b.propose({ role: role.gmA, draft: draft(`${A}/offer/once.md`, A, "Once", "Candles moved once."), at: T0 }));
	const log = await git.log();
	assert.deepEqual([log.at(-1)?.id, log.at(-2)?.message], [once.commit, "test: another writer\n"], "the retry commits on the moved head");
	moves.left = 2;
	const path = `${A}/offer/twice.md`;
	assert.equal(reason(await b.propose({ role: role.gmA, draft: draft(path, A, "Twice", "Candles moved twice."), at: T0 })), "conflict");
	assert.equal(moves.left, 0, "the write ran twice");
	assert.equal((await git.files(await git.head())).has(path), false, "nothing landed");
	assert.equal(Number((await s.admin.query("select count(*) from event where payload ->> 'path' = $1", [path])).rows[0].count), 0, "no event");
});

test("Unit: expire skips a claim it loses twice, moves the next one, and its next run moves the skipped one", async () => {
	const { b, dir } = await setup();
	const at = dayAfter(T0, 11);
	for (const slug of ["a-first", "b-second"]) await publish(b, role.gmA, role.directorA, draft(`${A}/offer/${slug}.md`, A, `Cutoff ${slug}`, `Holiday cutoff ${slug}.`, { review_by: "2026-12-20" }));
	const { b: expiring, moves } = racing(dir);
	moves.left = 2;
	assert.deepEqual((await expiring.expire(at)).map((m) => m.path), [`${A}/offer/b-second.md`]);
	assert.equal(value(await b.read({ role: role.gmA, path: `${A}/offer/a-first.md`, mode: "historical", at })).claim.status, "verified", "the claim it lost stays as it was");
	assert.deepEqual((await expiring.expire(at)).map((m) => m.path), [`${A}/offer/a-first.md`]);
});

test("Unit: a branch whose ref lock another writer holds comes back conflict, not an error, and the write lands once the lock is gone", async () => {
	const { b, dir } = await setup();
	const lock = join(dir, "refs", "heads", "main.lock");
	const d = draft(`${A}/offer/locked.md`, A, "Locked", "Candles behind a held lock.");
	writeFileSync(lock, "");
	assert.equal(reason(await b.propose({ role: role.gmA, draft: d, at: T0 })), "conflict");
	rmSync(lock);
	value(await b.propose({ role: role.gmA, draft: d, at: T0 }));
});

test("Unit: a proposed claim shows only to its author and the scope's verifiers, in search and in a read", async () => {
	const { b } = await setup();
	const path = `${A}/offer/draft-price.md`;
	value(await b.propose({ role: role.gmA, draft: draft(path, A, "Draft candle price", "Candles may sell at twelve dollars."), at: T0 }));
	const found = async (who: RoleId) => value(await b.search({ role: who, scopes: [A], query: "candles twelve dollars", limit: 5, mode: "historical", at: T0 })).hits.map((h) => h.path);
	const read = async (who: RoleId) => reason(await b.read({ role: who, path, mode: "historical", at: T0 }));
	assert.deepEqual(await found(role.workerA), [], "a reader of A who neither wrote it nor verifies A");
	assert.equal(await read(role.workerA), "unknown_claim");
	assert.deepEqual([await found(role.gmA), await found(role.directorA)], [[path], [path]], "its author and A's director");
	assert.deepEqual([await read(role.gmA), await read(role.directorA)], ["ok", "ok"]);
});

test("Unit: the worker never returns a proposed claim the caller may not see, so a hidden proposal costs control no file read", async () => {
	const returned: string[][] = [];
	const { b } = await setup((w) => ({ ...w, search: async (q) => {
		const answer = await w.search(q);
		returned.push(answer.hits.map((h) => h.path));
		return answer;
	} }));
	const path = `${A}/offer/hidden-price.md`;
	value(await b.propose({ role: role.gmA, draft: draft(path, A, "Hidden candle price", "Candles may sell at fourteen dollars."), at: T0 }));
	for (const [who, sees] of [[role.workerA, []], [role.gmA, [path]], [role.directorA, [path]]] as const) {
		returned.length = 0;
		for (const mode of ["historical", "current"] as const) value(await b.search({ role: who, scopes: [A], query: "candles fourteen dollars", limit: 5, mode, at: T0 }));
		assert.deepEqual(returned, [sees, []], `historical then current, for ${who === role.workerA ? "A's worker" : who === role.gmA ? "its author" : "A's director"}`);
	}
});

test("Unit: a worker that returns every proposed claim, as one older than control would, gets no hidden proposal past control", async () => {
	const { b } = await setup((w) => ({ ...w, search: (q) => w.search({ ...q, proposed: q.scopes }) }));
	const path = `${A}/offer/older-worker.md`;
	value(await b.propose({ role: role.gmA, draft: draft(path, A, "Older worker price", "Candles may sell at fifteen dollars."), at: T0 }));
	const found = async (who: RoleId) => value(await b.search({ role: who, scopes: [A], query: "candles fifteen dollars", limit: 5, mode: "historical", at: T0 })).hits.map((h) => h.path);
	assert.deepEqual([await found(role.workerA), await found(role.directorA)], [[], [path]]);
});

test("Unit: browse answers a directory whose only claims are hidden proposals as one never written, and its parent does not list it", async () => {
	const { b } = await setup();
	value(await b.propose({ role: role.gmA, draft: draft(`${A}/experiments/hidden-test.md`, A, "Hidden test", "Candle test note."), at: T0 }));
	const browse = async (who: RoleId, dir: string) => {
		const r = await b.browse({ role: who, dir, at: T0 });
		return r.ok ? (/experiments\//.test(r.value) ? "lists experiments" : "ok") : r.reason;
	};
	assert.deepEqual([await browse(role.workerA, `${A}/experiments`), await browse(role.workerA, `${A}/vendors`), await browse(role.workerA, A)], ["unknown_dir", "unknown_dir", "unknown_dir"], "A's worker, who may not see the proposal");
	assert.deepEqual([await browse(role.gmA, `${A}/experiments`), await browse(role.gmA, A)], ["ok", "lists experiments"], "its author");
	assert.deepEqual([await browse(role.directorA, `${A}/experiments`), await browse(role.directorA, A)], ["ok", "lists experiments"], "A's director");
	await publish(b, role.gmA, role.directorA, draft(`${A}/offer/seen.md`, A, "Seen offer", "Candle offer note."));
	assert.deepEqual([await browse(role.workerA, A), await browse(role.workerA, `${A}/experiments`)], ["ok", "unknown_dir"], "a claim it sees makes the venture's directory known, not the hidden one's");
	assert.equal(await browse(role.workerA, "roles/worker"), "ok", "a layout directory is always known");
});

test("Unit: supersede needs a current claim that names the old one in supersedes", async () => {
	const { b } = await setup();
	const old = await publish(b, role.gmA, role.directorA, draft(`${A}/offer/old-price.md`, A, "Old price", "Candles cost ten dollars."));
	value(await b.transition({ role: role.directorA, claim: old, act: "contest", at: T0 }));
	const unrelated = await publish(b, role.gmA, role.directorA, draft(`${A}/offer/unrelated.md`, A, "Shipping day", "Candles ship on Thursdays."));
	const pending = value(await b.propose({ role: role.gmA, draft: draft(`${A}/offer/pending-price.md`, A, "Pending price", "Candles cost eleven dollars.", { supersedes: old }), at: T0 })).claim as MemoryClaimId;
	const supersede = async (by?: MemoryClaimId) => reason(await b.transition({ role: role.directorA, claim: old, act: "supersede", at: T0, ...(by ? { by } : {}) }));
	assert.equal(await supersede(), "not_superseded", "no superseding claim");
	assert.equal(await supersede(unrelated), "not_superseded", "a claim that does not name it");
	assert.equal(await supersede(pending), "not_superseded", "a claim that names it but is not current");
	const newer = await publish(b, role.gmA, role.directorA, draft(`${A}/offer/new-price.md`, A, "New price", "Candles cost twelve dollars.", { supersedes: old }));
	assert.equal(await supersede(newer), "ok");
});

test("Unit: verify and revalidate check review_by against the window from that day, and only the scope's verifier moves a claim", async () => {
	const { b } = await setup();
	const priced = (slug: string) => draft(`${A}/offer/${slug}.md`, A, `Price ${slug}`, `Candle price note ${slug}.`, { kind: "price", review_by: "2026-12-30" });
	const late = value(await b.propose({ role: role.gmA, draft: priced("late"), at: T0 })).claim as MemoryClaimId;
	assert.equal(reason(await b.transition({ role: role.directorA, claim: late, act: "verify", at: dayAfter(T0, 21) })), "review_by_window", "review_by is already past on the verification day");
	const far = value(await b.propose({ role: role.gmA, draft: priced("far"), at: T0 })).claim as MemoryClaimId;
	assert.equal(reason(await b.transition({ role: role.directorA, claim: far, act: "verify", at: T0, review_by: "2027-01-10" })), "review_by_window", "31 days for a price");
	assert.equal(reason(await b.transition({ role: role.directorB, claim: far, act: "verify", at: T0 })), "unknown_claim", "another venture's director");
	assert.equal(reason(await b.transition({ role: role.directorA, claim: far, act: "verify", at: T0, review_by: "2027-01-09" })), "ok", "30 days fits");
	value(await b.transition({ role: role.directorA, claim: far, act: "contest", at: T0 }));
	assert.equal(reason(await b.transition({ role: role.directorA, claim: far, act: "revalidate", at: T0, review_by: "2027-01-10" })), "review_by_window");
});

test("Unit: expire is control's act: a role that asks for it is refused and the claim stays verified", async () => {
	const { b } = await setup();
	const path = `${A}/offer/holiday-cutoff.md`;
	const claim = await publish(b, role.gmA, role.directorA, draft(path, A, "Holiday order cutoff", "Holiday orders close on the fifteenth.", { review_by: "2026-12-20" }));
	const later = dayAfter(T0, 11);
	for (const who of [role.directorA, role.ceo, role.gmA]) assert.equal(reason(await b.transition({ role: who, claim, act: "expire", at: later })), "wrong_state");
	assert.equal(value(await b.read({ role: role.gmA, path, mode: "historical", at: later })).claim.status, "verified");
});

test("Unit: a mode other than historical reads as current", async () => {
	const { b } = await setup();
	const path = `${A}/offer/pending.md`;
	value(await b.propose({ role: role.gmA, draft: draft(path, A, "Pending candle note", "Candles pending review note."), at: T0 }));
	for (const mode of [undefined, "all", "Historical"] as unknown as Mode[]) {
		assert.deepEqual(value(await b.search({ role: role.gmA, scopes: [A], query: "candles pending review", limit: 5, mode, at: T0 })).hits, [], `mode ${String(mode)}`);
		assert.equal(reason(await b.read({ role: role.gmA, path, mode, at: T0 })), "not_current", `mode ${String(mode)}`);
	}
});

test("Unit: a search limit outside the worker's 1 to 100 is refused before the worker is asked", async () => {
	const { b, asked } = await setup();
	const ask = (limit: number) => b.search({ role: role.gmA, scopes: [A], query: "candles", limit, mode: "current", at: T0 });
	for (const limit of [0, 101, 2.5, Number.NaN]) assert.equal(reason(await ask(limit)), "invalid_limit", String(limit));
	assert.deepEqual(asked, []);
	assert.equal(reason(await ask(100)), "ok");
});

test("Unit: supersede refuses a superseding claim from another scope, and a draft's owner must be a role that may write in its scope", async () => {
	const { b } = await setup();
	const old = await publish(b, role.gmA, role.directorA, draft(`${A}/offer/old-price.md`, A, "Old price", "Candles cost ten dollars."));
	value(await b.transition({ role: role.directorA, claim: old, act: "contest", at: T0 }));
	const other = await publish(b, role.gmB, role.ceo, draft(`${B}/offer/new-price.md`, B, "New price", "Digest costs five dollars.", { supersedes: old }));
	assert.equal(reason(await b.transition({ role: role.directorA, claim: old, act: "supersede", by: other, at: T0 })), "not_superseded");
	const owned = await b.propose({ role: role.gmA, draft: draft(`${A}/offer/owned.md`, A, "Owned elsewhere", "Owned by B's GM.", { owner: role.gmB }), at: T0 });
	assert.deepEqual(owned.ok ? "ok" : [owned.reason, owned.errors], ["invalid_claim", ["owner is not a role that may write in this scope"]]);
	const unknown = await b.propose({ role: role.gmA, draft: draft(`${A}/offer/nobody.md`, A, "Owned by nobody", "Owned by no role.", { owner: newId("role") as RoleId }), at: T0 });
	assert.deepEqual(unknown.ok ? "ok" : [unknown.reason, unknown.errors], ["invalid_claim", ["owner is not a role that may write in this scope"]]);
	assert.equal(reason(await b.propose({ role: role.gmA, draft: draft(`${A}/offer/worker-owned.md`, A, "Owned by A's worker", "Owned by a worker of A.", { owner: role.workerA }), at: T0 })), "ok", "another role that may write in A");
});

test("Unit: a GM reads and verifies only roles/worker claims that a worker of its own business wrote", async () => {
	const { b } = await setup();
	const path = "roles/worker/batch-labels.md";
	const claim = value(await b.propose({ role: role.workerA, draft: draft(path, "roles/worker", "Label batches before packing", "Label each candle batch before packing it."), at: T0 })).claim as MemoryClaimId;
	assert.equal(reason(await b.read({ role: role.gmB, path, mode: "historical", at: T0 })), "forbidden_scope", "another business's GM");
	assert.equal(reason(await b.read({ role: role.gmB, path: "roles/worker/nothing-here.md", mode: "historical", at: T0 })), "forbidden_scope", "and it cannot tell a missing file from a refused one");
	assert.equal(reason(await b.transition({ role: role.gmB, claim, act: "verify", at: T0 })), "unknown_claim");
	assert.deepEqual(value(await b.search({ role: role.gmB, scopes: ["roles/worker"], query: "label candle batch", limit: 5, mode: "historical", at: T0 })).refused, ["roles/worker"]);
	assert.equal(reason(await b.browse({ role: role.gmB, dir: "roles/worker", at: T0 })), "forbidden_scope");
	assert.equal(reason(await b.read({ role: role.gmA, path, mode: "historical", at: T0 })), "ok", "its own business's GM");
	assert.equal(reason(await b.transition({ role: role.gmA, claim, act: "verify", at: T0 })), "ok");
	assert.equal(reason(await b.read({ role: role.workerA, path, mode: "current", at: T0 })), "ok", "a member of the role");
});

test("L154: a claim is read by the id a record cites it by, and a hidden one answers as an id of no claim", async () => {
	const { b } = await setup();
	const path = "roles/worker/seal-lids.md";
	const claim = value(await b.propose({ role: role.workerA, draft: draft(path, "roles/worker", "Seal lids after the wax sets", "Seal each candle lid after the wax sets."), at: T0 })).claim as MemoryClaimId;
	const byId = (who: RoleId, id: string, mode: "current" | "historical" = "historical") => b.read({ role: who, path: id, mode, at: T0 });
	const read = value(await byId(role.gmA, claim));
	assert.deepEqual([read.path, read.claim.id, read.claim.status], [path, claim, "proposed"], "its verifier reads the proposal, with its path");
	assert.equal(reason(await byId(role.gmA, claim, "current")), "not_current");
	assert.equal(reason(await byId(role.gmA, newId("memory_claim"))), "unknown_claim", "an id of no claim");
	assert.equal(reason(await byId(role.gmB, claim)), "unknown_claim", "another business's GM learns nothing");
	const own = value(await b.propose({ role: role.gmA, draft: draft(`${A}/offer/a-lids.md`, A, "Lids seal late", "Lids seal late."), at: T0 })).claim as MemoryClaimId;
	assert.equal(reason(await byId(role.gmA, own)), "ok");
	assert.equal(reason(await byId(role.gmB, own)), "unknown_claim", "nor of a claim in a scope it may not read");
});

test("Unit: transition tells a role nothing of a claim it may not read: a missing id and a hidden claim are refused alike", async () => {
	const { b } = await setup();
	const proposed = value(await b.propose({ role: role.gmA, draft: draft(`${A}/offer/hidden-proposed.md`, A, "Hidden proposed", "Candle note one."), at: T0 })).claim as MemoryClaimId;
	const verified = await publish(b, role.gmA, role.directorA, draft(`${A}/offer/hidden-verified.md`, A, "Hidden verified", "Candle note two."));
	const worker = value(await b.propose({ role: role.workerA, draft: draft("roles/worker/hidden-worker.md", "roles/worker", "Hidden worker", "Worker note."), at: T0 })).claim as MemoryClaimId;
	const verify = async (who: RoleId, claim: MemoryClaimId) => reason(await b.transition({ role: who, claim, act: "verify", at: T0 }));
	assert.deepEqual(
		[await verify(role.gmB, newId("memory_claim") as MemoryClaimId), await verify(role.gmB, proposed), await verify(role.gmB, verified), await verify(role.gmB, worker)],
		["unknown_claim", "unknown_claim", "unknown_claim", "unknown_claim"],
		"B's GM: an unknown id, A's proposed and verified claims, and a claim by A's worker",
	);
	// A reader of the scope who may not verify it sees a verified claim, and still not another role's proposed one.
	assert.equal(reason(await b.transition({ role: role.workerA, claim: verified, act: "contest", at: T0 })), "not_verifier");
	assert.equal(await verify(role.workerA, proposed), "unknown_claim");
	// A verifier learns the state.
	assert.equal(await verify(role.directorA, verified), "wrong_state");
});

test("Unit: an act outside the lifecycle is refused invalid_act, not thrown", async () => {
	const { b } = await setup();
	const claim = await publish(b, role.gmA, role.directorA, draft(`${A}/offer/acts.md`, A, "Acts", "Candle acts note."));
	for (const act of ["bogus", "toString", "__proto__"]) assert.equal(reason(await b.transition({ role: role.directorA, claim, act: act as never, at: T0 })), "invalid_act", act);
});

test("Unit: a commit that repeats another commit's Event trailer is malformed, and the event keeps naming the first commit", async () => {
	const { b, dir } = await setup();
	const git = repo(dir);
	const w: Write = { event: newId("event"), type: "claim.proposed", actor: role.gmA, claim: newId("memory_claim") as MemoryClaimId, path: `${A}/offer/dup.md`, scope: A, business: biz.a, act: "propose", from: null, to: "proposed" };
	const first = (await git.write(await git.head(), { "junk.txt": "1" }, messageOf(w), T0)) as string;
	const again = (await git.write(first, { "junk.txt": "2" }, messageOf(w), T0)) as string;
	assert.deepEqual(await b.replay(T0), { events: [w.event], malformed: [again] }, "both commits in one replay");
	const later = (await git.write(again, { "junk.txt": "3" }, messageOf(w), T0)) as string;
	assert.deepEqual(await b.replay(T0), { events: [], malformed: [later] }, "a repeat after the event was appended");
	assert.deepEqual((await s.admin.query("select payload ->> 'commit' as c from event where id = $1", [w.event])).rows.map((r) => r.c), [first]);
	const alerts = (await s.admin.query("select payload from event where type = 'brain.commit_malformed' and payload ->> 'commit' = any($1) order by seq", [[again, later]])).rows;
	assert.deepEqual(alerts.map((r) => [r.payload.commit, r.payload.errors]), [[again, ["Event repeats another commit's"]], [later, ["Event repeats another commit's"]]]);
});

test("Unit: a commit whose Event trailer names another event type's id is malformed, and a later write's event is still appended", async () => {
	const { b, dir } = await setup();
	const git = repo(dir);
	const w = (event: string, slug: string): Write => ({ event, type: "claim.proposed", actor: role.gmA, claim: newId("memory_claim") as MemoryClaimId, path: `${A}/offer/${slug}.md`, scope: A, business: biz.a, act: "propose", from: null, to: "proposed" });
	const bare = (await git.write(await git.head(), { "junk.txt": "0" }, "a commit with no trailers\n", T0)) as string;
	assert.deepEqual((await b.replay(T0)).malformed, [bare]);
	// An alert, whose payload names the commit it is about, and an event whose payload names no commit at all.
	const alert = (await s.admin.query("select id from event where type = 'brain.commit_malformed' and payload ->> 'commit' = $1", [bare])).rows[0].id as string;
	const other = newId("event");
	await s.control.query("select append_event($1, 'watchdog.alert', $2, null, (select id from policy_version where entity = $2 order by version desc limit 1), '{}'::jsonb)", [other, entity]);
	const forged = (await git.write(bare, { "junk.txt": "1" }, messageOf(w(alert, "forged")), T0)) as string;
	const foreign = (await git.write(forged, { "junk.txt": "2" }, messageOf(w(other, "foreign")), T0)) as string;
	const good = w(newId("event"), "good");
	await git.write(foreign, { "junk.txt": "3" }, messageOf(good), T0);
	assert.deepEqual(await b.replay(T0), { events: [good.event], malformed: [forged, foreign] });
	const typeOf = async (id: string) => (await s.admin.query("select type from event where id = $1", [id])).rows.map((r) => r.type);
	assert.deepEqual([await typeOf(alert), await typeOf(other)], [["brain.commit_malformed"], ["watchdog.alert"]], "both events stay as they were");
});

test("Unit: a ref lock held for over a minute comes back locked, writes nothing, and the write lands once the lock is cleared", async () => {
	const { b, dir } = await setup();
	const git = repo(dir);
	const head = await git.head();
	const lock = join(dir, "refs", "heads", "main.lock");
	writeFileSync(lock, "");
	const old = new Date(Date.now() - 61_000);
	utimesSync(lock, old, old);
	const d = draft(`${A}/offer/stale-lock.md`, A, "Stale lock", "Candles behind a stale lock.");
	assert.equal(reason(await b.propose({ role: role.gmA, draft: d, at: T0 })), "locked");
	assert.equal(await git.head(), head);
	rmSync(lock);
	value(await b.propose({ role: role.gmA, draft: d, at: T0 }));
});

test("Unit: control returns at most limit hits, whatever the worker sends", async () => {
	const { b } = await setup((w) => ({ ...w, search: (q) => w.search({ ...q, limit: 100 }) }));
	for (const n of ["one", "two", "three"]) await publish(b, role.gmA, role.directorA, draft(`${A}/offer/many-${n}.md`, A, `Many ${n}`, `Candle many ${n}.`));
	assert.equal(value(await b.search({ role: role.gmA, scopes: [A], query: "candle many", limit: 2, mode: "current", at: T0 })).hits.length, 2);
});

test("G-45: a claim one day past review_by is absent from search, its README and a current-mode read", async () => {
	const { b } = await setup();
	const path = `${A}/offer/holiday-cutoff.md`;
	await publish(b, role.gmA, role.directorA, draft(path, A, "Holiday order cutoff", "Holiday orders close on the fifteenth.", { review_by: "2026-12-20" }));
	const next = dayAfter(T0, 11);
	assert.equal(reason(await b.read({ role: role.gmA, path, mode: "current", at: dayAfter(T0, 10) })), "ok", "current through its review_by day");
	assert.match(value(await b.browse({ role: role.gmA, dir: `${A}/offer`, at: dayAfter(T0, 10) })), /Holiday order cutoff/);
	// Before the daily job runs, the claim is already gone from each current view.
	assert.doesNotMatch(value(await b.browse({ role: role.gmA, dir: `${A}/offer`, at: next })), /Holiday order cutoff/, "browse lists only claims current at read time");
	assert.deepEqual(value(await b.search({ role: role.gmA, scopes: [A], query: "holiday orders close", limit: 5, mode: "current", at: next })).hits, []);
	assert.equal(reason(await b.read({ role: role.gmA, path, mode: "current", at: next })), "not_current");
	assert.deepEqual((await b.expire(next)).map((m) => m.path), [path]);
	assert.deepEqual((await b.expire(next)).length, 0, "a second run moves nothing");
	assert.doesNotMatch(value(await b.browse({ role: role.gmA, dir: `${A}/offer`, at: next })), /Holiday order cutoff/);
	assert.deepEqual(value(await b.search({ role: role.gmA, scopes: [A], query: "holiday orders close", limit: 5, mode: "current", at: next })).hits, []);
	assert.equal(reason(await b.read({ role: role.gmA, path, mode: "current", at: next })), "not_current");
	assert.equal(value(await b.read({ role: role.gmA, path, mode: "historical", at: next })).claim.status, "expired");
});

test("G-46: an author never verifies, only a designated verifier does, and a claim fits its folder and review window", async () => {
	const { b } = await setup();
	const lesson = value(await b.propose({ role: role.ceo, draft: draft("portfolio/cohort-lesson.md", "portfolio", "Cohorts churn in month two", "Month two loses the most subscribers."), at: T0 }));
	assert.equal(reason(await b.transition({ role: role.ceo, claim: lesson.claim as MemoryClaimId, act: "verify", at: T0 })), "not_verifier", "a portfolio claim the CEO wrote and verified is refused");
	const own = value(await b.propose({ role: role.directorA, draft: draft(`${A}/decisions/price-floor.md`, A, "Price floor", "The floor is twelve dollars."), at: T0 }));
	assert.equal(reason(await b.transition({ role: role.directorA, claim: own.claim as MemoryClaimId, act: "verify", at: T0 })), "author_verifies");
	assert.equal(reason(await b.transition({ role: role.gmB, claim: own.claim as MemoryClaimId, act: "verify", at: T0 })), "unknown_claim", "another business's GM cannot read it");
	value(await b.transition({ role: role.reviewer, claim: lesson.claim as MemoryClaimId, act: "verify", at: T0 }));
	assert.equal(reason(await b.propose({ role: role.gmA, draft: draft(`${A}/offer/x.md`, B, "Mismatch", "Wrong folder."), at: T0 })), "scope_mismatch");
	assert.equal(reason(await b.propose({ role: role.gmB, draft: draft(`${A}/offer/y.md`, A, "Not mine", "Another venture."), at: T0 })), "not_author");
	assert.equal(reason(await b.propose({ role: role.gmA, draft: draft(`${A}/offer/z.md`, A, "Supplier price", "Wax costs four dollars a kilo.", { kind: "price", review_by: "2027-02-01" }), at: T0 })), "review_by_window", "a price claim reviews within 30 days");
});

test("G-29: the brain supplies authority's claims, and one that expired yesterday is not current", async () => {
	const { b } = await setup();
	const id = await publish(b, role.gmA, role.directorA, draft(`${A}/offer/wax-supplier.md`, A, "Wax supplier lead time", "Wax arrives in five days.", { review_by: "2026-12-20" }));
	const at = dayAfter(T0, 11);
	const claims = await b.claims([id, newId("memory_claim") as MemoryClaimId]);
	assert.deepEqual([...claims.keys()], [id], "a claim the brain does not hold is absent, so authority finds it not current");
	assert.equal(isCurrentClaim(claims.get(id), T0), true);
	assert.equal(isCurrentClaim(claims.get(id), at), false, "its review_by was yesterday");
});
