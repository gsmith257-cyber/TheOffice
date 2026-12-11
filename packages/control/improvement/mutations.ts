// Breaks one improvement-backlog rule at a time in a temporary copy of packages/core, db, control, runner and console, and checks
// that the tests fail on each: at least one per build plan PR-15a Result and Unit item. The copy migrates a scratch
// database per test file from DATABASE_URL, as the DB tests do.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/improvement/mutations.ts [name filter...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const repo = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");

// file: under packages/. suite: the improvement package's tests, or the task tests that file items from task verdicts.
// also: a second edit in the same file. equivalent: why no test can catch the plant, which the run reports instead of
// failing.
type Mutation = { name: string; file: string; from: string; to: string; also?: { from: string; to: string }; suite?: "tasks"; equivalent?: string };

const IMP = "control/improvement/improvement.ts";
const RANK = "control/improvement/rank.ts";
const TASKS = "control/tasks/tasks.ts";
const SQL = "db/migrations/0032_improvement.sql";
const all: Mutation[] = [
	{ name: "Result: the watchdog pass files no item", file: "control/loop/store.ts", from: "await fileAlerts(c, entity, raised, at);", to: "" },
	{ name: "Result: the ranking ignores usage saved", file: RANK, from: "b.usage_bps - a.usage_bps || ", to: "" },
	{ name: "Result: the review counts signals from before its window", file: IMP, from: "count(s.item) filter (where s.at > $2) as signals", to: "count(s.item) as signals" },
	{ name: "Result: the review assigns past the policy's number", file: IMP, from: "rank(candidates).slice(0, policy.assign_per_review)", to: "rank(candidates)" },
	{ name: "Result: an assignment is no poteto-mode task", file: RANK, from: "`/pstack:poteto-mode Improvement item ${i.id}.", to: "`Improvement item ${i.id}." },
	{ name: "Result: an assignment does not cite its item", file: RANK, from: "`/pstack:poteto-mode Improvement item ${i.id}.", to: "`/pstack:poteto-mode Improvement item." },
	{ name: "Unit: the ranking ignores how often a problem recurred", file: RANK, from: "b.signals - a.signals || ", to: "" },
	{ name: "Unit: the ranking ignores age", file: RANK, from: "a.filed_at - b.filed_at || ", to: "" },
	{ name: "Unit: a repeat of an open problem files a second item", file: IMP, from: "\t\tif (open) {", to: "\t\tif (false) {" },
	{ name: "Unit: a second review of one planned time assigns again", file: IMP, from: '"select from improvement_review where entity = $1 and review = $2"', to: '"select from improvement_review where false"' },
	{
		name: "Unit: the tool writes a task type",
		file: IMP,
		from: "\tconst business = (await c.query(\"select business from task where id = $1\", [run.task])).rows[0]?.business ?? null;",
		to: "\tawait c.query(\"insert into task_type (id, name, automation_level) values ($1, 'agent.made', 'manual')\", [newId(\"task_type\")]);\n\tconst business = (await c.query(\"select business from task where id = $1\", [run.task])).rows[0]?.business ?? null;",
	},
	{ name: "Unit: the tool takes a field beside the item", file: RANK, from: "if (extra.length) return", to: "if (false) return" },
	{ name: "Unit: the runner's role may write an improvement item", file: "db/grants.sql", from: "grant select on table improvement_item to office_runner;", to: "grant select, insert, update on table improvement_item to office_runner;" },
	{ name: "Unit: the tool counts no usage of the cited runs", file: IMP, from: "(r.id = any($1) or r.task = any($1))", to: "false" },
	{ name: "Unit: the tool takes evidence of another entity", file: IMP, from: "if (missing) return refuse(", to: "if (false) return refuse(" },
	{ name: "Unit: an item closes without a pull request", file: IMP, from: 'if (typeof x.pull_request !== "string" || !x.pull_request.trim() || x.pull_request.length > 200) return refuse(', to: "if (false) return refuse(" },
	{ name: "Unit: the database takes a close without a pull request", file: SQL, from: "pull_request text not null check (length(btrim(pull_request)) between 1 and 200),", to: "pull_request text," },
	{ name: "Unit: an item closes with its before value read at the close", file: IMP, from: "const before = await metricValue(c, { ...scope, from: iso(assigned - span), to: iso(assigned) });", to: "const before = await metricValue(c, { ...scope, from: iso(x.merged_at), to: iso(x.at) });" },
	{ name: "Unit: the database takes a before value read after the assignment", file: SQL, from: "if new.before_as_of > a.assigned_at or ", to: "if " },
	{ name: "Unit: an item closes with a reading from before the merge", file: IMP, from: "const after = await metricValue(c, { ...scope, from: iso(x.merged_at), to: iso(x.at) });", to: "const after = await metricValue(c, { ...scope, from: iso(assigned), to: iso(x.at) });" },
	{ name: "Join: an item closes on a metric the registry does not define", file: IMP, from: "if (!registered(scope.metric)) return refuse(", to: "if (false) return refuse(" },
	{ name: "Join: an agent's item names a metric the registry does not define", file: IMP, from: "if (!registered(p.metric)) return refuse(", to: "if (false) return refuse(" },
	{ name: "Join: an item reads its business's metric for a company item too", file: "core/metrics/registry.ts", from: "= $1 and ($2::text is null or t.business = $2)`;", to: "= $1 and t.business = $2`;" },
	{ name: "Unit: an item never assigned closes", file: IMP, from: 'if (!i.assigned_at) return refuse("not_assigned"', to: 'if (false) return refuse("not_assigned"' },
	{ name: "Unit: an item closes twice", file: IMP, from: 'if (i.closed) return refuse("already_closed"', to: 'if (false) return refuse("already_closed"' },
	{ name: "Source: a rejected result files no item", file: TASKS, from: "if (!v.accepted) await file(c, rejection(", to: "if (false) await file(c, rejection(", suite: "tasks" },
	{ name: "Source: a person's rejection files no item", file: TASKS, from: "if (!x.accepted) await file(c, rejection(", to: "if (false) await file(c, rejection(", suite: "tasks" },
	{ name: "Source: an incident files no item", file: TASKS, from: '\t\t\tif (e.kind === "incident")\n\t\t\t\tawait file(c, {', to: '\t\t\tif (false)\n\t\t\t\tawait file(c, {', suite: "tasks" },
	{ name: "Source: the third adhoc repeat returns no item", file: TASKS, from: "if (r.filed) improvement = r.item;", to: "", suite: "tasks" },
	// The verifier's plants (v1), each caught by a test of fix round 1 but V06.
	{ name: "V01: propose counts no usage of the runs of cited tasks", file: IMP, from: "(r.id = any($1) or r.task = any($1))", to: "(r.id = any($1))" },
	{ name: "V02: propose takes an event of another entity", file: IMP, from: "exists (select from event e where e.id = x.id and e.entity = $2)", to: "exists (select from event e where e.id = x.id)" },
	{ name: "V03: propose takes a run of another entity", file: IMP, from: "exists (select from agent_run r where r.id = x.id and r.entity = $2)", to: "exists (select from agent_run r where r.id = x.id)" },
	{ name: "V04: the review sums usage from before its window", file: IMP, from: "coalesce(sum(s.usage_bps) filter (where s.at > $2), 0) as usage_bps", to: "coalesce(sum(s.usage_bps), 0) as usage_bps" },
	{ name: "V05: the review counts signals after its own time", file: IMP, from: "left join improvement_signal s on s.item = i.id and s.at <= $3", to: "left join improvement_signal s on s.item = i.id" },
	{
		name: "V06: the review ranks closed items",
		file: IMP,
		from: "and not exists (select from improvement_close x where x.item = i.id) group by",
		to: "group by",
		equivalent: "a close row references its item's assignment, and the review already leaves out every assigned item",
	},
	{ name: "V07: close takes a merge before the assignment", file: IMP, from: "if (Date.parse(x.merged_at) < Date.parse(iso(i.assigned_at))) return refuse(", to: "if (false) return refuse(" },
	{ name: "V08: the database takes a merge before the assignment", file: SQL, from: "if new.before_as_of > a.assigned_at or new.merged_at < a.assigned_at then", to: "if new.before_as_of > a.assigned_at then" },
	{ name: "V09: the database takes another entity or metric on a close", file: SQL, from: "if new.entity is distinct from a.entity or new.metric is distinct from a.metric then", to: "if false then" },
	{ name: "V10: the database takes an after reading before the merge", file: SQL, from: "check (after_as_of >= merged_at and after_as_of > before_as_of", to: "check (after_as_of > before_as_of" },
	{ name: "V11: close takes an unknown role", file: IMP, from: 'if (!(await c.query("select from role where id = $1", [x.by])).rowCount) return refuse(', to: "if (false) return refuse(" },
	{ name: "V12: file takes a shared lock, so two filings race", file: IMP, from: "pg_advisory_xact_lock(hashtext('theoffice improvement')", to: "pg_advisory_xact_lock_shared(hashtext('theoffice improvement')" },
	{ name: "V13: an L2 filing costs no usage", file: TASKS, from: "signals: [{ ref: `L2/${at}`, usage_bps: usage }],", to: "signals: [{ ref: `L2/${at}`, usage_bps: 0 }],", suite: "tasks" },
	{ name: "V14: a rejected run's signal costs no usage", file: TASKS, from: "v.reason, Number(r.usage_bps), stamp()", to: "v.reason, 0, stamp()", suite: "tasks" },
	// V15 planted a stored reading's correction. Since the combine joined PR-15b's registry, metricValue computes the value
	// over a range from the loop's records and stores none, so the rule it broke is the range the value is read over.
	{ name: "V15: metricValue reads the metric's whole history, not its range", file: "control/improvement/metric.ts", from: "{ entity: x.entity, business: x.business }, x.from, x.to)", to: '{ entity: x.entity, business: x.business }, "-infinity", x.to)' },
	{ name: "V16: the runner's role may delete an improvement item", file: "db/grants.sql", from: "grant select on table improvement_item to office_runner;", to: "grant select, delete on table improvement_item to office_runner;" },
	{ name: "V17: the tool takes the same evidence id twice", file: RANK, from: " || new Set(ev).size !== ev.length", to: "" },
	{ name: "V18: the database takes an agent item without its role and run", file: SQL, from: "alter table improvement_item add constraint improvement_item_agent check ((source = 'agent') = (proposed_by is not null and run is not null)) not valid;", to: "" },
	// Fix round 1 (f1): one plant per fixed finding.
	{ name: "F1: an alert raised again after it cleared adds no signal", file: IMP, from: "ref: `${a.key}@${at}`", to: "ref: a.key" },
	{ name: "F2: an adhoc repeat after the third adds no signal", file: "core/tasks/adhoc.ts", from: "nth >= ADHOC_REPEATS", to: "nth === ADHOC_REPEATS", suite: "tasks" },
	{ name: "F3: a person's rejection costs no usage", file: TASKS, from: "await runsUsage(c, r.entity, [x.task])", to: "0", suite: "tasks" },
	{ name: "F4: the loop's review entry assigns nothing", file: "control/loop/store.ts", from: "async () => ({ assigned: await review({ entity, planned, at }) })", to: "async () => ({ assigned: [] })" },
	{ name: "F4: the weekly improvement review's owner is an agent", file: "control/loop/cycles.ts", from: 'deadline: { minutes: 8 * 60 }, owner: "control" },', to: 'deadline: { minutes: 8 * 60 }, owner: "platform_lead" },' },
	{
		name: "F4: a review that assigned none is not recorded, so its second run assigns",
		file: IMP,
		from: '"select from improvement_review where entity = $1 and review = $2"',
		to: '"select from improvement_assignment where entity = $1 and review = $2"',
		also: { from: "values ($1, $2, $3)\", [x.entity, x.planned, x.at]);", to: "values ($1, $2, $3) on conflict do nothing\", [x.entity, x.planned, x.at]);" },
	},
	// F5's one reading as both values is, since the registry join, a close at the merge: an empty after range.
	{ name: "F5: close takes a close at the merge, with an empty after range", file: IMP, from: "if (span <= 0) return refuse(", to: "if (false) return refuse(" },
	{ name: "F6: the database takes a second open item for a problem", file: SQL, from: "\t\traise exception 'improvement %: % already has an open item'", to: "\t\treturn new;\n\t\traise exception 'improvement %: % already has an open item'" },
	{ name: "F6: an adhoc item that closed blocks the next one", file: SQL, from: "drop index improvement_item_adhoc;", to: "" },
];

function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "control-improvement-mutant-"));
	for (const p of ["core", "db", "control", "runner", "console"]) cpSync(join(repo, "packages", p), join(dir, "packages", p), { recursive: true, filter: (src) => basename(src) !== "node_modules" });
	for (const p of ["db", "runner", "console", ...readdirSync(join(repo, "packages/control")).map((d) => `control/${d}`)]) {
		const modules = join(repo, "packages", p, "node_modules");
		if (existsSync(modules)) symlinkSync(modules, join(dir, "packages", p, "node_modules"));
	}
	for (const p of ["spec", "roles", "task-types", "docs"]) cpSync(join(repo, p), join(dir, p), { recursive: true });
	return dir;
}

async function suite(dir: string, which: Mutation["suite"]): Promise<string | null> {
	const cwd = join(dir, "packages/control", which === "tasks" ? "tasks" : "improvement");
	// The whole task test file: its L2 test reads the runs its earlier tests judged.
	const files = which === "tasks" ? ["tasks.db.test.ts"] : readdirSync(cwd).filter((f) => f.endsWith(".unit.test.ts") || f.endsWith(".db.test.ts"));
	try {
		await run(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", ...files], { cwd, env: process.env, maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		const out = String((err as { stdout?: string }).stdout ?? err);
		const failed = [...out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1]).filter((t) => !t?.endsWith(".test.ts"));
		return failed.length ? failed.join("; ") : `the suite failed: ${(out + String((err as { stderr?: string }).stderr ?? "")).slice(-1500)}`;
	}
}

async function mutant(m: Mutation): Promise<string> {
	let source = readFileSync(join(repo, "packages", m.file), "utf8");
	for (const e of m.also ? [m, m.also] : [m]) {
		const count = source.split(e.from).length - 1;
		if (count !== 1) return `FAIL ${m.name}: the target text appears ${count} times in ${m.file}, not once`;
		source = source.replace(e.from, () => e.to);
	}
	const dir = copy();
	try {
		writeFileSync(join(dir, "packages", m.file), source);
		const failed = await suite(dir, m.suite);
		return failed ? `ok   ${m.name}: fails ${failed}` : m.equivalent ? `eq   ${m.name}: ${m.equivalent}` : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const names = process.argv.slice(2);
const mutations = names.length ? all.filter((m) => names.some((n) => m.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
const baseline = copy();
try {
	for (const which of new Set(mutations.map((m) => m.suite))) {
		const broken = await suite(baseline, which);
		if (broken) {
			console.log(`FAIL the unmutated copy fails: ${broken}`);
			process.exit(1);
		}
	}
} finally {
	rmSync(baseline, { recursive: true, force: true });
}
const lines: string[] = [];
for (const m of mutations) console.log((lines[lines.length] = await mutant(m)));
const survived = lines.filter((l) => l.startsWith("FAIL")).length;
const equivalent = lines.filter((l) => l.startsWith("eq")).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived` : `all ${mutations.length - equivalent} mutations caught${equivalent ? `, and ${equivalent} equivalent` : ""}`);
process.exit(survived ? 1 : 0);
