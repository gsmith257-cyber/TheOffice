// Plant one library defect at a time (build plan PR-13a, gates G-81 to G-83) in a copy of the packages, and check that a
// suite fails: this package's database tests, or core's library unit tests, which run every case of
// spec/library/check.ts against the port. Each gate rule and Unit item has at least one plant, in core, in control, or
// in migration 0039's constraints and triggers that a direct write meets.
// Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/library/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
type Mutation = { name: string; file: string; from: string; to: string; core?: true };

const CORE = "core/library/library.ts";
const CONTROL = "control/library/library.ts";
const TASKS = "control/tasks/tasks.ts";
const DB = "db/migrations/0039_library.sql";
const all: Mutation[] = [
	// G-82: the author never approves its own item.
	{ name: "core-self-approval", file: CORE, from: `else if (item.reviewer === item.author) out.push({ code: "self_approved" });`, to: "", core: true },
	{ name: "db-self-approval", file: DB, from: "constraint library_version_not_self check (reviewer is distinct from author),", to: "constraint library_version_not_self check (true)," },
	{ name: "control-any-reviewer", file: CONTROL, from: `if (!REVIEWERS[v.kind as Kind](reviewer, author, v.business)) refuse("not_reviewer");`, to: "" },
	// G-82: a legal item is approved only with counsel's confirmation of one of its files.
	{ name: "control-legal-without-counsel", file: CONTROL, from: "const confirmed = !!a.counsel && SEMVER.test(v.version) && v.files.some(", to: "const confirmed = true || v.files.some(" },
	{ name: "db-legal-without-counsel", file: DB, from: "if new.status = 'approved' and new.reviewer is not null and k = 'legal' and not exists", to: "if false and not exists" },
	// G-82: versions are semver.
	{ name: "core-any-version", file: CORE, from: "export const SEMVER = /^(0|[1-9]\\d{0,8})\\.(0|[1-9]\\d{0,8})\\.(0|[1-9]\\d{0,8})$/;", to: "export const SEMVER = /^.+$/;", core: true },
	// G-81: a reusable result is accepted only with its search record, in control and in the database.
	{ name: "control-no-search-record", file: TASKS, from: "const reuse = t.reusable_kind && output", to: "const reuse = false && output" },
	{ name: "db-no-search-record", file: DB, from: "\tif k is null then return new; end if;\n\tp := library_search_problem", to: "\treturn new;\n\tp := library_search_problem" },
	// G-83: a new version opens an update task for every older instance.
	{ name: "control-no-update-task", file: CONTROL, from: "for (const u of updatesFor(s.items, s.instances, cfg.policy)) {", to: "for (const u of updatesFor(s.items, s.instances, cfg.policy).filter(() => false)) {" },
	// Reuse before create: the search returns every approved item that matches.
	{ name: "control-search-skips-approved", file: CONTROL, from: `x.adapt ? ["approved", "deprecated"] : ["approved"]`, to: `x.adapt ? ["approved", "deprecated"] : ["deprecated"]` },
];

// Every package with each package's node_modules linked to the original, and the files the tests read.
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "control-library-mutant-"));
	cpSync(join(repo, "packages"), join(dir, "packages"), { recursive: true, filter: (src) => basename(src) !== "node_modules" });
	for (const p of ["", "control", "connectors"].flatMap((p) => readdirSync(join(repo, "packages", p)).map((d) => join(p, d)))) {
		const modules = join(repo, "packages", p, "node_modules");
		if (existsSync(modules) && existsSync(join(dir, "packages", p))) symlinkSync(modules, join(dir, "packages", p, "node_modules"));
	}
	if (existsSync(join(repo, "node_modules"))) symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
	for (const d of ["spec", "docs/spec", "task-types", "roles", "playbooks"]) cpSync(join(repo, d), join(dir, d), { recursive: true });
	return dir;
}

async function suite(dir: string, core: boolean): Promise<string | null> {
	const cwd = join(dir, core ? "packages/core" : "packages/control/library");
	const files = core ? ["library/library.test.ts"] : readdirSync(cwd).filter((f) => f.endsWith(".db.test.ts"));
	try {
		// The search plant is caught by the Perf test's completeness check, so the Perf test runs here too.
		await run(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", ...files], { cwd, env: process.env, maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		const out = String((err as { stdout?: string }).stdout ?? err);
		const failed = [...out.matchAll(/^not ok \d+ - (.*)$/gm)].map((m) => m[1]);
		return failed.length ? failed.join("; ") : "the suite failed";
	}
}

async function mutant(m: Mutation): Promise<string> {
	const source = readFileSync(join(repo, "packages", m.file), "utf8");
	const count = source.split(m.from).length - 1;
	if (count !== 1) return `FAIL ${m.name}: the target text appears ${count} times in ${m.file}, not once`;
	const dir = copy();
	try {
		writeFileSync(join(dir, "packages", m.file), source.replace(m.from, () => m.to));
		const failed = await suite(dir, m.core === true);
		return failed ? `ok   ${m.name}: fails ${failed}` : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

if (!process.env.DATABASE_URL) {
	console.error("DATABASE_URL is not set");
	process.exit(2);
}
const only = process.argv.slice(2);
const chosen = only.length ? all.filter((m) => only.some((o) => m.name.includes(o))) : all;
let failed = 0;
for (const m of chosen) {
	const line = await mutant(m);
	console.log(line);
	if (line.startsWith("FAIL")) failed++;
}
console.log(failed ? `${failed} of ${chosen.length} mutations survived` : `ok: ${chosen.length} mutations caught`);
process.exit(failed ? 1 : 0);
