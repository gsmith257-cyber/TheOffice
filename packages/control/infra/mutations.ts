// Plant one G-55 defect at a time in a copy of packages/core, packages/db, packages/control and packages/runner, which
// control's staffing and loop store import, and check that this package's database tests fail. Arguments, if any, run
// only the mutations whose names contain one of them.
//   DATABASE_URL=postgresql://postgres@localhost:5432/office node packages/control/infra/mutations.ts [name ...]
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { answerCheck, caught, type Failure, failsSuite, failure, judged, unmutatedFails, wholeCopy } from "../../core/mutants.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../..", import.meta.url));
// The file is a path under packages/control. `also` is a second edit in the same file, for a break that moves code.
// `unit` runs the shipped templates' test, which needs no database, instead of the database tests.
type Mutation = { name: string; file: string; from: string; to: string; also?: { from: string; to: string }; unit?: true };

const all: Mutation[] = [
	// L131: a removal is deleted by its id with its template's api-version.
	{ name: "L131: a removal may name a draft template", file: "infra/infra.ts", from: "x.change === \"remove\" ? v.status !== \"draft\" :", to: "x.change === \"remove\" ? true :" },
	{ name: "L131: a removal needs a template still approved", file: "infra/infra.ts", from: "x.change === \"remove\" ? v.status !== \"draft\" : v.status === \"approved\"", to: "v.status === \"approved\"" },
	{ name: "L131: a removal's template may name no api-version for the resource", file: "infra/infra.ts", from: "if (x.change === \"remove\" && !apiVersionOf(v.template, x.id)) return \"template_mismatch\";", to: "" },
	{ name: "L131: a removal is looked up without its template", file: "infra/infra.ts", from: "template: ref && v ? { ...ref, body: v.template } : null }, started_at", to: "template: null }, started_at" },
	{ name: "treasury reserves before the board approves", file: "authority/authority.ts", from: 'if (a.kind === "infra.change" && !(await one(pool, "select from change_plan where id = $1 and digest = $2 and state = \'approved\'", [a.plan, a.plan_digest]))) return { ok: false, reason: "board_pending" };', to: "" },
	{ name: "company hosting routes to a GM or a director", file: "authority/authority.ts", from: '(action.business !== null || (a !== "gm" && a !== "director"))', to: "true" },
	{ name: "a plan's reservation records the owner, outside the velocity cap", file: "authority/authority.ts", from: "ceilings: a.ceilings, approver, at: r.at", to: 'ceilings: a.ceilings, approver: a.kind === "infra.change" ? ("owner" as const) : approver, at: r.at' },
	{ name: "the board's approval leaves the plan submitted", file: "infra/infra.ts", from: 'await step(c, p, "approve");\n\t\t\t\tawait append(c, "change.approved", p.body.business, { plan: p.id, digest: p.digest, via: "board"', to: 'await append(c, "change.approved", p.body.business, { plan: p.id, digest: p.digest, via: "board"' },
	{ name: "the S1 review is due in UTC whatever the time zone", file: "infra/infra.ts", from: "r.at, cfg.tz);", to: 'r.at, "UTC");' },
	{ name: "a closed ticket stays open", file: "infra/infra.ts", from: "open: OPEN.includes(k.state as TicketState) }", to: "open: true }" },
	{ name: "a duplicate or won't-fix ticket stays open", file: "infra/infra.ts", from: "open: OPEN.includes(k.state as TicketState) }", to: 'open: k.state !== "closed" }' },
	{ name: "the issuer needs no infra delegation", file: "infra/infra.ts", from: 'if (!d || d.revoked) return refuse("no_delegation");', to: "" },
	{ name: "a worker of no business takes a venture's grant", file: "infra/infra.ts", from: 'if (worker.business !== p.body.business) return refuse("not_a_worker");', to: "" },
	{ name: "an applied plan's grant stays live", file: "infra/infra.ts", from: " and p.state = 'delegated'\", [r.worker, entity]", to: '", [r.worker, entity]' },
	{ name: "a failed apply leaves the plan delegated", file: "infra/infra.ts", from: 'p.state === "delegated" && applied.outcome === "failed"', to: "false" },
	{ name: "the record leaves out the executor's result", file: "infra/infra.ts", from: "from change_result where plan = $1 order by resource", to: "from change_result where false and plan = $1 order by resource" },
	{ name: "a hold or an owner stop leaves the change to the applier", file: "infra/infra.ts", from: 'if (stopped.value.length) return { ok: false, reason: "blocked", blockers: stopped.value };', to: "" },
	{ name: "apply checks nothing before the applier", file: "infra/infra.ts", from: 'const stopped = await cfg.authority.blockers({ request: q.id, issuer: grant.issued_by }, r.at);\n\t\tif (!stopped.ok) return stopped;\n\t\tif (stopped.value.length) return { ok: false, reason: "blocked", blockers: stopped.value };', to: "" },
	{ name: "authority issues a capability for an infra change", file: "authority/authority.ts", from: 'if (q.action.kind === "infra.change") return refuse("no_capability");', to: "" },
	{ name: "control's restart releases a live plan's reservation", file: "treasury/treasury.ts", from: " and q.action ->> 'kind' is distinct from 'infra.change'", to: "" },
	{ name: "a board seat votes without its infra delegation", file: "infra/infra.ts", from: "await infraDelegated(c, who.role);\n\t\t\tawait c.query(\"insert into change_vote", to: 'await c.query("insert into change_vote' },
	{ name: "the CEO approves an S1 plan without its infra delegation", file: "infra/infra.ts", from: "await infraDelegated(c, who.role);\n\t\t\tconst review", to: "const review" },
	{ name: "a failed plan keeps its cost", file: "infra/infra.ts", from: 'if (!out.ok || out.value.state !== "failed") return out;', to: "return out;" },
	{ name: "a plan with a changed resource frees its cost", file: "infra/infra.ts", from: "and not exists (select from change_result x where x.plan = $1 and x.outcome = 'succeeded')", to: "" },
	{ name: "the daily run misses a plan past its expiry", file: "infra/infra.ts", from: "(body ->> 'expires_at')::timestamptz <= $2", to: "(body ->> 'expires_at')::timestamptz > $2" },
	{ name: "the daily run frees no expired plan's cost", file: "infra/infra.ts", from: "p.state in ('failed', 'expired') and r.state = 'open'", to: "p.state = 'failed' and r.state = 'open'" },
	{ name: "a refused request leaves its plan stored", file: "authority/authority.ts", from: "const parsed = parseDraft(r.draft);", to: "if (plan) await run((c) => storePlan(c, plan, r.requester, r.at));\n\t\tconst parsed = parseDraft(r.draft);" },
	{ name: "the daily run expires a plan while a change is in flight", file: "infra/infra.ts", from: "\t\t\t\tif ((await one(c, `select ${IN_FLIGHT} as busy`, [p.id]))?.busy) return false;\n", to: "" },
	{ name: "a failed plan frees its cost while another change is in flight", file: "infra/infra.ts", from: " and not ${IN_FLIGHT} order by", to: " order by" },
	{
		name: "a change is in flight only once its result is recorded",
		file: "infra/infra.ts",
		from: 'if (money === "ok") await c.query("insert into change_attempt (plan, resource, started_at) values ($1, $2, $3) on conflict (plan, resource) do update set started_at = excluded.started_at, withdrawn_at = null", [p.id, r.target.resource, r.at]);',
		to: "",
		also: { from: 'await c.query("insert into change_result', to: 'await c.query("insert into change_attempt (plan, resource, started_at) values ($1, $2, $3) on conflict (plan, resource) do nothing", [p.id, r.target.resource, r.at]);\n\t\t\tawait c.query("insert into change_result' },
	},
	// PR-12h: the check at the provider call.
	{ name: "a hold placed after apply's check does not stop the call", file: "infra/infra.ts", from: 'if (again.value.length) return { reason: "blocked", blockers: again.value };', to: "" },
	{ name: "treasury's recheck at the call is skipped", file: "infra/infra.ts", from: 'return still.value === "ok" ? null : { reason: "recheck_failed", recheck: still.value };', to: "return null;" },
	{ name: "a change the call's check stopped stays in flight", file: "infra/infra.ts", from: "update change_attempt a set withdrawn_at = $3 where", to: "update change_attempt a set started_at = $3 where" },
	{ name: "the check at the call reads its plan without the row lock", file: "infra/infra.ts", from: "const p = await load(c, grant.plan, true);\n\t\t\t\treturn p.state", to: "const p = await load(c, grant.plan, false);\n\t\t\t\treturn p.state" },
	{ name: "a change starts on a plan that is no longer delegated", file: "infra/infra.ts", from: 'if (p.state !== "delegated") return refuse("no_delegation");', to: "" },
	{ name: "apply's check judges no spend approval", file: "authority/authority.ts", from: "approvals: approvals.map((d) => ({ decision: d.id, role: d.by.role, expires_at: d.expires_at })) };\n\t\t\tconst out =", to: "approvals: [] };\n\t\t\tconst out =" },
	{ name: "apply's check skips the issuer's infra delegation", file: "authority/authority.ts", from: 'return issuer?.revoked === false ? out : [...out, { blocker: "delegation_revoked" as const, role: x.issuer }];', to: "return out;" },
	{ name: "apply's check judges the issuer under its spend delegation", file: "authority/authority.ts", from: "kind = 'infra' order by version desc limit 1\", [x.issuer]", to: "kind = 'spend' order by version desc limit 1\", [x.issuer]" },
	{ name: "authority stores a plan under the caller's digest", file: "authority/authority.ts", from: 'if (plan.digest !== digest || planDigest(plan.body) !== digest) return refuse("digest_mismatch");', to: "" },
	{ name: "authority stores a body that is not its parsed form", file: "authority/authority.ts", from: " || planDigest(plan.body) !== digest)", to: ")" },
	{ name: "an infra.change draft opens a request without its new plan", file: "authority/authority.ts", from: 'if (!plan) return refuse("plan_required");', to: "" },
	{ name: "authority stores a new plan the draft does not name", file: "authority/authority.ts", from: "plan.id !== d.plan || ", to: "" },
	{ name: "a stored plan is requested again", file: "authority/authority.ts", from: 'if (await one(c, "select from change_plan where id = $1", [plan.id])) return refuse("plan_exists");', to: "" },
	{
		name: "plan_exists is judged before the chain heads",
		file: "authority/authority.ts",
		from: '\t\t\t\t\t\tif (await one(c, "select from change_plan where id = $1", [plan.id])) return refuse("plan_exists");\n',
		to: "",
		also: { from: "\t\treturn {\n\t\t\tok: true,\n\t\t\tvalue: (db?: Db) =>", to: '\t\tif (d.kind === "infra.change" && plan && (await one(pool, "select from change_plan where id = $1", [plan.id]))) return { ok: false, reason: "plan_exists" };\n\t\treturn {\n\t\t\tok: true,\n\t\t\tvalue: (db?: Db) =>' },
	},
	{ name: "apply skips treasury's recheck", file: "infra/infra.ts", from: "const checked = await recheckAll(c, q.id, at);", to: 'const checked: RecheckResult = "ok";' },
	{ name: "a reservation no longer open only defers the change", file: "infra/infra.ts", from: 'if (checked === "unknown_reservation") {', to: "if (false) {" },
	{ name: "a stale feed fails the plan for good", file: "infra/infra.ts", from: 'if (checked === "unknown_reservation") {', to: 'if (checked !== "ok") {' },
	{ name: "treasury's recheck judges only the open reservations", file: "infra/infra.ts", from: '"select id from reservation where action_request = $1"', to: "\"select id from reservation where action_request = $1 and state = 'open'\"" },
	{ name: "a plan with a cost and no reservation passes the recheck", file: "infra/infra.ts", from: '> 0 ? "unknown_reservation" : "ok"', to: '> 0 ? "ok" : "ok"' },
	{ name: "apply calls again while a change is in flight", file: "infra/infra.ts", from: 'return refuse("in_flight");', to: "void 0;" },
	{ name: "the owner releases by hand a plan's reservation after its change was attempted", file: "treasury/treasury.ts", from: 'return attempted.rowCount ? "change_attempted" : null;', to: "return null;" },
	{ name: "a plan that costs nothing goes to treasury", file: "authority/authority.ts", from: "a.amount_cents > 0)) {", to: "a.amount_cents >= 0)) {" },
	{ name: "a new plan of another entity or business is accepted", file: "authority/authority.ts", from: " || parsed.value.entity !== entity || parsed.value.business !== d.business", to: "" },
	{ name: "a failed plan frees its earliest month first", file: "infra/infra.ts", from: "order by r.month desc nulls last", to: "order by r.month asc nulls last" },
	{ name: "a retry frees each month under a fresh key", file: "infra/infra.ts", from: "key: `${plan}/free/${id}`", to: "key: `${plan}/free/${id}/${Date.now()}`" },
	{ name: "a vote or the S1 approval takes a spend delegation for an infra one", file: "infra/infra.ts", from: "kind = 'infra' order by version desc limit 1\", [role]", to: "kind in ('infra', 'spend') order by version desc limit 1\", [role]" },
	// L48: a resource names an approved infra template by its SHA-256, and apply hands that template over.
	{ name: "L48: a plan names a template whose SHA-256 is not the version's", file: "infra/infra.ts", from: "if (v.sha256 !== ref.sha256 || templateSha(v.template) !== ref.sha256) return \"template_mismatch\";", to: "" },
	{ name: "L48: a plan names a draft template", file: "infra/infra.ts", from: 'if (!usable(x, v)) return "template_not_approved";', to: "" },
	{ name: "L48: a plan names another venture's template", file: "infra/infra.ts", from: "if (!v || (v.business !== null && v.business !== business)) return", to: "if (!v) return" },
	{ name: "L48: a plan gives other variables than the template's", file: "infra/infra.ts", from: '[...v.variables].sort().join() ? null : "wrong_variables"', to: '[...v.variables].sort().join() ? null : null' },
	{ name: "L48: a withdrawn template is handed over", file: "infra/infra.ts", from: '!(usable(r.target, v) || v.status === "deprecated") || ', to: "" },
	{ name: "L48: apply hands over no template", file: "infra/infra.ts", from: "atCall, v ? v.template : null)", to: "atCall, null)" },
	// L45: control's minute driver hands each delegated plan's next change to the executor's port, once.
	{ name: "L45: the driver hands a change over without the check right before it", file: "infra/infra.ts", from: 'const refused = await recheck();\n\t\t\t\treturn refused ? { outcome: "refused", refused } : r.port.apply(call);', to: "return r.port.apply(call);" },
	{ name: "L45: the driver sends a plan whose change is in flight again", file: "infra/infra.ts", from: 'and not ${inFlight("p.id")} order by p.id', to: "order by p.id" },
	{ name: "L45: the driver records no reconciled answer", file: "infra/infra.ts", from: 'if (s.outcome === "succeeded" || s.outcome === "failed") {', to: "if (false) {" },
	{ name: "L45: the driver keeps a change that never landed in flight", file: "infra/infra.ts", from: '} else if (s.outcome === "withdrawn")\n', to: "} else if (false)\n" },
	{ name: "L45: the driver never reconciles", file: "infra/infra.ts", from: "if (open.length) {", to: "if (false) {" },
	// L156: the stack's shipped templates, and the variables control fills in.
	{ unit: true, name: "L156: a session keeps the variables it gave", file: "infra/stack.ts", from: "variables: m.variables(of) }", to: "variables: { ...m.variables(of), ...(r!.template as { variables?: object }).variables } }" },
	{ unit: true, name: "L156: a change that names no template goes to the board", file: "infra/stack.ts", from: "r.template === undefined && [", to: "false && [" },
	{ unit: true, name: "L156: a plan makes a resource in another group", file: "infra/stack.ts", from: "if (!id.value.startsWith(under) || !name", to: "if (!name" },
	{ unit: true, name: "L156: a plan makes a child of the template's resource", file: "infra/stack.ts", from: "!name || name.includes(\"/\")", to: "!name" },
	{ unit: true, name: "L156: a plan names another region than the resource's", file: "infra/stack.ts", from: "if (m.region && x.region !== s[m.region])", to: "if (false)" },
	{ unit: true, name: "L156: one venture's plan makes another's runner", file: "infra/stack.ts", from: "(name === runnerJob(business) ? null", to: "(name ? null" },
	{ unit: true, name: "L156: a domain whose agreements the owner never accepted is bought", file: "infra/stack.ts", from: "return accepted.includes(domainOf({ name })) ? null", to: "return name ? null" },
	{ unit: true, name: "L156: a template is filled without a setting it needs", file: "infra/stack.ts", from: "if (missing.length) return {", to: "if (false) return {" },
	{ unit: true, name: "L156: the CI image may be named by a tag", file: "infra/stack.ts", from: "{1,200}@sha256:[0-9a-f]{64}$/", to: "{1,200}[:@]/" },
	{ unit: true, name: "L156: a registrant's country may be any text", file: "infra/stack.ts", from: " || !/^[A-Z]{2}$/.test(x.country)", to: "" },
	{ unit: true, name: "L156: the registrar's agreements may be for any top-level domain", file: "infra/stack.ts", from: "TOP_LEVEL.includes(d) && ", to: "" },
	{ unit: true, name: "L156: a shipped template changes under its version", file: "infra/stack/venture-domain.json", from: "\"autoRenew\": true", to: "\"autoRenew\": false" },
	{ unit: true, name: "L156: no log line names a setting a template lacks", file: "infra/stack.ts", from: "(missingOf(t.slug, s).length ? [", to: "(false ? [" },
];

const copy = (): string => wholeCopy(repo, "control-infra-mutant-");

const DB = (f: string) => f.endsWith(".db.test.ts");
const UNIT = (f: string) => f === "stack.unit.test.ts";

async function suite(dir: string, files: (f: string) => boolean): Promise<Failure | null> {
	const cwd = join(dir, "packages/control/infra");
	try {
		await run(process.execPath, ["--test", "--test-concurrency=1", ...readdirSync(cwd).filter(files)], { cwd, env: process.env, maxBuffer: 1 << 26 });
		return null;
	} catch (err) {
		return failure(err);
	}
}

async function mutant(m: Mutation): Promise<string> {
	let source = readFileSync(join(repo, "packages/control", m.file), "utf8");
	for (const e of m.also ? [m, m.also] : [m]) {
		const count = source.split(e.from).length - 1;
		if (count !== 1) return `FAIL ${m.name}: the target text appears ${count} times in ${m.file}, not once`;
		source = source.replace(e.from, () => e.to);
	}
	const dir = copy();
	try {
		writeFileSync(join(dir, "packages/control", m.file), source);
		const failed = await judged(() => suite(dir, m.unit ? UNIT : DB));
		return failed ? caught(m.name, failed) : `FAIL ${m.name}: the suite still passes`;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

answerCheck(join(repo, "packages/control"), all);
const names = process.argv.slice(2);
const mutations = names.length ? all.filter((m) => names.some((n) => m.name.includes(n))) : all;
if (!mutations.length) {
	console.log(`FAIL no mutation's name contains ${names.join(" or ")}`);
	process.exit(1);
}
const baseline = copy();
const broken = await suite(baseline, (f) => mutations.some((m) => (m.unit ? UNIT : DB)(f))).finally(() => rmSync(baseline, { recursive: true, force: true }));
if (broken) {
	console.log(unmutatedFails(broken));
	process.exit(1);
}
const lines: string[] = [];
for (const m of mutations) console.log((lines[lines.length] = await mutant(m)));
const survived = lines.filter(failsSuite).length;
console.log(survived ? `${survived} of ${mutations.length} mutations survived or broke the copy` : `all ${mutations.length} mutations caught`);
process.exit(survived ? 1 : 0);
