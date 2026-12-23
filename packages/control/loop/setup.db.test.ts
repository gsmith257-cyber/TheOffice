// The company's setup on Postgres (L132, docs/runbooks/first-pilot.md): on a new database the operator's three commands
// leave a company that a production control starts for, with every role's permissions signed, and nothing twice.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node --test packages/control/loop/setup.db.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "../../db/db-test.ts";
import { type IsoDay, OWNER_DECISION_IDS, parseOwnerDecisions } from "../../core/authority/owner-decisions.ts";
import { newId } from "../../core/ids.ts";
import { deciders } from "../authority/delegations.ts";
import { type Scratch, scratch } from "../treasury/fixture.ts";
import { type ControlDeps, startControl } from "./main.ts";
import { charterDecisions, COMPANY_ROLES, type Records, type Signed } from "./setup.ts";

const SETUP = fileURLToPath(new URL("./setup.ts", import.meta.url));
const NAME = "Agentic First LLC";
const owner = generateKeyPairSync("ed25519");
const dir = mkdtempSync(join(tmpdir(), "setup-"));
const file = (name: string, text: string) => (writeFileSync(join(dir, name), text), join(dir, name));
const pem = (k: KeyObject, type: "pkcs8" | "spki") => k.export({ type, format: "pem" }) as string;
const key = file("owner.pem", pem(owner.privateKey, "pkcs8"));
const publicKey = file("owner.pub", pem(owner.publicKey, "spki"));

let s: Scratch;
let url: string;
before(async () => {
	s = await scratch("setup");
	const u = new URL(s.url);
	u.username = "office_control";
	url = u.toString();
});
after(() => s.drop());

// One command as the operator runs it, with control's own database role.
function setup(...args: string[]) {
	const r = spawnSync(process.execPath, [SETUP, ...args], { encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH, DATABASE_URL: url, OWNER_PUBLIC_KEY: publicKey } });
	return { status: r.status, out: r.stdout, err: r.stderr };
}
const printed = <T>(r: ReturnType<typeof setup>): T => (assert.equal(r.status, 0, r.err), JSON.parse(r.out) as T);
const start = (entity: string) =>
	startControl(
		{ OFFICE_ENV: "production", DATABASE_URL: url, ENTITY: entity as never, ENTITY_TZ: "America/Denver", PORT: 0, EXECUTOR_INTERNAL: "http://127.0.0.1:9", SITES_DOMAIN: "sites.test", COMMIT: "c".repeat(40), IMAGE_DIGEST: `sha256:${"d".repeat(64)}` },
		{
			keys: { owner: owner.publicKey, signing: generateKeyPairSync("ed25519").privateKey, internal: randomBytes(32).toString("base64url"), unsubscribe: randomBytes(32) },
			ports: { backfill: async () => [], versions: async () => [], dispatch: async () => ({ started: [], running: false }), bankFeed: async () => ({ ok: false, reason: "no_token" }), effects: async () => [] } as unknown as ControlDeps["ports"],
			clock: { now: () => new Date().toISOString() as never, every: () => () => undefined },
			log: () => undefined,
		},
	);
const n = async (sql: string) => (await s.admin.query(sql)).rows[0].n as number;

test("the charter's table drafts every owner decision in the record's own shape, with no link and its own date", () => {
	const d = charterDecisions(readFileSync(new URL("../../../docs/spec/01-charter.md", import.meta.url), "utf8"), "2027-02-28" as IsoDay);
	assert.deepEqual(Object.keys(d).sort(), [...OWNER_DECISION_IDS].sort());
	assert.ok(parseOwnerDecisions(d).ok, JSON.stringify(parseOwnerDecisions(d)));
	assert.deepEqual([d["O-1"]?.decided_on, d["O-1"]?.review_on], ["2026-11-30", "2028-02-28"]);
	assert.match(d["O-1"]?.answer ?? "", /^Agentic First LLC, a single-member LLC/);
	assert.ok(Object.values(d).every((x) => !x.answer.includes("](")), "no Markdown link");
	// 29 February has no day a year later.
	assert.equal(charterDecisions("| O-1 | What | decided | Yes. |", "2028-02-29" as IsoDay)["O-1"]?.review_on, "2029-02-28");
});

test("L132: three commands open the company, sign its policy, decisions and permissions offline, and record them, and only then a production control starts", async () => {
	const opened = setup("open", NAME);
	const records = printed<Records>(opened);
	const { entity } = records;
	assert.equal(opened.err.trim(), `ENTITY=${entity}`);
	assert.deepEqual((await s.admin.query("select id, name from entity")).rows, [{ id: entity, name: NAME }]);
	assert.deepEqual((await s.admin.query("select name from role where business is null order by name")).rows.map((r) => r.name), [...COMPANY_ROLES].sort());
	assert.deepEqual((await s.admin.query("select entity, cleared_cents::int as cleared from treasury")).rows, [{ entity, cleared: 0 }], "its treasury, empty");
	assert.equal((records.policy?.policy as { entity: string }).entity, entity, "the launch policy, for this company");
	// Opened and unsigned, no production control starts: it lacks every decision, and the policy.
	await assert.rejects(start(entity), /owner_decision_missing:O-1/);

	// A slip in the edited file is named before anything is signed, and the key prints nowhere.
	const slip = setup("sign", file("slip.json", JSON.stringify({ ...records, decisions: { ...records.decisions, decisions: { ...(records.decisions?.decisions as object), "O-7": undefined } } })), key);
	assert.deepEqual([slip.status, slip.out, slip.err.trim()], [1, "", "setup: decisions: O-7 is missing"]);
	const signed = printed<Signed>(setup("sign", file("records.json", opened.out), key));
	assert.ok(signed.policy && signed.decisions && signed.delegations);

	// Another key's signature records nothing.
	const other = file("other.pem", pem(generateKeyPairSync("ed25519").privateKey, "pkcs8"));
	const forged = setup("record", file("forged.json", setup("sign", join(dir, "records.json"), other).out));
	assert.equal(forged.status, 1);
	assert.deepEqual([JSON.parse(forged.out).recorded, JSON.parse(forged.out).refused], [[], ["policy: owner_signature_required", "decisions: owner_signature_required", "delegations: owner_signature_required"]]);
	assert.equal(await n("select (select count(*) from policy_version)::int + (select count(*) from owner_decision_record)::int + (select count(*) from delegation)::int as n"), 0);

	const done = file("signed.json", JSON.stringify(signed));
	assert.deepEqual(printed(setup("record", done)), { recorded: ["policy", "decisions", "delegations"], refused: [], start: [] });
	const c = await start(entity);
	await c.stop();
	// Every company role that decides may now, and none waits on the owner.
	const roles = await deciders(s.control, entity);
	assert.deepEqual(roles.map((r) => [r.title, r.waiting]).sort(), ["ceo", "controller", "independent_reviewer", "platform_lead"].map((t) => [t, []]));

	// Each command again: nothing left to sign, and nothing recorded twice.
	const again = printed<Records>(setup("open", NAME));
	assert.deepEqual(again, { entity, policy: null, decisions: null, delegations: null });
	const counts = "select (select count(*) from policy_version)::int + (select count(*) from owner_decision_record)::int + (select count(*) from event where type = 'delegation.signed')::int as n";
	const before = await n(counts);
	assert.deepEqual(printed<{ refused: string[] }>(setup("record", done)).refused, []);
	assert.equal(await n(counts), before);
	assert.equal(await n("select count(*)::int as n from role"), COMPANY_ROLES.length);
});

test("L132: a database holds one company, and the director joins it when the owner activates the role", async () => {
	const wrong = setup("open", "Another LLC");
	assert.deepEqual([wrong.status, wrong.out], [1, ""]);
	assert.match(wrong.err, /this database's company is Agentic First LLC, not Another LLC/);
	const r = printed<Records>(setup("open", NAME, "--director"));
	assert.deepEqual([r.policy, r.decisions], [null, null]);
	const director = (await s.admin.query("select id from role where name = 'director'")).rows[0].id;
	assert.deepEqual((r.delegations?.delegations as { role: string; kind: string }[]).map((d) => [d.role, d.kind]), ["spend", "data", "scope", "staff", "infra"].map((k) => [director, k]));
	await s.admin.query("insert into entity values ($1, 'A second one')", [newId("legal_entity")]);
	assert.match(setup("open", NAME).err, /more than one entity/);
	assert.equal(setup("shut", NAME).status, 2);
	assert.equal(setup("open").status, 2);
});
