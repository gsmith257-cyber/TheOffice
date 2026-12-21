// Plant one accountability defect at a time (build plan PR-12f, gates G-61 to G-63) in a copy of the packages the tests
// import, and check that a suite fails: this package's database tests, or core's accountability unit tests, which run
// every case of spec/loop/check.ts against the port. Each Result and Unit item has at least one plant, in core's rules,
// in control, in the watchdog pass, or in migration 0030's triggers that a direct write meets.
// Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/accountability/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
// The file is a path under packages/. `core` runs core's accountability unit tests instead of this package's, and
// `suite` names another suite: the venture board's or delivery's database tests.
type Mutation = { name: string; file: string; from: string; to: string; core?: true; suite?: Suite };

const RULES = "core/accountability/followups.ts";
const ACTIONS = "core/accountability/actions.ts";
const CONTROL = "control/accountability/accountability.ts";
const DB = "db/migrations/0030_accountability.sql";
const all: Mutation[] = [
	// Result: a fixture GM ignores a stalled task, and the follow-up reaches the CEO with no director active, then the owner's batch.
	{ name: "the watchdog pass runs no detection", file: "control/loop/store.ts", from: "if (cfg.accountability) await cfg.accountability(c, at);", to: "" },
	{ name: "the chain skips the CEO", file: RULES, from: "if (biz !== undefined) return org.directorOf[biz] ?? org.ceo;", to: "if (biz !== undefined) return org.directorOf[biz] ?? org.owner;" },
	{ name: "the chain skips the CEO (core suite)", file: RULES, from: "if (biz !== undefined) return org.directorOf[biz] ?? org.ceo;", to: "if (biz !== undefined) return org.directorOf[biz] ?? org.owner;", core: true },
	{ name: "any director role counts as the GM's director", file: CONTROL, from: "org.directorOf[id] = gm ? ((await supervisorOf(c, gm, id)).role ?? null) : null;", to: "org.directorOf[id] = gm ? ((await c.query(\"select id from role where name = 'director' order by id limit 1\")).rows[0]?.id ?? null) : null;" },
	{ name: "a follow-up that reaches the owner stays out of the batch", file: CONTROL, from: "s.escalate.filter((e) => e.to.accountable === org.owner)", to: "s.escalate.filter(() => false)" },
	{ name: "an escalation with no action is no lapse", file: ACTIONS, from: "lapsed: !fu.actedAtLevel", to: "lapsed: false" },
	{ name: "a stall waits three leases, not two", file: RULES, from: "idle * 60 > t.leaseMinutes * p.stalled_lease_multiple", to: "idle * 60 > t.leaseMinutes * 3" },
	{ name: "the snapshot ignores a claim's lease", file: CONTROL, from: "leaseMinutes: Number(t.lease) > 0 ? Number(t.lease) : Number.POSITIVE_INFINITY,", to: "leaseMinutes: Number.POSITIVE_INFINITY," },
	// Unit: every case in spec/loop/check.ts passes against the port.
	{ name: "a check.ts case diverges: a repeat starts higher only past the limit", file: RULES, from: "const level = recent >= p.repeat_limit ? 1 : 0;", to: "const level = recent > p.repeat_limit ? 1 : 0;", core: true },
	{ name: "a check.ts case diverges: an acted follow-up escalates", file: RULES, from: "if (fu.acted || now <= fu.dueAt) return null;", to: "if (now <= fu.dueAt) return null;", core: true },
	{ name: "a check.ts case diverges: capacity needs one more task", file: RULES, from: "if (n >= p.capacity_unclaimed_tasks)", to: "if (n > p.capacity_unclaimed_tasks)", core: true },
	{ name: "a check.ts case diverges: the company's task goes to the owner", file: RULES, from: ': org.ceo) as string;', to: ': org.owner) as string;', core: true },
	// Unit: a comment does not close a follow-up.
	{ name: "a comment counts as an action", file: ACTIONS, from: 'if (!ACTIONS.includes(r.action as ActionName)) return bad("not_an_action",', to: 'if (!ACTIONS.includes(r.action as ActionName)) return { ok: true, value: { action: "unblock", input: "comment", note: "comment" } };\n\tif (false) return bad("not_an_action",' },
	{ name: "a comment counts as an action (core suite)", file: ACTIONS, from: 'if (!ACTIONS.includes(r.action as ActionName)) return bad("not_an_action",', to: 'if (!ACTIONS.includes(r.action as ActionName)) return { ok: true, value: { action: "unblock", input: "comment", note: "comment" } };\n\tif (false) return bad("not_an_action",', core: true },
	{ name: "a comment closes the follow-up", file: CONTROL, from: 'if (!parsed.ok) return refuse(parsed.reason ?? "bad_action", parsed.errors.join("; "));', to: 'if (!parsed.ok) {\n\t\t\tawait pool.query("update followup set closed_at = $2 where id = $1", [x.followup, x.at]);\n\t\t\treturn refuse(parsed.reason ?? "bad_action", parsed.errors.join("; "));\n\t\t}' },
	{ name: "a follow-up closes with no action when its condition clears", file: ACTIONS, from: "(fu) => fu.answered && !fu.held &&", to: "(fu) => !fu.held &&" },
	{ name: "a follow-up closes with no action when its condition clears (core suite)", file: ACTIONS, from: "(fu) => fu.answered && !fu.held &&", to: "(fu) => !fu.held &&", core: true },
	{ name: "control counts every follow-up as answered", file: CONTROL, from: "exists (select from followup_action a where a.followup = f.id and a.action <> 'recovery_plan') as answered,", to: "true as answered," },
	// Unit: a hire action keeps it open until the worker claims the work.
	{ name: "a hire closes before its worker claims", file: ACTIONS, from: "(fu) => fu.answered && !fu.held &&", to: "(fu) => fu.answered &&" },
	{ name: "a hire closes before its worker claims (core suite)", file: ACTIONS, from: "(fu) => fu.answered && !fu.held &&", to: "(fu) => fu.answered &&", core: true },
	{ name: "any role's claim ends a hire's hold", file: CONTROL, from: "e.type = 'task.claimed' and split_part(e.actor, '@', 1) = w.role", to: "e.type = 'task.claimed'" },
	{ name: "a hire names any request", file: CONTROL, from: 'if (!s || s.act !== "hire" || s.business !== business || (!business && s.department !== dept)) return refuse("wrong_request"', to: 'if (!s) return refuse("wrong_request"' },
	// G-62: typed actions, and the moves the database makes for assign and extend.
	{ name: "the database's assign moves no task", file: DB, from: "update public.task set owner_role = new.body ->> 'worker' where id = k.id;", to: "" },
	{ name: "the database assigns to any role", file: DB, from: "\t\tif not exists (\n\t\t\tselect from public.worker w where w.role = new.body ->> 'worker'", to: "\t\tif false and not exists (\n\t\t\tselect from public.worker w where w.role = new.body ->> 'worker'" },
	{ name: "the database's extend moves no deadline", file: DB, from: "update public.task set deadline = (new.body ->> 'deadline')::timestamptz where id = k.id;", to: "" },
	{ name: "a holder extends twice", file: ACTIONS, from: 'if (a.action === "extend" && x.extensions > 0 && x.by !== roleAbove) return no(', to: "if (false) return no(" },
	{ name: "an extension of any length", file: ACTIONS, from: "if (Date.parse(a.deadline) - Date.parse(item.deadline) > Date.parse(item.original) - Date.parse(item.created)) return no(", to: "if (false) return no(" },
	{ name: "control counts the extensions of this follow-up only", file: CONTROL, from: "join followup g on g.id = a.followup where g.item = $1 order by a.at, a.n\", [f.item]", to: "join followup g on g.id = a.followup where g.id = $1 order by a.at, a.n\", [id]" },
	{ name: "an assign skips the worker check", file: CONTROL, from: 'if (!w || w.state !== "active") return refuse("not_a_worker"', to: 'if (false) return refuse("not_a_worker"' },
	{ name: "anyone acts on a follow-up", file: ACTIONS, from: 'if (x.by !== fu.accountable && x.by !== roleAbove) return no("not_accountable"', to: 'if (false) return no("not_accountable"' },
	// The follow-up rows themselves: one open per item, closed stays closed, one level at a time.
	{ name: "two open follow-ups on one item", file: DB, from: "create unique index followup_open_item on followup (item) where closed_at is null;", to: "" },
	{ name: "a closed follow-up reopens", file: DB, from: "\tif old.closed_at is not null then\n\t\traise exception 'follow-up % is closed', old.id", to: "\tif false then\n\t\traise exception 'follow-up % is closed', old.id" },
	{ name: "a follow-up jumps levels", file: DB, from: "if new.level <> old.level and new.level <> old.level + 1 then", to: "if false then" },
	{ name: "a follow-up changes hands without climbing", file: DB, from: "if (new.acting_role is distinct from old.acting_role) <> (new.level = old.level + 1) or", to: "if false or" },
	{ name: "an action on a closed follow-up is recorded", file: CONTROL, from: 'if (f.closed_at) return refuse("closed"', to: 'if (false) return refuse("closed"' },
	// G-63: the fourth lapse in a month opens a review by the role above.
	{ name: "the fourth lapse opens nothing", file: ACTIONS, from: "if (before <= p.manager_review_lapses_per_month && before + 1 > p.manager_review_lapses_per_month) review.push(", to: "if (false) review.push(" },
	{ name: "the fourth lapse opens nothing (core suite)", file: ACTIONS, from: "if (before <= p.manager_review_lapses_per_month && before + 1 > p.manager_review_lapses_per_month) review.push(", to: "if (false) review.push(", core: true },
	{ name: "the third lapse opens a review", file: ACTIONS, from: "if (before <= p.manager_review_lapses_per_month && before + 1 > p.manager_review_lapses_per_month) review.push(", to: "if (before + 1 === p.manager_review_lapses_per_month) review.push(" },
	{ name: "the CEO reviews every manager", file: ACTIONS, from: "reviewer: above(manager, org)", to: "reviewer: org.ceo" },
	{ name: "the month counts lapses by the database clock", file: DB, from: "ended_at = case when t.level = n.level then n.closed_at else n.held_since end", to: "ended_at = case when t.level = n.level then n.closed_at else now() end" },
	// The venture board's record (fixer f1): each role's turns, which only followup's triggers write, and the board reads.
	{ name: "control may write a follow-up's turn without the follow-up", file: "db/grants.sql", from: "grant select on table followup_turn to office_control;", to: "grant select, insert, update on table followup_turn to office_control;" },
	{ name: "a climb starts no turn", file: DB, from: "\twhere n.closed_at is null and not exists", to: "\twhere false and not exists" },
	{ name: "a turn handed up counts as a lapse", file: DB, from: "a.action = 'escalate') then 'handed_up'", to: "a.action = 'escalate') then 'lapsed'" },
	{ name: "a turn whose only action is a recovery plan climbs, not lapses", file: DB, from: "a.level = t.level and a.action <> 'recovery_plan' and a.at <= t.due_at) then 'lapsed'", to: "a.level = t.level and a.at <= t.due_at) then 'lapsed'" },
	{ name: "the board counts every action as acting in time", file: "console/board/board.ts", from: "a.action <> 'recovery_plan' and a.at <= t.due_at))::int as acted", to: "a.action <> 'recovery_plan'))::int as acted" },
	{ name: "the board shows the holder's first turn, not the current one", file: "console/board/board.ts", from: "from followup f join role r on r.id = f.acting_role where f.entity = $1 and f.business = $2 and f.closed_at is null", to: "from followup f join followup_turn ft on ft.followup = f.id and ft.level = 0 join role r on r.id = ft.role where f.entity = $1 and f.business = $2 and f.closed_at is null" },
	// decide on a fup_ id is the follow-up's act (fixer f1, item 3).
	{ name: "decide sends a follow-up to authority", file: "control/tools/server.ts", from: 'if (typeof i.request === "string" && i.request.startsWith("fup_")) {', to: "if (false) {" },
	// The board and detection judge a key result with one rule (fixer f1, item 5).
	{ name: "the board ignores a key result's data age", file: "console/board/board.ts", from: "lastDataAt: asOf ?? o.start }", to: "lastDataAt: at }", suite: "board" },
	{ name: "the board rounds the grace share", file: "console/board/board.ts", from: "const judged = o.state === \"active\" ? judge(", to: "const judged = o.state === \"active\" && Math.round(paceBps(o.start, o.deadline, at)) >= policy.kr_grace_bps && paceBps(o.start, k.deadline, at) - progressBps(k, value) > policy.kr_pace_tolerance_bps ? \"objective_at_risk\" : o.state === \"active\" ? judge(", suite: "board" },
	{ name: "a check.ts case diverges: a span that ended before it began has no time gone", file: RULES, from: "(hours(from, to) <= 0 ? 1 :", to: "(false ? 1 :", core: true },
	// A venture objective's approver is its GM's supervisor by C-1 (fixer f1, item 6).
	{ name: "a venture in no pool still needs a director", file: "control/delivery/delivery.ts", from: 'approverOf(o.level, above?.title === "director")', to: "approverOf(o.level, true)", suite: "delivery" },
	{ name: "any director approves a venture's objective", file: "control/delivery/delivery.ts", from: '(title === "director" && by.role !== above?.role)', to: "false", suite: "delivery" },
	// Verifier v1's plants: each survived until fixer f2's tests (S6), or was caught already (the last two).
	{ name: "detection reads a key result's readings from after the pass", file: CONTROL, from: "o.business and r.as_of <= $2", to: "o.business and r.as_of <= $2::timestamptz + interval '3650 days'" },
	{ name: "the board reads a key result's readings from after its instant", file: "console/board/board.ts", from: 'latestReadingSql("k.metric", "o.entity", "o.business", "$3")', to: "latestReadingSql(\"k.metric\", \"o.entity\", \"o.business\", \"$3::timestamptz + interval '3650 days'\")", suite: "board" },
	{ name: "a hire is released by a claim of a worker that is not active", file: CONTROL, from: "where w.request = s.id and w.state = 'active'", to: "where w.request = s.id" },
	{ name: "a rejected hire request still holds its follow-up", file: CONTROL, from: "and coalesce(q.state, 'approved') not in ('rejected', 'expired', 'returned')", to: "" },
	{ name: "assign ignores the worker's room", file: CONTROL, from: "if (w.open >= cfg.open_tasks_per_role)", to: "if (false)" },
	{ name: "a P0 follow-up at the owner waits a week", file: CONTROL, from: 'deadline: addHours(at, fu.priority === "P0" ? p.followup_due_hours.P0 : REVIEW_DAYS * 24),', to: "deadline: addHours(at, REVIEW_DAYS * 24)," },
	{ name: "G-63's month is UTC's", file: CONTROL, from: "const month = dayOf(Date.parse(at), tz).slice(0, 7);", to: "const month = at.slice(0, 7);" },
	{ name: "a wait is no progress", file: CONTROL, from: 'const PROGRESS = ["task.claimed", "task.waiting", "agent_run.started", "agent_run.finished"];', to: 'const PROGRESS = ["task.claimed", "agent_run.started", "agent_run.finished"];' },
	{ name: "G-63 counts lapses by the month the turn began", file: CONTROL, from: "t.outcome = 'lapsed' and t.ended_at >= $2 and t.ended_at < $3", to: "t.outcome = 'lapsed' and t.opened_at >= $2 and t.opened_at < $3" },
	{ name: "only the first climb ends a turn", file: DB, from: "where t.followup = n.id and t.ended_at is null and (t.level = n.level - 1 or", to: "where t.followup = n.id and t.ended_at is null and (t.level = n.level - 1 and n.level = 1 or" },
	{ name: "an extension counts per follow-up, not per task", file: CONTROL, from: 'const extends_ = actions.filter((r) => r.action === "extend");', to: 'const extends_ = actions.filter((r) => r.action === "extend" && r.followup === id);' },
	// Fixer f2: the database's own follow-up rules (S1, S2), the late lapse (S3) and the holder's escalate (S4).
	{ name: "the database closes a follow-up with no answering action", file: DB, from: "if new.closed_at is not null and (new.level <> old.level or not exists (select from public.followup_action a where a.followup = old.id and a.action <> 'recovery_plan')) then", to: "if new.closed_at is not null and new.level <> old.level then" },
	{ name: "the database opens a follow-up closed, held off or above level 1", file: DB, from: "if new.closed_at is not null or new.acted_until is not null or new.level not in (0, 1) then", to: "if false then" },
	{ name: "the database assigns another entity's worker", file: DB, from: "and w.state = 'active' and w.entity = f.entity and", to: "and w.state = 'active' and" },
	{ name: "an action after the due time keeps the turn from lapsing", file: DB, from: "a.action <> 'recovery_plan' and a.at <= t.due_at) then 'lapsed'", to: "a.action <> 'recovery_plan') then 'lapsed'" },
	{ name: "control counts an action after the due time as in time", file: CONTROL, from: "a.action <> 'recovery_plan' and a.at <= f.due_at) as acted_at_level,", to: "a.action <> 'recovery_plan') as acted_at_level," },
	{ name: "a late escalate is no lapse", file: CONTROL, from: "const late = v.handUp !== null && Date.parse(at) > Date.parse(iso(f.due_at)) &&", to: "const late = false &&" },
	{ name: "the role above escalates a follow-up it does not hold", file: ACTIONS, from: 'if (a.action === "escalate" && x.by !== fu.accountable) return no(', to: "if (false) return no(" },
	{ name: "the role above escalates a follow-up it does not hold (core suite)", file: ACTIONS, from: 'if (a.action === "escalate" && x.by !== fu.accountable) return no(', to: "if (false) return no(", core: true },
	{ name: "the board's figure is the clamped progress, not judge()'s share", file: "console/board/board.ts", from: "share: pace(kr, at).progress,", to: "share: progressBps(k, value) / 10_000,", suite: "board" },
	// PR-12g's undecided renewal: a renewal the notice deadline gave opens one follow-up for the role above, which climbs,
	// and a role's later decision clears it.
	{ name: "an undecided renewal opens no follow-up", file: RULES, from: 'if (r.by === "deadline" && r.decision === "renew") out.push(', to: "if (false) out.push(", suite: "provisioning" },
	{ name: "an undecided renewal opens no follow-up (core suite)", file: RULES, from: 'if (r.by === "deadline" && r.decision === "renew") out.push(', to: "if (false) out.push(", core: true },
	{ name: "a cancellation the deadline gave opens a follow-up (core suite)", file: RULES, from: 'if (r.by === "deadline" && r.decision === "renew") out.push(', to: 'if (r.by === "deadline") out.push(', core: true },
	{ name: "a role's decision after the default leaves it open (core suite)", file: RULES, from: 'if (r.by === "deadline" && r.decision === "renew") out.push(', to: 'if (r.decision === "renew") out.push(', core: true },
	{ name: "the snapshot reads no renewals", file: CONTROL, from: "\t\trenewals.push({ id: s.id,", to: "\t\tif (false) renewals.push({ id: s.id,", suite: "provisioning" },
	{ name: "the subscription's own role holds its follow-up", file: CONTROL, from: "above: up.role ?? named[up.title] ?? org.ceo,", to: "above: s.owner_role,", suite: "provisioning" },
	{ name: "a cancelled subscription's last renewal stands as its decision", file: CONTROL, from: "case when s.state = 'cancelled' then 'cancel' else d.payload ->> 'decision' end as decision", to: "d.payload ->> 'decision' as decision", suite: "provisioning" },
	{ name: "the follow-up table refuses the new kind", file: "db/migrations/0037_undecided_renewal.sql", from: "'objective_no_data', 'undecided_renewal'));", to: "'objective_no_data'));", suite: "provisioning" },
	{ name: "the CEO's review opens no owner exception", file: CONTROL, from: 'const act = `review the CEO: ${r.lapses} follow-ups passed their due time in ${month}`;\n\t\t\tawait c.query(', to: 'const act = `review the CEO: ${r.lapses} follow-ups passed their due time in ${month}`;\n\t\t\tif (act) return;\n\t\t\tawait c.query(' },
];

// The packages the tests import, with each package's node_modules linked to the original, and the files they read.
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "control-accountability-mutant-"));
	// audit: the console's harness reads transcripts through packages/audit since PR-09c. executor: the m365-mail
	// connector, which the provisioning suite loads, imports packages/executor/connector.ts.
	for (const p of ["core", "db", "control", "runner", "console", "connectors", "audit", "executor"]) cpSync(join(repo, "packages", p), join(dir, "packages", p), { recursive: true, filter: (src) => basename(src) !== "node_modules" });
	// Every package the copy holds, so a package added above gets its node_modules too.
	for (const p of ["", "control", "connectors"].flatMap((p) => readdirSync(join(repo, "packages", p)).map((d) => join(p, d)))) {
		const modules = join(repo, "packages", p, "node_modules");
		if (existsSync(modules) && existsSync(join(dir, "packages", p))) symlinkSync(modules, join(dir, "packages", p, "node_modules"));
	}
	if (existsSync(join(repo, "node_modules"))) symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
	// rehearsal: the console's harness imports control/loop/main.ts for `accepting` (L65), which loads rehearsal/checks
	// and rehearsal/clock.
	cpSync(join(repo, "rehearsal"), join(dir, "rehearsal"), { recursive: true, filter: (src) => basename(src) !== "node_modules" });
	if (existsSync(join(repo, "rehearsal", "node_modules"))) symlinkSync(join(repo, "rehearsal", "node_modules"), join(dir, "rehearsal", "node_modules"));
	// playbooks: the provisioning suite reads playbooks/fixtures.json.
	for (const d of ["spec", "docs/spec", "task-types", "roles", "playbooks"]) cpSync(join(repo, d), join(dir, d), { recursive: true });
	return dir;
}

type Suite = "accountability" | "core" | "board" | "delivery" | "provisioning";
const SUITES: Record<Suite, { cwd: string; files: (cwd: string) => string[] }> = {
	accountability: { cwd: "packages/control/accountability", files: (cwd) => readdirSync(cwd).filter((f) => f.endsWith(".db.test.ts")) },
	core: { cwd: "packages/core", files: () => ["accountability/followups.test.ts", "accountability/actions.test.ts"] },
	board: { cwd: "packages/console", files: () => ["board/board.db.test.ts"] },
	delivery: { cwd: "packages/control/delivery", files: () => ["delivery.db.test.ts"] },
	// The undecided renewal's follow-up runs on the subscription register, whose tests drive it end to end.
	provisioning: { cwd: "packages/control/provisioning", files: () => ["provisioning.db.test.ts"] },
};

async function suite(dir: string, which: Suite): Promise<Failure | null> {
	const cwd = join(dir, SUITES[which].cwd);
	try {
		// No plant targets speed, and the Perf tests' bound fails on a loaded machine, so the plant runs leave them out.
		await run(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", "--test-skip-pattern=^Perf", ...SUITES[which].files(cwd)], { cwd, env: process.env, maxBuffer: 1 << 26 });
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
		const failed = await judged(() => suite(dir, m.suite ?? (m.core ? "core" : "accountability")));
		return failed ? caught(m.name, failed) : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(join(repo, "packages"), all);
const names = process.argv.slice(2);
const mutations = names.length ? all.filter((m) => names.some((n) => m.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
const baseline = copy();
const broken = await Promise.resolve()
	.then(async () => {
		for (const which of new Set(["accountability", "core", ...mutations.flatMap((m) => (m.suite ? [m.suite] : []))] as Suite[])) {
			const failed = await suite(baseline, which);
			if (failed) return { ...failed, text: `${which}: ${failed.text}` };
		}
		return null;
	})
	.finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(unmutatedFails(broken));
	process.exit(1);
}
const lines: string[] = [];
for (const m of mutations) console.log((lines[lines.length] = await mutant(m)));
const survived = lines.filter(failsSuite).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length} mutations caught`);
process.exit(survived ? 1 : 0);
