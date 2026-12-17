// Plant one defect at a time in the venture close sources (gate G-43, sources.ts) in a copy of the packages, and check
// that this package's database tests fail, naming the test that catches it. The unmutated copy must pass first.
// Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/ventures/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { caught, type Failure, failsSuite, failure, judged } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
type Mutation = { name: string; file: string; from: string; to: string };

const SOURCES = "control/ventures/sources.ts";
const all: Mutation[] = [
	// A source never answers "none" for a record nobody keeps.
	{ name: "s1: the notice receipts answer none when no record exists", file: SOURCES, from: "customersWithoutNotice: missing,", to: "customersWithoutNotice: async () => 0," },
	{ name: "s2: the launch tests answer none when no record exists", file: SOURCES, from: "launchUntested: missing,", to: "launchUntested: async () => 0," },
	{ name: "s3: the campaigns answer none when no record exists", file: SOURCES, from: "liveCampaigns: missing,", to: "liveCampaigns: async () => 0," },
	// Each source reads its own business's records, and only them.
	{ name: "s4: live checkouts ignore which business opened them", file: SOURCES, from: "type = 'provider.called' and business = $1 and", to: "type = 'provider.called' and $1::text is not null and" },
	{ name: "s5: live subscriptions ignore which business holds them", file: SOURCES, from: "from subscription where business = $1 and", to: "from subscription where $1::text is not null and" },
	// A checkout is live for the whole time its session may take a payment.
	{ name: "s6: a checkout's landing bound is dropped from its lifetime", file: SOURCES, from: "24 * 3600 + 120", to: "24 * 3600" },
	{ name: "s7: any provider call counts as a checkout", file: SOURCES, from: "and payload -> 'checkout' = 'true'::jsonb ", to: "" },
	{ name: "s8: ventures() takes no live subscription from its register", file: "control/ventures/ventures.ts", from: "{ ...closeSources(pool), ...cfg.sources }", to: "{ ...closeSources(pool), liveSubscriptions: async () => 0, ...cfg.sources }" },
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
