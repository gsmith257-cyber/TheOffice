// Plant one reviewer-acceptance defect at a time (lead decision L33) in a copy of the repository, and check that this
// package's database tests fail on each. `--check` only checks that each target text appears once. Arguments, if any,
// run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/tasks/mutations.ts [--check] [name ...]
import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails, wholeCopy } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const TESTS = "packages/control/tasks/tasks.db.test.ts";
const EVALUATIONS_TEST = "packages/control/tasks/evaluations.db.test.ts";
const INBOX_TEST = "packages/control/tasks/inbox.db.test.ts";
const TASKS = "packages/control/tasks/tasks.ts";
const INBOX = "packages/control/tasks/inbox.ts";
const DUE = "packages/control/tasks/due.ts";
const EVALUATIONS = "packages/control/tasks/evaluations.ts";
const CANARY = "packages/control/tasks/canary.ts";
const LOAD = "packages/control/briefings/load.ts";
const CLAIMS = "packages/control/briefings/claims.ts";
// `test` is the file that must fail, which is TESTS unless a mutation names another.
type Mutation = { name: string; file: string; from: string; to: string; test?: string };

const MUTATIONS: Mutation[] = [
	{ name: "L134 a briefing shows a request its role already approved", file: LOAD, from: "d.approver = $4 and d.outcome = 'approved'", to: "d.approver = $4 and d.outcome = 'never'" },
	{ name: "L134 a briefing shows a metric that did not change", file: LOAD, from: "where a.targets is not null or l.value <> p.value order by", to: "where a.targets is not null or l.value is not null order by" },
	{ name: "L134 a briefing shows a reading dated ahead", file: LOAD, from: "and r.as_of <= $4\n", to: "and $4::timestamptz is not null\n" },
	{ name: "L134 a day's corrected reading is not the one shown", file: LOAD, from: "order by r.as_of desc, r.recorded_at desc limit 1) p on true", to: "order by r.as_of desc, r.recorded_at limit 1) p on true" },
	{ name: "L134 a GM's briefing shows the company's metrics", file: LOAD, from: "case when $2::text[] is null then array[null::text] else $2 end", to: "array[null::text] || coalesce($2, '{}')" },
	{ name: "L134 a briefing leaves out a target with no reading", file: LOAD, from: "union select metric, business from aims", to: "union select metric, business from aims where false" },
	{ name: "L134 a briefing names no other record that waits on the role", file: LOAD, from: "from.inbox ? (await waitingNow", to: "false ? (await waitingNow" },
	{ name: "L134 a briefing names what waits on other roles", file: LOAD, from: 'w.role === x.role && w.kind !== "request"', to: 'w.kind !== "request"' },
	{ name: "L134 a hire sees every route", file: LOAD, from: "hire ? [hire.route] : null", to: "null" },
	{ name: "L134 a route's room is its whole week", file: LOAD, from: "Math.max(0, from.switchAtBps! - used)", to: "Math.max(0, 10_000 - used)" },
	{ name: "L134 a brain that is down stops the run", file: CLAIMS, from: '	} catch {\n		return { missing: "the brain did not answer" };', to: "	} catch (e) {\n		throw e;" },
	{ name: "L134 a briefing searches another venture's scope", file: CLAIMS, from: "if (a.business) return `ventures/${a.business}`;", to: 'if (a.business) return "ventures/other";' },
	{ name: "L134 a queued task's claims count as read each round", file: TASKS, from: "cfg.briefing, !briefed.has(task));", to: "cfg.briefing, true);" },
	{ name: "L134 the week's sampled claims wait on nobody", file: INBOX, from: "or (c.status = 'verified' and s.run is not null) order by", to: "order by", test: INBOX_TEST },
	{ name: "L134 an old sample is named again", file: INBOX, from: "recorded_at > $2::timestamptz - make_interval(days => $3)", to: "recorded_at > $2::timestamptz - make_interval(days => $3 * 9)", test: INBOX_TEST },
	{ name: "L134 a contested claim's decision tells nobody", file: INBOX, from: "const out: Found[] = cited.map(", to: "const out: Found[] = [].map(", test: INBOX_TEST },
	{ name: "L134 a sound claim's decision is sent back", file: INBOX, from: 'latest.filter((c) => c.status === "contested")', to: "latest.filter(() => true)", test: INBOX_TEST },
	{ name: "L33 an accepted review records nothing on the run it reviews", file: TASKS, from: "if (v.accepted && s.task_type === REVIEW_TYPE) await reviewed(", to: "if (false) await reviewed(" },
	{ name: "L33 the review may go to the claimant", file: TASKS, from: "where business is null and name = 'independent_reviewer' and id <> $1 order by id", to: "where business is null and name = 'independent_reviewer' and $1::text is not null order by id" },
	{ name: "L33 a second judgment opens a second review", file: TASKS, from: "if (had) return { ok: true as const, review: String(had.id) };", to: "" },
	{ name: "L33 the judging pass judges a parked run again", file: TASKS, from: "and not exists (select from task v join task_type vy on vy.id = v.task_type where vy.name = $3 and v.input ->> 'run' = a.id)", to: "and $3::text is not null" },
	{ name: "L33 a rejecting verdict accepts the run", file: TASKS, from: "accepted: x.verdict.accepted, reason: x.verdict.reason, reviewer: x.reviewer", to: "accepted: true, reason: x.verdict.reason, reviewer: x.reviewer" },
	{ name: "L70 an accepted run leaves its task open", file: TASKS, from: "const closed = v.accepted && (await close(c, j.task));", to: "const closed = false;" },
	{ name: "L70 a person's acceptance leaves its task open", file: TASKS, from: "const closed = x.accepted && (await close(c, x.task));", to: "const closed = false;" },
	{ name: "L70 a run's acceptance closes its task with no task.done", file: TASKS, from: 'if (closed) await event(c, "task.done", w, { task: j.task, run: j.run });', to: "" },
	{ name: "L70 a person's acceptance closes its task with no task.done", file: TASKS, from: 'if (closed) await event(c, "task.done", w, { task: x.task });', to: "" },
	{ name: "L70 a person's decision takes no lock on its task", file: TASKS, from: 'await c.query("select from task where id = $1 for no key update", [x.task]);', to: "" },
	{ name: "L70 a second decision on one result is recorded", file: TASKS, from: "if (now.run && now.judged) return", to: "if (false) return" },
	{ name: "L70 a decision on a replaced result is recorded", file: TASKS, from: "if (x.run !== undefined && x.run !== now.run) return", to: "if (false) return" },
	{ name: "L70 a done task is decided again", file: TASKS, from: 'if (now.state === "done") return', to: "if (false) return" },
	{ name: "L70 request answers a task that is not due", file: TASKS, from: "if (!(await isDue(pool, task)))", to: "if (false)" },
	{ name: "L70 a failed run is not redone", file: DUE, from: "where n.outcome = 'failed'", to: "where n.outcome = 'never'" },
	{ name: "L70 a person's rejection is not redone", file: DUE, from: "x.via = 'person' and not x.accepted and x.recorded_at >= n.finished_at))", to: "false))" },
	{ name: "L70 the redo ignores the cap", file: DUE, from: "(${RUNS_SQL} = 0 or (${RUNS_SQL} < $2 and ${REDO}))", to: "(${RUNS_SQL} = 0 or ($2::int > 0 and ${REDO}))" },
	{ name: "L70 the judging pass fails no spent task", file: TASKS, from: "for (const task of spent) out.failed.push(...(await fail(task)));", to: "" },
	{ name: "L70 a spent task fails again on every pass", file: DUE, from: "export const SPENT_SQL = `${IDLE} and ${RUNS_SQL} >= $2 and ${REDO}`;", to: "export const SPENT_SQL = `${RUNS_SQL} >= $2 and ${REDO}`;" },
	{ name: "L70 a spent task fails without its failed state", file: TASKS, from: "await c.query(\"update task set state = 'failed' where id = $1\", [id]);", to: "" },
	{ name: "L80 a failed review rejects nothing", file: TASKS, from: 'await reviewed(c, { reviewer: t.owner_role, input: review, verdict: { run: review.run, accepted: false, reason: "review_failed" } }, task);', to: "" },
	{ name: "L80 a failed review's rejection names another reason", file: TASKS, from: 'accepted: false, reason: "review_failed" }', to: 'accepted: false, reason: "failed" }' },
	{ name: "L80 the rejection that spends the reviewed task leaves it open", file: TASKS, from: "await end(of, u);", to: "" },
	{ name: "L81 review_failed counts on the reviewed type's ladder", file: TASKS, from: "const next = t.adhoc || failedReview ? { rung: before, effects: [] } : step(before, { kind: \"judged\", accepted: v.accepted }, policy);\n\t\tif (!failedReview) await save(", to: "const next = t.adhoc ? { rung: before, effects: [] } : step(before, { kind: \"judged\", accepted: v.accepted }, policy);\n\t\tawait save(" },
	{ name: "L81 review_failed counts in the reviewed type's stats", file: TASKS, from: "if (!failedReview) await save(c, s, next.rung,", to: "await save(c, s, next.rung," },
	{ name: "L81 review_failed files its item against the reviewed type", file: TASKS, from: "rejection({ ...s, task_type: REVIEW_TYPE }, failedReview,", to: "rejection(s, failedReview," },
	{ name: "L72 a spent task ends cancelled", file: TASKS, from: "update task set state = 'failed' where id = $1", to: "update task set state = 'cancelled' where id = $1" },
	{ name: "L72 task.failed commits apart from the failed state", file: TASKS, from: 'await event(c, "task.failed",', to: 'await event(pool, "task.failed",' },
	{ name: "L72 a run that succeeded with no result is not redone", file: DUE, from: "or not exists (select from task_report p where p.run = n.id", to: "or false and not exists (select from task_report p where p.run = n.id" },
	{ name: "L72 a report of any kind is the run's result", file: DUE, from: "p.kind = coalesce((select y.result_kind from task_type y where y.id = t.task_type), p.kind))", to: "true)" },
	{ name: "L70 a person of another entity decides the task", file: TASKS, from: 'if (by.entity && by.entity !== r.entity) return refuse("entity_mismatch"', to: 'if (false) return refuse("entity_mismatch"' },
	{ name: "G-53 a planned task with no key result opens", file: TASKS, from: 'return exempt(x) ? null : refuse("no_key_result",', to: 'return true ? null : refuse("no_key_result",' },
	{ name: "G-53 a P0 task is refused for having no key result", file: TASKS, from: 'return exempt(x) ? null : refuse("no_key_result",', to: 'return x.creator === null ? null : refuse("no_key_result",' },
	{ name: "G-53 a task cites a key result of another business", file: TASKS, from: "o.business is not distinct from $3", to: "$3::text is distinct from ''" },
	{ name: "G-53 a task cites a key result of an objective that is not active", file: TASKS, from: "o.state = 'active' and", to: "o.state is not null and" },
	{ name: "G-53 a task cites a key result of another entity", file: TASKS, from: "o.entity = $2 and", to: "$2::text is not null and" },
	{ name: "G-53 a task cites a key result that does not exist", file: "packages/db/migrations/0061_task_key_result.sql", from: "key_result text references key_result;", to: "key_result text;" },
	{ name: "G-36 a canary run is sampled at its type's rung", file: TASKS, from: "level: canary ? \"L1\" : level", to: "level", test: EVALUATIONS_TEST },
	{ name: "G-36 a type with a live version gets a first launch's shadow", file: EVALUATIONS, from: "...(live.has(t.name) && !untried(t) ? [] : [{", to: "...(false ? [] : [{", test: EVALUATIONS_TEST },
	{ name: "G-36 a first launch gets no shadow", file: EVALUATIONS, from: "...(live.has(t.name) && !untried(t) ? [] : [{", to: "...(!untried(t) ? [] : [{", test: EVALUATIONS_TEST },
	{ name: "G-36 a type with no passing replay is not named", file: EVALUATIONS, from: "missing.push(why);", to: "", test: EVALUATIONS_TEST },
	{ name: "G-36 a restart records a replay again", file: EVALUATIONS, from: " where not exists (select from evaluation where key_sha256 = $3 and stage = $4)", to: "", test: EVALUATIONS_TEST },
	{ name: "G-36 a stage is recorded with no event", file: EVALUATIONS, from: "if (!wrote.rowCount) continue;", to: "if (true) { out.push(r); continue; }", test: EVALUATIONS_TEST },
	{ name: "G-36 a canary passes however many runs were rejected", file: EVALUATIONS, from: "if ((runs - k.rejected) * 10_000 < min_accepted_bps * runs)", to: "if (false)", test: EVALUATIONS_TEST },
	{ name: "G-36 a canary passes before it has its runs", file: EVALUATIONS, from: "return cases >= runs ?", to: "return cases >= 1 ?", test: EVALUATIONS_TEST },
	{ name: "G-36 a failed canary waits for every run", file: EVALUATIONS, from: "if ((runs - k.rejected) * 10_000", to: "if (cases >= runs && (runs - k.rejected) * 10_000", test: EVALUATIONS_TEST },
	{ name: "G-36 a session that failed before its result counts against its canary", file: CANARY, from: "when a.outcome = 'failed' or exists (", to: "when exists (", test: EVALUATIONS_TEST },
	{ name: "G-36 a run that succeeded with no result never counts", file: CANARY, from: "p.kind = 'task.blocked') then 'void' else 'rejected' end end)`", to: "p.kind = 'task.blocked') then 'void' else 'pending' end end)`", test: EVALUATIONS_TEST },
	{ name: "G-36 a person's verdict counts for no run", file: CANARY, from: "where x.run = a.id), ${BY_PERSON})", to: "where x.run = a.id), null)", test: EVALUATIONS_TEST },
	{ name: "G-36 a person's verdict counts for every run of its task", file: CANARY, from: "and b.finished_at <= x.recorded_at)", to: "and b.finished_at <= x.recorded_at and false)", test: EVALUATIONS_TEST },
	// L131 (14's inbox): what waits on each role, the task that names it, and what its report is held to.
	{ name: "L146 a connector waits on nobody", file: INBOX, from: "questions, provisioning, connectors, incidents];", to: "questions, provisioning, incidents];", test: INBOX_TEST },
	{ name: "L146 a closing venture's own connector waits on the lead", file: INBOX, from: 'return k.steps || k.state === "proposed" ? []', to: 'return k.state === "proposed" ? []', test: INBOX_TEST },
	{ name: "L146 an adapted connector waits on nobody", file: INBOX, from: 'if (!k.steps) return [{', to: 'if (false as boolean) return [{', test: INBOX_TEST },
	{ name: "L146 an incubating venture's connector waits on the lead's tests", file: INBOX, from: ' && k.business_state !== "incubating" ? lead(', to: " ? lead(", test: INBOX_TEST },
	{ name: "L146 a connector is tested before its step is done", file: INBOX, from: ' && k.steps.includes("done") &&', to: " &&", test: INBOX_TEST },
	{ name: "L146 a role takes a connector's step down", file: INBOX, from: "(d ? 'connector' or d ->", to: "(d ->", test: INBOX_TEST },
	{ name: "L146 a commercially closed venture's teardown waits on nobody", file: INBOX, from: '"running" ? CLOSING.includes(s.business_state) :', to: '"running" ? s.business_state === "winding_down" :', test: INBOX_TEST },
	{ name: "L131 a question waits on nobody", file: INBOX, from: "questions, provisioning, connectors, incidents];", to: "provisioning, connectors, incidents];", test: INBOX_TEST },
	{ name: "L131 an action request waits on nobody", file: INBOX, from: "[requests, returned,", to: "[returned,", test: INBOX_TEST },
	{ name: "L131 a challenged class of request skips its challenge", file: INBOX, from: "if (!q.challenged && requiresChallenge(", to: "if (false && requiresChallenge(", test: INBOX_TEST },
	{ name: "L131 a request the approver already approved waits on it again", file: INBOX, from: "&& !q.approved.includes(t) &&", to: "&&", test: INBOX_TEST },
	{ name: "L131 a staffing decision waits on the CEO before the Controller's input", file: INBOX, from: "!(t === \"ceo\" && input.length) &&", to: "", test: INBOX_TEST },
	{ name: "L131 a returned request sent again still waits", file: INBOX, from: "and q.state = 'returned' and not exists (select from action_request n where n.resubmits = q.id)", to: "and q.state = 'returned'", test: INBOX_TEST },
	{ name: "L131 a returned request is named after a week", file: INBOX, from: "d.outcome = 'returned' and d.decided_at > $2::timestamptz - interval '7 days')", to: "d.outcome = 'returned' and $2::timestamptz is not null)", test: INBOX_TEST },
	{ name: "L131 a company objective waits on an agent", file: INBOX, from: "and state = 'draft' and level <> 'company' order by id", to: "and state = 'draft' order by id", test: INBOX_TEST },
	{ name: "L131 a turned-down objective reaches nobody", file: INBOX, from: "...down.map((o): Found => ({ kind: \"objective.returned\"", to: "...down.slice(0, 0).map((o): Found => ({ kind: \"objective.returned\"", test: INBOX_TEST },
	{ name: "L131 a board seat votes on its own plan", file: INBOX, from: ".filter((s) => s !== p.requester_title);", to: ";", test: INBOX_TEST },
	{ name: "L131 a seat that voted is asked again", file: INBOX, from: ".filter((s) => !p.voted.includes(s)).map((title)", to: ".map((title)", test: INBOX_TEST },
	{ name: "L131 a reserved plan of a venture waits on the CEO", file: INBOX, from: "title: p.business ? \"gm\" : \"ceo\", business: p.business }", to: "title: \"ceo\", business: null }", test: INBOX_TEST },
	{ name: "L131 a plan that cites no open incident waits on the CEO", file: INBOX, from: "return p.incident && p.requester_title", to: "return p.requester_title", test: INBOX_TEST },
	{ name: "L131 a library author reviews its own version", file: INBOX, from: "v.author_title === own ? \"independent_reviewer\" : own", to: "own", test: INBOX_TEST },
	{ name: "L131 an older draft of an item waits beside its newest", file: INBOX, from: ".some((o) => o.item === v.item && compareVersions(o.version, v.version) > 0)", to: ".some((o) => o.item === v.item && compareVersions(o.version, v.version) > 9)", test: INBOX_TEST },
	{ name: "L131 a policy item skips Compliance", file: INBOX, from: "v.states_policy && !v.policy_reviewer ?", to: "false ?", test: INBOX_TEST },
	{ name: "L131 a launch case waits on Compliance", file: INBOX, from: "o.payload ->> 'reason' is distinct from $2 order by c.id", to: "$2::text is not null order by c.id", test: INBOX_TEST },
	{ name: "L131 a case opens in no venture's task", file: INBOX, from: "title: \"compliance\", business: null, about: c.business }))", to: "title: \"compliance\", business: null }))", test: INBOX_TEST },
	{ name: "L131 an idea with work under way waits on the Research lead", file: INBOX, from: "return i.working ? [] : [lead(i, i.stage)];", to: "return [lead(i, i.stage)];", test: INBOX_TEST },
	{ name: "L131 a pitch reaches the CEO before its challenge", file: INBOX, from: "if (first.length) return first;", to: "", test: INBOX_TEST },
	{ name: "L131 a sourced idea past the screen's limit waits", file: INBOX, from: "return room-- > 0 ?", to: "return room-- > -99 ?", test: INBOX_TEST },
	{ name: "L131 a funded pitch waits while the pilots are full", file: INBOX, from: "return pilots < x.cfg.wip.live_pilots ?", to: "return pilots < 99 ?", test: INBOX_TEST },
	{ name: "L131 a proposed move waits after the venture moved", file: INBOX, from: "and e.seq > coalesce((select max(t.seq)", to: "and e.seq > 0 * coalesce((select max(t.seq)", test: INBOX_TEST },
	{ name: "L131 a claim's author verifies it", file: INBOX, from: "held !== c.author && ", to: "", test: INBOX_TEST },
	{ name: "L131 a specialist's question loses its lane", file: INBOX, from: "...(q.specialty ? { lane: q.specialty as Lane } : {}),", to: "", test: INBOX_TEST },
	{ name: "L131 a provisioning step waits before its needs are done", file: INBOX, from: "s.needs.every((n: string) => done.has(`${s.plan}/${n}`))", to: "true", test: INBOX_TEST },
	{ name: "L131 a closing venture's plan waits on nobody", file: INBOX, from: "...closing.map(", to: "...closing.slice(0, 0).map(", test: INBOX_TEST },
	{ name: "L131 a removal that ended unapplied asks for nothing", file: INBOX, from: "s.teardown === \"started\" && s.unremoved)", to: "false)", test: INBOX_TEST },
	{ name: "L131 a worker's item stays with the worker", file: INBOX, from: "if (role && who?.title === \"worker\" && !f.lane) {", to: "if (false) {", test: INBOX_TEST },
	{ name: "L131 a record no role can take is lost", file: INBOX, from: "if (ceo && who?.title !== \"owner\") put(", to: "if (false) put(", test: INBOX_TEST },
	{ name: "L164: a venture advertises before it opens", file: INBOX, from: "case when b.state = 'operating' and not exists", to: "case when not exists", test: INBOX_TEST },
	{ name: "L164: a GM is asked again while its purchase is under way", file: INBOX, from: "and q.state not in ${DEAD}) then 'run'", to: "and q.state = 'succeeded') then 'run'", test: INBOX_TEST },
	{ name: "L164: a purchase turned down leaves the test unasked", file: INBOX, from: "and q.state not in ${DEAD}) then 'run'", to: ") then 'run'", test: INBOX_TEST },
	{ name: "L164: the reviewer is asked before the window ended", file: INBOX, from: "when s.ends <= $2 and s.ends <=", to: "when s.ends <=", test: INBOX_TEST },
	{ name: "L164: the reviewer is asked before the sales are read", file: INBOX, from: "when s.ends <= $2 and s.ends <= ${SALES_READ(\"$1\")} then 'grade'", to: "when s.ends <= $2 then 'grade'", test: INBOX_TEST },
	{ name: "L164: a passed test asks its GM to close", file: INBOX, from: "then case when not e.passed and b.state", to: "then case when b.state", test: INBOX_TEST },
	{ name: "L164: a GM who asked to close is asked again", file: INBOX, from: "and q.state <> 'returned' and r.at >= e.graded_at)", to: "and q.state = 'none' and r.at >= e.graded_at)", test: INBOX_TEST },
	{ name: "L164: a request to close from before the grade is the answer", file: INBOX, from: "and q.state <> 'returned' and r.at >= e.graded_at)", to: "and q.state <> 'returned')", test: INBOX_TEST },
	{ name: "L164: a replaced test waits on its venture", file: INBOX, from: "where i.entity = $1 and e.id = ${TEST_OF(\"b.id\")} order by e.id", to: "where i.entity = $1 order by e.id", test: INBOX_TEST },
	{ name: "L164: an idea waits on the lead while the owner decides its test", file: INBOX, from: "or i.stage = 'test' and not exists (", to: "or false and not exists (", test: INBOX_TEST },
	{ name: "L131 an item is named the minute it waits", file: INBOX, from: "if (!free.some((r) => Date.parse(at) - r.seen_at.getTime() >= cfg.inbox.batch_minutes * 60_000)) continue;", to: "", test: INBOX_TEST },
	{ name: "L131 a role gets a second task while its first is open", file: INBOX, from: "if (busy.rowCount) continue;", to: "", test: INBOX_TEST },
	// L157: trials, a changed type's shadow stage.
	{ name: "L157 a question ends a canary run as rejected", file: CANARY, from: " or exists (select from task_report p where p.run = a.id and p.kind = 'task.blocked')", to: "", test: EVALUATIONS_TEST },
	{ name: "L157 a trial counts by its first result", file: CANARY, from: "order by x.n desc limit 1)", to: "order by x.n limit 1)", test: EVALUATIONS_TEST },
	{ name: "L157 a trial whose session failed is a rejected one", file: CANARY, from: "when a.outcome = 'failed' then 'void'\n", to: "when a.outcome = 'failed' then 'rejected'\n", test: EVALUATIONS_TEST },
	{ name: "L157 a trial with no result says nothing", file: CANARY, from: "then 'accepted' else 'rejected' end)`", to: "then 'accepted' when exists (select from trial_result x where x.run = a.id) then 'rejected' else 'void' end)`", test: EVALUATIONS_TEST },
	{ name: "L157 a trial is a run of its key's canary", file: EVALUATIONS, from: "(await standing(pool, \"canary\", false, CANARY_SQL))", to: "(await standing(pool, \"canary\", true, CANARY_SQL))", test: EVALUATIONS_TEST },
	{ name: "L157 a shadow passes one trial early", file: EVALUATIONS, from: "if (k.accepted >= runs)", to: "if (k.accepted >= runs - 1)", test: EVALUATIONS_TEST },
	{ name: "L157 a shadow fails on its first rejected trial", file: EVALUATIONS, from: "k.rejected > max_runs - runs", to: "k.rejected > 0", test: EVALUATIONS_TEST },
	{ name: "L157 a shadow that cannot pass goes on", file: EVALUATIONS, from: "k.rejected > max_runs - runs", to: "k.rejected > max_runs", test: EVALUATIONS_TEST },
	{ name: "L157 a developer's changed type runs trials, which push", file: EVALUATIONS, from: "(t.sandbox && t.skill !== \"qa\") || ", to: "", test: EVALUATIONS_TEST },
	{ name: "L157 a QA session's changed type runs no trial", file: EVALUATIONS, from: "(t.sandbox && t.skill !== \"qa\")", to: "t.sandbox", test: EVALUATIONS_TEST },
	{ name: "L157 a simulation report's trial waits for runs nobody starts", file: EVALUATIONS, from: " || t.name === \"research.simulation_report\"", to: "", test: EVALUATIONS_TEST },
	{ name: "L157 a trial uses one of its task's runs", file: DUE, from: " and not ${BLOCKED} and not ${TRIED})`", to: " and not ${BLOCKED})`" },
	{ name: "L157 a failed trial is no failed run of its task", file: DUE, from: "(r.trial and r.outcome is distinct from 'failed')", to: "r.trial" },
	{ name: "L157 a trial is its task's newest attempt", file: DUE, from: "where r.task = t.id and not ${TRIED} order by", to: "where r.task = t.id order by" },
	{ name: "L157 a trial that ended keeps an untaken inbox task open", file: INBOX, from: "r.task = t.id and not (r.trial and r.finished_at is not null))`", to: "r.task = t.id)`", test: INBOX_TEST },
	{ name: "L139 an inbox task nobody ran stays open beside the next", file: INBOX, from: "and t.state = 'open' and t.deadline <= $5 and not exists", to: "and t.state = 'open' and t.deadline <= $5 and exists", test: INBOX_TEST },
	{ name: "L139 the next inbox task cancels one a run took", file: INBOX, from: " and not exists (select from agent_run r where r.task = t.id and not (r.trial and r.finished_at is not null))`,\n\t\t\t\t\t\t\t[task_type", to: "`,\n\t\t\t\t\t\t\t[task_type", test: INBOX_TEST },
	{ name: "L131 an item a task left is never named again", file: INBOX, from: "!r.named_at || Date.parse(at) - r.named_at.getTime() >= cfg.inbox.repeat_hours * HOUR", to: "!r.named_at", test: INBOX_TEST },
	{ name: "L131 a task names every item, however many", file: INBOX, from: "free.slice(0, cfg.inbox.max_items)", to: "free", test: INBOX_TEST },
	{ name: "L131 a notice is named again after its task is done", file: INBOX, from: "(isOnce(r.kind) && r.task_state === \"done\")", to: "false", test: INBOX_TEST },
	{ name: "L131 a settled notice opens a new row", file: INBOX, from: "&& !told.has(key(w)));", to: "&& told.size >= 0);", test: INBOX_TEST },
	{ name: "L131 an item that waits no longer stays open", file: INBOX, from: "const over = (r: Row) => !now.has(key(r)) ||", to: "const over = (r: Row) =>", test: INBOX_TEST },
	{ name: "L131 a task's deadline passes its items' own", file: INBOX, from: "Math.min(latest, ...named.flatMap((r) => (r.due_at ? [r.due_at.getTime()] : [])))", to: "latest", test: INBOX_TEST },
	{ name: "L131 a refused task is not returned", file: INBOX, from: "} else out.refused.push(`${task_type} for ${role}: ${r.reason}: ${r.message}`);", to: "}", test: INBOX_TEST },
	{ name: "L131 a report's word is taken for a record that still waits", file: INBOX, from: "return still.length ?", to: "return false ?", test: INBOX_TEST },
	{ name: "L131 a done notice is held to a record that never settles", file: INBOX, from: "&& !isOnce(n.kind));", to: ");", test: INBOX_TEST },
	{ name: "L131 the view shows a role what waits on another", file: INBOX, from: ".filter((w) => w.role === x.role && !told", to: ".filter((w) => !told", test: INBOX_TEST },
	{ name: "L131 the view leaves out what settled", file: INBOX, from: "settled: named.filter((n) => !mine.some(", to: "settled: named.filter((n) => mine.some(", test: INBOX_TEST },
	{ name: "L138 an unsettled incident waits for its review", file: INBOX, from: "t.id = s.incident and t.state in ('closed', 'wont_fix', 'duplicate')", to: "t.id = s.incident", test: INBOX_TEST },
	{ name: "L138 a role that did the held work reviews its incident", file: INBOX, from: "where t.task_type = s.task_type and a.role = r.id)", to: "where t.task_type = s.task_type and a.role = r.id and false)", test: INBOX_TEST },
	{ name: "L138 a role that claimed a judged run reviews its incident", file: INBOX, from: "where a.task_type = s.task_type and a.claimant = r.id)", to: "where a.task_type = s.task_type and a.claimant = r.id and false)", test: INBOX_TEST },
	// L144: who is asked for an objective, and when.
	{ name: "L144 a scope is asked for an objective while its draft waits", file: INBOX, from: "(o.state = 'draft' or o.state = 'active' and o.deadline >= s.past)", to: "(o.state = 'active' and o.deadline >= s.past)", test: INBOX_TEST },
	{ name: "L144 a department is asked before the company has an objective", file: INBOX, from: "as d(department, title) where c.until is not null", to: "as d(department, title)", test: INBOX_TEST },
	{ name: "L144 a venture that closes is asked for an objective", file: INBOX, from: "and not b.research and b.state in ('incubating', 'operating', 'watch', 'turnaround'))", to: "and not b.research)", test: INBOX_TEST },
	{ name: "L144 a missed objective stands for one in force", file: INBOX, from: "or o.state = 'active' and o.deadline >= s.past)", to: "or o.deadline >= s.past)", test: INBOX_TEST },
	{ name: "L144 one department's objective covers another", file: INBOX, from: "and o.department is not distinct from s.department", to: "", test: INBOX_TEST },
	{ name: "L144 nobody is asked before the last objective ends", file: INBOX, from: "{ company: 14, child: 7 }", to: "{ company: 0, child: 0 }", test: INBOX_TEST },
	{ name: "L144 a successor is asked for past the company's deadline", file: INBOX, from: "'department', d.department, null, d.title, least($2::timestamptz + make_interval(days => $5), c.until)", to: "'department', d.department, null, d.title, $2::timestamptz + make_interval(days => $5)", test: INBOX_TEST },
	{ name: "L144 a scope with no lead is asked for an objective", file: INBOX, from: ".filter((m) => m.role);", to: ";", test: INBOX_TEST },
	{ name: "L144 an objective in force for a month is told again", file: INBOX, from: "and state = 'active' and started_at > $2::timestamptz - interval '7 days' order by id", to: "and state = 'active' and $2::timestamptz is not null order by id", test: INBOX_TEST },
	{ name: "L147 a role takes the repository's step down", file: INBOX, from: " or d -> 'creates' ->> 'kind' = 'repository')", to: ")", test: INBOX_TEST },
	{ name: "L147 a financially closed venture's new steps wait on a role", file: INBOX, from: '"running" && !CLOSING.includes(s.business_state) && s.state === "pending"', to: '"running" && !["winding_down", "commercially_closed"].includes(s.business_state) && s.state === "pending"', test: INBOX_TEST },
	{ name: "L156 nobody is told that a hosting step failed", file: INBOX, from: '!CLOSING.includes(s.business_state) && s.state === "failed"', to: "false", test: INBOX_TEST },
	{ name: "L156 a closing venture's failed step is planned again", file: INBOX, from: '!CLOSING.includes(s.business_state) && s.state === "failed"', to: 's.state === "failed"', test: INBOX_TEST },
	{ name: "L156 a company plan's failed step goes to a GM", file: INBOX, from: 'title: s.business ? "gm" : "platform_lead", business: s.business', to: 'title: "gm", business: s.business', test: INBOX_TEST },
	{ name: "L158 a venture's repository step waits on whoever the plan names", file: INBOX, from: "if (!s.makes_project) return", to: "if (true) return", test: INBOX_TEST },
	{ name: "L158 the project is asked for while a request for it is under way", file: INBOX, from: 's.project === "out" ? [] : [{ kind: "provisioning.project"', to: 'false ? [] : [{ kind: "provisioning.project"', test: INBOX_TEST },
	{ name: "L158 a project whose request failed is never asked for again", file: INBOX, from: "in ('rejected', 'returned', 'expired', 'failed') then 'ended'", to: "in ('rejected', 'returned', 'expired') then 'ended'", test: INBOX_TEST },
	{ name: "L158 a request that failed hides the one under way", file: INBOX, from: "(select max(case when q.state in ('rejected'", to: "(select min(case when q.state in ('rejected'", test: INBOX_TEST },
	{ name: "L158 another venture's project answers", file: INBOX, from: " and q.action ->> 'business' = p.business) as project", to: ") as project", test: INBOX_TEST },
	{ name: "L156 a failed step is told every day", file: INBOX, from: '"provisioning.failed": { once: true, ', to: '"provisioning.failed": { ', test: INBOX_TEST },
	{ name: "L149 a tranche is asked for before a memo ranks it", file: INBOX, from: "if (q.kind === \"venture.release_tranche\" && !q.ranked) return [];", to: "", test: INBOX_TEST },
	{ name: "L149 a memo from before the request ranks it", file: INBOX, from: " and m.seq > a.seq and", to: " and", test: INBOX_TEST },
	{ name: "L149 the CEO is not told how a tranche is decided", file: INBOX, from: "kind: q.kind === \"venture.release_tranche\" ? \"request.tranche\" : \"request\"", to: "kind: \"request\"", test: INBOX_TEST },
];

const copy = (): string => wholeCopy(repo, "tasks-mutant-");

async function suite(dir: string, test: string): Promise<Failure | null> {
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", "--test-force-exit", test], { cwd: dir, env: process.env, maxBuffer: 1 << 26 });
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
	for (const test of new Set(chosen.map((m) => m.test ?? TESTS))) {
		const broken = await suite(dir, test);
		if (!broken) continue;
		console.log(unmutatedFails(broken));
		process.exit(1);
	}
	const lines: string[] = [];
	for (const m of chosen) {
		const original = readFileSync(join(dir, m.file), "utf8");
		try {
			writeFileSync(join(dir, m.file), planted(m));
			const failed = await judged(() => suite(dir, m.test ?? TESTS));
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
