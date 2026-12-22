// What waits on each role, and the task that starts its session (docs/spec/14-operating-loop.md#the-inbox, L130). control
// routes a decision to a role by writing a record. The sources below read those records and say which role each waits on.
// control's minute keeps one `inbox_item` row (migration 0072) from the minute a record first waits on a role to the minute
// it no longer does, and opens one inbox task per role for the items that have waited `batch_minutes`. An item an ended
// task left is named again after `repeat_hours`.
//
// Work that already opens its own task is no source: releases, tickets, suspense, unexplained effects, subscriptions, mail
// and contact changes. Neither is a decision that waits on the owner, which the console shows.
import type pg from "pg";
import { type ChallengePolicy, requiresChallenge } from "../../core/authority/challenge.ts";
import type { ActionKind, RoleTitle } from "../../core/authority/kinds.ts";
import { STEP_CONNECTORS } from "../../core/connector/lifecycle.ts";
import type { BusinessId, LegalEntityId, RoleId } from "../../core/ids.ts";
import { oneBusinessDayAfter } from "../../core/infra/board.ts";
import { compareVersions, type Kind as LibraryKind, TAGGED } from "../../core/library/library.ts";
import type { Instant } from "../../core/treasury/keys.ts";
import { LEADS } from "../../core/staffing/staffing.ts";
import { CLOSING, ventureLifecycle } from "../../core/ventures/lifecycle.ts";
import { mayVerify, parseScope, ruleOf } from "../brain/claim.ts";
import { TRIGGER as COUNTRY } from "../compliance/country.ts";
import { launches } from "../compliance/launch.ts";
import { LAUNCH } from "../compliance/playbook.ts";
import { LATEST_TEST, LIVE_PILOT, SALES_READ, STARTED, TEST_OF } from "../research/market-test.ts";
import { holderOf } from "./consult.ts";
import type { taskControl } from "./tasks.ts";
import { supervisorOf } from "./tasks.ts";

type Db = pg.Pool | pg.ClientBase;
export type InboxConfig = {
	entity: string;
	tz: string;
	// The operating policy's sections the sources read: the board's seats, G-28's thresholds, the stage limits, and
	// loop.inbox's times and caps.
	board: readonly RoleTitle[];
	challenge: ChallengePolicy;
	wip: { screen: number; live_pilots: number };
	inbox: { batch_minutes: number; repeat_hours: number; max_items: number };
};

// How a role answers each kind, as the `inbox` view says it. `once`: a notice, which nothing the role does can settle, so
// one task names it and it is done.
export const KINDS = {
	request: { how: 'read it in the requests view, then decide { request, decision }: { outcome: "approved", expires_at }, { outcome: "rejected", reason }, { outcome: "returned", fields } or { outcome: "escalated" }' },
	"request.tranche": {
		how: 'the GM asks for its venture\'s next tranche: read its use and stop condition in the requests view and your latest memo in the treasury view, then decide { request, decision } as any request. Approve only the amount the memo commits to it, inside the pilot envelope. When it needs more than that envelope holds, reject it, saying so, and ask the owner with submit venture.owner_capital { business, use }',
	},
	"request.challenge": { how: "challenge it independently: report kind challenge.evidence, then submit request.challenge { request, changed_outcome }" },
	"request.returned": { once: true, how: "a request of yours or of your worker's came back: decision.fields says what to fix. Its requester sends it again with request_action and resubmits, or lets it go" },
	objective: { how: 'decide { request, decision: { outcome: "approved" } }, or { outcome: "dropped", reason } to turn it down' },
	"objective.missing": {
		how: "the scope after the slash has no objective in force past the next weeks, and no draft of one. Read the objectives view for the registered metrics, their readings and the level above, then submit objective.propose { statement, deadline, key_results, parent }: a company objective is for a quarter, a department's or a venture's for a month and no later than its parent's",
	},
	"objective.active": {
		once: true,
		how: "your objective is approved. Plan its first tasks with submit task.plan, each citing one of its key results, and hire who does them with staffing.hire inside your allowance, or ask for more with staffing.request. The CEO first gives each department its allowance with staffing.assign, on a route the staffing view lists",
	},
	"change.vote": { how: "vote your board seat: decide { request, decision: { vote, checks or fields } }" },
	"change.incident": { how: 'the plan cites an open S1 ticket: decide { request, decision: { outcome: "incident_approved" } }, or leave it to the board' },
	"change.returned": { once: true, how: "the board returned the plan: fix the fields its votes name and submit a new plan, or let it go" },
	"change.delegate": { how: "submit change.delegate { plan, worker, expires_at } to the worker who applies it" },
	"change.review": { once: true, how: "the CEO approved this plan alone in an incident: review it after the fact, and propose an improvement for what the board would have stopped" },
	"objective.returned": { once: true, how: "your draft objective was turned down, with the reason: propose a better one with objective.propose, or let it go" },
	"library.review": { how: 'read it in the library view, then decide { request, decision: { version, outcome: "approved" } }, or { version, outcome: "withdrawn", reason } to turn it down' },
	"library.policy": { how: 'the item states a policy: check it, then decide { request, decision: { version, outcome: "approved" } }, or { version, outcome: "withdrawn", reason } to turn it down' },
	"library.returned": { once: true, how: "your library item, or your worker's, was turned down, with the reason: its author submits a new version with library.submit, or lets it go" },
	case: { how: "read it in the case view, then decide it under a reviewed playbook, or refer it. The reason you refer it with is what the owner and the person who decides read. The decision on a vendor_terms case comes with terms" },
	"case.launch": { how: "read the launch_gate view with the site QA passed, then submit case.launch_check { case, preview_check, differs }" },
	"offer.file": { how: "your venture has no offer to sell, or the gate blocked it or its documents changed: read the launch_gate view, then submit offer.file with the terms" },
	"case.country": { how: "submit case.refund_sales { expires_at }: control asks for a refund of what each charge has left and decides its case under the playbook" },
	"pitch.challenge": { how: "challenge it independently: report kind challenge.evidence, then submit pitch.challenge { idea, changed_outcome }" },
	"pitch.readiness": { how: "review the physical offer's readiness plan with its adviser: submit pitch.readiness" },
	"pitch.funding": { how: "decide { request, decision: { outcome, memo, reason } } on the idea" },
	"pitch.incubate": { how: "submit idea.incubate { idea }: it opens the venture you funded" },
	"experiment.run": {
		how: 'your venture is open and its market test has not begun. Prepare its advertising from registered claims only, then request_action the draft { kind: "purchase", account: "5200", category: "pilot", experiment: the item, ceilings: your tranche and the test\'s loss cap }, from the vendor the owner recorded for the test. Its instructions tell the owner every setting of the campaign. The venture view holds the test and the vendors view the vendor. The window begins when the owner has bought it. Ask again if the request was turned down or nobody made it',
	},
	"experiment.failed": { how: 'your venture\'s market test failed its registered rule, so it gets no more money: request_action the draft { kind: "venture.wind_down", reason, expires_at } with the result. The CEO decides it after an independent challenge' },
	"experiment.grade": { how: "its window ended and control has counted its orders and spend: read them in the idea view with { idea }, check them against the venture's other purchases and sales, then submit experiment.grade { experiment, notes }. control applies the registered rule" },
	"idea.next": { how: "the idea waits on you at the stage after the slash: plan its next task with submit task.plan, move it with idea.move, register its test, file its pitch, or archive it. An idea in Test comes back once the owner answered: pitch it when its test is approved, and send it back to Model for a cheaper test, or archive it, when it is declined. A pitch the CEO sends back for a retest goes back to Model the same way" },
	"staffing.input": { how: "submit staffing.input { request, recommendation, reason }" },
	"venture.verify": { how: "read the venture view, then decide { request, decision: { verify: the event after the slash } }" },
	"claim.verify": { how: "read it in the claims view with { claim: the item, historical: true }, then decide { request, decision: { act } }" },
	"claim.recheck": { once: true, how: "agents read this claim more than most this week: read it in the claims view by its id, check it against its source, and contest it with decide { request, decision: { act: \"contest\" } } if it no longer holds. The item is the claim, then the week's run" },
	"claim.cited": { once: true, how: "a decision you made cites a memory claim that is now contested (the decision, then the claim): read both, and undo or change what no longer stands with its own record" },
	question: { how: 'read it below, then decide { request, decision: { answer } }, or { outcome: "escalated" } to pass it up' },
	"provisioning.step": { how: "every step it needs is done: start or finish it with provisioning.change, provisioning.purchase or provisioning.configured, by its kind" },
	"provisioning.project": { how: 'your venture needs its project: request_action with the draft { kind: "gitlab.create_project", expires_at } in this task, and its GM approves it. control records the step once the executor made the project. Ask again if the request was turned down or failed' },
	"provisioning.failed": { once: true, how: "the step after the slash failed, so each step that needs it is blocked: read the reason in the venture view, then submit provisioning.plan with another label and only the steps still to do, or let it go" },
	"connector.proposed": { how: "a GM proposed it: read it in the connectors view. Compare its provider with at least one other way, open a case with the reason vendor_terms when no review covers it, and decide it approved { comparison, terms_case, request }, or revoked { reason } to turn it down. Then file propose_improvement for its adapter: a builder adds the manifest, the adapter and its plan step" },
	"connector.adapted": { how: "the company has its adapter now: submit provisioning.plan with a step that names the connector" },
	"connector.untested": { how: "its venture is past its launch tests, so no launch test covers it. Read what the adapter's sandbox tests with synthetic data showed, then decide it { outcome: tested | failed, evidence }" },
	"connector.unplanned": { how: "its venture is closing and no plan step takes it down: decide it revoked, with the reason, once nothing uses it" },
	"provisioning.teardown": { how: "the venture is winding down: submit provisioning.teardown { plan }, and control takes its steps down in order. Submit it again when a removal plan was turned down" },
	"provisioning.torn_down": { how: "take down what the step made, then submit provisioning.torn_down { plan, step }. control takes down a step that made a connector or the repository itself" },
	"incident.review": { how: "an incident holds the task type after the slash, and its ticket or case is settled: read both, then submit incident.review { incident, task_type, finding }" },
	unheld: { once: true, how: "no role can decide this record: fill the role with staffing.hire, or ask the owner with owner.exception" },
} as const satisfies Record<string, { how: string; once?: true }>;
export type InboxKind = keyof typeof KINDS;
const isOnce = (k: InboxKind) => "once" in KINDS[k];
const NOTICES = (Object.keys(KINDS) as InboxKind[]).filter(isOnce);

// The task type of a title's inbox. A board seat votes, and a compliance specialty answers, under its own role skill, so
// each has a type of its own.
type Lane = "board" | "designer" | "us-law" | "export-sanctions" | "international";
const TYPES: Partial<Record<RoleTitle, string>> = {
	ceo: "ceo.inbox",
	director: "director.inbox",
	gm: "gm.inbox",
	controller: "controller.inbox",
	compliance: "compliance.inbox",
	independent_reviewer: "reviewer.inbox",
	research_lead: "research.inbox",
	platform_lead: "platform.inbox",
	qa: "qa.inbox",
};
const BOARD: Partial<Record<RoleTitle, string>> = { platform_lead: "platform.board_vote", controller: "controller.board_vote", independent_reviewer: "reviewer.board_vote" };
const LANES: Partial<Record<Lane, string>> = { designer: "designer.inbox", "us-law": "compliance.us_law", "export-sanctions": "compliance.export_sanctions", international: "compliance.international" };
export const INBOX_TYPES: readonly string[] = [...Object.values(TYPES), ...Object.values(BOARD), ...Object.values(LANES)];

// A record that waits: on a role by its id, or on whoever holds a title for a business.
// `about`: the business the answer is about, which the task of a role over no business then names: a request it makes is
// that business's.
type Found = { kind: InboxKind; item: string; due?: Date | null; lane?: Lane; about?: string | null } & ({ role: string } | { title: RoleTitle; business: string | null });
export type Waiting = { role: string; item: string; kind: InboxKind; type: string; business: string | null; due_at: Date | null };
type X = { db: Db; at: Instant; cfg: InboxConfig };
type Source = (x: X) => Promise<Found[]>;
const rows = async (x: X, sql: string, values: unknown[] = []): Promise<any[]> => (await x.db.query(sql, [x.cfg.entity, ...values])).rows;

// The sources -------------------------------------------------------------------------------------------------------

// An action request: its challenge first, where G-28 asks for one, then each approver of its latest hop that has not
// approved it. A staffing decision of the CEO's waits for the Controller's input (G-38), and a venture's next tranche
// for a capital memo that could rank it.
const requests: Source = async (x) => {
	const open = await rows(
		x,
		`select q.id, q.action ->> 'kind' as kind, t.business, (q.action ->> 'amount_cents')::bigint as amount, (q.action ->> 'expires_at')::timestamptz as due, q.action -> 'terms' ->> 'director' as director, h.approvers,
			exists (select from challenge c where c.action_request = q.id) as challenged,
			exists (select from event a join event m on m.chain = a.chain and m.seq > a.seq and m.type = 'capital.memo' and m.entity = $1 where a.type = 'action.requested' and a.payload ->> 'action_request' = q.id) as ranked,
			(select coalesce(array_agg(r.name), '{}') from decision d join role r on r.id = d.approver where d.action_request = q.id and d.digest = q.digest and d.outcome = 'approved') as approved,
			s.id as staffing, exists (select from staffing_input i where i.staffing_request = s.id) as input
		from action_request q join task t on t.id = q.task left join staffing_request s on s.action_request = q.id
		cross join lateral (select approvers from approval_hop h where h.action_request = q.id order by h.hop desc limit 1) h
		where q.action ->> 'entity' = $1 and q.state = 'pending_approval' order by q.id`,
	);
	const basis = Number((await rows(x, "select limit_basis_cents as n from treasury where entity = $1"))[0]?.n ?? 0);
	return open.flatMap((q): Found[] => {
		// A tranche is decided on a capital memo (L149), so nobody is asked before the CEO files one after the request.
		if (q.kind === "venture.release_tranche" && !q.ranked) return [];
		const amount_cents = q.amount === null ? null : Number(q.amount);
		if (!q.challenged && requiresChallenge({ kind: q.kind as ActionKind, amount_cents: amount_cents as never, limit_basis_cents: basis as never }, x.cfg.challenge)) return [{ kind: "request.challenge", item: q.id, due: q.due, title: "independent_reviewer", business: null }];
		const senior = q.approvers.includes("ceo") || q.approvers.includes("owner");
		const input: Found[] = q.staffing && !q.input && senior ? [{ kind: "staffing.input", item: q.staffing, due: q.due, title: "controller", business: null }] : [];
		const waits = (q.approvers as RoleTitle[]).filter((t) => t !== "owner" && !q.approved.includes(t) && !(t === "ceo" && input.length) && !(t === "gm" && q.kind === "deploy.release"));
		return [...input, ...waits.map((title): Found => ({ kind: q.kind === "venture.release_tranche" ? "request.tranche" : "request", item: q.id, due: q.due, ...(title === "director" && q.director ? { role: q.director } : { title, business: q.business }) }))];
	});
};

// A returned request its requester has not sent again. A worker's goes to its supervisor, who plans the worker's tasks.
const returned: Source = async (x) => {
	const r = await rows(
		x,
		`select q.id, q.requester, t.business from action_request q join task t on t.id = q.task where q.action ->> 'entity' = $1 and q.state = 'returned' and not exists (select from action_request n where n.resubmits = q.id)
			and exists (select from decision d where d.action_request = q.id and d.outcome = 'returned' and d.decided_at > $2::timestamptz - interval '7 days') order by q.id`,
		[x.at],
	);
	return r.map((q) => ({ kind: "request.returned", item: q.id, role: q.requester, about: q.business }));
};

// A draft objective waits on the level above its owner, a company objective on the owner. One turned down goes back to
// the role that proposed it, and one approved in the last week tells its owner to start on it.
//
// Every planned task cites a key result of an active objective, so a scope with none can plan nothing (L144). The CEO is
// asked for the company's, and once that is in force each department's lead and each venture's GM for theirs. The ask
// comes before the last one ends, so that the next can be approved in time: two weeks for the company's, which the owner
// decides weekly, and one for the others. No child outlives its parent, so one that lasts as long as the company's needs
// no successor yet.
const RENEW = { company: 14, child: 7 } as const;
const objectives: Source = async (x) => {
	const drafts = await rows(x, "select id, level, business from objective where entity = $1 and state = 'draft' and level <> 'company' order by id");
	const down = await rows(x, "select id, owner_role from objective where entity = $1 and state = 'dropped' and started_at is null and decided_at > $2::timestamptz - interval '7 days' order by id", [x.at]);
	const begun = await rows(x, "select id, owner_role from objective where entity = $1 and state = 'active' and started_at > $2::timestamptz - interval '7 days' order by id", [x.at]);
	const missing = await rows(
		x,
		`with company as (select max(deadline) as until from objective where entity = $1 and level = 'company' and state = 'active' and deadline > $2),
		scopes as (
			select 'company' as level, null as department, null as business, 'ceo' as title, $2::timestamptz + make_interval(days => $4) as past
			union all select 'department', d.department, null, d.title, least($2::timestamptz + make_interval(days => $5), c.until) from company c cross join jsonb_each_text($3::jsonb) as d(department, title) where c.until is not null
			union all select 'venture', null, b.id, 'gm', least($2::timestamptz + make_interval(days => $5), c.until) from company c cross join business b where c.until is not null and b.entity = $1 and not b.research and b.state in ('incubating', 'operating', 'watch', 'turnaround'))
		select s.* from scopes s where not exists (select from objective o where o.entity = $1 and o.level = s.level and o.department is not distinct from s.department and o.business is not distinct from s.business
			and (o.state = 'draft' or o.state = 'active' and o.deadline >= s.past)) order by s.level, s.department, s.business`,
		[x.at, LEADS, RENEW.company, RENEW.child],
	);
	// A scope whose title nobody holds has no objective to set until somebody does.
	const asked = (await Promise.all(missing.map(async (m) => ({ ...m, role: await holderOf(x.db, m.title, m.business) })))).filter((m) => m.role);
	return [
		...drafts.map((o): Found => (o.level === "venture" ? { kind: "objective", item: o.id, title: "director", business: o.business } : { kind: "objective", item: o.id, title: "ceo", business: null })),
		...down.map((o): Found => ({ kind: "objective.returned", item: o.id, role: o.owner_role })),
		...begun.map((o): Found => ({ kind: "objective.active", item: o.id, role: o.owner_role })),
		...asked.map((m): Found => ({ kind: "objective.missing", item: m.business ? `${m.business}/objective` : `${x.cfg.entity}/${m.department ?? "company"}`, role: m.role })),
	];
};

// A change plan: each board seat that has not voted, and the CEO beside them when it cites an incident; a returned plan's
// requester; a reserved plan's accountable role; and the board again, once, after an incident's approval.
const changes: Source = async (x) => {
	const plans = await rows(
		x,
		`select p.id, p.business, p.state, p.requester, r.name as requester_title, (p.body ->> 'expires_at')::timestamptz as due,
			exists (select from ticket t where t.id = p.body ->> 'incident' and t.severity = 'S1' and t.state in ('new', 'triaged', 'in_progress', 'in_review', 'verifying')) as incident,
			(select coalesce(array_agg(v.title), '{}') from change_vote v where v.plan = p.id and v.digest = p.digest) as voted
		from change_plan p join role r on r.id = p.requester where p.entity = $1 and p.state in ('submitted', 'returned', 'reserved') order by p.id`,
	);
	const reviews = await rows(x, "select w.plan, p.business, r.name as requester_title, w.due_at from change_review w join change_plan p on p.id = w.plan join role r on r.id = p.requester where p.entity = $1 and w.opened_at > $2::timestamptz - interval '14 days' order by w.plan", [x.at]);
	const seats = (p: { requester_title: string }) => x.cfg.board.filter((s) => s !== p.requester_title);
	return [
		...plans.flatMap((p): Found[] => {
			if (p.state === "returned") return [{ kind: "change.returned", item: p.id, role: p.requester }];
			if (p.state === "reserved") return [{ kind: "change.delegate", item: p.id, due: p.due, title: p.business ? "gm" : "ceo", business: p.business }];
			const votes = seats(p).filter((s) => !p.voted.includes(s)).map((title): Found => ({ kind: "change.vote", item: p.id, due: p.due, title, business: null, lane: "board" }));
			return p.incident && p.requester_title !== "ceo" ? [...votes, { kind: "change.incident", item: p.id, due: p.due, title: "ceo", business: null }] : votes;
		}),
		...reviews.flatMap((w) => seats(w).map((title): Found => ({ kind: "change.review", item: w.plan, due: w.due_at, title, business: null, lane: "board" }))),
	];
};

// Who approves a library version, by its kind (packages/core/library/library.ts REVIEWERS). An item that states a policy
// waits on Compliance first.
type Version = { item: string; version: string; kind: LibraryKind; business: string | null; author: string; author_title: RoleTitle; states_policy: boolean; policy_reviewer: string | null; designer: string | null };
function reviewer(v: Version): Pick<Found & { title: RoleTitle }, "title"> | { role: string; lane: Lane } {
	const other = (own: RoleTitle): { title: RoleTitle } => ({ title: v.author_title === own ? "independent_reviewer" : own });
	switch (v.kind) {
		case "legal":
			return { title: "independent_reviewer" };
		case "brand":
			return { title: v.business ? "gm" : "ceo" };
		case "design":
			return v.designer ? { role: v.designer, lane: "designer" } : { title: "worker" };
		case "code":
			return other("platform_lead");
		case "infra":
			return other("controller");
		case "vendor":
			return { title: "controller" };
		case "support":
			return { title: "gm" };
	}
}
// A submitted version, the newest of its item, or an approved design or code version whose publish failed or expired, which
// a reviewer approves again.
const library: Source = async (x) => {
	const all = (await rows(
		x,
		`select v.item, v.version, v.status, i.kind, i.business, v.author, a.name as author_title, v.states_policy, v.policy_reviewer,
			(select w.role from worker w where w.entity = $1 and w.skill = 'designer' and w.state = 'active' and w.role <> v.author order by w.business is not distinct from i.business desc, w.hired_at, w.role limit 1) as designer
		from library_version v join library_item i on i.id = v.item join role a on a.id = v.author
		where i.entity = $1 and (v.status = 'draft' or v.status = 'approved' and i.kind = any ($2) and not exists (select from action_request q where q.action ->> 'kind' = 'library.publish' and q.action ->> 'item' = v.item and q.action ->> 'version' = v.version and q.state not in ('failed', 'expired')))
			and not exists (select from library_version n where n.item = v.item and n.status = 'approved' and string_to_array(n.version, '.')::int[] > string_to_array(v.version, '.')::int[])`,
		[TAGGED],
	)) as (Version & { status: string })[];
	const newest = all.filter((v) => !all.some((o) => o.item === v.item && compareVersions(o.version, v.version) > 0));
	const down = await rows(
		x,
		`select v.item, v.version, v.author from library_version v join library_item i on i.id = v.item
		where i.entity = $1 and v.status = 'withdrawn' and v.approved_at is null and not exists (select from library_version n where n.item = v.item and n.submitted_at > v.submitted_at)
			and exists (select from event e where e.type = 'library.withdrawn' and e.payload ->> 'item' = v.item and e.payload ->> 'version' = v.version and e.at > $2::timestamptz - interval '7 days') order by v.item`,
		[x.at],
	);
	const review = newest.map((v): Found => {
		const item = `${v.item}/${v.version}`;
		return v.states_policy && !v.policy_reviewer ? { kind: "library.policy", item, title: "compliance", business: null } : { kind: "library.review", item, business: v.business, ...reviewer(v) };
	});
	return [...review, ...down.map((v): Found => ({ kind: "library.returned", item: `${v.item}/${v.version}`, role: v.author }))];
};

// An open compliance case, other than a launch case, which only a gate run decides.
const cases: Source = async (x) =>
	(
		await rows(x, "select c.id, c.business, o.payload ->> 'reason' as reason from compliance_case c join event o on o.type = 'case.opened' and o.payload ->> 'case' = c.id where o.entity = $1 and c.state = 'open' and o.payload ->> 'reason' is distinct from $2 order by c.id", [LAUNCH])
	).map((c) => ({ kind: c.reason === COUNTRY ? "case.country" : "case", item: c.id, title: "compliance", business: null, about: c.business }));

// What each venture sells: its GM files the terms, and Compliance runs the launch gate on them.
const offers: Source = async (x) =>
	(await launches(x.db, x.cfg.entity as LegalEntityId)).flatMap((l): Found[] =>
		l.waits_on === "gm"
			? [{ kind: "offer.file", item: `${l.business}/${l.why}`, title: "gm", business: l.business }]
			: l.waits_on === "compliance"
				? [{ kind: "case.launch", item: l.case!, title: "compliance", business: null, about: l.business }]
				: [],
	);

// An idea in Pitch: the reviewer's challenge, a physical offer's two readiness reviews, the CEO's decision, then the
// venture. An idea in any earlier stage waits on the Research lead while no task or simulation of its own is going and no test
// of its own waits on the owner.
const ideas: Source = async (x) => {
	const working = `exists (select from task t where t.input ->> 'idea' = i.id and t.state in ('open', 'claimed', 'waiting')) or exists (select from simulation_run s where s.idea = i.id and s.state in ('queued', 'running'))
		or i.stage = 'test' and not exists (select from test_approval a where a.experiment = ${LATEST_TEST("i.id")})`;
	const all = await rows(
		x,
		`select i.id, i.stage, (${working}) as working, p.id as pitch, p.offer_kind = 'physical' as physical, exists (select from funding_challenge f where f.pitch = p.id) as challenged,
			(select d.outcome from funding_decision d where d.pitch = p.id order by d.id desc limit 1) as decided,
			(select r.outcome from readiness_review r where r.pitch = p.id and r.title = 'compliance' order by r.id desc limit 1) as compliance,
			(select r.outcome from readiness_review r where r.pitch = p.id and r.title = 'controller' order by r.id desc limit 1) as controller
		from idea i left join lateral (select id, offer_kind from pitch p where p.idea = i.id and i.stage = 'pitch' order by p.id desc limit 1) p on true
		where i.entity = $1 and i.stage in ('source', 'screen', 'model', 'simulate', 'test', 'pitch') order by i.filed_at, i.id`,
	);
	const pilots = (await rows(x, `select count(*)::int as n from business b where b.entity = $1 and ${LIVE_PILOT("b")}`))[0].n;
	let room = x.cfg.wip.screen - all.filter((i) => i.stage === "screen").length;
	const lead = (i: { id: string }, at: string): Found => ({ kind: "idea.next", item: `${i.id}/${at}`, title: "research_lead", business: null });
	return all.flatMap((i): Found[] => {
		if (i.stage === "source") return room-- > 0 ? [lead(i, "source")] : [];
		if (i.stage !== "pitch") return i.working ? [] : [lead(i, i.stage)];
		if (!i.pitch) return i.working ? [] : [lead(i, "pitch")];
		const pitch = (kind: InboxKind, title: RoleTitle): Found => ({ kind, item: `${i.id}/pitch-${i.pitch}`, title, business: null });
		if (i.decided === "fund" && (!i.physical || (i.compliance === "approved" && i.controller === "approved"))) return pilots < x.cfg.wip.live_pilots ? [pitch("pitch.incubate", "ceo")] : [];
		const first = [...(i.challenged ? [] : [pitch("pitch.challenge", "independent_reviewer")]), ...(["compliance", "controller"] as const).filter((t) => i.physical && !i[t]).map((t) => pitch("pitch.readiness", t))];
		if (first.length) return first;
		if (!i.decided) return [pitch("pitch.funding", "ceo")];
		return (i.decided === "retest" || i.decided === "fund") && !i.working ? [lead(i, `${i.decided}-${i.pitch}`)] : [];
	});
};

// A venture's market test (L164): its GM buys the advertising once the venture is open, the reviewer grades it once its
// window ended and the processor's sales are read past it, and the GM of one that failed asks to close.
const DEAD = "('rejected', 'expired', 'failed')";
const experiments: Source = async (x) =>
	(
		await rows(
			x,
			`select e.id, i.business, case
				when e.graded_at is not null then case when not e.passed and b.state in ('operating', 'watch', 'turnaround') and not exists (select from action_request q join event r on r.type = 'action.requested' and r.payload ->> 'action_request' = q.id
					where q.action ->> 'kind' = 'venture.wind_down' and q.action ->> 'business' = b.id and q.state <> 'returned' and r.at >= e.graded_at) then 'failed' end
				when s.started is null then case when b.state = 'operating' and not exists (select from action_request q where q.action ->> 'kind' = 'purchase' and q.action ->> 'experiment' = e.id and q.state not in ${DEAD}) then 'run' end
				when s.ends <= $2 and s.ends <= ${SALES_READ("$1")} then 'grade' end as waits
			from experiment e join idea i on i.id = e.idea join business b on b.id = i.business
			cross join lateral (select t.started, t.started + make_interval(days => (e.registration ->> 'window_days')::int) as ends from (select ${STARTED("e", "i")} as started) t) s
			where i.entity = $1 and e.id = ${TEST_OF("b.id")} order by e.id`,
			[x.at],
		)
	).flatMap((e): Found[] =>
		e.waits === "grade" ? [{ kind: "experiment.grade", item: e.id, title: "independent_reviewer", business: null, about: e.business }] : e.waits ? [{ kind: `experiment.${e.waits as "run" | "failed"}`, item: e.id, title: "gm", business: e.business }] : [],
	);

// A venture's move one role proposed since the venture's last move, which the row's other signer verifies.
const moves: Source = async (x) => {
	const proposed = await rows(
		x,
		`select distinct on (b.id, e.payload ->> 'event') b.id, b.state, e.payload ->> 'event' as event, r.name as by from event e join business b on b.id = e.business join role r on r.id = split_part(e.actor, '@', 1)
		where e.entity = $1 and e.type = 'venture.move_proposed' and e.seq > coalesce((select max(t.seq) from event t where t.business = b.id and t.type = 'venture.transitioned'), 0) order by b.id, e.payload ->> 'event', e.seq desc`,
	);
	return proposed.flatMap((p): Found[] => {
		const verifier = ventureLifecycle.rows.filter((r) => r.from === p.state && r.event === p.event).flatMap((r) => (r as unknown as { signers: [string, string | null][] }).signers).find(([by, v]) => by === p.by && v !== null)?.[1];
		return verifier ? [{ kind: "venture.verify", item: `${p.id}/${p.event}`, title: verifier as RoleTitle, business: p.id }] : [];
	});
};

// A memory claim that is proposed, contested or past its review date waits on the first role that may verify it, which is
// never its author. So does each claim the week's sample named (09, review windows), to check that it still holds. A
// decision that cites a contested claim goes back to the role that made it.
const SAMPLED_DAYS = 7;
const claims: Source = async (x) => {
	const latest = await rows(
		x,
		`select c.claim, c.scope, c.status, s.run, a.id as author, a.business from (
			select distinct on (e.payload ->> 'claim') e.payload ->> 'claim' as claim, e.payload ->> 'scope' as scope, e.payload ->> 'to' as status from event e
			where e.entity = $1 and e.type in ('claim.proposed', 'claim.transitioned') order by e.payload ->> 'claim', e.seq desc) c
		cross join lateral (select split_part(p.actor, '@', 1) as role from event p where p.type = 'claim.proposed' and p.payload ->> 'claim' = c.claim order by p.seq limit 1) p join role a on a.id = p.role
		cross join lateral (select max(r.id) as run from (select id, output from cycle_run where entity = $1 and loop = 'brain.reverify' and state = 'completed' and recorded_at > $2::timestamptz - make_interval(days => $3) order by planned_at desc limit 1) r
			where r.output -> 'sampled' ? c.claim) s
		where c.status in ('proposed', 'contested', 'expired') or (c.status = 'verified' and s.run is not null) order by c.claim`,
		[x.at, SAMPLED_DAYS],
	);
	const cited = await rows(x, "select t.decision, t.claim, d.approver from decision_citation t join decision d on d.id = t.decision where t.claim = any ($2) and $1::text is not null order by t.decision, t.claim", [latest.filter((c) => c.status === "contested").map((c) => c.claim)]);
	const out: Found[] = cited.map((c) => ({ kind: "claim.cited", item: `${c.decision}/${c.claim}`, role: c.approver }));
	for (const c of latest) {
		const scope = parseScope(c.scope);
		if (!scope) continue;
		const business = (scope.kind === "venture" ? scope.business : c.business) as BusinessId | null;
		let role: string | null = null;
		for (const [title] of ruleOf(scope).verifiers) {
			const held = title === "any" ? null : await holderOf(x.db, title, business);
			if (held && held !== c.author && mayVerify({ role: held as RoleId, title: title as RoleTitle, business: title === "gm" ? business : null }, scope, { business: c.business })) {
				role = held;
				break;
			}
		}
		const waits = role ? { role } : { title: "worker" as const, business: null };
		out.push(c.status === "verified" ? { kind: "claim.recheck", item: `${c.claim}/${c.run}`, ...waits } : { kind: "claim.verify", item: c.claim, ...waits });
	}
	return out;
};

const questions: Source = async (x) =>
	(await rows(x, "select id, asked_to, specialty, business, due_at from consult where entity = $1 and answer is null and lapsed_at is null and owner_exception is null order by id")).map((q) => ({
		kind: "question",
		item: q.id,
		due: q.due_at,
		role: q.asked_to,
		about: q.business,
		...(q.specialty ? { lane: q.specialty as Lane } : {}),
	}));

// A provisioning step whose needs are done waits on its accountable role, and so does a step to take down. A plan of a
// venture that winds down waits on its GM to start the teardown, which control then carries on, and to start it again when
// a removal plan ended without applying.
const provisioning: Source = async (x) => {
	const steps = await rows(
		x,
		`select p.id as plan, p.state as plan_state, p.business, b.state as business_state, s.step, s.kind, s.owner_role, s.state, s.teardown,
			exists (select from jsonb_array_elements(p.body -> 'steps') d where d ->> 'id' = s.step and (d ? 'connector' or d -> 'creates' ->> 'kind' = 'repository')) as controls,
			(select coalesce(array_agg(n), '{}') from jsonb_array_elements(p.body -> 'steps') d, jsonb_array_elements_text(d -> 'needs') n where d ->> 'id' = s.step) as needs,
			exists (select from change_plan r where r.id = s.removal_plan and r.state in ('rejected', 'returned', 'failed', 'expired')) as unremoved,
			(select max(case when q.state in ('rejected', 'returned', 'expired', 'failed') then 'ended' else 'out' end) from action_request q where q.action ->> 'kind' = 'gitlab.create_project' and q.action ->> 'business' = p.business) as project,
			s.kind = 'configure' and p.business is not null and exists (select from jsonb_array_elements(p.body -> 'steps') d where d ->> 'id' = s.step and d -> 'creates' ->> 'kind' = 'repository') as makes_project
		from provisioning_plan p join provisioning_step s on s.plan = p.id left join business b on b.id = p.business where p.entity = $1 and p.state in ('running', 'tearing_down') order by p.id, s.step`,
	);
	const done = new Set(steps.filter((s) => s.state === "done").map((s) => `${s.plan}/${s.step}`));
	const closing = [...new Map(steps.filter((s) => (s.plan_state === "running" ? CLOSING.includes(s.business_state) : s.teardown === "started" && s.unremoved)).map((s) => [s.plan, s.business])).entries()];
	return [
		...steps.flatMap((s): Found[] => {
			const item = `${s.plan}/${s.step}`;
			if (s.plan_state === "running" && !CLOSING.includes(s.business_state) && s.state === "pending" && s.kind !== "owner_exception" && s.needs.every((n: string) => done.has(`${s.plan}/${n}`))) {
				if (!s.makes_project) return [{ kind: "provisioning.step", item, role: s.owner_role, about: s.business }];
				// The venture's project is the Platform lead's to ask for, whoever the plan names, since the GM approves it (L158).
				return s.project === "out" ? [] : [{ kind: "provisioning.project", item, title: "platform_lead", business: null, about: s.business }];
			}
			// A failed step ends, so whoever files its plan plans what is left again (L156).
			if (s.plan_state === "running" && !CLOSING.includes(s.business_state) && s.state === "failed") return [{ kind: "provisioning.failed", item, title: s.business ? "gm" : "platform_lead", business: s.business }];
			return s.teardown === "started" && !s.controls && (s.kind === "configure" || s.kind === "owner_exception") ? [{ kind: "provisioning.torn_down", item, role: s.owner_role, about: s.business }] : [];
		}),
		...closing.map(([plan, business]): Found => ({ kind: "provisioning.teardown", item: plan, title: "gm", business })),
	];
};

// A connector waits on the Platform lead while it is proposed, while an approved one has only its sandbox tests to be
// tested by, and while its venture closes with no plan step to take it down. One the lead approved before the company had
// an adapter waits on its GM once it has one, for the plan step that connects it (L146).
const connectors: Source = async (x) =>
	(
		await rows(
			x,
			`select k.id, k.business, k.provider, k.state, b.state as business_state,
				(select array_agg(s.state) from provisioning_plan p join provisioning_step s on s.plan = p.id join lateral jsonb_array_elements(p.body -> 'steps') d on d ->> 'id' = s.step
					where p.business = k.business and d ->> 'connector' = k.provider and s.state not in ('failed', 'blocked') and s.teardown <> 'done') as steps
			from connector k join business b on b.id = k.business where b.entity = $1 and k.state <> 'revoked' order by k.id`,
		)
	).flatMap((k): Found[] => {
		const lead = (kind: InboxKind): Found[] => [{ kind, item: k.id, title: "platform_lead", business: null, about: k.business }];
		if (CLOSING.includes(k.business_state)) return k.steps || k.state === "proposed" ? [] : lead("connector.unplanned");
		if (k.state === "proposed") return lead("connector.proposed");
		const made = STEP_CONNECTORS[k.provider];
		if (k.state !== "approved" || !made) return [];
		if (!k.steps) return [{ kind: "connector.adapted", item: k.id, title: "gm", business: k.business }];
		return made.step === "configure" && k.steps.includes("done") && k.business_state !== "incubating" ? lead("connector.untested") : [];
	});

// A task type an incident holds, once the incident's ticket closed or its case was decided. The review is of a role that
// never did that work, as the ladder asks: the first of these that did not.
export const REVIEWS_INCIDENTS = ["independent_reviewer", "compliance", "controller", "platform_lead", "ceo"] as const satisfies readonly RoleTitle[];
const incidents: Source = async (x) =>
	(
		await rows(
			x,
			`select s.incident, k.name as task_type, s.business, (select r.id from role r where r.business is null and r.name = any ($2)
				and not exists (select from agent_run a join task t on t.id = a.task where t.task_type = s.task_type and a.role = r.id)
				and not exists (select from task_acceptance a where a.task_type = s.task_type and a.claimant = r.id) order by array_position($2, r.name) limit 1) as reviewer
			from task_type_state s join task_type k on k.id = s.task_type where s.entity = $1 and s.incident is not null
			and (exists (select from ticket t where t.id = s.incident and t.state in ('closed', 'wont_fix', 'duplicate')) or exists (select from compliance_case c where c.id = s.incident and c.state = 'decided'))
			order by s.incident, k.name, s.business`,
			[REVIEWS_INCIDENTS],
		)
	).map((i) => ({ kind: "incident.review", item: `${i.incident}/${i.task_type}`, role: i.reviewer ?? "", about: i.business }));

const SOURCES: readonly Source[] = [requests, returned, objectives, changes, library, cases, offers, ideas, experiments, moves, claims, questions, provisioning, connectors, incidents];

// Everything that waits on a role now --------------------------------------------------------------------------------

// Each record with the role it waits on and the type of the task that carries it. A director's record goes to the director
// whose pool holds the venture, or to the CEO while it has none. A worker's goes to its supervisor. A record no role can
// take goes to the CEO, once.
export async function waitingNow(db: Db, cfg: InboxConfig, at: Instant): Promise<Waiting[]> {
	const x = { db, cfg, at };
	const found: Found[] = [];
	for (const s of SOURCES) found.push(...(await s(x)));
	const titles = new Map<string, { title: RoleTitle; business: string | null }>((await rows(x, "select id, name, business from role where business is null or business in (select id from business where entity = $1)")).map((r) => [r.id, { title: r.name, business: r.business }]));
	const memo = new Map<string, Promise<string | null>>();
	const holder = (title: RoleTitle, business: string | null): Promise<string | null> => {
		const key = `${title} ${business}`;
		if (!memo.has(key)) memo.set(key, holderOf(db, title, business).then((r) => (title === "director" ? (r ?? holderOf(db, "ceo", null)) : r)));
		return memo.get(key)!;
	};
	const out = new Map<string, Waiting>();
	const put = (role: string, f: Found, kind: InboxKind, type: string) => out.set(`${role} ${f.item} ${kind}`, { role, item: f.item, kind, type, business: titles.get(role)?.business ?? f.about ?? null, due_at: f.due ?? null });
	for (const f of found) {
		let role = "role" in f ? f.role : await holder(f.title, f.business);
		let who = role ? titles.get(role) : undefined;
		if (role && who?.title === "worker" && !f.lane) {
			const up = await supervisorOf(db as pg.Pool, role, who.business);
			role = up.role ?? (await holder(up.title as RoleTitle, up.business));
			who = role ? titles.get(role) : undefined;
		}
		const type = who && (f.lane === "board" ? BOARD[who.title] : f.lane ? LANES[f.lane] : TYPES[who.title]);
		if (role && type) put(role, f, f.kind, type);
		else {
			const ceo = await holder("ceo", null);
			if (ceo && who?.title !== "owner") put(ceo, f, "unheld", TYPES.ceo!);
		}
	}
	return [...out.values()];
}

// The tasks ----------------------------------------------------------------------------------------------------------

const HOUR = 3_600_000;
const key = (w: { role: string; item: string; kind: string }) => `${w.role} ${w.item} ${w.kind}`;
type Row = { role: string; item: string; kind: InboxKind; task_type: string; seen_at: Date; due_at: Date | null; task: string | null; named_at: Date | null; task_state: string | null };

// control's minute: records what waits since when, and opens each role's inbox task once its oldest unnamed item has
// waited `batch_minutes`. A role has at most one open task of a type and business, until that task's deadline passes. The
// next one then cancels it, unless a run took it, so a role nobody runs is left one task and not one for each day. A
// refused task stops no other role's. One session lock makes concurrent calls take turns.
export async function openInboxTasks(pool: pg.Pool, tasks: Pick<ReturnType<typeof taskControl>, "open">, cfg: InboxConfig, at: Instant): Promise<{ opened: string[]; refused: string[] }> {
	const c = await pool.connect();
	const lock = `theoffice inbox ${cfg.entity}`;
	const out = { opened: [] as string[], refused: [] as string[] };
	try {
		await c.query("select pg_advisory_lock(hashtext($1))", [lock]);
		try {
			const now = new Map((await waitingNow(c, cfg, at)).map((w) => [key(w), w]));
			const stored = (
				await c.query(
					`select i.role, i.item, i.kind, i.task_type, i.seen_at, i.due_at, i.task, i.named_at, i.settled_at, t.state as task_state from inbox_item i left join task t on t.id = i.task
					where i.entity = $1 and (i.settled_at is null or i.kind = any ($2))`,
					[cfg.entity, NOTICES],
				)
			).rows as (Row & { settled_at: Date | null })[];
			const open = stored.filter((r) => !r.settled_at);
			// A notice is settled once the task that carried it is accepted, and is never named again.
			const over = (r: Row) => !now.has(key(r)) || (isOnce(r.kind) && r.task_state === "done");
			for (const r of open.filter(over)) await c.query("update inbox_item set settled_at = $4 where role = $1 and item = $2 and kind = $3 and settled_at is null", [r.role, r.item, r.kind, at]);
			const known = new Set(open.map(key));
			const told = new Set(stored.filter((r) => r.settled_at && isOnce(r.kind)).map(key));
			const fresh = [...now.values()].filter((w) => !known.has(key(w)) && !told.has(key(w)));
			for (const w of fresh) await c.query("insert into inbox_item (entity, role, item, kind, task_type, seen_at, due_at) values ($1, $2, $3, $4, $5, $6, $7)", [cfg.entity, w.role, w.item, w.kind, w.type, at, w.due_at]);
			const waiting: Row[] = [...open.filter((r) => !over(r)), ...fresh.map((w) => ({ role: w.role, item: w.item, kind: w.kind, task_type: w.type, seen_at: new Date(at), due_at: w.due_at, task: null, named_at: null, task_state: null }))];

			const lanes = new Map<string, Row[]>();
			for (const r of waiting) {
				const lane = `${r.role} ${r.task_type} ${now.get(key(r))!.business}`;
				lanes.set(lane, [...(lanes.get(lane) ?? []), r]);
			}
			for (const lane of lanes.values()) {
				const { role, task_type } = lane[0]!;
				const { business } = now.get(key(lane[0]!))!;
				const busy = await c.query("select from task t join task_type y on y.id = t.task_type where y.name = $1 and t.owner_role = $2 and t.business is not distinct from $3::text and t.state in ('open', 'claimed', 'waiting') and t.deadline > $4 limit 1", [task_type, role, business, at]);
				if (busy.rowCount) continue;
				const free = lane.filter((r) => !r.named_at || Date.parse(at) - r.named_at.getTime() >= cfg.inbox.repeat_hours * HOUR);
				if (!free.some((r) => Date.parse(at) - r.seen_at.getTime() >= cfg.inbox.batch_minutes * 60_000)) continue;
				free.sort((a, b) => (a.due_at?.getTime() ?? Number.POSITIVE_INFINITY) - (b.due_at?.getTime() ?? Number.POSITIVE_INFINITY) || a.seen_at.getTime() - b.seen_at.getTime() || (a.item < b.item ? -1 : 1));
				const named = free.slice(0, cfg.inbox.max_items);
				const items = [...new Set(named.map((r) => r.item))];
				const latest = Date.parse(oneBusinessDayAfter(at, cfg.tz));
				const due = Math.max(Date.parse(at) + HOUR, Math.min(latest, ...named.flatMap((r) => (r.due_at ? [r.due_at.getTime()] : []))));
				await c.query("begin");
				try {
					const r = await tasks.open({ type: task_type, entity: cfg.entity, business, owner: role, creator: null, input: { items }, deadline: new Date(due).toISOString() }, c);
					if (r.ok) {
						for (const n of named) await c.query("update inbox_item set task = $4, named_at = $5 where role = $1 and item = $2 and kind = $3 and settled_at is null", [n.role, n.item, n.kind, r.task, at]);
						await c.query(
							`update task t set state = 'cancelled' from task_type y where y.id = t.task_type and y.name = $1 and t.owner_role = $2 and t.business is not distinct from $3::text and t.id <> $4
							and t.state = 'open' and t.deadline <= $5 and not exists (select from agent_run r where r.task = t.id and not (r.trial and r.finished_at is not null))`,
							[task_type, role, business, r.task, at],
						);
						out.opened.push(r.task);
					} else out.refused.push(`${task_type} for ${role}: ${r.reason}: ${r.message}`);
					await c.query("commit");
				} catch (e) {
					await c.query("rollback");
					throw e;
				}
			}
		} finally {
			await c.query("select pg_advisory_unlock(hashtext($1))", [lock]);
		}
	} finally {
		c.release();
	}
	return out;
}

// Why an inbox task's result is rejected: an item it calls done that still waits on its role, for the reason it was named.
// A notice waits on nobody, so its word is taken.
export async function unsettled(pool: pg.Pool, cfg: InboxConfig, task: string, output: { done?: readonly string[] }, at: Instant): Promise<string | null> {
	const named = (await pool.query("select role, item, kind from inbox_item where task = $1", [task])).rows as Pick<Row, "role" | "item" | "kind">[];
	const claimed = named.filter((n) => output.done?.includes(n.item) && !isOnce(n.kind));
	if (!claimed.length) return null;
	const now = new Set((await waitingNow(pool, cfg, at)).map(key));
	const still = [...new Set(claimed.filter((n) => now.has(key(n))).map((n) => n.item))];
	return still.length ? `the report calls ${still.join(", ")} done, and ${still.length === 1 ? "it still waits" : "they still wait"} on this role` : null;
}

// The `inbox` view: what waits on a role, or in one of its lanes when its task is an inbox task, and how to answer each;
// and what its task named that waits no longer.
export async function inboxOf(db: Db, cfg: InboxConfig, x: { role: string; task: string; type: string; business: string | null; at: Instant }): Promise<object> {
	const rows = (await db.query("select role, item, kind, seen_at, settled_at from inbox_item where entity = $1 and role = $2 and (settled_at is null or kind = any ($3))", [cfg.entity, x.role, NOTICES])).rows as (Row & { settled_at: Date | null })[];
	const told = new Set(rows.filter((r) => r.settled_at).map(key));
	const mine = (await waitingNow(db, cfg, x.at)).filter((w) => w.role === x.role && !told.has(key(w)) && (!INBOX_TYPES.includes(x.type) || (w.type === x.type && w.business === x.business)));
	const since = new Map(rows.filter((r) => !r.settled_at).map((r) => [key(r), r.seen_at]));
	const named = (await db.query("select item, kind from inbox_item where task = $1 order by item, kind", [x.task])).rows as { item: string; kind: InboxKind }[];
	const asked = new Map((await db.query("select k.id, k.question, r.name as asked_by, k.task, k.compliance_case, k.business from consult k join role r on r.id = k.asked_by where k.id = any ($1)", [mine.filter((w) => w.kind === "question").map((w) => w.item)])).rows.map(({ id, ...q }) => [id as string, q]));
	const kinds = [...new Set(mine.map((w) => w.kind))].sort();
	return {
		waiting: mine.map((w) => ({ item: w.item, request: w.item.split("/")[0], kind: w.kind, since: since.get(key(w))?.toISOString() ?? null, due_at: w.due_at?.toISOString() ?? null, ...(asked.has(w.item) ? { question: asked.get(w.item) } : {}) })),
		how: Object.fromEntries(kinds.map((k) => [k, KINDS[k].how])),
		// What your task names that no longer waits on you: put it in `done`.
		settled: named.filter((n) => !mine.some((w) => w.item === n.item && w.kind === n.kind)).map((n) => n.item),
	};
}
