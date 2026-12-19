// Plant one Results-page defect at a time in a copy of the repository, and check that results.db.test.ts fails on
// each: the read's filter, the console's command, and the owner's session on task.judged. `--check` only checks that
// each target text appears once. Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/console/mutations.ts [--check] [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { caught, type Failure, failsSuite, failure, judged, unmutatedFails } from "../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../..", import.meta.url));
const TESTS = ["packages/console/results.db.test.ts"];
const READ = "packages/console/results.ts";
const SERVER = "packages/console/server.ts";
const TASKS = "packages/control/tasks/tasks.ts";
type Mutation = { name: string; file: string; from: string; to: string };

const MUTATIONS: Mutation[] = [
	{ name: "read: another entity's results show", file: READ, from: "where ${TASK_ENTITY} = $1 and t.state", to: "where $1::text is not null and t.state" },
	{ name: "read: a closed task's result shows", file: READ, from: "t.state in ('open', 'claimed', 'waiting')", to: "t.state is not null" },
	{ name: "read: a type another role accepts shows", file: READ, from: "and (tt.name = any($2::text[]) or (", to: "and (true or (" },
	{ name: "read: an unfinished run's result shows", file: READ, from: "where n.finished_at is not null and not exists", to: "where true and not exists" },
	{ name: "read: an accepted result still waits", file: READ, from: " and not exists (select from task_acceptance x where x.task = n.task and x.recorded_at >= p.recorded_at)", to: "" },
	{ name: "read: an older run's result stands for the redo", file: READ, from: "order by t.id, a.started_at desc, a.id desc", to: "order by t.id, a.started_at asc, a.id asc" },
	{ name: "command: a result that no longer waits is judged", file: SERVER, from: '.find((x) => x.task === f.get("task") && x.run === f.get("run"));', to: '.find((x) => x.task === f.get("task") && x.run === f.get("run")) ?? { task: f.get("task"), run: f.get("run"), taskType: "", businessName: "" };' },
	{ name: "command: a rejection without a reason is filed", file: SERVER, from: 'if (reason !== null && (reason.length < 1 || reason.length > REASON_MAX)) return refused("reason_required");', to: "" },
	{ name: "command: server.ts passes no run, so control judges the newest result", file: SERVER, from: "accept({ task: row.task, run: row.run, by: cfg.owner", to: "accept({ task: row.task, by: cfg.owner" },
	{ name: "command: the owner's session is not passed to control", file: SERVER, from: "by: cfg.owner, accepted, reason, session: by });", to: "by: cfg.owner, accepted, reason });" },
	{ name: "control: acceptByPerson drops the session from task.judged", file: TASKS, from: ", ...(x.session ? { session: x.session } : {}) });", to: " });" },
];

function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "console-mutant-"));
	cpSync(repo, dir, { recursive: true, filter: (src) => ![".git", ".claude", "node_modules"].includes(basename(src)) });
	const linked = ["", ...["packages", "packages/control", "packages/connectors"].flatMap((p) => readdirSync(join(repo, p)).map((d) => join(p, d)))];
	for (const p of linked) if (existsSync(join(repo, p, "node_modules")) && existsSync(join(dir, p))) symlinkSync(join(repo, p, "node_modules"), join(dir, p, "node_modules"));
	return dir;
}

async function suite(dir: string): Promise<Failure | null> {
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", "--test-force-exit", ...TESTS], { cwd: dir, env: process.env, maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		return failure(err);
	}
}

function planted(x: Mutation): string {
	const source = readFileSync(join(repo, x.file), "utf8");
	const count = source.split(x.from).length - 1;
	if (count !== 1) throw new Error(`the target text appears ${count} times in ${x.file}, not once`);
	return source.replace(x.from, () => x.to);
}

const args = process.argv.slice(2);
const names = args.filter((a) => a !== "--check");
const chosen = MUTATIONS.filter((m) => !names.length || names.some((n) => m.name.includes(n)));
if (args.includes("--check")) {
	const bad = chosen.flatMap((m) => {
		try {
			planted(m);
			return [];
		} catch (e) {
			return [`FAIL ${m.name}: ${(e as Error).message}`];
		}
	});
	console.log(bad.length ? bad.join("\n") : `all ${chosen.length} targets appear once`);
	process.exit(bad.length ? 1 : 0);
}
const dir = copy();
try {
	const broken = await suite(dir);
	if (broken) {
		console.log(unmutatedFails(broken));
		process.exit(1);
	}
	const lines: string[] = [];
	for (const m of chosen) {
		const original = readFileSync(join(dir, m.file), "utf8");
		try {
			writeFileSync(join(dir, m.file), planted(m));
			const failed = await judged(() => suite(dir));
			lines.push(failed ? caught(m.name, failed) : `FAIL ${m.name}: the suite still passes`);
		} catch (e) {
			lines.push(`FAIL ${m.name}: ${(e as Error).message}`);
		} finally {
			writeFileSync(join(dir, m.file), original);
		}
		console.log(lines[lines.length - 1]);
	}
	const failed = lines.filter(failsSuite).length;
	console.log(failed ? `${failed} of ${chosen.length} mutations survived or broke the copy` : `all ${chosen.length} mutations caught`);
	process.exitCode = failed ? 1 : 0;
} finally {
	rmSync(dir, { recursive: true, force: true });
}
