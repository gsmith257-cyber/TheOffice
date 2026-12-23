// Plant one defect at a time in a copy of the repository, and check that the test named for it fails: control's
// start check, the watchdog's audit and treasury holds, the console's banner on the audit hold and the Controller's P0
// task (G-69, G-71), the producer each
// cycle runs through, the clock the scheduler reads, the key on control's port, and the pass's one insert of its missed
// runs. `--check` only checks that each target text appears once. Arguments, if any, run only the mutations whose names
// contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/loop/mutations.ts [--check] [name ...]
import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails, wholeCopy } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const SUITES = {
	unit: ["packages/control/loop/watchdog.unit.test.ts"],
	loop: ["packages/control/loop/loop.db.test.ts"],
	main: ["packages/control/loop/main.db.test.ts"],
	mail: ["packages/control/loop/mail.unit.test.ts"],
	console: ["packages/console/audit/audit.db.test.ts"],
	// Control's minute dispatch and the executor's /execute, which control's tick wires to each other.
	dispatch: ["packages/connectors/processor/dispatch.db.test.ts"],
	// The launch source control's authority asks for a campaign, on the offer registry.
	compliance: ["packages/control/compliance/compliance.db.test.ts"],
	// The request lifecycle past ready, which control's tick drives through authority's advance.
	lifecycle: ["packages/control/authority/lifecycle.db.test.ts"],
	// G-54: the watchdog's ticket read, dueTickets.
	store: ["packages/control/loop/store.db.test.ts"],
	// What an approved internal request does.
	effects: ["packages/control/loop/effects.db.test.ts"],
	accounts: ["packages/control/authority/accounts.db.test.ts", "packages/core/connector/directory.test.ts"],
	// The company's setup, what the owner delegates and where, a venture's GM and QA's title.
	setup: ["packages/control/loop/setup.db.test.ts"],
	// The stop command and the steps a stop leaves to the owner.
	stop: ["packages/control/loop/stop.db.test.ts"],
	delegate: ["packages/control/authority/authority.db.test.ts", "packages/core/authority/delegations.unit.test.ts"],
	delegations: ["packages/core/authority/delegations.unit.test.ts"],
	authority: ["packages/control/authority/authority.db.test.ts"],
	permissions: ["packages/console/control.db.test.ts"],
	owner: ["packages/console/owner.db.test.ts"],
	tasktypes: ["packages/console/tasktypes.db.test.ts"],
	hire: ["packages/control/staffing/staffing.db.test.ts"],
	incubate: ["packages/control/research/incubate.db.test.ts"],
	// A venture's own offer and its launch gate run.
	launch: ["packages/control/compliance/launch.db.test.ts"],
	inbox: ["packages/control/tasks/inbox.db.test.ts"],
	records: ["packages/control/tools/records.db.test.ts"],
	views: ["packages/control/tools/views.db.test.ts"],
	standing: ["packages/control/authority/standing.db.test.ts"],
};
type Suite = keyof typeof SUITES;
// The file is a path from the repository's root. `only`: the name pattern of the tests that must catch the plant, so a
// plant runs only those.
type Mutation = { name: string; file: string; from: string; to: string; suites: Suite[]; only: string };
const MAIN = "packages/control/loop/main.ts";
const STORE = "packages/control/loop/store.ts";
const CHECKOUT = "packages/control/compliance/checkout.ts";
const WATCH = "packages/control/loop/watchdog.ts";
const ELSEWHERE = "packages/control/loop/elsewhere.ts";
const CONSOLE_AUDIT = "packages/console/audit/audit.ts";
const AUTH = "packages/control/authority/authority.ts";
const MAIL = "packages/control/loop/mail.ts";
const EFFECTS = "packages/control/loop/effects.ts";
const ACCOUNTS = "packages/control/authority/accounts.ts";
const HAND = "packages/control/authority/by-hand.ts";
const MARKET = "packages/control/research/market-test.ts";
const RELEASE = "packages/control/delivery/release.ts";
const DIRECTORY_RULE = "packages/core/connector/directory.ts";
const LAUNCHES = "packages/control/compliance/launch.ts";
const GATE = "packages/control/compliance/gate.ts";
const SETUP = "packages/control/loop/setup.ts";
const STOP = "packages/control/loop/stop.ts";
const STEPS = "packages/control/authority/stop-steps.ts";
const DELEGATIONS = "packages/core/authority/delegations.ts";
const DECIDERS = "packages/control/authority/delegations.ts";
const PERMISSIONS = "packages/console/permissions.ts";
const CONSOLE = "packages/console/server.ts";
const VENDOR_ROWS = "packages/control/authority/vendors.ts";
const STANDING = "packages/control/authority/standing.ts";
const PROPOSED = "the CEO proposes";
const CARD = "packages/control/loop/card.ts";
const TOOLS = "packages/control/tools/server.ts";
const TASKS = "packages/control/tasks/tasks.ts";
const TRIALS = "^a trial works through";
const m = (name: string, file: string, from: string, to: string, only: string, ...suites: Suite[]): Mutation => ({ name, file, from, to, suites, only });

const all: Mutation[] = [
	m("control serves its agents no transcript store", MAIN, "transcript: deps.transcripts ? storedTranscript(deps.transcripts) : null", "transcript: null", "^control's port reads", "main"),
	m("the daily case review leaves a decided case's hold", MAIN, "				await settleCitations(pool, entity);\n", "", "^control's port reads", "main"),
	m("a container's URL is taken for a directory", MAIN, 'if (!where.startsWith("https://")) return bundleDir(where, now);', "return bundleDir(where, now);", "^BRAIN_BUNDLES", "main"),
	m("the restore writes over a repository", "packages/control/loop/restore-brain.ts", "existsSync(dir) && readdirSync(dir).length ?", "existsSync(dir) && readdirSync(dir).length < 0 ?", "^with BRAIN_DIR", "main"),
	m("the restore ignores the bundle it is given", "packages/control/loop/restore-brain.ts", "...(process.argv[2] ? { blob: process.argv[2] } : {})", "", "^with BRAIN_DIR", "main"),
	m("a live briefing names the policy's id and none of its limits", MAIN, "policy: policySummary(inForce.id, inForce.document, OPERATING)", "policy: String(inForce.id)", "^the runner's request", "main"),
	m("control gives its briefings no brain", MAIN, "brain: () => reads ?? null,", "brain: () => null,", "^the runner's request", "main"),
	m("control gives its briefings no inbox", MAIN, "briefing: { inbox: waits,", "briefing: {", "^the runner's request", "main"),
	m("control gives its briefings no route's room", MAIN, "switchAtBps: OPERATING.plan_usage.switch_at_bps", "", "^the runner's request", "main"),
	m("Compliance's differences do not block", GATE, "for (const what of differs) failures.push(", "for (const what of differs) [].concat(", "^Result: a venture sells nothing", "launch"),
	m("a gate run takes a release check QA failed", LAUNCHES, 'if (!p.passed) throw new CaseRefused("preview_not_passed", x.preview_check);', "", "^Result: a venture sells nothing", "launch"),
	m("a gate run takes an old release check", LAUNCHES, 'if (!p.latest && !p.live) throw new CaseRefused("preview_replaced", x.preview_check);', "", "^Result: a venture sells nothing", "launch"),
	m("the live revision may not be judged after a later failed preview", LAUNCHES, "if (!p.latest && !p.live)", "if (!p.latest)", "^a pass is run again", "launch"),
	m("a gate run takes another venture's site", LAUNCHES, "from preview_check k where k.business = $1 and k.id::text = $2`", "from preview_check k where $1::text is not null and k.id::text = $2`", "^a filing is refused", "launch"),
	m("a gate run passes terms whose documents changed", LAUNCHES, 'if (now.digest !== f.digest) throw new CaseRefused("terms_outdated", x.case);', "", "^a filing is refused", "launch"),
	m("another company's Compliance runs the gate", LAUNCHES, "where e.type = 'offer.filed' and e.entity = $1`;", "where e.type = 'offer.filed' and $1::text is not null`;", "^a filing is refused", "launch"),
	m("a closing venture files an offer", LAUNCHES, 'if (!SELLS.includes(b.state)) throw new CaseRefused("venture_closing", business);', "", "^a filing is refused", "launch"),
	m("a replaced offer is filed again", LAUNCHES, 'if (registered.indexOf(digest) > 0) throw new CaseRefused("offer_replaced", business);', "", "^a pass is run again", "launch"),
	m("a service is filed without its terms", LAUNCHES, 'if ((t.offer_kind === "service") !== !!t.service) throw new CaseRefused("service_terms_mismatch", business);', "", "^control writes every document", "launch"),
	m("a venture with no sender passes", LAUNCHES, 'disclosure: sent.disclosure ?? ""', 'disclosure: sent.disclosure ?? `You are talking with an AI agent of ${offer.documents.ai_disclosure.vars.business_name}, not a person.`', "^control writes every document", "launch"),
	m("a company with no postal address passes", LAUNCHES, 'postal_address: sent.postal ?? ""', 'postal_address: sent.postal ?? "somewhere"', "^control writes every document", "launch"),
	m("the reviews a GM filed are not judged", LAUNCHES, "reviews: t.reviews ?? {", "reviews: {", "^control writes every document", "launch"),
	m("a preview asks for another run of a pass", LAUNCHES, ": k.live !== null && k.live !== k.checked);", ": site !== null && site !== k.checked);", "^a pass is run again", "launch"),
	m("a release after a pass asks for no run", LAUNCHES, ": k.live !== null && k.live !== k.checked);", ": false);", "^a pass is run again", "launch"),
	m("a rollback is no change of the site", LAUNCHES, "coalesce(e.payload ->> 'to', e.payload ->> 'revision')", "coalesce(e.payload ->> 'revision', e.payload ->> 'from')", "^a pass is run again", "launch"),
	m("other messages for the same offer are not judged", LAUNCHES, 'const fresh = k.state === "decided" && k.seq > f.seq;', 'const fresh = k.state === "decided";', "^a pass is run again", "launch"),
	m("a reopened launch case waits on nobody", LAUNCHES, 'const fresh = k.state === "decided" && k.seq > f.seq;', "const fresh = k.seq > f.seq;", "^a pass is run again", "launch"),
	m("the offer on sale is not watched once another is filed", LAUNCHES, "...(selling && selling.case !== latest.case ? [selling] : [])", "...[]", "^a pass is run again", "launch"),
	m("a blocked offer waits on nobody", LAUNCHES, 'k.outcome === "block" && f === latest ? ["gm", "blocked"] : [null, null]', "[null, null]", "^the inbox", "inbox"),
	m("a venture with a launch plan and no offer waits on nobody", LAUNCHES, 'waits_on: b.planned ? "gm" : null', "waits_on: null", "^the inbox", "inbox"),
	m("Compliance is never asked to run the gate", "packages/control/tasks/inbox.ts", 'l.waits_on === "compliance"\n', "false\n", "^the inbox", "inbox"),
	m("a GM runs its own gate", "packages/control/tools/records.ts", '	"case.launch_check": {\n		by: ["compliance"],', '	"case.launch_check": {\n		by: ["compliance", "gm"],', "^a venture's GM files", "records"),
	m("the view hides what blocks checkout", "packages/control/tools/views.ts", "checkout_blocked_by: await launchBlockers(v.db, filedOffer(of, l.terms), v.cfg.environment)", "checkout_blocked_by: []", "^the launch gate view", "views"),
	m("a stop asks for no step", "packages/control/authority/authority.ts", "await askStopSteps(c, stopSteps(c, r.owner, r.at));", "{}", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("a business's stop asks for the company's card", "packages/control/authority/authority.ts", "if (r.scope.scope === \"entity\" || r.scope.scope === \"portfolio\") await ask", "if (r.scope.scope !== \"action_class\") await ask", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("a second stop asks for each step again", STEPS, "&& !open.some((s) => s.step === step)", "", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("a company with no card is asked to freeze one", STEPS, "(step !== \"card\" || card) && ", "", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("a resume withdraws the steps while another stop is in force", STEPS, "limit 1\", [x.entity])).rowCount) return;", "limit 1\", [x.entity])).rowCount && false) return;", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("a resume leaves the open steps on the batch", STEPS, "await withdraw(c, x, all.filter((s) => s.open && s.step !== \"card_back\"));", "", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("a withdrawal is not on the log", STEPS, "await x.append(\"owner.exception_cleared\", { owner_exception: s.id, withdrawn: true, stop_step: s.step });", "", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("nobody asks for the frozen card back", STEPS, "await ask(c, x, \"card_back\");", "{}", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("the card is asked back though nobody froze it", STEPS, "?.open === false) await", "?.open !== undefined) await", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("only the first stop's card is asked back", STEPS, ".at(-1)?.open", ".at(0)?.open", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("a new stop leaves the unfreeze on the batch", STEPS, "await withdraw(c, x, open.filter((s) => s.step === \"card_back\"));", "", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("a step names no page", STEPS, "{ owner_exception: ox, act, page, stop_step: step }", "{ owner_exception: ox, act, stop_step: step }", "a stop of the entity or the portfolio asks the owner", "stop"),
	m("the command stops the whole portfolio for one business", STOP, ": { scope: \"business\", business, except: [] };", ": { scope: \"portfolio\" };", "the owner stops the entity, the portfolio", "stop"),
	m("the command's one action stops its business whole", STOP, "scope = kind ? {", "scope = false ? {", "the owner stops the entity, the portfolio", "stop"),
	m("the command resumes a hold that is no stop", STOP, "if (!mine) throw", "if (false) throw", "the owner stops the entity, the portfolio", "stop"),
	m("the command takes a scope with words after it", STOP, "if (act === \"entity\" && !name)", "if (act === \"entity\")", "the owner stops the entity, the portfolio", "stop"),
	m("the command hides what control refused", STOP, "if (!r.ok) throw new Error(`stop refused: ${r.reason}`);", "if (!r.ok) return { done: \"stopped\", stops: [], yours: [] };", "the owner stops the entity, the portfolio", "stop"),
	m("the Cash page lists another company's hold", "packages/console/read.ts", "(h.scope = 'portfolio' or h.scope_ref = $1 or b.entity = $1 or kb.entity = $1)", "true", "the Cash page lists each hold in force", "owner"),
	m("the Cash page offers to release the audit hold", "packages/console/page.ts", "${x.class === \"audit\" ? \"\" : h`<form method=\"post\" action=\"/holds/release\"", "${false ? \"\" : h`<form method=\"post\" action=\"/holds/release\"", "the Cash page lists each hold in force", "owner"),
	m("a hold is released without the owner's session", "packages/console/server.ts", "releaseHold({ hold: f.get(\"hold\") as HoldId, by: cfg.owner, at, session: by });\n\t\t\t\treturn back(\"/\", r, \"Released.", "releaseHold({ hold: f.get(\"hold\") as HoldId, by: cfg.owner, at });\n\t\t\t\treturn back(\"/\", r, \"Released.", "the Cash page lists each hold in force", "owner"),
	m("a stop's steps wait below the rest of the batch", "packages/console/read.ts", "order by coalesce(step.stops, false) desc, overdue", "order by overdue", "a stop of the entity says", "owner"),
	m("the batch does not say where a stop's step is done", "packages/console/read.ts", "\t\t\tpage: x.page,\n", "\t\t\tpage: null,\n", "a stop of the entity says", "owner"),
	m("setup opens a second company", SETUP, "if (have && have.name !== x.name) throw", "if (false) throw", "a database holds one company", "setup"),
	m("setup works on a database of two companies", SETUP, 'if (other) throw new Error("this database holds more than one entity");', "", "a database holds one company", "setup"),
	m("setup signs the fixture's policy, for another entity", SETUP, "policy: { ...from.policy, entity } }", "policy: from.policy }", "three commands open the company", "setup"),
	m("setup signs a record with a decision missing", SETUP, "else problems.push(...OWNER_DECISION_IDS", "else [].push(...OWNER_DECISION_IDS", "three commands open the company", "setup"),
	m("setup drops what control refused", SETUP, "else refused.push(`${what}: ${r.reason}`);", "", "three commands open the company", "setup"),
	m("setup says a production start is ready without asking", SETUP, "start: await a.startRefusals(\"production\", today)", "start: [\"unasked\"]", "three commands open the company", "setup"),
	m("setup opens no treasury", SETUP, "	await openTreasury(pool, entity);\n", "", "three commands open the company", "setup"),
	m("setup leaves a role out", SETUP, '"independent_reviewer", "platform_lead"];', '"independent_reviewer"];', "three commands open the company", "setup"),
	m("setup never adds the director", SETUP, '...(x.director ? ["director"] : [])', "...[]", "a database holds one company", "setup"),
	m("a draft keeps the charter's links", SETUP, "answer.replace(/\\[([^\\]]*)\\]\\([^)]*\\)/g, \"$1\")", "answer", "the charter's table drafts", "setup"),
	m("a draft dates every decision today", SETUP, "decided_on: month ? isoDay(Number(day?.[3]), month, Number(day?.[1])) : today", "decided_on: today", "the charter's table drafts", "setup"),
	m("a signed set takes a role and kind twice", DELEGATIONS, "if (seen.has(`${role} ${kind}`)) return null;", "", "one owner signature grants", "delegate"),
	m("a signed set delegates policy", DELEGATIONS, ' || kind === "policy") return null;', ") return null;", "one owner signature grants", "delegate"),
	m("a delegation's limit is taken and never read", DELEGATIONS, 'if (JSON.stringify(limits) !== "{}" || ', "if (", "one owner signature grants", "delegate"),
	m("a delegation's narrower scope is taken and never read", DELEGATIONS, ' || Object.keys(scope).join() !== "entity") return null;', ") return null;", "one owner signature grants", "delegate"),
	m("the owner is never asked for the board's infra votes", DELEGATIONS, 'platform_lead: ["infra"],', "", "every title an action kind's approval", "delegations"),
	m("a set for another entity counts", AUTH, " || (set?.ok && set.value.entity !== entity)) return", ") return", "one owner signature grants", "delegate"),
	m("a delegation reaches another company's venture", AUTH, "if (business !== null && (await one(c, \"select entity from business where id = $1\", [business]))?.entity !== entity) return refuse(\"wrong_entity\");", "", "one owner signature grants", "delegate"),
	m("the owner delegates to the owner", AUTH, 'if (title === "owner") return refuse("invalid_delegation");', "", "one owner signature grants", "delegate"),
	m("a delegation's row does not keep its document", AUTH, "signature, d.revoked, signed],", "signature, d.revoked, null],", "one owner signature grants", "delegate"),
	m("a delegation signed in the console names no session", AUTH, "version: d.version, revoked: d.revoked, ...withSession(session) }", "version: d.version, revoked: d.revoked }", "one owner signature grants", "delegate"),
	m("a permission taken back still counts as waiting", DECIDERS, "filter((k) => !r.signed[k])", "filter((k) => !r.signed[k] || r.signed[k].revoked)", "the owner signs what each role may decide", "permissions"),
	m("the next version is the last one again", DECIDERS, "(d.versions[kind] ?? 0) + 1", "(d.versions[kind] ?? 1)", "the owner signs what each role may decide", "permissions"),
	m("Take back grants", CONSOLE, 'const revoked = what === "withdraw";', "const revoked = false;", "the owner signs what each role may decide", "permissions"),
	m("Approvals does not say that roles wait on the owner", CONSOLE, "${waitingRoles(deciders)}${waitingAccounts", "${waitingAccounts", "the owner signs what each role may decide", "permissions"),
	m("the page hides what the owner took back", PERMISSIONS, "const open = [...d.waiting, ...d.withdrawn];", "const open = d.waiting;", "the owner signs what each role may decide", "permissions"),
	// A fix whose merge was refused goes back to its developer.
	m("control's tick sends no unmerged fix back", MAIN, "returning ??= track(returnFixes(pool, tickets, entity, clock.now()).catch(failed)).finally(() => (returning = null));", "", "control's port moves a ticket", "main"),
	m("control's tick files no failed image build", MAIN, "filing ??= track(fileFailedBuilds(pool, tickets, entity, clock.now()).catch(failed)).finally(() => (filing = null));", "", "control's port moves a ticket", "main"),
	// A sandboxed session keeps the internal GitLab's VM up.
	m("a finished sandboxed run still holds the VM", "packages/control/delivery/gitlab-work.ts", " and sandbox and finished_at is null)", " and sandbox)", "^control's dispatch minute", "main"),
	m("a session with no shell holds the VM", "packages/control/delivery/gitlab-work.ts", " and sandbox and finished_at is null)", " and finished_at is null)", "^control's dispatch minute", "main"),
	// The vendors, prices and card limit only the owner records.
	m("a card number is taken as a payment method's name", AUTH, 'if (/\\d(?:[ -]?\\d){11}/.test(r.payment_ref)) return { ok: false, reason: "card_number" };', "", "the owner adds a vendor account and its price", "permissions"),
	m("a vendor's payment details are given twice without an approval", AUTH, 'if (await one(c, "select from payment_details where entity = $1 and vendor = $2 limit 1", [entity, r.vendor])) return refuse("vendor_exists");', "", "the owner adds a vendor account and its price", "permissions"),
	m("a price that is no amount is recorded", AUTH, "!whole(r.unit_cents, 100_000_000) || ", "", "the owner adds a vendor account and its price", "permissions"),
	m("a vendor is recorded without the owner's session", AUTH, "usable_from: r.at, ...withSession(r.session) });", "usable_from: r.at });", "the owner adds a vendor account and its price", "permissions"),
	m("the page shows a vendor's first price, not its latest", VENDOR_ROWS, "k.quoted_at <= $2 order by k.quoted_at desc limit 1", "k.quoted_at <= $2 order by k.quoted_at limit 1", "every role reads the vendor registry", "views"),
	m("an agent reads which payment method a vendor charges", "packages/control/tools/views.ts", "payment_method: payment_ref !== null", "payment_method: payment_ref", "every role reads the vendor registry", "views"),
	m("G-17: the card's limit is never asked for", CARD, "if (limit === undefined && !(await", "if (limit === undefined || !(await", "G-17: once a vendor holds", "loop"),
	m("G-17: the card's exception clears without its limit", AUTH, 'if (card !== (r.card_limit_cents !== undefined)) return refuse(card ? "card_limit_required" : "not_the_card");', "", "G-17: once a vendor holds", "loop"),
	m("G-17: the limit the owner enters is not recorded", AUTH, 'if (card) await append(c, "card.limit_recorded"', 'if (false) await append(c, "card.limit_recorded"', "G-17: once a vendor holds", "loop"),
	m("G-17: the batch asks for no card limit", "packages/console/page.ts", "if (x.card) return h`<label>The card's", "if (false as boolean) return h`<label>The card's", "Every console command's event carries", "owner"),
	m("a QA hire is titled worker", "packages/core/staffing/staffing.ts", '(skill === "qa" ? "qa" : "worker")', '"worker"', "a QA hire's identity", "hire"),
	m("every hire is titled qa", "packages/core/staffing/staffing.ts", '(skill === "qa" ? "qa" : "worker")', '"qa"', "a QA hire's identity", "hire"),
	m("QA answers to the CEO", "packages/control/loop/cycles.ts", 'if (owner === "worker" || owner === "qa") return "gm";', 'if (owner === "worker") return "gm";', "", "unit"),
	m("a venture opens with no GM", "packages/control/ventures/ventures.ts", "	await c.query(\"insert into role (id, business, name) values ($1, $2, 'gm')\", [gm, business]);\n", "", "", "incubate"),
	m("a venture opens with one environment", "packages/control/ventures/ventures.ts", "values ($1, $3, 'dev'), ($2, $3, 'prod')\", [newId(\"environment\"), newId(\"environment\"), business]", "values ($1, $2, 'dev')\", [newId(\"environment\"), business]", "", "incubate"),
	// The minute steps for what waits on a role, approved plans and teardowns.
	m("control opens no inbox task", MAIN, "handing ??= track(openInboxTasks(pool, tasks, waits, clock.now()).then(", "handing ??= track(Promise.resolve({ refused: [] as string[] }).then(", "control's minute opens the inbox task", "main"),
	m("control carries on no teardown", MAIN, ".then(() => prov.carryTeardowns({ at: clock.now() }))", ".then(() => [])", "control's minute reserves each plan", "main"),
	m("a refusal is logged every minute", MAIN, "if (said.get(subject) !== line) log(", "log(", "control's minute reserves each plan", "main"),
	m("a request that waits on the owner is logged every minute", MAIN, "once(d.request, `${d.kind}", "log(`control: ${d.kind}", "control's minute reserves each plan", "main"),
	m("control reserves no approved plan", MAIN, "\t\t\t\tinf\n\t\t\t\t\t.reserveApproved({ at: clock.now() })\n", "\t\t\t\tPromise.resolve({ refused: [] as { plan: string; reason: string }[] })\n", "control's minute reserves each plan", "main"),
	m("the inbox view reads another role's inbox", "packages/control/tools/views.ts", "inboxOf(v.db, v.cfg.inbox, { role: v.as.role,", "inboxOf(v.db, v.cfg.inbox, { role: \"\",", "control's minute opens the inbox task", "main"),
	m("an inbox report's word is taken for the record", MAIN, "settled: Object.fromEntries(INBOX_TYPES.map((t) => [t, ({ task, output }) => unsettled(pool, waits, task, output as { done?: string[] }, clock.now())])),", "settled: {},", "control's minute opens the inbox task", "main"),
	m("a role other than the owner confirms an account", ACCOUNTS, "const refused: ConfirmRefusal | null = !(await c.query(\"select from role where id = $1 and name = 'owner'\", [x.owner])).rowCount", "const refused: ConfirmRefusal | null = !x.owner", "only the owner confirms", "accounts"),
	m("a business with no connector there has its account confirmed", ACCOUNTS, "x.business !== null && !(await c.query(", "x.business === \"\" && !(await c.query(", "only the owner confirms", "accounts"),
	m("a day no calendar holds is a renewal date", ACCOUNTS, " && new Date(s).toISOString().startsWith(s)", "", "only the owner confirms", "accounts"),
	m("the confirmation's event drops the owner's session", ACCOUNTS, "...withSession(x.session) }", "...withSession(undefined) }", "confirms a provider login once", "accounts"),
	m("incubation reads the manifest as committed", ACCOUNTS, "recorded((cfg.manifestFor ?? manifestFor)(provider), rows, null)", "(recorded(undefined, rows, null), (cfg.manifestFor ?? manifestFor)(provider))", "confirms a provider login once", "accounts"),
	m("one account of the subscription is confirmed apart from it", ACCOUNTS, "!m.provider.startsWith(\"azure-\") && ", "", "only the owner confirms", "accounts"),
	m("a lost login leaves a business's own account standing", DIRECTORY_RULE, "login?.recoverable === false || business === null ? login", "business === null ? login", "speaks for every business", "accounts"),
	m("one business's lost account loses another's", DIRECTORY_RULE, "(at(business) ?? login)", "(rows.find((r) => r.provider === provider && r.business !== null) ?? login)", "speaks for every business", "accounts"),
	m("a lost account keeps its date", DIRECTORY_RULE, "row.recoverable ? new Date(row.confirmed_at).toISOString() : null", "new Date(row.confirmed_at).toISOString()", "speaks for every business", "accounts"),
	m("the table takes a row no owner confirmed", "packages/db/migrations/0070_account_directory.sql", "if not exists (select from role where id = new.confirmed_by and name = 'owner') then", "if false then", "only the owner confirms", "accounts"),
	m("a rejected payment change is recorded", EFFECTS, 'const approved = (d: Pick<DecisionMade, "state">) => d.state === "approved";', 'const approved = (d: Pick<DecisionMade, "state">) => d.state !== "pending_approval";', "G-23", "effects"),
	m("a correction posts as its reviewer's", EFFECTS, "role: q.requester };", "role: d.approver };", "ledger correction", "effects"),
	m("a correction the ledger refuses throws out of the decision", EFFECTS, "if (e instanceof Refused || /^(23|55)/.test(String((e as { code?: unknown }).code)))", "if (e instanceof Refused)", "ledger correction", "effects"),
	m("an approved wind-down moves no venture", EFFECTS, 'authority.onDecision("venture.wind_down", async (c, d) => {\n\t\tif (!approved(d)) return nothing;', 'authority.onDecision("venture.wind_down", async (c, d) => {\n\t\tif (d) return nothing;', "wind-down moves", "effects"),
	m("every venture winds down as a failed pilot", "packages/control/ventures/ventures.ts", 'event: WINDS_DOWN[state ?? ""] ?? "thesis_falsified" });', 'event: "pilot_failed" });', "wind-down moves", "effects"),
	m("the wind-down moves on a connection of its own", EFFECTS, "await joined.within(c, () => cfg.ventures.windDown({ entity: d.action.entity, business: d.action.business, by: d.approver, request: d.request, at: d.at }));", "await cfg.ventures.windDown({ entity: d.action.entity, business: d.action.business, by: d.approver, request: d.request, at: d.at });", "wind-down moves", "effects"),
	m("library.updates writes no card", MAIN, "cards_refused: mind?.card ?", "cards_refused: false ?", "one virtual Monday", "main"),
	m("G-31: control starts without its start check", MAIN, "const refusals = await a.startRefusals(env.OFFICE_ENV, dayOf(Date.parse(clock.now()), tz) as IsoDay);", "const refusals: string[] = [];", "G-31", "main"),
	m("G-69: a broken chain alerts without the audit hold", STORE, 'if (acts.some((x) => x.act === "audit_hold")) await port(cfg.auditHold, "auditHold")(at, c);', "", "G-69", "loop"),
	// The console's audit banner says whether the audit hold the watchdog placed is in force, from its row.
	m("G-69: the console's banner never says the audit hold is in force", CONSOLE_AUDIT, 'v.hold ? "An audit hold pauses new commitments until you release it." : ', "", "audit hold is in force", "console"),
	m("G-69: the console's banner counts a released audit hold as in force", CONSOLE_AUDIT, "class = 'audit' and released_at is null and (scope", "class = 'audit' and (scope", "audit hold is in force", "console"),
	// The banner reads only an audit hold, on this entity or on the portfolio.
	m("G-69: the console hides an audit hold once the chain verifies again", CONSOLE_AUDIT, "${v.hold\n\t? h`<section", "${v.hold && broken.length\n\t? h`<section", "audit hold is in force", "console"),
	m("G-69: the console does not say a release accepts a break", CONSOLE_AUDIT, '${broken.length ? "A chain is still broken,', '${!broken ? "A chain is still broken,', "audit hold is in force", "console"),
	m("G-69: the owner's release of the audit hold names no session", "packages/console/server.ts", 'by: cfg.owner, at, session: by });\n\t\t\t\treturn back("/audit", r,', 'by: cfg.owner, at });\n\t\t\t\treturn back("/audit", r,', "audit hold is in force", "console"),
	m("G-69: the console's banner reads another entity's audit hold", CONSOLE_AUDIT, "scope = 'entity' and scope_ref = $1)", "scope = 'entity' and $1::text is not null)", "audit hold is in force", "console"),
	m("G-69: the console's banner reads a hold of any class", CONSOLE_AUDIT, "where class = 'audit' and released_at is null", "where released_at is null", "audit hold is in force", "console"),
	m("G-69: the console's banner leaves out the portfolio's audit hold", CONSOLE_AUDIT, "(scope = 'portfolio' or scope = 'entity'", "(scope = 'entity'", "audit hold is in force", "console"),
	m("G-71: an unexplained effect alerts without the treasury hold", WATCH, 'acts: [{ act: "treasury_hold" }, { act: "controller_task",', 'acts: [{ act: "controller_task",', "G-71", "unit", "loop"),
	m("G-71: an unexplained effect opens no P0 task", STORE, 'for (const x of acts) if (x.act === "controller_task") await controllerTask(x.effect, at, c);', "", "G-71", "loop"),
	m("G-71: the Controller's task names no hold to release", STORE, "input: { ...effect, hold }, deadline }", "input: effect, deadline }", "G-71", "loop"),
	m("mail.subscriptions: a renewal Graph answers 404 fails the run", "packages/control/loop/mail.ts", "e instanceof GraphError && e.status === 404 ? true", "false ? true", "renewal Graph answers 404", "mail"),
	m("mail.subscriptions: any refused renewal makes a new subscription", "packages/control/loop/mail.ts", "e instanceof GraphError && e.status === 404 ? true", "e instanceof GraphError ? true", "renewal Graph answers 404", "mail"),
	m("a cycle runs through another cycle's producer", MAIN, '"infra.plan_expiry": (p, at) => l.expirePlans(p, at, (x) => inf.expire(x)),', '"infra.plan_expiry": (p, at) => l.reviewCases(p, at, async () => []),', "virtual Monday", "main"),
	m("the scheduler reads the system clock", MAIN, "const t = Date.parse(clock.now());", "const t = Date.now();", "virtual Monday", "main"),
	m("control's port serves a forward without its key", MAIN, 'if (!same(req.headers.authorization ?? "", `Bearer ${keys.internal}`)) return void res.writeHead(401).end();', "", "port", "main"),
	m("control's entry sends the executor another key", MAIN, "executorPorts(env.EXECUTOR_INTERNAL, async () => keys.internal, fetch)", 'executorPorts(env.EXECUTOR_INTERNAL, async () => "", fetch)', "entry runs its cycles", "main"),
	m("control answers the runner's request without taskControl", MAIN, "answer = await tasks.request(body.task, { entity, policy: policySummary(inForce.id, inForce.document, OPERATING) });", 'answer = { ok: false, reason: "unknown_task", message: "" };', "port answers", "main"),
	m("G-42: control evaluates no venture unless a test gives it sources", MAIN, "const ven = ventures({", "const ven = deps.ventureSources === undefined ? null : ventures({", "virtual Monday", "main"),
	m("control's entry gives no brain with its three variables set", MAIN, "stack: true, ...brainDep, ", "stack: true, ", "BRAIN_DIR", "main"),
	m("control's entry builds the brain without BRAIN_BUNDLES", MAIN, "e.BRAIN_DIR && e.BRAIN_WORKER_URL && e.BRAIN_BUNDLES", "e.BRAIN_DIR && e.BRAIN_WORKER_URL", "BRAIN_DIR", "main"),
	m("control's settled() ignores an in-flight mint", MAIN, "answer = await track(mintFor(body.task));", "answer = await mintFor(body.task);", "waits on an in-flight", "main"),
	m("control's port answers the deployer's recheck with no refusal", MAIN, 'answer = { refusal: (await pool.query("select release_refusal($1::jsonb, $2) as why", [JSON.stringify(body.action), body.release])).rows[0].why ?? null };', "answer = { refusal: null };", "port answers", "main"),
	// The cycles whose output lands from elsewhere.
	m("a business cycle plans no run here", MAIN, 'plan(c.scope === "business" ? { ...c, scope: "entity" } : c, tz,', "plan(c, tz,", "daily review task", "main"),
	m("the GM's report is recorded as the cycle's output unmapped", MAIN, "output: (x) => ({ state: x.state, metric_changes: x.metric_changes, exceptions: x.exceptions, tasks: x.tasks_planned,", "output: (x) => ({ ...x, tasks: x.tasks_planned,", "daily review task", "main"),
	m("the purge's run is recorded while a transcript past retention is left", ELSEWHERE, "return r.due === 0 ? { purged: r.purged, held: r.held } : null;", "return { purged: r.purged, held: r.held };", "daily review task", "main"),
	m("a cadence override reaches the tick but not the watchdog", MAIN, "registry: cycles,", "registry: CYCLES,", "cadence override", "main"),
	m("control's brain worker client sends no token", MAIN, "e.BRAIN_WORKER_APP_ID ? managedIdentityToken(e.BRAIN_WORKER_APP_ID, e) : undefined", "undefined", "BRAIN_WORKER_APP_ID", "main"),
	m("control asks its managed identity for a token for the worker's address, not its app", MAIN, "managedIdentityToken(e.BRAIN_WORKER_APP_ID, e)", "managedIdentityToken(url, e)", "BRAIN_WORKER_APP_ID", "main"),
	m("mail.subscriptions creates no folder's first subscription", "packages/control/loop/mail.ts", "\tfor (const f of folders)\n", "\tfor (const f of [] as Folder[])\n", "first subscription", "mail"),
	m("control's tick opens no task for a stored inbound message", MAIN, "inbox ??= track(openTasks(pool, entity).catch(failed)).finally(() => (inbox = null));", "", "opens its mail.inbound task", "main"),
	m("G-54: control's tick ships no released fix", MAIN, "shipping ??= track(shipFixes(pool, tickets, entity, clock.now()).catch(failed)).finally(() => (shipping = null));", "", "control's port moves a ticket", "main"),
	m("G-54: control's tool server gets no ticket moves", MAIN, "provisioning: prov, tasks, tickets, limits:", "provisioning: prov, tasks, limits:", "control's port moves a ticket", "main"),
	m("control's entry ignores OFFICE_CLOCK_FILE", MAIN, "e.OFFICE_CLOCK_FILE ? loopClock(offsetClock(e.OFFICE_CLOCK_FILE)) : systemClock", "systemClock", "entry runs its cycles", "main"),
	m(
		"the pass inserts its missed runs one at a time",
		STORE,
		"const inserted = await insertMissed(c, runs, at);",
		"const inserted = new Set<string>();\n\t\t\tfor (const r of runs) for (const id of await insertMissed(c, [r], at)) inserted.add(id);",
		"one statement",
		"loop",
	),
	// A run the owner stop or an audit hold refuses completes with its refusal; any other failure is missed.
	m("a run a hold refuses fails and is missed", STORE, "if (!held || !refused.length) throw e;", "throw e;", "^(a mail.subscriptions run|the same under|a run that)", "loop"),
	m("a refused run records no refusal", STORE, "return { ...held.output, refused };", "return { ...held.output };", "^(a mail.subscriptions run|the same under|a run that)", "loop"),
	m("a hold of any class refuses a held run", STORE, "where class = any($2) and released_at is null", "where $2::text[] is not null and released_at is null", "^(a mail.subscriptions run|the same under|a run that)", "loop"),
	m("a released hold still refuses a held run", STORE, "where class = any($2) and released_at is null", "where class = any($2)", "^(a mail.subscriptions run|the same under|a run that)", "loop"),
	m("another entity's hold refuses this entity's run", STORE, "(scope = 'entity' and scope_ref = $1)) order by class", "(scope = 'entity' and $1::text is not null)) order by class", "^(a mail.subscriptions run|the same under|a run that)", "loop"),
	m("an audit hold refuses the version check, which only reads", "packages/control/loop/cycles.ts", 'held: { output: { upgrades: [], tasks: [] }, by: ["stop"] }', 'held: { output: { upgrades: [], tasks: [] }, by: ["stop", "audit"] }', "^the three cycles", "unit"),
	m("the output's refused is required", "packages/control/loop/cycles.ts", 'if (v === undefined && spec.endsWith("?")) return [];', "", "^the three cycles", "unit"),
	// The daily reconcile posts each stored processor event and releases each holdback due, under the dispute window
	// control is given.
	m("reconcile.daily posts no stored sale", ELSEWHERE, "await postProcessorEvents(c, ctx, x.offerOf, x.disputeDays);", "", "^(reconcile.daily posts each|reconcile.daily holds the)", "main"),
	m("reconcile.daily releases no holdback due", ELSEWHERE, "await releaseHoldbacks(c, ctx, x.at, x.offerOf, x.disputeDays);", "", "^(reconcile.daily posts each|reconcile.daily holds the)", "main"),
	m("control ignores the dispute window it is given", MAIN, "const disputeDays = deps.disputeDays ?? PARSED.disputes!.window_days;", "const disputeDays = PARSED.disputes!.window_days;", "^(reconcile.daily posts each|reconcile.daily holds the)", "main"),
	m("control holds the policy to the fake's window, not the manifest's", MAIN, "const disputeDays = deps.disputeDays ?? PARSED.disputes!.window_days;", "const disputeDays = deps.disputeDays ?? 7;", "^(reconcile.daily posts each|reconcile.daily holds the)", "main"),
	// The main.ts wiring: the tick's release tasks and connector moves, the developer's preview, the signup forward,
	// and the wind-down notice.
	m("control's tick opens no release task", MAIN, "opening ??= track(openReleaseTasks(pool, tasks, clock.now()).catch(failed)).finally(() => (opening = null));", "", "^control's tick opens", "main"),
	// The tick's order (14's scheduler): the fulfillment opener before the cycles and the dispatch.
	m("control's tick runs its cycles beside the fulfillment opener", MAIN, "void track(opened.then(() => write(t)).catch(failed));", "void track(Promise.resolve().then(() => write(t)).catch(failed));", "^in a tick", "main"),
	m("control's tick moves no connector", MAIN, "moving ??= track(prov.connectors({ at: clock.now() }).catch(failed)).finally(() => (moving = null));", "", "^control's tick moves", "main"),
	m("control's tool server serves no preview", MAIN, "delivery: { checkPreview: rel.checkPreview, preview }", "delivery: { checkPreview: rel.checkPreview }", "^control's port takes a developer's", "main"),
	m("an executor that fails a preview fails the call unrecorded", MAIN, '.catch((e: unknown) => ({ ok: false as const, reason: "executor_unavailable", detail: e instanceof Error ? e.message : String(e) }))', "", "^control's port takes a developer's", "main"),
	m("control's port serves no /signup", MAIN, 'path !== "/signup" && ', "", "^control's .signup refuses", "main"),
	m("control forwards a signup without its form's body", MAIN, "signupEndpoint(pool, { method: body.method, url: body.url, body: body.body }", 'signupEndpoint(pool, { method: body.method, url: body.url, body: "" }', "^control's .signup refuses", "main"),
	m("G-43: the wind-down notice lists an unconfirmed contact too", MAIN, "and state = 'confirmed' order by 1", "order by 1", "G-43", "main"),
	m("G-43: the wind-down notice opens outside the move's transaction", MAIN, "deadline: iso(Date.parse(x.at) + 86_400_000) }, c);", "deadline: iso(Date.parse(x.at) + 86_400_000) });", "G-43", "main"),
	// Item 4: 17's platform.deployed at control's start.
	m("17: control's start records no deploy", MAIN, "if (env.COMMIT && env.IMAGE_DIGEST) await recordDeploy(pool, entity, env.COMMIT, env.IMAGE_DIGEST);", "", "^17: ", "main"),
	m("17: each start records its deploy again", MAIN, "if (!seen.rowCount) await c.query(\"select append_event($1, 'platform.deployed'", "await c.query(\"select append_event($1, 'platform.deployed'", "^17: ", "main"),
	m("17: a production start without its deploy is not refused", MAIN, "lacking.push(...deployRefusals(env), ...hostingRefusals(env));", "lacking.push(...hostingRefusals(env));", "^17: ", "main"),
	m("17: a half-given deploy is not refused outside production", MAIN, 'const needed = env.OFFICE_ENV === "production" || env.COMMIT !== undefined || env.IMAGE_DIGEST !== undefined;', 'const needed = env.OFFICE_ENV === "production";', "^17: ", "main"),
	m("17: any image digest is taken", MAIN, "/^sha256:[0-9a-f]{64}$/", "/./", "^17: ", "main"),
	m("control's port serves no agent tool", MAIN, 'if ((path === "/tool" || path === "/hook") && req.method === "POST") {', 'if (false) {', "serves the agent tools", "main"),
	m("control's port reads an agent tool's call with the 16 KiB limit", MAIN, "const raw = await read(TOOL_BODY_LIMIT);", "const raw = await read(BODY_LIMIT);", "serves the agent tools", "main"),
	// Control's tick judges each finished run, and the monthly close's acceptance closes its month.
	m("control's tick judges no finished run", MAIN, "judging ??= track(tasks.judgeFinished(entity)", "judging ??= track(Promise.resolve({ refused: [] })", "^control's tick judges", "main"),
	m("an accepted monthly close closes no month", MAIN, 'return { "controller.monthly_close": closeMonth, ', "return { ", "^control's tick judges", "main"),
	// Questions between roles and tasks that wait, on control's minute.
	m("control's minute passes no overdue question up", MAIN, "asking ??= track(passOverdue(pool, { entity, tz, at: clock.now() })", "asking ??= track(Promise.resolve([] as unknown[])", "^control's port takes", "main"),
	m("control's minute reopens no waiting task", MAIN, ".then(() => reopen(pool, { entity, at: clock.now(), days: OPERATING.loop.inbox.wait_days }))", "", "^control's port takes", "main"),
	m("control's port takes no question", MAIN, "asks: { tz, ...OPERATING.loop.inbox } });", "asks: null });", "^control's port takes", "main"),
	// An approved action of a kind the executor's core runs is dispatched, and the executor runs it.
	m("control's dispatch sends no kind the executor's core runs", "packages/control/delivery/release.ts", "[cfg.entity, CORE_KINDS],", "[cfg.entity, []],", "^control's dispatch takes", "dispatch"),
	// Control's minute hands an approved library version's publish to the executor's own port.
	m("control's minute sends no publish to the executor", MAIN, "publish: (c) => deps.ports.libraryPublish(c)", 'publish: async () => ({ ok: false, reason: "executor_unavailable" })', "^control's minute hands", "main"),
	m("the executor's /execute has no handler for a kind its core runs", "packages/executor/main.ts", 'kind !== "gitlab.create_project") return ex.execute(signed);', 'kind !== "gitlab.create_project") throw new Error(`no handler runs a ${String(kind)} capability here`);', "^control's dispatch takes", "dispatch"),
	// A campaign asks the launch gate about the business's latest registered offer, which control's authority wires.
	m("control's authority has no launch source", MAIN, ", launch: launchOf(pool, env.OFFICE_ENV), ...(deps.ports.vaultAbsent", ", ...(deps.ports.vaultAbsent", "^control's authority asks", "main"),
	m("the offer registry keeps only each document's template", "packages/control/compliance/offers.ts", "const terms = { renewal: o.renewal, documents: o.documents };", "const terms = { renewal: o.renewal, documents: Object.fromEntries(Object.entries(o.documents).map(([k, d]) => [k, d.template])) };", "^the launch source", "compliance"),
	m("the launch source answers for the business's first registered offer", "packages/control/compliance/gate.ts", "order by registered_at desc, id desc limit 1", "order by registered_at, id limit 1", "^the launch source", "compliance"),
	// The wind-down notice task names each customer's latest order, so the notice to that customer is transactional.
	m("the wind-down notice task names no order", MAIN, "input: { business: x.business, customers, orders },", "input: { business: x.business, customers, orders: [] },", "G-43", "main"),
	m("the wind-down notice task names each customer's first order", MAIN, "order by customer, occurred_at desc, id desc) latest", "order by customer, occurred_at, id) latest", "G-43", "main"),
	m("the wind-down notice task names a sale with no order", MAIN, "and order_ref is not null and customer = any($3)", "and customer = any($3)", "G-43", "main"),
	m("a business with no registered offer may send a campaign", "packages/control/compliance/gate.ts", ': ["no_offer"];', ": [];", "^the launch source", "compliance"),
	// A customer's checkout runs the gate's openCheckout on the business's latest offer at control's /checkout.
	m("the checkout opens in development whatever the receiver's environment", CHECKOUT, "environment: x.environment, now:", 'environment: "development", now:', "^a customer's checkout", "compliance"),
	m("a return page answers any method", CHECKOUT, 'return req.method === "GET" ? text(200, RETURNED[returned]) : text(405, "method not allowed");', "return text(200, RETURNED[returned]);", "^a customer's checkout", "compliance"),
	m("an unknown business's return page answers", CHECKOUT, 'if (!known) return text(404, "no such business");', 'if (!known && !m[2]) return text(404, "no such business");', "^a customer's checkout", "compliance"),
	m("the checkout path takes anything after the business", CHECKOUT, "(?:\\/(paid|cancelled))?$/;", "(?:\\/(paid|cancelled))?/;", "^a customer's checkout", "compliance"),
	m("the form's address names its customer only in lower case", CHECKOUT, "and address = lower($2) order by seq desc", "and address = $2 order by seq desc", "^a customer's checkout", "compliance"),
	m("every checkout is the same order", CHECKOUT, "order: `ord_${ulid(Date.parse(x.now()))}`", 'order: "ord_0000000000000000000000000A"', "^a customer's checkout", "compliance"),
	m("the return pages are not on the public host", CHECKOUT, "const back = `${url.origin}/checkout/${business}`;", "const back = `/checkout/${business}`;", "^a customer's checkout", "compliance"),
	m("control's /checkout answers without its endpoint", MAIN, "answer = await checkout({ method: body.method, url: body.url, body: body.body });", 'answer = { status: 404, contentType: "text/plain; charset=utf-8", body: "nothing is for sale here" };', "^control's .checkout refuses", "main"),
	m("control's port has no /checkout", MAIN, ' && path !== "/checkout" && ', " && ", "^control's .checkout refuses", "main"),
	// The owner's acceptance of a mail.inbound task that hands a contact change to Compliance opens Compliance's task
	// for the customer whose sale of the business names the order, once.
	m("an accepted mail.inbound opens no contact change task", MAIN, ', "mail.inbound": contactChangeTask(open, now) }', " }", "^the owner's acceptance", "main"),
	m("any order names the business's first sale", MAIN, "and type = 'charge.succeeded' and order_ref = $3 and customer is not null", "and type = 'charge.succeeded' and $3::text is not null and customer is not null", "^the owner's acceptance", "main"),
	m("an order names another business's sale", MAIN, "where entity = $1 and business = $2 and type = 'charge.succeeded' and order_ref = $3", "where entity = $1 and $2::text is not null and type = 'charge.succeeded' and order_ref = $3", "^the owner's acceptance", "main"),
	m("a second acceptance opens a second task", MAIN, "if (opened.rowCount) return;", "", "^the owner's acceptance", "main"),
	m("the contact change task goes to the owner", MAIN, `select min(id) as id from role where business is null and name = 'compliance'`, `select min(id) as id from role where business is null and name = 'owner'`, "^the owner's acceptance", "main"),
	m("the contact change task is due at once", MAIN, "input: { customer, lead: m.graph_id }, deadline: iso(now() + 86_400_000) }", "input: { customer, lead: m.graph_id }, deadline: iso(now()) }", "^the owner's acceptance", "main"),
	// Control's authority applies the GM's approval of a contact change.
	m("control registers no contact-change apply", MAIN, "contactChange({ pool, authority: a, linkKey: keys.unsubscribe, open: tasks.open });", "", "^(the GM's approval|the approval opens)", "main"),
	// The approval opens Compliance's confirmation task in its own transaction, and its run's mail reaches dispatch.
	m("the approval opens no confirmation task", "packages/control/tools/contact.ts", "const opened = await cfg.open(", "const opened = { ok: true } || await cfg.open(", "^(the GM's approval|the approval opens)", "main"),
	m("the confirmation task is due at once", "packages/control/tools/contact.ts", "deadline: new Date(Date.parse(d.at) + DAY_MS).toISOString() }, c);", "deadline: new Date(Date.parse(d.at)).toISOString() }, c);", "^(the GM's approval|the approval opens)", "main"),
	m("the confirmation task goes to the CEO", "packages/control/tools/contact.ts", `name = 'compliance'")).rows[0]?.id;`, `name = 'ceo'")).rows[0]?.id;`, "^(the GM's approval|the approval opens)", "main"),
	// Control's tick moves each request past ready from the executor's claim and outcome events.
	m("control's tick never drives the request lifecycle", MAIN, "void track(a.advance(clock.now()).catch(failed));", "", "^(a request whose|an effect_confirmed event|a no_effect_confirmed event|a failed purchase|a lost answer|a rerun of)", "lifecycle"),
	m("a claimed request never moves to executing", AUTH, "for (const { id } of claimedNow.rows) note(id, await claimed({ request: id }));", "", "^(a request whose|an effect_confirmed event|a no_effect_confirmed event|a failed purchase|a lost answer|a rerun of)", "lifecycle"),
	m("finish reads no action.executed", AUTH, "where type in ('action.executed', 'action.ambiguous') and payload ->> 'action_request' = $1", "where type = 'action.ambiguous' and payload ->> 'action_request' = $1", "^(a request whose|an effect_confirmed event|a no_effect_confirmed event|a failed purchase|a lost answer|a rerun of)", "lifecycle"),
	m("a failed purchase keeps its reservation", AUTH, 'const reservation = state === "failed" ||', "const reservation =", "^(a request whose|an effect_confirmed event|a no_effect_confirmed event|a failed purchase|a lost answer|a rerun of)", "lifecycle"),
	m("an ambiguous request is never finished", AUTH, "and (q.state in ('executing', 'ambiguous') and exists", "and (q.state = 'executing' and exists", "^(a request whose|an effect_confirmed event|a no_effect_confirmed event|a failed purchase|a lost answer|a rerun of)", "lifecycle"),
	m("a release a crash cut off is never retried", AUTH, "\n\t\t\t\t\t\tor (q.state = 'failed' or q.state = 'expired' and q.action ->> 'kind' = 'purchase') and exists (select from reservation r where r.action_request = q.id and r.state = 'open' and r.subscription is null))", ")", "^(a request whose|an effect_confirmed event|a no_effect_confirmed event|a failed purchase|a lost answer|a rerun of)", "lifecycle"),
	m("finish applies a trigger from any state", AUTH, "x.event === trigger && x.from === state", "x.event === trigger", "^(a request whose|an effect_confirmed event|a no_effect_confirmed event|a failed purchase|a lost answer|a rerun of)", "lifecycle"),
	// G-54: a ticket at its due time alerts its GM, and an S1 the CEO too, once per due time.
	m("G-54: a ticket past its due time raises nothing", WATCH, ".filter((t) => t.due <= s.now)", ".filter((t) => t.due > s.now)", "^G-54: ", "unit"),
	m("G-54: dueTickets returns a closed ticket", STORE, "t.state in ('new', 'triaged', 'in_progress', 'in_review') and t.due_at <= $2", "t.due_at <= $2", "^G-54: dueTickets", "store"),
	m("G-54: one ticket raises two alerts for one due time", WATCH, "key: `tickets/${t.business}/${t.id}/${iso(t.due)}`,", "key: `tickets/${t.business}/${t.id}/${iso(s.now)}`,", "^G-54: ", "unit"),
	// Trials through control's port, their stage's record, and the alert when a stage failed.
	m("a trial's call is a real one", TOOLS, "if (row.trial && !refused) return trialCall(row, c);", "", TRIALS, "main"),
	m("a trial's result is judged once what it did is gone", TOOLS, "await t.judge(run.id)", "null", TRIALS, "main"),
	m("a trial that asked and waits has no result", TOOLS, "(await db.query(\"select from task_wait where run = $1\", [run.id])).rowCount ? { accepted: true, reason: null } : ", "", TRIALS, "main"),
	m("a trial's transcript read leaves no record", TOOLS, "if (kept.viewed) await", "if (false as boolean) await", TRIALS, "main"),
	m("the trail does not say a call was a trial's", TOOLS, "allowed: !reason, trial: true,", "allowed: !reason,", TRIALS, "main"),
	m("a trial answers a call with a wrong key", TOOLS, "if (row.trial && !refused)", "if (row.trial)", TRIALS, "main"),
	m("a trial's calls run on connections of their own", MAIN, "trials: { within: joined.within,", "trials: { within: (_db, body) => body(),", TRIALS, "main"),
	m("a trial's result is taken on its word", TASKS, "const unmet = validate(t.output.schema, output).length ? null : await unmetOf(r.entity, r, run, t, output);", "const unmet = null as Verdict | null;", TRIALS, "main"),
	m("a failing check does not turn a trial down", TASKS, "v.via === \"person\" || v.accepted ?", "v.via === \"person\" || v.via ?", TRIALS, "main"),
	m("control records no shadow", MAIN, "...(await recordShadows(pool, { entity, policy: OPERATING.loop.shadow })), ", "", TRIALS, "main"),
	m("a failed stage alerts nobody", STORE, "stopped: await stoppedTypes(db, entity),", "", TRIALS, "main"),
	m("a newer version's record ends no alert", STORE, "where not x.passed and x.stage in", "where x.stage in", TRIALS, "main"),
	m("a failed stage tells only the Platform lead", WATCH, "to: [at(\"platform_lead\"), at(\"owner\")],\n\t\tsubject: `the changed", "to: [at(\"platform_lead\")],\n\t\tsubject: `the changed", "^G-36: a task type whose newest", "unit"),
	m("the console's list does not mark a trial", CONSOLE_AUDIT, "${r.trial ? h` <span class=\"sub\">trial</span>` : \"\"}", "", "^a transcript read from the console", "console"),
	// G-47: the brain near its limits alerts the Platform lead.
	m("G-47: the rebuild's scopes are timed one by one", WATCH, "scopes.reduce((n, x) => n + x.seconds, 0)", "Math.max(0, ...scopes.map((x) => x.seconds))", "^G-47: ", "unit"),
	m("G-47: a slow scope raises nothing", WATCH, " || (x.p95_ms ?? 0) > BRAIN_LIMITS.scope_p95_ms)", ")", "^G-47: ", "unit"),
	m("G-47: the pass reads no rebuild", STORE, "brain: await brainRebuild(db, entity),", "", "^control's daily pass", "main"),
	m("G-54: an S1 past its due time never reaches the CEO", WATCH, 't.severity === "S1" ? [at("gm", t.business), at("ceo")] :', 'false ? [at("gm", t.business), at("ceo")] :', "^G-54: ", "unit"),
	// A skipped mail subscription with nothing to explain it.
	m("a skipped subscription is silent", WATCH, "return (s.skipped ?? []).map((k) => ({", "return [].map((k: { connector: string; business: string | null }) => ({", "^a mail subscription", "loop"),
	m("a held connector's skip still alerts", STORE, "and not exists (select from hold h where h.released_at is null and (h.scope = 'connector' and h.scope_ref = k ->> 'connector'", "and not exists (select from hold h where false and (h.scope = 'connector' and h.scope_ref = k ->> 'connector'", "^a mail subscription", "loop"),
	m("a revoked connector's skip still alerts", STORE, "where not exists (select from connector c where c.id = k ->> 'connector' and c.state = 'revoked')", "where true", "^a mail subscription", "loop"),
	m("the check reads the oldest run", STORE, "and loop = 'mail.subscriptions' and state = 'completed' order by planned_at desc limit 1", "and loop = 'mail.subscriptions' and state = 'completed' order by planned_at limit 1", "^a mail subscription", "loop"),
	// The sandbox check keeps a venture's no_project record until a gitlab.create_project made its project.
	m("the pass clears the no_project record at once", WATCH, "return (s.noProject ?? []).map(noProjectAlert);", "return [];", "^the watchdog's sandbox", "loop"),
	m("a create_project that confirmed no effect clears the record", STORE, "and x.payload ->> 'trigger' = 'effect_confirmed'", "", "^the watchdog's sandbox", "loop"),
	m("the record is raised twice", STORE, "if ((await noProjects(c, entity, business)).length) return false;", "", "^the watchdog's sandbox", "loop"),
	// The stuck-action check, on the snapshot's query and the pure check.
	m("a claimed action whose outcome control has not applied raises no alert", STORE, "and (q.state in ('ready', 'executing', 'ambiguous') or not exists", "and (not exists", "^(a gitlab.create_project cut|a gitlab.create_project whose|a run a)", "loop"),
	m("a stuck action alerts before the landing bound has passed", WATCH, ".filter((x) => s.now > x.expires + LANDING_SECONDS * 1000)", ".filter((x) => s.now > x.expires)", "^(a claimed action|the landing bound|a gitlab.create_project cut|a gitlab.create_project whose|a run a)", "unit", "loop"),
	m("a stuck action's alert is keyed by the pass's time", WATCH, "key: `actions/${x.kind}/${x.request}`,", "key: `actions/${x.kind}/${x.request}/${iso(s.now)}`,", "^(a claimed action|the landing bound|a gitlab.create_project cut|a gitlab.create_project whose|a run a)", "unit", "loop"),
	// A due subscription of a connector the executor no longer serves is skipped and recorded, and a served failure
	// still fails the run, after the other folders.
	m("a subscription of an unserved connector is renewed anyway", MAIL, "if (!served.has(s.connector)) {", "if (false) {", "^(mail.subscriptions skips a|a served subscription)", "mail"),
	m("a skipped subscription is not recorded", MAIL, "if (!skipped.has(s.connector)) skipped.set(s.connector, { connector: s.connector, business: s.business ?? null });", "", "^(mail.subscriptions skips a|a served subscription)", "mail"),
	m("a skip records no business", MAIL, "business: s.business ?? null });", "business: null });", "^(mail.subscriptions skips a|a served subscription)", "mail"),
	m("a served failure stops the other folders", MAIL, "work().catch((e: unknown) => void failed.push(e));", "work();", "^(mail.subscriptions skips a|a served subscription)", "mail"),
	m("a served failure completes the run", MAIL, "if (failed.length === 1) throw failed[0];", "if (failed.length === 1) return { renewed, created };", "^(mail.subscriptions skips a|a served subscription)", "mail"),
	m("a failed isolation test holds only live mail connectors", MAIN, "and c.provider = 'm365-mail' and ${SERVES} order by c.id`", "and c.provider = 'm365-mail' and c.state = 'live' order by c.id`", "a failed weekly isolation", "main"),
	m("issuing a capability moves its request to executing", AUTH, "await append(c, \"capability.issued\", q.business, { action_request: q.id, capability: payload.capability, expires_at: payload.expires_at });", "await append(c, \"capability.issued\", q.business, { action_request: q.id, capability: payload.capability, expires_at: payload.expires_at });\n\t\t\tawait setState(c, q.id, \"ready\", \"executing\");", "^(a request whose|an effect_confirmed event|a no_effect_confirmed event|a failed purchase|a lost answer|a rerun of)", "lifecycle"),
	// The automatic bank feed, the Controller's suspense task and the feed's alerts.
	m("control's tick opens no suspense task", MAIN, "explaining ??= track(openSuspenseTask(pool, tasks, { entity, controller: r.controller, hours: OPERATING.loop.watchdog.p0_ceo_hours, at: clock.now() }).catch(failed)).finally(() => (explaining = null));", "", "^control pulls", "main"),
	m("control's tool server serves no suspense", MAIN, "limits: capital, suspense: true, asks: {", "asks: {", "^control pulls", "main"),
	m("the bank.feed cycle reads no bank", MAIN, "read: () => deps.ports.bankFeed() })", 'read: async () => ({ ok: false, reason: "no_token" }) })', "^control pulls", "main"),
	m("a read that does not add up alerts nobody", WATCH, "if (difference) out.push(", "if (false) out.push(", "^a bank read", "unit"),
	m("a bank line left in suspense alerts nobody", WATCH, "if (suspense && s.now - suspense.since > l.feed_max_age_hours * H)", "if (false as boolean && suspense)", "^a bank read", "unit"),
	// Paid inference: the alerts, and control's own minute and day.
	m("an account its provider turns away alerts nobody", WATCH, "if (a.trouble) out.push(", "if (false as boolean) out.push(", "^Unit: an account its provider", "unit"),
	m("an API key with no signed cap alerts nobody", WATCH, "if (!x.signed_cents) return [alert(", "if (!x.signed_cents) return []; if (false as boolean) return [alert(", "^Unit: what agents may spend", "unit"),
	m("a cap treasury cannot hold in full alerts nobody", WATCH, "if (x.cap_cents < x.signed_cents) out", "if (false as boolean) out", "^Unit: what agents may spend", "unit"),
	m("a nearly spent cap alerts nobody", WATCH, "if (x.used_cents && x.used_cents * 10_000 >= x.cap_cents * l.route_switch_bps) out", "if (false as boolean) out", "^Unit: what agents may spend", "unit"),
	m("control never holds the month's cap", MAIN, "holding ??= track(holdInference(pool, entity, clock.now()).catch(failed)).finally(() => (holding = null));", "", "^control's minute holds", "main"),
	m("the daily reconcile books no run's cost", "packages/control/loop/elsewhere.ts", "await bookInference(c, ctx, day as IsoDate, x.tz);", "", "^control's minute holds", "main"),
	m("control's tool server serves no views", MAIN, "views: seen, pool,", "pool,", "^control's port", "main"),
	m("control's views read no brain", MAIN, "brain: mind?.reads ?? null, transcript:", "brain: null, transcript:", "^control's port", "main"),
	m("control's brain offers no reads", MAIN, "card: publisher.card, reads: publisher,", "card: publisher.card,", "^control's port", "main"),
	// What control's cycles produce from the memo folder, the metric registry and the brain.
	m("control imports the memos only at its start", MAIN, 'if (name === "research.weekly_review") await takeMemos();', "", "^control imports", "main"),
	m("control imports the memos only before the review", MAIN, "\t\tawait takeMemos();\n\t\tconst agents", "\t\tconst agents", "^control imports", "main"),
	m("a refused memo is left out of the log", "packages/control/research/memos.ts", "else out.refused.push({ source,", "else if (false) out.refused.push({ source,", "^control imports", "main"),
	m("the folder's README is imported as a memo", "packages/control/research/memos.ts", ' && f !== "README.md"', "", "^control imports", "main"),
	m("the daily pass reads nothing", MAIN, "() => tickets.review({ entity, at: now() })", "async () => ({ read: 0, decided: [], refused: [] })", "^control's daily pass", "main"),
	m("control's brain offers no rebuild", MAIN, "reads: publisher, rebuild: rebuild(cfg),", "reads: publisher,", "^control's daily pass", "main"),
	m("control's brain offers no sweep", MAIN, "sweep: sweep(cfg),", "", "^control's daily pass", "main"),
	m("G-29: authority asks no brain for a decision's claims", MAIN, "if (mind?.claims) claims = mind.claims;", "", "^G-29: an approval on control's port", "main"),
	m("G-18: control's tool server takes no owner-capital limit", MAIN, "limits: capital, suspense: true, asks: {", "suspense: true, asks: {", "^G-18: the CEO's weekly", "main"),
	m("a closed item still waits on a builder", "packages/console/tasktypes.ts", "and not exists (select from improvement_close x where x.item = a.item)", "", "the owner reads each item assigned to builders", "tasktypes"),
	m("another entity's item is shown", "packages/console/tasktypes.ts", "where a.entity = $1 and not exists", "where ($1::text is null or true) and not exists", "the owner reads each item assigned to builders", "tasktypes"),
	m("a merge time is read in UTC, not the console's zone", "packages/console/server.ts", "zoned(merged[1] as string, merged[2] as string, cfg.tz)", 'zoned(merged[1] as string, merged[2] as string, "UTC")', "the owner reads each item assigned to builders", "tasktypes"),
	m("an item is closed without the owner's session", "packages/control/improvement/improvement.ts", "...(x.session ? { session: x.session } : {}) });", "});", "the owner reads each item assigned to builders", "tasktypes"),
	// From an empty company to its first idea.
	m("the console's approval comes from another role", MAIN, "objectives: objectivePort(tickets, entity, r.owner!),", "objectives: objectivePort(tickets, entity, r.ceo!),", "an empty company gets from no objective to its first idea", "main"),
	m("the CEO reads a route's share of another policy", MAIN, "workersShare: staffingPolicy.value.workers_share_bps,", "workersShare: 10_000,", "an empty company gets from no objective to its first idea", "main"),
	// The stack's shipped templates reach the library at control's start.
	m("control files no shipped template", MAIN, "if (deps.stack) {\n", "if (false) {\n", "control's entry files the stack's shipped templates", "main"),
	m("control files each shipped template again at every start", "packages/control/infra/stack.ts", "if (held.rowCount) continue;", "", "control's entry files the stack's shipped templates", "main"),
	m("the start log names no setting a template lacks", MAIN, "if (deps.stack) findings.push(...stackFindings(env));", "", "control's entry files the stack's shipped templates", "main"),
	m("a template the library refuses goes unsaid", "packages/control/infra/stack.ts", "else refused.push(`${t.slug}@${t.version}: ${r.reason}`);", "", "control's entry files the stack's shipped templates", "main"),
	m("an approved objective is told until its owner settles it", "packages/control/tasks/inbox.ts", "\"objective.active\": {\n\t\tonce: true,", "\"objective.active\": {", "an empty company gets from no objective to its first idea", "main"),
	// The owner's answer on a market test, and the purchases that pay for it.
	m("a purchase pays for another venture's test", AUTH, "[d.experiment, d.business]))) return refuse(\"unknown_experiment\");", "[d.experiment, d.business]))) void 0;", "a purchase pays for", "authority"),
	m("an item about a test clears with no answer", MARKET, "if (!x.answer || ![\"approved\", \"declined\"].includes(x.answer.outcome)) return \"test_decision_required\";", "if (!x.answer) return null;\n\tif (![\"approved\", \"declined\"].includes(x.answer.outcome)) return \"test_decision_required\";", "the owner's answer", "authority"),
	m("an answer about a test that is neither is taken", MARKET, "if (!x.answer || ![\"approved\", \"declined\"].includes(x.answer.outcome)) return", "if (!x.answer) return", "the owner's answer", "authority"),
	m("a test is declined without a reason", MARKET, "if ((x.answer.outcome === \"declined\" && !reason) || reason.length > 500)", "if (reason.length > 500)", "the owner's answer", "authority"),
	m("another item takes an answer about a test", MARKET, "x.answer === undefined ? null : \"not_a_market_test\"", "null", "the owner's answer", "authority"),
	m("the log keeps no reason for a declined test", AUTH, "reason: String(r.market_test.reason ?? \"\").trim() || null", "reason: null", "the owner's answer", "authority"),
	// What the owner carries out by hand.
	m("an approved purchase still goes to the executor", RELEASE, "if (byHand(q.kind)) {", "if (false) {", "an approved purchase goes", "authority"),
	m("the owner is asked again every minute", AUTH, "if (step) return { owner_exception: step.id };", "", "an approved purchase goes", "authority"),
	m("an item clears with no answer", AUTH, "if (!request !== (r.by_hand === undefined)) return refuse(request ? \"outcome_required\" : \"not_by_hand\");", "if (!request && r.by_hand) return refuse(\"not_by_hand\");", "an approved purchase goes", "authority"),
	m("any item takes the answer of a request", AUTH, "return refuse(request ? \"outcome_required\" : \"not_by_hand\");", "{ if (request) return refuse(\"outcome_required\"); }", "an approved purchase goes", "authority"),
	m("an answer that is neither is taken", AUTH, "if (a.outcome !== \"done\" && a.outcome !== \"not_done\") return \"outcome_required\";", "", "an approved purchase goes", "authority"),
	m("a purchase not made needs no reason", AUTH, "if ((a.outcome === \"not_done\" && !reason) || reason.length > 500)", "if (reason.length > 500)", "an approved purchase goes", "authority"),
	m("the reason a purchase was not made is lost", AUTH, "\"owner_did_not\", ...(reason ? { reason } : {}) });", "\"owner_did_not\" });", "a purchase the owner", "authority"),
	m("the item names no vendor site", HAND, "page: siteOf(a.checkout_domain) }", "page: CARDS }", "an approved purchase goes", "authority"),
	m("an item outlives the hold on its request", AUTH, "if (held.length) {\n\t\t\t\tif (step) await withdrawStep(c, { ...x, step });", "if (held.length) {", "a hold or a stop", "authority"),
	m("a held purchase is asked for", AUTH, "const held = blockers.filter((b) => !timed(b));", "const held: Blocker[] = [];", "a hold or a stop", "authority"),
	m("an approval that passes takes the item back", AUTH, "(step ? step.deadline.getTime() <= Date.parse(r.at) : blockers.some(timed))", "blockers.some(timed)", "a purchase nobody makes", "authority"),
	m("an item never expires", AUTH, "step.deadline.getTime() <= Date.parse(r.at)", "false", "a purchase nobody makes", "authority"),
	m("a held purchase waits for ever", AUTH, "(step ? step.deadline.getTime() <= Date.parse(r.at) : blockers.some(timed))", "(step ? step.deadline.getTime() <= Date.parse(r.at) : false)", "a purchase nobody makes", "authority"),
	m("an expired request's item stays open", AUTH, "if (step) await withdrawStep(c, { ...x, step });\n\t\t\t\tawait setState(c, q.id, \"ready\", \"expired\");", "await setState(c, q.id, \"ready\", \"expired\");", "a purchase nobody makes", "authority"),
	m("an expired purchase keeps its money", AUTH, " || state === \"expired\" ?", " ?", "a purchase nobody makes", "authority"),
	m("the minute passes over an expired purchase", AUTH, "(q.state = 'failed' or q.state = 'expired' and q.action ->> 'kind' = 'purchase')", "q.state = 'failed'", "a purchase nobody makes", "authority"),
	m("a card change goes to the executor", HAND, "Object.hasOwn(BY_HAND, kind)", "kind === \"purchase\"", "an approved card action", "authority"),
	m("a new card limit is not on record", AUTH, "(q.action.kind === \"card.create\" || q.action.kind === \"card.raise_limit\")", "(q.action.kind === \"card.create\" as string && false)", "an approved card action", "authority"),
	m("a card the owner did not change gets the new limit", AUTH, "if (a.outcome === \"done\" && (q.action.kind", "if ((q.action.kind", "an approved card action", "authority"),
	// The CEO's proposed standing authorizations.
	m("a request the CEO could decide counts as the owner's", STANDING, "h.hop = 1 and h.approvers = '{owner}'", "h.hop = 1", PROPOSED, "standing"),
	m("an act no authorization answers counts as covered", STANDING, " like '%' || $4)", " like $4)", PROPOSED, "standing"),
	m("another entity's requests count", STANDING, "e.type = 'action.requested' and e.entity = $1 and", "e.type = 'action.requested' and $1::text is not null and", PROPOSED, "standing"),
	m("requests of any age count", STANDING, "e.entity = $1 and e.at > $2::timestamptz and q.action", "e.entity = $1 and $2::text is not null and q.action", PROPOSED, "standing"),
	m("the period cap counts nothing before", STANDING, "coverMiss(s, q.action, q.at, used)", "coverMiss(s, q.action, q.at, 0)", PROPOSED, "standing"),
	m("the period never rolls", STANDING, "out.filter((o) => Date.parse(o.at) >= since)", "out", PROPOSED, "standing"),
	m("a proposal that covers nothing reaches the owner", STANDING, "if (!met.length) return", "if (!same.length) return", PROPOSED, "standing"),
	m("the CEO asks twice for the same", STANDING, "if (open.rowCount) return", "if (open.rowCount && !open) return", PROPOSED, "standing"),
	m("the terms are not checked", STANDING, "p.days),\n\t});\n\tif (!parsed.ok) return { ok: false, reason: parsed.reason, message: parsed.errors.join(\"; \") };", "Math.min(p.days, 90)),\n\t});\n\tif (!parsed.ok) return { ok: false, reason: parsed.reason, message: parsed.errors.join(\"; \") };", PROPOSED, "standing"),
	m("an earlier signature answers a proposal", STANDING, " and s.signed_at >= ${e}.at)`", ")`", PROPOSED, "standing"),
	m("a proposal the owner left unsigned still waits", STANDING, "when o.cleared_at is null then 'waiting' else 'not_signed' end", "else 'waiting' end", PROPOSED, "standing"),
	m("an authorization's use counts every authorization", STANDING, "where d.standing_authorization = s.id and", "where d.standing_authorization is not null and", PROPOSED, "standing"),
];

const copy = (): string => wholeCopy(repo, "loop-mutant-");

// What failed, or null when every suite passes. `only` runs just the tests whose names match it.
async function suites(dir: string, names: Suite[], only?: string): Promise<Failure | null> {
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", "--test-force-exit", ...(only ? [`--test-name-pattern=${only}`] : []), ...names.flatMap((n) => SUITES[n])], { cwd: dir, env: process.env, maxBuffer: 1 << 26 });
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
		const failed = await judged(() => suites(dir, x.suites, x.only));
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
// The baseline: every suite, whole, passes on the unmutated copy.
const baseline = copy();
const broken = await suites(baseline, Object.keys(SUITES) as Suite[]).finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(unmutatedFails(broken));
	process.exit(1);
}
console.log("ok   baseline: the unmutated copy passes every suite");
const lines: string[] = [];
for (const x of mutations) console.log((lines[lines.length] = await mutant(x)));
const survived = lines.filter(failsSuite).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length} mutations caught`);
process.exit(survived ? 1 : 0);
