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
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const SUITES = {
	core: ["packages/core/objectives/objectives.test.ts", "packages/core/tickets/tickets.test.ts", "packages/core/tasks/accept.test.ts", "packages/core/tasks/registry.test.ts"],
	delivery: ["packages/control/delivery/delivery.db.test.ts"],
	release: ["packages/control/delivery/release-tasks.db.test.ts"],
	tickets: ["packages/control/delivery/ticket-tasks.db.test.ts"],
	authority: ["packages/control/authority/authority.db.test.ts"],
	board: ["packages/console/board/board.db.test.ts"],
	unit: ["packages/console/board/board.unit.test.ts"],
	metrics: ["packages/console/board/metrics.db.test.ts"],
};
type Suite = keyof typeof SUITES;
// The file is a path from the repository's root.
type Mutation = { name: string; file: string; from: string; to: string; suites: Suite[] };
const MIG = "packages/db/migrations/0025_delivery.sql";
const OBJ = "packages/core/objectives/objectives.ts";
const TKT = "packages/core/tickets/tickets.ts";
const DEL = "packages/control/delivery/delivery.ts";
const BRD = "packages/console/board/board.ts";
const JDG = "packages/core/accountability/followups.ts";
const REL = "packages/control/delivery/release-tasks.ts";
const SBX = "packages/control/delivery/sandbox.ts";
const TTM = "packages/db/migrations/0066_ticket_tasks.sql";
const TDN = "packages/db/migrations/0073_turned_down.sql";
const DUE = "packages/control/tasks/due.ts";
const TSK = "packages/control/tasks/tasks.ts";
const VIEW = "packages/control/tools/ticket.ts";
const RECORDS = "packages/control/tools/records.ts";
const RVW = "packages/db/migrations/0076_fix_review.sql";
const WORK = "packages/control/delivery/gitlab-work.ts";
const ACC = "packages/core/tasks/accept.ts";
const m = (name: string, file: string, from: string, to: string, ...suites: Suite[]): Mutation => ({ name, file, from, to, suites });

const all: Mutation[] = [
	// L140: QA reviews a fix, the executor merges it, and one that is turned down goes back.
	m("L140: a fixer's own review stands", TKT, "if (t!.fixers.includes(by.role)) return problem(\"self_review\", \"the developer who wrote the fix never reviews it (SOD-11)\");", "", "core", "tickets"),
	m("L140: any role reviews a fix", TKT, "return of(by, venture, \"qa\") ? null : problem(\"not_qa\", \"the QA worker reviews a fix\");", "return null;", "core", "tickets"),
	m("L140: the database takes a fixer's review", RVW, " and not (r.id = any (t.fixers))", "", "tickets"),
	m("L140: the database takes another venture's QA", RVW, "and r.name = 'qa' and r.business = t.business", "and r.name = 'qa'", "tickets"),
	m("L140: the database takes a review of another merge request", RVW, " and t.pull_request = '!' || new.merge_request", "", "tickets"),
	m("L140: the database takes a review nobody asked for", RVW, "if new.round is distinct from fix_review_round(new.ticket) then", "if false then", "tickets"),
	m("L140: a fix with changes asked for is recorded as merged", RVW, "if not exists (select from fix_review where id = new.review and approved) then", "if not exists (select from fix_review where id = new.review) then", "tickets"),
	m("L140: a report alone passes for a review", RVW, "when y.name = 'qa.review_fix' and t.state = 'in_review' and not exists (select from fix_review r where r.ticket = t.id and r.round = k.input ->> 'round') then 'not_reviewed'", "when false then 'not_reviewed'", "tickets"),
	m("L140: a fix sent back for a branch that moved on gets no second review", RVW, " or e.type = 'fix.merge_refused' and e.payload ->> 'reason' = 'head_moved')", ")", "tickets"),
	m("L140: a fix is reviewed while its developer's session still pushes", REL, "\n\t\t\tand not exists (select ${FIXES} and exists (select from agent_run a where a.task = k.id and a.finished_at is null))`", "`", "tickets"),
	m("L140: a reviewed fix is reviewed again", REL, "\n\t\t\tand not exists (select from fix_review r where r.round = fix_review_round(t.id))", "", "tickets"),
	m("SOD-11: control gives a fixer the review of its fix", REL, "const OTHER_QA = \"(select r.id from role r where r.business = b.id and r.name = 'qa' and r.id <> all (t.fixers) order by r.id limit 1)\";", "const OTHER_QA = \"(select r.id from role r where r.business = b.id and r.name = 'qa' order by r.id limit 1)\";", "tickets"),
	m("L140: a fix sent back opens no task for its developer", REL, "t.state = 'in_progress' and t.severity <> 'S1'", "false and t.severity <> 'S1'", "tickets"),
	m("L140: a fix sent back opens a second task beside its live one", REL, "\n\t\t\tand not exists (select ${FIXES} and k.state in ('open', 'claimed', 'waiting'))`", "`", "tickets"),
	m("L140: an S1 sent back gets a second fix task", REL, "t.state = 'in_progress' and t.severity <> 'S1'", "t.state = 'in_progress'", "tickets"),
	m("L140: a refused merge leaves its ticket in review", REL, "and m.reason <> 'head_moved'", "and m.reason = 'none'", "tickets"),
	m("L140: a branch that moved on sends its fix back", REL, "and m.reason <> 'head_moved'", "", "tickets"),
	m("L140: an older review's refused merge sends the fix back", REL, "\n\t\t\twhere r.round = fix_review_round(t.id) order by t.id`", " order by t.id`", "tickets"),
	m("L140: an S1 sent back keeps its finished P0 task", DEL, "p0_task: await p0(c, x.entity, { ...t, state: \"in_progress\", due_at: iso(t.due_at) }) })", "p0_task: t.p0_task })", "tickets"),
	m("L140: a review that asks for changes leaves the ticket in review", DEL, "if (x.approved) return { ok: true as const, review, state: \"in_review\" as TicketState };", "if (true) return { ok: true as const, review, state: \"in_review\" as TicketState };", "tickets"),
	m("L140: a second review of one round is not refused by name", DEL, "if ((await c.query(\"select from fix_review where round = $1\", [round])).rowCount) throw", "if (false) throw", "tickets"),
	m("L140: a review leaves no event", DEL, "await event(c, \"fix.reviewed\", ", "void (async (..._: unknown[]) => {})(c, \"fix.reviewed\", ", "tickets"),
	m("L140: a merge with its outcome is asked for again", WORK, " and not exists (select from fix_review_merge m where m.review = r.id) order by r.id", " order by r.id", "tickets"),
	m("L140: an earlier round's approval is merged", WORK, "where r.approved and r.round = fix_review_round(t.id) and", "where r.approved and", "tickets"),
	m("L140: a review names no commit", RECORDS, "const commit = matching(/^[0-9a-f]{40}$/u);", "const commit = matching(/^[0-9a-f]+$/u);", "tickets"),
	m("L140: a review that asks for changes is signed as an approval", RECORDS, "approved: c.x.outcome === \"approved\", notes: c.x.notes", "approved: true, notes: c.x.notes", "tickets"),
	m("L140: a refused merge reads as none", VIEW, "const merge = r && r.merged !== null ?", "const merge = r && r.merged ?", "tickets"),
	m("L140: the ticket shows its first review, not its last", VIEW, "where r.ticket = $1 order by r.id desc limit 1", "where r.ticket = $1 order by r.id limit 1", "tickets"),
	m("L140: a review may report on another ticket", ACC, "return o.ticket === i.ticket ? null : `the report is about ${o.ticket}, and the task reviews ${i.ticket}`;", "return null;", "core"),
	// L141: a venture's container image.
	m("L141: a release task opens before the commit's image is built", REL, "\t\t\tand exists (select from image_build i where i.business = c.business and i.commit_sha = c.commit_sha and i.state = 'built')\n", "", "release"),
	m("L141: an earlier build that failed files a ticket", REL, "from image_build i order by i.business, i.id desc) i", "from image_build i where i.state = 'failed' order by i.business, i.id desc) i", "release"),
	m("L141: a closing venture's failed build files a ticket", REL, "and b.entity = $1 and b.state not in ('winding_down', 'commercially_closed', 'financially_closed')\n\t\t\t\twhere i.state = 'failed'", "and b.entity = $1\n\t\t\t\twhere i.state = 'failed'", "release"),
	m("L141: a venture with no GM stops every ticket of a failed build", REL, " and exists (select from role g where g.business = i.business and g.name = 'gm')", "", "release"),
	m("L141: one failed build files again once its ticket ends", REL, "(t.evidence ->> 'build' = i.id\n\t\t\t\t\tor t.state in", "(t.state in", "release"),
	m("L141: a failure is filed beside the ticket whose fix is still to come", REL, "or t.state in ('new', 'triaged', 'in_progress')\n", "or t.state in ('new')\n", "release"),
	m("L141: a failure is filed beside the ticket whose merge request waits", REL, "or t.state = 'in_review' and not exists (select from fix_review r join fix_review_merge m on m.review = r.id and m.merged where r.round = fix_review_round(t.id))", "or false", "release"),
	m("L141: a failure after a merged fix is never filed", REL, "or t.state = 'in_review' and not exists (select from fix_review r join fix_review_merge m on m.review = r.id and m.merged where r.round = fix_review_round(t.id))", "or t.state = 'in_review'", "release"),
	m("L141: an agent files a failed build", TKT, "if (source === \"image_build\") return problem(", "if (source === \"image_build\" && false) return problem(", "core"),
	// L131: the level above turns a draft down.
	m("L131: a draft objective cannot be turned down", DEL, "if (o.state !== \"active\" && o.state !== \"draft\") throw", "if (o.state !== \"active\") throw", "delivery"),
	m("L131: a draft turned down is recorded as an active objective's end", DEL, "{ objective: o.id, from: o.state, to: \"dropped\", reason: x.reason,", "{ objective: o.id, from: \"active\", to: \"dropped\", reason: x.reason,", "delivery"),
	m("L131: the database refuses a draft's end", TDN, "('draft', 'dropped'), ('active', 'achieved')", "('active', 'achieved')", "delivery"),
	// L122: the agents' half of the ticket loop.
	m("L122: a ticket opens its triage after someone triaged it", REL, "where t.state = 'new'`", "where t.state in ('new', 'triaged')`", "tickets"),
	m("L122: a venture without QA triages nothing", REL, "coalesce(${QA}, ${GM}) as owner, jsonb_build_object('business', b.id, 'ticket', t.id) as input", "${QA} as owner, jsonb_build_object('business', b.id, 'ticket', t.id) as input", "tickets"),
	m("L122: an S1 opens a second fix task", REL, " and t.severity <> 'S1'`", "`", "tickets"),
	m("L122: a reopened ticket opens no second fix", REL, 'key: "triaged",\n\t\tdeadline: fixDue,\n\t\tdue: `select b.id as business, t.owner_role', 'key: "ticket",\n\t\tdeadline: fixDue,\n\t\tdue: `select b.id as business, t.owner_role', "tickets"),
	m("L122: a second fix gets no verification", REL, 'key: "shipped",', 'key: "ticket",', "tickets"),
	m("SOD-11: control gives a fixer the verification of its fix", REL, " and r.id <> all (t.fixers)", "", "tickets"),
	m("L122: an S1's triage and verification are P2", REL, "case t.severity when 'S1' then 'P0' else 'P2' end", "'P2'", "tickets"),
	m("L122: an S1's triage waits a day", REL, "(due && due < inADay(at) ? due : inADay(at))", "inADay(at)", "tickets"),
	m("L122: a fix is due in a day, not when its ticket is", REL, 'due ?? dueAt("S3", at, TICKETS)!', "inADay(at)", "tickets"),
	m("L122: a move leaves the stage's untaken task open", DEL, "and k.state = 'open'\n", "and false\n", "tickets"),
	m("L122: a move ends a task a run took", DEL, "and not exists (select from agent_run r where r.task = k.id) returning", "returning", "tickets"),
	m("G-54: an untriaged S1's fix is due a run", DUE, " and ${TRIAGED}`;", "`;", "tickets"),
	m("G-54: control judges a ticket task on its report alone", TSK, "\t\t\t\t\t\t\t: unmoved\n", "\t\t\t\t\t\t\t: null\n", "tickets"),
	m("G-54: the database accepts a ticket task whose ticket never moved", TTM, "if p is not null then", "if false then", "tickets"),
	m("G-54: a claimed ticket counts as fixed", TTM, "t.state in ('new', 'triaged', 'in_progress')", "t.state in ('new', 'triaged')", "tickets"),
	m("G-54: an S1's fix is met on its report alone", TTM, "y.name in ('developer.fix_ticket', 'developer.fix_s1_ticket') and", "y.name = 'developer.fix_ticket' and", "tickets"),
	m("G-54: a verification is met while the ticket still verifies", TTM, "when y.name = 'qa.verify_ticket' and t.state = 'verifying' then", "when false then", "tickets"),
	m("L122: a triage may report on another ticket", ACC, "if (o.ticket !== i.ticket) return `the report is about ${o.ticket}, and the task triages ${i.ticket}`;", "", "core"),
	m("L122: a duplicate names no original", ACC, '(o.move === "duplicate") === (o.duplicate_of !== undefined) ? null', "true ? null", "core", "tickets"),
	m("L122: a verification may report on another ticket", ACC, "return o.ticket === i.ticket ? null : `the report is about ${o.ticket}, and the task verifies ${i.ticket}`;", "return null;", "core"),
	m("L122: a run reads another venture's ticket", VIEW, "t.id = k.input ->> 'ticket' and t.business = k.business", "t.id = k.input ->> 'ticket'", "tickets"),
	m("L122: the open list spans ventures", VIEW, "from ticket where business = $1 and id <> $2", "from ticket where $1::text is not null and id <> $2", "tickets"),
	m("L122: the view offers a paused worker as an owner", VIEW, " and state = 'active'", "", "tickets"),
	m("L122: a report's words lose their untrusted label", VIEW, 'report: { label: "untrusted", source:', 'report: { label: "trusted" as never, source:', "tickets"),
	m("L122: the S1's fix holds no submit, so its session moves nothing", "task-types/developer/fix_s1_ticket.json", '\t\t"submit",\n', "", "tickets"),
	// L129: control's daily pass over the metrics and the objectives past their deadlines.
	m("L129: the daily pass reads a closed venture", DEL, "where entity = $1 and state <> all ($2) and not research order by id\", [x.entity, CLOSED]", "where entity = $1 and $2::text[] is not null and not research order by id\", [x.entity, CLOSED]", "delivery"),
	m("L129: the daily pass keeps no reading of the whole company", DEL, "for (const business of [null, ...ventures])", "for (const business of ventures)", "delivery"),
	m("L129: a verdict reads the key result as of today, not its deadline", DEL, "await recordReading({ entity: x.entity, business: o.business, ...k });", "await recordReading({ entity: x.entity, business: o.business, ...k, as_of: x.at });", "delivery"),
	m("L129: a verdict rests on the last daily reading", DEL, "for (const k of o.krs) await recordReading({ entity: x.entity, business: o.business, ...k });", "", "delivery"),
	m("L129: the daily pass decides nothing", DEL, "where o.entity = $1 and o.state = 'active' and o.deadline <= $2", "where o.entity = $1 and o.state = 'draft' and o.deadline <= $2", "delivery"),
	m("L129: a company objective reads no venture's sales", "packages/core/metrics/registry.ts", "where entity = $1 and ($2::text is null or business = $2) and type = 'charge.succeeded'", "where entity = $1 and business = $2 and type = 'charge.succeeded'", "delivery"),
	m("L129: propose writes no metric row", DEL, "await syncRegistry(c, [...new Set(x.key_results.map((k) => k.metric))]);", "", "delivery"),
	// G-53: objectives and key results.
	m("core takes an unregistered metric", OBJ, 'if (typeof k.metric !== "string" || !registered(k.metric))', 'if (typeof k.metric !== "string")', "core"),
	m("the database takes an unregistered metric", MIG, "alter table key_result add foreign key (metric) references metric (name);\n", "", "delivery"),
	m("core takes any target", OBJ, "if (!Number.isSafeInteger(k.target)) return", "if (false) return", "core"),
	m("the database skips the verdict", TDN, "public.objective_verdict(new.id) is distinct from new.state", "false", "delivery"),
	m("the core verdict ignores the target", OBJ, 'return krs.every((k) => meets(k, k.reading!.value)) ? "achieved" : "missed";', 'return "achieved";', "core"),
	m("control decides before the deadline", DEL, "if (Date.parse(x.at) < o.deadline.getTime())", "if (false)", "delivery"),
	m("the database decides before the deadline", TDN, "(now() < new.deadline or public.objective_verdict", "(false or public.objective_verdict", "delivery"),
	m("the database skips the parent's deadline", TDN, "if p.entity <> new.entity or new.deadline > p.deadline then", "if p.entity <> new.entity then", "delivery"),
	m("the database takes four key results", MIG, "where objective = o.id) >= 3 then", "where objective = o.id) >= 4 then", "delivery"),
	m("the database takes a key result on an active objective", MIG, "if o.state <> 'draft' then\n\t\traise exception 'key result", "if false then\n\t\traise exception 'key result", "delivery"),
	m("the database activates an objective with no key result", TDN, "if n not between 1 and 3 then", "if n not between 0 and 3 then", "delivery"),
	m("the database meets a falling target by rising", MIG, "when target > baseline then value >= target else value <= target", "when target > baseline then value >= target else value >= target", "delivery"),
	m("control decides on stale readings", OBJ, "time(k.reading.as_of) < time(k.deadline) - maxAgeDays * 86_400_000 || ", "", "core", "delivery"),
	m("the database takes another entity's business for a reading", MIG, "\tforeign key (business, entity) references business (id, entity),\n", "", "delivery"),
	// PR-12f moved the at-risk rule to core accountability's judge(), which the board calls as detection does.
	// The launch policy's tolerance is 2000, so a fixed figure must differ from it to be a plant at all.
	m("at risk ignores the policy's tolerance", JDG, "(elapsed - progress) * 10_000 > p.kr_pace_tolerance_bps", "(elapsed - progress) * 10_000 > 5000", "board"),
	m("at risk ignores the grace period", JDG, "share(kr.startAt, kr.objectiveDeadline, now) * 10_000 >= p.kr_grace_bps && ", "", "board"),
	m("the grace counts on the key result's time", BRD, "objectiveDeadline: o.deadline, lastDataAt", "objectiveDeadline: k.deadline, lastDataAt", "board"),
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
	m("the P0 task stays with the GM after triage", MIG, "update public.task k set owner_role = new.owner_role from", "update public.task k set owner_role = k.owner_role from", "delivery"),
	m("a fix is accepted with CI running", "packages/core/tasks/accept.ts", 'return o.ci === "green" ? null', "return o.ci ? null", "core"),
	m("the database never holds checkout", MIG, "and public.checkout_held(new.business)", "and false", "delivery"),
	m("the hold outlasts the shipped fix", MIG, "state in ('new', 'triaged', 'in_progress', 'in_review')\n\t)", "state in ('new', 'triaged', 'in_progress', 'in_review', 'verifying')\n\t)", "delivery"),
	m("customer data does not hold checkout", MIG, "breaks && array['checkout', 'customer_data'] and state", "breaks && array['checkout'] and state", "delivery"),
	m("the hold refuses a restore under the write freeze", MIG, "\n\t\tand not (select w.frozen from public.write_freeze w) then", " then", "delivery"),
	// The board and the portfolio.
	m("progress ignores the reading", BRD, "progress: progressBps(k, value),", "progress: progressBps(k, null),", "board"),
	m("the columns ignore status", BRD, "const cards = b.tickets.filter((t) => t.state === state);", "const cards = b.tickets.filter((t) => t.state !== state);", "board"),
	m("the severity pill drops its class", BRD, '<span class="pill sev-${s.toLowerCase()}"', '<span class="pill"', "board"),
	m("tasks in flight omit claimed and waiting", BRD, "where k.business = $1 and k.state in ${LIVE}", "where k.business = $1 and k.state = 'open'", "board"),
	m("the portfolio counts S3 as S2", BRD, "t.severity = 'S2' and", "t.severity = 'S3' and", "board"),
	m("the board reads another entity's business", BRD, 'held from business where id = $1 and entity = $2 and not research", [business, entity]', 'held from business where id = $1 and $2::text is not null and not research", [business, entity]', "board"),
	m("the portfolio lists every entity's ventures", BRD, "from business b where b.entity = $1 and not b.research order by", "from business b where $1::text is not null and not b.research order by", "board"),
	m("the board shows every venture's tickets", BRD, "where t.business = $1 and t.state in ${OPEN} order by", "where t.state in ${OPEN} and $1::text is not null order by", "board"),
	m("the board shows every venture's holds", BRD, "scope = 'business' and scope_ref = $1 order by", "$1::text is not null order by", "board"),
	m("a ticket keeps its P0 mark after the task ended", BRD, "k.state in ${LIVE} as p0", "k.id is not null as p0", "board"),
	m("no task is marked P0", BRD, "exists (select from ticket x where x.p0_task = k.id and x.severity = 'S1' and x.state in ${OPEN}) as p0", "false as p0", "board"),
	m("a task is held by its owner, not its claimant", BRD, "coalesce(rr.name, r.name) as holder", "r.name as holder", "board"),
	m("a card's summary is not escaped", BRD, '<p class="summary">${t.summary ?? "No summary"}</p>', '<p class="summary">${{ html: t.summary ?? "" }}</p>', "board"),
	m("the arrow keys stop at empty columns", "packages/console/static/board.js", "for (let c = col + step; c >= 0 && c < columns.length && !target; c += step)", "for (let c = col + step; c >= 0 && c < columns.length && c === col + step; c += step)", "unit"),
	m("the columns have two tab stops", BRD, 'tabindex="${first ? "0" : "-1"}"', 'tabindex="0"', "board"),
	m("a pill is set under 12px", "packages/console/static/console.css", ".pill { display: inline-block; font-size: 0.8rem;", ".pill { display: inline-block; font-size: 0.78rem;", "unit"),
	// The re-verifier rv1's plants, kept for good.
	m("rv1 R2 reopening changes the severity", MIG, "when new.state = 'triaged' then array['due_at', 'p0_task']", "when new.state = 'triaged' then array['due_at', 'p0_task', 'severity', 'breaks']", "delivery"),
	m("rv1 R4 filed for any venture's role", MIG, "r.id = new.owner_role and r.business = new.business)) then", "r.id = new.owner_role and r.business is not null)) then", "delivery"),
	m("rv1 R5 triage to any venture's role", MIG, "r.id = new.owner_role and r.business = new.business) then\n\t\traise exception 'ticket %: its owner", "r.id = new.owner_role and r.business is not null) then\n\t\traise exception 'ticket %: its owner", "delivery"),
	m("rv1 R6 the owner hand-off moves an ended task", MIG, "\t\tand k.owner_role <> new.owner_role and k.state in ('open', 'claimed', 'waiting');", "\t\tand k.owner_role <> new.owner_role;", "delivery"),
	m("rv1 R10 a draft is at risk", BRD, 'const judged = o.state === "active" ? judge(', "const judged = true ? judge(", "board"),
	m("rv1 R15 a reopened S1 keeps its ended P0 task", DEL, 'if (t.p0_task && !TERMINAL_TASK.includes(t.p0_state ?? "")) return t.p0_task;', "if (t.p0_task) return t.p0_task;", "delivery"),
	m("rv1 R17 a parent of another entity", TDN, "if p.entity <> new.entity or new.deadline > p.deadline then", "if new.deadline > p.deadline then", "delivery"),
	m("rv1 R19 the P0 task commits outside the ticket's transaction", "packages/control/tasks/tasks.ts", "await (within ? body(within) : tx(pool, body));", "await tx(pool, body);", "delivery"),
	// rv1's R20 re-anchored at SF6: the hold reads the row's checkout flag, so keying it on the operation's name again
	// holds a flagged operation of another name too little and an unflagged `checkout` too much.
	m("rv1 R20 the hold keys on the operation's name, not the flag", MIG, "new.payload -> 'checkout' = 'true'::jsonb", "lower(new.payload ->> 'operation') = 'checkout'", "delivery"),
	m("rv1 R21 the insert rules apply to nobody", MIG, "if current_user = 'office_control' and (", "if current_user = 'nobody' and (", "delivery"),
	m("rv1 R22 the board reads the event log again", BRD, "t.severity = 'S1' and k.state in ${LIVE} as p0", "t.severity = 'S1' and k.state in ${LIVE} and exists (select from event e where e.type = 'task.created' and e.payload ->> 'task' = k.id) as p0", "board"),
	// f2: a ticket's P0 task is its own, and only its own follows the owner (rv1's S1).
	m("a ticket's P0 task may be another venture's", MIG, "where k.id = new.p0_task and k.business = new.business and tt.name", "where k.id = new.p0_task and tt.name", "delivery"),
	m("a ticket's P0 task may be of another type", MIG, "tt.name = 'developer.fix_s1_ticket' and k.input ->> 'ticket' = new.id\n", "k.input ->> 'ticket' = new.id\n", "delivery"),
	m("a ticket's P0 task may be another ticket's", MIG, "and k.input ->> 'ticket' = new.id\n\t\t\tand k.state", "\n\t\t\tand k.state", "delivery"),
	m("a ticket's P0 task may have ended", MIG, "\n\t\t\tand k.state in ('open', 'claimed', 'waiting')\n\t) then", "\n\t) then", "delivery"),
	m("the hand-off fires on any update that names the owner", MIG, "when (new.p0_task is not null and old.owner_role is distinct from new.owner_role)", "when (new.p0_task is not null)", "delivery"),
	m("a ticket is claimed by another venture's role", MIG, "and not exists (select from public.role r where r.id = new.claimed_by and (r.business = new.business or r.business is null)) then", "and false then", "delivery"),
	// f2: a P0 task ends when its ticket is no longer an open S1, and only an open S1 is marked P0 (rv1's S2).
	m("core counts a downgraded ticket as P0 work", TKT, '=> t.severity === "S1" && OPEN.includes(t.state);', "=> OPEN.includes(t.state);", "core", "delivery"),
	m("core counts a closed S1 as P0 work", TKT, '=> t.severity === "S1" && OPEN.includes(t.state);', '=> t.severity === "S1" && [...OPEN, "closed"].includes(t.state);', "core", "delivery"),
	m("control leaves the P0 task live", DEL, "if (now.p0_task && !p0Work(now)) {", "if (false) {", "delivery"),
	m("control cancels the P0 task without its event", DEL, "if (ended.rowCount) await event(c, \"task.cancelled\",", "if (false) await event(c, \"task.cancelled\",", "delivery"),
	m("the board marks a downgraded ticket P0", BRD, "t.severity = 'S1' and k.state in ${LIVE} as p0", "k.state in ${LIVE} as p0", "board"),
	m("the board marks a closed or downgraded ticket's task P0", BRD, "x.p0_task = k.id and x.severity = 'S1' and x.state in ${OPEN}) as p0", "x.p0_task = k.id) as p0", "board"),
	// The re-verifier rv2's plants, kept for good.
	m("rv2 G1 an insert may name any P0 task", MIG, "\tif new.p0_task is not null and (new.p0_task is distinct from old.p0_task\n", "\tif tg_op = 'UPDATE' and new.p0_task is not null and (new.p0_task is distinct from old.p0_task\n", "delivery"),
	m("rv2 G4 the grace counts from the proposal", BRD, "coalesce(o.started_at, o.proposed_at) as start", "o.proposed_at as start", "board"),
	m("rv2 G6 checkout_held reads the event log", MIG, "and state in ('new', 'triaged', 'in_progress', 'in_review')\n\t)", "and state in ('new', 'triaged', 'in_progress', 'in_review')\n\t) or exists (select from public.event e where e.business = p_business and e.type = 'rv2.never')", "board"),
	m("rv2 G19 the P0 check trims the input", MIG, "tt.name = 'developer.fix_s1_ticket' and k.input ->> 'ticket' = new.id\n", "tt.name = 'developer.fix_s1_ticket' and trim(k.input ->> 'ticket') = new.id\n", "delivery"),
	// f3: a reopened S1 names a live P0 task in the database too (rv2's N1).
	m("the database lets a reopened S1 keep its ended P0 task", MIG, "\n\t\tor new.severity = 'S1' and new.state = 'triaged' and old.state in ('verifying', 'closed')) and not exists (", ") and not exists (", "delivery"),
	m("a reopened ticket of any severity needs a live P0 task", MIG, "or new.severity = 'S1' and new.state = 'triaged' and old.state", "or new.state = 'triaged' and old.state", "delivery"),
	m("only a reopening from closed is checked", MIG, "and old.state in ('verifying', 'closed')) and not exists (", "and old.state = 'closed') and not exists (", "delivery"),
	// A15: each release task opens from the record it waits on, once.
	m("a15 a release task opens again", REL, " and not exists (select from task t join task_type y on y.id = t.task_type where y.name = $1", " and true or not exists (select from task t join task_type y on y.id = t.task_type where y.name = $1", "release"),
	m("a15 a commit previewed outside a task opens developer.release", REL, "\n\t\t\tand not exists (select from event e where e.type = 'release.previewed' and e.business = c.business and e.payload ->> 'commit' = c.commit_sha)", "", "release"),
	m("a15 gm.release_approval opens for a hop that names the CEO", REL, "(select 'gm' = any(h.approvers)", "(select 'ceo' = any(h.approvers)", "release"),
	// L24: gm.launch_tests opens for an incubating venture with a posted sale, for the newest evidence of an area not on
	// file, one at a time.
	m("lt1 gm.launch_tests opens before any posted sale", REL, 'where b.state = \'incubating\' and exists (${EVIDENCE.checkout("b.entity", "b.id")})', "where b.state = 'incubating'", "release"),
	m("lt2 gm.launch_tests opens beside an open one", REL, "\n\t\t\tand not exists (select from task t join task_type y on y.id = t.task_type where y.name = 'gm.launch_tests' and t.business = b.id and t.state in ('open', 'claimed', 'waiting'))", "", "release"),
	m("lt3 gm.launch_tests opens for an operating venture", REL, "where b.state = 'incubating' and exists (", "where true and exists (", "release"),
	m("lt4 gm.launch_tests opens for evidence of an area on file", REL, " where not exists (select from launch_test l where l.business = b.id and l.area = '${area}')", "", "release"),
	m("lt5 gm.launch_tests names the oldest evidence", REL, 'x order by x.at desc, x.id collate "C" desc limit 1', 'x order by x.at, x.id collate "C" limit 1', "release"),
	// A14, from the night: control's minute dispatch sends an approved gitlab.create_project to the executor too.
	m("gp1 an approved gitlab.create_project is never dispatched", "packages/control/delivery/release.ts", "q.action ->> 'kind' in ('deploy.release', 'gitlab.create_project', 'library.publish')", "q.action ->> 'kind' in ('deploy.release', 'library.publish')", "authority"),
	// I17 (L67, L82): the clear of a vault exception asks the executor's vault and refuses while any named secret is absent.
	m("i17a the clear skips the vault check", "packages/control/authority/authority.ts", "const { absent } = await cfg.vaultAbsent({ connector: v.connector as ConnectorId, names: v.secrets as string[] });", "const absent: string[] = [];", "authority"),
	m("i17c an unset vault port clears unchecked", "packages/control/authority/authority.ts", 'if (!cfg.vaultAbsent) return { ok: false, reason: "vault_unchecked" };', "if (!cfg.vaultAbsent) cfg.vaultAbsent = async () => ({ absent: [] });", "authority"),
	m("i17b the clear passes when one named secret is absent", "packages/control/authority/authority.ts", 'if (absent.length) return { ok: false, reason: "vault_missing", missing: absent };', 'if (absent.length > 1) return { ok: false, reason: "vault_missing", missing: absent };', "authority"),
	// 16's ship row: control ships only the fix a live release carries.
	m("sf1 a release ships a ticket it names with no merge read", REL, "and exists (select from fix_merge f where f.ticket = t.id and f.business = t.business and f.release_commit = q.action ->> 'commit' and f.fixed and t.pull_request = '!' || f.merge_request)", "", "release"),
	m("sf2 a release ships a ticket reviewed after it deployed", REL, "and d.seq > (select max(e.seq) from event e where e.type = 'ticket.transitioned' and e.business = t.business and e.payload ->> 'ticket' = t.id and e.payload ->> 'to' = 'in_review')", "", "release"),
	m("sf3 a rolled-back release ships what it fixed", REL, "and not exists (select from event b where b.type = 'release.rolled_back' and b.payload ->> 'action_request' = q.id)", "", "release"),
	m("sf4 a release ships a ticket its fixes do not name", REL, "and t.state = 'in_review' and q.action -> 'fixes' ? t.id", "and t.state = 'in_review'", "release"),
	// L30 and L76: control asks the executor for a sandbox token only for an open sandboxed task of its entity that is
	// due its next run, and once per run.
	m("sb1 a sandbox token for a task type outside a sandbox", SBX, "if (!SANDBOXED.has(t.name)) return refuse(", "if (false) return refuse(", "release"),
	// L79: a venture with no GitLab project, recorded once.
	m("L79: no_project is asked again each minute", SBX, "if ((await noProjects(cfg.pool, cfg.entity, t.business)).length) return none();", "", "release"),
	m("L79: no alert is raised on no_project", SBX, "await recordNoProject(cfg.pool, cfg.entity, t.business);", "", "release"),
	m("sb2 a sandbox token for a task that is not due", SBX, "const runs = await dueRuns(cfg.pool, task);", "const runs = Number((await cfg.pool.query(\"select count(*) from agent_run where task = $1\", [task])).rows[0].count);", "release"),
	m("sb4 a sandbox token only for a task with no run, as before L76", SBX, "const runs = await dueRuns(cfg.pool, task);", "const runs = (await cfg.pool.query(\"select from agent_run where task = $1\", [task])).rowCount ? null : await dueRuns(cfg.pool, task);", "release"),
	m("sb5 every ask for a sandbox token reaches the executor", SBX, "if (next?.runs !== runs) {", "if (true) {", "release"),
	m("sb6 a sandbox token is kept per task, not per run", SBX, "if (next?.runs !== runs) {", "if (!next) {", "release"),
	m("sb3 a sandbox token for another entity's task", SBX, 'where t.id = $1 and b.entity = $2", [task, cfg.entity]', 'where t.id = $1 and $2::text is not null", [task, cfg.entity]', "release"),
	m("sb7 a failed sandbox mint is kept, so its run never gets a token", SBX, "made.token.catch(() => minted.get(task) === made && minted.delete(task));", "made.token.catch(() => undefined);", "release"),
	// L144: the metrics the Research lead's objectives name.
	m("L144: an idea sent back and returned counts twice", "packages/core/metrics/registry.ts", "\"distinct (e.payload ->> 'idea', e.payload ->> 'to')\"", "\"*\"", "metrics"),
	m("L144: a step back counts as a step forward", "packages/core/metrics/registry.ts", "`${STAGE(\"to\")} > ${STAGE(\"from\")}`", "`${STAGE(\"to\")} <> ${STAGE(\"from\")}`", "metrics"),
	m("L144: a failed test settles no hypothesis", "packages/core/metrics/registry.ts", "events(\"experiment.graded\", \"true\")", "events(\"experiment.graded\", \"(e.payload ->> 'passed')::boolean\")", "metrics"),
];

// The repository without its git data, with each node_modules folder linked to the original's.
function copy(): string {
	const dir = mkdtempSync(join(tmpdir(), "delivery-mutant-"));
	cpSync(repo, dir, { recursive: true, filter: (src) => ![".git", ".claude", "node_modules"].includes(basename(src)) });
	const linked = ["", ...["packages", "packages/control", "packages/connectors"].flatMap((p) => readdirSync(join(repo, p)).map((d) => join(p, d)))];
	for (const p of linked) if (existsSync(join(repo, p, "node_modules")) && existsSync(join(dir, p))) symlinkSync(join(repo, p, "node_modules"), join(dir, p, "node_modules"));
	return dir;
}

// What failed, or null when every suite passes.
async function suites(dir: string, names: Suite[]): Promise<Failure | null> {
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", "--test-force-exit", ...names.flatMap((n) => SUITES[n])], { cwd: dir, env: process.env, maxBuffer: 1 << 26 });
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
		const failed = await judged(() => suites(dir, x.suites));
		return failed ? caught(x.name, failed) : `FAIL ${x.name}: the tests still pass`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(repo, all);
const names = process.argv.slice(2);
const mutations = names.length ? all.filter((x) => names.some((n) => x.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
const baseline = copy();
const broken = await suites(baseline, ["core", "delivery", "release", "board", "unit"]).finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(unmutatedFails(broken));
	process.exit(1);
}
const lines: string[] = [];
for (const x of mutations) console.log((lines[lines.length] = await mutant(x)));
const survived = lines.filter(failsSuite).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length} mutations caught`);
process.exit(survived ? 1 : 0);
