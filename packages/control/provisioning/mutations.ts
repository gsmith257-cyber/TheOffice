// Plant one PR-12g defect at a time (G-74 to G-76) in a copy of the packages, specs and task types the tests read, and
// check that this package's tests fail: the pure ones in packages/core/provisioning and the database ones here.
// Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/provisioning/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails, wholeCopy } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
// The file is a path from the repository root.
type Mutation = { name: string; file: string; from: string; to: string };
const CONTROL = "packages/control/provisioning/provisioning.ts";
const CONNECT = "packages/control/provisioning/connectors.ts";
const SERVER = "packages/control/tools/server.ts";
const PLAN = "packages/core/provisioning/plan.ts";
const SUBS = "packages/core/provisioning/subscription.ts";
const LIFECYCLE = "packages/core/connector/lifecycle.ts";
const AUTH = "packages/control/authority/authority.ts";
const INFRA = "packages/control/infra/infra.ts";
const CHANGE = "packages/core/infra/plan.ts";

const all: Mutation[] = [
	// L131: control carries on the teardown a closing venture's GM started, and reserves what the board approved.
	{ name: "L131: a venture's teardown starts itself", file: CONTROL, from: " and p.teardown_task is not null and exists", to: " and exists" },
	{ name: "L131: the GM's start is not carried on", file: CONTROL, from: "await pool.query(\"update provisioning_plan set teardown_task = $2 where id = $1 and state = 'tearing_down'\", [r.plan, r.task]);", to: "" },
	{ name: "L131: control's minute submits a new removal after the board turned one down", file: CONTROL, from: "task: p.teardown_task, resubmit: false", to: "task: p.teardown_task, resubmit: true" },
	{ name: "L131: a removal turned down is never submitted again", file: CONTROL, from: "(r.resubmit && ENDED.includes(removal))", to: "false" },
	{ name: "L131: a venture's hosting comes down with its dispute window open", file: CONTROL, from: "(w.ends ?? new Date(r.at)).toISOString()", to: "new Date(r.at).toISOString()" },
	{ name: "L131: a removal plan costs what its resource did", file: CHANGE, from: "unit_cents: 0", to: "unit_cents: applied.cost.terms.unit_cents" },
	{ name: "L131: a purchase step waits for ever on its bought request", file: CONTROL, from: "s.kind in ('change_plan', 'purchase') and s.state = 'started'", to: "s.kind = 'change_plan' and s.state = 'started'" },
	{ name: "L131: an approved change plan is never reserved", file: INFRA, from: "for (const { id } of due.rows) {\n\t\t\tconst x = await reserve(", to: "for (const { id } of due.rows.slice(0, 0)) {\n\t\t\tconst x = await reserve(" },
	{ name: "L131: control reserves a plan its spend approver has not decided", file: INFRA, from: "and q.state in ('approved', 'ready') order by p.id", to: "order by p.id" },
	// Unit: each broken plan is refused with the model's code.
	{ name: "a broken plan is accepted", file: CONTROL, from: "if (problems.length) return refuse(problems[0]!.code, { problems });", to: "" },
	{ name: "a refusal names a code of its own", file: CONTROL, from: "return refuse(problems[0]!.code, { problems });", to: 'return refuse("invalid_plan", { problems });' },
	{ name: "a tool may renew with nobody deciding", file: PLAN, from: 'problems.push({ step: s.id, code: "renew_not_allowed" });', to: 'problems.push({ step: s.id, code: "invalid_amount" });' },
	// Result: change plans at the board, two owner exceptions in one batch, subscriptions in the register.
	{ name: "a change step starts at another price than its plan's", file: CONTROL, from: 'if (!sameCost(def, r.body.cost.terms) || r.body.business !== p.business) return refuse("step_mismatch");', to: "" },
	{ name: "owner exceptions open one at a time", file: CONTROL, from: "for (const id of next.exceptions) await openException(", to: "for (const id of next.exceptions.slice(0, 1)) await openException(" },
	{ name: "an owner exception opens before the others are ready", file: PLAN, from: "const batch = owner.every((s) => ready.includes(s)) ? owner.map((s) => s.id) : [];", to: "const batch = owner.filter((s) => ready.includes(s)).map((s) => s.id);" },
	{ name: "a reserved change plan registers no subscription", file: CONTROL, from: "if (sub && !s.subscription) await register(c, p, s, sub, r.at);\n\t\t\t\t\tif (plan === \"applied\")", to: "if (plan === \"applied\")" },
	{ name: "the register records no item kind's renewal rule", file: CONTROL, from: "itemKind(step), step.on_no_decision ?? \"cancel\", p.id,", to: "itemKind(step), \"cancel\", p.id," },
	// Unit: a card charge that matches no active subscription opens a suspense item.
	{ name: "a charge for an active subscription opens suspense", file: "packages/control/ledger/ledger.ts", from: "s.state in ('active', 'renewal_due')\n", to: "s.state in ('active', 'renewal_due') and false\n" },
	{ name: "a charge past a cancelled subscription's end settles", file: "packages/control/ledger/ledger.ts", from: "< s.ends_on))))`", to: "< s.ends_on + 10000))))`" },
	{ name: "a charge for a cancelled subscription's last month opens suspense", file: "packages/control/ledger/ledger.ts", from: "or (s.state = 'cancelled' and (c.recorded_at", to: "or (false and (c.recorded_at" },
	{ name: "a charge reserves a month past a cancelled subscription's end", file: "packages/control/treasury/treasury.ts", from: "case when s.ends_on is null then greatest(", to: "case when true then greatest(" },
	// A renewal keeps the whole new term reserved.
	{ name: "a renewal reserves nothing", file: CONTROL, from: 'await reserveTerm(c, s, "renewal", s.renews_on, by, at);', to: "" },
	{ name: "treasury keeps only the first term reserved", file: "packages/control/treasury/treasury.ts", from: "from age(coalesce(s.ends_on, s.renews_on),", to: "from age(null::date," },
	{ name: "a late cancellation reserves nothing", file: CONTROL, from: 'if (late) await reserveTerm(c, s, "cancellation", s.renews_on, by, at);', to: "" },
	// Unit: a cancellation after the notice deadline ends at the next term's end.
	{ name: "a late cancellation ends at the renewal date", file: CONTROL, from: "const ends = late ? addMonths(s.renews_on, termMonths(s.min_term_months)) : s.renews_on;", to: "const ends = s.renews_on;" },
	{ name: "a cancellation on the deadline day is late", file: CONTROL, from: "const late = given > noticeDeadline(", to: "const late = given >= noticeDeadline(" },
	// Unit: an undecided review follows on_no_decision at the notice deadline.
	{ name: "on_no_decision is ignored", file: SUBS, from: 'trigger: s.on_no_decision === "renew" ? "deadline_renew" : "deadline_cancel" });', to: 'trigger: "deadline_cancel" });' },
	{ name: "the undecided review follows on_no_decision on its deadline day", file: SUBS, from: 'if (s.state === "renewal_due" && today > deadline)', to: 'if (s.state === "renewal_due" && today >= deadline)' },
	{ name: "a vendor with no notice has its deadline on the renewal day", file: SUBS, from: "addDays(renewsOn, -Math.max(noticeDays, 1))", to: "addDays(renewsOn, -noticeDays)" },
	{ name: "a review task is due as its deadline day begins", file: CONTROL, from: 'deadline: new Date(zoned(addDays(on, 1), "00:00", tz)).toISOString()', to: 'deadline: new Date(zoned(on, "00:00", tz)).toISOString()' },
	{ name: "the review opens a day late", file: SUBS, from: "daysBetween(today, deadline) <= limits.renewal_review_days)", to: "daysBetween(today, deadline) < limits.renewal_review_days)" },
	{ name: "a decision leaves its review task open", file: CONTROL, from: 'await closeTasks(c, s, decision === "cancel" ? [s.review_task, s.cancel_task] : [s.review_task]);', to: "" },
	{ name: "a cancellation leaves its review task open", file: CONTROL, from: 'decision === "cancel" ? [s.review_task, s.cancel_task] : [s.review_task]', to: 'decision === "cancel" ? [s.cancel_task] : [s.review_task]' },
	{ name: "a cancellation leaves its idle cancel task open", file: CONTROL, from: "await cancelled(c, s, by, at, day(at));\n\t\tawait closeTasks(c, s, [s.review_task, s.cancel_task]);", to: "await cancelled(c, s, by, at, day(at));\n\t\tawait closeTasks(c, s, [s.review_task]);" },
	// `open` is a plain arrow, so the plant makes it async for its await: without that, the copy fails to load.
	{
		name: "the review task goes to the role above",
		file: CONTROL,
		from: 'const open = (reason: "renewal" | "idle", on: string) =>\n\t\t\t\t\tcfg.tasks.open({ type: REVIEW_TASK_TYPE, entity, business: s.business, owner: s.owner_role, creator: null,',
		to: 'const open = async (reason: "renewal" | "idle", on: string) =>\n\t\t\t\t\tcfg.tasks.open({ type: REVIEW_TASK_TYPE, entity, business: s.business, owner: (await c.query("select id from role where name = \'director\'")).rows[0].id, creator: null,',
	},
	// Unit: a subscription idle for idle_days_before_cancel opens a cancel task.
	{ name: "the idle check is off by a day", file: SUBS, from: "daysBetween(s.idle_since, today) >= limits.idle_days_before_cancel)", to: "daysBetween(s.idle_since, today) > limits.idle_days_before_cancel)" },
	{ name: "a closed cancel task reopens the next day", file: CONTROL, from: "set cancel_closed_on = $2 from task t", to: "set cancel_closed_on = null from task t" },
	{ name: "the deadline's decision leaves the review and idle cancel tasks open", file: CONTROL, from: 'await closeTasks(c, s, decision === "cancel" ?', to: 'if (by !== null) await closeTasks(c, s, decision === "cancel" ?' },
	{ name: "an open cancel task gets a second one", file: SUBS, from: "&& !s.cancel_task_open && daysBetween", to: "&& daysBetween" },
	// Teardown: reverse order, the dispute window.
	{ name: "a step comes down before what needs it", file: CONTROL, from: 'if (dependents.some((x) => p.steps.get(x.id)!.teardown !== "done")) continue;', to: "" },
	{ name: "teardown ignores the dispute window", file: CONTROL, from: "(((def.after_dispute_window || serves) && waiting) || ", to: "(" },
	{ name: "teardown starts while the venture runs", file: CONTROL, from: 'if (!business || !CLOSING.includes(', to: 'if (!business || ![...CLOSING, "incubating"].includes(' },
	// The verifier's plants on the review's gaps. V5 aimed at code that is gone. V9, the release order, is equivalent:
	// treasury reserves no month past a cancelled or ended subscription's end, so no order of releases shows.
	{ name: "V1 a decision closes only an open task, not a claimed or waiting one", file: CONTROL, from: "state in ('open', 'claimed', 'waiting') returning id", to: "state = 'open' returning id" },
	{ name: "V2 a decision cancels a task already done or failed", file: CONTROL, from: "state in ('open', 'claimed', 'waiting') returning id", to: "state <> 'cancelled' returning id" },
	{ name: "V3 a closed task records no task.cancelled event", file: CONTROL, from: 'for (const t of closed.rows) await append(c, "task.cancelled", s.business, { task: t.id, task_type: REVIEW_TASK_TYPE, subscription: s.id });', to: "" },
	{ name: "V4 any role cancels a subscription", file: CONTROL, from: 'if (!(await mayDecide(c, s, r.by))) return refuse("not_accountable");\n\t\t\tif (s.state === "renewal_due") await decided(', to: 'if (s.state === "renewal_due") await decided(' },
	// Unit: a renewal the deadline gave opens one follow-up for the role above, and a note never answers the review.
	{ name: "the review check accepts a renewal note", file: "packages/core/tasks/accept.ts", from: 'return i.reason === "renewal" ? "a renewal review is answered by its role\'s decision, not by a note" : null;', to: "return null;" },
	{ name: "a reviewer model accepts the review's notes", file: "task-types/procurement/subscription_review.json", from: '"kind": "check",\n\t\t"check": "subscription.review"', to: '"kind": "reviewer",\n\t\t"tier": "fast"' },
	{ name: "a decision after the deadline renewed it is refused", file: CONTROL, from: 'if (s.state !== "renewal_due" && !defaulted) return refuse("wrong_state");', to: 'if (s.state !== "renewal_due") return refuse("wrong_state");' },
	{ name: "the follow-up's holder cannot act on the subscription", file: CONTROL, from: "(by === holder || by === above(", to: "(false || by === above(" },
	{ name: "the role above the follow-up's holder cannot act on the subscription", file: CONTROL, from: "by === holder || by === above(holder, await orgOf(c, entity, cfg.roles))", to: "by === holder" },
	{ name: "keeping a renewal the deadline gave starts another term", file: CONTROL, from: 'else if (r.decision === "renew") await append(c, "subscription.renewal_decided", s.business, { subscription: s.id, decision: "renew", by: r.by, renews_on: s.renews_on });', to: 'else if (r.decision === "renew") await decided(c, s, "renew", r.by, r.at, day(r.at));' },
	{ name: "the latest renewal decision read is the first", file: "packages/control/accountability/accountability.ts", from: "order by e.seq desc limit 1`;", to: "order by e.seq limit 1`;" },
	{ name: "V6 the register trigger lets an ended or cancelled subscription become active again", file: "packages/db/migrations/0058_subscription_unbought.sql", from: "('active', 'ended'), ('renewal_due', 'ended')) then", to: "('active', 'ended'), ('renewal_due', 'ended'), ('ended', 'active'), ('cancelled', 'active')) then" },
	{ name: "V7 a purchase step takes another business's purchase request", file: CONTROL, from: "|| (q.action.business ?? null) !== p.business || named?.plan", to: "|| named?.plan" },
	{ name: "V8 a plan whose role does not exist is not refused by name", file: CONTROL, from: 'if (!role) return refuse("unknown_role");', to: "" },
	{ name: "V10 an ended subscription's open months stay reserved", file: CONTROL, from: "(s.state = 'ended' or (s.state = 'cancelled' and", to: "((s.state = 'cancelled' and" },
	{ name: "V11 owner exceptions open while the plan tears down", file: CONTROL, from: 'if (p.state === "running") for (const id of next.exceptions)', to: "for (const id of next.exceptions)" },
	{ name: "V12 a charge for an ended subscription matches it", file: "packages/control/ledger/ledger.ts", from: "s.state in ('active', 'renewal_due')\n", to: "s.state in ('active', 'renewal_due', 'ended')\n" },
	{ name: "V13 a month's day counts from the latest reservation", file: "packages/control/treasury/treasury.ts", from: "(select min(o.requested_at) from reservation o", to: "(select max(o.requested_at) from reservation o" },
	{ name: "teardown takes down a purchase whose request is undecided", file: CONTROL, from: 'if (s.kind === "purchase" && s.state === "started") continue;', to: "" },
	{ name: "teardown leaves an open owner exception in the batch", file: CONTROL, from: 'if (!(await c.query("update owner_exception set cleared_at = $2 where id = $1 and cleared_at is null", [s.owner_exception, r.at])).rowCount) continue;', to: "continue;" },
	{ name: "teardown never sees a purchase decided since its last run", file: CONTROL, from: "\t\tawait advance({ plan: r.plan, at: r.at });\n\t\tconst waiting", to: "\t\tconst waiting" },
	// Who acts: the GM accepts, a step's or a subscription's accountable role starts it or reports its use.
	{ name: "any role accepts a plan", file: CONTROL, from: 'if (!(await answersFor(r.by, business, q))) return refuse("not_accountable");', to: "" },
	// PR-17 E: the GM's plan through submit lands in the call's transaction, after its agent.tool_called row, or not at
	// all, and reads only on the call's connection (G-70).
	{ name: "a plan through submit commits before the call's record", file: SERVER, from: "return async (db) => {\n\t\t\t\t\t\tconst r = await provisioning.accept({ by: run.role, plan, at }, db);", to: "const early = await provisioning.accept({ by: run.role, plan, at });\n\t\t\t\t\treturn async () => {\n\t\t\t\t\t\tconst r = early;" },
	{ name: "a launch plan's venture is read on a second connection", file: SERVER, from: "\t\t\t\t\treturn async (db) => {\n\t\t\t\t\t\tconst r = await provisioning.accept(", to: "\t\t\t\t\treturn async (db) => {\n\t\t\t\t\t\tawait businessOf(run.role);\n\t\t\t\t\t\tconst r = await provisioning.accept(" },
	{ name: "a plan in a call commits on a connection of its own", file: CONTROL, from: "const c = db ?? (await pool.connect());", to: "db = undefined;\n\t\tconst c = await pool.connect();" },
	{ name: "a plan in a call reads its roles through the pool", file: CONTROL, from: "const q = db ?? pool;", to: "const q = pool;" },
	{ name: "a retried accept stores a second plan", file: CONTROL, from: 'if (stored) return stored.same ? { ok: true, value: stored.id } : refuse("label_taken");', to: 'if (stored && !stored.same) return refuse("label_taken");' },
	{ name: "another plan under a taken label replaces nothing and is accepted", file: CONTROL, from: 'if (stored) return stored.same ? { ok: true, value: stored.id } : refuse("label_taken");', to: "if (stored) return { ok: true, value: stored.id };" },
	{ name: "any role starts a step", file: CONTROL, from: 'if (by !== s.owner_role) return refuse("not_accountable");\n\t\treturn { ok: true, value: { p, s, def } };', to: "return { ok: true, value: { p, s, def } };" },
	{ name: "a refused task open stops the review", file: CONTROL, from: 'if (!t.ok) return void refused.push({ subscription: s.id, task: "renewal", reason: t.reason });', to: "if (!t.ok) throw new Error(t.reason);" },
	// Subscriptions bought outside a plan are registered by the daily review.
	{ name: "a subscription bought outside a plan is never registered", file: CONTROL, from: "registered: await registerOffPlan(r.at, today),", to: "registered: [] as string[]," },
	{ name: "hosting bought outside a plan is cancelled when nobody decides", file: CONTROL, from: 'const onNoDecision = MAY_RENEW.includes(kind) ? "renew" : "cancel";', to: 'const onNoDecision = "cancel";' },
	{ name: "an off-plan term runs from the day it registers", file: CONTROL, from: "at, renewsAfter(s.first_day, s.min_term_months, today), today]", to: "at, addMonths(today, termMonths(s.min_term_months)), today]" },
	{ name: "any role reports a subscription's use", file: CONTROL, from: 'if (r.by !== s.owner_role) return refuse("not_accountable");\n\t\tawait pool.query("update subscription set last_used_on', to: 'await pool.query("update subscription set last_used_on' },
	// v2 re-verifier plants: the term boundary, the deadline day and its time zone, off-plan defaults, accept's scope.
	{ name: "W1 treasury keeps one month into the next term", file: "packages/control/treasury/treasury.ts", from: "(extract(day from a) > 0)::int", to: "(extract(day from a) >= 0)::int" },
	{ name: "W2 a term that ends a day past a month boundary drops its partial month", file: "packages/control/treasury/treasury.ts", from: "(extract(day from a) > 0)::int", to: "0" },
	{ name: "W3 the default cancellation counts as given on the review day", file: CONTROL, from: '"cancel", null, r.at, addDays(today, -1));', to: '"cancel", null, r.at, today);' },
	{ name: "W4 a decision's day is its UTC day, not the control plane's", file: CONTROL, from: "const day = (at: Instant) => dayOf(Date.parse(at), tz);", to: "const day = (at: Instant) => at.slice(0, 10);" },
	{ name: "W5 a review task is due at UTC midnight, not local", file: CONTROL, from: 'deadline: new Date(zoned(addDays(on, 1), "00:00", tz)).toISOString()', to: "deadline: `${addDays(on, 1)}T00:00:00.000Z`" },
	{ name: "W6 a domain bought outside a plan registers as hosting", file: CONTROL, from: "exists (select from jsonb_array_elements(x.body -> 'resources') e where e ->> 'id' ilike '%/providers/Microsoft.DomainRegistration/domains/%') as domain", to: "false as domain" },
	{ name: "W7 the review registers a started step's own subscription with defaults", file: CONTROL, from: "exists (select from provisioning_step p where p.action_request = q.id or p.change_plan = q.action ->> 'plan')", to: "false" },
	{ name: "W8 an off-plan subscription first reviewed on its renewal day renews that day", file: CONTROL, from: "while (addMonths(firstDay, k * term) <= today) k++;", to: "while (addMonths(firstDay, k * term) < today) k++;" },
	{ name: "W9 a retried company plan is not found", file: CONTROL, from: "where entity = $1 and business is not distinct from $2 and label = $3", to: "where entity = $1 and business = $2 and label = $3" },
	{ name: "W10 another venture's GM accepts the plan", file: CONTROL, from: 'and name = $2 and business is not distinct from $3", [by,', to: 'and name = $2 and (business is not distinct from $3 or business is not null)", [by,' },
	{ name: "W12 an idle cancel task opened on the deadline day is due in a week", file: CONTROL, from: "const deadline = notice >= today ? notice : addDays(today, 7);", to: "const deadline = notice > today ? notice : addDays(today, 7);" },
	// f4: a purchase names its plan step, every term runs from its first month, off-plan purchases, teardown's caller.
	{ name: "the review registers a pending step's purchase with defaults", file: CONTROL, from: "or exists (select from provisioning_step p join provisioning_plan pp on pp.id = p.plan where", to: "or false and exists (select from provisioning_step p join provisioning_plan pp on pp.id = p.plan where" },
	{ name: "a purchase step starts with a request for another step", file: CONTROL, from: " || named?.plan !== p.id || named?.step !== s.step", to: "" },
	{ name: "a purchase draft keeps an optional field it left out", file: "packages/core/authority/action.ts", from: "if (v.value !== undefined) out[k] = v.value;", to: "out[k] = v.value;" },
	{ name: "a step's term starts on the day it registers", file: CONTROL, from: "renewsAfter(await firstDayOf(c, sub), step.min_term_months, today)", to: "addMonths(today, termMonths(step.min_term_months))" },
	{ name: "an off-plan purchase opens no owner exception", file: CONTROL, from: "if (!s.change) {\n\t\t\t\t\tconst ox", to: "if (false) {\n\t\t\t\t\tconst ox" },
	{ name: "any role tears a plan down", file: CONTROL, from: 'if (!(await answersFor(r.by, p0.business))) return refuse("not_accountable");', to: "" },
	// G-40 option (a): a venture's owner exception carries the packet its idea's latest pitch carried for that vendor.
	{ name: "f2: a venture's plan carries another packet than its pitch's", file: CONTROL, from: "if (!same.length) return refuse(", to: "if (false) return refuse(" },
	{ name: "f3: only the packet is held to the pitch, not the step", file: CONTROL, from: "matches.filter((x) => isDeepStrictEqual(carried(x), carried(s)))", to: "matches.filter((x) => isDeepStrictEqual(x.packet, JSON.parse(JSON.stringify(s.packet))))" },
	{ name: "f3: a step is the pitched partner's only by its vendor's name", file: CONTROL, from: ' || (typeof provider(x) === "string" && provider(x) === provider(s))', to: "" },
	{ name: "f3: a venture's owner exception may cite any terms case", file: CONTROL, from: "if (!(await termsAllow(c, entity, s.packet!.terms_case)))", to: "if (false)" },
	{ name: "f3: only one owner exception of a venture's plan is checked for its terms", file: CONTROL, from: "for (const s of exceptions)\n\t\t\t\tif (!(await termsAllow", to: "for (const s of exceptions.slice(-1))\n\t\t\t\tif (!(await termsAllow" },
	{ name: "f3: a venture's plan holds only its first owner exception to the pitch", file: CONTROL, from: "for (const s of exceptions) {\n\t\t\t\tconst matches", to: "for (const s of exceptions.slice(0, 1)) {\n\t\t\t\tconst matches" },
	{ name: "f2: the plan is held to the idea's earliest pitch", file: CONTROL, from: "order by p.id desc limit 1\", [business]", to: "order by p.id limit 1\", [business]" },
	{ name: "f3: the plan is held to any venture's latest pitch", file: CONTROL, from: "where i.business = $1 order by p.id desc limit 1\", [business]", to: "where $1::text is not null order by p.id desc limit 1\", [business]" },
	// The third verifier's findings and surviving plants, each caught by a behaviour test.
	{ name: "f4: an owner exception must equal every pitched step it matches", file: CONTROL, from: "if (!same.length) return refuse(", to: "if (same.length < matches.length) return refuse(" },
	{ name: "f4: an owner exception matching two pitched steps passes unchecked", file: CONTROL, from: "if (!matches.length) continue;", to: "if (matches.length !== 1) continue;" },
	{ name: "f4: a venture's plan may carry a pitched step twice", file: CONTROL, from: "const once = same.find((x) => !carriedOnce.has(x));", to: "const once = same[0];" },
	{ name: "f4: the compare reads only the packet, owner minutes and setup cost", file: CONTROL, from: "const carried = ({ id: _, needs: _n, ...rest }: ProvisioningStep) => JSON.parse(JSON.stringify(rest));", to: "const carried = ({ packet, owner_minutes, setup_cents }: ProvisioningStep) => JSON.parse(JSON.stringify({ packet, owner_minutes, setup_cents }));" },
	{ name: "f4: the compare skips the step's title, role, creates and teardown", file: CONTROL, from: "const carried = ({ id: _, needs: _n, ...rest }: ProvisioningStep)", to: "const carried = ({ id: _, needs: _n, title: _t, owner_role: _r, creates: _c, teardown: _d, ...rest }: ProvisioningStep)" },
	{ name: "f4: the compare also holds the step's needs", file: CONTROL, from: "const carried = ({ id: _, needs: _n, ...rest }: ProvisioningStep)", to: "const carried = ({ id: _, ...rest }: ProvisioningStep)" },
	{ name: "f4: a step matches a pitched step only by its provider", file: CONTROL, from: 'x.packet?.vendor === s.packet?.vendor || (typeof provider(x) === "string" && provider(x) === provider(s))', to: 'typeof provider(x) === "string" && provider(x) === provider(s)' },
	{ name: "f4: a retry of a stored plan is checked again for its terms", file: CONTROL, from: "const exceptions = business && !stored?.same ?", to: "const exceptions = business ?" },
	{ name: "f4: any plan stored under the label skips the G-40 checks", file: CONTROL, from: "const exceptions = business && !stored?.same ?", to: "const exceptions = business && !stored ?" },
	// Combine D's N4: the terms reviews are read after the chain heads' lock. The plant reads them on the pool before the
	// transaction and answers the checks inside it from those reads.
	{
		name: "N4: accept reads the terms reviews before it waits for the chain heads",
		file: CONTROL,
		from: "const accepted = await tx(async (c): Promise<Outcome<ProvisioningPlanId>> => {",
		to: "const early = new Map<string, boolean>();\n\t\tfor (const s of body.steps) if (s.packet?.terms_case) early.set(s.packet.terms_case, await termsAllow(pool, entity, s.packet.terms_case));\n\t\tconst accepted = await tx(async (c): Promise<Outcome<ProvisioningPlanId>> => {\n\t\t\tconst termsAllow = async (_c: unknown, _e: unknown, k: string) => early.get(k) ?? false;",
	},
	// Combine D2: the pitch is read after the lock too. The plant reads it on the pool before the transaction.
	{
		name: "N4: accept reads the pitch before it waits for the chain heads",
		file: CONTROL,
		from: 'const accepted = await tx(async (c): Promise<Outcome<ProvisioningPlanId>> => {\n\t\t\tconst pitch: { packets: Record<string, ProvisioningStep>; stack_budget_cents: string } | undefined =\n\t\t\t\tbusiness ? (await c.query("select p.packets, p.stack_budget_cents from pitch p join idea i on i.id = p.idea where i.business = $1 order by p.id desc limit 1", [business])).rows[0] : undefined;',
		to: 'const pitch: { packets: Record<string, ProvisioningStep>; stack_budget_cents: string } | undefined =\n\t\t\tbusiness ? (await pool.query("select p.packets, p.stack_budget_cents from pitch p join idea i on i.id = p.idea where i.business = $1 order by p.id desc limit 1", [business])).rows[0] : undefined;\n\t\tconst accepted = await tx(async (c): Promise<Outcome<ProvisioningPlanId>> => {',
	},
	// The combine's join b: a venture's plan commits no more than its latest pitch set aside for the stack.
	{ name: "join b: a venture's plan may commit more than its pitch's stack budget", file: CONTROL, from: 'if (pitch && t.committed_cents > Number(pitch.stack_budget_cents)) return refuse("over_pitch_stack_budget", { problems: [{ step: null, code: "over_pitch_stack_budget" }] });', to: "" },
	{ name: "join b: a plan committing exactly the pitch's stack budget is refused", file: CONTROL, from: "t.committed_cents > Number(pitch.stack_budget_cents)", to: "t.committed_cents >= Number(pitch.stack_budget_cents)" },
	{ name: "join b: the pitch's stack budget holds only the plan's monthly charges", file: CONTROL, from: "t.committed_cents > Number(pitch.stack_budget_cents)", to: "t.monthly_cents > Number(pitch.stack_budget_cents)" },
	// deploy-path/connector-rows: a done step writes its business's connector approved; a landed call tests it; a provider
	// with no owner bootstrap then goes live.
	{ name: "connector-rows: a done step writes no connector", file: CONTROL, from: "await approveFromStep(c, { entity, role: null, at }, p.business, provider, done);", to: "" },
	{ name: "connector-rows: an approval cites no evidence", file: CONNECT, from: '"proposed", "approved", { evidence });', to: '"proposed", "approved", { evidence: null });' },
	{ name: "connector-rows: a step names a connector its kind does not make", file: PLAN, from: "STEP_CONNECTORS[s.connector]!.step !== s.kind", to: "false" },
	{ name: "connector-rows: a runner waits for a call it never makes", file: LIFECYCLE, from: "landed || Object.hasOwn(NO_EFFECTS_FEED, provider)", to: "landed" },
	{ name: "connector-rows: a provider that needs the owner's bootstrap goes live", file: LIFECYCLE, from: 'return rule.bootstrap && !bootstrapped ? null : "live";', to: 'return "live";' },
	{ name: "connector-rows: a call with no effect tests its connector", file: CONNECT, from: "x.payload ->> 'trigger' in ('effect_confirmed', 'effect_found')", to: "x.payload ->> 'trigger' is not null" },
	{ name: "connector-rows: a preview never recorded tests its connector", file: CONNECT, from: "and v.payload ->> 'revision' = p.payload ->> 'preview'", to: "and v.payload ? 'revision'" },
	// L61 C: a step that writes a connector approved whose manifest names vault secrets opens one owner exception for them.
	{ name: "L61 C: a newly approved connector asks for no secrets", file: CONNECT, from: "const secrets = accessOf(provider)?.secrets ?? [];", to: "const secrets: readonly string[] = [];" },
	{ name: "L61 C: a provider whose manifest names no secrets asks anyway", file: CONNECT, from: "if (!secrets.length || (await", to: "if ((await" },
	{ name: "L61 C: the ask does not name its connector", file: CONNECT, from: "`${provider} connector ${k.id}: store its secrets", to: "`${provider} connector: store its secrets" },
	{ name: "L61 C: the event does not name the secrets", file: CONNECT, from: '.join(", ")}.`, { secrets });', to: '.join(", ")}.`, {});' },
	{ name: "L61 C: the ask is due in a month", file: CONNECT, from: "+ interval '7 days', $4)", to: "+ interval '30 days', $4)" },
	{ name: "L61 C: the step's connector is written outside the step's transaction", file: CONTROL, from: "await approveFromStep(c, { entity", to: "await c.query(\"commit; begin\");\n\t\tawait approveFromStep(c, { entity" },
	{ name: "L61 C: the ask names another provider's secrets", file: CONNECT, from: "const raw = manifestFor(provider);", to: 'const raw = manifestFor(provider === "stripe" ? "sendgrid" : provider);' },
	// B2: the sending step's sender is on the business's own domain, and control renders the disclosure.
	{ name: "mail identity: a sender on another domain is recorded", file: CONTROL, from: 'if (!(await domainsOf(p.business)).some((d) => domain === d || domain.endsWith(`.${d}`))) return refuse("sender_domain_not_the_business");', to: "" },
	{ name: "mail identity: a domain matches any name it ends with", file: CONTROL, from: "domain === d || domain.endsWith(`.${d}`)", to: "domain.endsWith(d)" },
	{ name: "mail identity: another step takes a sender", file: CONTROL, from: 'if (r.sender !== undefined) return refuse("step_mismatch");', to: "" },
	{ name: "mail identity: the sending step takes no sender", file: CONTROL, from: 'if (!r.sender) return refuse("sender_required");', to: 'if (!r.sender) return refuse("invalid_sender");' },
	{ name: "mail identity: the disclosure names no business", file: CONTROL, from: "vars: { business_name: business }", to: 'vars: { business_name: "this business" }' },
	// L52 (b): the minute's connectors pass advances running plans with a started change plan step first.
	{ name: "L158: a role reports a venture's repository step itself", file: CONTROL, from: 'if (p.business && isRepository(s, def)) return refuse("control_records_it");', to: "" },
	{ name: "L158: control's minute never looks at a repository step", file: CONTROL, from: "or (p.state = 'running' and s.kind = 'configure' and s.state = 'pending'", to: "or (false and s.kind = 'configure' and s.state = 'pending'" },
	{ name: "L158: a run that made no project finishes the step", file: CONTROL, from: "and x.payload ->> 'trigger' = 'effect_confirmed' and r.action", to: "and r.action" },
	{ name: "L158: another venture's project finishes the step", file: CONTROL, from: "(await c.query(`${PROJECT} $1 order", to: "(await c.query(`${PROJECT} x.business and $1::text is not null order" },
	{ name: "L52: the connectors pass advances no plan", file: CONTROL, from: "for (const { id } of changing.rows) await advance({ plan: id, at: r.at });", to: "" },
	{ name: "L52: the connectors pass advances only plans that are not running", file: CONTROL, from: "p.state = 'running' and s.kind in ('change_plan', 'purchase') and s.state = 'started'", to: "p.state <> 'running' and s.kind in ('change_plan', 'purchase') and s.state = 'started'" },
	{ name: "L52: the connectors pass looks for pending change steps", file: CONTROL, from: "p.state = 'running' and s.kind in ('change_plan', 'purchase') and s.state = 'started'", to: "p.state = 'running' and s.kind in ('change_plan', 'purchase') and s.state = 'pending'" },
	// G-12: a change plan step's request names the ceilings its spend draws on.
	{ name: "G-12: a change step's request names no ceiling", file: CONTROL, from: "ceilings: r.ceilings ?? [], at: r.at });", to: "at: r.at });" },
	{ name: "L52: a change step is done while its plan is still delegated", file: CONTROL, from: 'if (plan === "applied") await finish(c, p, s, "done", null);', to: 'if (plan === "applied" || plan === "delegated") await finish(c, p, s, "done", null);' },
	// L50: a purchase the executor ends failed fails its step, as a rejected, expired or returned one does.
	{ name: "L50: a purchase request that ends failed leaves its step started", file: CONTROL, from: '"returned", "failed"].includes(q)', to: '"returned"].includes(q)' },
	// L74: the owner's clear of a connector's vault exception records its bootstrap, so a tested m365-mail connector goes
	// live in the clear's transaction, and an approved one at its landed call.
	{ name: "L74: the clear moves no tested connector live", file: AUTH, from: "			if (k) {\n				await c.query(\"update connector set state = 'live'", to: "			if (k && (false as boolean)) {\n				await c.query(\"update connector set state = 'live'" },
	{ name: "L74: any exception's clear moves a tested connector live", file: AUTH, from: "and o.payload ->> 'owner_exception' = $2 and k.state = 'tested' for update of k", to: "and k.business = (select business from owner_exception where id = $2) and k.state = 'tested' for update of k" },
	{ name: "L74: the clear moves an approved connector live", file: AUTH, from: "and k.state = 'tested' for update of k", to: "and k.state in ('approved', 'tested') for update of k" },
	{ name: "L74: the clear's move names the exception, not its clear", file: AUTH, from: 'to: "live", evidence: cleared });', to: 'to: "live", evidence: r.exception });' },
	{ name: "L74: the connectors pass ignores the clear", file: CONNECT, from: "true, call, (await c.query(CLEARED, [x.entity, k.id])).rows[0]?.id);", to: "true, call);" },
	{ name: "L74: a bootstrap provider's live move names its landed call", file: CONNECT, from: '{ evidence: to === "live" && STEP_CONNECTORS[k.provider]?.bootstrap && cleared ? cleared : evidence }', to: "{ evidence }" },
	{ name: "L74: the lifecycle ignores the bootstrap record", file: LIFECYCLE, from: 'return rule.bootstrap && !bootstrapped ? null : "live";', to: 'return rule.bootstrap ? null : "live";' },
	// L82 D1 a: an owner exception's step is done only once its provider names the account the owner made.
	{ name: "L82: an exception clears with no verify", file: CONTROL, from: "if (v.verified) verified.set(s.step, v.account);", to: 'verified.set(s.step, v.verified ? v.account : { provider: "", id: "" });' },
	{ name: "L82: the connectors pass skips a cleared owner exception", file: CONTROL, from: " or (p.state = 'running' and s.kind = 'owner_exception' and s.state = 'started' and o.cleared_at is not null)", to: "" },
	{ name: "L82: the step's done event does not name the verify", file: CONTROL, from: 'await finish(c, p, s, "done", null, { verified: { provider: account.provider, account: account.id } });', to: 'await finish(c, p, s, "done", null);' },
	{ name: "L82: the vendor entry is written outside the clear's transaction", file: CONTROL, from: 'if (!(await c.query("insert into vendor (entity, key, merchant) values ($1, $2, $3) on conflict do nothing"', to: 'if (!(await pool.query("insert into vendor (entity, key, merchant) values ($1, $2, $3) on conflict do nothing"' },
	{ name: "L82: a verified account's step writes no vendor entry", file: CONTROL, from: "await recordVendor(c, p, s, account, r.at);", to: "" },
	{ name: "L82: a verified account's first payment details are dropped", file: CONTROL, from: 'if (a.checkout_domain && a.payment_ref) await c.query("insert into payment_details', to: 'if (a.checkout_domain && a.payment_ref && !a) await c.query("insert into payment_details' },
	// R4a gap 4: a recurring purchase whose request ends with nothing bought ends its subscription.
	{ name: "R4a gap 4: a failed recurring purchase keeps its subscription", file: CONTROL, from: "ended: await endUnbought(r.at, today), refused };", to: "ended: [] as string[], refused };" },
	{ name: "R4a gap 4: the unbought subscription's months stay reserved", file: CONTROL, from: `await c.query("update subscription set state = 'ended', ends_on = $2 where id = $1", [id, today]);`, to: `await c.query("update subscription set state = 'cancelled', ends_on = $2::date + 400 where id = $1", [id, today]);` },
	{ name: "L82: a plan's owner exception at a provider with no account read is accepted", file: "spec/provisioning/plan.ts", from: 'else if (!p.provider || !limits.account_readers.includes(p.provider)) add(s.id, "no_account_reader");', to: "" },
	// L146: a connector proposed, decided, tested and revoked, and a closing venture's connectors.
	{ name: "L146: a GM proposes what a plan step makes", file: CONNECT, from: "if (Object.hasOwn(STEP_CONNECTORS, p.provider)) return", to: "if (false) return" },
	{ name: "L146: a GM proposes the company's own account", file: CONNECT, from: "if (manifestFor(p.provider) !== undefined) return", to: "if (false) return" },
	{ name: "L146: a proposal that saves nothing is taken", file: CONNECT, from: "p.hours_saved_month + p.saved_cents_month === 0", to: "false" },
	{ name: "L146: a proposal without scopes is taken", file: CONNECT, from: "if (!p.scopes.length) return", to: "if (false) return" },
	{ name: "L146: a closing venture proposes a connector", file: CONNECT, from: 'if (CLOSING.includes(b.state)) return refuse("venture_closing");', to: "" },
	{ name: "L146: a provider is proposed twice", file: CONNECT, from: "if (had) return refuse(\"already_connected\"", to: "if (false) return refuse(\"already_connected\"" },
	{ name: "L146: a connector is approved beside nothing", file: CONNECT, from: "|| !a.comparison.some((p) => p.provider !== k.provider)", to: "" },
	{ name: "L146: a connector is approved with its terms undecided", file: CONNECT, from: "if (!(await termsAllow(c, x.entity, a.terms_case)))", to: "if (false)" },
	{ name: "L146: a paid connector is approved with no purchase", file: CONNECT, from: "chosen.monthly_cents > 0 && !funded", to: "false" },
	{ name: "L146: a purchase nobody approved funds a connector", file: CONNECT, from: "q.state in ('approved', 'ready',", to: "q.state in ('pending_approval', 'approved', 'ready'," },
	{ name: "L146: an approved connector is approved again", file: CONNECT, from: 'if (k.state !== "proposed") return', to: "if (false) return" },
	{ name: "L146: a connector nobody has an adapter for is tested", file: CONNECT, from: 'if (STEP_CONNECTORS[k.provider]?.step !== "configure") return', to: "if (false) return" },
	{ name: "L146: the Platform lead's word tests an incubating venture's connector", file: CONNECT, from: 'if (k.business_state === "incubating") return', to: "if (false) return" },
	{ name: "L146: a connector whose secrets are in the vault stays tested", file: CONNECT, from: "state: cleared ? await move(", to: "state: (false as boolean) ? await move(" },
	{ name: "L146: a failing connector is never revoked", file: CONNECT, from: "const FAILURES = 3;", to: "const FAILURES = 30;" },
	{ name: "L146: any role revokes a connector", file: CONNECT, from: 'if (x.role && !(await c.query("select from role where id = $1 and business is null', to: 'if (x.role && false && !(await c.query("select from role where id = $1 and business is null' },
	{ name: "L146: a revoked connector's secrets are still asked for", file: CONNECT, from: "and o.cleared_at is null returning o.id", to: "and false returning o.id" },
	{ name: "L146: nobody takes a revoked connector's access away", file: CONNECT, from: "if (a?.secrets.length && (await", to: "if ((false as boolean) && (await" },
	{ name: "L146: the owner is asked for a key it never gave", file: CONNECT, from: "if (a?.secrets.length && (await c.query(CLEARED, [x.entity, k.id])).rowCount)", to: "if (a?.secrets.length)" },
	{ name: "L146: a closing venture's proposal stays", file: CONNECT, from: 'for (const { id } of stale.rows) await revoke(c, x, id, "the venture is closing");', to: "" },
	{ name: "L146: an approved connector asks for no secrets when its step comes", file: CONNECT, from: '} else if (had.state !== "approved") return;', to: "} else return;" },
	{ name: "L146: a step asks for a connector's secrets twice", file: CONNECT, from: "if (!secrets.length || (await c.query(\"select from event where entity = $1 and type = 'owner.exception_opened' and payload ->> 'connector' = $2 and payload ? 'secrets'\", [x.entity, k.id])).rowCount) return;", to: "if (!secrets.length) return;" },
	{ name: "L146: a partner's connector is revoked inside the dispute window", file: CONTROL, from: "(def.after_dispute_window || serves) && waiting", to: "def.after_dispute_window && waiting" },
	{ name: "L146: a partner's connector is revoked with money open", file: CONTROL, from: "(serves && (await owed(business)))", to: "false" },
	{ name: "L146: an open refund holds no connector", file: "packages/control/ventures/open-money.ts", from: "'refund' and q.state in", to: "'refunds' and q.state in" },
	{ name: "L146: a commercially closed venture's teardown stops", file: CONTROL, from: 'if (!business || !CLOSING.includes(', to: 'if (!business || !["winding_down"].includes(' },
	{ name: "L146: a role reports a connector's teardown", file: CONTROL, from: ' || stepOf(p, s.step)?.connector || isRepository(', to: ' || isRepository(' },
	{ name: "L146: a connector's step is down before the owner took the access away", file: CONNECT, from: "return !(await c.query(left, [x.entity, s.business, s.provider])).rowCount;", to: "return true;" },
	{ name: "L146: a hosting connector outlives its removal", file: CONTROL, from: "if (connector) await retire(", to: "if (false as boolean) await retire(" },
	{ name: "L146: a connector another step stands on is revoked", file: CONNECT, from: "if ((await c.query(other, [s.business, s.provider, s.plan, s.step])).rowCount) return true;", to: "" },
	// L147: a closing venture's repository is the executor's to archive.
	{ name: "L147: a role reports the repository archived", file: CONTROL, from: " || isRepository(s, stepOf(p, s.step)!)) return", to: ") return" },
	{ name: "L147: the repository's step waits for ever", file: CONTROL, from: "else if (repository && (await", to: "else if (false && (await" },
	{ name: "L147: the repository is down before it is archived", file: CONTROL, from: "[business])).rows[0].archived) await tx(", to: "[business])).rows.length) await tx(" },
	{ name: "L147: a project whose step failed stays open", file: CONTROL, from: " && !(repository && (await projectMade(pool, business)));", to: ";" },
	{ name: "L147: a run cut off after it made the project made none", file: "packages/control/delivery/gitlab-work.ts", from: "coalesce(r.result ->> 'project', r.result -> 'left' ->> 'project') is not null", to: "r.result ->> 'project' is not null" },
	{ name: "L147: control never asks for the archive", file: "packages/control/delivery/gitlab-work.ts", from: "and repository_due(id) order by id", to: "and false order by id" },
	// L163: the owner makes a plan's purchases, and cancels at the vendor.
	{ name: "L163: a purchase step is done once its money is held", file: CONTROL, from: "if (q === \"succeeded\") await finish(c, p, s, \"done\", null);", to: "if (sub) await finish(c, p, s, \"done\", null);" },
	{ name: "L163: nobody is asked to cancel at the vendor", file: CONTROL, from: "await askCancel(c, {", to: "if (false as boolean) await askCancel(c, {" },
	{ name: "L163: the owner is asked to cancel what nobody bought", file: "packages/control/authority/by-hand.ts", from: " and q.state = 'succeeded'`", to: "`" },
	{ name: "L163: the owner is asked to cancel what a change plan made", file: "packages/control/authority/by-hand.ts", from: "and q.action ->> 'kind' = 'purchase' and q.state", to: "and q.state" },
	{ name: "L163: a cancelled purchase nobody made keeps its months", file: CONTROL, from: "s.state in ('active', 'renewal_due', 'cancelled') and ${UNBOUGHT}", to: "s.state in ('active', 'renewal_due') and ${UNBOUGHT}" },
	{ name: "L163: the owner is asked to buy for a plan coming down", file: "packages/control/authority/authority.ts", from: " union all select from provisioning_plan where id = $2 and state <> 'running' limit 1", to: " union all select from provisioning_plan where id = $2 and false limit 1" },
	{ name: "L163: the owner is asked to buy what a role cancelled", file: "packages/control/authority/authority.ts", from: "and s.state in ('cancelled', 'ended') union all", to: "and false union all" },
];

const copy = (): string => wholeCopy(repo, "control-provisioning-mutant-");

// Both runs, judged as one: a plant is caught when either run names a failing test.
async function suite(dir: string): Promise<Failure | null> {
	const failed: Failure[] = [];
	for (const [rel, files] of [["packages/core/provisioning", ["provisioning.test.ts"]], ["packages/core/connector", ["lifecycle.test.ts"]], ["packages/control/provisioning", ["provisioning.db.test.ts"]]] as const) {
		try {
			await run(process.execPath, ["--test", "--test-force-exit", "--test-concurrency=1", ...files], { cwd: join(dir, rel), env: process.env, maxBuffer: 1 << 26 });
		} catch (err) {
			const f = failure(err);
			failed.push({ ...f, text: `${rel}: ${f.text}` });
		}
	}
	return failed.length ? { broken: failed.every((f) => f.broken), text: failed.map((f) => f.text).join("; "), output: failed.map((f) => f.output).join("\n") } : null;
}

async function mutant(m: Mutation): Promise<string> {
	const source = readFileSync(join(repo, m.file), "utf8");
	const count = source.split(m.from).length - 1;
	if (count !== 1) return `FAIL ${m.name}: the target text appears ${count} times in ${m.file}, not once`;
	const dir = copy();
	try {
		writeFileSync(join(dir, m.file), source.replace(m.from, () => m.to));
		const failed = await judged(() => suite(dir));
		return failed ? caught(m.name, failed) : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(repo, all);
const names = process.argv.slice(2);
const mutations = names.length ? all.filter((m) => names.some((n) => m.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
const baseline = copy();
const broken = await suite(baseline).finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(unmutatedFails(broken));
	process.exit(1);
}
const lines: string[] = [];
for (const m of mutations) console.log((lines[lines.length] = await mutant(m)));
const survived = lines.filter(failsSuite).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length} mutations caught`);
process.exit(survived ? 1 : 0);
