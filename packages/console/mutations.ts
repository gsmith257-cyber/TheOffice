// Plant one defect at a time in a copy of the repository, and check that results.db.test.ts, show.db.test.ts or
// control.db.test.ts fails on each: control's /console routes, their key and allowlist, the console's client's MAC
// check and its main's pool, the grant and the nulled values, the read's filter, the console's command, the owner's
// session on task.judged, and Show's recorded read (its waiting check, entity scope, owner check and record) and the
// page that renders it. `--check` only checks that each target text appears once. Arguments, if any, run only the
// mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/console/mutations.ts [--check] [name ...]
import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails, wholeCopy } from "../core/mutants.ts";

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
// `tests`, when set, is what fails on the plant instead of TESTS: one test by its name, since its file takes half a minute.
type Mutation = { name: string; file: string; from: string; to: string; tests?: string[] };
const P_CONNECTORS = "packages/console/connectors.ts";
const CONNECTOR_TEST = ["--test-name-pattern=^the owner reads", "packages/console/owner.db.test.ts"];
const MARKET_TEST = ["--test-name-pattern=^the owner approves or declines an", "packages/console/owner.db.test.ts"];
const HAND_TEST = ["--test-name-pattern=^the owner makes", "packages/console/owner.db.test.ts"];
const CASH_TEST = ["--test-name-pattern=^the owner approves or declines the", "packages/console/owner.db.test.ts"];
const STANDING_TEST = ["--test-name-pattern=^the CEO's proposed", "packages/console/owner.db.test.ts"];
const CASE_TEST = ["--test-name-pattern=^the owner records", "packages/console/owner.db.test.ts"];
const MESSAGE_TEST = ["--test-name-pattern=^the owner reads", "packages/console/console.db.test.ts"];
const PAGES = "packages/console/page.ts";
const SPEND_TEST = ["--test-name-pattern=^The Cash page", "packages/console/console.db.test.ts"];
const READS = "packages/console/read.ts";
const CASES = "packages/control/compliance/cases.ts";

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
	{ name: "a message's text is markup on the page", file: PAGES, from: '<pre class="doc message">${r.message}</pre>', to: '<pre class="doc message">${{ html: String(r.message) }}</pre>', tests: MESSAGE_TEST },
	{ name: "the owner approves a message by its hash alone", file: READS, from: "message: x.message,", to: "message: null,", tests: MESSAGE_TEST },
	{ name: "an amount shows in cents", file: PAGES, from: 'k.endsWith("_cents") ? money(v) : k.endsWith("_bps")', to: 'k.endsWith("_bps")', tests: MESSAGE_TEST },
	{ name: "a hash stands among what a request asks for", file: PAGES, from: ' && !k.endsWith("sha256"))', to: ")", tests: MESSAGE_TEST },
	// Show: control's recorded read of a waiting result's withheld fields, and the page that renders them.
	{ name: "show: a result that no longer waits is read", file: READ, from: "const row = owner ? (await waiting(c, entity, registry, x))[0] : undefined;", to: 'const row = owner ? ((await waiting(c, entity, registry, x))[0] ?? (await c.query("select t.id as task, a.id as run, t.business, tt.name as type, p.body from task t join task_type tt on tt.id = t.task_type join agent_run a on a.task = t.id join task_report p on p.run = a.id where t.id = $1 and a.id = $2", [x.task, x.run])).rows[0]) : undefined;' },
	{ name: "show: a run a newer one replaced is read", file: READ, from: "and ($5::text is null or n.run = $5)", to: "and ($5::text is null or n.run = $5 or true)" },
	{ name: "show: another entity's task is read", file: READ, from: "const row = owner ? (await waiting(c, entity, registry, x))[0] : undefined;", to: 'const row = owner ? ((await waiting(c, entity, registry, x))[0] ?? (await waiting(c, (await c.query("select coalesce(b.entity, $2) as entity from task t left join business b on b.id = t.business where t.id = $1", [x.task, entity])).rows[0]?.entity ?? entity, registry, x))[0]) : undefined;' },
	{ name: "show: a role other than the owner reads", file: READ, from: "and name = 'owner' and business is null", to: "and name is not null" },
	{ name: "show: a result with nothing withheld is recorded", file: READ, from: 'fields.length ? null : "nothing_withheld"', to: "null" },
	{ name: "show: the read is not recorded", file: READ, from: "await c.query(\"select append_event($1, 'result.viewed'", to: "if (Date.now() < 0) await c.query(\"select append_event($1, 'result.viewed'" },
	{ name: "show: a value enters result.viewed", file: READ, from: "fields: fields.map((f) => f.path), purpose", to: "fields: fields.map((f) => `${f.path}: ${f.text}`), purpose" },
	{ name: "show: result.viewed drops the owner's session", file: READ, from: "purpose: PURPOSE, session: x.session })", to: "purpose: PURPOSE })" },
	{ name: "page: a shown value is not escaped", file: PAGE, from: "<dd>${f.value}</dd>", to: "<dd>${{ html: String(f.value) }}</dd>" },
	// Control nulls each withheld value before the console receives it, and office_console reads no body.
	{ name: "grant: office_console reads task_report.body", file: GRANTS, from: "grant select, insert on table task_report to office_control;", to: "grant select on table task_report to office_console;\ngrant select, insert on table task_report to office_control;" },
	{ name: "page: a withheld value renders without the read", file: READ, from: "value: f.dataClass && SHOWN.has(f.dataClass) ? f.text : null", to: "value: f.dataClass && (SHOWN.has(f.dataClass) || VIEWABLE.has(f.dataClass)) ? f.text : null" },
	{ name: "page: Show answers without control's read", file: SERVER, from: "const r = await cfg.withheld.read(by, task, run);", to: "const r = { ok: true as const, fields: [] as { path: string; dataClass: null; text: string }[] };" },
	// The Accounts page.
	{ name: "accounts: Approvals names no login that waits", file: SERVER, from: "${waitingAccounts(accounts)}${inboxPage(", to: "${inboxPage(" },
	{ name: "accounts: an outcome the form does not offer is recorded as a loss", file: SERVER, from: 'if (outcome !== "recoverable" && outcome !== "lost") return', to: "if (!outcome) return" },
	{ name: "accounts: the confirmation reaches control without the owner's session", file: CLIENT, from: 'fields("accounts.confirm", x)', to: 'fields("accounts.confirm", { ...x, session: undefined })' },
	// A question no role answered, on the weekly batch.
	{ name: "batch: a question's answer never reaches control", file: SERVER, from: "...(answer === undefined ? {} : { answer }), ...(limit", to: "...(limit" },
	{ name: "batch: a question asks for no answer", file: "packages/console/page.ts", from: 'if (x.question) return h`<label class="answer">', to: 'if (false as boolean) return h`<label class="answer">' },
	{ name: "batch: a question's words are not shown", file: "packages/console/read.ts", from: "question: x.question ? { text: x.question, asked_by: x.asked_by } : null,", to: "question: null," },
	// Control's /console routes, the console's client and the console's main.
	{ name: "routes: the console key opens an internal control route", file: CONTROL_MAIN, from: 'if (!same(req.headers.authorization ?? "", `Bearer ${keys.internal}`)) return void res.writeHead(401).end();', to: 'if (!same(req.headers.authorization ?? "", `Bearer ${keys.internal}`) && !(keys.console && same(req.headers.authorization ?? "", `Bearer ${keys.console}`))) return void res.writeHead(401).end();' },
	{ name: "routes: the internal key opens the /console routes", file: CONTROL_MAIN, from: "const serveConsole = consoleListener(keys.console, {", to: "const serveConsole = consoleListener(keys.console && keys.internal, {" },
	{ name: "routes: a name outside the allowlist reaches Authority", file: ROUTES, from: "CONSOLE_ROUTES[method as ConsoleMethod] : null;", to: 'CONSOLE_ROUTES[method as ConsoleMethod] : { args: "read", call: (t, session, x) => (t.authority as never as Record<string, (...a: unknown[]) => unknown>)[method]?.(x, session) };' },
	{ name: "routes: a /console route answers with no console key set", file: ROUTES, from: 'if (!key || !route || req.method !== "POST")', to: 'if (!route || req.method !== "POST")' },
	// A method outside the 22 names, an inherited one among them, never reaches control's handler.
	{ name: "routes: a method outside the 22 names reaches control", file: ROUTES, from: "Object.hasOwn(CONSOLE_ROUTES, method)", to: "method in CONSOLE_ROUTES" },
	{ name: "client: an answer whose MAC does not verify is taken", file: CLIENT, from: 'if (!same(r.headers.get(MAC_HEADER) ?? "", macOf(key, path, text))) throw', to: 'if (!r.headers.get(MAC_HEADER) && Date.now() < 0) throw' },
	{ name: "main: the console opens a pool of another role", file: MAIN, from: 'if (me?.who !== "office_console") throw', to: 'if (me?.who === "office_runner") throw' },
	{ name: "main: the console ignores the clock it is given", file: MAIN, from: "...(o.now ? { now: o.now } : {}),", to: "" },
	// The Statement page's body has room for a file at control's limit and the form around it.
	{ name: "statement: the console refuses a file at control's 256 KB limit", file: SERVER, from: "const UPLOAD_LIMIT = STATEMENT_MAX_BYTES + 16 * 1024;", to: "const UPLOAD_LIMIT = STATEMENT_MAX_BYTES;" },
	// The Statement page shows what the automatic bank feed last read.
	{ name: "deposit: the record reaches control without the owner's session", file: CLIENT, from: 'fields("financing.record", x)', to: 'fields("financing.record", { ...x, session: undefined })' },
	{ name: "deposit: a refusal shows its code", file: SERVER, from: "DEPOSIT_REFUSED[r.reason] };", to: "refusedText(r.reason) };" },
	{ name: "statement: a line the Controller cleared still shows in suspense", file: "packages/console/statement.ts", from: "on e.type = 'suspense.cleared'", to: "on false" },
	{ name: "statement: a read that does not add up shows as good", file: "packages/console/statement.ts", from: "if (r.difference_cents)", to: "if (false as boolean)" },
	{ name: "statement: a read an owner stop held shows as a missing token", file: "packages/console/statement.ts", from: "if (r.refused) return", to: "if (false as boolean) return" },
	{ name: "statement: the upload form shows with no bank to upload", file: "packages/console/statement.ts", from: '${banks.length ? upload(banks, csrf) : ""}', to: "${upload(banks, csrf)}" },
	// The owner's decision on the CEO's company objective.
	{ name: "objective: the approval keeps no session", file: "packages/control/delivery/delivery.ts", from: "from: \"draft\", to: \"active\", ...(x.session ? { session: x.session } : {}) }", to: "from: \"draft\", to: \"active\" }" },
	{ name: "objective: the drop keeps no session", file: "packages/control/delivery/delivery.ts", from: "reason: x.reason, ...(x.session ? { session: x.session } : {}) }", to: "reason: x.reason }" },
	{ name: "objective: an outcome the page does not offer drops it", file: "packages/control/delivery/delivery.ts", from: "outcome === \"dropped\" ? d.drop({ ...x, entity, by: owner, reason }) : refuse(\"bad_outcome\", \"an objective is approved or dropped\"),", to: "d.drop({ ...x, entity, by: owner, reason })," },
	{ name: "objective: the page shows a department's", file: "packages/console/board/board.ts", from: ".filter((o) => o.level === \"company\");", to: ";" },
	{ name: "objective: one in force offers its approval again", file: "packages/console/objectives.ts", from: "${o.state === \"draft\" ? h`${approve(o)}", to: "${o.state ? h`${approve(o)}" },
	{ name: "objective: the reason never reaches control", file: SERVER, from: "outcome, reason: (f.get(\"reason\") ?? \"\").trim(), at, session: by });", to: "outcome, reason: \"\", at, session: by });" },
	{ name: "objective: the owner's session stays in the console", file: SERVER, from: "outcome, reason: (f.get(\"reason\") ?? \"\").trim(), at, session: by });", to: "outcome, reason: (f.get(\"reason\") ?? \"\").trim(), at });" },
	// The owner's record of the human decision on a referred compliance case.
	{ name: "case: a refused decision clears the exception", file: "packages/control/authority/authority.ts", from: "if (undecided) return refuse(undecided);", to: "", tests: CASE_TEST },
	{ name: "case: Done alone clears a referred case", file: CASES, from: "if (x.decision === undefined) return \"case_undecided\";", to: "if (x.decision === undefined) return null;", tests: CASE_TEST },
	{ name: "case: an exception with no case takes a decision", file: CASES, from: "return x.decision === undefined ? null : \"no_case\";", to: "return null;", tests: CASE_TEST },
	{ name: "case: conditions go with any outcome", file: CASES, from: "(x.outcome === \"allow_with_conditions\") === x.conditions.length > 0 &&", to: "true &&", tests: CASE_TEST },
	{ name: "case: a case may be reviewed again today", file: CASES, from: "isDay(x.review_on) && x.review_on > at.slice(0, 10) &&", to: "isDay(x.review_on) &&", tests: CASE_TEST },
	{ name: "case: nobody decided it", file: CASES, from: "isText(x.name, 200) && isDay(x.decided_on)", to: "isDay(x.decided_on)", tests: CASE_TEST },
	{ name: "case: a vendor's terms stand without their facts", file: CASES, from: ".facts.reason === VENDOR_TERMS && d.outcome", to: ".facts.reason === \"\" && d.outcome", tests: CASE_TEST },
	{ name: "case: the facts sit where no packet reads them", file: CASES, from: "{ ...rest, ...terms } as Decision", to: "{ ...rest, terms } as Decision", tests: CASE_TEST },
	{ name: "case: the first referee decides for the last", file: CASES, from: "order by r.seq desc limit 1) as referee", to: "order by r.seq limit 1) as referee", tests: CASE_TEST },
	{ name: "case: the decision names no exception", file: CASES, from: "owner_exception: x.exception }, x.at", to: "}, x.at", tests: CASE_TEST },
	{ name: "case: a terms review shows no terms fields", file: "packages/console/read.ts", from: "'terms', o.payload ->> 'reason' = $3", to: "'terms', o.payload ->> 'reason' <> $3", tests: CASE_TEST },
	{ name: "case: a ticked box is lost", file: SERVER, from: "const on = (name: string) => f.get(name) === \"on\";", to: "const on = (name: string) => f.get(name) === \"yes\";", tests: CASE_TEST },
	// The CEO's request for more owner cash, answered on its batch item.
	{ name: "cash: the item is sorted as if it blocked nothing", file: "packages/console/read.ts", from: "(ask.capital ->> 'commitment_cents')::bigint, ", to: "", tests: CASH_TEST },
	{ name: "cash: the page forgets what the venture already holds", file: "packages/console/page.ts", from: "const after = p.venture_committed_cents + p.commitment_cents;", to: "const after = p.commitment_cents;", tests: CASH_TEST },
	{ name: "cash: the share is of the money before the request", file: "packages/console/page.ts", from: "(p.portfolio_committed_cents + p.commitment_cents)", to: "p.portfolio_committed_cents", tests: CASH_TEST },
	{ name: "cash: a venture alone shows a share", file: "packages/console/page.ts", from: "p.concentration === \"checked\" ?", to: "p.concentration ?", tests: CASH_TEST },
	{ name: "cash: the owner's reason is lost", file: SERVER, from: "reason: (f.get(\"capital_reason\") ?? \"\").trim()", to: "reason: \"\"", tests: CASH_TEST },
	{ name: "cash: the answer never reaches control", file: SERVER, from: "...(owner_capital ? { owner_capital } : {})", to: "", tests: CASH_TEST },
	{ name: "cash: an approval reads as a decline", file: SERVER, from: "owner_capital ? (owner_capital.outcome === \"approved\" ?", to: "owner_capital ? (owner_capital.outcome === \"declined\" ?", tests: CASH_TEST },
	{ name: "vault: the owner is not told which key is missing", file: SERVER, from: 'if (!r.ok && r.reason === "vault_missing") {', to: "if (false) {", tests: ["--test-name-pattern=^a connector's keys", "packages/console/owner.db.test.ts"] },
	{ name: "market test: the owner's answer never reaches control", file: SERVER, from: "...(market_test ? { market_test } : {}), ", to: "", tests: MARKET_TEST },
	{ name: "market test: the owner's reason is lost", file: SERVER, from: "reason: (f.get(\"test_reason\") ?? \"\").trim()", to: "reason: \"\"", tests: MARKET_TEST },
	{ name: "market test: the item asks for no answer", file: PAGES, from: "\tif (x.market_test)\n", to: "\tif (false as boolean && x.market_test)\n", tests: MARKET_TEST },
	{ name: "market test: the item hides that nobody has bought", file: PAGES, from: "Research and a simulation only. Nobody has bought this yet.", to: "Research and a simulation.", tests: MARKET_TEST },
	{ name: "market test: the item sorts as if it cost nothing", file: READS, from: "(ask.market_test ->> 'max_cents')::bigint, 0)", to: "0)", tests: MARKET_TEST },
	{ name: "by hand: the owner's answer never reaches control", file: SERVER, from: "...(by_hand ? { by_hand } : {}), ", to: "", tests: HAND_TEST },
	{ name: "by hand: the owner's reason is lost", file: SERVER, from: "reason: (f.get(\"hand_reason\") ?? \"\").trim()", to: "reason: \"\"", tests: HAND_TEST },
	{ name: "by hand: an item asks for no answer", file: PAGES, from: "\tif (x.by_hand)\n", to: "\tif (false as boolean && x.by_hand)\n", tests: HAND_TEST },
	{ name: "by hand: a purchase says nothing of what to buy", file: PAGES, from: "${x.by_hand?.purchase ? purchase(x.by_hand.purchase) : \"\"}", to: "", tests: HAND_TEST },
	{ name: "by hand: a card change reads as a purchase", file: READS, from: "case when r.action ->> 'kind' = 'purchase' then jsonb_build_object('instructions'", to: "case when true then jsonb_build_object('instructions'", tests: HAND_TEST },
	// The CEO's proposed standing authorization, signed from its batch item.
	{ name: "proposal: the form loses the plan's price", file: "packages/console/page.ts", from: 'plan_unit: plan ? dollarsOf(plan.unit_cents) : ""', to: 'plan_unit: ""', tests: STANDING_TEST },
	{ name: "proposal: the caps lose their cents", file: "packages/console/page.ts", from: "(cents / 100).toFixed(2)", to: "(cents / 100).toFixed(0)", tests: STANDING_TEST },
	{ name: "proposal: a signed one is offered again", file: "packages/console/page.ts", from: "if (s.signedAt) return { facts,", to: "if (s.signedAt && !plan) return { facts,", tests: STANDING_TEST },
	{ name: "proposal: the item hides what it would have missed", file: "packages/console/page.ts", from: "s.past.missed ? `, and left", to: "s.past.missed > 1 ? `, and left", tests: STANDING_TEST },
	{ name: "connector: the owner revokes one with no reason", file: SERVER, from: "if (!reason) return send(400, \"text/plain\", \"a reason is required\");", to: "", tests: CONNECTOR_TEST },
	{ name: "connector: a refused revocation reads as done", file: SERVER, from: "session.notice = r.ok ? { kind: \"done\", text: \"Revoked. ", to: "session.notice = r ? { kind: \"done\", text: \"Revoked. ", tests: CONNECTOR_TEST },
	{ name: "connector: a revocation carries no session", file: "packages/control/provisioning/connectors.ts", from: "role: owner, at, ...(session ? { session } : {}) }", to: "role: owner, at }", tests: CONNECTOR_TEST },
	{ name: "connector: the port keeps nothing", file: "packages/control/provisioning/connectors.ts", from: "connector, reason);\n\t\t\tawait c.query(\"commit\");", to: "connector, reason);\n\t\t\tawait c.query(\"rollback\");", tests: CONNECTOR_TEST },
	{ name: "connector: a revoked one offers its Revoke again", file: P_CONNECTORS, from: "k.state === \"revoked\"\n\t\t? null", to: "k.state === \"none\"\n\t\t? null", tests: CONNECTOR_TEST },
	{ name: "connector: a revoked one never leaves the page", file: P_CONNECTORS, from: "interval '30 days'", to: "interval '300 days'", tests: CONNECTOR_TEST },
	{ name: "connector: the page never says what waits on the owner", file: P_CONNECTORS, from: "${k.asked ? h`", to: "${false as boolean ? h`", tests: CONNECTOR_TEST },
	{ name: "connector: the reason a connector went is not shown", file: P_CONNECTORS, from: "`Revoked: ${k.reason ?? \"no reason is on record\"}.`", to: "\"Revoked.\"", tests: CONNECTOR_TEST },
	{ name: "the Cash page hides that treasury holds less than the limit", file: PAGES, from: "cap && cap.cap_cents < cap.signed_cents ?", to: "false ?", tests: SPEND_TEST },
	{ name: "the Cash page shows an account its provider turned away as ready", file: PAGES, from: "<td>${a.trouble ? h`", to: "<td>${(false as boolean) ? h`", tests: SPEND_TEST },
];

const copy = (): string => wholeCopy(repo, "console-mutant-");

async function suite(dir: string, tests = TESTS): Promise<Failure | null> {
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", "--test-force-exit", ...tests], { cwd: dir, env: process.env, maxBuffer: 1 << 26 });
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
	for (const tests of new Set(chosen.map((m) => m.tests ?? TESTS))) {
		const broken = await suite(dir, tests);
		if (broken) {
			console.log(unmutatedFails(broken));
			process.exit(1);
		}
	}
	const lines: string[] = [];
	for (const m of chosen) {
		const original = readFileSync(join(dir, m.file), "utf8");
		try {
			writeFileSync(join(dir, m.file), planted(m));
			const failed = await judged(() => suite(dir, m.tests));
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
