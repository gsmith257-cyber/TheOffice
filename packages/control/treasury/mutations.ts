// Plant one defect at a time in a copy of this package and check that its database tests fail.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/treasury/mutations.ts
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
type Edit = [from: string, to: string];
type Mutation = { name: string; file: string; edits: Edit[] };

const appendFirst = "if (CHAIN_TYPES.has(head.type) && rejected !== \"invalid_amount\") await tx.append(head, business, extra);\n\t\t\tawait tx.lock(head.id, head.at);";
const appendLast = "await tx.lock(head.id, head.at);\n\t\t\tif (CHAIN_TYPES.has(head.type) && rejected !== \"invalid_amount\") await tx.append(head, business, extra);";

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
	{ name: "the approver limit is checked on the month amount", file: "treasury.ts", edits: [["commitmentCents(r.terms, tx.policy.forecast_horizon_months), r.key)", "monthly, r.key)"]] },
	{ name: "required ceilings are not derived", file: "treasury.ts", edits: [["return !capped || required.rows.some((r) => !named.includes(r.id));", "return false;"]] },
	{ name: "a bank-feed sync skips the accounting chain", file: "treasury.ts", edits: [["new Set(EVENT_TYPES)", 'new Set(EVENT_TYPES.filter((t) => t !== "feed.synced"))']] },
	{ name: "a restart recovers nothing", file: "treasury.ts", edits: [["where b.entity = $1 and r.state = 'open' and r.subscription is null", "where b.entity = $1 and r.state = 'released' and r.subscription is null"]] },
	{ name: "a restart releases a reservation the bank charged", file: "treasury.ts", edits: [["o.txn\n\t\t\t\t\t\t?", "false\n\t\t\t\t\t\t?"]] },
];

// A copy of the package beside it, so its relative imports and node_modules resolve as they do here.
function copy(): string {
	const dir = mkdtempSync(join(here, "..", ".mutant-"));
	for (const f of readdirSync(here).filter((f) => f.endsWith(".ts"))) cpSync(join(here, f), join(dir, f));
	symlinkSync(join(here, "node_modules"), join(dir, "node_modules"));
	return dir;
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
		const failed = await suite(dir);
		return failed ? `ok   ${m.name}: fails ${failed}` : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const started = performance.now();
const baseline = copy();
const broken = await suite(baseline).finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(`FAIL the unmutated copy fails: ${broken}`);
	process.exit(1);
}
const lines: string[] = [];
for (const m of mutations) console.log((lines[lines.length] = await mutant(m)));
const survived = lines.filter((l) => l.startsWith("FAIL")).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived` : `all ${mutations.length} mutations caught in ${((performance.now() - started) / 1000).toFixed(1)}s`);
process.exit(survived ? 1 : 0);
