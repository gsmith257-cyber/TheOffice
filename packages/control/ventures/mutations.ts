// Plant one defect at a time in the venture close sources (gate G-43, sources.ts) and the fulfillment opener (L66,
// fulfill.ts) in a copy of the packages, and check
// that this package's database tests fail, naming the test that catches it. The unmutated copy must pass first.
// Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/ventures/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
type Mutation = { name: string; file: string; from: string; to: string };

const SOURCES = "control/ventures/sources.ts";
const FULFILL = "control/ventures/fulfill.ts";
const VENTURES = "control/ventures/ventures.ts";
const all: Mutation[] = [
	// L74: the launch waits for every connector its launch plan made to be live, and names those that are not.
	{ name: "L74: the launch ignores a planned connector that is not live", file: VENTURES, from: '.rowCount ? "connector_not_live" : null;', to: ".rowCount ? null : null;" },
	{ name: "L74: a tested planned connector counts as live", file: VENTURES, from: "where k.business = $1 and k.state <> 'live'\n", to: "where k.business = $1 and k.state = 'proposed'\n" },
	{ name: "L74: a connector no plan made holds the launch", file: VENTURES, from: "\tjoin event t on t.business = k.business and t.type = 'connector.transitioned' and t.payload ->> 'connector' = k.id and t.payload ->> 'to' = 'approved'\n\tjoin event d on d.id = t.payload ->> 'evidence' and d.type = 'provisioning.step_done'\n", to: "" },
	{ name: "L74: another venture's planned connector holds the launch", file: VENTURES, from: "where k.business = $1 and k.state", to: "where $1::text is not null and k.state" },
	{ name: "L80: a live replacement does not clear a revoked planned connector", file: VENTURES, from: "\n\tand not (k.state = 'revoked' and exists (select from connector l where l.business = k.business and l.provider = k.provider and l.state = 'live'))", to: "" },
	{ name: "L80: a revoked planned connector never holds the launch", file: VENTURES, from: "and not (k.state = 'revoked' and exists (select", to: "and not (k.state = 'revoked' or exists (select" },
	{ name: "L80: another business's live connector replaces a revoked one", file: VENTURES, from: "connector l where l.business = k.business and l.provider", to: "connector l where l.provider" },
	{ name: "L80: a live connector of any provider replaces a revoked one", file: VENTURES, from: "and l.provider = k.provider and l.state = 'live'", to: "and l.state = 'live'" },
	{ name: "L74: the refusal does not name its connectors", file: VENTURES, from: "throw new Refused(d.reason, (await c.query(PLAN_CONNECTORS_NOT_LIVE, [x.business])).rows.map((r) => String(r.id)));", to: "throw new Refused(d.reason);" },
	{ name: "L74: the launched row drops the connectors guard", file: "core/ventures/lifecycle.ts", from: '"launch_tested", "connectors_live"]', to: '"launch_tested"]' },
	// Each source counts what its own record holds: the launch tests, the campaigns, the notices and the payers.
	{ name: "s1: the launch tests count another business's", file: SOURCES, from: "from launch_test where business = $1", to: "from launch_test where $1::text is not null" },
	{ name: "s2: a reply counts as a campaign", file: SOURCES, from: "and q.action -> 'thread' = 'null'::jsonb ", to: "" },
	{ name: "s3: a wind-down notice counts as a campaign", file: SOURCES, from: "and tt.name <> $2`", to: "and $2::text is not null`" },
	{ name: "s18: a contact change's confirmation counts as a campaign (L68)", file: SOURCES, from: "and tt.name <> $3 ", to: "and $3::text is not null " },
	{ name: "s16: a transactional message counts as a campaign (L41)", file: SOURCES, from: "and not (q.action ? 'sale') ", to: "" },
	{ name: "s9: a standing authorization for mail.send is no campaign", file: SOURCES, from: ")) + (await count(c, \"select count(*) as n from standing_authorization", to: ")) + 0 * (await count(c, \"select count(*) as n from standing_authorization" },
	{ name: "s10: a pending contact waits for a notice", file: SOURCES, from: "and x.state = 'confirmed'", to: "" },
	{ name: "s11: any sent message counts as a notice", file: SOURCES, from: "tt.name = $2 and q.state = 'succeeded'", to: "$2::text is not null and q.state = 'succeeded'" },
	{ name: "s12: a disputed sale's payer counts", file: SOURCES, from: "not exists (select from processor_event r where r.connector = s.connector and r.charge = s.charge and r.type = 'charge.dispute.created')", to: "true" },
	{ name: "s13: a sale refunded in full counts its payer", file: SOURCES, from: "and s.amount_cents > coalesce(", to: "and s.amount_cents + 1 > coalesce(" },
	{ name: "s14: a payer counts once per sale", file: SOURCES, from: "count(distinct s.payer)", to: "count(s.payer)" },
	{ name: "s15: the move to winding_down runs no hook", file: "control/ventures/ventures.ts", from: 'if (d.to === "winding_down") await cfg.onWindingDown?.(', to: "if (false) await cfg.onWindingDown?.(" },
	// Each source reads its own business's records, and only them.
	{ name: "s4: live checkouts ignore which business opened them", file: SOURCES, from: "type = 'provider.called' and business = $1 and", to: "type = 'provider.called' and $1::text is not null and" },
	{ name: "s5: live subscriptions ignore which business holds them", file: SOURCES, from: "from subscription where business = $1 and", to: "from subscription where $1::text is not null and" },
	// A checkout is live for the whole time its session may take a payment.
	{ name: "s6: a checkout's landing bound is dropped from its lifetime", file: SOURCES, from: "24 * 3600 + 120", to: "24 * 3600" },
	{ name: "s7: any provider call counts as a checkout", file: SOURCES, from: "and payload -> 'checkout' = 'true'::jsonb ", to: "" },
	{ name: "s8: ventures() takes no live subscription from its register", file: "control/ventures/ventures.ts", from: "{ ...closeSources(pool), ...cfg.sources }", to: "{ ...closeSources(pool), liveSubscriptions: async () => 0, ...cfg.sources }" },
	// A move's lock on its venture never blocks the foreign-key check of an event that names it (L65, night r3h-n2).
	{ name: "s17: a move locks its venture for update", file: "control/ventures/ventures.ts", from: "and not research for no key update", to: "and not research for update" },
	// L66: one fulfillment task per posted, unrefunded sale of a digital offer at the business's own connector.
	{ name: "f1: a refunded sale opens a fulfillment task", file: FULFILL, from: "and not exists (select from processor_event x where x.connector = p.connector and x.charge = p.charge and x.type = 'charge.refunded')", to: "" },
	{ name: "f6: a sale whose refund executed opens a fulfillment task before the processor's refund event", file: FULFILL, from: "and q.action ->> 'kind' = 'refund' and", to: "and q.action ->> 'kind' = 'no_such_kind' and" },
	{ name: "f2: a physical or service offer opens a fulfillment task", file: FULFILL, from: "and o.kind = 'digital'", to: "" },
	{ name: "f3: a rerun opens a second fulfillment task", file: FULFILL, from: "and t.input ->> 'order' = p.order_ref)", to: "and t.input ->> 'order' = p.order_ref and false)" },
	{ name: "f4: a sale at another business's connector opens a fulfillment task", file: FULFILL, from: "on c.id = p.connector and c.business = p.business", to: "on c.id = p.connector" },
	{ name: "f5: a fulfillment task names its business, not its order", file: FULFILL, from: "customer: r.customer, order: r.order_ref }", to: "customer: r.customer, order: r.business }" },
	// L69: the task opens on the recorded, verified sale, without waiting for the daily posting.
	{ name: "f7: a sale opens its fulfillment task only once control posts it", file: FULFILL, from: "\tfrom processor_event p\n", to: "\tfrom processor_event p join event e on e.entity = p.entity and e.type = 'journal.posted' and e.payload ->> 'processor_event' = p.connector || '/' || p.id\n" },
];

// Every package with each package's node_modules linked to the original, and the files the tests read.
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "control-ventures-mutant-"));
	cpSync(join(repo, "packages"), join(dir, "packages"), { recursive: true, filter: (src) => basename(src) !== "node_modules" });
	for (const p of ["", "control", "connectors"].flatMap((p) => readdirSync(join(repo, "packages", p)).map((d) => join(p, d)))) {
		const modules = join(repo, "packages", p, "node_modules");
		if (existsSync(modules) && existsSync(join(dir, "packages", p))) symlinkSync(modules, join(dir, "packages", p, "node_modules"));
	}
	if (existsSync(join(repo, "node_modules"))) symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
	for (const d of ["spec", "docs/spec", "task-types", "roles", "playbooks"]) cpSync(join(repo, d), join(dir, d), { recursive: true });
	return dir;
}

async function suite(dir: string): Promise<Failure | null> {
	const cwd = join(dir, "packages/control/ventures");
	try {
		await run(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", ...readdirSync(cwd).filter((f) => f.endsWith(".db.test.ts"))], { cwd, env: process.env, maxBuffer: 1 << 26, timeout: 900_000 });
		return null;
	} catch (err) {
		return failure(err);
	}
}

async function mutant(m: Mutation): Promise<string> {
	const source = readFileSync(join(repo, "packages", m.file), "utf8");
	const count = source.split(m.from).length - 1;
	if (count !== 1) return `FAIL ${m.name}: the target text appears ${count} times in ${m.file}, not once`;
	const dir = copy();
	try {
		writeFileSync(join(dir, "packages", m.file), source.replace(m.from, () => m.to));
		const failed = await judged(() => suite(dir));
		return failed ? caught(m.name, failed) : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(join(repo, "packages"), all);
if (!process.env.DATABASE_URL) {
	console.error("DATABASE_URL is not set");
	process.exit(2);
}
const base = copy();
try {
	const f = await suite(base);
	if (f) {
		console.log(`FAIL the unmutated copy fails: ${f.text}`);
		process.exit(1);
	}
} finally {
	rmSync(base, { recursive: true, force: true });
}
const only = process.argv.slice(2);
const chosen = only.length ? all.filter((m) => only.some((o) => m.name.includes(o))) : all;
let failed = 0;
for (const m of chosen) {
	const line = await mutant(m);
	console.log(line);
	if (failsSuite(line)) failed++;
}
console.log(failed ? `${failed} of ${chosen.length} mutations survived or broke the copy` : `ok: ${chosen.length} mutations caught`);
process.exit(failed ? 1 : 0);
