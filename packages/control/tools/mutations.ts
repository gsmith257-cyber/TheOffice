// Plant one defect at a time in G-23's contact change (the action kind, its resolution, who may request it, the apply
// that records it, the confirmation mail and the confirm route) in a copy of the packages, and check that this
// package's database tests fail, naming the test that catches it. The unmutated copy must pass first.
// Arguments, if any, run only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/tools/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, wholeCopy } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
// `and` changes the same file's other places too, and `tests` runs only the files that hold the plant's test.
type Mutation = { name: string; file: string; from: string; to: string; and?: [string, string][]; tests?: string[] };

const ACTION = "core/authority/action.ts";
const AUTHORITY = "control/authority/authority.ts";
const CONTACT = "control/tools/contact.ts";
const SERVER = "control/tools/server.ts";
const TOOLS = "control/tools/tools.ts";
const LAUNCH = "control/tools/launch.ts";
const RECORDS = "control/tools/records.ts";
const JOINED = "control/tools/joined.ts";
const R = ["records.db.test.ts"];
const P = ["report.db.test.ts"];
const VIEW = "control/tools/views.ts";
const Q = ["views.db.test.ts"];
const J = ["joined.db.test.ts"];
const M = ["mail.db.test.ts"];
const DL = ["delivery.db.test.ts"];
const TR = ["trial.db.test.ts"];
const PV = ["preview.db.test.ts"];
const TRIAL = "control/tools/trial.ts";
const DELIVERY = "control/delivery/delivery.ts";
const D = ["decide.db.test.ts"];
const CONSULT = "control/tasks/consult.ts";
const WAIT = "control/tasks/wait.ts";
const C = ["consult.db.test.ts"];
const all: Mutation[] = [
	// L157: a trial's calls, answered and rolled back. The whole path's plants are in packages/control/loop/mutations.ts.
	{ name: "L157: a trial previews a release", file: SERVER, from: "if (run.trial) return refuse(\"trial\"", to: "if (run.trial && !run.sandbox) return refuse(\"trial\"", tests: PV },
	{ name: "L157: a trial's call leaves what it wrote", file: TRIAL, from: "await db.query(\"rollback to savepoint trial\");", to: "await db.query(\"release savepoint trial\");", tests: TR },
	{ name: "L157: a trial's later call finds nothing its earlier ones wrote", file: TRIAL, from: "const earlier = made.get(run) ?? [];", to: "const earlier: Made[] = [];", tests: TR },
	{ name: "L157: a write done again happens now", file: TRIAL, from: "at: Date.parse(m.at), n: 0", to: "at: Date.now(), n: 0", tests: TR },
	{ name: "L157: a write done again draws other ids", file: TRIAL, from: "{ seed: m.seed, at:", to: "{ seed: newId(\"event\"), at:", tests: TR },
	{ name: "L157: each id a trial's call draws is its first", file: TRIAL, from: "`${d.seed}/${d.n++}`", to: "`${d.seed}/${d.n}`", tests: TR },
	{ name: "L157: a refused write is done again", file: TRIAL, from: "const wrote = answer.ok && writes(now);", to: "const wrote = writes(now);", tests: TR },
	{ name: "L157: a read is done again", file: TRIAL, from: "const writes = (m: Made) => m.tool !== \"query\" ||", to: "const writes = (m: Made) => true ||", tests: TR },
	{ name: "L157: a trial's library search is forgotten", file: TRIAL, from: "\"search\" in (m.input as object)", to: "\"never\" in (m.input as object)", tests: TR },
	{ name: "L157: any search is done again", file: TRIAL, from: "?.view === \"library\" && \"search\"", to: "?.view !== \"\" && \"search\"", tests: TR },
	{ name: "L157: an earlier write the records refuse now stops the trial", file: TRIAL, from: "() => db.query(\"rollback to savepoint again\"),", to: "(e) => Promise.reject(e),", tests: TR },
	{ name: "L157: a trial never hears of what its commit would refuse", file: TRIAL, from: "await db.query(\"set constraints all immediate\");", to: "", tests: TR },
	{ name: "L157: what a trial wrote elsewhere is put back oldest first", file: TRIAL, from: "undo.reverse()", to: "undo", tests: TR },
	{ name: "L157: what a trial wrote elsewhere stays", file: TRIAL, from: "for (const f of undo.reverse()) await f(false).catch(() => {});", to: "", tests: TR },
	{ name: "L157: control never forgets a trial's writes", file: TRIAL, from: ".slice(0, -KEPT)", to: ".slice(0, 0)", tests: TR },
	{ name: "L157: a trial that goes on writing is forgotten as the oldest", file: TRIAL, from: "made.delete(run);\n", to: "", tests: TR },
	// L130: questions between roles, and tasks that wait.
	{ name: "a session must name the company, whose id nothing tells it", file: SERVER, from: "draft = { entity: run.entity, ...draft };", to: "draft = { ...draft };", tests: M },
	{ name: "a session must name its task's business", file: SERVER, from: "if (draft.business === undefined) draft.business =", to: "if (draft.business === 0) draft.business =", tests: M },
	{ name: "a draft's own company is replaced, not judged", file: SERVER, from: "draft = { entity: run.entity, ...draft };", to: "draft = { ...draft, entity: run.entity };", tests: M },
	{ name: "a refused draft names no field", file: SERVER, from: 'if (!parsed.ok) return refuse("invalid_draft"', to: 'if (!parsed.ok && !again && again) return refuse("invalid_draft"', tests: M },
	{ name: "L155: a memo's idea shows a test nobody graded", file: "control/tools/views.ts", from: "from experiment x where x.idea = i.id and x.graded_at is not null order", to: "from experiment x where x.idea = i.id and x.graded_at is null order", tests: Q },
	{ name: "L150: a venture's site has no address", file: "control/tools/views.ts", from: "address: v.cfg.site?.(s.app) ?? null", to: "address: null", tests: Q },
	{ name: "L153: a removed resource still stands", file: "control/tools/hosting.ts", from: "last where change <> 'remove' order", to: "last order", tests: Q },
	{ name: "L153: a change that failed counts", file: "control/tools/hosting.ts", from: " and c.outcome = 'succeeded'", to: "", tests: Q },
	{ name: "L153: a venture's role reads another venture's hosting", file: "control/tools/hosting.ts", from: " and ($2::text[] is null or p.business = any ($2))", to: " and ($2::text[] is null or true)", tests: Q },
	{ name: "L153: the first change of a resource wins", file: "control/tools/hosting.ts", from: "c.applied_at desc, p.id desc", to: "c.applied_at, p.id", tests: Q },
	{ name: "L159: a company role's task about a venture names no runner job", file: VIEW, from: "business: v.business ?? v.task.business, may: await scope(v) }", to: "business: v.business, may: await scope(v) }", tests: Q },
	{ name: "L153: every venture is given one runner job", file: "control/tools/hosting.ts", from: "(business ? runnerJob(business) : ", to: "(business ? \"job-a\" : ", tests: Q },
	{ name: "L156: the hosting view shows no shipped template", file: "control/tools/hosting.ts", from: "templates: await stackView(db, h, r),", to: "templates: [],", tests: Q },
	{ name: "L156: the hosting view hides the domains the owner accepted", file: "control/tools/hosting.ts", from: "Object.keys(registrant(h.DOMAIN_REGISTRANT)?.agreements ?? {})", to: "[]", tests: Q },
	{ name: "L156: a launch step's plan keeps the session's own variables", file: RECORDS, from: "const full = planned(c, body, of);", to: "const full = { ok: true as const, body: withIds(body, c.by.entity, of) };", tests: R },
	{ name: "L156: a change plan keeps the session's own variables", file: RECORDS, from: "const plan = planned(c, c.x.plan, c.business);", to: "const plan = { ok: true as const, body: withIds(c.x.plan, c.by.entity, c.business) };", tests: R },
	{ name: "a change plan must name the company", file: RECORDS, from: "? { entity, business, ...body } : body);", to: "? { business, ...body } : body);", tests: R },
	{ name: "a change plan's own company is replaced, not judged", file: RECORDS, from: "? { entity, business, ...body } : body);", to: "? { ...body, entity, business } : body);", tests: R },
	{ name: "a launch plan must name its venture", file: SERVER, from: "{ business: await businessOf(run.role), ...rec.plan }", to: "{ ...rec.plan }", tests: DL },
	{ name: "a refused launch plan names no step", file: SERVER, from: "(p.step ? `${p.step}: ${p.code}` : p.code)", to: "p.code", tests: DL },
	{ name: "q1: any role answers a question", file: CONSULT, from: "return q.asked_to === x.by ? { ok: true, q } : refuse(", to: "return x.by ? { ok: true, q } : refuse(", tests: C },
	{ name: "q2: a role asks itself", file: CONSULT, from: "if (asked === x.by && !specialty)", to: "if (asked === x.by && specialty)", tests: C },
	{ name: "q3: a task asks without end", file: CONSULT, from: "if (open >= x.max)", to: "if (open > x.max + 99)", tests: C },
	{ name: "q4: a question joins another venture's case", file: CONSULT, from: "if (!k || (me.business && k.business !== me.business))", to: "if (!k)", tests: C },
	{ name: "q5: a question joins a decided case", file: CONSULT, from: 'if (k.state === "decided")', to: 'if (k.state === "none")', tests: C },
	{ name: "q6: a question past its due time stays where it is", file: CONSULT, from: "and owner_exception is null and due_at <= $2 order by", to: "and owner_exception is null and due_at < $2::timestamptz - interval '9 days' order by", tests: C },
	{ name: "q7: a question comes back to the role that asked it", file: CONSULT, from: "if (!to || to === q.asked_by) {", to: "if (!to) {", tests: C },
	{ name: "q8: the owner's question goes on past the owner", file: CONSULT, from: "and lapsed_at is null and owner_exception is null and due_at", to: "and lapsed_at is null and due_at", and: [["if (q && !q.owner_exception && q.due_at", "if (q && q.due_at"]], tests: C },
	{ name: "q9: the owner clears a question with no answer", file: CONSULT, from: 'if (x.answer === undefined) return "answer_missing";', to: "if (x.answer === undefined) return null;", tests: C },
	{ name: "w1: a blocked task stays open", file: WAIT, from: "await c.query(\"update task set state = 'waiting' where id = $1\", [x.task]);", to: "", tests: C },
	{ name: "w2: a task waits on what is settled", file: WAIT, from: "if (done) return {", to: "if (done && x.max < 0) return {", tests: C },
	{ name: "w3: a task waits without end", file: WAIT, from: "if (waits >= x.max)", to: "if (waits > x.max + 9)", tests: C },
	{ name: "w4: a task opens again on its first settled record", file: WAIT, from: 'if (t.state === "waiting" && !(await c.query("select from task_wait where task = $1 and ended_at is null", [task])).rowCount)', to: 'if (t.state === "waiting")', tests: C },
	{ name: "w5: a wait outlives its limit", file: WAIT, from: "if (done || w.since.getTime() <= old)", to: "if (done)", tests: C },
	{ name: "w6: a run waits after its result", file: WAIT, from: "if (filed.rowCount) return", to: "if (filed.rowCount && x.max < 0) return", tests: C },
	{ name: "w7: a blocked run counts as an attempt", file: "control/tasks/due.ts", from: "where r.task = t.id and not ${BLOCKED} and", to: "where r.task = t.id and (true or ${BLOCKED}) and", tests: C },
	{ name: "w8: a run goes on after it blocked its task", file: SERVER, from: 'if ((await db.query("select from task_wait where run = $1", [run.id])).rowCount) return refuse(', to: 'if ((await db.query("select from task_wait where run = $1 and false", [run.id])).rowCount) return refuse(', tests: C },
	// L130: a returned request sent again (decide.db.test.ts).
	{ name: "s1: a role sends another role's returned request again", file: SERVER, from: "where q.id = $1 and q.requester = $2 and q.state", to: "where q.id = $1 and $2::text is not null and q.state", tests: D },
	{ name: "s2: a request that still waits is sent again", file: SERVER, from: "and q.state = 'returned' and q.action ->> 'kind' = $3", to: "and q.action ->> 'kind' = $3", tests: D },
	{ name: "s3: a returned request is sent again twice", file: SERVER, from: " and not exists (select from action_request x where x.resubmits = q.id)", to: "", tests: D },
	{ name: "s4: a returned request comes back as another kind", file: SERVER, from: "and q.action ->> 'kind' = $3 and", to: "and $3::text is not null and", tests: D },
	{ name: "s5: a resubmission does not carry its count of returns", file: SERVER, from: "draft, at, ...(resubmits ? { resubmits } : {}) });", to: "draft, at });", tests: D },
	// L60: a draft names the lead the customer sent from the new address, never the address, and control reads the lead's
	// sender from an inbound message of the business, which the action binds as a reply binds its lead.
	{ name: "c1: a draft may name the new address", file: ACTION, from: '"customer.change_contact": { ...business, customer: text, lead: text },', to: '"customer.change_contact": { ...business, customer: text, lead: text, address: optional(text) },' },
	{ name: "c19: a contact change takes another business's lead", file: AUTHORITY, from: 'where business = $1 and graph_id = $2 and from_address is not null", [d.business, d.lead]', to: 'where $1::text is not null and graph_id = $2 and from_address is not null", [d.business, d.lead]' },
	{ name: "c20: the action does not bind its lead's message", file: AUTHORITY, from: "return { ...d, thread, requested:", to: "return { ...d, requested:" },
	// L53: the action holds no address. It binds the contact_request row control wrote, which only a resolved draft writes.
	{ name: "c2: the resolved action holds the new address", file: AUTHORITY, from: "return { ...d, thread, requested:", to: "return { ...d, address, thread, requested:" },
	{ name: "c11: a refused draft writes its contact_request row", file: AUTHORITY, from: 'if (now.address === address) return refuse("no_change");', to: 'await one(pool, "insert into contact_request (business, customer, address, recorded_at) values ($1, $2, $3, $4)", [d.business, d.customer, address, at]);\n\t\tif (now.address === address) return refuse("no_change");' },
	// L58: the row is written in the transaction that records its request, which checks the draft again, and nowhere else.
	{ name: "c16: the contact_request row is written outside its request's transaction", file: AUTHORITY, from: 'into ? await one(into, "insert into contact_request', to: 'into ? await one(pool, "insert into contact_request' },
	{ name: "c17: resolving a draft for routing writes its contact_request row", file: AUTHORITY, from: "return resolveContactChange(d, at, null);", to: "return resolveContactChange(d, at, pool as never);" },
	{ name: "c18: the transaction that records a contact change does not resolve it again", file: AUTHORITY, from: ': d.kind === "customer.change_contact" ? resolveContactChange(d, r.at, c) : action', to: ": action" },
	{ name: "c3: the link goes to the latest contact, pending or not", file: AUTHORITY, from: "sha256: recipientSha256(String(confirmed.address))", to: "sha256: recipientSha256(String(now.address))" },
	// Only the role the spec names starts it.
	{ name: "c4: a support worker may request a contact change", file: "core/authority/kinds.ts", from: 'REQUESTERS: Partial<Record<ActionKind, readonly RoleTitle[]>> = { "customer.change_contact": ["compliance"] }', to: 'REQUESTERS: Partial<Record<ActionKind, readonly RoleTitle[]>> = { "customer.change_contact": ["compliance", "worker"] }' },
	{ name: "c5: authority asks nobody's title before a request", file: AUTHORITY, from: 'if (!(REQUESTERS[d.kind] ?? [requester]).includes(requester)) return { ok: false, reason: "not_requester" };', to: "" },
	{ name: "c6: a change to the latest address is accepted", file: AUTHORITY, from: 'if (now.address === address) return refuse("no_change");', to: "" },
	// The approval reaches recordContact, and lands only with it.
	{ name: "c7: an approval lands without the apply registered", file: AUTHORITY, from: '["staffing.request", "customer.change_contact", ', to: '["staffing.request", ' },
	{ name: "c8: the apply records nothing", file: CONTACT, from: "const contact = await recordContact(decisionPool(c), { business: a.business, customer: a.customer, address, at: d.at });", to: "const contact = { address, state: \"pending\", confirmation_sha256: \"\" };" },
	// L53: the apply records the address of the row the action binds, only while it hashes to the approved one, and its
	// answer to the approver's run names no address.
	{ name: "c12: the apply records the customer's latest request, not the bound row", file: CONTACT, from: "where business = $1 and customer = $2 and seq = $3\", [a.business, a.customer, a.requested.seq]", to: "where business = $1 and customer = $2 order by seq desc limit 1\", [a.business, a.customer]" },
	{ name: "c13: the apply skips the hash check", file: CONTACT, from: 'if (recipientSha256(address) !== a.requested.sha256) return { ok: false, reason: "digest_mismatch" };', to: "" },
	{ name: "c14: the apply lands with its row gone", file: CONTACT, from: 'if (!asked) return { ok: false, reason: "not_filed" };\n\t\tconst address = String(asked.address);', to: 'const address = String(asked?.address ?? a.customer);\n\t\tif (!asked) return { ok: true, value: {} };' },
	{ name: "c15: the approval's answer names the address", file: CONTACT, from: "value: { contact: { state: contact.state, confirmation_sha256: contact.confirmation_sha256 } }", to: "value: { contact }" },
	// The confirmation mail is the pending contact's own body.
	{ name: "c9: a mail with no body goes to a customer with no pending contact", file: "control/tools/server.ts", from: 'if (latest?.state !== "pending") return refuse("bad_input", "a mail.send carries its drafted body");', to: "" },
	// Only confirmEndpoint confirms.
	{ name: "c10: the confirm route answers without confirmEndpoint", file: CONTACT, from: "confirmEndpoint(cfg.pool, cfg.linkKey, req, at)", to: 'Promise.resolve({ status: 200, contentType: "text/plain; charset=utf-8", body: "confirmed" })' },
	// PR-17: propose_claim goes through the brain publisher as the run's role, which sets the status; the agent cannot.
	{ name: "p1: propose_claim takes fields a claim does not hold", file: "control/tools/server.ts", from: "const bad = Object.keys(i).find((k) => !strings.includes(k) && !optional.includes(k)) ?? strings", to: "const bad = strings" },
	{ name: "p2: propose_claim proposes as the CEO whatever role calls", file: "control/tools/server.ts", from: "brain.propose({ role: run.role, draft: i as unknown as Draft, at }, { db, onRollback })", to: "brain.propose({ role: (await db.query(\"select id from role where name = 'ceo'\")).rows[0].id, draft: i as unknown as Draft, at }, { db, onRollback })" },
	// PR-17 D: the claim lands in the call's transaction, after its agent.tool_called row, or not at all (G-70).
	{ name: "p3: propose_claim's claim commits before the call's record", file: SERVER, from: "return async (db, onRollback) => {\n\t\t\t\t\tconst r = await brain.propose({ role: run.role, draft: i as unknown as Draft, at }, { db, onRollback });", to: "const early = await brain.propose({ role: run.role, draft: i as unknown as Draft, at });\n\t\t\t\treturn async () => {\n\t\t\t\t\tconst r = early;" },
	{ name: "p4: a call that does not commit undoes nothing outside the database", file: SERVER, from: "for (const f of undo) await f(sent).catch(() => {});", to: "" },
	// PR-17 G: a call whose COMMIT failed may have committed, so its undo is told, and looks on a connection of its own.
	{ name: "p5: an undo after a failed COMMIT is told the call never sent it", file: SERVER, from: "await f(sent).catch(", to: "await f(false).catch(" },
	{ name: "p6: a call holds its connection while its undos run after its COMMIT", file: SERVER, from: "\t\t\t} finally {\n\t\t\t\tdb.release();\n\t\t\t}\n\t\t} catch (e) {\n\t\t\tfor (const f of undo) await f(sent).catch(() => {});\n\t\t\tthrow e;\n\t\t}", to: "\t\t\t} finally {\n\t\t\t\tif (!sent) db.release();\n\t\t\t}\n\t\t} catch (e) {\n\t\t\tfor (const f of undo) await f(sent).catch(() => {});\n\t\t\tthrow e;\n\t\t} finally {\n\t\t\tif (sent) db.release();\n\t\t}" },
	// L131: the inbox's view and its two submits.
	{ name: "n1: Compliance answers another venture's cases", file: "control/compliance/country.ts", from: "($3::text is null or c.business = $3)", to: "($3::text is null or true)", tests: ["records.db.test.ts"] },
	{ name: "n2: a refund of cases runs with no venture named", file: RECORDS, from: "if (!business) return refuse(\"no_venture\", \"your task names no venture: its inbox task does\");", to: "", tests: ["records.db.test.ts"] },
	{ name: "n3: a role other than the GM starts a teardown", file: RECORDS, from: "\"provisioning.teardown\": {\n\t\tby: [\"gm\"],", to: "\"provisioning.teardown\": {\n\t\tby: ANYONE,", tests: ["records.db.test.ts"] },
	// PR-17: QA's release check and the GM's provisioning plan reach their owners as the run's own role and venture.
	{ name: "d1: a release check from an entity-wide role goes through", file: SERVER, from: 'if (!business) return refuse("not_venture_role", "a release check comes from a venture\'s QA");', to: "" },
	{ name: "d2: a release check of any decision passes", file: SERVER, from: 'passed: d.outcome === "pass"', to: "passed: true" },
	{ name: "d3: a provisioning plan is accepted as the CEO's", file: SERVER, from: "accept({ by: run.role, plan, at }, db)", to: "accept({ by: run.role.replace(/./, \"x\") as RoleId, plan, at }, db)" },
	{ name: "d4: a provisioning plan has no path behind submit", file: SERVER, from: 'if (rec.kind === "provisioning.plan") {', to: 'if (rec.kind === "provisioning.none") {' },
	// PR-17 E: QA's release check lands in the call's transaction, after its agent.tool_called row, or not at all (G-70).
	{ name: "d5: a release check commits before the call's record", file: SERVER, from: "return async (db) => {\n\t\t\t\t\t\tconst r = await delivery.checkPreview(check, db);", to: "const early = await delivery.checkPreview(check);\n\t\t\t\t\treturn async () => {\n\t\t\t\t\t\tconst r = early;" },
	{ name: "d6: a release check in a call commits on a connection of its own", file: "control/delivery/release.ts", from: "const c = db ?? (await pool.connect());", to: "db = undefined;\n\t\tconst c = await pool.connect();" },
	// PR-17: `decide` on a hold's id releases it as the run's role (spec 06), so the Controller's playbook can end.
	// PR-17 C2: the tool list an agent's MCP client reads, and the one control's /tool checks a call's name against.
	{ name: "t1: a tool outside the agent tools passes as one", file: TOOLS, from: "v is ToolName => TOOL_NAMES.includes(v as ToolName);", to: 'v is ToolName => typeof v === "string";' },
	{ name: "t2: propose_claim's schema leaves out a field control requires", file: TOOLS, from: '"source", "observed_at", "confidence", "review_by", "body"],', to: '"source", "observed_at", "confidence", "body"],' },
	{ name: "t3: propose_claim's schema offers the status control sets", file: TOOLS, from: "\t\t\t\towner: { type: \"string\" },\n", to: "\t\t\t\towner: { type: \"string\" },\n\t\t\t\tstatus: { type: \"string\" },\n" },
	// PR-17 D: submit's description names exactly the record kinds control's submit takes.
	{ name: "t4: submit's description leaves out a record kind control takes", file: TOOLS, from: "own rules: kind provisioning.plan, the GM's launch provisioning plan for its own venture, with field plan, whose shape the GM's records view gives; control refuses a plan that fails its checks, naming each step and its problem. And kind provisioning.configured", to: "own rules: kind provisioning.configured" },
	{ name: "t5: submit takes a record kind its description does not name", file: SERVER, from: 'if (!isSubmitKind(rec.kind)) return refuse("unknown_kind", "no record has that kind: the query view records lists the kinds your role may submit");', to: "" },
	{ name: "t6: control's submit takes a kind the description does not name", file: TOOLS, from: "...(Object.keys(TICKET_MOVES) as TicketMove[])] as const;", to: '...(Object.keys(TICKET_MOVES) as TicketMove[]), "task"] as const;' },
	// B1 (G-43): a launch_test row only for an area whose named event on the log shows it, from the venture's GM.
	{ name: "l1: checkout takes a sale at another business's connector", file: LAUNCH, from: "and p.business = ${business} and c.business = ${business}`,", to: "and p.business = ${business}`," },
	{ name: "l2: refund takes a refund of any charge", file: LAUNCH, from: "return row?.action?.charge === sale.charge ? null", to: "return row ? null" },
	{ name: "l3: fulfillment takes a mail sent before the charge", file: LAUNCH, from: " && sent.at.getTime() > sale.occurred_at.getTime()", to: "" },
	{ name: "l4: fulfillment takes a mail to anyone", file: LAUNCH, from: "to?.customer === sale.customer && ", to: "" },
	{ name: "l5: support takes a rejected mail.inbound task", file: LAUNCH, from: "and (e.payload ->> 'accepted')::boolean ", to: "" },
	{ name: "l6: one failing area leaves the others recorded", file: LAUNCH, from: "if (problems.length) return { ok: false, problems };", to: "" },
	{ name: "l7: a venture's worker records launch tests", file: SERVER, from: "where id = $1 and name = 'gm' and business is not null", to: "where id = $1 and business is not null" },
	{ name: "l8: a launch test is recorded without launch.tested", file: LAUNCH, from: "if (r.rowCount)\n", to: "if (false)\n" },
	{ name: "l9: an area named again fails the call", file: LAUNCH, from: " on conflict (business, area) do nothing", to: "" },
	// L24: the GM's launch_tests view lists exactly what launch.tests accepts, only to the venture's GM.
	{ name: "lv1: anyone reads a venture's launch_tests view", file: SERVER, from: 'if (!business) return refuse("not_gm", "a venture\'s GM reads its launch tests");', to: "" },
	{ name: "lv2: the view lists candidates for an area on file", file: LAUNCH, from: "on.has(area) ? [] :", to: "false ? [] :" },
	{ name: "lv3: the view lists events that do not pair with the sale", file: LAUNCH, from: ".filter((r) => CHECKS[area](r, sale) === null)", to: "" },
	{ name: "lv4: the view pairs with the latest sale", file: LAUNCH, from: 'order by p.occurred_at, e.id collate "C" limit 1', to: 'order by p.occurred_at desc, e.id collate "C" limit 1' },
	{ name: "pc1: a configure step's report reaches configured without its sender", file: SERVER, from: "...(sender ? { sender: { email: sender.email as string, name: sender.name as string } } : {})", to: "...{}" },
	{ name: "h1: decide answers a hold's id as no action request", file: "control/tools/server.ts", from: 'if (typeof i.request === "string" && i.request.startsWith("hold_")) {', to: "if (false) {" },
	{ name: "h2: decide releases a hold as the Controller whatever role calls", file: "control/tools/server.ts", from: "authority.releaseHold({ hold: i.request as HoldId, by: run.role, at }, db)", to: "authority.releaseHold({ hold: i.request as HoldId, by: (await db.query(\"select id from role where name = 'controller'\")).rows[0].id, at }, db)" },
	// L41: a mail.send's purpose, under the digest. Only a campaign asks the launch gate.
	{ name: "L41p1: a mail.send draft has no purpose", file: ACTION, from: '		purpose: optional(either(oneOf(["campaign"]), object({ transactional: either(object({ order: text }), object({ charge: text })) }))),\n', to: "" },
	{ name: "L41p2: a transactional message asks the launch gate too", file: AUTHORITY, from: "if (!confirmation && !sale && (!cfg.launch", to: "if (!confirmation && (!cfg.launch" },
	{ name: "L41p3: a transactional message may name another customer's sale", file: AUTHORITY, from: "and customer = $3 and type = 'charge.succeeded'", to: "and $3::text is not null and type = 'charge.succeeded'" },
	{ name: "L41p4: a reply may name a purpose", file: AUTHORITY, from: 'if (d.purpose !== undefined) return refuse("purpose_on_reply");', to: "" },
	// L63: Compliance's contact change task answers no message of its own, so read_message reads the lead its input
	// names, of the task's own business only.
	{ name: "L63r1: read_message reads no lead a task's input names", file: SERVER, from: " ??\n\t\t\t\t\t\t(await db.query(`select m.business, m.graph_id", to: ";\n\t\t\t\t\t\tvoid (await db.query(`select m.business, m.graph_id" },
	{ name: "L63r2: read_message reads an input's lead of another business", file: SERVER, from: "join mail_message m on m.business = t.business and m.graph_id = t.input ->> 'lead'", to: "join mail_message m on m.graph_id = t.input ->> 'lead'" },
	// L65: the approval opens Compliance's confirmation task for the customer, in the decision's transaction, or lands not.
	{ name: "L65c1: the approval opens no confirmation task", file: CONTACT, from: "const opened = await cfg.open(", to: "const opened = { ok: true } || await cfg.open(" },
	{ name: "L65c2: the confirmation task opens outside the decision's transaction", file: CONTACT, from: "+ DAY_MS).toISOString() }, c);", to: "+ DAY_MS).toISOString() });" },
	{ name: "L65c3: the confirmation task goes to the CEO", file: CONTACT, from: `name = 'compliance'")).rows[0]?.id;`, to: `name = 'ceo'")).rows[0]?.id;` },
	{ name: "L65c4: a refused confirmation task lands the approval", file: CONTACT, from: 'if (!opened.ok) return { ok: false, reason: "confirmation_refused" };', to: 'if (!opened.ok && false) return { ok: false, reason: "confirmation_refused" };' },
	// B2 (L117 F2): a role's task.plan opens a planned task, created by the role, with the key result it cites (G-53).
	{ name: "B2t1: task.plan skips the key result", file: SERVER, from: ", ...(key_result === undefined ? {} : { key_result })", to: "" },
	{ name: "B2t2: task.plan opens its task as control's own work, which cites no key result", file: SERVER, from: "creator: run.role, input,", to: "creator: null, input," },
	// B4a (L117 F2): a role's ticket.<event> is delivery's move with the role as its actor, and may() decides who (G-54).
	{ name: "B4k1: a ticket event skips may()", file: DELIVERY, from: "const no = may(e, t, by, check);", to: "const no = null;" },
	{ name: "B4k2: a ticket move is made as control, not as the calling role", file: SERVER, from: "const move = { ...rec, entity: run.entity, by: run.role, at };", to: "const move = { ...rec, entity: run.entity, by: null, at };" },
	{ name: "B4k3: a role's ship is recorded as control's", file: DELIVERY, from: 'move("ship", { by: null, ...x }', to: 'move("ship", { ...x, by: null }' },
	{ name: "B4k4: a duplicate's original is left to the database, so a refused call loses its record", file: DELIVERY, from: 'if (!(await c.query("select from ticket where id = $1 and business = $2", [x.of, t.business])).rowCount) throw', to: "if (false) throw" },
	// L121: the Controller alone reads and clears the bank lines in suspense, and a refused clearing leaves nothing of it.
	{ name: "s1: a role other than the Controller reads the suspense view", file: SERVER, from: 'if (!(await isController(as.role))) return refuse("not_controller", "the Controller reads suspense");', to: "" },
	{ name: "s2: a role other than the Controller reaches a clearing", file: SERVER, from: 'if (!(await isController(run.role))) return refuse("not_controller", "only the Controller clears a suspense item");', to: "" },
	{ name: "s3: a refused clearing keeps what it wrote", file: "control/ledger/suspense.ts", from: 'await db.query("rollback to savepoint clear_suspense");', to: "" },
	{ name: "s4: a clearing takes an account the chart does not have", file: "control/ledger/suspense.ts", from: 'if (!isAccountCode(x.account)) return { ok: false, reason: "unknown_account", message: `the account is one of ${Object.keys(CHART).join(", ")}` };', to: "" },
	{ name: "s5: the suspense view leaves out the owner's answer on the deposit", file: "control/ledger/suspense.ts", from: '?.["O-1"]?.answer', to: '?.["O-2"]?.answer' },
	// L126: the table of records and decisions (records.ts), and the pool that joins an operation to the call (joined.ts).
	{ name: "r1: a record is filed whatever the run's title", file: RECORDS, tests: R, from: "return r.by.includes(t) ? run(by, db, onRollback, at, r, kind, x, null) : no(", to: "return true ? run(by, db, onRollback, at, r, kind, x, null) : no(" },
	{ name: "r2: a decision takes a row of another title", file: RECORDS, tests: R, from: "const mine = rows.filter((r) => r.by.includes(t));", to: "const mine = rows;" },
	{ name: "r3: a field the record does not hold passes", file: RECORDS, tests: R, from: "return bad.length ? Promise.resolve(no(\"bad_input\", `${what}: ${bad.join(\"; \")}`)) : call(", to: "return bad.some((b) => !b.endsWith(\"is not a field\")) ? Promise.resolve(no(\"bad_input\", `${what}: ${bad.join(\"; \")}`)) : call(" },
	{ name: "r4: an operation writes outside the call's transaction", file: RECORDS, tests: R, from: "return cfg.joined.within(db, async () => {", to: "return (async () => {" , and: [["\t\t\treturn no(reason, `control refused ${what}: ${why ? `${reason} (${why})` : reason}`);\n\t\t});", "\t\t\treturn no(reason, `control refused ${what}: ${why ? `${reason} (${why})` : reason}`);\n\t\t})();"]] },
	{ name: "r5: a GM files for a venture of another GM", file: RECORDS, tests: R, from: "return asked === undefined || asked === c.business ? { ok: true, business: c.business } : refuse(\"not_your_venture\");", to: "return { ok: true, business: asked ?? c.business };" },
	{ name: "r6: a pitch is challenged with no evidence on file", file: RECORDS, tests: R, from: "where run = $1 and kind = 'challenge.evidence'\", [c.by.id]", to: "where $1::text is not null\", [c.by.id]" },
	{ name: "r7: an envelope move drops its reason", file: "control/treasury/treasury.ts", tests: R, from: "run(e, null, { reason }, async (tx)", to: "run(e, null, {}, async (tx)" },
	{ name: "r8: the Controller places a compliance hold", file: RECORDS, tests: R, from: "class: (await title(c)) === \"compliance\" ? \"compliance\" : \"treasury\"", to: "class: \"compliance\"" },
	{ name: "r9: a hold's scope names parts it does not take", file: RECORDS, tests: R, from: "if (given.sort().join() !== takes.sort().join()) return refuse(", to: "if (takes.some((k) => !given.includes(k))) return refuse(" },
	{ name: "r10: a role releases another role's transcript hold", file: RECORDS, tests: R, from: "and h.actor like $4 || '@%'", to: "and $4::text is not null" },
	{ name: "r11: a released transcript hold is released again", file: RECORDS, tests: R, from: "\n\t\t\t\tand not exists (select from event x where x.type = 'transcript.released' and x.payload ->> 'run' = $2 and x.payload ->> 'hold' = $3)`", to: "`" },
	{ name: "L137: a role cites a run in a closed record", file: RECORDS, tests: R, from: "if (!(await citable(pool(c), c.by.entity, cites, c.by.role))) return refuse(", to: "if (!(await citable(pool(c), c.by.entity, cites, c.by.role)) && !c.x.reason) return refuse(" },
	{ name: "L137: the reviewer cites a run in Compliance's case", file: RECORDS, tests: R, from: "if (!CITING[await title(c)]?.includes(cites.type)) return refuse(", to: "if (!CITING[await title(c)]?.length) return refuse(" },
	{ name: "L137: a citation's hold names no record, so it never ends", file: RECORDS, tests: R, from: "reason: c.x.reason, ...(cites ? { cites } : {}) }", to: "reason: c.x.reason }" },
	{ name: "L137: a decided case keeps its hold", file: "audit/transcripts.ts", tests: R, from: "for (const r of closed.rows) await recordRelease(", to: "for (const r of closed.rows.slice(0, 0)) await recordRelease(" },
	{ name: "L137: a reopened case holds nothing", file: "audit/transcripts.ts", tests: R, from: "for (const r of reopened.rows) await recordHold(", to: "for (const r of reopened.rows.slice(0, 0)) await recordHold(" },
	{ name: "L137: a review opens a transcript as the role it reviews", file: VIEW, tests: Q, from: "{ role: v.caller.role }, run, reason)", to: "{ role: v.as.role }, run, reason)" },
	{ name: "L137: a transcript's part names no next one", file: VIEW, tests: Q, from: "next: end < r.text.length ? end : null", to: "next: null" },
	{ name: "r12: an owner exception's deadline has passed", file: RECORDS, tests: R, from: "if (Date.parse(c.x.deadline) <= Date.parse(c.at)) return refuse(\"past_deadline\");", to: "" },
	{ name: "r13: a role verifies the move it proposed", file: RECORDS, tests: R, from: "if (p.by === c.by.role) return refuse(\"own_proposal\");", to: "" },
	{ name: "r14: a move is verified with no proposal", file: RECORDS, tests: R, from: "if (!p) return refuse(\"not_proposed\");", to: "if (!p) return refuse(\"unknown_business\");" },
	{ name: "r15: the CEO never stands in as a venture's director", file: RECORDS, tests: R, from: "by: [...signersOf(1), \"ceo\"],", to: "by: signersOf(1)," },
	{ name: "r16: a library version names no task that made it", file: RECORDS, tests: R, from: "provenance: { task: c.by.task, from }", to: "provenance: { task: null, from }" },
	{ name: "r17: a server with no records files one", file: SERVER, tests: R, from: "if (!records || records.entity !== run.entity) return refuse(\"unavailable\", \"control serves no such record here\");", to: "if (!records || records.entity !== run.entity) return refuse(\"unknown_kind\", \"\");" },
	{ name: "r18: the owner's exception names no task", file: RECORDS, tests: R, from: "act: c.x.act, task: c.by.task });", to: "act: c.x.act });" },
	// L125 and L126: a report is checked against its type's schema, and files the record control keeps, once, whole and on
	// its task's own idea.
	{ name: "f1: a result that breaks its schema is attached", file: RECORDS, tests: P, from: 'if (bad) return no("bad_report", bad);', to: "" },
	{ name: "f2: a refused filing's report is attached", file: SERVER, tests: P, from: "if (filed && !filed.ok) return filed;", to: "" },
	{ name: "f3: a report files the cards before the one refused", file: RECORDS, tests: P, from: "await inTx(c, async () => {\n\t\tfor (const [n, x] of xs.entries()) {", to: "await (async (f: () => Promise<void>) => f())(async () => {\n\t\tfor (const [n, x] of xs.entries()) {" },
	{ name: "f4: a run files its result twice", file: RECORDS, tests: P, from: "where run = $1 and kind = $2\", [by.id, kind])).rowCount)", to: "where run = $1 and kind = $2\", [by.id, kind])).rowCount && false)" },
	{ name: "f5: a run files a record on another task's idea", file: RECORDS, tests: P, from: "if (other) return no(", to: "if (other && false) return no(" },
	{ name: "f6: the capital memo cites whatever review the draft reads", file: RECORDS, tests: P, from: 'review: c.x.treasury_review === "none" ? null : c.x.treasury_review }', to: "review: null }" },
	{ name: "j1: an operation's rollback keeps what it wrote", file: JOINED, tests: J, from: "await send(`rollback to savepoint ${name}`);", to: "" },
	{ name: "j2: an operation's commit commits the call", file: JOINED, tests: J, from: "const r = await send(`release savepoint ${name}`);", to: "const r = await send(\"commit\");" },
	{ name: "j3: work left running past its call reaches the connection", file: JOINED, tests: J, from: "if (!call.open) return Promise.reject(new Error(\"the tool call this work belongs to has ended\"));", to: "" },
	{ name: "j4: an operation commits what it did not begin", file: JOINED, tests: J, from: "if (verb === \"commit\") throw new Error(\"an operation committed a transaction it did not begin\");", to: "" },
	{ name: "j5: a read inside a call goes to another connection", file: JOINED, tests: J, from: "return call ? query(call)(...a) : (pool.query", to: "return false ? query(call!)(...a) : (pool.query" },
	// L125: each view answers from the run's own task and role, and a review reads as the author it judges (views.ts).
	{ name: "q1: a role reads a view that is not its own", file: VIEW, tests: Q, from: "if (x.by !== \"any\" && !x.by.includes(view === \"reviewed\" ? own : role.name)) return", to: "if (x.by.length < 0) return" },
	{ name: "q2: a role reads a business outside its scope", file: VIEW, tests: Q, from: "if (may && !may.includes(asked)) return", to: "if (may && !may.includes(asked) && may.length > 9) return" },
	{ name: "q3: a director reads every venture", file: VIEW, tests: Q, from: "const WIDE: readonly RoleTitle[] = [\"owner\",", to: "const WIDE: readonly RoleTitle[] = [\"owner\", \"director\"," },
	{ name: "q4: a role reads another entity's business", file: VIEW, tests: Q, from: "select from business where id = $1 and entity = $2\"", to: "select from business where id = $1 and $2::text is not null\"" },
	{ name: "q5: a review reads as the reviewer", file: VIEW, tests: Q, from: "return of ?? run;", to: "return of && false ? of : run;" },
	{ name: "q6: a check's findings carry no label", file: VIEW, tests: Q, from: "findings: untrusted(c.findings)", to: "findings: c.findings" },
	{ name: "q7: a venture's worker reads the ideas", file: VIEW, tests: Q, from: "department = 'research'\", [v.as.role]", to: "department is not null or role = $1\", [v.as.role]" },
	{ name: "q8: a role reads another venture's library item", file: VIEW, tests: Q, from: "and (business is null or $3::text[] is null or business = any ($3))", to: "and ($3::text[] is null or true)" },
	{ name: "q9: a library search names no run", file: VIEW, tests: Q, from: "query: search, adapt, run: v.caller.id }", to: "query: search, adapt }" },
	{ name: "q10: the brain is asked as the reviewed author", file: VIEW, tests: Q, from: "const role = v.caller.role;", to: "const role = v.as.role;" },
	{ name: "q11: a GM reads another venture's waiting requests", file: VIEW, tests: Q, from: "and ($3::text[] is null or q.action ->> 'business' = any ($3)) order by q.action", to: "and ($3::text[] is null or true) order by q.action" },
	{ name: "q12: a role reads a subscription it does not answer for", file: VIEW, tests: Q, from: "or $4::text[] is null or s.business = any ($4) or s.id = $5)", to: "or $4::text[] is null or true or s.id = $5)" },
	{ name: "q13: a role reads another venture's change plan", file: VIEW, tests: Q, from: "($3::text[] is null or p.business = any ($3) or p.requester = $4)", to: "($3::text[] is null or true or p.requester = $4)" },
	{ name: "q14: a role reads another venture's compliance case", file: VIEW, tests: Q, from: "($3::text[] is null or c.business = any ($3)) order by o.seq", to: "($3::text[] is null or true) order by o.seq" },
	{ name: "q15: a close counts entries after its month", file: VIEW, tests: Q, from: "where j.entity = $1 and j.effective_on < $2::date + interval '1 month' group by", to: "where j.entity = $1 and $2::date is not null group by" },
	{ name: "q16: a manager's turns of another month count", file: VIEW, tests: Q, from: "and t.ended_at >= $2 and t.ended_at < $3 order by", to: "and $2::timestamptz < $3::timestamptz order by" },
	{ name: "q17: a call may name a field its view does not take", file: VIEW, tests: Q, from: "if (extra) return no(", to: "if (extra && false) return no(" },
	{ name: "q18: an effect shows the calls of other connectors", file: VIEW, tests: Q, from: "type = 'provider.called' and payload ->> 'connector' = $1 and at", to: "type = 'provider.called' and $1::text is not null and at" },
	{ name: "q19: a task's effect is any of the entity's", file: VIEW, tests: Q, from: "and payload ->> 'ref' = $2 and payload", to: "and $2::text is not null and payload" },
	{ name: "q20: a release task reads another venture's request", file: VIEW, tests: Q, from: " and action ->> 'business' = $2\", [v.task.input.request, b]", to: " and $2::text is not null\", [v.task.input.request, b]" },
	{ name: "q21: a hire's allowance shows none of it used", file: VIEW, tests: Q, from: "- coalesce((select sum(w.allowance_bps)", to: "- 0 * coalesce((select sum(w.allowance_bps)" },
	{ name: "q22: a review reads its own ticket view", file: SERVER, tests: Q, from: "const ticket = await ticketView(db, as);", to: "const ticket = await ticketView(db, run);" },
	// L126: decide on a routed request passes it up, cites claims, and finds the recorded challenge (decide.db.test.ts).
	{ name: "e1: decide passes no request up", file: SERVER, tests: D, from: 'if (typeof d === "object" && d?.outcome === "escalated") {', to: "if (false as boolean) {" },
	{ name: "e2: a request is passed up beside other fields", file: SERVER, tests: D, from: "if (Object.keys(d).length !== 1 || cites.length) return refuse(", to: "if (cites.length) return refuse(" },
	{ name: "e3: a decision's citations are dropped", file: SERVER, tests: D, from: "outcome: i.decision as never, citations: cites,", to: "outcome: i.decision as never," },
	{ name: "e4: citations take any text", file: SERVER, tests: D, from: 'if (!Array.isArray(cites) || cites.some((c) => !parseId("memory_claim", c).ok)) return', to: "if (false) return" },
	{ name: "e5: a recorded challenge is not found", file: SERVER, tests: D, from: "...(challenger ? { challenger } : {}), at }, db);", to: "at }, db);" },
	// L140: a release check in decide's own shape.
	{ name: "L140: a release check with an unknown field is taken", file: SERVER, tests: ["delivery.db.test.ts"], from: ' || Object.keys(d).some((k) => !["outcome", "commit", "findings"].includes(k))', to: "" },
	// L141: a venture's container image, which no agent names.
	{ name: "L141: a preview may name an image", file: SERVER, tests: ["preview.db.test.ts"], from: '!["kind", "app", "commit"].includes(k)) || typeof rec.app', to: '!["kind", "app", "commit", "image"].includes(k)) || typeof rec.app' },
	{ name: "L141: an agent files a failed build's ticket", file: RECORDS, tests: R, from: ' && x !== "image_build"', to: "" },
	{ name: "L141: a build's log reads as ours", file: VIEW, tests: Q, from: "detail: b.detail === null ? null : untrusted(b.detail)", to: "detail: b.detail" },
	{ name: "L141: a release task reads its commit's first build", file: VIEW, tests: Q, from: "commit_sha = $2 order by id desc limit 1\", of).then((b)", to: "commit_sha = $2 order by id limit 1\", of).then((b)" },
	{ name: "L141: a release task reads another venture's build", file: VIEW, tests: Q, from: "from image_build where business = $1 and commit_sha = $2", to: "from image_build where $1::text is not null and commit_sha = $2" },
	// L139: a library version's files, submitted and read.
	{ name: "L139: an agent's own words pass as a legal template", file: RECORDS, tests: R, from: "(texts && k === \"text\")", to: "(true || (texts && k === \"text\"))" },
	{ name: "L139: a file outside the legal register is pinned", file: RECORDS, tests: R, from: "return unknown ? refuse(\"bad_input\",", to: "return unknown && !x.slug ? refuse(\"bad_input\"," },
	{ name: "L139: a legal page changed since its version is read as the one pinned", file: "control/library/library.ts", tests: Q, from: "return textSha(now) === sha ? now : null;", to: "return now;" },
	{ name: "L139: a version is read by a role that may not read its item", file: VIEW, tests: Q, from: "const may = await scope(v);\n\tconst head = await row(v, \"select id as item, kind,", to: "const may = v.ask.version === undefined ? await scope(v) : null;\n\tconst head = await row(v, \"select id as item, kind," },
	{ name: "L139: an unreachable GitLab reads as an item with no files", file: VIEW, tests: Q, from: "if (TAGGED.includes(head.kind) && !v.stored.files) return refuse(\"files_unavailable\", \"the internal GitLab does not answer now: ask again in a few minutes\");", to: "" },
	{ name: "L139: a version with no commit is asked of the executor", file: VIEW, tests: Q, from: " and v.commit_sha is not null\", [cfg.entity, String(ask.item)", to: "\", [cfg.entity, String(ask.item)" },
	// L138: incidents and one-off work.
	{ name: "i1: a ticket below S1 is an incident", file: RECORDS, from: 'if (i.severity !== "S1" && i.severity !== null)', to: 'if (i.severity === "none")', tests: R },
	{ name: "i2: a task type that never ran there takes an incident", file: RECORDS, from: 'and t.business is not distinct from $3 limit 1", [c.x.task_type', to: 'and ($3::text is null or true) limit 1", [c.x.task_type', tests: R },
	{ name: "i3: an incident is reviewed before it is settled", file: RECORDS, from: 'if (!i.settled) return refuse("incident_open"', to: 'if (!i) return refuse("incident_open"', tests: R },
	{ name: "i4: a role records another venture's incident", file: RECORDS, from: 'return c.business && r.business !== c.business ? refuse("not_your_venture")', to: 'return c.business && !r ? refuse("not_your_venture")', tests: R },
	{ name: "i5: one incident moves a task type twice", file: "control/tasks/tasks.ts", from: 'return refuse("already_recorded",', to: 'if (!before) return refuse("already_recorded",', tests: R },
	{ name: "i6: the review's finding is lost", file: "control/tasks/tasks.ts", from: "incident: e.ref, ...(finding ? { finding } : {}) });", to: "incident: e.ref });", tests: R },
	{ name: "i7: a retired worker gets one-off work", file: RECORDS, from: 'if (who.name === "worker" && !who.skill) return refuse("retired");', to: "", tests: R },
	{ name: "i8: one-off work runs under its planner's name", file: RECORDS, from: "creator: c.by.role, identity: skill, skill });", to: "creator: null, identity: skill, skill });", tests: R },
	// L143: what a research run reads of the public web.
	{ name: "L143: a run reads the web under the task type it reviews", file: VIEW, from: "const access = v.caller.id === v.as.id ? (v.cfg.registry.types.get(v.task.type)?.web ?? null) : null;", to: "const access = v.cfg.registry.types.get(v.task.type)?.web ?? null;", tests: Q },
	{ name: "L143: a call the view refuses still leaves for the web", file: VIEW, from: "(source === undefined) !== (search === undefined) || Object.keys(other).length || ", to: "(source === undefined) !== (search === undefined) || ", tests: Q },
	{ name: "L143: a run reads the web with no access of its task type", file: VIEW, from: "return access ? { ...none, web: await cfg.web({ ...asked.send, task: run.task, run: run.id, access }).catch(() => null) } : none;", to: "return { ...none, web: await cfg.web({ ...asked.send, task: run.task, run: run.id, access: access ?? { hosts: [], searches: [], reads: 1 } }).catch(() => null) };", tests: Q },
	{ name: "L143: another company's read is shown", file: VIEW, from: "select * from web_read where id = $1 and entity = $2\", [id, v.cfg.entity]", to: "select * from web_read where id = $1\", [id]", tests: Q },
	{ name: "L143: a page's words are not marked untrusted", file: VIEW, from: "page: untrusted({ title: r.title, text: r.body.slice(from, end), links: r.links })", to: "page: { value: { title: r.title, text: r.body.slice(from, end), links: r.links } }", tests: Q },
	{ name: "L143: a failed read says nothing of why", file: VIEW, from: "if (r.refusal) return refuse(`web_${r.refusal}`, `${r.detail} (${r.id})`);", to: "", tests: Q },
	{ name: "L143: the reads left never fall", file: VIEW, from: "reads_left: Math.max(0, access.reads - used)", to: "reads_left: access.reads", tests: Q },
	// L144: what an objective may measure, and what a route has left for the CEO to give.
	{ name: "L144: a metric shows another scope's reading", file: VIEW, from: "and business is not distinct from $2 order by metric, as_of desc", to: "and ($2::text is null or true) order by metric, as_of desc", tests: Q },
	{ name: "L144: a metric shows its oldest reading", file: VIEW, from: "order by metric, as_of desc, recorded_at desc\", [v.cfg.entity, v.business])", to: "order by metric, as_of, recorded_at\", [v.cfg.entity, v.business])", tests: Q },
	{ name: "L144: a lead reads what each route has left", file: VIEW, from: "...(wide ? { routes:", to: "...(v.title ? { routes:", tests: Q },
	{ name: "L144: a director's venture draws on the CEO's share twice", file: VIEW, from: "where s.entity = $1 and s.route = p.id and s.pool is null)", to: "where s.entity = $1 and s.route = p.id)", tests: Q },
	{ name: "L144: a removed account is offered as a route", file: VIEW, from: "from plan_account p where p.removed is null order by", to: "from plan_account p order by", tests: Q },
	{ name: "L145: Compliance allows a vendor's terms unread", file: "control/compliance/cases.ts", tests: R, from: ".facts.reason === VENDOR_TERMS && d.outcome", to: ".facts.reason === \"\" && d.outcome" },
	{ name: "L145: a blocked review owes the facts too", file: "control/compliance/cases.ts", tests: R, from: "=== VENDOR_TERMS && d.outcome !== \"block\" && !terms", to: "=== VENDOR_TERMS && !terms" },
	{ name: "L146: a GM proposes a connector as control", file: RECORDS, tests: R, from: "connectors.propose(db, { entity: c.by.entity, role: c.by.role, at: c.at }", to: "connectors.propose(db, { entity: c.by.entity, role: null, at: c.at }" },
	{ name: "L146: only the Platform lead revokes a connector", file: RECORDS, tests: R, from: "by: [\"platform_lead\", \"compliance\"],\n\t\t\tdoes: \"revoke", to: "by: [\"platform_lead\"],\n\t\t\tdoes: \"revoke" },
	{ name: "L148: a plan condition is lost on the way", file: RECORDS, tests: R, from: "...(unit_cents === undefined ? {} : { plan: { unit_cents, min_term_months } })", to: "" },
	{ name: "L148: half a plan condition is dropped unsaid", file: RECORDS, tests: R, from: "if ((unit_cents === undefined) !== (min_term_months === undefined)) return", to: "if (false) return" },
	{ name: "L149: a request the owner answered still waits", file: VIEW, tests: Q, from: "coalesce(a.payload -> 'owner_capital' ->> 'outcome', 'waiting') as state", to: "'waiting' as state" },
	{ name: "L151: any request that names a stored text's hash shows it", file: VIEW, tests: Q, from: "where q.action ->> 'kind' = 'mail.send' and m.sha256", to: "where m.sha256" },
	{ name: "L151: a message's text reads as the company's own words", file: VIEW, tests: Q, from: "message: untrusted(message) }", to: "message }" },
	{ name: "L151: the reviewer judges a message without its text", file: VIEW, tests: Q, from: "[v.as.task, v.as.role])).map(withMessage)", to: "[v.as.task, v.as.role])).map(({ message, ...r }: any) => r)" },
	{ name: "L151: a decider sees only the message's hash", file: VIEW, tests: Q, from: "waiting.map(withMessage)", to: "waiting.map(({ message, ...r }: any) => r)" },
	{ name: "L149: every item of the owner's is a request for cash", file: VIEW, tests: Q, from: " and e.payload ? 'owner_capital' and e.at", to: " and e.at" },
	{ name: "L146: a GM reads every venture's connectors", file: VIEW, tests: Q, from: "where b.entity = $1 and ($2::text[] is null or k.business = any ($2)) order by k.state = 'revoked'", to: "where b.entity = $1 and ($2::text[] is null or true) order by k.state = 'revoked'" },
	{ name: "L146: a terms review nobody decided is listed", file: VIEW, tests: Q, from: "and k.state = 'decided' and ($2::text[]", to: "and k.state = k.state and ($2::text[]" },
	{ name: "L146: the connectors view keeps the owner's session", file: VIEW, tests: Q, from: "- 'connector' - 'provider' - 'session')", to: "- 'connector' - 'provider')" },
	{ name: "L150: an archived idea shows the day it was filed", file: VIEW, tests: Q, from: "order by e.seq desc limit 1), filed_at) as archived_at", to: "order by e.seq desc limit 0), filed_at) as archived_at" },
	{ name: "L150: an idea filed as archived has no archive time", file: VIEW, tests: Q, from: "coalesce((select e.at from event e where", to: "nullif((select e.at from event e where" },
	{ name: "L164: a declined test hides the owner's reason", file: VIEW, tests: Q, from: "'reason', a.reason, 'at'", to: "'reason', null, 'at'" },
	{ name: "L164: the pipeline shows no reason for a declined test", file: VIEW, tests: Q, from: "a.reason as owner_reason", to: "null as owner_reason" },
	{ name: "L164: a GM reads no results of its test", file: VIEW, tests: Q, from: "(await tests(v, `x.id = ${TEST_OF(\"$1::text\")}`, b))[0] ?? null", to: "null" },
	{ name: "L163: a session asks for a purchase that says nothing to the owner", file: SERVER, tests: D, from: "if (parsed.value.kind === \"purchase\" && !parsed.value.instructions) return refuse(", to: "if (false as boolean) return refuse(" },
	{ name: "L163: the role that asked never reads the owner's answer", file: VIEW, tests: Q, from: "and e.payload ->> 'trigger' in ('owner_did', 'owner_did_not') and", to: "and e.payload ->> 'trigger' in ('owner_did') and" },
	{ name: "L163: a purchase not made reads as made", file: VIEW, tests: Q, from: "when 'owner_did' then 'done' else 'not_done' end", to: "when 'owner_did' then 'done' else 'done' end" },
	{ name: "L163: the role that asked never reads why treasury refused", file: VIEW, tests: Q, from: "${BY_HAND}, ${TREASURY}", to: "${BY_HAND}, null as treasury_refused" },
];

const copy = (): string => wholeCopy(repo, "control-tools-mutant-");

async function suite(dir: string, tests?: string[]): Promise<Failure | null> {
	const cwd = join(dir, "packages/control/tools");
	try {
		// A plant can make a test wait on its own locks for good, so a test that runs two minutes fails by its name.
		await run(process.execPath, ["--test", "--test-force-exit", "--test-timeout=120000", "--test-concurrency=1", ...(tests ?? readdirSync(cwd).filter((f) => f.endsWith(".db.test.ts")))], { cwd, env: process.env, maxBuffer: 1 << 26, timeout: 600_000 });
		return null;
	} catch (err) {
		return failure(err);
	}
}

async function mutant(m: Mutation): Promise<string> {
	const source = readFileSync(join(repo, "packages", m.file), "utf8");
	const changes: [string, string][] = [[m.from, m.to], ...(m.and ?? [])];
	for (const [from] of changes) {
		const count = source.split(from).length - 1;
		if (count !== 1) return `FAIL ${m.name}: the target text appears ${count} times in ${m.file}, not once`;
	}
	const dir = copy();
	try {
		writeFileSync(join(dir, "packages", m.file), changes.reduce((text, [from, to]) => text.replace(from, () => to), source));
		const failed = await judged(() => suite(dir, m.tests));
		return failed ? caught(m.name, failed) : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(join(repo, "packages"), all);
if (!process.env.DATABASE_URL) {
	console.error("DATABASE_URL is not set");
	process.exit(2);
}
const base = copy();
try {
	const f = await suite(base);
	if (f) {
		console.log(`FAIL the unmutated copy fails: ${f.text}`);
		process.exit(1);
	}
} finally {
	rmSync(base, { recursive: true, force: true });
}
const only = process.argv.slice(2);
const chosen = only.length ? all.filter((m) => only.some((o) => m.name.includes(o))) : all;
let failed = 0;
for (const m of chosen) {
	const line = await mutant(m);
	console.log(line);
	if (failsSuite(line)) failed++;
}
console.log(failed ? `${failed} of ${chosen.length} mutations survived or broke the copy` : `ok: ${chosen.length} mutations caught`);
process.exit(failed ? 1 : 0);
