// The reads behind the views of tools.ts that a run reads through `query`
// (docs/spec/06-agents-and-models.md#runtime-contract). A view answers from the records of the run's
// own task and its role's scope: a venture's role reads its venture, a director the ventures its staffing pool holds, a
// department's worker its task's own venture, and the company's leads the entity. Nothing it answers holds a customer's
// contact or a secret, and what an outsider wrote carries the label `untrusted`.
//
// A reviewer.acceptance run reads the views of the task it reviews, as the role that ran it, so it judges a result on
// the facts its author read.
import type pg from "pg";
import type { RoleTitle } from "../../core/authority/kinds.ts";
import { MICROS_PER_CENT } from "../../core/cents.ts";
import type { AgentRunId, BusinessId, LegalEntityId, RoleId, TaskId } from "../../core/ids.ts";
import { STEP_CONNECTORS } from "../../core/connector/lifecycle.ts";
import { KINDS as LIBRARY_KINDS, TAGGED } from "../../core/library/library.ts";
import { METRICS } from "../../core/metrics/registry.ts";
import { DEPARTMENTS, LEADS } from "../../core/staffing/staffing.ts";
import { REVIEW_TYPE } from "../../core/tasks/accept.ts";
import { type Registry, typeNamed } from "../../core/tasks/registry.ts";
import type { Schema } from "../../core/tasks/schema.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { derive } from "../../core/treasury/treasury.ts";
import { monthOf } from "../accountability/accountability.ts";
import { standingView } from "../authority/standing.ts";
import { vendorRows } from "../authority/vendors.ts";
import { resultsOf, TEST_OF } from "../research/market-test.ts";
import type { Brain } from "../brain/brain.ts";
import { readTranscript } from "../../audit/transcripts.ts";
import type { Receiver } from "../../connectors/processor/receive.ts";
import { launchBlockers } from "../compliance/gate.ts";
import { documentsOf, filedOffer, launches } from "../compliance/launch.ts";
import { loadLibrary } from "../compliance/library.ts";
import { IN_FORCE, ref } from "../compliance/playbook.ts";
import { spendIn } from "../ledger/inference.ts";
import { openSuspense } from "../ledger/ledger.ts";
import { VENDOR_TERMS } from "../research/terms.ts";
import { type FilesPort, filesOf, type Library, type LibraryFiles } from "../library/library.ts";
import { SEARCHES, type WebAnswer, type WebAsk, type WebPort } from "../../core/web/sites.ts";
import { questionsOf } from "../tasks/consult.ts";
import { type InboxConfig, inboxOf } from "../tasks/inbox.ts";
import { stateOn } from "../treasury/treasury.ts";
import { type Hosting, hostingView } from "./hosting.ts";
import type { Joinable } from "./joined.ts";
import { type Answer, type ReadView, type View, VIEWS } from "./tools.ts";

export type ViewsConfig = {
	joined: Joinable;
	entity: LegalEntityId;
	tz: string;
	registry: Registry;
	// The operating policy's loop.wip stage limits.
	wip: Readonly<Record<string, number>>;
	// Each route's weekly share for workers, in basis points, which the staffing allowances split.
	workersShare: number;
	// The address of a venture's app, when the ventures' domain is set.
	site?: (app: string) => string;
	// Where the company's Azure resources go.
	hosting?: Hosting;
	// The review board's titles, which read every change plan.
	board: readonly string[];
	inbox: InboxConfig;
	// Where checkout runs, which decides whether counsel's confirmations count.
	environment: Receiver["environment"];
	library: Pick<Library, "search">;
	// The executor's read of a design or code version's files, or null where no executor serves them.
	libraryFiles?: FilesPort | null;
	// The executor's read of a public page or source, or null where no executor serves it.
	web?: WebPort | null;
	brain: Pick<Brain, "browse" | "read" | "search"> | null;
	// A session's stored record, by run, or null where control has no transcript store.
	transcript?: ((run: string) => Promise<string | null>) | null;
};
// Who a view is read as: the run's own role and task, or a reviewed run's.
export type Reader = { id: AgentRunId | string; role: RoleId; task: TaskId };
// What a call asks for from outside the database, read before its transaction, which holds the audit chains: a session's
// record, a design or code version's files, or a public page. Null where it asks for none or it was not found.
export type Stored = { transcript: string | null; files: LibraryFiles | null; web: WebAnswer | null };
type Refused = { refused: string; message: string };
type V = {
	db: pg.PoolClient;
	cfg: ViewsConfig;
	as: Reader;
	// The calling run itself, which a logged search names.
	caller: Reader;
	title: RoleTitle;
	business: BusinessId | null;
	task: { type: string; input: Record<string, any>; business: BusinessId | null; adhoc: { role: string; skill: string } | null };
	ask: Record<string, unknown>;
	at: Instant;
	stored: Stored;
};

const refuse = (refused: string, message: string): Refused => ({ refused, message });
const isRefused = (v: unknown): v is Refused => typeof v === "object" && v !== null && "refused" in v && "message" in v;
// Rows as JSON, so a count or a sum of cents is a number and a time is its ISO text.
const rows = async (v: Pick<V, "db">, sql: string, values: unknown[]): Promise<any[]> => (await v.db.query(`select to_jsonb(q) as j from (${sql}) q`, values)).rows.map((r) => r.j);
const row = async (v: Pick<V, "db">, sql: string, values: unknown[]): Promise<any | null> => (await rows(v, sql, values))[0] ?? null;
const untrusted = (value: unknown) => ({ label: "untrusted" as const, value });
// Requests with the text each `mail.send` among them would send, which its action names only by its hash. Whoever
// decides or reviews a message reads what it says. An agent wrote it from a customer's words, so it is labeled
// untrusted.
const MESSAGE = "(select m.body from mail_body m where q.action ->> 'kind' = 'mail.send' and m.sha256 = q.action ->> 'body_sha256') as message";
// What the owner answered on a request they were asked to carry out by hand, with why when they did not.
const BY_HAND = "(select jsonb_build_object('outcome', case e.payload ->> 'trigger' when 'owner_did' then 'done' else 'not_done' end, 'reason', e.payload ->> 'reason', 'at', e.at) from event e where e.type = 'action.transitioned' and e.payload ->> 'trigger' in ('owner_did', 'owner_did_not') and e.payload ->> 'action_request' = q.id limit 1) as owner_answer";
// Why treasury reserved nothing for a request someone had approved, such as an exhausted category or a stale bank feed.
const TREASURY = "case q.state when 'rejected' then (select e.payload ->> 'reason' from event e where e.type = 'treasury.rejected' and e.payload -> 'fields' ->> 'action_request' = q.id limit 1) end as treasury_refused";
const withMessage = (r: any) => {
	const { message, ...rest } = r;
	return message === null ? rest : { ...rest, message: untrusted(message) };
};

// The department each lead answers for.
const DEPARTMENT: Partial<Record<RoleTitle, string>> = Object.fromEntries(DEPARTMENTS.map((d) => [LEADS[d], d]));

// Scope -------------------------------------------------------------------------------------------------------------

const WIDE: readonly RoleTitle[] = ["owner", "ceo", "controller", "compliance", "platform_lead", "independent_reviewer"];
// The businesses a role reads, as ids, or null for every one of the entity.
async function scope(v: V): Promise<string[] | null> {
	if (v.business) return [v.business];
	if (WIDE.includes(v.title)) return null;
	const own = v.task.business ? [v.task.business as string] : [];
	if (v.title !== "director") return own;
	return [...own, ...(await rows(v, "select distinct business from staffing_allowance where entity = $1 and holder = 'venture' and pool = $2 and business is not null", [v.cfg.entity, v.as.role])).map((r) => r.business as string)];
}
// The one business a view is about: the one the call names, else the role's, else the task's.
async function ofBusiness(v: V): Promise<string | Refused> {
	const asked = v.ask.business ?? v.business ?? v.task.business ?? v.task.input.business;
	if (typeof asked !== "string") return refuse("bad_input", "name the business");
	const may = await scope(v);
	if (may && !may.includes(asked)) return refuse("not_in_scope", "you read your own venture, or one your role answers for");
	return (await v.db.query("select from business where id = $1 and entity = $2", [asked, v.cfg.entity])).rowCount ? asked : refuse("unknown_business", "no business of the company has that id");
}
// The record a view is about: the one the run's task names, or, from a role that reads them all, the one the call names.
const named = (v: V, key: string): string | Refused => {
	const id = v.ask[key] ?? v.task.input[key];
	return typeof id === "string" ? id : refuse("bad_input", `your task names no ${key}: name one`);
};

// Reads -------------------------------------------------------------------------------------------------------------

const OPEN_TASK = "('open', 'claimed', 'waiting')";
const OPEN_TICKET = "('new', 'triaged', 'in_progress', 'in_review', 'verifying')";
const KEY_RESULTS = `(select coalesce(jsonb_agg(jsonb_build_object('key_result', k.id, 'metric', k.metric, 'baseline', k.baseline, 'target', k.target, 'deadline', k.deadline,
	'latest', (select jsonb_build_object('value', m.value, 'as_of', m.as_of) from metric_reading m where m.metric = k.metric and m.entity = o.entity and m.business is not distinct from o.business order by m.as_of desc, m.recorded_at desc limit 1)) order by k.id), '[]') from key_result k where k.objective = o.id)`;
const staff = (v: V, where: string, values: unknown[]) =>
	rows(
		v,
		`select w.role, w.skill, w.task_types, w.route, w.allowance_bps, w.state, (select count(*) from task t where t.owner_role = w.role and t.state in ${OPEN_TASK}) as open_tasks
		from worker w where w.state <> 'retired' and ${where} order by w.hired_at, w.role`,
		values,
	);

async function venture(v: V): Promise<unknown> {
	const b = await ofBusiness(v);
	if (isRefused(b)) return b;
	const one = [b];
	return {
		business: await row(v, "select b.id, b.name, b.state, (select max(t.at) from venture_transition t where t.business = b.id) as state_since from business b where b.id = $1", one),
		roles: await rows(v, "select id as role, name as title from role where business = $1 and name <> 'worker' order by name, id", one),
		workers: await staff(v, "w.business = $1", one),
		// When the bank feed last synced, and the last daily reconciliation, which the daily review follows.
		feed_as_of: (await row(v, "select feed_as_of from treasury where entity = $1", [v.cfg.entity]))?.feed_as_of ?? null,
		reconciled: await row(v, "select planned_at, state, output, reason from cycle_run where entity = $1 and loop = 'reconcile.daily' order by planned_at desc limit 1", [v.cfg.entity]),
		// Each metric's two latest readings, newest first.
		metrics: await rows(v, "select metric, jsonb_agg(jsonb_build_object('value', value, 'as_of', as_of) order by n) as readings from (select metric, value, as_of, row_number() over (partition by metric order by as_of desc, recorded_at desc) as n from metric_reading where business = $1) r where n <= 2 group by metric order by metric", one),
		// The offers customers see: a message or a site promises nothing past them.
		offers: await rows(v, "select distinct on (digest) kind, name, price_cents, refund_window_days, delivery_days, terms, registered_at from offer where business = $1 order by digest, id desc", one),
		// What serves now, with the address a customer opens.
		site: await row(v, "select payload ->> 'app' as app, payload ->> 'commit' as commit, payload ->> 'revision' as revision, at from event where business = $1 and type = 'release.deployed' order by seq desc limit 1", one).then((s) => s && { ...s, address: v.cfg.site?.(s.app) ?? null }),
		mail: await row(v, "select sender_name, disclosure, sender_email from mail_identity where business = $1 order by id desc limit 1", one),
		connectors: await rows(v, "select id as connector, provider, state from connector where business = $1 order by provider, id", one),
		ceilings: await rows(v, "select id as ceiling, kind, limit_cents, used_cents, experiment from ceiling where business = $1 order by id", one),
		// Its market test: until it passes, the venture gets no second tranche.
		market_test: (await tests(v, `x.id = ${TEST_OF("$1::text")}`, b))[0] ?? null,
		contribution_cents: (await row(v, "select coalesce(-sum(amount_cents), 0) as n from posting where business = $1 and account between '4000' and '5400'", one)).n,
		// The venture's own ledger: revenue is negative and a cost positive, as posted.
		ledger: await rows(v, "select p.account, a.name, coalesce(sum(p.amount_cents) filter (where j.effective_on >= date_trunc('month', $2::timestamptz)::date), 0) as this_month_cents, sum(p.amount_cents) as total_cents from posting p join journal_entry j on j.id = p.entry join account a on a.code = p.account where p.business = $1 group by 1, 2 order by 1", [b, v.at]),
		// The launch gate's last decision on each offer digest it ran on.
		launch_gate: await rows(v, "select distinct on (o.payload ->> 'case') o.payload ->> 'case' as case, o.payload ->> 'product' as product, o.payload ->> 'offer_digest' as offer_digest, c.state, d.payload ->> 'outcome' as outcome, d.payload -> 'launch' -> 'failures' as failures, d.at as decided_at from event o join compliance_case c on c.id = o.payload ->> 'case' left join event d on d.type = 'case.decided' and d.payload ->> 'case' = c.id where o.business = $1 and o.type = 'case.opened' and o.payload ->> 'reason' = 'launch' order by o.payload ->> 'case', d.seq desc nulls last", one),
		launch_tests: await rows(v, "select area, evidence, recorded_at from launch_test where business = $1 order by area", one),
		open_tickets: await rows(v, `select id as ticket, kind, severity, state, due_at, owner_role as owner from ticket where business = $1 and state in ${OPEN_TICKET} order by severity, due_at nulls last, id limit 100`, one),
		library: await rows(v, "select distinct on (l.item) l.item, i.kind, i.name as slug, l.version, l.recorded_at from library_instance l join library_item i on i.id = l.item where l.business = $1 order by l.item, l.seq desc", one),
		// The pitch the venture was funded on, whose partners and packets are its bill of materials.
		pitch: await row(v, "select p.idea, p.name, p.stack_budget_cents, p.offer_kind, p.partners, p.owner_minutes, p.packets, p.readiness from idea i join pitch p on p.idea = i.id where i.business = $1 order by p.id desc limit 1", one),
		provisioning: await rows(
			v,
			`select p.id as plan, p.label, p.state, p.accepted_at, (select coalesce(jsonb_agg(jsonb_build_object('step', s.step, 'kind', s.kind, 'owner', s.owner_role, 'state', s.state, 'reason', s.reason) order by s.step), '[]') from provisioning_step s where s.plan = p.id) as steps
			from provisioning_plan p where p.business = $1 order by p.accepted_at`,
			one,
		),
	};
}

// The commit a release task is about: its input's, or the one its deploy.release names.
async function release(v: V): Promise<unknown> {
	const b = await ofBusiness(v);
	if (isRefused(b)) return b;
	const request = typeof v.task.input.request === "string" ? await row(v, "select id as request, state, action from action_request where id = $1 and action ->> 'kind' = 'deploy.release' and action ->> 'business' = $2", [v.task.input.request, b]) : null;
	const commit = v.ask.commit ?? v.task.input.commit ?? request?.action.commit;
	if (typeof commit !== "string") return refuse("bad_input", "your task names no commit: name one");
	const of = [b, commit];
	const serving = await row(v, "select payload ->> 'app' as app, payload ->> 'commit' as commit, payload ->> 'revision' as revision, at from event where business = $1 and type = 'release.deployed' order by seq desc limit 1", [b]);
	return {
		commit,
		ci: await row(v, "select status, green, jobs, read_at from ci_result where business = $1 and commit_sha = $2 order by id desc limit 1", of),
		// The latest build of the commit's image, which its preview needs. The end of a failed build's log is what
		// the repository's own code printed.
		build: await row(v, "select state, queued_at, ended_at, image, detail from image_build where business = $1 and commit_sha = $2 order by id desc limit 1", of).then((b) => b && { ...b, detail: b.detail === null ? null : untrusted(b.detail) }),
		previews: await rows(v, "select payload ->> 'app' as app, payload ->> 'image' as image, payload ->> 'revision' as revision, at from event where business = $1 and type = 'release.previewed' and payload ->> 'commit' = $2 order by seq desc", of),
		checks: (await rows(v, "select id::text as preview_check, revision, qa_role as by, passed, findings, checked_at from preview_check where business = $1 and commit_sha = $2 order by id desc", of)).map((c) => ({ ...c, findings: untrusted(c.findings) })),
		// The revision with the traffic, which a release names as its rollback. Null before the first release.
		serving,
		// The venture's apps: the ones its applied change plans made, and those it previewed before.
		apps: await rows(
			v,
			`select e.payload ->> 'app' as app from event e where e.business = $1 and e.type = 'release.previewed'
			union select regexp_replace(r ->> 'id', '^.*/', '') from change_plan p, jsonb_array_elements(p.body -> 'resources') r where p.business = $1 and p.state = 'applied' and r ->> 'id' ilike '%/containerApps/%'
			order by app`,
			[b],
		),
		open_tickets: await rows(v, `select id as ticket, severity, state, pull_request, due_at from ticket where business = $1 and severity in ('S1', 'S2') and state in ${OPEN_TICKET} order by severity, id`, [b]),
		// Each ticket in review, with the executor's latest read of whether this commit carries its merge, which a
		// release that names it in `fixes` needs: null until read, and read again every ten minutes until it merges.
		in_review: await rows(
			v,
			`select t.id as ticket, t.severity, t.pull_request, (select jsonb_build_object('in_commit', f.fixed, 'merged_at', f.merged_at, 'read_at', f.read_at) from fix_merge f
				where f.ticket = t.id and f.release_commit = $2 and '!' || f.merge_request = t.pull_request order by f.id desc limit 1) as merge from ticket t where t.business = $1 and t.state = 'in_review' order by t.id`,
			of,
		),
		request,
	};
}

// A venture's worker is not on the research team, and neither is another department's.
async function researcher(v: V): Promise<Refused | null> {
	if (v.title !== "worker") return null;
	return (await v.db.query("select from worker where role = $1 and department = 'research'", [v.as.role])).rowCount ? null : refuse("not_yours", "the research team and the company's leads read ideas");
}
// Market tests, each as registered, with the owner's answer (null while it waits), its loss cap, and what control
// counted of its orders and spend so far. `$1` in `which` is `of`.
async function tests(v: V, which: string, of: string): Promise<unknown[]> {
	const found = await rows(
		v,
		`select x.id as experiment, x.idea, x.hypothesis, x.registration, x.false_fail_bps, x.false_pass_bps, x.registered_at, l.id as loss_cap, l.used_cents as loss_cap_used_cents,
			case when a.experiment is null then null else jsonb_build_object('outcome', a.outcome, 'max_cents', a.max_cents, 'reason', a.reason, 'at', a.decided_at) end as owner, x.observed, x.passed, x.graded_at
		from experiment x join idea i on i.id = x.idea left join test_approval a on a.experiment = x.id left join ceiling l on l.experiment = x.id and l.kind = 'experiment_loss'
		where ${which} and i.entity = $2 order by x.registered_at desc, x.id`,
		[of, v.cfg.entity],
	);
	const out = [];
	for (const x of found) out.push({ ...x, results: await resultsOf(v.db, v.cfg.entity, x.experiment) });
	return out;
}
async function idea(v: V): Promise<unknown> {
	const no = await researcher(v);
	if (no) return no;
	const id = named(v, "idea");
	if (isRefused(id)) return id;
	const one = [id, v.cfg.entity];
	const head = await row(v, "select id as idea, stage, facts, archived_reason, filed_by, filed_at, business, owner_minutes_override from idea where id = $1 and entity = $2", one);
	if (!head) return refuse("unknown_idea", "no idea of the company has that id");
	const pitch = await row(v, "select id::text as pitch, name, stack_budget_cents, offer_kind, partners, readiness, owner_minutes, packets, filed_by, filed_at from pitch where idea = $1 and entity = $2 order by id desc limit 1", one);
	return {
		...head,
		cards: await rows(v, "select id as idea_card, author, card, merged, filed_at from idea_card where idea = $1 and entity = $2 order by filed_at, id", one),
		pattern_cards: await rows(v, "select p.id as pattern_card, p.author, p.card, p.filed_at from pattern_card p where p.idea = $1 and p.entity = $2 order by p.filed_at, p.id", one),
		evidence_packs: await rows(v, "select id as evidence_pack, author, pack, filed_at from evidence_pack where idea = $1 and entity = $2 order by filed_at desc, id desc limit 2", one),
		model_records: await rows(v, "select id as model_record, author, record, replaces, filed_at from model_record where idea = $1 and entity = $2 order by filed_at desc, id desc limit 2", one),
		simulation_runs: await rows(v, "select id as simulation_run, model, variant, rerun_of, seed, state, failure, result, submitted_at, finished_at from simulation_run where idea = $1 and entity = $2 order by submitted_at desc, id desc limit 50", one),
		simulation_reports: await rows(v, "select id as simulation_report, model, report, expected_loss_cents, loss_cap_cents, signal_chance_bps, min_signal_chance_bps, passes, false_fail_bps, false_pass_bps, filed_at from simulation_report where idea = $1 and entity = $2 order by filed_at desc, id desc limit 2", one),
		experiments: await tests(v, "x.idea = $1", id),
		pitch: pitch && {
			...pitch,
			challenges: await rows(v, "select challenger, changed_outcome, evidence_at, conclusion_at from funding_challenge where pitch = $1 order by recorded_at", [pitch.pitch]),
			readiness_reviews: await rows(v, "select title, advisor, outcome, notes, reviewed_at from readiness_review where pitch = $1 order by id", [pitch.pitch]),
			decisions: await rows(v, "select outcome, memo, tranche_cents, material, challenger, reason, decided_at from funding_decision where pitch = $1 order by id", [pitch.pitch]),
		},
	};
}

async function pipeline(v: V): Promise<unknown> {
	const no = await researcher(v);
	if (no) return no;
	const one = [v.cfg.entity];
	const brief = "id as idea, stage, coalesce(facts ->> 'buyer', facts ->> 'name') as buyer, coalesce(facts ->> 'problem', facts ->> 'offer') as problem, filed_by, filed_at";
	return {
		limits: v.cfg.wip,
		ideas: await rows(v, `select ${brief}, business from idea where entity = $1 and stage <> 'archived' order by filed_at, id`, one),
		// An idea a memo filed as archived never moved, so it was archived when it was filed.
		archived: await rows(
			v,
			`select ${brief}, archived_reason, coalesce((select e.at from event e where e.entity = $1 and e.type = 'idea.moved' and e.payload ->> 'idea' = idea.id order by e.seq desc limit 1), filed_at) as archived_at
			from idea where entity = $1 and stage = 'archived' order by archived_at desc, id desc limit 200`,
			one,
		),
		experiments: await rows(v, "select x.id as experiment, x.idea, i.business, x.registration ->> 'metric' as metric, x.registration -> 'pass_at_least' as pass_at_least, x.registered_at, a.outcome as owner, a.reason as owner_reason, a.decided_at as owner_at, x.observed, x.passed, x.graded_at from experiment x join idea i on i.id = x.idea left join test_approval a on a.experiment = x.id where i.entity = $1 order by x.registered_at desc limit 100", one),
		// The Research lead's last weekly ranking.
		ranking: await row(v, "select r.body, r.recorded_at from task_report r join agent_run a on a.id = r.run where a.entity = $1 and r.kind = 'research.ranking' order by r.recorded_at desc limit 1", one),
	};
}

async function treasuryView(v: V): Promise<unknown> {
	const { state, policy } = await stateOn(v.db, v.cfg.entity, v.at);
	const d = derive(state, policy);
	const one = [v.cfg.entity];
	const x = await spendIn(v.db, v.cfg.entity, v.at);
	return {
		at: v.at,
		cleared_cents: d.cleared,
		reserve_cents: d.reserveTarget,
		committed_cents: d.obligations,
		free_cash_cents: d.freeCash,
		limit_basis_cents: state.limitBasis,
		// What agents' sessions on API keys cost this month and may cost. Null while every account is a plan login.
		agent_spend: x && { month: x.month, spent_cents: Math.round(x.spent_micros / MICROS_PER_CENT), running_up_to_cents: Math.ceil(x.going_micros / MICROS_PER_CENT), ...x.held, accounts: x.accounts },
		envelopes: d.envelopes,
		last_review: await row(v, "select id as event, at from event where entity = $1 and type = 'treasury.reviewed' order by at desc, seq desc limit 1", one),
		ceilings: await rows(v, "select c.id as ceiling, c.business, c.kind, c.limit_cents, c.used_cents, c.experiment, c.vendor from ceiling c join business b on b.id = c.business where b.entity = $1 order by c.id limit 200", one),
		reservations: await rows(v, "select r.id as reservation, r.business, r.vendor, r.category, r.amount_cents, r.approver, r.requested_at, r.month from reservation r left join business b on b.id = r.business where coalesce(r.entity, b.entity) = $1 and r.state = 'open' order by r.requested_at desc, r.id limit 200", one),
		obligations: await rows(v, "select o.id as obligation, o.business, o.kind, o.amount_cents, o.due_on from obligation o where o.entity = $1 and o.closed_at is null order by o.due_on nulls last, o.id limit 200", one),
		// Each venture's contribution over its life: revenue less its own costs.
		ventures: await rows(v, "select b.id as business, b.name, b.state, coalesce(-sum(p.amount_cents) filter (where p.account between '4000' and '5400'), 0) as contribution_cents from business b left join posting p on p.business = b.id where b.entity = $1 and not b.research group by b.id order by b.id", one),
		// More owner cash the CEO asked for in the last 90 days, and what the owner answered.
		owner_capital: await rows(v, `select o.id as owner_exception, o.business, e.at as proposed_at, (e.payload -> 'owner_capital' ->> 'commitment_cents')::bigint as commitment_cents, coalesce(a.payload -> 'owner_capital' ->> 'outcome', 'waiting') as state, a.payload -> 'owner_capital' ->> 'reason' as reason, a.at as answered_at
			from event e join owner_exception o on o.id = e.payload ->> 'owner_exception' left join event a on a.type = 'owner.exception_cleared' and a.payload ->> 'owner_exception' = o.id
			where e.entity = $1 and e.type = 'owner.exception_opened' and e.payload ? 'owner_capital' and e.at > $2::timestamptz - interval '90 days' order by e.at desc, o.id`, [v.cfg.entity, v.at]),
		memo: await row(v, "select id as event, at, payload -> 'ranking' as ranking from event where entity = $1 and type = 'capital.memo' order by seq desc limit 1", one),
	};
}

async function close(v: V): Promise<unknown> {
	const month = v.ask.period ?? v.task.input.period;
	if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return refuse("bad_input", "your task names no period: name a month, YYYY-MM");
	const first = `${month}-01`;
	const of = [v.cfg.entity, first];
	const inMonth = "j.effective_on >= $2::date and j.effective_on < $2::date + interval '1 month'";
	return {
		period: month,
		closed: !!(await row(v, "select period from closed_period where entity = $1 and period = left($2, 7)", of)),
		// Debits are positive and credits negative, so a balanced ledger's column sums to zero.
		trial_balance: await rows(v, `select p.account, a.name, coalesce(sum(p.amount_cents) filter (where ${inMonth}), 0) as month_cents, sum(p.amount_cents) as balance_cents from posting p join journal_entry j on j.id = p.entry join account a on a.code = p.account where j.entity = $1 and j.effective_on < $2::date + interval '1 month' group by 1, 2 order by 1`, of),
		reconciliations: await rows(v, "select planned_at, state, output, reason from cycle_run where entity = $1 and loop = 'reconcile.daily' and planned_at >= $2::date and planned_at < $2::date + interval '1 month' + interval '1 day' order by planned_at", of),
		statement: await row(v, "select count(*) as lines, min(posted_on) as first, max(posted_on) as last, coalesce(sum(amount_cents), 0) as net_cents from statement_line where entity = $1 and posted_on >= $2::date and posted_on < $2::date + interval '1 month'", of),
		suspense: await openSuspense(v.db, v.cfg.entity),
		corrections: await rows(v, `select j.id as entry, j.reverses, j.effective_on, j.memo from journal_entry j where j.entity = $1 and j.reverses is not null and ${inMonth} order by j.effective_on, j.id`, of),
		subscriptions: await rows(v, "select s.id as subscription, s.business, s.vendor, s.plan_name, s.monthly_cents, s.renews_on, s.state from subscription s left join business b on b.id = s.business where coalesce(s.entity, b.entity) = $1 and s.state in ('active', 'renewal_due') and $2::date is not null order by s.id", of),
	};
}

// An effect no recorded call explains: the effect as the audit job read it, and what the trail holds near its time.
async function effect(v: V): Promise<unknown> {
	const { ref, connector } = v.task.input;
	const e = await row(v, "select payload, at from event where entity = $1 and type = 'effect.unexplained' and payload ->> 'ref' = $2 and payload ->> 'connector' = $3 order by seq desc limit 1", [v.cfg.entity, ref ?? null, connector ?? null]);
	if (!e) return refuse("no_effect", "your task names no unexplained effect");
	const near = [connector, e.payload.at ?? e.at];
	return {
		effect: e.payload,
		recorded_at: e.at,
		connector: await row(v, "select id as connector, business, provider, state from connector where id = $1", [connector]),
		calls: await rows(v, "select at, business, payload from event where type = 'provider.called' and payload ->> 'connector' = $1 and at between $2::timestamptz - interval '1 day' and $2::timestamptz + interval '1 day' order by seq limit 100", near),
		provider_events: await rows(v, "select id, type, charge, amount_cents, order_ref, occurred_at, received_at from processor_event where connector = $1 and occurred_at between $2::timestamptz - interval '1 day' and $2::timestamptz + interval '1 day' order by occurred_at, id limit 100", near),
		owner_acts: await rows(v, "select x.id as owner_exception, x.act, x.opened_at, x.cleared_at from owner_exception x left join business b on b.id = x.business where coalesce(b.entity, $1) = $1 and x.opened_at > $2::timestamptz - interval '14 days' order by x.opened_at desc limit 50", [v.cfg.entity, e.at]),
		hold: await row(v, "select id as hold, scope, scope_ref, class, placed_at, released_at from hold where id = $1", [v.task.input.hold ?? null]),
	};
}

async function manager(v: V): Promise<unknown> {
	const { manager: m, month } = v.task.input;
	if (typeof m !== "string" || typeof month !== "string") return refuse("no_manager", "your task reviews no manager");
	const { from, to } = monthOf(`${month}-15T12:00:00.000Z`, v.cfg.tz);
	const during = [m, from, to];
	return {
		manager: await row(v, "select id as role, name as title, business from role where id = $1", [m]),
		month,
		// Each turn that ended in the month, with its follow-up and the actions its holder took.
		turns: await rows(
			v,
			`select t.followup, t.level, t.opened_at, t.due_at, t.ended_at, t.outcome, f.kind, f.source, f.item, f.business, f.priority, f.closed_at,
				(select coalesce(jsonb_agg(jsonb_build_object('action', a.action, 'at', a.at, 'until', a.until) order by a.n), '[]') from followup_action a where a.followup = f.id and a.by_role = t.role) as actions
			from followup_turn t join followup f on f.id = t.followup where t.role = $1 and f.entity = '${v.cfg.entity}' and t.ended_at >= $2 and t.ended_at < $3 order by t.ended_at, t.followup`,
			during,
		),
		objectives: await rows(v, `select o.id as objective, o.statement, o.state, o.deadline, o.reason, ${KEY_RESULTS} as key_results from objective o where o.owner_role = $1 and o.entity = $2 order by o.proposed_at desc limit 20`, [m, v.cfg.entity]),
	};
}

// Forecasts and what came of each, for their grading: an experiment's grade, an idea's stage or a venture's cash.
const forecasts = async (v: V): Promise<unknown> => ({
	forecasts: await rows(
		v,
		`select f.id as forecast, f.subject, f.kind, f.prediction, f.made_by, f.made_at, row_number() over (partition by f.subject order by f.made_at, f.id) = 1 as earliest,
			case when f.subject like 'exp\\_%' then (select jsonb_build_object('observed', x.observed, 'passed', x.passed, 'graded_at', x.graded_at) from experiment x where x.id = f.subject and x.graded_at is not null)
				when f.subject like 'idea\\_%' then (select jsonb_build_object('stage', i.stage, 'archived_reason', i.archived_reason, 'business', i.business, 'test', (select jsonb_build_object('observed', x.observed, 'passed', x.passed, 'graded_at', x.graded_at) from experiment x where x.idea = i.id and x.graded_at is not null order by x.graded_at limit 1)) from idea i where i.id = f.subject)
				when f.subject like 'biz\\_%' then (select jsonb_build_object('state', b.state, 'contribution_since_cents', (select coalesce(-sum(p.amount_cents), 0) from posting p join journal_entry j on j.id = p.entry where p.business = b.id and p.account between '4000' and '5400' and j.effective_on >= f.made_at::date)) from business b where b.id = f.subject)
			end as outcome
		from forecast f where f.entity = $1 order by f.made_at desc, f.id desc limit 200`,
		[v.cfg.entity],
	),
	scored: await rows(v, "select r.body, r.recorded_at from task_report r join agent_run a on a.id = r.run where a.entity = $1 and r.kind = 'scoring.monthly' order by r.recorded_at desc limit 3", [v.cfg.entity]),
});

async function objectives(v: V): Promise<unknown> {
	const may = await scope(v);
	const department = v.business ? null : (DEPARTMENT[v.title] ?? null);
	// The latest daily reading of each metric for the scope the caller sets objectives for: its venture, or the company.
	const read = new Map((await rows(v, "select distinct on (metric) metric, value, as_of from metric_reading where entity = $1 and business is not distinct from $2 order by metric, as_of desc, recorded_at desc", [v.cfg.entity, v.business])).map(({ metric, ...r }) => [metric, r]));
	return {
		objectives: await rows(
			v,
			`select o.id as objective, o.level, o.department, o.business, o.parent, o.statement, o.state, o.owner_role as owner, o.deadline, ${KEY_RESULTS} as key_results
			from objective o where o.entity = $1 and o.state in ('draft', 'active') and (o.level = 'company' or $2::text[] is null or o.business = any ($2) or o.department = $3) order by o.level, o.deadline, o.id limit 100`,
			[v.cfg.entity, may, department],
		),
		// The registered metrics, one of which each key result names.
		metrics: METRICS.map((m) => ({ metric: m.name, unit: m.unit, description: m.definition, latest: read.get(m.name) ?? null })),
	};
}

async function subscription(v: V): Promise<unknown> {
	const may = await scope(v);
	const id = v.ask.subscription ?? v.task.input.subscription ?? null;
	const found = await rows(
		v,
		`select s.id as subscription, s.business, s.owner_role as owner, s.vendor, s.plan_name, s.item_kind, s.seats, s.unit_cents, s.monthly_cents, s.billing_period, s.min_term_months, s.renews_on, s.notice_days, s.cancellation, s.on_no_decision, s.last_used_on, s.ends_on, s.state,
			(select coalesce(jsonb_agg(jsonb_build_object('reservation', r.id, 'month', r.month, 'amount_cents', r.amount_cents, 'state', r.state) order by r.month), '[]') from reservation r where r.subscription = s.id) as reservations
		from subscription s left join business b on b.id = s.business where coalesce(s.entity, b.entity) = $1 and ($2::text is null or s.id = $2) and (s.owner_role = $3 or $4::text[] is null or s.business = any ($4) or s.id = $5) order by s.renews_on nulls last, s.id limit 100`,
		[v.cfg.entity, id, v.as.role, may, v.task.input.subscription ?? null],
	);
	if (id !== null && !found.length) return refuse("unknown_subscription", "you answer for no subscription with that id");
	// Other prices the company holds for the same vendors.
	const quotes = await rows(v, "select vendor, quoted_at, period, unit_cents, min_term_months, source from vendor_quote where entity = $1 and vendor = any ($2) order by quoted_at desc limit 50", [v.cfg.entity, found.map((s) => s.vendor)]);
	return { subscriptions: found, quotes };
}

// The registry a purchase resolves against. The payment method's name and checkout domain are the owner's to see.
async function vendorsView(v: V): Promise<unknown> {
	return { vendors: (await vendorRows(v.db, v.cfg.entity, v.at)).map(({ checkout_domain: _, payment_ref, ...r }) => ({ ...r, payment_method: payment_ref !== null })) };
}

async function libraryView(v: V): Promise<unknown> {
	const { version, file } = v.ask;
	if ((version !== undefined || file !== undefined) && (v.ask.item === undefined || version === undefined)) return refuse("bad_input", "name the item and the version whose files you read");
	const item = v.ask.item ?? (v.ask.kind === undefined ? v.task.input.item : undefined);
	if (item === undefined) {
		const { kind, search = "", adapt = false } = v.ask;
		if (!LIBRARY_KINDS.includes(kind as never) || typeof search !== "string" || typeof adapt !== "boolean") return refuse("bad_input", `name an item, or a kind (${LIBRARY_KINDS.join(", ")}) with the words you search for`);
		// The search is logged under the calling run, whose report cites its id (G-81).
		const r = await v.cfg.library.search({ role: v.caller.role, kind: kind as never, query: search, adapt, run: v.caller.id });
		return r.ok ? r.value : refuse(r.reason, `the library refused the search: ${r.reason}`);
	}
	const may = await scope(v);
	const head = await row(v, "select id as item, kind, name as slug, business from library_item where id = $1 and entity = $2 and (business is null or $3::text[] is null or business = any ($3))", [item, v.cfg.entity, may]);
	if (!head) return refuse("unknown_item", "the library holds no item with that id that you may read");
	if (version !== undefined || file !== undefined) {
		const held = await row(v, "select version, status, files, texts, template from library_version where item = $1 and version = $2", [item, String(version)]);
		if (!held) return refuse("unknown_version", "the item has no such version: read it by item alone for its versions");
		if (TAGGED.includes(head.kind) && !v.stored.files) return refuse("files_unavailable", "the internal GitLab does not answer now: ask again in a few minutes");
		if (v.stored.files?.ok === false) return refuse("unknown_file", "the item's project holds no such file at the version's commit");
		const files = filesOf({ ...held, kind: head.kind }, v.stored.files);
		const answer = (x: object) => ({ ...head, version: held.version, status: held.status, ...x });
		if (file === undefined) return answer({ files: Object.keys(files) });
		if (file === "*") return answer({ files });
		return Object.hasOwn(files, String(file)) ? answer({ file, text: files[String(file)] }) : refuse("unknown_file", `the version has no such file: ${Object.keys(files).slice(0, 50).join(", ") || "read it by item and version for its paths"}`);
	}
	return {
		...head,
		versions: await rows(v, "select version, status, title, description, owner_role, author, reviewer, license, terms_case, files, variables, fits, provenance, nearest, states_policy, policy_reviewer, withdrawn_reason, submitted_at, approved_at, commit_sha from library_version where item = $1 order by string_to_array(version, '.')::integer[] desc limit 20", [item]),
		instances: await rows(v, "select distinct on (business) business, version, variables, recorded_at from library_instance where item = $1 and ($2::text[] is null or business = any ($2)) order by business, seq desc", [item, may]),
	};
}

async function claims(v: V): Promise<unknown> {
	const brain = v.cfg.brain;
	if (!brain) return refuse("unavailable", "control serves no brain here");
	const { claim, dir, search, scope: scopes, historical = false } = v.ask;
	const text = (x: unknown): x is string => typeof x === "string" && x !== "";
	if ([claim, dir, search].filter((x) => x !== undefined).length !== 1 || ![claim, dir, search].some(text) || typeof historical !== "boolean") return refuse("bad_input", "name one of claim (a claim's path or its clm_ id), dir (a directory of the brain) or search (words, with the scope to search)");
	const mode = historical ? "historical" : "current";
	const role = v.caller.role;
	const own = v.business ?? v.task.business;
	const r = text(claim)
		? await brain.read({ role, path: claim, mode, at: v.at })
		: text(dir)
			? await brain.browse({ role, dir, at: v.at })
			: await brain.search({ role, scopes: Array.isArray(scopes) ? scopes.filter(text) : text(scopes) ? [scopes] : own ? [`ventures/${own}`] : ["portfolio"], query: search as string, limit: 10, mode, at: v.at });
	return r.ok ? r.value : refuse(r.reason, `the brain refused the read: ${r.reason}`);
}

// The connectors of the ventures the reader answers for (docs/spec/03-domain-model.md#connector-lifecycle), with what
// a proposal and its approval rest on.
async function connectorsView(v: V): Promise<unknown> {
	const may = await scope(v);
	return {
		connectors: await rows(
			v,
			`select k.id as connector, k.provider, k.state, k.business, b.name as business_name, b.state as business_state,
				(select coalesce(jsonb_agg((e.payload - 'connector' - 'provider' - 'session') || jsonb_build_object('at', e.at) order by e.seq), '[]') from event e where e.type = 'connector.transitioned' and e.payload ->> 'connector' = k.id) as history,
				(select coalesce(jsonb_agg(jsonb_build_object('act', o.act, 'due', o.deadline, 'done_at', o.cleared_at) order by o.id), '[]') from event e join owner_exception o on o.id = e.payload ->> 'owner_exception' where e.type = 'owner.exception_opened' and e.payload ->> 'connector' = k.id) as asked_of_the_owner
			from connector k join business b on b.id = k.business where b.entity = $1 and ($2::text[] is null or k.business = any ($2)) order by k.state = 'revoked', b.name, k.provider, k.id`,
			[v.cfg.entity, may],
		),
		adapters: Object.entries(STEP_CONNECTORS).map(([provider, x]) => ({ provider, step: x.step })),
		terms_reviews: await rows(
			v,
			`select k.id as case, k.business, o.payload ->> 'activity' as activity, d.payload ->> 'outcome' as outcome, d.payload -> 'conditions' as conditions, d.payload -> 'data_classes' as data_classes, d.payload -> 'automated_access' as automated_access, d.payload -> 'agent_use' as agent_use, d.payload -> 'commercial_use' as commercial_use, d.payload ->> 'review_on' as review_on
			from compliance_case k join event o on o.type = 'case.opened' and o.payload ->> 'case' = k.id join lateral (select e.payload from event e where e.type = 'case.decided' and e.payload ->> 'case' = k.id order by e.seq desc limit 1) d on true
			where o.entity = $1 and o.payload ->> 'reason' = $3 and k.state = 'decided' and ($2::text[] is null or k.business = any ($2)) order by k.id desc`,
			[v.cfg.entity, may, VENDOR_TERMS],
		),
	};
}

// What a hire draws on: the allowances of the role's own venture, pool or department, its workers, and the staffing
// requests it made or may decide.
async function staffing(v: V): Promise<unknown> {
	const wide = v.title === "ceo" || v.title === "controller";
	const department = v.business ? null : (DEPARTMENT[v.title] ?? null);
	const [may, me] = [wide ? null : await scope(v), [v.cfg.entity, wide, v.business ? [v.business] : v.title === "director" ? await scope(v) : [], department, v.as.role]];
	const mine = (a: string) => `(${a}.entity = $1 and ($2 or ${a}.business = any ($3) or ${a}.department = $4))`;
	return {
		allowances: await rows(v, `select s.route, s.holder, s.business, s.department, s.director, s.pool, s.amount_bps, s.amount_bps - coalesce((select sum(w.allowance_bps) from worker w where w.entity = s.entity and w.route = s.route and w.state <> 'retired' and w.business is not distinct from s.business and w.department is not distinct from s.department and s.holder in ('venture', 'department')), 0) as unused_bps from staffing_allowance s where ${mine("s")} or (s.entity = $1 and $5 in (s.director, s.pool)) order by s.route, s.holder, s.business, s.department`, me),
		workers: await staff(v, "w.entity = $1 and ($2::text[] is null and $3 or w.business = any ($2) or w.department = $4)", [v.cfg.entity, may, wide, department]),
		requests: await rows(v, `select r.id as staffing_request, r.requester, r.business, r.department, r.act, r.worker, r.skill, r.task_types, r.route, r.allowance_bps, r.justification, r.decider, r.need_bps, r.facts, r.action_request, r.filed_at, q.state, (select jsonb_build_object('recommendation', i.recommendation, 'reason', i.reason, 'recorded_at', i.recorded_at) from staffing_input i where i.staffing_request = r.id) as controller from staffing_request r left join action_request q on q.id = r.action_request where ${mine("r")} or (r.entity = $1 and r.requester = $5) order by r.filed_at desc nulls last limit 50`, me),
		// What each route's Workers share still has to give, which only the CEO assigns.
		...(wide ? { routes: await rows(v, "select p.id as route, p.tool, p.billing, $2::int as workers_share_bps, $2::int - coalesce((select sum(s.amount_bps) from staffing_allowance s where s.entity = $1 and s.route = p.id and s.pool is null), 0)::int as unassigned_bps from plan_account p where p.removed is null order by p.route_order", [v.cfg.entity, v.cfg.workersShare]) } : {}),
		skills: [...new Set([...v.cfg.registry.types.values()].filter((t) => t.role === "worker").map((t) => t.skill))].sort(),
	};
}

// A change plan as the board reads it, with its votes and what became of it, or the plans still waiting on a vote.
async function changePlan(v: V): Promise<unknown> {
	const may = v.cfg.board.includes(v.title) ? null : await scope(v);
	const id = v.ask.change_plan ?? v.task.input.change_plan ?? null;
	const found = await rows(
		v,
		`select p.id as change_plan, p.business, p.requester, p.digest, p.body, p.state, p.submitted_at,
			(select coalesce(jsonb_agg(jsonb_build_object('title', c.title, 'vote', c.vote, 'checks', c.checks, 'fields', c.fields, 'voted_at', c.voted_at) order by c.voted_at), '[]') from change_vote c where c.plan = p.id and c.digest = p.digest) as votes,
			(select jsonb_build_object('ticket', r.ticket, 'approved_by', r.approved_by, 'due_at', r.due_at) from change_review r where r.plan = p.id) as review,
			(select q.id from action_request q where q.action ->> 'kind' = 'infra.change' and q.action ->> 'plan' = p.id order by q.id desc limit 1) as request,
			(select coalesce(jsonb_agg(jsonb_build_object('resource', c.resource, 'change', c.change, 'outcome', c.outcome, 'applied_at', c.applied_at) order by c.resource), '[]') from change_result c where c.plan = p.id) as results
		from change_plan p where p.entity = $1 and (p.id = $2 or $2::text is null and p.state = 'submitted') and ($3::text[] is null or p.business = any ($3) or p.requester = $4) order by p.submitted_at limit 20`,
		[v.cfg.entity, id, may, v.as.role],
	);
	return id !== null && !found.length ? refuse("unknown_change_plan", "you may read no change plan with that id") : { change_plans: found };
}

// A compliance case with its history and the reviewed playbooks its trigger matches, or the cases still open.
async function caseView(v: V): Promise<unknown> {
	const may = await scope(v);
	const id = v.ask.case ?? v.task.input.case ?? null;
	const found = await rows(
		v,
		`select c.id as case, c.business, c.state, c.review_on, (o.payload - 'case') as facts, o.actor as opened_by, o.at as opened_at,
			(select coalesce(jsonb_agg(jsonb_build_object('type', e.type, 'at', e.at, 'by', e.actor, 'detail', e.payload - 'case') order by e.seq), '[]') from event e where e.type in ('case.referred', 'case.decided', 'case.reopened') and e.payload ->> 'case' = c.id) as history,
			(select coalesce(jsonb_agg(h.payload ->> 'hold'), '[]') from event h where h.type = 'hold.placed' and h.payload ->> 'case' = c.id and exists (select from hold x where x.id = h.payload ->> 'hold' and x.released_at is null)) as holds
		from compliance_case c join event o on o.type = 'case.opened' and o.payload ->> 'case' = c.id
		where o.entity = $1 and (c.id = $2 or $2::text is null and c.state <> 'decided') and ($3::text[] is null or c.business = any ($3)) order by o.seq limit 50`,
		[v.cfg.entity, id, may],
	);
	if (id !== null && !found.length) return refuse("unknown_case", "you may read no case with that id");
	const questions = new Map(await Promise.all(found.map(async (c) => [c.case, await questionsOf(v.db, "compliance_case", c.case)] as const)));
	return { cases: found.map((c) => ({ ...c, questions: questions.get(c.case), playbooks: IN_FORCE.cases.filter((p) => p.trigger === c.facts.reason).map((p) => ({ playbook: ref(p), outcome: p.outcome, remedy: p.remedy, review_days: p.review_days, cites: p.cites })) })) };
}

// An agent's session, for a reader whose own case or challenge cites it (G-73). The calling run's role is the reader, also
// in a review, so a review opens no transcript its reviewer did not cite.
const PART = 20_000;
async function transcriptView(v: V): Promise<unknown> {
	const { run, reason, from = 0 } = v.ask;
	if (typeof run !== "string" || typeof reason !== "string") return refuse("bad_input", "name the run, and in reason why you read it");
	if (!Number.isSafeInteger(from) || (from as number) < 0) return refuse("bad_input", "from is a whole number, 0 or more");
	if (!v.cfg.transcript) return refuse("unavailable", "control serves no transcripts here");
	const r = await readTranscript(v.db, { get: async () => (v.stored.transcript === null ? null : Buffer.from(v.stored.transcript, "utf8")) }, v.cfg.entity, { role: v.caller.role }, run, reason);
	if (!r.ok) return refuse(r.reason, { not_permitted: "no open or past record of your own cites that run: submit transcript.hold with your case or the request you challenged", no_reason: "say in reason why you read it, in up to 200 characters", not_stored: "no transcript of that run is stored: it is deleted after thirty days unless a hold keeps it" }[r.reason]);
	const end = (from as number) + PART;
	return { run, characters: r.text.length, from, next: end < r.text.length ? end : null, text: untrusted(r.text.slice(from as number, end)) };
}

// What a call of the web view asks for: a page or a search to send, a read on file, or nothing, which lists its access.
function webAsked(ask: Record<string, unknown>): Refused | { send: WebAsk } | { read: string } | "access" {
	const { url, source, search, read, from = 0, ...other } = ask;
	if (!Number.isSafeInteger(from) || (from as number) < 0) return refuse("bad_input", "from is a whole number, 0 or more");
	const named = [url, source, read].filter((x) => x !== undefined).length;
	if (named > 1 || (source === undefined) !== (search === undefined) || Object.keys(other).length || [url, source, search, read].some((x) => x !== undefined && typeof x !== "string")) return refuse("bad_input", "name a url, or a source with its search, or a read");
	if (named === 0) return "access";
	return typeof read === "string" ? { read } : { send: typeof url === "string" ? { url } : { source: source as string, search: search as string } };
}

// One read of the public web, as the executor kept it. A run asks for pages and searches only under its own task
// type's access; a read on file is any research role's to read again, so a reviewer sees what a claim's author saw.
async function webView(v: V): Promise<unknown> {
	const asked = webAsked(v.ask);
	if (isRefused(asked)) return asked;
	const from = (v.ask.from ?? 0) as number;
	let id: string;
	if (asked !== "access" && "read" in asked) id = asked.read;
	else {
		const access = v.caller.id === v.as.id ? (v.cfg.registry.types.get(v.task.type)?.web ?? null) : null;
		if (!access) return refuse("not_yours", "your task type reads no public pages: name in read a web_ id a claim or a report cites");
		if (asked === "access") {
			const used = (await row(v, "select count(*)::int as n from web_read where task = $1", [v.caller.task])).n as number;
			return { sites: access.hosts, searches: SEARCHES.filter((s) => access.searches.includes(s.name)).map((s) => ({ source: s.name, finds: s.does })), reads: access.reads, reads_left: Math.max(0, access.reads - used) };
		}
		const w = v.stored.web;
		if (!w) return refuse("unavailable", "the executor did not answer");
		if (!w.ok) return refuse({ budget: "web_budget", site_limit: "web_site_limit", stopped: "stopped", bad_address: "bad_input" }[w.reason], w.detail);
		id = w.read;
	}
	const r = await row(v, "select * from web_read where id = $1 and entity = $2", [id, v.cfg.entity]);
	if (!r) return refuse("unknown_read", "the company has no such read");
	if (r.refusal) return refuse(`web_${r.refusal}`, `${r.detail} (${r.id})`);
	if (r.body === null) return refuse("unavailable", `${r.id} has no answer on file`);
	const end = from + PART;
	return { read: r.id, at: r.at, url: r.final_url, ...(r.source ? { source: r.source } : {}), sha256: r.sha256, truncated: r.truncated, characters: r.body.length, from, next: end < r.body.length ? end : null, page: untrusted({ title: r.title, text: r.body.slice(from, end), links: r.links }) };
}

// What a venture sells and what the launch gate still needs: each offer as filed, its documents as they publish, the
// gate's last run and what blocks checkout now. A venture with no offer on file sees the templates instead.
async function launchGate(v: V): Promise<unknown> {
	const b = await ofBusiness(v);
	if (isRefused(b)) return b;
	const of = await row(v, "select id, name, state from business where id = $1", [b]);
	const all = await launches(v.db, v.cfg.entity, b);
	const offers = [];
	for (const l of all) {
		if (!l.terms) continue;
		const ran = l.decided as { rehearsal?: string; failures?: unknown } | null;
		offers.push({
			case: l.case,
			state: l.state,
			waits_on: l.waits_on,
			why: l.why,
			filed_at: l.filed_at,
			terms: l.terms,
			documents: documentsOf(of, l.terms),
			last_run: ran ? { outcome: l.outcome, ran_on: ran.rehearsal, failures: ran.failures } : null,
			checkout_blocked_by: await launchBlockers(v.db, filedOffer(of, l.terms), v.cfg.environment),
		});
	}
	return {
		business: of,
		offers,
		...(offers.length ? {} : { waits_on: all[0]?.waits_on ?? null, why: all[0]?.why ?? null, templates: Object.fromEntries([...loadLibrary().templates.values()].map((t) => [t.id, t.text])) }),
		sender: (await row(v, "select sender_name, sender_email, disclosure from mail_identity where business = $1 order by id desc limit 1", [b])) ?? null,
		postal_address: (await row(v, "select postal_address from entity_postal_address where entity = $1 order by id desc limit 1", [v.cfg.entity]))?.postal_address ?? null,
		serving: (await row(v, "select coalesce(payload ->> 'to', payload ->> 'revision') as revision from event where business = $1 and type in ('release.deployed', 'release.rolled_back') order by seq desc limit 1", [b]))?.revision ?? null,
		release_checks: await rows(v, "select id::text as preview_check, revision, commit_sha as commit, passed, findings, checked_at from preview_check where business = $1 order by id desc limit 5", [b]),
	};
}

// The requests that wait on the run's title in its scope, and those its own role made: each with the whole draft.
async function requests(v: V): Promise<unknown> {
	const may = await scope(v);
	const hop = "cross join lateral (select h.hop, h.approvers, h.reason from approval_hop h where h.action_request = q.id order by h.hop desc limit 1) h";
	const body = "q.id as request, q.state, q.requester, q.action, q.resubmits, h.hop, h.approvers, h.reason as routed_because";
	const waiting = v.title === "worker" ? [] : await rows(v, `select ${body}, ${MESSAGE} from action_request q ${hop} where q.state = 'pending_approval' and q.action ->> 'entity' = $1 and $2 = any (h.approvers) and ($3::text[] is null or q.action ->> 'business' = any ($3)) order by q.action ->> 'expires_at', q.id limit 50`, [v.cfg.entity, v.title, may]);
	const mine = await rows(
		v,
		`select ${body}, (select jsonb_build_object('outcome', d.outcome, 'by', d.approver, 'reason', d.reason, 'fields', d.fields, 'at', d.decided_at) from decision d where d.action_request = q.id order by d.decided_at desc limit 1) as decision, ${BY_HAND}, ${TREASURY}
		from action_request q ${hop} where q.requester = $1 order by q.id desc limit 30`,
		[v.as.role],
	);
	return { waiting_on_you: waiting.map(withMessage), yours: mine };
}

// A schema as the caller writes it: each field with its type, and what it must match.
const say = (s: Schema): string => {
	if (s.type === "object") return `{ ${Object.entries(s.properties).map(([k, x]) => `${k}${s.required.includes(k) ? "" : "?"}: ${say(x)}`).join(", ")} }`;
	if (s.type === "array") return `[${say(s.items)}]`;
	return s.type === "string" ? (s.enum ? s.enum.join(" | ") : s.pattern ? `text matching ${s.pattern.source}` : "text") : s.type === "integer" ? "a whole number" : "true | false";
};
const taskTypes = async (v: V): Promise<unknown> => ({
	task_types: [...v.cfg.registry.types.values()].map((t) => ({ type: t.name, role: t.role, skill: t.skill, priority: t.priority, usage_bps: t.budget.usage_bps, input: say(t.input), result: t.output.kind })),
	// Who may own a task you plan: your venture's or department's workers, or yourself.
	owners: [{ role: v.as.role, title: v.title }, ...(await staff(v, "w.manager = $1", [v.as.role]))],
	roles: await rows(v, "select r.id as role, r.name as title, r.business from role r left join business b on b.id = r.business where r.name not in ('worker', 'owner') and (b.entity = $1 or r.business is null) and ($2::text[] is null or r.business is null or r.business = any ($2)) order by r.name, r.id", [v.cfg.entity, await scope(v)]),
});

// What a reviewer's run judges by: the playbook the result's author worked to, and the views it can read as that author.
async function reviewed(v: V): Promise<unknown> {
	if (v.as.id === v.caller.id) return refuse("no_review", "your task reviews no run");
	const type = typeNamed(v.cfg.registry, v.task.type, v.task.adhoc);
	return {
		run: v.as.id,
		task: v.as.task,
		task_type: v.task.type,
		author: { role: v.as.role, title: v.title, business: v.business },
		playbook: type?.playbook.text ?? null,
		acceptance: type?.acceptance ?? null,
		reports: await rows(v, "select kind, body, recorded_at from task_report where run = $1 order by n", [v.as.id]),
		requests: (await rows(v, `select q.id as request, q.state, q.action, ${MESSAGE} from action_request q where q.task = $1 and q.requester = $2 order by q.id`, [v.as.task, v.as.role])).map(withMessage),
		views: viewsOf(v.title),
	};
}

const READS: Readonly<Record<ReadView, (v: V) => Promise<unknown>>> = {
	venture,
	release,
	idea,
	pipeline,
	treasury: treasuryView,
	close,
	effect,
	manager,
	forecasts,
	objectives,
	subscription,
	vendors: vendorsView,
	library: libraryView,
	claims,
	inbox: (v) => inboxOf(v.db, v.cfg.inbox, { role: v.as.role, task: v.as.task, type: v.task.type, business: v.business ?? v.task.business, at: v.at }),
	requests,
	staffing,
	change_plan: changePlan,
	hosting: async (v) => hostingView(v.db, v.cfg.hosting ?? {}, { entity: v.cfg.entity, business: v.business ?? v.task.business, may: await scope(v) }),
	case: caseView,
	transcript: transcriptView,
	web: webView,
	launch_gate: launchGate,
	task_types: taskTypes,
	connectors: connectorsView,
	standing: (v) => standingView(v.db, v.cfg.entity, v.at),
	reviewed,
	views: async (v) => ({ views: viewsOf(v.title) }),
};
// The views a title reads, as the view `views` lists them.
export const viewsOf = (t: RoleTitle) => Object.entries<View>(VIEWS).filter(([, x]) => x.by === "any" || x.by.includes(t)).map(([view, x]) => ({ view, does: x.does, ...(x.asks ? { asks: x.asks } : {}) }));

export function views(cfg: ViewsConfig) {
	// The run whose facts a view shows: a reviewer.acceptance run's is the one it reviews.
	async function readerOf(db: pg.PoolClient | pg.Pool, run: Reader): Promise<Reader> {
		const of = (await db.query("select a.id, a.role, a.task from task t join task_type tt on tt.id = t.task_type join agent_run a on a.id = t.input ->> 'run' where t.id = $1 and tt.name = $2 and a.entity = $3", [run.task, REVIEW_TYPE, cfg.entity])).rows[0];
		return of ?? run;
	}
	return {
		entity: cfg.entity,
		readerOf,
		// It gives nothing by itself: `read` answers with it only what the caller may read.
		stored: async (db: pg.Pool, run: Reader, view: ReadView, ask: Record<string, unknown>): Promise<Stored> => {
			const none: Stored = { transcript: null, files: null, web: null };
			if (view === "transcript" && typeof ask.run === "string") return { ...none, transcript: (await cfg.transcript?.(ask.run)) ?? null };
			// A read leaves for the web only when the view would show it: under the calling run's own task type.
			const asked = view === "web" ? webAsked(ask) : null;
			if (cfg.web && asked && asked !== "access" && "send" in asked) {
				const type = (await db.query("select tt.name from task t join task_type tt on tt.id = t.task_type where t.id = $1", [run.task])).rows[0]?.name;
				const access = cfg.registry.types.get(type)?.web;
				return access ? { ...none, web: await cfg.web({ ...asked.send, task: run.task, run: run.id, access }).catch(() => null) } : none;
			}
			if (view !== "library" || ask.version === undefined || !cfg.libraryFiles) return none;
			const v = (await db.query("select i.name as slug, v.commit_sha as commit from library_version v join library_item i on i.id = v.item where i.entity = $1 and v.item = $2 and v.version = $3 and v.commit_sha is not null", [cfg.entity, String(ask.item), String(ask.version)])).rows[0];
			return { ...none, files: v ? await cfg.libraryFiles({ slug: v.slug, commit: v.commit, ...(typeof ask.file === "string" ? { path: ask.file } : {}) }).catch(() => null) : null };
		},
		read: async (run: Reader, view: ReadView, ask: Record<string, unknown>, at: Instant, db: pg.PoolClient, stored: Stored): Promise<Answer> => {
			const no = (r: Refused): Answer => ({ ok: false, ...r });
			const x: View = VIEWS[view];
			const extra = Object.keys(ask).find((k) => !Object.hasOwn(x.asks ?? {}, k));
			if (extra) return no(refuse("bad_input", `${extra} is not a field of the ${view} view${x.asks ? `, which takes ${Object.keys(x.asks).join(", ")}` : ""}`));
			const as = await readerOf(db, run);
			const role = (await db.query("select name, business from role where id = $1", [as.role])).rows[0];
			const own = as.id === run.id ? role.name : (await db.query("select name from role where id = $1", [run.role])).rows[0].name;
			// `reviewed` is the reviewer's own view, and every other one is read as the reviewed run's role.
			if (x.by !== "any" && !x.by.includes(view === "reviewed" ? own : role.name)) return no(refuse("not_yours", `the ${view} view is not a ${role.name}'s: read ${viewsOf(role.name).map((v) => v.view).join(", ")}`));
			const t = (await db.query("select tt.name as type, coalesce(t.input, '{}') as input, t.business, a.role, a.skill from task t join task_type tt on tt.id = t.task_type left join adhoc_work a on a.task = t.id where t.id = $1", [as.task])).rows[0];
			const task = { type: t.type, input: t.input, business: t.business, adhoc: t.role ? { role: t.role, skill: t.skill } : null };
			const value = await cfg.joined.within(db, () => READS[view]({ db, cfg, as, caller: run, title: role.name, business: role.business, task, ask, at, stored }));
			return isRefused(value) ? no(value) : { ok: true, result: value };
		},
	};
}
export type Views = ReturnType<typeof views>;
