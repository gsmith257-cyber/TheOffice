// Plant one defect at a time in a copy of the repository, and check that results.db.test.ts, show.db.test.ts or
// control.db.test.ts fails on each: control's /console routes, their key and allowlist, the console's client's MAC check
// and its main's pool (D11 b, L88), the grant and the nulled values (L73), the read's filter, the console's command, the
// owner's session on task.judged, and
// Show's recorded read (its waiting check, entity scope, owner check and record) and the page that renders it. `--check` only checks that
// each target text appears once. Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/console/mutations.ts [--check] [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails } from "../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../..", import.meta.url));
const TESTS = ["packages/console/results.db.test.ts", "packages/console/show.db.test.ts", "packages/console/control.db.test.ts"];
const PAGE = "packages/console/results.ts";
const GRANTS = "packages/db/grants.sql";
const ROUTES = "packages/control/loop/console.ts";
const CONTROL_MAIN = "packages/control/loop/main.ts";
const CLIENT = "packages/console/control.ts";
const MAIN = "packages/console/main.ts";
// The read's filter is control's one definition of a waiting result, which the Results page and Show share.
const READ = "packages/control/tasks/waiting.ts";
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
	// Show (L70 b'): control's recorded read of a waiting result's withheld fields, and the page that renders them.
	{ name: "show: a result that no longer waits is read", file: READ, from: "const row = owner ? (await waiting(c, entity, registry, x))[0] : undefined;", to: 'const row = owner ? ((await waiting(c, entity, registry, x))[0] ?? (await c.query("select t.id as task, a.id as run, t.business, tt.name as type, p.body from task t join task_type tt on tt.id = t.task_type join agent_run a on a.task = t.id join task_report p on p.run = a.id where t.id = $1 and a.id = $2", [x.task, x.run])).rows[0]) : undefined;' },
	{ name: "show: a run a newer one replaced is read", file: READ, from: "and ($5::text is null or n.run = $5)", to: "and ($5::text is null or n.run = $5 or true)" },
	{ name: "show: another entity's task is read", file: READ, from: "const row = owner ? (await waiting(c, entity, registry, x))[0] : undefined;", to: 'const row = owner ? ((await waiting(c, entity, registry, x))[0] ?? (await waiting(c, (await c.query("select coalesce(b.entity, $2) as entity from task t left join business b on b.id = t.business where t.id = $1", [x.task, entity])).rows[0]?.entity ?? entity, registry, x))[0]) : undefined;' },
	{ name: "show: a role other than the owner reads", file: READ, from: "and name = 'owner' and business is null", to: "and name is not null" },
	{ name: "show: a result with nothing withheld is recorded", file: READ, from: 'fields.length ? null : "nothing_withheld"', to: "null" },
	{ name: "show: the read is not recorded", file: READ, from: "await c.query(\"select append_event($1, 'result.viewed'", to: "if (Date.now() < 0) await c.query(\"select append_event($1, 'result.viewed'" },
	{ name: "show: a value enters result.viewed", file: READ, from: "fields: fields.map((f) => f.path), purpose", to: "fields: fields.map((f) => `${f.path}: ${f.text}`), purpose" },
	{ name: "show: result.viewed drops the owner's session", file: READ, from: "purpose: PURPOSE, session: x.session })", to: "purpose: PURPOSE })" },
	{ name: "page: a shown value is not escaped", file: PAGE, from: "<dd>${f.value}</dd>", to: "<dd>${{ html: String(f.value) }}</dd>" },
	// I3 (L73, L88): control nulls each withheld value before the console receives it, and office_console reads no body.
	{ name: "grant: office_console reads task_report.body", file: GRANTS, from: "grant select, insert on table task_report to office_control;", to: "grant select on table task_report to office_console;\ngrant select, insert on table task_report to office_control;" },
	{ name: "page: a withheld value renders without the read", file: READ, from: "value: f.dataClass && SHOWN.has(f.dataClass) ? f.text : null", to: "value: f.dataClass && (SHOWN.has(f.dataClass) || VIEWABLE.has(f.dataClass)) ? f.text : null" },
	{ name: "page: Show answers without control's read", file: SERVER, from: "const r = await cfg.withheld.read(by, task, run);", to: "const r = { ok: true as const, fields: [] as { path: string; dataClass: null; text: string }[] };" },
	// L127: the Accounts page.
	{ name: "accounts: Approvals names no login that waits", file: SERVER, from: "${waitingAccounts(accounts)}${inboxPage(", to: "${inboxPage(" },
	{ name: "accounts: an outcome the form does not offer is recorded as a loss", file: SERVER, from: 'if (outcome !== "recoverable" && outcome !== "lost") return', to: "if (!outcome) return" },
	{ name: "accounts: the confirmation reaches control without the owner's session", file: CLIENT, from: 'fields("accounts.confirm", x)', to: 'fields("accounts.confirm", { ...x, session: undefined })' },
	// L130: a question no role answered, on the weekly batch.
	{ name: "batch: a question's answer never reaches control", file: SERVER, from: "...(answer === undefined ? {} : { answer }), ...(limit", to: "...(limit" },
	{ name: "batch: a question asks for no answer", file: "packages/console/page.ts", from: '${x.question ? h`<label class="answer">', to: '${false as boolean ? h`<label class="answer">' },
	{ name: "batch: a question's words are not shown", file: "packages/console/read.ts", from: "question: x.question ? { text: x.question, asked_by: x.asked_by } : null,", to: "question: null," },
	// D11 b (L88): control's /console routes, the console's client and the console's main.
	{ name: "routes: the console key opens an internal control route", file: CONTROL_MAIN, from: 'if (!same(req.headers.authorization ?? "", `Bearer ${keys.internal}`)) return void res.writeHead(401).end();', to: 'if (!same(req.headers.authorization ?? "", `Bearer ${keys.internal}`) && !(keys.console && same(req.headers.authorization ?? "", `Bearer ${keys.console}`))) return void res.writeHead(401).end();' },
	{ name: "routes: the internal key opens the /console routes", file: CONTROL_MAIN, from: "const serveConsole = consoleListener(keys.console, {", to: "const serveConsole = consoleListener(keys.console && keys.internal, {" },
	{ name: "routes: a name outside the allowlist reaches Authority", file: ROUTES, from: "CONSOLE_ROUTES[method as ConsoleMethod] : null;", to: 'CONSOLE_ROUTES[method as ConsoleMethod] : { args: "read", call: (t, session, x) => (t.authority as never as Record<string, (...a: unknown[]) => unknown>)[method]?.(x, session) };' },
	{ name: "routes: a /console route answers with no console key set", file: ROUTES, from: 'if (!key || !route || req.method !== "POST")', to: 'if (!route || req.method !== "POST")' },
	// L99: a method outside the 22 names, an inherited one among them, never reaches control's handler.
	{ name: "routes: a method outside the 22 names reaches control", file: ROUTES, from: "Object.hasOwn(CONSOLE_ROUTES, method)", to: "method in CONSOLE_ROUTES" },
	{ name: "client: an answer whose MAC does not verify is taken", file: CLIENT, from: 'if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(key, path, text))) throw', to: 'if (!r.headers.get(MAC_HEADER) && Date.now() < 0) throw' },
	{ name: "main: the console opens a pool of another role", file: MAIN, from: 'if (me?.who !== "office_console") throw', to: 'if (me?.who === "office_runner") throw' },
	{ name: "main: the console ignores the clock it is given", file: MAIN, from: "...(o.now ? { now: o.now } : {}),", to: "" },
	// L99: the Statement page's body has room for a file at control's limit and the form around it.
	{ name: "statement: the console refuses a file at control's 256 KB limit", file: SERVER, from: "const UPLOAD_LIMIT = STATEMENT_MAX_BYTES + 16 * 1024;", to: "const UPLOAD_LIMIT = STATEMENT_MAX_BYTES;" },
	// L121: the Statement page shows what the automatic bank feed last read.
	{ name: "deposit: the record reaches control without the owner's session", file: CLIENT, from: 'fields("financing.record", x)', to: 'fields("financing.record", { ...x, session: undefined })' },
	{ name: "deposit: a refusal shows its code", file: SERVER, from: "DEPOSIT_REFUSED[r.reason] };", to: "refusedText(r.reason) };" },
	{ name: "statement: a line the Controller cleared still shows in suspense", file: "packages/console/statement.ts", from: "on e.type = 'suspense.cleared'", to: "on false" },
	{ name: "statement: a read that does not add up shows as good", file: "packages/console/statement.ts", from: "if (r.difference_cents)", to: "if (false as boolean)" },
	{ name: "statement: a read an owner stop held shows as a missing token", file: "packages/console/statement.ts", from: "if (r.refused) return", to: "if (false as boolean) return" },
	{ name: "statement: the upload form shows with no bank to upload", file: "packages/console/statement.ts", from: '${banks.length ? upload(banks, csrf) : ""}', to: "${upload(banks, csrf)}" },
	// L144: the owner's decision on the CEO's company objective.
	{ name: "objective: the approval keeps no session", file: "packages/control/delivery/delivery.ts", from: "from: \"draft\", to: \"active\", ...(x.session ? { session: x.session } : {}) }", to: "from: \"draft\", to: \"active\" }" },
	{ name: "objective: the drop keeps no session", file: "packages/control/delivery/delivery.ts", from: "reason: x.reason, ...(x.session ? { session: x.session } : {}) }", to: "reason: x.reason }" },
	{ name: "objective: an outcome the page does not offer drops it", file: "packages/control/delivery/delivery.ts", from: "outcome === \"dropped\" ? d.drop({ ...x, entity, by: owner, reason }) : refuse(\"bad_outcome\", \"an objective is approved or dropped\"),", to: "d.drop({ ...x, entity, by: owner, reason })," },
	{ name: "objective: the page shows a department's", file: "packages/console/board/board.ts", from: ".filter((o) => o.level === \"company\");", to: ";" },
	{ name: "objective: one in force offers its approval again", file: "packages/console/objectives.ts", from: "${o.state === \"draft\" ? h`${approve(o)}", to: "${o.state ? h`${approve(o)}" },
	{ name: "objective: the reason never reaches control", file: SERVER, from: "outcome, reason: (f.get(\"reason\") ?? \"\").trim(), at, session: by });", to: "outcome, reason: \"\", at, session: by });" },
	{ name: "objective: the owner's session stays in the console", file: SERVER, from: "outcome, reason: (f.get(\"reason\") ?? \"\").trim(), at, session: by });", to: "outcome, reason: (f.get(\"reason\") ?? \"\").trim(), at });" },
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

answerCheck(repo, MUTATIONS);
const names = process.argv.slice(2);
const chosen = MUTATIONS.filter((m) => !names.length || names.some((n) => m.name.includes(n)));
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
