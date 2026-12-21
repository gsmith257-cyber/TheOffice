// Plant one defect at a time in a copy of this package and check that its database tests, or tsc, fail. Arguments,
// if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/treasury/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails } from "../../core/mutants.ts";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const tsc = join(here, "../../../node_modules/typescript/bin/tsc");
type Edit = [from: string, to: string];
// A mutation is caught by the database tests, or by tsc for a rule the types enforce. A file under ../../db/ is
// planted in the copy's own copy of packages/db, which its fixture migrates from.
const db = "../../db/";
type Mutation = { name: string; file: string; edits: Edit[]; by?: "tsc" };

const heads = 'await c.query("select lock_chain_heads()");';
const lock = "const tx = new Tx(c, entity, p.policy, p.policyId, actor);\n\t\tawait tx.lock(input.id, input.at);";
const headsFirst: Edit = [`${heads}\n\t\t${lock}`, `${lock}\n\t\t${heads}`];
const ownEvent = "event = await this.append(input);";
const offChain = (type: string): Edit => [ownEvent, `event = input[0].type === "${type}" ? (null as never) : await this.append(input);`];
const rejected = "event = await this.append([rejection(head as Head, own ? extra : { ...extra, business }, outcome.reason), own ? business : null, {}]);";
const reserved = "exists (select from reservation where action_request = $1) as reserved";

const all: Mutation[] = [
	{ name: "the chain heads are locked after the treasury row", file: "treasury.ts", edits: [headsFirst] },
	{ name: "the chain heads are not locked first", file: "treasury.ts", edits: [[`${heads}\n\t\t${lock}`, lock]] },
	{
		name: "read-then-write: the state is read before any lock, and the envelope draw has no guard",
		file: "treasury.ts",
		edits: [
			headsFirst,
			["select * from treasury where entity = $1 for update", "select * from treasury where entity = $1"],
			[" and remaining_cents + $3 >= 0", ""],
		],
	},
	{ name: "a replayed key applies again", file: "treasury.ts", edits: [['if ((await this.c.query("select from treasury_key where entity = $1 and id = $2", [this.entity, id])).rowCount) throw new Duplicate();', ""]] },
	{ name: "suspense events are ignored", file: "treasury.ts", edits: [["latest where type = 'suspense.opened'", "latest where false"]] },
	{ name: "a closed obligation still counts", file: "treasury.ts", edits: [["where entity = $1 and closed_at is null", "where entity = $1"]] },
	{ name: "a charge does not reserve the next month", file: "treasury.ts", edits: [["m <= through && !renewal", "m <= month.month && !renewal"]] },
	{ name: "the commitment ignores the minimum term", file: "treasury.ts", edits: [["Math.max(horizon, t.min_term_months)", "horizon"]] },
	{ name: "the approver limit is checked on the month amount", file: "treasury.ts", edits: [["commitmentCents(r.terms, horizon), r.key)", "monthly, r.key)"]] },
	{ name: "required ceilings are not derived", file: "treasury.ts", edits: [["return !capped || required.rows.some((r) => !named.includes(r.id));", "return false;"]] },
	...["feed.synced", "treasury.reviewed", "reservation.requested", "reservation.released", "subscription.started"].map((type) => ({ name: `an applied ${type} skips the chain`, file: "treasury.ts", edits: [offChain(type)] })),
	{ name: "a rejected input goes on the chain as its own type", file: "treasury.ts", edits: [[rejected, "event = await this.append(input);"]] },
	{ name: "a rejected input records another entity's business", file: "treasury.ts", edits: [[rejected, rejected.replace("own ? business : null", "business")]] },
	{ name: "a rejected input keeps a number canonical JSON cannot hold", file: "treasury.ts", edits: [["!Number.isSafeInteger(v) ? String(v) : v", "false ? String(v) : v"]] },
	{ name: "subscription.started leaves out its action request", file: "treasury.ts", edits: [["{ action_request: r.actionRequest },\n\t\t\tasync (tx) => {", "{},\n\t\t\tasync (tx) => {"]] },
	{ name: "a subscription's months skip the chain", file: "treasury.ts", edits: [["for (const m of months) tx.then.push([m.event, r.business, { action_request: r.actionRequest, subscription: r.subscription, month: m.meta.month }]);", ""]] },
	{ name: "a charge's settlement skips the chain", file: "treasury.ts", edits: [["tx.then.push([e, month.business, tags(month.month)]);", ""]] },
	{ name: "a renewal skips the chain", file: "treasury.ts", edits: [["if (ro.kind === \"applied\") tx.then.push([next.event, month.business, tags(m)]);", "if (ro.kind === \"applied\") void m;"]] },
	{
		name: "a charge picks its month before the lock",
		file: "treasury.ts",
		edits: [
			["const head: Head = { type: \"subscription.renewed\"", "const early = await openMonth(q, r.subscription);\n\t\tconst head: Head = { type: \"subscription.renewed\""],
			["const month = await openMonth(tx.c, r.subscription);", "const month = early;"],
		],
	},
	{ name: "the envelope draw has no guard", file: "treasury.ts", edits: [[" and remaining_cents + $3 >= 0", ""]] },
	{ name: "the ceiling draw has no guard", file: "treasury.ts", edits: [['${draws && d > 0 ? " and used_cents + $2 <= limit_cents" : ""}', ""]] },
	{ name: "an action request reserves twice", file: "treasury.ts", edits: [[reserved, reserved.replace("where", "where false and")]] },
	{ name: "an action request with a subscription reserves again", file: "treasury.ts", edits: [[reserved, reserved.replace("= $1", "= $1 and subscription is null")]] },
	{ name: "an action request of another business is not checked", file: "treasury.ts", edits: [['if (!q.rows[0].owned) return { kind: "rejected", reason: "action_request_mismatch" };', ""]] },
	{ name: "a suspense item needs no owner or deadline", file: "treasury.ts", by: "tsc", edits: [['| (Of<"suspense.opened"> & { owner: RoleId; deadline: Instant });', '| Of<"suspense.opened">;']] },
	{ name: "lock_chain_heads() takes the general head first", file: `${db}migrations/0006_treasury.sql`, edits: [['order by chain collate "C" for update', 'order by chain collate "C" desc for update']] },
	{ name: "the scratch database is dropped before its connections close", file: "fixture.ts", edits: [["await Promise.all([close(admin), close(control)]);", "await Promise.all([admin.end(), control.end()]);"]] },
	{ name: "a restart recovers nothing", file: "treasury.ts", edits: [["= $1 and r.state = 'open' and r.subscription is null", "= $1 and r.state = 'released' and r.subscription is null"]] },
	// PR-09b decision D2: a company reservation names only its entity.
	{ name: "company reservations are left out of the entity's state", file: "treasury.ts", edits: [["where coalesce(r.entity, b.entity) = $1 and (r.state = 'open'", "where b.entity = $1 and (r.state = 'open'"]] },
	{ name: "a company reservation is stored with no entity", file: "treasury.ts", edits: [["e.business === null ? entity : null, e.vendor", "null, e.vendor"]] },
	{ name: "a restart releases a subscription's months", file: "treasury.ts", edits: [[" and r.subscription is null", ""]] },
	{ name: "a restart releases a reservation the bank charged", file: "treasury.ts", edits: [["if (o.txn) {", "if (false) {"]] },
];

// A copy of the package beside it, so its relative imports and node_modules resolve as they do here.
function copy(): string {
	const dir = mkdtempSync(join(here, "..", ".mutant-"));
	for (const f of readdirSync(here).filter((f) => f.endsWith(".ts") || f === "tsconfig.json")) cpSync(join(here, f), join(dir, f));
	symlinkSync(join(here, "node_modules"), join(dir, "node_modules"));
	return dir;
}

// A tsc run that names no error caught nothing, as a test run that names no test does not.
async function typecheck(dir: string): Promise<Failure | null> {
	try {
		await run(process.execPath, [tsc, "-p", dir], { maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		const e = err as { stdout?: unknown; stderr?: unknown };
		const output = `${String(e.stdout ?? err)}${String(e.stderr ?? "")}`;
		const error = output.match(/^.*error TS.*$/m)?.[0];
		return error ? { broken: false, text: error, output } : { broken: true, text: "tsc failed and named no error", output };
	}
}

async function suite(dir: string): Promise<Failure | null> {
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", ...readdirSync(dir).filter((f) => f.endsWith(".db.test.ts"))], { cwd: dir, env: process.env, maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		return failure(err);
	}
}

async function mutant(m: Mutation): Promise<string> {
	let source = readFileSync(join(here, m.file), "utf8");
	for (const [from, to] of m.edits) {
		const count = source.split(from).length - 1;
		if (count !== 1) return `FAIL ${m.name}: the target text appears ${count} times in ${m.file}, not once`;
		source = source.replace(from, () => to);
	}
	const dir = copy();
	try {
		let target = join(dir, m.file);
		if (m.file.startsWith(db)) {
			cpSync(join(here, db), join(dir, "db"), { recursive: true });
			const fixture = join(dir, "fixture.ts");
			writeFileSync(fixture, readFileSync(fixture, "utf8").replace(`"${db}migrate.ts"`, '"./db/migrate.ts"'));
			target = join(dir, "db", m.file.slice(db.length));
		}
		writeFileSync(target, source);
		const failed = await judged(() => (m.by === "tsc" ? typecheck : suite)(dir));
		return failed ? caught(m.name, failed) : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(here, all);
const names = process.argv.slice(2);
const mutations = names.length ? all.filter((m) => names.some((n) => m.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
const started = performance.now();
const baseline = copy();
const broken = await typecheck(baseline)
	.then((failed) => failed ?? suite(baseline))
	.finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(unmutatedFails(broken));
	process.exit(1);
}
const lines: string[] = [];
for (const m of mutations) console.log((lines[lines.length] = await mutant(m)));
const survived = lines.filter(failsSuite).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length} mutations caught in ${((performance.now() - started) / 1000).toFixed(1)}s`);
process.exit(survived ? 1 : 0);
