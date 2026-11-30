// Plant one defect at a time in a copy of this package and check that its database tests, or tsc, fail.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/treasury/mutations.ts
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const tsc = join(here, "../../../node_modules/typescript/bin/tsc");
type Edit = [from: string, to: string];
// A mutation is caught by the database tests, or by tsc for a rule the types enforce.
type Mutation = { name: string; file: string; edits: Edit[]; by?: "tsc" };

const headAppend = "if (rejected !== \"invalid_amount\") await tx.append(head, business, extra);";
const appendFirst = `${headAppend}\n\t\t\tawait tx.lock(head.id, head.at);`;
const appendLast = `await tx.lock(head.id, head.at);\n\t\t\t${headAppend}`;
const headOffChain = (type: string): Edit => [headAppend, `if (rejected !== "invalid_amount" && head.type !== "${type}") await tx.append(head, business, extra);`];

const mutations: Mutation[] = [
	{ name: "append_event runs after the treasury row is locked", file: "treasury.ts", edits: [[appendFirst, appendLast]] },
	{
		name: "read-then-write: the state is read before any lock, and the envelope draw has no guard",
		file: "treasury.ts",
		edits: [
			[appendFirst, appendLast],
			["select * from treasury where entity = $1 for update", "select * from treasury where entity = $1"],
			[" and remaining_cents + $3 >= 0", ""],
		],
	},
	{ name: "a replayed key applies again", file: "treasury.ts", edits: [['if ((await this.c.query("select from treasury_key where entity = $1 and id = $2", [this.entity, id])).rowCount) throw new Duplicate();', ""]] },
	{ name: "suspense events are ignored", file: "treasury.ts", edits: [["latest where type = 'suspense.opened'", "latest where false"]] },
	{ name: "a closed obligation still counts", file: "treasury.ts", edits: [["where entity = $1 and closed_at is null", "where entity = $1"]] },
	{ name: "a charge does not reserve the next month", file: "treasury.ts", edits: [["Math.max(month.month + tx.policy.forecast_horizon_months, sub.min_term_months)", "month.month"]] },
	{ name: "the commitment ignores the minimum term", file: "treasury.ts", edits: [["Math.max(horizon, t.min_term_months)", "horizon"]] },
	{ name: "the approver limit is checked on the month amount", file: "treasury.ts", edits: [["commitmentCents(r.terms, horizon), r.key)", "monthly, r.key)"]] },
	{ name: "required ceilings are not derived", file: "treasury.ts", edits: [["return !capped || required.rows.some((r) => !named.includes(r.id));", "return false;"]] },
	{ name: "a bank-feed sync skips the accounting chain", file: "treasury.ts", edits: [headOffChain("feed.synced")] },
	{ name: "subscription.started skips the chain, so subscribe() first appends after it locks the treasury row", file: "treasury.ts", edits: [headOffChain("subscription.started")] },
	{ name: "a subscription's months skip the chain", file: "treasury.ts", edits: [["for (const m of months) await tx.append(m.event, r.business, { action_request: r.actionRequest, subscription: r.subscription, month: m.meta.month });", ""]] },
	{ name: "a charge's settlement skips the chain", file: "treasury.ts", edits: [["await tx.append(e, month.business, tags(month.month));", ""]] },
	{ name: "a renewal skips the chain", file: "treasury.ts", edits: [["if (ro.kind === \"applied\") await tx.append(next.event, month.business, tags(m));", "if (ro.kind === \"applied\") void m;"]] },
	{
		name: "a charge picks its month before the lock",
		file: "treasury.ts",
		edits: [
			["const head: Head = { type: \"subscription.renewed\"", "const early = await openMonth(pool, r.subscription);\n\t\tconst head: Head = { type: \"subscription.renewed\""],
			["const month = await openMonth(tx.c, r.subscription);", "const month = early;"],
		],
	},
	{ name: "the envelope draw has no guard", file: "treasury.ts", edits: [[" and remaining_cents + $3 >= 0", ""]] },
	{ name: "the ceiling draw has no guard", file: "treasury.ts", edits: [['${draws && d > 0 ? " and used_cents + $2 <= limit_cents" : ""}', ""]] },
	{ name: "an action request reserves twice", file: "treasury.ts", edits: [["select from reservation where action_request = $1", "select from reservation where false and action_request = $1"]] },
	{ name: "a suspense item needs no owner or deadline", file: "treasury.ts", by: "tsc", edits: [['| (Of<"suspense.opened"> & { owner: RoleId; deadline: Instant });', '| Of<"suspense.opened">;']] },
	{ name: "the scratch database is dropped before its connections close", file: "fixture.ts", edits: [["await Promise.all([close(admin), close(control)]);", "await Promise.all([admin.end(), control.end()]);"]] },
	{ name: "a restart recovers nothing", file: "treasury.ts", edits: [["where b.entity = $1 and r.state = 'open' and r.subscription is null", "where b.entity = $1 and r.state = 'released' and r.subscription is null"]] },
	{ name: "a restart releases a subscription's months", file: "treasury.ts", edits: [[" and r.subscription is null", ""]] },
	{ name: "a restart releases a reservation the bank charged", file: "treasury.ts", edits: [["o.txn\n\t\t\t\t\t\t?", "false\n\t\t\t\t\t\t?"]] },
];

// A copy of the package beside it, so its relative imports and node_modules resolve as they do here.
function copy(): string {
	const dir = mkdtempSync(join(here, "..", ".mutant-"));
	for (const f of readdirSync(here).filter((f) => f.endsWith(".ts") || f === "tsconfig.json")) cpSync(join(here, f), join(dir, f));
	symlinkSync(join(here, "node_modules"), join(dir, "node_modules"));
	return dir;
}

async function typecheck(dir: string): Promise<string | null> {
	try {
		await run(process.execPath, [tsc, "-p", dir], { maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		const out = String((err as { stdout?: string }).stdout ?? err);
		return out.match(/^.*error TS.*$/m)?.[0] ?? "tsc failed";
	}
}

async function suite(dir: string): Promise<string | null> {
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", ...readdirSync(dir).filter((f) => f.endsWith(".db.test.ts"))], { cwd: dir, env: process.env, maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		const out = String((err as { stdout?: string }).stdout ?? err);
		const failed = [...out.matchAll(/^not ok \d+ - (.*)$/gm)].map((m) => m[1]);
		return failed.length ? failed.join("; ") : "the suite failed";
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
		writeFileSync(join(dir, m.file), source);
		const failed = await (m.by === "tsc" ? typecheck : suite)(dir);
		return failed ? `ok   ${m.name}: fails ${failed}` : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const started = performance.now();
const baseline = copy();
const broken = await typecheck(baseline)
	.then((failed) => failed ?? suite(baseline))
	.finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(`FAIL the unmutated copy fails: ${broken}`);
	process.exit(1);
}
const lines: string[] = [];
for (const m of mutations) console.log((lines[lines.length] = await mutant(m)));
const survived = lines.filter((l) => l.startsWith("FAIL")).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived` : `all ${mutations.length} mutations caught in ${((performance.now() - started) / 1000).toFixed(1)}s`);
process.exit(survived ? 1 : 0);
