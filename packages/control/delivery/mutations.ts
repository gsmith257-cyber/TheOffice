// Plant one PR-12d defect at a time in a copy of the repository, and check that the tests named for it fail: the core
// rules for objectives and tickets, the delivery tests against the database, and the board's. `--check` only checks
// that each target text appears once. Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/delivery/mutations.ts [--check] [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const SUITES = {
	core: ["packages/core/objectives/objectives.test.ts", "packages/core/tickets/tickets.test.ts", "packages/core/tasks/accept.test.ts", "packages/core/tasks/registry.test.ts"],
	delivery: ["packages/control/delivery/delivery.db.test.ts"],
	board: ["packages/console/board/board.db.test.ts"],
	unit: ["packages/console/board/board.unit.test.ts"],
};
type Suite = keyof typeof SUITES;
// The file is a path from the repository's root.
type Mutation = { name: string; file: string; from: string; to: string; suites: Suite[] };
const MIG = "packages/db/migrations/0025_delivery.sql";
const OBJ = "packages/core/objectives/objectives.ts";
const TKT = "packages/core/tickets/tickets.ts";
const DEL = "packages/control/delivery/delivery.ts";
const BRD = "packages/console/board/board.ts";
const m = (name: string, file: string, from: string, to: string, ...suites: Suite[]): Mutation => ({ name, file, from, to, suites });

const all: Mutation[] = [
	// G-53: objectives and key results.
	m("core takes an unregistered metric", OBJ, 'if (typeof k.metric !== "string" || !registered(k.metric))', 'if (typeof k.metric !== "string")', "core"),
	m("the database takes an unregistered metric", MIG, "alter table key_result add foreign key (metric) references metric (name);\n", "", "delivery"),
	m("core takes any target", OBJ, "if (!Number.isSafeInteger(k.target)) return", "if (false) return", "core"),
	m("the database skips the verdict", MIG, "public.objective_verdict(new.id) is distinct from new.state", "false", "delivery"),
	m("the core verdict ignores the target", OBJ, 'return krs.every((k) => meets(k, k.reading!.value)) ? "achieved" : "missed";', 'return "achieved";', "core"),
	m("control decides before the deadline", DEL, "if (Date.parse(x.at) < o.deadline.getTime())", "if (false)", "delivery"),
	m("the database decides before the deadline", MIG, "(now() < new.deadline or public.objective_verdict", "(false or public.objective_verdict", "delivery"),
	m("the database skips the parent's deadline", MIG, "if p.entity <> new.entity or new.deadline > p.deadline then", "if p.entity <> new.entity then", "delivery"),
	m("the database takes four key results", MIG, "where objective = o.id) >= 3 then", "where objective = o.id) >= 4 then", "delivery"),
	m("the database takes a key result on an active objective", MIG, "if o.state <> 'draft' then\n\t\traise exception 'key result", "if false then\n\t\traise exception 'key result", "delivery"),
	m("the database activates an objective with no key result", MIG, "if n not between 1 and 3 then", "if n not between 0 and 3 then", "delivery"),
	m("the database meets a falling target by rising", MIG, "when target > baseline then value >= target else value <= target", "when target > baseline then value >= target else value >= target", "delivery"),
	m("control decides on stale readings", OBJ, "time(k.reading.as_of) < time(k.deadline) - maxAgeDays * 86_400_000 || ", "", "core", "delivery"),
	m("the database takes another entity's business for a reading", MIG, "\tforeign key (business, entity) references business (id, entity),\n", "", "delivery"),
	m("at risk ignores the policy's tolerance", OBJ, "pace - progress > p.kr_pace_tolerance_bps", "pace - progress > 2000", "core"),
	m("at risk ignores the grace period", OBJ, "pace >= p.kr_grace_bps && ", "", "core"),
	// SOD-11 and G-54: tickets.
	m("core lets a fixer verify", TKT, "if (by !== null && t!.fixers.includes(by.role))", "if (false)", "core"),
	m("the database drops the SOD-11 check", MIG, "alter table ticket add check (verified_by is null or verified_by <> all (fixers));\n", "", "delivery"),
	m("the trigger forgets the claimant", MIG, "then old.fixers || new.claimed_by else old.fixers end", "then old.fixers else old.fixers end", "delivery"),
	m("the trigger adds the claimant only at in_progress", MIG, "new.fixers := case when new.claimed_by is not null and not", "new.fixers := case when new.state = 'in_progress' and not", "delivery"),
	m("the database closes by any role", MIG, "r.id = new.verified_by and r.name = 'qa' and", "r.id = new.verified_by and", "delivery"),
	m("the database closes on other code than the released", MIG, "(new.verified_on is distinct from new.released_in or not exists (", "(false or not exists (", "delivery"),
	m("reopening keeps the claim", MIG, "\t\tnew.claimed_by := null;\n", "", "delivery"),
	m("a duplicate of another venture's ticket", MIG, "where t.id = new.duplicate_of and t.business = new.business)", "where t.id = new.duplicate_of)", "delivery"),
	m("the database takes a ticket filed past new", MIG, "if new.state <> 'new' or new.claimed_by is not null", "if new.claimed_by is not null", "delivery"),
	m("a move changes any column", MIG, "if not changed <@ allowed then", "if false then", "delivery"),
	m("triage hands a ticket to another venture's role", MIG, "if new.owner_role is distinct from old.owner_role and not exists", "if false and not exists", "delivery"),
	m("a ticket is filed for another venture's role", MIG, "\n\t\t\tor not exists (select from public.role r where r.id = new.owner_role and r.business = new.business)) then", ") then", "delivery"),
	m("an S1 is filed with no P0 task", MIG, "(new.severity = 'S1' and new.p0_task is null\n", "(false\n", "delivery"),
	m("triage counts the due time from triage", DEL, "const due = dueAt(x.severity, iso(t.filed_at)!, cfg.policy.tickets);", "const due = dueAt(x.severity, x.at, cfg.policy.tickets);", "delivery"),
	m("a worker files from any source", TKT, '(by.title === "worker" && source === "support_case")', 'by.title === "worker"', "core", "delivery"),
	// G-54: an S1's P0 task and the checkout hold.
	m("control opens no P0 task", DEL, "\t\tif (!needsP0(t)) return t.p0_task;\n", "\t\treturn t.p0_task;\n", "delivery"),
	m("the P0 task is of another type", DEL, 'export const P0_TASK_TYPE = "developer.fix_s1_ticket";', 'export const P0_TASK_TYPE = "gm.daily_review";', "delivery"),
	m("the P0 task stays with the GM after triage", MIG, "update public.task set owner_role = new.owner_role where", "update public.task set owner_role = owner_role where", "delivery"),
	m("a fix is accepted with CI running", "packages/core/tasks/accept.ts", 'return o.ci === "green" ? null', "return o.ci ? null", "core"),
	m("the database never holds checkout", MIG, "and public.checkout_held(new.business)", "and false", "delivery"),
	m("the hold outlasts the shipped fix", MIG, "state in ('new', 'triaged', 'in_progress', 'in_review')\n\t)", "state in ('new', 'triaged', 'in_progress', 'in_review', 'verifying')\n\t)", "delivery"),
	m("customer data does not hold checkout", MIG, "breaks && array['checkout', 'customer_data'] and state", "breaks && array['checkout'] and state", "delivery"),
	m("the hold refuses a restore under the write freeze", MIG, "\n\t\tand not (select w.frozen from public.write_freeze w) then", " then", "delivery"),
	// The board and the portfolio.
	m("progress ignores the reading", BRD, "const progress = progressBps(k, value);", "const progress = progressBps(k, null);", "board"),
	m("the columns ignore status", BRD, "const cards = b.tickets.filter((t) => t.state === state);", "const cards = b.tickets.filter((t) => t.state !== state);", "board"),
	m("the severity pill drops its class", BRD, '<span class="pill sev-${s.toLowerCase()}"', '<span class="pill"', "board"),
	m("tasks in flight omit claimed and waiting", BRD, "where k.business = $1 and k.state in ${LIVE}", "where k.business = $1 and k.state = 'open'", "board"),
	m("the portfolio counts S3 as S2", BRD, "t.severity = 'S2' and", "t.severity = 'S3' and", "board"),
	m("the board reads another entity's business", BRD, 'from business where id = $1 and entity = $2", [business, entity]', 'from business where id = $1 and $2::text is not null", [business, entity]', "board"),
	m("the portfolio lists every entity's ventures", BRD, "from business b where b.entity = $1 order by", "from business b where $1::text is not null order by", "board"),
	m("the board shows every venture's tickets", BRD, "where t.business = $1 and t.state in ${OPEN} order by", "where t.state in ${OPEN} and $1::text is not null order by", "board"),
	m("the board shows every venture's holds", BRD, "scope = 'business' and scope_ref = $1 order by", "$1::text is not null order by", "board"),
	m("a ticket keeps its P0 mark after the task ended", BRD, "k.state in ${LIVE} as p0", "k.id is not null as p0", "board"),
	m("no task is marked P0", BRD, "exists (select from ticket x where x.p0_task = k.id) as p0", "false as p0", "board"),
	m("a task is held by its owner, not its claimant", BRD, "coalesce(rr.name, r.name) as holder", "r.name as holder", "board"),
	m("a card's summary is not escaped", BRD, '<p class="summary">${t.summary ?? "No summary"}</p>', '<p class="summary">${{ html: t.summary ?? "" }}</p>', "board"),
	m("the arrow keys stop at empty columns", "packages/console/static/board.js", "for (let c = col + step; c >= 0 && c < columns.length && !target; c += step)", "for (let c = col + step; c >= 0 && c < columns.length && c === col + step; c += step)", "unit"),
	m("the columns have two tab stops", BRD, 'tabindex="${first ? "0" : "-1"}"', 'tabindex="0"', "board"),
	m("a pill is set under 12px", "packages/console/static/console.css", ".pill { display: inline-block; font-size: 0.8rem;", ".pill { display: inline-block; font-size: 0.78rem;", "unit"),
];

// The repository without its git data, with each node_modules folder linked to the original's.
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "delivery-mutant-"));
	cpSync(repo, dir, { recursive: true, filter: (src) => ![".git", ".claude", "node_modules"].includes(basename(src)) });
	const linked = ["", ...["packages", "packages/control", "packages/connectors"].flatMap((p) => readdirSync(join(repo, p)).map((d) => join(p, d)))];
	for (const p of linked) if (existsSync(join(repo, p, "node_modules")) && existsSync(join(dir, p))) symlinkSync(join(repo, p, "node_modules"), join(dir, p, "node_modules"));
	return dir;
}

// The names of the failing tests, or null when every suite passes.
async function suites(dir: string, names: Suite[]): Promise<string | null> {
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", "--test-force-exit", ...names.flatMap((n) => SUITES[n])], { cwd: dir, env: process.env, maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		const out = String((err as { stdout?: string }).stdout ?? err);
		const failed = [...out.matchAll(/^not ok \d+ - (.*)$/gm)].map((x) => x[1]);
		return failed.length ? failed.join("; ") : "the suite failed";
	}
}

function planted(x: Mutation): string {
	const source = readFileSync(join(repo, x.file), "utf8");
	const count = source.split(x.from).length - 1;
	if (count !== 1) throw new Error(`the target text appears ${count} times in ${x.file}, not once`);
	return source.replace(x.from, () => x.to);
}

async function mutant(x: Mutation): Promise<string> {
	let source: string;
	try {
		source = planted(x);
	} catch (e) {
		return `FAIL ${x.name}: ${(e as Error).message}`;
	}
	const dir = copy();
	try {
		writeFileSync(join(dir, x.file), source);
		const failed = await suites(dir, x.suites);
		return failed ? `ok   ${x.name}: fails ${failed}` : `FAIL ${x.name}: the tests still pass`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const args = process.argv.slice(2);
const check = args.includes("--check");
const names = args.filter((a) => a !== "--check");
const mutations = names.length ? all.filter((x) => names.some((n) => x.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
if (check) {
	const bad = mutations.flatMap((x) => {
		try {
			planted(x);
			return [];
		} catch (e) {
			return [`FAIL ${x.name}: ${(e as Error).message}`];
		}
	});
	console.log(bad.length ? bad.join("\n") : `all ${mutations.length} targets appear once`);
	process.exit(bad.length ? 1 : 0);
}
const baseline = copy();
const broken = await suites(baseline, ["core", "delivery", "board", "unit"]).finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(`FAIL the unmutated copy fails: ${broken}`);
	process.exit(1);
}
const lines: string[] = [];
for (const x of mutations) console.log((lines[lines.length] = await mutant(x)));
const survived = lines.filter((l) => l.startsWith("FAIL")).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived` : `all ${mutations.length} mutations caught`);
process.exit(survived ? 1 : 0);
